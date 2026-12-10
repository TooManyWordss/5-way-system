import { db } from '../core/db.js';

// ---------- Which screens a person may use ----------
// Each person can have several: a cashier who also waits tables has POS and Waiter, and their one code works on
// both. staff.roles lists them ("pos,barista"); staff.role keeps the first, for anything that needs just one.
// A code (or Face ID) only ever opens the screens on this list.
export const STAFF_ROLES = ['pos', 'barista', 'kitchen', 'inventory'];
export const rolesOf = (s) => {
  const list = String(s?.roles ?? '').split(',').map((r) => r.trim()).filter((r) => STAFF_ROLES.includes(r));
  return list.length ? list : STAFF_ROLES.includes(s?.role) ? [s.role] : [];
};
// SQL: this staff row may use the screen given as the parameter.
export const HAS_ROLE = "instr(',' || COALESCE(roles, role) || ',', ',' || ? || ',') > 0";

// The screens the owner ticked: a list of known roles, at least one, no repeats. Returns { roles } or { error }.
export function readRoles(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const roles = STAFF_ROLES.filter((r) => list.includes(r));
  if (!roles.length || roles.length !== new Set(list).size) return { error: 'Tick at least one screen: Cashier, Waiter, Kitchen or Inventory' };
  return { roles };
}
export const saveRoles = (staffId, roles) => db.prepare('UPDATE staff SET roles = ?, role = ? WHERE id = ?').run(roles.join(','), roles[0], staffId);

// What a person may do on their screens. Everyone may do all of it unless the owner unticks something for them;
// staff.limits lists what they may NOT do (["pay","stock"]).
export const CAPS = {
  order: 'Take and send orders',
  pay: 'Bill out and take payment',
  bill: 'Ask for the bill',
  stock: 'Change stock',
  move: 'Move a party to another table, and join tables for one bill',
  approve: 'Approve or reject waiter requests',
  menu: 'Add menu items and change prices (cashier)',
};
export const limitsOf = (s) => { try { const l = JSON.parse(s?.limits ?? '[]'); return Array.isArray(l) ? l.filter((c) => c in CAPS) : []; } catch { return []; } };
export function readLimits(value) {
  if (value == null) return { limits: [] };
  if (!Array.isArray(value) || value.some((c) => !(c in CAPS))) return { error: 'Unknown permission' };
  return { limits: [...new Set(value)] };
}
export const saveLimits = (staffId, limits) => db.prepare('UPDATE staff SET limits = ? WHERE id = ?').run(JSON.stringify(limits), staffId);

// Runs once per store database at startup: people from before have the one screen they had.
export function initRolesSchema() {
  if (!db.prepare('PRAGMA table_info(staff)').all().some((c) => c.name === 'roles')) db.exec('ALTER TABLE staff ADD COLUMN roles TEXT');
  db.exec('UPDATE staff SET roles = role WHERE roles IS NULL OR roles = \'\'');
  if (!db.prepare('PRAGMA table_info(staff)').all().some((c) => c.name === 'limits')) db.exec("ALTER TABLE staff ADD COLUMN limits TEXT NOT NULL DEFAULT '[]'");
}
