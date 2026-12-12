import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { io } from 'socket.io-client';
import { encodeHouseOrder } from '../client/src/printing/escpos.ts';
import { launch } from './support/server.mjs';

const until = async (check, ms = 4000) => { for (let t = 0; t < ms; t += 50) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error('timed out'); };
const admins = async ({ request, login }) => {
  const dev = await login('admin'), as = async (secret) => (await request('/api/login', '', { role: 'admin', secret })).cookie;
  const add = async (name, role, powers, extra = {}) => { const r = await request('/api/admin/accounts', dev, { name, role, powers, password: `${name.toLowerCase().replace(/\W/g, '')}-password-1`, ...extra }); assert.equal(r.status, 201, JSON.stringify(r.data)); return { id: r.data.id, cookie: await as(`${name.toLowerCase().replace(/\W/g, '')}-password-1`) }; };
  return { dev, as, add };
};

test('on the house: any one approver approves; then only the stock changes and only the cashier prints', async () => {
  const server = await launch(), sockets = [];
  try {
    const { request, login, base } = server, { dev, add } = await admins(server);
    const pos = await login('pos'), kitchen = await login('kitchen'), waiter = await login('barista');
    const menu = (await request('/api/menu', pos)).data.items, food = menu.find((m) => m.category === 'Burgers / Sandwiches'), drink = menu.find((m) => m.category === 'Hot Coffee');
    const stock = (await request('/api/inventory/items', dev, { name: 'House bun', unit: 'pcs', quantity: 10, threshold: 0 })).data;
    const db = new DatabaseSync(path.join(server.dir, fs.readdirSync(server.dir).find((f) => /^(cafe|data|ambiente).*\.db$/.test(f))));
    db.prepare('DELETE FROM menu_recipes WHERE menu_item_id IN (?, ?)').run(food.id, drink.id);
    db.prepare('INSERT INTO menu_recipes (menu_item_id, inventory_item_id, qty) VALUES (?, ?, 2)').run(food.id, stock.id);
    const table = (await request('/api/tables', pos)).data[0];
    const ask = (clientId) => request('/api/house-orders', pos, { clientId, items: [{ menuItemId: food.id, qty: 2, note: 'No onions' }, { menuItemId: drink.id, qty: 1 }], table: { tableId: table.id, guests: 3 } });
    const left = async () => (await request('/api/inventory', dev)).data.find((i) => i.id === stock.id).quantity;

    assert.equal((await ask('none')).status, 409, 'no approver yet');
    const oshane = await add('Oshane', 'manager', ['house'], { pages: ['sales'] }), shivam = await add('Shivam D', 'owner', ['house', 'admins']), rico = await add('Rico', 'owner', []);
    const day = async () => { const d = (await request('/api/admin/day', dev)).data; return { gross: d.summary.gross_cents, n: d.summary.order_count, orders: d.orders.length, top: d.topItems.length, visits: d.tableVisits.length, counter: d.counterSales.length, logs: d.logs.filter((l) => /house/i.test(l.message)).length }; };
    const before = await day();

    // The till holds the cashier printer; the kitchen and a waiter tablet are open with theirs.
    const printed = [], elsewhere = [];
    const open = (cookie, screen, holds, got) => new Promise((resolve) => { const s = io(base, { auth: { screen }, extraHeaders: { cookie }, transports: ['websocket'] }); sockets.push(s); s.on('slips.takeover', (d, ok) => { got.push(d); ok({ ok: true }); }); s.on('slip.print', (d, ok) => { got.push(d); ok({ ok: true }); }); s.on('screen.check', (ok) => ok({})); s.on('connect', () => { s.emit('printer.share', { holds }); resolve(s); }); });
    await open(pos, 'pos', ['cashier'], printed); await open(kitchen, 'kitchen', ['kitchen'], elsewhere); await open(waiter, 'barista', ['barista'], elsewhere);

    const asked = await ask('one');
    assert.equal(asked.status, 201); assert.equal(asked.data.status, 'pending');
    assert.deepEqual(asked.data.approvers.map((a) => [a.name, a.decision]), [['Oshane', null], ['Shivam D', null]]);
    assert.equal((await ask('one')).data.id, asked.data.id, 'a retry is the same request');
    assert.equal((await request('/api/house-orders', waiter, { clientId: 'w', items: [], table: {} })).status, 401, 'cashier only');
    const url = `/api/admin/house/${asked.data.id}`;
    assert.equal((await request(url, pos, { decision: 'approve' })).status, 401);
    assert.equal((await request(url, rico.cookie, { decision: 'approve' })).status, 403, 'an owner who isn’t an approver');
    assert.equal((await request('/api/admin/house', rico.cookie)).status, 403);
    assert.equal((await request(url, dev, { decision: 'approve' })).status, 403, 'nor the Developer');

    assert.equal(await left(), 10); assert.equal(printed.length, 0, 'nothing before an approval');
    const answer = await request(url, oshane.cookie, { decision: 'approve' });
    assert.equal(answer.data.status, 'approved', 'one approval is enough');
    assert.deepEqual(answer.data.approvers.map((a) => a.name), ['Oshane'], 'the slip names who approved');
    assert.equal(await left(), 6);
    for (const decision of ['approve', 'decline']) assert.equal((await request(url, shivam.cookie, { decision })).status, 409, 'the first answer decides');
    assert.equal(await left(), 6);

    await until(() => printed.length);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(printed.length, 1); assert.equal(elsewhere.length, 0, 'nothing at the kitchen or the bar');
    assert.deepEqual(printed[0].house.items.map((i) => [i.qty, i.name]), [[2, food.name], [1, drink.name]], 'the whole order');
    for (const at of ['kitchen', 'barista']) assert.ok(!JSON.stringify((await request(`/api/kitchen/tickets?station=${at}`, kitchen)).data).includes(food.name), `${at} tickets`);
    assert.equal((await request('/api/house-orders', pos)).data.orders[0].printed, false, 'until the till says it printed');
    assert.equal((await request(`/api/house-orders/${asked.data.id}/printed`, pos, {})).status, 200);
    assert.equal((await request('/api/house-orders', pos)).data.orders[0].printed, true);

    // Not a sale anywhere: no orders, no table taken, no history; the inventory says what it was.
    assert.deepEqual(await day(), before);
    assert.equal((await request('/api/pos/today', pos)).data.orders.length, 0);
    assert.equal((await request('/api/tables', pos)).data[0].party ?? null, null);
    assert.ok(!(await request('/api/admin/activity', dev)).data.entries.some((e) => /house H-|House bun: -/i.test(e.what)));
    const log = db.prepare('SELECT kind, change, note FROM inventory_log WHERE item_id = ? ORDER BY id DESC LIMIT 1').get(stock.id);
    assert.deepEqual([log.kind, log.change], ['house', -4]); assert.match(log.note, /On the house H-/);

    // Either one can decline, and the cashier can take a request back.
    const second = (await ask('two')).data.id;
    assert.equal((await request(`/api/admin/house/${second}`, shivam.cookie, { decision: 'decline' })).data.status, 'declined');
    const third = (await ask('three')).data.id;
    assert.equal((await request(`/api/house-orders/${third}/cancel`, pos, {})).status, 200);
    assert.equal((await request(`/api/admin/house/${third}`, oshane.cookie, { decision: 'approve' })).status, 409);
    assert.equal(await left(), 6); assert.equal(printed.length, 1);
    db.close();
  } finally { sockets.forEach((s) => s.disconnect()); await server.close(); }
});

