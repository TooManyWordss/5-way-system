import { requireRole, SELLERS, stationOf } from '../auth/sessions.js';
import { dayRange, money } from '../core/dates.js';
import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { getSetting, setSetting } from '../core/settings.js';
import { logActivity } from '../sales/orders.js';
import { codeTaken, isCode, setCode } from '../staff/codes.js';
import { openTableOrders } from '../tables/routes.js';
export { initRemitSchema } from './schema.js';

// ---------- Shifts and the end-of-shift remit ----------
// Each person works one or more shifts the owner sets (Morning 10 AM–3 PM, Afternoon 3 PM–12 AM…), on the days
// the owner picks. Before a shift ends, the till reminds the cashier to stop new sales (the cutoff) so the count
// happens inside paid hours. The remit: the cashier counts the drawer by denomination; the till shows what the
// sales say should be there (cash taken since the last remit: there's no float), the difference, and whether it's
// within the tolerance. A Remit Verifier (or the owner) signs it off; with no verifier on duty it waits for the
// owner. Minutes past the shift's end are recorded as overtime, and the cashier can flag what slowed them down.

// Denominations counted, in centavos: bills, then coins.
export const DENOMINATIONS = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 100, 25, 5, 1];
export const FLAGS = {
  rush: 'A rush right before my shift ended',
  queue: 'Customers still ordering at cutoff',
  no_verifier: 'No verifier around to sign off',
  coins: 'Not enough change or coins',
  card: 'Card / QR payments didn’t match',
  voids: 'Voids or corrections to sort out',
  tables: 'Open tables to hand over',
  tired: 'Too tired to count carefully',
  other: 'Something else',
};
const DEFAULT_SHIFTS = [{ id: 'morning', name: 'Morning', start: '10:00', end: '15:00' }, { id: 'afternoon', name: 'Afternoon', start: '15:00', end: '24:00' }];
const read = (key, fallback) => { try { return JSON.parse(getSetting(key, 'null')) ?? fallback; } catch { return fallback; } };
export const shiftTemplates = () => read('shift_templates', DEFAULT_SHIFTS);
export const remitRules = () => ({ cutoffMinutes: Number(getSetting('remit_cutoff_minutes', '20')), toleranceCents: Number(getSetting('remit_tolerance_cents', '5000')) });
const HHMM = /^([01]\d|2[0-4]):([0-5]\d)$/;
const minutesOf = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const staffShifts = (s) => { try { const l = JSON.parse(s?.shifts ?? '[]'); return Array.isArray(l) ? l : []; } catch { return []; } };

// The shift someone is on now. A shift that has ended stays "current" until its remit is in (up to four hours), so
// the reminder doesn't vanish when the next shift starts; before any has started, the one starting within the hour.
// One person's back-to-back shifts (Morning then Afternoon) count as one long shift: they remit once, at the end.
// Without a person (a till signed in with the shared PIN), the café's shifts, each remitted on its own.
export function currentShift(staff, now = new Date(), remitted = () => false) {
  const templates = shiftTemplates(), mine = staff ? staffShifts(staff) : templates.map((t) => ({ shift: t.id, days: [] }));
  let windows = [];
  for (const back of [1, 0]) {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    for (const a of mine) {
      const t = templates.find((x) => x.id === a.shift);
      if (!t || (Array.isArray(a.days) && a.days.length && !a.days.includes(base.getDay()))) continue;
      const start = new Date(base.getTime() + minutesOf(t.start) * 60000);
      let endMin = minutesOf(t.end); if (endMin <= minutesOf(t.start)) endMin += 24 * 60;
      windows.push({ name: t.name, start, end: new Date(base.getTime() + endMin * 60000) });
    }
  }
  windows.sort((a, b) => a.start - b.start);
  if (staff) windows = windows.reduce((list, w) => { const last = list.at(-1); if (last && w.start <= last.end) { if (w.end > last.end) { last.end = w.end; last.name = `${last.name} + ${w.name}`; } } else list.push({ ...w }); return list; }, []);
  const started = windows.find((w) => w.start <= now && now <= new Date(w.end.getTime() + 4 * 3600000) && (now <= w.end || !remitted(w)));
  return started ?? windows.find((w) => w.start > now && w.start - now <= 3600000) ?? null;
}
// Has this till been remitted since shortly before the shift's end?
const remittedFor = (station) => (w) => !!db.prepare('SELECT 1 FROM remits WHERE station = ? AND period_to >= ?').get(station, new Date(w.end.getTime() - 2 * 3600000).toISOString());

