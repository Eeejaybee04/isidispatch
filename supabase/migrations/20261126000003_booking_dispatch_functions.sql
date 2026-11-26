-- =============================================================================
-- IsiDispatch — Booking, dispatch and trip lifecycle functions (RPC)
--
-- Every state change goes through these SECURITY DEFINER functions, which:
--   * check the caller's role and location access,
--   * lock rows to prevent races (double assignment),
--   * validate fares and transitions on the server,
--   * write booking_status_history (who / when) and notifications.
-- Errors are raised with SQLSTATE P0001 and a human-readable message.
-- =============================================================================

create or replace function public.app_tz()
returns text language sql immutable as $$ select 'Pacific/Port_Moresby'::text $$;

create or replace function public._err(p_msg text)
returns void language plpgsql as $$
begin
  raise exception '%', p_msg using errcode = 'P0001';
end $$;

create or replace function public._actor_role()
returns text language sql stable security definer set search_path = public as $$
  select coalesce(public.current_app_role()::text, 'public')
$$;

create or replace function public._client_ip()
returns text language plpgsql stable as $$
declare h json; v text;
begin
  begin
    h := current_setting('request.headers', true)::json;
  exception when others then
    return 'unknown';
  end;
  v := coalesce(h ->> 'cf-connecting-ip', h ->> 'x-real-ip', split_part(h ->> 'x-forwarded-for', ',', 1));
  return coalesce(nullif(trim(v), ''), 'unknown');
end $$;

create or replace function public._log(
  p_booking uuid, p_event text, p_from public.booking_status, p_to public.booking_status,
  p_driver uuid default null, p_note text default null)
returns void language sql security definer set search_path = public as $$
  insert into public.booking_status_history(booking_id, event, from_status, to_status, driver_id, changed_by, actor_role, note)
  values (p_booking, p_event, p_from, p_to, p_driver, auth.uid(), public._actor_role(), p_note);
$$;

-- Notify every active super admin plus dispatchers assigned to the location.
create or replace function public._notify_staff(
  p_location uuid, p_type text, p_title text, p_body text, p_booking uuid)
returns void language sql security definer set search_path = public as $$
  insert into public.notifications(user_id, type, title, body, booking_id)
  select p.id, p_type, p_title, p_body, p_booking
  from public.profiles p
  where p.is_active and (
        p.role = 'super_admin'
     or (p.role = 'dispatcher' and exists (
          select 1 from public.user_locations ul where ul.user_id = p.id and ul.location_id = p_location)))
    and p.id is distinct from auth.uid();
$$;

create or replace function public._notify_driver(
  p_driver uuid, p_type text, p_title text, p_body text, p_booking uuid)
returns void language sql security definer set search_path = public as $$
  insert into public.notifications(user_id, type, title, body, booking_id)
  select d.profile_id, p_type, p_title, p_body, p_booking
  from public.drivers d where d.id = p_driver and d.profile_id is not null
    and d.profile_id is distinct from auth.uid();
$$;