test('admins given the right see the accounts and add new ones, and nothing more', async () => {
  const server = await launch();
  try {
    const { request } = server, { dev, add } = await admins(server);
    const osh = await add('Oshane', 'manager', ['house', 'admins'], { pages: ['sales'] }), shiv = await add('Shivam D', 'owner', ['admins']), rico = await add('Rico', 'owner', []);
    const url = '/api/admin/accounts';
    assert.equal((await request(url, rico.cookie)).status, 403);
    const seen = (await request(url, osh.cookie)).data;
    assert.deepEqual(seen.accounts.map((a) => a.name), ['Oshane', 'Rico', 'Shivam D']); assert.equal(seen.developer, false);
    const made = await request(url, osh.cookie, { name: 'Vic', role: 'viewer', password: 'vic-viewer-12', powers: ['house', 'admins'] });
    assert.equal(made.status, 201);
    assert.deepEqual((await request(url, dev)).data.accounts.find((a) => a.name === 'Vic').powers, [], 'extra rights come from the Developer only');
    assert.equal((await request(url, osh.cookie, { name: 'Boss', role: 'owner', password: 'boss-owner-12' })).status, 403, 'a manager can’t make an owner');
    assert.equal((await request(url, shiv.cookie, { name: 'Boss', role: 'owner', password: 'boss-owner-12' })).status, 201);
    for (const [method, at, body] of [['PUT', `/${rico.id}`, { role: 'viewer' }], ['PUT', `/${rico.id}/password`, { password: 'changed-pass-1' }], ['DELETE', `/${rico.id}`, undefined]])
      assert.equal((await request(url + at, shiv.cookie, body, method)).status, 403, method);
  } finally { await server.close(); }
});

