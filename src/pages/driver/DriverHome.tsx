import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Car, Check, MapPin, Navigation, Phone, UserPlus, X } from 'lucide-react';
import { Alert, AvailabilityBadge, Button, Modal, Spinner, StatusBadge, Textarea, cx, QueryError } from '@/components/ui';
import { PaymentForm } from '@/components/booking/PaymentForm';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { api, must } from '@/lib/adminApi';
import { rpc, supabase } from '@/lib/supabase';
import { LIVE_STATUSES } from '@/lib/constants';
import { displayPhone, kina, pngDateTime } from '@/lib/format';
import { navigateUrl } from '@/lib/maps';
import type { Booking, BookingStatus, DriverAvailability, Vehicle } from '@/lib/types';

const STEP: Partial<Record<BookingStatus, { next: BookingStatus; label: string }>> = {
  accepted: { next: 'driver_en_route', label: 'Start pickup' },
  driver_en_route: { next: 'driver_arrived', label: 'I have arrived' },
  driver_arrived: { next: 'passenger_picked_up', label: 'Passenger picked up' },
  passenger_picked_up: { next: 'trip_completed', label: 'Complete trip' },
};

/** Short beep + vibration so drivers notice new jobs even with the phone in a holder. */
function alertDriver() {
  try { navigator.vibrate?.([300, 150, 300]); } catch { /* ignore */ }
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx(); const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(ctx.destination); g.gain.value = 0.15;
    o.start(); o.stop(ctx.currentTime + 0.4);
  } catch { /* ignore */ }
}

