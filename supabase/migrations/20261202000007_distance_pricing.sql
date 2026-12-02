-- =============================================================================
-- IsiDispatch — Distance-based (Uber-style) pricing with monthly fuel prices
--
--   fare = flag-fall
--        + trip km × (fuel cost/km + running cost/km)
--        + depot travel (depot → pickup beyond free km; destination → depot when out of town)
--        + unforeseen-cost allowance %  + IsiFleets margin %
--   then minimum fare, rounding, and (by default) capped at the ICCC-approved
--   maximum taxi fare (flag-fall + per-km × trip km). PNG taxi fares are
--   regulated by the ICCC; fuel price rises do not by themselves authorise
--   higher fares, so the cap is ON by default.
--
-- All parameters live in versioned `pricing_rules` (never edited in place) so
-- every quote/booking can be explained later. Fuel prices are stored monthly
-- per location in `fuel_prices`, synced from ICCC by the fuel-price-sync
-- Edge Function, with admin review for unusual changes.
-- =============================================================================

create type public.fuel_type as enum ('petrol', 'diesel');
create type public.fuel_price_status as enum ('active', 'pending_review', 'rejected');

-- ---------------------------------------------------------------------------
-- Location geography: map centre (initial map view, nearest-branch detection)
-- and the depot drivers start from (e.g. Edai Town for Port Moresby).
-- ---------------------------------------------------------------------------
alter table public.locations
  add column center_lat numeric(9,6) check (center_lat between -90 and 90),
  add column center_lng numeric(9,6) check (center_lng between -180 and 180),
  add column depot_name text,
  add column depot_lat numeric(9,6) check (depot_lat between -90 and 90),
  add column depot_lng numeric(9,6) check (depot_lng between -180 and 180),
  add column iccc_centre_name text;   -- name used in ICCC fuel notices, e.g. 'Port Moresby', 'Wewak'

update public.locations set center_lat = -9.443800, center_lng = 147.180300, iccc_centre_name = 'Port Moresby'
 where code = 'POM' and center_lat is null;
update public.locations set center_lat = -3.553500, center_lng = 143.626800, iccc_centre_name = 'Wewak'
 where code = 'WWK' and center_lat is null;

-- ---------------------------------------------------------------------------
-- Monthly fuel prices (Kina per litre)
-- ---------------------------------------------------------------------------
create table public.fuel_prices (
  id               uuid primary key default gen_random_uuid(),
  location_id      uuid not null references public.locations(id),
  fuel_type        public.fuel_type not null,
  price_per_litre  numeric(8,4) not null check (price_per_litre > 0 and price_per_litre < 100),
  effective_from   date not null,
  source           text not null check (source in ('iccc', 'iccc_average_change', 'manual')),
  source_url       text,
  status           public.fuel_price_status not null default 'active',
  notes            text,
  created_by       uuid references public.profiles(id),   -- null = automatic sync
  reviewed_by      uuid references public.profiles(id),
  reviewed_at      timestamptz,
  created_at       timestamptz not null default now()
);
create unique index uq_fuel_price_active on public.fuel_prices(location_id, fuel_type, effective_from)
  where status = 'active';
create index idx_fuel_prices_lookup on public.fuel_prices(location_id, fuel_type, effective_from desc);

