import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../shared/api';
import { money, peso, time } from '../shared/format';
import { useCodeRequired } from '../shared/hooks';
import { Dialog, Panel, StaffCode, Table } from '../shared/ui';
import { downloadWorkbook, type Cell } from '../shared/xlsx';

// ---------- Inventory in detail ----------
// For the inventory office (read only) and the inspector, the Developer, owners and managers (who can also set each
// item's cost and reorder level): what each item used and how fast, days left, what to buy, what deliveries and
// waste cost, and how the counts compared with what the system expected.
type Row = { id: number; name: string; unit: string; kind: string; section: string | null; quantity: number; threshold: number; low: boolean; cost_cents: number | null; value_cents: number | null;
  used: number; sold: number; prep: number; wasted: number; per_day: number; days_left: number | null; received: number; deliveries: number; spent_cents: number | null; wasted_cents: number | null;
  counts: number; variance: number; variance_cents: number | null; last_count: string | null; to_buy: number; to_buy_cents: number | null; used_in: string[]; updated_at: string; updated_by: string | null };
type CountRow = { id: number; item_id: number; at: string; actor_name: string | null; actor: string; name: string; unit: string; expected: number; counted: number; variance: number; variance_cents: number | null; note: string | null };
type Data = { days: number; cover: number; totals: Record<string, number>; items: Row[]; counts: CountRow[] };
type Day = { date: string; in: number; out: number; wasted: number; variance: number; level: number };
type ItemData = { item: Row; days: number; series: Day[]; log: { id: number; at: string; kind: string; change: number; quantity_after: number; actor: string; actor_name: string | null; note: string | null }[] };

const KIND_LABEL: Record<string, string> = { added: 'Added', removed: 'Removed', count: 'Counted', received: 'Received', used: 'Used / wasted', edited: 'Edited', sold: 'Sold', house: 'On the house', returned: 'Returned (void)', prep: 'Used in prep', prepped: 'Prepped' };
const ACTOR: Record<string, string> = { pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inspector', admin: 'Admin' };
const cents = (c: number | null | undefined) => c == null ? '—' : money(c);
const qty = (n: number, unit: string) => `${peso(n)} ${unit}`;
const signed = (n: number) => `${n > 0 ? '+' : ''}${peso(n)}`;
const shortDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });
const xCents = (c: number | null): Cell => c == null ? '' : { peso: c / 100 };

// A small one-series chart: bars for an amount per day, or a line for the level at each day's end.
function DayChart({ series, pick, unit, kind, label }: { series: Day[]; pick: (d: Day) => number; unit: string; kind: 'bar' | 'line'; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const w = 640, h = 150, pad = 26, values = series.map(pick), max = Math.max(...values, 0) || 1, step = (w - pad) / Math.max(series.length, 1);
  const y = (v: number) => h - 18 - (v / max) * (h - 30);
  const points = values.map((v, i) => `${pad + step * i + step / 2},${y(v)}`).join(' ');
  const at = hover ?? series.length - 1;
  return <figure className="inv-chart">
    <figcaption><strong>{label}</strong>{series[at] && <span className="muted"> · {shortDay(series[at].date)}: {qty(values[at], unit)}</span>}</figcaption>
    <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label} onMouseLeave={() => setHover(null)}>
      <line x1={pad} x2={w} y1={h - 18} y2={h - 18} className="inv-axis" />
      <text x={pad - 4} y={12} className="inv-tick" textAnchor="end">{peso(max)}</text>
      <text x={pad - 4} y={h - 18} className="inv-tick" textAnchor="end">0</text>
      {kind === 'bar' ? values.map((v, i) => <rect key={i} x={pad + step * i + Math.max(1, step * 0.15)} width={Math.max(2, step * 0.7)} y={y(v)} height={Math.max(0, h - 18 - y(v))} rx={Math.min(4, step * 0.3)} className={`inv-bar${hover === i ? ' on' : ''}`} />)
        : <><polyline points={points} className="inv-line" />{hover != null && <circle cx={pad + step * hover + step / 2} cy={y(values[hover])} r={4} className="inv-dot" />}</>}
      {series.map((d, i) => <rect key={d.date} x={pad + step * i} width={step} y={0} height={h} fill="transparent" onMouseEnter={() => setHover(i)} onTouchStart={() => setHover(i)}><title>{`${shortDay(d.date)}: ${qty(values[i], unit)}`}</title></rect>)}
      {series.length > 0 && <><text x={pad} y={h - 3} className="inv-tick">{shortDay(series[0].date)}</text><text x={w} y={h - 3} className="inv-tick" textAnchor="end">{shortDay(series[series.length - 1].date)}</text></>}
    </svg>
  </figure>;
}

