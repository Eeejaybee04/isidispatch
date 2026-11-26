-- =============================================================================
-- IsiDispatch — Access helpers, audit triggers, immutability rules and RLS
--
-- Principle: the browser is never trusted. All tables have RLS enabled.
-- Reads are filtered by role + location. Writes to operational tables
-- (bookings, payments, allocations, history) are only possible through the
-- SECURITY DEFINER functions in the next migration, which validate everything.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Access helpers (SECURITY DEFINER so they can read profiles under RLS)
-- -----------------------------------------------------------------------------
create or replace function public.current_app_role()
returns public.app_role language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid() and is_active and role is not null
$$;

create or replace function public.is_super_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_app_role() = 'super_admin', false)
$$;

create or replace function public.is_staff()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_app_role() in ('super_admin', 'dispatcher'), false)
$$;

-- Super admins can access every location; dispatchers only assigned ones.
create or replace function public.has_location_access(p_location_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select case public.current_app_role()
    when 'super_admin' then true
    when 'dispatcher' then exists (
      select 1 from public.user_locations ul
      where ul.user_id = auth.uid() and ul.location_id = p_location_id)
    else false
  end
$$;

create or replace function public.current_driver_id()
returns uuid language sql stable security definer set search_path = public as $$
  select d.id from public.drivers d
  join public.profiles p on p.id = d.profile_id
  where d.profile_id = auth.uid() and d.is_active and p.is_active and p.role = 'driver'
$$;

-- Normalise PNG phone numbers to digits with country code 675.
--   "7123 4567" -> 67571234567, "+675 7123-4567" -> 67571234567, "325 1234" -> 6753251234
create or replace function public.normalize_phone(p text)
returns text language plpgsql immutable as $$
declare d text := regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g');
begin
  if d like '00%' then d := substr(d, 3); end if;
  if length(d) in (7, 8) then d := '675' || d; end if;
  if length(d) < 7 or length(d) > 15 then return null; end if;
  return d;
end $$;

-- Reads a numeric setting.
create or replace function public.setting_num(p_key text, p_default numeric)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((select (value #>> '{}')::numeric from public.settings where key = p_key), p_default)
$$;

-- -----------------------------------------------------------------------------
-- Auth: create a profile for every new auth user.
-- Role comes from app_metadata, which only the service role can set
-- (admin-users edge function). Self sign-ups get no role and no access.
-- -----------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_role public.app_role;
begin
  begin
    v_role := (new.raw_app_meta_data ->> 'role')::public.app_role;
  exception when others then
    v_role := null;
  end;
  insert into public.profiles (id, full_name, phone, role, is_active)
  values (new.id,
          coalesce(new.raw_user_meta_data ->> 'full_name', ''),
          new.raw_user_meta_data ->> 'phone',
          v_role,
          v_role is not null)
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- -----------------------------------------------------------------------------
-- Generic audit trigger
-- -----------------------------------------------------------------------------
create or replace function public.tg_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_id text;
begin
  if tg_op = 'DELETE' then
    v_id := to_jsonb(old) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, old_data)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(old));
    return old;
  elsif tg_op = 'UPDATE' then
    if to_jsonb(new) - 'updated_at' = to_jsonb(old) - 'updated_at' then return new; end if;
    v_id := to_jsonb(new) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, old_data, new_data)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(old), to_jsonb(new));
    return new;
  else
    v_id := to_jsonb(new) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, new_data)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(new));
    return new;
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array[
    'bookings','payments','revenue_allocations','expenses','fare_rules','vehicles',
    'drivers','vehicle_owners','vehicle_assignments','locations','service_zones',
    'settings','profiles','user_locations','customers'
  ] loop
    execute format('create trigger trg_audit_%1$s after insert or update or delete on public.%1$I
                    for each row execute function public.tg_audit()', t);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- Immutability guards (apply even to service-role / SQL editor access)
-- -----------------------------------------------------------------------------
create or replace function public.tg_block_change()
returns trigger language plpgsql as $$
begin
  raise exception '% on % is not permitted (append-only record)', tg_op, tg_table_name
    using errcode = 'P0001';
end $$;

create trigger trg_revalloc_immutable before update or delete on public.revenue_allocations
  for each row execute function public.tg_block_change();
create trigger trg_bsh_immutable before update or delete on public.booking_status_history
  for each row execute function public.tg_block_change();
create trigger trg_audit_immutable before update or delete on public.audit_logs
  for each row execute function public.tg_block_change();

-- Payments: never deleted; amount/method/booking never change after recording.
create or replace function public.tg_payments_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Payment records cannot be deleted' using errcode = 'P0001';
  end if;
  if new.amount <> old.amount or new.method <> old.method or new.booking_id <> old.booking_id
     or new.kind <> old.kind or new.collection <> old.collection
     or new.recorded_by <> old.recorded_by or new.recorded_at <> old.recorded_at then
    raise exception 'Recorded payment details cannot be modified' using errcode = 'P0001';
  end if;
  if old.status <> 'pending_verification' and new.status <> old.status then
    raise exception 'Payment verification has already been decided' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger trg_payments_guard before update or delete on public.payments
  for each row execute function public.tg_payments_guard();

-- Bookings: completed bookings / bookings with payments are never deleted,
-- and the fare of a completed trip is frozen.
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
  if old.status = 'cancelled' and new.status <> old.status then
    raise exception 'Cancelled bookings cannot be reopened' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger trg_bookings_guard before update or delete on public.bookings
  for each row execute function public.tg_bookings_guard();

-- Expenses: no deletes; only voiding.
create or replace function public.tg_expenses_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Expenses cannot be deleted; void them instead' using errcode = 'P0001';
  end if;
  if old.is_void then
    raise exception 'Voided expenses cannot be modified' using errcode = 'P0001';
  end if;
  if new.amount <> old.amount or new.vehicle_id <> old.vehicle_id or new.category <> old.category
     or new.expense_date <> old.expense_date then
    raise exception 'Expense details cannot be edited; void and re-enter' using errcode = 'P0001';
  end if;
  if new.is_void then
    new.voided_at := now();
    new.voided_by := auth.uid();
  end if;
  return new;
end $$;
create trigger trg_expenses_guard before update or delete on public.expenses
  for each row execute function public.tg_expenses_guard();

-- Expense location always follows its vehicle at time of recording.
create or replace function public.tg_expenses_defaults()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  select location_id into new.location_id from public.vehicles where id = new.vehicle_id;
  new.recorded_by := coalesce(auth.uid(), new.recorded_by);
  return new;
end $$;
create trigger trg_expenses_defaults before insert on public.expenses
  for each row execute function public.tg_expenses_defaults();

-- Profiles: only super admins (or service role / SQL) may change role/is_active.
create or replace function public.tg_profiles_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.role is distinct from old.role or new.is_active is distinct from old.is_active)
     and auth.uid() is not null and not public.is_super_admin() then
    raise exception 'Only a super administrator can change roles' using errcode = '42501';
  end if;
  if new.id = auth.uid() and new.role is distinct from old.role then
    raise exception 'You cannot change your own role' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger trg_profiles_guard before update on public.profiles
  for each row execute function public.tg_profiles_guard();

