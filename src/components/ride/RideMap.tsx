/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'react';
import { Layers, Loader2, LocateFixed } from 'lucide-react';
import { loadGoogleMaps, type LatLng } from '@/lib/maps';
import { cx } from '../ui';

export type MapType = 'hybrid' | 'roadmap';
const TYPE_KEY = 'isd.mapType';
export function savedMapType(): MapType {
  try { return localStorage.getItem(TYPE_KEY) === 'roadmap' ? 'roadmap' : 'hybrid'; } catch { return 'hybrid'; }
}

/**
 * Full-bleed Google map for the booking flow.
 * - Satellite with labels ("hybrid") by default; toggle to the normal map (saves data).
 * - centerPin: a pin fixed in the middle of the screen; the customer moves the MAP under it.
 *   onCenterChange fires when the map stops moving (Google's "idle" event).
 * - pickup / destination markers, the road route and the phone's blue location dot.
 */
export function RideMap({ initialCenter, focus, centerPin, pinLabel, onCenterChange, pickup, destination, route, myLocation, onLocate, locating, cars, driver, fit = true }: {
  initialCenter: LatLng;
  focus?: { pos: LatLng; zoom?: number; key: number } | null;   // pan here when key changes
  centerPin?: 'pickup' | 'destination' | null;
  pinLabel?: string;
  onCenterChange?: (pos: LatLng) => void;
  pickup?: LatLng | null; destination?: LatLng | null;
  route?: LatLng[] | null;
  myLocation?: LatLng | null;
  onLocate?: () => void; locating?: boolean;
  cars?: LatLng[];              // approximate positions of free cars (~1 km grid)
  driver?: LatLng | null;       // the assigned driver's live position
  fit?: boolean;                // fit the map to pickup/destination when shown
}) {
  const el = useRef<HTMLDivElement>(null);
  const g = useRef<any>(null);
  const map = useRef<any>(null);
  const objs = useRef<{ pickup?: any; destination?: any; me?: any; line?: any; driver?: any; cars?: any[] }>({});
  const onCenterRef = useRef(onCenterChange); onCenterRef.current = onCenterChange;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [type, setType] = useState<MapType>(savedMapType);

  useEffect(() => {
    let cancelled = false;
    loadGoogleMaps().then((google) => {
      if (cancelled || !el.current) return;
      g.current = google;
      map.current = new google.maps.Map(el.current, {
        center: initialCenter, zoom: 16, mapTypeId: type, gestureHandling: 'greedy', disableDefaultUI: true,
        clickableIcons: false, tilt: 0,
      });
      map.current.addListener('idle', () => {
        const c = map.current.getCenter();
        if (c) onCenterRef.current?.({ lat: c.lat(), lng: c.lng() });
      });
      setReady(true);
    }).catch((e) => setError(e.message));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!ready) return;
    map.current.setMapTypeId(type);
    try { localStorage.setItem(TYPE_KEY, type); } catch { /* ignore */ }
  }, [ready, type]);

  useEffect(() => {
    if (ready && focus) { map.current.panTo(focus.pos); if (focus.zoom) map.current.setZoom(focus.zoom); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, focus?.key]);

  // Static markers, blue dot and route
  useEffect(() => {
    if (!ready) return;
    const google = g.current; const o = objs.current;
    const pin = (kind: 'pickup' | 'destination', pos: LatLng | null | undefined) => {
      o[kind]?.setMap(null); o[kind] = null;
      if (!pos || centerPin === kind) return;
      o[kind] = new google.maps.Marker({
        map: map.current, position: pos, title: kind === 'pickup' ? 'Pickup' : 'Destination', zIndex: 5,
        label: { text: kind === 'pickup' ? 'A' : 'B', color: '#fff', fontWeight: '700' },
        icon: { path: google.maps.SymbolPath.CIRCLE, scale: 13, fillColor: kind === 'pickup' ? '#13734D' : '#DC2626', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3 },
      });
    };
    pin('pickup', pickup); pin('destination', destination);
    o.me?.setMap(null); o.me = null;
    if (myLocation) o.me = new google.maps.Marker({ map: map.current, position: myLocation, title: 'You are here', zIndex: 4,
      icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: '#2563EB', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3 } });
    o.line?.setMap(null); o.line = null;
    if (pickup && destination && !centerPin) {
      const road = route && route.length > 1;
      o.line = new google.maps.Polyline({
        map: map.current, path: road ? route : [pickup, destination], geodesic: true, zIndex: 3,
        strokeColor: '#FACC15', strokeOpacity: road ? 1 : 0, strokeWeight: 6,
        icons: road ? [] : [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, strokeColor: '#FACC15', scale: 3 }, offset: '0', repeat: '14px' }],
      });
      const b = new google.maps.LatLngBounds();
      b.extend(pickup); b.extend(destination);
      for (const p of route ?? []) b.extend(p);
      if (fit) map.current.fitBounds(b, { top: 80, bottom: 40, left: 40, right: 40 });
    }
  }, [ready, pickup?.lat, pickup?.lng, destination?.lat, destination?.lng, route, myLocation?.lat, myLocation?.lng, centerPin]); // eslint-disable-line react-hooks/exhaustive-deps

  // Free cars (approximate, ~1 km) and the assigned driver (exact, pointing the way it is driving)
  const lastDriver = useRef<{ pos: LatLng; heading: number } | null>(null);
  useEffect(() => {
    if (!ready) return;
    const google = g.current; const o = objs.current;
    for (const m of o.cars ?? []) m.setMap(null);
    o.cars = (cars ?? []).map((c, i) => new google.maps.Marker({ map: map.current, position: c, title: 'Available car nearby (approximate)', zIndex: 4, clickable: false,
      icon: carIcon(google, CAR_FREE, 30, (i * 67) % 360) }));
    o.driver?.setMap(null); o.driver = null;
    if (driver) {
      const prev = lastDriver.current;
      const moved = prev && (Math.abs(prev.pos.lat - driver.lat) > 1e-5 || Math.abs(prev.pos.lng - driver.lng) > 1e-5);
      const heading = moved ? bearing(prev!.pos, driver) : prev?.heading ?? 0;
      lastDriver.current = { pos: driver, heading };
      o.driver = new google.maps.Marker({ map: map.current, position: driver, title: 'Your driver', zIndex: 6, icon: carIcon(google, CAR_MINE, 44, heading) });
    }
  }, [ready, JSON.stringify(cars ?? []), driver?.lat, driver?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <div className="flex h-full items-center justify-center bg-gray-100 p-6 text-center text-sm text-gray-600">{error}</div>;

  return (
    <div className="relative h-full w-full">
      <div ref={el} className="h-full w-full bg-gray-800" data-testid="map" />
      {!ready && <div className="absolute inset-0 flex items-center justify-center text-sm text-white"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading map…</div>}

      {centerPin && (
        <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-full" data-testid="center-pin">
          {pinLabel && (
            <div className="mb-1 max-w-[70vw] -translate-y-1 truncate whitespace-nowrap rounded-full bg-gray-900 px-3 py-1.5 text-center text-xs font-semibold text-white shadow-lg">
              {pinLabel}
            </div>
          )}
          <div className="mx-auto flex w-max flex-col items-center">
            <span className={cx('h-5 w-5 rounded-full border-[3px] border-white shadow-md', centerPin === 'pickup' ? 'bg-emerald-600' : 'bg-red-600')} />
            <span className="h-5 w-0.5 bg-gray-900" />
            <span className="h-1.5 w-1.5 rounded-full bg-gray-900/60" />
          </div>
        </div>
      )}

      <div className="absolute right-3 top-3 flex flex-col gap-2">
        {onLocate && (
          <button type="button" onClick={onLocate} aria-label="Go to my location"
            className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-brand-800 shadow-lg">
            {locating ? <Loader2 className="h-5 w-5 animate-spin" /> : <LocateFixed className="h-5 w-5" />}
          </button>
        )}
        <button type="button" onClick={() => setType((t) => (t === 'hybrid' ? 'roadmap' : 'hybrid'))}
          aria-label={type === 'hybrid' ? 'Switch to map view' : 'Switch to satellite view'}
          className="flex h-11 w-11 flex-col items-center justify-center rounded-full bg-white text-[9px] font-bold uppercase text-brand-800 shadow-lg">
          <Layers className="h-4 w-4" />{type === 'hybrid' ? 'Map' : 'Sat'}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Top-down car icon (original artwork), rotated to the direction of travel.
const CAR_FREE = { body: '#1F2937', glass: '#9CA3AF', light: '#F9FAFB' };
const CAR_MINE = { body: '#13734D', glass: '#D1FAE5', light: '#FACC15' };
function carSvg(c: typeof CAR_FREE, rotate: number) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
<g transform="rotate(${Math.round(rotate)} 24 24)">
<ellipse cx="24" cy="25" rx="11" ry="20" fill="#000" opacity="0.25"/>
<rect x="14" y="5" width="20" height="38" rx="8" fill="${c.body}" stroke="#fff" stroke-width="2"/>
<path d="M17 15 Q24 11 31 15 L30 21 L18 21 Z" fill="${c.glass}"/>
<path d="M18 33 L30 33 L31 37 Q24 39.5 17 37 Z" fill="${c.glass}" opacity="0.85"/>
<rect x="18" y="22" width="12" height="10" rx="2" fill="${c.body}" stroke="${c.glass}" stroke-width="0.8" opacity="0.9"/>
<circle cx="17.5" cy="7.5" r="1.6" fill="${c.light}"/><circle cx="30.5" cy="7.5" r="1.6" fill="${c.light}"/>
</g></svg>`;
}
function carIcon(google: any, c: typeof CAR_FREE, size: number, rotate: number) {
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(carSvg(c, rotate)),
    scaledSize: new google.maps.Size(size, size), anchor: new google.maps.Point(size / 2, size / 2) };
}
function bearing(a: LatLng, b: LatLng) {
  const r = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
