import { floorMetricsVisits } from './tables/metrics.js';
import { registerDining } from '../dining-server.js';
import { app, storeBroadcast } from './core/http.js';
import { db } from './core/db.js';
import { currentStore, TAX_RATE, receiptForStore } from './core/config.js';
import { requireRole } from './auth/sessions.js';
import { loadOrder, logActivity } from './sales/orders.js';
import { announceStock, applyRecipes } from './inventory/stock.js';
import { logPin, pinFor } from './staff/pins.js';
import { money } from './core/dates.js';

// Tab orders: a cashier's PIN sends an order to the kitchen and confirms the payment. The owner skips it.
const PIN_ACTIONS = { 'visit.submit': 'tab-order', 'visit.settle': 'tab-pay' };
const pinStep = (req, op, pin) => (PIN_ACTIONS[op.type] && req.role === 'pos' ? pinFor(req, pin, 'pos', PIN_ACTIONS[op.type]) : null);
function pinUsed(req, op, staff, receipt, after) {
  const visit = after.visits[op.targetId];
  const where = visit?.table_name ?? 'Tab';
  const detail = op.type === 'visit.settle'
    ? `${where} paid · Receipt #${receipt?.receipt_no ?? '?'} · ${money(receipt?.total_cents ?? 0)}`
    : `${where}: sent ${op.payload.lines.reduce((n, l) => n + l.qty, 0)} item(s) to the kitchen`;
  logPin(req.role, staff, PIN_ACTIONS[op.type], 'ok', receipt?.id ?? null, detail);
}
registerDining({ app, db, requireRole, currentStore, broadcast: storeBroadcast, taxRate: TAX_RATE, loadOrder, logActivity, announceStock, applyRecipes, extraMetricsVisits: floorMetricsVisits, receiptConfig: () => receiptForStore('cashier'), pinStep, pinUsed });
