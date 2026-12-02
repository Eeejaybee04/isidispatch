import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CalendarClock, Car, Crosshair, Flag, MapPin, Minus, Plus, RotateCcw, Zap } from 'lucide-react';
import { Alert, Button, Field, Input, Select, Textarea, cx } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { useOnline } from '@/hooks/useOnline';
import { cachedBookingOptions, createPublicBooking, estimateFare, getBookingOptions, rememberBooking } from '@/lib/publicApi';
import { kina, normalizePhone, pngLocalToIso, pngToday, uuid } from '@/lib/format';
import { mapsEnabled } from '@/lib/maps';
import { getFareQuote } from '@/lib/publicApi';
import { MapPicker, type Pin, type PinKind } from '@/components/MapPicker';
import { decodePolyline } from '@/lib/polyline';
import { FareQuoteCard } from '@/components/FareQuoteCard';
import { VEHICLE_CATEGORIES } from '@/lib/constants';
import type { BookingType, FareQuote } from '@/lib/types';

const DRAFT_KEY = 'isd.bookingDraft.v1';

interface Draft {
  requestId: string;
  location_id: string; customer_name: string; customer_phone: string;
  pickup_location: string; pickup_zone_id: string; pickup_landmark: string;
  destination: string; destination_zone_id: string; passengers: number;
  booking_type: BookingType; date: string; time: string;
  vehicle_category: string; instructions: string; pickup_lat: string; pickup_lng: string;
  destination_lat: string; destination_lng: string;
}

const emptyDraft = (): Draft => ({
  requestId: uuid(), location_id: '', customer_name: '', customer_phone: '',
  pickup_location: '', pickup_zone_id: '', pickup_landmark: '', destination: '', destination_zone_id: '',
  passengers: 1, booking_type: 'ride_now', date: pngToday(), time: '', vehicle_category: '', instructions: '',
  pickup_lat: '', pickup_lng: '', destination_lat: '', destination_lng: '',
});

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) return { ...emptyDraft(), ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return emptyDraft();
}

