import { useEffect, useMemo, useState } from 'react';
import { api } from '../shared/api';
import { money } from '../shared/format';
import { Panel, Table } from '../shared/ui';

// ---------- Overview: suggestions, and statistics for each item and category ----------
type Tip = { area: 'menu' | 'stock' | 'hours' | 'voids'; level: 'good' | 'info' | 'warn'; title: string; detail: string };
type Item = { id: number; name: string; category: string; price_cents: number; on_menu: boolean; qty: number; revenue_cents: number; orders: number; share: number; prev_qty: number; prev_revenue_cents: number; trend: number | null; per_day: number; voided: number; kitchen_minutes: number | null; has_recipe: boolean; rank: number | null };
type Category = { category: string; items: number; sold_items: number; qty: number; revenue_cents: number; prev_revenue_cents: number; voided: number; share: number; trend: number | null; avg_item_cents: number; top: { name: string; revenue_cents: number } | null };
type Hour = { hour: number; orders: number; revenue_cents: number };
type Data = { days: number; total_cents: number; prev_total_cents: number; orders: number; suggestions: Tip[]; items: Item[]; categories: Category[]; hours: Hour[]; weekdays: { day: string; orders: number; revenue_cents: number }[] };
const AREAS: Record<Tip['area'], string> = { menu: 'Menu', stock: 'Stock & waste', hours: 'Hours & kitchen', voids: 'Voids & discounts' };
const ICON: Record<Tip['level'], string> = { good: '▲', warn: '!', info: 'i' };
const trend = (t: number | null) => t == null ? <span className="muted">new</span> : <span className={t >= 0 ? 'trend-up' : 'trend-down'}>{t >= 0 ? '+' : ''}{t}%</span>;
const hourLabel = (h: number) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`;
type SortKey = 'revenue_cents' | 'qty' | 'trend' | 'per_day' | 'voided' | 'name';

export function OverviewInsights() {
  const [days, setDays] = useState(30), [data, setData] = useState<Data | null>(null), [error, setError] = useState(''), [area, setArea] = useState<Tip['area'] | 'all'>('all');
  const [category, setCategory] = useState(''), [query, setQuery] = useState(''), [sort, setSort] = useState<SortKey>('revenue_cents'), [hover, setHover] = useState<number | null>(null);
  useEffect(() => { let on = true; setError(''); api<Data>(`/api/admin/insights?days=${days}`).then((d) => on && setData(d)).catch((e) => on && setError((e as Error).message)); return () => { on = false; }; }, [days]);
  const tips = (data?.suggestions ?? []).filter((t) => area === 'all' || t.area === area);
  const items = useMemo(() => (data?.items ?? []).filter((i) => (!category || i.category === category) && i.name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : sort === 'trend' ? (b.trend ?? -1e9) - (a.trend ?? -1e9) : (b[sort] as number) - (a[sort] as number)), [data, category, query, sort]);
  const maxHour = Math.max(1, ...(data?.hours ?? []).map((h) => h.orders));
  const sortHead = (key: SortKey, label: string) => <button className={`link sort-head${sort === key ? ' on' : ''}`} onClick={() => setSort(key)}>{label}{sort === key ? ' ↓' : ''}</button>;

  return <>
    <Panel title={<>Suggestions<span className="inv-detail-controls"><label>Period<select value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 14, 30, 60, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}</select></label></span></>} className="suggestions">
      {error && <p className="status error">{error}</p>}
      {!data && !error && <p className="hint">Looking at the numbers…</p>}
      {data && <>
        <p className="hint">{money(data.total_cents)} from {data.orders} orders in the last {data.days} days{data.prev_total_cents ? <>, {trend(Math.round(((data.total_cents - data.prev_total_cents) / data.prev_total_cents) * 100))} on the {data.days} days before</> : ''}.</p>
        <div className="chips inv-detail-tabs">{(['all', 'menu', 'stock', 'hours', 'voids'] as const).map((a) => { const n = a === 'all' ? data.suggestions.length : data.suggestions.filter((t) => t.area === a).length; return <button key={a} className={`chip${area === a ? ' active' : ''}`} onClick={() => setArea(a)}>{a === 'all' ? 'All' : AREAS[a]} ({n})</button>; })}</div>
        <ul className="tips">{tips.map((t, n) => <li key={n} className={`tip ${t.level}`}><span className="tip-icon" aria-label={t.level === 'warn' ? 'Needs attention' : t.level === 'good' ? 'Going well' : 'Idea'}>{ICON[t.level]}</span><div><strong>{t.title}</strong><small className="muted"> · {AREAS[t.area]}</small><p>{t.detail}</p></div></li>)}</ul>
        {!tips.length && <p className="hint">Nothing to suggest here right now.</p>}
      </>}
    </Panel>
    {data && <>
      <Panel title="Busy hours">
        <figure className="inv-chart"><figcaption><strong>Orders by hour of the day</strong><span className="muted"> · {hover != null ? `${hourLabel(hover)}: ${data.hours[hover].orders} orders, ${money(data.hours[hover].revenue_cents)}` : 'hover a bar'}</span></figcaption>
          <svg viewBox="0 0 720 150" role="img" aria-label="Orders by hour of the day" onMouseLeave={() => setHover(null)}>
            <line x1="0" x2="720" y1="128" y2="128" className="inv-axis" />
            {data.hours.map((h) => { const height = (h.orders / maxHour) * 110; return <g key={h.hour} onMouseEnter={() => setHover(h.hour)}><rect x={h.hour * 30} y="0" width="30" height="150" fill="transparent" /><rect x={h.hour * 30 + 5} y={128 - height} width="20" height={height} rx="3" className={`inv-bar${hover === h.hour ? ' on' : ''}`}><title>{`${hourLabel(h.hour)}: ${h.orders} orders`}</title></rect>{h.hour % 3 === 0 && <text x={h.hour * 30 + 15} y="144" textAnchor="middle" className="inv-tick">{hourLabel(h.hour)}</text>}</g>; })}
          </svg></figure>
        <div className="table-wrap"><Table headers={['Day', 'Orders', 'Sales']}>{data.weekdays.map((d) => <tr key={d.day}><td>{d.day}</td><td className="num">{d.orders}</td><td className="num">{money(d.revenue_cents)}</td></tr>)}</Table></div>
      </Panel>
      <Panel title={`Categories · last ${data.days} days`}>
        <div className="table-wrap"><Table headers={['Category', 'Sales', 'Share', 'vs before', 'Sold', 'Items selling', 'Best item', 'Voided']}>
          {data.categories.map((c) => <tr key={c.category} className={`history-row${category === c.category ? ' selected' : ''}`} onClick={() => setCategory(category === c.category ? '' : c.category)}><td>{c.category}</td><td className="num">{money(c.revenue_cents)}</td><td className="num">{c.share}%</td><td className="num">{trend(c.trend)}</td><td className="num">{c.qty}</td><td className="num">{c.sold_items} of {c.items}</td><td>{c.top?.name ?? '—'}</td><td className="num">{c.voided || '—'}</td></tr>)}
        </Table></div>
        <p className="hint">Tap a category to see its items below.</p>
      </Panel>
      <Panel title={<>Every item{category && <> · {category} <button className="link" onClick={() => setCategory('')}>show all</button></>}</>}>
        <div className="inv-detail-filter"><input className="search" type="search" placeholder="Find an item" value={query} onChange={(e) => setQuery(e.target.value)} /><select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category"><option value="">All categories</option>{data.categories.map((c) => <option key={c.category} value={c.category}>{c.category}</option>)}</select></div>
        <div className="table-wrap"><Table headers={['#', sortHead('name', 'Item'), 'Price', sortHead('qty', 'Sold'), sortHead('revenue_cents', 'Sales'), 'Share', sortHead('trend', 'vs before'), sortHead('per_day', 'Per day'), sortHead('voided', 'Voided'), 'Kitchen', 'Stock']}>
          {items.map((i) => <tr key={i.id} className={i.qty === 0 && i.on_menu ? 'muted-row' : ''}><td className="num">{i.rank ?? '—'}</td><td>{i.name}<small className="muted"> · {i.category}{i.on_menu ? '' : ' · off the menu'}</small></td><td className="num">{money(i.price_cents)}</td><td className="num">{i.qty}</td><td className="num">{money(i.revenue_cents)}</td><td className="num">{i.share}%</td><td className="num">{i.qty || i.prev_qty ? trend(i.trend) : '—'}</td><td className="num">{i.per_day}</td><td className="num">{i.voided || '—'}</td><td className="num">{i.kitchen_minutes != null ? `${i.kitchen_minutes} min` : '—'}</td><td>{i.has_recipe ? 'linked' : <span className="muted">no recipe</span>}</td></tr>)}
        </Table></div>
      </Panel>
    </>}
  </>;
}
