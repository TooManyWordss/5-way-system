import { requireRole, stationOf } from '../auth/sessions.js';
import { dayRange, localDate, money } from '../core/dates.js';
import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { attachItems, logActivity } from '../sales/orders.js';

// ---------- Cashier shifts ----------
// When the morning cashier hands over, they tap End my shift: the till's shift figures go back to ₱0 for the next
// cashier. The Today panel still shows the whole day, and each shift's own report and orders; the owner sees the
// shift reports for any day. A sale belongs to the shift in which it was paid (an open table, when it was rung up).
const at = "COALESCE(paid_at, created_at)";
const label = (start, n, all) => {
  const name = new Date(start).getHours() < 15 ? 'Morning' : 'Afternoon';
  const same = all.slice(0, n).filter((s) => s.name === name).length;
  return same ? `${name} (${same + 1})` : name;
};

export function shiftReport(date = localDate(), station = 'cashier') {
  const [from, to] = dayRange(date), today = date === localDate(), now = new Date().toISOString();
  const ends = db.prepare('SELECT * FROM shift_ends WHERE station = ? AND ended_at >= ? AND ended_at < ? ORDER BY ended_at').all(station, from, to);
  const starts = [from, ...ends.map((e) => e.ended_at)], shifts = [];
  starts.forEach((start, i) => {
    const end = ends[i]?.ended_at ?? null, until = end ?? (today ? now : to);
    // A day's last shift that nobody ended and nothing was sold in: there was no shift.
    const orders = attachItems(db.prepare(`SELECT * FROM orders WHERE station = ? AND ${at} >= ? AND ${at} < ? ORDER BY ${at} DESC, id DESC`).all(station, start, end ?? to));
    if (!end && !orders.length && !today) return;
    const paid = orders.filter((o) => o.status === 'paid'), sum = (list) => list.reduce((n, o) => n + o.total_cents, 0);
    const by = (m) => sum(paid.filter((o) => o.payment_method === m));
    const cashiers = [...new Set(orders.flatMap((o) => [o.staff_name, o.billed_by_name]).filter(Boolean))];
    const s = {
      // The day's first shift runs from midnight; it's shown from its first sale.
      start, opened_at: i === 0 && orders.length ? orders.at(-1).paid_at ?? orders.at(-1).created_at : start, end, current: today && !end, ended_by: ends[i]?.staff_name ?? null, cashiers,
      revenue_cents: sum(paid), cash_cents: by('cash'), card_cents: by('card'), qr_cents: by('qr'), order_count: paid.length,
      void_count: orders.filter((o) => o.status === 'voided').length, void_cents: sum(orders.filter((o) => o.status === 'voided')),
      open_cents: sum(orders.filter((o) => o.status === 'open')), orders,
    };
    s.minutes = Math.max(0, Math.round((Date.parse(until) - Date.parse(s.opened_at)) / 60000));
    shifts.push(s);
  });
  shifts.forEach((s, i) => { s.name = label(s.opened_at, i, shifts); });
  const total = (k) => shifts.reduce((n, s) => n + s[k], 0);
  return { date, today, shifts, day: { revenue_cents: total('revenue_cents'), cash_cents: total('cash_cents'), card_cents: total('card_cents'), qr_cents: total('qr_cents'), order_count: total('order_count'), void_count: total('void_count'), void_cents: total('void_cents') } };
}

app.get('/api/pos/shifts', (req, res) => res.json(shiftReport(localDate(), stationOf(req, req.query.station))));
app.post('/api/pos/shifts/end', requireRole('pos'), (req, res) => {
  const station = stationOf(req), last = db.prepare('SELECT ended_at FROM shift_ends WHERE station = ? ORDER BY ended_at DESC LIMIT 1').get(station);
  if (last && Date.now() - Date.parse(last.ended_at) < 60_000) return res.status(409).json({ error: 'A shift was just ended. The new shift has already started.' });
  const ended = shiftReport(localDate(), station).shifts.at(-1);
  const now = new Date().toISOString();
  db.prepare('INSERT INTO shift_ends (station, ended_at, staff_id, staff_name) VALUES (?, ?, ?, ?)').run(station, now, req.staff?.id ?? null, req.staff?.name ?? null);
  logActivity(req, 'shift.ended', `${req.staff?.name ?? 'The cashier'} ended the ${ended.name.toLowerCase()} shift: ${money(ended.revenue_cents)} from ${ended.order_count} order${ended.order_count === 1 ? '' : 's'} (cash ${money(ended.cash_cents)}, card ${money(ended.card_cents)}, QR ${money(ended.qr_cents)})`);
  res.locals.codeDetail = `Ended shift · ${money(ended.revenue_cents)}`;
  storeBroadcast(['pos', 'barista', 'admin']).emit('shift.ended');
  res.status(201).json({ ended: { ...ended, end: now, current: false, orders: undefined } });
});
app.get('/api/admin/shift-reports', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date ?? '')) ? String(req.query.date) : localDate();
  res.json(shiftReport(date));
});
