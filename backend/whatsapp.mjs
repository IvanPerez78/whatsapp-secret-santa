import whatsapp from 'whatsapp-web.js'
import QRCode from 'qrcode'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderCard } from './card.mjs'

function draw(participants) {
  // Rejection sampling preserves equal odds for every valid assignment.
  const recipients = [...participants]
  do {
    for (let i = recipients.length - 1; i > 0; i--) {
      const j = randomInt(i + 1)
      ;[recipients[i], recipients[j]] = [recipients[j], recipients[i]]
    }
  } while (participants.some((giver, i) => giver.id === recipients[i].id))
  return participants.map((giver, i) => ({ giver, recipient: recipients[i] }))
}

export function createWhatsAppApi(host, Client = whatsapp.Client, {
  lockDir = join(process.cwd(), '.santa-locks'),
  now = () => new Date(),
  renderCard: makeCard = renderCard,
} = {}) {
  let client
  let state = { status: 'idle' }
  let closing
  let deadline
  const active = new Map()
  const groups = new Map()

  function nextReset(date) {
    const year = date.getFullYear()
    const reset = new Date(year, 11, 26)
    return (date < reset ? reset : new Date(year + 1, 11, 26)).getTime()
  }

  function save(file, record) {
    writeFileSync(file + '.tmp', JSON.stringify(record), { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
  }

  function lockPath(id) {
    return join(lockDir, createHash('sha256').update(id).digest('hex') + '.json')
  }

  function deliveryFor(id) {
    if (active.has(id)) return active.get(id)
    try {
      const file = lockPath(id)
      const record = JSON.parse(readFileSync(file, 'utf8'))
      // Older automatic locks contain only delivery counts. They are unlocked.
      if (!record.drawId) {
        const modified = statSync(file).mtime
        record.drawId = 'legacy-' + modified.getTime()
        record.resetAt = nextReset(modified)
      }
      if (now().getTime() >= record.resetAt) {
        groups.delete(id)
        unlinkSync(file)
        return
      }
      return record
    } catch (error) {
      if (error.code !== 'ENOENT') return { status: 'unavailable' }
    }
  }

  async function deliver(current, id, participants, send, previous, inputs) {
    const file = lockPath(id)
    const delivery = { status: 'sending', sent: 0, total: participants.length,
      drawId: randomUUID(), resetAt: nextReset(now()) }
    // Only the running process can confirm a draw is still in progress.
    const snapshot = () => ({
      ...delivery, status: delivery.sent === delivery.total ? 'complete' : 'incomplete',
    })
    try {
      mkdirSync(lockDir, { recursive: true, mode: 0o700 })
      // Claim this account before generating any assignments. Only counts go to disk.
      if (previous) {
        // Recheck after asynchronous contact lookup in case another tab acted.
        const latest = deliveryFor(id)
        if (latest?.drawId !== previous || latest.locked || active.has(id)) {
          return send(409, { error: 'The draw has changed.' })
        }
        save(file, snapshot())
      } else {
        writeFileSync(file, JSON.stringify(snapshot()), { flag: 'wx', mode: 0o600, flush: true })
      }
    } catch (error) {
      if (error.code === 'EEXIST') return send(409, { delivery: deliveryFor(id) })
      return send(500, { error: 'Could not reserve this draw.' })
    }

    async function message(to, content, options) {
      if (current !== client || state.status !== 'ready' || current.info?.wid?._serialized !== id) {
        throw new Error('Session changed')
      }
      try {
        const result = await current.sendMessage(to, content, {
          sendSeen: false, waitUntilMsgSent: true, ...options,
        })
        return Boolean(result)
      } catch {
        // A failed send may still have reached WhatsApp. Never replay it.
        return false
      }
    }

    groups.set(id, { drawId: delivery.drawId, participants: inputs })
    active.set(id, delivery)
    try {
      for (const { giver, recipient } of draw(participants)) {
        if (giver.id === id) {
          const text = `your secret santa is ${recipient.name}\nWishlist: ${recipient.wishlist}`
          const sent = await message(id, text, { linkPreview: false })
          const covered = await message(id, '...')
          if (!sent || !covered) continue
        } else {
          let card
          try {
            card = await makeCard(recipient.name, recipient.wishlist)
          } catch {
            continue
          }
          if (!await message(giver.id, card, { isViewOnce: true })) continue
        }
        delivery.sent++
        if (delivery.sent === delivery.total) delivery.status = 'complete'
        // Atomic replacement keeps the lock present even during progress updates.
        save(file, snapshot())
      }
    } catch {
      // A changed session or persistence failure stops the draw.
      delivery.status = 'incomplete'
    } finally {
      if (delivery.status === 'sending') delivery.status = 'incomplete'
      active.delete(id)
    }
    return send(200, { delivery })
  }

  async function close(status = 'disconnected') {
    if (!client) return closing
    const current = client
    client = undefined
    clearTimeout(deadline)
    state = { status: 'closing' }
    // A stalled Puppeteer shutdown must not block the retry button forever.
    let timer
    const limit = new Promise(resolve => {
      timer = setTimeout(resolve, 5_000)
      timer.unref()
    })
    closing = Promise.race([Promise.resolve().then(() => current.destroy()), limit])
      .catch(error => console.error('WhatsApp cleanup failed', error?.message ?? String(error)))
      .finally(() => {
        clearTimeout(timer)
        state = { status }
        closing = undefined
      })
    return closing
  }

  async function connect() {
    if (client || closing) return
    let current
    try {
      current = client = new Client({ authTimeoutMs: 120_000 })
    } catch {
      state = { status: 'failed' }
      return
    }

    function transition(status, timeout) {
      clearTimeout(deadline)
      state = { status }
      if (timeout) {
        deadline = setTimeout(() => {
          if (client === current) void close('timed_out')
        }, timeout)
        deadline.unref()
      }
    }
    transition('starting', 120_000)

    current.on('qr', async code => {
      if (client !== current || !['starting', 'scan'].includes(state.status)) return
      if (state.status === 'starting') transition('scan', 300_000)
      // A newer QR or successful login can arrive while the PNG is encoding.
      const pending = state = { status: 'scan' }
      try {
        const qr = await QRCode.toDataURL(code, { width: 320 })
        if (state === pending) state = { status: 'scan', qr }
      } catch {
        if (state === pending) await close('failed')
      }
    })
    current.on('authenticated', () => {
      // WhatsApp can repeat this event, including after the ready event.
      if (client === current && ['starting', 'scan'].includes(state.status)) {
        transition('authenticated', 60_000)
      }
    })
    current.on('ready', () => {
      if (client === current && current.info?.wid?._serialized) transition('ready')
    })
    current.on('auth_failure', () => client === current && close('failed'))
    current.on('disconnected', () => client === current && close())

    try {
      await current.initialize()
    } catch (error) {
      if (client === current && state.status !== 'ready') {
        const reason = error?.message ?? String(error)
        console.error('WhatsApp initialization failed', reason)
        await close(/timeout|timed out/i.test(reason) ? 'timed_out' : 'failed')
      }
    }
  }

  async function contacts(send, participants, previous) {
    const current = client
    const id = current?.info?.wid?._serialized
    if (state.status !== 'ready' || !id) return send(409, { error: 'WhatsApp is not ready.' })
    if (participants) {
      const existing = deliveryFor(id)
      if (existing && !previous) return send(409, { delivery: existing })
      if (previous && (existing?.drawId !== previous || existing.locked || active.has(id))) {
        return send(409, { error: 'The draw has changed or is locked.' })
      }
    }
    try {
      const entries = await current.getContacts()
      if (client !== current || state.status !== 'ready' || current.info?.wid?._serialized !== id) {
        return send(409, { error: 'WhatsApp session changed.' })
      }
      const self = { id, name: current.info.pushname || 'Me' }
      const people = new Map()
      for (const contact of entries) {
        const key = contact.id?._serialized
        if (!key || key === id || contact.isMe || contact.isGroup ||
            contact.isMyContact !== true || !contact.isUser || !contact.isWAContact || people.has(key)) continue
        const name = contact.name || contact.pushname || contact.shortName || contact.number || key
        people.set(key, { id: key, name })
      }
      if (participants) {
        people.set(id, self)
        if (participants.some(person => !people.has(person.id))) {
          return send(400, { error: 'Refresh contacts and check your selection.' })
        }
        const selected = participants.map(({ id, preferredName, wishlist }) => ({
          id,
          name: preferredName?.trim() || people.get(id).name,
          wishlist: wishlist?.trim() || 'Suprise me',
        }))
        const inputs = participants.map(({ id, preferredName = '', wishlist = '' }) => ({
          id, preferredName, wishlist,
        }))
        return deliver(current, id, selected, send, previous, inputs)
      }
      return send(200, { self, contacts: [...people.values()].sort((a, b) => a.name.localeCompare(b.name)) })
    } catch {
      return send(502, { error: 'Could not load WhatsApp contacts.' })
    }
  }

  async function handle(req, res) {
    const { origin, host: requestHost } = req.headers
    if (requestHost !== host || (origin && origin !== 'http://' + host) ||
        req.headers['x-local-app'] !== 'santa') {
      return res.writeHead(403).end()
    }
    function send(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    const path = req.url.split('?')[0]
    const id = state.status === 'ready' && client?.info?.wid?._serialized
    if (['/lock', '/redraw'].includes(path)) {
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()
      const record = id && deliveryFor(id)
      if (!record?.drawId || record.drawId !== req.headers['x-draw-id'] || active.has(id) || record.locked) {
        return send(409, { error: 'The draw has changed or is locked.' })
      }
      if (path === '/redraw') {
        const group = groups.get(id)
        return send(200, { participants: group?.drawId === record.drawId ? group.participants : [] })
      }
      try {
        save(lockPath(id), { ...record, locked: true })
        groups.delete(id)
        return send(200, { ok: true })
      } catch {
        return send(500, { error: 'Could not update the draw.' })
      }
    }
    if (path === '/draw') {
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()
      let participants
      try {
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += chunk
          if (body.length > 1024 * 1024) return send(413, { error: 'Selection too large.' })
        }
        participants = JSON.parse(body)?.participants
      } catch {
        return send(400, { error: 'Invalid JSON.' })
      }
      if (!Array.isArray(participants) || participants.length < 2 ||
          participants.some(person => typeof person?.id !== 'string' || !person.id) ||
          new Set(participants.map(person => person.id)).size !== participants.length) {
        return send(400, { error: 'Choose at least two distinct participants.' })
      }
      for (const { preferredName = '', wishlist = '' } of participants) {
        if (typeof preferredName !== 'string' || preferredName.trim().length > 60) {
          return send(400, { error: 'Preferred names must be text up to 60 characters.' })
        }
        if (typeof wishlist !== 'string' || wishlist.trim().length > 400) {
          return send(400, { error: 'Wishlists must be text up to 400 characters.' })
        }
      }
      return contacts(send, participants, req.headers['x-draw-id'])
    }
    if (path === '/contacts') {
      if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end()
      return contacts(send)
    }
    if (path !== '/') return res.writeHead(404).end()
    if (req.method === 'POST') void connect()
    else if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, POST' }).end()

    const delivery = id && deliveryFor(id)
    send(200, delivery ? { ...state, delivery } : state)
  }

  return { handle, close }
}
