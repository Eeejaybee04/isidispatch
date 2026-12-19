-- =============================================================================
-- Zotkat Mobility — Phase 2 (3/4): tenant-scoped database functions
--
-- Every SECURITY DEFINER function (these bypass RLS) now works inside one
-- operator:
--   * staff/driver functions check that the record belongs to the caller's
--     operator (the tenant guard trigger also refuses cross-operator writes)
--   * finance officers and fleet managers get exactly their functions
--   * public functions (booking, quotes, tracking, nearby cars, driver
--     applications) work out the operator from the record, refuse requests
--     coming from another operator's website, and read that operator's settings
--   * notifications go only to staff of the record's operator
--   * booking references use the operator's own prefix (IsiFleets keeps "IF")
--   * messages use the operator's name instead of "IsiFleets"
--   * storage policies check the record's operator
-- Functions with small changes are regenerated from their current definitions
-- with exact patches (see section B); others are written out in full (A, C).
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- A. Helpers and functions rewritten in full
-- -----------------------------------------------------------------------------
create or replace function public._tenant_currency(p_tenant uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select value #>> '{}' from public.tenant_settings where tenant_id = p_tenant and key = 'currency'),
                  (select j.currency_code from public.tenants t join public.jurisdictions j on j.code = t.jurisdiction_code
                    where t.id = p_tenant))
$$;

create or replace function public._uuid_or_null(p text)
returns uuid language plpgsql immutable as $$
begin
  return nullif(trim(p), '')::uuid;
exception when invalid_text_representation then
  return null;
end $$;

-- Notify the staff of the location's operator only
create or replace function public._notify_staff(p_location uuid, p_type text, p_title text, p_body text, p_booking uuid)
returns void language sql security definer set search_path = public as $$
  insert into public.notifications(user_id, type, title, body, booking_id, tenant_id)
  select distinct m.user_id, p_type, p_title, p_body, p_booking, l.tenant_id
  from public.locations l
  join public.tenant_memberships m on m.tenant_id = l.tenant_id
  where l.id = p_location and m.is_active and m.grant_id is null
    and (m.expires_at is null or m.expires_at > now())
    and (m.role in ('operator_owner', 'operator_admin')
         or (m.role = 'dispatcher' and exists (select 1 from public.user_locations ul
                                               where ul.user_id = m.user_id and ul.location_id = p_location))
         or (m.role = 'finance_officer' and (p_type like 'payment%' or p_type = 'refund_needed'))
         or (m.role = 'fleet_manager' and p_type = 'driver_application'))
    and m.user_id is distinct from auth.uid();
$$;

-- Booking reference: <operator prefix>-<location code>-<number>
create or replace function public._next_reference(p_location uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_code text; v_seq bigint; v_prefix text;
begin
  update public.locations set booking_seq = booking_seq + 1
   where id = p_location
   returning code, booking_seq, (select t.booking_prefix from public.tenants t where t.id = locations.tenant_id)
        into v_code, v_seq, v_prefix;
  if v_code is null or v_prefix is null then perform public._err('Unknown location'); end if;
  return v_prefix || '-' || v_code || '-' || lpad(v_seq::text, 6, '0');
end $$;

-- Customers are per operator: the same phone can be a customer of two operators
create or replace function public._upsert_customer(p_name text, p_phone text, p_location uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_tenant uuid;
begin
  if p_phone is null then return null; end if;
  select tenant_id into v_tenant from public.locations where id = p_location;
  if v_tenant is null then perform public._err('Unknown location'); end if;
  insert into public.customers(full_name, phone, preferred_location_id, tenant_id)
  values (p_name, p_phone, p_location, v_tenant)
  on conflict (tenant_id, phone) do update
    set preferred_location_id = coalesce(public.customers.preferred_location_id, excluded.preferred_location_id)
  returning id into v_id;
  return v_id;
end $$;

-- Report filter: dispatch access, or operator-wide for finance / fleet roles
create or replace function public._loc_ok(p_filter uuid, p_loc uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select (p_filter is null or p_filter = p_loc)
     and (public.has_location_access(p_loc) or ((public.can_finance() or public.can_fleet()) and public._tenant_loc(p_loc)))
$$;

create or replace function public._is_online_method(p_method public.payment_method)
returns boolean language sql stable security definer set search_path = public as $$
  select p_method is not null
     and public._setting_text('online_payment_provider', 'none') <> 'none'
     and coalesce(public._setting_value('online_payment_methods') ? p_method::text, false)
$$;

-- Vehicle defaults come from the vehicle's own operator
create or replace function public.tg_vehicle_default_class()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.service_class_id is null then
    select id into new.service_class_id from public.service_classes
     where tenant_id = new.tenant_id
       and code = case when new.category in ('van', 'minibus') then 'xl' else 'comfort' end;
  end if;
  return new;
end $$;

create or replace function public.tg_vehicle_default_fee()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.management_fee_percent is null then
    select coalesce((select ts.value #>> '{}' from public.tenant_settings ts
                      where ts.tenant_id = new.tenant_id and ts.key = 'default_management_fee_percent'),
                    (select s.value #>> '{}' from public.settings s where s.key = 'default_management_fee_percent'))::numeric
      into new.management_fee_percent;
  end if;
  if new.management_fee_percent is null then
    raise exception 'management_fee_percent is required (no default configured in settings)';
  end if;
  new.registration_number := upper(regexp_replace(trim(new.registration_number), '\s+', ' ', 'g'));
  return new;
end $$;

-- Public booking options: only the locations and public settings of the
-- operator that this website (or signed-in user) belongs to
create or replace function public.get_booking_options()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid := public._ctx_tenant();
begin
  if v_t is null then
    return jsonb_build_object('operator', null, 'locations', '[]'::jsonb, 'settings', '{}'::jsonb);
  end if;
  perform public._set_ctx(v_t);
  return jsonb_build_object(
    'operator', (select jsonb_build_object('name', t.name, 'slug', t.slug) from public.tenants t where t.id = v_t),
    'locations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'code', l.code, 'name', l.name, 'province', l.province,
        'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp,
        'operating_hours', l.operating_hours, 'is_open_now', public.is_location_open(l.id, now()),
        'center_lat', l.center_lat, 'center_lng', l.center_lng,
        'distance_pricing', coalesce((select r.is_enabled from public.current_pricing_rule(l.id) r), false),
        'ride_types', public.location_ride_types(l.id),
        'fuel', public.location_fuel(l.id),
        'zones', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name) order by z.sort_order, z.name)
                           from public.service_zones z where z.location_id = l.id and z.is_active), '[]'::jsonb)
      ) order by l.sort_order, l.name)
      from public.locations l where l.is_active and l.tenant_id = v_t), '[]'::jsonb),
    'settings', coalesce((select jsonb_object_agg(s.key, public._setting_value(s.key))
                            from public.settings s where s.is_public), '{}'::jsonb));
end $$;