export function InventoryDetails({ canEdit, notify, refresh, staffCode, title = 'Inventory in detail' }: { canEdit: boolean; notify: (text: string) => void; refresh?: number; staffCode?: boolean; title?: string }) {
  const [days, setDays] = useState(30), [cover, setCover] = useState(7), [data, setData] = useState<Data | null>(null), [view, setView] = useState<'items' | 'buy' | 'counts'>('items');
  const [query, setQuery] = useState(''), [filter, setFilter] = useState<'all' | 'low' | 'out' | 'nocost'>('all'), [open, setOpen] = useState<ItemData | null>(null), [editing, setEditing] = useState<Row | null>(null), [code, setCode] = useState('');
  const codeRequired = useCodeRequired(), needCode = !!staffCode && codeRequired;
  const load = useCallback(() => api<Data>(`/api/inventory/insights?days=${days}&cover=${cover}`).then(setData).catch((e) => notify((e as Error).message)), [days, cover, notify]);
  useEffect(() => { void load(); }, [load, refresh]);
  const openItem = async (id: number) => { try { setOpen(await api<ItemData>(`/api/inventory/insights/${id}?days=${days}`)); } catch (e) { notify((e as Error).message); } };
  const shown = useMemo(() => (data?.items ?? []).filter((i) => `${i.name} ${i.section ?? ''}`.toLowerCase().includes(query.toLowerCase()))
    .filter((i) => filter === 'all' || (filter === 'low' && i.low) || (filter === 'out' && i.days_left != null && i.days_left < cover) || (filter === 'nocost' && i.cost_cents == null)), [data, query, filter, cover]);
  const toBuy = (data?.items ?? []).filter((i) => i.to_buy > 0).sort((a, b) => (a.days_left ?? 1e9) - (b.days_left ?? 1e9));
  const t = data?.totals ?? {};

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!editing) return; const f = new FormData(e.currentTarget), cost = String(f.get('cost') ?? '').trim();
    if (needCode && code.length < 4) return notify('Enter your staff code');
    try {
      await api(`/api/inventory/${editing.id}`, { method: 'PATCH', body: { threshold: Number(f.get('threshold')), costCents: cost === '' ? null : Math.round(Number(cost) * 100), ...(needCode ? { staffCode: code } : {}) } });
      notify(`${editing.name} saved`); setEditing(null); setCode(''); void load();
    } catch (err) { notify((err as Error).message); }
  }
  function exportSheet() {
    if (!data) return;
    const stamp = new Date().toLocaleDateString('en-CA');
    downloadWorkbook(`Inventory ${stamp}`, [
      { name: 'To buy', widths: [28, 12, 10, 12, 12, 14, 14], rows: [['Item', 'Buy', 'Unit', 'On hand', 'Days left', 'Cost per unit', 'Estimated cost'], ...toBuy.map((i) => [i.name, i.to_buy, i.unit, i.quantity, i.days_left ?? '', xCents(i.cost_cents), xCents(i.to_buy_cents)])] },
      { name: `Items (${data.days} days)`, widths: [28, 16, 10, 10, 10, 10, 10, 10, 10, 10, 10, 12, 12, 12, 12], rows: [['Item', 'Section', 'Unit', 'On hand', 'Reorder below', 'Used', 'Per day', 'Days left', 'Received', 'Wasted', 'Count difference', 'Cost per unit', 'Stock value', 'Spent', 'Wasted value'],
        ...data.items.map((i) => [i.name, i.section ?? '', i.unit, i.quantity, i.threshold, i.used, i.per_day, i.days_left ?? '', i.received, i.wasted, i.variance, xCents(i.cost_cents), xCents(i.value_cents), xCents(i.spent_cents), xCents(i.wasted_cents)])] },
      { name: 'Counts', widths: [18, 28, 10, 10, 10, 12, 16], rows: [['When', 'Item', 'Expected', 'Counted', 'Difference', 'Value', 'Counted by'], ...data.counts.map((c) => [`${c.at.slice(0, 10)} ${time(c.at)}`, `${c.name} (${c.unit})`, c.expected, c.counted, c.variance, xCents(c.variance_cents), c.actor_name ?? ACTOR[c.actor] ?? c.actor])] },
    ]);
  }

  return <>
    <Panel title={<>{title}<span className="inv-detail-controls"><label>Period<select value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 14, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}</select></label><label>Buy for<select value={cover} onChange={(e) => setCover(Number(e.target.value))}>{[3, 7, 14, 30].map((d) => <option key={d} value={d}>{d} days</option>)}</select></label><button className="btn small" onClick={exportSheet} disabled={!data}>Download Excel</button></span></>} className="inv-details">
      {!canEdit && <p className="hint">View only. The inspector or the Developer changes stock, costs and reorder levels.</p>}
      <div className="tiles">
        <div className="tile"><div className="label">Stock value now</div><div className="value">{cents(t.value_cents)}</div><div className="delta">{t.no_cost ? `${t.no_cost} item${t.no_cost === 1 ? ' has' : 's have'} no cost yet` : 'every item costed'}</div></div>
        <div className="tile"><div className="label">To buy for {cover} days</div><div className="value">{t.to_buy ?? 0} item{t.to_buy === 1 ? '' : 's'}</div><div className="delta">about {cents(t.to_buy_cents)}</div></div>
        <div className="tile"><div className="label">Running out within {cover} days</div><div className="value">{t.running_out ?? 0}</div><div className="delta">{t.low ?? 0} below reorder level</div></div>
        <div className="tile"><div className="label">Deliveries ({days} days)</div><div className="value">{cents(t.spent_cents)}</div></div>
        <div className="tile"><div className="label">Used / wasted ({days} days)</div><div className="value">{cents(t.wasted_cents)}</div></div>
        <div className="tile"><div className="label">Count differences ({days} days)</div><div className="value">{cents(t.variance_cents)}</div><div className="delta">{data?.counts.length ?? 0} counts · counted − expected</div></div>
      </div>
      <div className="chips inv-detail-tabs" role="tablist">{([['items', 'Every item'], ['buy', `To buy (${toBuy.length})`], ['counts', `Expected vs counted (${data?.counts.length ?? 0})`]] as const).map(([id, label]) => <button key={id} role="tab" aria-selected={view === id} className={`chip${view === id ? ' active' : ''}`} onClick={() => setView(id)}>{label}</button>)}</div>
      {view === 'items' && <>
        <div className="inv-detail-filter"><input className="search" type="search" placeholder="Find an item" value={query} onChange={(e) => setQuery(e.target.value)} /><select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Show"><option value="all">All items</option><option value="low">Below reorder level</option><option value="out">Running out within {cover} days</option><option value="nocost">No cost yet</option></select></div>
        <div className="table-wrap"><Table headers={['Item', 'On hand', 'Reorder below', `Used (${days}d)`, 'Per day', 'Days left', 'Received', 'Wasted', 'Count diff.', 'Cost / unit', 'Value', '']}>
          {shown.map((i) => <tr key={i.id} className={`history-row${i.low ? ' inv-low' : ''}`} onClick={() => void openItem(i.id)}>
            <td>{i.name}{i.section && <small className="muted"> · {i.section}</small>}</td><td className="num">{qty(i.quantity, i.unit)}</td><td className="num">{peso(i.threshold)}</td><td className="num">{peso(i.used)}</td><td className="num">{peso(i.per_day)}</td>
            <td className={`num${i.days_left != null && i.days_left < cover ? ' inv-warn' : ''}`}>{i.days_left == null ? '—' : i.days_left}</td><td className="num">{peso(i.received)}</td><td className="num">{peso(i.wasted)}</td><td className={`num${i.variance < 0 ? ' inv-warn' : ''}`}>{i.counts ? signed(i.variance) : '—'}</td>
            <td className="num">{i.cost_cents == null ? <span className="muted">—</span> : cents(i.cost_cents)}</td><td className="num">{cents(i.value_cents)}</td>
            <td className="row-actions">{canEdit && <button className="btn small" onClick={(e) => { e.stopPropagation(); setEditing(i); }}>Edit</button>}</td></tr>)}
        </Table></div>
        <p className="hint">Tap an item for its day-by-day history. Used = sold, used in prep, and used or thrown away. Days left = on hand ÷ average use per day.</p>
      </>}
      {view === 'buy' && <>{toBuy.length ? <div className="table-wrap"><Table headers={['Item', 'Buy', 'On hand', 'Per day', 'Days left', 'Cost / unit', 'Estimated cost']}>
        {toBuy.map((i) => <tr key={i.id} className="history-row" onClick={() => void openItem(i.id)}><td>{i.name}</td><td className="num"><strong>{qty(i.to_buy, i.unit)}</strong></td><td className="num">{qty(i.quantity, i.unit)}</td><td className="num">{peso(i.per_day)}</td><td className="num">{i.days_left ?? '—'}</td><td className="num">{cents(i.cost_cents)}</td><td className="num">{cents(i.to_buy_cents)}</td></tr>)}
        <tr><th colSpan={6}>Estimated total</th><th className="num">{cents(t.to_buy_cents)}</th></tr>
      </Table></div> : <p className="hint">Nothing to buy for the next {cover} days.</p>}
        <p className="hint">Enough for {cover} days at the average use of the last {days} days, plus the reorder level, minus what’s on hand.</p></>}
      {view === 'counts' && (data?.counts.length ? <div className="table-wrap"><Table headers={['When', 'Item', 'Expected', 'Counted', 'Difference', 'Value', 'Counted by']}>
        {data.counts.map((c) => <tr key={c.id} className="history-row" onClick={() => void openItem(c.item_id)}><td>{shortDay(c.at.slice(0, 10))} {time(c.at)}</td><td>{c.name}</td><td className="num">{qty(c.expected, c.unit)}</td><td className="num">{qty(c.counted, c.unit)}</td><td className={`num${c.variance < 0 ? ' inv-warn' : ''}`}>{signed(c.variance)}</td><td className="num">{cents(c.variance_cents)}</td><td>{c.actor_name ?? ACTOR[c.actor] ?? c.actor}</td></tr>)}
      </Table></div> : <p className="hint">No counts in the last {days} days.</p>)}
    </Panel>
    {open && <Dialog title={`${open.item.name} · last ${open.days} days`} onClose={() => setOpen(null)}>
      <div className="inv-item-detail">
        <p className="hint">On hand {qty(open.item.quantity, open.item.unit)} · reorder below {peso(open.item.threshold)}{open.item.cost_cents != null ? ` · ${cents(open.item.cost_cents)} per ${open.item.unit}` : ''}{open.item.used_in?.length ? ` · used in ${open.item.used_in.join(', ')}` : ''}</p>
        <DayChart series={open.series} pick={(d) => d.level} unit={open.item.unit} kind="line" label="Stock at the end of each day" />
        <DayChart series={open.series} pick={(d) => d.out + d.wasted} unit={open.item.unit} kind="bar" label="Used each day" />
        <div className="table-wrap"><Table headers={['When', 'What', 'Change', 'After', 'Who', 'Note']}>
          {open.log.map((l) => <tr key={l.id}><td>{shortDay(l.at.slice(0, 10))} {time(l.at)}</td><td>{KIND_LABEL[l.kind] ?? l.kind}</td><td className="num">{l.kind === 'count' ? `${signed(l.change)} vs expected` : signed(l.change)}</td><td className="num">{peso(l.quantity_after)}</td><td>{l.actor_name ?? ACTOR[l.actor] ?? l.actor}</td><td>{l.note ?? ''}</td></tr>)}
        </Table></div>
        {!open.log.length && <p className="hint">No changes in this period.</p>}
      </div>
      <div className="sheet-actions"><button className="btn" onClick={() => setOpen(null)}>Close</button></div>
    </Dialog>}
    {editing && <Dialog title={`Edit ${editing.name}`} onClose={() => setEditing(null)}><form onSubmit={save}>
      <label>Cost per {editing.unit} (₱)<input name="cost" type="number" min="0" step="0.01" inputMode="decimal" defaultValue={editing.cost_cents == null ? '' : editing.cost_cents / 100} placeholder="Not set" /></label>
      <label>Reorder below ({editing.unit})<input name="threshold" type="number" min="0" step="any" required defaultValue={editing.threshold} /></label>
      {needCode && <StaffCode value={code} onChange={setCode} />}
      <div className="sheet-actions"><button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button><button className="btn primary">Save</button></div>
    </form></Dialog>}
  </>;
}
