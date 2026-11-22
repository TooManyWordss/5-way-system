// Helpers shared by the POS, kitchen and admin screens.

const CURRENCY = 'PHP'; // Philippine peso, shown as ₱
const moneyFormat = new Intl.NumberFormat('en-PH', { style: 'currency', currency: CURRENCY });

function money(cents) {
  return moneyFormat.format(cents / 100);
}

// "1,250.50", "₱ 20" -> cents. Returns NaN for anything that isn't a positive amount.
function parseMoney(text) {
  const value = Number(String(text).replace(/[^0-9.]/g, ''));
  return String(text).trim() && Number.isFinite(value) ? Math.round(value * 100) : NaN;
}

// Peso bills and coins, largest first.
const DENOMINATIONS = [1000, 500, 200, 100, 50, 20, 10, 5, 1];

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

function timeOf(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Pages live at /pos, /barista, /kitchen, /inventory and /admin, so the path names the screen.
function goToLogin() {
  location.href = `/login.html?role=${location.pathname.slice(1)}`;
}

async function logout() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  goToLogin();
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    goToLogin(); // login expired or was never made
    throw new Error('Logged out');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // err.status tells "server said no" apart from "couldn't reach the server" (no status).
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Shows "Live" / "Offline" in the top bar so staff know if updates are flowing.
// onChange(isLive) lets a page react too, e.g. the kitchen's full-width warning.
function showConnection(socket, el, onChange = () => {}) {
  socket.on('connect', () => {
    el.textContent = 'Live';
    el.className = 'badge live';
    onChange(true);
  });
  socket.on('disconnect', () => {
    el.textContent = 'Offline – reconnecting…';
    el.className = 'badge offline';
    onChange(false);
  });
  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') goToLogin();
  });
}

// ----- Messages and Undo -----
// A short message at the bottom of the screen. Pass the `undo` the server sent back with a change
// to give it an Undo button. Pages listen for the 'undone' event to reload what changed.
function showToast(text, undo = null) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.innerHTML = `<span>${esc(text)}</span>${undo ? '<button type="button" class="toast-undo">Undo</button>' : ''}`;
  toast.classList.toggle('with-undo', !!undo);
  toast.hidden = false;
  if (undo) toast.querySelector('button').addEventListener('click', () => undoChange(undo));
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => (toast.hidden = true), undo ? 12000 : 6000);
}

async function undoChange(undo) {
  try {
    const result = await api(`/api/undo/${undo.id}`, { method: 'POST' });
    showToast(`Undone: ${result.label}`);
    window.dispatchEvent(new CustomEvent('undone', { detail: result }));
    return true;
  } catch (err) {
    showToast(err.status ? err.message : 'No connection. Try again when the internet is back.');
    return false;
  }
}