-- ---------------------------------------------------------------------------
-- Versioned pricing rules per location (insert a new version to change)
-- ---------------------------------------------------------------------------
create table public.pricing_rules (
  id                         uuid primary key default gen_random_uuid(),
  location_id                uuid not null references public.locations(id),
  effective_from             timestamptz not null default now(),
  is_enabled                 boolean not null default true,    -- distance pricing on/off for the location
  flag_fall                  numeric(10,2) not null check (flag_fall >= 0),
  running_cost_per_km        numeric(10,4) not null check (running_cost_per_km >= 0), -- driver, wear, maintenance
  per_minute                 numeric(10,4) not null default 0 check (per_minute >= 0),
  minimum_fare               numeric(10,2) not null check (minimum_fare >= 0),
  free_pickup_km             numeric(8,2) not null default 0 check (free_pickup_km >= 0),
  deadhead_charge_pct        numeric(6,2) not null default 100 check (deadhead_charge_pct between 0 and 100),
  city_radius_km             numeric(8,2) not null check (city_radius_km > 0),  -- beyond this from the centre = out of town
  charge_return_out_of_town  boolean not null default true,
  contingency_pct            numeric(6,2) not null default 0 check (contingency_pct between 0 and 100),
  margin_pct                 numeric(6,2) not null default 0 check (margin_pct between 0 and 200),
  round_to                   numeric(6,2) not null default 1 check (round_to > 0),
  road_factor                numeric(4,2) not null default 1.40 check (road_factor between 1 and 3), -- straight line → road km when no map routing
  max_service_km             numeric(8,2) not null default 400 check (max_service_km > 0),
  -- fuel use (L/100 km) and fuel type per vehicle category
  consumption                jsonb not null,
  fuel_types                 jsonb not null,
  -- ICCC maximum taxi fare cap
  apply_regulated_cap        boolean not null default true,
  cap_flag_fall              numeric(10,2) check (cap_flag_fall >= 0),
  cap_per_km                 numeric(10,4) check (cap_per_km >= 0),
  notes                      text,
  created_by                 uuid references public.profiles(id),
  created_at                 timestamptz not null default now(),
  check (not apply_regulated_cap or (cap_flag_fall is not null and cap_per_km is not null))
);
create index idx_pricing_rules_current on public.pricing_rules(location_id, effective_from desc);

-- ---------------------------------------------------------------------------
-- Fare quotes (created only by the fare-quote Edge Function via service role)
-- ---------------------------------------------------------------------------
create table public.fare_quotes (
  id                   uuid primary key default gen_random_uuid(),
  location_id          uuid not null references public.locations(id),
  pricing_rule_id      uuid not null references public.pricing_rules(id),
  vehicle_category     public.vehicle_category not null,
  booking_type         public.booking_type not null,
  pickup_lat           numeric(9,6) not null, pickup_lng numeric(9,6) not null,
  destination_lat      numeric(9,6) not null, destination_lng numeric(9,6) not null,
  trip_km              numeric(8,2) not null,
  trip_minutes         numeric(8,1),
  pickup_deadhead_km   numeric(8,2) not null default 0,
  return_km            numeric(8,2) not null default 0,
  distance_source      text not null check (distance_source in ('google', 'estimate')),
  total                numeric(10,2) not null,
  breakdown            jsonb not null,
  client_ip            text,
  created_at           timestamptz not null default now(),
  expires_at           timestamptz not null
);
create index idx_fare_quotes_created on public.fare_quotes(created_at);

-- Bookings keep the destination pin and the quote that priced them.
alter table public.bookings
  add column destination_lat numeric(9,6) check (destination_lat between -90 and 90),
  add column destination_lng numeric(9,6) check (destination_lng between -180 and 180),
  add column fare_quote_id uuid references public.fare_quotes(id),
  add column distance_km numeric(8,2),
  add column fare_breakdown jsonb;

-- Immutable history
create trigger trg_fare_quotes_immutable before update or delete on public.fare_quotes
  for each row execute function public.tg_block_change();
create trigger trg_pricing_rules_immutable before update or delete on public.pricing_rules
  for each row execute function public.tg_block_change();
create trigger trg_audit_fuel_prices after insert or update or delete on public.fuel_prices
  for each row execute function public.tg_audit();
create trigger trg_audit_pricing_rules after insert on public.pricing_rules
  for each row execute function public.tg_audit();

-- Fuel prices: amounts are never edited; only review status changes.
create or replace function public.tg_fuel_prices_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Fuel prices cannot be deleted' using errcode = 'P0001'; end if;
  if new.price_per_litre <> old.price_per_litre or new.location_id <> old.location_id
     or new.fuel_type <> old.fuel_type or new.effective_from <> old.effective_from then
    raise exception 'Fuel price details cannot be edited; record a new price instead' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger trg_fuel_prices_guard before update or delete on public.fuel_prices
  for each row execute function public.tg_fuel_prices_guard();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.fuel_prices enable row level security;
alter table public.pricing_rules enable row level security;
alter table public.fare_quotes enable row level security;
revoke all on public.fuel_prices, public.pricing_rules, public.fare_quotes from anon;
revoke insert, update, delete on public.fuel_prices, public.fare_quotes from authenticated;

