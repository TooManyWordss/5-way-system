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
    err.code = data.code; // 'pin': the staff PIN was missing, wrong or not allowed here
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

// ----- Staff PIN -----
// A number pad asking for a staff member's 4-digit PIN. onPin(pin) does the step the PIN confirms and
// resolves when it's done (the pad closes). If it throws an error with code 'pin' (wrong PIN, or a PIN
// from the wrong role), the pad stays open and shows why. Other errors close the pad and are passed on.
// Resolves with onPin's result, or null if cancelled.
function askPin({ title = 'Enter your PIN', hint = '', onPin }) {
  let dialog = document.getElementById('pin-pad');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'pin-pad';
    dialog.className = 'sheet pin-sheet';
    dialog.setAttribute('aria-labelledby', 'pin-pad-title');
    dialog.innerHTML = `
      <div class="sheet-body">
        <h2 id="pin-pad-title"></h2>
        <p class="hint pin-hint"></p>
        <div class="pin-dots" role="img" aria-label="PIN digits entered"><i></i><i></i><i></i><i></i></div>
        <p class="status error pin-error" role="alert"></p>
        <div class="pin-keys">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button type="button" data-key="${n}">${n}</button>`).join('')}
          <button type="button" data-key="cancel" class="pin-cancel">Cancel</button>
          <button type="button" data-key="0">0</button>
          <button type="button" data-key="back" aria-label="Delete">⌫</button>
        </div>
      </div>`;
    document.body.append(dialog);
  }
  let typed = ''; // never put in a text field, so the iPad keyboard doesn't cover the pad
  const dots = [...dialog.querySelectorAll('.pin-dots i')];
  const error = dialog.querySelector('.pin-error');
  dialog.querySelector('#pin-pad-title').textContent = title;
  dialog.querySelector('.pin-hint').textContent = hint;
  error.textContent = '';

  return new Promise((resolve, reject) => {
    let busy = false;
    const show = () => dots.forEach((d, i) => d.classList.toggle('on', i < typed.length));
    const finish = (fn, value) => {
      typed = '';
      dialog.removeEventListener('click', onClick);
      dialog.removeEventListener('keydown', onKey);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      fn(value);
    };
    async function submit() {
      if (busy || typed.length !== 4) return;
      busy = true;
      dialog.classList.add('busy');
      try {
        finish(resolve, await onPin(typed));
      } catch (err) {
        if (err.code === 'pin') {
          error.textContent = err.message;
          typed = '';
          show();
          dialog.classList.add('shake');
          setTimeout(() => dialog.classList.remove('shake'), 400);
        } else {
          finish(reject, err);
        }
      } finally {
        busy = false;
        dialog.classList.remove('busy');
      }
    }
    function press(key) {
      if (busy) return;
      if (key === 'cancel') return finish(resolve, null);
      if (key === 'back') typed = typed.slice(0, -1);
      else if (typed.length < 4) typed += key;
      error.textContent = '';
      show();
      submit();
    }
    function onClick(e) {
      const key = e.target.closest('[data-key]')?.dataset.key;
      if (key) press(key);
    }
    // A keyboard works too (the owner's laptop, a till with a keyboard).
    function onKey(e) {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('back');
      else return;
      e.preventDefault();
    }
    function onCancel(e) {
      e.preventDefault();
      if (!busy) finish(resolve, null);
    }
    dialog.addEventListener('click', onClick);
    dialog.addEventListener('keydown', onKey);
    dialog.addEventListener('cancel', onCancel);
    show();
    dialog.showModal();
  });
}
