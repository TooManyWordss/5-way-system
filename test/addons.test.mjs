import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('add-ons go with their drink or dish, and the mugs sell from stock', async () => {
  const server = await launch();
  try {
    const { request, login } = server, pos = await login('pos'), inv = await login('inventory');
    const items = (await request('/api/menu', pos)).data.items, find = (n) => items.find((i) => i.name === n);
    const addons = items.filter((i) => i.addon_for);
    assert.deepEqual(addons.map((a) => `${a.name} ${a.price_cents / 100} ${a.addon_for}`).sort(), [
      'Butter 10 food', 'Extra Gravy 30 food', 'Honey 10 drink', 'Mashed Potato 119 food', 'Microwavable 15 both',
      'Roasted Cabbage 199 food', 'Sauce 30 drink', 'Shot Milk 15 drink', 'Steam Milk 120 drink', 'Syrup 15 drink']);
    assert.deepEqual(['Mug Doce', 'Mug Grande'].map((n) => [find(n).price_cents, find(n).category]), [[25000, 'Merchandise'], [30000, 'Merchandise']]);

    const latte = find('Cafe Latte (12oz)'), kebab = find('Beef Kebab');
    const order = await request('/api/orders', pos, { clientId: crypto.randomUUID(), cashTenderedCents: 1_000_000, items: [
      { menuItemId: latte.id, qty: 1 }, { menuItemId: find('Honey').id, qty: 2, forMenuItemId: latte.id },
      { menuItemId: kebab.id, qty: 1 }, { menuItemId: find('Extra Gravy').id, qty: 1, forMenuItemId: kebab.id, note: 'on the side' },
      { menuItemId: find('Microwavable').id, qty: 1, forMenuItemId: kebab.id },
      { menuItemId: find('Mug Grande').id, qty: 1 }] });
    assert.equal(order.status, 201, JSON.stringify(order.data));
    const line = (n) => order.data.items.find((i) => i.name === n);
    assert.deepEqual([line('Honey').station, line('Honey').note, line('Honey').unit_price_cents * line('Honey').qty], ['barista', 'for Cafe Latte (12oz)', 2000]);
    assert.deepEqual([line('Extra Gravy').station, line('Extra Gravy').note], ['kitchen', 'for Beef Kebab, on the side']);
    assert.equal(line('Microwavable').station, 'kitchen', 'packed with the dish');
    assert.equal(line('Mug Grande').station, null, 'no slip for a mug');
    assert.equal(order.data.subtotal_cents, latte.price_cents + 2000 + kebab.price_cents + 3000 + 1500 + 30000);

    // A mug sold comes out of stock.
    const mug = (await request('/api/inventory', inv)).data.find((i) => i.name === 'Mug Grande');
    assert.equal(mug.quantity, -1);
    assert.deepEqual(mug.used_in, ['Mug Grande']);
  } finally {
    await server.close();
  }
});
