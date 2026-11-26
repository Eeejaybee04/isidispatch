import { useMemo, useState } from 'react';
import { CalendarClock, Car, Plus, Zap } from 'lucide-react';
import { AvailabilityBadge, Badge, Button, Card, PageHeader, Spinner, StatusBadge, cx, QueryError } from '@/components/ui';
import { BookingDrawer } from '@/components/booking/BookingDrawer';
import { NewBookingModal } from '@/components/booking/NewBookingModal';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { api, BOOKING_SELECT, must, type BookingRow } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { LIVE_STATUSES } from '@/lib/constants';
import { kina, pngDateTime, pngTime } from '@/lib/format';
import type { DriverAvailability, DriverBoardRow } from '@/lib/types';

/** Live dispatch centre: queue ⟶ live trips ⟶ driver board, updated in real time. */
export default function Dispatch() {
  const { locationId, locationCode } = useLocationFilter();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);

  const bookings = useQuery(async () => {
    let q = supabase.from('bookings').select(BOOKING_SELECT).in('status', ['pending', 'confirmed', ...LIVE_STATUSES]).order('created_at').limit(300);
    if (locationId) q = q.eq('location_id', locationId);
    return (await must(q)) as unknown as BookingRow[];
  }, [locationId]);
  const drivers = useQuery(async () => {
    let q = supabase.from('driver_board').select('*').eq('is_active', true).order('full_name');
    if (locationId) q = q.eq('location_id', locationId);
    return (await must(q)) as DriverBoardRow[];
  }, [locationId]);
  useRealtime(['bookings', 'drivers'], () => { bookings.reload(); drivers.reload(); });

  const now = Date.now();
  const queue = useMemo(() => (bookings.data ?? []).filter((b) => b.status === 'pending' || b.status === 'confirmed')
    .sort((a, b) => dueAt(a) - dueAt(b)), [bookings.data]);
  const live = (bookings.data ?? []).filter((b) => LIVE_STATUSES.includes(b.status));
  const driverList = drivers.data ?? [];
  const byStatus = (s: DriverAvailability) => driverList.filter((d) => d.availability === s).length;

  const setAvail = async (d: DriverBoardRow, s: DriverAvailability) => {
    try { await api.staffSetAvailability(d.id, s); toast(`${d.full_name} set to ${s}`); drivers.reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  };

  return (
    <div>
      <PageHeader title="Live Dispatch" subtitle="Updates automatically as bookings and drivers change"
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={() => setNewOpen(true)}>Phone booking</Button>} />
      <QueryError error={bookings.error} onRetry={bookings.reload} /><QueryError error={drivers.error} onRetry={drivers.reload} />
      {bookings.loading && !bookings.data ? <Spinner /> : (
        <div className="grid gap-4 xl:grid-cols-3">
          <Card title={<>Dispatch queue <Badge tone="amber" className="ml-1">{queue.length}</Badge></>}>
            <ul className="max-h-[70vh] divide-y divide-gray-100 overflow-y-auto">
              {queue.length === 0 && <li className="p-6 text-center text-sm text-gray-500">No bookings waiting</li>}
              {queue.map((b) => {
                const due = dueAt(b); const urgent = due - now < 30 * 60000;
                return (
                  <li key={b.id}>
                    <button onClick={() => setOpen(b.id)} className={cx('block w-full px-4 py-3 text-left hover:bg-gray-50', urgent && 'border-l-4 border-amber-400')}>
                      <div className="flex items-center gap-2">
                        {b.booking_type === 'ride_now' ? <Zap className="h-4 w-4 text-amber-500" /> : <CalendarClock className="h-4 w-4 text-violet-600" />}
                        <span className="font-mono text-sm font-semibold">{b.reference}</span>
                        <StatusBadge status={b.status} />
                        <span className="ml-auto text-xs text-gray-500">{b.locations?.code}</span>
                      </div>
                      <p className="mt-1 text-sm">{b.pickup_location} → {b.destination}</p>
                      <p className="mt-0.5 text-xs text-gray-500">
                        {b.customer_name} · {b.passengers} pax · {b.booking_type === 'scheduled' ? `pickup ${pngDateTime(b.scheduled_at)}` : `waiting since ${pngTime(b.created_at)}`}
                        {b.confirmed_fare != null ? ` · ${kina(b.confirmed_fare)}` : ' · fare not confirmed'}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>

          <Card title={<>Live trips <Badge tone="teal" className="ml-1">{live.length}</Badge></>}>
            <ul className="max-h-[70vh] divide-y divide-gray-100 overflow-y-auto">
              {live.length === 0 && <li className="p-6 text-center text-sm text-gray-500">No active trips</li>}
              {live.map((b) => (
                <li key={b.id}>
                  <button onClick={() => setOpen(b.id)} className="block w-full px-4 py-3 text-left hover:bg-gray-50">
                    <div className="flex items-center gap-2"><span className="font-mono text-sm font-semibold">{b.reference}</span><StatusBadge status={b.status} /></div>
                    <p className="mt-1 text-sm">{b.pickup_location} → {b.destination}</p>
                    <p className="mt-0.5 text-xs text-gray-500"><Car className="mr-1 inline h-3 w-3" />{b.drivers?.full_name} · {b.vehicles?.registration_number} · assigned {pngTime(b.assigned_at)}</p>
                  </button>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="Drivers" actions={<span className="text-xs text-gray-500">{byStatus('available')} available · {byStatus('busy') + byStatus('on_trip')} busy · {byStatus('offline')} offline</span>}>
            <ul className="max-h-[70vh] divide-y divide-gray-100 overflow-y-auto">
              {driverList.length === 0 && <li className="p-6 text-center text-sm text-gray-500">No drivers</li>}
              {driverList.map((d) => (
                <li key={d.id} className="flex items-center gap-3 px-4 py-3">
                  <span className={cx('h-2.5 w-2.5 shrink-0 rounded-full', d.availability === 'available' ? 'bg-emerald-500' : d.availability === 'offline' ? 'bg-gray-300' : 'bg-amber-500')} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{d.full_name} <span className="text-xs text-gray-400">{locationCode(d.location_id)}</span></p>
                    <p className="truncate text-xs text-gray-500">{d.registration_number ? `${d.registration_number} · ${d.make} ${d.model}` : 'No vehicle'}</p>
                  </div>
                  {d.active_booking_id
                    ? <button onClick={() => setOpen(d.active_booking_id)} className="text-xs font-medium text-brand-600 underline">On job</button>
                    : (
                      <select aria-label={`Availability for ${d.full_name}`} value={d.availability} onChange={(e) => setAvail(d, e.target.value as DriverAvailability)}
                        className="rounded-md border-0 bg-gray-50 py-1 pl-2 pr-7 text-xs ring-1 ring-gray-200">
                        <option value="available">Available</option><option value="busy">Busy</option><option value="offline">Offline</option>
                      </select>
                    )}
                  <span className="sr-only"><AvailabilityBadge status={d.availability} /></span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
      <BookingDrawer bookingId={open} onClose={() => setOpen(null)} />
      <NewBookingModal open={newOpen} onClose={() => setNewOpen(false)} defaultLocation={locationId}
        onCreated={(id) => { setNewOpen(false); setOpen(id); bookings.reload(); }} />
    </div>
  );
}

function dueAt(b: BookingRow): number {
  return new Date(b.booking_type === 'scheduled' && b.scheduled_at ? b.scheduled_at : b.created_at).getTime();
}
