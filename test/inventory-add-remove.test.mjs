import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('the cashier and the inspector add and remove inventory items, each time with their own staff code', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos'), inspector = await login('inventory'), waiter = await login('barista'), kitchen = await login('kitchen');
    const del = (who, id, body = {}) => request(`/api/inventory/${id}`, who, body, 'DELETE');
    const item = (name, extra = {}) => ({ name, unit: 'btl', quantity: 4, threshold: 1, kind: 'ingredient', section: 'Groceries', ...extra });
    const names = async () => (await request('/api/inventory', pos)).data.map((i) => i.name);

    // Nobody has a code yet: adding and removing still need one, on both screens.
    for (const who of [pos, inspector]) {
      const r = await request('/api/inventory/items', who, item('Ube Jam'));
      assert.deepEqual([r.status, r.data.needsCode], [403, true]);
    }
    const add = (name, role, code) => request('/api/admin/staff', owner, { name, role, code });
    assert.equal((await add('Ana', 'pos', '4821')).status, 201);
    assert.equal((await add('Cara', 'inventory', '6043')).status, 201);
    assert.equal((await add('Ben', 'barista', '5932')).status, 201);

    // The wrong person's code is refused; each one's own code works and is recorded.
    assert.equal((await request('/api/inventory/items', pos, { ...item('Ube Jam'), staffCode: '6043' })).status, 403, 'the inspector’s code isn’t the cashier’s');
    assert.equal((await request('/api/inventory/items', pos, { ...item('Ube Jam'), staffCode: '0000' })).status, 403);
    const byAna = await request('/api/inventory/items', pos, { ...item('Ube Jam'), staffCode: '4821' });
    assert.equal(byAna.status, 201, JSON.stringify(byAna.data));
    assert.deepEqual([byAna.data.updated_by, byAna.data.quantity, byAna.data.section], ['Ana', 4, 'Groceries']);
    const byCara = await request('/api/inventory/items', inspector, { ...item('Calamansi Syrup', { kind: 'supply', section: null }), staffCode: '6043' });
    assert.equal(byCara.status, 201);
    assert.equal(byCara.data.updated_by, 'Cara');
    assert.equal((await request('/api/inventory/items', inspector, { ...item('ube jam'), staffCode: '6043' })).status, 400, 'already in the inventory');
    assert.equal((await request('/api/inventory/items', inspector, { ...item(''), staffCode: '6043' })).status, 400);
    assert.ok((await names()).includes('Ube Jam') && (await names()).includes('Calamansi Syrup'));

    // Other screens can't add or remove items.
    for (const who of [waiter, kitchen]) {
      assert.ok([401, 403].includes((await request('/api/inventory/items', who, { ...item('Pandan Extract'), staffCode: '5932' })).status));
      assert.ok([401, 403].includes((await del(who, byAna.data.id, { staffCode: '5932' })).status));
    }

    // Removing: a code every time, then it's off the list with its history kept.
    assert.equal((await del(inspector, byAna.data.id)).status, 403);
    assert.equal((await del(inspector, byAna.data.id, { staffCode: '6043' })).status, 200);
    assert.equal((await del(pos, byCara.data.id, { staffCode: '4821' })).status, 200);
    assert.equal((await del(pos, byCara.data.id, { staffCode: '4821' })).status, 404, 'already removed');
    const left = await names();
    assert.ok(!left.includes('Ube Jam') && !left.includes('Calamansi Syrup'));
    const log = (await request('/api/admin/inventory', owner)).data.log.filter((l) => ['Ube Jam', 'Calamansi Syrup'].includes(l.name)).map((l) => `${l.kind} ${l.name} ${l.actor_name}`);
    for (const line of ['added Ube Jam Ana', 'added Calamansi Syrup Cara', 'removed Ube Jam Cara', 'removed Calamansi Syrup Ana']) assert.ok(log.includes(line), `${line}\n${log.join('\n')}`);
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const pins = (await request(`/api/admin/pin-log?date=${day}`, owner)).data;
    const rows = JSON.stringify(pins);
    assert.ok(rows.includes('add an inventory item') && rows.includes('remove an inventory item'), rows.slice(0, 600));
    // A removed name can be added again.
    assert.equal((await request('/api/inventory/items', pos, { ...item('Ube Jam'), staffCode: '4821' })).status, 201);

    // A steak stocked piece by piece is the owner's to remove.
    const steak = (await request('/api/inventory', pos)).data.find((i) => i.weighed);
    if (steak) assert.equal((await del(pos, steak.id, { staffCode: '4821' })).status, 400);
  } finally { await server.close(); }
});
