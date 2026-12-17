/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Banknote, BadgeCheck, Briefcase, CalendarClock, Car, ChevronDown, Clock, Home as HomeIcon, Loader2, Minus, NotebookPen, Plus, Search, Star, Users, X, Zap } from 'lucide-react';
import { RideMap } from '@/components/ride/RideMap';
import { FareQuoteCard } from '@/components/FareQuoteCard';
import { Alert, Button, Field, Input, Textarea, cx } from '@/components/ui';
import { useOnline } from '@/hooks/useOnline';
import { describePin, haversineKm, loadGoogleMaps, searchPlace, type LatLng } from '@/lib/maps';
import { createRideBooking, getNearbyCars, getRideQuotes, rememberBooking } from '@/lib/publicApi';
import { decodePolyline } from '@/lib/polyline';
import { normalizePhone, pgk, pngLocalToIso, pngToday, uuid } from '@/lib/format';
import { PAYMENT_ICONS } from '@/components/PaymentInstructions';
import { CUSTOMER_PAYMENTS, PAYMENT_METHODS } from '@/lib/constants';
import type { AvailableDriver, BookingOptions, FareQuote, PaymentMethod, PublicLocation, RideQuotes, RideType } from '@/lib/types';

type Step = 'pickup' | 'destination' | 'ride';
interface Place { pos: LatLng; label: string }
type Selection = { kind: 'driver'; quote_id: string } | { kind: 'class'; code: string } | null;
type DriverSort = 'eta' | 'price' | 'rating' | 'class';
const CUSTOMER_KEY = 'isd.customer.v1';
const PLACES_KEY = 'isd.places.v1';
interface SavedPlaces { home?: Place; work?: Place; recent: Place[] }
function savedPlaces(): SavedPlaces {
  try { return { recent: [], ...JSON.parse(localStorage.getItem(PLACES_KEY) || '{}') }; } catch { return { recent: [] }; }
}
function storePlaces(p: SavedPlaces) { try { localStorage.setItem(PLACES_KEY, JSON.stringify(p)); } catch { /* ignore */ } }
const initials = (n: string) => n.slice(0, 1).toUpperCase();

function savedCustomer(): { name: string; phone: string } {
  try { return { name: '', phone: '', ...JSON.parse(localStorage.getItem(CUSTOMER_KEY) || '{}') }; } catch { return { name: '', phone: '' }; }
}

