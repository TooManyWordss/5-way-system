import { useState } from 'react';
import { createPortal } from 'react-dom';
import { dateLabel, money, shiftDate, time, todayDate } from '../shared/format';
import { STORE_NAME } from '../shared/store';
import { downloadWorkbook, type Cell } from '../shared/xlsx';
import { paymentLabel } from '../../../dining-domain.js';
import type { CounterSale, DayReport, TableVisit, Tray } from '../shared/types';

// Admin → Table sheet: the café's paper table log, filled in by the system. One row per customer at a table or on a
// takeout tab: Sr No. · Table No. · No. Pax · Waiter · Time in & out · Food in & food out · Food ordered · Total.
// "Food in & out" has a line per order: an additional order later in the meal gets its own in → out.
// Counter sales (no table, no takeout tab) are on the second tab. The Owner and the Developer can print it like the
// paper form (Grand Total, Cashier and Supervisor/Checker signatures, Date and Day) or download it as Excel;
// managers and viewers see it on screen only.
const weekday = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('en-PH', { weekday: 'long' });
const longDate = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
const timeInOut = (v: TableVisit) => `${time(v.time_in)} → ${v.time_out ? time(v.time_out) : v.takeout ? 'not picked up' : 'still seated'}`;
const foodLine = (o: Tray) => `${time(o.food_in)} → ${o.serving ? 'being made' : o.no_prep ? 'at once' : time(o.food_out)}`;
const foodLines = (orders: Tray[]) => orders.map((o, i) => `${i ? 'Additional: ' : ''}${foodLine(o)}`);
const ordered = (items: { name: string; qty: number }[]) => items.map(i => `${i.qty}× ${i.name}`).join(', ');
const tableNo = (v: TableVisit) => v.table_name;
const pax = (v: TableVisit) => (v.takeout ? '—' : String(v.guests ?? '—'));
const waiters = (names: string[]) => names.join(', ') || '—';

