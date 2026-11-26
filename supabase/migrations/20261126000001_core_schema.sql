-- =============================================================================
-- IsiDispatch — Core schema
-- Isiway Transport Solutions / IsiFleets
--
-- Conventions
--   * UUID primary keys (gen_random_uuid()).
--   * Money: numeric(12,2) — never float.
--   * Timestamps: timestamptz (stored UTC, displayed in Pacific/Port_Moresby).
--   * No business data (fares, percentages, people, vehicles) is hardcoded here.
--     Defaults live in the `settings` table and can be changed by admins.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- -----------------------------------------------------------------------------
-- Enumerations
-- -----------------------------------------------------------------------------
create type public.app_role as enum ('super_admin', 'dispatcher', 'driver', 'vehicle_owner');

create type public.booking_status as enum (
  'pending', 'confirmed', 'assigned', 'accepted', 'driver_en_route',
  'driver_arrived', 'passenger_picked_up', 'trip_completed', 'cancelled'
);

create type public.payment_status as enum (
  'unpaid', 'awaiting_verification', 'partially_paid', 'paid', 'refunded'
);

create type public.payment_method as enum (
  'cash', 'bank_transfer', 'bsp_pay', 'eftpos', 'corporate_account', 'other'
);

-- Where the money physically went.
create type public.payment_collection as enum ('driver_cash', 'company_account');

-- Verification state of an individual payment record.
create type public.payment_record_status as enum ('pending_verification', 'verified', 'rejected');

create type public.payment_kind as enum ('payment', 'refund');

create type public.booking_source as enum (
  'website', 'phone', 'whatsapp', 'facebook', 'walk_in', 'corporate'
);

create type public.booking_type as enum ('ride_now', 'scheduled');

create type public.driver_availability as enum ('available', 'busy', 'on_trip', 'offline');

create type public.vehicle_status as enum (
  'available', 'on_trip', 'under_maintenance', 'out_of_service', 'inactive'
);

create type public.vehicle_category as enum ('sedan', 'suv', 'van', 'minibus', 'ute', 'other');

create type public.fare_type as enum (
  'fixed', 'zone_to_zone', 'minimum', 'airport_transfer', 'scheduled_transfer',
  'hourly_hire', 'daily_hire', 'custom_quote'
);

create type public.expense_category as enum (
  'fuel', 'driver_wages', 'driver_bonus', 'maintenance', 'spare_parts',
  'fleetcare_subscription', 'other'
);

