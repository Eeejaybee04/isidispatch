-- =============================================================================
-- Zotkat Mobility Phase 1: tenancy foundation
-- (access control is NOT tenant-based yet — that is Phase 2)
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned
reset role;

select id as t1 from public.tenants where is_default \gset
select test.ok((select count(*) = 1 from public.tenants where is_default), 'exactly one default (first) tenant exists');
select test.ok((select name = (select value #>> '{}' from public.tenant_settings where tenant_id = :'t1' and key = 'company_name') and slug ~ '^[a-z0-9-]+$'
                from public.tenants where id = :'t1'), 'first tenant is named from the existing company name setting, not hardcoded');
select test.ok((select jurisdiction_code = 'PG' and status = 'active' from public.tenants where id = :'t1'), 'first tenant is active in Papua New Guinea');

-- every operator-owned table has tenant_id, NOT NULL (audit_logs nullable), indexed and guarded
select test.ok((select count(*) from unnest(public._tenant_tables()) t
                where not exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = t and c.column_name = 'tenant_id')) = 0,
  'every operator-owned table has a tenant_id');
select test.ok((select count(*) from information_schema.columns c where c.table_schema = 'public' and c.column_name = 'tenant_id'
                  and c.table_name = any(public._tenant_tables()) and c.table_name <> 'audit_logs' and c.is_nullable = 'YES') = 0,
  'tenant_id is required on every operator-owned table (except audit_logs)');
select test.ok((select count(*) from unnest(public._tenant_tables()) t
                where not exists (select 1 from pg_trigger g join pg_class c on c.oid = g.tgrelid where c.relname = t and g.tgname = 'trg_00_tenant')) = 0,
  'every operator-owned table has the tenant guard');
select test.ok((select count(*) from public.tenant_integrity_report() where missing_tenant > 0 or cross_tenant_links > 0) = 0,
  'integrity: no rows without a tenant and no links across tenants');

-- rows created by the existing app (no tenant given) land in the first tenant
select test.ok((select count(*) from public.bookings where tenant_id <> :'t1') = 0 and (select count(*) from public.bookings) > 0,
  'all bookings created by the existing flows belong to the first tenant');
select test.ok((select count(*) from public.audit_logs where tenant_id is null and table_name = any(public._tenant_tables())) = 0,
  'audit records of operator-owned tables carry the tenant of the audited row (logins and settings stay platform-level until Phase 3)');

-- memberships mirror today's roles
select test.ok((select count(*) from public.profiles p where p.role is not null
                and not exists (select 1 from public.tenant_memberships m where m.user_id = p.id and m.tenant_id = :'t1'
                                and m.role = public._tenant_role_for(p.role))) = 0,
  'every staff, driver and owner login has a matching membership in the first tenant');
insert into auth.users(email, raw_app_meta_data, raw_user_meta_data) values ('newdisp@demo.test', '{"role":"dispatcher"}', '{"full_name":"New Dispatcher"}');
select test.ok((select m.role = 'dispatcher' from public.tenant_memberships m join auth.users u on u.id = m.user_id where u.email = 'newdisp@demo.test'),
  'new logins get a membership automatically');
update public.profiles set role = null where id = (select id from auth.users where email = 'newdisp@demo.test');
select test.ok((select not m.is_active from public.tenant_memberships m join auth.users u on u.id = m.user_id where u.email = 'newdisp@demo.test'),
  'removing a role deactivates the membership');

-- ---------------------------------------------------------------- second (test) tenant
insert into public.tenants(slug, name, jurisdiction_code, status, booking_prefix) values ('test-operator', 'Test Operator', 'PG', 'onboarding', 'TO') returning id as t2 \gset
insert into public.locations(code, name, province, tenant_id) values ('TOP', 'Test Operator Base', 'NCD', :'t2') returning id as loc2 \gset
select test.ok((select tenant_id = :'t2' from public.locations where id = :'loc2'), 'a record can be created for another tenant');
insert into public.service_zones(location_id, name) values (:'loc2', 'Zone B') returning tenant_id as zt \gset
select test.ok(:'zt' = :'t2', 'child records inherit the tenant of their parent');
select id as loc1 from public.locations where tenant_id = :'t1' limit 1 \gset
select test.fails(format($$insert into public.service_zones(location_id, name, tenant_id) values (%L, 'Sneaky', %L)$$, :'loc1', :'t2'),
  'another operator', 'a record cannot point at another tenant''s parent');
select id as bk1 from public.bookings where tenant_id = :'t1' limit 1 \gset
select test.fails(format($$update public.bookings set location_id = %L where id = %L$$, :'loc2', :'bk1'),
  'another operator', 'a booking cannot be moved onto another tenant''s location');
select test.fails(format($$update public.locations set tenant_id = %L where id = %L$$, :'t1', :'loc2'),
  'cannot be moved', 'records cannot be moved between tenants');
select test.ok((select count(*) from public.tenant_integrity_report() where missing_tenant > 0 or cross_tenant_links > 0) = 0,
  'integrity still clean with two tenants');

-- ---------------------------------------------------------------- access to the new tables
select test.anon();
select test.fails('select * from public.tenants', 'permission denied', 'the public cannot read tenants');
select test.fails('select * from public.tenant_memberships', 'permission denied', 'the public cannot read memberships');
select test.fails('select public.tenant_integrity_report()', 'permission denied', 'the public cannot run the integrity report');
reset role;
select test.login('john@demo.test');
select test.ok((select count(*) from public.tenant_memberships where user_id <> auth.uid()) = 0, 'a driver sees only their own membership');
select test.ok((select count(*) from public.tenants) = 1 and (select id from public.tenants) = :'t1', 'a driver sees only their own tenant');
select test.fails($$insert into public.tenants(slug, name, jurisdiction_code) values ('x', 'Hack', 'PG')$$, 'permission denied', 'users cannot create tenants');
-- Phase 2: these tables are readable through RLS, and rows are filtered
select test.ok((select count(*) from public.platform_staff) = 0, 'platform staff list is private');
select test.ok((select count(*) from public.tenant_domains) = 0, 'a driver cannot see domain records');
reset role;

-- leave the test tenant's rows in place: they prove later suites tolerate a second tenant
select 'TENANCY PHASE 1 TESTS COMPLETE';
