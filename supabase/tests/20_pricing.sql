-- =============================================================================
-- Distance pricing & fuel price tests (run after 10_acceptance.sql)
-- Expected values are hand-calculated from the default pricing rule:
--   flag-fall K5, running K1.20/km, sedan 8 L/100km petrol, contingency 10 %,
--   margin 20 %, min K10, round up to K1, free pickup 5 km, city radius 25 km,
--   ICCC cap K5.00 + K6.70/km. POM petrol (ICCC Nov 2026) = K6.1960/L.
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned

reset role;
select id as pom from public.locations where code = 'POM' \gset
select id as wwk from public.locations where code = 'WWK' \gset
-- The original per-km rule versions (cost-based versions are tested in 21_cost_pricing.sql)
select id as pom_pk from public.pricing_rules where location_id = (select id from public.locations where code = 'POM') and pricing_model = 'per_km' order by effective_from limit 1 \gset
select id as wwk_pk from public.pricing_rules where location_id = (select id from public.locations where code = 'WWK') and pricing_model = 'per_km' order by effective_from limit 1 \gset

create function test.service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '', false);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', false);
  perform set_config('role', 'service_role', false);
end $$;
-- read pricing internals as the database owner (they are not callable from the API)
create function test.fuel(p_location uuid, p_type public.fuel_type, p_on date default null) returns public.fuel_prices
  language sql stable security definer as $$ select * from public.current_fuel_price(p_location, p_type, p_on) $$;
create function test.rule(p_location uuid, p_at timestamptz default now()) returns public.pricing_rules
  language sql stable security definer as $$ select * from public.current_pricing_rule(p_location, p_at) $$;
grant execute on function test.service() to anon, authenticated, service_role;
grant usage on schema test to service_role;
grant execute on all functions in schema test to service_role;

-- ---------------------------------------------------------------- compute_fare
-- 10 km sedan, no depot travel:
--   fuel/km 6.196×0.08 = 0.49568; cost/km 1.69568; trip 16.9568; sub 21.9568
--   +10 % 2.19568 = 24.15248; +20 % 4.830496 = 28.982976 → K29 (cap 72)
select test.ok((public.compute_fare(:'pom', 'sedan', 10, null, 0, 0, false, :'pom_pk') ->> 'total')::numeric = 29,
  'compute_fare: 10 km in town = K29');
select test.ok((public.compute_fare(:'pom', 'sedan', 10, null, 0, 0, false, :'pom_pk') -> 'fuel' ->> 'price_per_litre')::numeric = 6.196,
  'compute_fare uses the current ICCC petrol price');
-- 40 km out of town, 12 km depot→pickup (NOT charged by default — the commute
-- share covers it), 30 km back to depot (charged for out-of-town trips):
--   return 30 × 1.69568 = 50.8704; trip 67.8272; sub 123.6976
--   ×1.1 = 136.06736; ×1.2 = 163.280832 → K164 (cap 273)
select test.ok((public.compute_fare(:'pom', 'sedan', 40, null, 12, 30, true, :'pom_pk') ->> 'total')::numeric = 164,
  'compute_fare: out-of-town return charged, depot→pickup not charged by default = K164');
select test.ok((public.compute_fare(:'pom', 'sedan', 40, null, 12, 30, false, :'pom_pk') ->> 'total')::numeric < 179,
  'return trip not charged when destination is inside the city');
-- Regulated cap: 2 km trip with a 100 km out-of-town return → capped at 5 + 6.70×2 = K18.40
select test.ok((select (j ->> 'total')::numeric = 18.40 and (j ->> 'capped')::boolean
                from (select public.compute_fare(:'pom', 'sedan', 2, null, 0, 100, true, :'pom_pk') j) x),
  'fare never exceeds the ICCC maximum taxi fare (K18.40 for 2 km)');
-- Minimum fare K10 vs cap for 0.5 km (5 + 3.35 = 8.35): cap wins
select test.ok((public.compute_fare(:'pom', 'sedan', 0.5, null, 0, 0, false, :'pom_pk') ->> 'total')::numeric = 8.35,
  'minimum fare is still limited by the regulated cap');
