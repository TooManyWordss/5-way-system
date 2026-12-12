import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { Dialog, Panel, Table } from '../shared/ui';

// ---------- Developer: admin accounts ----------
// The Developer (the store's admin password) gives other people their own login to this panel, with a role:
// Owner (everything but this list and the Developer's login), Manager (the ticked pages), Viewer (read only),
// Inventory office (the detailed inventory, read only). Extra rights can be ticked per account: approving On the house
// orders, and seeing this list and adding admins to it (those admins see this panel without the rest of it).
export type AccountRole = 'owner' | 'manager' | 'viewer' | 'inventory';
type Account = { id: number; name: string; role: AccountRole; pages: string[]; powers: string[]; has_code: boolean; screens: string[] };
type Data = { accounts: Account[]; developer: boolean; powers: Record<string, string>; roles: Record<AccountRole, string>; pages: Record<string, string>; candidates: { id: number; name: string }[] };
const ROLE_HELP: Record<AccountRole, string> = {
  owner: 'Every page and setting. Their staff code also opens every screen. Can’t see this list or change your login.',
  manager: 'Only the pages you tick, with full use of them.',
  viewer: 'Sees every page but can’t change anything. Staff codes are hidden.',
  inventory: 'For the inventory office: the detailed inventory view only (usage, forecast, costs, counts). Read only.',
};

function AccessFields({ data, role, setRole, pages, powers }: { data: Data; role: AccountRole; setRole: (r: AccountRole) => void; pages?: string[]; powers?: string[] }) {
  return <>
    <label>Role<select name="role" value={role} onChange={(e) => setRole(e.target.value as AccountRole)}>{(Object.keys(data.roles) as AccountRole[]).map((r) => <option key={r} value={r}>{data.roles[r]}</option>)}</select></label>
    <p className="hint">{ROLE_HELP[role]}</p>
    {role === 'manager' && <fieldset className="access-boxes"><legend>Pages they can open</legend>{Object.entries(data.pages).map(([id, label]) => <label className="check" key={id}><input type="checkbox" name="pages" value={id} defaultChecked={pages?.includes(id)} /> {label}</label>)}</fieldset>}
    {data.developer && role !== 'inventory' && <fieldset className="access-boxes"><legend>Extra rights</legend>{Object.entries(data.powers).map(([id, label]) => <label className="check" key={id}><input type="checkbox" name="powers" value={id} defaultChecked={powers?.includes(id)} /> {label}</label>)}<p className="hint">Any one admin ticked for On the house can approve or decline an order.</p></fieldset>}
  </>;
}

