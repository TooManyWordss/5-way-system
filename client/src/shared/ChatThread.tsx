import { FormEvent, useEffect, useRef, useState } from 'react';
import { dateLabel, time } from './format';

// ---------- One direct conversation, on the staff screens and in the admin panel ----------
export type ChatMessage = { id: number; admin: boolean; from_name: string; body: string; created_at: string; seen: boolean };
const day = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

// `mine` is the side this device writes as. `send` resolves once the message is saved; the box is cleared only then.
export function ChatThread({ messages, mine, name, send }: { messages: ChatMessage[] | null; mine: 'admin' | 'staff'; name: string; send: (body: string) => Promise<void> }) {
  const [body, setBody] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), list = useRef<HTMLUListElement>(null);
  const last = messages?.at(-1)?.id;
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [last]);
  async function submit(e: FormEvent) {
    e.preventDefault(); if (!body.trim() || busy) return;
    setBusy(true); setError('');
    try { await send(body.trim()); setBody(''); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return <div className="chat">
    <ul className="chat-list" ref={list} aria-live="polite" aria-label={`Chat with ${name}`}>
      {!messages ? <li className="chat-note">Loading…</li> : !messages.length ? <li className="chat-note">No messages yet. Say what you need and {name} gets it right away.</li> : messages.map((m, i) => {
        const own = m.admin === (mine === 'admin'), newDay = !i || day(messages[i - 1].created_at) !== day(m.created_at);
        return <li key={m.id} className={own ? 'mine' : 'theirs'}>{newDay && <span className="chat-day">{dateLabel(day(m.created_at))}</span>}<p>{m.body}</p><small>{own ? '' : `${m.from_name} · `}{time(m.created_at)}{own ? m.seen ? ' · Seen' : ' · Sent' : ''}</small></li>;
      })}
    </ul>
    {error && <p className="status error" role="alert">{error}</p>}
    <form className="chat-write" onSubmit={submit}><input aria-label={`Message to ${name}`} placeholder={`Message ${name}…`} maxLength={500} autoComplete="off" value={body} onChange={(e) => setBody(e.target.value)} /><button className="btn primary" disabled={!body.trim() || busy}>{busy ? 'Sending…' : 'Send'}</button></form>
  </div>;
}
