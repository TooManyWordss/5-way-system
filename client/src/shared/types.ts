export type Role = 'pos' | 'barista' | 'kitchen' | 'inventory' | 'admin';
// On the admin panel: the Developer (the store's admin password), or an admin account with a role (see AccountsPanel).
export type AdminAccount = { role: 'owner' | 'manager' | 'viewer' | 'inventory'; pages: string[]; powers?: ('house' | 'admins')[] };
export type User = { role: Role; name?: string | null; staff?: { id: number; name: string; role: Role } | null; developer?: boolean; account?: AdminAccount | null };
export type MenuItem = { id: number; name: string; category: string; price_cents: number; available: number; addon_for?: 'drink' | 'food' | 'both' | null; sends_to_kitchen?: number; per_grams?: number | null; sizes?: string | null; description?: string; descriptionNote?: string; descriptionSources?: { title: string; url: string }[] };
export type Line = { id?: number; menu_item_id: number; name?: string; qty: number; unit_price_cents?: number; sends_to_kitchen?: number; kitchen_ready_at?: string | null; kitchen_started_at?: string | null; note?: string | null; grams?: number | null; station?: string | null };
export type Party = { seated_at: string; guests: number; customer_tag: string | null; total_cents: number; unpaid_cents?: number; receipts: { id: number; label: string; total_cents: number; created_at: string; paid?: boolean }[];
  // The unpaid orders with their items (and any saved on this tablet while offline), for billing out offline.
  orders?: Order[];
  // A waiter asked the cashier to bill this party out (cleared when they pay).
  bill_requested_at?: string | null; bill_requested_by?: string | null; bill_pay_by?: PayMethod | null };
// `group`: tables joined for one bill (a family over several tables), this one included.
export type DiningTable = { kind?: 'table' | 'takeout'; id: number; name: string; seats: number; x: number; y: number; w: number; h: number; party: Party | null; group?: { id: number; tables: { id: number; name: string }[] } | null };
export type TableChoice = { id: number; name: string; guests: number; tag: 'vip' | 'repeat' | null; seatedAt: string; takeout?: boolean };
// qty 0: linked, amount not entered yet (nothing comes out of stock).
export type Recipe ={ menu_item_id: number; inventory_item_id: number; qty: number; name: string; unit: string };
export type PrepRow = { portion_id: number; ingredient_id: number; qty: number; name: string; unit: string };
export type PayMethod = 'cash' | 'card' | 'qr';
export type Order = { payment_reference?: string | null; offline?: boolean; version?: number; discount_json?: string; discount_cents?: number; visit_id?: string; table_id?: number | null; table_name?: string | null; guests?: number | null; customer_tag?: string | null; seated_at?: string | null; billed_out_at?: string | null; id: number; client_id?: string; station: string; receipt_no: number; receipt_label?: string; created_at: string; items: Line[]; total_cents: number; subtotal_cents: number; tax_cents: number; payment_method?: string; cash_tendered_cents?: number; change_cents?: number; status: string; kitchen_status: string; edit_count: number; bill_id?: string | null; paid_at?: string | null; void_reason?: string; voided_at?: string; staff_name?: string };
export type Summary = { gross_cents: number; order_count: number; void_count: number; void_cents: number; edited_count?: number; trading_days?: number };
export type Tray = { food_in: string; food_out: string | null; serving: boolean; no_prep: boolean };
export type CounterSale = Tray & { label: string; station: string; at: string; staff_name: string | null; items: { name: string; qty: number }[]; total_cents: number; payment_method: string };
export type TableVisit = { orders: (Tray & { label: string; staff_name: string | null; total_cents: number })[]; waiters: string[]; key: string; table_id: number | null; table_name: string; takeout: boolean; guests: number | null; customer_tag: string | null; time_in: string; time_out: string | null; minutes: number | null; receipts: string[]; items: { name: string; qty: number; sales_cents: number }[]; sales_cents: number; tax_cents: number; cost_cents: number; profit_cents: number; uncosted: number };
export type DayReport = { date: string; isToday: boolean; summary: Summary; topItems: { name: string; qty: number; revenue_cents: number }[]; orders: Order[]; tableVisits?: TableVisit[]; counterSales?: CounterSale[]; logs: any[] };
// A portion is a serving the kitchen preps ahead; dishes take portions out, prepping takes ingredients out.
export type InventoryItem = { version: number; id: number; name: string; unit: string; quantity: number; threshold: number; low: boolean; updated_by?: string; updated_at: string; kind?: 'ingredient' | 'portion' | 'supply' | null; section?: string | null; used_in?: string[]; prep_uses?: string[]; weighed?: number };
export type EventRow = { key?: string; custom_id?: number; name: string; start: string; end: string; kind: string; note?: string; hidden?: boolean; status?: string; during?: any; baseline_per_day_cents?: number; lift_pct?: number; last_year?: any };