-- -----------------------------------------------------------------------------
-- Row Level Security
-- -----------------------------------------------------------------------------
alter table public.settings              enable row level security;
alter table public.locations             enable row level security;
alter table public.service_zones         enable row level security;
alter table public.profiles              enable row level security;
alter table public.user_locations        enable row level security;
alter table public.customers             enable row level security;
alter table public.vehicle_owners        enable row level security;
alter table public.vehicles              enable row level security;
alter table public.drivers               enable row level security;
alter table public.vehicle_assignments   enable row level security;
alter table public.fare_rules            enable row level security;
alter table public.bookings              enable row level security;
alter table public.booking_status_history enable row level security;
alter table public.payments              enable row level security;
alter table public.revenue_allocations   enable row level security;
alter table public.expenses              enable row level security;
alter table public.notifications         enable row level security;
alter table public.audit_logs            enable row level security;
alter table public.public_request_log    enable row level security;

-- Anonymous users get NO direct table access; the public site uses RPCs only.
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;

-- settings
create policy settings_read on public.settings for select to authenticated
  using (public.is_staff() or is_public);
create policy settings_write on public.settings for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- locations: all signed-in users see locations; only super admin edits
create policy locations_read on public.locations for select to authenticated using (true);
create policy locations_write on public.locations for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- service zones
create policy zones_read on public.service_zones for select to authenticated using (true);
create policy zones_write on public.service_zones for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- profiles: self, or super admin. Dispatchers read profiles of users in their locations.
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_super_admin());
create policy profiles_admin_update on public.profiles for update to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());
create policy profiles_self_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- user_locations
create policy ul_read on public.user_locations for select to authenticated
  using (user_id = auth.uid() or public.is_super_admin());
