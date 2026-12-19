-- =============================================================================
-- Zotkat Mobility — Phase 1: tenancy foundation
--
-- Makes the existing single-operator system the first tenant of a
-- multi-tenant platform WITHOUT changing behaviour:
--   * new platform tables: jurisdictions, tenants, tenant_domains,
--     tenant_memberships, platform_staff
--   * the existing operator becomes the default tenant (its name is read from
--     the existing company_name setting; nothing is hardcoded)
--   * tenant_id on every operator-owned table, backfilled to that tenant
--   * a guard trigger fills tenant_id on new rows (from the parent record,
--     else the default tenant) and refuses rows that link records of two
--     different tenants, or that move a record to another tenant
--   * tenant_integrity_report() for validation
--
-- Purely additive: no rows deleted, no existing column changed, access rules
-- (RLS) unchanged. Phase 2 switches access control to tenants.
-- Rollback: supabase/rollback/20261219000021_tenancy_foundation_down.sql
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- Reference data: where an operator works (currency, phone, time, regulator)
-- -----------------------------------------------------------------------------
create table if not exists public.jurisdictions (
  code                text primary key check (code ~ '^[A-Z]{2}$'),   -- ISO 3166-1 alpha-2
  name                text not null,
  currency_code       text not null check (currency_code ~ '^[A-Z]{3}$'),
  phone_country_code  text not null check (phone_country_code ~ '^[0-9]{1,4}$'),
  timezone            text not null,
  fare_regulator      text,          -- e.g. the body that publishes fuel prices / fare caps
  created_at          timestamptz not null default now()
);
insert into public.jurisdictions(code, name, currency_code, phone_country_code, timezone, fare_regulator)
values ('PG', 'Papua New Guinea', 'PGK', '675', 'Pacific/Port_Moresby', 'ICCC')
on conflict (code) do nothing;

