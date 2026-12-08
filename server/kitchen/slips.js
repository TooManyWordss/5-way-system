import { answeringScreens, askPrinter, askScreens, handToTill, io } from '../core/http.js';
import { currentStore } from '../core/config.js';
import { cashierCopyOn } from '../core/settings.js';

// A waiter's order, once it's saved: the drink slip, and the food slip when no kitchen screen is up to print it,
// plus the cashier's copy of the whole order (food and drinks with their totals). Each slip goes to the tablet holding that station's printer, and the cashier's copy to the tablet holding the
// cashier printer (see printerHolders). Whatever none of them prints, the till prints; if no till takes it either,
// the waiters' panels are told, so the waiter can tell the cashier.
export async function printWaiterSlips(order, store = currentStore()) {
  const lines = (at) => order.items.filter((i) => i.sends_to_kitchen && (i.station ?? 'kitchen') === at && i.qty > 0);
  const kitchenUp = (await answeringScreens(['kitchen'], store)).kitchen > 0;
  let slips = ['barista', ...(kitchenUp ? [] : ['kitchen'])].filter((at) => lines(at).length).map((prep) => ({
    prep, label: order.receipt_label ?? String(order.receipt_no), table_name: order.table_name ?? null, guests: order.guests ?? null,
    created_at: order.created_at, items: lines(prep).map((i) => ({ qty: i.qty, name: i.name, note: i.note || null })),
  }));
  // The cashier can turn the cashier's copy off (Printers on the till).
  let copy = cashierCopyOn() ? { ...order, label: order.receipt_label ?? String(order.receipt_no) } : undefined;
  const left = [];
  for (const slip of slips) if (!(await askPrinter(slip.prep, { slips: [slip] }, store))) left.push(slip);
  const copyDone = !copy || await askPrinter('cashier', { slips: [], copy }, store);
  slips = left;
  if (copyDone && !slips.length) return;
  if (copyDone) copy = undefined;
  if (await handToTill({ slips, copy }, store)) return;
  if (!slips.length) return;
  io.to(`${store}:barista`).emit('slips.unprinted', { label: slips[0].label, table_name: order.table_name, preps: slips.map((s) => s.prep) });
}

// Something was taken off an order (an edit, or a void): the station that makes it gets an ORDER CANCELLED slip
// naming the table and each item removed. Food goes to the kitchen tablet's printer (or the till prints it if the
// kitchen can't); drinks print on the barista printer. Either goes first to the tablet holding that printer. `removed` is [{ name, qty, station }].
export async function printCancelled(order, removed, store = currentStore()) {
  for (const prep of ['kitchen', 'barista']) {
    const items = removed.filter((i) => (i.station ?? 'kitchen') === prep && i.qty > 0).map((i) => ({ qty: i.qty, name: i.name, note: null }));
    if (!items.length) continue;
    const slip = {
      prep, banner: 'ORDER CANCELLED', label: order.receipt_label ?? String(order.receipt_no), table_name: order.table_name ?? null,
      guests: order.guests ?? null, created_at: new Date().toISOString(), items,
    };
    if (await askPrinter(prep, { slips: [slip] }, store)) continue;
    if (prep === 'kitchen' && await askScreens('kitchen', 'slip.print', slip, store)) continue;
    if (await handToTill({ slips: [slip] }, store)) continue;
    io.to(`${store}:pos`).to(`${store}:barista`).emit('slips.unprinted', { label: slip.label, table_name: slip.table_name, preps: [prep] });
  }
}
