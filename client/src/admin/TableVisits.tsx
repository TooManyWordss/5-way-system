import React, { useState } from 'react';
import { money, time } from '../shared/format';
import { Panel, Table } from '../shared/ui';
import { tagName } from '../tables/tables';
import type { TableVisit } from '../shared/types';

// Sales & orders → Tables. Every table as a card with its day: customers, guests, sales, profit and the average stay,
// so the tables can be compared side by side. Tapping one lists each customer (party) who sat there: time in and out,
// what they had, the profit from them, and the table's totals. All takeout tabs are grouped as one "Takeout" card.
// Profit = sales without tax, less what the ingredients cost (see server/sales/table-visits.js).
type Group = { name: string; visits: TableVisit[]; customers: number; guests: number; sales: number; tax: number; cost: number; profit: number; uncosted: number; stay: number | null; seated: number };
const groupOf = (v: TableVisit) => (v.takeout ? 'Takeout' : v.table_name);
function summarise(name: string, visits: TableVisit[]): Group {
  const stays = visits.filter(v => v.minutes != null).map(v => v.minutes!);
  return {
    name, visits: [...visits].sort((a, b) => (a.time_in < b.time_in ? -1 : 1)), customers: visits.length,
    guests: visits.reduce((n, v) => n + (v.takeout ? 0 : v.guests ?? 0), 0), sales: visits.reduce((n, v) => n + v.sales_cents, 0),
    tax: visits.reduce((n, v) => n + v.tax_cents, 0), cost: visits.reduce((n, v) => n + v.cost_cents, 0), profit: visits.reduce((n, v) => n + v.profit_cents, 0),
    uncosted: visits.reduce((n, v) => n + v.uncosted, 0), stay: stays.length ? Math.round(stays.reduce((a, b) => a + b, 0) / stays.length) : null,
    seated: visits.filter(v => !v.time_out).length,
  };
}
const minutes = (m: number | null) => (m == null ? '—' : m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`);
const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export function TableVisits({ visits, tableNames = [] }: { visits: TableVisit[]; tableNames?: string[] }) {
  const [picked, setPicked] = useState<string | null>(null), [sort, setSort] = useState<'table' | 'profit'>('table'), [open, setOpen] = useState<string | null>(null);
  const byName = new Map<string, TableVisit[]>();
  for (const name of tableNames) byName.set(name, []); // tables nobody sat at still show, for comparing
  for (const v of visits) byName.set(groupOf(v), [...(byName.get(groupOf(v)) ?? []), v]);
  const groups = [...byName].map(([name, list]) => summarise(name, list))
    .sort((a, b) => sort === 'profit' ? b.profit - a.profit || natural(a.name, b.name) : (a.name === 'Takeout' ? 1 : b.name === 'Takeout' ? -1 : natural(a.name, b.name)));
  const all = summarise('All tables', visits), chosen = groups.find(g => g.name === picked) ?? null;

  return <Panel className="table-visits" title={<>Tables <span className="pill">Tap a table for its customers</span></>}>
    <div className="tv-total">
      <span><strong>{all.customers}</strong> customer{all.customers === 1 ? '' : 's'}</span><span><strong>{all.guests}</strong> guests</span>
      <span>Sales <strong>{money(all.sales)}</strong></span><span>Cost <strong>{money(all.cost)}</strong></span>
      <span>Profit <strong className={all.profit < 0 ? 'neg' : ''}>{money(all.profit)}</strong></span><span>Average stay <strong>{minutes(all.stay)}</strong></span>
    </div>
    <div className="perf-units tv-sort">{(['table', 'profit'] as const).map(s => <button key={s} className={`chip ${sort === s ? 'active' : ''}`} onClick={() => setSort(s)}>{s === 'table' ? 'By table' : 'Most profit first'}</button>)}</div>
    <div className="tv-cards">{groups.map(g => <button key={g.name} type="button" className={`tv-card ${picked === g.name ? 'active' : ''} ${g.customers ? '' : 'empty'}`} aria-pressed={picked === g.name} onClick={() => { setPicked(picked === g.name ? null : g.name); setOpen(null); }}>
      <span className="tv-name">{g.name}{g.seated > 0 && <span className="pill void">{g.name === 'Takeout' ? `${g.seated} waiting` : 'seated now'}</span>}</span>
      {g.customers ? <>
        <span className="tv-profit"><span>Profit</span><strong className={g.profit < 0 ? 'neg' : ''}>{money(g.profit)}</strong></span>
        <span className="tv-line">{g.customers} customer{g.customers === 1 ? '' : 's'}{g.name === 'Takeout' ? '' : ` · ${g.guests} guests`}</span>
        <span className="tv-line">Sales {money(g.sales)}{g.stay != null && ` · stay ${minutes(g.stay)}`}</span>
      </> : <span className="tv-line muted">No customers</span>}
    </button>)}</div>

    {chosen && <section className="tv-detail" aria-label={`${chosen.name} customers`}>
      <h3>{chosen.name} <button className="link" onClick={() => setPicked(null)}>Close</button></h3>
      {!chosen.customers ? <p className="empty">Nobody sat at {chosen.name} on this day.</p> : <>
        <Table headers={['Customer', 'Time in', 'Time out', 'Stayed', 'Guests', 'Sales', 'Cost', 'Profit']}>{chosen.visits.map((v, n) => <React.Fragment key={v.key}>
          <tr className="receipt" onClick={() => setOpen(open === v.key ? null : v.key)} aria-expanded={open === v.key}>
            <td>{v.takeout ? v.table_name : `Customer ${n + 1}`}{v.customer_tag && <span className="pill">{tagName(v.customer_tag)}</span>}</td>
            <td>{time(v.time_in)}</td>
            <td>{v.time_out ? time(v.time_out) : <span className="pill void">{v.takeout ? 'not picked up' : 'still seated'}</span>}</td>
            <td>{minutes(v.minutes)}</td>
            <td className="num">{v.takeout ? '—' : v.guests ?? '—'}</td>
            <td className="num">{money(v.sales_cents)}</td>
            <td className="num">{money(v.cost_cents)}{v.uncosted > 0 && <span className="muted" title={`${v.uncosted} item${v.uncosted === 1 ? '' : 's'} without a cost`}> *</span>}</td>
            <td className={`num ${v.profit_cents < 0 ? 'neg' : ''}`}><strong>{money(v.profit_cents)}</strong></td>
          </tr>
          {open === v.key && <tr className="detail"><td colSpan={8}><ul className="detail-items">
            {v.items.map(i => <li key={i.name}><span>{i.qty} × {i.name}</span><span>{money(i.sales_cents)}</span></li>)}
            <li><span>Receipts {v.receipts.map(r => `#${r}`).join(', ')}</span><span>Tax {money(v.tax_cents)}</span></li>
            <li><strong>Profit</strong><strong>{money(v.sales_cents)} − {money(v.tax_cents)} tax − {money(v.cost_cents)} ingredients = {money(v.profit_cents)}</strong></li>
          </ul></td></tr>}
        </React.Fragment>)}
          <tr className="tv-sum"><td><strong>{chosen.name} total</strong></td><td colSpan={2}>{chosen.customers} customer{chosen.customers === 1 ? '' : 's'}</td><td>avg {minutes(chosen.stay)}</td>
            <td className="num">{chosen.name === 'Takeout' ? '—' : chosen.guests}</td><td className="num"><strong>{money(chosen.sales)}</strong></td><td className="num"><strong>{money(chosen.cost)}</strong></td>
            <td className={`num ${chosen.profit < 0 ? 'neg' : ''}`}><strong>{money(chosen.profit)}</strong></td></tr>
        </Table>
        <p className="hint">Tap a customer for what they ordered. {chosen.name} took {money(chosen.sales)}, of which {money(chosen.tax)} is tax and {money(chosen.cost)} went on ingredients: {money(chosen.profit)} profit.</p>
      </>}
    </section>}

    <p className="hint">Profit is the sales without tax, less what the ingredients cost (each stock item’s cost per unit × its recipe amount, at today’s costs).{all.uncosted > 0 && ` ${all.uncosted} item${all.uncosted === 1 ? ' has' : 's have'} no cost yet (no recipe, or a stock item without a cost, marked *), so the profit counts ${all.uncosted === 1 ? 'it' : 'them'} as free. Add recipes and stock costs in Inventory to make it exact.`}</p>
  </Panel>;
}
