import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { launch } from './support/server.mjs';

// One code per person: it opens only that person's own screen, signs what they do, names the cashier on the
// receipt, is visible to the owner, and every use (or wrong one) is in the owner's PIN history.
test('a staff code opens only its own screen, names the cashier, and is in the PIN history', async () => {
  const server = await launch();
  const { request } = server;
  try {
    const owner = await server.login('admin');
    const add = (name, role, code) => request('/api/admin/staff', owner, { name, role, code });
    for (const [name, role, code] of [['Ana', 'pos', '2468'], ['Ben', 'barista', '1357'], ['Cy', 'kitchen', '9090']]) assert.equal((await add(name, role, code)).status, 201);
    const staff = (await request('/api/admin/security', owner)).data.staff;
    assert.deepEqual(['Ana', 'Ben', 'Cy'].map((n) => staff.find((s) => s.name === n).code), ['2468', '1357', '9090'], 'the owner sees each code');

    // A kitchen code opens the kitchen screen only.
    const refused = await request('/api/login', '', { role: 'pos', secret: '9090' });
    assert.equal(refused.status, 403);
    assert.match(refused.data.error, /kitchen screen/);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '9090' })).status, 200);
    const pos = (await request('/api/login', '', { role: 'pos', secret: '2468' })).cookie;
    const waiter = (await request('/api/login', '', { role: 'barista', secret: '1357' })).cookie;

    const item = (await request('/api/menu', pos)).data.items.find((i) => i.available);
    const table = (await request('/api/tables', pos)).data.find((t) => t.name === 'C-1');
    // The cashier's own code rings up a counter sale; a waiter's code is refused.
    const sale = (staffCode) => request('/api/orders', pos, { clientId: crypto.randomUUID(), items: [{ menuItemId: item.id, qty: 1 }], cashTenderedCents: 10_000_000, ...(staffCode ? { staffCode } : {}) });
    assert.equal((await sale()).status, 403);
    assert.match((await sale('1357')).data.error, /Ben's \(Waiter\)/);
    const counter = await sale('2468');
    assert.equal(counter.status, 201);
    assert.equal(counter.data.staff_name, 'Ana', 'the receipt names the cashier');

    // The waiter sends a table order with their code; the cashier takes payment with theirs.
    const sent = await request('/api/orders', waiter, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: table.id, guests: 2 }, items: [{ menuItemId: item.id, qty: 1 }], staffCode: '1357' });
    assert.equal(sent.status, 201);
    assert.equal((await request(`/api/requests/order/${sent.data.id}/approve`, pos, { staffCode: '2468' })).status, 200);
    const due = (await request(`/api/tables/${table.id}/bill`, pos)).data.orders.reduce((n, o) => n + o.total_cents, 0);
    const paid = await request(`/api/tables/${table.id}/pay`, pos, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: due, totalCents: due, staffCode: '2468' });
    assert.equal(paid.status, 200);
    const tableOrder = (await request('/api/pos/today', pos)).data.orders.find((o) => o.table_name === 'C-1');
    assert.deepEqual([tableOrder.staff_name, tableOrder.billed_by_name], ['Ben', 'Ana'], 'served by the waiter, paid to the cashier');

    const seen = (await request('/api/admin/pin-log', owner)).data.entries.map((e) => `${e.staff_name ?? '?'} ${e.screen} ${e.action} ${e.result}`);
    for (const line of ['Cy pos sign-in denied', 'Cy kitchen sign-in ok', 'Ben pos ring up an order denied', 'Ana pos ring up an order ok', 'Ben barista send an order ok', 'Ana pos bill out ok']) {
      assert.ok(seen.includes(line), `${line} in ${seen.join(' | ')}`);
    }
  } finally {
    await server.close();
  }
});

test('a starter code from the public roster signs actions but cannot sign in until the owner sets one', async () => {
  const server = await launch({ prepareData(dir) {
    const db = new DatabaseSync(path.join(dir, 'data.db'));
    db.exec(`CREATE TABLE staff (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, code TEXT, starter_code INTEGER NOT NULL DEFAULT 0);
      INSERT INTO staff (name, role, created_at, code, starter_code) VALUES ('Romel', 'pos', '2026-11-01T00:00:00Z', '1628', 1);`);
    db.close();
  } });
  try {
    const owner = await server.login('admin');
    const romel = (await server.request('/api/admin/security', owner)).data.staff.find((s) => s.name === 'Romel');
    assert.deepEqual([romel.code, romel.starter_code], ['1628', 1], 'the owner sees it is a starter code');
    const starter = await server.request('/api/login', '', { role: 'pos', secret: '1628' });
    assert.equal(starter.status, 403);
    assert.match(starter.data.error, /starter code/);
    // It still signs an order on a till that's already open.
    const pos = await server.login('pos');
    const item = (await server.request('/api/menu', pos)).data.items.find((i) => i.available);
    const sale = await server.request('/api/orders', pos, { clientId: crypto.randomUUID(), items: [{ menuItemId: item.id, qty: 1 }], cashTenderedCents: 10_000_000, staffCode: '1628' });
    assert.equal(sale.data.staff_name, 'Romel');
    await server.request(`/api/admin/staff/${romel.id}/staff-code`, owner, { code: '880011' });
    assert.equal((await server.request('/api/login', '', { role: 'pos', secret: '880011' })).status, 200);
  } finally {
    await server.close();
  }
});

// PINs set with the first version are kept: each becomes that person's code, visible to the owner.
test('PINs from the first version become staff codes', async () => {
  const key = 'a'.repeat(64);
  const server = await launch({ prepareData(dir) {
    const db = new DatabaseSync(path.join(dir, 'data.db'));
    db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE staff (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, pin_hash TEXT);`);
    db.prepare('INSERT INTO settings VALUES (?, ?)').run('staff_pin_key', key);
    db.prepare('INSERT INTO staff (name, role, created_at, pin_hash) VALUES (?, ?, ?, ?)').run('Ana', 'pos', '2026-11-29T00:00:00Z', crypto.createHmac('sha256', key).update('0427').digest('hex'));
    db.close();
  } });
  try {
    const staff = (await server.request('/api/admin/security', await server.login('admin'))).data.staff;
    assert.equal(staff.find((s) => s.name === 'Ana').code, '0427');
    assert.equal((await server.request('/api/login', '', { role: 'pos', secret: '0427' })).status, 200);
  } finally {
    await server.close();
  }
});
