-- =============================================================================
-- Zotkat Mobility — Phase 2 (2/4): tenant isolation core
--
--   * tenants: operating model (self_service / managed / hybrid), own booking
--     reference prefix (unique: "IF" belongs only to IsiFleets)
--   * memberships become the source of truth for access. profiles.role is kept
--     as a mirror of the role in the user's active operator (the app reads it)
--   * current_tenant_id(): the operator a signed-in user is working in, from
--     their active membership (MFA required for platform-granted access and,
--     when the operator asks for it, for operator admins)
--   * every helper used by RLS and functions (is_super_admin, is_staff,
--     has_location_access, current_driver_id) is limited to that operator
--   * a RESTRICTIVE policy on every operator-owned table: rows of another
--     operator are invisible and unwritable, whatever other policies say
--   * the tenant guard trigger now also refuses any write (insert, update,
--     delete — including from SECURITY DEFINER functions) by a signed-in user
--     to another operator's records
--   * settings split: catalogue + platform values in settings, operator values
--     in tenant_settings (IsiFleets' current values copied unchanged)
--   * business uniqueness per operator (phone, registration, codes)
--   * Zotkat platform roles and time-limited, audited operator-approved access
-- Rollback: supabase/rollback/20261220000022_25_phase2_down.sql
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Tenants: operating model and booking reference prefix
-- -----------------------------------------------------------------------------
do $$ begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'tenants' and column_name = 'service_type') then
    alter table public.tenants rename column service_type to operating_model;
  end if;
end $$;
alter table public.tenants drop constraint if exists tenants_service_type_check;
alter table public.tenants drop constraint if exists tenants_operating_model_check;
alter table public.tenants add constraint tenants_operating_model_check
  check (operating_model in ('self_service', 'managed', 'hybrid'));

alter table public.tenants add column if not exists booking_prefix text;
-- Keep each operator's existing prefix (taken from its own references); the
-- first operator's references have always started with "IF".
update public.tenants t set booking_prefix = coalesce(
    (select split_part(b.reference, '-', 1) from public.bookings b where b.tenant_id = t.id order by b.created_at limit 1),
    case when t.is_default then 'IF' end,
    upper(left(regexp_replace(t.slug, '[^a-z]', '', 'g'), 4)))
 where booking_prefix is null;
alter table public.tenants drop constraint if exists tenants_booking_prefix_check;
alter table public.tenants add constraint tenants_booking_prefix_check check (booking_prefix ~ '^[A-Z][A-Z0-9]{1,5}$');
alter table public.tenants alter column booking_prefix set not null;
create unique index if not exists uq_tenants_booking_prefix on public.tenants(booking_prefix);

-- -----------------------------------------------------------------------------
-- 2. Memberships, active operator, platform staff, operator-approved access
-- -----------------------------------------------------------------------------
alter table public.profiles add column if not exists active_tenant_id uuid references public.tenants(id);

alter table public.platform_staff drop constraint if exists platform_staff_role_check;
alter table public.platform_staff add constraint platform_staff_role_check
  check (role in ('platform_owner', 'platform_admin', 'platform_support', 'platform_finance', 'platform_service_agent'));
alter table public.platform_staff add column if not exists is_active boolean not null default true;
alter table public.platform_staff add column if not exists created_by uuid references public.profiles(id);
alter table public.platform_staff add column if not exists updated_at timestamptz not null default now();
drop trigger if exists trg_platform_staff_updated on public.platform_staff;
create trigger trg_platform_staff_updated before update on public.platform_staff for each row execute function public.tg_set_updated_at();

-- An operator owner/admin lets a named Zotkat staff member work inside their
-- operator, with one operator role, for a limited time, for a stated reason.
create table if not exists public.tenant_access_grants (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references public.tenants(id),
  user_id      uuid not null references public.profiles(id),
  role         public.tenant_role not null check (role not in ('operator_owner', 'customer', 'driver', 'vehicle_owner')),
  reason       text not null check (length(trim(reason)) between 5 and 500),
  starts_at    timestamptz not null default now(),
  expires_at   timestamptz not null,
  granted_by   uuid not null references public.profiles(id),
  revoked_at   timestamptz,
  revoked_by   uuid references public.profiles(id),
  created_at   timestamptz not null default now(),
  check (expires_at > starts_at)
);
create index if not exists idx_tenant_access_grants_tenant on public.tenant_access_grants(tenant_id);
create index if not exists idx_tenant_access_grants_user on public.tenant_access_grants(user_id);

alter table public.tenant_memberships add column if not exists expires_at timestamptz;
alter table public.tenant_memberships add column if not exists grant_id uuid references public.tenant_access_grants(id);
alter table public.tenant_memberships add column if not exists created_by uuid references public.profiles(id);

-- -----------------------------------------------------------------------------
-- 3. Settings: catalogue/platform values (settings) + operator values (tenant_settings)
-- -----------------------------------------------------------------------------
alter table public.settings add column if not exists scope text not null default 'tenant';
alter table public.settings drop constraint if exists settings_scope_check;
alter table public.settings add constraint settings_scope_check check (scope in ('tenant', 'platform'));
update public.settings set scope = 'platform'
 where key in ('google_routes_daily_limit', 'route_cache_hours', 'quote_ip_limit_per_10min',
               'public_booking_ip_limit_per_15min', 'driver_application_ip_limit_per_day');

