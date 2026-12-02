/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'react';
import { Check, Crosshair, Flag, Loader2, MapPin, Search, X } from 'lucide-react';
import { describePin, loadGoogleMaps, searchPlace, type LatLng } from '@/lib/maps';
import { cx } from './ui';

export type PinKind = 'pickup' | 'destination';
export interface Pin { pos: LatLng; label: string }

/**
 * Uber-style pin picker: pickup (green "A") and destination (red "B").
 * - autoLocate: drop the pickup pin on the phone's GPS position as soon as the map opens
 * - tap the map to place the active pin, drag pins to adjust, or search a place
 * - route: road shape from the fare quote (else a dashed straight line between pins)
 * - fullscreen + onClose: full-screen destination picker with a Confirm button
 */
export function MapPicker({ center, pickup, destination, onChange, depot, autoLocate, startActive, route, fullscreen, onClose }: {
  center: LatLng; pickup: Pin | null; destination: Pin | null;
  onChange: (kind: PinKind, pin: Pin) => void; depot?: LatLng | null;
  autoLocate?: boolean; startActive?: PinKind; route?: LatLng[] | null;
  fullscreen?: boolean; onClose?: () => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const g = useRef<any>(null);
  const map = useRef<any>(null);
  const markers = useRef<Record<PinKind, any>>({ pickup: null, destination: null });
  const line = useRef<any>(null);
  const [active, setActive] = useState<PinKind>(startActive ?? (pickup ? 'destination' : 'pickup'));
  const activeRef = useRef(active); activeRef.current = active;
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const triedAuto = useRef(false);

  const place = async (kind: PinKind, pos: LatLng) => {
    onChangeRef.current(kind, { pos, label: 'Finding address…' });
    const label = await describePin(g.current, pos);
    onChangeRef.current(kind, { pos, label });
    if (kind === 'pickup' && !fullscreen) setActive('destination');
  };

  function useGps(quiet = false) {
    if (!('geolocation' in navigator)) { if (!quiet) setError('Location is not available on this phone. Tap the map instead.'); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => { setLocating(false); place('pickup', { lat: p.coords.latitude, lng: p.coords.longitude }); map.current?.setZoom(16); },
      () => { setLocating(false); setError('We couldn’t get your location. Allow location access, or tap the map to set your pickup.'); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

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

  // Pin the phone's location automatically (once) when the map first opens.
  useEffect(() => {
    if (ready && autoLocate && !pickup && !triedAuto.current) { triedAuto.current = true; useGps(true); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, autoLocate]);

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
      for (const p of route ?? []) b.extend(p);
      map.current.fitBounds(b, 60);
    } else if (pickup || destination) map.current.panTo((destination && activeRef.current === 'destination' ? destination : pickup ?? destination)!.pos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, pickup?.pos.lat, pickup?.pos.lng, destination?.pos.lat, destination?.pos.lng, route]);

  // Route line: road shape when available, otherwise a dashed straight line.
  useEffect(() => {
    if (!ready) return;
    const google = g.current;
    line.current?.setMap(null); line.current = null;
    if (!pickup || !destination) return;
    const road = route && route.length > 1;
    line.current = new google.maps.Polyline({
      map: map.current, path: road ? route : [pickup.pos, destination.pos], geodesic: true,
      strokeColor: '#13734D', strokeOpacity: road ? 0.9 : 0, strokeWeight: 5,
      icons: road ? [] : [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.8, strokeColor: '#13734D', scale: 3 }, offset: '0', repeat: '14px' }],
    });
  }, [ready, route, pickup?.pos.lat, pickup?.pos.lng, destination?.pos.lat, destination?.pos.lng]);

  useEffect(() => { if (ready && !pickup && !destination) map.current.setCenter(center); }, [ready, center.lat, center.lng]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const current = active === 'pickup' ? pickup : destination;
  return (
    <div className={cx(fullscreen ? 'fixed inset-0 z-50 flex flex-col bg-white' : 'overflow-hidden rounded-2xl bg-white ring-1 ring-gray-200')}
      role={fullscreen ? 'dialog' : undefined} aria-label={fullscreen ? 'Choose your destination on the map' : undefined}>
      {fullscreen ? (
        <div className="flex items-center gap-2 border-b border-gray-200 p-2">
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-gray-600" aria-label="Close map"><X className="h-5 w-5" /></button>
          <p className="font-semibold">Where are you going?</p>
        </div>
      ) : (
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
      )}
      {/* Not a <form>: this component sits inside the booking form, and nested forms submit the outer one. */}
      <div className={cx('flex gap-2 p-2', !fullscreen && 'order-last')} role="search">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search destination, e.g. Jacksons Airport"
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }} enterKeyHint="search"
          className="h-11 min-w-0 flex-1 rounded-xl border-0 px-3 text-base ring-1 ring-inset ring-gray-300 focus:ring-2 focus:ring-brand-600" aria-label="Search destination" />
        <button type="button" onClick={search} className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-brand-800 text-white" aria-label="Search">
          {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
        </button>
      </div>
      <div className={cx('relative', fullscreen && 'flex-1')}>
        <div ref={el} className={cx('w-full bg-gray-100', fullscreen ? 'h-full min-h-[300px]' : 'h-[46vh] max-h-[420px] min-h-[260px]')} data-testid="map" />
        {!ready && <div className="absolute inset-0 flex items-center justify-center text-sm text-gray-500"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading map…</div>}
        {!fullscreen && (
          <button type="button" onClick={() => useGps()} className="absolute bottom-3 left-3 inline-flex h-11 items-center gap-2 rounded-full bg-white px-4 text-sm font-semibold text-brand-800 shadow-lg ring-1 ring-gray-200">
            {locating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Crosshair className="h-4 w-4" />} {locating ? 'Finding you…' : 'Use my location'}
          </button>
        )}
        <p className="pointer-events-none absolute inset-x-0 top-2 mx-auto w-max max-w-[90%] rounded-full bg-black/70 px-3 py-1 text-center text-xs font-medium text-white">
          {locating ? 'Finding your location…' : `Tap the map to set your ${active === 'pickup' ? 'pickup point' : 'destination'}`}
        </p>
      </div>
      {error && ready && <p className="px-3 py-2 text-xs text-amber-800">{error}</p>}
      {fullscreen && (
        <div className="border-t border-gray-200 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <p className="mb-2 min-h-[1.25rem] truncate text-sm text-gray-700">{current ? <><Flag className="mr-1 inline h-4 w-4 text-red-600" />{current.label}</> : 'Tap the map where you want to go'}</p>
          <button type="button" disabled={!destination} onClick={onClose}
            className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-brand-800 text-lg font-semibold text-white disabled:opacity-50">
            <Check className="h-5 w-5" /> Confirm destination
          </button>
        </div>
      )}
    </div>
  );
}
