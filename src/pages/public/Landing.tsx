import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight, Banknote, CalendarClock, Car, ChevronDown, Clock, CreditCard, Fuel, Link2, Loader2, MapPin,
  MessageCircle, Navigation, Plane, QrCode, Route, Satellite, ShieldCheck, Smartphone, Square, Timer,
} from 'lucide-react';
import { useQuery } from '@/hooks/useQuery';
import { cachedBookingOptions, getBookingOptions, recentBookings } from '@/lib/publicApi';
import { mapsEnabled } from '@/lib/maps';
import { pgk, pngDate, waLink } from '@/lib/format';
import { cx } from '@/components/ui';
import type { PublicLocation } from '@/lib/types';

const SERVICES = [
  { icon: Car, title: 'Ride', tag: 'Go now', text: 'Pin your pickup and destination, see your fare, and a managed IsiFleets driver comes to you.',
    points: ['Upfront fare in PGK', 'Registered vehicles', 'Booking reference for every trip'] },
  { icon: CalendarClock, title: 'Reserve', tag: 'Plan ahead', text: 'Book a pickup for later — work, school, meetings or an early flight.',
    points: ['Choose date and time', 'Driver assigned in advance', 'Track your booking'] },
  { icon: Plane, title: 'Airport transfer', tag: 'Jacksons & Boram', text: 'To or from the airport with room for luggage. Larger vehicles for families and groups.',
    points: ['Vans for groups', 'Book for someone else', 'Meet at arrivals'] },
  { icon: Timer, title: 'Hire', tag: 'By the hour or day', text: 'A vehicle with a driver for errands, business days, tours and events.',
    points: ['Hourly or daily', 'Multiple stops', 'Corporate accounts'] },
];
const PAYMENTS = [
  { icon: CreditCard, label: 'Visa / Mastercard' }, { icon: Smartphone, label: 'Mobile / internet banking' },
  { icon: QrCode, label: 'Kina Bank QR' }, { icon: Link2, label: 'BSP payment link' }, { icon: Banknote, label: 'Cash' },
];
const FAQ = [
  ['How is my fare calculated?', 'By the road distance Google Maps measures for your trip, this month’s ICCC fuel price for your town, the vehicle’s fuel use and running costs, plus a small share of our drivers’ daily commute and an allowance for unforeseen costs. Fares never exceed the ICCC-approved maximum taxi fare.'],
  ['Do I need an account or an app?', 'No. Book on this website on any phone. Add it to your home screen for one-tap booking. You get a booking reference and a tracking link.'],
  ['How do I pay?', 'Visa or Mastercard, mobile or internet banking transfer, Kina Bank QR, a BSP payment link, or cash. After booking we show you exactly how to pay for the method you chose.'],
  ['What if my trip goes outside the city?', 'Your fare includes the driver’s drive back to base for out-of-town trips. You see this in the price before you book.'],
  ['Can I book for someone else?', 'Yes — choose “Book for someone else?” and enter the passenger’s name and number.'],
  ['Which towns do you serve?', 'Port Moresby and Wewak today, with more towns coming.'],
];