-- New catalogue entries (no operator-specific values are hardcoded here)
insert into public.settings(key, value, description, is_public, scope) values
  ('timezone', to_jsonb((select j.timezone from public.jurisdictions j join public.tenants t on t.jurisdiction_code = j.code where t.is_default)),
     'Operator time zone (IANA name, e.g. Pacific/Port_Moresby)', true, 'tenant'),
  ('brand_logo_url', 'null', 'Logo shown on the operator''s site and apps (Phase 3 applies it)', true, 'tenant'),
  ('brand_primary_color', 'null', 'Main brand colour, e.g. #065f46 (Phase 3 applies it)', true, 'tenant'),
  ('brand_secondary_color', 'null', 'Accent brand colour (Phase 3 applies it)', true, 'tenant'),
  ('company_email', 'null', 'Contact email shown to customers', true, 'tenant'),
  ('driver_compensation_rules', 'null', 'How drivers are paid (JSON; used by the driver earnings module when built)', false, 'tenant'),
  ('notification_templates', 'null', 'Customer/driver message wording overrides (JSON; Phase 3 applies it)', false, 'tenant'),
  ('business_rules', 'null', 'Other operator rules (JSON)', false, 'tenant'),
  ('require_mfa_for_admins', '0', '1 = operator owners and admins must sign in with a second factor (authenticator app)', false, 'tenant'),
  ('platform_access_max_hours', '72', 'Longest time this operator can let Zotkat staff work inside its account in one approval', false, 'tenant'),
  ('platform_timezone', to_jsonb((select j.timezone from public.jurisdictions j join public.tenants t on t.jurisdiction_code = j.code where t.is_default)),
     'Zotkat platform day boundary for usage counters', false, 'platform'),
  ('public_fallback_tenant', to_jsonb((select slug from public.tenants where is_default)),
     'Operator served when a website address is not registered to any operator (keeps the current app address working)', false, 'platform'),
  ('tenant_onboarding_enabled', '0', '1 = platform admins may create new operators. Keep 0 in production until isolation tests pass and onboarding is approved.', false, 'platform')
on conflict (key) do nothing;

create table if not exists public.tenant_settings (
  tenant_id   uuid not null references public.tenants(id),
  key         text not null references public.settings(key),
  value       jsonb not null,
  updated_by  uuid references public.profiles(id),
  updated_at  timestamptz not null default now(),
  primary key (tenant_id, key)
);
-- Existing operators keep exactly their current values
insert into public.tenant_settings(tenant_id, key, value, updated_by, updated_at)
select t.id, s.key, s.value, s.updated_by, s.updated_at
from public.tenants t cross join public.settings s
where s.scope = 'tenant'
on conflict (tenant_id, key) do nothing;
-- Operator-identifying defaults are cleared from the platform catalogue so a new
-- operator never inherits IsiFleets' name, contacts or bank details.
update public.settings set value = 'null'
 where scope = 'tenant'
   and key in ('company_name', 'company_tagline', 'company_whatsapp', 'company_phone', 'payment_bank_name',
               'payment_account_name', 'payment_account_number', 'payment_bsb', 'payment_kina_qr_url');

-- -----------------------------------------------------------------------------
-- 4. Audit: who acted at which level
-- -----------------------------------------------------------------------------
alter table public.audit_logs add column if not exists actor_level text;
alter table public.audit_logs drop constraint if exists audit_logs_actor_level_check;
alter table public.audit_logs add constraint audit_logs_actor_level_check
  check (actor_level is null or actor_level in ('system', 'public', 'operator', 'platform', 'platform_grant'));

-- -----------------------------------------------------------------------------
-- 5. Business uniqueness per operator (login identities stay globally unique)
-- -----------------------------------------------------------------------------
alter table public.customers drop constraint if exists customers_phone_key;
alter table public.customers drop constraint if exists customers_tenant_phone_key;
alter table public.customers add constraint customers_tenant_phone_key unique (tenant_id, phone);
alter table public.vehicles drop constraint if exists vehicles_registration_number_key;
alter table public.vehicles drop constraint if exists vehicles_tenant_registration_key;
alter table public.vehicles add constraint vehicles_tenant_registration_key unique (tenant_id, registration_number);
alter table public.locations drop constraint if exists locations_code_key;
alter table public.locations drop constraint if exists locations_tenant_code_key;
alter table public.locations add constraint locations_tenant_code_key unique (tenant_id, code);
alter table public.service_classes drop constraint if exists service_classes_code_key;
alter table public.service_classes drop constraint if exists service_classes_tenant_code_key;
alter table public.service_classes add constraint service_classes_tenant_code_key unique (tenant_id, code);

-- -----------------------------------------------------------------------------
-- 6. Request context
-- -----------------------------------------------------------------------------
create or replace function public._jwt_claims()
returns jsonb language plpgsql stable as $$
begin
  return coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
