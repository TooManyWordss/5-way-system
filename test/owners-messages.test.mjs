import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('admin accounts: the Developer gives out Owner, Manager, Viewer and Inventory office logins', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin');
    assert.equal((await request('/api/me?role=admin', dev)).data.developer, true);
    assert.equal((await request('/api/admin/staff', dev, { name: 'Ana', role: 'pos', code: '4821' })).status, 201);
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Rico', role: 'owner', password: 'short' })).status, 400);
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Rico', role: 'owner', password: 'test-password' })).status, 400, 'not the Developer password');
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Rico', role: 'boss', password: 'rico-owner-pass' })).status, 400, 'a known role');
    const rico = await request('/api/admin/accounts', dev, { name: 'Rico', role: 'owner', password: 'rico-owner-pass', code: '9090' });
    assert.equal(rico.status, 201);
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Dup', role: 'viewer', password: 'rico-owner-pass' })).status, 400, 'passwords are unique');
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Mia', role: 'manager', password: 'mia-manager-1', pages: [] })).status, 400, 'a manager needs pages');
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Mia', role: 'manager', password: 'mia-manager-1', pages: ['sales', 'messages'] })).status, 201);
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Vic', role: 'viewer', password: 'vic-viewer-12' })).status, 201);
    assert.equal((await request('/api/admin/accounts', dev, { name: 'Ivy', role: 'inventory', password: 'ivy-office-12' })).status, 201);
    const as = async (password) => (await request('/api/login', '', { role: 'admin', secret: password })).cookie;
    // The admin login page offers the password box, and each account's own password signs in as them.
    assert.equal((await request('/api/login-options?role=admin')).data.pin, true);
    const mia = await request('/api/login', '', { role: 'admin', secret: 'mia-manager-1' });
    assert.equal(mia.status, 200); assert.equal(mia.data.name, 'Mia');
    assert.equal((await request('/api/login', '', { role: 'admin', secret: 'mia-manager-2' })).status, 401);

    // Owner: everything except the Developer's login and the accounts.
    const owner = await as('rico-owner-pass');
    assert.deepEqual((await request('/api/me?role=admin', owner)).data.account, { role: 'owner', pages: [], powers: [] });
    assert.equal((await request('/api/admin/security', owner)).status, 200);
    assert.equal((await request('/api/admin/staff', owner, { name: 'Ben', role: 'barista' })).status, 201);
    assert.equal((await request('/api/admin/accounts', owner)).status, 403);
    assert.equal((await request('/api/admin/password', owner, { current: 'x', password: 'new-password-123' })).status, 403);
    assert.equal((await request('/api/admin/passkeys/options', owner, {})).status, 403);
    for (const role of ['pos', 'barista', 'kitchen', 'inventory']) assert.equal((await request('/api/login', '', { role, secret: '9090' })).status, 200, role);

    // Manager: only the ticked pages.
    const manager = await as('mia-manager-1');
    assert.equal((await request('/api/admin/shift-reports', manager)).status, 200);
    assert.equal((await request('/api/admin/messages', manager, { to: 'all', body: 'Hi' })).status, 201);
    assert.equal((await request('/api/admin/security', manager)).status, 403);
    assert.equal((await request('/api/admin/inventory', manager)).status, 403);

    // Viewer: reads everything, changes nothing, no staff codes.
    const viewer = await as('vic-viewer-12');
    const seen = (await request('/api/admin/security', viewer)).data.staff;
    assert.ok(seen.some((m) => m.name === 'Ana') && seen.every((m) => m.code == null), 'staff without their codes');
    assert.ok(!seen.some((m) => m.name === 'Vic'), 'admin-only accounts aren’t on the staff list');
    assert.equal((await request('/api/admin/inventory', viewer)).status, 200);
    assert.equal((await request('/api/admin/staff', viewer, { name: 'Zed', role: 'pos' })).status, 403);

    // Inventory office: the inventory, read only.
    const office = await as('ivy-office-12');
    assert.equal((await request('/api/inventory/insights', office)).status, 200);
    assert.equal((await request('/api/admin/inventory', office)).status, 200);
    assert.equal((await request('/api/admin/day', office)).status, 403);
    assert.equal((await request('/api/admin/inventory', office, { name: 'Rice', unit: 'kg', quantity: 1, threshold: 1 })).status, 403);

    // The Developer changes a role; the session follows it.
    const ivy = (await request('/api/admin/accounts', dev)).data.accounts.find((a) => a.name === 'Ivy');
    assert.equal((await request(`/api/admin/accounts/${ivy.id}`, dev, { role: 'manager', pages: ['overview'] }, 'PUT')).status, 200);
    assert.equal((await request('/api/admin/day', office)).status, 200);

    // An existing staff member gets an account; Ana keeps her till, and loses it all when it's removed.
    const ana = (await request('/api/admin/accounts', dev)).data.candidates.find((c) => c.name === 'Ana');
    assert.equal((await request('/api/admin/accounts', dev, { staffId: ana.id, role: 'owner', password: 'ana-owner-pass1' })).status, 201);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '4821' })).status, 200);
    assert.equal((await request(`/api/admin/accounts/${ana.id}`, dev, undefined, 'DELETE')).status, 200);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '4821' })).status, 403, 'back to her own screens');
    assert.equal((await request('/api/login', '', { role: 'admin', secret: 'ana-owner-pass1' })).status, 401);

    // Removed: Rico's session ends. The Developer's password still works.
    assert.equal((await request(`/api/admin/accounts/${rico.data.id}`, dev, undefined, 'DELETE')).status, 200);
    assert.equal((await request('/api/admin/security', owner)).status, 401);
    assert.equal((await request('/api/login', '', { role: 'admin', secret: 'test-password' })).status, 200);
  } finally { await server.close(); }
});

