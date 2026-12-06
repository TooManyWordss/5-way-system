import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

// One code can open several screens (a cashier who also waits tables), the owner can take single permissions away
// from one person, a waiter's actions wait for the cashier, and parties can move tables.
test('multi-screen codes, per-person limits, waiter approvals and table moves', async () => {
  const server = await launch();
  const { request } = server;
  try {
    const owner = await server.login('admin');
    // Mia works the till and the floor with one code; Rex waits tables but may not move parties.
    const mia = (await request('/api/admin/staff', owner, { name: 'Mia', roles: ['pos', 'barista'], code: '4455' })).data;
    assert.deepEqual(mia.roles, ['pos', 'barista']);
    const rex = (await request('/api/admin/staff', owner, { name: 'Rex', roles: ['barista'], code: '7788', limits: ['move'] })).data;
    assert.equal((await request('/api/admin/staff', owner, { name: 'Bad', roles: [] })).status, 400, 'at least one screen');
    const staff = (await request('/api/admin/security', owner)).data.staff;
    assert.deepEqual(staff.find((s) => s.name === 'Rex').limits, ['move']);

    // Mia's one code opens both her screens, and nothing else.
    assert.equal((await request('/api/login', '', { role: 'pos', secret: '4455' })).status, 200);
    assert.equal((await request('/api/login', '', { role: 'barista', secret: '4455' })).status, 200);
    const kitchen = await request('/api/login', '', { role: 'kitchen', secret: '4455' });
    assert.equal(kitchen.status, 403);
    assert.match(kitchen.data.error, /cashier screen and the waiter screen/);
    // The owner gives Mia the kitchen too.
    assert.equal((await request(`/api/admin/staff/${mia.id}`, owner, { roles: ['pos', 'barista', 'kitchen'] }, 'PATCH')).status, 200);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '4455' })).status, 200);

    const pos = await server.login('pos'), waiter = await server.login('barista');
    const items = (await request('/api/menu', pos)).data.items;
    const kebab = items.find((i) => i.name === 'Beef Kebab');
    assert.equal(kebab?.price_cents, 39900, 'Beef Kebab is on the menu at ₱399');
    const stock = (await request('/api/inventory', await server.login('inventory'))).data;
    for (const [name, qty] of [['Beef Kebab', 19], ['A5 Wagyu Rice', 10], ['Fish Strips', 11], ['Truffle Fries', 0], ['Burger Fries', 0], ['Fiesta Fries', 0]]) {
      assert.equal(stock.find((i) => i.name === name)?.quantity, qty, name);
    }
    assert.deepEqual(stock.find((i) => i.name === 'Beef Kebab').used_in, ['Beef Kebab']);

    // A waiter's order goes to the kitchen at once but waits for the cashier before it's on the bill; rejecting it
    // takes it off the kitchen, puts the stock back and frees the table.
    const kitchenScreen = await server.login('kitchen'), tickets = async () => (await request('/api/kitchen/tickets', kitchenScreen)).data.map((o) => o.id);
    const tables = (await request('/api/tables', pos)).data, [t1, t2, t3] = ['C-1', 'C-2', 'C-3'].map((n) => tables.find((t) => t.name === n));
    const send = (table, code) => request('/api/orders', waiter, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: table.id, guests: 2 }, items: [{ menuItemId: kebab.id, qty: 2 }], staffCode: code });
    const held = await send(t1, '4455');
    assert.equal(held.data.status, 'held');
    assert.deepEqual(await tickets(), [held.data.id], 'the kitchen has it before the cashier approves');
    assert.equal((await request('/api/tables', pos)).data.find((t) => t.id === t1.id).party?.unpaid_cents ?? 0, 0, 'not on the bill yet');
    assert.equal((await request('/api/inventory', await server.login('inventory'))).data.find((i) => i.name === 'Beef Kebab').quantity, 17);
    const waiting = (await request('/api/requests', pos)).data;
    assert.deepEqual(waiting.orders.map((o) => o.id), [held.data.id]);
    assert.equal((await request(`/api/tables/${t1.id}/bill-out`, pos, { staffCode: '4455' })).status, 409, 'can’t free a table with an order waiting');
    assert.equal((await request(`/api/requests/order/${held.data.id}/reject`, pos, { staffCode: '4455', reason: 'Wrong table' })).status, 200);
    assert.equal((await request('/api/inventory', await server.login('inventory'))).data.find((i) => i.name === 'Beef Kebab').quantity, 19, 'stock back');
    assert.equal((await request('/api/tables', pos)).data.find((t) => t.id === t1.id).party, null, 'table free again');
    assert.deepEqual(await tickets(), [], 'off the kitchen screen');

    // Approved, the party moves tables: the cashier at once, a waiter by asking the cashier.
    const order = await send(t1, '4455');
    assert.equal((await request(`/api/requests/order/${order.data.id}/approve`, pos, { staffCode: '4455' })).status, 200);
    assert.deepEqual(await tickets(), [order.data.id], 'still on the kitchen screen, once');
    assert.equal((await request('/api/tables', pos)).data.find((t) => t.id === t1.id).party?.unpaid_cents, order.data.total_cents, 'on the bill now');
    const moved = await request(`/api/tables/${t1.id}/move`, pos, { toTableId: t2.id, staffCode: '4455' });
    assert.equal(moved.status, 200);
    let now = (await request('/api/tables', pos)).data;
    assert.equal(now.find((t) => t.id === t1.id).party, null);
    assert.equal(now.find((t) => t.id === t2.id).party.unpaid_cents, order.data.total_cents);
    assert.equal((await request(`/api/tables/${t2.id}/move`, waiter, { toTableId: t3.id, staffCode: '7788' })).status, 403, 'Rex may not move tables');
    const asked = await request(`/api/tables/${t2.id}/move`, waiter, { toTableId: t3.id, staffCode: '4455' });
    assert.equal(asked.status, 202);
    assert.equal((await request('/api/tables', pos)).data.find((t) => t.id === t2.id).party?.unpaid_cents, order.data.total_cents, 'still at C-2 until approved');
    const move = (await request('/api/requests', pos)).data.moves[0];
    assert.equal(move.to_name, 'C-3');
    assert.equal((await request(`/api/requests/move/${move.id}/approve`, pos, { staffCode: '4455' })).status, 200);
    now = (await request('/api/tables', pos)).data;
    assert.equal(now.find((t) => t.id === t3.id).party.unpaid_cents, order.data.total_cents);
    assert.equal((await request(`/api/tables/${t3.id}/move`, pos, { toTableId: t3.id, staffCode: '4455' })).status, 409);

    const log = (await request('/api/admin/pin-log', owner)).data.entries.map((e) => `${e.staff_name} ${e.action} ${e.result}`);
    for (const line of ['Mia approve a waiter request ok', 'Mia move a table ok', 'Rex ask to move a table denied', 'Mia ask to move a table ok']) assert.ok(log.includes(line), `${line} in ${log.join(' | ')}`);
  } finally {
    await server.close();
  }
});
