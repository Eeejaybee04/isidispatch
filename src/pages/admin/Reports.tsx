import { useState } from 'react';
import { Download } from 'lucide-react';
import { Alert, Button, Card, EmptyState, Input, PageHeader, Segmented, Spinner, Table, Td } from '@/components/ui';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { rpc } from '@/lib/supabase';
import { kina, pngDate, pngToday } from '@/lib/format';
import { downloadCsv } from '@/lib/csv';

type Tab = 'daily' | 'driver' | 'vehicle' | 'location';
type Col = { key: string; label: string; money?: boolean; date?: boolean };

const REPORTS: Record<Tab, { title: string; fn: string; admin?: boolean; cols: Col[] }> = {
  daily: { title: 'Daily operations', fn: 'report_daily_operations', cols: [
    { key: 'day', label: 'Date', date: true }, { key: 'location_code', label: 'Location' }, { key: 'total_bookings', label: 'Bookings' },
    { key: 'completed', label: 'Completed' }, { key: 'cancelled', label: 'Cancelled' }, { key: 'average_fare', label: 'Avg fare', money: true },
    { key: 'gross_revenue', label: 'Gross revenue', money: true }, { key: 'cash_collected', label: 'Cash collected', money: true },
    { key: 'direct_payments', label: 'Direct company payments', money: true }, { key: 'outstanding', label: 'Outstanding', money: true }] },
  driver: { title: 'Driver performance', fn: 'report_driver_performance', cols: [
    { key: 'driver_name', label: 'Driver' }, { key: 'location_code', label: 'Location' }, { key: 'assigned', label: 'Assigned' },
    { key: 'accepted', label: 'Accepted' }, { key: 'declined', label: 'Declined' }, { key: 'completed', label: 'Completed' },
    { key: 'sales', label: 'Sales (period)', money: true }, { key: 'sales_today', label: 'Today', money: true },
    { key: 'sales_week', label: 'Last 7 days', money: true }, { key: 'sales_month', label: 'Last 30 days', money: true }] },
  vehicle: { title: 'Vehicle revenue', fn: 'report_vehicle_revenue', admin: true, cols: [
    { key: 'registration_number', label: 'Vehicle' }, { key: 'location_code', label: 'Location' }, { key: 'owner_name', label: 'Owner' },
    { key: 'trips', label: 'Trips' }, { key: 'gross_revenue', label: 'Gross revenue', money: true },
    { key: 'management_fees', label: 'Isiway mgmt fee', money: true }, { key: 'owner_allocation', label: 'Owner allocation', money: true },
    { key: 'operating_expenses', label: 'Operating expenses', money: true }, { key: 'owner_net_balance', label: 'Owner net balance', money: true }] },
  location: { title: 'Location performance', fn: 'report_location_performance', admin: true, cols: [
    { key: 'location_name', label: 'Location' }, { key: 'total_bookings', label: 'Bookings' }, { key: 'completed', label: 'Completed' },
    { key: 'cancelled', label: 'Cancelled' }, { key: 'gross_revenue', label: 'Gross revenue', money: true },
    { key: 'management_fees', label: 'Isiway mgmt fees', money: true }, { key: 'owner_allocation', label: 'Owner allocation', money: true },
    { key: 'cash_collected', label: 'Cash', money: true }, { key: 'direct_payments', label: 'Direct payments', money: true },
    { key: 'outstanding', label: 'Outstanding', money: true }, { key: 'fleetcare_subscription_revenue', label: 'FleetCare subscriptions', money: true }] },
};

export default function Reports() {
  const { locationId, locationName } = useLocationFilter();
  const { isSuperAdmin } = useAuth();
  const [tab, setTab] = useState<Tab>('daily');
  const [from, setFrom] = useState(pngToday(-6));
  const [to, setTo] = useState(pngToday());
  const r = REPORTS[tab];

  const q = useQuery(async () => {
    if (r.admin && !isSuperAdmin) return [];
    const args: Record<string, unknown> = { p_from: from, p_to: to };
    if (tab !== 'location') args.p_location = locationId;
    return rpc<Record<string, unknown>[]>(r.fn, args);
  }, [tab, from, to, locationId, isSuperAdmin]);
  const rows = q.data ?? [];
  const totals = Object.fromEntries(r.cols.filter((c) => c.money || ['total_bookings', 'completed', 'cancelled', 'trips', 'assigned', 'accepted', 'declined'].includes(c.key))
    .map((c) => [c.key, rows.filter((x) => x.location_code !== 'ALL').reduce((s, x) => s + Number(x[c.key] ?? 0), 0)]));

  const tabs = (Object.keys(REPORTS) as Tab[]).filter((t) => !REPORTS[t].admin || isSuperAdmin);
  return (
    <div>
      <PageHeader title="Reports" subtitle={`${locationId && tab !== 'location' ? locationName(locationId) : 'All locations'} · ${pngDate(from)} – ${pngDate(to)} (PNG time)`}
        actions={<Button variant="secondary" icon={<Download className="h-4 w-4" />} disabled={!rows.length}
          onClick={() => downloadCsv(`${tab}_report_${from}_${to}.csv`, rows, r.cols.map((c) => c.key))}>Export CSV</Button>} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented value={tab} onChange={setTab} options={tabs.map((t) => ({ value: t, label: REPORTS[t].title }))} />
        <div className="flex items-center gap-2">
          <Input type="date" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
          <span className="text-gray-400">–</span>
          <Input type="date" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          {[['Today', 0], ['7 days', -6], ['30 days', -29]].map(([l, d]) => (
            <button key={l} className="text-xs font-medium text-brand-600 hover:underline" onClick={() => { setFrom(pngToday(d as number)); setTo(pngToday()); }}>{l}</button>
          ))}
        </div>
      </div>
      {tab === 'daily' && <Alert tone="blue" className="mb-4">Gross revenue = fares of completed trips. Cash and direct payments count only verified money received — unpaid trips appear as outstanding, never as cash.</Alert>}
      <Card>
        {q.loading ? <Spinner /> : q.error ? <Alert className="m-4">{q.error}</Alert> : (
          <Table head={r.cols.map((c) => c.label)} empty={!rows.length && <EmptyState title="No data for this period" />}>
            {rows.map((row, i) => (
              <tr key={i} className={row.location_code === 'ALL' ? 'bg-brand-50 font-semibold' : ''}>
                {r.cols.map((c) => <Td key={c.key} className={c.money || typeof row[c.key] === 'number' ? 'tabular-nums' : ''}>
                  {c.money ? kina(row[c.key] as number) : c.date ? pngDate(String(row[c.key])) : String(row[c.key] ?? '—')}</Td>)}
              </tr>
            ))}
            {rows.length > 1 && tab !== 'location' && (
              <tr className="bg-gray-50 font-semibold">
                {r.cols.map((c, i) => <Td key={c.key} className="tabular-nums">{i === 0 ? 'Total' : c.key in totals ? (c.money ? kina(totals[c.key]) : totals[c.key]) : ''}</Td>)}
              </tr>
            )}
          </Table>
        )}
      </Card>
    </div>
  );
}
