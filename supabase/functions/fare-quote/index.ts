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
import { estimatedLegs, isLatLng, legsFromMatrix, routeMatrixBody, type LatLng, type Legs } from '../_shared/geo.ts';
import { clientIp, cors, json } from '../_shared/http.ts';

const CATEGORIES = ['sedan', 'suv', 'van', 'minibus', 'ute', 'other'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  let body: { location_id?: string; pickup?: LatLng; destination?: LatLng; vehicle_category?: string; booking_type?: string };
  try { body = await req.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  const { location_id, pickup, destination } = body;
  if (!location_id || !isLatLng(pickup) || !isLatLng(destination)) return json({ error: 'Pickup and destination pins are required' }, 400);
  const category = CATEGORIES.includes(body.vehicle_category ?? '') ? body.vehicle_category : 'sedan';
  const bookingType = body.booking_type === 'scheduled' ? 'scheduled' : 'ride_now';

  // Rate limit per IP (protects the Google Maps bill).
  const ip = clientIp(req);
  const { data: limitRow } = await db.from('settings').select('value').eq('key', 'quote_ip_limit_per_10min').maybeSingle();
  const { data: allowed, error: rlErr } = await db.rpc('check_rate_limit', {
    p_action: 'fare_quote', p_ip: ip, p_limit: Number(limitRow?.value ?? 40), p_window_minutes: 10 });
  if (rlErr) return json({ error: 'Pricing is temporarily unavailable' }, 500);
  if (!allowed) return json({ error: 'Too many price checks. Please wait a few minutes.' }, 429);

  const { data: ctx, error: ctxErr } = await db.rpc('quote_context', { p_location: location_id });
  if (ctxErr || !ctx) return json({ error: 'Unknown location' }, 400);
  if (!ctx.enabled) return json({ error: 'Instant pricing is not available here yet. Dispatch will confirm your fare.' }, 409);
  const depot: LatLng | null = ctx.depot_lat != null ? { lat: Number(ctx.depot_lat), lng: Number(ctx.depot_lng) } : null;

  let legs: Legs; let source: 'google' | 'estimate' = 'estimate';
  const key = Deno.env.get('GOOGLE_MAPS_SERVER_KEY');
  try {
    if (!key) throw new Error('no key');
    const res = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key,
                 'X-Goog-FieldMask': 'originIndex,destinationIndex,distanceMeters,duration,condition' },
      body: JSON.stringify(routeMatrixBody(pickup, destination, depot)),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Google Routes ${res.status}: ${(await res.text()).slice(0, 200)}`);
    legs = legsFromMatrix(await res.json(), Boolean(depot));
    source = 'google';
  } catch (e) {
    if (key) console.error('Routes API failed, using estimate:', (e as Error).message);
    legs = estimatedLegs(pickup, destination, depot, Number(ctx.road_factor));
  }

  const { data: quote, error } = await db.rpc('create_fare_quote', { p: {
    location_id, vehicle_category: category, booking_type: bookingType,
    pickup_lat: pickup.lat, pickup_lng: pickup.lng, destination_lat: destination.lat, destination_lng: destination.lng,
    trip_km: legs.tripKm, trip_minutes: legs.tripMinutes, pickup_deadhead_km: legs.pickupDeadheadKm,
    return_km: legs.returnKm, distance_source: source, client_ip: ip,
  } });
  if (error) return json({ error: error.message }, 400);
  return json(quote);
});
