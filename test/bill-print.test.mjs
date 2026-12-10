import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { io as connect } from 'socket.io-client';
import { launch } from './support/server.mjs';

test('a table’s bill prints on the cashier printer before they pay', async () => {
  const server = await launch();
  const sockets = [];
  try {
    const { request, login } = server, pos = await login('pos'), waiter = await login('barista');
    const items = (await request('/api/menu', pos)).data.items, kebab = items.find((i) => i.name === 'Beef Kebab'), latte = items.find((i) => /latte/i.test(i.name) && i.available);
    const tables = (await request('/api/tables', pos)).data, [c1, c2, c3] = ['C-1', 'C-2', 'C-3'].map((n) => tables.find((t) => t.name === n));
    const send = (t, item) => request('/api/orders', waiter, { clientId: crypto.randomUUID(), payLater: true, table: { tableId: t.id, guests: 2 }, items: [{ menuItemId: item.id, qty: 1 }] });

    // Nothing ordered yet: nothing to print. No till open: it says the printer didn't print.
    assert.equal((await request(`/api/tables/${c1.id}/print-bill`, waiter, {})).status, 409);
    await send(c1, kebab); await send(c2, latte);
    assert.equal((await request(`/api/tables/${c1.id}/print-bill`, waiter, {})).status, 503);

    // The till holds the cashier printer.
    const till = connect(server.base, { extraHeaders: { cookie: pos }, auth: { store: 'ambiente' }, transports: ['websocket'] }); sockets.push(till);
    await new Promise((ok, fail) => { till.on('connect', ok); till.on('connect_error', fail); });
    const printed = [];
    till.on('slips.takeover', (data, answer) => { printed.push(data); answer({ ok: true }); });
    till.emit('printer.share', { holds: ['cashier'], names: { cashier: 'Print screen' } });
    await new Promise((r) => setTimeout(r, 200));

    // A waiter asks for C-1's bill: it prints at once.
    const asked = await request(`/api/tables/${c1.id}/request-bill`, waiter, { paymentMethod: 'cash' });
    assert.deepEqual([asked.status, asked.data.printed], [200, true]);
    const bill = printed.at(-1).bill;
    assert.equal(bill.heading, 'BILL - NOT YET PAID');
    assert.equal(bill.table_name, 'C-1');
    assert.deepEqual(bill.items.map((i) => i.name), [kebab.name]);
    assert.equal(bill.total_cents, (await request(`/api/tables/${c1.id}/bill`, pos)).data.orders.reduce((n, o) => n + o.total_cents, 0));

    // Joined with C-2 (and an empty C-3), Print bill prints them all, table by table.
    await request(`/api/tables/${c1.id}/join`, pos, { tableIds: [c2.id, c3.id] });
    const again = await request(`/api/tables/${c3.id}/print-bill`, waiter, {});
    assert.equal(again.status, 200, JSON.stringify(again.data));
    const joined = printed.at(-1).bill;
    assert.equal(joined.table_name, 'C-1 + C-2 + C-3');
    assert.deepEqual(joined.sections.map((s) => s.table_name), ['C-1', 'C-2']);
    assert.equal(joined.items.length, 2);

    // Still unpaid: printing the bill doesn't bill them out.
    assert.ok((await request('/api/tables', pos)).data.find((t) => t.id === c1.id).party.unpaid_cents > 0);
  } finally { for (const s of sockets) s.close(); await server.close(); }
});
