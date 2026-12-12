import test from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './support/server.mjs';

// An order still open on a table is not a sale yet, and it isn't a void either.
test('open table orders are not counted as voided in Trends or the 30-day table', async () => {
  const server = await launch();
  try {
    const { request, login } = server, pos = await login('pos'), admin = await login('admin');
    const item = (await request('/api/menu', pos)).data.items.find((i) => i.available && !i.per_grams && !i.has_pieces);
    const table = (await request('/api/tables', pos)).data[0], items = [{ menuItemId: item.id, qty: 1 }];
    const open = await request('/api/orders', pos, { clientId: 'open-1', payLater: true, table: { tableId: table.id, guests: 2 }, items });
    assert.equal(open.status, 201);
    const sold = await request('/api/orders', pos, { clientId: 'sold-1', cashTenderedCents: 10_000_000, items });
    assert.equal((await request(`/api/orders/${sold.data.id}/void`, pos, { reason: 'Wrong order' })).status, 200);
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const { summary, buckets } = (await request(`/api/admin/period?unit=month&date=${day}`, admin)).data;
    assert.deepEqual([summary.void_count, summary.void_cents, summary.order_count], [1, sold.data.total_cents, 0]);
    assert.equal(buckets.find((b) => b.key === day).void_count, 1);
    const [today] = (await request('/api/admin/history?days=30', admin)).data;
    assert.deepEqual([today.void_count, today.void_cents], [1, sold.data.total_cents]);
  } finally { await server.close(); }
});