-- Diesel van uses diesel price 6.6901 and 12 L/100km: fuel/km 0.802812
select test.ok((public.compute_fare(:'pom', 'van', 10, null, 0, 0, false, :'pom_pk') -> 'fuel' ->> 'type') = 'diesel',
  'van is priced on diesel');
select test.ok((public.compute_fare(:'wwk', 'sedan', 10, null, 0, 0, false, :'wwk_pk') -> 'fuel' ->> 'price_per_litre')::numeric = 6.5135,
  'Wewak uses its own ICCC price');

-- ---------------------------------------------------------------- quotes & permissions
select test.anon();
select test.fails(format($$select public.create_fare_quote(jsonb_build_object('location_id', %L))$$, :'pom'), 'permission denied', 'public cannot create quotes directly (distances must come from the server)');
reset role;
select test.login('wwk.disp@demo.test');
select test.fails(format($$select public.create_fare_quote(jsonb_build_object('location_id', %L))$$, :'pom'), 'permission denied', 'signed-in users cannot forge quotes either');
reset role;

select test.service();
-- Port Moresby centre -9.4438,147.1803. Destination ~44 km west → out of town.
select public.create_fare_quote(jsonb_build_object('location_id', :'pom', 'vehicle_category', 'sedan',
  'pickup_lat', -9.4438, 'pickup_lng', 147.1803, 'destination_lat', -9.40, 'destination_lng', 146.78,
  'trip_km', 40, 'trip_minutes', 55, 'pickup_km', 12, 'return_km', 30, 'distance_source', 'google')) as q1 \gset
-- The upgrade keeps live prices: the current version is still per-km and quotes K164 as before.
select test.ok((:'q1'::jsonb ->> 'total')::numeric = 164 and (:'q1'::jsonb ->> 'out_of_town')::boolean
               and (select pricing_model from test.rule(:'pom')) = 'per_km',
  'upgrade does not change live prices (still per-km, K164) and detects out-of-town');
select public.create_fare_quote(jsonb_build_object('location_id', :'pom', 'service_class', 'comfort',
  'pickup_lat', -9.4438, 'pickup_lng', 147.1803, 'destination_lat', -9.47, 'destination_lng', 147.20,
  'trip_km', 10, 'distance_source', 'google')) as q0 \gset
select test.ok((:'q0'::jsonb ->> 'total')::numeric = (public.compute_fare(:'pom', 'sedan', 10, null, null, null, false) ->> 'total')::numeric
               and (select pickup_deadhead_km is not null from public.fare_quotes where id = (:'q0'::jsonb ->> 'quote_id')::uuid),
  'per-km quotes without a pickup distance (no driver chosen yet) are stored and priced as before');
-- An administrator then switches the method to cost-based (new version, same values):
reset role;
insert into public.pricing_rules(location_id, is_enabled, flag_fall, running_cost_per_km, per_minute, minimum_fare,
  free_pickup_km, deadhead_charge_pct, city_radius_km, charge_return_out_of_town, contingency_pct, margin_pct,
  round_to, road_factor, max_service_km, consumption, fuel_types, apply_regulated_cap, cap_flag_fall, cap_per_km,
  charge_pickup_from_depot, commute_round_trip_km, commute_trips_per_day,
  pricing_model, wear_per_km, labour_per_minute, base_cost, owner_margin_pct, management_fee_pct,
  payment_fee_pct, payment_fee_fixed, repositioning_pct, assumed_pickup_km, max_pickup_km_charged, avg_speed_kmh, effective_from)
select location_id, is_enabled, flag_fall, running_cost_per_km, per_minute, minimum_fare,
  0, deadhead_charge_pct, city_radius_km, charge_return_out_of_town, contingency_pct, margin_pct,
  round_to, road_factor, max_service_km, consumption, fuel_types, apply_regulated_cap, cap_flag_fall, cap_per_km,
  charge_pickup_from_depot, commute_round_trip_km, commute_trips_per_day,
  'cost_based', wear_per_km, labour_per_minute, base_cost, owner_margin_pct, management_fee_pct,
  payment_fee_pct, payment_fee_fixed, repositioning_pct, assumed_pickup_km, max_pickup_km_charged, avg_speed_kmh, now()
