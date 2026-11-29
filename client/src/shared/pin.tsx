import { useEffect, useRef, useState } from 'react';

// ----- Staff PIN pad -----
// A number pad for a staff member's 4-digit PIN. Any screen can call
//   const result = await askPin({ title: 'Cashier PIN', onPin: pin => doTheStep(pin) });
// onPin does the step the PIN confirms. If it throws an error with code 'pin' (wrong PIN, or someone from
// another role), the pad stays open and shows why. Other errors close the pad and are passed on.
// Resolves with onPin's result, or null if cancelled. <PinPadHost/> is rendered once, in main.tsx.

type Ask = { title: string; hint?: string; onPin: (pin: string) => Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
let show: ((ask: Ask | null) => void) | null = null;

export function askPin<T>(options: { title: string; hint?: string; onPin: (pin: string) => Promise<T> }): Promise<T | null> {
  return new Promise((resolve, reject) => {
    if (!show) return reject(new Error('PIN pad is not available'));
    show({ ...options, resolve: resolve as (v: unknown) => void, reject });
  });
}

// Wraps a step in the PIN pad only when the owner's setting asks for it.
export const withPin = <T,>(required: boolean, options: { title: string; hint?: string }, step: (pin?: string) => Promise<T>) =>
  required ? askPin({ ...options, onPin: step }) : step();

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'cancel', '0', 'back'];

export function PinPadHost() {
  const [ask, setAsk] = useState<Ask | null>(null), [typed, setTyped] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [shake, setShake] = useState(false);
  const askRef = useRef<Ask | null>(null);
  useEffect(() => { show = (next) => { askRef.current = next; setAsk(next); setTyped(''); setError(''); }; return () => { show = null; }; }, []);

  const close = (value: unknown, failed = false) => {
    const current = askRef.current;
    askRef.current = null; setAsk(null); setTyped('');
    if (current) (failed ? current.reject : current.resolve)(value);
  };
  async function submit(pin: string) {
    const current = askRef.current;
    if (!current) return;
    setBusy(true);
    try { close(await current.onPin(pin)); }
    catch (e) {
      if ((e as { code?: string }).code === 'pin') { setError((e as Error).message); setTyped(''); setShake(true); window.setTimeout(() => setShake(false), 400); }
      else close(e, true);
    } finally { setBusy(false); }
  }
  const press = (key: string) => {
    if (busy) return;
    if (key === 'cancel') return close(null);
    setError('');
    const next = key === 'back' ? typed.slice(0, -1) : typed.length < 4 ? typed + key : typed;
    setTyped(next);
    if (next.length === 4 && key !== 'back') void submit(next);
  };
  // A keyboard works too (the owner's laptop, a till with a keyboard).
  useEffect(() => {
    if (!ask) return;
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('back');
      else if (e.key === 'Escape') press('cancel');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!ask) return null;
  return <div className="dialog-backdrop pin-backdrop">
    <section className={`sheet pin-sheet${busy ? ' busy' : ''}${shake ? ' shake' : ''}`} role="dialog" aria-modal="true" aria-label={ask.title}>
      <h2>{ask.title}</h2>
      {ask.hint && <p className="hint">{ask.hint}</p>}
      <div className="pin-dots" role="img" aria-label={`${typed.length} of 4 digits entered`}>{[0, 1, 2, 3].map(i => <i key={i} className={i < typed.length ? 'on' : ''}/>)}</div>
      <p className="status error pin-error" role="alert">{error}</p>
      <div className="pin-keys">{KEYS.map(key => <button type="button" key={key} className={key === 'cancel' ? 'pin-cancel' : ''} aria-label={key === 'back' ? 'Delete' : undefined} onClick={() => press(key)}>{key === 'cancel' ? 'Cancel' : key === 'back' ? '⌫' : key}</button>)}</div>
    </section>
  </div>;
}