exception when others then
  return '{}'::jsonb;
end $$;

create or replace function public._jwt_role()
returns text language sql stable as $$
  select coalesce(public._jwt_claims() ->> 'role', nullif(current_setting('request.jwt.claim.role', true), ''))
$$;

-- Authenticator assurance level: aal2 = signed in with a second factor
create or replace function public.current_aal()
returns text language sql stable as $$
  select coalesce(public._jwt_claims() ->> 'aal', 'aal1')
$$;

-- Compatibility role (profiles.role / auth app_metadata) -> operator role
create or replace function public._tenant_role_for(p_role public.app_role)
returns public.tenant_role language sql immutable as $$
  select case p_role when 'super_admin' then 'operator_admin' when 'dispatcher' then 'dispatcher'
                     when 'driver' then 'driver' when 'vehicle_owner' then 'vehicle_owner'
                     when 'finance_officer' then 'finance_officer' when 'fleet_manager' then 'fleet_manager'
                     when 'customer' then 'customer' end::public.tenant_role
$$;

create or replace function public._tenant_role_to_app(p public.tenant_role)
returns public.app_role language sql immutable as $$
  select case p when 'operator_owner' then 'super_admin' when 'operator_admin' then 'super_admin'
                when 'dispatcher' then 'dispatcher' when 'driver' then 'driver' when 'vehicle_owner' then 'vehicle_owner'
                when 'finance_officer' then 'finance_officer' when 'fleet_manager' then 'fleet_manager'
                when 'customer' then 'customer' end::public.app_role
$$;

-- The membership a signed-in user is working under right now
create or replace function public._my_membership()
returns table(tenant_id uuid, role public.tenant_role, grant_id uuid)
language sql stable security definer set search_path = public as $$
  select m.tenant_id, m.role, m.grant_id
  from public.tenant_memberships m
  join public.tenants t on t.id = m.tenant_id
  left join public.profiles p on p.id = m.user_id
  where m.user_id = auth.uid() and m.is_active
    and t.status in ('active', 'onboarding')
    and (m.expires_at is null or m.expires_at > now())
    -- Zotkat staff working inside an operator must have used MFA
    and (m.grant_id is null or public.current_aal() = 'aal2')
    -- operators can require MFA for their owners/admins
    and (m.role not in ('operator_owner', 'operator_admin') or public.current_aal() = 'aal2'
         or coalesce((select (s.value #>> '{}')::numeric from public.tenant_settings s
                      where s.tenant_id = m.tenant_id and s.key = 'require_mfa_for_admins'), 0) = 0)
  order by (m.tenant_id = p.active_tenant_id) desc nulls last, (m.grant_id is null) desc, m.created_at
  limit 1
$$;

-- A request made by a signed-in user through the API (not server code,
-- migrations or the service role)
create or replace function public._is_end_user()
returns boolean language sql stable as $$
  select auth.uid() is not null and coalesce(current_setting('role', true), 'none') in ('authenticated', 'anon')
$$;

create or replace function public.current_tenant_id()
returns uuid language sql stable security definer set search_path = public as $$
  select tenant_id from public._my_membership()
$$;

create or replace function public.current_tenant_role()
returns public.tenant_role language sql stable security definer set search_path = public as $$
  select role from public._my_membership()
$$;

-- Compatibility role used by existing policies and functions — now per operator
create or replace function public.current_app_role()
returns public.app_role language sql stable security definer set search_path = public as $$
  select public._tenant_role_to_app(role) from public._my_membership()
$$;

-- Working under a time-limited Zotkat support grant (not a normal member)
create or replace function public._via_grant()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select grant_id is not null from public._my_membership()), false)
$$;

create or replace function public.is_super_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_tenant_role() in ('operator_owner', 'operator_admin'), false)
$$;

create or replace function public.is_operator_owner()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_tenant_role() = 'operator_owner', false)
$$;

create or replace function public.is_staff()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_tenant_role() in ('operator_owner', 'operator_admin', 'dispatcher'), false)
$$;

-- Finance officers: payments, refunds, reconciliation, reports (all locations of the operator)
create or replace function public.can_finance()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_tenant_role() in ('operator_owner', 'operator_admin', 'finance_officer'), false)
$$;

-- Fleet managers: vehicles, drivers, documents, assignments, fuel (all locations of the operator)
create or replace function public.can_fleet()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_tenant_role() in ('operator_owner', 'operator_admin', 'fleet_manager'), false)
$$;

create or replace function public._tenant_loc(p_location uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.locations l where l.id = p_location and l.tenant_id = public.current_tenant_id())
$$;

