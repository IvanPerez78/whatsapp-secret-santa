import React, { useEffect, useState } from 'react'

function ParticipantDetails({person, saved, number, total, onSubmit, error, sending}) {
  const [preferredName, setPreferredName] = useState(saved?.preferredName ?? '')
  const [wishlist, setWishlist] = useState(saved?.wishlist ?? '')
  const last = number === total

  function submit() {
    onSubmit({
      id: person.id,
      preferredName: preferredName.trim(),
      wishlist: wishlist.trim()
    })
  }

  return <section className="participants profile">
    <p>Participant {number} of {total}</p>
    <h2 aria-live="polite">{person.name}</h2>
    <label htmlFor="preferredName">Preferred name (optional)</label>
    <input id="preferredName" disabled={sending} maxLength={60} placeholder={person.name}
      value={preferredName} onChange={event => setPreferredName(event.target.value)} />
    <label htmlFor="wishlist">Wishlist (optional)</label>
    <textarea id="wishlist" disabled={sending} rows={4} maxLength={400} placeholder="Suprise me"
      value={wishlist} onChange={event => setWishlist(event.target.value)} />
    <p>A blank name uses the contact name. A blank wishlist defaults to “Suprise me”.</p>
    <footer>
      <p>{last
        ? <strong>This will send all {total} assignments on WhatsApp, including each recipient’s name and wishlist. Previous messages can’t be recalled by a redraw.</strong>
        : 'Once you submit, you can’t return to this page.'}</p>
      <button type="button" disabled={sending} onClick={submit}>
        {sending ? 'Sending…' : last ? 'Submit & send' : 'Submit'}
      </button>
    </footer>
    {error && <p role="alert">{error}</p>}
  </section>
}

export default function Participants({draft}) {
  const [directory, setDirectory] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState([])
  const [submitted, setSubmitted] = useState(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    async function loadContacts() {
      try {
        const response = await fetch('/api/whatsapp/contacts', {
          headers: {'X-Local-App': 'santa'}, signal: controller.signal
        })
        if (!response.ok) throw new Error(response.statusText)
        const data = await response.json()
        if (controller.signal.aborted) return
        if (draft) {
          const byId = new Map(data.contacts.map(person => [person.id, person]))
          if (data.self) byId.set(data.self.id, data.self)
          const restored = draft.participants.map(person => byId.get(person.id)).filter(Boolean)
          setSelected(restored)
          if (restored.length < draft.participants.length) {
            setError('Some previous participants are no longer in your contacts. Check the list before confirming.')
          }
        }
        setDirectory(data)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    loadContacts()
    return () => controller.abort()
  }, [attempt, draft])

  if (failed) return <section>
    <p role="alert">Couldn’t load WhatsApp contacts.</p>
    <button onClick={() => { setFailed(false); setAttempt(value => value + 1) }}>Try again</button>
  </section>
  if (!directory) return <p role="status">Loading WhatsApp contacts…</p>

  const {contacts, self} = directory
  const ids = new Set(selected.map(person => person.id))
  const search = query.trim().toLocaleLowerCase()
  const matches = contacts.filter(person =>
    person.id !== self?.id && person.name.toLocaleLowerCase().includes(search)
  )

  function toggle(person) {
    setError('')
    setSelected(previous => previous.some(item => item.id === person.id)
      ? previous.filter(item => item.id !== person.id)
      : [...previous, person])
  }

  async function submitDetails(details) {
    const participants = [...submitted, details]
    if (participants.length < selected.length) {
      setSubmitted(participants)
      return
    }
    setSending(true)
    setError('')
    try {
      const response = await fetch('/api/whatsapp/draw', {
        method: 'POST',
        headers: {
          'X-Local-App': 'santa', 'Content-Type': 'application/json',
          ...(draft && {'X-Draw-Id': draft.drawId})
        },
        body: JSON.stringify({participants})
      })
      const result = await response.json()
      // The status poll displays progress even if this request is interrupted.
      if (!result.delivery) {
        setError(result.error || 'Could not start the draw.')
        setSending(false)
      }
    } catch {
      setError('Unable to confirm sending. Reload to check the draw status.')
    }
  }

  if (submitted) {
    const person = selected[submitted.length]
    return <ParticipantDetails key={person.id} person={person} number={submitted.length + 1}
      saved={draft?.participants.find(saved => saved.id === person.id)}
      total={selected.length} onSubmit={submitDetails} error={error} sending={sending} />
  }

  return <section className="participants">
    <h2>Who’s taking part?</h2>
    <details onKeyDown={event => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false
        event.currentTarget.querySelector('summary').focus()
      }
    }}>
      <summary>Choose WhatsApp contacts</summary>
      <input type="search" aria-label="Search contacts" placeholder="Search contacts"
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="contacts">
        {matches.map(person => <label key={person.id}>
          <input type="checkbox" checked={ids.has(person.id)} onChange={() => toggle(person)} />
          {person.name}
        </label>)}
        {!matches.length && <p>{search ? 'No matches found.' : 'No contacts available.'}</p>}
      </div>
    </details>
    {self && <label>
      <input type="checkbox" checked={ids.has(self.id)} onChange={() => toggle(self)} />
      Include self ({self.name})
    </label>}
    <h3>Participants ({ids.size})</h3>
    <div className="chips">
      {selected.map(person => <span key={person.id}>
        {person.name}
        <button aria-label={'Remove ' + person.name} onClick={() => toggle(person)}>×</button>
      </span>)}
    </div>
    <footer>
      <p role="status">{ids.size >= 2
        ? 'Confirm locks the participant list. Next, enter each person’s name and wishlist.'
        : 'Choose at least two people to make a draw possible.'}</p>
      <button type="button" disabled={ids.size < 2} onClick={() => { setError(''); setSubmitted([]) }}>Confirm</button>
    </footer>
    {error && <p role="alert">{error}</p>}
  </section>
}
