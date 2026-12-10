import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import { chime } from '../shared/sound';
import { STORE_NAME } from '../shared/store';
import { Dialog, Panel, Table } from '../shared/ui';

// ---------- Menu prices rise 10% every 6 months ----------
// Everyone with admin access gets a pop-up when it happens; the Developer or an owner can undo it for 48 hours.
type RiseItem = { menu_item_id: number; name: string; category: string; old_cents: number; new_cents: number };
type Rise = { id: number; at: string; percent: number; due_date: string; reverted_at: string | null; reverted_by: string | null; kept_count: number | null; items: RiseItem[]; revert_until: string; can_revert: boolean; seen: boolean };
type Data = { next: string; percent: number; revertHours: number; mayRevert: boolean; developer: boolean; rises: Rise[] };
const when = (iso: string) => `${new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} ${time(iso)}`;
const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });

function usePriceRise() {
  const [data, setData] = useState<Data | null>(null);
  const load = useCallback(async () => { try { setData(await api<Data>('/api/admin/price-rise')); } catch { /* try later */ } }, []);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('pricerise.live', live); return () => window.removeEventListener('pricerise.live', live); }, [load]);
  return { data, load };
}

async function revert(rise: Rise, notify: (t: string) => void, done: () => void) {
  if (!confirm(`Put all ${rise.items.length} prices back to what they were before the ${rise.percent}% rise?`)) return;
  try { const r = await api<{ back: number; kept: number }>(`/api/admin/price-rise/${rise.id}/revert`, { method: 'POST', body: {} }); notify(`${r.back} prices put back${r.kept ? `; ${r.kept} changed since were left as they are` : ''}`); done(); }
  catch (e) { notify((e as Error).message); }
}

// The pop-up, on every page of the admin panel, until this login presses "Got it".
export function PriceRiseAlert({ notify }: { notify: (t: string) => void }) {
  const { data, load } = usePriceRise(), [busy, setBusy] = useState(false);
  const rise = data?.rises.find((r) => !r.seen);
  useEffect(() => { if (!rise) return; chime([523, 659, 784], 0.3); if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(`${STORE_NAME} · menu prices ${rise.reverted_at ? 'put back' : `up ${rise.percent}%`}`, { body: `${rise.items.length} items` }); }, [rise?.id, rise?.reverted_at]);
  if (!rise) return null;
  const seen = async () => { setBusy(true); try { await api(`/api/admin/price-rise/${rise.id}/seen`, { method: 'POST', body: {} }); await load(); } finally { setBusy(false); } };
  return <Dialog title={rise.reverted_at ? 'The price rise was undone' : `Menu prices went up ${rise.percent}%`} onClose={() => void seen()}>
    {rise.reverted_at ? <p className="confirm-text">{rise.reverted_by} put the old prices back on {when(rise.reverted_at)}{rise.kept_count ? ` (${rise.kept_count} items changed since were left as they are)` : ''}.</p>
      : <><p className="confirm-text">On {when(rise.at)} every item on the menu went up {rise.percent}%, rounded up to the whole peso ({rise.items.length} items). The next rise is on {day(data!.next)}.</p>
        <p className="hint">{rise.can_revert ? `You can undo it until ${when(rise.revert_until)}.` : data!.mayRevert ? 'It can no longer be undone.' : 'The developer or an owner can undo it within 48 hours.'}</p></>}
    <div className="price-rise-list"><Table headers={['Item', 'Before', 'Now']}>{rise.items.slice(0, 200).map((i) => <tr key={i.menu_item_id}><td>{i.name}<small className="muted"> · {i.category}</small></td><td className="num">{money(i.old_cents)}</td><td className="num">{money(rise.reverted_at ? i.old_cents : i.new_cents)}</td></tr>)}</Table></div>
    <div className="sheet-actions">{rise.can_revert && <button className="btn danger-outline" onClick={() => void revert(rise, notify, () => void load())}>Undo the price rise</button>}<button className="btn primary" disabled={busy} onClick={() => void seen()}>Got it</button></div>
  </Dialog>;
}

// Tables & menu: when the next rise is, past rises, and (for the Developer) moving the date.
export function PriceRisePanel({ notify }: { notify: (t: string) => void }) {
  const { data, load } = usePriceRise(), [date, setDate] = useState('');
  if (!data) return null;
  async function move() {
    if (!date) return;
    if (date <= new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }) && !confirm(`That date is today or earlier: every menu price goes up ${data!.percent}% right now. Continue?`)) return;
    try { const r = await api<{ next: string; rose: number | null }>('/api/admin/price-rise/next', { method: 'PUT', body: { date } }); notify(r.rose ? `Prices went up ${data!.percent}%. Next rise: ${day(r.next)}` : `Next price rise: ${day(r.next)}`); setDate(''); void load(); }
    catch (e) { notify((e as Error).message); }
  }
  return <Panel title="Automatic price rise">
    <p>Every 6 months every item on the menu goes up <strong>{data.percent}%</strong> (rounded up to the whole peso). Next: <strong>{day(data.next)}</strong>.</p>
    <p className="hint">Everyone with admin access is told. The developer or an owner can undo a rise within {data.revertHours} hours.</p>
    {data.developer && <div className="staff-form"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Next price rise" /><span /><button className="btn" onClick={() => void move()} disabled={!date}>Change the date</button></div>}
    {data.rises.length > 0 && <Table headers={['When', 'Items', 'Status', '']}>{data.rises.map((r) => <tr key={r.id}><td>{when(r.at)}</td><td className="num">{r.items.length}</td><td>{r.reverted_at ? `Undone by ${r.reverted_by}` : `+${r.percent}%`}</td><td>{r.can_revert && <button className="btn small danger-outline" onClick={() => void revert(r, notify, () => void load())}>Undo</button>}</td></tr>)}</Table>}
  </Panel>;
}