export default function Landing() {
  const navigate = useNavigate();
  const { data } = useQuery(async () => getBookingOptions().catch(() => cachedBookingOptions() ?? { locations: [], settings: {} }), []);
  const locations = data?.locations ?? [];
  const [locId, setLocId] = useState<string | null>(null);
  const loc: PublicLocation | undefined = locations.find((l) => l.id === locId) ?? locations[0];
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [gps, setGps] = useState<'idle' | 'locating' | 'ok' | 'denied'>('idle');
  const [pos, setPos] = useState<{ lat: number; lng: number } | null>(null);
  const s = (data?.settings ?? {}) as Record<string, string | null>;
  const recent = recentBookings();
  const mapFlow = mapsEnabled && locations.some((l) => l.distance_pricing && l.center_lat != null);

  const locate = () => new Promise<{ lat: number; lng: number } | null>((resolve) => {
    if (pos) return resolve(pos);
    if (!('geolocation' in navigator)) { setGps('denied'); return resolve(null); }
    setGps('locating');
    navigator.geolocation.getCurrentPosition(
      (p) => { const v = { lat: p.coords.latitude, lng: p.coords.longitude }; setPos(v); setGps('ok'); resolve(v); },
      () => { setGps('denied'); resolve(null); }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });

  async function startBooking() {
    if (!mapFlow) { navigate(loc ? `/book?location=${loc.code}` : '/book'); return; }
    const p = await locate();
    navigate('/book', { state: { locationId: loc?.id, scheduled: when === 'later',
      pickup: p ? { pos: p, label: 'Current location' } : undefined } });
  }

  const fuelNote = useMemo(() => loc?.fuel?.petrol
    ? `Petrol ${pgk(loc.fuel.petrol)}/L · Diesel ${pgk(loc.fuel.diesel)}/L` : null, [loc]);

  return (
    <div>
      {/* ---------------- Hero with booking box ---------------- */}
      <section id="ride" className="relative overflow-hidden bg-brand-900 text-white">
        <div className="pointer-events-none absolute inset-0 opacity-30 [background:radial-gradient(60%_60%_at_80%_20%,#13734D_0%,transparent_70%),radial-gradient(40%_50%_at_10%_90%,#b7791f55_0%,transparent_70%)]" />
        <div className="relative mx-auto grid max-w-6xl gap-10 px-4 py-10 md:py-16 lg:grid-cols-2">
          <div>
            <div className="flex items-center gap-2 text-sm">
              <MapPin className="h-4 w-4 text-amber-400" />
              <label className="relative inline-flex items-center">
                <span className="sr-only">Town</span>
                <select value={loc?.id ?? ''} onChange={(e) => setLocId(e.target.value)} aria-label="Town"
                  className="appearance-none border-0 bg-transparent p-0 pr-5 font-semibold text-white underline decoration-amber-400 underline-offset-4 focus:ring-0">
                  {locations.map((l) => <option key={l.id} value={l.id} className="text-ink">{l.name}</option>)}
                </select>
                <ChevronDown className="pointer-events-none absolute right-0 h-4 w-4" />
              </label>
              {loc && <span className={cx('ml-2 rounded-full px-2 py-0.5 text-xs font-semibold', loc.is_open_now ? 'bg-emerald-500/20 text-emerald-200' : 'bg-amber-500/20 text-amber-200')}>
                {loc.is_open_now ? 'Taking bookings now' : 'Closed now — book ahead'}</span>}
            </div>
            <h1 className="mt-4 text-4xl font-extrabold leading-tight tracking-tight sm:text-5xl">
              Go anywhere in <span className="text-amber-400">{loc?.name ?? 'PNG'}</span>
            </h1>
            <p className="mt-3 max-w-md text-emerald-50/90">Pin your pickup and drop-off on the map and see your fare in PGK before you book. Managed drivers, registered vehicles, one booking centre.</p>

            {/* Booking box */}
            <div className="mt-6 max-w-md rounded-2xl bg-white p-4 text-ink shadow-2xl">
              <div className="mb-3 inline-flex rounded-full bg-gray-100 p-1 text-sm font-semibold" role="tablist" aria-label="When">
                {(['now', 'later'] as const).map((w) => (
                  <button key={w} type="button" role="tab" aria-selected={when === w} onClick={() => setWhen(w)}
                    className={cx('flex items-center gap-1.5 rounded-full px-3 py-1.5', when === w ? 'bg-white shadow' : 'text-gray-600')}>
                    {w === 'now' ? <Clock className="h-4 w-4" /> : <CalendarClock className="h-4 w-4" />}{w === 'now' ? 'Pick-up now' : 'Schedule'}
                  </button>
                ))}
              </div>
              <div className="relative space-y-2">
                <span className="absolute left-[21px] top-8 h-8 w-0.5 bg-gray-300" aria-hidden />
                <button type="button" onClick={() => locate()} className="flex h-14 w-full items-center gap-3 rounded-xl bg-gray-100 px-4 text-left">
                  <span className="h-3 w-3 shrink-0 rounded-full bg-gray-900 ring-4 ring-gray-300" />
                  <span className="flex-1">
                    <span className="block text-xs text-gray-500">Pick-up location</span>
                    <span className="block font-semibold">{gps === 'ok' ? 'Current location' : gps === 'locating' ? 'Finding you…' : gps === 'denied' ? 'Choose on the map' : 'Use my current location'}</span>
                  </span>
                  {gps === 'locating' ? <Loader2 className="h-5 w-5 animate-spin" /> : <Navigation className={cx('h-5 w-5', gps === 'ok' && 'fill-gray-900')} />}
                </button>
                <button type="button" onClick={startBooking} className="flex h-14 w-full items-center gap-3 rounded-xl bg-gray-100 px-4 text-left" data-testid="dropoff">
                  <Square className="h-3 w-3 shrink-0 fill-gray-900" />
                  <span className="flex-1">
                    <span className="block text-xs text-gray-500">Drop-off location</span>
                    <span className="block font-semibold text-gray-600">Where to? Pin it on the map</span>
                  </span>
                  <Satellite className="h-5 w-5 text-gray-500" />
                </button>
              </div>
              <button type="button" onClick={startBooking} className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-800 font-semibold text-white hover:bg-brand-900">
                See prices <ArrowRight className="h-4 w-4" />
              </button>
              {fuelNote && <p className="mt-2 flex items-center gap-1.5 text-xs text-gray-500"><Fuel className="h-3.5 w-3.5" /> This month’s ICCC fuel price: {fuelNote}</p>}
            </div>

            <div className="mt-6 flex flex-wrap gap-4 text-sm">
              {[[ShieldCheck, 'Managed drivers'], [Route, 'Fair, fuel-based fares'], [Satellite, 'Satellite pin drop']].map(([I, t]) => {
                const Icon = I as typeof Car;
                return <span key={t as string} className="flex items-center gap-2"><span className="rounded-lg bg-white/10 p-1.5"><Icon className="h-4 w-4 text-amber-400" /></span>{t as string}</span>;
              })}
              {s.company_whatsapp && <a href={waLink(s.company_whatsapp, 'Hello IsiFleets, I would like to book a ride.')} target="_blank" rel="noreferrer"
                className="flex items-center gap-2"><span className="rounded-lg bg-white/10 p-1.5"><MessageCircle className="h-4 w-4 text-emerald-300" /></span>WhatsApp us</a>}
            </div>
          </div>

          {/* Phone mock-up: shows how booking looks (illustrative) */}
          <div className="hidden justify-center lg:flex" aria-hidden>
            <div className="w-72 rounded-[2.5rem] border-[10px] border-gray-900 bg-gray-900 shadow-2xl">
              <div className="overflow-hidden rounded-[1.8rem] bg-white text-ink">
                <div className="relative h-64 bg-[linear-gradient(135deg,#2f4f3a_0%,#3c6b4c_40%,#5b7f5f_60%,#2c4535_100%)]">
                  <div className="absolute inset-0 opacity-40 [background:repeating-linear-gradient(30deg,transparent_0_18px,#ffffff22_18px_19px),repeating-linear-gradient(120deg,transparent_0_26px,#ffffff1a_26px_27px)]" />
                  <svg viewBox="0 0 280 256" className="absolute inset-0 h-full w-full"><path d="M60 190 C 100 170, 110 120, 150 110 S 210 70, 225 55" stroke="#FACC15" strokeWidth="6" fill="none" strokeLinecap="round" /></svg>
                  <span className="absolute left-[48px] top-[178px] flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-emerald-600 text-xs font-bold text-white">A</span>
                  <span className="absolute left-[212px] top-[42px] flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-red-600 text-xs font-bold text-white">B</span>
                </div>
                <div className="space-y-2 p-3">
                  <p className="text-sm font-bold">Choose a ride</p>
                  {['Sedan', 'SUV', 'Van'].map((c, i) => (
                    <div key={c} className={cx('flex items-center gap-2 rounded-xl p-2 ring-2', i === 0 ? 'ring-gray-900' : 'ring-gray-100')}>
                      <Car className="h-5 w-5" /><span className="flex-1 text-xs font-semibold">IsiFleets {c}</span>
                      <span className="text-xs font-bold text-gray-500">PGK ··</span>
                    </div>
                  ))}
                  <div className="rounded-xl bg-gray-900 py-2 text-center text-xs font-bold text-white">Confirm request</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {recent.length > 0 && (
        <section className="mx-auto max-w-6xl px-4 pt-8">
          <h2 className="text-sm font-semibold text-gray-700">Your recent bookings on this phone</h2>
          <ul className="mt-2 flex flex-wrap gap-2">
            {recent.map((r) => (
              <li key={r.token}><Link to={`/track/${r.token}`} className="inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-sm font-medium shadow-sm ring-1 ring-gray-200 hover:ring-brand-600">
                {r.reference} <span className="text-gray-500">· {r.location}</span></Link></li>
            ))}
          </ul>
        </section>
      )}

      {/* ---------------- Services ---------------- */}
      <section id="services" className="mx-auto max-w-6xl px-4 py-14">
        <p className="text-center text-xs font-bold uppercase tracking-widest text-amber-600">Our services</p>
        <h2 className="mt-1 text-center text-3xl font-bold">What you can do with IsiFleets</h2>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {SERVICES.map((v) => (
            <div key={v.title} className="flex flex-col rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
              <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-50 text-brand-700"><v.icon className="h-6 w-6" /></span>
              <p className="mt-3 text-lg font-bold">{v.title}</p>
              <p className="text-sm font-semibold text-amber-600">{v.tag}</p>
              <p className="mt-2 text-sm text-gray-600">{v.text}</p>
              <ul className="mt-3 space-y-1 text-sm text-gray-700">{v.points.map((p) => <li key={p} className="flex gap-2"><span className="text-brand-600">✓</span>{p}</li>)}</ul>
              <button type="button" onClick={startBooking} className="mt-auto pt-4 text-left text-sm font-semibold text-brand-700 hover:underline">Book now →</button>
            </div>
          ))}
        </div>
      </section>

      {/* ---------------- Fair pricing ---------------- */}
      <section id="pricing" className="bg-white">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-14 lg:grid-cols-2">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-amber-600">Fair pricing</p>
            <h2 className="mt-1 text-3xl font-bold">Fares that follow the fuel price — not guesswork</h2>
            <p className="mt-3 text-gray-600">Every fare is worked out the same way, and you see it before you book.</p>
            <ol className="mt-5 space-y-3 text-sm">
              {[
                ['Real road distance', 'Google Maps measures the drive from your pickup pin to your drop-off pin.'],
                ['This month’s fuel price', 'We use the ICCC fuel price for your town, updated every month, and the vehicle’s fuel use.'],
                ['Driver commute share', 'Our drivers start from the depot each day; a small share of that drive is spread across the day’s trips.'],
                ['Unforeseen costs', 'A small allowance for traffic, detours and road conditions. Out-of-town trips include the drive back.'],
                ['Never above the legal maximum', 'Fares are capped at the ICCC-approved maximum taxi fare.'],
              ].map(([t, d], i) => (
                <li key={t} className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-800 text-xs font-bold text-white">{i + 1}</span>
                  <span><strong className="block text-ink">{t}</strong><span className="text-gray-600">{d}</span></span></li>
              ))}
            </ol>
          </div>
          <div className="space-y-3 self-center">
            {locations.filter((l) => l.fuel?.petrol).map((l) => (
              <div key={l.id} className="rounded-2xl bg-brand-900 p-5 text-white" data-testid={`fuel-${l.code}`}>
                <p className="flex items-center gap-2 text-sm text-emerald-100"><Fuel className="h-4 w-4 text-amber-400" /> {l.name} · ICCC fuel price{l.fuel?.effective_from ? ` from ${pngDate(l.fuel.effective_from)}` : ''}</p>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <div><p className="text-xs text-emerald-200">Petrol</p><p className="text-2xl font-bold">{pgk(l.fuel?.petrol)}<span className="text-sm font-normal">/L</span></p></div>
                  <div><p className="text-xs text-emerald-200">Diesel</p><p className="text-2xl font-bold">{pgk(l.fuel?.diesel)}<span className="text-sm font-normal">/L</span></p></div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- How to book ---------------- */}
      <section className="mx-auto max-w-6xl px-4 py-14">
        <h2 className="text-3xl font-bold">How to book a ride</h2>
        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          {[
            ['Pin your pickup', 'Your phone’s location is used. Move the map to adjust and add a landmark.'],
            ['Pin your drop-off', 'Tap “Where to?”, search or move the satellite map to the exact spot, and confirm.'],
            ['Choose a ride & pay', 'Pick a vehicle, see its price in PGK, choose how to pay, and confirm. Track your driver.'],
          ].map(([t, d], i) => (
            <div key={t} className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
              <p className="text-4xl font-extrabold text-amber-500">{i + 1}</p>
              <p className="mt-2 font-bold">{t}</p><p className="mt-1 text-sm text-gray-600">{d}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ---------------- Payments ---------------- */}
      <section id="pay" className="bg-white">
        <div className="mx-auto max-w-6xl px-4 py-12">
          <h2 className="text-center text-2xl font-bold">Pay your way</h2>
          <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-5">
            {PAYMENTS.map((p) => (
              <div key={p.label} className="flex flex-col items-center gap-2 rounded-2xl bg-gray-50 p-4 text-center text-sm font-semibold ring-1 ring-gray-200">
                <p.icon className="h-7 w-7 text-brand-700" />{p.label}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- Drive with us ---------------- */}
      <section id="drive" className="mx-auto max-w-6xl px-4 py-14">
        <div className="grid gap-4 md:grid-cols-2">
          {[
            ['Drive with IsiFleets', 'Professional drivers with a clean licence — earn with a managed fleet, steady bookings and a clear daily record.', 'Hello IsiFleets, I would like to apply to drive.'],
            ['Own a vehicle?', 'Put your vehicle under IsiFleets management. We handle drivers, bookings and collections; you get clear revenue statements.', 'Hello IsiFleets, I would like to put my vehicle under management.'],
          ].map(([t, d, msg]) => (
            <div key={t} className="rounded-2xl bg-brand-900 p-6 text-white">
              <p className="text-xl font-bold">{t}</p><p className="mt-2 text-sm text-emerald-50/90">{d}</p>
              {t === 'Drive with IsiFleets'
                ? <Link to="/drive/apply" className="mt-4 inline-flex items-center gap-2 rounded-full bg-amber-400 px-4 py-2 text-sm font-bold text-brand-900" data-testid="apply-link">Apply to drive</Link>
                : s.company_whatsapp
                ? <a href={waLink(s.company_whatsapp, msg)} target="_blank" rel="noreferrer" className="mt-4 inline-flex items-center gap-2 rounded-full bg-amber-400 px-4 py-2 text-sm font-bold text-brand-900"><MessageCircle className="h-4 w-4" /> Talk to us on WhatsApp</a>
                : s.company_phone && <p className="mt-4 text-sm font-semibold">Call {s.company_phone}</p>}
            </div>
          ))}
        </div>
      </section>

      {/* ---------------- FAQ ---------------- */}
      <section id="faq" className="bg-white">
        <div className="mx-auto max-w-3xl px-4 py-14">
          <h2 className="text-center text-3xl font-bold">Questions</h2>
          <div className="mt-6 divide-y divide-gray-200 rounded-2xl ring-1 ring-gray-200">
            {FAQ.map(([q, a]) => (
              <details key={q} className="group p-4">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold">{q}<ChevronDown className="h-4 w-4 transition group-open:rotate-180" /></summary>
                <p className="mt-2 text-sm text-gray-600">{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
