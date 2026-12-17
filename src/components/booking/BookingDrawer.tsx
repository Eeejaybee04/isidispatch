import { useState, type ReactNode } from 'react';
import { CalendarClock, Car, CircleDollarSign, Copy, MessageCircle, UserCheck, XCircle, ArrowRight, Undo2 } from 'lucide-react';
import { Alert, Badge, Button, Drawer, Field, Input, Modal, PaymentBadge, Select, Spinner, StatusBadge, Textarea, cx } from '../ui';
import { useToast } from '../ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { api, BOOKING_SELECT, must, proofUrl, type BookingRow } from '@/lib/adminApi';
import { rpc, supabase } from '@/lib/supabase';
import { FareQuoteCard } from '../FareQuoteCard';
import { BOOKING_STATUS, PAYMENT_METHODS, SOURCES, VEHICLE_CATEGORIES } from '@/lib/constants';
import { displayPhone, isoToPngLocalInput, kina, pngDateTime, pngLocalInputToIso, waLink } from '@/lib/format';
import { siteUrl } from '@/lib/publicApi';
import type { BookingStatus, DriverBoardRow, FareBreakdown, HistoryRow, Payment, PaymentMethod } from '@/lib/types';
import { PaymentForm } from './PaymentForm';

const NEXT: Partial<Record<BookingStatus, BookingStatus>> = {
  accepted: 'driver_en_route', driver_en_route: 'driver_arrived', driver_arrived: 'passenger_picked_up', passenger_picked_up: 'trip_completed',
};

type Panel = null | 'fare' | 'assign' | 'cancel' | 'reschedule' | 'payment' | 'refund' | 'unassign' | 'waive';

