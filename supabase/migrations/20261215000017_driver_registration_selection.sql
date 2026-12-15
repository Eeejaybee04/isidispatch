-- =============================================================================
-- Driver registration & verification, live availability, and customer driver
-- selection.
--
--   * Drivers apply online (Edge Function driver-apply) with documents stored
--     in a PRIVATE bucket; an administrator approves, rejects or suspends.
--   * Drivers share their position while online (driver_heartbeat). Stale GPS,
--     offline, suspended, expired documents, no vehicle, vehicle off the road
--     or a live job all exclude a driver from customer searches.
--   * Customers pick a specific driver from real, eligible drivers. Picking
--     one RESERVES that driver atomically (unique live-job index + row locks);
--     the driver has driver_accept_seconds to accept. Decline / timeout ends
--     the request ('declined' / 'expired') so the customer can pick another —
--     no other driver is substituted automatically.
--   * A 4-digit pickup PIN confirms the right passenger got in.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
insert into public.settings(key, value, description, is_public) values
  ('driver_gps_stale_seconds', '120', 'Drivers whose last GPS update is older than this are hidden from customers', false),
  ('driver_accept_seconds', '30', 'Seconds a driver has to accept a customer''s request', true),
  ('driver_search_radius_km', '25', 'Only drivers within this straight-line distance of the pickup are offered', false),
  ('driver_search_limit', '15', 'Maximum drivers shown to a customer', false),
  ('require_payment_before_dispatch', '0', '1 = drivers cannot start driving to pickup until an electronic payment is verified (cash excluded)', false),
  ('driver_application_ip_limit_per_day', '5', 'Max driver applications per IP address per day', false)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- Drivers: application and verification details