-- -----------------------------------------------------------------------------
-- Generic updated_at trigger
-- -----------------------------------------------------------------------------
create or replace function public.tg_set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- -----------------------------------------------------------------------------
-- settings — key/value system configuration
-- -----------------------------------------------------------------------------
create table public.settings (
  key          text primary key,
  value        jsonb not null,
  description  text,
  is_public    boolean not null default false, -- exposed to the public booking site
  updated_by   uuid,
  updated_at   timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- locations — operating branches (POM, WWK, future LAE, MAG, HGU, KOK, ...)
-- -----------------------------------------------------------------------------
create table public.locations (
  id                uuid primary key default gen_random_uuid(),
  code              text not null unique check (code ~ '^[A-Z]{2,5}$'),
  name              text not null,
  province          text,
  timezone          text not null default 'Pacific/Port_Moresby',
  is_active         boolean not null default true,
  operating_hours   jsonb not null default '{}'::jsonb,  -- e.g. {"mon":{"open":"06:00","close":"22:00"}}
  contact_phone     text,
  contact_whatsapp  text,
  booking_seq       bigint not null default 0,            -- per-location booking reference counter
  sort_order        int not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create trigger trg_locations_updated before update on public.locations
  for each row execute function public.tg_set_updated_at();

-- -----------------------------------------------------------------------------
-- service_zones — named pickup / destination areas per location
-- -----------------------------------------------------------------------------
create table public.service_zones (
  id           uuid primary key default gen_random_uuid(),
  location_id  uuid not null references public.locations(id),
  name         text not null,
  description  text,
  is_active    boolean not null default true,
  sort_order   int not null default 0,
  created_at   timestamptz not null default now(),
  unique (location_id, name)
);
create index idx_service_zones_location on public.service_zones(location_id);

-- -----------------------------------------------------------------------------
-- profiles — one per auth user (staff, drivers, future owners)
-- role is set ONLY by the service role (admin-users edge function) via
-- auth app_metadata, or by a super admin. Users cannot change their own role.
-- -----------------------------------------------------------------------------
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text not null default '',
  phone       text,
  role        public.app_role,           -- null = no access
  is_active   boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create trigger trg_profiles_updated before update on public.profiles
  for each row execute function public.tg_set_updated_at();

-- -----------------------------------------------------------------------------
-- user_locations — which locations a staff member may operate
-- -----------------------------------------------------------------------------
create table public.user_locations (
  user_id      uuid not null references public.profiles(id) on delete cascade,
  location_id  uuid not null references public.locations(id),
  created_at   timestamptz not null default now(),
  primary key (user_id, location_id)
);
create index idx_user_locations_location on public.user_locations(location_id);

-- -----------------------------------------------------------------------------
-- customers — central customer database, unique by normalised phone
-- -----------------------------------------------------------------------------
create table public.customers (
  id                     uuid primary key default gen_random_uuid(),
  full_name              text not null,
  phone                  text not null unique check (phone ~ '^[0-9]{7,15}$'),
  preferred_location_id  uuid references public.locations(id),
  notes                  text,
  is_corporate           boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create trigger trg_customers_updated before update on public.customers
  for each row execute function public.tg_set_updated_at();
create index idx_customers_name on public.customers using btree (lower(full_name));

-- -----------------------------------------------------------------------------
-- vehicle_owners
-- -----------------------------------------------------------------------------
create table public.vehicle_owners (
  id                   uuid primary key default gen_random_uuid(),
  profile_id           uuid unique references public.profiles(id), -- future owner portal
  full_name            text not null,
  phone                text,
  email                text,
  bank_name            text,
  bank_account_name    text,
  bank_account_number  text,
  notes                text,
  is_active            boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create trigger trg_owners_updated before update on public.vehicle_owners
  for each row execute function public.tg_set_updated_at();

-- -----------------------------------------------------------------------------
-- vehicles
-- -----------------------------------------------------------------------------
create table public.vehicles (
  id                       uuid primary key default gen_random_uuid(),
  location_id              uuid not null references public.locations(id),
  owner_id                 uuid references public.vehicle_owners(id),
  registration_number      text not null unique,
  make                     text not null,
  model                    text not null,
  year                     int check (year between 1980 and 2100),
  colour                   text,
  category                 public.vehicle_category not null default 'sedan',
  seating_capacity         int not null default 4 check (seating_capacity between 1 and 60),
  status                   public.vehicle_status not null default 'available',
  registration_expiry      date,
  insurance_expiry         date,
  -- Isiway management fee for this vehicle's management agreement.
  -- Defaults from settings.default_management_fee_percent (see trigger below).
  management_fee_percent   numeric(5,2) check (management_fee_percent between 0 and 100),
  notes                    text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create trigger trg_vehicles_updated before update on public.vehicles
  for each row execute function public.tg_set_updated_at();
create index idx_vehicles_location on public.vehicles(location_id);
create index idx_vehicles_owner on public.vehicles(owner_id);

create or replace function public.tg_vehicle_default_fee()
returns trigger language plpgsql as $$
begin
  if new.management_fee_percent is null then
    select (value #>> '{}')::numeric into new.management_fee_percent
      from public.settings where key = 'default_management_fee_percent';
  end if;
  if new.management_fee_percent is null then
    raise exception 'management_fee_percent is required (no default configured in settings)';
  end if;
  new.registration_number := upper(regexp_replace(trim(new.registration_number), '\s+', ' ', 'g'));
  return new;
end $$;
create trigger trg_vehicles_default_fee before insert or update on public.vehicles
  for each row execute function public.tg_vehicle_default_fee();

-- -----------------------------------------------------------------------------
-- drivers
-- -----------------------------------------------------------------------------
create table public.drivers (
  id               uuid primary key default gen_random_uuid(),
  profile_id       uuid unique references public.profiles(id),
  location_id      uuid not null references public.locations(id),
  full_name        text not null,
  phone            text,
  licence_number   text,
  licence_expiry   date,
  availability     public.driver_availability not null default 'offline',
  is_active        boolean not null default true,
  notes            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create trigger trg_drivers_updated before update on public.drivers
  for each row execute function public.tg_set_updated_at();
create index idx_drivers_location on public.drivers(location_id);

-- -----------------------------------------------------------------------------
-- vehicle_assignments — which driver currently operates which vehicle
-- A driver has at most one active vehicle and a vehicle at most one active driver.
-- -----------------------------------------------------------------------------
create table public.vehicle_assignments (
  id           uuid primary key default gen_random_uuid(),
  driver_id    uuid not null references public.drivers(id),
  vehicle_id   uuid not null references public.vehicles(id),
  assigned_by  uuid references public.profiles(id),
  started_at   timestamptz not null default now(),
  ended_at     timestamptz,
  ended_by     uuid references public.profiles(id),
  notes        text,
  check (ended_at is null or ended_at >= started_at)
);
create unique index uq_vehicle_assignment_driver_active
  on public.vehicle_assignments(driver_id) where ended_at is null;
create unique index uq_vehicle_assignment_vehicle_active
  on public.vehicle_assignments(vehicle_id) where ended_at is null;

-- -----------------------------------------------------------------------------
-- fare_rules — location-specific, admin-configured. amount NULL = custom quote.
-- -----------------------------------------------------------------------------
create table public.fare_rules (
  id                    uuid primary key default gen_random_uuid(),
  location_id           uuid not null references public.locations(id),
  fare_type             public.fare_type not null,
  name                  text not null,
  pickup_zone_id        uuid references public.service_zones(id),
  destination_zone_id   uuid references public.service_zones(id),
  vehicle_category      public.vehicle_category,         -- null = any category
  amount                numeric(12,2) check (amount is null or amount >= 0),
  unit                  text not null default 'trip' check (unit in ('trip', 'hour', 'day')),
  is_bidirectional      boolean not null default true,
  is_active             boolean not null default true,
  notes                 text,
  created_by            uuid references public.profiles(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check (fare_type <> 'zone_to_zone' or (pickup_zone_id is not null and destination_zone_id is not null)),
  check (fare_type <> 'custom_quote' or amount is null)
);
create trigger trg_fare_rules_updated before update on public.fare_rules
  for each row execute function public.tg_set_updated_at();
create index idx_fare_rules_location on public.fare_rules(location_id) where is_active;

-- -----------------------------------------------------------------------------
-- bookings
-- -----------------------------------------------------------------------------
create table public.bookings (
  id                      uuid primary key default gen_random_uuid(),
  reference               text not null unique,
  location_id             uuid not null references public.locations(id),
  customer_id             uuid references public.customers(id),
  customer_name           text not null,
  customer_phone          text,          -- null for anonymous walk-in passengers
  pickup_location         text not null check (length(pickup_location) between 2 and 300),
  pickup_landmark         text,
  pickup_zone_id          uuid references public.service_zones(id),
  pickup_lat              numeric(9,6) check (pickup_lat between -90 and 90),
  pickup_lng              numeric(9,6) check (pickup_lng between -180 and 180),
  destination             text not null check (length(destination) between 2 and 300),
  destination_zone_id     uuid references public.service_zones(id),
  passengers              int not null default 1 check (passengers between 1 and 60),
  booking_type            public.booking_type not null default 'ride_now',
  scheduled_at            timestamptz,
  vehicle_category        public.vehicle_category,
  instructions            text check (length(instructions) <= 1000),
  source                  public.booking_source not null,
  status                  public.booking_status not null default 'pending',
  fare_rule_id            uuid references public.fare_rules(id),
  estimated_fare          numeric(12,2) check (estimated_fare >= 0),
  confirmed_fare          numeric(12,2) check (confirmed_fare >= 0),
  fare_confirmed_by       uuid references public.profiles(id),
  fare_confirmed_at       timestamptz,
  driver_id               uuid references public.drivers(id),
  vehicle_id              uuid references public.vehicles(id),
  assigned_by             uuid references public.profiles(id),
  assigned_at             timestamptz,
  estimated_pickup_at     timestamptz,
  intended_payment_method public.payment_method,
  payment_status          public.payment_status not null default 'unpaid',
  amount_paid             numeric(12,2) not null default 0,
  tracking_token          text not null unique,
  client_request_id       uuid unique,      -- idempotency key from the client (prevents duplicate submits)
  created_by              uuid references public.profiles(id), -- null = public website
  cancel_reason           text,
  completed_at            timestamptz,
  cancelled_at            timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  check (booking_type <> 'scheduled' or scheduled_at is not null),
  check (status not in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
         or (driver_id is not null and vehicle_id is not null))
);
create trigger trg_bookings_updated before update on public.bookings
  for each row execute function public.tg_set_updated_at();
create index idx_bookings_location_created on public.bookings(location_id, created_at desc);
create index idx_bookings_status on public.bookings(status);
create index idx_bookings_driver on public.bookings(driver_id, created_at desc);
create index idx_bookings_vehicle on public.bookings(vehicle_id);
create index idx_bookings_customer on public.bookings(customer_id);
create index idx_bookings_phone on public.bookings(customer_phone);
create index idx_bookings_completed on public.bookings(completed_at) where status = 'trip_completed';

-- Double-assignment protection (enforced by the database, not just the UI):
-- a driver / vehicle can hold at most one live job at a time.
create unique index uq_bookings_driver_live on public.bookings(driver_id)
  where status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up');
create unique index uq_bookings_vehicle_live on public.bookings(vehicle_id)
  where status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up');

-- -----------------------------------------------------------------------------
-- booking_status_history — append-only lifecycle audit trail
-- -----------------------------------------------------------------------------
create table public.booking_status_history (
  id           uuid primary key default gen_random_uuid(),
  booking_id   uuid not null references public.bookings(id),
  event        text not null,       -- created, fare_confirmed, assigned, accepted, declined, status, cancelled, rescheduled, payment
  from_status  public.booking_status,
  to_status    public.booking_status,
  driver_id    uuid references public.drivers(id),  -- driver involved (for performance reports)
  changed_by   uuid references public.profiles(id), -- null = public customer
  actor_role   text not null,
  note         text,
  created_at   timestamptz not null default now()
);
create index idx_bsh_booking on public.booking_status_history(booking_id, created_at);
create index idx_bsh_driver_event on public.booking_status_history(driver_id, event, created_at);

-- -----------------------------------------------------------------------------
-- payments — manual payment records (cash, bank transfer, BSP Pay, EFTPOS, ...)
-- Future: gateway_provider / gateway_reference for BSP IPG etc.
-- -----------------------------------------------------------------------------
create table public.payments (
  id                 uuid primary key default gen_random_uuid(),
  booking_id         uuid not null references public.bookings(id),
  location_id        uuid not null references public.locations(id),
  driver_id          uuid references public.drivers(id),
  kind               public.payment_kind not null default 'payment',
  amount             numeric(12,2) not null check (amount > 0),
  method             public.payment_method not null,
  collection         public.payment_collection not null,
  status             public.payment_record_status not null,
  reference_number   text,
  proof_path         text,     -- Supabase Storage path for proof of payment
  notes              text,
  gateway_provider   text,     -- reserved for BSP IPG / BSP Pay integrations
  gateway_reference  text,
  recorded_by        uuid not null references public.profiles(id),
  recorded_at        timestamptz not null default now(),
  verified_by        uuid references public.profiles(id),
  verified_at        timestamptz,
  rejection_reason   text,
  cash_remitted_at   timestamptz,  -- driver handed this cash to the company
  cash_remitted_by   uuid references public.profiles(id),
  check (status <> 'verified' or verified_at is not null)
);
create index idx_payments_booking on public.payments(booking_id);
create index idx_payments_location_recorded on public.payments(location_id, recorded_at desc);
create index idx_payments_driver on public.payments(driver_id, recorded_at desc);
create index idx_payments_pending on public.payments(status) where status = 'pending_verification';

-- -----------------------------------------------------------------------------
-- revenue_allocations — management fee / owner share, snapshotted at completion.
-- Insert-only: later changes to a vehicle's percentage never alter history.
-- -----------------------------------------------------------------------------
create table public.revenue_allocations (
  id                       uuid primary key default gen_random_uuid(),
  booking_id               uuid not null unique references public.bookings(id),
  location_id              uuid not null references public.locations(id),
  vehicle_id               uuid not null references public.vehicles(id),
  owner_id                 uuid references public.vehicle_owners(id),
  driver_id                uuid references public.drivers(id),
  gross_amount             numeric(12,2) not null check (gross_amount >= 0),
  management_fee_percent   numeric(5,2) not null,
  management_fee_amount    numeric(12,2) not null,
  owner_amount             numeric(12,2) not null,
  allocated_at             timestamptz not null default now(),
  check (management_fee_amount + owner_amount = gross_amount)
);
create index idx_revalloc_vehicle on public.revenue_allocations(vehicle_id, allocated_at);
create index idx_revalloc_location on public.revenue_allocations(location_id, allocated_at);

-- -----------------------------------------------------------------------------
-- expenses — vehicle operating expenses (borne by the owner's share)
-- FleetCare subscriptions are recorded here against the vehicle AND reported
-- separately as Isiway subscription revenue — never as owner "savings".
-- -----------------------------------------------------------------------------
create table public.expenses (
  id             uuid primary key default gen_random_uuid(),
  vehicle_id     uuid not null references public.vehicles(id),
  location_id    uuid not null references public.locations(id),
  category       public.expense_category not null,
  amount         numeric(12,2) not null check (amount > 0),
  expense_date   date not null,
  description    text,
  receipt_path   text,
  recorded_by    uuid not null references public.profiles(id),
  is_void        boolean not null default false,
  void_reason    text,
  voided_by      uuid references public.profiles(id),
  voided_at      timestamptz,
  created_at     timestamptz not null default now()
);
create index idx_expenses_vehicle_date on public.expenses(vehicle_id, expense_date);

-- -----------------------------------------------------------------------------
-- notifications — in-app notifications (delivered via Supabase Realtime)
-- -----------------------------------------------------------------------------
create table public.notifications (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  type         text not null,
  title        text not null,
  body         text,
  booking_id   uuid references public.bookings(id),
  read_at      timestamptz,
  created_at   timestamptz not null default now()
);
create index idx_notifications_user on public.notifications(user_id, created_at desc);

-- -----------------------------------------------------------------------------
-- audit_logs — append-only administrative / financial audit trail
-- -----------------------------------------------------------------------------
create table public.audit_logs (
  id          bigint generated always as identity primary key,
  actor_id    uuid,
  action      text not null,           -- INSERT / UPDATE / DELETE / custom
  table_name  text not null,
  record_id   text,
  old_data    jsonb,
  new_data    jsonb,
  created_at  timestamptz not null default now()
);
create index idx_audit_table_record on public.audit_logs(table_name, record_id);
create index idx_audit_created on public.audit_logs(created_at desc);

-- -----------------------------------------------------------------------------
-- public_request_log — rate limiting for anonymous endpoints
-- -----------------------------------------------------------------------------
create table public.public_request_log (
  id          bigint generated always as identity primary key,
  action      text not null,
  ip          text,
  phone       text,
  created_at  timestamptz not null default now()
);
create index idx_prl_ip on public.public_request_log(action, ip, created_at);
create index idx_prl_phone on public.public_request_log(action, phone, created_at);
