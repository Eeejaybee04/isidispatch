-- =============================================================================
-- Service classes + cost-based fare engine
--
--  * service_classes: admin-managed ride types customers book (Isi Comfort,
--    Isi Premium, Isi XL, ...). Vehicles are assigned to a class; the old
--    vehicle_category enum stays as the vehicle's BODY TYPE (sedan, van, ...).
--  * Vehicles can override fuel use and fuel type.
--  * pricing_rules gain the operating-cost inputs of the IsiFleets fare model:
--
--      distance  = D (trip) + P (driver → pickup) + R (repositioning / return)
--      fuel      = distance × E / 100 × F
--      wear      = distance × W
--      labour    = T (duty minutes) × L
--      cost      = (fuel + wear + labour + B [+ commute share]) × (1 + C)
--      required  = (cost + H) / ((1 − A)(1 − M) − Q)
--      fare      = round_up(max(minimum, required + surcharges)) (+ tax)
--      fee       = fare × A ; owner allocation = fare − fee
--
--    capped at the ICCC regulated taxi fare when the rule says so.
--  * compute_fare_v2(jsonb) is deterministic and server-side only. Quotes store
--    the rule version, fuel price, class, driver, vehicle and full breakdown.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Service classes
-- ---------------------------------------------------------------------------
create table public.service_classes (
  id                  uuid primary key default gen_random_uuid(),
  code                text not null unique check (code ~ '^[a-z][a-z0-9_]{1,30}$'),
  name                text not null check (length(name) between 2 and 60),
  description         text check (length(description) <= 300),
  sort_order          int not null default 0,
  is_active           boolean not null default true,   -- customers can book it
  -- pricing defaults for vehicles in this class (vehicle values override)
  litres_per_100km    numeric(5,2) not null check (litres_per_100km > 0 and litres_per_100km < 60),
  fuel_type           public.fuel_type not null default 'petrol',
  -- optional overrides of the location's pricing rule (null = use the rule)
  wear_per_km         numeric(8,4) check (wear_per_km >= 0),
  labour_per_minute   numeric(8,4) check (labour_per_minute >= 0),
  base_cost           numeric(10,2) check (base_cost >= 0),
  minimum_fare        numeric(10,2) check (minimum_fare >= 0),
  owner_margin_pct    numeric(5,2) check (owner_margin_pct >= 0 and owner_margin_pct < 100),
  management_fee_pct  numeric(5,2) check (management_fee_pct >= 0 and management_fee_pct < 100),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create trigger trg_service_classes_updated before update on public.service_classes
  for each row execute function public.tg_set_updated_at();
create trigger trg_audit_service_classes after insert or update or delete on public.service_classes
  for each row execute function public.tg_audit();
-- classes are switched off, never deleted (bookings and quotes reference them)
create trigger trg_service_classes_no_delete before delete on public.service_classes
  for each row execute function public.tg_block_change();

alter table public.service_classes enable row level security;
create policy service_classes_read on public.service_classes for select to authenticated using (true);
create policy service_classes_insert on public.service_classes for insert to authenticated with check (public.is_super_admin());
create policy service_classes_update on public.service_classes for update to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());
grant select, insert, update on public.service_classes to authenticated;
grant all on public.service_classes to service_role;

-- Starting classes. Pricing inputs are STARTING VALUES to calibrate from real
-- fleet fuel and cost records (Admin → Service classes).
insert into public.service_classes(code, name, description, sort_order, is_active, litres_per_100km, fuel_type,
                                   wear_per_km, owner_margin_pct) values
  ('comfort',   'Isi Comfort',   'Standard comfortable cars for everyday trips', 10, true, 10, 'petrol', null, null),
  ('premium',   'Isi Premium',   'Higher-end vehicles',                          20, true, 12, 'petrol', 0.65, 20),
  ('xl',        'Isi XL',        'Larger vehicles for groups and luggage',       30, true, 13, 'diesel', 0.55, null),
  ('airport',   'Isi Airport',   'Airport transfers',                            40, false, 10, 'petrol', null, null),
  ('hire',      'Isi Hire',      'Scheduled vehicle hire with driver',           50, false, 12, 'petrol', null, null),
  ('corporate', 'Isi Corporate', 'Corporate transport',                          60, false, 12, 'petrol', null, null),
  ('delivery',  'Isi Delivery',  'Parcel delivery (coming later)',               70, false, 11, 'diesel', null, null);

