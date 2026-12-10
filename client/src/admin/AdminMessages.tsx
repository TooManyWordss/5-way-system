import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { time } from '../shared/format';
import { chime } from '../shared/sound';
import { Panel } from '../shared/ui';

// ---------- Owner: messages to the screens, and their replies ----------
type Reply = { id: number; from_name: string; owner: boolean; screen: string | null; body: string; created_at: string; new: boolean };
type Thread = { id: number; from_name: string; to: string; body: string; created_at: string; seen: { name: string; seen_at: string }[]; replies: Reply[] };
type Data = { threads: Thread[]; people: { id: number; name: string }[]; screens: { id: string; name: string }[]; newReplies: number };
const when = (iso: string) => `${new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })} ${time(iso)}`;

export function AdminMessages({ notify }: { notify: (text: string) => void }) {
  const [data, setData] = useState<Data | null>(null), [to, setTo] = useState('all'), [body, setBody] = useState(''), [replies, setReplies] = useState<Record<number, string>>({});
  const load = useCallback(async () => { try { setData(await api<Data>('/api/admin/messages?look=1')); } catch (e) { notify((e as Error).message); } }, [notify]);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('messages.live', live); return () => window.removeEventListener('messages.live', live); }, [load]);
  async function send(e: FormEvent) {
    e.preventDefault(); if (!body.trim()) return;
    try { await api('/api/admin/messages', { method: 'POST', body: { to, body } }); setBody(''); notify('Message sent'); void load(); } catch (err) { notify((err as Error).message); }
  }
  async function reply(t: Thread) {
    const text = replies[t.id]?.trim(); if (!text) return;
    try { await api(`/api/admin/messages/${t.id}/reply`, { method: 'POST', body: { body: text } }); setReplies({ ...replies, [t.id]: '' }); void load(); } catch (err) { notify((err as Error).message); }
  }
  async function remove(t: Thread) {
    if (!confirm('Delete this message and its replies from every screen?')) return;
    try { await api(`/api/admin/messages/${t.id}`, { method: 'DELETE' }); void load(); } catch (err) { notify((err as Error).message); }
  }
  return <>
    <Panel title="Send a message">
      <form className="msg-compose" onSubmit={send}>
        <label>To<select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="all">Everyone (every screen)</option>
          <optgroup label="One screen">{data?.screens.map((s) => <option key={s.id} value={s.id}>{s.name} screen</option>)}</optgroup>
          <optgroup label="One person (wherever they’re signed in)">{data?.people.map((p) => <option key={p.id} value={`staff:${p.id}`}>{p.name}</option>)}</optgroup>
        </select></label>
        <label>Message<textarea rows={3} maxLength={500} value={body} onChange={(e) => setBody(e.target.value)} placeholder="e.g. We’re out of cabbage until 5 PM" /></label>
        <div className="sheet-actions"><span className="hint">It pops up with a chime on the screens it’s for. They can mark it seen or reply.</span><button className="btn primary" disabled={!body.trim()}>Send</button></div>
      </form>
    </Panel>
    <Panel title="Messages · last 30 days">
      {!data?.threads.length ? <p className="hint">No messages yet.</p> : <div className="msg-threads">{data.threads.map((t) => <article className="msg-thread" key={t.id}>
        <header><strong>To {t.to}</strong><span className="muted"> · {t.from_name} · {when(t.created_at)}</span><button className="btn small danger-outline" onClick={() => void remove(t)}>Delete</button></header>
        <p className="msg-body">{t.body}</p>
        <p className="hint">{t.seen.length ? `Seen by ${t.seen.map((s) => `${s.name} (${time(s.seen_at)})`).join(', ')}` : 'Not seen yet'}</p>
        {t.replies.length > 0 && <ul className="msg-replies">{t.replies.map((r) => <li key={r.id} className={r.owner ? 'mine' : 'owner'}><small>{r.from_name}{r.screen ? ` · ${r.screen}` : ''} · {when(r.created_at)}{r.new && <span className="pill">New</span>}</small>{r.body}</li>)}</ul>}
        <div className="msg-reply"><input aria-label={`Reply to the message to ${t.to}`} maxLength={500} value={replies[t.id] ?? ''} onChange={(e) => setReplies({ ...replies, [t.id]: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') void reply(t); }} placeholder={`Reply to ${t.to}…`} /><button className="btn small" disabled={!replies[t.id]?.trim()} onClick={() => void reply(t)}>Reply</button></div>
      </article>)}</div>}
    </Panel>
  </>;
}

// On any other page of the Owner panel: a notice when a screen replies.
export function ReplyAlert({ hidden, onOpen }: { hidden: boolean; onOpen: () => void }) {
  const [count, setCount] = useState(0);
  const load = useCallback(async () => { try { const d = await api<Data>('/api/admin/messages'); setCount((before) => { if (d.newReplies > before) chime([880, 660], 0.25); return d.newReplies; }); } catch { /* try later */ } }, []);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('messages.live', live); return () => window.removeEventListener('messages.live', live); }, [load]);
  useEffect(() => { if (hidden) setCount(0); }, [hidden]);
  if (hidden || !count) return null;
  return <div className="low-stock-alert msg-alert" role="alert"><span>💬 <strong>{count} new repl{count === 1 ? 'y' : 'ies'}</strong> to your messages</span><button className="btn small" onClick={onOpen}>Open messages</button></div>;
}