from test.rule(:'pom');
select test.service();
select public.create_fare_quote(jsonb_build_object('location_id', :'pom', 'vehicle_category', 'sedan',
  'pickup_lat', -9.4438, 'pickup_lng', 147.1803, 'destination_lat', -9.40, 'destination_lng', 146.78,
  'trip_km', 40, 'trip_minutes', 55, 'pickup_km', 12, 'return_km', 30, 'distance_source', 'google')) as q1 \gset
-- Cost-based (Isi Comfort, 10 L/100 km petrol 6.196): P 12 km, R = max(20 % × 40, 30 km return) = 30 → 82 km
--   fuel 50.8072 + wear 36.90 + labour (55 + 24 + 60 min) × 0.30 = 41.70 + base 5 = 134.4072
--   ×1.1 = 147.84792; ÷ 0.68 = 217.42 → K218
select test.ok((:'q1'::jsonb ->> 'total')::numeric = 218 and (:'q1'::jsonb ->> 'out_of_town')::boolean, 'after switching to cost-based the same trip prices K218');
select public.create_fare_quote(jsonb_build_object('location_id', :'pom', 'vehicle_category', 'sedan',
  'pickup_lat', -9.4438, 'pickup_lng', 147.1803, 'destination_lat', -9.47, 'destination_lng', 147.20,
  'trip_km', 10, 'distance_source', 'estimate')) as q2 \gset
select test.fails(format($$select public.create_fare_quote(jsonb_build_object('location_id', %L, 'pickup_lat', -6.0, 'pickup_lng', 145.0, 'destination_lat', -9.47, 'destination_lng', 147.2, 'trip_km', 10))$$, :'pom'),
  'outside', 'pins far outside the service area are rejected');
select test.ok(public.check_rate_limit('quote_test', '198.51.100.1', 2, 10) and public.check_rate_limit('quote_test', '198.51.100.1', 2, 10)
  and not public.check_rate_limit('quote_test', '198.51.100.1', 2, 10), 'quote rate limiter allows 2 then blocks');
reset role;

-- ---------------------------------------------------------------- booking with a quote
select test.anon('203.0.113.77');
select public.create_public_booking(jsonb_build_object('location_id', :'pom', 'customer_name', 'Map Customer',
  'customer_phone', '72220001', 'pickup_location', 'Pinned pickup', 'pickup_lat', -9.4438, 'pickup_lng', 147.1803,
  'destination', 'Out of town', 'fare_quote_id', :'q1'::jsonb ->> 'quote_id')) as mb \gset
select test.ok((:'mb'::jsonb ->> 'status') = 'confirmed', 'map quote booking is confirmed with an upfront fare');
select test.ok((public.get_booking_by_token(:'mb'::jsonb ->> 'tracking_token') ->> 'confirmed_fare')::numeric = 218, 'customer sees the upfront fare K218');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name', 'Reuse', 'customer_phone', '72220002', 'pickup_location', 'x pickup', 'destination', 'y dest', 'fare_quote_id', %L))$$, :'pom', :'q1'::jsonb ->> 'quote_id'),
  'already used', 'a quote cannot be used twice');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name', 'Wrong', 'customer_phone', '72220003', 'pickup_location', 'x pickup', 'destination', 'y dest', 'fare_quote_id', %L))$$, :'wwk', :'q2'::jsonb ->> 'quote_id'),
  'not found for this location', 'a quote cannot be used for another location');
select public.create_public_booking(jsonb_build_object('location_id', :'pom', 'customer_name', 'Estimate Customer',
  'customer_phone', '72220004', 'pickup_location', 'Pinned pickup', 'destination', 'Town',
  'fare_quote_id', :'q2'::jsonb ->> 'quote_id')) as eb \gset
select test.ok((:'eb'::jsonb ->> 'status') = 'pending'
  and (public.get_booking_by_token(:'eb'::jsonb ->> 'tracking_token') ->> 'estimated_fare')::numeric = (:'q2'::jsonb ->> 'total')::numeric,
  'estimated (non-map) distance stays an estimate for dispatch to confirm');