-- ---------------------------------------------------------------------------
-- Vehicles: service class and fuel overrides
-- ---------------------------------------------------------------------------
alter table public.vehicles
  add column service_class_id  uuid references public.service_classes(id),
  add column litres_per_100km  numeric(5,2) check (litres_per_100km > 0 and litres_per_100km < 60),
  add column fuel_type         public.fuel_type;
create index idx_vehicles_service_class on public.vehicles(service_class_id);

update public.vehicles v set service_class_id = sc.id
  from public.service_classes sc
 where v.service_class_id is null
   and sc.code = case when v.category in ('van', 'minibus') then 'xl' else 'comfort' end;

-- New vehicles without a class default to Isi Comfort.
create or replace function public.tg_vehicle_default_class()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.service_class_id is null then
    select id into new.service_class_id from public.service_classes
     where code = case when new.category in ('van', 'minibus') then 'xl' else 'comfort' end;
  end if;
  return new;
end $$;
create trigger trg_vehicle_default_class before insert on public.vehicles
  for each row execute function public.tg_vehicle_default_class();

-- ---------------------------------------------------------------------------
-- Pricing rule inputs
-- ---------------------------------------------------------------------------
alter table public.pricing_rules
  alter column flag_fall set default 0,
  alter column running_cost_per_km set default 0,
  alter column consumption set default '{}'::jsonb,
  alter column fuel_types set default '{}'::jsonb,
  add column pricing_model        text not null default 'per_km' check (pricing_model in ('per_km', 'cost_based')),
  add column wear_per_km          numeric(8,4) not null default 0 check (wear_per_km >= 0),       -- W
  add column labour_per_minute    numeric(8,4) not null default 0 check (labour_per_minute >= 0), -- L
  add column base_cost            numeric(10,2) not null default 0 check (base_cost >= 0),        -- B
  add column owner_margin_pct     numeric(5,2) not null default 0 check (owner_margin_pct >= 0 and owner_margin_pct < 100),     -- M
  add column management_fee_pct   numeric(5,2) not null default 20 check (management_fee_pct >= 0 and management_fee_pct < 100), -- A
  add column payment_fee_pct      numeric(5,2) not null default 0 check (payment_fee_pct >= 0 and payment_fee_pct < 50),        -- Q
  add column payment_fee_fixed    numeric(8,2) not null default 0 check (payment_fee_fixed >= 0),  -- H
  add column repositioning_pct    numeric(5,2) not null default 0 check (repositioning_pct between 0 and 100),
  add column assumed_pickup_km    numeric(6,2) not null default 3 check (assumed_pickup_km >= 0),
  add column max_pickup_km_charged numeric(6,2) not null default 15 check (max_pickup_km_charged >= 0),
  add column avg_speed_kmh        numeric(5,1) not null default 30 check (avg_speed_kmh between 5 and 120),
  add column scheduled_surcharge  numeric(8,2) not null default 0 check (scheduled_surcharge >= 0),
  add column remote_area_surcharge numeric(8,2) not null default 0 check (remote_area_surcharge >= 0),
  add column tax_pct              numeric(5,2) not null default 0 check (tax_pct between 0 and 50),
  add constraint pricing_denominator_positive
    check ((1 - management_fee_pct / 100) * (1 - owner_margin_pct / 100) - payment_fee_pct / 100 > 0);

-- Bookings and quotes reference the class, driver and vehicle priced.
alter table public.bookings add column service_class_id uuid references public.service_classes(id);
alter table public.fare_quotes
  alter column vehicle_category drop not null,
  add column service_class_id uuid references public.service_classes(id),
  add column driver_id        uuid references public.drivers(id),
  add column vehicle_id       uuid references public.vehicles(id),
  add column fuel_price_id    uuid references public.fuel_prices(id),
  add column currency         text not null default 'PGK';

