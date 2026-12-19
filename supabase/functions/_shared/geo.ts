// Distance helpers shared by Edge Functions (pure, unit-tested).
export interface LatLng { lat: number; lng: number }

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371, rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function isLatLng(v: unknown): v is LatLng {
  const p = v as LatLng;
  return !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

export interface Legs { tripKm: number; tripMinutes: number | null; pickupDeadheadKm: number; returnKm: number }

/**
 * Google Routes API computeRouteMatrix request: origins [depot, pickup, destination],
 * destinations [pickup, destination, depot]; we need the diagonal
 * (depot→pickup, pickup→destination, destination→depot).
 */
export function routeMatrixBody(pickup: LatLng, destination: LatLng, depot: LatLng | null) {
  const wp = (p: LatLng) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
  const origins = depot ? [depot, pickup, destination] : [pickup];
  const destinations = depot ? [pickup, destination, depot] : [destination];
  return { origins: origins.map(wp), destinations: destinations.map(wp), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' };
}

interface MatrixElement { originIndex?: number; destinationIndex?: number; distanceMeters?: number; duration?: string; condition?: string }

/** Turn the matrix response into the three legs; throws if the trip leg has no route. */
export function legsFromMatrix(elements: MatrixElement[], hasDepot: boolean): Legs {
  const find = (o: number, d: number) => elements.find((e) => (e.originIndex ?? 0) === o && (e.destinationIndex ?? 0) === d);
  const km = (e?: MatrixElement) => (e && e.condition !== 'ROUTE_NOT_FOUND' && e.distanceMeters != null ? e.distanceMeters / 1000 : null);
  const trip = hasDepot ? find(1, 1) : find(0, 0);
  const tripKm = km(trip);
  if (tripKm == null) throw new Error('No driving route found between pickup and destination');
  const secs = trip?.duration ? Number(trip.duration.replace('s', '')) : NaN;
  return {
    tripKm,
    tripMinutes: Number.isFinite(secs) ? Math.round(secs / 6) / 10 : null,
    pickupDeadheadKm: hasDepot ? km(find(0, 0)) ?? 0 : 0,
    returnKm: hasDepot ? km(find(2, 2)) ?? 0 : 0,
  };
}

/** Straight-line distances × road factor when Google routing is unavailable. */
export function estimatedLegs(pickup: LatLng, destination: LatLng, depot: LatLng | null, roadFactor: number): Legs {
  const f = roadFactor || 1.4;
  return {
    tripKm: haversineKm(pickup, destination) * f,
    tripMinutes: null,
    pickupDeadheadKm: depot ? haversineKm(depot, pickup) * f : 0,
    returnKm: depot ? haversineKm(destination, depot) * f : 0,
  };
}

/** Google Routes API computeRoutes request for the customer's trip (gives the road shape). */
export function tripRouteBody(pickup: LatLng, destination: LatLng) {
  const wp = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  return { origin: wp(pickup), destination: wp(destination), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE', polylineQuality: 'OVERVIEW' };
}
export const TRIP_ROUTE_FIELDS = 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline';

/** Distance, minutes and encoded road shape of the first route; throws if none. */
export function parseTripRoute(json: { routes?: { distanceMeters?: number; duration?: string; polyline?: { encodedPolyline?: string } }[] }) {
  const r = json.routes?.[0];
  if (!r || r.distanceMeters == null) throw new Error('No driving route found between pickup and destination');
  const secs = r.duration ? Number(r.duration.replace('s', '')) : NaN;
  return { km: r.distanceMeters / 1000, minutes: Number.isFinite(secs) ? Math.round(secs / 6) / 10 : null, polyline: r.polyline?.encodedPolyline ?? null };
}

/** computeRouteMatrix request: every candidate driver → the pickup (one call). */
export function driversToPickupBody(drivers: LatLng[], pickup: LatLng) {
  const wp = (p: LatLng) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
  return { origins: drivers.map(wp), destinations: [wp(pickup)], travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' };
}

/** Road km and minutes per origin index; null where Google found no route. */
export function pickupLegsFromMatrix(elements: MatrixElement[], count: number): ({ km: number; minutes: number | null } | null)[] {
  const out: ({ km: number; minutes: number | null } | null)[] = Array.from({ length: count }, () => null);
  for (const e of elements ?? []) {
    const i = e.originIndex ?? 0;
    if (i >= count || e.condition === 'ROUTE_NOT_FOUND' || e.distanceMeters == null) continue;
    const secs = e.duration ? Number(e.duration.replace('s', '')) : NaN;
    out[i] = { km: e.distanceMeters / 1000, minutes: Number.isFinite(secs) ? Math.round(secs / 6) / 10 : null };
  }
  return out;
}

/**
 * Cache key for a trip's road distances: pins rounded to 4 decimals (~11 m),
 * plus the depot (its legs are part of the cached value).
 */
export function routeCacheKey(pickup: LatLng, destination: LatLng, depot: LatLng | null): string {
  const r = (p: LatLng) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
  return `v1|${r(pickup)}|${r(destination)}|${depot ? r(depot) : '-'}`;
}