create or replace function public._next_reference(p_location uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_code text; v_seq bigint;
begin
  update public.locations set booking_seq = booking_seq + 1
   where id = p_location returning code, booking_seq into v_code, v_seq;
  if v_code is null then perform public._err('Unknown location'); end if;
  return 'IF-' || v_code || '-' || lpad(v_seq::text, 6, '0');
end $$;

create or replace function public._new_token()
returns text language sql volatile as $$
  select translate(encode(extensions.gen_random_bytes(24), 'base64'), '+/=', '-_')
$$;

-- Find or create a customer by phone. Never overwrites an existing name from
-- public input (prevents tampering); staff can edit names in the UI.
create or replace function public._upsert_customer(p_name text, p_phone text, p_location uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if p_phone is null then return null; end if;
  insert into public.customers(full_name, phone, preferred_location_id)
  values (p_name, p_phone, p_location)
  on conflict (phone) do update set preferred_location_id = coalesce(public.customers.preferred_location_id, excluded.preferred_location_id)
  returning id into v_id;
  return v_id;
end $$;

-- Is the location open at the given moment? Empty operating_hours = always open.
-- Format: {"mon":{"open":"06:00","close":"22:00"}, ...}; a missing day = closed.
create or replace function public.is_location_open(p_location uuid, p_at timestamptz)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare v_hours jsonb; v_tz text; v_local timestamp; v_day text; v_open time; v_close time; v_t time;
begin
  select operating_hours, timezone into v_hours, v_tz from public.locations where id = p_location;
  if v_hours is null or v_hours = '{}'::jsonb then return true; end if;
  v_local := p_at at time zone v_tz;
  v_day := lower(to_char(v_local, 'dy'));
  if not v_hours ? v_day then return false; end if;
  v_open := (v_hours -> v_day ->> 'open')::time;
  v_close := (v_hours -> v_day ->> 'close')::time;
  v_t := v_local::time;
  if v_close <= v_open then  -- overnight shift, e.g. 18:00 -> 02:00
    return v_t >= v_open or v_t < v_close;
  end if;
  return v_t >= v_open and v_t < v_close;
end $$;

-- Server-side fare matching. Returns the best rule and its amount
-- (amount null = custom quote required).
create or replace function public.match_fare(
  p_location uuid, p_pickup_zone uuid, p_dest_zone uuid,
  p_category public.vehicle_category default null, p_type public.booking_type default 'ride_now')
returns table (fare_rule_id uuid, amount numeric, fare_type public.fare_type, is_custom boolean)
language plpgsql stable security definer set search_path = public as $$
declare r record; v_min numeric;
begin
  select fr.id, fr.amount, fr.fare_type into r
  from public.fare_rules fr
  where fr.location_id = p_location and fr.is_active
    and fr.pickup_zone_id is not null and fr.destination_zone_id is not null
    and ((fr.pickup_zone_id = p_pickup_zone and fr.destination_zone_id = p_dest_zone)
      or (fr.is_bidirectional and fr.pickup_zone_id = p_dest_zone and fr.destination_zone_id = p_pickup_zone))
    and (fr.vehicle_category is null or fr.vehicle_category = p_category)
    and fr.unit = 'trip'
  order by (fr.vehicle_category is not null) desc,
           (p_type = 'scheduled' and fr.fare_type = 'scheduled_transfer') desc,
           (fr.fare_type = 'scheduled_transfer') asc,
           fr.updated_at desc
  limit 1;

  if r.id is null then
    return;
  end if;

  if r.amount is not null then
    select max(fr.amount) into v_min from public.fare_rules fr
    where fr.location_id = p_location and fr.is_active and fr.fare_type = 'minimum'
      and (fr.vehicle_category is null or fr.vehicle_category = p_category);
    if v_min is not null and r.amount < v_min then r.amount := v_min; end if;
  end if;

  fare_rule_id := r.id; amount := r.amount; fare_type := r.fare_type; is_custom := r.amount is null;
  return next;
end $$;

-- Return a driver/vehicle to service after a job ends or is released.
create or replace function public._release(p_driver uuid, p_vehicle uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_driver is not null then
    update public.drivers set availability = 'available'
     where id = p_driver and availability in ('busy', 'on_trip')
       and not exists (select 1 from public.bookings b where b.driver_id = p_driver
                       and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'));
  end if;
  if p_vehicle is not null then
    update public.vehicles set status = 'available'
     where id = p_vehicle and status = 'on_trip'
       and not exists (select 1 from public.bookings b where b.vehicle_id = p_vehicle
                       and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'));
  end if;
end $$;

-- Recompute a booking's payment_status / amount_paid from verified payments.
create or replace function public._recalc_payment(p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_paid numeric; v_refunded numeric; v_pending int; v_fare numeric; v_status public.payment_status; v_net numeric;
begin
  select coalesce(sum(amount) filter (where kind = 'payment' and status = 'verified'), 0),
         coalesce(sum(amount) filter (where kind = 'refund' and status = 'verified'), 0),
         count(*) filter (where kind = 'payment' and status = 'pending_verification')
    into v_paid, v_refunded, v_pending
  from public.payments where booking_id = p_booking;

  select coalesce(confirmed_fare, estimated_fare) into v_fare from public.bookings where id = p_booking;
  v_net := v_paid - v_refunded;

  v_status := case
    when v_refunded > 0 and v_net <= 0 then 'refunded'
    when v_fare is not null and v_net >= v_fare and v_fare > 0 then 'paid'
    when v_pending > 0 then 'awaiting_verification'
    when v_net > 0 then 'partially_paid'
    else 'unpaid' end;

  update public.bookings set payment_status = v_status, amount_paid = greatest(v_net, 0)
   where id = p_booking;
end $$;

-- -----------------------------------------------------------------------------
-- PUBLIC: booking options for the website (no table access for anon)
-- -----------------------------------------------------------------------------
create or replace function public.get_booking_options()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'locations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'code', l.code, 'name', l.name, 'province', l.province,
        'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp,
        'operating_hours', l.operating_hours, 'is_open_now', public.is_location_open(l.id, now()),
        'zones', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name) order by z.sort_order, z.name)
                           from public.service_zones z where z.location_id = l.id and z.is_active), '[]'::jsonb)
      ) order by l.sort_order, l.name)
      from public.locations l where l.is_active), '[]'::jsonb),
    'settings', coalesce((select jsonb_object_agg(key, value) from public.settings where is_public), '{}'::jsonb)
  )