export function AccountsPanel({ notify, onChanged }: { notify: (text: string) => void; onChanged?: () => void }) {
  const [data, setData] = useState<Data | null>(null), [who, setWho] = useState('new'), [role, setRole] = useState<AccountRole>('manager'), [editing, setEditing] = useState<Account | null>(null), [editRole, setEditRole] = useState<AccountRole>('manager');
  const load = useCallback(async () => { try { setData(await api<Data>('/api/admin/accounts')); } catch (e) { notify((e as Error).message); } }, [notify]);
  useEffect(() => { void load(); }, [load]);
  const label = (a: Account) => `${data?.roles[a.role] ?? a.role}${a.role === 'manager' ? `: ${a.pages.map((p) => data?.pages[p] ?? p).join(', ')}` : ''}${a.powers.length ? ` · ${a.powers.map((p) => data?.powers[p] ?? p).join(' · ')}` : ''}`;
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = e.currentTarget, f = new FormData(form);
    if (f.get('password') !== f.get('again')) return notify('The two passwords don’t match');
    try {
      const r = await api<{ name: string }>('/api/admin/accounts', { method: 'POST', body: { ...(who === 'new' ? { name: f.get('name') } : { staffId: Number(who) }), role, pages: f.getAll('pages'), powers: f.getAll('powers'), password: f.get('password'), code: f.get('code') || undefined } });
      notify(`${r.name} can now sign in as ${data?.roles[role]}`); form.reset(); setWho('new'); void load(); onChanged?.();
    } catch (err) { notify((err as Error).message); }
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!editing) return; const f = new FormData(e.currentTarget);
    try { await api(`/api/admin/accounts/${editing.id}`, { method: 'PUT', body: { role: editRole, pages: f.getAll('pages'), powers: f.getAll('powers') } }); notify(`${editing.name} saved`); setEditing(null); void load(); onChanged?.(); } catch (err) { notify((err as Error).message); }
  }
  async function password(a: Account) {
    const p = prompt(`New admin password for ${a.name} (at least 10 characters):`); if (!p) return;
    try { await api(`/api/admin/accounts/${a.id}/password`, { method: 'PUT', body: { password: p } }); notify(`${a.name}’s password changed`); } catch (err) { notify((err as Error).message); }
  }
  async function remove(a: Account) {
    if (!confirm(`${a.name} will no longer be able to sign in here${a.screens.length ? ' (they keep their own screens)' : ' and is taken off the staff list'}. Continue?`)) return;
    try { await api(`/api/admin/accounts/${a.id}`, { method: 'DELETE' }); notify(`${a.name}’s admin account removed`); void load(); onChanged?.(); } catch (err) { notify((err as Error).message); }
  }
  return <Panel title="Admin accounts" className="owners">
    {data && !data.developer ? <p className="hint">Everyone who can sign in to this panel. You can add someone new; only the Developer changes or removes an account. Each person signs in on the admin login with their own password.</p> : <p className="hint">You’re signed in as the Developer. Only you change the admin password and Face ID, and change or take away admin access. Admins you tick for it see the list too and can add people. Each person signs in on the admin login with their own password.</p>}
    {data?.accounts.length ? <Table headers={['Name', 'Role', 'Also works as', 'Staff code', '']}>
      {data.accounts.map((a) => <tr key={a.id}><td>{a.name}</td><td>{label(a)}</td><td>{a.screens.length ? a.screens.join(', ') : '—'}</td><td>{a.has_code ? 'Set' : <span className="muted">None</span>}</td>
        <td>{data.developer && <><button className="btn small" onClick={() => { setEditRole(a.role); setEditing(a); }}>Change role</button> <button className="btn small" onClick={() => void password(a)}>Change password</button> <button className="btn small danger-outline" onClick={() => void remove(a)}>Remove</button></>}</td></tr>)}
    </Table> : <p className="hint">No one else has admin access yet.</p>}
    {data && <form className="owner-add" onSubmit={add}>
      <h3>Give someone admin access</h3>
      <label>Who<select value={who} onChange={(e) => setWho(e.target.value)}><option value="new">Someone new</option>{data.candidates.map((c) => <option key={c.id} value={c.id}>{c.name} (already on staff)</option>)}</select></label>
      {who === 'new' && <label>Name<input name="name" required maxLength={40} /></label>}
      <AccessFields data={data} role={role} setRole={setRole} />
      <label>Their admin password<input name="password" type="password" required minLength={10} autoComplete="new-password" /></label>
      <label>Password again<input name="again" type="password" required minLength={10} autoComplete="new-password" /></label>
      {who === 'new' && role === 'owner' && <label>Staff code for the screens (4–6 digits, optional)<input name="code" inputMode="numeric" pattern="\d{4,6}" maxLength={6} className="secret" autoComplete="off" /></label>}
      <div className="sheet-actions"><button className="btn primary">Give access</button></div>
    </form>}
    {editing && data && <Dialog title={`${editing.name}’s access`} onClose={() => setEditing(null)}><form onSubmit={save}><AccessFields data={data} role={editRole} setRole={setEditRole} pages={editing.pages} powers={editing.powers} /><p className="hint">They’re signed out and sign in again with the new access.</p><div className="sheet-actions"><button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button><button className="btn primary">Save</button></div></form></Dialog>}
  </Panel>;
}
