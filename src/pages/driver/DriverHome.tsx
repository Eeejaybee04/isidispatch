import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Car, Check, Hourglass, KeyRound, MapPin, Navigation, Phone, Power, Satellite, ShieldAlert, UserPlus, X } from 'lucide-react';
import { Alert, AvailabilityBadge, Button, Input, Modal, Spinner, StatusBadge, Textarea, cx, QueryError } from '@/components/ui';
import { currentPosition, useDriverGps } from '@/hooks/useDriverGps';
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
  const [pin, setPin] = useState('');
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);

  const data = useQuery(async () => {
    if (!driver) return null;
    const [me, vehicle, jobs, unpaid, summary] = await Promise.all([
      must(supabase.from('drivers').select('availability, location_id, verification_status, verification_note, locations(name)').eq('id', driver.id).single()),
      must(supabase.from('vehicle_assignments').select('vehicles(*)').eq('driver_id', driver.id).is('ended_at', null).maybeSingle()),
      must(supabase.from('bookings').select('*').eq('driver_id', driver.id).in('status', LIVE_STATUSES).order('assigned_at')),
      must(supabase.from('bookings').select('*').eq('driver_id', driver.id).eq('status', 'trip_completed').neq('payment_status', 'paid').order('completed_at', { ascending: false }).limit(10)),
      rpc<Record<string, number>>('driver_summary'),
    ]);
    return {
      availability: (me as unknown as { availability: DriverAvailability }).availability,
      verification: (me as unknown as { verification_status: string; verification_note: string | null }),
      locationName: (me as unknown as { locations: { name: string } }).locations?.name,
      vehicle: (vehicle as unknown as { vehicles: Vehicle } | null)?.vehicles ?? null,
      jobs: jobs as Booking[], unpaid: unpaid as Booking[], summary,
    };
  }, [driver?.id]);
  useRealtime(['bookings', 'payments', 'drivers'], data.reload, Boolean(driver));
  const working = Boolean(data.data && (data.data.availability !== 'offline' || data.data.jobs.length > 0));
  const gps = useDriverGps(working);
  // A request whose answer time ran out: refresh so it disappears
  const pending = data.data?.jobs.find((j) => j.status === 'assigned' && j.reservation_expires_at);
  useEffect(() => {
    if (pending?.reservation_expires_at && new Date(pending.reservation_expires_at).getTime() < now - 1500) data.reload();
  }, [now]); // eslint-disable-line react-hooks/exhaustive-deps

  // Waiting for the customer's online payment: check every few seconds
  const awaitingPay = data.data?.jobs.find((j) => j.status === 'accepted' && j.pay_before_dispatch && j.payment_status !== 'paid');
  useEffect(() => {
    if (!awaitingPay) return;
    const id = setInterval(() => { if (document.visibilityState === 'visible') data.reload(); }, 5000);
    return () => clearInterval(id);
  }, [awaitingPay?.id]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const setAvailability = (a: DriverAvailability) => act(`av-${a}`, async () => {
    if (a === 'available') {
      const p = await currentPosition();
      await rpc('set_driver_availability', { p_status: a, p_lat: p.coords.latitude, p_lng: p.coords.longitude, p_accuracy: Math.round(p.coords.accuracy) });
    } else await rpc('set_driver_availability', { p_status: a });
    refresh();
  }, a === 'available' ? 'You are online — customers near you can now choose you' : a === 'offline' ? 'You are offline' : 'You are on a break');
  const approved = d.verification?.verification_status === 'approved';
  const secondsLeft = (b: Booking) => (b.reservation_expires_at ? Math.max(0, Math.ceil((new Date(b.reservation_expires_at).getTime() - now) / 1000)) : null);
  const needsPin = job?.driver_selected_by_customer && !job.pickup_verified_at;
  const mmss = (until: string) => { const t = Math.max(0, Math.round((new Date(until).getTime() - now) / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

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
        {!approved && (
          <div className="mt-3 flex gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-900" data-testid="verification">
            <ShieldAlert className="h-5 w-5 shrink-0" />
            <p>{{ pending_verification: 'Your application is being checked. You can go online once IsiFleets approves you.',
                  suspended: 'Your account is suspended.', rejected: 'Your application was not approved.',
                  expired_documents: 'Your licence or a required document has expired. Send IsiFleets the new one.',
                  registration_incomplete: 'Your registration is not complete.' }[d.verification?.verification_status ?? ''] ?? 'You cannot take bookings yet.'}
              {d.verification?.verification_note && <span className="block text-xs">Note: {d.verification.verification_note}</span>}</p>
          </div>
        )}
        {!job && approved && (
          <div className="mt-3 space-y-2">
            {d.availability === 'offline' ? (
              <Button size="xl" block variant="success" icon={<Power className="h-5 w-5" />} loading={busy === 'av-available'} disabled={busy !== null || !d.vehicle}
                onClick={() => setAvailability('available')} data-testid="go-online">Go online</Button>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button disabled={busy !== null} onClick={() => setAvailability(d.availability === 'busy' ? 'available' : 'busy')}
                  className={cx('h-12 rounded-xl text-sm font-semibold ring-2', d.availability === 'busy' ? 'bg-amber-500 text-white ring-amber-500' : 'bg-white text-gray-700 ring-gray-200')}>
                  {d.availability === 'busy' ? 'End break' : 'Take a break'}</button>
                <button disabled={busy !== null} onClick={() => setAvailability('offline')} data-testid="go-offline"
                  className="h-12 rounded-xl bg-gray-800 text-sm font-semibold text-white ring-2 ring-gray-800">Go offline</button>
              </div>
            )}
          </div>
        )}
        {working && (
          <p className={cx('mt-2 flex items-center gap-1.5 text-xs', gps.status === 'on' ? 'text-emerald-700' : 'text-amber-800')} data-testid="gps-status">
            <Satellite className="h-3.5 w-3.5" />
            {gps.status === 'on' ? `Location shared${gps.accuracy ? ` (±${gps.accuracy} m)` : ''} — keep this screen open while working`
              : gps.status === 'denied' ? 'Location is blocked — customers cannot find you. Allow location in browser settings.'
              : gps.status === 'waiting' ? 'Getting your location…' : 'Location unavailable — customers cannot find you.'}
          </p>
        )}
      </section>

      {/* Current job */}
      {job ? (
        <section className={cx('rounded-2xl bg-white shadow-sm ring-2', job.status === 'assigned' ? 'ring-amber-400' : 'ring-brand-600')}>
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
            <span className="font-mono font-bold">{job.reference}</span><StatusBadge status={job.status} />
          </div>
          <div className="space-y-3 p-4">
            {job.status === 'assigned' && (
              <p className="flex items-center justify-between rounded-lg bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900" data-testid="request-banner">
                {job.driver_selected_by_customer ? 'A customer chose you — accept or decline' : 'New booking — please accept or decline'}
                {secondsLeft(job) != null && <span className="ml-2 rounded-full bg-amber-500 px-2 py-0.5 tabular-nums text-white">{secondsLeft(job)}s</span>}
              </p>
            )}
            <Stop icon={<span className="h-3 w-3 rounded-full bg-emerald-600" />} label="Pickup" text={job.pickup_location} sub={job.pickup_landmark ? `Landmark: ${job.pickup_landmark}` : undefined} />
            <Stop icon={<span className="h-3 w-3 rounded-sm bg-red-600" />} label="Destination" text={job.destination} />
            {job.booking_type === 'scheduled' && <p className="text-sm font-medium text-violet-700">Scheduled pickup: {pngDateTime(job.scheduled_at)}</p>}
            <div className="grid grid-cols-2 gap-2 text-sm">
              <Info k="Passenger" v={`${job.customer_name} (${job.passengers})`} />
              <Info k="Confirmed fare" v={<span className="text-lg font-bold">{kina(job.confirmed_fare)}
                {job.pay_before_dispatch && job.payment_status === 'paid' && <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800" data-testid="paid-online">Paid online</span>}</span>} />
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
            ) : job.status === 'accepted' && job.pay_before_dispatch && job.payment_status !== 'paid' ? (
              <div className="rounded-xl bg-amber-50 p-4 text-amber-900" data-testid="awaiting-payment">
                <p className="flex items-center gap-2 font-semibold"><Hourglass className="h-5 w-5" /> Waiting for the customer to pay</p>
                <p className="mt-1 text-sm">Don't drive yet. You will be told as soon as {kina(Number(job.confirmed_fare) - Number(job.amount_paid))} is paid
                  {job.payment_due_at && <> (time left <span className="font-semibold tabular-nums">{mmss(job.payment_due_at)}</span>)</>}.
                  If they don't pay in time the booking is cancelled and you are free again.</p>
              </div>
            ) : needsPin && ['driver_en_route', 'driver_arrived'].includes(job.status) ? (
              <div className="space-y-2 rounded-xl bg-gray-50 p-3" data-testid="pin-entry">
                {job.status === 'driver_en_route' && (
                  <Button size="lg" block variant="secondary" loading={busy === 'step'} onClick={() => act('step', () => api.updateStatus(job.id, 'driver_arrived'), 'Marked as arrived')}>I have arrived</Button>
                )}
                <p className="flex items-center gap-2 text-sm font-semibold"><KeyRound className="h-4 w-4" /> Ask the passenger for their 4-digit PIN</p>
                <div className="flex gap-2">
                  <Input big inputMode="numeric" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} aria-label="Pickup PIN" className="w-28 text-center font-mono text-xl tracking-widest" />
                  <Button size="xl" className="flex-1" variant="success" disabled={pin.length !== 4} loading={busy === 'pin'}
                    onClick={() => act('pin', async () => { await rpc('confirm_pickup', { p_booking: job.id, p_pin: pin }); setPin(''); }, 'PIN correct — trip started')}>Start trip</Button>
                </div>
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
          <p className="mt-1 text-sm text-gray-500">{d.availability === 'available' ? 'You are online — ride requests appear here automatically.' : 'Go online to receive ride requests.'}</p>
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
          <Button variant="danger" loading={busy === 'decline'} onClick={async () => { await act('decline', () => rpc('driver_respond', { p_booking: job!.id, p_accept: false, p_reason: declineReason || null }), job?.driver_selected_by_customer ? 'Request declined' : 'Booking returned to dispatch'); setDeclineOpen(false); setDeclineReason(''); }}>Decline</Button></>}>
        <p className="mb-2 text-sm text-gray-600">{job?.driver_selected_by_customer ? 'The customer will be asked to choose another driver.' : 'The booking goes back to dispatch for another driver.'} Reason (optional):</p>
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
