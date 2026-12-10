import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { launch } from './support/server.mjs';

test('end-of-shift remit: expected cash, tolerance, verifier sign-off, owner verify, shifts', async () => {
  const server = await launch();
  try {
    const { request, login } = server, owner = await login('admin'), pos = await login('pos');
    assert.equal((await request('/api/admin/staff', owner, { name: 'Ana', role: 'pos', code: '4821' })).status, 201);
    assert.equal((await request('/api/admin/staff', owner, { name: 'Ben', role: 'barista', code: '5932' })).status, 201);
    const latte = (await request('/api/menu', pos)).data.items.find((i) => /latte/i.test(i.name) && i.available);
    const sell = (method) => request('/api/orders', pos, { clientId: crypto.randomUUID(), paymentMethod: method, paymentReference: method === 'cash' ? undefined : 'REF123', staffCode: '4821', items: [{ menuItemId: latte.id, qty: 2 }] });
    const first = await sell('cash'); assert.equal(first.status, 201); assert.equal((await sell('cash')).status, 201); assert.equal((await sell('card')).status, 201);
    const each = first.data.total_cents;

    // Shifts: defaults, then Ana works Morning and Afternoon, every day; Ben is a verifier; a manager who only verifies.
    const shifts = (await request('/api/admin/shifts', owner)).data;
    assert.deepEqual(shifts.templates.map((t) => [t.name, t.start, t.end]), [['Morning', '10:00', '15:00'], ['Afternoon', '15:00', '24:00']]);
    assert.deepEqual([shifts.cutoffMinutes, shifts.toleranceCents], [20, 5000]);
    const ana = shifts.staff.find((s) => s.name === 'Ana'), ben = shifts.staff.find((s) => s.name === 'Ben');
    assert.equal((await request(`/api/admin/staff/${ana.id}/shifts`, owner, { shifts: [{ shift: 'morning', days: [] }, { shift: 'afternoon', days: [] }], verifier: false }, 'PUT')).status, 200);
    assert.equal((await request(`/api/admin/staff/${ben.id}/shifts`, owner, { shifts: [], verifier: true }, 'PUT')).status, 200);
    assert.equal((await request('/api/admin/verifiers', owner, { name: 'Manager Lou', code: '7777' })).status, 201);
    assert.equal((await request('/api/admin/verifiers', owner, { name: 'Dup', code: '7777' })).status, 409);
    assert.equal((await request(`/api/admin/staff/${ana.id}/shifts`, owner, { shifts: [{ shift: 'nope', days: [] }], verifier: false }, 'PUT')).status, 400);

    const preview = (await request('/api/remit/preview', pos)).data;
    assert.deepEqual([preview.expected_cents, preview.card_cents, preview.sale_count, preview.verifiers], [each * 2, each, 3, 2]);
    assert.ok((await request('/api/remit/shift', pos)).status === 200);

    // A count that's well short needs a note; a code is needed; the cashier can't verify their own.
    const short = { [50000]: 0 }, exact = {};
    let left = each * 2;
    for (const d of preview.denominations) { const n = Math.floor(left / d); if (n) { exact[d] = n; left -= n * d; } }
    assert.equal(left, 0);
    assert.equal((await request('/api/remits', pos, { denominations: exact })).status, 403, 'needs the cashier’s code');
    const shortRes = await request('/api/remits', pos, { staffCode: '4821', denominations: short });
    assert.equal(shortRes.status, 400); assert.equal(shortRes.data.needsNote, true);
    assert.equal((await request('/api/remits', pos, { staffCode: '4821', denominations: exact, verifierCode: '4821' })).status, 403);
    assert.equal((await request('/api/remits', pos, { staffCode: '4821', denominations: exact, verifierCode: '1111' })).status, 403);

    // Exact, verified by the manager, with flags.
    const done = await request('/api/remits', pos, { staffCode: '4821', denominations: exact, verifierCode: '7777', flags: ['rush', 'bogus'], flagNote: 'Big group at 2:50', checklist: { drawer_counted: true } });
    assert.equal(done.status, 201);
    assert.deepEqual([done.data.status, done.data.verified_by, done.data.difference_cents, done.data.staff_name, done.data.flags], ['verified', 'Manager Lou', 0, 'Ana', ['rush']]);

    // The next remit starts from zero; within ₱50 short is fine without a note, and waits for the owner.
    assert.equal((await request('/api/remit/preview', pos)).data.expected_cents, 0);
    assert.equal((await sell('cash')).status, 201);
    const few = {}; let rest = each - 2000;
    for (const d of preview.denominations) { const n = Math.floor(rest / d); if (n) { few[d] = n; rest -= n * d; } }
    const pending = await request('/api/remits', pos, { staffCode: '4821', denominations: few });
    assert.deepEqual([pending.status, pending.data.status, pending.data.difference_cents], [201, 'pending', -2000]);

    const list = (await request('/api/admin/remits', owner)).data;
    assert.equal(list.remits.length, 2); assert.equal(list.week.pending, 1); assert.equal(list.week.flagCounts.rush, 1);
    assert.equal(list.week.notes[0].note, 'Big group at 2:50');
    const verified = await request(`/api/admin/remits/${pending.data.id}/verify`, owner, { note: 'ok' });
    assert.deepEqual([verified.status, verified.data.status, verified.data.verified_by], [200, 'verified', 'Owner']);
    assert.equal((await request(`/api/admin/remits/${pending.data.id}/verify`, owner, {})).status, 409);
    assert.equal((await request('/api/admin/remits', pos)).status, 401);

    // The owner changes the shifts and rules.
    const put = await request('/api/admin/shifts', owner, { templates: [{ id: 'morning', name: 'Opening', start: '09:00', end: '15:00' }, { name: 'Late', start: '15:00', end: '24:00' }], cutoffMinutes: 30, toleranceCents: 5000 }, 'PUT');
    assert.equal(put.status, 200); assert.equal(put.data.templates[0].name, 'Opening'); assert.equal(put.data.cutoffMinutes, 30);
    assert.equal((await request('/api/admin/shifts', owner, { templates: [{ name: 'X', start: '9', end: '15:00' }], cutoffMinutes: 30, toleranceCents: 5000 }, 'PUT')).status, 400);
  } finally { await server.close(); }
});
