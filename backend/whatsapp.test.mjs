import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createWhatsAppApi } from './whatsapp.mjs'

function contact(id, fields = {}) {
  return { id: { _serialized: id }, name: id, isUser: true, isWAContact: true, isMyContact: true, ...fields }
}

async function setup(t, lockDir, now) {
  if (!lockDir) {
    lockDir = mkdtempSync(join(tmpdir(), 'santa-test-'))
    t.after(() => rmSync(lockDir, { recursive: true, force: true }))
  }
  const messages = []
  let client
  class MockClient extends EventEmitter {
    info = { wid: { _serialized: 'self' }, pushname: 'Me' }
    constructor(options) { super(); this.options = options }
    async initialize() { client = this }
    async destroy() {}
    async sendMessage(to, content, options) {
      messages.push({ to, content, options })
      return { id: messages.length }
    }
    async getContacts() {
      return [contact('self'), contact('group', { isGroup: true }), contact('unknown', { isMyContact: false }),
        contact('A'), contact('A'), contact('B'), contact('C'), contact('D')]
    }
  }
  const api = createWhatsAppApi('localhost', MockClient, {
    lockDir, now, renderCard: async (name, wishlist) => ({ name, wishlist }),
  })
  async function request(url, method, body = '', headers = {}) {
    const req = Readable.from([body])
    Object.assign(req, { url, method, headers: { ...headers, host: 'localhost', 'x-local-app': 'santa' } })
    const res = {
      writeHead(status) { this.status = status; return this },
      end(data) { this.body = data && JSON.parse(data) },
    }
    await api.handle(req, res)
    return res
  }
  await request('/', 'POST')
  const draw = ids => request('/draw', 'POST', JSON.stringify({ participants: ids.map(id => ({ id })) }))
  return { get client() { return client }, request, draw, messages, lockDir }
}

test('picker and draw share saved WhatsApp contacts, with self available separately', async t => {
  const { client, request, draw } = await setup(t)
  assert.equal((await draw(['self', 'A'])).status, 409)
  client.emit('ready')
  const { body } = await request('/contacts', 'GET')
  assert.deepEqual(body.contacts.map(c => c.id), ['A', 'B', 'C', 'D'])
  assert.deepEqual(body.self, { id: 'self', name: 'Me' })
  assert.equal((await request('/draw', 'GET')).status, 405)
  assert.equal((await request('/draw', 'POST', '{')).status, 400)
  for (const ids of [[], ['A'], ['A', 'A'], ['A', null], ['A', 'unknown'], ['self', 'group'], ['A', 'missing']]) {
    assert.equal((await draw(ids)).status, 400)
  }
})

test('cards are private, the organizer receives two texts, and only counts persist', async t => {
  const { client, draw, messages, lockDir } = await setup(t)
  client.emit('ready')
  const ids = ['A', 'self']
  const { body } = await draw(ids)
  assert.deepEqual(body, { delivery: { drawId: body.delivery.drawId, resetAt: body.delivery.resetAt, status: 'complete', sent: 2, total: 2 } })
  assert.equal(messages[0].to, 'A')
  assert.equal(messages[0].options.isViewOnce, true)
  assert.deepEqual(messages[0].content, { name: 'Me', wishlist: 'Suprise me' })
  assert.deepEqual(messages.slice(1).map(m => [m.to, m.content]), [
    ['self', 'your secret santa is A\nWishlist: Suprise me'], ['self', '...'],
  ])
  const [file] = readdirSync(lockDir)
  assert.deepEqual(JSON.parse(readFileSync(join(lockDir, file))), body.delivery)
  const restart = await setup(t, lockDir)
  restart.client.emit('ready')
  assert.deepEqual((await restart.request('/', 'GET')).body.delivery, body.delivery)
  assert.equal((await restart.draw(['A', 'B'])).status, 409)
  assert.equal(restart.messages.length, 0)
})

test('recipient preferences are trimmed, delivered privately, and never persisted', async t => {
  const { client, request, messages, lockDir } = await setup(t)
  client.emit('ready')
  const participants = [
    { id: 'A', preferredName: '  Annie ', wishlist: ' tea\nbooks ' },
    { id: 'self', preferredName: '  Sam ', wishlist: ' coffee  ' },
  ]
  const { body } = await request('/draw', 'POST', JSON.stringify({ participants }))
  assert.deepEqual(body, { delivery: { drawId: body.delivery.drawId, resetAt: body.delivery.resetAt, status: 'complete', sent: 2, total: 2 } })
  assert.deepEqual(messages.map(m => m.content), [
    { name: 'Sam', wishlist: 'coffee' }, 'your secret santa is Annie\nWishlist: tea\nbooks', '...',
  ])
  const [file] = readdirSync(lockDir)
  assert.deepEqual(JSON.parse(readFileSync(join(lockDir, file))), body.delivery)
})

