import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import { Dialog, StaffCode } from '../shared/ui';

// ---------- End of shift: the cutoff reminder and the cash remit ----------
// The owner sets everyone's shifts (Owner panel → Shifts & remits). Near the end of a shift the till and the waiters'
// tablets remind them to stop taking new orders (the cutoff), so counting happens inside paid hours. The cashier then
// counts the drawer here; a Remit Verifier signs it off, or it waits for the owner.

type ShiftInfo = { who: string | null; shift: { name: string; start: string; end: string } | null; cutoffAt: string | null; cutoffMinutes: number; remitted: boolean };
export function useShift(enabled = true) {
  const [info, setInfo] = useState<ShiftInfo | null>(null), [now, setNow] = useState(Date.now());
  const load = useCallback(async () => { try { setInfo(await api<ShiftInfo>('/api/remit/shift')); } catch { /* offline: keep the last */ } }, []);
  useEffect(() => { if (!enabled) return; void load(); const poll = setInterval(() => void load(), 5 * 60_000), tick = setInterval(() => setNow(Date.now()), 30_000); return () => { clearInterval(poll); clearInterval(tick); }; }, [enabled, load]);
  return { info, now, reload: load };
}

// Shown from 15 minutes before the cutoff until the remit is done.
export function ShiftBanner({ info, now, waiter, onRemit }: { info: ShiftInfo | null; now: number; waiter: boolean; onRemit: () => void }) {
  if (!info?.shift || !info.cutoffAt || info.remitted) return null;
  const cutoff = Date.parse(info.cutoffAt), end = Date.parse(info.shift.end);
  if (now < cutoff - 15 * 60_000 || now > end + 4 * 3600_000) return null;
  const who = info.who ? `${info.who}, ` : '', mins = Math.max(1, Math.round((cutoff - now) / 60_000));
  const text = now < cutoff ? `${who}${info.shift.name} shift cutoff in ${mins} min (${time(info.cutoffAt)}). Finish open orders${waiter ? ' and hand your tables to the cashier' : ''}.`
    : now < end ? `${who}it’s cutoff for the ${info.shift.name} shift. No new orders from you; ${waiter ? 'hand your tables to the next waiter or the cashier' : 'hand new customers to the next cashier, then count the drawer'}. Shift ends ${time(info.shift.end)}.`
    : `${who}your ${info.shift.name} shift ended at ${time(info.shift.end)}. ${waiter ? 'Hand over your tables and sign out.' : 'Remit now: time past the end is recorded as paid overtime.'}`;
  const said = text.charAt(0).toUpperCase() + text.slice(1);
  return <div className={`shift-banner ${now >= cutoff ? 'due' : ''}`} role="status"><span>⏰ {said}</span>{!waiter && <button className="btn primary small" onClick={onRemit}>Remit cash</button>}</div>;
}

type Preview = { from: string; to: string; expected_cents: number; card_cents: number; qr_cents: number; sale_count: number; cutoffMinutes: number; toleranceCents: number; who: string | null; shift: { name: string; end: string } | null; overtime_minutes: number; open_tables: number; denominations: number[]; flags: Record<string, string>; verifiers: number };
const CHECKS: [string, string][] = [
  ['tables', 'Open tables are billed out or handed to the next cashier'],
  ['slips', 'Card and QR slips match the totals above'],
  ['bagged', 'Cash is bagged or banded with this count'],
  ['briefed', 'The next cashier knows what’s pending (or the café is closed)'],
];
const coin = (d: number) => d >= 2000 ? `₱${d / 100}` : d >= 100 ? `₱${d / 100} coin` : `${d}¢`;

