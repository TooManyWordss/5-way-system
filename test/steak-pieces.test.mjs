import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { io } from 'socket.io-client';
import { launch } from './support/server.mjs';

// USDA Prime and A5 Wagyu are stocked piece by piece: each piece is weighed when it comes in, the till sells a
// steak by picking a piece (its weight sets the price), and voiding the order puts the piece back.
test('steaks are stocked and sold piece by piece, each with its own weight', async () => {
  const server = await launch();
  const { request } = server;
  try {
    const inv = await server.login('inventory'), pos = await server.login('pos');
    const wagyuStock = (await request('/api/inventory', inv)).data.find((i) => i.name === 'Japanese Wagyu');
    assert.equal(wagyuStock.weighed, 1, 'Wagyu is stocked by the piece');
    assert.equal((await request(`/api/inventory/${wagyuStock.id}/stock`, inv, { kind: 'count', amount: 5 })).status, 400, 'no plain count for a weighed item');

    // Three pieces came in.
    const added = await request(`/api/inventory/${wagyuStock.id}/pieces`, inv, { weights: [85, 120, 64] });
    assert.equal(added.status, 201);
    assert.equal(added.data.item.quantity, 3);
    assert.deepEqual(added.data.pieces.map((p) => p.grams), [64, 85, 120]);
    assert.equal((await request(`/api/inventory/${wagyuStock.id}/pieces`, inv, { weights: [85, 0] })).status, 400);

    // The till picks the 85 g piece; it's priced by its weight and leaves the stock.
    const steak = (await request('/api/menu', pos)).data.items.find((i) => i.name === 'Japanese Kobe A5 Wagyu Steak');
    const offered = (await request(`/api/menu-pieces/${steak.id}`, pos)).data.pieces;
    assert.equal(offered.length, 3);
    const piece = offered.find((p) => p.grams === 85);
    const sale = (body) => request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 10_000_000, ...body });
    assert.equal((await sale({ items: [{ menuItemId: steak.id, qty: 1, grams: 85 }] })).status, 409, 'with pieces in stock, one must be picked');
    const sold = await sale({ items: [{ menuItemId: steak.id, qty: 1, pieceId: piece.id }] });
    assert.equal(sold.status, 201);
    assert.equal(sold.data.items[0].grams, 85);
    assert.equal(sold.data.items[0].unit_price_cents, steak.price_cents * 85 / steak.per_grams);
    assert.equal((await request(`/api/menu-pieces/${steak.id}`, pos)).data.pieces.length, 2);
    assert.equal((await sale({ items: [{ menuItemId: steak.id, qty: 1, pieceId: piece.id }] })).status, 409, 'a sold piece can’t be sold again');
    assert.equal((await request('/api/inventory', inv)).data.find((i) => i.id === wagyuStock.id).quantity, 2);

    // Voiding the order puts the piece back.
    assert.equal((await request(`/api/orders/${sold.data.id}/void`, pos, { reason: 'Wrong steak' })).status, 200);
    assert.equal((await request(`/api/menu-pieces/${steak.id}`, pos)).data.pieces.length, 3);
    assert.equal((await request('/api/inventory', inv)).data.find((i) => i.id === wagyuStock.id).quantity, 3);

    // A piece taken out (spoiled) needs a reason, and leaves the stock.
    const out = await request(`/api/inventory/pieces/${offered[0].id}/remove`, inv, { reason: 'Spoiled' });
    assert.equal(out.status, 200);
    assert.equal(out.data.item.quantity, 2);
  } finally {
    await server.close();
  }
});

// Taking something off an order prints ORDER CANCELLED for its station; with no kitchen tablet, the till prints it.
test('a voided order sends an ORDER CANCELLED slip, naming the table and the item', async () => {
  const server = await launch();
  const { request } = server;
  const pos = await server.login('pos');
  const till = io(server.base, { extraHeaders: { cookie: pos }, auth: { store: 'ambiente', screen: 'pos' } });
  try {
    await new Promise((ok) => till.on('connect', ok));
    const handed = [];
    till.on('slips.takeover', (data, answer) => { handed.push(data); answer({ ok: true }); });
    const items = (await request('/api/menu', pos)).data.items;
    const food = items.find((i) => i.available && /Chicken/.test(i.category));
    const table = (await request('/api/tables', pos)).data.find((t) => t.name === 'C-3');
    const order = await request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 10_000_000, table: { tableId: table.id, guests: 2 }, items: [{ menuItemId: food.id, qty: 2 }] });
    assert.equal((await request(`/api/orders/${order.data.id}/void`, pos, { reason: 'Changed their mind' })).status, 200);
    for (let i = 0; i < 40 && !handed.length; i++) await new Promise((r) => setTimeout(r, 100));
    const slip = handed[0]?.slips?.[0];
    assert.ok(slip, 'the till was asked to print it');
    assert.deepEqual([slip.banner, slip.prep, slip.table_name, slip.items[0].qty, slip.items[0].name], ['ORDER CANCELLED', 'kitchen', 'C-3', 2, food.name]);
  } finally {
    till.close();
    await server.close();
  }
});
