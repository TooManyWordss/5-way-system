import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('the cashier adds menu items and changes prices: staff code, 48-hour lock, every admin alerted', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin'), pos = await login('pos'), waiter = await login('barista');
    await request('/api/admin/staff', dev, { name: 'Ana', role: 'pos', code: '4821' });
    await request('/api/admin/accounts', dev, { name: 'Rico', role: 'owner', password: 'rico-owner-pass' });
    await request('/api/admin/accounts', dev, { name: 'Ivy', role: 'inventory', password: 'ivy-office-12' });
    const rico = (await request('/api/login', '', { role: 'admin', secret: 'rico-owner-pass' })).cookie;
    const ivy = (await request('/api/login', '', { role: 'admin', secret: 'ivy-office-12' })).cookie;

    const item = (await request('/api/pos/menu', pos)).data.items[0];
    assert.equal(item.locked_until, null);
    assert.equal((await request(`/api/pos/menu/${item.id}/price`, pos, { priceCents: 12345 })).status, 403, 'needs a staff code');
    assert.equal((await request(`/api/pos/menu/${item.id}/price`, pos, { priceCents: 12345, staffCode: '4821' })).status, 200);
    assert.equal((await request('/api/menu', pos)).data.items.find((i) => i.id === item.id).price_cents, 12345);
    const again = await request(`/api/pos/menu/${item.id}/price`, pos, { priceCents: 13000, staffCode: '4821' });
    assert.equal(again.status, 409, 'locked for 48 hours'); assert.match(again.data.error, /48 hours/);
    assert.ok((await request('/api/pos/menu', pos)).data.items.find((i) => i.id === item.id).locked_until);

    const added = await request('/api/pos/menu/items', pos, { name: 'Ube Latte', category: 'Coffee', priceCents: 16000, staffCode: '4821' });
    assert.equal(added.status, 201); assert.ok(added.data.locked_until, 'a new item’s price is locked too');
    assert.ok((await request('/api/menu', pos)).data.items.some((i) => i.name === 'Ube Latte'));
    assert.equal((await request(`/api/pos/menu/${added.data.id}/price`, pos, { priceCents: 17000, staffCode: '4821' })).status, 409);
    // The admin isn't held by the till's lock.
    const latte = (await request('/api/dining/state', dev)).data.menu.find((m) => m.id === added.data.id);
    assert.equal((await request(`/api/dining/menu/${added.data.id}`, dev, { expectedVersion: latte.version, name: latte.name, category: latte.category, price_cents: 17000, sends_to_kitchen: true, available: true }, 'PATCH')).status, 200);

    // Every admin login sees both changes until they mark them seen; the waiter can't edit the menu.
    for (const who of [dev, rico, ivy]) {
      const d = (await request('/api/admin/menu-changes', who)).data;
      assert.equal(d.unseen, 2); assert.equal(d.changes[0].staff_name, 'Ana');
    }
    assert.equal((await request('/api/admin/menu-changes/seen', ivy, {})).status, 200);
    assert.equal((await request('/api/admin/menu-changes', ivy)).data.unseen, 0);
    assert.equal((await request('/api/admin/menu-changes', rico)).data.unseen, 2);
    assert.equal((await request(`/api/pos/menu/${item.id}/price`, waiter, { priceCents: 100, staffCode: '4821' })).status, 401, 'only the cashier');
  } finally { await server.close(); }
});
