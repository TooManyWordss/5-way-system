import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('the new drinks are on the menu, and the owner edits a drink and its sizes together', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos');
    const menu = async () => (await request('/api/menu', pos)).data.items;
    const price = (items, name) => items.find((i) => i.name === name)?.price_cents;
    let items = await menu();
    for (const [name, cents] of [['Bottled Water', 5000], ['Coke Zero', 14000], ['Coke Float', 17000], ['Iced Kalamansi (16oz)', 18900], ['Iced Kalamansi (20oz)', 21900],
      ['Iced Spanish Latte (16oz)', 20900], ['Iced Spanish Latte (20oz)', 22900], ['Hot Spanish Latte (12oz)', 18900], ['Hot Spanish Latte (16oz)', 20900], ['Hot Spanish Latte (20oz)', 21900],
      ['Iced Tea (16oz)', 19900], ['Iced Tea (20oz)', 22900], ['Iced Matcha Green Tea (16oz)', 20900], ['Iced Matcha Green Tea (20oz)', 23900], ['Iced Cappuccino (16oz)', 20900], ['Iced Cappuccino (20oz)', 22900]]) {
      assert.equal(price(items, name), cents, name);
    }
    assert.equal(items.find((i) => i.name === 'Coke Zero').category, 'Soft Drinks');

    // Reprice the 16oz, mark the 20oz sold out, and add a 24oz.
    const put = (body, who = owner) => request('/api/dining/menu-sizes', who, body, 'PUT');
    const tea16 = items.find((i) => i.name === 'Iced Tea (16oz)'), tea20 = items.find((i) => i.name === 'Iced Tea (20oz)');
    let r = await put({ oldName: 'Iced Tea', name: 'Iced Tea', category: 'Tea Drinks', sizes: [{ id: tea16.id, size: '16oz', price_cents: 20500 }, { id: tea20.id, size: '20oz', price_cents: 22900, available: false }, { size: '24oz', price_cents: 25900 }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    items = await menu();
    assert.equal(price(items, 'Iced Tea (16oz)'), 20500);
    assert.equal(items.find((i) => i.name === 'Iced Tea (16oz)').id, tea16.id, 'keeps its ID');
    assert.equal(items.find((i) => i.name === 'Iced Tea (20oz)').available, 0);
    assert.equal(price(items, 'Iced Tea (24oz)'), 25900);

    // Rename the drink and take the 24oz off: the sizes follow the new name; the 24oz leaves the menu.
    const tea24 = items.find((i) => i.name === 'Iced Tea (24oz)');
    r = await put({ oldName: 'Iced Tea', name: 'House Iced Tea', category: 'Tea Drinks', sizes: [{ id: tea16.id, size: '16oz', price_cents: 20500 }, { id: tea20.id, size: '20oz', price_cents: 22900 }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    items = await menu();
    assert.deepEqual(items.filter((i) => /Iced Tea/.test(i.name)).map((i) => i.name).sort(), ['House Iced Tea (16oz)', 'House Iced Tea (20oz)']);
    assert.equal(items.find((i) => i.id === tea24.id), undefined);

    // A new drink with sizes, and a one-size drink.
    assert.equal((await put({ name: 'Iced Ube Latte', category: 'Iced Coffee', sizes: [{ size: '16oz', price_cents: 21900 }, { size: '20oz', price_cents: 23900 }] })).status, 200);
    assert.equal((await put({ name: 'Sparkling Water', category: 'Soft Drinks', sizes: [{ size: '', price_cents: 9000 }] })).status, 200);
    items = await menu();
    assert.equal(price(items, 'Iced Ube Latte (20oz)'), 23900);
    assert.equal(price(items, 'Sparkling Water'), 9000);

    // Mistakes are refused, and only the owner may edit.
    assert.equal((await put({ name: 'Iced Latte', category: 'Iced Coffee', sizes: [{ size: '16oz', price_cents: 100 }] })).status, 409, 'already on the menu');
    assert.equal((await put({ name: 'Mystery', category: 'Iced Coffee', sizes: [{ size: '16oz', price_cents: 100 }, { size: '', price_cents: 200 }] })).status, 400, 'every size named');
    assert.equal((await put({ name: 'Mystery', category: 'Iced Coffee', sizes: [{ size: '16oz', price_cents: 100 }, { size: '16OZ', price_cents: 200 }] })).status, 400, 'no repeated size');
    assert.equal((await put({ name: 'Mystery', category: 'Iced Coffee', sizes: [] })).status, 400);
    assert.equal((await put({ name: 'Mystery', category: 'Iced Coffee', sizes: [{ size: '16oz', price_cents: 100 }] }, pos)).status, 401);
  } finally {
    await server.close();
  }
});
