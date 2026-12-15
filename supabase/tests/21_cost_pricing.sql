-- =============================================================================
-- Cost-based fare engine + service classes (IsiFleets pricing brief §7)
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned

reset role;
-- An isolated test town so other tests' fuel/pricing changes don't interfere.
insert into public.locations(code, name, province, is_active, center_lat, center_lng)
values ('TST', 'Test Town', 'Test', true, -9.0, 147.0) returning id as tst \gset
insert into public.fuel_prices(location_id, fuel_type, price_per_litre, effective_from, source, notes)
values (:'tst', 'petrol', 6.25, date '2026-12-01', 'manual', 'fixture');
insert into public.service_classes(code, name, litres_per_100km, fuel_type)
values ('fixture', 'Fixture class', 12, 'petrol') returning id as fx \gset
insert into public.pricing_rules(location_id, pricing_model, minimum_fare, city_radius_km, contingency_pct, round_to,
  apply_regulated_cap, wear_per_km, labour_per_minute, base_cost, owner_margin_pct, management_fee_pct,
  repositioning_pct, assumed_pickup_km, avg_speed_kmh, free_pickup_km, commute_round_trip_km)
values (:'tst', 'cost_based', 10, 25, 10, 1, false, 0.45, 0.30, 5.00, 15, 20, 20, 3, 30, 0, 0);

-- ---------------------------------------------------------------- the brief's worked example
-- D 25 km, P 3 km, R 20 % = 5 km → 33 km; T = 44 + 6 + 10 = 60 min
-- fuel 33×12/100×6.25 = 24.75; wear 14.85; labour 18.00; base 5.00 → 62.60
-- +10 % = 68.86; ÷ (0.8 × 0.85) = 101.26 → K102; fee K20.40; owner K81.60; surplus K12.74
select public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx',
  'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3)) as fx_fare \gset
select test.ok((:'fx_fare'::jsonb ->> 'total')::numeric = 102, 'brief example fixture returns K102');
select test.ok((select (l ->> 'amount')::numeric from jsonb_array_elements(:'fx_fare'::jsonb -> 'lines') l where l ->> 'key' = 'fuel') = 24.75
           and (select (l ->> 'amount')::numeric from jsonb_array_elements(:'fx_fare'::jsonb -> 'lines') l where l ->> 'key' = 'wear') = 14.85
           and (select (l ->> 'amount')::numeric from jsonb_array_elements(:'fx_fare'::jsonb -> 'lines') l where l ->> 'key' = 'labour') = 18.00,
  'fuel K24.75, wear K14.85, driver time K18.00');
select test.ok((:'fx_fare'::jsonb ->> 'operating_cost')::numeric = 62.60 and (:'fx_fare'::jsonb ->> 'cost_with_contingency')::numeric = 68.86,
  'operating cost K62.60, with contingency K68.86');
select test.ok((:'fx_fare'::jsonb -> 'allocation' ->> 'management_fee')::numeric = 20.40
           and (:'fx_fare'::jsonb -> 'allocation' ->> 'owner_allocation')::numeric = 81.60
           and (:'fx_fare'::jsonb -> 'allocation' ->> 'owner_surplus')::numeric = 12.74,
  'management fee K20.40, owner allocation K81.60, owner surplus K12.74');
select test.ok((:'fx_fare'::jsonb ->> 'operating_km')::numeric = 33 and (:'fx_fare'::jsonb ->> 'duty_minutes')::numeric = 60,
  'operating distance 33 km, duty time 60 min');
select test.ok((select sum((l ->> 'amount')::numeric) from jsonb_array_elements(:'fx_fare'::jsonb -> 'lines') l) = 102,
  'breakdown lines add up to the fare');

-- ---------------------------------------------------------------- rules
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 0.5), '{"minimum_fare": 30}') ->> 'total')::numeric = 30
  and (public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 0.5), '{"minimum_fare": 30}') ->> 'minimum_applied')::boolean,
  'minimum fare is enforced');
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3),
                 '{"apply_regulated_cap": true, "cap_flag_fall": 5, "cap_per_km": 2}') ->> 'total')::numeric = 55,
  'regulated cap limits the fare (5 + 2 × 25 = K55)');
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 40)) ->> 'charged_pickup_km')::numeric = 15,
  'pickup distance charged is capped (max 15 km)');
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 25, 'booking_type', 'scheduled'),
                 '{"scheduled_surcharge": 10}') ->> 'total')::numeric
             > (public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 25)) ->> 'total')::numeric,
  'scheduled booking surcharge is added when configured');
select test.fails(format($$select public.compute_fare_v2(jsonb_build_object('location_id', %L, 'service_class_id', %L, 'trip_km', 10), '{"management_fee_pct": 60, "owner_margin_pct": 50, "payment_fee_pct": 25}')$$, :'tst', :'fx'),
  'nothing to cover costs', 'invalid fee/margin combination is rejected');
