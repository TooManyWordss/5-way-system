import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

test('fries come out of stock: 100 g with burgers and Fiesta Strips, 200 g French Fries, 300 g Truffle Parmesan Fries', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin');
    const menu = (await request('/api/menu', dev)).data.items, recipes = (await request('/api/admin/recipes', dev)).data;
    const fries = (name) => recipes.find((r) => r.name === 'Fries' && r.menu_item_id === menu.find((m) => m.name === name).id)?.qty;
    for (const name of ['Classic American Angus Cheese Burger', 'Truffle Cheese Burger', 'Double Cheese Burger', 'Spicy Fried Chicken Burger', 'Fiesta Strips']) assert.equal(fries(name), 0.1, name);
    assert.equal(fries('French Fries'), 0.2); assert.equal(fries('Truffle Parmesan Fries'), 0.3);
  } finally { await server.close(); }
});

test('prices rise 10% on schedule; everyone with admin access is told; the developer or an owner can undo within 48 hours', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin'), pos = await login('pos');
    await request('/api/admin/accounts', dev, { name: 'Rico', role: 'owner', password: 'rico-owner-pass' });
    await request('/api/admin/accounts', dev, { name: 'Vic', role: 'viewer', password: 'vic-viewer-12' });
    const rico = (await request('/api/login', '', { role: 'admin', secret: 'rico-owner-pass' })).cookie, vic = (await request('/api/login', '', { role: 'admin', secret: 'vic-viewer-12' })).cookie;
    assert.equal((await request('/api/admin/price-rise', dev)).data.next, '2027-06-10');
    const before = (await request('/api/menu', pos)).data.items;
    assert.equal((await request('/api/admin/price-rise/next', rico, { date: today() }, 'PUT')).status, 403, 'only the developer moves it');
    const ran = await request('/api/admin/price-rise/next', dev, { date: today() }, 'PUT');
    assert.equal(ran.status, 200); assert.ok(ran.data.rose); assert.ok(ran.data.next > today());
    const after = (await request('/api/menu', pos)).data.items;
    for (const m of before.slice(0, 20)) assert.equal(after.find((a) => a.id === m.id).price_cents, Math.ceil(m.price_cents * 1.1 / 100) * 100, m.name);
    const seenByViewer = (await request('/api/admin/price-rise', vic)).data;
    assert.equal(seenByViewer.rises[0].seen, false); assert.equal(seenByViewer.rises[0].can_revert, false);
    assert.equal((await request(`/api/admin/price-rise/${ran.data.rose}/revert`, vic, {})).status, 403);
    // One price was changed again since: the undo leaves it alone.
    const changed = before[0];
    await request('/api/admin/staff', dev, { name: 'Ana', role: 'pos', code: '4821' });
    assert.equal((await request(`/api/pos/menu/${changed.id}/price`, pos, { priceCents: 77700, staffCode: '4821' })).status, 200);
    const undo = await request(`/api/admin/price-rise/${ran.data.rose}/revert`, rico, {});
    assert.equal(undo.status, 200); assert.equal(undo.data.kept, 1);
    const back = (await request('/api/menu', pos)).data.items;
    assert.equal(back.find((m) => m.id === before[1].id).price_cents, before[1].price_cents);
    assert.equal(back.find((m) => m.id === changed.id).price_cents, 77700);
    assert.equal((await request(`/api/admin/price-rise/${ran.data.rose}/revert`, dev, {})).status, 409);
  } finally { await server.close(); }
});

test('overview insights: per item and category statistics, and suggestions', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin'), pos = await login('pos');
    const menu = (await request('/api/menu', pos)).data.items, fries = menu.find((m) => m.name === 'French Fries');
    for (let n = 0; n < 3; n++) {
      const r = await request('/api/orders', pos, { clientId: `t${n}`, paymentMethod: 'cash', cashTenderedCents: 100000, items: [{ menuItemId: fries.id, qty: 2 }] });
      assert.equal(r.status, 201, JSON.stringify(r.data));
    }
    const d = (await request('/api/admin/insights?days=30', dev)).data;
    const f = d.items.find((i) => i.id === fries.id);
    assert.equal(f.qty, 6); assert.equal(f.rank, 1); assert.equal(f.share, 100);
    assert.equal(d.categories[0].category, fries.category);
    assert.ok(d.suggestions.some((s) => s.title.includes('French Fries is your best seller')));
    assert.ok(d.suggestions.some((s) => /sold nothing/.test(s.title)));
    assert.equal(d.hours.length, 24);
  } finally { await server.close(); }
});