-- Quotes are valid for 5 minutes (configurable).
update public.settings set value = '5', description = 'Minutes a customer fare quote stays valid'
 where key = 'fare_quote_ttl_minutes' and value = '30';

-- ---------------------------------------------------------------------------
-- Deterministic fare calculation
--   p: location_id, service_class_id | service_class (code), vehicle_id,
--      trip_km, trip_minutes, pickup_km, pickup_minutes, out_of_town,
--      return_km, booking_type, rule_id
--   p_overrides: draft rule values (simulator only — never stored)
-- ---------------------------------------------------------------------------
create or replace function public.compute_fare_v2(p jsonb, p_overrides jsonb default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  r public.pricing_rules;
  sc public.service_classes;
  veh public.vehicles;
  v_loc public.locations;
  v_fuel public.fuel_prices;
  v_fuel_type public.fuel_type;
  v_e numeric; v_w numeric; v_l numeric; v_b numeric; v_min numeric;
  v_a numeric; v_m numeric; v_q numeric; v_h numeric; v_c numeric;
  v_d numeric := (p ->> 'trip_km')::numeric;
  v_p numeric; v_p_raw numeric; v_r numeric; v_t numeric; v_trip_min numeric;
  v_out boolean := coalesce((p ->> 'out_of_town')::boolean, false);
  v_dist numeric; v_fuel_cost numeric; v_wear numeric; v_labour numeric;
  v_commute_km numeric := 0; v_commute numeric := 0;
  v_op numeric; v_cont numeric; v_cost numeric; v_den numeric; v_required numeric;
  v_sur_sched numeric := 0; v_sur_remote numeric := 0;
  v_pre numeric; v_rounded numeric; v_tax numeric; v_total numeric; v_cap numeric;
  v_capped boolean := false; v_min_applied boolean := false;
  v_fee numeric; v_owner numeric; v_payfee numeric;
begin
  -- rule (current, or a given version) with optional draft overrides
  if nullif(p ->> 'rule_id', '') is not null then
    select * into r from public.pricing_rules where id = (p ->> 'rule_id')::uuid;
  else
    r := public.current_pricing_rule((p ->> 'location_id')::uuid);
  end if;
  if r.id is null then perform public._err('Pricing is not configured for this location'); end if;
  if p_overrides is not null then
    r := jsonb_populate_record(r, p_overrides - 'id' - 'location_id' - 'created_by' - 'created_at');
  end if;
  if not r.is_enabled then perform public._err('Distance pricing is switched off for this location'); end if;
  select * into v_loc from public.locations where id = r.location_id;

  if v_d is null or v_d < 0 then perform public._err('Invalid trip distance'); end if;

  -- class and vehicle
  if nullif(p ->> 'vehicle_id', '') is not null then
    select * into veh from public.vehicles where id = (p ->> 'vehicle_id')::uuid;
    if veh.id is null then perform public._err('Unknown vehicle'); end if;
  end if;
  if nullif(p ->> 'service_class_id', '') is not null then
    select * into sc from public.service_classes where id = (p ->> 'service_class_id')::uuid;
  elsif nullif(p ->> 'service_class', '') is not null then
    select * into sc from public.service_classes where code = p ->> 'service_class';
  elsif veh.id is not null then
    select * into sc from public.service_classes where id = veh.service_class_id;
  end if;
  if sc.id is null then perform public._err('Unknown service class'); end if;

  -- per-km rule versions keep their original engine
  if r.pricing_model = 'per_km' then
    return public._compute_fare_per_km(r.location_id, coalesce(veh.category, public._class_body_type(sc.code)), v_d,
             nullif(p ->> 'trip_minutes', '')::numeric, nullif(p ->> 'pickup_km', '')::numeric,
             nullif(p ->> 'return_km', '')::numeric, v_out, r.id)
           || jsonb_build_object('pricing_model', 'per_km', 'pickup_km', nullif(p ->> 'pickup_km', '')::numeric,
                                 'repositioning_km', 0,
                                 'service_class', jsonb_build_object('id', sc.id, 'code', sc.code, 'name', sc.name));
  end if;

  -- inputs: vehicle → class → rule
  v_e := coalesce(veh.litres_per_100km, sc.litres_per_100km);
  v_fuel_type := coalesce(veh.fuel_type, sc.fuel_type);
  v_w := coalesce(sc.wear_per_km, r.wear_per_km);
  v_l := coalesce(sc.labour_per_minute, r.labour_per_minute);
  v_b := coalesce(sc.base_cost, r.base_cost);
  v_min := coalesce(sc.minimum_fare, r.minimum_fare);
  v_m := coalesce(sc.owner_margin_pct, r.owner_margin_pct) / 100;
  v_a := coalesce(veh.management_fee_percent, sc.management_fee_pct, r.management_fee_pct) / 100;
  v_q := r.payment_fee_pct / 100;
  v_h := r.payment_fee_fixed;
  v_c := r.contingency_pct / 100;

  if v_a >= 1 or v_m >= 1 then perform public._err('Management fee and owner margin must be below 100%'); end if;
  v_den := (1 - v_a) * (1 - v_m) - v_q;
  if v_den <= 0 then perform public._err('Invalid pricing: fees and margin leave nothing to cover costs'); end if;

  v_fuel := public.current_fuel_price(r.location_id, v_fuel_type);
  if v_fuel.id is null then perform public._err('No approved ' || v_fuel_type || ' price for ' || v_loc.name); end if;

  -- distances (km) and duty time (minutes)
  v_p_raw := coalesce(nullif(p ->> 'pickup_km', '')::numeric, r.assumed_pickup_km);
  v_p := least(greatest(v_p_raw - r.free_pickup_km, 0), r.max_pickup_km_charged);
  v_r := v_d * r.repositioning_pct / 100;
  if v_out and r.charge_return_out_of_town then
    v_r := greatest(v_r, coalesce(nullif(p ->> 'return_km', '')::numeric, 0) * r.deadhead_charge_pct / 100);
  end if;
  v_trip_min := coalesce(nullif(p ->> 'trip_minutes', '')::numeric, v_d / r.avg_speed_kmh * 60);
  v_t := v_trip_min
       + coalesce(nullif(p ->> 'pickup_minutes', '')::numeric * least(1, v_p / nullif(v_p_raw, 0)), v_p / r.avg_speed_kmh * 60)
       + v_r / r.avg_speed_kmh * 60;

  v_dist := v_d + v_p + v_r;
  v_fuel_cost := v_dist * v_e / 100 * v_fuel.price_per_litre;
  v_wear := v_dist * v_w;
  v_labour := v_t * v_l;

  -- drivers' daily depot ⇄ city commute, shared across the day's trips
  v_commute_km := coalesce(r.commute_round_trip_km,
    case when v_loc.depot_lat is not null and v_loc.center_lat is not null
         then 2 * public.haversine_km(v_loc.depot_lat, v_loc.depot_lng, v_loc.center_lat, v_loc.center_lng) * r.road_factor
         else 0 end);
  v_commute := v_commute_km * (v_e / 100 * v_fuel.price_per_litre + v_w) / r.commute_trips_per_day;

  v_op := v_fuel_cost + v_wear + v_labour + v_b + v_commute;
  v_cont := v_op * v_c;
  v_cost := v_op + v_cont;
  v_required := (v_cost + v_h) / v_den;

  if coalesce(p ->> 'booking_type', 'ride_now') = 'scheduled' then v_sur_sched := r.scheduled_surcharge; end if;
  if v_out then v_sur_remote := r.remote_area_surcharge; end if;

  v_pre := v_required + v_sur_sched + v_sur_remote;
  if v_pre < v_min then v_pre := v_min; v_min_applied := true; end if;
  v_rounded := ceil(round(v_pre, 6) / r.round_to) * r.round_to;
  v_tax := round(v_rounded * r.tax_pct / 100, 2);
  v_total := v_rounded + v_tax;

  if r.apply_regulated_cap then
    v_cap := round(r.cap_flag_fall + r.cap_per_km * v_d, 2);
    if v_total > v_cap then v_total := v_cap; v_capped := true; end if;
  end if;

  v_fee := round((v_total - case when v_capped then round(v_total * r.tax_pct / (100 + r.tax_pct), 2) else v_tax end) * v_a, 2);
  v_owner := v_total - v_fee - case when v_capped then round(v_total * r.tax_pct / (100 + r.tax_pct), 2) else v_tax end;
  v_payfee := round(v_total * v_q + v_h, 2);

  return jsonb_build_object(
    'total', round(v_total, 2),
    'currency', 'PGK',
    'pricing_model', 'cost_based',
    'pricing_rule_id', r.id,
    'service_class', jsonb_build_object('id', sc.id, 'code', sc.code, 'name', sc.name),
    'vehicle_id', veh.id,
    'fuel', jsonb_build_object('id', v_fuel.id, 'type', v_fuel_type, 'price_per_litre', v_fuel.price_per_litre,
                               'effective_from', v_fuel.effective_from, 'source', v_fuel.source,
                               'litres_per_100km', v_e),
    'trip_km', round(v_d, 2), 'trip_minutes', round(v_trip_min, 1),
    'pickup_km', round(v_p_raw, 2), 'charged_pickup_km', round(v_p, 2),
    'repositioning_km', round(v_r, 2), 'operating_km', round(v_dist, 2),
    'duty_minutes', round(v_t, 1), 'out_of_town', v_out,
    'commute_km', round(v_commute_km, 2),
    'lines', jsonb_build_array(
      jsonb_build_object('key', 'fuel', 'label', 'Fuel', 'amount', round(v_fuel_cost, 2)),
      jsonb_build_object('key', 'wear', 'label', 'Vehicle wear & maintenance', 'amount', round(v_wear, 2)),
      jsonb_build_object('key', 'labour', 'label', 'Driver time', 'amount', round(v_labour, 2)),
      jsonb_build_object('key', 'base', 'label', 'Base operating cost', 'amount', round(v_b, 2)),
      jsonb_build_object('key', 'commute', 'label', 'Driver commute share (depot ⇄ city)', 'amount', round(v_commute, 2)),
      jsonb_build_object('key', 'contingency', 'label', 'Unforeseen costs', 'amount', round(v_cont, 2)),
      jsonb_build_object('key', 'service', 'label', 'Service fee & owner margin', 'amount', round(v_required - v_cost, 2)),
      jsonb_build_object('key', 'scheduled', 'label', 'Scheduled booking', 'amount', round(v_sur_sched, 2)),
      jsonb_build_object('key', 'remote', 'label', 'Remote area', 'amount', round(v_sur_remote, 2)),
      jsonb_build_object('key', 'rounding', 'label', case when v_min_applied then 'Minimum fare top-up & rounding' else 'Rounding' end,
                         'amount', round(v_rounded - v_required - v_sur_sched - v_sur_remote, 2)),
      jsonb_build_object('key', 'tax', 'label', 'Tax', 'amount', v_tax)),
    'operating_cost', round(v_op, 2),
    'cost_with_contingency', round(v_cost, 2),
    'required', round(v_required, 2),
    'rounded', round(v_rounded, 2),
    'minimum_applied', v_min_applied,
    'regulated_cap', v_cap,
    'capped', v_capped,
    -- internal: never shown to customers
    'allocation', jsonb_build_object(
      'management_fee_pct', round(v_a * 100, 2), 'management_fee', v_fee,
      'owner_allocation', round(v_owner, 2), 'payment_fees', v_payfee,
      'owner_margin_pct', round(v_m * 100, 2),
      'owner_surplus', round(v_owner - v_cost - v_payfee, 2))
  );
end $$;

-- ---------------------------------------------------------------------------
-- Both pricing models stay available. The earlier per-km engine is kept as
-- _compute_fare_per_km; compute_fare / compute_fare_v2 route by the rule's
-- pricing_model so old rule versions and screens keep working.
-- ---------------------------------------------------------------------------
alter function public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid)
  rename to _compute_fare_per_km;