-- -----------------------------------------------------------------------------
-- Tenants (transport operators) and how users belong to them
-- -----------------------------------------------------------------------------
create table if not exists public.tenants (
  id                 uuid primary key default gen_random_uuid(),
  slug               text not null unique check (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
  name               text not null check (length(name) between 2 and 120),
  legal_name         text,
  status             text not null default 'active' check (status in ('onboarding', 'active', 'suspended', 'cancelled')),
  service_type       text not null default 'self_service' check (service_type in ('self_service', 'managed')),
  jurisdiction_code  text not null references public.jurisdictions(code),
  -- Phase 1 compatibility only: rows created without a tenant go here. Removed in Phase 2.
  is_default         boolean not null default false,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create unique index if not exists uq_tenants_one_default on public.tenants(is_default) where is_default;
drop trigger if exists trg_tenants_updated on public.tenants;
create trigger trg_tenants_updated before update on public.tenants for each row execute function public.tg_set_updated_at();

-- Hostnames that serve a tenant (platform subdomains, custom domains, legacy hosts).
-- Domain names are data, never code; resolution is added in Phase 2.
create table if not exists public.tenant_domains (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references public.tenants(id),
  hostname     text not null unique check (hostname = lower(hostname) and hostname ~ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'),
  kind         text not null check (kind in ('platform_subdomain', 'custom', 'legacy')),
  is_primary   boolean not null default false,
  verified_at  timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists uq_tenant_domains_primary on public.tenant_domains(tenant_id) where is_primary;

do $$ begin
  create type public.tenant_role as enum ('operator_admin', 'dispatcher', 'driver', 'vehicle_owner');
exception when duplicate_object then null; end $$;

create table if not exists public.tenant_memberships (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  role        public.tenant_role not null,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, user_id)
);
create index if not exists idx_tenant_memberships_user on public.tenant_memberships(user_id);
drop trigger if exists trg_tenant_memberships_updated on public.tenant_memberships;
create trigger trg_tenant_memberships_updated before update on public.tenant_memberships for each row execute function public.tg_set_updated_at();

-- Zotkat platform staff (owner / support). Empty until Phase 2 assigns them.
create table if not exists public.platform_staff (
  user_id     uuid primary key references public.profiles(id) on delete cascade,
  role        text not null check (role in ('platform_owner', 'platform_support')),
  created_at  timestamptz not null default now()
);

-- Access: platform tables are not writable from the website or apps.
alter table public.jurisdictions enable row level security;
alter table public.tenants enable row level security;
alter table public.tenant_domains enable row level security;
alter table public.tenant_memberships enable row level security;
alter table public.platform_staff enable row level security;
revoke all on public.jurisdictions, public.tenants, public.tenant_domains, public.tenant_memberships, public.platform_staff
  from public, anon, authenticated;
grant all on public.jurisdictions, public.tenants, public.tenant_domains, public.tenant_memberships, public.platform_staff to service_role;
grant select on public.jurisdictions, public.tenants, public.tenant_memberships to authenticated;
drop policy if exists jurisdictions_read on public.jurisdictions;
create policy jurisdictions_read on public.jurisdictions for select to authenticated using (true);
drop policy if exists tenant_memberships_read on public.tenant_memberships;
create policy tenant_memberships_read on public.tenant_memberships for select to authenticated
  using (user_id = auth.uid() or public.is_super_admin());
drop policy if exists tenants_member_read on public.tenants;
create policy tenants_member_read on public.tenants for select to authenticated
  using (exists (select 1 from public.tenant_memberships m where m.tenant_id = tenants.id and m.user_id = auth.uid() and m.is_active));

-- -----------------------------------------------------------------------------
-- The existing operator becomes the first (default) tenant
-- -----------------------------------------------------------------------------
insert into public.tenants(slug, name, jurisdiction_code, is_default)
select coalesce(nullif(trim(both '-' from lower(regexp_replace(n, '[^a-zA-Z0-9]+', '-', 'g'))), ''), 'operator-1'), n, 'PG', true
from (select coalesce(nullif(trim((select value #>> '{}' from public.settings where key = 'company_name')), ''), 'Operator 1') as n) s
where not exists (select 1 from public.tenants where is_default);

create or replace function public._default_tenant_id()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.tenants where is_default
$$;
revoke execute on function public._default_tenant_id() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- tenant_id on operator-owned tables, backfilled to the default tenant.
-- Protective triggers (immutability, audit) are paused only for the backfill.
-- -----------------------------------------------------------------------------
create or replace function public._tenant_tables()
returns text[] language sql immutable as $$
  select array['locations', 'service_zones', 'user_locations', 'customers', 'vehicle_owners', 'service_classes',
               'vehicles', 'drivers', 'vehicle_assignments', 'driver_documents', 'driver_locations',
               'pricing_rules', 'fare_rules', 'fuel_prices', 'fare_quotes', 'bookings', 'booking_status_history',
               'booking_pins', 'payments', 'payment_intents', 'payment_webhook_events', 'revenue_allocations',
               'expenses', 'notifications', 'audit_logs']
$$;

do $$
declare t text; v_tenant uuid := public._default_tenant_id();
begin
  foreach t in array public._tenant_tables() loop
    execute format('alter table public.%I add column if not exists tenant_id uuid references public.tenants(id)', t);
    execute format('alter table public.%I disable trigger user', t);
    execute format('update public.%I set tenant_id = $1 where tenant_id is null', t) using v_tenant;
    execute format('alter table public.%I enable trigger user', t);
    -- audit_logs stays nullable: platform-level events have no tenant
    if t <> 'audit_logs' then
      execute format('alter table public.%I alter column tenant_id set not null', t);
    end if;
    execute format('create index if not exists %I on public.%I(tenant_id)', 'idx_' || t || '_tenant', t);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- Guard: fill tenant_id and keep every link inside one tenant
-- -----------------------------------------------------------------------------
create or replace function public._tenant_parents()
returns table(col text, parent text) language sql immutable as $$
  values ('location_id', 'locations'), ('booking_id', 'bookings'), ('driver_id', 'drivers'), ('vehicle_id', 'vehicles'),
         ('customer_id', 'customers'), ('owner_id', 'vehicle_owners'), ('service_class_id', 'service_classes'),
         ('intent_id', 'payment_intents')
$$;

create or replace function public.tg_set_tenant()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  j jsonb := to_jsonb(new);
  v uuid := (j ->> 'tenant_id')::uuid;
  p uuid; r record;
begin
  if tg_op = 'UPDATE' and old.tenant_id is not null and new.tenant_id is distinct from old.tenant_id then
    raise exception 'Records cannot be moved to another operator' using errcode = 'P0001';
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

  v := coalesce(v, public._default_tenant_id());
  if v is null then raise exception 'An operator (tenant) is required' using errcode = 'P0001'; end if;
  new.tenant_id := v;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array public._tenant_tables() loop
    execute format('drop trigger if exists trg_00_tenant on public.%I', t);
    execute format('create trigger trg_00_tenant before insert or update on public.%I for each row execute function public.tg_set_tenant()', t);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- Memberships mirror today's roles (profiles.role stays the source of truth in
-- Phase 1; Phase 2 switches access control to memberships).
-- -----------------------------------------------------------------------------
create or replace function public._tenant_role_for(p_role public.app_role)
returns public.tenant_role language sql immutable as $$
  select case p_role when 'super_admin' then 'operator_admin' when 'dispatcher' then 'dispatcher'
                     when 'driver' then 'driver' when 'vehicle_owner' then 'vehicle_owner' end::public.tenant_role
$$;

insert into public.tenant_memberships(tenant_id, user_id, role, is_active)
select public._default_tenant_id(), p.id, public._tenant_role_for(p.role), p.is_active
from public.profiles p where p.role is not null
on conflict (tenant_id, user_id) do nothing;

create or replace function public.tg_profiles_membership()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.role is null then
    update public.tenant_memberships set is_active = false where user_id = new.id and tenant_id = public._default_tenant_id();
  else
    insert into public.tenant_memberships(tenant_id, user_id, role, is_active)
    values (public._default_tenant_id(), new.id, public._tenant_role_for(new.role), new.is_active)
    on conflict (tenant_id, user_id) do update set role = excluded.role, is_active = excluded.is_active;
  end if;
  return null;
end $$;
drop trigger if exists trg_profiles_membership on public.profiles;
create trigger trg_profiles_membership after insert or update of role, is_active on public.profiles
  for each row execute function public.tg_profiles_membership();

-- -----------------------------------------------------------------------------
-- Validation: rows without a tenant, and links that cross tenants (both must be 0)
-- -----------------------------------------------------------------------------
create or replace function public.tenant_integrity_report()
returns table(table_name text, total bigint, missing_tenant bigint, cross_tenant_links bigint)
language plpgsql stable security definer set search_path = public as $$
declare t text; r record; v_total bigint; v_missing bigint; v_cross bigint; v_n bigint;
begin
  foreach t in array public._tenant_tables() loop
    execute format('select count(*), count(*) filter (where tenant_id is null) from public.%I', t) into v_total, v_missing;
    if t = 'audit_logs' then v_missing := 0; end if;   -- nullable by design
    v_cross := 0;
    for r in select pp.col, pp.parent from public._tenant_parents() pp
             join information_schema.columns c on c.table_schema = 'public' and c.table_name = t and c.column_name = pp.col loop
      execute format('select count(*) from public.%I x join public.%I p on p.id = x.%I where p.tenant_id <> x.tenant_id', t, r.parent, r.col) into v_n;
      v_cross := v_cross + v_n;
    end loop;
    table_name := t; total := v_total; missing_tenant := v_missing; cross_tenant_links := v_cross;
    return next;
  end loop;
end $$;
revoke execute on function public.tenant_integrity_report() from public, anon, authenticated;
grant execute on function public.tenant_integrity_report() to service_role;
revoke execute on function public.tg_set_tenant(), public.tg_profiles_membership(), public._tenant_role_for(public.app_role),
  public._tenant_tables(), public._tenant_parents() from public, anon, authenticated;

-- One audit record for the backfill (its row-level audit was paused)
insert into public.audit_logs(action, table_name, record_id, new_data, tenant_id)
select 'TENANCY_PHASE1', 'tenants', id::text,
       jsonb_build_object('note', 'Existing records assigned to the first tenant', 'tenant', name, 'slug', slug), id
from public.tenants where is_default
  and not exists (select 1 from public.audit_logs where action = 'TENANCY_PHASE1');

commit;
