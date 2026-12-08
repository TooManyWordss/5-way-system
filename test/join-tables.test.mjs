import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('joined tables pay one bill, table by table, and come apart once paid', async () => {
  const server = await launch();
  try {
    const { request, login } = server, pos = await login('pos'), waiter = await login('barista');
    const items = (await request('/api/menu', pos)).data.items, kebab = items.find((i) => i.name === 'Beef Kebab'), latte = items.find((i) => /latte/i.test(i.name) && i.available);
    const tables = (await request('/api/tables', pos)).data, [c1, c2, c3, c4] = ['C-1', 'C-2', 'C-3', 'C-4'].map((n) => tables.find((t) => t.name === n));
    const send = (t, item, guests = 2) => request('/api/orders', waiter, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: t.id, guests }, items: [{ menuItemId: item.id, qty: 1 }] });
    const a = await send(c1, kebab, 3), b = await send(c2, latte, 2);
    assert.equal(a.status, 201); assert.equal(b.status, 201);

    // A waiter joins C-1 with C-2 and the still-empty C-3.
    const joined = await request(`/api/tables/${c1.id}/join`, waiter, { tableIds: [c2.id, c3.id] });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.message, 'C-1 + C-2 + C-3 joined · one bill');
    let now = (await request('/api/tables', pos)).data;
    assert.deepEqual(now.find((t) => t.id === c3.id).group.tables.map((t) => t.name), ['C-1', 'C-2', 'C-3']);
    assert.equal(now.find((t) => t.id === c4.id).group, null);

    // C-3's guests arrive and order: it's on the same bill.
    const c = await send(c3, latte, 1);
    const bill = (await request(`/api/tables/${c2.id}/bill`, pos)).data;
    assert.equal(bill.joined, 'C-1 + C-2 + C-3');
    assert.deepEqual(bill.orders.map((o) => o.id).sort(), [a.data.id, b.data.id, c.data.id].sort());

    // Asking for the bill from any of them counts for the group.
    assert.equal((await request(`/api/tables/${c3.id}/request-bill`, waiter, { paymentMethod: 'cash' })).status, 200);

    // Paying on C-2 pays all three, prints table by table, and frees them all.
    const due = bill.orders.reduce((n, o) => n + o.total_cents, 0);
    const paid = await request(`/api/tables/${c2.id}/pay`, pos, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: due, totalCents: due });
    assert.equal(paid.status, 200);
    assert.equal(paid.data.total_cents, due);
    assert.equal(paid.data.table_name, 'C-1 + C-2 + C-3');
    assert.equal(paid.data.guests, 6);
    assert.deepEqual(paid.data.sections.map((s) => [s.table_name, s.items.map((i) => i.name)]), [['C-1', [kebab.name]], ['C-2', [latte.name]], ['C-3', [latte.name]]]);
    now = (await request('/api/tables', pos)).data;
    for (const t of [c1, c2, c3]) {
      const row = now.find((x) => x.id === t.id);
      assert.equal(row.party, null, `${t.name} is free`);
      assert.equal(row.group, null, `${t.name} is no longer joined`);
    }

    // Unjoin: one table leaves, and a group of two left with one comes apart.
    await request(`/api/tables/${c1.id}/join`, pos, { tableIds: [c2.id] });
    assert.equal((await request(`/api/tables/${c2.id}/unjoin`, pos, {})).status, 200);
    now = (await request('/api/tables', pos)).data;
    assert.equal(now.find((t) => t.id === c1.id).group, null);
    assert.equal((await request(`/api/tables/${c1.id}/unjoin`, pos, {})).status, 409);
    assert.equal((await request(`/api/tables/${c1.id}/join`, pos, { tableIds: [] })).status, 400);

    // The cashier turns the cashier copy off; waiters can't.
    assert.equal((await request('/api/printers/settings', pos)).data.cashierCopy, true);
    assert.equal((await request('/api/printers/settings', waiter, { cashierCopy: false }, 'PUT')).status, 401);
    assert.equal((await request('/api/printers/settings', pos, { cashierCopy: false }, 'PUT')).data.cashierCopy, false);
    assert.equal((await request('/api/printers/settings', waiter)).data.cashierCopy, false);
  } finally {
    await server.close();
  }
});
