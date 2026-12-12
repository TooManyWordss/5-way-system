import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { storageKey } from './store';

// The café's own on-screen keyboard, for every text and number box on the tablets: a number pad for amounts,
// PINs and weights, and letters for names, notes and searches. On a tablet it's the only keyboard: the tablet's
// own keyboard never opens (it covers half the screen and brings its own suggestions). Computers with a real
// keyboard don't get it unless it's switched on.
type Layout = 'letters' | 'symbols' | 'numbers' | 'decimal';
const TEXT_TYPES = new Set(['text', 'search', 'password', 'number', 'tel', 'email', 'url', '']);
const prefKey = () => storageKey('keyboard');
const touch = () => matchMedia('(pointer: coarse)').matches;
const preference = (): 'screen' | 'system' => { if (touch()) return 'screen'; try { const v = localStorage.getItem(prefKey()); if (v === 'screen' || v === 'system') return v; } catch { /* default below */ } return 'system'; };

// A box we made read-only (data-kb-ro) still counts: read-only is how the tablet's keyboard is kept away.
const typeable = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement =>
  (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type))) && (!el.readOnly || el.dataset.kbRo === '1') && !el.disabled && !el.closest('[data-no-keyboard]');
// The box's own keyboard hint, kept before it's switched off so the tablet's keyboard stays away.
const modeOf = (el: HTMLInputElement | HTMLTextAreaElement) => el.dataset.kbMode ?? el.getAttribute('inputmode') ?? '';
const layoutFor = (el: HTMLInputElement | HTMLTextAreaElement): Layout => {
  const mode = modeOf(el), type = el instanceof HTMLInputElement ? el.type : 'text';
  if (mode === 'decimal' || (type === 'number' && (el as HTMLInputElement).step !== '1' && (el as HTMLInputElement).step !== '')) return 'decimal';
  return mode === 'numeric' || mode === 'tel' || type === 'tel' || type === 'number' ? 'numbers' : 'letters';
};
// Tablets open their own keyboard for any box that can be typed in. inputmode="none" alone isn't enough: some
// browsers ignore it, especially on number boxes. A read-only box never opens it, and the café keyboard still
// types into it (it sets the value directly), so every box is made read-only while the café keyboard is in use.
function quiet(el: HTMLInputElement | HTMLTextAreaElement) {
  if (el.dataset.kbMode === undefined) el.dataset.kbMode = el.getAttribute('inputmode') ?? '';
  if (el.getAttribute('inputmode') !== 'none') el.setAttribute('inputmode', 'none'); // only on change: the watcher below sees attribute changes
  if (!el.readOnly) { el.readOnly = true; el.dataset.kbRo = '1'; }
}
function restore(el: HTMLInputElement | HTMLTextAreaElement) {
  if (el.dataset.kbRo === '1') { el.readOnly = false; delete el.dataset.kbRo; }
  if (el.dataset.kbMode === undefined) return; if (el.dataset.kbMode) el.setAttribute('inputmode', el.dataset.kbMode); else el.removeAttribute('inputmode'); delete el.dataset.kbMode;
}
// No browser extras on any box: no saved-entry suggestions or autofill, spell-check underlines or autocorrect.
function plain(el: HTMLInputElement | HTMLTextAreaElement) { if (el.getAttribute('autocomplete') !== 'off') el.setAttribute('autocomplete', 'off'); el.setAttribute('autocorrect', 'off'); el.spellcheck = false; }
const everyBox = () => [...document.querySelectorAll('input, textarea')].filter(typeable) as (HTMLInputElement | HTMLTextAreaElement)[];

// Typing goes through the box's own value setter and an input event, so React sees it like a real key.
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const caret = (el: HTMLInputElement | HTMLTextAreaElement) => { try { return el.selectionStart == null ? null : [el.selectionStart, el.selectionEnd ?? el.selectionStart] as const; } catch { return null; } };

const ROWS: Record<'letters' | 'symbols', string[][]> = {
  letters: [['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'], ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ñ'], ['shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'back']],
  symbols: [['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'], ['@', '#', '₱', '&', '-', '+', '(', ')', '/', '%'], ['=', '*', '"', "'", ':', ';', '!', '?', 'back']],
};