export default function DriverHome() {
  const { driver, refresh } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [payFor, setPayFor] = useState<Booking | null>(null);
  const seenAssigned = useRef<Set<string>>(new Set());

  const data = useQuery(async () => {
    if (!driver) return null;
    const [me, vehicle, jobs, unpaid, summary] = await Promise.all([
      must(supabase.from('drivers').select('availability, location_id, locations(name)').eq('id', driver.id).single()),
      must(supabase.from('vehicle_assignments').select('vehicles(*)').eq('driver_id', driver.id).is('ended_at', null).maybeSingle()),
      must(supabase.from('bookings').select('*').eq('driver_id', driver.id).in('status', LIVE_STATUSES).order('assigned_at')),
      must(supabase.from('bookings').select('*').eq('driver_id', driver.id).eq('status', 'trip_completed').neq('payment_status', 'paid').order('completed_at', { ascending: false }).limit(10)),
      rpc<Record<string, number>>('driver_summary'),
    ]);
    return {
      availability: (me as unknown as { availability: DriverAvailability }).availability,
      locationName: (me as unknown as { locations: { name: string } }).locations?.name,
      vehicle: (vehicle as unknown as { vehicles: Vehicle } | null)?.vehicles ?? null,
      jobs: jobs as Booking[], unpaid: unpaid as Booking[], summary,
    };
  }, [driver?.id]);
  useRealtime(['bookings', 'payments', 'drivers'], data.reload, Boolean(driver));

  // Alert on newly assigned bookings
  useEffect(() => {
    for (const j of data.data?.jobs ?? []) {
      if (j.status === 'assigned' && !seenAssigned.current.has(j.id)) {
        if (seenAssigned.current.size > 0 || document.visibilityState === 'visible') alertDriver();
        seenAssigned.current.add(j.id);
      }
    }
  }, [data.data?.jobs]);

  if (!driver) return <Alert tone="amber">Your login is not linked to a driver record. Contact dispatch.</Alert>;
  if (data.error && !data.data) return <QueryError error={data.error} onRetry={data.reload} />;
  if (data.loading && !data.data) return <Spinner />;
  const d = data.data!;
  const job = d.jobs[0];
  const s = d.summary;

  const act = async (key: string, fn: () => Promise<unknown>, msg: string) => {
    setBusy(key);
    try { await fn(); toast(msg); await data.reload(); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(null); }
  };
  const setAvailability = (a: DriverAvailability) => act(`av-${a}`, async () => { await rpc('set_driver_availability', { p_status: a }); refresh(); }, `You are now ${a}`);

  return (
    <div className="space-y-4">
      {/* Driver + vehicle */}
      <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-200">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-lg font-bold">{driver.full_name}</p>
            <p className="text-sm text-gray-500"><MapPin className="mr-1 inline h-3.5 w-3.5" />{d.locationName}</p>
          </div>
          <AvailabilityBadge status={d.availability} />
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-xl bg-gray-50 p-3">
          <Car className="h-6 w-6 text-brand-600" />
          {d.vehicle ? <div><p className="font-mono text-base font-bold">{d.vehicle.registration_number}</p><p className="text-xs text-gray-500">{[d.vehicle.colour, d.vehicle.make, d.vehicle.model].filter(Boolean).join(' ')}</p></div>
            : <p className="text-sm text-amber-800">No vehicle assigned — contact dispatch.</p>}
        </div>
        {!job && (
          <div className="mt-3 grid grid-cols-3 gap-2">
            {(['available', 'busy', 'offline'] as DriverAvailability[]).map((a) => (
              <button key={a} disabled={busy !== null} onClick={() => setAvailability(a)}
                className={cx('h-12 rounded-xl text-sm font-semibold capitalize ring-2 transition',
                  d.availability === a ? (a === 'available' ? 'bg-emerald-600 text-white ring-emerald-600' : a === 'busy' ? 'bg-amber-500 text-white ring-amber-500' : 'bg-gray-700 text-white ring-gray-700') : 'bg-white text-gray-700 ring-gray-200')}>
                {a}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Current job */}
      {job ? (
        <section className={cx('rounded-2xl bg-white shadow-sm ring-2', job.status === 'assigned' ? 'ring-amber-400' : 'ring-brand-600')}>
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
            <span className="font-mono font-bold">{job.reference}</span><StatusBadge status={job.status} />
          </div>
          <div className="space-y-3 p-4">
            {job.status === 'assigned' && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">New booking — please accept or decline</p>}
            <Stop icon={<span className="h-3 w-3 rounded-full bg-emerald-600" />} label="Pickup" text={job.pickup_location} sub={job.pickup_landmark ? `Landmark: ${job.pickup_landmark}` : undefined} />
            <Stop icon={<span className="h-3 w-3 rounded-sm bg-red-600" />} label="Destination" text={job.destination} />
            {job.booking_type === 'scheduled' && <p className="text-sm font-medium text-violet-700">Scheduled pickup: {pngDateTime(job.scheduled_at)}</p>}
            <div className="grid grid-cols-2 gap-2 text-sm">
              <Info k="Passenger" v={`${job.customer_name} (${job.passengers})`} />
              <Info k="Confirmed fare" v={<span className="text-lg font-bold">{kina(job.confirmed_fare)}</span>} />
              {job.distance_km != null && <Info k="Trip distance" v={`${Number(job.distance_km).toFixed(1)} km`} />}
            </div>
            {job.instructions && <p className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900"><strong>Instructions:</strong> {job.instructions}</p>}
            <div className="flex flex-wrap gap-2">
              {job.customer_phone && job.status !== 'assigned' && <a href={`tel:+${job.customer_phone}`} className="inline-flex h-11 items-center gap-2 rounded-lg bg-gray-100 px-4 text-sm font-semibold"><Phone className="h-4 w-4" /> {displayPhone(job.customer_phone)}</a>}
              {job.pickup_lat && <a href={navigateUrl(job.pickup_lat, job.pickup_lng!)} target="_blank" rel="noreferrer" className="inline-flex h-11 items-center gap-2 rounded-lg bg-gray-100 px-4 text-sm font-semibold"><Navigation className="h-4 w-4" /> Navigate to pickup</a>}
              {job.destination_lat && ['passenger_picked_up', 'driver_arrived'].includes(job.status) && <a href={navigateUrl(job.destination_lat, job.destination_lng!)} target="_blank" rel="noreferrer" className="inline-flex h-11 items-center gap-2 rounded-lg bg-brand-50 px-4 text-sm font-semibold text-brand-800"><Navigation className="h-4 w-4" /> Navigate to destination</a>}
            </div>

            {job.status === 'assigned' ? (
              <div className="grid grid-cols-2 gap-3 pt-1">
                <Button size="xl" variant="secondary" icon={<X className="h-5 w-5" />} disabled={busy !== null} onClick={() => setDeclineOpen(true)}>Decline</Button>
                <Button size="xl" variant="success" icon={<Check className="h-5 w-5" />} loading={busy === 'accept'} onClick={() => act('accept', () => rpc('driver_respond', { p_booking: job.id, p_accept: true }), 'Booking accepted')}>Accept</Button>
              </div>
            ) : STEP[job.status] && (
              <Button size="xl" block variant={job.status === 'passenger_picked_up' ? 'primary' : 'success'} loading={busy === 'step'}
                onClick={() => act('step', () => api.updateStatus(job.id, STEP[job.status]!.next), STEP[job.status]!.label)}>
                {STEP[job.status]!.label}
              </Button>
            )}
            {job.status === 'passenger_picked_up' && Number(job.amount_paid) < Number(job.confirmed_fare) && (
              <Button size="lg" block variant="secondary" onClick={() => setPayFor(job)}>Record payment now</Button>
            )}
          </div>
        </section>
      ) : (
        <section className="rounded-2xl border-2 border-dashed border-gray-300 p-6 text-center">
          <p className="font-semibold">No active booking</p>
          <p className="mt-1 text-sm text-gray-500">{d.availability === 'available' ? 'Stay available — new bookings appear here automatically.' : 'Set yourself Available to receive bookings.'}</p>
          <Link to="/driver/walk-in" className="mt-4 inline-flex h-12 items-center gap-2 rounded-xl bg-brand-800 px-5 font-semibold text-white"><UserPlus className="h-5 w-5" /> Register walk-in passenger</Link>
        </section>
      )}

      {/* Completed but unpaid */}
      {d.unpaid.length > 0 && (
        <section className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-amber-300">
          <p className="mb-2 text-sm font-semibold text-amber-900">Payment still to record</p>
          <ul className="divide-y divide-gray-100">
            {d.unpaid.map((b) => (
              <li key={b.id} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0"><p className="font-mono text-sm font-semibold">{b.reference}</p><p className="truncate text-xs text-gray-500">{b.destination} · {b.payment_status.replace('_', ' ')}</p></div>
                {b.payment_status === 'awaiting_verification' ? <span className="text-xs text-amber-700">Awaiting admin</span>
                  : <Button size="md" onClick={() => setPayFor(b)}>Pay {kina(Number(b.confirmed_fare) - Number(b.amount_paid))}</Button>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Today */}
      <section className="grid grid-cols-2 gap-3">
        <Tile k="Today's bookings" v={s.bookings} /><Tile k="Completed trips" v={s.completed} />
        <Tile k="Today's gross sales" v={kina(s.gross_sales)} /><Tile k="Cash collected" v={kina(s.cash_collected)} />
        <Tile k="Direct company payments" v={kina(s.direct_payments)} /><Tile k="Cash to hand in" v={kina(s.cash_not_remitted)} warn={Number(s.cash_not_remitted) > 0} />
      </section>

      <Modal open={declineOpen} onClose={() => setDeclineOpen(false)} title="Decline booking?"
        footer={<><Button variant="secondary" onClick={() => setDeclineOpen(false)}>Back</Button>
          <Button variant="danger" loading={busy === 'decline'} onClick={async () => { await act('decline', () => rpc('driver_respond', { p_booking: job!.id, p_accept: false, p_reason: declineReason || null }), 'Booking returned to dispatch'); setDeclineOpen(false); setDeclineReason(''); }}>Decline</Button></>}>
        <p className="mb-2 text-sm text-gray-600">The booking goes back to dispatch for another driver. Reason (optional):</p>
        <Textarea value={declineReason} onChange={(e) => setDeclineReason(e.target.value)} placeholder="e.g. flat tyre, too far" />
      </Modal>
      <Modal open={Boolean(payFor)} onClose={() => setPayFor(null)} title={`Payment · ${payFor?.reference ?? ''}`}>
        {payFor && <PaymentForm big bookingId={payFor.id} defaultMethod={payFor.intended_payment_method}
          outstanding={Math.max(Number(payFor.confirmed_fare) - Number(payFor.amount_paid), 0)} onDone={() => { setPayFor(null); data.reload(); }} />}
      </Modal>
    </div>
  );
}

const Stop = ({ icon, label, text, sub }: { icon: React.ReactNode; label: string; text: string; sub?: string }) => (
  <div className="flex gap-3"><span className="mt-1.5 flex w-3 justify-center">{icon}</span>
    <div><p className="text-xs uppercase tracking-wide text-gray-500">{label}</p><p className="text-base font-semibold">{text}</p>{sub && <p className="text-sm text-gray-600">{sub}</p>}</div></div>
);
const Info = ({ k, v }: { k: string; v: React.ReactNode }) => <div className="rounded-lg bg-gray-50 p-2"><p className="text-xs text-gray-500">{k}</p><p className="font-medium">{v}</p></div>;
const Tile = ({ k, v, warn }: { k: string; v: React.ReactNode; warn?: boolean }) => (
  <div className={cx('rounded-xl bg-white p-3 shadow-sm ring-1', warn ? 'ring-amber-300' : 'ring-gray-200')}>
    <p className="text-xs text-gray-500">{k}</p><p className="mt-1 text-xl font-bold tabular-nums">{v}</p></div>
);
