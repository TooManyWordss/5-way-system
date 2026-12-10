import assert from 'node:assert/strict';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('added owners: own password, every screen with their code, not the main owner’s password', async () => {
  const server = await launch();
  try {
    const { request, login } = server, main = await login('admin');
    assert.equal((await request('/api/admin/staff', main, { name: 'Ana', role: 'pos', code: '4821' })).status, 201);
    assert.equal((await request('/api/admin/owners', main, { name: 'Rico', password: 'short' })).status, 400);
    assert.equal((await request('/api/admin/owners', main, { name: 'Rico', password: 'test-password' })).status, 400, 'not the main password');
    const rico = await request('/api/admin/owners', main, { name: 'Rico', password: 'rico-owner-pass', code: '9090' });
    assert.equal(rico.status, 201);
    assert.equal((await request('/api/admin/owners', main, { name: 'Dup', password: 'rico-owner-pass' })).status, 400, 'passwords are unique');

    // Rico signs in to the Owner panel as himself.
    const signIn = await request('/api/login', '', { role: 'admin', secret: 'rico-owner-pass' });
    assert.equal(signIn.status, 200); const ricoAdmin = signIn.cookie;
    assert.equal((await request('/api/me?role=admin', ricoAdmin)).data.name, 'Rico');
    assert.equal((await request('/api/admin/owners', ricoAdmin)).status, 200);
    assert.equal((await request('/api/admin/password', ricoAdmin, { current: 'x', password: 'new-password-123' })).status, 403);
    assert.equal((await request('/api/admin/passkeys/options', ricoAdmin, {})).status, 403);
    assert.equal((await request(`/api/admin/owners/${rico.data.id}`, ricoAdmin, undefined, 'DELETE')).status, 400, 'not himself');

    // His code opens every screen.
    for (const role of ['pos', 'barista', 'kitchen', 'inventory']) assert.equal((await request('/api/login', '', { role, secret: '9090' })).status, 200, role);
    // An existing staff member can be made an owner; Ana keeps her till.
    const ana = (await request('/api/admin/owners', main)).data.candidates.find((c) => c.name === 'Ana');
    assert.equal((await request('/api/admin/owners', ricoAdmin, { staffId: ana.id, password: 'ana-owner-pass1' })).status, 201);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '4821' })).status, 200);
    assert.equal((await request(`/api/admin/owners/${ana.id}`, ricoAdmin, undefined, 'DELETE')).status, 200);
    assert.equal((await request('/api/login', '', { role: 'kitchen', secret: '4821' })).status, 403, 'back to her own screens');
    assert.equal((await request('/api/login', '', { role: 'admin', secret: 'ana-owner-pass1' })).status, 401);

    // Removed: Rico's Owner panel session ends.
    assert.equal((await request(`/api/admin/owners/${rico.data.id}`, main, undefined, 'DELETE')).status, 200);
    assert.equal((await request('/api/admin/owners', ricoAdmin)).status, 401);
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