export function BookingDrawer({ bookingId, onClose }: { bookingId: string | null; onClose: () => void }) {
  const toast = useToast();
  const { isSuperAdmin } = useAuth();
  const [panel, setPanel] = useState<Panel>(null);
  const q = useQuery(async () => {
    if (!bookingId) return null;
    const [b, h, p] = await Promise.all([
      must(supabase.from('bookings').select(BOOKING_SELECT).eq('id', bookingId).single()),
      must(supabase.from('booking_status_history').select('*').eq('booking_id', bookingId).order('created_at')),
      must(supabase.from('payments').select('*').eq('booking_id', bookingId).order('recorded_at')),
    ]);
    return { b: b as unknown as BookingRow, h: h as HistoryRow[], p: p as Payment[] };
  }, [bookingId]);
  useRealtime(['bookings', 'payments'], q.reload, Boolean(bookingId));

  const run = async (fn: () => Promise<unknown>, msg: string) => {
    try { await fn(); toast(msg); setPanel(null); q.reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };

  const b = q.data?.b;
  const fare = b?.confirmed_fare ?? null;
  const outstanding = fare != null && b ? Math.max(fare - Number(b.amount_paid), 0) : 0;
  const trackUrl = b ? `${siteUrl()}/track/${b.tracking_token}` : '';
  const customerMsg = b ? `Hello ${b.customer_name}, your IsiFleets booking ${b.reference} is ${BOOKING_STATUS[b.status].label.toLowerCase()}.` +
    `${fare != null ? ` Fare: ${kina(fare)}.` : ''}${b.vehicles ? ` Vehicle: ${b.vehicles.registration_number} (${[b.vehicles.colour, b.vehicles.make, b.vehicles.model].filter(Boolean).join(' ')}).` : ''}` +
    `${b.drivers ? ` Driver: ${b.drivers.full_name}.` : ''}${b.estimated_pickup_at ? ` Pickup about ${pngDateTime(b.estimated_pickup_at)}.` : ''} Track: ${trackUrl}` : '';

  return (
    <Drawer open={Boolean(bookingId)} onClose={onClose}
      title={b ? <span className="flex items-center gap-2"><span className="font-mono">{b.reference}</span><StatusBadge status={b.status} /></span> : 'Booking'}>
      {q.loading && !b && <Spinner />}
      {q.error && <Alert>{q.error}</Alert>}
      {b && (
        <div className="space-y-4">
          {/* Actions */}
          <div className="flex flex-wrap gap-2">
            {['pending', 'confirmed', 'assigned'].includes(b.status) && <Button size="sm" variant="secondary" icon={<CircleDollarSign className="h-4 w-4" />} onClick={() => setPanel('fare')}>{fare == null ? 'Confirm fare' : 'Change fare / ETA'}</Button>}
            {['pending', 'confirmed'].includes(b.status) && <Button size="sm" icon={<UserCheck className="h-4 w-4" />} onClick={() => setPanel('assign')}>Assign driver</Button>}
            {['assigned', 'accepted', 'driver_en_route', 'driver_arrived'].includes(b.status) && <Button size="sm" variant="secondary" icon={<Undo2 className="h-4 w-4" />} onClick={() => setPanel('unassign')}>Unassign</Button>}
            {NEXT[b.status] && <Button size="sm" variant="success" icon={<ArrowRight className="h-4 w-4" />} onClick={() => run(() => api.updateStatus(b.id, NEXT[b.status]!, 'Updated by dispatch'), 'Status updated')}>Mark {BOOKING_STATUS[NEXT[b.status]!].label}</Button>}
            {['pending', 'confirmed'].includes(b.status) && <Button size="sm" variant="secondary" icon={<CalendarClock className="h-4 w-4" />} onClick={() => setPanel('reschedule')}>Reschedule</Button>}
            {b.status !== 'cancelled' && fare != null && outstanding > 0 && <Button size="sm" variant="secondary" icon={<CircleDollarSign className="h-4 w-4" />} onClick={() => setPanel('payment')}>Record payment</Button>}
            {isSuperAdmin && Number(b.amount_paid) > 0 && <Button size="sm" variant="secondary" onClick={() => setPanel('refund')}>Refund</Button>}
            {!['trip_completed', 'cancelled'].includes(b.status) && <Button size="sm" variant="danger" icon={<XCircle className="h-4 w-4" />} onClick={() => setPanel('cancel')}>Cancel</Button>}
          </div>

          <Section title="Trip">
            <Row k="Location">{b.locations?.name}</Row>
            <Row k="Pickup">{b.pickup_location}{b.pickup_landmark && <Sub>Landmark: {b.pickup_landmark}</Sub>}
              {b.pickup_lat && <Sub><a className="text-brand-600 underline" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${b.pickup_lat},${b.pickup_lng}`}>Open location pin</a></Sub>}</Row>
            <Row k="Destination">{b.destination}
              {b.destination_lat && <Sub><a className="text-brand-600 underline" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${b.destination_lat},${b.destination_lng}`}>Open destination pin</a></Sub>}</Row>
            {b.distance_km != null && <Row k="Distance">{Number(b.distance_km).toFixed(1)} km{b.fare_breakdown?.out_of_town ? ' · out of town' : ''}</Row>}
            <Row k="When">{b.booking_type === 'scheduled' ? <Badge tone="violet">Scheduled · {pngDateTime(b.scheduled_at)}</Badge> : 'Ride now'}</Row>
            <Row k="Passengers">{b.passengers}{b.vehicle_category && ` · prefers ${VEHICLE_CATEGORIES[b.vehicle_category]}`}</Row>
            {b.instructions && <Row k="Instructions"><span className="whitespace-pre-wrap">{b.instructions}</span></Row>}
            <Row k="Source">{SOURCES[b.source]}</Row>
            <Row k="Booked">{pngDateTime(b.created_at)}</Row>
            {b.cancel_reason && <Row k="Cancel reason">{b.cancel_reason}</Row>}
          </Section>

          <Section title="Customer">
            <Row k="Name">{b.customer_name}</Row>
            <Row k="Phone">{b.customer_phone ? <a className="text-brand-600 underline" href={`tel:+${b.customer_phone}`}>{displayPhone(b.customer_phone)}</a> : '—'}</Row>
            <div className="flex flex-wrap gap-2 px-4 pb-3">
              {b.customer_phone && <a href={waLink(b.customer_phone, customerMsg)} target="_blank" rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#1f9d55] px-3 text-sm font-semibold text-white"><MessageCircle className="h-4 w-4" /> Send WhatsApp confirmation</a>}
              <Button size="sm" variant="secondary" icon={<Copy className="h-4 w-4" />} onClick={() => { navigator.clipboard?.writeText(trackUrl); toast('Tracking link copied'); }}>Copy tracking link</Button>
            </div>
          </Section>

          <Section title="Dispatch">
            <Row k="Driver">{b.drivers?.full_name ?? '—'}</Row>
            <Row k="Vehicle">{b.vehicles ? <><span className="font-mono">{b.vehicles.registration_number}</span><Sub>{[b.vehicles.colour, b.vehicles.make, b.vehicles.model].filter(Boolean).join(' ')}</Sub></> : '—'}</Row>
            <Row k="Est. pickup">{pngDateTime(b.estimated_pickup_at)}</Row>
          </Section>

          <Section title="Fare & payment">
            <Row k="Estimated">{kina(b.estimated_fare)}</Row>
            <Row k="Confirmed">{fare != null ? <strong>{kina(fare)}</strong> : <Badge tone="amber">Not confirmed</Badge>}</Row>
            {b.fare_breakdown && <Row k="Fare basis"><FareBasis f={b.fare_breakdown} /></Row>}
            <Row k="Paid (verified)">{kina(b.amount_paid)} <PaymentBadge status={b.payment_status} /></Row>
            {b.pay_before_dispatch && b.payment_status !== 'paid' && !['trip_completed', 'cancelled', 'declined', 'expired'].includes(b.status) && (
              <Row k="Online payment">
                <span className="text-sm text-amber-800">Driver waits until the customer pays online{b.payment_due_at && <> (due {pngDateTime(b.payment_due_at)})</>}.</span>
                <Button size="sm" variant="secondary" className="ml-2" onClick={() => setPanel('waive')} data-testid="waive-prepayment">Go ahead without it</Button>
              </Row>
            )}
            {q.data!.p.length > 0 && (
              <ul className="divide-y divide-gray-100 border-t border-gray-100">
                {q.data!.p.map((p) => <PaymentLine key={p.id} p={p} />)}
              </ul>
            )}
          </Section>

          <Section title="History">
            <ol className="space-y-2 px-4 py-3">
              {q.data!.h.map((h) => (
                <li key={h.id} className="flex gap-3 text-sm">
                  <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand-600" />
                  <div>
                    <p className="font-medium text-ink">{historyLabel(h)}</p>
                    <p className="text-xs text-gray-500">{pngDateTime(h.created_at)} · {h.actor_role.replace('_', ' ')}{h.note ? ` · ${h.note}` : ''}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Section>

          {/* Action panels */}
          <FarePanel open={panel === 'fare'} onClose={() => setPanel(null)} fare={fare ?? b.estimated_fare} eta={b.estimated_pickup_at} locationId={b.location_id} category={b.vehicle_category} serviceClassId={b.service_class_id ?? null}
            onSave={(f, eta) => run(() => api.confirmBooking(b.id, f, eta), 'Fare confirmed')} />
          <AssignPanel open={panel === 'assign'} onClose={() => setPanel(null)} booking={b}
            onAssign={(driver, vehicle, f, eta) => run(() => api.assignBooking(b.id, driver, vehicle, f, eta), 'Driver assigned — driver notified')} />
          <ReasonPanel open={panel === 'cancel'} onClose={() => setPanel(null)} title={`Cancel ${b.reference}`} label="Cancellation reason" danger
            onSave={(r) => run(() => api.cancelBooking(b.id, r), 'Booking cancelled')} />
          <ReasonPanel open={panel === 'unassign'} onClose={() => setPanel(null)} title="Return booking to the queue" label="Reason"
            onSave={(r) => run(() => api.unassignBooking(b.id, r), 'Booking returned to dispatch queue')} />
          <ReschedulePanel open={panel === 'reschedule'} onClose={() => setPanel(null)} current={b.scheduled_at}
            onSave={(at) => run(() => api.reschedule(b.id, at), 'Booking rescheduled')} />
          <Modal open={panel === 'payment'} onClose={() => setPanel(null)} title={`Record payment · ${b.reference}`}>
            <PaymentForm bookingId={b.id} outstanding={outstanding} defaultMethod={b.intended_payment_method} onDone={() => { setPanel(null); q.reload(); }} />
          </Modal>
          <WaivePanel open={panel === 'waive'} onClose={() => setPanel(null)}
            onSave={(r) => run(() => rpc('waive_prepayment', { p_booking: b.id, p_reason: r }), 'Driver can start the pickup')} />
          <RefundPanel open={panel === 'refund'} onClose={() => setPanel(null)} max={Number(b.amount_paid)}
            onSave={(amt, m, r) => run(() => api.recordRefund(b.id, amt, m, r), 'Refund recorded')} />
        </div>
      )}
    </Drawer>
  );
}

function FareBasis({ f }: { f: FareBreakdown }) {
  return (
    <div className="text-xs text-gray-600">
      <p>{f.distance_source === 'google' ? 'Map distance' : 'Estimated distance'} {Number(f.trip_km).toFixed(1)} km · {f.fuel.type} K{Number(f.fuel.price_per_litre).toFixed(2)}/L</p>
      {f.lines.filter((l) => Number(l.amount) > 0).map((l) => <p key={l.key}>{l.label}: {kina(l.amount)}</p>)}
      {f.capped && <p className="font-medium text-amber-700">Capped at ICCC maximum {kina(f.regulated_cap)}</p>}
    </div>
  );
}

function historyLabel(h: HistoryRow): string {
  switch (h.event) {
    case 'created': return 'Booking created';
    case 'fare_confirmed': return 'Fare confirmed';
    case 'assigned': return 'Driver assigned';
    case 'accepted': return 'Driver accepted';
    case 'declined': return 'Driver declined — returned to queue';
    case 'unassigned': return 'Unassigned — returned to queue';
    case 'cancelled': return 'Cancelled';
    case 'rescheduled': return 'Rescheduled';
    case 'payment': return 'Payment';
    default: return h.to_status ? BOOKING_STATUS[h.to_status].label : h.event;
  }
}

function PaymentLine({ p }: { p: Payment }) {
  const tone = p.status === 'verified' ? 'green' : p.status === 'rejected' ? 'red' : 'amber';
  return (
    <li className="flex items-start justify-between gap-2 px-4 py-2 text-sm">
      <div>
        <p className="font-medium">{p.kind === 'refund' ? 'Refund ' : ''}{kina(p.amount)} · {PAYMENT_METHODS[p.method]}
          {p.collection === 'driver_cash' && <span className="text-xs text-gray-500"> (cash held by driver{p.cash_remitted_at ? ', remitted' : ''})</span>}</p>
        <p className="text-xs text-gray-500">{pngDateTime(p.recorded_at)}{p.reference_number && ` · Ref ${p.reference_number}`}{p.rejection_reason && ` · ${p.rejection_reason}`}</p>
        {p.gateway_provider && <p className={cx('text-xs font-semibold', p.is_sandbox ? 'text-amber-700' : 'text-blue-700')}>{p.is_sandbox ? 'TEST payment — no money was taken' : `Paid online (${p.gateway_provider.toUpperCase()} ${p.gateway_reference ?? ''})`}</p>}
        {p.proof_path && <button className="text-xs text-brand-600 underline" onClick={async () => { const u = await proofUrl(p.proof_path!); if (u) window.open(u, '_blank'); }}>View proof</button>}
      </div>
      <Badge tone={tone}>{p.status.replace('_', ' ')}</Badge>
    </li>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="overflow-hidden rounded-xl bg-white ring-1 ring-gray-200">
    <h3 className="border-b border-gray-100 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{title}</h3>
    <dl className="divide-y divide-gray-50">{children}</dl>
  </section>
);
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="flex gap-3 px-4 py-2 text-sm"><dt className="w-28 shrink-0 text-gray-500">{k}</dt><dd className="min-w-0 flex-1 text-ink">{children}</dd></div>
);
const Sub = ({ children }: { children: ReactNode }) => <span className="block text-xs text-gray-500">{children}</span>;

function FarePanel({ open, onClose, fare, eta, onSave, locationId, category, serviceClassId }: {
  open: boolean; onClose: () => void; fare: number | null; eta: string | null; onSave: (f: number, eta: string | null) => void;
  locationId: string; category: string | null; serviceClassId: string | null;
}) {
  const [f, setF] = useState(fare != null ? String(fare) : '');
  const [e, setE] = useState(isoToPngLocalInput(eta));
  const classes = useQuery(async () => open ? (await must(supabase.from('service_classes').select('id, code, name, is_active').order('sort_order'))) as { id: string; code: string; name: string; is_active: boolean }[] : [], [open]);
  // A booking made before service classes existed is priced as the class matching its body type.
  const bodyClass = category === 'van' || category === 'minibus' ? 'xl' : 'comfort';
  const [calc, setCalc] = useState({ km: '', pickupKm: '', returnKm: '', out: false, cls: serviceClassId ?? '' });
  const cls = calc.cls || classes.data?.find((c) => c.code === bodyClass)?.id || classes.data?.[0]?.id || '';
  const [result, setResult] = useState<FareBreakdown | null>(null);
  const [calcError, setCalcError] = useState<string | null>(null);
  async function calculate() {
    setCalcError(null);
    try {
      setResult(await rpc<FareBreakdown>('simulate_fare_v2', { p: { location_id: locationId, service_class_id: cls,
        trip_km: Number(calc.km), pickup_km: calc.pickupKm === '' ? null : Number(calc.pickupKm),
        return_km: Number(calc.returnKm || 0), out_of_town: calc.out } }));
    } catch (x) { setResult(null); setCalcError((x as Error).message); }
  }
  return (
    <Modal open={open} onClose={onClose} title="Confirm fare"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button disabled={f === '' || Number(f) < 0} onClick={() => onSave(Number(f), pngLocalInputToIso(e))}>Confirm fare</Button></>}>
      <div className="space-y-3">
        <div className="rounded-xl bg-gray-50 p-3 ring-1 ring-gray-200">
          <p className="text-sm font-semibold">Calculate by distance</p>
          <p className="mb-2 text-xs text-gray-500">Uses this month’s fuel price and your pricing settings, capped at the ICCC maximum. Check the km in Google Maps.</p>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Trip distance (km)"><Input type="number" min="0" step="0.1" value={calc.km} onChange={(x) => setCalc({ ...calc, km: x.target.value })} /></Field>
            <Field label="Service class"><Select value={cls} onChange={(x) => setCalc({ ...calc, cls: x.target.value })}>
              {(classes.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.is_active ? '' : ' (off)'}</option>)}</Select></Field>
            <Field label="Driver → pickup (km)" hint="Empty = standard pickup allowance"><Input type="number" min="0" step="0.1" value={calc.pickupKm} onChange={(x) => setCalc({ ...calc, pickupKm: x.target.value })} /></Field>
            <Field label="Destination → depot (km)"><Input type="number" min="0" step="0.1" value={calc.returnKm} onChange={(x) => setCalc({ ...calc, returnKm: x.target.value })} /></Field>
          </div>
          <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={calc.out} onChange={(x) => setCalc({ ...calc, out: x.target.checked })} /> Destination is out of town (charge return to depot)</label>
          <Button size="sm" variant="secondary" className="mt-2" disabled={!calc.km || !cls} onClick={calculate}>Calculate</Button>
          {calcError && <Alert className="mt-2">{calcError}</Alert>}
          {result && (
            <div className="mt-2 space-y-2">
              <FareQuoteCard quote={result} compact />
              <Button size="sm" variant="success" onClick={() => setF(String(result.total))}>Use {kina(result.total)}</Button>
            </div>
          )}
        </div>
        <Field label="Confirmed fare (K)" required hint="Fixed fares from Fixed Fares, the calculator above, or a custom quote."><Input type="number" min="0" step="0.50" value={f} onChange={(x) => setF(x.target.value)} /></Field>
        <Field label="Estimated pickup time (PNG)"><Input type="datetime-local" value={e} onChange={(x) => setE(x.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function AssignPanel({ open, onClose, booking, onAssign }: {
  open: boolean; onClose: () => void; booking: BookingRow; onAssign: (driver: string, vehicle: string | null, fare: number | null, eta: string | null) => void;
}) {
  const drivers = useQuery(async () => open
    ? (await must(supabase.from('driver_board').select('*').eq('location_id', booking.location_id).eq('is_active', true).order('full_name'))) as DriverBoardRow[]
    : [], [open, booking.location_id]);
  const [driverId, setDriverId] = useState('');
  const [fare, setFare] = useState(booking.confirmed_fare != null ? String(booking.confirmed_fare) : booking.estimated_fare != null ? String(booking.estimated_fare) : '');
  const [eta, setEta] = useState(isoToPngLocalInput(booking.estimated_pickup_at));
  const list = drivers.data ?? [];
  const eligible = (d: DriverBoardRow) => d.availability === 'available' && d.vehicle_id && d.vehicle_status === 'available' && !d.active_booking_id
    && (d.seating_capacity ?? 0) >= booking.passengers;
  return (
    <Modal open={open} onClose={onClose} wide title={`Assign driver · ${booking.reference}`}
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button>
        <Button disabled={!driverId || fare === ''} onClick={() => onAssign(driverId, null, Number(fare), pngLocalInputToIso(eta))}>Assign &amp; notify driver</Button></>}>
      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <Field label="Confirmed fare (K)" required><Input type="number" min="0" step="0.50" value={fare} onChange={(e) => setFare(e.target.value)} /></Field>
        <Field label="Estimated pickup (PNG)"><Input type="datetime-local" value={eta} onChange={(e) => setEta(e.target.value)} /></Field>
      </div>
      <p className="mb-2 text-sm font-medium">Drivers in {booking.locations?.name}</p>
      {drivers.loading ? <Spinner /> : (
        <ul className="divide-y divide-gray-100 rounded-xl ring-1 ring-gray-200">
          {list.length === 0 && <li className="p-4 text-sm text-gray-500">No drivers registered in this location.</li>}
          {list.map((d) => {
            const ok = eligible(d);
            return (
              <li key={d.id}>
                <label className={cx('flex cursor-pointer items-center gap-3 px-4 py-3', !ok && 'cursor-not-allowed opacity-50', driverId === d.id && 'bg-brand-50')}>
                  <input type="radio" name="driver" disabled={!ok} checked={driverId === d.id} onChange={() => setDriverId(d.id)} className="h-4 w-4 accent-brand-600" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{d.full_name}</p>
                    <p className="text-xs text-gray-500"><Car className="mr-1 inline h-3 w-3" />{d.registration_number ? `${d.registration_number} · ${d.make} ${d.model} · ${d.seating_capacity} seats` : 'No vehicle assigned'}</p>
                  </div>
                  <Badge tone={d.availability === 'available' ? 'green' : d.availability === 'offline' ? 'gray' : 'amber'}>{d.active_booking_id ? 'On a job' : d.availability}</Badge>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-2 text-xs text-gray-500">Only available drivers with an available vehicle, enough seats and no active job can be selected. The server re-checks this to prevent double assignment.</p>
    </Modal>
  );
}

function ReasonPanel({ open, onClose, title, label, onSave, danger }: { open: boolean; onClose: () => void; title: string; label: string; onSave: (r: string) => void; danger?: boolean }) {
  const [r, setR] = useState('');
  return (
    <Modal open={open} onClose={onClose} title={title}
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button variant={danger ? 'danger' : 'primary'} disabled={!r.trim()} onClick={() => onSave(r.trim())}>Confirm</Button></>}>
      <Field label={label} required><Textarea value={r} onChange={(e) => setR(e.target.value)} /></Field>
    </Modal>
  );
}

function ReschedulePanel({ open, onClose, current, onSave }: { open: boolean; onClose: () => void; current: string | null; onSave: (at: string) => void }) {
  const [v, setV] = useState(isoToPngLocalInput(current));
  return (
    <Modal open={open} onClose={onClose} title="Reschedule pickup"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button disabled={!v} onClick={() => onSave(pngLocalInputToIso(v)!)}>Save</Button></>}>
      <Field label="New pickup time (PNG)" required><Input type="datetime-local" value={v} onChange={(e) => setV(e.target.value)} /></Field>
    </Modal>
  );
}

function RefundPanel({ open, onClose, max, onSave }: { open: boolean; onClose: () => void; max: number; onSave: (a: number, m: PaymentMethod, r: string) => void }) {
  const [a, setA] = useState(''); const [m, setM] = useState<PaymentMethod>('cash'); const [r, setR] = useState('');
  return (
    <Modal open={open} onClose={onClose} title="Record refund"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button variant="danger" disabled={!a || !r.trim() || Number(a) > max} onClick={() => onSave(Number(a), m, r.trim())}>Record refund</Button></>}>
      <div className="space-y-3">
        <Field label={`Amount (max ${kina(max)})`} required><Input type="number" min="0.01" step="0.01" value={a} onChange={(e) => setA(e.target.value)} /></Field>
        <Field label="Refund method"><Select value={m} onChange={(e) => setM(e.target.value as PaymentMethod)}>{Object.entries(PAYMENT_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <Field label="Reason" required><Textarea value={r} onChange={(e) => setR(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}


function WaivePanel({ open, onClose, onSave }: { open: boolean; onClose: () => void; onSave: (r: string) => void }) {
  const [r, setR] = useState('');
  return (
    <Modal open={open} onClose={onClose} title="Go ahead without online payment?"
      footer={<><Button variant="secondary" onClick={onClose}>Back</Button><Button disabled={!r.trim()} onClick={() => { onSave(r.trim()); setR(''); }}>Let the driver go</Button></>}>
      <p className="mb-3 text-sm text-gray-600">The driver is told to start the pickup. Record how the customer will pay instead.</p>
      <Field label="Reason"><Textarea value={r} onChange={(e) => setR(e.target.value)} maxLength={300} placeholder="e.g. Customer will pay cash / company account" /></Field>
    </Modal>
  );
}