create policy fuel_read on public.fuel_prices for select to authenticated using (public.is_staff());
create policy pricing_read on public.pricing_rules for select to authenticated using (public.has_location_access(location_id));
create policy pricing_insert on public.pricing_rules for insert to authenticated with check (public.is_super_admin());
create policy quotes_read on public.fare_quotes for select to authenticated using (public.has_location_access(location_id));

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public.haversine_km(lat1 numeric, lng1 numeric, lat2 numeric, lng2 numeric)
returns numeric language sql immutable as $$
  select (6371.0 * 2 * asin(sqrt(
    power(sin(radians((lat2 - lat1)::float8) / 2), 2) +
    cos(radians(lat1::float8)) * cos(radians(lat2::float8)) * power(sin(radians((lng2 - lng1)::float8) / 2), 2))))::numeric
$$;

create or replace function public.current_pricing_rule(p_location uuid, p_at timestamptz default now())
returns public.pricing_rules language sql stable security definer set search_path = public as $$
  select * from public.pricing_rules where location_id = p_location and effective_from <= p_at
  order by effective_from desc limit 1
$$;

-- Latest active fuel price for a location on a date (PNG local date).
create or replace function public.current_fuel_price(p_location uuid, p_type public.fuel_type, p_on date default null)
returns public.fuel_prices language sql stable security definer set search_path = public as $$
  select * from public.fuel_prices
  where location_id = p_location and fuel_type = p_type and status = 'active'
    and effective_from <= coalesce(p_on, (now() at time zone public.app_tz())::date)
  order by effective_from desc, created_at desc limit 1
$$;

