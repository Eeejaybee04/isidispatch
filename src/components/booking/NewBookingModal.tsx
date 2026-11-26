import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { Alert, Button, Field, Input, Modal, Select, Textarea } from '../ui';
import { useToast } from '../ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { api, must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { SOURCES, VEHICLE_CATEGORIES } from '@/lib/constants';
import { kina, normalizePhone, pngLocalInputToIso, uuid } from '@/lib/format';
import type { BookingSource, CustomerStats, Zone } from '@/lib/types';

/** Manual booking for phone / WhatsApp / Facebook / corporate / office walk-in requests. */
export function NewBookingModal({ open, onClose, onCreated, defaultLocation }: {
  open: boolean; onClose: () => void; onCreated: (id: string) => void; defaultLocation: string | null;
}) {
  const { locations } = useAuth();
  const toast = useToast();
  const blank = () => ({
    requestId: uuid(), location_id: defaultLocation ?? locations[0]?.id ?? '', source: 'phone' as BookingSource,
    customer_name: '', customer_phone: '', pickup_location: '', pickup_landmark: '', pickup_zone_id: '',
    destination: '', destination_zone_id: '', passengers: '1', booking_type: 'ride_now', scheduled_at: '',
    vehicle_category: '', instructions: '', confirmed_fare: '', estimated_pickup_at: '',
  });
  const [f, setF] = useState(blank);
  const [zones, setZones] = useState<Zone[]>([]);
  const [match, setMatch] = useState<CustomerStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof ReturnType<typeof blank>, v: string) => setF((p) => ({ ...p, [k]: v }));

  useEffect(() => { if (open) { setF(blank()); setMatch(null); setError(null); } /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [open]);
  useEffect(() => {
    if (!f.location_id) return;
    supabase.from('service_zones').select('*').eq('location_id', f.location_id).eq('is_active', true).order('sort_order')
      .then(({ data }) => setZones((data as Zone[]) ?? []));
  }, [f.location_id]);

  // Returning customer lookup by phone (prevents duplicate customer records)
  useEffect(() => {
    const phone = normalizePhone(f.customer_phone);
    if (!phone) { setMatch(null); return; }
    const t = setTimeout(async () => {
      const { data } = await supabase.from('customer_stats').select('*').eq('phone', phone).maybeSingle();
      setMatch((data as CustomerStats) ?? null);
      if (data && !f.customer_name) setF((p) => ({ ...p, customer_name: (data as CustomerStats).full_name }));
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.customer_phone]);

  async function submit() {
    setBusy(true); setError(null);
    try {
      const b = await api.createStaffBooking({
        client_request_id: f.requestId, location_id: f.location_id, source: f.source,
        customer_name: f.customer_name, customer_phone: f.customer_phone,
        pickup_location: f.pickup_location, pickup_landmark: f.pickup_landmark || null, pickup_zone_id: f.pickup_zone_id || null,
        destination: f.destination, destination_zone_id: f.destination_zone_id || null,
        passengers: Number(f.passengers) || 1, booking_type: f.booking_type,
        scheduled_at: f.booking_type === 'scheduled' ? pngLocalInputToIso(f.scheduled_at) : null,
        vehicle_category: f.vehicle_category || null, instructions: f.instructions || null,
        confirmed_fare: f.confirmed_fare === '' ? null : Number(f.confirmed_fare),
        estimated_pickup_at: pngLocalInputToIso(f.estimated_pickup_at),
      });
      toast(`Booking ${b.reference} created`);
      onCreated(b.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <Modal open={open} onClose={onClose} wide title="New manual booking"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} onClick={submit}>Create booking</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Location" required>
          <Select value={f.location_id} onChange={(e) => setF((p) => ({ ...p, location_id: e.target.value, pickup_zone_id: '', destination_zone_id: '' }))}>
            {locations.filter((l) => l.is_active).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
        <Field label="Booking source" required>
          <Select value={f.source} onChange={(e) => set('source', e.target.value)}>
            {(Object.keys(SOURCES) as BookingSource[]).filter((s) => s !== 'website').map((s) => <option key={s} value={s}>{SOURCES[s]}</option>)}
          </Select>
        </Field>
        <Field label="Customer mobile" required hint={match ? <span className="inline-flex items-center gap-1 text-brand-700"><Search className="h-3 w-3" />Returning customer · {match.completed_bookings} trips{Number(match.outstanding_amount) > 0 && ` · owes ${kina(match.outstanding_amount)}`}</span> : 'Search happens automatically'}>
          <Input type="tel" value={f.customer_phone} onChange={(e) => set('customer_phone', e.target.value)} placeholder="7123 4567" />
        </Field>
        <Field label="Customer name" required><Input value={f.customer_name} onChange={(e) => set('customer_name', e.target.value)} /></Field>
        {match?.notes && <Alert tone="blue" className="sm:col-span-2">Customer notes: {match.notes}</Alert>}
        <Field label="Pickup location" required><Input value={f.pickup_location} onChange={(e) => set('pickup_location', e.target.value)} /></Field>
        <Field label="Pickup landmark"><Input value={f.pickup_landmark} onChange={(e) => set('pickup_landmark', e.target.value)} /></Field>
        <Field label="Pickup zone"><Select value={f.pickup_zone_id} onChange={(e) => set('pickup_zone_id', e.target.value)}><option value="">—</option>{zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}</Select></Field>
        <Field label="Destination zone"><Select value={f.destination_zone_id} onChange={(e) => set('destination_zone_id', e.target.value)}><option value="">—</option>{zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}</Select></Field>
        <Field label="Destination" required className="sm:col-span-2"><Input value={f.destination} onChange={(e) => set('destination', e.target.value)} /></Field>
        <Field label="Passengers"><Input type="number" min="1" max="60" value={f.passengers} onChange={(e) => set('passengers', e.target.value)} /></Field>
        <Field label="Vehicle category"><Select value={f.vehicle_category} onChange={(e) => set('vehicle_category', e.target.value)}><option value="">Any</option>{Object.entries(VEHICLE_CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <Field label="Booking type"><Select value={f.booking_type} onChange={(e) => set('booking_type', e.target.value)}><option value="ride_now">Ride now</option><option value="scheduled">Scheduled</option></Select></Field>
        {f.booking_type === 'scheduled'
          ? <Field label="Pickup date & time (PNG)" required><Input type="datetime-local" value={f.scheduled_at} onChange={(e) => set('scheduled_at', e.target.value)} /></Field>
          : <Field label="Estimated pickup (PNG)"><Input type="datetime-local" value={f.estimated_pickup_at} onChange={(e) => set('estimated_pickup_at', e.target.value)} /></Field>}
        <Field label="Confirmed fare (K)" hint="Leave empty to confirm later"><Input type="number" min="0" step="0.50" value={f.confirmed_fare} onChange={(e) => set('confirmed_fare', e.target.value)} /></Field>
        <Field label="Instructions" className="sm:col-span-2"><Textarea rows={2} value={f.instructions} onChange={(e) => set('instructions', e.target.value)} /></Field>
      </div>
      {error && <Alert className="mt-4">{error}</Alert>}
    </Modal>
  );
}

export async function fetchCustomer(phone: string) {
  return must(supabase.from('customer_stats').select('*').eq('phone', phone).maybeSingle());
}
