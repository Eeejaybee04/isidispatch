import { useEffect, useRef, useState } from 'react';
import { rpc } from '@/lib/supabase';

export type GpsState = { status: 'off' | 'waiting' | 'on' | 'denied' | 'error'; lastSent: number | null; accuracy: number | null };
const SEND_EVERY_MS = 20000;   // heartbeat while online (server hides drivers silent for 2 min)

/**
 * Shares the driver's position while they are online or on a job (foreground
 * only — a web app cannot send GPS with the screen locked or the browser closed).
 */
export function useDriverGps(active: boolean): GpsState {
  const [state, setState] = useState<GpsState>({ status: 'off', lastSent: null, accuracy: null });
  const last = useRef<{ at: number; lat: number; lng: number } | null>(null);
  const latest = useRef<GeolocationPosition | null>(null);

  useEffect(() => {
    if (!active) { setState((s) => ({ ...s, status: 'off' })); return; }
    if (!('geolocation' in navigator)) { setState((s) => ({ ...s, status: 'error' })); return; }
    setState((s) => ({ ...s, status: s.lastSent ? 'on' : 'waiting' }));

    const send = async (p: GeolocationPosition, force = false) => {
      const now = Date.now(); const l = last.current;
      const moved = l ? Math.abs(l.lat - p.coords.latitude) + Math.abs(l.lng - p.coords.longitude) > 0.0005 : true;
      if (!force && l && now - l.at < SEND_EVERY_MS && !moved) return;
      if (!force && l && now - l.at < 5000) return;
      last.current = { at: now, lat: p.coords.latitude, lng: p.coords.longitude };
      try {
        await rpc('driver_heartbeat', { p_lat: p.coords.latitude, p_lng: p.coords.longitude,
          p_accuracy: Math.round(p.coords.accuracy), p_heading: p.coords.heading ?? null,
          p_speed: p.coords.speed != null ? Math.round(p.coords.speed * 3.6) : null });
        setState({ status: 'on', lastSent: now, accuracy: Math.round(p.coords.accuracy) });
      } catch { last.current = l; /* offline: retried on the next fix or tick */ }
    };
    const watch = navigator.geolocation.watchPosition(
      (p) => { latest.current = p; send(p); },
      (e) => setState((s) => ({ ...s, status: e.code === e.PERMISSION_DENIED ? 'denied' : 'error' })),
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
    // keep the heartbeat going when the car is parked (no new fixes)
    const tick = setInterval(() => { if (latest.current && document.visibilityState === 'visible') send(latest.current, true); }, SEND_EVERY_MS);
    const onVisible = () => { if (document.visibilityState === 'visible' && latest.current) send(latest.current, true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { navigator.geolocation.clearWatch(watch); clearInterval(tick); document.removeEventListener('visibilitychange', onVisible); };
  }, [active]);
  return state;
}

/** One position fix (for going online). */
export function currentPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) { reject(new Error('This phone cannot share its location')); return; }
    navigator.geolocation.getCurrentPosition(resolve,
      (e) => reject(new Error(e.code === e.PERMISSION_DENIED
        ? 'Location is blocked. Allow location for this site in your browser settings, then try again.'
        : 'Could not get your location. Move to open sky and try again.')),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 15000 });
  });
}
