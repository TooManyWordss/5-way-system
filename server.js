// Central backend: the POS sends orders here, the server saves them,
// then broadcasts them live to the kitchen display and the admin panel.
// Each feature lives in its own folder under server/ and adds its routes when imported,
// in the same order as before, so the login checks run before the routes they protect.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __dirname, PORT, storeContext } from './server/core/config.js';
import { readSession } from './server/auth/sessions.js';
import { databases } from './server/core/db.js';
import './server/core/init.js';
import { app, httpServer, io, PRINTERS, SCREEN_ROLES, screenCounts } from './server/core/http.js';
import './server/auth/routes.js';
import './server/staff/codes.js';
import './server/dining.js';
import './server/passkeys/routes.js';
import './server/staff/routes.js';
import './server/menu/routes.js';
import './server/menu/till.js';
import './server/menu/price-rise.js';
import './server/inventory/insights.js';
import './server/inventory/routes.js';
import './server/inventory/pieces.js';
import './server/tables/routes.js';
import './server/sales/routes.js';
import './server/sales/requests.js';
import './server/sales/house.js';
import './server/shifts/routes.js';
import './server/owners/accounts-routes.js';
import './server/messages/routes.js';
import './server/messages/chat.js';
import './server/kitchen/routes.js';
import './server/admin/routes.js';
import './server/admin/insights.js';
import './server/cloud/routes.js';
import './server/cloud/tablet.js';

// React client routes fall through to Vite's built entry point. API misses stay JSON 404s.
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  const entry = path.join(__dirname, 'dist', 'index.html');
  if (fs.existsSync(entry)) return res.sendFile(entry);
  res.status(503).send('Frontend is not built yet. Run npm run build.');
});

app.use((err, req, res, next) => {
  // Expected refusals (a wrong staff PIN…) answer with their own status; code 'pin' keeps the till's PIN pad open.
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

// Live updates need a login too. Each screen joins a room named after its role,
// and each broadcast above names the rooms that need it.
io.use((socket, next) => {
  const store = socket.handshake.auth?.store === 'rairock' ? 'rairock' : 'ambiente';
  const session = storeContext.run(store, () => readSession(socket.handshake.headers.cookie));
  if (!session) return next(new Error('unauthorized'));
  socket.data.store = store;
  socket.data.role = session.role;
  socket.data.staffId = session.staff?.id ?? 0;
  socket.data.holderName = session.staff?.name ?? null;
  // The owner can open any screen (the general terminal shows them all). That screen then hears the same
  // live updates as the real one, but isn't counted as a real one being open.
  const screen = socket.handshake.auth?.screen;
  if (session.role === 'admin' && SCREEN_ROLES.includes(screen) && screen !== 'admin') { socket.data.role = screen; socket.data.mirror = true; }
  next();
});
// The owner's live panel hears whenever a screen opens or closes.
io.on('connection', (socket) => {
  const { store } = socket.data, tellOwner = () => io.to(`${store}:admin`).emit('screens.updated', screenCounts(store));
  socket.join(`${store}:${socket.data.role}`);
  tellOwner();
  // A tablet says which of the three printers it holds (see printerHolders in http.js).
  const printersChanged = () => io.to(`${store}:pos`).to(`${store}:barista`).to(`${store}:kitchen`).emit('printers.updated');
  socket.on('printer.share', (info) => {
    if (!['pos', 'barista', 'kitchen'].includes(socket.data.role) || socket.data.mirror) return;
    const holds = Array.isArray(info?.holds) ? PRINTERS.filter((p) => info.holds.includes(p)) : [];
    // The name of the printer linked for each (null while it isn't linked), for the printer strip on every tablet.
    const names = Object.fromEntries(holds.map((p) => [p, typeof info?.names?.[p] === 'string' && info.names[p].trim() ? info.names[p].trim().slice(0, 40) : null]));
    const before = JSON.stringify([socket.data.holds ?? [], socket.data.printerNames ?? {}]);
    socket.data.holds = holds;
    socket.data.printerNames = names;
    if (JSON.stringify([holds, names]) !== before) printersChanged();
  });
  socket.on('disconnect', () => { tellOwner(); if (socket.data.holds?.length) printersChanged(); });
});

// Close the database cleanly when stopped or restarted (npm run dev restarts on every edit),
// so the next start never finds it locked.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    io.close();
    httpServer.close();
    for (const database of Object.values(databases)) database.close();
    process.exit(0);
  });
}

httpServer.listen(PORT, () => {
  // Addresses the iPad and kitchen screen can use on the same Wi-Fi.
  // Android (when the server runs on a tablet in Termux) may refuse to list them; the server runs anyway.
  let lanHosts = [];
  try {
    lanHosts = Object.values(os.networkInterfaces())
      .flat()
      .filter((a) => a?.family === 'IPv4' && !a.internal)
      .map((a) => a.address);
  } catch {
    console.log('  (This device does not list its network address. Find it under Wi-Fi settings → the network → IP address.)');
  }
  console.log(`5 Way System running on port ${PORT}`);
  for (const host of ['localhost', ...lanHosts]) {
    console.log(`  http://${host}:${PORT}   (Ambiente: /pos, /admin · RaiRock: /rairock/pos, /rairock/admin)`);
  }
});
