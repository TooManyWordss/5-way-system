import { useEffect, useState } from 'react';
import { api } from '../shared/api';
import { money } from '../shared/format';
import { ShiftList, type ShiftDay } from '../pos/Shifts';

// Owner panel, Sales & orders: the cashier shifts of the day shown above (see server/shifts/routes.js).
export function ShiftReports({ date }: { date?: string }) {
  const [data, setData] = useState<ShiftDay | null>(null);
  useEffect(() => {
    if (!date) return;
    const load = () => void api<ShiftDay>(`/api/admin/shift-reports?date=${date}`).then(setData).catch(() => {});
    load(); window.addEventListener('shift.live', load);
    return () => window.removeEventListener('shift.live', load);
  }, [date]);
  if (!data) return null;
  return <ShiftList shifts={data.shifts} title={`Cashier shifts · ${money(data.day.revenue_cents)} for the day`} />;
}