// The Undo button in each screen's header: today's changes made here, newest first, each with its own Undo.
// Ctrl+Z / ⌘Z undoes the latest one when not typing.
function setupUndo(button) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sheet undo-sheet';
  dialog.setAttribute('aria-labelledby', 'undo-title');
  dialog.innerHTML = `
    <div class="sheet-body">
      <h2 id="undo-title">Undo</h2>
      <p class="hint">Today's changes made on this screen${document.body.classList.contains('admin-page') ? '' : ' by you'}, newest first. Undoing a sale voids it.</p>
      <ul class="undo-list"></ul>
      <div class="sheet-actions"><button type="button" class="btn primary" data-close-undo>Done</button></div>
    </div>`;
  document.body.append(dialog);
  const list = dialog.querySelector('.undo-list');

  async function fill() {
    list.innerHTML = '<li class="empty">Loading…</li>';
    try {
      const entries = await api('/api/undo');
      list.innerHTML = entries.length
        ? entries.map((e) => `<li><span class="log-time">${timeOf(e.at)}</span><span>${esc(e.label)}</span>
            <button type="button" class="btn small" data-undo="${e.id}">Undo</button></li>`).join('')
        : '<li class="empty">Nothing to undo today</li>';
    } catch (err) {
      list.innerHTML = `<li class="empty">${esc(err.status ? err.message : 'No connection')}</li>`;
    }
  }
  list.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-undo]');
    if (!b) return;
    b.disabled = true;
    if (await undoChange({ id: Number(b.dataset.undo) })) fill();
    else b.disabled = false;
  });
  dialog.querySelector('[data-close-undo]').addEventListener('click', () => dialog.close());
  button.addEventListener('click', () => {
    fill();
    dialog.showModal();
  });
  document.addEventListener('keydown', async (e) => {
    if (e.key.toLowerCase() !== 'z' || !(e.metaKey || e.ctrlKey) || e.shiftKey) return;
    if (e.target.closest('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    const [latest] = await api('/api/undo').catch(() => []);
    if (latest) undoChange(latest);
    else showToast('Nothing to undo today');
  });
}

// ----- Floor plan -----
// The café seen from above on a 1000 × 640 floor: tables with their chairs, and landmarks (counter, door…).
// decorate(table) returns { cls, line, label } to colour a table and add a second line under its name.
function floorSvg(state, decorate = () => ({})) {
  const { w, h } = state.floor ?? { w: 1000, h: 640 };
  const out = [`<rect class="fl-floor" x="0" y="0" width="${w}" height="${h}" rx="18"/>`];
  for (const t of state.tables) {
    if (t.kind === 'landmark') {
      out.push(`<g class="fl-landmark" data-id="${t.id}"><rect x="${t.x}" y="${t.y}" width="${t.w}" height="${t.h}" rx="10"/>
        <text x="${t.x + t.w / 2}" y="${t.y + t.h / 2}">${esc(t.name)}</text></g>`);
      continue;
    }
    const d = decorate(t) ?? {};
    const { markup, top } = tableShape(t);
    const cx = top.x + top.w / 2;
    const cy = top.y + top.h / 2;
    out.push(`<g class="fl-table ${d.cls ?? ''}" data-id="${t.id}" tabindex="0" role="button" aria-label="${esc(d.label ?? `${t.name}, ${t.seats} seats`)}">
      ${markup}
      <circle class="fl-dot" cx="${top.x + top.w - 9}" cy="${top.y + 9}" r="6"/>
      <text class="fl-name" x="${cx}" y="${d.line ? cy - 10 : cy}">${esc(t.name)}</text>
      ${d.line ? `<text class="fl-line" x="${cx}" y="${cy + 14}">${esc(d.line)}</text>` : ''}
    </g>`);
  }
  return out.join('');
}

// A 2-seater is square with a chair at each end; a 4-seater is long with two chairs down each side.
// A table taller than it is wide is turned, with the chairs on its left and right.
function tableShape(t) {
  const turned = t.h > t.w;
  const depth = 12;
  const length = 28;
  const chairs = [];
  let top;
  if (!turned) {
    top = { x: t.x + 6, y: t.y + depth + 4, w: t.w - 12, h: t.h - 2 * (depth + 4) };
    const xs = t.seats === 2 ? [t.x + t.w / 2] : [t.x + t.w / 4 + 4, t.x + (3 * t.w) / 4 - 4];
    for (const x of xs) chairs.push([x - length / 2, t.y, length, depth], [x - length / 2, t.y + t.h - depth, length, depth]);
  } else {
    top = { x: t.x + depth + 4, y: t.y + 6, w: t.w - 2 * (depth + 4), h: t.h - 12 };
    const ys = t.seats === 2 ? [t.y + t.h / 2] : [t.y + t.h / 4 + 4, t.y + (3 * t.h) / 4 - 4];
    for (const y of ys) chairs.push([t.x, y - length / 2, depth, length], [t.x + t.w - depth, y - length / 2, depth, length]);
  }
  const markup = chairs.map(([x, y, w, h]) => `<rect class="fl-chair" x="${x}" y="${y}" width="${w}" height="${h}" rx="5"/>`).join('') +
    `<rect class="fl-top" x="${top.x}" y="${top.y}" width="${top.w}" height="${top.h}" rx="12"/>`;
  return { markup, top };
}

// "25 min", "1 h 05"
function minutesText(fromIso, toIso = new Date().toISOString()) {
  const m = Math.max(0, Math.round((new Date(toIso) - new Date(fromIso)) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

// "Extra shot, No onions"
const addonText = (addons) => addons.map((a) => a.name).join(', ');