-- ---------------------------------------------------------------------------
-- Core fare calculation (pure; used by quotes, the admin simulator and tests)
-- ---------------------------------------------------------------------------
create or replace function public.compute_fare(
  p_location uuid, p_category public.vehicle_category, p_trip_km numeric, p_trip_minutes numeric,
  p_pickup_deadhead_km numeric, p_return_km numeric, p_out_of_town boolean,
  p_rule_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  r public.pricing_rules;
  v_cat text := coalesce(p_category, 'sedan')::text;
  v_fuel_type public.fuel_type;
  v_fuel public.fuel_prices;
  v_l100 numeric;
  v_fuel_km numeric; v_cost_km numeric;
  v_trip numeric; v_time numeric;
  v_pickup_billable numeric; v_return_billable numeric; v_deadhead numeric;
  v_sub numeric; v_cont numeric; v_margin numeric; v_raw numeric; v_rounded numeric; v_cap numeric; v_total numeric;
  v_capped boolean := false; v_min_applied boolean := false;
begin
  if p_rule_id is not null then select * into r from public.pricing_rules where id = p_rule_id;
  else r := public.current_pricing_rule(p_location); end if;
  if r.id is null then perform public._err('Distance pricing is not configured for this location'); end if;
  if not r.is_enabled then perform public._err('Distance pricing is switched off for this location'); end if;
  if p_trip_km is null or p_trip_km < 0 then perform public._err('Invalid trip distance'); end if;

  v_fuel_type := coalesce(r.fuel_types ->> v_cat, r.fuel_types ->> 'other', 'petrol')::public.fuel_type;
  v_l100 := coalesce((r.consumption ->> v_cat)::numeric, (r.consumption ->> 'other')::numeric);
  if v_l100 is null then perform public._err('No fuel consumption configured for ' || v_cat); end if;
  v_fuel := public.current_fuel_price(p_location, v_fuel_type);
  if v_fuel.id is null then perform public._err('No ' || v_fuel_type || ' price recorded for this location yet'); end if;

  v_fuel_km := v_fuel.price_per_litre * v_l100 / 100;
  v_cost_km := v_fuel_km + r.running_cost_per_km;

  v_trip := p_trip_km * v_cost_km;
  v_time := coalesce(p_trip_minutes, 0) * r.per_minute;
  v_pickup_billable := greatest(coalesce(p_pickup_deadhead_km, 0) - r.free_pickup_km, 0);
  v_return_billable := case when p_out_of_town and r.charge_return_out_of_town then coalesce(p_return_km, 0) else 0 end;
  v_deadhead := (v_pickup_billable + v_return_billable) * v_cost_km * r.deadhead_charge_pct / 100;

  v_sub := r.flag_fall + v_trip + v_time + v_deadhead;
  v_cont := v_sub * r.contingency_pct / 100;
  v_margin := (v_sub + v_cont) * r.margin_pct / 100;
  v_raw := v_sub + v_cont + v_margin;
  if v_raw < r.minimum_fare then v_raw := r.minimum_fare; v_min_applied := true; end if;
  v_rounded := ceil(v_raw / r.round_to) * r.round_to;

  v_total := v_rounded;
  if r.apply_regulated_cap then
    v_cap := round(r.cap_flag_fall + r.cap_per_km * p_trip_km, 2);
    if v_total > v_cap then v_total := v_cap; v_capped := true; end if;
  end if;

  return jsonb_build_object(
    'total', round(v_total, 2),
    'pricing_rule_id', r.id,
    'vehicle_category', v_cat,
    'fuel', jsonb_build_object('type', v_fuel_type, 'price_per_litre', v_fuel.price_per_litre,
                               'effective_from', v_fuel.effective_from, 'source', v_fuel.source,
                               'litres_per_100km', v_l100),
    'fuel_cost_per_km', round(v_fuel_km, 4),
    'cost_per_km', round(v_cost_km, 4),
    'trip_km', round(p_trip_km, 2), 'trip_minutes', p_trip_minutes,
    'pickup_deadhead_km', round(coalesce(p_pickup_deadhead_km, 0), 2),
    'billable_pickup_km', round(v_pickup_billable, 2),
    'out_of_town', coalesce(p_out_of_town, false),
    'return_km', round(v_return_billable, 2),
    'lines', jsonb_build_array(
      jsonb_build_object('key', 'flag_fall', 'label', 'Flag-fall', 'amount', round(r.flag_fall, 2)),
      jsonb_build_object('key', 'trip', 'label', 'Trip distance', 'amount', round(v_trip, 2)),
      jsonb_build_object('key', 'time', 'label', 'Trip time', 'amount', round(v_time, 2)),
      jsonb_build_object('key', 'deadhead', 'label', 'Driver travel from depot / return', 'amount', round(v_deadhead, 2)),
      jsonb_build_object('key', 'contingency', 'label', 'Unforeseen costs', 'amount', round(v_cont, 2)),
      jsonb_build_object('key', 'margin', 'label', 'Service margin', 'amount', round(v_margin, 2))),
    'calculated', round(v_raw, 2),
    'rounded', round(v_rounded, 2),
    'minimum_applied', v_min_applied,
    'regulated_cap', v_cap,
    'capped', v_capped
  );
end $$;

-- ---------------------------------------------------------------------------
-- Quotes: called by the fare-quote Edge Function (service role) after it has
-- obtained road distances from Google (or estimated them).
-- ---------------------------------------------------------------------------
create or replace function public.create_fare_quote(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_loc public.locations;
  r public.pricing_rules;
  v_cat public.vehicle_category := coalesce(nullif(p ->> 'vehicle_category', '')::public.vehicle_category, 'sedan');
  v_type public.booking_type := coalesce(nullif(p ->> 'booking_type', '')::public.booking_type, 'ride_now');
  v_plat numeric := (p ->> 'pickup_lat')::numeric; v_plng numeric := (p ->> 'pickup_lng')::numeric;
  v_dlat numeric := (p ->> 'destination_lat')::numeric; v_dlng numeric := (p ->> 'destination_lng')::numeric;
  v_trip numeric := (p ->> 'trip_km')::numeric;
  v_out boolean;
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

  v_b := public.compute_fare(v_loc.id, v_cat, v_trip, nullif(p ->> 'trip_minutes', '')::numeric,
           nullif(p ->> 'pickup_deadhead_km', '')::numeric, nullif(p ->> 'return_km', '')::numeric, v_out, r.id);
  v_b := v_b || jsonb_build_object('distance_source', coalesce(p ->> 'distance_source', 'estimate'),
                                   'depot', v_loc.depot_name);
  v_exp := now() + make_interval(mins => public.setting_num('fare_quote_ttl_minutes', 30)::int);

  insert into public.fare_quotes(location_id, pricing_rule_id, vehicle_category, booking_type,
    pickup_lat, pickup_lng, destination_lat, destination_lng, trip_km, trip_minutes,
    pickup_deadhead_km, return_km, distance_source, total, breakdown, client_ip, expires_at)
  values (v_loc.id, r.id, v_cat, v_type, v_plat, v_plng, v_dlat, v_dlng, round(v_trip, 2),
    nullif(p ->> 'trip_minutes', '')::numeric, coalesce(nullif(p ->> 'pickup_deadhead_km', '')::numeric, 0),
    coalesce(nullif(p ->> 'return_km', '')::numeric, 0), coalesce(p ->> 'distance_source', 'estimate'),
    (v_b ->> 'total')::numeric, v_b, p ->> 'client_ip', v_exp)
  returning id into v_id;

  return v_b || jsonb_build_object('quote_id', v_id, 'expires_at', v_exp, 'location_id', v_loc.id);
end $$;

-- Rate limiter for Edge Functions (service role).
create or replace function public.check_rate_limit(p_action text, p_ip text, p_limit int, p_window_minutes int)
returns boolean language plpgsql volatile security definer set search_path = public as $$
begin
  if (select count(*) from public.public_request_log
      where action = p_action and ip = p_ip and created_at > now() - make_interval(mins => p_window_minutes)) >= p_limit then
    return false;
  end if;
  insert into public.public_request_log(action, ip) values (p_action, p_ip);
  return true;
end $$;

-- What the fare-quote function needs to know about a location.
create or replace function public.quote_context(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('location_id', l.id, 'name', l.name, 'center_lat', l.center_lat, 'center_lng', l.center_lng,
           'depot_name', l.depot_name, 'depot_lat', l.depot_lat, 'depot_lng', l.depot_lng,
           'road_factor', r.road_factor, 'enabled', coalesce(r.is_enabled, false))
  from public.locations l
  left join lateral (select * from public.current_pricing_rule(l.id)) r on true
  where l.id = p_location and l.is_active
$$;

-- ---------------------------------------------------------------------------
-- Fuel prices: record (sync or manual), review
-- ---------------------------------------------------------------------------
create or replace function public.record_fuel_price(
  p_location uuid, p_type public.fuel_type, p_price numeric, p_effective_from date,
  p_source text, p_source_url text default null, p_notes text default null)
returns public.fuel_prices language plpgsql volatile security definer set search_path = public as $$
declare
  v_prev public.fuel_prices; v_row public.fuel_prices; v_status public.fuel_price_status := 'active';
  v_limit numeric := public.setting_num('fuel_auto_approve_change_pct', 25);
  v_is_service boolean := auth.uid() is null;   -- Edge Function (service role) or SQL editor
begin
  if not v_is_service and not public.is_super_admin() then perform public._err('Only an administrator can record fuel prices'); end if;
  if p_price is null or p_price <= 0 or p_price >= 100 then perform public._err('Enter the price in Kina per litre, e.g. 6.19'); end if;
  if p_effective_from is null then perform public._err('Effective date is required'); end if;

  -- Idempotent: the same price already active for that month → return it.
  select * into v_row from public.fuel_prices where location_id = p_location and fuel_type = p_type
    and effective_from = p_effective_from and status = 'active' and price_per_litre = round(p_price, 4);
  if v_row.id is not null then return v_row; end if;

  v_prev := public.current_fuel_price(p_location, p_type, p_effective_from);
  -- Automatic prices that move unusually far need an administrator's review.
  if v_is_service and v_prev.id is not null
     and abs(p_price - v_prev.price_per_litre) / v_prev.price_per_litre * 100 > v_limit then
    v_status := 'pending_review';
  end if;
  -- A newer price for the same month replaces the old one (manual correction).
  if v_status = 'active' then
    update public.fuel_prices set status = 'rejected', notes = coalesce(notes || ' · ', '') || 'Superseded',
           reviewed_by = auth.uid(), reviewed_at = now()
     where location_id = p_location and fuel_type = p_type and effective_from = p_effective_from and status = 'active';
  end if;

  insert into public.fuel_prices(location_id, fuel_type, price_per_litre, effective_from, source, source_url, status, notes, created_by)
  values (p_location, p_type, round(p_price, 4), p_effective_from, p_source, p_source_url, v_status, p_notes, auth.uid())
  returning * into v_row;

  if v_status = 'pending_review' then
    insert into public.notifications(user_id, type, title, body)
    select p.id, 'fuel_review', 'Review new ' || p_type || ' price',
           'K' || to_char(p_price, 'FM990.00') || '/L vs K' || to_char(v_prev.price_per_litre, 'FM990.00') || ' last month'
    from public.profiles p where p.is_active and p.role = 'super_admin';
  end if;
  return v_row;
end $$;

create or replace function public.review_fuel_price(p_id uuid, p_approve boolean)
returns public.fuel_prices language plpgsql volatile security definer set search_path = public as $$
declare v public.fuel_prices;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can review fuel prices'); end if;
  select * into v from public.fuel_prices where id = p_id for update;
  if v.id is null or v.status <> 'pending_review' then perform public._err('Nothing to review'); end if;
  if p_approve then
    update public.fuel_prices set status = 'rejected', notes = coalesce(notes || ' · ', '') || 'Superseded', reviewed_by = auth.uid(), reviewed_at = now()
     where location_id = v.location_id and fuel_type = v.fuel_type and effective_from = v.effective_from and status = 'active';
  end if;
  update public.fuel_prices set status = case when p_approve then 'active'::public.fuel_price_status else 'rejected'::public.fuel_price_status end,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_id returning * into v;
  return v;
end $$;

-- Locations that have their own price get ICCC's "all other centres change on
-- average by N toea" applied when the sync cannot read their exact price.
create or replace function public.apply_fuel_average_change(
  p_type public.fuel_type, p_change_kina numeric, p_effective_from date, p_source_url text, p_exclude uuid[])
returns int language plpgsql volatile security definer set search_path = public as $$
declare l record; v_prev public.fuel_prices; n int := 0;
begin
  if auth.uid() is not null and not public.is_super_admin() then perform public._err('Not authorised'); end if;
  for l in select id from public.locations where is_active and not (id = any(coalesce(p_exclude, '{}'))) loop
    if exists (select 1 from public.fuel_prices where location_id = l.id and fuel_type = p_type
               and effective_from = p_effective_from and status in ('active', 'pending_review')) then continue; end if;
    v_prev := public.current_fuel_price(l.id, p_type, p_effective_from);
    if v_prev.id is null then continue; end if;
    perform public.record_fuel_price(l.id, p_type, v_prev.price_per_litre + p_change_kina, p_effective_from,
      'iccc_average_change', p_source_url, 'Previous price ' || to_char(v_prev.price_per_litre, 'FM990.00')
      || ' adjusted by ICCC average change for all centres (' || to_char(p_change_kina * 100, 'FMS990.00') || ' toea). Check the ICCC PDF notice for the exact price.');
    n := n + 1;
  end loop;
  return n;
end $$;

-- Admin simulator: quote any distance without maps (used on the Pricing page).
create or replace function public.simulate_fare(
  p_location uuid, p_category public.vehicle_category, p_trip_km numeric, p_pickup_deadhead_km numeric,
  p_return_km numeric, p_out_of_town boolean)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.has_location_access(p_location) then perform public._err('Not authorised'); end if;
  return public.compute_fare(p_location, p_category, p_trip_km, null, p_pickup_deadhead_km, p_return_km, p_out_of_town);
end $$;

-- ---------------------------------------------------------------------------
-- Public booking options now include map/pricing info
-- ---------------------------------------------------------------------------
create or replace function public.get_booking_options()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'locations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'code', l.code, 'name', l.name, 'province', l.province,
        'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp,
        'operating_hours', l.operating_hours, 'is_open_now', public.is_location_open(l.id, now()),
        'center_lat', l.center_lat, 'center_lng', l.center_lng,
        'distance_pricing', coalesce((select r.is_enabled from public.current_pricing_rule(l.id) r), false),
        'zones', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name) order by z.sort_order, z.name)
                           from public.service_zones z where z.location_id = l.id and z.is_active), '[]'::jsonb)
      ) order by l.sort_order, l.name)
      from public.locations l where l.is_active), '[]'::jsonb),
    'settings', coalesce((select jsonb_object_agg(key, value) from public.settings where is_public), '{}'::jsonb)
  )
