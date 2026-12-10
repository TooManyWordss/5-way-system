import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('End my shift: the next shift starts at zero, the day and each shift’s report stay', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos'), waiter = await login('barista');
    await request('/api/admin/staff', owner, { name: 'Ana', role: 'pos', code: '4821' });
    await request('/api/admin/staff', owner, { name: 'Cora', role: 'pos', code: '7373' });
    const latte = (await request('/api/menu', pos)).data.items.find((i) => /latte/i.test(i.name) && i.available);
    const sell = (code, method = 'cash') => request('/api/orders', pos, { clientId: crypto.randomUUID(), staffCode: code, paymentMethod: method, ...(method === 'cash' ? {} : { paymentReference: 'REF1' }), items: [{ menuItemId: latte.id, qty: 1 }] });
    const one = (await sell('4821')).data.total_cents; await sell('4821', 'card');
    const shifts = async () => (await request('/api/pos/shifts', pos)).data;

    let d = await shifts();
    assert.equal(d.shifts.length, 1); assert.equal(d.shifts[0].current, true);
    assert.deepEqual([d.shifts[0].revenue_cents, d.shifts[0].cash_cents, d.shifts[0].card_cents, d.shifts[0].order_count], [one * 2, one, one, 2]);
    assert.deepEqual(d.shifts[0].cashiers, ['Ana']);

    // A table ordered now and paid after the handover counts in this shift (order time).
    const c1 = (await request('/api/tables', pos)).data.find((t) => t.name === 'C-1');
    const tab = await request('/api/orders', pos, { clientId: crypto.randomUUID(), staffCode: '4821', payLater: true, table: { tableId: c1.id, guests: 2 }, items: [{ menuItemId: latte.id, qty: 1 }] });
    assert.equal(tab.status, 201); assert.equal((await shifts()).shifts[0].open_cents, one);
    assert.equal((await request('/api/pos/shifts/end', pos, {})).status, 403, 'needs a code');
    assert.equal((await request('/api/pos/shifts/end', waiter, { staffCode: '4821' })).status, 401, 'the till only');
    const ended = await request('/api/pos/shifts/end', pos, { staffCode: '4821' });
    assert.equal(ended.status, 201); assert.equal(ended.data.ended.revenue_cents, one * 2);
    assert.equal((await request('/api/pos/shifts/end', pos, { staffCode: '4821' })).status, 409, 'not twice in a row');

    d = await shifts();
    assert.equal(d.shifts.length, 2); assert.equal(d.shifts[1].current, true); assert.equal(d.shifts[1].revenue_cents, 0, 'back to zero');
    assert.equal(d.shifts[0].ended_by, 'Ana'); assert.equal(d.day.revenue_cents, one * 2);

    await sell('7373');
    const paidLater = await request(`/api/tables/${c1.id}/pay`, pos, { billId: crypto.randomUUID(), staffCode: '7373', paymentMethod: 'cash', cashTenderedCents: one, totalCents: one });
    assert.equal(paidLater.status, 200);
    d = await shifts();
    assert.deepEqual([d.shifts[0].revenue_cents, d.shifts[1].revenue_cents, d.day.revenue_cents], [one * 3, one, one * 4], 'the table paid later stays in the morning');
    assert.deepEqual(d.shifts[1].cashiers, ['Cora']); assert.equal(d.shifts[1].orders.length, 1);
    assert.equal((await request('/api/pos/shifts', waiter)).status, 200);

    const admin = (await request('/api/admin/shift-reports', owner)).data;
    assert.equal(admin.shifts.length, 2); assert.equal(admin.day.revenue_cents, one * 4);
    assert.equal((await request('/api/admin/shift-reports?date=2020-01-01', owner)).data.shifts.length, 0);
    assert.equal((await request('/api/admin/shift-reports', pos)).status, 401);
  } finally { await server.close(); }
});
