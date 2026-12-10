import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { Panel, Table } from '../shared/ui';

// ---------- Owner panel: added owners ----------
// Each has their own password for this panel, and their staff code opens every screen. Only the main owner (the
// store's owner password) changes the main password and the main owner's Face ID.
type Owner = { id: number; name: string; has_code: boolean; has_password: boolean; screens: string[] };
type Data = { me: { id: number; name: string } | null; main: boolean; owners: Owner[]; candidates: { id: number; name: string }[] };

export function OwnersPanel({ notify, onChanged }: { notify: (text: string) => void; onChanged?: () => void }) {
  const [data, setData] = useState<Data | null>(null), [who, setWho] = useState('new');
  const load = useCallback(async () => { try { setData(await api<Data>('/api/admin/owners')); } catch (e) { notify((e as Error).message); } }, [notify]);
  useEffect(() => { void load(); }, [load]);
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = e.currentTarget, f = new FormData(form);
    if (f.get('password') !== f.get('again')) return notify('The two passwords don’t match');
    try {
      const r = await api<{ name: string }>('/api/admin/owners', { method: 'POST', body: { ...(who === 'new' ? { name: f.get('name') } : { staffId: Number(who) }), password: f.get('password'), code: f.get('code') || undefined } });
      notify(`${r.name} is now an owner`); form.reset(); setWho('new'); void load(); onChanged?.();
    } catch (err) { notify((err as Error).message); }
  }
  async function password(o: Owner) {
    const p = prompt(`New Owner panel password for ${o.name} (at least 10 characters):`); if (!p) return;
    try { await api(`/api/admin/owners/${o.id}/password`, { method: 'PUT', body: { password: p } }); notify(`${o.name}’s password changed`); } catch (err) { notify((err as Error).message); }
  }
  async function remove(o: Owner) {
    if (!confirm(`${o.name} will no longer be an owner${o.screens.length ? ' (they keep their own screens)' : ' and is taken off the staff list'}. Continue?`)) return;
    try { await api(`/api/admin/owners/${o.id}`, { method: 'DELETE' }); notify(`${o.name} is no longer an owner`); void load(); onChanged?.(); } catch (err) { notify((err as Error).message); }
  }
  return <Panel title="Owners" className="owners">
    <p className="hint">{data?.main === false ? `Signed in as ${data.me?.name}, an added owner. ` : ''}Owners can do everything in this panel, and their staff code opens every screen (till, waiter, kitchen, inventory). Only the main owner can change the main owner password or Face ID.</p>
    {data?.owners.length ? <Table headers={['Owner', 'Also works as', 'Staff code', '']}>
      {data.owners.map((o) => <tr key={o.id}><td>{o.name}{data.me?.id === o.id && <small className="muted"> · you</small>}</td><td>{o.screens.length ? o.screens.join(', ') : '—'}</td><td>{o.has_code ? 'Set' : <span className="muted">None yet (set it in Staff & access)</span>}</td>
        <td><button className="btn small" onClick={() => void password(o)}>Change password</button>{data.me?.id !== o.id && <> <button className="btn small danger-outline" onClick={() => void remove(o)}>Remove owner</button></>}</td></tr>)}
    </Table> : <p className="hint">Only the main owner so far.</p>}
    <form className="owner-add" onSubmit={add}>
      <h3>Add an owner</h3>
      <label>Who<select value={who} onChange={(e) => setWho(e.target.value)}><option value="new">Someone new</option>{data?.candidates.map((c) => <option key={c.id} value={c.id}>{c.name} (already on staff)</option>)}</select></label>
      {who === 'new' && <label>Name<input name="name" required maxLength={40} /></label>}
      <label>Owner panel password<input name="password" type="password" required minLength={10} autoComplete="new-password" /></label>
      <label>Password again<input name="again" type="password" required minLength={10} autoComplete="new-password" /></label>
      {who === 'new' && <label>Staff code for the screens (4–6 digits, optional)<input name="code" inputMode="numeric" pattern="\d{4,6}" maxLength={6} className="secret" autoComplete="off" /></label>}
      <div className="sheet-actions"><button className="btn primary">Make owner</button></div>
    </form>
  </Panel>;
}
