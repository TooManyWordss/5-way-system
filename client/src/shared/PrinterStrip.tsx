import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

// The three shared printers at a glance, on every tablet: which tablet each is connected to, and which printer.
// Green: a tablet holds it and its printer is linked. Amber: a tablet holds it but the printer isn't linked yet
// (or that tablet prints with its print screen). Red: no tablet holds it, so its slips print at the till.
export type PrinterKey = 'cashier' | 'kitchen' | 'barista';
export type PrinterHolder = { place: string; role: string; who: string | null; printer: string | null; socket: string } | null;
export type PrinterHolders = Record<PrinterKey, PrinterHolder>;

const KEYS: PrinterKey[] = ['cashier', 'kitchen', 'barista'];
const TITLE: Record<PrinterKey, string> = { cashier: 'Cashier', kitchen: 'Kitchen', barista: 'Barista' };
const TABLET: Record<string, string> = { pos: 'Till', barista: 'Waiter tablet', kitchen: 'Kitchen tablet' };
export const NO_HOLDERS: PrinterHolders = { cashier: null, kitchen: null, barista: null };

// What a tablet calls its printer, for the strip: the linked printer's name, or how it prints without one.
export const printerLabel = (method: string, name: string | null) =>
  method === 'usb' || method === 'ble' ? name : method === 'rawbt' ? 'RawBT app' : method === 'system' ? 'Print screen' : name;

// Loads who holds each printer, again whenever a tablet takes or lets go of one ('printers.updated').
export function usePrinterHolders() {
  const [holders, setHolders] = useState<PrinterHolders>(NO_HOLDERS);
  const load = useCallback(() => { void api<PrinterHolders>('/api/printers', { redirectOnUnauthorized: false }).then(setHolders).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load]);
  return { holders, load };
}

export function PrinterStrip({ holders, here, onOpen }: { holders: PrinterHolders; here: PrinterKey[]; onOpen?: () => void }) {
  return <div className="printer-strip" role="status" aria-label="Printers">
    {KEYS.map((k) => {
      const h = holders[k], mine = here.includes(k);
      const state = !h ? 'off' : h.printer ? 'on' : 'warn';
      const where = !h ? (k === 'cashier' ? 'Not connected' : 'Not connected · prints at the till') : mine ? 'This tablet' : `${TABLET[h.role] ?? h.place}${h.who ? ` · ${h.who}` : ''}`;
      const printer = !h ? null : h.printer ?? 'printer not linked';
      const text = `${TITLE[k]} printer: ${where}${printer ? ` · ${printer}` : ''}`;
      return <button type="button" key={k} className={`printer-chip ${state} ${mine ? 'mine' : ''}`} title={text} aria-label={text} onClick={onOpen} disabled={!onOpen}>
        <span className="pc-dot" aria-hidden="true" /><strong>{TITLE[k]}</strong><span className="pc-where">{where}</span>{printer && <span className="pc-name">{printer}</span>}
      </button>;
    })}
  </div>;
}
