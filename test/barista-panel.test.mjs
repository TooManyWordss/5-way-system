import assert from 'node:assert/strict';
import test from 'node:test';
import { io } from 'socket.io-client';
import { launch } from './support/server.mjs';
import { applyDining, prepStation } from '../dining-domain.js';

// The barista's queue on the cashier's screen: it starts and finishes drinks and desserts, never the kitchen's food.
test('the cashier’s screen moves the barista’s items along, and only those', async () => {
  const server = await launch(), { request, login, base } = server;
  let till;
  try {
    const [pos, kitchen] = [await login('pos'), await login('kitchen')];
    const menu = (await request('/api/menu', pos)).data.items.filter((i) => i.available && !i.per_grams && !i.has_pieces);
    const drink = menu.find((i) => i.category === 'Hot Coffee'), food = menu.find((i) => prepStation(i) === 'kitchen');
    till = io(base, { auth: { screen: 'pos' }, extraHeaders: { cookie: pos }, transports: ['websocket'] });
    await new Promise((resolve, reject) => { till.on('connect', resolve); till.on('connect_error', reject); });
    let heard = 0; till.on('ticket.updated', () => { heard++; });
    const ring = async (n, items) => (await request('/api/orders', pos, { clientId: `panel-${n}`, items, cashTenderedCents: 10_000_000 })).data;
    const order = await ring(1, [{ menuItemId: drink.id, qty: 2 }, { menuItemId: food.id, qty: 1 }]);
    await ring(2, [{ menuItemId: food.id, qty: 1 }]);
    const queue = async () => (await request('/api/pos/barista-tickets', pos)).data.map((o) => o.id);
    assert.deepEqual(await queue(), [order.id], 'an order of food only isn’t the barista’s');

    const of = (station) => order.items.find((i) => i.station === station);
    const item = (id, state) => request(`/api/orders/${order.id}/items/${id}/kitchen`, pos, { state }, 'PATCH');
    assert.equal((await item(of('kitchen').id, 'ready')).status, 404, 'the food stays the kitchen’s');
    const states = (o) => o.items.map((i) => [i.station, !!i.kitchen_started_at, !!i.kitchen_ready_at]);
    assert.deepEqual(states((await item(of('barista').id, 'cooking')).data), [['barista', true, false], ['kitchen', false, false]]);
    // All done, even if the request names the kitchen.
    const done = await request(`/api/orders/${order.id}/kitchen`, pos, { status: 'ready', station: 'kitchen' }, 'PATCH');
    assert.deepEqual(states(done.data), [['barista', true, true], ['kitchen', false, false]]);
    assert.deepEqual(await queue(), []);
    assert.ok((await request('/api/kitchen/tickets', kitchen)).data.some((o) => o.id === order.id), 'the kitchen still has its part');
    const ready = (await request('/api/pos/ready', pos)).data.find((p) => p.key === `order:${order.id}`);
    assert.deepEqual([ready.complete, ready.items.map((i) => i.from)], [false, ['barista']]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(heard, 2, 'every till hears');
  } finally { till?.close(); await server.close(); }
});

test('on Unpaid tabs too, the cashier’s screen finishes the barista’s lines only', () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const line = (id, station) => ({ id, station, qty: 1, ready_qty: 0, sends_to_kitchen: 1, unit_price_cents: 100, name: id });
  const state = { tables: {}, counterOrders: {}, visits: { v: { id: 'v', version: 1, status: 'open', submissions: [{ id: 's', submitted_at: at, lines: [line('tea', 'barista'), line('rice', 'kitchen')] }] } } };
  const run = (type, payload) => applyDining(state, { type, targetId: 'v', expectedVersion: 1, at: new Date().toISOString(), payload: { submissionId: 's', ...payload } }, { role: 'pos' }).visits.v.submissions[0].lines.map((l) => l.ready_qty);
  assert.deepEqual(run('kitchen.ready', { station: 'barista' }), [1, 0]);
  assert.deepEqual(run('kitchen.line', { station: 'barista', lineId: 'tea', ready_qty: 1 }), [1, 0]);
  assert.throws(() => run('kitchen.line', { station: 'barista', lineId: 'rice', ready_qty: 1 }));
  assert.throws(() => run('kitchen.ready', { station: 'kitchen' }));
  assert.throws(() => run('kitchen.ready', {}));
});