-- Booking/dispatch access to a location: admins (all of their operator's
-- locations) and dispatchers (assigned locations of their operator)
create or replace function public.has_location_access(p_location_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public._tenant_loc(p_location_id) and case public.current_tenant_role()
    when 'operator_owner' then true
    when 'operator_admin' then true
    -- a dispatcher grant to Zotkat staff covers the operator's locations
    when 'dispatcher' then public._via_grant() or exists (select 1 from public.user_locations ul
                                   where ul.user_id = auth.uid() and ul.location_id = p_location_id)
    else false end
$$;

create or replace function public.current_driver_id()
returns uuid language sql stable security definer set search_path = public as $$
  select d.id from public.drivers d
  where d.profile_id = auth.uid() and d.is_active
    and d.tenant_id = public.current_tenant_id()
    and public.current_tenant_role() = 'driver'
$$;

-- Vehicle owner record of the signed-in user, in their current operator
create or replace function public.current_owner_id()
returns uuid language sql stable security definer set search_path = public as $$
  select o.id from public.vehicle_owners o
  where o.profile_id = auth.uid() and o.tenant_id = public.current_tenant_id()
    and public.current_tenant_role() = 'vehicle_owner'
  limit 1
$$;

-- Zotkat platform staff (MFA required for every platform privilege)
create or replace function public.is_platform_staff(p_roles text[] default null)
returns boolean language sql stable security definer set search_path = public as $$
  select public.current_aal() = 'aal2' and exists (
    select 1 from public.platform_staff s
    where s.user_id = auth.uid() and s.is_active and (p_roles is null or s.role = any(p_roles)))
$$;

-- Public (not signed in) requests: which operator does this website belong to?
-- Only verified hostnames count. Unregistered hosts get the platform fallback
-- operator (keeps the current app address working). Server code (service role)
-- passes the browser's origin in app.client_origin.
create or replace function public._request_host()
returns text language plpgsql stable as $$
declare h jsonb; v text;
begin
  v := nullif(current_setting('app.client_origin', true), '');
  if v is null then
    begin
      h := coalesce(nullif(current_setting('request.headers', true), '')::jsonb, '{}'::jsonb);
    exception when others then h := '{}'::jsonb;
    end;
    v := coalesce(nullif(h ->> 'origin', ''), nullif(h ->> 'referer', ''));
  end if;
  return lower(substring(v from '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/:?#]+)'));
end $$;

create or replace function public.request_tenant_id()
returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(
    (select d.tenant_id from public.tenant_domains d join public.tenants t on t.id = d.tenant_id
      where d.hostname = public._request_host() and d.verified_at is not null and t.status = 'active'),
    (select t.id from public.tenants t
      where t.slug = (select value #>> '{}' from public.settings where key = 'public_fallback_tenant') and t.status = 'active'))
$$;

-- Refuse public actions on an operator that this website does not serve
create or replace function public._assert_public_tenant(p_tenant uuid)
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if p_tenant is null then perform public._err('Not found'); end if;
  -- trusted server code that did not pass a browser origin (cron, webhooks)
  if public._jwt_role() = 'service_role' and nullif(current_setting('app.client_origin', true), '') is null then return; end if;
  -- staff of the same operator using its public pages
  if public.current_tenant_id() = p_tenant then return; end if;
  if public.request_tenant_id() is distinct from p_tenant then
    perform public._err('This service belongs to another operator. Please use that operator''s own website or app.');
  end if;
end $$;

-- The operator a piece of work belongs to: explicit context (set by functions
-- once they know the record), else the signed-in user's operator, else the
-- operator of the public website.
create or replace function public._ctx_tenant()
returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(nullif(current_setting('app.tenant_id', true), '')::uuid,
                  public.current_tenant_id(), public.request_tenant_id())
$$;

create or replace function public._set_ctx(p_tenant uuid)
returns void language sql volatile as $$
  select set_config('app.tenant_id', coalesce(p_tenant::text, ''), true)
$$;

-- -----------------------------------------------------------------------------
-- 7. Settings readers (operator value → platform default)
-- -----------------------------------------------------------------------------
create or replace function public._setting_value(p_key text)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when s.scope = 'tenant'
              then coalesce((select ts.value from public.tenant_settings ts
                              where ts.tenant_id = public._ctx_tenant() and ts.key = s.key), s.value)
              else s.value end
  from public.settings s where s.key = p_key
$$;

create or replace function public._setting_text(p_key text, p_default text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(public._setting_value(p_key) #>> '{}', p_default)
$$;

create or replace function public.setting_num(p_key text, p_default numeric)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((public._setting_value(p_key) #>> '{}')::numeric, p_default)
$$;

-- Operator display name for messages
create or replace function public._brand_name()
returns text language sql stable security definer set search_path = public as $$
  select coalesce(public._setting_text('company_name', null),
                  (select name from public.tenants where id = public._ctx_tenant()), 'the operator')
$$;

-- Operator time zone (was fixed to Pacific/Port_Moresby)
create or replace function public.app_tz()
returns text language sql stable security definer set search_path = public as $$
  select coalesce(public._setting_text('timezone', null),
                  (select j.timezone from public.tenants t join public.jurisdictions j on j.code = t.jurisdiction_code
                    where t.id = public._ctx_tenant()),
                  (select value #>> '{}' from public.settings where key = 'platform_timezone'),
                  'UTC')
$$;

-- Platform day (Google usage counters are platform-wide)
create or replace function public._png_today()
returns date language sql stable security definer set search_path = public as $$
  select (now() at time zone coalesce((select value #>> '{}' from public.settings where key = 'platform_timezone'), 'UTC'))::date
$$;

create or replace function public._currency()
returns text language sql stable security definer set search_path = public as $$
  select coalesce(public._setting_text('currency', null),
                  (select j.currency_code from public.tenants t join public.jurisdictions j on j.code = t.jurisdiction_code
                    where t.id = public._ctx_tenant()))
$$;

-- -----------------------------------------------------------------------------
-- 8. Tenant guard: fill, keep links inside one operator, and refuse writes by a
--    signed-in user to another operator's records (also inside functions)
-- -----------------------------------------------------------------------------
create or replace function public.tg_set_tenant()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  j jsonb; v uuid; p uuid; r record;
  v_actor uuid := case when public._is_end_user() then public.current_tenant_id() end;
begin
  if tg_op = 'DELETE' then
    if v_actor is not null and old.tenant_id is not null and old.tenant_id <> v_actor then
      raise exception 'This record belongs to another operator' using errcode = '42501';
    end if;
    return old;
  end if;

  j := to_jsonb(new);
  v := (j ->> 'tenant_id')::uuid;
  if tg_op = 'UPDATE' then
    if old.tenant_id is not null and new.tenant_id is distinct from old.tenant_id then
      raise exception 'Records cannot be moved to another operator' using errcode = 'P0001';
    end if;
    if v_actor is not null and old.tenant_id is not null and old.tenant_id <> v_actor then
      raise exception 'This record belongs to another operator' using errcode = '42501';
    end if;
  end if;

  if tg_table_name = 'audit_logs' then
    -- the audited row carries its own tenant; platform events stay null
    new.tenant_id := coalesce(v, (j -> 'new_data' ->> 'tenant_id')::uuid, (j -> 'old_data' ->> 'tenant_id')::uuid);
    return new;
  end if;

  for r in select * from public._tenant_parents() loop
    if j ? r.col and j ->> r.col is not null then
      execute format('select tenant_id from public.%I where id = $1', r.parent) into p using (j ->> r.col)::uuid;
      if p is not null then
        if v is null then v := p;
        elsif v <> p then
          raise exception 'This record links to another operator''s % — not allowed', replace(r.parent, '_', ' ') using errcode = 'P0001';
        end if;
      end if;
    end if;
  end loop;

  v := coalesce(v, public._ctx_tenant());
  if v is null then raise exception 'The operator for this record could not be determined' using errcode = 'P0001'; end if;
  if v_actor is not null and v <> v_actor then
    raise exception 'This record belongs to another operator' using errcode = '42501';
  end if;
  new.tenant_id := v;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array public._tenant_tables() loop
    execute format('drop trigger if exists trg_00_tenant on public.%I', t);
    execute format('create trigger trg_00_tenant before insert or update or delete on public.%I for each row execute function public.tg_set_tenant()', t);
  end loop;
end $$;

-- Audit entries record the actor's level
create or replace function public.tg_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_id text; v_level text;
begin
  v_level := case
    when auth.uid() is null then case when public._jwt_role() = 'service_role' or public._jwt_role() is null then 'system' else 'public' end
    when exists (select 1 from public._my_membership() m where m.grant_id is not null) then 'platform_grant'
    when public.current_tenant_id() is not null then 'operator'
    when exists (select 1 from public.platform_staff s where s.user_id = auth.uid()) then 'platform'
    else 'public' end;
  if tg_op = 'DELETE' then
    v_id := to_jsonb(old) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, old_data, actor_level)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(old), v_level);
    return old;
  elsif tg_op = 'UPDATE' then
    if to_jsonb(new) - 'updated_at' = to_jsonb(old) - 'updated_at' then return new; end if;
    v_id := to_jsonb(new) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, old_data, new_data, actor_level)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(old), to_jsonb(new), v_level);
    return new;
  else
    v_id := to_jsonb(new) ->> 'id';
    insert into public.audit_logs(actor_id, action, table_name, record_id, new_data, actor_level)
    values (auth.uid(), tg_op, tg_table_name, v_id, to_jsonb(new), v_level);
    return new;
  end if;
end $$;

-- Privileged platform tables are audited too
drop trigger if exists trg_audit_platform_staff on public.platform_staff;
create trigger trg_audit_platform_staff after insert or update or delete on public.platform_staff
  for each row execute function public.tg_audit();
drop trigger if exists trg_audit_tenant_memberships on public.tenant_memberships;
create trigger trg_audit_tenant_memberships after insert or update or delete on public.tenant_memberships
  for each row execute function public.tg_audit();
drop trigger if exists trg_audit_tenant_access_grants on public.tenant_access_grants;
create trigger trg_audit_tenant_access_grants after insert or update or delete on public.tenant_access_grants
  for each row execute function public.tg_audit();
drop trigger if exists trg_audit_tenants on public.tenants;
create trigger trg_audit_tenants after insert or update or delete on public.tenants
  for each row execute function public.tg_audit();
drop trigger if exists trg_audit_tenant_domains on public.tenant_domains;
create trigger trg_audit_tenant_domains after insert or update or delete on public.tenant_domains
  for each row execute function public.tg_audit();
drop trigger if exists trg_audit_tenant_settings on public.tenant_settings;
create trigger trg_audit_tenant_settings after insert or update or delete on public.tenant_settings
  for each row execute function public.tg_audit();

-- -----------------------------------------------------------------------------
-- 9. Roles: memberships are the source of truth; profiles.role mirrors the
--    role in the user's active operator for the existing app screens
-- -----------------------------------------------------------------------------
create or replace function public._sync_profile_role(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_role public.tenant_role; v_tenant uuid;
begin
  select m.role, m.tenant_id into v_role, v_tenant
  from public.tenant_memberships m
  join public.tenants t on t.id = m.tenant_id
  left join public.profiles p on p.id = m.user_id
  where m.user_id = p_user and m.is_active and t.status in ('active', 'onboarding')
    and (m.expires_at is null or m.expires_at > now())
  order by (m.tenant_id = p.active_tenant_id) desc nulls last, (m.grant_id is null) desc, m.created_at
  limit 1;
  perform set_config('app.syncing', '1', true);
  update public.profiles set role = public._tenant_role_to_app(v_role), is_active = v_role is not null
   where id = p_user and (role is distinct from public._tenant_role_to_app(v_role) or is_active is distinct from (v_role is not null));
  perform set_config('app.syncing', '', true);
end $$;

create or replace function public.tg_memberships_mirror()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('app.syncing', true), '') = '1' then return null; end if;
  perform public._sync_profile_role(coalesce(new.user_id, old.user_id));
  return null;
end $$;
drop trigger if exists trg_memberships_mirror on public.tenant_memberships;
create trigger trg_memberships_mirror after insert or update or delete on public.tenant_memberships
  for each row execute function public.tg_memberships_mirror();

-- Server-side compatibility path (service role / migrations only): a role set
-- directly on profiles, or through auth app_metadata, becomes a membership in
-- app_metadata.tenant_id, else the user's existing operator, else the default
-- operator. Signed-in users cannot use this path (column grant revoked below);
-- they use set_member_role(). Removed in Phase 3 once all server code is updated.
create or replace function public.tg_profiles_membership()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_tenant uuid;
begin
  if coalesce(current_setting('app.syncing', true), '') = '1' then return null; end if;
  if public._is_end_user() then return null; end if;
  begin
    select (raw_app_meta_data ->> 'tenant_id')::uuid into v_tenant from auth.users where id = new.id;
  exception when others then v_tenant := null;
  end;
  v_tenant := coalesce(v_tenant, new.active_tenant_id,
                       (select tenant_id from public.tenant_memberships where user_id = new.id order by created_at limit 1),
                       public._default_tenant_id());
  perform set_config('app.syncing', '1', true);
  if new.role is null then
    update public.tenant_memberships set is_active = false where user_id = new.id and tenant_id = v_tenant and grant_id is null;
  else
    insert into public.tenant_memberships(tenant_id, user_id, role, is_active)
    values (v_tenant, new.id, public._tenant_role_for(new.role), new.is_active)
    on conflict (tenant_id, user_id) do update set role = excluded.role, is_active = excluded.is_active;
  end if;
  perform set_config('app.syncing', '', true);
  return null;
end $$;

-- auth app_metadata changes (e.g. a new sign-in provider) must never bring
-- back a role that an operator removed: once a user has any membership,
-- memberships decide.
create or replace function public.handle_user_role_update()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_role public.app_role;
begin
  if exists (select 1 from public.tenant_memberships where user_id = new.id) then return new; end if;
  begin
    v_role := (new.raw_app_meta_data ->> 'role')::public.app_role;
  exception when others then
    return new;
  end;
  if v_role is null then return new; end if;
  insert into public.profiles (id, full_name, phone, role, is_active)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'full_name', ''), new.raw_user_meta_data ->> 'phone', v_role, true)
  on conflict (id) do update set role = excluded.role, is_active = true
    where public.profiles.role is null;
  return new;
end $$;

create or replace function public.tg_profiles_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('app.syncing', true), '') = '1' then return new; end if;
  if public._is_end_user() and (new.role is distinct from old.role or new.is_active is distinct from old.is_active) then
    raise exception 'Roles are changed through staff management (set_member_role)' using errcode = '42501';
  end if;
  if public._is_end_user() and new.active_tenant_id is distinct from old.active_tenant_id then
    raise exception 'Use set_active_tenant() to switch operator' using errcode = '42501';
  end if;
  return new;
end $$;

revoke update on public.profiles from authenticated;
grant update (full_name, phone) on public.profiles to authenticated;

-- -----------------------------------------------------------------------------
-- 10. Row Level Security
-- -----------------------------------------------------------------------------
-- 10a. One restrictive policy per operator-owned table: whatever else a policy
--      allows, only rows of the user's current operator are visible/writable.
do $$
declare t text;
begin
  foreach t in array public._tenant_tables() loop
    execute format('drop policy if exists tenant_isolation on public.%I', t);
    if t = 'audit_logs' then
      execute $p$create policy tenant_isolation on public.audit_logs as restrictive for all to authenticated
        using (tenant_id = (select public.current_tenant_id())
               or (tenant_id is null and public.is_platform_staff(array['platform_owner', 'platform_admin'])))$p$;
    else
      execute format($p$create policy tenant_isolation on public.%I as restrictive for all to authenticated
        using (tenant_id = (select public.current_tenant_id()))
        with check (tenant_id = (select public.current_tenant_id()))$p$, t);
    end if;
  end loop;
end $$;

-- 10b. Role policies (least privilege inside an operator)
drop policy if exists bookings_read on public.bookings;
create policy bookings_read on public.bookings for select to authenticated
  using (public.has_location_access(location_id) or driver_id = public.current_driver_id() or public.can_finance());

drop policy if exists bsh_read on public.booking_status_history;
create policy bsh_read on public.booking_status_history for select to authenticated
  using (exists (select 1 from public.bookings b where b.id = booking_status_history.booking_id
                 and (public.has_location_access(b.location_id) or b.driver_id = public.current_driver_id() or public.can_finance())));

drop policy if exists payments_read on public.payments;
create policy payments_read on public.payments for select to authenticated
  using (public.has_location_access(location_id) or driver_id = public.current_driver_id() or public.can_finance());

drop policy if exists payment_intents_staff_read on public.payment_intents;
create policy payment_intents_staff_read on public.payment_intents for select to authenticated
  using (public.can_finance() or exists (select 1 from public.bookings b
                                          where b.id = payment_intents.booking_id and public.has_location_access(b.location_id)));

drop policy if exists payment_webhook_events_admin_read on public.payment_webhook_events;
create policy payment_webhook_events_admin_read on public.payment_webhook_events for select to authenticated
  using (public.can_finance());

drop policy if exists revalloc_read on public.revenue_allocations;
create policy revalloc_read on public.revenue_allocations for select to authenticated using (public.can_finance());

drop policy if exists expenses_read on public.expenses;
drop policy if exists expenses_insert on public.expenses;
drop policy if exists expenses_update on public.expenses;
create policy expenses_read on public.expenses for select to authenticated using (public.can_finance());
create policy expenses_insert on public.expenses for insert to authenticated with check (public.can_finance());
create policy expenses_update on public.expenses for update to authenticated using (public.can_finance()) with check (public.can_finance());

drop policy if exists customers_read on public.customers;
-- Zotkat staff under a support grant do not get the customer list unless the
-- operator granted admin access
create policy customers_read on public.customers for select to authenticated
  using ((public.is_staff() or public.can_finance()) and (not public._via_grant() or public.is_super_admin()));

drop policy if exists drivers_read on public.drivers;
drop policy if exists drivers_insert on public.drivers;
drop policy if exists drivers_update on public.drivers;
create policy drivers_read on public.drivers for select to authenticated
  using (public.has_location_access(location_id) or id = public.current_driver_id() or public.can_fleet() or public.can_finance());
create policy drivers_insert on public.drivers for insert to authenticated with check (public.can_fleet());
create policy drivers_update on public.drivers for update to authenticated using (public.can_fleet()) with check (public.can_fleet());

drop policy if exists vehicles_read on public.vehicles;
drop policy if exists vehicles_insert on public.vehicles;
drop policy if exists vehicles_update on public.vehicles;
create policy vehicles_read on public.vehicles for select to authenticated
  using (public.has_location_access(location_id) or public.can_fleet() or public.can_finance()
         or (owner_id is not null and owner_id = public.current_owner_id())
         or exists (select 1 from public.vehicle_assignments va where va.vehicle_id = vehicles.id and va.ended_at is null
                    and va.driver_id = public.current_driver_id()));
create policy vehicles_insert on public.vehicles for insert to authenticated with check (public.can_fleet());
create policy vehicles_update on public.vehicles for update to authenticated using (public.can_fleet()) with check (public.can_fleet());

drop policy if exists va_read on public.vehicle_assignments;
create policy va_read on public.vehicle_assignments for select to authenticated
  using (driver_id = public.current_driver_id() or public.can_fleet()
         or exists (select 1 from public.drivers d where d.id = vehicle_assignments.driver_id and public.has_location_access(d.location_id)));

drop policy if exists driver_documents_read on public.driver_documents;
create policy driver_documents_read on public.driver_documents for select to authenticated
  using (driver_id = public.current_driver_id() or public.can_fleet()
         or exists (select 1 from public.drivers d where d.id = driver_documents.driver_id and public.has_location_access(d.location_id)));

drop policy if exists driver_locations_read on public.driver_locations;
create policy driver_locations_read on public.driver_locations for select to authenticated
  using (driver_id = public.current_driver_id() or public.can_fleet()
         or exists (select 1 from public.drivers d where d.id = driver_locations.driver_id and public.has_location_access(d.location_id)));

drop policy if exists owners_read on public.vehicle_owners;
create policy owners_read on public.vehicle_owners for select to authenticated
  using (public.can_fleet() or public.can_finance() or id = public.current_owner_id());

drop policy if exists fuel_read on public.fuel_prices;
create policy fuel_read on public.fuel_prices for select to authenticated using (public.is_staff() or public.can_fleet() or public.can_finance());

drop policy if exists pricing_read on public.pricing_rules;
create policy pricing_read on public.pricing_rules for select to authenticated
  using (public.has_location_access(location_id) or public.can_finance());

-- Identity (global): a user's own profile; operator admins see their operator's
-- members; Zotkat owners/admins see platform staff profiles.
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid()
         or (public.is_super_admin() and exists (select 1 from public.tenant_memberships m
                                                 where m.user_id = profiles.id and m.tenant_id = public.current_tenant_id()))
         or (public.is_platform_staff(array['platform_owner', 'platform_admin'])
             and exists (select 1 from public.platform_staff s where s.user_id = profiles.id)));
drop policy if exists profiles_admin_update on public.profiles;
create policy profiles_admin_update on public.profiles for update to authenticated
  using (public.is_super_admin() and exists (select 1 from public.tenant_memberships m
                                             where m.user_id = profiles.id and m.tenant_id = public.current_tenant_id()))
  with check (true);

-- Platform tables
drop policy if exists tenant_memberships_read on public.tenant_memberships;
create policy tenant_memberships_read on public.tenant_memberships for select to authenticated
  using (user_id = auth.uid() or (tenant_id = public.current_tenant_id() and public.is_super_admin()));

drop policy if exists tenants_member_read on public.tenants;
create policy tenants_member_read on public.tenants for select to authenticated
  using (exists (select 1 from public.tenant_memberships m where m.tenant_id = tenants.id and m.user_id = auth.uid() and m.is_active)
         or public.is_platform_staff(array['platform_owner', 'platform_admin', 'platform_support', 'platform_finance']));

grant select on public.platform_staff, public.tenant_domains, public.tenant_access_grants, public.tenant_settings to authenticated;
alter table public.tenant_access_grants enable row level security;
alter table public.tenant_settings enable row level security;
revoke all on public.tenant_access_grants, public.tenant_settings from anon;
grant all on public.tenant_access_grants, public.tenant_settings to service_role;
revoke insert, update, delete on public.tenant_access_grants, public.tenant_settings, public.tenants, public.tenant_domains,
  public.tenant_memberships, public.platform_staff from authenticated;

drop policy if exists platform_staff_read on public.platform_staff;
create policy platform_staff_read on public.platform_staff for select to authenticated
  using (user_id = auth.uid() or public.is_platform_staff(array['platform_owner', 'platform_admin']));

drop policy if exists tenant_domains_read on public.tenant_domains;
create policy tenant_domains_read on public.tenant_domains for select to authenticated
  using ((tenant_id = public.current_tenant_id() and public.is_super_admin())
         or public.is_platform_staff(array['platform_owner', 'platform_admin', 'platform_support']));

drop policy if exists tenant_access_grants_read on public.tenant_access_grants;
create policy tenant_access_grants_read on public.tenant_access_grants for select to authenticated
  using (user_id = auth.uid() or (tenant_id = public.current_tenant_id() and public.is_super_admin())
         or public.is_platform_staff(array['platform_owner', 'platform_admin']));

drop policy if exists tenant_settings_read on public.tenant_settings;
create policy tenant_settings_read on public.tenant_settings for select to authenticated
  using (tenant_id = public.current_tenant_id() and (public.is_staff() or public.can_finance() or public.can_fleet()));

-- Platform catalogue/defaults: readable by staff; only Zotkat owners/admins change them
drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select to authenticated
  using (is_public or public.is_staff() or public.can_finance() or public.can_fleet() or public.is_platform_staff());
drop policy if exists settings_write on public.settings;
create policy settings_write on public.settings for all to authenticated
  using (public.is_platform_staff(array['platform_owner', 'platform_admin']))
  with check (public.is_platform_staff(array['platform_owner', 'platform_admin']));

-- Google usage is a platform cost
drop policy if exists google_api_usage_admin_read on public.google_api_usage;
create policy google_api_usage_admin_read on public.google_api_usage for select to authenticated
  using (public.is_platform_staff(array['platform_owner', 'platform_admin', 'platform_finance']));

-- -----------------------------------------------------------------------------
-- 11. Execute rights for the new helpers
-- -----------------------------------------------------------------------------
revoke execute on function public._my_membership(), public._sync_profile_role(uuid), public._set_ctx(uuid),
  public._assert_public_tenant(uuid), public.tg_memberships_mirror()
  from public, anon, authenticated;
revoke execute on function public.request_tenant_id(), public._ctx_tenant(), public._setting_value(text),
  public._brand_name(), public._currency(), public._request_host() from public, anon;
-- used inside RLS/storage policies, so signed-in users must be able to run them
grant execute on function public.current_tenant_id(), public.current_tenant_role(), public.current_aal(),
  public.is_platform_staff(text[]), public.can_finance(), public.can_fleet(), public.is_operator_owner(),
  public._tenant_loc(uuid), public.current_owner_id(), public._via_grant()
  to authenticated, service_role;
revoke execute on function public.current_tenant_id(), public.current_tenant_role(), public.is_platform_staff(text[]),
  public.can_finance(), public.can_fleet(), public.is_operator_owner(), public._tenant_loc(uuid), public.current_owner_id(), public._via_grant()
  from public, anon;

commit;