export function RemitDialog({ needCode, onClose, onDone }: { needCode: boolean; onClose: () => void; onDone: (message: string) => void }) {
  const [p, setP] = useState<Preview | null>(null), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const [counts, setCounts] = useState<Record<number, string>>({}), [checks, setChecks] = useState<Record<string, boolean>>({});
  const [note, setNote] = useState(''), [flags, setFlags] = useState<string[]>([]), [flagNote, setFlagNote] = useState('');
  const [code, setCode] = useState(''), [verifier, setVerifier] = useState(''), [later, setLater] = useState(false);
  useEffect(() => { api<Preview>('/api/remit/preview').then(setP).catch((e) => setError((e as Error).message)); }, []);
  const counted = useMemo(() => (p?.denominations ?? []).reduce((t, d) => t + d * (Number(counts[d]) || 0), 0), [counts, p]);
  if (!p) return <Dialog title="Remit cash" onClose={onClose}>{error ? <p className="status warn">{error}</p> : <p className="hint">Loading the drawer…</p>}</Dialog>;
  const diff = counted - p.expected_cents, outside = Math.abs(diff) > p.toleranceCents, allChecked = CHECKS.every(([k]) => checks[k]);
  const ready = allChecked && (!outside || note.trim()) && (!needCode || code.length >= 4) && (later || verifier.length >= 4);
  async function submit() {
    setSaving(true); setError('');
    try {
      const denominations = Object.fromEntries(p!.denominations.map((d) => [d, Number(counts[d]) || 0]));
      const r = await api<{ status: string; verified_by: string | null; difference_cents: number }>('/api/remits', { method: 'POST', body: { denominations, checklist: checks, note, flags, flagNote, ...(code ? { staffCode: code } : {}), ...(!later && verifier ? { verifierCode: verifier } : {}) } });
      onDone(`Remitted ${money(counted)}${r.difference_cents ? ` (${r.difference_cents > 0 ? 'over' : 'short'} ${money(Math.abs(r.difference_cents))})` : ' · exact'} · ${r.status === 'verified' ? `verified by ${r.verified_by}` : 'waiting for the owner to verify'}`);
    } catch (e) { setError((e as Error).message); } finally { setSaving(false); }
  }
  return <Dialog title="Remit cash · end of shift" onClose={onClose}>
    <p className="hint">{p.who ? `${p.who} · ` : ''}{p.shift ? `${p.shift.name} shift, ends ${time(p.shift.end)}` : 'No set shift'} · cash taken since {time(p.from)} · {p.sale_count} sale{p.sale_count === 1 ? '' : 's'}{p.overtime_minutes > 0 && <> · <strong>{p.overtime_minutes} min past your shift</strong> (recorded as overtime)</>}</p>
    <dl className="totals remit-sums"><dt>Card</dt><dd>{money(p.card_cents)}</dd><dt>QR / App</dt><dd>{money(p.qr_cents)}</dd></dl>
    <h3 className="remit-h">1 · Count the drawer</h3>
    <div className="remit-count">{p.denominations.map((d) => <label key={d}><span>{coin(d)}</span><input inputMode="numeric" value={counts[d] ?? ''} placeholder="0" aria-label={`How many ${coin(d)}`} onChange={(e) => setCounts({ ...counts, [d]: e.target.value.replace(/\D/g, '').slice(0, 4) })} /><small>{Number(counts[d]) ? money(d * Number(counts[d])) : ''}</small></label>)}</div>
    <dl className="totals"><dt>Counted</dt><dd>{money(counted)}</dd><dt>Sales say</dt><dd>{money(p.expected_cents)}</dd><dt className="grand">Difference</dt><dd className={`grand ${diff === 0 ? '' : outside ? 'remit-bad' : 'remit-ok'}`}>{diff === 0 ? 'Exact' : `${diff > 0 ? 'Over' : 'Short'} ${money(Math.abs(diff))}`}</dd></dl>
    {diff !== 0 && (outside ? <p className="status warn">More than {money(p.toleranceCents)} {diff > 0 ? 'over' : 'short'}. Count once more; if it’s still off, say what you think happened. Nobody is charged without the owner looking into it with you first.</p> : <p className="hint">Within {money(p.toleranceCents)}: that’s fine, it’s only noted. It’s never charged to you.</p>)}
    {(outside || diff !== 0) && <label>What happened{outside ? '' : ' (optional)'}<textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. gave ₱100 change instead of ₱50 to table C-2" /></label>}
    <h3 className="remit-h">2 · Before you hand over</h3>
    {p.open_tables > 0 && <p className="status warn">{p.open_tables} table{p.open_tables === 1 ? ' is' : 's are'} still open. Bill them out, or tell the next cashier.</p>}
    {CHECKS.map(([k, label]) => <label className="check" key={k}><input type="checkbox" checked={!!checks[k]} onChange={(e) => setChecks({ ...checks, [k]: e.target.checked })} />{label}</label>)}
    <h3 className="remit-h">3 · Anything slow you down? <small>(optional, the owner reads these each week)</small></h3>
    <div className="reason-chips">{Object.entries(p.flags).map(([k, label]) => <button type="button" key={k} className={`chip ${flags.includes(k) ? 'on' : ''}`} aria-pressed={flags.includes(k)} onClick={() => setFlags(flags.includes(k) ? flags.filter((f) => f !== k) : [...flags, k])}>{label}</button>)}</div>
    {flags.length > 0 && <label>Tell us more<input maxLength={300} value={flagNote} onChange={(e) => setFlagNote(e.target.value)} /></label>}
    <h3 className="remit-h">4 · Sign off</h3>
    {needCode && <StaffCode value={code} onChange={setCode} />}
    {!later && <label className="staff-code">Remit Verifier’s code<input type="text" className="secret" inputMode="numeric" autoComplete="off" maxLength={6} value={verifier} onChange={(e) => setVerifier(e.target.value.replace(/\D/g, ''))} /></label>}
    <label className="check"><input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} />No verifier here: the owner verifies it later{p.verifiers === 0 ? ' (no one is a verifier yet)' : ''}</label>
    {later && <p className="hint">Leave the cash bagged with the count in the agreed safe place. It stays “waiting” until the owner checks it.</p>}
    {error && <p className="status warn">{error}</p>}
    <div className="sheet-actions"><button className="btn big" onClick={onClose}>Not yet</button><button className="btn primary big" disabled={!ready || saving} onClick={() => void submit()}>{saving ? 'Saving…' : `Remit ${money(counted)}`}</button></div>
  </Dialog>;
}
