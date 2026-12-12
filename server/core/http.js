import express from 'express';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Server } from 'socket.io';
import { __dirname, currentStore, PAGE, storeContext } from './config.js';

// ---------- HTTP + WebSocket ----------

export const app = express();
export const httpServer = createServer(app);
export const io = new Server(httpServer);
export const storeBroadcast = (roles) => io.to((Array.isArray(roles) ? roles : [roles]).map((role) => `${currentStore()}:${role}`));
// How many of each screen are open right now in a store (each open screen is one live connection).
export const SCREEN_ROLES = ['pos', 'barista', 'kitchen', 'inventory', 'admin'];
// Screens the owner has open in the general terminal don't count: the kitchen there isn't a real kitchen
// tablet, so the till still prints a paper kitchen slip when no kitchen tablet is open.
export const screenCounts = (store = currentStore()) => Object.fromEntries(SCREEN_ROLES.map((role) =>
  [role, [...(io.sockets.adapter.rooms.get(`${store}:${role}`) ?? [])].filter((id) => !io.sockets.sockets.get(id)?.data.mirror).length]));
const realScreens = (store, role) => [...(io.sockets.adapter.rooms.get(`${store}:${role}`) ?? [])]
  .map((id) => io.sockets.sockets.get(id)).filter((s) => s && !s.data.mirror);
// The station screens that will print their own slips right now. A tablet that lost its wifi stays connected on
// the server for up to a minute, so the till asks each screen and counts only those that reply within a couple
// of seconds, and not one whose printing is switched off.
export async function answeringScreens(roles, store = currentStore(), ms = 2500) {
  const answers = await Promise.all(roles.map((role) => Promise.all(realScreens(store, role)
    .map((s) => s.timeout(ms).emitWithAck('screen.check').then((r) => r?.prints === false ? 0 : 1, () => 0)))));
  return Object.fromEntries(roles.map((role, n) => [role, answers[n].reduce((a, b) => a + b, 0)]));
}
// Asks a role's screens to do something (print a slip); true when one of them says it did.
export async function askScreens(role, event, payload, store = currentStore(), ms = 8000) {
  const answers = await Promise.all(realScreens(store, role).map((s) => s.timeout(ms).emitWithAck(event, payload).then((r) => !!r?.ok, () => false)));
  return answers.some(Boolean);
}
// A station whose printer can't print hands its slips over: the first till that answers prints them.
export async function handToTill(payload, store = currentStore(), ms = 8000) {
  for (const s of realScreens(store, 'pos')) {
    if ((await s.timeout(ms).emitWithAck('slips.takeover', payload).catch(() => null))?.ok) return true;
  }
  return false;
}
// ---------- The three printers, shared ----------
// The café has a cashier printer, a kitchen printer and a barista printer. Each is linked (Bluetooth or USB) to
// one tablet, any of them: the till, a waiter tablet or the kitchen tablet. That tablet says it holds it, and
// everything meant for that printer, from any tablet, goes through the server to it. A printer takes one tablet
// at a time, so the other tablets never connect to it themselves.
export const PRINTERS = ['cashier', 'kitchen', 'barista'];
const HOLDER_ROLES = ['pos', 'barista', 'kitchen'];
const holders = (store, printer) => HOLDER_ROLES.flatMap((role) => realScreens(store, role)).filter((s) => s.data.holds?.includes(printer));
const PLACE = { pos: 'the till', barista: 'a waiter tablet', kitchen: 'the kitchen tablet' };
// Which tablet holds each printer right now (for Printers on every tablet).
export const printerHolders = (store = currentStore()) => Object.fromEntries(PRINTERS.map((p) => {
  const s = holders(store, p)[0];
  return [p, s ? { place: PLACE[s.data.role], role: s.data.role, who: s.data.holderName ?? null, printer: s.data.printerNames?.[p] ?? null, socket: s.id } : null];
}));
// Prints on the tablet holding that printer: slips (each for that printer) and/or the cashier's copy. True when
// it printed. The kitchen tablet takes its slips one by one, as it does for ORDER CANCELLED slips.
export async function askPrinter(printer, payload, store = currentStore(), ms = 8000) {
  for (const host of holders(store, printer)) {
    const ok = host.data.role === 'kitchen'
      ? (await Promise.all((payload.slips ?? []).map((slip) => host.timeout(ms).emitWithAck('slip.print', slip).then((r) => !!r?.ok, () => false)))).every(Boolean) && !payload.copy && !payload.house
      : !!(await host.timeout(ms).emitWithAck('slips.takeover', { ...payload, shared: true }).catch(() => null))?.ok;
    if (ok) return true;
  }
  return false;
}
export const notifyOwnerOverview = () => { if (currentStore() === 'rairock') io.to('ambiente:admin').emit('stores.updated'); };

// Only set TRUST_PROXY when running behind a hosting proxy (it supplies the real client IP and HTTPS).
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

// RaiRock's pages and API use /rairock/...; legacy Ambiente addresses remain valid.
app.use((req, res, next) => {
  const isRairock = req.url === '/rairock' || req.url.startsWith('/rairock/');
  req.store = isRairock ? 'rairock' : 'ambiente';
  if (isRairock) req.url = req.url.slice('/rairock'.length) || '/';
  storeContext.run(req.store, next);
});
app.use(express.json());

// Used by the hosting provider to check the app is up.
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use('/brand', (req, res, next) => express.static(path.join(__dirname, 'client', 'public', req.store === 'rairock' ? 'brands/rairock' : 'brand'))(req, res, next));
app.use('/fonts', express.static(path.join(__dirname, 'client', 'public', 'fonts')));
app.get('/:role.webmanifest', (req, res, next) => {
  const role = req.params.role;
  if (req.store !== 'rairock' || !Object.hasOwn(PAGE, role)) return next();
  const icon = '/rairock/brand/icon-512.png', screen = { pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inventory', admin: 'Admin' }[role] ?? role;
  res.type('application/manifest+json').json({
    name: `RaiRock Seafoods ${screen}`,
    short_name: `RaiRock ${screen}`,
    start_url: `/rairock/${role}`,
    scope: '/rairock/',
    display: role === 'kitchen' || role === 'barista' ? 'fullscreen' : 'standalone',
    orientation: 'landscape',
    background_color: '#F6F2E8',
    theme_color: '#08740C',
    icons: [{ src: icon, sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
  });
});
app.use(express.static(path.join(__dirname, 'dist')));

// Screens are read from disk on every visit, but the server's own code only changes when it restarts.
// After an update the screens can be new while the server is still old (no new tables, no new rules),
// so the screens ask, and tell staff to restart the café server.
const screensBuiltAt = () => { try { return fs.statSync(path.join(__dirname, 'dist', 'index.html')).mtimeMs; } catch { return 0; } };
const startedWithScreens = screensBuiltAt();
app.get('/api/version', (req, res) => res.json({ restartNeeded: screensBuiltAt() !== startedWithScreens }));
app.get(['/login', '/login.html'], (req, res) => res.sendFile(path.join(__dirname, 'dist', 'index.html')));
app.get('/vendor/webauthn.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js')));