reset role;

select test.fails(format($$update public.fare_quotes set total = 1 where id = %L$$, :'q2'::jsonb ->> 'quote_id'), 'not permitted', 'fare quotes are immutable');
select test.service();
select public.create_fare_quote(jsonb_build_object('location_id', :'pom', 'pickup_lat', -9.4438, 'pickup_lng', 147.1803,
  'destination_lat', -9.47, 'destination_lng', 147.20, 'trip_km', 10)) as q3 \gset
reset role;
-- simulate expiry by inserting an already-expired quote row
insert into public.fare_quotes(location_id, pricing_rule_id, vehicle_category, booking_type, pickup_lat, pickup_lng,
  destination_lat, destination_lng, trip_km, distance_source, total, breakdown, expires_at)
select :'pom', pricing_rule_id, 'sedan', 'ride_now', -9.4438, 147.1803, -9.47, 147.2, 10, 'google', 29, '{}', now() - interval '1 minute'
from public.fare_quotes where id = (:'q3'::jsonb ->> 'quote_id')::uuid returning id as expired_q \gset
select test.anon('203.0.113.78');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name', 'Late', 'customer_phone', '72220005', 'pickup_location', 'x pickup', 'destination', 'y dest', 'fare_quote_id', %L))$$, :'pom', :'expired_q'),
  'expired', 'expired quotes are rejected');
reset role;

-- ---------------------------------------------------------------- fuel price workflow
select test.login('wwk.disp@demo.test');
select test.fails(format($$select public.record_fuel_price(%L, 'petrol', 7, current_date, 'manual')$$, :'pom'), 'Only an administrator', 'dispatchers cannot set fuel prices');
reset role;
select test.service();
-- normal monthly change (+5 %) from the ICCC sync → active immediately
select public.record_fuel_price(:'pom', 'petrol', 6.50, date '2026-12-07', 'iccc', 'https://iccc.gov.pg/test') is not null as x \gset
select test.ok((test.fuel(:'pom', 'petrol', date '2026-12-08')).price_per_litre = 6.5, 'normal ICCC change is applied automatically');
select public.record_fuel_price(:'pom', 'petrol', 6.50, date '2026-12-07', 'iccc') is not null as x \gset
select test.ok((select count(*) from public.fuel_prices where location_id = :'pom' and fuel_type = 'petrol' and effective_from = '2026-12-07') = 1, 'sync is idempotent (no duplicate month)');
-- abnormal change (+60 %) → held for review, old price still used
select public.record_fuel_price(:'pom', 'diesel', 10.70, date '2026-12-07', 'iccc') is not null as x \gset
select test.ok((test.fuel(:'pom', 'diesel', date '2026-12-08')).price_per_litre = 6.6901, 'abnormal automatic change is held for admin review');
select test.ok((select count(*) from public.notifications where type = 'fuel_review') >= 1, 'admins are notified to review the fuel price');
-- ICCC average change applied to Wewak (no exact price in the notice text)
select public.apply_fuel_average_change('petrol', 0.2677, date '2026-12-07', 'https://iccc.gov.pg/test', array[:'pom'::uuid]) as n \gset
select test.ok((test.fuel(:'wwk', 'petrol', date '2026-12-08')).price_per_litre = 6.7812
  and (test.fuel(:'wwk', 'petrol', date '2026-12-08')).source = 'iccc_average_change', 'Wewak updated by ICCC all-centres average change');
reset role;
select test.login('admin@demo.test');
select id as pending_fuel from public.fuel_prices where status = 'pending_review' limit 1 \gset
select public.review_fuel_price(:'pending_fuel', true) is not null as x \gset
select test.ok((test.fuel(:'pom', 'diesel', date '2026-12-08')).price_per_litre = 10.70, 'admin approval activates the reviewed price');
-- manual correction for Wewak replaces the derived price
select public.record_fuel_price(:'wwk', 'petrol', 6.80, date '2026-12-07', 'manual', null, 'From ICCC PDF') is not null as x \gset
select test.ok((test.fuel(:'wwk', 'petrol', date '2026-12-08')).price_per_litre = 6.80, 'manual correction from the ICCC PDF replaces the estimate');
select test.fails(format($$update public.fuel_prices set price_per_litre = 1 where id = %L$$, :'pending_fuel'), 'permission denied', 'fuel prices cannot be edited from the app');
-- new pricing version
insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, city_radius_km, consumption, fuel_types,
  apply_regulated_cap, cap_flag_fall, cap_per_km, created_by)
