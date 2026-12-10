import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import { Panel, Table } from '../shared/ui';

// ---------- Owner: shifts, Remit Verifiers, and every end-of-shift remit ----------
type Template = { id?: string; name: string; start: string; end: string };
type Assign = { shift: string; days: number[] };
type Person = { id: number; name: string; roles: string | null; role: string; remit_verifier: boolean; shifts: Assign[]; has_code: boolean };
type Remit = { id: number; created_at: string; staff_name: string | null; shift_name: string | null; expected_cents: number; counted_cents: number; difference_cents: number; card_cents: number; qr_cents: number; sale_count: number; denominations: Record<string, number>; note: string | null; flags: string[]; flag_note: string | null; overtime_minutes: number; status: string; verified_by: string | null; verified_at: string | null; verify_note: string | null };
type Week = { remits: number; flagCounts: Record<string, number>; overtimeMinutes: number; overTolerance: number; pending: number; notes: { at: string; who: string | null; note: string }[] };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SCREEN: Record<string, string> = { pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inventory', verifier: 'Verifier only' };
const day = (iso: string) => new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric' });
const diffText = (c: number) => c === 0 ? 'Exact' : `${c > 0 ? 'Over' : 'Short'} ${money(Math.abs(c))}`;

export function ShiftsRemits({ notify }: { notify: (text: string) => void }) {
  const [templates, setTemplates] = useState<Template[]>([]), [cutoff, setCutoff] = useState('20'), [tolerance, setTolerance] = useState('50');
  const [staff, setStaff] = useState<Person[]>([]), [remits, setRemits] = useState<Remit[]>([]), [week, setWeek] = useState<Week | null>(null), [flags, setFlags] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<number | null>(null), [days, setDays] = useState(14);
  const load = useCallback(async () => {
    try {
      const [s, r] = await Promise.all([api<any>('/api/admin/shifts'), api<any>(`/api/admin/remits?days=${days}`)]);
      setTemplates(s.templates); setCutoff(String(s.cutoffMinutes)); setTolerance(String(s.toleranceCents / 100)); setStaff(s.staff);
      setRemits(r.remits); setWeek(r.week); setFlags(r.flags);
    } catch (e) { notify((e as Error).message); }
  }, [days, notify]);
  useEffect(() => { void load(); }, [load]);

  async function saveRules(e: FormEvent) {
    e.preventDefault();
    try { await api('/api/admin/shifts', { method: 'PUT', body: { templates, cutoffMinutes: Number(cutoff), toleranceCents: Math.round(Number(tolerance) * 100) } }); notify('Shifts saved'); void load(); }
    catch (err) { notify((err as Error).message); }
  }
  async function savePerson(p: Person) {
    try { await api(`/api/admin/staff/${p.id}/shifts`, { method: 'PUT', body: { shifts: p.shifts, verifier: p.remit_verifier } }); notify(`${p.name}’s shifts saved`); }
    catch (err) { notify((err as Error).message); void load(); }
  }
  const change = (id: number, edit: (p: Person) => Person) => setStaff((list) => list.map((p) => p.id === id ? edit(p) : p));
  async function addVerifier(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = e.currentTarget, f = new FormData(form);
    try { await api('/api/admin/verifiers', { method: 'POST', body: { name: f.get('name'), code: f.get('code') } }); notify(`${f.get('name')} can now verify remits with their code`); form.reset(); void load(); }
    catch (err) { notify((err as Error).message); }
  }
  async function verify(r: Remit) {
    const note = prompt(`Verify ${r.staff_name ?? 'the cashier'}’s remit of ${money(r.counted_cents)} (${diffText(r.difference_cents)})?\nAdd a note if you like (what you found, what was agreed):`, '');
    if (note === null) return;
    try { await api(`/api/admin/remits/${r.id}/verify`, { method: 'POST', body: { note } }); notify('Remit verified'); void load(); } catch (err) { notify((err as Error).message); }
  }
  const tol = Math.round(Number(tolerance) * 100) || 0;
  const topFlags = week ? Object.entries(week.flagCounts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]) : [];

  return <>
    {week && <Panel title="This week’s remits" className="remit-week">
      <div className="tiles">
        <div className="tile"><div className="label">Remits</div><div className="value">{week.remits}</div></div>
        <div className="tile"><div className="label">Waiting for you</div><div className="value">{week.pending}</div></div>
        <div className="tile"><div className="label">Off by more than {money(tol)}</div><div className="value">{week.overTolerance}</div></div>
        <div className="tile"><div className="label">Overtime from remits</div><div className="value">{(week.overtimeMinutes / 60).toFixed(1)} h</div><div className="delta">Pay at least +25% (Labor Code Art. 87)</div></div>
      </div>
      <h3>What slowed remits down</h3>
      {topFlags.length ? <ul className="remit-flags">{topFlags.map(([k, n]) => <li key={k}><strong>{n}×</strong> {flags[k] ?? k}</li>)}</ul> : <p className="hint">Nothing flagged this week.</p>}
      {week.notes.length > 0 && <><h3>In their words</h3><ul className="log-list">{week.notes.map((n, i) => <li key={i}><span className="log-time">{day(n.at)} {time(n.at)}</span><b className="log-actor">{n.who ?? 'Cashier'}</b><span>{n.note}</span></li>)}</ul></>}
      <p className="hint">Go through this in the weekly huddle: fix the top one or two causes (staffing at cutoff, change fund, a verifier on each shift) before next week.</p>
    </Panel>}

    <Panel title={<>Remits <select aria-label="How far back" value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={7}>7 days</option><option value={14}>14 days</option><option value={31}>31 days</option><option value={90}>90 days</option></select></>}>
      {remits.length ? <Table headers={['When', 'Who', 'Counted', 'Sales say', 'Difference', 'Overtime', 'Status', '']}>
        {remits.flatMap((r) => [
          <tr key={r.id} className={r.status === 'pending' ? 'remit-pending' : ''}>
            <td>{day(r.created_at)} {time(r.created_at)}{r.shift_name && <small className="muted"> · {r.shift_name}</small>}</td><td>{r.staff_name ?? 'Shared login'}</td>
            <td className="num">{money(r.counted_cents)}</td><td className="num">{money(r.expected_cents)}</td>
            <td className={`num ${Math.abs(r.difference_cents) > tol ? 'remit-bad' : ''}`}>{diffText(r.difference_cents)}</td>
            <td className="num">{r.overtime_minutes ? `${r.overtime_minutes} min` : '—'}</td>
            <td>{r.status === 'verified' ? `✓ ${r.verified_by}` : 'Waiting'}</td>
            <td><button className="btn small" onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Hide' : 'Details'}</button>{r.status === 'pending' && <> <button className="btn small primary" onClick={() => void verify(r)}>Verify</button></>}</td>
          </tr>,
          open === r.id && <tr key={`${r.id}-more`} className="remit-more"><td colSpan={8}>
            <p>{r.sale_count} sales · card {money(r.card_cents)} · QR {money(r.qr_cents)}</p>
            <p>Count: {Object.entries(r.denominations).sort((a, b) => Number(b[0]) - Number(a[0])).map(([d, n]) => `${n} × ${Number(d) >= 100 ? `₱${Number(d) / 100}` : `${d}¢`}`).join(' · ') || 'nothing'}</p>
            {r.note && <p><strong>Cashier’s note:</strong> {r.note}</p>}
            {r.flags.length > 0 && <p><strong>Slowed down by:</strong> {r.flags.map((f) => flags[f] ?? f).join(', ')}{r.flag_note && ` · “${r.flag_note}”`}</p>}
            {r.verify_note && <p><strong>Verifier’s note:</strong> {r.verify_note}</p>}
            {r.verified_at && <p className="hint">Verified {day(r.verified_at)} {time(r.verified_at)}</p>}
          </td></tr>,
        ])}
      </Table> : <p className="hint">No remits yet. Cashiers remit from the till: ⋯ menu → Remit cash.</p>}
    </Panel>

    <Panel title="Shifts and remit rules">
      <form className="shift-rules" onSubmit={saveRules}>
        {templates.map((t, i) => <div className="shift-row" key={t.id ?? i}>
          <input aria-label="Shift name" value={t.name} maxLength={30} onChange={(e) => setTemplates(templates.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
          <input aria-label={`${t.name} starts`} type="time" value={t.start} onChange={(e) => setTemplates(templates.map((x, j) => j === i ? { ...x, start: e.target.value } : x))} />
          <span>to</span>
          <input aria-label={`${t.name} ends`} type="time" value={t.end === '24:00' ? '00:00' : t.end} onChange={(e) => setTemplates(templates.map((x, j) => j === i ? { ...x, end: e.target.value } : x))} />
          <button type="button" className="btn small danger-outline" disabled={templates.length === 1} onClick={() => setTemplates(templates.filter((_, j) => j !== i))}>Remove</button>
        </div>)}
        <button type="button" className="btn small" onClick={() => setTemplates([...templates, { name: 'New shift', start: '10:00', end: '15:00' }])}>+ Add a shift</button>
        <p className="hint">An end time earlier than the start (like 3:00 PM to 12:00 AM) runs past midnight.</p>
        <label>Cutoff: stop new orders this many minutes before a shift ends<input type="number" min={0} max={120} value={cutoff} onChange={(e) => setCutoff(e.target.value)} /></label>
        <label>Tolerance: a difference up to this is only noted, never charged (₱)<input type="number" min={0} max={1000} value={tolerance} onChange={(e) => setTolerance(e.target.value)} /></label>
        <div className="sheet-actions"><button className="btn primary">Save shifts</button></div>
      </form>
    </Panel>

    <Panel title="Who works when · Remit Verifiers">
      <p className="hint">Tick each person’s shifts. With no days picked, it’s every day. A <strong>Remit Verifier</strong> (a manager or someone you trust) signs off other people’s remits with their own code. You can always verify from here.</p>
      <Table headers={['Person', 'Screens', 'Shifts', 'Remit Verifier', '']}>
        {staff.map((p) => <tr key={p.id}>
          <td>{p.name}{!p.has_code && <small className="muted"> · no code</small>}</td>
          <td>{String(p.roles ?? p.role).split(',').map((r) => SCREEN[r] ?? r).join(' & ')}</td>
          <td className="shift-picks">{templates.filter((t) => t.id).map((t) => { const mine = p.shifts.find((a) => a.shift === t.id); return <div key={t.id}>
            <label className="check"><input type="checkbox" checked={!!mine} onChange={(e) => change(p.id, (x) => ({ ...x, shifts: e.target.checked ? [...x.shifts, { shift: t.id!, days: [] }] : x.shifts.filter((a) => a.shift !== t.id) }))} />{t.name}</label>
            {mine && <span className="day-picks">{DAYS.map((d, n) => <button type="button" key={d} className={`chip ${mine.days.includes(n) ? 'on' : ''}`} aria-pressed={mine.days.includes(n)} onClick={() => change(p.id, (x) => ({ ...x, shifts: x.shifts.map((a) => a.shift !== t.id ? a : { ...a, days: a.days.includes(n) ? a.days.filter((y) => y !== n) : [...a.days, n] }) }))}>{d}</button>)}</span>}
          </div>; })}</td>
          <td><label className="check"><input type="checkbox" checked={p.remit_verifier} onChange={(e) => change(p.id, (x) => ({ ...x, remit_verifier: e.target.checked }))} />Verifier</label>{p.remit_verifier && !p.has_code && <small className="muted">Needs a staff code</small>}</td>
          <td><button className="btn small primary" onClick={() => void savePerson(p)}>Save</button></td>
        </tr>)}
      </Table>
      <form className="verifier-add" onSubmit={addVerifier}>
        <h3>Add someone who only verifies remits</h3>
        <p className="hint">For a manager who doesn’t use the till: they get a code for signing off remits and can’t open any screen.</p>
        <label>Name<input name="name" required maxLength={40} /></label>
        <label>Their code (4–6 digits)<input name="code" required inputMode="numeric" pattern="\d{4,6}" maxLength={6} className="secret" autoComplete="off" /></label>
        <button className="btn primary">Add verifier</button>
      </form>
    </Panel>
  </>;
}
