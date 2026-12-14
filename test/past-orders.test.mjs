import test from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './support/server.mjs';

const day = (ago) => new Date(Date.now() - ago * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

test('the cashier can open an earlier day’s orders to reprint them; nobody else on the floor can', async () => {
  const server = await launch();
  try {
    const { request, login } = server, pos = await login('pos'), waiter = await login('barista'), kitchen = await login('kitchen');
    const item = (await request('/api/menu', pos)).data.items.find((i) => i.available && !i.per_grams && !i.has_pieces);
    const sold = await request('/api/orders', pos, { clientId: 'old-1', createdAt: new Date(Date.now() - 86_400_000).toISOString(), cashTenderedCents: 10_000_000, items: [{ menuItemId: item.id, qty: 2, note: 'less salt' }] });
    assert.equal(sold.status, 201);
    assert.equal((await request('/api/pos/today', pos)).data.orders.length, 0);
    const past = await request(`/api/pos/orders?date=${day(1)}`, pos);
    assert.deepEqual([past.status, past.data.orders.length, past.data.orders[0].total_cents, past.data.orders[0].items[0].note], [200, 1, sold.data.total_cents, 'less salt']);
    assert.equal(past.data.summary, undefined);
    for (const bad of ['', 'yesterday', day(-1)]) assert.equal((await request(`/api/pos/orders?date=${bad}`, pos)).status, 400);
    for (const other of [waiter, kitchen, '']) assert.ok([401, 403].includes((await request(`/api/pos/orders?date=${day(1)}`, other)).status));
  } finally { await server.close(); }
});
