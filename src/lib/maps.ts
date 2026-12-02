// Google Maps JavaScript API loader (browser key, restricted to the site's
// domain in Google Cloud). Without VITE_GOOGLE_MAPS_API_KEY the app falls back
// to text addresses and dispatcher-confirmed fares.
/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined;
export const mapsEnabled = Boolean(KEY) || (typeof window !== 'undefined' && Boolean((window as any).google?.maps));

let loading: Promise<any> | null = null;
export function loadGoogleMaps(): Promise<any> {
  const w = window as any;
  if (w.google?.maps?.Map) return Promise.resolve(w.google);
  if (!KEY) return Promise.reject(new Error('Maps are not configured'));
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      w.__isdMapsReady = () => resolve(w.google);
      const s = document.createElement('script');
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(KEY)}&v=weekly&region=PG&language=en&callback=__isdMapsReady`;
      s.async = true;
      s.onerror = () => { loading = null; reject(new Error('Google Maps could not load. Check your connection.')); };
      document.head.appendChild(s);
    });
  }
  return loading;
}

export interface LatLng { lat: number; lng: number }

/** Reverse-geocode a pin to a short readable address (falls back to coordinates). */
export async function describePin(google: any, p: LatLng): Promise<string> {
  const fallback = `Pinned location (${p.lat.toFixed(5)}, ${p.lng.toFixed(5)})`;
  try {
    const { results } = await new google.maps.Geocoder().geocode({ location: p, region: 'pg' });
    const best = results?.find((r: any) => !r.types?.includes('plus_code')) ?? results?.[0];
    return best?.formatted_address?.replace(/,?\s*Papua New Guinea$/i, '') || fallback;
  } catch { return fallback; }
}

/** Search a place name (biased to the current city) and return the first match. */
export async function searchPlace(google: any, query: string, near: LatLng): Promise<{ pos: LatLng; label: string } | null> {
  try {
    const bounds = new google.maps.LatLngBounds({ lat: near.lat - 0.5, lng: near.lng - 0.5 }, { lat: near.lat + 0.5, lng: near.lng + 0.5 });
    const { results } = await new google.maps.Geocoder().geocode({ address: query, bounds, region: 'pg', componentRestrictions: { country: 'PG' } });
    const r = results?.[0];
    if (!r) return null;
    const loc = r.geometry.location;
    return { pos: { lat: loc.lat(), lng: loc.lng() }, label: r.formatted_address.replace(/,?\s*Papua New Guinea$/i, '') };
  } catch { return null; }
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371, rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Google Maps navigation link (opens the Maps app on Android). */
export const navigateUrl = (lat: number | string, lng: number | string) =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
