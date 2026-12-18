import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('Shrimp Pasta, Shrimp Pasta 2 and Fried Shrimp become one Shrimp item, counts added, once', async () => {
  // A café server from before the change, with real-looking counts and a prep list on Fried Shrimp.
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ambiente-shrimp-')), 'data.db');
  let server = await launch();
  try {
    const db = new DatabaseSync(path.join(server.dir, 'data.db'));
    const item = (name) => db.prepare('SELECT id FROM inventory_items WHERE name = ?').get(name).id;
    const dish = (name) => db.prepare('SELECT id FROM menu_items WHERE name = ?').get(name).id;
    const shrimp = item('Shrimp');
    db.prepare('DELETE FROM menu_recipes WHERE inventory_item_id = ?').run(shrimp);
    db.prepare('DELETE FROM inventory_log WHERE item_id = ?').run(shrimp);
    db.prepare('DELETE FROM inventory_items WHERE id = ?').run(shrimp);
    db.prepare("DELETE FROM settings WHERE key = 'inventory_shrimp_2026_12_18'").run();
    for (const [name, qty] of [['Shrimp Pasta', 7], ['Shrimp Pasta 2', 3.5], ['Fried Shrimp', 12]]) db.prepare('UPDATE inventory_items SET active = 1, quantity = ? WHERE id = ?').run(qty, item(name));
    db.prepare('INSERT INTO menu_recipes (menu_item_id, inventory_item_id, qty) VALUES (?, ?, 1)').run(dish('Fried Shrimp Pasta'), item('Fried Shrimp'));
    db.prepare('INSERT INTO prep_recipes (portion_id, ingredient_id, qty) VALUES (?, ?, 5)').run(item('Fried Shrimp'), item('Ahos'));
    db.exec(`VACUUM INTO '${copy}'`);
    db.close();
  } finally { await server.close(); }

  const check = async () => {
    const owner = await server.login('admin');
    const items = (await server.request('/api/admin/inventory', owner)).data.items, s = Object.fromEntries(items.map((i) => [i.name, i]));
    for (const gone of ['Shrimp Pasta', 'Shrimp Pasta 2', 'Fried Shrimp']) assert.equal(s[gone], undefined, gone);
    assert.equal(items.filter((i) => i.name === 'Shrimp').length, 1);
    assert.deepEqual([s.Shrimp.quantity, s.Shrimp.kind, s.Shrimp.section, [...s.Shrimp.used_in].sort()], [22.5, 'portion', 'Seafood', ['Fried Shrimp Pasta', 'Spaghetti Shrimp Pasta']]);
    assert.ok(s.Ahos.used_in.includes('Shrimp (prep)'), 'the prep list moved to Shrimp');
    const recipes = (await server.request('/api/admin/recipes', owner)).data;
    const menuData = (await server.request('/api/menu', await server.login('pos'))).data, menu = Object.fromEntries((menuData.items ?? menuData).map((m) => [m.name, m]));
    const uses = (name) => recipes.filter((r) => r.menu_item_id === menu[name].id).map((r) => `${r.name}:${r.qty}`).sort();
    assert.deepEqual(uses('Fried Shrimp Pasta'), ['Shrimp:1']);
    assert.deepEqual(uses('Spaghetti Shrimp Pasta'), ['Shrimp:1', 'Spaghetti Pasta:0'], 'the spaghetti link stays');
    return (await server.request('/api/admin/activity', owner)).data.entries;
  };
  server = await launch({ prepareData: (dir) => fs.copyFileSync(copy, path.join(dir, 'data.db')) });
  try {
    const entries = await check();
    assert.ok(entries.some((e) => e.action === 'stock.added' && e.what.includes('Shrimp: +22.5') && e.what.includes('Fried Shrimp (12)')));
    assert.ok(entries.some((e) => e.what.includes('are now one item, Shrimp (22.5 pcs)')));
    fs.copyFileSync(path.join(server.dir, 'data.db'), copy);
  } finally { await server.close(); }
  // Starting again changes nothing.
  server = await launch({ prepareData: (dir) => fs.copyFileSync(copy, path.join(dir, 'data.db')) });
  try { await check(); } finally { await server.close(); fs.rmSync(path.dirname(copy), { recursive: true, force: true }); }
});

test('the cashier changes what a dish uses from stock, always with their own staff code', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos'), inspector = await login('inventory'), waiter = await login('barista');
    const data = (await request('/api/inventory/recipes', pos)).data, menu = Object.fromEntries(data.menu.map((m) => [m.name, m]));
    const stock = async () => Object.fromEntries((await request('/api/inventory', pos)).data.map((i) => [i.name, i]));
    let s = await stock();
    assert.ok(data.recipes.some((r) => r.menu_item_id === menu['Fried Shrimp Pasta'].id && r.name === 'Shrimp' && r.qty === 1));
    for (const who of [inspector, waiter]) assert.ok([401, 403].includes((await request('/api/inventory/recipes', who)).status));

    const put = (who, body) => request(`/api/inventory/recipes/${menu['Fried Shrimp Pasta'].id}`, who, body, 'PUT');
    const recipe = { ingredients: [{ inventoryItemId: s.Shrimp.id, qty: 2 }, { inventoryItemId: s.Ahos.id, qty: 10 }] };
    // No one has a code yet: it's still needed.
    assert.deepEqual([(await put(pos, recipe)).status, (await put(pos, recipe)).data.needsCode], [403, true]);
    assert.equal((await request('/api/admin/staff', owner, { name: 'Ana', role: 'pos', code: '4821' })).status, 201);
    assert.equal((await request('/api/admin/staff', owner, { name: 'Cara', role: 'inventory', code: '6043' })).status, 201);
    assert.equal((await put(pos, { ...recipe, staffCode: '6043' })).status, 403, 'the inspector’s code isn’t the cashier’s');
    assert.equal((await put(inspector, { ...recipe, staffCode: '6043' })).status, 403, 'only the cashier');
    assert.equal((await put(pos, { ingredients: [{ inventoryItemId: s.Shrimp.id, qty: -1 }], staffCode: '4821' })).status, 400);
    const saved = await put(pos, { ...recipe, staffCode: '4821' });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));

    const recipes = (await request('/api/admin/recipes', owner)).data.filter((r) => r.menu_item_id === menu['Fried Shrimp Pasta'].id).map((r) => `${r.name}:${r.qty}`).sort();
    assert.deepEqual(recipes, ['Ahos:10', 'Shrimp:2'], 'the owner sees the same list');
    const activity = (await request('/api/admin/activity', owner)).data.entries;
    assert.ok(activity.some((e) => e.who === 'Ana' && e.action === 'menu.recipe' && e.what.includes('Fried Shrimp Pasta now uses')));

    // Selling one now takes 2 Shrimp and 10 g Ahos out.
    const sale = await request('/api/orders', pos, { clientId: crypto.randomUUID(), items: [{ menuItemId: menu['Fried Shrimp Pasta'].id, qty: 1 }], cashTenderedCents: 1_000_000, staffCode: '4821' });
    assert.equal(sale.status, 201, JSON.stringify(sale.data));
    const after = await stock();
    assert.deepEqual([after.Shrimp.quantity, after.Ahos.quantity], [s.Shrimp.quantity - 2, s.Ahos.quantity - 10]);

    // An empty list: the dish takes nothing out of stock.
    assert.equal((await put(pos, { ingredients: [], staffCode: '4821' })).status, 200);
    assert.ok(!(await request('/api/inventory/recipes', pos)).data.recipes.some((r) => r.menu_item_id === menu['Fried Shrimp Pasta'].id));
  } finally { await server.close(); }
});
