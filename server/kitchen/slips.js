import { answeringScreens, askPrinter, askScreens, handToTill, io, isTillPrinter } from '../core/http.js';
import { currentStore } from '../core/config.js';

// A waiter's order, once it's saved: the drinks print at the till (there's no barista screen; drink slips go
// with the till's prints), and the food too when no kitchen screen is up to print it. If no till takes them,
// the waiters' panels are told, so the waiter can tell the cashier.
// `printOn` is the printer the waiter's tablet chose (its own, or one another tablet shares): the slips print there,
// and the cashier's copy still prints at the till. If that printer can't be reached, everything goes to the till.
export async function printWaiterSlips(order, store = currentStore(), printOn = null) {
  const lines = (at) => order.items.filter((i) => i.sends_to_kitchen && (i.station ?? 'kitchen') === at && i.qty > 0);
  const kitchenUp = (await answeringScreens(['kitchen'], store)).kitchen > 0;
  const slips = ['barista', ...(kitchenUp ? [] : ['kitchen'])].filter((at) => lines(at).length).map((prep) => ({
    prep, label: order.receipt_label ?? String(order.receipt_no), table_name: order.table_name ?? null, guests: order.guests ?? null,
    created_at: order.created_at, items: lines(prep).map((i) => ({ qty: i.qty, name: i.name, note: i.note || null })),
  }));
  // The till also prints the cashier's copy of the whole order (food and drinks with their totals).
  const copy = { ...order, label: order.receipt_label ?? String(order.receipt_no) };
  if (printOn && slips.length) {
    const atTill = isTillPrinter(printOn, store);
    if (await askPrinter(printOn, atTill ? { slips, copy, shared: true } : { slips, shared: true }, store)) {
      if (!atTill) await handToTill({ slips: [], copy }, store);
      return;
    }
  }
  if (await handToTill({ slips, copy }, store)) return;
  if (!slips.length) return;
  io.to(`${store}:barista`).emit('slips.unprinted', { label: slips[0].label, table_name: order.table_name, preps: slips.map((s) => s.prep) });
}

// Something was taken off an order (an edit, or a void): the station that makes it gets an ORDER CANCELLED slip
// naming the table and each item removed. Food goes to the kitchen tablet's printer (or the till prints it if the
// kitchen can't); drinks print at the till, on its barista printer. `removed` is [{ name, qty, station }].
export async function printCancelled(order, removed, store = currentStore()) {
  for (const prep of ['kitchen', 'barista']) {
    const items = removed.filter((i) => (i.station ?? 'kitchen') === prep && i.qty > 0).map((i) => ({ qty: i.qty, name: i.name, note: null }));
    if (!items.length) continue;
    const slip = {
      prep, banner: 'ORDER CANCELLED', label: order.receipt_label ?? String(order.receipt_no), table_name: order.table_name ?? null,
      guests: order.guests ?? null, created_at: new Date().toISOString(), items,
    };
    if (prep === 'kitchen' && await askScreens('kitchen', 'slip.print', slip, store)) continue;
    if (await handToTill({ slips: [slip] }, store)) continue;
    io.to(`${store}:pos`).to(`${store}:barista`).emit('slips.unprinted', { label: slip.label, table_name: slip.table_name, preps: [prep] });
  }
}
