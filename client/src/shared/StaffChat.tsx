import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { ChatThread, type ChatMessage } from './ChatThread';
import { time } from './format';
import { chime } from './sound';
import { Dialog } from './ui';

// ---------- A staff screen's direct chats with the admins ----------
export type ChatAdmin = { id: number; name: string; unread: number; last: ChatMessage | null };

// The admins this screen can write to, kept up to date, with a chime when one of them writes.
export function useChatAdmins() {
  const [admins, setAdmins] = useState<ChatAdmin[]>([]), before = useRef<number | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await api<{ admins: ChatAdmin[] }>('/api/chat', { redirectOnUnauthorized: false }), unread = d.admins.reduce((n, a) => n + a.unread, 0);
      if (before.current !== null && unread > before.current) chime([660, 880, 1175], 0.3);
      before.current = unread; setAdmins(d.admins);
    } catch { /* offline or signed out: try again later */ }
  }, []);
  useEffect(() => {
    void load();
    const live = () => void load(), poll = setInterval(live, 60_000);
    window.addEventListener('chat.live', live);
    return () => { clearInterval(poll); window.removeEventListener('chat.live', live); };
  }, [load]);
  return { admins, unread: admins.reduce((n, a) => n + a.unread, 0) };
}

export function ChatAdminList({ admins, onOpen }: { admins: ChatAdmin[]; onOpen: (a: ChatAdmin) => void }) {
  return <div className="chat-people">{admins.map((a) => <button key={a.id} className={`msg-row ${a.unread ? 'new' : ''}`} onClick={() => onOpen(a)}>
    <span className="msg-row-head"><strong>{a.name}</strong>{a.last && <> · {time(a.last.created_at)}</>}{a.unread > 0 && <span className="pill">{a.unread} new</span>}</span>
    <span className="msg-row-body">{a.last ? `${a.last.admin ? '' : 'You: '}${a.last.body}` : 'Tap to write'}</span>
  </button>)}</div>;
}

export function StaffChat({ admin, onClose }: { admin: ChatAdmin; onClose: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await api<{ messages: ChatMessage[] }>(`/api/chat/${admin.id}`, { redirectOnUnauthorized: false });
      setMessages(d.messages);
      if (d.messages.some((m) => m.admin && !m.seen)) await api(`/api/chat/${admin.id}/seen`, { method: 'POST', body: {}, redirectOnUnauthorized: false });
    } catch { /* keep what's shown; a new message loads it again */ }
  }, [admin.id]);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('chat.live', live); return () => window.removeEventListener('chat.live', live); }, [load]);
  return <Dialog title={`Chat with ${admin.name}`} onClose={onClose}>
    <ChatThread messages={messages} mine="staff" name={admin.name} send={async (body) => { await api(`/api/chat/${admin.id}`, { method: 'POST', body: { body } }); await load(); }} />
    <div className="sheet-actions"><button className="btn big" onClick={onClose}>Back</button></div>
  </Dialog>;
}
