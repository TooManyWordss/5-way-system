import { db } from './db.js';

export const getSetting = (key, fallback) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback;
export const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
// The owner's password always works, so the owner can never be locked out.
// Whether the cashier printer prints the cashier's copy (the whole order) of each order. The cashier turns it off in Printers.
export const cashierCopyOn = () => getSetting('print_cashier_copy', '1') === '1';
export const pinAllowed = (role) => role === 'admin' || getSetting(`pin_${role}`, '1') === '1';
