import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../shared/api';
import { ChatThread, type ChatMessage } from '../shared/ChatThread';
import { time } from '../shared/format';
import { chime } from '../shared/sound';
import { STORE_NAME } from '../shared/store';
import { Panel } from '../shared/ui';

// ---------- The admin's side of direct chat: only the conversations written to this login ----------
export type Chat = { peer: string; name: string; screen: string; last: { body: string; admin: boolean; created_at: string }; unread: number };

export function useAdminChats() {
  const [chats, setChats] = useState<Chat[]>([]), before = useRef<number | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await api<{ chats: Chat[]; unread: number }>('/api/admin/chat');
      if (before.current !== null && d.unread > before.current) {
        chime([880, 660], 0.25);
        const c = d.chats.find((x) => x.unread);
        if (c && document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(`${STORE_NAME} · ${c.name}`, { body: c.last.body });
      }
      before.current = d.unread; setChats(d.chats);
    } catch { /* try later */ }
  }, []);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('chat.live', live); return () => window.removeEventListener('chat.live', live); }, [load]);
  return { chats, unread: chats.reduce((n, c) => n + c.unread, 0) };
}

const who = (c: Chat) => c.name.endsWith(' tablet') ? c.name : `${c.name} · ${c.screen}`;

export function AdminChat({ chats }: { chats: Chat[] }) {
  const [peer, setPeer] = useState<string | null>(null), [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const open = chats.find((c) => c.peer === peer) ?? null;
  const load = useCallback(async () => {
    if (!peer) return;
    try {
      const d = await api<{ messages: ChatMessage[] }>(`/api/admin/chat/thread?peer=${encodeURIComponent(peer)}`);
      setMessages(d.messages);
      if (d.messages.some((m) => !m.admin && !m.seen)) await api('/api/admin/chat/seen', { method: 'POST', body: { peer } });
    } catch { /* keep what's shown */ }
  }, [peer]);
  useEffect(() => { setMessages(null); void load(); const live = () => void load(); window.addEventListener('chat.live', live); return () => window.removeEventListener('chat.live', live); }, [load]);
  return <Panel title="Chat">
    <p className="hint">Staff write to you here from the 💬 button on their screen. Only you see these conversations; they stay for 30 days.</p>
    {!chats.length ? <p className="empty">No one has written to you yet.</p> : <div className="admin-chat">
      <div className="chat-people">{chats.map((c) => <button key={c.peer} className={`msg-row ${c.unread ? 'new' : ''} ${c.peer === peer ? 'open' : ''}`} aria-pressed={c.peer === peer} onClick={() => setPeer(c.peer)}>
        <span className="msg-row-head"><strong>{who(c)}</strong> · {time(c.last.created_at)}{c.unread > 0 && <span className="pill">{c.unread} new</span>}</span>
        <span className="msg-row-body">{c.last.admin ? 'You: ' : ''}{c.last.body}</span>
      </button>)}</div>
      {open ? <section className="admin-chat-open"><h3>{who(open)}</h3><ChatThread key={open.peer} messages={messages} mine="admin" name={open.name} send={async (body) => { await api('/api/admin/chat', { method: 'POST', body: { peer: open.peer, body } }); await load(); }} /></section> : <p className="empty">Choose a conversation.</p>}
    </div>}
  </Panel>;
}
