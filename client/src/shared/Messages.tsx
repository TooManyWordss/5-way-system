import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { time } from './format';
import { chime } from './sound';
import { ChatAdminList, StaffChat, useChatAdmins, type ChatAdmin } from './StaffChat';
import { Dialog } from './ui';

// ---------- Messages from the owner, on every staff screen ----------
// A 💬 button with the number not yet seen. A new message pops up with a chime and stays until it's marked Seen or
// answered; older ones are in the inbox. Replies go to the owners only. The same window starts a direct, private chat
// with any one admin (StaffChat).
type Reply = { id: number; from_name: string; owner: boolean; body: string; created_at: string; seen: boolean };
type Thread = { id: number; from_name: string; to: string; body: string; created_at: string; unseen: boolean; replies: Reply[] };

export function StaffMessages() {
  const [threads, setThreads] = useState<Thread[]>([]), [open, setOpen] = useState(false), [popup, setPopup] = useState<number | null>(null), chat = useChatAdmins(), [chatWith, setChatWith] = useState<ChatAdmin | null>(null);
  const known = useRef<Set<string> | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await api<{ threads: Thread[] }>('/api/messages', { redirectOnUnauthorized: false });
      setThreads(d.threads);
      // Pop up (and chime for) owner messages that weren't here before; on first load, anything still unseen.
      const keys = new Set(d.threads.flatMap((t) => [`${t.id}`, ...t.replies.filter((r) => r.owner).map((r) => `r${r.id}`)]));
      const fresh = d.threads.find((t) => t.unseen && (!known.current || !known.current.has(`${t.id}`) || t.replies.some((r) => r.owner && !r.seen && !known.current!.has(`r${r.id}`))));
      if (fresh) { setPopup((p) => p ?? fresh.id); if (known.current) chime([660, 880, 1175], 0.3); }
      known.current = keys;
    } catch { /* offline or signed out: try again later */ }
  }, []);
  useEffect(() => {
    void load();
    const live = () => void load(), poll = setInterval(live, 60_000);
    window.addEventListener('messages.live', live);
    return () => { clearInterval(poll); window.removeEventListener('messages.live', live); };
  }, [load]);
  const unseen = threads.filter((t) => t.unseen).length + chat.unread, shown = threads.find((t) => t.id === popup);
  return <>
    <button className={`btn ghost small msg-btn ${unseen ? 'has' : ''}`} onClick={() => setOpen(true)} aria-label={unseen ? `Messages and chat, ${unseen} new` : 'Messages and chat'}>💬{unseen > 0 && <span className="msg-count">{unseen}</span>}</button>
    {open && !shown && !chatWith && <Dialog title="Messages" onClose={() => setOpen(false)}>
      {chat.admins.length > 0 && <><h3 className="msg-head">Chat with an admin</h3><ChatAdminList admins={chat.admins} onOpen={setChatWith} /></>}
      <h3 className="msg-head">Messages from the owner</h3>
      {threads.length ? <div className="msg-list">{threads.map((t) => <button key={t.id} className={`msg-row ${t.unseen ? 'new' : ''}`} onClick={() => setPopup(t.id)}>
        <span className="msg-row-head"><strong>{t.from_name}</strong> · {t.to} · {time(t.created_at)}{t.unseen && <span className="pill">New</span>}</span>
        <span className="msg-row-body">{t.body}</span>{t.replies.length > 0 && <small>{t.replies.length} repl{t.replies.length === 1 ? 'y' : 'ies'}</small>}
      </button>)}</div> : <p className="hint">No messages in the last 30 days.</p>}
      <div className="sheet-actions"><button className="btn big" onClick={() => setOpen(false)}>Close</button></div>
    </Dialog>}
    {chatWith && !shown && <StaffChat admin={chatWith} onClose={() => setChatWith(null)} />}
    {shown && <MessageThread thread={shown} onClose={() => setPopup(null)} onChanged={load} />}
  </>;
}

function MessageThread({ thread, onClose, onChanged }: { thread: Thread; onClose: () => void; onChanged: () => Promise<void> }) {
  const [reply, setReply] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function seen() { try { if (thread.unseen) await api(`/api/messages/${thread.id}/seen`, { method: 'POST', body: {} }); await onChanged(); onClose(); } catch (e) { setError((e as Error).message); } }
  async function send() {
    if (!reply.trim()) return; setBusy(true); setError('');
    try { await api(`/api/messages/${thread.id}/reply`, { method: 'POST', body: { body: reply } }); setReply(''); await onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <Dialog title={`💬 From ${thread.from_name}`} onClose={() => void seen()}>
    <p className="hint">To {thread.to} · {time(thread.created_at)}</p>
    <p className="msg-body">{thread.body}</p>
    {thread.replies.length > 0 && <ul className="msg-replies">{thread.replies.map((r) => <li key={r.id} className={r.owner ? 'owner' : 'mine'}><small>{r.owner ? r.from_name : 'You'} · {time(r.created_at)}</small>{r.body}</li>)}</ul>}
    <label>Reply to the owner<textarea rows={2} maxLength={500} value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Write a reply…" /></label>
    {error && <p className="status warn">{error}</p>}
    <div className="sheet-actions"><button className="btn big" onClick={() => void seen()}>{thread.unseen ? 'Seen' : 'Close'}</button><button className="btn primary big" disabled={!reply.trim() || busy} onClick={() => void send()}>{busy ? 'Sending…' : 'Send reply'}</button></div>
  </Dialog>;
}
