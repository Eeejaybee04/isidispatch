// IsiDispatch — fare-quote Edge Function
//
// Public (anon key). Given pickup + destination pins, gets road distances from
// Google Routes (depot→pickup, pickup→destination, destination→depot) using a
// SERVER-side key, then asks the database to price the trip with the current
// pricing rule and fuel price. Distances never come from the browser, so a
// customer cannot fake a cheaper fare.
//
// Secrets: GOOGLE_MAPS_SERVER_KEY (optional — without it distances are
// estimated as straight line × road factor and the fare stays an estimate),
// ALLOWED_ORIGIN. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are automatic.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { driversToPickupBody, estimatedLegs, isLatLng, pickupLegsFromMatrix, legsFromMatrix, parseTripRoute, routeCacheKey, routeMatrixBody, TRIP_ROUTE_FIELDS, tripRouteBody, type LatLng, type Legs } from '../_shared/geo.ts';
import { clientIp, cors, json } from '../_shared/http.ts';

const CATEGORIES = ['sedan', 'suv', 'van', 'minibus', 'ute', 'other'];
const CLASS_CODE = /^[a-z][a-z0-9_]{1,30}$/;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  let body: { location_id?: string; pickup?: LatLng; destination?: LatLng; vehicle_category?: string; vehicle_categories?: string[]; service_classes?: string[]; booking_type?: string; include_drivers?: boolean; passengers?: number };
  try { body = await req.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  const { location_id, pickup, destination } = body;
  if (!location_id || !isLatLng(pickup) || !isLatLng(destination)) return json({ error: 'Pickup and destination pins are required' }, 400);
  // One quote per requested service class (the ride list). Older clients send
  // vehicle body types, which the database maps to a class.
  const list = Array.isArray(body.service_classes) || Array.isArray(body.vehicle_categories);
  const requests: Record<string, string>[] = Array.isArray(body.service_classes)
    ? [...new Set(body.service_classes.filter((c) => typeof c === 'string' && CLASS_CODE.test(c)))].slice(0, 10).map((c) => ({ service_class: c }))
    : Array.isArray(body.vehicle_categories)
      ? [...new Set(body.vehicle_categories.filter((c) => CATEGORIES.includes(c)))].slice(0, 6).map((c) => ({ vehicle_category: c }))
      : [{ vehicle_category: CATEGORIES.includes(body.vehicle_category ?? '') ? body.vehicle_category! : 'sedan' }];
  if (!requests.length) requests.push({ service_class: 'comfort' });
  const bookingType = body.booking_type === 'scheduled' ? 'scheduled' : 'ride_now';

  // Rate limit per IP (protects the Google Maps bill).
  const ip = clientIp(req);
  const { data: limitRow } = await db.from('settings').select('value').eq('key', 'quote_ip_limit_per_10min').maybeSingle();
  const { data: allowed, error: rlErr } = await db.rpc('check_rate_limit', {
    p_action: 'fare_quote', p_ip: ip, p_limit: Number(limitRow?.value ?? 40), p_window_minutes: 10 });
  if (rlErr) return json({ error: 'Pricing is temporarily unavailable' }, 500);
  if (!allowed) return json({ error: 'Too many price checks. Please wait a few minutes.' }, 429);

  // The browser's site decides which operator's public pricing may be used
  // (checked in the database against verified operator domains).
  const clientOrigin = req.headers.get('origin') ?? '';
  const { data: ctx, error: ctxErr } = await db.rpc('quote_context', { p_location: location_id, p_origin: clientOrigin });
  if (ctxErr?.message?.includes('another operator')) return json({ error: ctxErr.message }, 403);
  if (ctxErr || !ctx) return json({ error: 'Unknown location' }, 400);
  if (!ctx.enabled) return json({ error: 'Instant pricing is not available here yet. Dispatch will confirm your fare.' }, 409);
  const depot: LatLng | null = ctx.depot_lat != null ? { lat: Number(ctx.depot_lat), lng: Number(ctx.depot_lng) } : null;

  let legs: Legs; let source: 'google' | 'estimate' = 'estimate'; let routePolyline: string | null = null;
  const key = Deno.env.get('GOOGLE_MAPS_SERVER_KEY');
  const google = (url: string, fields: string, body: unknown) => fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(8000), body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key!, 'X-Goog-FieldMask': fields },
  }).then(async (res) => { if (!res.ok) throw new Error(`Google Routes ${res.status}: ${(await res.text()).slice(0, 200)}`); return res.json(); });
  // Same trip asked again (e.g. the 20-second "any drivers yet?" check): reuse the road distance.
  const cacheKey = routeCacheKey(pickup, destination, depot);
  const { data: cached } = await db.rpc('route_cache_get', { p_key: cacheKey });
  if (cached && typeof cached === 'object' && Number.isFinite((cached as Legs).tripKm)) {
    const c = cached as Legs & { polyline: string | null };
    legs = { tripKm: c.tripKm, tripMinutes: c.tripMinutes, pickupDeadheadKm: c.pickupDeadheadKm, returnKm: c.returnKm };
    routePolyline = c.polyline; source = 'google';
    await db.rpc('google_usage_hit', { p_api: 'routes' });
  } else try {
    if (!key) throw new Error('no key');
    // Daily safety limit (1 route + 9 depot matrix elements when a depot is set)
    const { data: ok } = await db.rpc('google_usage_take', { p_api: 'routes', p_units: depot ? 10 : 1 });
    if (!ok) throw new Error('daily Google limit reached');

    // The customer's trip: road distance, time and the route shape to draw on the map.
    const [trip, matrix] = await Promise.all([
      google('https://routes.googleapis.com/directions/v2:computeRoutes', TRIP_ROUTE_FIELDS, tripRouteBody(pickup, destination)),
      // Depot legs (depot → pickup, destination → depot) only when a depot is configured.
      depot ? google('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
        'originIndex,destinationIndex,distanceMeters,duration,condition', routeMatrixBody(pickup, destination, depot)) : Promise.resolve(null),
    ]);
    const route = parseTripRoute(trip);
    const depotLegs = matrix ? legsFromMatrix(matrix, true) : null;
    legs = { tripKm: route.km, tripMinutes: route.minutes,
             pickupDeadheadKm: depotLegs?.pickupDeadheadKm ?? 0, returnKm: depotLegs?.returnKm ?? 0 };
    routePolyline = route.polyline;
    source = 'google';
    await db.rpc('route_cache_put', { p_key: cacheKey, p_value: { ...legs, polyline: routePolyline } });
  } catch (e) {
    if (key) console.error('Routes API not used, using estimate:', (e as Error).message);
    legs = estimatedLegs(pickup, destination, depot, Number(ctx.road_factor));
  }

  const quotes = [];
  for (const r of requests) {
    // No driver chosen yet: the pricing rule's assumed pickup distance is used.
    const { data: quote, error } = await db.rpc('create_fare_quote', { p: {
      location_id, ...r, booking_type: bookingType,
      pickup_lat: pickup.lat, pickup_lng: pickup.lng, destination_lat: destination.lat, destination_lng: destination.lng,
      trip_km: legs.tripKm, trip_minutes: legs.tripMinutes,
      return_km: legs.returnKm, distance_source: source, client_ip: ip, client_origin: clientOrigin,
    } });
    if (error) return json({ error: error.message }, 400);
    quotes.push({ ...quote, route_polyline: routePolyline });
  }
  // Backwards compatible: a single category returns the quote itself.
  if (!list) return json(quotes[0]);

  // Real available drivers, each with their own pickup ETA and upfront fare.
  // Only for rides now with a Google route — never estimated or invented.
  let drivers: unknown[] = [];
  let driversNote: string | null = null;
  if (body.include_drivers) {
    if (bookingType !== 'ride_now') driversNote = 'scheduled';
    else if (source !== 'google') driversNote = 'no_route';
    else {
      const passengers = Math.min(Math.max(Number(body.passengers) || 1, 1), 60);
      const { data: found, error: fErr } = await db.rpc('find_available_drivers', { p: {
        location_id, pickup_lat: pickup.lat, pickup_lng: pickup.lng, passengers, client_origin: clientOrigin } });
      if (fErr) return json({ error: 'Could not load available drivers' }, 500);
      type Candidate = { driver_id: string; vehicle_id: string; lat: number; lng: number; straight_km: number;
        photo_path: string | null; vehicle: { photo_path: string | null } & Record<string, unknown>; [k: string]: unknown };
      const cands = (found ?? []) as Candidate[];
      if (cands.length) {
        let pick: ({ km: number; minutes: number | null } | null)[];
        try {
          const { data: ok } = await db.rpc('google_usage_take', { p_api: 'route_matrix', p_units: cands.length });
          if (!ok) throw new Error('daily Google limit reached');
          const m = await google('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
            'originIndex,destinationIndex,distanceMeters,duration,condition',
            driversToPickupBody(cands.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })), pickup));
          pick = pickupLegsFromMatrix(m, cands.length);
        } catch (e) {
          console.error('Driver matrix failed, using straight line:', (e as Error).message);
          pick = cands.map((c) => ({ km: Number(c.straight_km) * Number(ctx.road_factor || 1.4), minutes: null }));
        }
        const base = Deno.env.get('SUPABASE_URL')!;
        for (let i = 0; i < cands.length; i++) {
          const c = cands[i]; const leg = pick[i];
          if (!leg) continue;   // no road from this driver to the pickup
          const pickupMinutes = leg.minutes ?? Math.round(leg.km / 30 * 60);
          const { data: q, error } = await db.rpc('create_fare_quote', { p: {
            location_id, driver_id: c.driver_id, vehicle_id: c.vehicle_id, booking_type: bookingType, client_origin: clientOrigin,
            pickup_lat: pickup.lat, pickup_lng: pickup.lng, destination_lat: destination.lat, destination_lng: destination.lng,
            trip_km: legs.tripKm, trip_minutes: legs.tripMinutes, pickup_km: leg.km, pickup_minutes: pickupMinutes,
            return_km: legs.returnKm, distance_source: source, client_ip: ip } });
          if (error) { console.error('Driver quote failed:', error.message); continue; }
          let photo: string | null = null;
          if (c.photo_path) {
            const { data: signed } = await db.storage.from('driver-documents').createSignedUrl(c.photo_path, 3600);
            photo = signed?.signedUrl ?? null;
          }
          // exact driver positions never leave the server
          const { lat: _lat, lng: _lng, straight_km: _s, photo_path: _p, vehicle_id: _v, ...pub } = c;
          drivers.push({ ...pub, photo_url: photo,
            vehicle: { ...c.vehicle, photo_path: undefined,
                       photo_url: c.vehicle.photo_path ? `${base}/storage/v1/object/public/vehicle-photos/${c.vehicle.photo_path}` : null },
            pickup_km: Math.round(leg.km * 10) / 10, pickup_minutes: Math.max(1, Math.round(pickupMinutes)),
            quote_id: q.quote_id, total: q.total, expires_at: q.expires_at, quote: q });
        }
        drivers = (drivers as { pickup_minutes: number }[]).sort((a, b) => a.pickup_minutes - b.pickup_minutes);
      }
      if (!drivers.length) driversNote = 'none_available';
    }
  }
  return json({ route_polyline: routePolyline, distance_source: source, trip_km: legs.tripKm, trip_minutes: legs.tripMinutes, quotes,
                ...(body.include_drivers ? { drivers, drivers_note: driversNote } : {}) });
});
