import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

// Personal staff PINs: each works only for its owner's role; the cashier's PIN confirms sales and tab
// orders, the barista's PIN sends an order to the cashier; every use lands in the owner's PIN history.
test('staff PINs are limited to their role, confirm sales and bar orders, and are logged', async () => {
  const server = await launch();
  const { request } = server;
  try {
    const owner = await server.login('admin');
    const add = async (name, role) => (await request('/api/admin/staff', owner, { name, role })).data;
    const ana = await add('Ana', 'pos'), ben = await add('Ben', 'barista'), cy = await add('Cy', 'kitchen');
    assert.match(ana.pin, /^\d{4}$/);
    for (const [who, pin] of [[ana, '2468'], [ben, '1357'], [cy, '9090']]) {
      assert.equal((await request(`/api/admin/staff/${who.id}/pin`, owner, { pin })).status, 200);
    }
    assert.match((await request(`/api/admin/staff/${ben.id}/pin`, owner, { pin: '2468' })).data.error, /Ana already uses/);
    assert.match((await request(`/api/admin/staff/${ben.id}/pin`, owner, { pin: '1234' })).data.error, /shared screen PIN/);

    // A kitchen PIN opens the kitchen screen only.
    const wrongScreen = await request('/api/login', '', { role: 'pos', secret: '9090' });
    assert.equal(wrongScreen.status, 403);
    assert.match(wrongScreen.data.error, /kitchen screen/);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '9090' })).status, 200);
    const pos = (await request('/api/login', '', { role: 'pos', secret: '2468' })).cookie;
    const bar = (await request('/api/login', '', { role: 'barista', secret: '1357' })).cookie;

    const { items } = (await request('/api/menu', pos)).data;
    const item = items.find((i) => i.available);
    const sale = (body) => request('/api/orders', pos, { clientId: crypto.randomUUID(), items: [{ menuItemId: item.id, qty: 2 }], cashTenderedCents: 10_000_000, ...body });

    // The barista sends to the cashier instead of taking money, with their own PIN.
    assert.equal((await request('/api/orders', bar, { clientId: 'direct', items: [{ menuItemId: item.id, qty: 1 }], cashTenderedCents: 10_000_000 })).status, 400);
    const send = (pin) => request('/api/bar-orders', bar, { clientId: `bar-${pin}`, items: [{ menuItemId: item.id, qty: 2 }], customer: 'Maria', pin });
    assert.equal((await send('2468')).data.code, 'pin'); // the cashier's PIN can't send from the bar
    const sent = await send('1357');
    assert.equal(sent.status, 201);
    assert.equal(sent.data.status, 'waiting');
    assert.equal(sent.data.staff_name, 'Ben');

    // The cashier needs their own PIN to take payment.
    assert.equal((await sale({ barOrderId: sent.data.id })).data.code, 'pin');
    assert.match((await sale({ barOrderId: sent.data.id, pin: '1357' })).data.error, /Ben's \(Barista\)/);
    const paid = await sale({ barOrderId: sent.data.id, pin: '2468' });
    assert.equal(paid.status, 201);
    assert.equal(paid.data.staff_name, 'Ana');
    assert.equal(paid.data.sent_by_name, 'Ben');
    assert.equal(paid.data.kitchen_status === 'none' || paid.data.kitchen_status === 'new', true);
    assert.equal((await sale({ barOrderId: sent.data.id, pin: '2468' })).status, 409); // already paid
    const barToday = (await request('/api/pos/today', bar)).data;
    assert.ok(barToday.orders.some((o) => o.id === paid.data.id), 'the bar sees what it sent');

    // The cashier can reject a waiting bar order with their PIN.
    const second = await request('/api/bar-orders', bar, { clientId: 'bar-2', items: [{ menuItemId: item.id, qty: 1 }], pin: '1357' });
    assert.equal((await request(`/api/bar-orders/${second.data.id}/cancel`, pos, { pin: '2468', reason: 'Left' })).status, 200);
    const list = (await request('/api/bar-orders', pos)).data;
    assert.deepEqual(list.map((b) => b.status).sort(), ['cancelled', 'confirmed']);

    // A counter sale needs the PIN too.
    assert.equal((await sale({})).data.code, 'pin');
    assert.equal((await sale({ pin: '2468' })).status, 201);

    // The owner's history shows who did what, including refusals.
    const log = (await request('/api/admin/pin-log', owner)).data;
    const seen = log.entries.map((e) => `${e.staff_name ?? '?'} ${e.screen} ${e.action} ${e.result}`);
    for (const line of ['Cy pos sign-in denied', 'Cy kitchen sign-in ok', 'Ana pos sale ok', 'Ben barista bar-order ok', 'Ana barista bar-order denied', 'Ben pos sale denied', 'Ana pos bar-reject ok']) {
      assert.ok(seen.includes(line), `${line} in ${seen.join(' | ')}`);
    }
    assert.equal(log.people.find((p) => p.name === 'Ana').sales, 2);

    // The owner can switch the step off.
    await request('/api/admin/order-pins', owner, { on: false });
    assert.equal((await sale({})).status, 201);
  } finally {
    await server.close();
  }
});

test('tab orders and payments sent from the floor need the cashier PIN, and it is not stored', async () => {
  const server = await launch();
  const { request } = server;
  try {
    const owner = await server.login('admin');
    const ana = (await request('/api/admin/staff', owner, { name: 'Ana', role: 'pos' })).data;
    await request(`/api/admin/staff/${ana.id}/pin`, owner, { pin: '2468' });
    const pos = await server.login('pos');
    const op = (type, targetId, expectedVersion, payload, extra = {}) => ({ id: crypto.randomUUID(), deviceId: 'test', at: new Date().toISOString(), type, targetId, expectedVersion, payload, ...extra });
    const sync = async (operation, cookie = pos) => (await request('/api/dining/sync', cookie, { operations: [operation] })).data.results[0];
    assert.equal((await sync(op('table.save', 'T-pins', 0, { name: 'Pin table', active: true }), owner)).status, 'applied');
    const state = (await request('/api/dining/state', pos)).data;
    const table = state.tables['T-pins'];
    const item = state.menu.find((m) => m.available);
    const visit = crypto.randomUUID();
    assert.equal((await sync(op('table.seat', table.id, table.version, { visitId: visit, guests: 2 }))).status, 'applied');
    const line = { id: crypto.randomUUID(), menu_item_id: item.id, name: item.name, unit_price_cents: item.price_cents, sends_to_kitchen: item.sends_to_kitchen, qty: 1, note: '' };

    const noPin = await sync(op('visit.submit', visit, 1, { submissionId: crypto.randomUUID(), lines: [line] }));
    assert.equal(noPin.status, 'conflict');
    assert.match(noPin.error, /cashier PIN/);
    assert.equal((await request('/api/staff-pin/check', pos, { action: 'tab-order', pin: '0000' })).data.code, 'pin');
    assert.equal((await request('/api/staff-pin/check', pos, { action: 'tab-order', pin: '2468' })).data.name, 'Ana');
    const withPin = await sync(op('visit.submit', visit, 1, { submissionId: crypto.randomUUID(), lines: [{ ...line, id: crypto.randomUUID() }] }, { staffPin: '2468' }));
    assert.equal(withPin.status, 'applied');
    assert.equal(withPin.operation.staffPin, undefined, 'the PIN is never stored');
    const log = (await request('/api/admin/pin-log', owner)).data;
    assert.ok(log.entries.some((e) => e.staff_name === 'Ana' && e.action === 'tab-order' && e.result === 'ok'));
  } finally {
    await server.close();
  }
});
