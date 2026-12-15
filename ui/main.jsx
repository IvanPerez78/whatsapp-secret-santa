import Participants from './Participants.jsx'
import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const messages = {
  starting: 'Preparing your QR code…',
  scan: 'Scan with WhatsApp',
  authenticated: 'Finishing sign-in…',
  ready: 'WhatsApp connected',
  closing: 'Closing WhatsApp…',
  disconnected: 'WhatsApp disconnected.',
  timed_out: 'WhatsApp sign-in timed out. Try again to get a fresh QR code.',
  failed: 'Couldn’t connect to WhatsApp.',
  offline: 'Local server unavailable.'
}

function Delivery({delivery, onRedraw}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const reset = new Date(delivery.resetAt).toLocaleDateString('en-GB', { dateStyle: 'long' })
  async function act(action) {
    if (action === 'lock' && !window.confirm('Prevent any more draws for this account until ' + reset + '?')) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/whatsapp/' + action, {
        method: 'POST', headers: {'X-Local-App': 'santa', 'X-Draw-Id': delivery.drawId}
      })
      if (!response.ok) setError((await response.json()).error || 'Could not update the draw.')
      else if (action === 'redraw') {
        const {participants} = await response.json()
        onRedraw({drawId: delivery.drawId, participants: participants ?? []})
      }
    } catch {
      setError('Connection interrupted. Check the draw status before trying again.')
    } finally {
      setBusy(false)
    }
  }
  if (delivery.status === 'unavailable') return <p role="alert">Unable to read draw status.</p>
  const {status, sent, total} = delivery
  const title = {
    sending: 'Sending assignments…',
    complete: 'Assignments sent',
    incomplete: 'Some sends could not be confirmed'
  }[status]
  return <section role="status">
    <h2>{title}</h2>
    {total > 0 && <p>{sent} of {total} sent</p>}
    {delivery.locked ? <span>Draw locked until {reset}.</span> : status !== 'sending' && <>
      <p>Redraw lets you edit participants and their saved preferences before sending new assignments.</p>
      <p>Lock draw prevents further draws until {reset}.</p>
      <div className="draw-actions">
        <button disabled={busy} onClick={() => act('redraw')}>Redraw</button>
        <button disabled={busy} onClick={() => act('lock')}>Lock draw</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>
}

function App() {
  const [attempt, setAttempt] = useState(0)
  const [{status, qr, delivery}, setState] = useState({status: 'starting'})
  const [draft, setDraft] = useState(null)

  useEffect(() => {
    const controller = new AbortController()
    let timer
    async function poll(method) {
      try {
        const response = await fetch('/api/whatsapp', {
          method, headers: {'X-Local-App': 'santa'}, signal: controller.signal
        })
        if (!response.ok) throw new Error(response.statusText)
        const next = await response.json()
        if (controller.signal.aborted) return
        setDraft(current => current && current.drawId === next.delivery?.drawId && !next.delivery?.locked ? current : null)
        setState(next)
        timer = setTimeout(() => poll(next.status === 'idle' ? 'POST' : 'GET'), 1500)
      } catch {
        if (!controller.signal.aborted) setState({status: 'offline'})
      }
    }
    poll('POST')
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [attempt])

  function retry() {
    setState({status: 'starting'})
    setAttempt(value => value + 1)
  }

  const linked = status === 'ready' || status === 'authenticated'
  const failed = ['offline', 'disconnected', 'failed', 'timed_out'].includes(status)
  const loading = !failed && !qr && status !== 'ready'
  const editing = draft && delivery && draft.drawId === delivery.drawId &&
    !delivery.locked && ['complete', 'incomplete'].includes(delivery.status)

  return <main className={status === "ready" ? "linked" : undefined}>
    <header>
      <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" aria-hidden="true">
        <rect x="4" y="16" width="40" height="9" rx="2"/>
        <path d="M8 25v17h32V25M24 42V16C21 -6 0 11 16 16M24 16C27 -6 48 11 32 16"/>
      </svg>
      <h1>Secret Santa</h1>
      {status === "ready" && <small>{messages.ready}</small>}
    </header>
    {!linked && <section>
      <h2>Link WhatsApp</h2>
      <ol>
        <li>Open WhatsApp on your phone.</li>
        <li>In <strong>Settings</strong> or the <strong>⋮</strong> menu, choose <strong>Linked devices</strong>.</li>
        <li>Tap <strong>Link a device</strong> and scan this QR code.</li>
      </ol>
    </section>}
    {status === "ready" ? (delivery && !editing
      ? <Delivery key={delivery.drawId} delivery={delivery} onRedraw={setDraft} />
      : <Participants key={delivery?.drawId} draft={editing ? draft : null} />) : <div className="connection">
      {qr && <img src={qr} alt="WhatsApp device linking QR code" />}
      {loading && <div className="spinner" aria-hidden="true" />}
      <p role="status">{messages[status === 'scan' && !qr ? 'starting' : status] || messages.starting}</p>
      {failed && <button onClick={retry}>Try again</button>}
    </div>}
  </main>
}

createRoot(document.getElementById('root')).render(<App />)