test('inventory in detail: usage, days left, to buy, stock value and counts; the inspector sets costs', async () => {
  const server = await launch();
  try {
    const { request, login } = server, dev = await login('admin');
    const rice = (await request('/api/inventory/items', dev, { name: 'Rice', unit: 'kg', quantity: 20, threshold: 5 })).data;
    await request(`/api/inventory/${rice.id}/stock`, dev, { kind: 'used', amount: 6 });
    await request(`/api/inventory/${rice.id}/stock`, dev, { kind: 'received', amount: 10 });
    await request(`/api/inventory/${rice.id}/stock`, dev, { kind: 'count', amount: 23 });
    assert.equal((await request(`/api/inventory/${rice.id}`, dev, { costCents: 5500 }, 'PATCH')).status, 200);
    const insights = (await request('/api/inventory/insights?days=30&cover=7', dev)).data, r = insights.items.find((i) => i.id === rice.id);
    assert.equal(r.quantity, 23); assert.equal(r.used, 6); assert.equal(r.wasted, 6); assert.equal(r.received, 10);
    assert.equal(r.variance, -1); assert.equal(r.value_cents, 23 * 5500); assert.equal(r.spent_cents, 10 * 5500);
    assert.equal(r.per_day, 0.2); assert.equal(r.to_buy, 0, '0.2 × 7 + 5 < 23');
    assert.equal(insights.counts[0].expected, 24); assert.equal(insights.counts[0].counted, 23);
    const one = (await request(`/api/inventory/insights/${rice.id}?days=7`, dev)).data;
    assert.equal(one.series.length, 7); assert.equal(one.series.at(-1).level, 23); assert.equal(one.series.at(-1).wasted, 6);
    // The inspector edits the cost and reorder level with their code.
    assert.equal((await request('/api/admin/staff', dev, { name: 'Ina', role: 'inventory', code: '7777' })).status, 201);
    const inspector = (await request('/api/login', '', { role: 'inventory', secret: '7777' })).cookie;
    assert.equal((await request(`/api/inventory/${rice.id}`, inspector, { costCents: 6000, threshold: 30, staffCode: '7777' }, 'PATCH')).status, 200);
    const after = (await request('/api/inventory/insights', inspector)).data.items.find((i) => i.id === rice.id);
    assert.equal(after.cost_cents, 6000); assert.ok(after.to_buy > 8, 'below the new level');
  } finally { await server.close(); }
});

