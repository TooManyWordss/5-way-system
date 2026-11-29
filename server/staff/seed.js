import crypto from 'node:crypto';
import { hashSecret } from '../auth/secrets.js';
import { currentStore } from '../core/config.js';
import { db } from '../core/db.js';
import { getSetting, setSetting } from '../core/settings.js';

// The café's first staff roster with testing codes (November 2026). It runs once per database;
// afterwards the owner renames people, changes codes and moves them between positions in
// Staff & access. Everyone starts in the Kitchen position, whose code opens nothing, until the
// owner gives them their real position — so nobody can bill out or touch stock by accident.
const ROSTER = [
  ['Analyn', '2314'], ['Arlyn', '8426'], ['Arneda', '5173'], ['Charnelon', '9241'],
  ['Efren', '6385'], ['Jerry', '1749'], ['Joar', '4062'], ['Joean', '7538'],
  ['Lynd Edden', '3691'], ['Marife', '8157'], ['Mary Jane', '2480'], ['Melchisedec', '6924'],
  ['Primitivo', '5316'], ['Reyjay', '9073'], ['Romel', '1628'], ['Romer', '4895'],
  ['Ronie', '7250'], ['Wendel', '3547'],
];

export function seedStaff() {
  showRosterCodes();
  if (process.env.SEED_STAFF === '0' || currentStore() !== 'ambiente' || getSetting('seeded_staff_roster', '') === 'done') return;
  const now = new Date().toISOString();
  const insert = db.prepare('INSERT INTO staff (name, role, created_at, code_hash, code, starter_code) VALUES (?, ?, ?, ?, ?, 1)');
  for (const [name, code] of ROSTER) {
    if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) continue;
    insert.run(name, 'kitchen', now, hashSecret(code), code);
  }
  setSetting('seeded_staff_roster', 'done');
}

// Rosters seeded before codes were readable kept only a hash. Anyone still on their starting code gets it filled
// in once, so the owner can see it; a code the owner changed since is filled in the first time it's used.
function showRosterCodes() {
  if (currentStore() !== 'ambiente' || getSetting('roster_codes_shown', '') === 'done') return;
  for (const [name, code] of ROSTER) {
    const s = db.prepare('SELECT id, code_hash FROM staff WHERE lower(name) = lower(?) AND active = 1 AND code IS NULL AND code_hash IS NOT NULL').get(name);
    const [scheme, salt, expected] = String(s?.code_hash ?? '').split(':');
    if (s && scheme === 'scrypt' && crypto.scryptSync(code, salt, 64).toString('hex') === expected) db.prepare('UPDATE staff SET code = ?, starter_code = 1 WHERE id = ?').run(code, s.id);
  }
  setSetting('roster_codes_shown', 'done');
}
