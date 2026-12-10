import crypto from 'node:crypto';
import { db } from '../core/db.js';
import { hashSecret, matchesSecret } from '../auth/secrets.js';
import { safeEqual } from '../auth/sessions.js';

// ---------- Added owners ----------
// The main owner signs in with the store's owner password. The owner can add more owners (a co-owner, a partner):
// each is a staff record marked owner, with their own password for the Owner panel, and their staff code opens every
// screen. They can do everything except change the main owner's password or Face ID / fingerprint.
export function initOwnerSchema() {
  const cols = db.prepare('PRAGMA table_info(staff)').all().map((c) => c.name);
  if (!cols.includes('owner')) db.exec('ALTER TABLE staff ADD COLUMN owner INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('owner_password')) db.exec('ALTER TABLE staff ADD COLUMN owner_password TEXT');
}
const matches = (value, hash) => {
  const [scheme, salt, expected] = String(hash ?? '').split(':');
  return scheme === 'scrypt' && !!salt && !!expected && safeEqual(crypto.scryptSync(value, salt, 64).toString('hex'), expected);
};
// The added owner whose password this is, or null.
export function ownerByPassword(password) {
  if (typeof password !== 'string' || !password) return null;
  return db.prepare('SELECT id, name FROM staff WHERE active = 1 AND owner = 1 AND owner_password IS NOT NULL').all()
    .find((s) => matches(password, db.prepare('SELECT owner_password FROM staff WHERE id = ?').get(s.id).owner_password)) ?? null;
}
// A new owner password: long enough, and not anyone else's (the main owner's or another owner's).
export function checkOwnerPassword(password, exceptId = 0) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) return 'The password must be at least 10 characters';
  if (matchesSecret('admin', password)) return 'That is the main owner’s password. Choose a different one.';
  const other = ownerByPassword(password);
  if (other && other.id !== exceptId) return 'Another owner already uses that password. Choose a different one.';
  return null;
}
export const setOwnerPassword = (id, password) => db.prepare('UPDATE staff SET owner_password = ? WHERE id = ?').run(hashSecret(password), id);
export const isOwner = (staffId) => !!staffId && !!db.prepare('SELECT 1 FROM staff WHERE id = ? AND active = 1 AND owner = 1').get(staffId);