$$;

create or replace function public.estimate_fare(
  p_location uuid, p_pickup_zone uuid, p_dest_zone uuid,
  p_category public.vehicle_category default null, p_type public.booking_type default 'ride_now')
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('amount', m.amount, 'is_custom', m.is_custom, 'fare_type', m.fare_type)
       from public.match_fare(p_location, p_pickup_zone, p_dest_zone, p_category, p_type) m),
    jsonb_build_object('amount', null, 'is_custom', true, 'fare_type', null))
$$;

-- -----------------------------------------------------------------------------
-- Shared booking validation / insert
-- -----------------------------------------------------------------------------
create or replace function public._insert_booking(
  p jsonb, p_source public.booking_source, p_status public.booking_status, p_is_public boolean)
returns public.bookings language plpgsql security definer set search_path = public as $$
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
    perform public._err(v_loc.name || ' is closed at the requested time. Please choose another time or contact IsiFleets.');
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
end $$;

-- -----------------------------------------------------------------------------
-- PUBLIC: customer booking submission (anon)
-- -----------------------------------------------------------------------------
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
  -- Honeypot: real users never fill this hidden field.
  if coalesce(p ->> 'website', '') <> '' then perform public._err('Booking could not be submitted'); end if;

  -- Idempotent retry: same client_request_id returns the original booking.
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

  perform public._notify_staff(v_row.location_id, 'booking_new', 'New booking ' || v_row.reference,
    v_row.pickup_location || ' → ' || v_row.destination, v_row.id);

  return jsonb_build_object('reference', v_row.reference, 'tracking_token', v_row.tracking_token,
                            'status', v_row.status, 'duplicate', false);
exception when unique_violation then
  -- concurrent retry with the same client_request_id
  select * into v_existing from public.bookings where client_request_id = v_req;
  if v_existing.id is null then raise; end if;
  return jsonb_build_object('reference', v_existing.reference, 'tracking_token', v_existing.tracking_token,
                            'status', v_existing.status, 'duplicate', true);
end $$;