export default function Book() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const online = useOnline();
  const { data: options, error: optionsError } = useQuery(
    async () => getBookingOptions().catch((e) => { const c = cachedBookingOptions(); if (c) return c; throw e; }), []);
  const [d, setD] = useState<Draft>(loadDraft);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<{ amount: number | null; is_custom: boolean } | null>(null);
  const [locating, setLocating] = useState(false);
  const [quote, setQuote] = useState<FareQuote | null>(null);
  const [pickingDestination, setPickingDestination] = useState(false);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const honeypot = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);

  // Persist draft so nothing is lost if the connection drops or the page reloads.
  useEffect(() => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch { /* ignore */ } }, [d]);

  // Preselect location from ?location=WWK. The link the customer tapped wins over
  // the location remembered from their previous booking.
  const appliedParam = useRef(false);
  useEffect(() => {
    if (!options?.locations) return;
    const code = params.get('location');
    const fromUrl = code ? options.locations.find((x) => x.code === code.toUpperCase()) : undefined;
    if (fromUrl && !appliedParam.current) {
      appliedParam.current = true;
      if (fromUrl.id !== d.location_id) setD((p) => ({ ...p, location_id: fromUrl.id, pickup_zone_id: '', destination_zone_id: '' }));
    } else if (d.location_id && !options.locations.some((l) => l.id === d.location_id)) {
      setD((p) => ({ ...p, location_id: '' })); // remembered location was deactivated
    } else if (options.locations.length === 1 && !d.location_id) {
      setD((p) => ({ ...p, location_id: options.locations[0].id }));
    }
  }, [options, params, d.location_id]);

  const location = useMemo(() => options?.locations.find((l) => l.id === d.location_id), [options, d.location_id]);
  const zones = location?.zones ?? [];
  // Uber-style map + instant distance pricing when Google Maps is configured and the location has pricing on.
  const useMap = Boolean(mapsEnabled && location?.distance_pricing && location.center_lat != null);
  const hasPins = Boolean(d.pickup_lat && d.destination_lat);

  const requestQuote = async (): Promise<FareQuote | null> => {
    if (!useMap || !hasPins || !location) return null;
    setQuoteLoading(true); setQuoteError(null);
    try {
      const q = await getFareQuote({
        location_id: location.id,
        pickup: { lat: Number(d.pickup_lat), lng: Number(d.pickup_lng) },
        destination: { lat: Number(d.destination_lat), lng: Number(d.destination_lng) },
        vehicle_category: d.vehicle_category || null, booking_type: d.booking_type,
      });
      setQuote(q); return q;
    } catch (e) { setQuote(null); setQuoteError((e as Error).message); return null; }
    finally { setQuoteLoading(false); }
  };
  // Re-price (debounced) whenever the pins, vehicle or booking type change.
  useEffect(() => {
    setQuote(null); setQuoteError(null);
    if (!useMap || !hasPins) return;
    const t = setTimeout(requestQuote, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useMap, d.pickup_lat, d.pickup_lng, d.destination_lat, d.destination_lng, d.vehicle_category, d.booking_type]);

  const mapCenter = location?.center_lat != null ? { lat: Number(location.center_lat), lng: Number(location.center_lng) } : null;
  const pickupPin: Pin | null = d.pickup_lat ? { pos: { lat: Number(d.pickup_lat), lng: Number(d.pickup_lng) }, label: d.pickup_location } : null;
  const destinationPin: Pin | null = d.destination_lat ? { pos: { lat: Number(d.destination_lat), lng: Number(d.destination_lng) }, label: d.destination } : null;
  const route = useMemo(() => (quote?.route_polyline ? decodePolyline(quote.route_polyline) : null), [quote?.route_polyline]);

  const onPin = (kind: PinKind, pin: Pin) => {
    setD((p) => kind === 'pickup'
      ? { ...p, pickup_lat: pin.pos.lat.toFixed(6), pickup_lng: pin.pos.lng.toFixed(6), pickup_location: pin.label.slice(0, 300) }
      : { ...p, destination_lat: pin.pos.lat.toFixed(6), destination_lng: pin.pos.lng.toFixed(6), destination: pin.label.slice(0, 300) });
    setErrors((e) => { const n = { ...e }; delete n[kind === 'pickup' ? 'pickup_location' : 'destination']; return n; });
  };

  // Live fare estimate when both zones are known. The server recalculates on submit.
  useEffect(() => {
    setEstimate(null);
    if (!d.location_id || !d.pickup_zone_id || !d.destination_zone_id) return;
    let cancelled = false;
    estimateFare(d.location_id, d.pickup_zone_id, d.destination_zone_id, d.vehicle_category || null, d.booking_type)
      .then((r) => !cancelled && setEstimate(r)).catch(() => {});
    return () => { cancelled = true; };
  }, [d.location_id, d.pickup_zone_id, d.destination_zone_id, d.vehicle_category, d.booking_type]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => {
    setD((p) => ({ ...p, [k]: v }));
    // clear the field's error as soon as the customer edits it
    const errKey = k === 'date' ? 'time' : (k as string);
    if (errors[errKey]) setErrors((e) => { const n = { ...e }; delete n[errKey]; return n; });
  };

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!d.location_id) e.location_id = 'Choose Port Moresby or Wewak';
    if (d.customer_name.trim().length < 2) e.customer_name = 'Enter your name';
    if (!normalizePhone(d.customer_phone)) e.customer_phone = 'Enter a valid PNG mobile number, e.g. 7123 4567';
    if (d.pickup_location.trim().length < 2) e.pickup_location = 'Where should the driver pick you up?';
    if (d.destination.trim().length < 2) e.destination = 'Where are you going?';
    if (d.booking_type === 'scheduled') {
      if (!d.date || !d.time) e.time = 'Choose the pickup date and time';
      else if (new Date(pngLocalToIso(d.date, d.time)).getTime() < Date.now() + 10 * 60000) e.time = 'Choose a time at least 10 minutes from now';
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function submit(ev?: FormEvent) {
    ev?.preventDefault();
    if (inFlight.current) return; // guard against double taps
    setSubmitError(null);
    if (!validate()) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      // Use a fresh quote (quotes expire after ~30 minutes).
      let q = quote;
      if (useMap && hasPins && (!q || new Date(q.expires_at).getTime() < Date.now() + 60000)) q = await requestQuote();
      const res = await createPublicBooking({
        fare_quote_id: useMap && q ? q.quote_id : null,
        client_request_id: d.requestId, // same ID on every retry => no duplicate bookings
        website: honeypot.current?.value ?? '',
        location_id: d.location_id,
        customer_name: d.customer_name.trim(),
        customer_phone: d.customer_phone,
        pickup_location: d.pickup_location.trim(),
        pickup_zone_id: d.pickup_zone_id || null,
        pickup_landmark: d.pickup_landmark.trim() || null,
        pickup_lat: d.pickup_lat || null, pickup_lng: d.pickup_lng || null,
        destination: d.destination.trim(),
        destination_zone_id: d.destination_zone_id || null,
        passengers: d.passengers,
        booking_type: d.booking_type,
        scheduled_at: d.booking_type === 'scheduled' ? pngLocalToIso(d.date, d.time) : null,
        vehicle_category: d.vehicle_category || null,
        instructions: d.instructions.trim() || null,
      });
      rememberBooking({ reference: res.reference, token: res.tracking_token, at: new Date().toISOString(), location: location?.name ?? '' });
      // keep name/phone for next time, clear the trip details and start a fresh request id
      const next: Draft = { ...emptyDraft(), customer_name: d.customer_name, customer_phone: d.customer_phone, location_id: d.location_id };
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      navigate(`/book/confirmation?t=${encodeURIComponent(res.tracking_token)}`, { replace: true });
    } catch (e) {
      setSubmitError((e as Error).message);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function usePin() {
    if (!('geolocation' in navigator)) return;
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => { setD((p) => ({ ...p, pickup_lat: pos.coords.latitude.toFixed(6), pickup_lng: pos.coords.longitude.toFixed(6) })); setLocating(false); },
      () => setLocating(false), { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-6">
      <h1 className="text-2xl font-bold text-ink">Book a ride</h1>
      <p className="mt-1 text-sm text-gray-600">{useMap
        ? 'No account needed. Pin your pickup and destination to see your fare instantly.'
        : 'No account needed. Use landmarks — our dispatch team will confirm your fare and driver.'}</p>

      {optionsError && !options && <Alert className="mt-4">Could not load booking options. Check your connection and refresh.</Alert>}

      <form onSubmit={submit} noValidate className="mt-5 space-y-5">
        {/* Honeypot — hidden from people, bots fill it in */}
        <input ref={honeypot} name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 opacity-0" />

        <fieldset>
          <legend className="mb-2 text-sm font-medium">Where are you? <span className="text-red-600">*</span></legend>
          <div className="grid grid-cols-2 gap-3">
            {(options?.locations ?? []).map((l) => (
              <button type="button" key={l.id} onClick={() => { setD((p) => ({ ...p, location_id: l.id, pickup_zone_id: '', destination_zone_id: '' })); setErrors((e) => { const n = { ...e }; delete n.location_id; return n; }); }}
                className={cx('rounded-xl p-4 text-left ring-2 transition', d.location_id === l.id ? 'bg-brand-50 ring-brand-600' : 'bg-white ring-gray-200 hover:ring-gray-300')}
                aria-pressed={d.location_id === l.id}>
                <MapPin className={cx('h-5 w-5', d.location_id === l.id ? 'text-brand-600' : 'text-gray-400')} />
                <p className="mt-1 font-semibold">{l.name}</p>
                <p className="text-xs text-gray-500">{l.province}</p>
              </button>
            ))}
          </div>
          {errors.location_id && <p className="mt-1 text-xs text-red-600">{errors.location_id}</p>}
        </fieldset>

        {useMap && location && (
          <>
            {/* Inline map: pickup pins itself from the phone's GPS; shows the route once both pins are set */}
            {!pickingDestination && (
              <MapPicker key={location.id} center={mapCenter!} pickup={pickupPin} destination={destinationPin}
                onChange={onPin} autoLocate route={route} />
            )}
            {pickingDestination && (
              <MapPicker key={`${location.id}-dest`} fullscreen startActive="destination" center={destinationPin?.pos ?? pickupPin?.pos ?? mapCenter!}
                pickup={pickupPin} destination={destinationPin} onChange={onPin} onClose={() => setPickingDestination(false)} />
            )}
          </>
        )}

        <div className="space-y-3 rounded-xl bg-white p-4 ring-1 ring-gray-200">
          <Field label={useMap ? 'Pickup address' : 'Pickup location'} required error={errors.pickup_location} hint={useMap ? 'Filled from your pin — edit if needed' : undefined}>
            <Input big placeholder="e.g. Boroko, outside Food World" value={d.pickup_location} onChange={(e) => set('pickup_location', e.target.value)} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            {zones.length > 0 && !useMap && (
              <Field label="Pickup area">
                <Select big value={d.pickup_zone_id} onChange={(e) => set('pickup_zone_id', e.target.value)}>
                  <option value="">Not sure / other</option>
                  {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Landmark (optional)">
              <Input big placeholder="e.g. near the church" value={d.pickup_landmark} onChange={(e) => set('pickup_landmark', e.target.value)} />
            </Field>
          </div>
          {!useMap && <button type="button" onClick={usePin} className="inline-flex items-center gap-1.5 text-sm font-medium text-brand-600 hover:underline">
            <Crosshair className="h-4 w-4" />
            {locating ? 'Finding your location…' : d.pickup_lat ? `Location pin added (${d.pickup_lat}, ${d.pickup_lng})` : 'Add my location pin (optional)'}
          </button>}
        </div>

        <div className="space-y-3 rounded-xl bg-white p-4 ring-1 ring-gray-200">
          {useMap && (
            <button type="button" onClick={() => setPickingDestination(true)}
              className="flex w-full items-center gap-3 rounded-xl bg-red-50 p-3 text-left ring-2 ring-red-200 hover:ring-red-400">
              <Flag className="h-5 w-5 shrink-0 text-red-600" />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold text-ink">{d.destination_lat ? 'Change destination on map' : 'Where to? Pick on map'}</span>
                <span className="block truncate text-sm text-gray-600">{d.destination_lat ? d.destination : 'Tap to open the map and drop a pin where you want to go'}</span>
              </span>
            </button>
          )}
          <Field label="Destination" required error={errors.destination} hint={useMap ? 'Filled from your pin — edit if needed' : undefined}>
            <Input big placeholder="e.g. Jacksons Airport" value={d.destination} onChange={(e) => set('destination', e.target.value)} />
          </Field>
          {zones.length > 0 && !useMap && (
            <Field label="Destination area">
              <Select big value={d.destination_zone_id} onChange={(e) => set('destination_zone_id', e.target.value)}>
                <option value="">Not sure / other</option>
                {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </Select>
            </Field>
          )}
        </div>

        {useMap ? (
          hasPins ? <FareQuoteCard quote={quote} loading={quoteLoading} error={quoteError} />
            : <p className="rounded-xl bg-brand-50 p-4 text-sm text-brand-900 ring-1 ring-brand-100">Set your pickup and destination on the map to see your fare instantly.</p>
        ) : (
        <div className="rounded-xl bg-brand-50 p-4 ring-1 ring-brand-100">
            <div className="flex items-start gap-2 text-sm text-brand-900">
              <Car className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
              {estimate?.amount != null
                ? <>Estimated fare: <strong>{kina(estimate.amount)}</strong> — dispatch confirms the final fare.</>
                : estimate?.is_custom || (d.pickup_zone_id && d.destination_zone_id)
                  ? <>This trip needs a custom quote. Dispatch will confirm the fare before your ride.</>
                  : <>Dispatch will confirm your fare and driver after you book.</>}
              </p>
            </div>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Your name" required error={errors.customer_name}>
            <Input big autoComplete="name" value={d.customer_name} onChange={(e) => set('customer_name', e.target.value)} />
          </Field>
          <Field label="Mobile number" required error={errors.customer_phone} hint="Dispatch will contact you on this number">
            <Input big type="tel" inputMode="tel" autoComplete="tel" placeholder="7123 4567" value={d.customer_phone} onChange={(e) => set('customer_phone', e.target.value)} />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Passengers" required>
            <div className="flex h-12 items-center rounded-lg bg-white ring-1 ring-gray-300">
              <button type="button" className="h-full px-4 text-gray-600 disabled:opacity-40" aria-label="Fewer passengers"
                disabled={d.passengers <= 1} onClick={() => set('passengers', Math.max(1, d.passengers - 1))}><Minus className="h-4 w-4" /></button>
              <span className="flex-1 text-center text-lg font-semibold tabular-nums">{d.passengers}</span>
              <button type="button" className="h-full px-4 text-gray-600 disabled:opacity-40" aria-label="More passengers"
                disabled={d.passengers >= 30} onClick={() => set('passengers', Math.min(30, d.passengers + 1))}><Plus className="h-4 w-4" /></button>
            </div>
          </Field>
          <Field label="Vehicle (optional)">
            <Select big value={d.vehicle_category} onChange={(e) => set('vehicle_category', e.target.value)}>
              <option value="">Any available</option>
              {Object.entries(VEHICLE_CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-medium">When? <span className="text-red-600">*</span></legend>
          <div className="grid grid-cols-2 gap-3">
            {([['ride_now', 'Ride now', Zap], ['scheduled', 'Schedule for later', CalendarClock]] as const).map(([v, label, Icon]) => (
              <button type="button" key={v} onClick={() => set('booking_type', v)} aria-pressed={d.booking_type === v}
                className={cx('flex h-14 items-center justify-center gap-2 rounded-xl font-semibold ring-2', d.booking_type === v ? 'bg-brand-50 text-brand-800 ring-brand-600' : 'bg-white ring-gray-200')}>
                <Icon className="h-5 w-5" /> {label}
              </button>
            ))}
          </div>
          {d.booking_type === 'scheduled' && (
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Field label="Pickup date"><Input big type="date" min={pngToday()} value={d.date} onChange={(e) => set('date', e.target.value)} /></Field>
              <Field label="Pickup time (PNG)"><Input big type="time" value={d.time} onChange={(e) => set('time', e.target.value)} /></Field>
            </div>
          )}
          {errors.time && <p className="mt-1 text-xs text-red-600">{errors.time}</p>}
          {location && !location.is_open_now && d.booking_type === 'ride_now' && (
            <Alert tone="amber" className="mt-3">{location.name} dispatch is currently closed. Please schedule your ride for later.</Alert>
          )}
        </fieldset>

        <Field label="Additional instructions (optional)">
          <Textarea maxLength={1000} placeholder="Luggage, children, wheelchair, gate colour…" value={d.instructions} onChange={(e) => set('instructions', e.target.value)} />
        </Field>

        {submitError && (
          <Alert>
            {submitError}
            <button type="button" onClick={() => submit()} className="ml-2 inline-flex items-center gap-1 font-semibold underline"><RotateCcw className="h-3.5 w-3.5" /> Try again</button>
          </Alert>
        )}

        <Button type="submit" size="xl" block loading={submitting} disabled={!online && !submitting}>
          {online ? 'Book my ride' : 'Waiting for connection…'}
        </Button>
        <p className="text-center text-xs text-gray-500">By booking you agree to be contacted by IsiFleets about this trip.</p>
      </form>
    </div>
  );
}