-- Fare-quote context (server code passes the browser's origin)
drop function if exists public.quote_context(uuid);
create or replace function public.quote_context(p_location uuid, p_origin text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid;
begin
  select tenant_id into v_t from public.locations where id = p_location and is_active;
  if v_t is null then return null; end if;
  if nullif(p_origin, '') is not null then perform set_config('app.client_origin', p_origin, true); end if;
  perform public._set_ctx(v_t);
  perform public._assert_public_tenant(v_t);
  return (select jsonb_build_object('location_id', l.id, 'name', l.name, 'center_lat', l.center_lat, 'center_lng', l.center_lng,
           'depot_name', l.depot_name, 'depot_lat', l.depot_lat, 'depot_lng', l.depot_lng,
           'road_factor', r.road_factor, 'enabled', coalesce(r.is_enabled, false), 'tenant_id', l.tenant_id)
          from public.locations l
          left join lateral (select * from public.current_pricing_rule(l.id)) r on true
          where l.id = p_location);
end $$;

-- Google usage is platform-wide. The limit alert is always written to the
-- platform audit log; in-app it goes to the admins of the operator whose
-- request hit the limit (or the default operator for public requests).
create or replace function public.google_usage_take(p_api text, p_units integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_limit int := public.setting_num('google_routes_daily_limit', 2000)::int;
  v_used int; v_refused int;
begin
  perform pg_advisory_xact_lock(hashtext('google_usage'));
  select coalesce(sum(units), 0), coalesce(sum(refused), 0) into v_used, v_refused
    from public.google_api_usage where day = public._png_today();
  if v_used + greatest(p_units, 1) > v_limit then
    insert into public.google_api_usage(day, api, refused) values (public._png_today(), p_api, 1)
    on conflict (day, api) do update set refused = google_api_usage.refused + 1;
    if v_refused = 0 then
      insert into public.audit_logs(action, table_name, new_data, actor_level)
      values ('GOOGLE_LIMIT_REACHED', 'google_api_usage', jsonb_build_object('limit', v_limit, 'day', public._png_today()), 'system');
      insert into public.notifications(user_id, type, title, body, tenant_id)
      select m.user_id, 'google_limit', 'Google Maps daily limit reached',
             'The app used its ' || v_limit || ' Google route units for today. Fares are estimated and drivers are not listed until tomorrow.',
             m.tenant_id
        from public.tenant_memberships m
       where m.tenant_id = case when auth.uid() is not null then public.current_tenant_id()
                                else (select id from public.tenants where is_default) end
         and m.is_active and m.grant_id is null and m.role in ('operator_owner', 'operator_admin');
    end if;
    return false;
  end if;
  insert into public.google_api_usage(day, api, units) values (public._png_today(), p_api, greatest(p_units, 1))
  on conflict (day, api) do update set units = google_api_usage.units + greatest(p_units, 1);
  return true;
end $$;

-- The payment provider setting of the operator that owns a payment attempt
create or replace function public.payment_provider_mode(p_intent uuid)
returns text language plpgsql security definer set search_path = public as $$
begin
  perform public._set_ctx((select tenant_id from public.payment_intents where id = p_intent));
  return public._setting_text('online_payment_provider', 'none');
end $$;

-- Public token / location functions: the original bodies become internal
-- helpers; the public wrappers set the operator and check the website first.
do $$ begin
  if to_regprocedure('public._booking_json(text)') is null then
    alter function public.get_booking_by_token(text) rename to _booking_json;
  end if;
  if to_regprocedure('public._nearby_cars(uuid)') is null then
    alter function public.nearby_cars(uuid) rename to _nearby_cars;
  end if;
  if to_regprocedure('public._estimate_fare(uuid,uuid,uuid,public.vehicle_category,public.booking_type)') is null then
    alter function public.estimate_fare(uuid, uuid, uuid, public.vehicle_category, public.booking_type) rename to _estimate_fare;
  end if;
end $$;

create or replace function public.get_booking_by_token(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid;
begin
  select tenant_id into v_t from public.bookings where tracking_token = p_token and length(p_token) >= 24;
  if v_t is null then return null; end if;
  perform public._set_ctx(v_t);
  perform public._assert_public_tenant(v_t);
  return public._booking_json(p_token);
end $$;

create or replace function public.nearby_cars(p_location uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid;
begin
  select tenant_id into v_t from public.locations where id = p_location and is_active;
  if v_t is null then return jsonb_build_object('count', 0, 'cells', '[]'::jsonb); end if;
  perform public._set_ctx(v_t);
  perform public._assert_public_tenant(v_t);
  return public._nearby_cars(p_location);
end $$;

create or replace function public.estimate_fare(p_location uuid, p_pickup_zone uuid, p_dest_zone uuid,
  p_category public.vehicle_category default null, p_type public.booking_type default 'ride_now')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid;
begin
  select tenant_id into v_t from public.locations where id = p_location;
  if v_t is null then return jsonb_build_object('amount', null, 'is_custom', true, 'fare_type', null); end if;
  perform public._set_ctx(v_t);
  perform public._assert_public_tenant(v_t);
  return public._estimate_fare(p_location, p_pickup_zone, p_dest_zone, p_category, p_type);
end $$;

-- -----------------------------------------------------------------------------
-- B. Functions regenerated from their current definitions with exact patches
-- -----------------------------------------------------------------------------
-- _insert_booking
CREATE OR REPLACE FUNCTION public._insert_booking(p jsonb, p_source booking_source, p_status booking_status, p_is_public boolean)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_loc public.locations;
  v_name text := nullif(trim(p ->> 'customer_name'), '');
  v_phone text := public.normalize_phone(p ->> 'customer_phone');
  v_type public.booking_type := coalesce(nullif(p ->> 'booking_type', '')::public.booking_type, 'ride_now');
  v_sched timestamptz := nullif(p ->> 'scheduled_at', '')::timestamptz;
  v_pzone uuid := nullif(p ->> 'pickup_zone_id', '')::uuid;
  v_dzone uuid := nullif(p ->> 'destination_zone_id', '')::uuid;
  v_cat public.vehicle_category := nullif(p ->> 'vehicle_category', '')::public.vehicle_category;
  v_pass int := coalesce(nullif(p ->> 'passengers', '')::int, 1);
  v_fare record;
  v_row public.bookings;
begin
  select * into v_loc from public.locations where id = nullif(p ->> 'location_id', '')::uuid;
  if v_loc.id is null or not v_loc.is_active then
    perform public._err('Please choose an active operating location');
  end if;
  perform public._set_ctx(v_loc.tenant_id);
  if p_is_public then perform public._assert_public_tenant(v_loc.tenant_id); end if;
  if v_name is null or length(v_name) > 120 then perform public._err('Please enter the customer name'); end if;
  if v_phone is null and p_source <> 'walk_in' then perform public._err('Please enter a valid mobile number'); end if;
  if length(coalesce(trim(p ->> 'pickup_location'), '')) < 2 then perform public._err('Please enter the pickup location'); end if;
  if length(coalesce(trim(p ->> 'destination'), '')) < 2 then perform public._err('Please enter the destination'); end if;
  if v_pass < 1 or v_pass > 60 then perform public._err('Number of passengers must be between 1 and 60'); end if;

  if v_pzone is not null and not exists (select 1 from public.service_zones where id = v_pzone and location_id = v_loc.id) then
    perform public._err('Pickup zone does not belong to this location');
  end if;
  if v_dzone is not null and not exists (select 1 from public.service_zones where id = v_dzone and location_id = v_loc.id) then
    perform public._err('Destination zone does not belong to this location');
  end if;

  if v_type = 'scheduled' then
    if v_sched is null then perform public._err('Please choose a pickup date and time'); end if;
    if p_is_public and v_sched < now() + interval '10 minutes' then
      perform public._err('Scheduled pickups must be at least 10 minutes from now');
    end if;
    if v_sched > now() + interval '90 days' then perform public._err('Bookings can be scheduled up to 90 days ahead'); end if;
  else
    v_sched := null;
  end if;

  if p_is_public and not public.is_location_open(v_loc.id, coalesce(v_sched, now())) then
    perform public._err(v_loc.name || ' is closed at the requested time. Please choose another time or contact ' || public._brand_name() || '.');
  end if;

  select * into v_fare from public.match_fare(v_loc.id, v_pzone, v_dzone, v_cat, v_type);

  insert into public.bookings(
    reference, location_id, customer_id, customer_name, customer_phone,
    pickup_location, pickup_landmark, pickup_zone_id, pickup_lat, pickup_lng,
    destination, destination_zone_id, passengers, booking_type, scheduled_at,
    vehicle_category, instructions, source, status, fare_rule_id, estimated_fare,
    tracking_token, client_request_id, created_by)
  values (
    public._next_reference(v_loc.id), v_loc.id,
    public._upsert_customer(v_name, v_phone, v_loc.id), v_name, v_phone,
    left(trim(p ->> 'pickup_location'), 300), nullif(left(trim(p ->> 'pickup_landmark'), 300), ''), v_pzone,
    nullif(p ->> 'pickup_lat', '')::numeric, nullif(p ->> 'pickup_lng', '')::numeric,
    left(trim(p ->> 'destination'), 300), v_dzone, v_pass, v_type, v_sched,
    v_cat, nullif(left(trim(p ->> 'instructions'), 1000), ''), p_source, p_status,
    v_fare.fare_rule_id, v_fare.amount,
    public._new_token(), nullif(p ->> 'client_request_id', '')::uuid, auth.uid())
  returning * into v_row;

  perform public._log(v_row.id, 'created', null, p_status, null, 'Source: ' || p_source::text);
  return v_row;
end $function$;

-- _reserve_driver
CREATE OR REPLACE FUNCTION public._reserve_driver(p_booking uuid, p_quote uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare b public.bookings; q public.fare_quotes; d public.drivers; v_block record; v_secs int;
begin
  select * into q from public.fare_quotes where id = p_quote;
  if q.driver_id is null then return; end if;
  select * into b from public.bookings where id = p_booking for update;
  if q.distance_source <> 'google' then perform public._err('Driver selection needs a map route. Please try again.'); end if;
  if b.booking_type <> 'ride_now' then perform public._err('Drivers can be chosen for rides now. Scheduled rides are assigned by ' || public._brand_name() || '.'); end if;
  select * into d from public.drivers where id = q.driver_id for update;
  if d.availability <> 'available' or not public._gps_fresh(d.id) then
    perform public._err('This driver is no longer available. Please choose another driver.');
  end if;
  select * into v_block from public._driver_block_reason(d.id, b.passengers);
  if v_block.reason is not null or v_block.vehicle_id is distinct from q.vehicle_id then
    perform public._err('This driver is no longer available. Please choose another driver.');
  end if;
  v_secs := public.setting_num('driver_accept_seconds', 30)::int;
  begin
    update public.bookings set status = 'assigned', driver_id = d.id, vehicle_id = q.vehicle_id, assigned_at = now(),
           confirmed_fare = q.total, fare_confirmed_at = coalesce(fare_confirmed_at, now()),
           driver_selected_by_customer = true, reservation_expires_at = now() + make_interval(secs => v_secs)
     where id = b.id;
    insert into public.booking_pins(booking_id, pin)
    values (b.id, lpad(floor(random() * 10000)::int::text, 4, '0'))
    on conflict (booking_id) do nothing;
  exception when unique_violation then
    perform public._err('This driver has just been booked by someone else. Please choose another driver.');
  end;
  update public.drivers set availability = 'busy' where id = d.id;
  update public.vehicles set status = 'on_trip' where id = q.vehicle_id;
  perform public._log(b.id, 'assigned', b.status, 'assigned', d.id, 'Chosen by the customer — waiting for the driver to accept');
  perform public._notify_driver(d.id, 'booking_request', 'New ride request ' || b.reference,
    b.pickup_location || ' → ' || b.destination, b.id);
end $function$;

-- cancel_booking_by_token
CREATE OR REPLACE FUNCTION public.cancel_booking_by_token(p_token text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v public.bookings;
begin
  select * into v from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  perform public._set_ctx(v.tenant_id);
  perform public._assert_public_tenant(v.tenant_id);
  if not (v.status in ('pending', 'confirmed', 'assigned')
          or (v.status = 'accepted' and v.pay_before_dispatch and v.payment_status <> 'paid')) then
    perform public._err('This booking can no longer be cancelled online. Please call ' || public._brand_name() || '.');
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(), reservation_expires_at = null, payment_due_at = null,
         cancel_reason = coalesce(nullif(left(trim(p_reason), 300), ''), 'Cancelled by customer')
   where id = v.id;
  update public.payment_intents set status = 'cancelled', updated_at = now() where booking_id = v.id and status in ('created', 'pending');
  perform public._release(v.driver_id, v.vehicle_id);
  perform public._log(v.id, 'cancelled', v.status, 'cancelled', null, 'Cancelled by customer');
  perform public._notify_driver(v.driver_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled by the customer', null, v.id);
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Customer cancelled ' || v.reference, p_reason, v.id);
  return jsonb_build_object('reference', v.reference, 'status', 'cancelled');
end $function$;

-- confirm_pickup
CREATE OR REPLACE FUNCTION public.confirm_pickup(p_booking uuid, p_pin text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v public.bookings; v_driver uuid := public.current_driver_id(); v_pin text;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or v.driver_id is distinct from v_driver then perform public._err('Booking not found'); end if;
  if v.status not in ('driver_en_route', 'driver_arrived') then perform public._err('You can only start the trip at the pickup'); end if;
  select pin into v_pin from public.booking_pins where booking_id = v.id;
  if (select count(*) from public.booking_status_history where booking_id = v.id and event = 'pin_failed') >= 5 then
    perform public._err('Too many wrong PINs. Please call ' || public._brand_name() || ' dispatch.');
  end if;
  if v_pin is not null and v_pin is distinct from trim(p_pin) then
    perform public._log(v.id, 'pin_failed', v.status, v.status, v_driver, 'Wrong pickup PIN entered');
    perform public._err('That PIN is not correct. Ask the passenger for the PIN on their booking.');
  end if;
  update public.bookings set pickup_verified_at = now() where id = v.id;
  return public.update_trip_status(v.id, 'passenger_picked_up', 'PIN confirmed');
end $function$;

-- create_fare_quote
CREATE OR REPLACE FUNCTION public.create_fare_quote(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  if nullif(p ->> 'client_origin', '') is not null then perform set_config('app.client_origin', p ->> 'client_origin', true); end if;
  perform public._set_ctx(v_loc.tenant_id);
  perform public._assert_public_tenant(v_loc.tenant_id);
  r := public.current_pricing_rule(v_loc.id);
  if r.id is null or not r.is_enabled then perform public._err('Distance pricing is not available for ' || v_loc.name); end if;
  if v_plat is null or v_plng is null or v_dlat is null or v_dlng is null then perform public._err('Pickup and destination pins are required'); end if;
  if v_loc.center_lat is not null and (
       public.haversine_km(v_loc.center_lat, v_loc.center_lng, v_plat, v_plng) > r.max_service_km
    or public.haversine_km(v_loc.center_lat, v_loc.center_lng, v_dlat, v_dlng) > r.max_service_km) then
    perform public._err('This trip is outside the ' || v_loc.name || ' service area. Please call ' || public._brand_name() || ' for a quote.');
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
end $function$;

-- create_public_booking
CREATE OR REPLACE FUNCTION public.create_public_booking(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ip text := public._client_ip();
  v_phone text := public.normalize_phone(p ->> 'customer_phone');
  v_req uuid := nullif(p ->> 'client_request_id', '')::uuid;
  v_existing public.bookings;
  v_row public.bookings;
  v_ip_limit int;
  v_phone_limit int;
  v_tenant uuid;
begin
  select tenant_id into v_tenant from public.locations where id = public._uuid_or_null(p ->> 'location_id');
  if v_tenant is not null then
    perform public._set_ctx(v_tenant);
    perform public._assert_public_tenant(v_tenant);
  end if;
  v_ip_limit := public.setting_num('public_booking_ip_limit_per_15min', 8)::int;
  v_phone_limit := public.setting_num('public_booking_open_per_phone', 3)::int;
  if coalesce(p ->> 'website', '') <> '' then perform public._err('Booking could not be submitted'); end if;

  if v_req is not null then
    select * into v_existing from public.bookings where client_request_id = v_req and tenant_id is not distinct from v_tenant;
    if v_existing.id is not null then
      if v_existing.customer_phone is distinct from v_phone then perform public._err('Duplicate request'); end if;
      return jsonb_build_object('reference', v_existing.reference, 'tracking_token', v_existing.tracking_token,
                                'status', v_existing.status, 'duplicate', true);
    end if;
  end if;

  if (select count(*) from public.public_request_log
      where action = 'public_booking' and ip = v_ip and created_at > now() - interval '15 minutes') >= v_ip_limit then
    perform public._err('Too many booking attempts. Please wait a few minutes or call ' || public._brand_name() || '.');
  end if;
  if v_phone is not null and (select count(*) from public.bookings
      where customer_phone = v_phone and tenant_id = v_tenant and status in ('pending', 'confirmed')
        and created_at > now() - interval '24 hours') >= v_phone_limit then
    perform public._err('You already have bookings waiting for dispatch. Please contact ' || public._brand_name() || ' to change them.');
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
  select * into v_existing from public.bookings where client_request_id = v_req and tenant_id is not distinct from v_tenant;
  if v_existing.id is null then raise; end if;
  return jsonb_build_object('reference', v_existing.reference, 'tracking_token', v_existing.tracking_token,
                            'status', v_existing.status, 'duplicate', true);
end $function$;

-- create_public_booking_v2
CREATE OR REPLACE FUNCTION public.create_public_booking_v2(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_res jsonb; v_method text := nullif(p ->> 'payment_method', ''); v_id uuid;
begin
  perform public._set_ctx((select tenant_id from public.locations where id = public._uuid_or_null(p ->> 'location_id')));
  if v_method is not null and v_method not in
     ('card', 'mobile_banking', 'kina_qr', 'bsp_pay_link', 'cash', 'bsp_pay', 'bank_transfer', 'eftpos', 'corporate_account', 'other') then
    perform public._err('Unknown payment method');
  end if;
  if public.setting_num('cash_bookings_allowed', 1) = 0 and coalesce(v_method, 'cash') = 'cash' then
    perform public._err('' || public._brand_name() || ' is cashless. Please choose card or another electronic payment.');
  end if;
  v_res := public.create_public_booking(p - 'payment_method');
  if not coalesce((v_res ->> 'duplicate')::boolean, false) then
    select id into v_id from public.bookings where reference = v_res ->> 'reference';
    if v_method is not null then
      update public.bookings set intended_payment_method = v_method::public.payment_method
       where id = v_id and intended_payment_method is null;
    end if;
    perform public._reserve_driver(v_id, nullif(p ->> 'fare_quote_id', '')::uuid);
    select v_res || jsonb_build_object('status', status, 'pay_online', pay_before_dispatch) into v_res from public.bookings where id = v_id;
  end if;
  return v_res;
end $function$;

-- payment_open_intent
CREATE OR REPLACE FUNCTION public.payment_open_intent(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  b public.bookings; i public.payment_intents;
  v_provider text;
  v_due numeric;
begin
  select * into b from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if b.id is null then perform public._err('Booking not found'); end if;
  perform public._set_ctx(b.tenant_id);
  perform public._assert_public_tenant(b.tenant_id);
  v_provider := public._setting_text('online_payment_provider', 'none');
  if v_provider not in ('sandbox', 'bsp') then perform public._err('Online payment is not available. Please pay as arranged with ' || public._brand_name() || '.'); end if;
  if b.status in ('trip_completed', 'cancelled', 'declined', 'expired') then perform public._err('This booking is ' || b.status || ' and cannot be paid online'); end if;
  if b.status = 'assigned' then perform public._err('Please wait for the driver to accept before paying'); end if;
  if not public._is_online_method(b.intended_payment_method) then perform public._err('This booking is not set up for online payment'); end if;
  if b.confirmed_fare is null then perform public._err('The fare has not been confirmed yet'); end if;
  v_due := b.confirmed_fare - coalesce(b.amount_paid, 0);
  if b.payment_status = 'paid' or v_due <= 0 then perform public._err('This booking is already paid'); end if;
  if b.payment_due_at is not null and b.payment_due_at < now() then perform public._err('The time to pay has run out'); end if;

  -- close stale attempts; reuse an open one for the same amount and provider
  update public.payment_intents set status = 'expired', updated_at = now()
   where booking_id = b.id and status in ('created', 'pending') and (expires_at < now() or amount <> v_due or provider <> v_provider);
  select * into i from public.payment_intents
   where booking_id = b.id and status in ('created', 'pending') order by created_at desc limit 1;
  if i.id is null then
    if (select count(*) from public.payment_intents where booking_id = b.id) >= 10 then
      perform public._err('Too many payment attempts. Please call ' || public._brand_name() || '.');
    end if;
    insert into public.payment_intents(booking_id, provider, method, amount, currency, is_sandbox, expires_at)
    values (b.id, v_provider, b.intended_payment_method, v_due, coalesce(public._tenant_currency(b.tenant_id), 'PGK'), v_provider = 'sandbox',
            least(coalesce(b.payment_due_at, now() + interval '30 minutes'), now() + interval '30 minutes'))
    returning * into i;
  end if;
  return jsonb_build_object('intent_id', i.id, 'provider', i.provider, 'amount', i.amount, 'currency', i.currency,
    'is_sandbox', i.is_sandbox, 'checkout_url', i.checkout_url, 'provider_ref', i.provider_ref,
    'reference', b.reference, 'expires_at', i.expires_at, 'status', i.status);
end $function$;

-- submit_driver_application
CREATE OR REPLACE FUNCTION public.submit_driver_application(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid := (p ->> 'id')::uuid;
  v_loc public.locations;
  v_name text := nullif(trim(p ->> 'full_name'), '');
  v_phone text := public.normalize_phone(p ->> 'phone');
  v_doc jsonb;
begin
  select * into v_loc from public.locations where id = nullif(p ->> 'location_id', '')::uuid and is_active;
  if v_loc.id is null then perform public._err('Please choose where you will drive'); end if;
  if nullif(p ->> 'client_origin', '') is not null then perform set_config('app.client_origin', p ->> 'client_origin', true); end if;
  perform public._set_ctx(v_loc.tenant_id);
  perform public._assert_public_tenant(v_loc.tenant_id);
  if v_name is null or length(v_name) > 120 then perform public._err('Please enter your full name'); end if;
  if v_phone is null then perform public._err('Please enter a valid PNG mobile number'); end if;
  if nullif(trim(p ->> 'licence_number'), '') is null then perform public._err('Please enter your driver''s licence number'); end if;
  if nullif(p ->> 'licence_expiry', '')::date is null or (p ->> 'licence_expiry')::date < current_date then
    perform public._err('Your driver''s licence must be valid');
  end if;
  if coalesce((p ->> 'consent')::boolean, false) is not true then perform public._err('Please agree to the checks and privacy terms'); end if;
  if exists (select 1 from public.drivers where phone = v_phone and tenant_id = v_loc.tenant_id) then
    perform public._err('An application or driver account already uses this mobile number. Please contact ' || public._brand_name() || '.');
  end if;
  if not exists (select 1 from jsonb_array_elements(coalesce(p -> 'documents', '[]')) x where x ->> 'doc_type' = 'drivers_licence')
     or not exists (select 1 from jsonb_array_elements(coalesce(p -> 'documents', '[]')) x where x ->> 'doc_type' = 'profile_photo') then
    perform public._err('Please upload your photo and driver''s licence');
  end if;

  insert into public.drivers(id, location_id, full_name, phone, email, address, licence_number, licence_expiry,
    emergency_contact_name, emergency_contact_phone, availability, is_active, verification_status, applied_at, notes)
  values (v_id, v_loc.id, v_name, v_phone, nullif(lower(trim(p ->> 'email')), ''), nullif(left(trim(p ->> 'address'), 300), ''),
    left(trim(p ->> 'licence_number'), 40), (p ->> 'licence_expiry')::date,
    nullif(left(trim(p ->> 'emergency_contact_name'), 120), ''), public.normalize_phone(p ->> 'emergency_contact_phone'),
    'offline', false, 'pending_verification', now(), 'Applied online');

  for v_doc in select * from jsonb_array_elements(coalesce(p -> 'documents', '[]')) loop
    if (v_doc ->> 'storage_path') not like v_id::text || '/%' then perform public._err('Invalid document'); end if;
    insert into public.driver_documents(driver_id, doc_type, storage_path, expires_on)
    values (v_id, (v_doc ->> 'doc_type')::public.driver_document_type, v_doc ->> 'storage_path',
            case when v_doc ->> 'doc_type' = 'drivers_licence' then (p ->> 'licence_expiry')::date
                 else nullif(v_doc ->> 'expires_on', '')::date end);
  end loop;

  perform public._notify_staff(v_loc.id, 'driver_application', 'New driver application', v_name || ' · ' || v_phone, null);
  return jsonb_build_object('id', v_id, 'status', 'pending_verification');
end $function$;

-- waive_prepayment
CREATE OR REPLACE FUNCTION public.waive_prepayment(p_booking uuid, p_reason text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v public.bookings;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if not v.pay_before_dispatch then perform public._err('This booking is not waiting for an online payment'); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('Give a reason (for example: customer will pay cash)'); end if;
  update public.bookings set pay_before_dispatch = false, payment_due_at = null where id = v.id returning * into v;
  perform public._log(v.id, 'payment', v.status, v.status, v.driver_id, 'Online payment waived: ' || trim(p_reason));
  perform public._notify_driver(v.driver_id, 'payment_waived', v.reference || ': you can start the pickup',
    '' || public._brand_name() || ' let this booking go ahead without online payment. Collect the fare as instructed.', v.id);
  return v;
end $function$;

-- assign_vehicle_to_driver
CREATE OR REPLACE FUNCTION public.assign_vehicle_to_driver(p_driver uuid, p_vehicle uuid, p_notes text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare d public.drivers; veh public.vehicles;
begin
  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can assign vehicles'); end if;
  select * into d from public.drivers where id = p_driver for update;
  if d.id is null or d.tenant_id <> public.current_tenant_id() then perform public._err('Driver not found'); end if;
  if exists (select 1 from public.bookings where driver_id = d.id
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;

  update public.vehicle_assignments set ended_at = now(), ended_by = auth.uid()
   where driver_id = d.id and ended_at is null;

  if p_vehicle is null then return; end if;

  select * into veh from public.vehicles where id = p_vehicle for update;
  if veh.id is null or veh.tenant_id <> public.current_tenant_id() then perform public._err('Vehicle not found'); end if;
  if veh.location_id <> d.location_id then perform public._err('Vehicle and driver are in different locations'); end if;
  if veh.status = 'on_trip' then perform public._err('Vehicle is on a trip'); end if;

  update public.vehicle_assignments set ended_at = now(), ended_by = auth.uid()
   where vehicle_id = veh.id and ended_at is null;
  insert into public.vehicle_assignments(driver_id, vehicle_id, assigned_by, notes)
  values (d.id, veh.id, auth.uid(), p_notes);
end $function$;

-- compute_fare_v2
CREATE OR REPLACE FUNCTION public.compute_fare_v2(p jsonb, p_overrides jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  if nullif(p ->> 'location_id', '') is not null and r.location_id <> (p ->> 'location_id')::uuid then
    perform public._err('Pricing rule does not belong to this location');
  end if;
  if p_overrides is not null then
    r := jsonb_populate_record(r, p_overrides - 'id' - 'location_id' - 'created_by' - 'created_at');
  end if;
  if not r.is_enabled then perform public._err('Distance pricing is switched off for this location'); end if;
  select * into v_loc from public.locations where id = r.location_id;

  if v_d is null or v_d < 0 then perform public._err('Invalid trip distance'); end if;

  -- class and vehicle
  if nullif(p ->> 'vehicle_id', '') is not null then
    select * into veh from public.vehicles where id = (p ->> 'vehicle_id')::uuid;
    if veh.id is null or veh.tenant_id <> v_loc.tenant_id then perform public._err('Unknown vehicle'); end if;
  end if;
  if nullif(p ->> 'service_class_id', '') is not null then
    select * into sc from public.service_classes where id = (p ->> 'service_class_id')::uuid;
  elsif nullif(p ->> 'service_class', '') is not null then
    select * into sc from public.service_classes where code = p ->> 'service_class' and tenant_id = v_loc.tenant_id;
  elsif veh.id is not null then
    select * into sc from public.service_classes where id = veh.service_class_id;
  end if;
  if sc.id is null or sc.tenant_id <> v_loc.tenant_id then perform public._err('Unknown service class'); end if;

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
    'currency', coalesce(public._tenant_currency(v_loc.tenant_id), 'PGK'),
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
end $function$;

-- _compute_fare_per_km
CREATE OR REPLACE FUNCTION public._compute_fare_per_km(p_location uuid, p_category vehicle_category, p_trip_km numeric, p_trip_minutes numeric, p_pickup_deadhead_km numeric, p_return_km numeric, p_out_of_town boolean, p_rule_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r public.pricing_rules;
  v_cat text := coalesce(p_category, 'sedan')::text;
  v_fuel_type public.fuel_type;
  v_fuel public.fuel_prices;
  v_l100 numeric;
  v_fuel_km numeric; v_cost_km numeric;
  v_trip numeric; v_time numeric;
  v_pickup_billable numeric; v_return_billable numeric; v_deadhead numeric;
  v_commute_km numeric; v_commute numeric; v_loc public.locations;
  v_sub numeric; v_cont numeric; v_margin numeric; v_raw numeric; v_rounded numeric; v_cap numeric; v_total numeric;
  v_capped boolean := false; v_min_applied boolean := false;
begin
  if p_rule_id is not null then select * into r from public.pricing_rules where id = p_rule_id;
  else r := public.current_pricing_rule(p_location); end if;
  if r.id is null then perform public._err('Distance pricing is not configured for this location'); end if;
  if r.location_id <> p_location then perform public._err('Pricing rule does not belong to this location'); end if;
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
  -- Depot → pickup is charged per trip only when the location opts in;
  -- otherwise drivers' daily Edai ⇄ city commute is shared across the day's trips.
  v_pickup_billable := case when r.charge_pickup_from_depot
    then greatest(coalesce(p_pickup_deadhead_km, 0) - r.free_pickup_km, 0) else 0 end;
  select * into v_loc from public.locations where id = p_location;
  v_commute_km := coalesce(r.commute_round_trip_km,
    case when v_loc.depot_lat is not null and v_loc.center_lat is not null
         then 2 * public.haversine_km(v_loc.depot_lat, v_loc.depot_lng, v_loc.center_lat, v_loc.center_lng) * r.road_factor
         else 0 end);
  v_commute := v_commute_km * v_cost_km / r.commute_trips_per_day;
  v_return_billable := case when p_out_of_town and r.charge_return_out_of_town then coalesce(p_return_km, 0) else 0 end;
  v_deadhead := (v_pickup_billable + v_return_billable) * v_cost_km * r.deadhead_charge_pct / 100;

  v_sub := r.flag_fall + v_trip + v_time + v_deadhead + v_commute;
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
    'commute_km', round(v_commute_km, 2), 'commute_trips_per_day', r.commute_trips_per_day,
    'lines', jsonb_build_array(
      jsonb_build_object('key', 'flag_fall', 'label', 'Flag-fall', 'amount', round(r.flag_fall, 2)),
      jsonb_build_object('key', 'trip', 'label', 'Trip distance', 'amount', round(v_trip, 2)),
      jsonb_build_object('key', 'time', 'label', 'Trip time', 'amount', round(v_time, 2)),
      jsonb_build_object('key', 'deadhead', 'label', 'Driver travel from depot / return', 'amount', round(v_deadhead, 2)),
      jsonb_build_object('key', 'commute', 'label', 'Driver commute share (depot ⇄ city)', 'amount', round(v_commute, 2)),
      jsonb_build_object('key', 'contingency', 'label', 'Unforeseen costs', 'amount', round(v_cont, 2)),
      jsonb_build_object('key', 'margin', 'label', 'Service margin', 'amount', round(v_margin, 2))),
    'calculated', round(v_raw, 2),
    'rounded', round(v_rounded, 2),
    'minimum_applied', v_min_applied,
    'regulated_cap', v_cap,
    'capped', v_capped
  );
end $function$;

-- dashboard_summary
CREATE OR REPLACE FUNCTION public.dashboard_summary(p_location uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_today date := (now() at time zone public.app_tz())::date; r jsonb;
begin
  if not (public.is_staff() or public.can_finance() or public.can_fleet()) then perform public._err('Not authorised'); end if;
  select jsonb_build_object(
    'todays_bookings', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                          and (b.created_at at time zone public.app_tz())::date = v_today),
    'pending', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status in ('pending','confirmed')),
    'active_trips', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')),
    'completed_today', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status = 'trip_completed' and (b.completed_at at time zone public.app_tz())::date = v_today),
    'cancelled_today', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status = 'cancelled' and (b.cancelled_at at time zone public.app_tz())::date = v_today),
    'available_drivers', (select count(*) from public.drivers d where public._loc_ok(p_location, d.location_id)
                  and d.is_active and d.availability = 'available'),
    'revenue_today', (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b
                  where public._loc_ok(p_location, b.location_id) and b.status = 'trip_completed'
                    and (b.completed_at at time zone public.app_tz())::date = v_today),
    'outstanding_cash', (select coalesce(sum(p.amount), 0) from public.payments p
                  where public._loc_ok(p_location, p.location_id) and p.collection = 'driver_cash'
                    and p.status = 'verified' and p.kind = 'payment' and p.cash_remitted_at is null),
    'pending_verifications', (select count(*) from public.payments p
                  where public._loc_ok(p_location, p.location_id) and p.status = 'pending_verification')
  ) into r;
  return r;
end $function$;

-- report_daily_operations
CREATE OR REPLACE FUNCTION public.report_daily_operations(p_from date, p_to date, p_location uuid DEFAULT NULL::uuid)
 RETURNS TABLE(day date, location_code text, total_bookings bigint, completed bigint, cancelled bigint, average_fare numeric, gross_revenue numeric, cash_collected numeric, direct_payments numeric, outstanding numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
begin
  if not (public.is_staff() or public.can_finance()) then perform public._err('Not authorised'); end if;
  return query
  with days as (select generate_series(p_from, p_to, interval '1 day')::date as day),
  locs as (select l.id, l.code from public.locations l where public._loc_ok(p_location, l.id)),
  bk as (
    select (b.created_at at time zone public.app_tz())::date as d, b.location_id, count(*) as total,
           count(*) filter (where b.status = 'cancelled') as cancelled
    from public.bookings b where b.location_id in (select id from locs)
      and (b.created_at at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2),
  done as (
    select (b.completed_at at time zone public.app_tz())::date as d, b.location_id, count(*) as completed,
           avg(b.confirmed_fare) as avg_fare, sum(b.confirmed_fare) as gross,
           sum(greatest(b.confirmed_fare - b.amount_paid, 0)) as outstanding
    from public.bookings b where b.location_id in (select id from locs) and b.status = 'trip_completed'
      and (b.completed_at at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2),
  pay as (
    select (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date as d, p.location_id,
           sum(case when p.kind = 'payment' then p.amount else -p.amount end) filter (where p.method = 'cash') as cash,
           sum(case when p.kind = 'payment' then p.amount else -p.amount end) filter (where p.method <> 'cash') as direct
    from public.payments p where p.location_id in (select id from locs) and p.status = 'verified'
      and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2)
  select days.day, locs.code,
         coalesce(bk.total, 0), coalesce(done.completed, 0), coalesce(bk.cancelled, 0),
         round(coalesce(done.avg_fare, 0), 2), coalesce(done.gross, 0), coalesce(pay.cash, 0),
         coalesce(pay.direct, 0), coalesce(done.outstanding, 0)
  from days cross join locs
  left join bk on bk.d = days.day and bk.location_id = locs.id
  left join done on done.d = days.day and done.location_id = locs.id
  left join pay on pay.d = days.day and pay.location_id = locs.id
  order by days.day desc, locs.code;
end $function$;

-- report_driver_performance
CREATE OR REPLACE FUNCTION public.report_driver_performance(p_from date, p_to date, p_location uuid DEFAULT NULL::uuid, p_driver uuid DEFAULT NULL::uuid)
 RETURNS TABLE(driver_id uuid, driver_name text, location_code text, assigned bigint, accepted bigint, declined bigint, completed bigint, sales numeric, sales_today numeric, sales_week numeric, sales_month numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare v_today date := (now() at time zone public.app_tz())::date;
begin
  if not (public.is_staff() or public.can_finance() or public.can_fleet()) then perform public._err('Not authorised'); end if;
  return query
  select d.id, d.full_name, l.code,
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'assigned'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'accepted'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'declined'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date between p_from and p_to),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date between p_from and p_to),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date = v_today),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date > v_today - 7),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date > v_today - 30)
  from public.drivers d join public.locations l on l.id = d.location_id
  where public._loc_ok(p_location, d.location_id) and (p_driver is null or d.id = p_driver)
  order by 9 desc, d.full_name;
end $function$;

-- report_location_performance
CREATE OR REPLACE FUNCTION public.report_location_performance(p_from date, p_to date)
 RETURNS TABLE(location_code text, location_name text, total_bookings bigint, completed bigint, cancelled bigint, gross_revenue numeric, management_fees numeric, owner_allocation numeric, cash_collected numeric, direct_payments numeric, outstanding numeric, fleetcare_subscription_revenue numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
begin
  if not public.can_finance() then perform public._err('Only administrators can view location reports'); end if;
  return query
  with per as (
    select l.code, l.name,
      (select count(*) from public.bookings b where b.location_id = l.id
         and (b.created_at at time zone public.app_tz())::date between p_from and p_to) as total,
      (select count(*) from public.bookings b where b.location_id = l.id and b.status = 'trip_completed'
         and (b.completed_at at time zone public.app_tz())::date between p_from and p_to) as completed,
      (select count(*) from public.bookings b where b.location_id = l.id and b.status = 'cancelled'
         and (b.created_at at time zone public.app_tz())::date between p_from and p_to) as cancelled,
      (select coalesce(sum(a.gross_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as gross,
      (select coalesce(sum(a.management_fee_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as fee,
      (select coalesce(sum(a.owner_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as owner_amt,
      (select coalesce(sum(case when p.kind = 'payment' then p.amount else -p.amount end), 0) from public.payments p
         where p.location_id = l.id and p.status = 'verified' and p.method = 'cash'
         and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to) as cash,
      (select coalesce(sum(case when p.kind = 'payment' then p.amount else -p.amount end), 0) from public.payments p
         where p.location_id = l.id and p.status = 'verified' and p.method <> 'cash'
         and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to) as direct,
      (select coalesce(sum(greatest(b.confirmed_fare - b.amount_paid, 0)), 0) from public.bookings b
         where b.location_id = l.id and b.status = 'trip_completed'
         and (b.completed_at at time zone public.app_tz())::date between p_from and p_to) as outstanding,
      (select coalesce(sum(e.amount), 0) from public.expenses e where e.location_id = l.id and not e.is_void
         and e.category = 'fleetcare_subscription' and e.expense_date between p_from and p_to) as fleetcare
    from public.locations l where l.tenant_id = public.current_tenant_id())
  select code, name, total, completed, cancelled, gross, fee, owner_amt, cash, direct, outstanding, fleetcare from per
  union all
  select 'ALL', 'Combined company operations', sum(total)::bigint, sum(completed)::bigint, sum(cancelled)::bigint,
         sum(gross), sum(fee), sum(owner_amt), sum(cash), sum(direct), sum(outstanding), sum(fleetcare) from per;
end $function$;

-- report_vehicle_revenue
CREATE OR REPLACE FUNCTION public.report_vehicle_revenue(p_from date, p_to date, p_location uuid DEFAULT NULL::uuid, p_vehicle uuid DEFAULT NULL::uuid)
 RETURNS TABLE(vehicle_id uuid, registration_number text, location_code text, owner_name text, trips bigint, gross_revenue numeric, management_fees numeric, owner_allocation numeric, operating_expenses numeric, fleetcare_subscriptions numeric, owner_net_balance numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
begin
  if not public.can_finance() then perform public._err('Only administrators can view revenue reports'); end if;
  return query
  with ra as (
    select a.vehicle_id, count(*) as trips, sum(a.gross_amount) as gross, sum(a.management_fee_amount) as fee,
           sum(a.owner_amount) as owner_amt
    from public.revenue_allocations a
    where (a.allocated_at at time zone public.app_tz())::date between p_from and p_to
      and (p_location is null or a.location_id = p_location)
    group by a.vehicle_id),
  ex as (
    select e.vehicle_id,
           sum(e.amount) as total,
           sum(e.amount) filter (where e.category = 'fleetcare_subscription') as fleetcare
    from public.expenses e
    where not e.is_void and e.expense_date between p_from and p_to
      and (p_location is null or e.location_id = p_location)
    group by e.vehicle_id)
  select v.id, v.registration_number, l.code, o.full_name,
         coalesce(ra.trips, 0), coalesce(ra.gross, 0), coalesce(ra.fee, 0), coalesce(ra.owner_amt, 0),
         coalesce(ex.total, 0), coalesce(ex.fleetcare, 0),
         coalesce(ra.owner_amt, 0) - coalesce(ex.total, 0)
  from public.vehicles v
  join public.locations l on l.id = v.location_id
  left join public.vehicle_owners o on o.id = v.owner_id
  left join ra on ra.vehicle_id = v.id
  left join ex on ex.vehicle_id = v.id
  where v.tenant_id = public.current_tenant_id() and (p_vehicle is null or v.id = p_vehicle)
    and (ra.vehicle_id is not null or ex.vehicle_id is not null or p_location is null or v.location_id = p_location)
  order by 6 desc, v.registration_number;
end $function$;

-- mark_cash_remitted
CREATE OR REPLACE FUNCTION public.mark_cash_remitted(p_payment_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_count int;
begin
  if not (public.is_staff() or public.can_finance()) then perform public._err('Not authorised'); end if;
  update public.payments set cash_remitted_at = now(), cash_remitted_by = auth.uid()
   where id = any(p_payment_ids) and collection = 'driver_cash' and status = 'verified'
     and kind = 'payment' and cash_remitted_at is null
     and (public.has_location_access(location_id) or (public.can_finance() and tenant_id = public.current_tenant_id()));
  get diagnostics v_count = row_count;
  return v_count;
end $function$;

-- record_fuel_price
CREATE OR REPLACE FUNCTION public.record_fuel_price(p_location uuid, p_type fuel_type, p_price numeric, p_effective_from date, p_source text, p_source_url text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS fuel_prices
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_prev public.fuel_prices; v_row public.fuel_prices; v_status public.fuel_price_status := 'active';
  v_limit numeric;
  v_is_service boolean := auth.uid() is null;
begin
  if not v_is_service and not (public.can_fleet() and public._tenant_loc(p_location)) then
    perform public._err('Only an administrator or fleet manager can record fuel prices');
  end if;
  perform public._set_ctx((select tenant_id from public.locations where id = p_location));
  v_limit := public.setting_num('fuel_auto_approve_change_pct', 25);
  if p_price is null or p_price <= 0 or p_price >= 100 then perform public._err('Enter the price in Kina per litre, e.g. 6.19'); end if;
  if p_effective_from is null then perform public._err('Effective date is required'); end if;

  -- Idempotent: an active price for that month already matches (exactly, or within
  -- 1 toea for automatic syncs) → keep it.
  select * into v_row from public.fuel_prices where location_id = p_location and fuel_type = p_type
    and effective_from = p_effective_from and status = 'active'
    and abs(price_per_litre - p_price) < case when v_is_service then 0.01 else 0.00005 end
  order by created_at limit 1;
  if v_row.id is not null then return v_row; end if;

  v_prev := public.current_fuel_price(p_location, p_type, p_effective_from);
  if v_is_service and v_prev.id is not null
     and abs(p_price - v_prev.price_per_litre) / v_prev.price_per_litre * 100 > v_limit then
    v_status := 'pending_review';
  end if;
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
    from public.tenant_memberships m join public.profiles p on p.id = m.user_id
    where m.tenant_id = (select tenant_id from public.locations where id = p_location) and m.is_active and m.grant_id is null
      and m.role in ('operator_owner', 'operator_admin', 'fleet_manager');
  end if;
  return v_row;
end $function$;

-- record_payment
CREATE OR REPLACE FUNCTION public.record_payment(p_booking uuid, p_amount numeric, p_method payment_method, p_reference text DEFAULT NULL::text, p_proof_path text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS payments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v public.bookings; v_driver uuid := public.current_driver_id(); v_is_driver boolean;
  v_committed numeric; v_row public.payments;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  v_is_driver := coalesce(v_driver is not null and v.driver_id = v_driver, false);
  if not (v_is_driver or public.has_location_access(v.location_id) or (public.can_finance() and v.tenant_id = public.current_tenant_id())) then perform public._err('Booking not found'); end if;
  if v.status = 'cancelled' then perform public._err('Cannot record payment on a cancelled booking'); end if;
  if v_is_driver and v.status not in ('accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed') then
    perform public._err('Accept the booking before recording payment');
  end if;
  if v.confirmed_fare is null then perform public._err('The fare must be confirmed before recording payment'); end if;
  if p_amount is null or p_amount <= 0 then perform public._err('Please enter a valid amount'); end if;
  if p_method <> 'cash' and coalesce(trim(p_reference), '') = '' and p_proof_path is null then
    perform public._err('Enter the transaction reference or attach proof of payment');
  end if;

  select coalesce(sum(case when kind = 'payment' then amount else -amount end), 0) into v_committed
  from public.payments where booking_id = v.id and status <> 'rejected';
  if v_committed + p_amount > v.confirmed_fare then
    perform public._err('Amount exceeds the outstanding balance of K' ||
      to_char(greatest(v.confirmed_fare - v_committed, 0), 'FM999999990.00'));
  end if;

  insert into public.payments(booking_id, location_id, driver_id, kind, amount, method, collection, status,
         reference_number, proof_path, notes, recorded_by, verified_by, verified_at)
  values (v.id, v.location_id, v.driver_id, 'payment', round(p_amount, 2), p_method,
          case when p_method = 'cash' and v_is_driver then 'driver_cash'::public.payment_collection
               else 'company_account'::public.payment_collection end,
          case when p_method = 'cash' then 'verified'::public.payment_record_status
               else 'pending_verification'::public.payment_record_status end,
          nullif(trim(p_reference), ''), p_proof_path, p_notes, auth.uid(),
          case when p_method = 'cash' then auth.uid() end,
          case when p_method = 'cash' then now() end)
  returning * into v_row;

  perform public._recalc_payment(v.id);
  perform public._log(v.id, 'payment', v.status, v.status, v.driver_id,
    'K' || to_char(p_amount, 'FM999999990.00') || ' ' || p_method::text ||
    case when p_method = 'cash' then '' else ' (awaiting verification)' end);
  if p_method <> 'cash' then
    perform public._notify_staff(v.location_id, 'payment_verify', 'Verify payment for ' || v.reference,
      'K' || to_char(p_amount, 'FM999999990.00') || ' via ' || p_method::text, v.id);
  end if;
  return v_row;
end $function$;

-- record_refund
CREATE OR REPLACE FUNCTION public.record_refund(p_booking uuid, p_amount numeric, p_method payment_method, p_reason text)
 RETURNS payments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v public.bookings; v_row public.payments;
begin
  if not public.can_finance() then perform public._err('Only an administrator or finance officer can record refunds'); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('A refund reason is required'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or v.tenant_id <> public.current_tenant_id() then perform public._err('Booking not found'); end if;
  if p_amount is null or p_amount <= 0 or p_amount > v.amount_paid then
    perform public._err('Refund must be between K0.01 and the amount paid (K' || to_char(v.amount_paid, 'FM999999990.00') || ')');
  end if;
  insert into public.payments(booking_id, location_id, driver_id, kind, amount, method, collection, status,
         notes, recorded_by, verified_by, verified_at)
  values (v.id, v.location_id, v.driver_id, 'refund', round(p_amount, 2), p_method, 'company_account', 'verified',
          trim(p_reason), auth.uid(), auth.uid(), now())
  returning * into v_row;
  perform public._recalc_payment(v.id);
  perform public._log(v.id, 'payment', null, null, v.driver_id, 'Refund K' || to_char(p_amount, 'FM999999990.00') || ': ' || p_reason);
  return v_row;
end $function$;

-- refresh_booking_by_token
CREATE OR REPLACE FUNCTION public.refresh_booking_by_token(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_id uuid; v_tenant uuid;
begin
  select id, tenant_id into v_id, v_tenant from public.bookings where tracking_token = p_token and length(p_token) >= 24;
  if v_id is not null then
    perform public._set_ctx(v_tenant);
    perform public._assert_public_tenant(v_tenant);
    perform public._expire_reservation(v_id);
    perform public._expire_unpaid(v_id);
  end if;
  return public.get_booking_by_token(p_token);
end $function$;

-- review_driver_document
CREATE OR REPLACE FUNCTION public.review_driver_document(p_document uuid, p_approve boolean, p_note text DEFAULT NULL::text, p_expires_on date DEFAULT NULL::date)
 RETURNS driver_documents
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare doc public.driver_documents;
begin
  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can review documents'); end if;
  select * into doc from public.driver_documents where id = p_document for update;
  if doc.id is null or doc.tenant_id <> public.current_tenant_id() then perform public._err('Document not found'); end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then perform public._err('Please give a reason'); end if;
  update public.driver_documents set status = case when p_approve then 'approved' else 'rejected' end::public.document_status,
         note = nullif(trim(p_note), ''), expires_on = coalesce(p_expires_on, expires_on),
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = doc.id returning * into doc;
  if doc.doc_type = 'drivers_licence' and p_approve and p_expires_on is not null then
    update public.drivers set licence_expiry = p_expires_on where id = doc.driver_id;
  end if;
  return doc;
end $function$;

-- review_fuel_price
CREATE OR REPLACE FUNCTION public.review_fuel_price(p_id uuid, p_approve boolean)
 RETURNS fuel_prices
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v public.fuel_prices;
begin
  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can review fuel prices'); end if;
  select * into v from public.fuel_prices where id = p_id for update;
  if v.id is null or v.status <> 'pending_review' or v.tenant_id <> public.current_tenant_id() then perform public._err('Nothing to review'); end if;
  if p_approve then
    update public.fuel_prices set status = 'rejected', notes = coalesce(notes || ' · ', '') || 'Superseded', reviewed_by = auth.uid(), reviewed_at = now()
     where location_id = v.location_id and fuel_type = v.fuel_type and effective_from = v.effective_from and status = 'active';
  end if;
  update public.fuel_prices set status = case when p_approve then 'active'::public.fuel_price_status else 'rejected'::public.fuel_price_status end,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_id returning * into v;
  return v;
end $function$;

-- set_driver_verification
CREATE OR REPLACE FUNCTION public.set_driver_verification(p_driver uuid, p_status driver_verification, p_note text DEFAULT NULL::text)
 RETURNS drivers
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare d public.drivers;
begin
  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can verify drivers'); end if;
  select * into d from public.drivers where id = p_driver for update;
  if d.id is null or d.tenant_id <> public.current_tenant_id() then perform public._err('Driver not found'); end if;
  if p_status in ('rejected', 'suspended') and coalesce(trim(p_note), '') = '' then perform public._err('Please give a reason'); end if;
  if p_status = 'approved' then
    if d.licence_expiry is null or d.licence_expiry < current_date then
      perform public._err('Record a valid licence expiry date before approving');
    end if;
    if exists (select 1 from public.driver_documents where driver_id = d.id and status = 'pending') then
      perform public._err('Review all documents before approving');
    end if;
    if not exists (select 1 from public.driver_documents where driver_id = d.id and doc_type = 'drivers_licence' and status = 'approved')
       and d.applied_at is not null then
      perform public._err('Approve the driver''s licence document first');
    end if;
  end if;
  if p_status <> 'approved' and exists (select 1 from public.bookings where driver_id = d.id
       and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('The driver has an active trip — finish or reassign it first');
  end if;
  update public.drivers set verification_status = p_status, verification_note = nullif(trim(p_note), ''),
         verified_by = auth.uid(), verified_at = now(),
         -- approval activates the account; suspension keeps the login (driver can see
         -- status and earnings) but blocks all work through verification_status
         is_active = case when p_status = 'approved' then true else is_active end,
         availability = case when p_status = 'approved' then availability else 'offline' end
   where id = d.id returning * into d;
  if p_status <> 'approved' then delete from public.driver_locations where driver_id = d.id; end if;
  perform public._notify_driver(d.id, 'driver_verification', 'Your driver status: ' || replace(p_status::text, '_', ' '), p_note, null);
  return d;
end $function$;

-- staff_set_driver_availability
CREATE OR REPLACE FUNCTION public.staff_set_driver_availability(p_driver uuid, p_status driver_availability)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare d public.drivers; v_block record;
begin
  select * into d from public.drivers where id = p_driver;
  if d.id is null or not (public.has_location_access(d.location_id) or (public.can_fleet() and d.tenant_id = public.current_tenant_id())) then perform public._err('Driver not found'); end if;
  if exists (select 1 from public.bookings where driver_id = p_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;
  if p_status = 'available' then
    select * into v_block from public._driver_block_reason(p_driver, 1);
    if v_block.reason is not null then perform public._err('Cannot set available: ' || v_block.reason); end if;
  end if;
  update public.drivers set availability = p_status where id = p_driver;
  if p_status = 'offline' then delete from public.driver_locations where driver_id = p_driver; end if;
end $function$;

-- transfer_driver
CREATE OR REPLACE FUNCTION public.transfer_driver(p_driver uuid, p_location uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.can_fleet() or not public._tenant_loc(p_location)
     or not exists (select 1 from public.drivers where id = p_driver and tenant_id = public.current_tenant_id()) then
    perform public._err('Not authorised');
  end if;
  if exists (select 1 from public.bookings where driver_id = p_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;
  update public.vehicle_assignments va set ended_at = now(), ended_by = auth.uid()
   where va.driver_id = p_driver and va.ended_at is null
     and (select location_id from public.vehicles where id = va.vehicle_id) <> p_location;
  update public.drivers set location_id = p_location where id = p_driver;
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data)
  values (auth.uid(), 'TRANSFER', 'drivers', p_driver::text, jsonb_build_object('location_id', p_location));
end $function$;

-- transfer_vehicle
CREATE OR REPLACE FUNCTION public.transfer_vehicle(p_vehicle uuid, p_location uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.can_fleet() or not public._tenant_loc(p_location)
     or not exists (select 1 from public.vehicles where id = p_vehicle and tenant_id = public.current_tenant_id()) then
    perform public._err('Not authorised');
  end if;
  if exists (select 1 from public.bookings where vehicle_id = p_vehicle
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Vehicle has an active trip');
  end if;
  update public.vehicle_assignments va set ended_at = now(), ended_by = auth.uid()
   where va.vehicle_id = p_vehicle and va.ended_at is null
     and (select location_id from public.drivers where id = va.driver_id) <> p_location;
  update public.vehicles set location_id = p_location where id = p_vehicle;
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data)
  values (auth.uid(), 'TRANSFER', 'vehicles', p_vehicle::text, jsonb_build_object('location_id', p_location));
end $function$;

-- verify_payment
CREATE OR REPLACE FUNCTION public.verify_payment(p_payment uuid, p_approve boolean, p_reason text DEFAULT NULL::text)
 RETURNS payments
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_row public.payments; v_ref text;
begin
  if not public.can_finance() then perform public._err('Only an administrator or finance officer can verify payments'); end if;
  select * into v_row from public.payments where id = p_payment for update;
  if v_row.id is null or v_row.tenant_id <> public.current_tenant_id() then perform public._err('Payment not found'); end if;
  if v_row.status <> 'pending_verification' then perform public._err('Payment has already been ' || v_row.status); end if;
  if not p_approve and coalesce(trim(p_reason), '') = '' then perform public._err('A rejection reason is required'); end if;
  if v_row.recorded_by = auth.uid() and public.setting_num('require_independent_verification', 1) = 1 then
    perform public._err('Payments must be verified by a different administrator than the one who recorded them');
  end if;

  update public.payments set
    status = case when p_approve then 'verified'::public.payment_record_status else 'rejected'::public.payment_record_status end,
    verified_by = auth.uid(), verified_at = now(),
    rejection_reason = case when p_approve then null else trim(p_reason) end
  where id = p_payment returning * into v_row;

  perform public._recalc_payment(v_row.booking_id);
  select reference into v_ref from public.bookings where id = v_row.booking_id;
  perform public._log(v_row.booking_id, 'payment', null, null, v_row.driver_id,
    'Payment K' || to_char(v_row.amount, 'FM999999990.00') || case when p_approve then ' verified' else ' rejected: ' || p_reason end);
  insert into public.notifications(user_id, type, title, body, booking_id)
  values (v_row.recorded_by, 'payment_' || v_row.status, 'Payment ' || v_row.status || ' for ' || v_ref, p_reason, v_row.booking_id);
  return v_row;
end $function$;

-- apply_fuel_average_change
CREATE OR REPLACE FUNCTION public.apply_fuel_average_change(p_type fuel_type, p_change_kina numeric, p_effective_from date, p_source_url text, p_exclude uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l record; v_prev public.fuel_prices; n int := 0;
begin
  if auth.uid() is not null and not public.is_super_admin() then perform public._err('Not authorised'); end if;
  for l in select id from public.locations where is_active and not (id = any(coalesce(p_exclude, '{}')))
             and (auth.uid() is null or tenant_id = public.current_tenant_id()) loop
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
end $function$;

-- _expire_reservation
CREATE OR REPLACE FUNCTION public._expire_reservation(p_booking uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  perform public._set_ctx(b.tenant_id);
  if b.status <> 'assigned' or b.reservation_expires_at is null or b.reservation_expires_at > now() then return false; end if;
  update public.bookings set status = 'expired', cancelled_at = now(), cancel_reason = 'Driver did not respond in time',
         reservation_expires_at = null
   where id = b.id;
  perform public._release(b.driver_id, b.vehicle_id);
  perform public._log(b.id, 'expired', 'assigned', 'expired', b.driver_id, 'Driver did not respond in time');
  perform public._notify_driver(b.driver_id, 'booking_expired', 'Request ' || b.reference || ' expired', null, b.id);
  return true;
end $function$;

-- _expire_unpaid
CREATE OR REPLACE FUNCTION public._expire_unpaid(p_booking uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  perform public._set_ctx(b.tenant_id);
  if b.id is null or not b.pay_before_dispatch or b.payment_status = 'paid' or b.payment_due_at is null
     or b.payment_due_at > now() or b.status not in ('accepted') then
    return false;
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(), payment_due_at = null,
         cancel_reason = 'Payment was not received in time'
   where id = b.id;
  update public.payment_intents set status = 'expired', updated_at = now() where booking_id = b.id and status in ('created', 'pending');
  perform public._release(b.driver_id, b.vehicle_id);
  perform public._log(b.id, 'cancelled', b.status, 'cancelled', b.driver_id, 'Payment was not received in time');
  perform public._notify_driver(b.driver_id, 'booking_cancelled', 'Booking ' || b.reference || ' cancelled',
    'The customer did not pay in time. You are free for the next job.', b.id);
  perform public._notify_staff(b.location_id, 'booking_cancelled', 'Unpaid booking ' || b.reference || ' cancelled', 'Payment was not received in time', b.id);
  return true;
end $function$;

-- find_available_drivers
CREATE OR REPLACE FUNCTION public.find_available_drivers(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_loc uuid := (p ->> 'location_id')::uuid;
  v_plat numeric := (p ->> 'pickup_lat')::numeric; v_plng numeric := (p ->> 'pickup_lng')::numeric;
  v_pass int := coalesce(nullif(p ->> 'passengers', '')::int, 1);
  v_class text := nullif(p ->> 'service_class', '');
  v_radius numeric;
  v_limit int;
begin
  if nullif(p ->> 'client_origin', '') is not null then perform set_config('app.client_origin', p ->> 'client_origin', true); end if;
  perform public._set_ctx((select tenant_id from public.locations where id = v_loc));
  perform public._assert_public_tenant((select tenant_id from public.locations where id = v_loc));
  v_radius := public.setting_num('driver_search_radius_km', 25);
  v_limit := least(coalesce(nullif(p ->> 'limit', '')::int, public.setting_num('driver_search_limit', 15)::int), 25);
  if v_plat is null or v_plng is null then perform public._err('Pickup pin is required'); end if;
  return coalesce((
    select jsonb_agg(x order by (x ->> 'straight_km')::numeric)
    from (
      select jsonb_build_object(
               'driver_id', d.id, 'vehicle_id', v.id,
               'first_name', public._first_name(d.full_name),
               'verified', true,
               'rating', d.rating_avg, 'rating_count', d.rating_count,
               'trips', (select count(*) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'),
               'photo_path', (select dd.storage_path from public.driver_documents dd where dd.driver_id = d.id
                                and dd.doc_type = 'profile_photo' and dd.status = 'approved' order by dd.created_at desc limit 1),
               'vehicle', jsonb_build_object('make', v.make, 'model', v.model, 'colour', v.colour, 'year', v.year,
                                             'seats', v.seating_capacity, 'photo_path', v.photo_path),
               'service_class', jsonb_build_object('id', sc.id, 'code', sc.code, 'name', sc.name),
               'lat', dl.lat, 'lng', dl.lng,
               'straight_km', round(public.haversine_km(dl.lat, dl.lng, v_plat, v_plng), 2)) x
      from public.drivers d
      join public.driver_locations dl on dl.driver_id = d.id
      join public.vehicle_assignments va on va.driver_id = d.id and va.ended_at is null
      join public.vehicles v on v.id = va.vehicle_id
      join public.service_classes sc on sc.id = v.service_class_id
      where d.location_id = v_loc
        and d.availability = 'available'
        and dl.recorded_at > now() - make_interval(secs => public.setting_num('driver_gps_stale_seconds', 120)::int)
        and (v_class is null or sc.code = v_class)
        and public.haversine_km(dl.lat, dl.lng, v_plat, v_plng) <= v_radius
        and (public._driver_block_reason(d.id, v_pass)).reason is null
        and not exists (select 1 from public.bookings b where b.driver_id = d.id
                        and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'))
      order by public.haversine_km(dl.lat, dl.lng, v_plat, v_plng)
      limit v_limit
    ) t), '[]'::jsonb);
end $function$;

-- update_trip_status
CREATE OR REPLACE FUNCTION public.update_trip_status(p_booking uuid, p_status booking_status, p_note text DEFAULT NULL::text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v public.bookings;
  v_driver uuid := public.current_driver_id();
  v_order text[] := array['accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed'];
  v_from int; v_to int;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if not (public.has_location_access(v.location_id) or coalesce(v_driver is not null and v.driver_id = v_driver, false)) then
    perform public._err('Booking not found');
  end if;

  v_from := array_position(v_order, v.status::text);
  v_to := array_position(v_order, p_status::text);
  if v_from is null or v_to is null or v_to <= v_from then
    perform public._err('Cannot change status from ' || v.status || ' to ' || p_status);
  end if;

  if v.status = 'accepted' and v.payment_status <> 'paid' and (
       v.pay_before_dispatch
    or (public.setting_num('require_payment_before_dispatch', 0) = 1
        and coalesce(v.intended_payment_method, 'cash') not in ('cash', 'corporate_account'))) then
    perform public._err('Waiting for the customer''s payment to be confirmed');
  end if;
  if p_status in ('passenger_picked_up', 'trip_completed') and v.pickup_verified_at is null
     and exists (select 1 from public.booking_pins where booking_id = v.id)
     and v_driver is not null and v.driver_id = v_driver then
    perform public._err('Enter the passenger''s 4-digit pickup PIN first');
  end if;

  if p_status = 'trip_completed' then
    perform public._complete_trip(v.id);
  else
    update public.bookings set status = p_status where id = v.id;
    if p_status = 'passenger_picked_up' then
      update public.drivers set availability = 'on_trip' where id = v.driver_id;
    end if;
  end if;

  perform public._log(v.id, 'status', v.status, p_status, v.driver_id, p_note);
  select * into v from public.bookings where id = p_booking;
  return v;
end $function$;
-- -----------------------------------------------------------------------------
-- C. Storage: files are keyed by record id; the record must be in the
--    caller's operator (skipped when the storage schema is absent)
-- -----------------------------------------------------------------------------
do $outer$
begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    raise notice 'storage schema not present — skipping storage policies';
    return;
  end if;
  drop policy if exists vehicle_photos_admin_write on storage.objects;
  drop policy if exists vehicle_photos_admin_update on storage.objects;
  drop policy if exists payment_proofs_select on storage.objects;
  execute $p$create policy vehicle_photos_admin_write on storage.objects for insert to authenticated
    with check (bucket_id = 'vehicle-photos' and public.can_fleet() and exists (
      select 1 from public.vehicles v where v.id::text = (storage.foldername(name))[1]
        and v.tenant_id = public.current_tenant_id()))$p$;
  execute $p$create policy vehicle_photos_admin_update on storage.objects for update to authenticated
    using (bucket_id = 'vehicle-photos' and public.can_fleet() and exists (
      select 1 from public.vehicles v where v.id::text = (storage.foldername(name))[1]
        and v.tenant_id = public.current_tenant_id()))$p$;
  execute $p$create policy payment_proofs_select on storage.objects for select to authenticated
    using (bucket_id = 'payment-proofs' and exists (
      select 1 from public.bookings b where b.id::text = (storage.foldername(name))[1]
        and (public.has_location_access(b.location_id) or b.driver_id = public.current_driver_id()
             or (public.can_finance() and public._tenant_loc(b.location_id)))))$p$;
end
$outer$;

-- -----------------------------------------------------------------------------
-- D. Execute permissions
-- -----------------------------------------------------------------------------
-- internal helpers: never callable through the API
revoke execute on function public._tenant_currency(uuid), public._notify_staff(uuid, text, text, text, uuid),
  public._next_reference(uuid), public._upsert_customer(text, text, uuid),
  public._booking_json(text), public._nearby_cars(uuid),
  public._estimate_fare(uuid, uuid, uuid, public.vehicle_category, public.booking_type)
  from public, anon, authenticated;
-- pricing and fleet internals of any location: only through the functions
-- above (which check the operator), never directly
revoke execute on function public.current_pricing_rule(uuid, timestamptz), public.current_fuel_price(uuid, public.fuel_type, date),
  public.location_fuel(uuid), public.location_ride_types(uuid) from public, anon, authenticated;
grant execute on function public.current_pricing_rule(uuid, timestamptz), public.current_fuel_price(uuid, public.fuel_type, date),
  public.location_fuel(uuid), public.location_ride_types(uuid) to service_role;
-- public entry points
grant execute on function public.get_booking_options(), public.get_booking_by_token(text), public.nearby_cars(uuid),
  public.estimate_fare(uuid, uuid, uuid, public.vehicle_category, public.booking_type)
  to anon, authenticated, service_role;
-- server only
revoke execute on function public.quote_context(uuid, text), public.payment_provider_mode(uuid),
  public.google_usage_take(text, integer) from public, anon, authenticated;
grant execute on function public.quote_context(uuid, text), public.payment_provider_mode(uuid),
  public.google_usage_take(text, integer) to service_role;

-- -----------------------------------------------------------------------------
-- E. Table privileges the API roles never need
-- -----------------------------------------------------------------------------
-- Supabase's default privileges give anon and authenticated TRUNCATE, REFERENCES,
-- TRIGGER (and MAINTAIN on PostgreSQL 17) on every new public table. The app never
-- uses them, and TRUNCATE ignores row level security, so they are removed.
do $$
begin
  execute 'revoke truncate, references, trigger' ||
          case when current_setting('server_version_num')::int >= 170000 then ', maintain' else '' end ||
          ' on all tables in schema public from anon, authenticated';
end $$;

commit;