-- ---------------------------------------------------------------------------
alter table public.drivers
  add column email                   text check (email is null or email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  add column address                 text check (length(address) <= 300),
  add column emergency_contact_name  text check (length(emergency_contact_name) <= 120),
  add column emergency_contact_phone text,
  add column verification_status     public.driver_verification not null default 'pending_verification',
  add column verification_note       text,
  add column verified_by             uuid references public.profiles(id),
  add column verified_at             timestamptz,
  add column applied_at              timestamptz,
  add column rating_avg              numeric(3,2) check (rating_avg between 1 and 5),
  add column rating_count            int not null default 0;

-- Drivers that already exist were created by an administrator.
update public.drivers set verification_status = 'approved', verified_at = now() where is_active;
update public.drivers set verification_status = 'suspended' where not is_active;

create table public.driver_documents (
  id            uuid primary key default gen_random_uuid(),
  driver_id     uuid not null references public.drivers(id),
  doc_type      public.driver_document_type not null,
  storage_path  text not null check (length(storage_path) between 5 and 300),
  expires_on    date,
  status        public.document_status not null default 'pending',
  note          text,
  reviewed_by   uuid references public.profiles(id),
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now()
);
create index idx_driver_documents_driver on public.driver_documents(driver_id);
create trigger trg_audit_driver_documents after insert or update on public.driver_documents
  for each row execute function public.tg_audit();
create trigger trg_driver_documents_no_delete before delete on public.driver_documents
  for each row execute function public.tg_block_change();
alter table public.driver_documents enable row level security;
create policy driver_documents_read on public.driver_documents for select to authenticated
  using (driver_id = public.current_driver_id()
         or exists (select 1 from public.drivers d where d.id = driver_id and public.has_location_access(d.location_id)));
grant select on public.driver_documents to authenticated;
grant all on public.driver_documents to service_role;

alter table public.vehicles add column photo_path text check (length(photo_path) <= 300);

-- ---------------------------------------------------------------------------
-- Live driver positions (only while online or on a job)
-- ---------------------------------------------------------------------------
create table public.driver_locations (
  driver_id    uuid primary key references public.drivers(id),
  lat          numeric(9,6) not null check (lat between -90 and 90),
  lng          numeric(9,6) not null check (lng between -180 and 180),
  accuracy_m   numeric(8,1),
  heading      numeric(5,1),
  speed_kmh    numeric(6,1),
  recorded_at  timestamptz not null default now()
);
alter table public.driver_locations enable row level security;
create policy driver_locations_read on public.driver_locations for select to authenticated
  using (driver_id = public.current_driver_id()
         or exists (select 1 from public.drivers d where d.id = driver_id and public.has_location_access(d.location_id)));
grant select on public.driver_locations to authenticated;
grant all on public.driver_locations to service_role;

-- ---------------------------------------------------------------------------
-- Bookings: reservation, customer selection and pickup PIN
-- ---------------------------------------------------------------------------
alter table public.bookings
  add column driver_selected_by_customer boolean not null default false,
  add column reservation_expires_at      timestamptz,
  add column pickup_verified_at          timestamptz;

-- Pickup PINs live apart from bookings so drivers (who can read their bookings)
-- never see them; only the customer's tracking link shows the PIN.
create table public.booking_pins (
  booking_id  uuid primary key references public.bookings(id),
  pin         text not null check (pin ~ '^[0-9]{4}$'),
  created_at  timestamptz not null default now()
);
alter table public.booking_pins enable row level security;   -- no policies: functions only
revoke all on public.booking_pins from anon, authenticated;
grant all on public.booking_pins to service_role;

-- Declined / expired requests are final, like cancellations.
create or replace function public.tg_bookings_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'trip_completed' or exists (select 1 from public.payments where booking_id = old.id) then
      raise exception 'Completed bookings and bookings with payments cannot be deleted' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.status = 'trip_completed' and (
       new.confirmed_fare is distinct from old.confirmed_fare
    or new.driver_id is distinct from old.driver_id
    or new.vehicle_id is distinct from old.vehicle_id
    or new.status <> old.status
    or new.location_id <> old.location_id) then
    raise exception 'Completed trips cannot be modified' using errcode = 'P0001';
  end if;
  if old.status in ('cancelled', 'declined', 'expired') and new.status <> old.status then
    raise exception 'Closed bookings cannot be reopened' using errcode = 'P0001';
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Eligibility: why a driver cannot work right now (null = eligible)
-- ---------------------------------------------------------------------------
create or replace function public._driver_block_reason(p_driver uuid, p_passengers int default 1, out reason text, out vehicle_id uuid)
language plpgsql stable security definer set search_path = public as $$
declare d public.drivers; veh public.vehicles; sc public.service_classes; v_today date := (now() at time zone public.app_tz())::date;
begin
  select * into d from public.drivers where id = p_driver;
  if d.id is null then reason := 'Driver not found'; return; end if;
  if not d.is_active then reason := 'Driver account is not active'; return; end if;
  if d.verification_status <> 'approved' then
    reason := 'Driver is not approved (' || replace(d.verification_status::text, '_', ' ') || ')'; return;
  end if;
  if d.licence_expiry is not null and d.licence_expiry < v_today then reason := 'Driver licence has expired'; return; end if;
  if exists (select 1 from public.driver_documents dd where dd.driver_id = d.id and dd.status = 'approved'
             and dd.doc_type in ('drivers_licence', 'permit', 'police_clearance') and dd.expires_on < v_today
             and not exists (select 1 from public.driver_documents n where n.driver_id = d.id and n.doc_type = dd.doc_type
                             and n.status = 'approved' and (n.expires_on is null or n.expires_on >= v_today))) then
    reason := 'A required driver document has expired'; return;
  end if;
  select v.* into veh from public.vehicles v
    join public.vehicle_assignments va on va.vehicle_id = v.id and va.ended_at is null
   where va.driver_id = d.id;
  if veh.id is null then reason := 'No vehicle assigned'; return; end if;
  vehicle_id := veh.id;
  if veh.location_id <> d.location_id then reason := 'Vehicle belongs to a different location'; return; end if;
  if veh.status <> 'available' then reason := 'Vehicle is not available (' || replace(veh.status::text, '_', ' ') || ')'; return; end if;
  if veh.registration_expiry is not null and veh.registration_expiry < v_today then reason := 'Vehicle registration has expired'; return; end if;
  if veh.insurance_expiry is not null and veh.insurance_expiry < v_today then reason := 'Vehicle insurance has expired'; return; end if;
  select * into sc from public.service_classes where id = veh.service_class_id;
  if sc.id is null or not sc.is_active then reason := 'Vehicle has no active service class'; return; end if;
  if veh.seating_capacity < coalesce(p_passengers, 1) then reason := 'Not enough seats'; return; end if;
end $$;

-- First name shown to customers (labels such as "[DEMO]" are skipped).
create or replace function public._first_name(p_full text)
returns text language sql immutable as $$
  select coalesce(nullif(split_part(trim(regexp_replace(coalesce(p_full, ''), '\[[^]]*\]|\([^)]*\)', ' ', 'g')), ' ', 1), ''), trim(p_full))
$$;

create or replace function public._gps_fresh(p_driver uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.driver_locations
                 where driver_id = p_driver
                   and recorded_at > now() - make_interval(secs => public.setting_num('driver_gps_stale_seconds', 120)::int))
$$;

-- ---------------------------------------------------------------------------
-- DRIVER: position heartbeat (call every ~20-30 s while the app is open)
-- ---------------------------------------------------------------------------
create or replace function public.driver_heartbeat(p_lat numeric, p_lng numeric, p_accuracy numeric default null,
                                                   p_heading numeric default null, p_speed numeric default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_driver uuid := public.current_driver_id(); d public.drivers; v_live boolean;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    perform public._err('Invalid position');
  end if;
  select * into d from public.drivers where id = v_driver;
  v_live := exists (select 1 from public.bookings where driver_id = v_driver
                    and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'));
  -- Privacy: positions are only kept while the driver is working.
  if d.availability = 'offline' and not v_live and not coalesce(current_setting('isd.going_online', true), '') = '1' then
    return jsonb_build_object('stored', false, 'reason', 'offline');
  end if;
  insert into public.driver_locations(driver_id, lat, lng, accuracy_m, heading, speed_kmh, recorded_at)
  values (v_driver, round(p_lat, 6), round(p_lng, 6), p_accuracy, p_heading, p_speed, now())
  on conflict (driver_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m,
    heading = excluded.heading, speed_kmh = excluded.speed_kmh, recorded_at = excluded.recorded_at;
  return jsonb_build_object('stored', true, 'availability', d.availability);
end $$;

-- ---------------------------------------------------------------------------
-- DRIVER: go online / offline (online needs approval, a valid vehicle and GPS)
-- ---------------------------------------------------------------------------
drop function if exists public.set_driver_availability(public.driver_availability);
create or replace function public.set_driver_availability(p_status public.driver_availability,
                                                          p_lat numeric default null, p_lng numeric default null,
                                                          p_accuracy numeric default null)
returns public.drivers language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers; v_driver uuid := public.current_driver_id(); v_block record;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  if p_status not in ('available', 'offline', 'busy') then perform public._err('Invalid availability'); end if;
  if exists (select 1 from public.bookings where driver_id = v_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Finish or decline your current booking first');
  end if;
  if p_status = 'available' then
    select * into v_block from public._driver_block_reason(v_driver, 1);
    if v_block.reason is not null then perform public._err('You cannot go online: ' || v_block.reason); end if;
    if p_lat is not null then
      perform set_config('isd.going_online', '1', true);
      perform public.driver_heartbeat(p_lat, p_lng, p_accuracy);
    end if;
    if not public._gps_fresh(v_driver) then
      perform public._err('Turn on location so customers can find you, then try again');
    end if;
  end if;
  update public.drivers set availability = p_status where id = v_driver returning * into d;
  if p_status = 'offline' then delete from public.driver_locations where driver_id = v_driver; end if;
  return d;
end $$;

create or replace function public.staff_set_driver_availability(p_driver uuid, p_status public.driver_availability)
returns void language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers; v_block record;
begin
  select * into d from public.drivers where id = p_driver;
  if d.id is null or not public.has_location_access(d.location_id) then perform public._err('Driver not found'); end if;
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
end $$;

-- ---------------------------------------------------------------------------
-- Driver applications (service role, via the driver-apply Edge Function)
-- ---------------------------------------------------------------------------
create or replace function public.submit_driver_application(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_id uuid := (p ->> 'id')::uuid;
  v_loc public.locations;
  v_name text := nullif(trim(p ->> 'full_name'), '');
  v_phone text := public.normalize_phone(p ->> 'phone');
  v_doc jsonb;
begin
  select * into v_loc from public.locations where id = nullif(p ->> 'location_id', '')::uuid and is_active;
  if v_loc.id is null then perform public._err('Please choose where you will drive'); end if;
  if v_name is null or length(v_name) > 120 then perform public._err('Please enter your full name'); end if;
  if v_phone is null then perform public._err('Please enter a valid PNG mobile number'); end if;
  if nullif(trim(p ->> 'licence_number'), '') is null then perform public._err('Please enter your driver''s licence number'); end if;
  if nullif(p ->> 'licence_expiry', '')::date is null or (p ->> 'licence_expiry')::date < current_date then
    perform public._err('Your driver''s licence must be valid');
  end if;
  if coalesce((p ->> 'consent')::boolean, false) is not true then perform public._err('Please agree to the checks and privacy terms'); end if;
  if exists (select 1 from public.drivers where phone = v_phone) then
    perform public._err('An application or driver account already uses this mobile number. Please contact IsiFleets.');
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
end $$;

-- ADMIN: approve / reject / suspend / reinstate a driver
create or replace function public.set_driver_verification(p_driver uuid, p_status public.driver_verification, p_note text default null)
returns public.drivers language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can verify drivers'); end if;
  select * into d from public.drivers where id = p_driver for update;
  if d.id is null then perform public._err('Driver not found'); end if;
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
end $$;

create or replace function public.review_driver_document(p_document uuid, p_approve boolean, p_note text default null, p_expires_on date default null)
returns public.driver_documents language plpgsql volatile security definer set search_path = public as $$
declare doc public.driver_documents;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can review documents'); end if;
  select * into doc from public.driver_documents where id = p_document for update;
  if doc.id is null then perform public._err('Document not found'); end if;
  if not p_approve and coalesce(trim(p_note), '') = '' then perform public._err('Please give a reason'); end if;
  update public.driver_documents set status = case when p_approve then 'approved' else 'rejected' end::public.document_status,
         note = nullif(trim(p_note), ''), expires_on = coalesce(p_expires_on, expires_on),
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = doc.id returning * into doc;
  if doc.doc_type = 'drivers_licence' and p_approve and p_expires_on is not null then
    update public.drivers set licence_expiry = p_expires_on where id = doc.driver_id;
  end if;
  return doc;
end $$;

-- Mark drivers whose required documents have expired (daily).
create or replace function public.flag_expired_driver_documents()
returns int language plpgsql volatile security definer set search_path = public as $$
declare n int;
begin
  update public.drivers d set verification_status = 'expired_documents', availability = 'offline',
         verification_note = 'Licence or required document expired'
   where d.verification_status = 'approved'
     and (public._driver_block_reason(d.id)).reason in ('Driver licence has expired', 'A required driver document has expired')
     and not exists (select 1 from public.bookings b where b.driver_id = d.id
                     and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'));
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Customer search: eligible drivers near the pickup (service role only;
-- exact positions never leave the server)
-- ---------------------------------------------------------------------------
create or replace function public.find_available_drivers(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_loc uuid := (p ->> 'location_id')::uuid;
  v_plat numeric := (p ->> 'pickup_lat')::numeric; v_plng numeric := (p ->> 'pickup_lng')::numeric;
  v_pass int := coalesce(nullif(p ->> 'passengers', '')::int, 1);
  v_class text := nullif(p ->> 'service_class', '');
  v_radius numeric := public.setting_num('driver_search_radius_km', 25);
  v_limit int := least(coalesce(nullif(p ->> 'limit', '')::int, public.setting_num('driver_search_limit', 15)::int), 25);
begin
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
end $$;

-- PUBLIC: rough positions of available cars for the home map (≈1 km grid,
-- never an exact driver position).
create or replace function public.nearby_cars(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('count', count(*),
           'cells', coalesce(jsonb_agg(distinct jsonb_build_object('lat', round(dl.lat, 2), 'lng', round(dl.lng, 2))), '[]'::jsonb))
  from public.drivers d
  join public.driver_locations dl on dl.driver_id = d.id
  where d.location_id = p_location and d.availability = 'available' and d.is_active and d.verification_status = 'approved'
    and dl.recorded_at > now() - make_interval(secs => public.setting_num('driver_gps_stale_seconds', 120)::int)
$$;

-- ---------------------------------------------------------------------------
-- Reserve the customer's chosen driver (inside the booking transaction)
-- ---------------------------------------------------------------------------
create or replace function public._reserve_driver(p_booking uuid, p_quote uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare b public.bookings; q public.fare_quotes; d public.drivers; v_block record; v_secs int;
begin
  select * into q from public.fare_quotes where id = p_quote;
  if q.driver_id is null then return; end if;
  select * into b from public.bookings where id = p_booking for update;
  if q.distance_source <> 'google' then perform public._err('Driver selection needs a map route. Please try again.'); end if;
  if b.booking_type <> 'ride_now' then perform public._err('Drivers can be chosen for rides now. Scheduled rides are assigned by IsiFleets.'); end if;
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
end $$;

create or replace function public.create_public_booking_v2(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_res jsonb; v_method text := nullif(p ->> 'payment_method', ''); v_id uuid;
begin
  if v_method is not null and v_method not in
     ('card', 'mobile_banking', 'kina_qr', 'bsp_pay_link', 'cash', 'bsp_pay', 'bank_transfer', 'eftpos', 'corporate_account', 'other') then
    perform public._err('Unknown payment method');
  end if;
  v_res := public.create_public_booking(p - 'payment_method');
  if not coalesce((v_res ->> 'duplicate')::boolean, false) then
    select id into v_id from public.bookings where reference = v_res ->> 'reference';
    if v_method is not null then
      update public.bookings set intended_payment_method = v_method::public.payment_method
       where id = v_id and intended_payment_method is null;
    end if;
    perform public._reserve_driver(v_id, nullif(p ->> 'fare_quote_id', '')::uuid);
    select v_res || jsonb_build_object('status', status) into v_res from public.bookings where id = v_id;
  end if;
  return v_res;
end $$;

-- ---------------------------------------------------------------------------
-- Reservation timeout and driver response
-- ---------------------------------------------------------------------------
create or replace function public._expire_reservation(p_booking uuid)
returns boolean language plpgsql volatile security definer set search_path = public as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.status <> 'assigned' or b.reservation_expires_at is null or b.reservation_expires_at > now() then return false; end if;
  update public.bookings set status = 'expired', cancelled_at = now(), cancel_reason = 'Driver did not respond in time',
         reservation_expires_at = null
   where id = b.id;
  perform public._release(b.driver_id, b.vehicle_id);
  perform public._log(b.id, 'expired', 'assigned', 'expired', b.driver_id, 'Driver did not respond in time');
  perform public._notify_driver(b.driver_id, 'booking_expired', 'Request ' || b.reference || ' expired', null, b.id);
  return true;
end $$;

create or replace function public.expire_driver_reservations()
returns int language plpgsql volatile security definer set search_path = public as $$
declare v uuid; n int := 0;
begin
  for v in select id from public.bookings where status = 'assigned' and reservation_expires_at < now() loop
    if public._expire_reservation(v) then n := n + 1; end if;
  end loop;
  return n;
end $$;

-- PUBLIC: tracking page refresh — closes an expired request, then returns the booking.
create or replace function public.refresh_booking_by_token(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_id uuid;
begin
  select id into v_id from public.bookings where tracking_token = p_token and length(p_token) >= 24;
  if v_id is not null then perform public._expire_reservation(v_id); end if;
  return public.get_booking_by_token(p_token);
end $$;

create or replace function public.driver_respond(p_booking uuid, p_accept boolean, p_reason text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_driver uuid := public.current_driver_id(); v_vehicle uuid;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or v.driver_id is distinct from v_driver then perform public._err('Booking not found'); end if;
  if v.status <> 'assigned' then perform public._err('This booking is no longer waiting for your response'); end if;
  if v.reservation_expires_at is not null and v.reservation_expires_at < now() then
    perform public._expire_reservation(v.id);
    select * into v from public.bookings where id = p_booking;
    return v;   -- status 'expired'
  end if;

  if p_accept then
    update public.bookings set status = 'accepted', reservation_expires_at = null where id = v.id returning * into v;
    perform public._log(v.id, 'accepted', 'assigned', 'accepted', v_driver, null);
    perform public._notify_staff(v.location_id, 'booking_accepted', 'Driver accepted ' || v.reference, null, v.id);
  elsif v.driver_selected_by_customer then
    -- the customer chose this driver: end the request; they choose another
    update public.bookings set status = 'declined', cancelled_at = now(), reservation_expires_at = null,
           cancel_reason = coalesce(nullif(trim(p_reason), ''), 'Driver declined')
     where id = v.id returning * into v;
    perform public._release(v_driver, v.vehicle_id);
    perform public._log(v.id, 'declined', 'assigned', 'declined', v_driver, coalesce(p_reason, 'Declined by driver'));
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

-- ---------------------------------------------------------------------------
-- Trip progress: payment gate (optional) and pickup PIN
-- ---------------------------------------------------------------------------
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

  if v.status = 'accepted' and public.setting_num('require_payment_before_dispatch', 0) = 1
     and coalesce(v.intended_payment_method, 'cash') not in ('cash', 'corporate_account')
     and v.payment_status <> 'paid' then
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
end $$;

-- DRIVER: confirm the passenger's PIN and start the trip.
create or replace function public.confirm_pickup(p_booking uuid, p_pin text)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_driver uuid := public.current_driver_id(); v_pin text;
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or v.driver_id is distinct from v_driver then perform public._err('Booking not found'); end if;
  if v.status not in ('driver_en_route', 'driver_arrived') then perform public._err('You can only start the trip at the pickup'); end if;
  select pin into v_pin from public.booking_pins where booking_id = v.id;
  if (select count(*) from public.booking_status_history where booking_id = v.id and event = 'pin_failed') >= 5 then
    perform public._err('Too many wrong PINs. Please call IsiFleets dispatch.');
  end if;
  if v_pin is not null and v_pin is distinct from trim(p_pin) then
    perform public._log(v.id, 'pin_failed', v.status, v.status, v_driver, 'Wrong pickup PIN entered');
    perform public._err('That PIN is not correct. Ask the passenger for the PIN on their booking.');
  end if;
  update public.bookings set pickup_verified_at = now() where id = v.id;
  return public.update_trip_status(v.id, 'passenger_picked_up', 'PIN confirmed');
end $$;

create or replace function public.cancel_booking(p_booking uuid, p_reason text)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_from public.booking_status;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if v.status in ('trip_completed', 'cancelled', 'declined', 'expired') then perform public._err('Booking is already ' || v.status); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('A cancellation reason is required'); end if;
  v_from := v.status;
  update public.bookings set status = 'cancelled', cancelled_at = now(), cancel_reason = trim(p_reason),
         reservation_expires_at = null
   where id = v.id returning * into v;
  perform public._release(v.driver_id, v.vehicle_id);
  perform public._log(v.id, 'cancelled', v_from, 'cancelled', v.driver_id, p_reason);
  perform public._notify_driver(v.driver_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled', p_reason, v.id);
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled', p_reason, v.id);
  return v;
end $$;

-- ---------------------------------------------------------------------------
-- Tracking page: chosen driver, request countdown, PIN, live driver position
-- ---------------------------------------------------------------------------
create or replace function public.get_booking_by_token(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reference', b.reference, 'status', b.status, 'booking_type', b.booking_type,
    'scheduled_at', b.scheduled_at, 'created_at', b.created_at,
    'customer_name', b.customer_name, 'passengers', b.passengers,
    'pickup_location', b.pickup_location, 'pickup_landmark', b.pickup_landmark,
    'destination', b.destination, 'distance_km', b.distance_km,
    'pickup_lat', b.pickup_lat, 'pickup_lng', b.pickup_lng,
    'destination_lat', b.destination_lat, 'destination_lng', b.destination_lng,
    'location_id', b.location_id,
    'estimated_fare', b.estimated_fare, 'confirmed_fare', b.confirmed_fare,
    'estimated_pickup_at', b.estimated_pickup_at, 'payment_status', b.payment_status,
    'payment_method', b.intended_payment_method, 'amount_paid', b.amount_paid,
    'driver_selected', b.driver_selected_by_customer,
    'reservation_expires_at', b.reservation_expires_at,
    'cancel_reason', case when b.status in ('declined', 'expired', 'cancelled') then b.cancel_reason end,
    'pickup_pin', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived')
                       then (select pin from public.booking_pins where booking_id = b.id) end,
    'pin_required', exists (select 1 from public.booking_pins where booking_id = b.id),
    'service_class', (select sc.name from public.service_classes sc where sc.id = coalesce(b.service_class_id, v.service_class_id)),
    'location', jsonb_build_object('name', l.name, 'code', l.code,
                                   'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp),
    'driver_name', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                        then case when b.driver_selected_by_customer then public._first_name(d.full_name) else d.full_name end end,
    'vehicle', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                    then jsonb_build_object('registration', v.registration_number, 'make', v.make, 'model', v.model,
                                            'colour', v.colour, 'category', v.category) end,
    'driver_position', case when b.status in ('accepted','driver_en_route','driver_arrived','passenger_picked_up')
                             and dl.recorded_at > now() - interval '5 minutes'
                            then jsonb_build_object('lat', dl.lat, 'lng', dl.lng, 'heading', dl.heading, 'at', dl.recorded_at) end,
    'can_cancel', b.status in ('pending', 'confirmed', 'assigned'),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', h.to_status, 'at', h.created_at) order by h.created_at)
                          from public.booking_status_history h
                          where h.booking_id = b.id and h.to_status is not null
                            and h.event in ('created','status','accepted','assigned','fare_confirmed','cancelled','declined','expired')), '[]'::jsonb)
  )
  from public.bookings b
  join public.locations l on l.id = b.location_id
  left join public.drivers d on d.id = b.driver_id
  left join public.vehicles v on v.id = b.vehicle_id
  left join public.driver_locations dl on dl.driver_id = b.driver_id
  where b.tracking_token = p_token and length(p_token) >= 24
$$;

-- Customers may withdraw a request while it waits for the driver.
create or replace function public.cancel_booking_by_token(p_token text, p_reason text default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings;
begin
  select * into v from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if v.status not in ('pending', 'confirmed', 'assigned') then
    perform public._err('This booking can no longer be cancelled online. Please call IsiFleets.');
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(), reservation_expires_at = null,
         cancel_reason = coalesce(nullif(left(trim(p_reason), 300), ''), 'Cancelled by customer')
   where id = v.id;
  perform public._release(v.driver_id, v.vehicle_id);
  perform public._log(v.id, 'cancelled', v.status, 'cancelled', null, 'Cancelled by customer');
  perform public._notify_driver(v.driver_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled by the customer', null, v.id);
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Customer cancelled ' || v.reference, p_reason, v.id);
  return jsonb_build_object('reference', v.reference, 'status', 'cancelled');
end $$;

-- Driver board: verification and GPS freshness for dispatch.
drop view public.driver_board;
-- Staff screens can tell whether a GPS fix is fresh without reading settings directly.
create or replace function public.gps_is_fresh(p_at timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select p_at > now() - make_interval(secs => public.setting_num('driver_gps_stale_seconds', 120)::int)
$$;
revoke execute on function public.gps_is_fresh(timestamptz) from public, anon;
grant execute on function public.gps_is_fresh(timestamptz) to authenticated, service_role;

create view public.driver_board with (security_invoker = true) as
select d.*, va.vehicle_id, v.registration_number, v.make, v.model, v.colour, v.category, v.seating_capacity,
       v.status as vehicle_status,
       (select b.id from public.bookings b where b.driver_id = d.id
         and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up') limit 1) as active_booking_id,
       dl.lat as gps_lat, dl.lng as gps_lng, dl.recorded_at as gps_at,
       public.gps_is_fresh(dl.recorded_at) as gps_fresh,
       sc.name as service_class_name
from public.drivers d
left join public.vehicle_assignments va on va.driver_id = d.id and va.ended_at is null
left join public.vehicles v on v.id = va.vehicle_id
left join public.service_classes sc on sc.id = v.service_class_id
left join public.driver_locations dl on dl.driver_id = d.id;
revoke all on public.driver_board from anon;
grant select on public.driver_board to authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private driver documents, public vehicle photos
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    raise notice 'storage schema not present — skipping buckets';
    return;
  end if;
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('driver-documents', 'driver-documents', false, 6291456, array['image/jpeg','image/png','image/webp','application/pdf']),
         ('vehicle-photos', 'vehicle-photos', true, 3145728, array['image/jpeg','image/png','image/webp'])
  on conflict (id) do nothing;
  execute $p$create policy driver_documents_staff_read on storage.objects for select to authenticated
    using (bucket_id = 'driver-documents' and exists (
      select 1 from public.drivers d where d.id::text = (storage.foldername(name))[1]
        and (public.has_location_access(d.location_id) or d.id = public.current_driver_id())))$p$;
  execute $p$create policy vehicle_photos_admin_write on storage.objects for insert to authenticated
    with check (bucket_id = 'vehicle-photos' and public.is_super_admin())$p$;
  execute $p$create policy vehicle_photos_admin_update on storage.objects for update to authenticated
    using (bucket_id = 'vehicle-photos' and public.is_super_admin())$p$;
end $$;

-- ---------------------------------------------------------------------------
-- Schedules: close unanswered requests every minute, flag expired documents daily
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_namespace where nspname = 'cron') then
    raise notice 'pg_cron not present — skipping schedules';
    return;
  end if;
  perform cron.unschedule(jobid) from cron.job where jobname in ('expire-driver-reservations', 'flag-expired-driver-documents');
  perform cron.schedule('expire-driver-reservations', '* * * * *', 'select public.expire_driver_reservations()');
  perform cron.schedule('flag-expired-driver-documents', '5 14 * * *', 'select public.flag_expired_driver_documents()');
end $$;

-- Realtime: dispatch sees driver positions move.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.driver_locations;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function public._driver_block_reason(uuid, int), public._gps_fresh(uuid),
  public.driver_heartbeat(numeric, numeric, numeric, numeric, numeric),
  public.set_driver_availability(public.driver_availability, numeric, numeric, numeric),
  public.submit_driver_application(jsonb), public.set_driver_verification(uuid, public.driver_verification, text),
  public.review_driver_document(uuid, boolean, text, date), public.flag_expired_driver_documents(),
  public.find_available_drivers(jsonb), public.nearby_cars(uuid), public._reserve_driver(uuid, uuid),
  public._expire_reservation(uuid), public.expire_driver_reservations(), public.refresh_booking_by_token(text),
  public.confirm_pickup(uuid, text)
  from public, anon, authenticated;
grant execute on function public.driver_heartbeat(numeric, numeric, numeric, numeric, numeric),
  public.set_driver_availability(public.driver_availability, numeric, numeric, numeric),
  public.set_driver_verification(uuid, public.driver_verification, text),
  public.review_driver_document(uuid, boolean, text, date), public.confirm_pickup(uuid, text) to authenticated;
grant execute on function public.nearby_cars(uuid), public.refresh_booking_by_token(text) to anon, authenticated;
grant execute on function public.submit_driver_application(jsonb), public.find_available_drivers(jsonb),
  public.expire_driver_reservations(), public.flag_expired_driver_documents(), public.nearby_cars(uuid),
  public.refresh_booking_by_token(text) to service_role;
grant execute on function public.create_public_booking_v2(jsonb), public.get_booking_by_token(text),
  public.cancel_booking_by_token(text, text) to anon, authenticated;
