/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'react';
import { Crosshair, Flag, Loader2, MapPin, Search } from 'lucide-react';
import { describePin, loadGoogleMaps, searchPlace, type LatLng } from '@/lib/maps';
import { cx } from './ui';

export type PinKind = 'pickup' | 'destination';
export interface Pin { pos: LatLng; label: string }

/**
 * Uber-style pin picker: pickup (green) and destination (red).
 * Tap the map to place the active pin, drag pins to adjust, use GPS for pickup,
 * or search a place name for the destination.
 */
export function MapPicker({ center, pickup, destination, onChange, depot }: {
  center: LatLng; pickup: Pin | null; destination: Pin | null;
  onChange: (kind: PinKind, pin: Pin) => void; depot?: LatLng | null;
}) {
  const el = useRef<HTMLDivElement>(null);
  const g = useRef<any>(null);
  const map = useRef<any>(null);
  const markers = useRef<Record<PinKind, any>>({ pickup: null, destination: null });
  const [active, setActive] = useState<PinKind>(pickup ? 'destination' : 'pickup');
  const activeRef = useRef(active); activeRef.current = active;
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);

  const place = async (kind: PinKind, pos: LatLng) => {
    onChangeRef.current(kind, { pos, label: 'Finding address…' });
    const label = await describePin(g.current, pos);
    onChangeRef.current(kind, { pos, label });
    if (kind === 'pickup') setActive('destination');
  };

  useEffect(() => {
    let cancelled = false;
    loadGoogleMaps().then((google) => {
      if (cancelled || !el.current) return;
      g.current = google;
      map.current = new google.maps.Map(el.current, {
        center, zoom: 13, gestureHandling: 'greedy', disableDefaultUI: true, zoomControl: true, clickableIcons: false,
      });
      map.current.addListener('click', (e: any) => place(activeRef.current, { lat: e.latLng.lat(), lng: e.latLng.lng() }));
      if (depot) new google.maps.Marker({ map: map.current, position: depot, title: 'IsiFleets depot',
        icon: { path: google.maps.SymbolPath.CIRCLE, scale: 5, fillColor: '#103C2E', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 } });
      setReady(true);
    }).catch((e) => setError(e.message));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep markers in sync with props
  useEffect(() => {
    if (!ready) return;
    const google = g.current;
    for (const kind of ['pickup', 'destination'] as PinKind[]) {
      const pin = kind === 'pickup' ? pickup : destination;
      let m = markers.current[kind];
      if (!pin) { m?.setMap(null); markers.current[kind] = null; continue; }
      if (!m) {
        m = new google.maps.Marker({
          map: map.current, position: pin.pos, draggable: true, title: kind === 'pickup' ? 'Pickup' : 'Destination',
          label: { text: kind === 'pickup' ? 'A' : 'B', color: '#fff', fontWeight: '700' },
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 13, fillColor: kind === 'pickup' ? '#13734D' : '#DC2626', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3 },
        });
        m.addListener('dragend', (e: any) => place(kind, { lat: e.latLng.lat(), lng: e.latLng.lng() }));
        markers.current[kind] = m;
      } else m.setPosition(pin.pos);
    }
    if (pickup && destination) {
      const b = new google.maps.LatLngBounds();
      b.extend(pickup.pos); b.extend(destination.pos);
      map.current.fitBounds(b, 60);
    } else if (pickup || destination) map.current.panTo((pickup ?? destination)!.pos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, pickup?.pos.lat, pickup?.pos.lng, destination?.pos.lat, destination?.pos.lng]);

  useEffect(() => { if (ready) map.current.setCenter(center); }, [ready, center.lat, center.lng]);

  function useGps() {
    if (!('geolocation' in navigator)) { setError('Location is not available on this phone'); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => { setLocating(false); place('pickup', { lat: p.coords.latitude, lng: p.coords.longitude }); map.current?.setZoom(16); },
      () => { setLocating(false); setError('Could not get your location. Allow location access, or tap the map.'); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  async function search() {
    if (!query.trim() || !g.current) return;
    setSearching(true);
    const r = await searchPlace(g.current, query.trim(), center);
    setSearching(false);
    if (!r) { setError(`No match for “${query}”. Tap the map to drop the pin instead.`); return; }
    setError(null);
    onChangeRef.current('destination', r);
    setActive('destination');
  }

  if (error && !ready) return <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">{error} You can still type addresses below.</p>;

  return (
    <div className="overflow-hidden rounded-2xl bg-white ring-1 ring-gray-200">
      <div className="grid grid-cols-2 gap-2 p-2">
        {(['pickup', 'destination'] as PinKind[]).map((k) => (
          <button key={k} type="button" onClick={() => setActive(k)} aria-pressed={active === k}
            className={cx('flex h-11 items-center justify-center gap-2 rounded-xl text-sm font-semibold ring-2 transition',
              active === k ? (k === 'pickup' ? 'bg-emerald-50 text-emerald-800 ring-emerald-600' : 'bg-red-50 text-red-800 ring-red-500') : 'bg-white text-gray-600 ring-gray-200')}>
            {k === 'pickup' ? <MapPin className="h-4 w-4" /> : <Flag className="h-4 w-4" />}
            {k === 'pickup' ? (pickup ? 'Move pickup' : 'Set pickup') : (destination ? 'Move destination' : 'Set destination')}
          </button>
        ))}
      </div>
      <div className="relative">
        <div ref={el} className="h-[46vh] max-h-[420px] min-h-[260px] w-full bg-gray-100" data-testid="map" />
        {!ready && <div className="absolute inset-0 flex items-center justify-center text-sm text-gray-500"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading map…</div>}
        <button type="button" onClick={useGps} className="absolute bottom-3 left-3 inline-flex h-11 items-center gap-2 rounded-full bg-white px-4 text-sm font-semibold text-brand-800 shadow-lg ring-1 ring-gray-200">
          {locating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Crosshair className="h-4 w-4" />} Use my location
        </button>
        <p className="pointer-events-none absolute inset-x-0 top-2 mx-auto w-max max-w-[90%] rounded-full bg-black/70 px-3 py-1 text-center text-xs font-medium text-white">
          Tap the map to set your {active === 'pickup' ? 'pickup point' : 'destination'}
        </p>
      </div>
      {/* Not a <form>: this component sits inside the booking form, and nested forms submit the outer one. */}
      <div className="flex gap-2 p-2" role="search">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search destination, e.g. Jacksons Airport"
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }} enterKeyHint="search"
          className="h-11 min-w-0 flex-1 rounded-xl border-0 px-3 text-base ring-1 ring-inset ring-gray-300 focus:ring-2 focus:ring-brand-600" aria-label="Search destination" />
        <button type="button" onClick={search} className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-brand-800 text-white" aria-label="Search">
          {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
        </button>
      </div>
      {error && ready && <p className="px-3 pb-3 text-xs text-amber-800">{error}</p>}
    </div>
  );
}