select location_id, 6, running_cost_per_km, minimum_fare, city_radius_km, consumption, fuel_types, true, 5, 6.7, auth.uid()
from public.pricing_rules where location_id = :'pom' order by effective_from desc limit 1;
select test.ok((test.rule(:'pom')).flag_fall = 6, 'admin can publish a new pricing version');
select test.ok((select count(*) from public.pricing_rules where location_id = :'pom') = 4, 'old pricing versions are kept for history');
select test.ok((public.simulate_fare(:'pom', 'sedan', 10, 0, 0, false) ->> 'total')::numeric > 0, 'admin fare simulator works');
reset role;
select test.login('wwk.disp@demo.test');
select test.fails(format($$insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, city_radius_km, consumption, fuel_types, apply_regulated_cap) values (%L, 0, 0, 0, 1, '{}', '{}', false)$$, :'wwk'),
  'row-level security|permission denied', 'dispatchers cannot change pricing');
reset role;
select test.fails(format($$update public.pricing_rules set flag_fall = 0 where location_id = %L$$, :'pom'), 'not permitted', 'pricing versions are immutable');

select 'PRICING TESTS COMPLETE';

-- Sync must not replace a precise price with the web notice's rounded one.
reset role;
select test.service();
select public.record_fuel_price(:'wwk', 'diesel', 7.0076, date '2027-01-08', 'manual', null, 'exact from PDF') is not null as x \gset
select public.record_fuel_price(:'wwk', 'diesel', 7.01, date '2027-01-08', 'iccc') is not null as x \gset
select test.ok((test.fuel(:'wwk', 'diesel', date '2027-01-09')).price_per_litre = 7.0076, 'automatic sync keeps a precise price within 1 toea');
reset role;

-- Accounts whose role arrives in app_metadata after insert still get access.
reset role;
insert into auth.users(email, raw_app_meta_data) values ('late-role@demo.test', '{"provider":"email"}');
select test.ok((select role is null from public.profiles p join auth.users u on u.id = p.id where u.email = 'late-role@demo.test'), 'profile created without role at insert');
update auth.users set raw_app_meta_data = raw_app_meta_data || '{"role":"driver"}' where email = 'late-role@demo.test';
select test.ok((select role = 'driver' and is_active from public.profiles p join auth.users u on u.id = p.id where u.email = 'late-role@demo.test'), 'role applied when app_metadata is updated later');
update public.profiles set role = 'dispatcher' where id = (select id from auth.users where email = 'late-role@demo.test');
update auth.users set raw_app_meta_data = raw_app_meta_data || '{"role":"driver","x":1}' where email = 'late-role@demo.test';
select test.ok((select role = 'dispatcher' from public.profiles p join auth.users u on u.id = p.id where u.email = 'late-role@demo.test'), 'later metadata never overrides an admin-set role');

-- Ride types offered per location + payment method on public bookings
select test.anon('203.0.113.90');
select test.ok((select (l -> 'ride_types') @> '[{"code":"comfort"}]'::jsonb and (l -> 'ride_types') @> '[{"code":"xl","seats":12}]'::jsonb
                from jsonb_array_elements(public.get_booking_options() -> 'locations') l where l ->> 'code' = 'POM'),
  'booking options list the service classes Port Moresby runs (Comfort, XL 12 seats)');
select public.create_public_booking_v2(jsonb_build_object('location_id', :'wwk', 'customer_name', 'Pay Method', 'customer_phone', '72229999',
  'pickup_location', 'Pinned pickup', 'destination', 'Pinned destination', 'payment_method', 'bsp_pay')) as pm \gset
