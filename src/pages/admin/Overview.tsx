import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, Ban, CarFront, CheckCircle2, CircleDollarSign, ClipboardList, Clock, Radio, Wallet } from 'lucide-react';
import { Card, PageHeader, StatCard, StatusBadge, Spinner, Badge, QueryError } from '@/components/ui';
import { BookingDrawer } from '@/components/booking/BookingDrawer';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { api, BOOKING_SELECT, must, type BookingRow } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { kina, pngDateTime, pngTime } from '@/lib/format';

export default function Overview() {
  const { locationId, locationName } = useLocationFilter();
  const [open, setOpen] = useState<string | null>(null);
  const summary = useQuery(() => api.dashboard(locationId), [locationId]);
  const queue = useQuery(async () => {
    let q = supabase.from('bookings').select(BOOKING_SELECT).in('status', ['pending', 'confirmed']).order('created_at').limit(8);
    if (locationId) q = q.eq('location_id', locationId);
    return (await must(q)) as unknown as BookingRow[];
  }, [locationId]);
  useRealtime(['bookings', 'drivers', 'payments'], () => { summary.reload(); queue.reload(); });
  const s = summary.data;

  return (
    <div>
      <PageHeader title="Overview" subtitle={`${locationId ? locationName(locationId) : 'All locations'} · today, PNG time`}
        actions={<Link to="/admin/dispatch" className="inline-flex h-10 items-center gap-2 rounded-lg bg-brand-800 px-4 text-sm font-semibold text-white"><Radio className="h-4 w-4" /> Live dispatch</Link>} />
      <QueryError error={summary.error} onRetry={summary.reload} /><QueryError error={queue.error} onRetry={queue.reload} />
      {!s ? <Spinner /> : (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <StatCard label="Today's bookings" value={s.todays_bookings} icon={<ClipboardList className="h-4 w-4" />} />
          <StatCard label="Pending bookings" value={s.pending} icon={<Clock className="h-4 w-4" />} tone={s.pending > 0 ? 'warn' : 'default'} hint="Awaiting fare / driver" />
          <StatCard label="Active trips" value={s.active_trips} icon={<CarFront className="h-4 w-4" />} />
          <StatCard label="Completed today" value={s.completed_today} icon={<CheckCircle2 className="h-4 w-4" />} tone="good" />
          <StatCard label="Cancelled today" value={s.cancelled_today} icon={<Ban className="h-4 w-4" />} tone={s.cancelled_today ? 'bad' : 'default'} />
          <StatCard label="Available drivers" value={s.available_drivers} icon={<Radio className="h-4 w-4" />} tone="good" />
          <StatCard label="Daily revenue" value={kina(s.revenue_today)} icon={<CircleDollarSign className="h-4 w-4" />} hint="Completed trip fares (not cash received)" />
          <StatCard label="Outstanding cash" value={kina(s.outstanding_cash)} icon={<Wallet className="h-4 w-4" />} tone={Number(s.outstanding_cash) > 0 ? 'warn' : 'default'} hint="Cash held by drivers, not yet remitted" />
        </div>
      )}
      {s && s.pending_verifications > 0 && (
        <Link to="/admin/payments" className="mt-4 flex items-center gap-2 rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 ring-1 ring-amber-200">
          <AlertCircle className="h-4 w-4" /> {s.pending_verifications} electronic payment(s) awaiting verification
        </Link>
      )}

      <Card className="mt-6" title="Dispatch queue" actions={<Link to="/admin/bookings" className="text-sm font-medium text-brand-600">All bookings</Link>}>
        {queue.loading ? <Spinner /> : (queue.data ?? []).length === 0 ? <p className="p-6 text-center text-sm text-gray-500">Queue is clear 🎉</p> : (
          <ul className="divide-y divide-gray-100">
            {queue.data!.map((b) => (
              <li key={b.id}>
                <button onClick={() => setOpen(b.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-gray-50">
                  <span className="font-mono text-sm font-semibold">{b.reference}</span>
                  <StatusBadge status={b.status} />
                  {b.booking_type === 'scheduled' && <Badge tone="violet">{pngDateTime(b.scheduled_at)}</Badge>}
                  <span className="min-w-0 flex-1 truncate text-sm text-gray-700">{b.pickup_location} → {b.destination}</span>
                  <span className="hidden text-xs text-gray-500 sm:inline">{b.locations?.code} · {pngTime(b.created_at)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <BookingDrawer bookingId={open} onClose={() => setOpen(null)} />
    </div>
  );
}