$$;

-- ---------------------------------------------------------------------------
-- Public booking: accept a fare quote. A quote with road distances is a fixed
-- upfront price (auto-confirmed when the setting allows); dispatch can still
-- change it before assignment.
-- ---------------------------------------------------------------------------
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
         fare_breakdown = q.breakdown,
         pickup_lat = coalesce(pickup_lat, q.pickup_lat), pickup_lng = coalesce(pickup_lng, q.pickup_lng),
         destination_lat = q.destination_lat, destination_lng = q.destination_lng,
         vehicle_category = coalesce(vehicle_category, q.vehicle_category),
         confirmed_fare = case when v_auto then q.total else confirmed_fare end,
         fare_confirmed_at = case when v_auto then now() else fare_confirmed_at end,
         status = case when v_auto and status = 'pending' then 'confirmed'::public.booking_status else status end
   where id = b.id;
  if v_auto then
    perform public._log(b.id, 'fare_confirmed', 'pending', 'confirmed', null,
      'Upfront fare K' || to_char(q.total, 'FM999990.00') || ' (' || q.trip_km || ' km, distance pricing)');
  end if;
end $$;

create or replace function public.create_public_booking(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_ip text := public._client_ip();
  v_phone text := public.normalize_phone(p ->> 'customer_phone');
  v_req uuid := nullif(p ->> 'client_request_id', '')::uuid;
  v_existing public.bookings;
  v_row public.bookings;
  v_ip_limit int := public.setting_num('public_booking_ip_limit_per_15min', 8)::int;
  v_phone_limit int := public.setting_num('public_booking_open_per_phone', 3)::int;
begin
  if coalesce(p ->> 'website', '') <> '' then perform public._err('Booking could not be submitted'); end if;

  if v_req is not null then
    select * into v_existing from public.bookings where client_request_id = v_req;
    if v_existing.id is not null then
      if v_existing.customer_phone is distinct from v_phone then perform public._err('Duplicate request'); end if;
      return jsonb_build_object('reference', v_existing.reference, 'tracking_token', v_existing.tracking_token,
                                'status', v_existing.status, 'duplicate', true);
    end if;
  end if;

  if (select count(*) from public.public_request_log
      where action = 'public_booking' and ip = v_ip and created_at > now() - interval '15 minutes') >= v_ip_limit then
    perform public._err('Too many booking attempts. Please wait a few minutes or call IsiFleets.');
  end if;
  if v_phone is not null and (select count(*) from public.bookings
      where customer_phone = v_phone and status in ('pending', 'confirmed')
        and created_at > now() - interval '24 hours') >= v_phone_limit then
    perform public._err('You already have bookings waiting for dispatch. Please contact IsiFleets to change them.');
  end if;

  insert into public.public_request_log(action, ip, phone) values ('public_booking', v_ip, v_phone);

  v_row := public._insert_booking(p - 'confirmed_fare', 'website', 'pending', true);
  perform public._apply_quote(v_row.id, nullif(p ->> 'fare_quote_id', '')::uuid, true);
  select * into v_row from public.bookings where id = v_row.id;

  perform public._notify_staff(v_row.location_id, 'booking_new', 'New booking ' || v_row.reference,
    v_row.pickup_location || ' → ' || v_row.destination, v_row.id);

  return jsonb_build_object('reference', v_row.reference, 'tracking_token', v_row.tracking_token,
                            'status', v_row.status, 'duplicate', false);
exception when unique_violation then
  select * into v_existing from public.bookings where client_request_id = v_req;
  if v_existing.id is null then raise; end if;
  return jsonb_build_object('reference', v_existing.reference, 'tracking_token', v_existing.tracking_token,
                            'status', v_existing.status, 'duplicate', true);
end $$;

-- Tracking page: include distance and the destination pin.
create or replace function public.get_booking_by_token(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reference', b.reference, 'status', b.status, 'booking_type', b.booking_type,
    'scheduled_at', b.scheduled_at, 'created_at', b.created_at,
    'customer_name', b.customer_name, 'passengers', b.passengers,
    'pickup_location', b.pickup_location, 'pickup_landmark', b.pickup_landmark,
    'destination', b.destination, 'distance_km', b.distance_km,
    'estimated_fare', b.estimated_fare, 'confirmed_fare', b.confirmed_fare,
    'estimated_pickup_at', b.estimated_pickup_at, 'payment_status', b.payment_status,
    'location', jsonb_build_object('name', l.name, 'code', l.code,
                                   'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp),
    'driver_name', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                        then d.full_name end,
    'vehicle', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                    then jsonb_build_object('registration', v.registration_number, 'make', v.make, 'model', v.model,
                                            'colour', v.colour, 'category', v.category) end,
    'can_cancel', b.status in ('pending', 'confirmed'),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', h.to_status, 'at', h.created_at) order by h.created_at)
                          from public.booking_status_history h
                          where h.booking_id = b.id and h.to_status is not null
                            and h.event in ('created','status','accepted','assigned','fare_confirmed','cancelled')), '[]'::jsonb)
  )
  from public.bookings b
  join public.locations l on l.id = b.location_id
  left join public.drivers d on d.id = b.driver_id
  left join public.vehicles v on v.id = b.vehicle_id
  where b.tracking_token = p_token and length(p_token) >= 24