select test.fails(format($$select public.create_public_booking_v2(jsonb_build_object('location_id', %L, 'customer_name', 'X', 'customer_phone', '72229998', 'pickup_location', 'aa', 'destination', 'bb', 'payment_method', 'bitcoin'))$$, :'wwk'),
  'Unknown payment method', 'unknown payment methods are rejected');
reset role;
select test.ok((select intended_payment_method = 'bsp_pay' from public.bookings where reference = :'pm'::jsonb ->> 'reference'), 'customer payment choice is stored on the booking');

-- ---------------------------------------------------------------- commute share (depot ⇄ city)
reset role;
-- Depot ~12.4 km (straight line) from the POM centre.
update public.locations set depot_name = 'Test depot', depot_lat = -9.3600, depot_lng = 147.1000 where code = 'POM';
select test.login('admin@demo.test');
insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, city_radius_km, consumption, fuel_types,
  apply_regulated_cap, cap_flag_fall, cap_per_km, commute_round_trip_km, commute_trips_per_day, created_by)
select :'pom', 5, 1.20, 10, 25, consumption, fuel_types, true, 5, 6.7, 40, 10, auth.uid()
from public.pricing_rules where location_id = :'pom' order by effective_from desc limit 1;
-- 10 km, commute 40 km round trip / 10 trips = 4 km × cost/km (petrol now 6.50 from the sync test: fuel/km 0.52, cost/km 1.72)
--   commute share 6.88; trip 17.20; flag-fall 5 → 29.08 (this test rule has no contingency/margin) → K30
select test.ok((select (j ->> 'total')::numeric = 30 and (select (l ->> 'amount')::numeric from jsonb_array_elements(j -> 'lines') l where l ->> 'key' = 'commute') = 6.88
                from (select public.simulate_fare(:'pom', 'sedan', 10, 0, 0, false) j) x),
  'commute share: 40 km round trip spread over 10 trips adds K6.88 to a 10 km fare (K30)');
insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, city_radius_km, consumption, fuel_types,
  apply_regulated_cap, cap_flag_fall, cap_per_km, commute_trips_per_day, created_by)
select :'pom', 5, 1.20, 10, 25, consumption, fuel_types, true, 5, 6.7, 10, auth.uid()
from public.pricing_rules where location_id = :'pom' order by effective_from desc limit 1;
select test.ok((public.simulate_fare(:'pom', 'sedan', 10, 0, 0, false) ->> 'commute_km')::numeric
  = round(2 * public.haversine_km(-9.36, 147.10, -9.4438, 147.1803) * 1.4, 2),
  'commute round trip is worked out automatically from the depot pin when not set');
insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, city_radius_km, free_pickup_km, consumption, fuel_types,
  apply_regulated_cap, cap_flag_fall, cap_per_km, commute_round_trip_km, charge_pickup_from_depot, created_by)
select :'pom', 5, 1.20, 10, 25, 5, consumption, fuel_types, true, 5, 6.7, 0, true, auth.uid()
from public.pricing_rules where location_id = :'pom' order by effective_from desc limit 1;
select test.ok((public.simulate_fare(:'pom', 'sedan', 10, 12, 0, false) ->> 'billable_pickup_km')::numeric = 7,
  'charging depot → pickup per trip can still be switched on (12 km − 5 free = 7 km)');
reset role;
update public.locations set depot_name = null, depot_lat = null, depot_lng = null where code = 'POM';

-- New payment methods and public fuel prices
select test.anon('203.0.113.91');
select test.ok((select (l -> 'fuel' ->> 'petrol')::numeric > 0 from jsonb_array_elements(public.get_booking_options() -> 'locations') l where l ->> 'code' = 'WWK'),
  'booking options show this month''s fuel price');
select public.create_public_booking_v2(jsonb_build_object('location_id', :'wwk', 'customer_name', 'Kina QR', 'customer_phone', '72229997',
  'pickup_location', 'Pinned pickup', 'destination', 'Pinned destination', 'payment_method', 'kina_qr')) as kq \gset
select test.ok((public.get_booking_by_token(:'kq'::jsonb ->> 'tracking_token') ->> 'payment_method') = 'kina_qr', 'Kina Bank QR choice is stored and shown on tracking');
reset role;
