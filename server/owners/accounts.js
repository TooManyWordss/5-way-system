import crypto from 'node:crypto';
import { db } from '../core/db.js';
import { hashSecret, matchesSecret } from '../auth/secrets.js';
import { safeEqual } from '../auth/sessions.js';

// ---------- Admin accounts ----------
// The Developer signs in to the admin panel with the store's admin password and manages everything, including who
// else gets in. Each admin account is a staff record with its own password and a role:
//   owner     – every page and setting, except the Developer's own login and the admin accounts. Their staff code
//               also opens every screen (till, waiter, kitchen, inventory).
//   manager   – only the pages the Developer ticked.
//   viewer    – every page, read only (no staff codes).
//   inventory – the inventory office: the detailed inventory view, read only.
// What each role may reach is checked on the server for every request (see accountAllows).
export const ACCOUNT_ROLES = ['owner', 'manager', 'viewer', 'inventory'];
export const ACCOUNT_LABEL = { owner: 'Owner', manager: 'Manager', viewer: 'Viewer', inventory: 'Inventory office' };
// The admin panel's pages a manager can be given, and the parts of the server each one uses.
export const PAGES = {
  live: { label: 'Live panel', paths: ['/api/admin/screens', '/api/admin/tables', '/api/tables', '/api/floor', '/api/kitchen/tickets'] }, // tickets: read only (GET is the only route there)
  overview: { label: 'Overview', paths: ['/api/admin/insights', '/api/admin/day', '/api/admin/history', '/api/admin/stores', '/api/admin/period'] },
  sales: { label: 'Sales & orders', paths: ['/api/admin/day', '/api/admin/sales-report', '/api/admin/shift-reports', '/api/orders', '/api/bills', '/api/pos'] },
  sheet: { label: 'Table sheet', paths: ['/api/admin/day'] },
  activity: { label: 'Activity history', paths: ['/api/admin/activity'] },
  performance: { label: 'Trends & events', paths: ['/api/admin/period', '/api/admin/events', '/api/admin/table-heat', '/api/admin/history'] },
  approvals: { label: 'Approvals', paths: ['/api/admin/menu-requests'] },
  service: { label: 'Tables & menu', paths: ['/api/admin/tables', '/api/admin/floor', '/api/dining', '/api/menu', '/api/tables', '/api/floor'] },
  inventory: { label: 'Inventory', paths: ['/api/admin/inventory', '/api/admin/recipes', '/api/admin/prep', '/api/inventory', '/api/menu'] },
  staff: { label: 'Staff & access', paths: ['/api/admin/staff', '/api/admin/security', '/api/admin/pin-log', '/api/admin/pins', '/api/admin/sign-in-settings', '/api/admin/passkeys', '/api/admin/tablet-link', '/api/admin/tablet-package'] },
  messages: { label: 'Messages', paths: ['/api/admin/messages'] },
};
// Extra rights the Developer ticks for one account, whatever its role (except the inventory office).
export const POWERS = {
  house: 'Approves “On the house” orders',
  admins: 'Sees the admins and can add new ones',
};
export const powersOf = (s) => { if (!s?.admin_role || s.admin_role === 'inventory') return []; try { const l = JSON.parse(s.admin_powers ?? '[]'); return Array.isArray(l) ? l.filter((p) => p in POWERS) : []; } catch { return []; } };
const INVENTORY_OFFICE = ['/api/inventory', '/api/admin/inventory', '/api/admin/recipes', '/api/admin/prep', '/api/menu'];
const ALWAYS = ['/api/me', '/api/logout', '/api/login', '/api/admin/menu-changes', '/api/admin/price-rise', '/api/admin/chat']; // menu alerts go to everyone (price-rise.js limits undo to owners)
// Only the Developer: the admin accounts, the admin password, and the Developer's Face ID / fingerprint.
const DEVELOPER_ONLY = ['/api/admin/accounts', '/api/admin/password', '/api/admin/house'];
const under = (path, prefixes) => prefixes.some((p) => path === p || path.startsWith(`${p}/`));
export const pagesOf = (s) => { try { const l = JSON.parse(s?.admin_pages ?? '[]'); return Array.isArray(l) ? l.filter((p) => p in PAGES) : []; } catch { return []; } };

// May this admin account make this request? `developerKey` marks a change to the Developer's own passkeys.
export function accountAllows(account, method, path, developerKey = false) {
  if (under(path, ALWAYS)) return true;
  const read = method === 'GET' || method === 'HEAD', powers = powersOf(account);
  // See the accounts and add one; changing or removing an account stays with the Developer.
  if (powers.includes('admins') && path === '/api/admin/accounts' && (read || method === 'POST')) return true;
  if (powers.includes('house') && under(path, ['/api/admin/house'])) return true;
  if (under(path, DEVELOPER_ONLY) || developerKey) return false;
  switch (account.admin_role) {
    case 'owner': return true;
    case 'viewer': return read; // (the staff list hides their codes)
    case 'inventory': return read && under(path, INVENTORY_OFFICE);
    case 'manager': return pagesOf(account).some((p) => under(path, PAGES[p].paths));
    default: return false;
  }
}

export function initAccountSchema() {
  const cols = db.prepare('PRAGMA table_info(staff)').all().map((c) => c.name);
  if (!cols.includes('owner')) db.exec('ALTER TABLE staff ADD COLUMN owner INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('owner_password')) db.exec('ALTER TABLE staff ADD COLUMN owner_password TEXT'); // the account's admin-panel password
  if (!cols.includes('admin_role')) db.exec('ALTER TABLE staff ADD COLUMN admin_role TEXT');
  if (!cols.includes('admin_pages')) db.exec("ALTER TABLE staff ADD COLUMN admin_pages TEXT NOT NULL DEFAULT '[]'");
  // Owners added before admin roles existed are Owner accounts.
  db.exec("UPDATE staff SET admin_role = 'owner' WHERE owner = 1 AND admin_role IS NULL");
  if (!cols.includes('admin_powers')) {
    db.exec("ALTER TABLE staff ADD COLUMN admin_powers TEXT NOT NULL DEFAULT '[]'");
    // Once, when this arrives: the two admins the café chose. From then on the Developer ticks it per account.
    db.prepare("UPDATE staff SET admin_powers = ? WHERE active = 1 AND admin_role IS NOT NULL AND rtrim(lower(trim(name)), '.') IN ('oshane', 'shivam d')").run(JSON.stringify(Object.keys(POWERS)));
  }
}
const matches = (value, hash) => {
  const [scheme, salt, expected] = String(hash ?? '').split(':');
  return scheme === 'scrypt' && !!salt && !!expected && safeEqual(crypto.scryptSync(value, salt, 64).toString('hex'), expected);
};
// The admin account whose password this is, or null.
export function accountByPassword(password) {
  if (typeof password !== 'string' || !password) return null;
  return db.prepare('SELECT id, name, owner_password FROM staff WHERE active = 1 AND admin_role IS NOT NULL AND owner_password IS NOT NULL').all()
    .find((s) => matches(password, s.owner_password)) ?? null;
}
// A new account password: long enough, and not anyone else's (the Developer's or another account's).
export function checkAccountPassword(password, exceptId = 0) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) return 'The password must be at least 10 characters';
  if (matchesSecret('admin', password)) return 'That is the Developer’s password. Choose a different one.';
  const other = accountByPassword(password);
  if (other && other.id !== exceptId) return 'Another account already uses that password. Choose a different one.';
  return null;
}
export const setAccountPassword = (id, password) => db.prepare('UPDATE staff SET owner_password = ? WHERE id = ?').run(hashSecret(password), id);