create or replace function public._class_body_type(p_code text)
returns public.vehicle_category language sql immutable as $$
  select case p_code when 'xl' then 'van' when 'premium' then 'suv' when 'delivery' then 'ute' else 'sedan' end::public.vehicle_category
$$;

create or replace function public.compute_fare(
  p_location uuid, p_category public.vehicle_category, p_trip_km numeric, p_trip_minutes numeric,
  p_pickup_deadhead_km numeric, p_return_km numeric, p_out_of_town boolean,
  p_rule_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r public.pricing_rules;
begin
  if p_rule_id is not null then select * into r from public.pricing_rules where id = p_rule_id;
  else r := public.current_pricing_rule(p_location); end if;
  if r.id is not null and r.pricing_model = 'cost_based' then
    return public.compute_fare_v2(jsonb_strip_nulls(jsonb_build_object(
      'location_id', p_location, 'rule_id', r.id,
      'service_class', case when coalesce(p_category, 'sedan') in ('van', 'minibus') then 'xl' else 'comfort' end,
      'trip_km', p_trip_km, 'trip_minutes', p_trip_minutes, 'pickup_km', p_pickup_deadhead_km,
      'return_km', p_return_km, 'out_of_town', p_out_of_town)));
  end if;
  return public._compute_fare_per_km(p_location, p_category, p_trip_km, p_trip_minutes,
    p_pickup_deadhead_km, p_return_km, p_out_of_town, p_rule_id);
end $$;

-- Customer-facing view of a breakdown (no internal allocation).
create or replace function public._public_breakdown(b jsonb)
returns jsonb language sql immutable as $$ select b - 'allocation' $$;

-- ---------------------------------------------------------------------------
-- Quotes (service role, via the fare-quote Edge Function)
-- ---------------------------------------------------------------------------
create or replace function public.create_fare_quote(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_loc public.locations;
  r public.pricing_rules;
  v_type public.booking_type := coalesce(nullif(p ->> 'booking_type', '')::public.booking_type, 'ride_now');
  v_plat numeric := (p ->> 'pickup_lat')::numeric; v_plng numeric := (p ->> 'pickup_lng')::numeric;
  v_dlat numeric := (p ->> 'destination_lat')::numeric; v_dlng numeric := (p ->> 'destination_lng')::numeric;
  v_trip numeric := (p ->> 'trip_km')::numeric;
  v_class text := coalesce(nullif(p ->> 'service_class', ''),
                    case nullif(p ->> 'vehicle_category', '') when 'van' then 'xl' when 'minibus' then 'xl'
                         when null then null else 'comfort' end);
  v_out boolean; v_in jsonb;
  v_b jsonb; v_id uuid; v_exp timestamptz;
begin
  select * into v_loc from public.locations where id = (p ->> 'location_id')::uuid and is_active;
  if v_loc.id is null then perform public._err('Unknown or inactive location'); end if;
  r := public.current_pricing_rule(v_loc.id);
  if r.id is null or not r.is_enabled then perform public._err('Distance pricing is not available for ' || v_loc.name); end if;
  if v_plat is null or v_plng is null or v_dlat is null or v_dlng is null then perform public._err('Pickup and destination pins are required'); end if;
  if v_loc.center_lat is not null and (
       public.haversine_km(v_loc.center_lat, v_loc.center_lng, v_plat, v_plng) > r.max_service_km
    or public.haversine_km(v_loc.center_lat, v_loc.center_lng, v_dlat, v_dlng) > r.max_service_km) then
    perform public._err('This trip is outside the ' || v_loc.name || ' service area. Please call IsiFleets for a quote.');
  end if;
  if v_trip is null or v_trip < 0 or v_trip > r.max_service_km * 2 then perform public._err('Invalid trip distance'); end if;

  v_out := v_loc.center_lat is not null
           and public.haversine_km(v_loc.center_lat, v_loc.center_lng, v_dlat, v_dlng) > r.city_radius_km;

  v_in := jsonb_build_object('location_id', v_loc.id, 'rule_id', r.id, 'trip_km', v_trip,
            'trip_minutes', p -> 'trip_minutes', 'pickup_km', p -> 'pickup_km', 'pickup_minutes', p -> 'pickup_minutes',
            'return_km', p -> 'return_km', 'out_of_town', v_out, 'booking_type', v_type,
            'service_class_id', p -> 'service_class_id', 'service_class', v_class, 'vehicle_id', p -> 'vehicle_id');
  v_b := public.compute_fare_v2(jsonb_strip_nulls(v_in));
  v_b := v_b || jsonb_build_object('distance_source', coalesce(p ->> 'distance_source', 'estimate'),
                                   'depot', v_loc.depot_name);
  v_exp := now() + make_interval(mins => public.setting_num('fare_quote_ttl_minutes', 5)::int);

  insert into public.fare_quotes(location_id, pricing_rule_id, vehicle_category, service_class_id, driver_id, vehicle_id,
    fuel_price_id, booking_type, pickup_lat, pickup_lng, destination_lat, destination_lng, trip_km, trip_minutes,
    pickup_deadhead_km, return_km, distance_source, total, breakdown, client_ip, expires_at)
  values (v_loc.id, r.id, null, (v_b -> 'service_class' ->> 'id')::uuid,
    nullif(p ->> 'driver_id', '')::uuid, nullif(p ->> 'vehicle_id', '')::uuid,
    (v_b -> 'fuel' ->> 'id')::uuid, v_type, v_plat, v_plng, v_dlat, v_dlng, round(v_trip, 2),
    nullif(p ->> 'trip_minutes', '')::numeric,
    -- per-km versions report the depot leg as pickup_deadhead_km and may have no pickup_km
    coalesce((v_b ->> 'pickup_km')::numeric, (v_b ->> 'pickup_deadhead_km')::numeric, 0),
    coalesce(nullif((v_b ->> 'repositioning_km')::numeric, 0), (v_b ->> 'return_km')::numeric, 0),
    coalesce(p ->> 'distance_source', 'estimate'),
    (v_b ->> 'total')::numeric, v_b, p ->> 'client_ip', v_exp)
  returning id into v_id;

  return public._public_breakdown(v_b) || jsonb_build_object('quote_id', v_id, 'expires_at', v_exp, 'location_id', v_loc.id);
end $$;

-- Quotes copy the class onto the booking as well.
create or replace function public._apply_quote(p_booking uuid, p_quote uuid, p_is_public boolean)
returns void language plpgsql volatile security definer set search_path = public as $$
declare b public.bookings; q public.fare_quotes; v_auto boolean;
begin
  if p_quote is null then return; end if;
  select * into b from public.bookings where id = p_booking;
  select * into q from public.fare_quotes where id = p_quote;
  if q.id is null or q.location_id <> b.location_id then perform public._err('Fare quote not found for this location'); end if;
  if q.expires_at < now() then perform public._err('Your fare quote has expired. Please check the price again.'); end if;
  if exists (select 1 from public.bookings where fare_quote_id = q.id and id <> b.id) then
    perform public._err('This fare quote was already used');
  end if;
  v_auto := p_is_public and q.distance_source = 'google' and public.setting_num('auto_confirm_quoted_fares', 1) = 1;
  update public.bookings set fare_quote_id = q.id, estimated_fare = q.total, distance_km = q.trip_km,
         fare_breakdown = public._public_breakdown(q.breakdown),
         pickup_lat = coalesce(pickup_lat, q.pickup_lat), pickup_lng = coalesce(pickup_lng, q.pickup_lng),
         destination_lat = q.destination_lat, destination_lng = q.destination_lng,
         vehicle_category = coalesce(vehicle_category, q.vehicle_category),
         service_class_id = coalesce(q.service_class_id, service_class_id),
         confirmed_fare = case when v_auto then q.total else confirmed_fare end,
         fare_confirmed_at = case when v_auto then now() else fare_confirmed_at end,
         status = case when v_auto and status = 'pending' then 'confirmed'::public.booking_status else status end
   where id = b.id;
  if v_auto then
    perform public._log(b.id, 'fare_confirmed', 'pending', 'confirmed', null,
      'Upfront fare K' || to_char(q.total, 'FM999990.00') || ' (' || q.trip_km || ' km, distance pricing)');
  end if;
end $$;

-- Staff fare simulator: current rule, or draft values before publishing.
create or replace function public.simulate_fare_v2(p jsonb, p_draft jsonb default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.has_location_access((p ->> 'location_id')::uuid) then perform public._err('Not authorised'); end if;
  if p_draft is not null and not public.is_super_admin() then perform public._err('Not authorised'); end if;
  return public.compute_fare_v2(p, p_draft);
end $$;

-- ---------------------------------------------------------------------------
-- Ride types per location = active service classes with an active vehicle
-- ---------------------------------------------------------------------------
create or replace function public.location_ride_types(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', sc.id, 'code', sc.code, 'name', sc.name,
                                               'description', sc.description, 'seats', t.seats, 'vehicles', t.n)
                            order by sc.sort_order, sc.name), '[]'::jsonb)
  from public.service_classes sc
  join (select service_class_id, max(seating_capacity) seats, count(*) n
          from public.vehicles
         where location_id = p_location and status not in ('inactive', 'out_of_service')
         group by service_class_id) t on t.service_class_id = sc.id
  where sc.is_active
$$;

-- ---------------------------------------------------------------------------
-- New rule version for every location. Live prices DO NOT CHANGE: it carries
-- over every current value and keeps the per-km method. The cost-based inputs
-- are STARTING VALUES from the IsiFleets pricing brief; an administrator tests
-- them in Admin → Pricing & Fuel ("Test these values first") and switches the
-- method to cost-based when satisfied.
-- ---------------------------------------------------------------------------
insert into public.pricing_rules(location_id, is_enabled, flag_fall, running_cost_per_km, per_minute, minimum_fare,
  free_pickup_km, deadhead_charge_pct, city_radius_km, charge_return_out_of_town, contingency_pct, margin_pct,
  round_to, road_factor, max_service_km, consumption, fuel_types, apply_regulated_cap, cap_flag_fall, cap_per_km,
  charge_pickup_from_depot, commute_round_trip_km, commute_trips_per_day,
  pricing_model, wear_per_km, labour_per_minute, base_cost, owner_margin_pct, management_fee_pct,
  payment_fee_pct, payment_fee_fixed, repositioning_pct, assumed_pickup_km, max_pickup_km_charged, avg_speed_kmh,
  notes)
select r.location_id, r.is_enabled, r.flag_fall, r.running_cost_per_km, r.per_minute, r.minimum_fare,
  r.free_pickup_km, r.deadhead_charge_pct, r.city_radius_km, r.charge_return_out_of_town, r.contingency_pct, r.margin_pct,
  r.round_to, r.road_factor, r.max_service_km, r.consumption, r.fuel_types, r.apply_regulated_cap, r.cap_flag_fall, r.cap_per_km,
  r.charge_pickup_from_depot, r.commute_round_trip_km, r.commute_trips_per_day,
  'per_km', 0.45, 0.30, 5.00, 15,
  coalesce(public.setting_num('default_management_fee_percent', 20), 20),
  0, 0, 20, 3, 15, 30,
  'Cost-based inputs added (starting values to calibrate); prices unchanged until switched to cost-based'
from public.locations l
cross join lateral (select * from public.current_pricing_rule(l.id)) r
where r.id is not null;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function public.compute_fare_v2(jsonb, jsonb), public.simulate_fare_v2(jsonb, jsonb),
  public._public_breakdown(jsonb), public.tg_vehicle_default_class(), public._class_body_type(text),
  public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid),
  public._compute_fare_per_km(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid)
  from public, anon, authenticated;
grant execute on function public.compute_fare_v2(jsonb, jsonb),
  public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid) to service_role;
grant execute on function public.simulate_fare_v2(jsonb, jsonb) to authenticated, service_role;
grant execute on function public.location_ride_types(uuid) to anon, authenticated, service_role;