-- -----------------------------------------------------------------------------
-- PUBLIC: secure booking status via unguessable token
-- Never returns the driver's phone number.
-- -----------------------------------------------------------------------------
create or replace function public.get_booking_by_token(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reference', b.reference, 'status', b.status, 'booking_type', b.booking_type,
    'scheduled_at', b.scheduled_at, 'created_at', b.created_at,
    'customer_name', b.customer_name, 'passengers', b.passengers,
    'pickup_location', b.pickup_location, 'pickup_landmark', b.pickup_landmark,
    'destination', b.destination,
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

create or replace function public.cancel_booking_by_token(p_token text, p_reason text default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings;
begin
  select * into v from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if v.status not in ('pending', 'confirmed') then
    perform public._err('This booking can no longer be cancelled online. Please contact IsiFleets.');
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(),
         cancel_reason = coalesce(nullif(trim(p_reason), ''), 'Cancelled by customer')
   where id = v.id;
  perform public._log(v.id, 'cancelled', v.status, 'cancelled', null, 'Cancelled by customer');
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Customer cancelled ' || v.reference, p_reason, v.id);
  return jsonb_build_object('status', 'cancelled');
end $$;

-- -----------------------------------------------------------------------------
-- STAFF: manual booking (phone, WhatsApp, Facebook, corporate, walk-in at office)
-- -----------------------------------------------------------------------------
create or replace function public.create_staff_booking(p jsonb)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare
  v_source public.booking_source := coalesce(nullif(p ->> 'source', '')::public.booking_source, 'phone');
  v_fare numeric := nullif(p ->> 'confirmed_fare', '')::numeric;
  v_req uuid := nullif(p ->> 'client_request_id', '')::uuid;
  v_row public.bookings;
begin
  if not public.is_staff() then perform public._err('Not authorised'); end if;
  if not public.has_location_access(nullif(p ->> 'location_id', '')::uuid) then
    perform public._err('You do not have access to this location');
  end if;
  if v_source = 'website' then v_source := 'phone'; end if;
  if v_fare is not null and v_fare < 0 then perform public._err('Fare cannot be negative'); end if;

  if v_req is not null then
    select * into v_row from public.bookings where client_request_id = v_req;
    if v_row.id is not null then return v_row; end if;
  end if;

  v_row := public._insert_booking(p, v_source,
    case when v_fare is null then 'pending'::public.booking_status else 'confirmed'::public.booking_status end, false);

  if v_fare is not null or nullif(p ->> 'estimated_pickup_at', '') is not null then
    update public.bookings set confirmed_fare = v_fare,
           fare_confirmed_by = case when v_fare is not null then auth.uid() end,
           fare_confirmed_at = case when v_fare is not null then now() end,
           estimated_pickup_at = nullif(p ->> 'estimated_pickup_at', '')::timestamptz
     where id = v_row.id returning * into v_row;
  end if;

  perform public._notify_staff(v_row.location_id, 'booking_new', 'New ' || v_source::text || ' booking ' || v_row.reference,
    v_row.pickup_location || ' → ' || v_row.destination, v_row.id);
  return v_row;
end $$;

-- -----------------------------------------------------------------------------
-- STAFF: confirm / change fare and ETA (before the driver accepts)
-- -----------------------------------------------------------------------------
create or replace function public.confirm_booking(
  p_booking uuid, p_fare numeric, p_estimated_pickup_at timestamptz default null, p_note text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_from public.booking_status;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  v_from := v.status;
  if v.status not in ('pending', 'confirmed', 'assigned') then
    perform public._err('The fare can only be changed before the driver accepts the booking');
  end if;
  if p_fare is null or p_fare < 0 then perform public._err('Please enter a valid fare'); end if;

  update public.bookings set confirmed_fare = round(p_fare, 2), fare_confirmed_by = auth.uid(), fare_confirmed_at = now(),
         estimated_pickup_at = coalesce(p_estimated_pickup_at, estimated_pickup_at),
         status = case when status = 'pending' then 'confirmed'::public.booking_status else status end
   where id = p_booking returning * into v;
  perform public._log(v.id, 'fare_confirmed', v_from, v.status, v.driver_id, coalesce(p_note, 'Fare K' || to_char(p_fare, 'FM999999990.00')));
  perform public._recalc_payment(v.id);
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- STAFF: assign driver + vehicle (double-assignment safe)
-- -----------------------------------------------------------------------------
create or replace function public.assign_booking(
  p_booking uuid, p_driver uuid, p_vehicle uuid default null,
  p_fare numeric default null, p_estimated_pickup_at timestamptz default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; d public.drivers; veh public.vehicles; v_vehicle uuid; v_fare numeric; v_from public.booking_status;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  v_from := v.status;
  if v.status not in ('pending', 'confirmed') then
    perform public._err('Only pending or confirmed bookings can be assigned (current: ' || v.status || ')');
  end if;

  v_fare := coalesce(p_fare, v.confirmed_fare);
  if v_fare is null then perform public._err('Confirm the fare before assigning a driver'); end if;
  if v_fare < 0 then perform public._err('Fare cannot be negative'); end if;

  select * into d from public.drivers where id = p_driver for update;
  if d.id is null or not d.is_active then perform public._err('Driver is not active'); end if;
  if d.location_id <> v.location_id then perform public._err('Driver belongs to a different operating location'); end if;
  if d.availability <> 'available' then perform public._err('Driver is not available (' || d.availability || ')'); end if;

  v_vehicle := coalesce(p_vehicle,
    (select vehicle_id from public.vehicle_assignments where driver_id = d.id and ended_at is null));
  if v_vehicle is null then perform public._err('Driver has no assigned vehicle'); end if;

  select * into veh from public.vehicles where id = v_vehicle for update;
  if veh.location_id <> v.location_id then perform public._err('Vehicle belongs to a different operating location'); end if;
  if veh.status <> 'available' then perform public._err('Vehicle is not available (' || veh.status || ')'); end if;
  if veh.registration_expiry is not null and veh.registration_expiry < (now() at time zone public.app_tz())::date then
    perform public._err('Vehicle registration has expired');
  end if;
  if veh.insurance_expiry is not null and veh.insurance_expiry < (now() at time zone public.app_tz())::date then
    perform public._err('Vehicle insurance has expired');
  end if;
  if veh.seating_capacity < v.passengers then perform public._err('Vehicle does not have enough seats'); end if;
  if exists (select 1 from public.vehicle_assignments where vehicle_id = veh.id and ended_at is null and driver_id <> d.id) then
    perform public._err('Vehicle is assigned to another driver');
  end if;

  update public.bookings set status = 'assigned', driver_id = d.id, vehicle_id = veh.id,
         assigned_by = auth.uid(), assigned_at = now(),
         confirmed_fare = round(v_fare, 2),
         fare_confirmed_by = case when v.confirmed_fare is distinct from round(v_fare, 2) then auth.uid() else fare_confirmed_by end,
         fare_confirmed_at = case when v.confirmed_fare is distinct from round(v_fare, 2) then now() else fare_confirmed_at end,
         estimated_pickup_at = coalesce(p_estimated_pickup_at, estimated_pickup_at)
   where id = v.id returning * into v;

  update public.drivers set availability = 'busy' where id = d.id;
  update public.vehicles set status = 'on_trip' where id = veh.id;

  perform public._log(v.id, 'assigned', v_from, 'assigned', d.id, d.full_name || ' / ' || veh.registration_number);
  perform public._notify_driver(d.id, 'booking_assigned', 'New booking ' || v.reference,
    v.pickup_location || ' → ' || v.destination, v.id);
  return v;
exception when unique_violation then
  perform public._err('This driver or vehicle already has an active trip');
end $$;

-- STAFF: take a booking back from a driver (before pickup) for reassignment.
create or replace function public.unassign_booking(p_booking uuid, p_reason text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_driver uuid; v_vehicle uuid; v_from public.booking_status;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if v.status not in ('assigned', 'accepted', 'driver_en_route', 'driver_arrived') then
    perform public._err('Booking cannot be unassigned at this stage');
  end if;
  v_driver := v.driver_id; v_vehicle := v.vehicle_id; v_from := v.status;
  update public.bookings set status = 'confirmed', driver_id = null, vehicle_id = null, assigned_at = null, assigned_by = null
   where id = v.id returning * into v;
  perform public._release(v_driver, v_vehicle);
  perform public._log(v.id, 'unassigned', v_from, 'confirmed', v_driver, p_reason);
  perform public._notify_driver(v_driver, 'booking_unassigned', 'Booking ' || v.reference || ' was reassigned', p_reason, v.id);
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- DRIVER: accept / decline an assigned booking
-- -----------------------------------------------------------------------------
create or replace function public.driver_respond(p_booking uuid, p_accept boolean, p_reason text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_driver uuid := public.current_driver_id(); v_vehicle uuid;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or v.driver_id is distinct from v_driver then perform public._err('Booking not found'); end if;
  if v.status <> 'assigned' then perform public._err('This booking is no longer waiting for your response'); end if;

  if p_accept then
    update public.bookings set status = 'accepted' where id = v.id returning * into v;
    perform public._log(v.id, 'accepted', 'assigned', 'accepted', v_driver, null);
    perform public._notify_staff(v.location_id, 'booking_accepted', 'Driver accepted ' || v.reference, null, v.id);
  else
    v_vehicle := v.vehicle_id;
    update public.bookings set status = 'confirmed', driver_id = null, vehicle_id = null, assigned_at = null, assigned_by = null
     where id = v.id returning * into v;
    perform public._release(v_driver, v_vehicle);
    perform public._log(v.id, 'declined', 'assigned', 'confirmed', v_driver, coalesce(p_reason, 'Declined by driver'));
    perform public._notify_staff(v.location_id, 'booking_declined', 'Driver declined ' || v.reference || ' — reassign',
      p_reason, v.id);
  end if;
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- Internal: complete a trip (revenue allocation snapshot)
-- -----------------------------------------------------------------------------
create or replace function public._complete_trip(p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v public.bookings; veh public.vehicles; v_fee numeric;
begin
  select * into v from public.bookings where id = p_booking;
  if v.confirmed_fare is null then perform public._err('A confirmed fare is required to complete the trip'); end if;
  select * into veh from public.vehicles where id = v.vehicle_id;

  update public.bookings set status = 'trip_completed', completed_at = now() where id = v.id;

  v_fee := round(v.confirmed_fare * veh.management_fee_percent / 100, 2);
  insert into public.revenue_allocations(booking_id, location_id, vehicle_id, owner_id, driver_id,
         gross_amount, management_fee_percent, management_fee_amount, owner_amount)
  values (v.id, v.location_id, veh.id, veh.owner_id, v.driver_id,
          v.confirmed_fare, veh.management_fee_percent, v_fee, v.confirmed_fare - v_fee);

  perform public._release(v.driver_id, v.vehicle_id);
  perform public._recalc_payment(v.id);
  perform public._notify_staff(v.location_id, 'trip_completed', 'Trip completed ' || v.reference,
    'Fare K' || to_char(v.confirmed_fare, 'FM999999990.00'), v.id);
end $$;

-- -----------------------------------------------------------------------------
-- DRIVER / STAFF: advance trip status
-- -----------------------------------------------------------------------------
create or replace function public.update_trip_status(p_booking uuid, p_status public.booking_status, p_note text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare
  v public.bookings;
  v_driver uuid := public.current_driver_id();
  v_order text[] := array['accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed'];
  v_from int; v_to int;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if not (public.has_location_access(v.location_id) or (v_driver is not null and v.driver_id = v_driver)) then
    perform public._err('Booking not found');
  end if;

  v_from := array_position(v_order, v.status::text);
  v_to := array_position(v_order, p_status::text);
  if v_from is null or v_to is null or v_to <= v_from then
    perform public._err('Cannot change status from ' || v.status || ' to ' || p_status);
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
end $$;

-- -----------------------------------------------------------------------------
-- STAFF: cancel / reschedule
-- -----------------------------------------------------------------------------
create or replace function public.cancel_booking(p_booking uuid, p_reason text)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_from public.booking_status;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if v.status in ('trip_completed', 'cancelled') then perform public._err('Booking is already ' || v.status); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('A cancellation reason is required'); end if;
  v_from := v.status;
  update public.bookings set status = 'cancelled', cancelled_at = now(), cancel_reason = trim(p_reason)
   where id = v.id returning * into v;
  perform public._release(v.driver_id, v.vehicle_id);
  perform public._log(v.id, 'cancelled', v_from, 'cancelled', v.driver_id, p_reason);
  perform public._notify_driver(v.driver_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled', p_reason, v.id);
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled', p_reason, v.id);
  return v;
end $$;

create or replace function public.reschedule_booking(p_booking uuid, p_scheduled_at timestamptz, p_note text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if v.status not in ('pending', 'confirmed') then perform public._err('Only unassigned bookings can be rescheduled'); end if;
  if p_scheduled_at is null or p_scheduled_at < now() then perform public._err('Choose a future pickup time'); end if;
  update public.bookings set booking_type = 'scheduled', scheduled_at = p_scheduled_at where id = v.id returning * into v;
  perform public._log(v.id, 'rescheduled', v.status, v.status, null,
    coalesce(p_note, 'New pickup ' || to_char(p_scheduled_at at time zone public.app_tz(), 'DD Mon YYYY HH24:MI')));
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- DRIVER: availability
-- -----------------------------------------------------------------------------
create or replace function public.set_driver_availability(p_status public.driver_availability)
returns public.drivers language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers; v_driver uuid := public.current_driver_id();
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  if p_status not in ('available', 'offline', 'busy') then perform public._err('Invalid availability'); end if;
  if exists (select 1 from public.bookings where driver_id = v_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Finish or decline your current booking first');
  end if;
  update public.drivers set availability = p_status where id = v_driver returning * into d;
  return d;
end $$;

-- -----------------------------------------------------------------------------
-- DRIVER: walk-in passenger booking
-- -----------------------------------------------------------------------------
create or replace function public.create_walkin_booking(p jsonb)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare
  v_driver uuid := public.current_driver_id();
  d public.drivers; veh public.vehicles;
  v_fare numeric := nullif(p ->> 'fare', '')::numeric;
  v_method public.payment_method := nullif(p ->> 'payment_method', '')::public.payment_method;
  v_req uuid := nullif(p ->> 'client_request_id', '')::uuid;
  v_max numeric := public.setting_num('walkin_max_fare', 2000);
  v_row public.bookings;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  if v_req is not null then
    select * into v_row from public.bookings where client_request_id = v_req and driver_id = v_driver;
    if v_row.id is not null then return v_row; end if;
  end if;

  select * into d from public.drivers where id = v_driver for update;
  select veh2.* into veh from public.vehicles veh2
    join public.vehicle_assignments va on va.vehicle_id = veh2.id and va.ended_at is null
   where va.driver_id = v_driver;
  if veh.id is null then perform public._err('You have no assigned vehicle. Contact dispatch.'); end if;
  if veh.status <> 'available' then perform public._err('Your vehicle is not available (' || veh.status || ')'); end if;
  if v_fare is null or v_fare <= 0 then perform public._err('Please enter the fare'); end if;
  if v_fare > v_max then perform public._err('Fare exceeds the walk-in limit. Ask dispatch to create this booking.'); end if;
  if v_method is null then perform public._err('Please choose the payment method'); end if;

  v_row := public._insert_booking(
    p || jsonb_build_object('location_id', d.location_id,
                            'customer_name', coalesce(nullif(trim(p ->> 'customer_name'), ''), 'Walk-in passenger'),
                            'booking_type', 'ride_now'),
    'walk_in', 'confirmed', false);

  update public.bookings set status = 'passenger_picked_up', driver_id = v_driver, vehicle_id = veh.id, assigned_at = now(),
         confirmed_fare = round(v_fare, 2), fare_confirmed_by = auth.uid(), fare_confirmed_at = now(),
         intended_payment_method = v_method
   where id = v_row.id returning * into v_row;
  update public.drivers set availability = 'on_trip' where id = v_driver;
  update public.vehicles set status = 'on_trip' where id = veh.id;
  perform public._log(v_row.id, 'status', 'confirmed', 'passenger_picked_up', v_driver, 'Walk-in passenger');

  perform public._notify_staff(v_row.location_id, 'booking_walkin', 'Walk-in trip ' || v_row.reference,
    d.full_name || ': ' || v_row.pickup_location || ' → ' || v_row.destination, v_row.id);

  if coalesce((p ->> 'complete_now')::boolean, false) then
    perform public._complete_trip(v_row.id);
    perform public._log(v_row.id, 'status', 'passenger_picked_up', 'trip_completed', v_driver, 'Walk-in completed on entry');
    perform public.record_payment(v_row.id, v_row.confirmed_fare, v_method,
      nullif(p ->> 'payment_reference', ''), null, 'Walk-in');
    select * into v_row from public.bookings where id = v_row.id;
  end if;
  return v_row;
exception when unique_violation then
  perform public._err('You already have an active trip. Complete it first.');
end $$;