$$;

-- ---------------------------------------------------------------------------
-- Default configuration — STARTING VALUES to review in Admin → Pricing & Fuel.
-- ICCC cap reflects the ICCC interim taxi fare (Oct–Dec 2026): flag-fall
-- K5.00, K6.70 per km. Update it when ICCC publishes new fares.
-- ---------------------------------------------------------------------------
insert into public.settings(key, value, description, is_public) values
  ('fare_quote_ttl_minutes', '30', 'Minutes a customer fare quote stays valid', false),
  ('auto_confirm_quoted_fares', '1', '1 = map-based quotes are confirmed automatically as the upfront fare (dispatch can still change before assignment)', false),
  ('quote_ip_limit_per_10min', '40', 'Max fare quotes per IP address per 10 minutes (protects Google Maps costs)', false),
  ('fuel_auto_approve_change_pct', '25', 'Automatic fuel prices changing more than this % from last month need admin review', false)
on conflict (key) do nothing;

insert into public.pricing_rules(location_id, flag_fall, running_cost_per_km, minimum_fare, free_pickup_km,
  deadhead_charge_pct, city_radius_km, charge_return_out_of_town, contingency_pct, margin_pct, round_to,
  consumption, fuel_types, apply_regulated_cap, cap_flag_fall, cap_per_km, notes)
