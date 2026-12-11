import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('Sales & orders → Tables: each party with its time in and out, its order, and the table’s profit', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos');
    const menu = (await request('/api/menu', pos)).data.items, kebab = menu.find((m) => m.name === 'Spicy Chicken Kebab');
    // The kebab uses 1 Kebab portion at ₱40.00 and 0.5 pcs of Pita at ₱10.00: ₱45.00 a plate.
    const add = async (name) => (await request('/api/inventory/items', owner, { name, unit: 'pcs', quantity: 100, threshold: 0 })).data;
    const portion = await add('Test kebab portion'), pita = await add('Test pita');
    assert.equal((await request(`/api/inventory/${portion.id}`, owner, { costCents: 4000 }, 'PATCH')).status, 200);
    assert.equal((await request(`/api/inventory/${pita.id}`, owner, { costCents: 1000 }, 'PATCH')).status, 200);
    assert.equal((await request(`/api/admin/recipes/${kebab.id}`, owner, { ingredients: [{ inventoryItemId: portion.id, qty: 1 }, { inventoryItemId: pita.id, qty: 0.5 }] }, 'PUT')).status, 200);
    const other = menu.find((m) => m.id !== kebab.id && m.available && !m.addon_for);
    assert.equal((await request(`/api/admin/recipes/${other.id}`, owner, { ingredients: [] }, 'PUT')).status, 200, 'no recipe: no known cost');

    const [t1, t2] = (await request('/api/tables', pos)).data.filter((t) => t.kind !== 'takeout');
    const order = (tableId, items, guests = 3) => request('/api/orders', pos, { clientId: crypto.randomUUID(), payLater: true, table: { tableId, guests }, items });
    const a = (await order(t1.id, [{ menuItemId: kebab.id, qty: 2 }])).data, b = (await order(t1.id, [{ menuItemId: kebab.id, qty: 1 }, { menuItemId: other.id, qty: 1 }])).data;
    await request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 1_000_000, items: [{ menuItemId: kebab.id, qty: 1 }] }); // counter sale: not a table
    const total = a.total_cents + b.total_cents;
    assert.equal((await request(`/api/tables/${t1.id}/pay`, pos, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: total, totalCents: total })).status, 200);
    await order(t2.id, [{ menuItemId: kebab.id, qty: 1 }], 2); // still seated

    const visits = (await request('/api/admin/day', owner)).data.tableVisits;
    assert.equal(visits.length, 2, 'two parties; the counter sale is not a table');
    const one = visits.find((v) => v.table_id === t1.id), two = visits.find((v) => v.table_id === t2.id);
    assert.ok(one.time_in && one.time_out && one.time_out >= one.time_in, 'time in and out');
    assert.equal(one.guests, 3);
    assert.deepEqual(one.receipts.length, 2);
    assert.deepEqual(one.items.map((i) => [i.name, i.qty]).sort(), [[kebab.name, 3], [other.name, 1]].sort());
    assert.equal(one.sales_cents, total);
    assert.equal(one.cost_cents, 3 * 4500, 'three kebabs at ₱45.00 in ingredients');
    assert.equal(one.uncosted, 1, 'the dish without a recipe');
    assert.equal(one.profit_cents, total - one.tax_cents - 3 * 4500);
    assert.equal(two.time_out, null, 'still seated');
    assert.equal(two.guests, 2);
  } finally { await server.close(); }
});

test('the admin sees the bar’s open drinks apart from the kitchen’s food', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos');
    const { prepStation } = await import('../dining-domain.js');
    const menu = (await request('/api/menu', pos)).data.items.filter((i) => i.available && !i.addon_for);
    const drink = menu.find((i) => prepStation(i) === 'barista'), food = menu.find((i) => prepStation(i) === 'kitchen');
    assert.equal((await request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 1_000_000, items: [{ menuItemId: drink.id, qty: 2 }, { menuItemId: food.id, qty: 1 }] })).status, 201);
    const at = async (station, who = owner) => (await request(`/api/kitchen/tickets?station=${station}`, who));
    const bar = (await at('barista')).data, kitchen = (await at('kitchen')).data;
    assert.equal(bar.length, 1); assert.equal(kitchen.length, 1);
    assert.ok(bar[0].items.some((i) => i.name === drink.name && i.station === 'barista'));
    // A manager given the Live panel can look, but not take over a station.
    await request('/api/admin/accounts', owner, { name: 'Mia', role: 'manager', pages: ['live'], password: 'mia-manager-1' });
    const mia = (await request('/api/login', '', { role: 'admin', secret: 'mia-manager-1' })).cookie;
    assert.equal((await at('barista', mia)).status, 200);
    assert.equal((await request('/api/kitchen/takeover', mia, {})).status, 403);
  } finally { await server.close(); }
});

test('Table sheet: waiter, food in and out per order (an additional order gets its own line), counter sales apart', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos'), kitchen = await login('kitchen');
    assert.equal((await request('/api/admin/staff', owner, { name: 'Lea', role: 'barista', code: '4821' })).status, 201);
    const lea = (await request('/api/login', '', { role: 'barista', secret: '4821' })).cookie;
    const { prepStation } = await import('../dining-domain.js');
    const menu = (await request('/api/menu', pos)).data.items.filter((i) => i.available && !i.addon_for);
    const food = menu.find((i) => prepStation(i) === 'kitchen');
    const [t1] = (await request('/api/tables', pos)).data.filter((t) => t.kind !== 'takeout');
    const send = (who, items) => request('/api/orders', who, { clientId: crypto.randomUUID(), payLater: true, staffCode: '4821', table: { tableId: t1.id, guests: 4 }, items });
    const sent = await send(lea, [{ menuItemId: food.id, qty: 1 }]); assert.equal(sent.status, 201, JSON.stringify(sent.data)); const first = sent.data;
    assert.equal((await request(`/api/orders/${first.id}/kitchen`, kitchen, { status: 'ready' }, 'PATCH')).status, 200, 'the kitchen serves it');
    await send(lea, [{ menuItemId: food.id, qty: 2 }]); // an additional order, still being made
    await request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 1_000_000, items: [{ menuItemId: food.id, qty: 1 }] });

    const day = (await request('/api/admin/day', owner)).data;
    const v = day.tableVisits.find((x) => x.table_id === t1.id);
    assert.deepEqual(v.waiters, ['Lea']);
    assert.equal(v.orders.length, 2, 'one line per order');
    assert.ok(v.orders[0].food_out && !v.orders[0].serving, 'the first order was served');
    assert.ok(v.orders[0].food_out >= v.orders[0].food_in);
    assert.equal(v.orders[1].serving, true, 'the additional order is still being made');
    assert.equal(day.counterSales.length, 1, 'the counter sale is on its own tab');
    assert.equal(day.counterSales[0].items[0].name, food.name);
    // A manager can be given the sheet on its own.
    await request('/api/admin/accounts', owner, { name: 'Mia', role: 'manager', pages: ['sheet'], password: 'mia-manager-1' });
    const mia = (await request('/api/login', '', { role: 'admin', secret: 'mia-manager-1' })).cookie;
    assert.equal((await request('/api/admin/day', mia)).status, 200);
  } finally { await server.close(); }
});
