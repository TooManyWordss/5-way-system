import React, { useState } from 'react';
import { money, time } from '../shared/format';
import { Panel, Table } from '../shared/ui';
import { tagName } from '../tables/tables';
import type { TableVisit } from '../shared/types';

// Sales & orders → Tables: each party that sat at a table (or had a takeout tab) on this day, with when they came in
// and left, what they ordered, and the table's sales, ingredient cost and profit (see server/sales/table-visits.js).
export function TableVisits({ visits }: { visits: TableVisit[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const total = visits.reduce((t, v) => ({ sales: t.sales + v.sales_cents, profit: t.profit + v.profit_cents, uncosted: t.uncosted + v.uncosted }), { sales: 0, profit: 0, uncosted: 0 });
  return <Panel className="table-visits" title={<>Tables <span className="pill">Tap a row for the order</span></>}>
    {!visits.length ? <p className="empty">No tables were served on this day.</p> : <>
      <p className="hint">{visits.length} {visits.length === 1 ? 'party' : 'parties'} · sales {money(total.sales)} · profit {money(total.profit)}. Profit is the sales without tax, less what the ingredients cost (each stock item’s cost per unit × its recipe amount).{total.uncosted > 0 && ` ${total.uncosted} item${total.uncosted === 1 ? ' has' : 's have'} no cost yet (no recipe, or a stock item without a cost), so the profit counts them as free.`}</p>
      <Table headers={['Table', 'Time in', 'Time out', 'Guests', 'Sales', 'Cost', 'Profit']}>{visits.map(v => <React.Fragment key={v.key}>
        <tr className="receipt" onClick={() => setOpen(open === v.key ? null : v.key)} aria-expanded={open === v.key}>
          <td>{v.table_name}{v.customer_tag && <span className="pill">{tagName(v.customer_tag)}</span>}</td>
          <td>{time(v.time_in)}</td>
          <td>{v.time_out ? <>{time(v.time_out)}{v.minutes != null && <span className="muted"> · {v.minutes} min</span>}</> : <span className="pill void">{v.takeout ? 'not picked up' : 'still seated'}</span>}</td>
          <td className="num">{v.takeout ? '—' : v.guests ?? '—'}</td>
          <td className="num">{money(v.sales_cents)}</td>
          <td className="num">{money(v.cost_cents)}{v.uncosted > 0 && <span className="muted" title={`${v.uncosted} item${v.uncosted === 1 ? '' : 's'} without a cost`}> *</span>}</td>
          <td className={`num ${v.profit_cents < 0 ? 'neg' : ''}`}><strong>{money(v.profit_cents)}</strong></td>
        </tr>
        {open === v.key && <tr className="detail"><td colSpan={7}><ul className="detail-items">
          {v.items.map(i => <li key={i.name}><span>{i.qty} × {i.name}</span><span>{money(i.sales_cents)}</span></li>)}
          <li><span>Receipts {v.receipts.map(r => `#${r}`).join(', ')}</span><span>Tax {money(v.tax_cents)}</span></li>
          <li><strong>Profit</strong><strong>{money(v.sales_cents)} − {money(v.tax_cents)} tax − {money(v.cost_cents)} ingredients = {money(v.profit_cents)}</strong></li>
          {v.uncosted > 0 && <li className="hint">{v.uncosted === 1 ? '1 item has' : `${v.uncosted} items have`} no cost yet, so the profit counts {v.uncosted === 1 ? 'it' : 'them'} as free. Add recipes and stock costs in Inventory to include them.</li>}
        </ul></td></tr>}
      </React.Fragment>)}</Table>
    </>}
  </Panel>;
}