test('messages: to everyone, a screen, or a person; replies go back to the owner', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin');
    await request('/api/admin/staff', owner, { name: 'Ana', role: 'pos', code: '4821' });
    await request('/api/admin/staff', owner, { name: 'Ben', role: 'barista', code: '5932' });
    const ana = (await request('/api/login', '', { role: 'pos', secret: '4821' })).cookie, ben = (await request('/api/login', '', { role: 'barista', secret: '5932' })).cookie, kitchen = await login('kitchen');
    const people = (await request('/api/admin/messages', owner)).data.people, anaId = people.find((p) => p.name === 'Ana').id;
    assert.equal((await request('/api/admin/messages', owner, { to: 'nobody', body: 'x' })).status, 400);
    const all = (await request('/api/admin/messages', owner, { to: 'all', body: 'Staff meeting at 9' })).data.id;
    await request('/api/admin/messages', owner, { to: 'kitchen', body: 'Out of cabbage' });
    await request('/api/admin/messages', owner, { to: `staff:${anaId}`, body: 'Ana, see me after shift' });

    const inbox = async (c) => (await request('/api/messages', c)).data;
    assert.deepEqual((await inbox(ana)).threads.map((t) => t.body), ['Ana, see me after shift', 'Staff meeting at 9']);
    assert.deepEqual((await inbox(ben)).threads.map((t) => t.body), ['Staff meeting at 9']);
    assert.deepEqual((await inbox(kitchen)).threads.map((t) => t.body), ['Out of cabbage', 'Staff meeting at 9']);
    assert.equal((await inbox(ana)).unseen, 2);

    assert.equal((await request(`/api/messages/${all}/seen`, ana, {})).status, 200);
    assert.equal((await inbox(ana)).unseen, 1);
    assert.equal((await request(`/api/messages/${all}/reply`, ben, { body: 'Got it' })).status, 201);
    assert.equal((await request(`/api/messages/${all}/reply`, ana, { body: 'I will be 5 min late' })).status, 201);
    // Each sees only their own reply; the owner sees both and who has seen it.
    assert.deepEqual((await inbox(ben)).threads[0].replies.map((r) => r.body), ['Got it']);
    const mine = (await request('/api/admin/messages', owner)).data, thread = mine.threads.find((t) => t.id === all);
    assert.deepEqual(thread.replies.map((r) => r.body), ['Got it', 'I will be 5 min late']);
    assert.deepEqual(thread.seen.map((s) => s.name).sort(), ['Ana', 'Ben']);
    assert.equal(mine.newReplies, 2);

    // The owner answers in the thread: everyone it went to sees it as new.
    assert.equal((await request(`/api/admin/messages/${all}/reply`, owner, { body: 'Thanks all' })).status, 201);
    assert.equal((await inbox(ben)).threads[0].unseen, true);
    assert.deepEqual((await inbox(kitchen)).threads.find((t) => t.id === all).replies.map((r) => r.body), ['Thanks all']);
    // A screen can't read or answer a message that wasn't for it.
    const kitchenOnly = (await inbox(kitchen)).threads[0].id;
    assert.equal((await request(`/api/messages/${kitchenOnly}/reply`, ben, { body: 'hi' })).status, 404);
    assert.equal((await request(`/api/admin/messages/${all}`, owner, undefined, 'DELETE')).status, 200);
    assert.equal((await inbox(ben)).threads.length, 0);
  } finally { await server.close(); }
});