select test.fails(format($$insert into public.pricing_rules(location_id, pricing_model, minimum_fare, city_radius_km, apply_regulated_cap, management_fee_pct, owner_margin_pct, payment_fee_pct) values (%L, 'cost_based', 10, 25, false, 60, 50, 25)$$, :'tst'),
  'pricing_denominator_positive', 'invalid pricing versions cannot be saved');
select test.fails(format($$select public.compute_fare_v2(jsonb_build_object('location_id', %L, 'service_class_id', %L, 'trip_km', -1))$$, :'tst', :'fx'),
  'Invalid trip distance', 'negative distance is rejected');

-- class and vehicle inputs
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class', 'premium', 'trip_km', 25)) ->> 'total')::numeric
             > (public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class', 'comfort', 'trip_km', 25)) ->> 'total')::numeric,
  'service classes use their own rates (Premium > Comfort)');
insert into public.vehicles(location_id, registration_number, make, model, category, seating_capacity, litres_per_100km, management_fee_percent)
values (:'tst', 'TST-001', 'Toyota', 'Land Cruiser', 'suv', 6, 15, 25) returning id as tveh \gset
select test.ok((select service_class_id = (select id from public.service_classes where code = 'comfort') from public.vehicles where id = :'tveh'),
  'new vehicles default to Isi Comfort');
select public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'vehicle_id', :'tveh', 'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3)) as vfare \gset
select test.ok((:'vfare'::jsonb -> 'fuel' ->> 'litres_per_100km')::numeric = 15 and (:'vfare'::jsonb -> 'allocation' ->> 'management_fee_pct')::numeric = 25,
  'vehicle fuel use and management agreement override the class/location');

-- fuel price changes affect new quotes only
select test.service();
select public.create_fare_quote(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'vehicle_id', :'tveh',
  'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination_lat', -9.1, 'destination_lng', 147.1,
  'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3, 'distance_source', 'google')) as tq \gset
reset role;
select test.ok(not (:'tq'::jsonb ? 'allocation'), 'customers never see the internal fee / owner allocation');
select test.ok((select service_class_id is not null and vehicle_id = :'tveh' and fuel_price_id is not null and currency = 'PGK'
                       and breakdown ? 'allocation' and expires_at <= now() + interval '5 minutes 1 second'
                from public.fare_quotes where id = (:'tq'::jsonb ->> 'quote_id')::uuid),
  'quote stores class, vehicle, fuel price version, currency, full breakdown and a 5-minute expiry');
insert into public.fuel_prices(location_id, fuel_type, price_per_litre, effective_from, source, notes)
values (:'tst', 'petrol', 7.25, current_date, 'manual', 'price rise');
select test.ok((public.compute_fare_v2(jsonb_build_object('location_id', :'tst', 'vehicle_id', :'tveh', 'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3)) ->> 'total')::numeric
             > (:'tq'::jsonb ->> 'total')::numeric, 'new fuel price raises new quotations');
select test.ok((select total from public.fare_quotes where id = (:'tq'::jsonb ->> 'quote_id')::uuid) = (:'tq'::jsonb ->> 'total')::numeric,
  'existing quotation keeps its original fare');

-- ---------------------------------------------------------------- permissions
select test.login('wwk.disp@demo.test');
select test.fails($$insert into public.service_classes(code, name, litres_per_100km) values ('hack', 'Hack', 5)$$, 'row-level security|permission denied',
  'dispatchers cannot create service classes');
select test.fails(format($$select public.simulate_fare_v2(jsonb_build_object('location_id', %L, 'service_class', 'comfort', 'trip_km', 5))$$, :'tst'),
  'Not authorised', 'staff cannot simulate another location''s pricing');
select test.fails(format($$select public.compute_fare_v2(jsonb_build_object('location_id', %L, 'service_class', 'comfort', 'trip_km', 5))$$, :'tst'),
  'permission denied', 'the raw fare engine is not callable from the app');
reset role;
select test.anon();
select test.fails(format($$select public.compute_fare(%L, 'sedan', 5, null, 0, 0, false)$$, :'tst'), 'permission denied', 'anonymous users cannot call the fare engine');
reset role;
select test.login('admin@demo.test');
insert into public.service_classes(code, name, description, litres_per_100km, fuel_type) values ('women', 'Isi Women', 'Female drivers', 10, 'petrol');
select test.ok(exists (select 1 from public.service_classes where code = 'women'), 'admin can add a service class');
select test.ok((public.simulate_fare_v2(jsonb_build_object('location_id', :'tst', 'service_class_id', :'fx', 'trip_km', 25, 'trip_minutes', 44, 'pickup_km', 3),
                 '{"base_cost": 25}') ->> 'total')::numeric > 102, 'admin can simulate draft values before publishing');
select test.fails($$delete from public.service_classes where code = 'women'$$, 'not permitted|permission denied', 'service classes are switched off, not deleted');
reset role;

select 'COST PRICING TESTS COMPLETE';
