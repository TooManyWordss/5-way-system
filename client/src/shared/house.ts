// An On the house order, as the till and the admin panel get it (server/sales/house.js).
export type HouseOrder = {
  id: number; label: string; status: 'pending' | 'approved' | 'declined' | 'cancelled'; requested_at: string; requested_by: string | null; table_name: string; guests: number | null;
  items: { name: string; qty: number; note: string; station: string | null; sends_to_kitchen: number }[]; value_cents: number;
  approvers: { id: number; name: string; decision: 'approve' | 'decline' | null }[]; closed_at: string | null; printed: boolean;
};
export const houseItems = (o: HouseOrder) => o.items.map((i) => `${i.qty}× ${i.name}${i.note ? ` (${i.note})` : ''}`).join(' · ');
export const HOUSE_STATUS = { pending: 'Waiting for approval', approved: 'Approved', declined: 'Declined', cancelled: 'Cancelled' } as const;
