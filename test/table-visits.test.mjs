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