// What the drawer should hold: cash taken on this till since its last remit (since the start of the day if none).
function drawer(station, to = new Date().toISOString()) {
  const last = db.prepare('SELECT period_to FROM remits WHERE station = ? ORDER BY period_to DESC LIMIT 1').get(station);
  const from = last?.period_to ?? dayRange()[0];
  const rows = db.prepare(`SELECT payment_method, COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents FROM orders
    WHERE station = ? AND status = 'paid' AND COALESCE(paid_at, created_at) > ? AND COALESCE(paid_at, created_at) <= ? GROUP BY payment_method`).all(station, from, to);
  const sum = (m) => rows.find((r) => r.payment_method === m)?.cents ?? 0;
  return { from, to, expected_cents: sum('cash'), card_cents: sum('card'), qr_cents: sum('qr'), sale_count: rows.reduce((n, r) => n + r.n, 0) };
}
const staffRow = (req) => req.staff?.id ? db.prepare('SELECT * FROM staff WHERE id = ?').get(req.staff.id) : null;
const iso = (d) => d?.toISOString() ?? null;

// For the cutoff reminder on the till and the waiters' tablets.
app.get('/api/remit/shift', requireRole(...SELLERS), (req, res) => {
  const done = remittedFor(stationOf(req)), shift = currentShift(staffRow(req), new Date(), done), { cutoffMinutes } = remitRules();
  res.json({ who: req.staff?.name ?? null, shift: shift && { name: shift.name, start: iso(shift.start), end: iso(shift.end) }, cutoffAt: shift && iso(new Date(shift.end.getTime() - cutoffMinutes * 60000)), cutoffMinutes, remitted: !!shift && done(shift) });
});

app.get('/api/remit/preview', requireRole('pos'), (req, res) => {
  const station = stationOf(req), now = new Date(), shift = currentShift(staffRow(req), now, remittedFor(station));
  res.json({ ...drawer(station, now.toISOString()), ...remitRules(), who: req.staff?.name ?? null, shift: shift && { name: shift.name, start: iso(shift.start), end: iso(shift.end) },
    overtime_minutes: shift ? Math.max(0, Math.round((now - shift.end) / 60000)) : 0, open_tables: new Set(openTableOrders().filter((o) => o.status === 'open').map((o) => o.table_id)).size,
    denominations: DENOMINATIONS, flags: FLAGS, verifiers: db.prepare('SELECT COUNT(*) AS n FROM staff WHERE active = 1 AND remit_verifier = 1').get().n });
});

// A Remit Verifier's code: anyone the owner made a verifier, whatever their screens. Not the cashier's own.
function verifierByCode(code) {
  if (!isCode(code)) return null;
  return db.prepare('SELECT id, name FROM staff WHERE active = 1 AND (remit_verifier = 1 OR owner = 1) AND code = ?').get(code) ?? null;
}