export function TableSheet({ report, onDay, canExport, notify }: { report: DayReport | null; onDay: (date: string) => void; canExport: boolean; notify: (m: string) => void }) {
  const [tab, setTab] = useState<'tables' | 'counter'>('tables'), [printing, setPrinting] = useState(false);
  if (!report) return <section className="panel"><p className="empty">Loading the day…</p></section>;
  const visits = [...(report.tableVisits ?? [])].sort((a, b) => (a.time_in < b.time_in ? -1 : 1)), counter = report.counterSales ?? [];
  const tablesTotal = visits.reduce((n, v) => n + v.sales_cents, 0), counterTotal = counter.reduce((n, c) => n + c.total_cents, 0);

  const excel = () => {
    const head: Cell[] = ['Sr No.', 'Table No.', 'No. Pax', 'Waiter', 'Time in & out', 'Food in & food out', 'Food ordered', 'Total'];
    const rows: Cell[][] = visits.map((v, i) => [i + 1, tableNo(v), v.takeout ? '' : v.guests ?? '', waiters(v.waiters), timeInOut(v), foodLines(v.orders).join('; '), ordered(v.items), { peso: v.sales_cents / 100 }]);
    const counterHead: Cell[] = ['Sr No.', 'Receipt #', 'Time', 'Rung up by', 'Food in & food out', 'Items', 'Paid by', 'Total'];
    const counterRows: Cell[][] = counter.map((c, i) => [i + 1, `#${c.label}`, time(c.at), c.staff_name ?? '', foodLine(c), ordered(c.items), paymentLabel(c.payment_method), { peso: c.total_cents / 100 }]);
    const footer = (total: number): Cell[][] => [[], ['', '', '', '', '', '', 'Grand Total', { peso: total / 100 }], ['Date', longDate(report.date)], ['Day', weekday(report.date)]];
    downloadWorkbook(`${STORE_NAME} table sheet ${report.date}`, [
      { name: 'Tables & takeout', rows: [head, ...rows, ...footer(tablesTotal)], widths: [7, 16, 8, 18, 24, 34, 60, 13] },
      { name: 'Counter sales', rows: [counterHead, ...counterRows, ...footer(counterTotal)], widths: [7, 11, 10, 18, 24, 60, 10, 13] },
    ]);
    notify(`Table sheet saved · ${visits.length} table${visits.length === 1 ? '' : 's'}, ${counter.length} counter sale${counter.length === 1 ? '' : 's'}`);
  };
  const print = () => {
    setPrinting(true); document.documentElement.classList.add('printing-report');
    const done = () => { document.documentElement.classList.remove('printing-report'); setPrinting(false); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    window.setTimeout(() => window.print(), 150);
  };

  return <section className="panel table-sheet">
    <div className="day-nav"><button className="btn small" aria-label="Day before" onClick={() => onDay(shiftDate(report.date, -1))}>‹</button><h2>{report.isToday ? 'Today' : dateLabel(report.date)} · {weekday(report.date)}</h2><button className="btn small" aria-label="Day after" disabled={report.isToday} onClick={() => onDay(shiftDate(report.date, 1))}>›</button><input type="date" aria-label="Choose a day" value={report.date} max={todayDate()} onChange={e => e.target.value && onDay(e.target.value)} /></div>
    <div className="ts-head">
      <div className="perf-units">{([['tables', `Tables & takeout (${visits.length})`], ['counter', `Counter sales (${counter.length})`]] as const).map(([id, label]) => <button key={id} className={`chip ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>{label}</button>)}</div>
      {canExport ? <div className="ts-actions"><button className="btn" onClick={print}>Print sheet</button><button className="btn primary" onClick={excel}>Download Excel</button></div>
        : <p className="hint">View only. The owner can print it or download it as Excel.</p>}
    </div>
    {tab === 'tables' ? <SheetTable visits={visits} total={tablesTotal} /> : <CounterTable sales={counter} total={counterTotal} />}
    {printing && createPortal(<PrintedSheet date={report.date} visits={visits} counter={counter} tablesTotal={tablesTotal} counterTotal={counterTotal} />, document.body)}
  </section>;
}

function SheetTable({ visits, total }: { visits: TableVisit[]; total: number }) {
  if (!visits.length) return <p className="empty">No tables or takeouts on this day.</p>;
  return <div className="table-wrap"><table className="ts-table"><thead><tr><th>Sr No.</th><th>Table No.</th><th>No. Pax</th><th>Waiter</th><th>Time in &amp; out</th><th>Food in &amp; food out</th><th>Food ordered</th><th className="num">Total</th></tr></thead>
    <tbody>{visits.map((v, i) => <tr key={v.key}>
      <td>{i + 1}</td><td><strong>{tableNo(v)}</strong></td><td>{pax(v)}</td><td>{waiters(v.waiters)}</td>
      <td className={v.time_out ? '' : 'ts-open'}>{timeInOut(v)}</td>
      <td>{foodLines(v.orders).map((line, n) => <div key={n} className={n ? 'ts-more' : ''}>{line}</div>)}</td>
      <td className="ts-food">{ordered(v.items)}</td>
      <td className="num">{money(v.sales_cents)}{!v.time_out && <div className="muted">not paid yet</div>}</td>
    </tr>)}</tbody>
    <tfoot><tr><td colSpan={7} className="num"><strong>Grand Total</strong></td><td className="num"><strong>{money(total)}</strong></td></tr></tfoot></table></div>;
}

function CounterTable({ sales, total }: { sales: CounterSale[]; total: number }) {
  if (!sales.length) return <p className="empty">No counter sales on this day.</p>;
  return <div className="table-wrap"><table className="ts-table"><thead><tr><th>Sr No.</th><th>Receipt #</th><th>Time</th><th>Rung up by</th><th>Food in &amp; food out</th><th>Items</th><th>Paid by</th><th className="num">Total</th></tr></thead>
    <tbody>{sales.map((c, i) => <tr key={c.label + c.at}><td>{i + 1}</td><td>#{c.label}</td><td>{time(c.at)}</td><td>{c.staff_name ?? '—'}</td><td>{foodLine(c)}</td><td className="ts-food">{ordered(c.items)}</td><td>{paymentLabel(c.payment_method)}</td><td className="num">{money(c.total_cents)}</td></tr>)}</tbody>
    <tfoot><tr><td colSpan={7} className="num"><strong>Grand Total</strong></td><td className="num"><strong>{money(total)}</strong></td></tr></tfoot></table></div>;
}

// On paper: the same columns as the café's form, then the Grand Total, the two signature lines and the Date and Day.
function PrintedSheet({ date, visits, counter, tablesTotal, counterTotal }: { date: string; visits: TableVisit[]; counter: CounterSale[]; tablesTotal: number; counterTotal: number }) {
  const signatures = <div className="ts-sign"><div><span />Print Name &amp; Signature:<br />Cashier</div><div><span />Print Name &amp; Signature:<br />Supervisor/Checker</div><div className="ts-date">Date: {longDate(date)}<br />Day: {weekday(date)}</div></div>;
  return <div className="report-print ts-print">
    <h1>{STORE_NAME} · Table sheet</h1>
    <table><thead><tr><th>Sr No.</th><th>Table No.</th><th>No. Pax</th><th>Waiter</th><th>Time in &amp; out</th><th>Food in &amp; food out</th><th>Food ordered</th><th>Total</th></tr></thead>
      <tbody>{visits.map((v, i) => <tr key={v.key}><td>{i + 1}</td><td>{tableNo(v)}</td><td>{pax(v)}</td><td>{waiters(v.waiters)}</td><td>{timeInOut(v)}</td><td>{foodLines(v.orders).map((l, n) => <div key={n}>{l}</div>)}</td><td>{ordered(v.items)}</td><td>{money(v.sales_cents)}</td></tr>)}
        {!visits.length && <tr><td colSpan={8}>No tables or takeouts on this day.</td></tr>}</tbody>
      <tfoot><tr><td colSpan={7} className="ts-grand">Grand Total:</td><td><strong>{money(tablesTotal)}</strong></td></tr></tfoot></table>
    {signatures}
    {counter.length > 0 && <div className="ts-page">
      <h1>{STORE_NAME} · Counter sales</h1>
      <table><thead><tr><th>Sr No.</th><th>Receipt #</th><th>Time</th><th>Rung up by</th><th>Food in &amp; food out</th><th>Items</th><th>Paid by</th><th>Total</th></tr></thead>
        <tbody>{counter.map((c, i) => <tr key={c.label + c.at}><td>{i + 1}</td><td>#{c.label}</td><td>{time(c.at)}</td><td>{c.staff_name ?? '—'}</td><td>{foodLine(c)}</td><td>{ordered(c.items)}</td><td>{paymentLabel(c.payment_method)}</td><td>{money(c.total_cents)}</td></tr>)}</tbody>
        <tfoot><tr><td colSpan={7} className="ts-grand">Grand Total:</td><td><strong>{money(counterTotal)}</strong></td></tr></tfoot></table>
      {signatures}
    </div>}
  </div>;
}