test('invalid preferences do not lock the draw, blank fields fall back to contact details', async t => {
  const { client, request, messages } = await setup(t)
  client.emit('ready')
  const submit = person => request('/draw', 'POST', JSON.stringify({
    participants: [{ id: 'A', preferredName: ' ', wishlist: '  ' }, person],
  }))
  for (const fields of [{ preferredName: null }, { preferredName: 'a'.repeat(61) },
    { wishlist: [] }, { wishlist: 'b'.repeat(401) }]) {
    assert.equal((await submit({ id: 'B', ...fields })).status, 400)
  }
  assert.equal(messages.length, 0)
  const preferredName = 'a'.repeat(60)
  const wishlist = 'b'.repeat(400)
  assert.equal((await submit({ id: 'B', preferredName, wishlist })).status, 200)
  assert.deepEqual(messages.map(m => m.content), [
    { name: preferredName, wishlist }, { name: 'A', wishlist: 'Suprise me' },
  ])
})

test('concurrent submissions only send one set of cards with no self matches', async t => {
  const { client, draw, request, messages } = await setup(t)
  client.emit('ready')
  const ids = ['A', 'B', 'C', 'D']
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const send = client.sendMessage
  client.sendMessage = async (...args) => {
    started.resolve()
    await resume.promise
    return send(...args)
  }
  const first = draw(ids)
  await started.promise
  assert.equal((await request('/', 'GET')).body.delivery.status, 'sending')
  assert.equal((await draw(ids)).status, 409)
  resume.resolve()
  assert.equal((await first).body.delivery.sent, 4)
  assert.deepEqual(messages.map(m => m.to), ids)
  assert.deepEqual(messages.map(m => m.content.name).sort(), ids)
  assert.ok(messages.every(m => m.options.isViewOnce && m.content.name !== m.to))
})

test('an interrupted draw stays locked after restart and sessions cannot cross', async t => {
  const { client, draw, lockDir, messages } = await setup(t)
  client.emit('ready')
  const send = client.sendMessage
  client.sendMessage = async (...args) => {
    const result = await send(...args)
    client.emit('disconnected')
    return result
  }
  const { body } = await draw(['A', 'B'])
  assert.deepEqual(body, { delivery: { drawId: body.delivery.drawId, resetAt: body.delivery.resetAt, status: 'incomplete', sent: 1, total: 2 } })
  assert.equal(messages.length, 1)
  const restart = await setup(t, lockDir)
  restart.client.emit('ready')
  assert.equal((await restart.draw(['A', 'B'])).status, 409)
  assert.deepEqual((await restart.request('/', 'GET')).body.delivery, body.delivery)
  assert.equal(restart.messages.length, 0)
  restart.client.info.wid._serialized = 'other'
  assert.equal((await restart.draw(['A', 'B'])).status, 200)
})

test('draw discards results when disconnected during contact lookup', async t => {
  const { client, draw } = await setup(t)
  client.emit('ready')
  client.getContacts = async () => {
    client.emit('disconnected')
    return [contact('A')]
  }
  assert.equal((await draw(['self', 'A'])).status, 409)
})

test('ambiguous failures never retry, still cover self and continue to other givers', async t => {
  const { client, draw, request, messages } = await setup(t)
  client.emit('ready')
  const send = client.sendMessage
  client.sendMessage = async (...args) => {
    const result = await send(...args)
    if (messages.length <= 2) throw new Error('ambiguous send')
    return result
  }
  const { body } = await draw(['A', 'self', 'B', 'C'])
  assert.deepEqual(messages.map(m => m.to), ['A', 'self', 'self', 'B', 'C'])
  assert.equal(messages[2].content, '...')
  assert.deepEqual(body, { delivery: { drawId: body.delivery.drawId, resetAt: body.delivery.resetAt, status: 'incomplete', sent: 2, total: 4 } })
  assert.deepEqual((await request('/', 'GET')).body.delivery, body.delivery)
  assert.equal((await draw(['A', 'self'])).status, 409)
  assert.equal(messages.length, 5)
})

test('redraw opens editable preferences without sending, explicit locks expire December 26', async t => {
  let date = new Date(2026, 11, 25, 23, 59)
  const now = () => date
  const { client, request, messages, lockDir } = await setup(t, undefined, now)
  client.emit('ready')
  const participants = [{ id: 'A', preferredName: 'Ann', wishlist: 'Tea' }, { id: 'B' }]
  const first = (await request('/draw', 'POST', JSON.stringify({participants}))).body.delivery
  const headers = { 'x-draw-id': first.drawId }
  const edit = await request('/redraw', 'POST', '', headers)
  assert.deepEqual(edit.body.participants, [participants[0], { id: 'B', preferredName: '', wishlist: '' }])
  assert.equal(messages.length, 2)
  assert.equal((await request('/', 'GET')).body.delivery.drawId, first.drawId)
  const edited = JSON.stringify({ participants: [{ id: 'A', preferredName: 'Annie', wishlist: 'Coffee' }, { id: 'C' }] })
  const second = (await request('/draw', 'POST', edited, headers)).body.delivery
  assert.equal(messages.length, 4)
  assert.equal(messages[3].to, 'C')
  assert.deepEqual(messages[3].content, { name: 'Annie', wishlist: 'Coffee' })
  assert.notEqual(first.drawId, second.drawId)
  assert.equal((await request('/draw', 'POST', edited, headers)).status, 409)
  assert.equal((await request('/lock', 'POST', '', headers)).status, 409)
  const latest = { 'x-draw-id': second.drawId }
  assert.equal((await request('/lock', 'POST', '', latest)).status, 200)
  const restarted = await setup(t, lockDir, now)
  restarted.client.emit('ready')
  assert.equal((await restarted.request('/', 'GET')).body.delivery.locked, true)
  assert.equal((await restarted.request('/redraw', 'POST', '', latest)).status, 409)
  assert.equal((await restarted.request('/draw', 'POST', edited, latest)).status, 409)
  assert.equal((await restarted.draw(['A', 'B'])).status, 409)
  date = new Date(2026, 11, 26)
  assert.equal((await restarted.request('/', 'GET')).body.delivery, undefined)
  const next = (await restarted.draw(['A', 'B'])).body.delivery
  assert.equal(next.resetAt, new Date(2027, 11, 26).getTime())
})