create policy ul_write on public.user_locations for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- customers: central database, staff only. No deletes.
create policy customers_read on public.customers for select to authenticated using (public.is_staff());
create policy customers_insert on public.customers for insert to authenticated with check (public.is_staff());
create policy customers_update on public.customers for update to authenticated
  using (public.is_staff()) with check (public.is_staff());

-- vehicle owners: super admin only (contains bank details)
create policy owners_all on public.vehicle_owners for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- vehicles
create policy vehicles_read on public.vehicles for select to authenticated
  using (public.has_location_access(location_id)
         or exists (select 1 from public.vehicle_assignments va
                    where va.vehicle_id = vehicles.id and va.ended_at is null
                      and va.driver_id = public.current_driver_id()));
create policy vehicles_insert on public.vehicles for insert to authenticated
  with check (public.is_super_admin());
create policy vehicles_update on public.vehicles for update to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- drivers
create policy drivers_read on public.drivers for select to authenticated
  using (public.has_location_access(location_id) or id = public.current_driver_id());
create policy drivers_insert on public.drivers for insert to authenticated
  with check (public.is_super_admin());
create policy drivers_update on public.drivers for update to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- vehicle assignments (changes go through assign_vehicle_to_driver())
create policy va_read on public.vehicle_assignments for select to authenticated
  using (driver_id = public.current_driver_id()
         or exists (select 1 from public.drivers d where d.id = driver_id
                    and public.has_location_access(d.location_id)));

-- fare rules: staff read their locations; super admin writes
create policy fares_read on public.fare_rules for select to authenticated
  using (public.has_location_access(location_id));
create policy fares_write on public.fare_rules for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- bookings: read only; all changes through RPC functions
create policy bookings_read on public.bookings for select to authenticated
  using (public.has_location_access(location_id) or driver_id = public.current_driver_id());

create policy bsh_read on public.booking_status_history for select to authenticated
  using (exists (select 1 from public.bookings b where b.id = booking_id
                 and (public.has_location_access(b.location_id) or b.driver_id = public.current_driver_id())));

-- payments: drivers see only their own; dispatchers their locations
create policy payments_read on public.payments for select to authenticated
  using (public.has_location_access(location_id) or driver_id = public.current_driver_id());

-- revenue allocations: super admin only
create policy revalloc_read on public.revenue_allocations for select to authenticated
  using (public.is_super_admin());

-- expenses: super admin records and voids
create policy expenses_read on public.expenses for select to authenticated using (public.is_super_admin());
create policy expenses_insert on public.expenses for insert to authenticated with check (public.is_super_admin());
create policy expenses_update on public.expenses for update to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- notifications: own only; may mark as read
create policy notifications_read on public.notifications for select to authenticated
  using (user_id = auth.uid());
create policy notifications_update on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- audit logs: super admin read only
create policy audit_read on public.audit_logs for select to authenticated using (public.is_super_admin());

-- public_request_log: no policies => no access except SECURITY DEFINER functions.

-- Column-level hardening: authenticated users may only update notification read_at
revoke update on public.notifications from authenticated;
grant update (read_at) on public.notifications to authenticated;
-- users may only update their own name/phone (role/is_active also guarded by trigger)
revoke update on public.profiles from authenticated;
grant update (full_name, phone, role, is_active) on public.profiles to authenticated;
-- bookings/payments/allocations/history/audit: no direct writes from clients at all
revoke insert, update, delete on public.bookings, public.payments, public.revenue_allocations,
  public.booking_status_history, public.audit_logs, public.public_request_log,
  public.vehicle_assignments, public.notifications from authenticated;
grant update (read_at) on public.notifications to authenticated;
revoke delete on public.customers, public.vehicles, public.drivers, public.expenses,
  public.vehicle_owners, public.profiles from authenticated;