/** Map-first booking (Uber-style): pin pickup → pin destination → choose a ride → confirm. */
export default function RideFlow({ options }: { options: BookingOptions }) {
  const navigate = useNavigate();
  const online = useOnline();
  // Started from the homepage booking box? (pickup from GPS, open the destination map)
  // Read once, then clear it so a page refresh starts a fresh booking rather than reusing an old pickup.
  const routerLocation = useLocation();
  const [start] = useState(() => (routerLocation.state ?? {}) as { pickup?: Place; destination?: Place; locationId?: string; scheduled?: boolean });
  useEffect(() => { if (routerLocation.state) navigate(routerLocation.pathname, { replace: true, state: null }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const locations = useMemo(() => options.locations.filter((l) => l.distance_pricing && l.center_lat != null), [options]);
  const [loc, setLoc] = useState<PublicLocation>(locations.find((l) => l.id === start.locationId) ?? locations[0]);
  const locCenter = { lat: Number(loc.center_lat), lng: Number(loc.center_lng) };

  const [step, setStep] = useState<Step>(start.pickup && start.destination ? 'ride' : start.pickup ? 'destination' : 'pickup');
  const [center, setCenter] = useState<LatLng | null>(null);
  const [centerLabel, setCenterLabel] = useState('');
  const [labelLoading, setLabelLoading] = useState(false);
  const [focus, setFocus] = useState<{ pos: LatLng; zoom?: number; key: number } | null>(null);
  const [me, setMe] = useState<LatLng | null>(null);
  const [locating, setLocating] = useState(false);
  const [gpsNote, setGpsNote] = useState<string | null>(null);
  const [pickup, setPickup] = useState<Place | null>(start.pickup ?? null);
  const [destination, setDestination] = useState<Place | null>(start.destination ?? null);
  const [places, setPlaces] = useState<SavedPlaces>(savedPlaces);
  const [cars, setCars] = useState<LatLng[]>([]);
  const [landmark, setLandmark] = useState('');
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [rides, setRides] = useState<RideQuotes | null>(null);
  const [ridesLoading, setRidesLoading] = useState(false);
  const [ridesError, setRidesError] = useState<string | null>(null);
  const [sel, setSel] = useState<Selection>(null);
  const [sort, setSort] = useState<DriverSort>('eta');
  const [classFilter, setClassFilter] = useState<string>('all');
  const [payment, setPayment] = useState<PaymentMethod>('card');
  // Cashless option and online payment (admin settings)
  const cashAllowed = Number(options.settings.cash_bookings_allowed ?? 1) !== 0;
  const customerPayments = useMemo(() => CUSTOMER_PAYMENTS.filter((m) => cashAllowed || m !== 'cash'), [cashAllowed]);
  const onlineProvider = String(options.settings.online_payment_provider ?? 'none');
  const onlineMethods = (options.settings.online_payment_methods as string[] | undefined) ?? [];
  const payOnline = onlineProvider !== 'none' && Array.isArray(onlineMethods) && onlineMethods.includes(payment);
  const [notes, setNotes] = useState('');
  const [showNotes, setShowNotes] = useState(false);
  const [forOther, setForOther] = useState(false);
  const [other, setOther] = useState({ name: '', phone: '' });
  const [scheduled, setScheduled] = useState(Boolean(start.scheduled));
  const [date, setDate] = useState(pngToday());
  const [time, setTime] = useState('');
  const [passengers, setPassengers] = useState(1);
  const [customer, setCustomer] = useState(savedCustomer);
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(uuid());
  const geocodeSeq = useRef(0);

  // ---- GPS: centre the map on the phone and choose the nearest branch
  function locate(first = false) {
    if (!('geolocation' in navigator)) { setGpsNote('Location is not available — move the map to your pickup point.'); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition((p) => {
      setLocating(false);
      const pos = { lat: p.coords.latitude, lng: p.coords.longitude };
      setMe(pos); setGpsNote(null);
      if (first) {
        const nearest = [...locations].sort((a, b) => haversineKm(pos, { lat: Number(a.center_lat), lng: Number(a.center_lng) })
          - haversineKm(pos, { lat: Number(b.center_lat), lng: Number(b.center_lng) }))[0];
        if (nearest && !start.locationId && haversineKm(pos, { lat: Number(nearest.center_lat), lng: Number(nearest.center_lng) }) < 150) setLoc(nearest);
        if (start.pickup) return; // keep the map on the destination search
      }
      setFocus({ pos, zoom: 17, key: Date.now() });
    }, () => {
      setLocating(false);
      setGpsNote('We couldn’t get your location. Move the map so the pin is on your pickup point.');
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  }
  useEffect(() => { locate(true); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  // A pickup handed over from the homepage is labelled "Current location" — look up its address for the driver.
  useEffect(() => {
    if (!pickup || pickup.label !== 'Current location') return;
    let cancelled = false;
    loadGoogleMaps().then((google) => describePin(google, pickup.pos))
      .then((label) => { if (!cancelled) setPickup((p) => (p ? { ...p, label } : p)); }).catch(() => {});
    return () => { cancelled = true; };
  }, [pickup?.label]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Address under the centre pin (after the map stops moving)
  useEffect(() => {
    if (!center || step === 'ride') return;
    const seq = ++geocodeSeq.current;
    setLabelLoading(true);
    const t = setTimeout(async () => {
      const google = await loadGoogleMaps().catch(() => null);
      const label = google ? await describePin(google, center) : `Pinned location (${center.lat.toFixed(5)}, ${center.lng.toFixed(5)})`;
      if (seq === geocodeSeq.current) { setCenterLabel(label); setLabelLoading(false); }
    }, 350);
    return () => clearTimeout(t);
  }, [center?.lat, center?.lng, step]); // eslint-disable-line react-hooks/exhaustive-deps

  const rideTypes: RideType[] = loc.ride_types?.length ? loc.ride_types
    : [{ id: 'comfort', code: 'comfort', name: 'Isi Comfort', description: null, seats: 4, vehicles: 0 }];

  // Approximate free cars on the map (server grid, default ~300 m — exact idle positions are never public), refreshed every 30 s
  useEffect(() => {
    let live = true;
    const load = () => { if (document.visibilityState === 'visible') getNearbyCars(loc.id).then((r) => { if (live) setCars(r.cells); }).catch(() => {}); };
    load(); const id = setInterval(load, 30000);
    return () => { live = false; clearInterval(id); };
  }, [loc.id]);

  // ---- Real available drivers (rides now) and prices per service class
  async function loadRides(p: Place, d: Place, pax = passengers) {
    setRidesLoading(true); setRidesError(null);
    try {
      const r = await getRideQuotes({ location_id: loc.id, pickup: p.pos, destination: d.pos,
        service_classes: rideTypes.map((t) => t.code), booking_type: scheduled ? 'scheduled' : 'ride_now',
        include_drivers: !scheduled, passengers: pax });
      setRides(r);
      setSel((cur) => {
        if (cur?.kind === 'driver') {
          const again = r.drivers?.find((x) => x.quote_id === cur.quote_id);
          if (again) return cur;
        }
        if (r.drivers?.length) return { kind: 'driver', quote_id: r.drivers[0].quote_id };
        const code = cur?.kind === 'class' && r.quotes.some((q) => q.service_class?.code === cur.code) ? cur.code : r.quotes[0]?.service_class?.code;
        return code ? { kind: 'class', code } : null;
      });
      return r;
    } catch (e) { setRidesError((e as Error).message); return null; }
    finally { setRidesLoading(false); }
  }
  // Started with both pins (e.g. "choose another driver" from the tracking page)
  useEffect(() => { if (start.pickup && start.destination) loadRides(start.pickup, start.destination); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // While no driver is free, look again every 20 s so a driver who comes online appears without the customer starting over.
  const waitingForDrivers = step === 'ride' && !scheduled && rides?.drivers_note === 'none_available';
  useEffect(() => {
    if (!waitingForDrivers || !pickup || !destination) return;
    const id = setInterval(() => { if (document.visibilityState === 'visible' && !submitting) loadRides(pickup, destination); }, 20000);
    return () => clearInterval(id);
  }, [waitingForDrivers, pickup, destination, submitting]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ride now ⇄ schedule changes what can be offered
  const firstRide = useRef(true);
  useEffect(() => {
    if (firstRide.current) { firstRide.current = false; return; }
    if (step === 'ride' && pickup && destination) loadRides(pickup, destination);
  }, [scheduled]); // eslint-disable-line react-hooks/exhaustive-deps

  const route = useMemo(() => (rides?.route_polyline ? decodePolyline(rides.route_polyline) : null), [rides?.route_polyline]);
  const drivers = useMemo(() => {
    const list = (rides?.drivers ?? []).filter((d) => classFilter === 'all' || d.service_class.code === classFilter);
    const by: Record<DriverSort, (a: AvailableDriver, b: AvailableDriver) => number> = {
      eta: (a, b) => a.pickup_minutes - b.pickup_minutes,
      price: (a, b) => a.total - b.total,
      rating: (a, b) => (b.rating ?? 0) - (a.rating ?? 0) || b.trips - a.trips,
      class: (a, b) => a.service_class.name.localeCompare(b.service_class.name) || a.pickup_minutes - b.pickup_minutes,
    };
    return [...list].sort(by[sort]);
  }, [rides?.drivers, sort, classFilter]);
  const driverClasses = useMemo(() => [...new Map((rides?.drivers ?? []).map((d) => [d.service_class.code, d.service_class.name])).entries()], [rides?.drivers]);
  const pickedDriver = sel?.kind === 'driver' ? rides?.drivers?.find((d) => d.quote_id === sel.quote_id) : undefined;
  const classQuote: FareQuote | undefined = sel?.kind === 'class' ? rides?.quotes.find((q) => q.service_class?.code === sel.code) : undefined;
  const quote: FareQuote | undefined = pickedDriver?.quote ?? classQuote;
  const price = pickedDriver?.total ?? classQuote?.total;
  const seatLimit = pickedDriver?.vehicle.seats ?? rideTypes.find((t) => t.code === (sel?.kind === 'class' ? sel.code : ''))?.seats ?? 4;
  const showDrivers = !scheduled && (rides?.drivers?.length ?? 0) > 0;
  function changePassengers(n: number) {
    setPassengers(n);
    if (!scheduled && pickup && destination && rides?.drivers) loadRides(pickup, destination, n);
  }
  function fastest() {
    const f = [...(rides?.drivers ?? [])].sort((a, b) => a.pickup_minutes - b.pickup_minutes)[0];
    if (f) { setClassFilter('all'); setSort('eta'); setSel({ kind: 'driver', quote_id: f.quote_id }); }
  }
  function usePlace(pl: Place) { setFocus({ pos: pl.pos, zoom: 17, key: Date.now() }); }
  function savePlace(kind: 'home' | 'work') {
    if (!center) return;
    const next = { ...places, [kind]: { pos: center, label: centerLabel || (kind === 'home' ? 'Home' : 'Work') } };
    setPlaces(next); storePlaces(next);
  }

  function confirmPickup() {
    if (!center) return;
    setPickup({ pos: center, label: centerLabel || 'Pinned pickup' });
    setStep('destination'); setQuery(''); setSearchError(null);
  }
  function confirmDestination() {
    if (!center || !pickup) return;
    const d = { pos: center, label: centerLabel || 'Pinned destination' };
    setDestination(d); setStep('ride'); setRides(null);
    loadRides(pickup, d);
  }
  async function search() {
    if (!query.trim()) return;
    setSearching(true); setSearchError(null);
    const google = await loadGoogleMaps().catch(() => null);
    const r = google ? await searchPlace(google, query.trim(), pickup?.pos ?? locCenter) : null;
    setSearching(false);
    if (!r) { setSearchError(`No match for “${query}”. Move the map to drop the pin instead.`); return; }
    setFocus({ pos: r.pos, zoom: 17, key: Date.now() });
  }
  function back() {
    setError(null);
    if (step === 'ride') { setStep('destination'); setRides(null); if (destination) setFocus({ pos: destination.pos, zoom: 17, key: Date.now() }); }
    else if (step === 'destination') { setStep('pickup'); if (pickup) setFocus({ pos: pickup.pos, zoom: 17, key: Date.now() }); }
    else navigate('/');
  }

  async function confirmRequest() {
    setError(null);
    const phone = normalizePhone(customer.phone);
    if (customer.name.trim().length < 2) { setError('Please enter your name'); return; }
    if (!phone) { setError('Please enter a valid PNG mobile number, e.g. 7123 4567'); return; }
    if (forOther && (other.name.trim().length < 2 || !normalizePhone(other.phone))) { setError('Enter the passenger’s name and mobile number'); return; }
    if (scheduled && (!date || !time || new Date(pngLocalToIso(date, time)).getTime() < Date.now() + 10 * 60000)) { setError('Choose a pickup time at least 10 minutes from now'); return; }
    if (!pickup || !destination || !sel || price == null) return;
    setSubmitting(true);
    try {
      // Quotes are valid for a few minutes — refresh if needed (the driver must still be free).
      let quoteId = pickedDriver?.quote_id ?? classQuote!.quote_id;
      const expires = pickedDriver?.expires_at ?? classQuote!.expires_at;
      if (new Date(expires).getTime() < Date.now() + 30000) {
        const fresh = await loadRides(pickup, destination);
        if (!fresh) return;
        if (pickedDriver) {
          const again = fresh.drivers?.find((d) => d.driver_id === pickedDriver.driver_id);
          if (!again) { setError(`${pickedDriver.first_name} is no longer available. Please choose another driver.`); return; }
          if (again.total !== pickedDriver.total) { setSel({ kind: 'driver', quote_id: again.quote_id }); setError(`The price was updated to ${pgk(again.total)}. Please confirm again.`); return; }
          quoteId = again.quote_id;
        } else {
          const q = fresh.quotes.find((x) => x.service_class?.code === classQuote!.service_class?.code);
          if (!q) { setError('Please choose your ride again.'); return; }
          quoteId = q.quote_id;
        }
      }
      const extra = [
        forOther ? `Passenger: ${other.name.trim()} (${other.phone.trim()}) — booked by ${customer.name.trim()}` : '',
        notes.trim(),
      ].filter(Boolean).join('\n');
      try { localStorage.setItem(CUSTOMER_KEY, JSON.stringify({ name: customer.name.trim(), phone: customer.phone.trim() })); } catch { /* ignore */ }
      const res = await createRideBooking({
        client_request_id: requestId.current, website: '',
        location_id: loc.id, fare_quote_id: quoteId,
        customer_name: forOther ? other.name.trim() : customer.name.trim(),
        customer_phone: forOther ? other.phone : customer.phone,
        pickup_location: pickup.label.slice(0, 300), pickup_landmark: landmark.trim() || null,
        pickup_lat: pickup.pos.lat.toFixed(6), pickup_lng: pickup.pos.lng.toFixed(6),
        destination: destination.label.slice(0, 300),
        passengers,
        booking_type: scheduled ? 'scheduled' : 'ride_now',
        scheduled_at: scheduled ? pngLocalToIso(date, time) : null,
        instructions: extra || null, payment_method: payment,
      });
      const recent = [destination, ...places.recent.filter((r) => r.label !== destination.label)].slice(0, 5);
      const next = { ...places, recent }; setPlaces(next); storePlaces(next);
      rememberBooking({ reference: res.reference, token: res.tracking_token, at: new Date().toISOString(), location: loc.name });
      navigate(pickedDriver ? `/track/${encodeURIComponent(res.tracking_token)}` : `/book/confirmation?t=${encodeURIComponent(res.tracking_token)}`, { replace: true });
    } catch (e) {
      requestId.current = uuid();   // a failed request (e.g. driver just taken) may be retried with another driver
      setError((e as Error).message);
      if (/no longer available|just been booked/.test((e as Error).message) && pickup && destination) loadRides(pickup, destination);
    }
    finally { setSubmitting(false); }
  }

  const pinFor = step === 'pickup' ? 'pickup' : step === 'destination' ? 'destination' : null;
  const pinLabel = labelLoading ? 'Finding address…' : centerLabel || (step === 'pickup' ? 'Pickup here' : 'Drop here');

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-white">
      {/* Top bar */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-gray-200 bg-white px-2">
        <button type="button" onClick={back} className="rounded-lg p-2 text-gray-700" aria-label="Back"><ArrowLeft className="h-5 w-5" /></button>
        <p className="flex-1 font-semibold">{step === 'pickup' ? 'Set pickup' : step === 'destination' ? 'Where to?' : 'Choose a ride'}</p>
        {locations.length > 1 && step === 'pickup' && (
          <label className="relative">
            <span className="sr-only">Branch</span>
            <select value={loc.id} onChange={(e) => { const l = locations.find((x) => x.id === e.target.value)!; setLoc(l); setFocus({ pos: { lat: Number(l.center_lat), lng: Number(l.center_lng) }, zoom: 14, key: Date.now() }); }}
              className="h-9 appearance-none rounded-full border-0 bg-gray-100 pl-3 pr-8 text-sm font-semibold ring-0">
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 top-2.5 h-4 w-4 text-gray-500" />
          </label>
        )}
      </div>

      {/* Destination search */}
      {step === 'destination' && (
        <div className="flex shrink-0 gap-2 border-b border-gray-200 bg-white p-2" role="search">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search a place, e.g. Jacksons Airport"
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }} enterKeyHint="search" aria-label="Search destination"
            className="h-11 min-w-0 flex-1 rounded-xl border-0 bg-gray-100 px-3 text-base focus:ring-2 focus:ring-brand-600" />
          <button type="button" onClick={search} aria-label="Search" className="flex h-11 w-11 items-center justify-center rounded-xl bg-gray-900 text-white">
            {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
          </button>
        </div>
      )}

      {/* Map */}
      <div className="relative min-h-0 flex-1">
        <RideMap initialCenter={start.pickup?.pos ?? locCenter} focus={focus} centerPin={pinFor} pinLabel={pinFor ? pinLabel : undefined}
          onCenterChange={(p) => { if (step !== 'ride') setCenter(p); }}
          pickup={pickup?.pos} destination={step === 'ride' ? destination?.pos : null}
          route={step === 'ride' ? route : null} myLocation={me} onLocate={() => locate()} locating={locating}
          cars={cars} />
        {gpsNote && step === 'pickup' && <p className="absolute inset-x-3 top-3 mr-14 rounded-xl bg-white/95 p-2 text-xs text-amber-900 shadow">{gpsNote}</p>}
        {searchError && step === 'destination' && <p className="absolute inset-x-3 top-3 mr-14 rounded-xl bg-white/95 p-2 text-xs text-amber-900 shadow">{searchError}</p>}
      </div>

      {/* Bottom sheet */}
      <div className="max-h-[62vh] shrink-0 overflow-y-auto rounded-t-2xl bg-white shadow-[0_-6px_20px_rgba(0,0,0,0.12)] pb-[env(safe-area-inset-bottom)]">
        {step === 'pickup' && (
          <div className="space-y-3 p-4">
            <div className="flex items-start gap-3">
              <span className="mt-1 h-3 w-3 shrink-0 rounded-full bg-emerald-600 ring-4 ring-emerald-100" />
              <div className="min-w-0"><p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Pickup</p>
                <p className="truncate font-medium" data-testid="pickup-label">{labelLoading ? 'Finding address…' : centerLabel || 'Move the map to your pickup point'}</p></div>
            </div>
            <Input big placeholder="Landmark (optional) — e.g. blue gate, near the church" value={landmark} onChange={(e) => setLandmark(e.target.value)} aria-label="Landmark" />
            <button type="button" onClick={confirmPickup} disabled={!center}
              className="flex h-14 w-full items-center gap-3 rounded-xl bg-gray-100 px-4 text-left text-lg font-semibold text-gray-800 disabled:opacity-50">
              <Search className="h-5 w-5 text-gray-500" /> Where to?
            </button>
          </div>
        )}

        {step === 'destination' && (
          <div className="space-y-3 p-4">
            <div className="flex items-start gap-3">
              <span className="mt-1 h-3 w-3 shrink-0 rounded-full bg-red-600 ring-4 ring-red-100" />
              <div className="min-w-0"><p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Drop-off</p>
                <p className="truncate font-medium" data-testid="destination-label">{labelLoading ? 'Finding address…' : centerLabel || 'Move the map to your destination'}</p></div>
            </div>
            {(places.home || places.work || places.recent.length > 0) && (
              <div className="flex gap-2 overflow-x-auto pb-1" aria-label="Saved and recent places">
                {places.home && <button type="button" onClick={() => usePlace(places.home!)} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-gray-100 px-3 text-xs font-semibold"><HomeIcon className="h-3.5 w-3.5" />Home</button>}
                {places.work && <button type="button" onClick={() => usePlace(places.work!)} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-gray-100 px-3 text-xs font-semibold"><Briefcase className="h-3.5 w-3.5" />Work</button>}
                {places.recent.map((r) => <button key={r.label} type="button" onClick={() => usePlace(r)} className="inline-flex h-9 max-w-[12rem] shrink-0 items-center gap-1 rounded-full bg-gray-100 px-3 text-xs font-medium"><Clock className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{r.label}</span></button>)}
              </div>
            )}
            <Button size="xl" block onClick={confirmDestination} disabled={!center || labelLoading}>Confirm destination</Button>
            <p className="text-center text-xs text-gray-500">Save this pin as <button type="button" className="font-semibold underline" onClick={() => savePlace('home')}>Home</button> or <button type="button" className="font-semibold underline" onClick={() => savePlace('work')}>Work</button></p>
          </div>
        )}

        {step === 'ride' && (
          <div className="space-y-3 p-4">
            <div className="space-y-1 text-sm">
              <p className="flex items-center gap-2 truncate"><span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-600" />{pickup?.label}</p>
              <p className="flex items-center gap-2 truncate"><span className="h-2.5 w-2.5 shrink-0 rounded-full bg-red-600" />{destination?.label}</p>
            </div>
            {ridesLoading && <p className="flex items-center gap-2 py-4 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> Measuring the road distance and pricing your trip…</p>}
            {ridesError && <Alert>{ridesError} <button className="font-semibold underline" onClick={() => pickup && destination && loadRides(pickup, destination)}>Try again</button></Alert>}
            {rides && (
              <>
                <p className="text-xs text-gray-500">{Number(rides.trip_km).toFixed(1)} km{rides.trip_minutes ? ` · about ${Math.round(Number(rides.trip_minutes))} min` : ''}
                  {rides.distance_source === 'estimate' && ' · estimated — dispatch will confirm the fare'}</p>

                {showDrivers ? (
                  <section aria-label="Available drivers" className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="font-semibold">Available drivers <span className="text-sm font-normal text-gray-500">({rides.drivers!.length})</span></h2>
                      <button type="button" onClick={fastest} className="inline-flex items-center gap-1 rounded-full bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white" data-testid="fastest">
                        <Zap className="h-3.5 w-3.5" /> Fastest
                      </button>
                    </div>
                    <div className="flex gap-2 overflow-x-auto pb-1">
                      <select value={sort} onChange={(e) => setSort(e.target.value as DriverSort)} aria-label="Sort drivers"
                        className="h-8 shrink-0 rounded-full border-0 bg-gray-100 py-0 pl-3 pr-8 text-xs font-semibold">
                        <option value="eta">Fastest pickup</option><option value="price">Lowest price</option>
                        <option value="rating">Highest rating</option><option value="class">Vehicle class</option>
                      </select>
                      {driverClasses.length > 1 && [['all', 'All'] as [string, string], ...driverClasses].map(([code, name]) => (
                        <button key={code} type="button" onClick={() => setClassFilter(code)} aria-pressed={classFilter === code}
                          className={cx('h-8 shrink-0 rounded-full px-3 text-xs font-semibold', classFilter === code ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-700')}>{name}</button>
                      ))}
                    </div>
                    <ul className="space-y-2" role="radiogroup" aria-label="Choose a driver">
                      {drivers.map((d, i) => {
                        const on = sel?.kind === 'driver' && sel.quote_id === d.quote_id;
                        return (
                          <li key={d.quote_id}>
                            <button type="button" role="radio" aria-checked={on} data-testid={`driver-${i}`}
                              onClick={() => { setSel({ kind: 'driver', quote_id: d.quote_id }); setPassengers((n) => Math.min(n, d.vehicle.seats)); }}
                              className={cx('flex w-full items-center gap-3 rounded-xl p-3 text-left ring-2 transition', on ? 'bg-gray-50 ring-gray-900' : 'ring-gray-100')}>
                              {d.photo_url
                                ? <img src={d.photo_url} alt="" loading="lazy" className="h-12 w-12 shrink-0 rounded-full object-cover" />
                                : <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand-100 text-lg font-bold text-brand-800">{initials(d.first_name)}</span>}
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1 font-semibold">{d.first_name}
                                  {d.verified && <BadgeCheck className="h-4 w-4 text-brand-600" aria-label="Verified driver" />}
                                  <span className="ml-1 inline-flex items-center gap-0.5 text-xs font-medium text-gray-600">
                                    {d.rating ? <><Star className="h-3 w-3 fill-amber-400 text-amber-400" />{Number(d.rating).toFixed(1)}</> : 'New'}
                                    {d.trips > 0 && ` · ${d.trips} trips`}</span>
                                </span>
                                <span className="block truncate text-xs text-gray-600">{[d.vehicle.colour, d.vehicle.make, d.vehicle.model].filter(Boolean).join(' ')}</span>
                                <span className="block text-xs text-gray-500">{d.service_class.name} · {d.vehicle.seats} seats</span>
                              </span>
                              <span className="shrink-0 text-right">
                                <span className="block text-lg font-bold tabular-nums" data-testid={`driver-price-${i}`}>{pgk(d.total)}</span>
                                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700"><Clock className="h-3 w-3" />{d.pickup_minutes} min away</span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {!drivers.length && <p className="text-sm text-gray-500">No {classFilter} drivers right now — try another class.</p>}
                  </section>
                ) : (
                  <>
                    {rides.drivers_note === 'none_available' && (
                      <Alert tone="amber" data-testid="no-drivers">No drivers are free near you right now — we keep checking every 20 seconds.{' '}
                        <button type="button" className="font-semibold underline" disabled={ridesLoading} onClick={() => pickup && destination && loadRides(pickup, destination)} data-testid="check-again">Check again</button>
                        {' '}You can also send a request — IsiFleets will assign the next verified driver and show you who it is — or schedule for later.</Alert>
                    )}
                    {rides.drivers_note === 'scheduled' && <p className="text-sm text-gray-600">Choose your ride. IsiFleets reserves a verified driver for your pickup time and shows you who it is.</p>}
                    {rides.drivers_note === 'no_route' && <Alert tone="amber">We couldn't map the road route right now, so drivers can't be shown. Send a request and dispatch will confirm your fare.</Alert>}
                    <ul className="space-y-2" role="radiogroup" aria-label="Choose a ride">
                      {rides.quotes.map((q) => {
                        const code = q.service_class?.code ?? 'comfort';
                        const t = rideTypes.find((x) => x.code === code);
                        const on = sel?.kind === 'class' && sel.code === code;
                        return (
                          <li key={q.quote_id}>
                            <button type="button" role="radio" aria-checked={on} onClick={() => { setSel({ kind: 'class', code }); setPassengers((n) => Math.min(n, t?.seats ?? 4)); }}
                              className={cx('flex w-full items-center gap-3 rounded-xl p-3 text-left ring-2 transition', on ? 'bg-gray-50 ring-gray-900' : 'ring-gray-100')}>
                              <span className={cx('flex h-11 w-11 shrink-0 items-center justify-center rounded-xl', on ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-700')}>{(t?.seats ?? 4) > 5 ? <Users className="h-6 w-6" /> : <Car className="h-6 w-6" />}</span>
                              <span className="min-w-0 flex-1">
                                <span className="block font-semibold">{q.service_class?.name ?? t?.name}</span>
                                <span className="block truncate text-xs text-gray-500"><Users className="mr-1 inline h-3 w-3" />{t?.seats ?? 4} seats{t?.description ? ` · ${t.description}` : ''}{q.capped ? ' · ICCC max fare' : ''}</span>
                              </span>
                              <span className="text-lg font-bold tabular-nums" data-testid={`price-${code}`}>{pgk(q.total)}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                {quote && (
                  <button type="button" className="text-xs font-semibold text-brand-700 underline" onClick={() => setShowBreakdown((v) => !v)}>
                    {showBreakdown ? 'Hide' : 'How is this price calculated?'}
                  </button>
                )}
                {showBreakdown && quote && <FareQuoteCard quote={quote} compact defaultOpen />}

                {/* Options row */}
                <div className="divide-y divide-gray-100 rounded-xl ring-1 ring-gray-200">
                  <div className="px-3 py-2">
                    <p className="mb-2 flex items-center gap-2 text-sm font-medium"><Banknote className="h-5 w-5 text-emerald-700" /> Payment</p>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Payment method">
                      {customerPayments.map((m) => {
                        const PIcon = PAYMENT_ICONS[m] ?? Banknote; const on = payment === m;
                        return (
                          <button key={m} type="button" role="radio" aria-checked={on} onClick={() => setPayment(m)}
                            className={cx('flex items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-semibold ring-2', on ? 'bg-gray-50 ring-gray-900' : 'ring-gray-100')}>
                            <PIcon className="h-4 w-4 shrink-0" />{PAYMENT_METHODS[m]}
                          </button>
                        );
                      })}
                    </div>
                    {payOnline && (
                      <p className="mt-2 text-xs text-gray-600" data-testid="pay-online-note">
                        You pay {PAYMENT_METHODS[payment].toLowerCase()} in the app once the driver accepts. The driver sets off as soon as your payment is confirmed.
                        {onlineProvider === 'sandbox' && <strong className="ml-1 text-amber-700">TEST MODE — no money is taken.</strong>}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-3 px-3 py-2">
                    <Users className="h-5 w-5 text-gray-600" /><span className="flex-1 text-sm font-medium">Passengers</span>
                    <button type="button" aria-label="Fewer passengers" disabled={passengers <= 1} onClick={() => changePassengers(passengers - 1)} className="rounded-lg bg-gray-100 p-1.5 disabled:opacity-40"><Minus className="h-4 w-4" /></button>
                    <span className="w-6 text-center font-semibold tabular-nums">{passengers}</span>
                    <button type="button" aria-label="More passengers" disabled={passengers >= seatLimit} onClick={() => changePassengers(passengers + 1)} className="rounded-lg bg-gray-100 p-1.5 disabled:opacity-40"><Plus className="h-4 w-4" /></button>
                  </div>
                  <button type="button" onClick={() => setShowNotes((v) => !v)} className="flex w-full items-center gap-3 px-3 py-2 text-left">
                    <NotebookPen className="h-5 w-5 text-gray-600" /><span className="flex-1 text-sm font-medium">Notes for the driver</span>
                    <span className="truncate text-xs text-gray-500">{notes ? notes.slice(0, 24) : 'Add'}</span>
                  </button>
                  {showNotes && <div className="p-3"><Textarea maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Luggage, children, gate colour…" aria-label="Notes" /></div>}
                  <label className="flex items-center gap-3 px-3 py-2">
                    <Users className="h-5 w-5 text-gray-600" /><span className="flex-1 text-sm font-medium">Book for someone else?</span>
                    <input type="checkbox" className="h-5 w-5 accent-brand-600" checked={forOther} onChange={(e) => setForOther(e.target.checked)} />
                  </label>
                  {forOther && (
                    <div className="grid grid-cols-2 gap-2 p-3">
                      <Input placeholder="Passenger name" value={other.name} onChange={(e) => setOther({ ...other, name: e.target.value })} aria-label="Passenger name" />
                      <Input type="tel" placeholder="Passenger mobile" value={other.phone} onChange={(e) => setOther({ ...other, phone: e.target.value })} aria-label="Passenger mobile" />
                    </div>
                  )}
                  {scheduled && (
                    <div className="grid grid-cols-2 gap-2 p-3">
                      <Field label="Pickup date"><Input type="date" min={pngToday()} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
                      <Field label="Time (PNG)"><Input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></Field>
                    </div>
                  )}
                </div>

                {/* Customer details (remembered on this phone) */}
                <div className="grid grid-cols-2 gap-2">
                  <Input big autoComplete="name" placeholder="Your name" value={customer.name} onChange={(e) => setCustomer({ ...customer, name: e.target.value })} aria-label="Your name" />
                  <Input big type="tel" inputMode="tel" autoComplete="tel" placeholder="Mobile, e.g. 7123 4567" value={customer.phone} onChange={(e) => setCustomer({ ...customer, phone: e.target.value })} aria-label="Mobile number" />
                </div>

                {!loc.is_open_now && !scheduled && <Alert tone="amber">{loc.name} dispatch is closed right now — tap the calendar to schedule your ride.</Alert>}
                {pickedDriver && <p className="text-xs text-gray-500">{pickedDriver.first_name} has {Number(options.settings.driver_accept_seconds ?? 30)} seconds to accept. If they can't, you choose another driver — we never swap drivers without asking you.</p>}
                {error && <Alert>{error}</Alert>}
                <div className="flex gap-2">
                  <Button size="xl" className="flex-1" loading={submitting} disabled={price == null || !online || ridesLoading} onClick={confirmRequest} data-testid="request">
                    {!online ? 'Waiting for connection…' : pickedDriver ? <>Request {pickedDriver.first_name} · {pgk(pickedDriver.total)}</> : <>Request ride{price != null ? ` · ${pgk(price)}` : ''}</>}
                  </Button>
                  <button type="button" onClick={() => setScheduled((v) => !v)} aria-pressed={scheduled} aria-label={scheduled ? 'Ride now instead' : 'Schedule for later'}
                    className={cx('flex h-14 w-14 shrink-0 items-center justify-center rounded-xl ring-2', scheduled ? 'bg-gray-900 text-white ring-gray-900' : 'bg-white text-gray-900 ring-gray-900')}>
                    {scheduled ? <X className="h-6 w-6" /> : <CalendarClock className="h-6 w-6" />}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