test('direct chat: a screen writes to one admin, only that admin sees it and answers', async () => {
  const server = await launch();
  try {
    const { request, login } = server, { dev, add } = await admins(server);
    const osh = await add('Oshane', 'manager', [], { pages: ['sales'] }), shiv = await add('Shivam D', 'viewer', []); await add('Ivy', 'inventory', []);
    for (const role of ['pos', 'barista', 'kitchen', 'inventory']) {
      const list = (await request('/api/chat', await login(role))).data.admins;
      assert.deepEqual(list.map((a) => a.name), ['Oshane', 'Shivam D', 'Developer'], role);
    }
    const pos = await login('pos'), kitchen = await login('kitchen');
    assert.equal((await request(`/api/chat/${osh.id}`, pos, { body: '  ' })).status, 400);
    assert.equal((await request('/api/chat/999', pos, { body: 'Hi' })).status, 404);
    assert.equal((await request(`/api/chat/${osh.id}`, pos, { body: 'Need change for 1000' })).status, 201);
    const inbox = (await request('/api/admin/chat', osh.cookie)).data;
    assert.equal(inbox.unread, 1); assert.equal(inbox.chats[0].name, 'Cashier tablet');
    for (const other of [shiv.cookie, dev]) {
      assert.equal((await request('/api/admin/chat', other)).data.chats.length, 0);
      assert.equal((await request('/api/admin/chat/thread?peer=screen:pos', other)).data.messages.length, 0);
      assert.equal((await request('/api/admin/chat', other, { peer: 'screen:pos', body: 'x' })).status, 404);
    }
    assert.equal((await request(`/api/chat/${osh.id}`, kitchen)).data.messages.length, 0, 'nor another screen');
    await request('/api/admin/chat/seen', osh.cookie, { peer: 'screen:pos' });
    assert.equal((await request('/api/admin/chat', osh.cookie, { peer: 'screen:pos', body: 'Coming' })).status, 201);
    const thread = (await request(`/api/chat/${osh.id}`, pos)).data.messages;
    assert.deepEqual(thread.map((m) => [m.admin, m.body, m.seen]), [[false, 'Need change for 1000', true], [true, 'Coming', false]]);
    assert.equal((await request('/api/chat', pos)).data.admins[0].unread, 1);
    await request(`/api/chat/${osh.id}/seen`, pos, {});
    assert.equal((await request('/api/chat', pos)).data.admins[0].unread, 0);
    assert.equal((await request(`/api/chat/${shiv.id}`, kitchen, { body: 'Gas is low' })).status, 201);
    assert.equal((await request('/api/admin/chat', shiv.cookie, { peer: 'screen:kitchen', body: 'Ok' })).status, 201, 'a viewer can answer their own chat');
  } finally { await server.close(); }
});

test('the ON THE HOUSE ORDER slip has the whole order, nothing to pay and who approved it', () => {
  const out = Buffer.from(encodeHouseOrder({ label: 'H-7', store: 'Café Ambiente', table_name: 'Table 5', guests: 2, staff_name: 'Lea', approved_by: ['Oshane', 'Shivam D'], items: [{ name: 'Burger', qty: 2, note: 'No onions' }, { name: 'Latte', qty: 1 }] }, { columns: 32, cut: true, drawer: true })).toString('latin1');
  for (const text of ['ON THE HOUSE', 'ORDER', 'Table 5', 'H-7', '2 x Burger', 'No onions', '1 x Latte', 'P0.00', 'Approved by Oshane & Shivam D', 'NOT A SALE']) assert.ok(out.includes(text), text);
  assert.ok(!out.includes('\x1bp'), 'the cash drawer stays shut');
});