select l.id, 5.00, 1.20, 10.00, 5, 100, 25, true, 10, 20, 1,
  '{"sedan":8,"suv":11,"van":12,"minibus":14,"ute":11,"other":10}'::jsonb,
  '{"sedan":"petrol","suv":"diesel","van":"diesel","minibus":"diesel","ute":"diesel","other":"petrol"}'::jsonb,
  true, 5.00, 6.70, 'Starting values — review before go-live'
from public.locations l
where not exists (select 1 from public.pricing_rules r where r.location_id = l.id);

-- ICCC Indicative Retail Fuel Price Notice, effective 8 November 2026.
insert into public.fuel_prices(location_id, fuel_type, price_per_litre, effective_from, source, source_url, notes)
select l.id, f.t::public.fuel_type, f.price, date '2026-11-08', 'iccc',
       'https://iccc.gov.pg/wp-content/uploads/2026/11/IRP-Fuel-Price-Notice-8th-Nov-2026.pdf',
       'ICCC maximum indicative retail price'
from public.locations l
join (values ('POM', 'petrol', 6.1960), ('POM', 'diesel', 6.6901),
             ('WWK', 'petrol', 6.5135), ('WWK', 'diesel', 7.0076)) as f(code, t, price) on f.code = l.code
where not exists (select 1 from public.fuel_prices x where x.location_id = l.id);

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon;
grant execute on function public.get_booking_options() to anon, authenticated;
grant execute on function public.estimate_fare(uuid, uuid, uuid, public.vehicle_category, public.booking_type) to anon, authenticated;
grant execute on function public.create_public_booking(jsonb) to anon, authenticated;
grant execute on function public.get_booking_by_token(text) to anon, authenticated;
grant execute on function public.cancel_booking_by_token(text, text) to anon, authenticated;
grant execute on function public.normalize_phone(text) to anon, authenticated;

revoke execute on function public.create_fare_quote(jsonb), public.check_rate_limit(text, text, int, int),
  public.quote_context(uuid), public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid),
  public._apply_quote(uuid, uuid, boolean), public.apply_fuel_average_change(public.fuel_type, numeric, date, text, uuid[])
  from authenticated;
grant execute on function public.create_fare_quote(jsonb), public.check_rate_limit(text, text, int, int),
  public.quote_context(uuid), public.record_fuel_price(uuid, public.fuel_type, numeric, date, text, text, text),
  public.apply_fuel_average_change(public.fuel_type, numeric, date, text, uuid[]) to service_role;
grant execute on function public.record_fuel_price(uuid, public.fuel_type, numeric, date, text, text, text),
  public.review_fuel_price(uuid, boolean), public.simulate_fare(uuid, public.vehicle_category, numeric, numeric, numeric, boolean),
  public.current_pricing_rule(uuid, timestamptz), public.current_fuel_price(uuid, public.fuel_type, date),
  public.haversine_km(numeric, numeric, numeric, numeric) to authenticated;
grant select on public.fuel_prices, public.pricing_rules, public.fare_quotes to authenticated;
grant insert on public.pricing_rules to authenticated;