test('old automatic locks allow participant selection again without sending', async t => {
  const {client, request, draw, lockDir, messages} = await setup(t)
  client.emit('ready')
  await draw(['A', 'B'])
  writeFileSync(join(lockDir, readdirSync(lockDir)[0]), JSON.stringify({status:'complete',sent:2,total:2}))
  const {body} = await request('/', 'GET')
  const headers = {'x-draw-id': body.delivery.drawId}
  assert.equal((await request('/restart', 'POST', '', headers)).status, 404)
  assert.deepEqual((await request('/redraw', 'POST', '', headers)).body, {participants: []})
  assert.equal(messages.length, 2)
  const replacement = JSON.stringify({participants: [{id:'A'}, {id:'B'}]})
  assert.equal((await request('/draw', 'POST', replacement, headers)).status, 200)
})

test('an edit cannot overwrite a draw locked while contacts were loading', async t => {
  const { client, request, draw, messages } = await setup(t)
  client.emit('ready')
  const headers = { 'x-draw-id': (await draw(['A', 'B'])).body.delivery.drawId }
  const getContacts = client.getContacts
  client.getContacts = async () => {
    assert.equal((await request('/lock', 'POST', '', headers)).status, 200)
    return getContacts()
  }
  const replacement = JSON.stringify({ participants: [{ id: 'A' }, { id: 'C' }] })
  assert.equal((await request('/draw', 'POST', replacement, headers)).status, 409)
  assert.equal(messages.length, 2)
})

test('startup timeout closes the old client, permits retry and ignores stale events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = await setup(t)
  const first = app.client
  assert.equal(first.options.authTimeoutMs, 120_000)
  const destroy = t.mock.method(first, 'destroy')
  const status = async () => (await app.request('/', 'GET')).body.status
  t.mock.timers.tick(120_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await status(), 'timed_out')
  assert.equal(destroy.mock.callCount(), 1)
  await app.request('/', 'POST')
  assert.notEqual(app.client, first)
  for (const event of ['qr', 'authenticated', 'ready', 'disconnected', 'auth_failure']) first.emit(event)
  assert.equal(await status(), 'starting')
  app.client.emit('authenticated')
  assert.equal(await status(), 'authenticated')
  assert.equal((await app.request('/contacts', 'GET')).status, 409)
  app.client.emit('ready')
  app.client.emit('authenticated')
  app.client.emit('qr', 'late')
  t.mock.timers.tick(300_000)
  assert.equal(await status(), 'ready')
})

test('repeating authenticated cannot extend the post-login timeout, even if shutdown stalls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = await setup(t)
  const first = app.client
  first.destroy = () => new Promise(() => {})
  first.emit('authenticated')
  t.mock.timers.tick(59_999)
  first.emit('authenticated')
  first.emit('qr', 'late')
  assert.equal((await app.request('/', 'GET')).body.status, 'authenticated')
  t.mock.timers.tick(1)
  first.emit('ready')
  assert.equal((await app.request('/', 'GET')).body.status, 'closing')
  t.mock.timers.tick(5_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await app.request('/', 'GET')).body.status, 'timed_out')
  await app.request('/', 'POST')
  assert.notEqual(first, app.client)
  app.client.emit('ready')
  assert.equal((await app.request('/', 'GET')).body.status, 'ready')
})

test('string timeouts from WhatsApp initialization produce a retryable status', async t => {
  class Stub extends EventEmitter {
    async initialize() { throw 'auth timeout' }
    async destroy() {}
  }
  const log = t.mock.method(console, 'error', () => {})
  const api = createWhatsAppApi('localhost', Stub)
  const headers = { host: 'localhost', 'x-local-app': 'santa' }
  let state
  const res = { writeHead() {}, end(body) { state = JSON.parse(body) } }
  await api.handle({ url: '/', method: 'POST', headers }, res)
  await new Promise(resolve => setImmediate(resolve))
  await api.handle({ url: '/', method: 'GET', headers }, res)
  assert.equal(state.status, 'timed_out')
  assert.equal(log.mock.calls[0].arguments[1], 'auth timeout')
})