app.post('/api/remits', requireRole('pos'), (req, res) => {
  const b = req.body ?? {}, station = stationOf(req), now = new Date();
  const counts = {};
  for (const d of DENOMINATIONS) {
    const n = b.denominations?.[d] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > 10000) return res.status(400).json({ error: 'Enter how many of each bill and coin (0 or more)' });
    if (n) counts[d] = n;
  }
  const counted = DENOMINATIONS.reduce((t, d) => t + d * (counts[d] ?? 0), 0), cash = drawer(station, now.toISOString());
  const difference = counted - cash.expected_cents, { toleranceCents } = remitRules();
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
  if (Math.abs(difference) > toleranceCents && !note) return res.status(400).json({ error: `The count is ${difference > 0 ? 'over' : 'short'} by ${money(Math.abs(difference))}. Count again, or explain the difference in the note.`, needsNote: true });
  const flags = Array.isArray(b.flags) ? [...new Set(b.flags.filter((f) => f in FLAGS))] : [];
  const flagNote = typeof b.flagNote === 'string' ? b.flagNote.trim().slice(0, 300) : '';
  const checklist = Object.fromEntries(Object.entries(b.checklist ?? {}).filter(([k, v]) => /^[a-z_]{1,30}$/.test(k) && typeof v === 'boolean').slice(0, 12));
  let verifier = null;
  if (b.verifierCode) {
    verifier = verifierByCode(String(b.verifierCode));
    if (!verifier) return res.status(403).json({ error: 'That isn’t a Remit Verifier’s code', badVerifier: true });
    if (req.staff?.id && verifier.id === req.staff.id) return res.status(403).json({ error: 'Someone else has to verify your remit', badVerifier: true });
  }
  const me = staffRow(req), shift = currentShift(me, now, remittedFor(station)), overtime = shift ? Math.max(0, Math.round((now - shift.end) / 60000)) : 0;
  const id = Number(db.prepare(`INSERT INTO remits (station, staff_id, staff_name, shift_name, shift_end, period_from, period_to, expected_cents, counted_cents, difference_cents,
      denominations, card_cents, qr_cents, sale_count, checklist, note, flags, flag_note, overtime_minutes, status, verified_by, verified_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    station, req.staff?.id ?? null, req.staff?.name ?? null, shift?.name ?? null, iso(shift?.end), cash.from, cash.to, cash.expected_cents, counted, difference,
    JSON.stringify(counts), cash.card_cents, cash.qr_cents, cash.sale_count, JSON.stringify(checklist), note || null, JSON.stringify(flags), flagNote || null, overtime,
    verifier ? 'verified' : 'pending', verifier?.name ?? null, verifier ? now.toISOString() : null, now.toISOString()).lastInsertRowid);
  const who = req.staff?.name ?? 'The cashier';
  logActivity(req, 'remit.submitted', `${who} remitted ${money(counted)} (sales say ${money(cash.expected_cents)}, ${difference === 0 ? 'exact' : `${difference > 0 ? 'over' : 'short'} ${money(Math.abs(difference))}`})${verifier ? `, verified by ${verifier.name}` : ', waiting for the owner'}${overtime ? ` · ${overtime} min past shift end` : ''}`);
  res.locals.codeDetail = `Remit ${money(counted)}`;
  storeBroadcast(['admin']).emit('remits.updated');
  res.status(201).json(remitOut(db.prepare('SELECT * FROM remits WHERE id = ?').get(id)));
});

const remitOut = (r) => ({ ...r, denominations: JSON.parse(r.denominations), checklist: JSON.parse(r.checklist), flags: JSON.parse(r.flags) });

// ---------- The owner: remits, shifts, verifiers ----------
app.get('/api/admin/remits', (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 14)), since = new Date(Date.now() - days * 86400000).toISOString();
  const remits = db.prepare('SELECT * FROM remits WHERE created_at >= ? OR status = ? ORDER BY created_at DESC LIMIT 300').all(since, 'pending').map(remitOut);
  // The last 7 days, for the weekly look at what slows remits down.
  const week = new Date(Date.now() - 7 * 86400000).toISOString(), recent = remits.filter((r) => r.created_at >= week);
  const flagCounts = Object.fromEntries(Object.keys(FLAGS).map((f) => [f, recent.filter((r) => r.flags.includes(f)).length]));
  const { toleranceCents } = remitRules();
  res.json({ remits, flags: FLAGS, week: { remits: recent.length, flagCounts, overtimeMinutes: recent.reduce((n, r) => n + r.overtime_minutes, 0), overTolerance: recent.filter((r) => Math.abs(r.difference_cents) > toleranceCents).length, pending: remits.filter((r) => r.status === 'pending').length, notes: recent.filter((r) => r.flag_note).map((r) => ({ at: r.created_at, who: r.staff_name, note: r.flag_note })) } });
});
app.post('/api/admin/remits/:id/verify', (req, res) => {
  const r = db.prepare('SELECT * FROM remits WHERE id = ?').get(Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'Remit not found' });
  if (r.status === 'verified') return res.status(409).json({ error: `Already verified by ${r.verified_by}` });
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
  db.prepare("UPDATE remits SET status = 'verified', verified_by = ?, verified_at = ?, verify_note = ? WHERE id = ?").run(req.staff?.name ?? 'Owner', new Date().toISOString(), note || null, r.id);
  logActivity(req, 'remit.verified', `${req.staff?.name ?? 'Owner'} verified ${r.staff_name ?? 'the cashier'}’s remit of ${money(r.counted_cents)}${note ? `: ${note}` : ''}`);
  res.json(remitOut(db.prepare('SELECT * FROM remits WHERE id = ?').get(r.id)));
});

app.get('/api/admin/shifts', (req, res) => {
  const staff = db.prepare('SELECT id, name, role, roles, remit_verifier, shifts, code IS NOT NULL AS has_code FROM staff WHERE active = 1 ORDER BY name').all()
    .map((s) => ({ ...s, shifts: staffShifts(s), remit_verifier: !!s.remit_verifier, has_code: !!s.has_code }));
  res.json({ templates: shiftTemplates(), ...remitRules(), staff });
});
app.put('/api/admin/shifts', (req, res) => {
  const { templates, cutoffMinutes, toleranceCents } = req.body ?? {};
  if (!Array.isArray(templates) || !templates.length || templates.length > 12) return res.status(400).json({ error: 'Keep 1 to 12 shifts' });
  const clean = [];
  for (const t of templates) {
    const name = typeof t?.name === 'string' ? t.name.trim() : '';
    if (!name || name.length > 30) return res.status(400).json({ error: 'Each shift needs a name (up to 30 characters)' });
    if (!HHMM.test(t.start ?? '') || !HHMM.test(t.end ?? '') || minutesOf(t.start) >= 24 * 60) return res.status(400).json({ error: `Enter ${name}’s start and end as times` });
    if (t.start === t.end) return res.status(400).json({ error: `${name} starts and ends at the same time` });
    const id = typeof t.id === 'string' && /^[a-z0-9-]{1,40}$/.test(t.id) ? t.id : `shift-${Date.now().toString(36)}-${clean.length}`;
    clean.push({ id, name, start: t.start, end: t.end });
  }
  if (!Number.isInteger(cutoffMinutes) || cutoffMinutes < 0 || cutoffMinutes > 120) return res.status(400).json({ error: 'The cutoff is 0 to 120 minutes' });
  if (!Number.isInteger(toleranceCents) || toleranceCents < 0 || toleranceCents > 100000) return res.status(400).json({ error: 'The tolerance is ₱0 to ₱1,000' });
  setSetting('shift_templates', JSON.stringify(clean));
  setSetting('remit_cutoff_minutes', String(cutoffMinutes));
  setSetting('remit_tolerance_cents', String(toleranceCents));
  logActivity(req, 'shifts.updated', `Shifts: ${clean.map((t) => `${t.name} ${t.start}–${t.end}`).join(', ')} · cutoff ${cutoffMinutes} min · tolerance ${money(toleranceCents)}`);
  storeBroadcast(['pos', 'barista']).emit('shifts.updated');
  res.json({ templates: clean, ...remitRules() });
});
app.put('/api/admin/staff/:id/shifts', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Staff member not found' });
  const ids = new Set(shiftTemplates().map((t) => t.id)), list = req.body?.shifts;
  if (!Array.isArray(list) || list.length > 12 || list.some((a) => !ids.has(a?.shift) || !Array.isArray(a.days) || a.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) return res.status(400).json({ error: 'Choose shifts and days' });
  const verifier = req.body?.verifier;
  if (typeof verifier !== 'boolean') return res.status(400).json({ error: 'Say whether they are a Remit Verifier' });
  db.prepare('UPDATE staff SET shifts = ?, remit_verifier = ? WHERE id = ?').run(JSON.stringify(list.map((a) => ({ shift: a.shift, days: [...new Set(a.days)].sort() }))), verifier ? 1 : 0, s.id);
  logActivity(req, 'staff.shifts', `${s.name}: ${list.length ? `${list.length} shift${list.length === 1 ? '' : 's'}` : 'no set shifts'}${verifier ? ' · Remit Verifier' : ''}`);
  storeBroadcast(['pos', 'barista']).emit('shifts.updated');
  res.json({ ok: true });
});
// Someone who only verifies remits (a manager): no screens, just their code.
app.post('/api/admin/verifiers', (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '', code = String(req.body?.code ?? '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Enter their name' });
  if (!isCode(code)) return res.status(400).json({ error: 'The code is 4 to 6 digits' });
  if (codeTaken(code)) return res.status(409).json({ error: 'Someone else already has that code' });
  if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) return res.status(400).json({ error: `${name} is already on the staff list. Tick Remit Verifier next to their name instead.` });
  const id = Number(db.prepare("INSERT INTO staff (name, role, roles, active, created_at, remit_verifier) VALUES (?, 'verifier', 'verifier', 1, ?, 1)").run(name, new Date().toISOString()).lastInsertRowid);
  setCode(id, code);
  logActivity(req, 'staff.verifier', `Added ${name} as a Remit Verifier`);
  res.status(201).json({ id, name });
});
