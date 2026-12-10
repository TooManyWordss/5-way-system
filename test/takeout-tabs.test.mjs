import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('takeout tab: like a table without the table, paid at pickup', async () => {
  const server = await launch();
  try {
    const { request, login } = server, pos = await login('pos'), waiter = await login('barista'), owner = await login('admin');
    const latte = (await request('/api/menu', pos)).data.items.find((i) => /latte/i.test(i.name) && i.available);
    const maria = (await request('/api/takeout', pos, { name: 'Maria' })).data, again = (await request('/api/takeout', pos, { name: 'maria' })).data;
    const plain = (await request('/api/takeout', pos, {})).data;
    assert.deepEqual([maria.name, again.name, plain.name], ['Takeout · Maria', 'Takeout · maria (2)', 'Takeout 1']);
    const tables = async () => (await request('/api/tables', pos)).data;
    assert.ok(!(await tables()).some((t) => t.kind === 'takeout'), 'empty tabs aren’t listed');

    const send = (id) => request('/api/orders', pos, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: id, guests: 1 }, items: [{ menuItemId: latte.id, qty: 1 }] });
    const first = await send(maria.id); assert.equal(first.status, 201); assert.equal(first.data.status, 'open'); assert.equal(first.data.table_name, 'Takeout · Maria');
    assert.equal((await send(maria.id)).status, 201, 'more can be added');
    const tab = (await tables()).find((t) => t.id === maria.id);
    assert.equal(tab.kind, 'takeout'); assert.equal(tab.party.unpaid_cents, first.data.total_cents * 2);
    assert.ok(!(await request('/api/admin/tables', owner)).data.some((t) => t.kind === 'takeout'), 'not in the floor editor');
    assert.equal((await request(`/api/tables/${maria.id}/join`, pos, { tableIds: [(await tables()).find((t) => t.kind !== 'takeout').id] })).status, 400);

    const bill = (await request(`/api/tables/${maria.id}/bill`, pos)).data, total = bill.orders.reduce((n, o) => n + o.total_cents, 0);
    const paid = await request(`/api/tables/${maria.id}/pay`, pos, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: total, totalCents: total });
    assert.equal(paid.status, 200); assert.equal(paid.data.total_cents, total);
    assert.ok(!(await tables()).some((t) => t.id === maria.id), 'gone once paid');
    assert.equal((await send(maria.id)).status, 409, 'a paid tab takes no more orders');

    // A waiter opens a takeout tab too, sends the order and asks for the bill; the cashier takes the payment.
    const jun = await request('/api/takeout', waiter, { name: 'Jun' });
    assert.equal(jun.status, 201); assert.equal(jun.data.name, 'Takeout · Jun');
    const fromWaiter = await request('/api/orders', waiter, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: jun.data.id, guests: 1 }, items: [{ menuItemId: latte.id, qty: 2 }] });
    assert.equal(fromWaiter.status, 201); assert.equal(fromWaiter.data.status, 'open');
    assert.ok((await request('/api/tables', waiter)).data.some((t) => t.id === jun.data.id && t.kind === 'takeout' && t.party), 'the waiter sees the tab');
    assert.equal((await request(`/api/tables/${jun.data.id}/request-bill`, waiter, { paymentMethod: 'cash' })).status, 200);
    const junBill = (await request(`/api/tables/${jun.data.id}/bill`, pos)).data, junTotal = junBill.orders.reduce((n, o) => n + o.total_cents, 0);
    assert.equal((await request(`/api/tables/${jun.data.id}/pay`, waiter, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: junTotal, totalCents: junTotal })).status, 401, 'the waiter can’t take payment');
    assert.equal((await request(`/api/tables/${jun.data.id}/pay`, pos, { billId: crypto.randomUUID(), paymentMethod: 'cash', cashTenderedCents: junTotal, totalCents: junTotal })).status, 200);
  } finally { await server.close(); }
});