export function ScreenKeyboard() {
  const [pref, setPref] = useState(preference), [target, setTarget] = useState<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [layout, setLayout] = useState<Layout>('letters'), [shift, setShift] = useState(false);
  // A number box can't hold "12." while it's being typed, so the typed text is kept here.
  const numberText = useRef(new WeakMap<HTMLInputElement, string>()), board = useRef<HTMLDivElement>(null), repeat = useRef<number | undefined>(undefined);
  // When a finger last went down on the keyboard. Some tablets (iPad Safari above all) take the focus off the box
  // when a key is tapped, which would close the keyboard mid-word; within this moment the box gets it straight back.
  const pressedAt = useRef(0), current = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  current.current = target;

  // Keeps the tablet's keyboard and the browser's extras away from every box, including ones that appear later.
  useEffect(() => {
    if (pref !== 'screen') everyBox().forEach(restore);
    const mark = () => everyBox().forEach((el) => { plain(el); if (pref === 'screen') quiet(el); });
    mark();
    // Marked as soon as a box appears (not a frame later), so a box that opens focused never brings up the tablet's keyboard.
    const watch = new MutationObserver(mark);
    watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inputmode', 'readonly', 'type'] });
    // And the moment a finger touches one, before it takes the focus.
    const touchDown = (e: Event) => { const el = (e.target as Element)?.closest?.('input, textarea'); if (pref === 'screen' && el && typeable(el)) quiet(el); };
    document.addEventListener('pointerdown', touchDown, true);
    return () => { watch.disconnect(); document.removeEventListener('pointerdown', touchDown, true); };
  }, [pref]);

  useEffect(() => {
    const focus = (e: FocusEvent) => {
      const el = e.target as Element;
      if (!typeable(el)) return;
      // A box focused before it was marked (it opened focused) is marked and focused again, so the tablet's keyboard closes.
      if (pref === 'screen' && el.dataset.kbRo !== '1' && !el.readOnly) { quiet(el); el.blur(); window.setTimeout(() => el.focus({ preventScroll: true }), 0); return; }
      if (pref === 'screen') quiet(el);
      if (el === current.current) return; // the same box focused again (after a key tap): keep the letters, symbols or shift as they were
      setTarget(el); setLayout(layoutFor(el)); setShift(false);
      if (el instanceof HTMLInputElement && el.type === 'number') numberText.current.set(el, el.value);
    };
    // Leaving a box for anything but another box closes the keyboard.
    // A tap on the keyboard itself never closes it: the box being typed in is focused again.
    const blur = (e: FocusEvent) => window.setTimeout(() => {
      if (typeable(document.activeElement)) return;
      const el = e.target as Element;
      if (Date.now() - pressedAt.current < 1000 && typeable(el) && el.isConnected && el === current.current) { el.focus({ preventScroll: true }); return; }
      settle();
    }, 0);
    // Closing moves the page and dialogs back down, so it waits until the tap that caused it has landed: otherwise
    // the button being pressed moves away and the tap misses it.
    let pressing = false, waiting: number | undefined;
    const settle = () => { window.clearTimeout(waiting); waiting = window.setTimeout(() => { if (pressing) settle(); else if (!typeable(document.activeElement)) setTarget(null); }, 60); };
    const down = () => { pressing = true; }, up = () => { pressing = false; };
    document.addEventListener('pointerdown', down, true); document.addEventListener('pointerup', up, true); document.addEventListener('pointercancel', up, true);
    document.addEventListener('focusin', focus); document.addEventListener('focusout', blur);
    if (typeable(document.activeElement)) focus({ target: document.activeElement } as unknown as FocusEvent);
    return () => { window.clearTimeout(waiting); document.removeEventListener('pointerdown', down, true); document.removeEventListener('pointerup', up, true); document.removeEventListener('pointercancel', up, true); document.removeEventListener('focusin', focus); document.removeEventListener('focusout', blur); };
  }, [pref]);

  const open = pref === 'screen' && !!target && target.isConnected;
  // Room for the keyboard: the page and dialogs end above it, and the box being typed in stays in view, with the
  // button it goes with (Pay, Save, Complete sale) brought into view too when both fit.
  useEffect(() => {
    if (!open) { document.body.classList.remove('kb-open'); return; }
    const height = board.current?.offsetHeight ?? 0;
    document.documentElement.style.setProperty('--kb-h', `${height}px`);
    document.body.classList.add('kb-open');
    const frame = requestAnimationFrame(() => {
      const box = target!, area = box.closest('.sheet, .pay-area, .pos-cart, form');
      const action = [...(area?.querySelectorAll<HTMLElement>('.btn.primary') ?? [])].reverse().find((b) => b.offsetParent && (box.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
      action?.scrollIntoView({ block: 'nearest' });
      box.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, layout, target]);
  useEffect(() => () => document.body.classList.remove('kb-open'), []);
  useEffect(() => {
    const el = board.current; if (!el) return;
    const hold = (e: Event) => { if (e.cancelable) e.preventDefault(); }; // the key already acted on pointerdown
    // A press anywhere else (Save, another box, a page) lets the keyboard close as usual.
    const mark = (e: Event) => { pressedAt.current = el.contains(e.target as Node) ? Date.now() : 0; };
    document.addEventListener('pointerdown', mark, true); el.addEventListener('mousedown', hold, true); el.addEventListener('touchstart', hold, { capture: true, passive: false });
    return () => { document.removeEventListener('pointerdown', mark, true); el.removeEventListener('mousedown', hold, true); el.removeEventListener('touchstart', hold, true); };
  }, [open]);
  // Closing on purpose (Hide, Enter, the computer's keyboard) isn't undone by the focus guard above.
  const close = (el: HTMLInputElement | HTMLTextAreaElement) => { pressedAt.current = 0; el.blur(); };

  // What's typed in a number box so far, unless something else changed the box since.
  const typedNumber = (el: HTMLInputElement) => { const typed = numberText.current.get(el); return typed != null && Number(typed.replace(/\.$/, '') || 0) === Number(el.value || 0) ? typed : el.value; };
  const type = (text: string) => {
    const el = target; if (!el) return;
    if (el instanceof HTMLInputElement && el.type === 'number') {
      const typed = typedNumber(el) + text;
      if (!/^-?\d*\.?\d*$/.test(typed) || (el.maxLength > 0 && typed.length > el.maxLength)) return;
      numberText.current.set(el, typed); setValue(el, typed.endsWith('.') ? typed.slice(0, -1) : typed); return;
    }
    const at = caret(el), value = el.value, next = at ? value.slice(0, at[0]) + text + value.slice(at[1]) : value + text;
    if (el.maxLength > 0 && next.length > el.maxLength) return;
    setValue(el, next);
    if (at) el.setSelectionRange(at[0] + text.length, at[0] + text.length);
    if (shift) setShift(false);
  };
  const back = () => {
    const el = target; if (!el) return;
    if (el instanceof HTMLInputElement && el.type === 'number') { const typed = typedNumber(el).slice(0, -1); numberText.current.set(el, typed); setValue(el, typed.endsWith('.') ? typed.slice(0, -1) : typed); return; }
    const at = caret(el), value = el.value;
    if (!at) return setValue(el, value.slice(0, -1));
    const [start, end] = at, from = start === end ? Math.max(0, start - 1) : start;
    setValue(el, value.slice(0, from) + value.slice(end)); el.setSelectionRange(from, from);
  };
  const enter = () => {
    const el = target; if (!el) return;
    if (el instanceof HTMLTextAreaElement) return type('\n');
    // Enter does what it does on a real keyboard: other listeners see it, and a form is sent.
    const allowed = el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    if (allowed && el.form) el.form.requestSubmit(); else if (allowed) close(el);
  };
  const toTablet = () => { try { localStorage.setItem(prefKey(), 'system'); } catch { /* this visit only */ } const el = target; setPref('system'); if (el) { restore(el); close(el); window.setTimeout(() => el.focus(), 50); } };

  // Keys act on press, without taking the focus from the box. Holding ⌫ keeps deleting.
  const press = (action: () => void, hold = false) => (e: PointerEvent) => {
    e.preventDefault(); action();
    if (hold) { window.clearInterval(repeat.current); const start = Date.now(); repeat.current = window.setInterval(() => { if (Date.now() - start > 400) action(); }, 70); }
  };
  const stop = () => window.clearInterval(repeat.current);
  const key = (label: string, action: () => void, className = '', aria?: string, hold = false) =>
    <button type="button" key={aria ?? label} className={`kb-key ${className}`} aria-label={aria ?? label} onPointerDown={press(action, hold)} onPointerUp={stop} onPointerLeave={stop} onClick={e => e.preventDefault()}>{label}</button>;

  if (pref !== 'screen') return null;
  if (!open) return null;
  const numeric = layout === 'numbers' || layout === 'decimal';
  const label = target instanceof HTMLInputElement && target.labels?.[0]?.textContent?.trim();
  return <div ref={board} className={`screen-keyboard ${numeric ? 'kb-numeric' : ''}`} role="group" aria-label="On-screen keyboard" onPointerDown={e => e.preventDefault()}>
    <div className="kb-bar"><span className="kb-for">{label || target!.getAttribute('placeholder') || target!.getAttribute('aria-label') || ''}</span>
      {!numeric && key(layout === 'letters' ? '123' : 'ABC', () => setLayout(layout === 'letters' ? 'symbols' : 'letters'), 'kb-small', layout === 'letters' ? 'Numbers and symbols' : 'Letters')}
      {!touch() && key('Computer keyboard', toTablet, 'kb-small', 'Use the computer’s keyboard')}
      {key('Hide ⌄', () => close(target!), 'kb-small', 'Hide the keyboard')}</div>
    {numeric ? <div className="kb-pad">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => key(d, () => type(d)))}
      {layout === 'decimal' ? key('.', () => type('.')) : <span/>}{key('0', () => type('0'))}{key('⌫', back, 'kb-back', 'Delete', true)}
      {key('Done', enter, 'kb-enter kb-wide', 'Enter')}
    </div> : <div className="kb-rows">
      {ROWS[layout === 'symbols' ? 'symbols' : 'letters'].map((row, i) => <div className="kb-row" key={i}>{row.map(k => k === 'shift' ? key('⇧', () => setShift(!shift), `kb-mod ${shift ? 'active' : ''}`, 'Shift')
        : k === 'back' ? key('⌫', back, 'kb-mod', 'Delete', true)
        : key(shift ? k.toUpperCase() : k, () => type(shift ? k.toUpperCase() : k)))}</div>)}
      <div className="kb-row">{key(',', () => type(','))}{key('space', () => type(' '), 'kb-space', 'Space')}{key('.', () => type('.'))}{key('⏎', enter, 'kb-enter', 'Enter')}</div>
    </div>}
  </div>;
}
