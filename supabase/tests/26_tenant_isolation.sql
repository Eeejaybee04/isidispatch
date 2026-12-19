-- =============================================================================
-- Zotkat Mobility Phase 2: tenant isolation and role security
-- Two operators: the default operator (IsiFleets demo data, "t1") and the
-- synthetic "test-operator" ("t2", created in 25). Every role in both.
-- Reads, creates, updates and deletes are tried across operators, with
-- manipulated tenant ids, record ids and direct table/API access.
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned
reset role;
select test.service();
reset role;

-- Rows of OTHER operators that the current user can see, over every
-- operator-owned table (tables the role cannot read at all count as 0).
create function test.uid(p_email text) returns uuid language sql stable security definer as $$ select id from auth.users where email = p_email $$;
create function test.tenant_tables() returns text[] language sql security definer as $$ select public._tenant_tables() $$;
create function test.foreign_rows(p_tenant uuid) returns bigint language plpgsql as $$
declare t text; n bigint; total bigint := 0;
begin
  foreach t in array test.tenant_tables() loop
    begin
      execute format('select count(*) from public.%I where tenant_id is distinct from $1', t) into n using p_tenant;
      if t = 'audit_logs' then
        execute 'select count(*) from public.audit_logs where tenant_id is not null and tenant_id <> $1' into n using p_tenant;
      end if;
      total := total + n;
    exception when insufficient_privilege then null;
    end;
  end loop;
  return total;
end $$;
-- run a statement; "permission denied" counts as blocked too (checked afterwards)
create function test.try(p_sql text) returns void language plpgsql as $$
begin
  execute p_sql;
exception when insufficient_privilege then null;
end $$;
create function test.anon_from(p_host text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '', false);
  perform set_config('request.jwt.claims', '{"role":"anon"}', false);
  perform set_config('request.headers', json_build_object('origin', 'https://' || p_host, 'x-forwarded-for', '203.0.113.77')::text, false);
  perform set_config('role', 'anon', false);
end $$;
grant execute on all functions in schema test to anon, authenticated, service_role;

-- ---------------------------------------------------------------- setup
select id as t1, slug as t1slug from public.tenants where is_default \gset
select id as t2 from public.tenants where slug = 'test-operator' \gset
update public.tenants set status = 'active' where id = :'t2';
insert into public.tenant_settings(tenant_id, key, value)
select :'t2', s.key, case s.key when 'company_name' then '"Test Operator"' else s.value end
from public.settings s where s.scope = 'tenant' on conflict do nothing;
insert into public.tenant_domains(tenant_id, hostname, kind, verified_at) values
  (:'t2', 'test-operator.mobility.zotkat.test', 'platform_subdomain', now()),
  (:'t2', 'unverified.example.test', 'custom', null);
select id as loc2 from public.locations where tenant_id = :'t2' and code = 'TOP' \gset
select id as pom from public.locations where tenant_id = :'t1' and code = 'POM' \gset
update public.locations set operating_hours = (select operating_hours from public.locations where id = :'pom'),
                            center_lat = -9.44, center_lng = 147.18 where id = :'loc2';
insert into public.service_classes
select (jsonb_populate_record(null::public.service_classes,
          to_jsonb(sc) || jsonb_build_object('id', gen_random_uuid(), 'tenant_id', :'t2'))).*
from public.service_classes sc where sc.tenant_id = :'t1';

-- people: a user in every role of each operator
insert into auth.users(email, email_confirmed_at) values
  ('owner1@demo.test', now()), ('fin1@demo.test', now()), ('fleet1@demo.test', now()), ('vo1@demo.test', now()),
  ('owner2@op2.test', now()), ('admin2@op2.test', now()), ('disp2@op2.test', now()), ('fin2@op2.test', now()),
  ('fleet2@op2.test', now()), ('driver2@op2.test', now()), ('vo2@op2.test', now()),
  ('support@zotkat.test', now()), ('agent@zotkat.test', now()), ('stranger@demo.test', now()),
  ('shared@both.test', now());
insert into public.tenant_memberships(tenant_id, user_id, role)
select x.t::uuid, u.id, x.r::public.tenant_role from (values
  (:'t1', 'owner1@demo.test', 'operator_owner'), (:'t1', 'fin1@demo.test', 'finance_officer'),
  (:'t1', 'fleet1@demo.test', 'fleet_manager'), (:'t1', 'vo1@demo.test', 'vehicle_owner'),
  (:'t2', 'owner2@op2.test', 'operator_owner'), (:'t2', 'admin2@op2.test', 'operator_admin'),
  (:'t2', 'disp2@op2.test', 'dispatcher'), (:'t2', 'fin2@op2.test', 'finance_officer'),
  (:'t2', 'fleet2@op2.test', 'fleet_manager'), (:'t2', 'driver2@op2.test', 'driver'),
  (:'t2', 'vo2@op2.test', 'vehicle_owner'),
  (:'t1', 'shared@both.test', 'dispatcher'), (:'t2', 'shared@both.test', 'dispatcher')
) as x(t, e, r) join auth.users u on u.email = x.e;
insert into public.user_locations(user_id, location_id) select id, :'loc2' from auth.users where email in ('disp2@op2.test', 'shared@both.test');
insert into public.user_locations(user_id, location_id) select id, :'pom' from auth.users where email = 'shared@both.test';
insert into public.platform_staff(user_id, role) select id, 'platform_support' from auth.users where email = 'support@zotkat.test';
insert into public.platform_staff(user_id, role) select id, 'platform_service_agent' from auth.users where email = 'agent@zotkat.test';

select test.ok((select role = 'super_admin' from public.profiles p join auth.users u on u.id = p.id where u.email = 'admin2@op2.test'),
  'profiles.role mirrors the membership role (compatibility for the existing app)');
select test.ok((select role = 'finance_officer' from public.profiles p join auth.users u on u.id = p.id where u.email = 'fin2@op2.test'),
  'new operator roles are mirrored too');

-- operator 2 data that collides with operator 1 on purpose
select id as cust1, phone as cust1_phone from public.customers where tenant_id = :'t1' limit 1 \gset
insert into public.customers(full_name, phone, tenant_id) values ('Op2 Customer', :'cust1_phone', :'t2') returning id as cust2 \gset
select test.ok(true, 'the same phone number can be a customer of two operators');
select test.fails(format($$insert into public.customers(full_name, phone, tenant_id) values ('Dup', %L, %L)$$, :'cust1_phone', :'t1'),
  'duplicate key', 'a phone number is still unique within one operator');
insert into public.vehicle_owners(full_name, phone, profile_id, tenant_id)
select 'Op2 Owner', '67579990001', id, :'t2' from auth.users where email = 'vo2@op2.test' returning id as own2 \gset
update public.vehicle_owners set profile_id = (select id from auth.users where email = 'vo1@demo.test')
 where id = (select id from public.vehicle_owners where tenant_id = :'t1' order by full_name limit 1);
select id as own1 from public.vehicle_owners where profile_id = (select id from auth.users where email = 'vo1@demo.test') \gset
insert into public.vehicles(location_id, owner_id, registration_number, make, model, category, seating_capacity, management_fee_percent)
values (:'loc2', :'own2', 'DEMO-P01', 'Toyota', 'Corolla', 'sedan', 4, 15) returning id as veh2 \gset
select test.ok(true, 'the same registration number can be used by two operators');
select test.fails(format($$insert into public.vehicles(location_id, registration_number, make, model, category, seating_capacity, management_fee_percent) values (%L, 'DEMO-P01', 'X', 'Y', 'sedan', 4, 10)$$, :'loc2'),
  'duplicate key', 'a registration number is still unique within one operator');
select test.ok((select service_class_id = (select id from public.service_classes where tenant_id = :'t2' and code = 'comfort')
                from public.vehicles where id = :'veh2'), 'a new vehicle gets its own operator''s service class');
insert into public.drivers(location_id, full_name, phone, licence_number, licence_expiry, verification_status, profile_id)
select :'loc2', 'Op2 Driver', '67579990002', 'L-OP2', current_date + 300, 'approved', id from auth.users where email = 'driver2@op2.test'
returning id as drv2 \gset
select id as veh1 from public.vehicles where tenant_id = :'t1' and registration_number = 'DEMO-P01' \gset
select d.id as drv1 from public.drivers d join auth.users u on u.id = d.profile_id where u.email = 'john@demo.test' \gset

-- a public booking made on operator 2's own website
select test.anon_from('test-operator.mobility.zotkat.test');
select public.create_public_booking(jsonb_build_object(
  'location_id', :'loc2', 'customer_name', 'Op2 Rider', 'customer_phone', :'cust1_phone',
  'pickup_location', 'Gordons', 'destination', 'Waigani',
  'booking_type', 'scheduled', 'scheduled_at', (now() + interval '1 day')::text)) as pb2 \gset
reset role;
select id as bk2, tracking_token as tok2 from public.bookings where reference = (:'pb2'::jsonb ->> 'reference') \gset
select test.ok((select reference like 'TO-TOP-%' and tenant_id = :'t2' from public.bookings where id = :'bk2'),
  'operator 2 bookings use operator 2''s own prefix (TO-), never IF-');
select test.ok((select customer_id <> :'cust1' and customer_id = :'cust2' from public.bookings where id = :'bk2'),
  'a public booking links to the customer record of the right operator');
select test.ok((select count(*) from public.notifications n where n.booking_id = :'bk2'
                  and n.user_id not in (select user_id from public.tenant_memberships where tenant_id = :'t2')) = 0
               and (select count(*) from public.notifications n where n.booking_id = :'bk2') > 0,
  'new-booking alerts go only to the operator''s own staff');
select id as bk1, tracking_token as tok1 from public.bookings where tenant_id = :'t1' order by created_at limit 1 \gset
select test.login('admin@demo.test');
select (public.create_staff_booking(jsonb_build_object('location_id', :'pom', 'customer_name', 'Pending Rider', 'customer_phone', '72000077',
        'pickup_location', 'Boroko', 'destination', 'Gerehu', 'booking_type', 'scheduled', 'scheduled_at', (now() + interval '2 days')::text))).id as bkp1 \gset
reset role;
select test.login('owner2@op2.test');
select public.confirm_booking(:'bk2', 40, null, null) is not null as x \gset
select public.record_payment(:'bk2', 10, 'bank_transfer', 'OP2-REF', null, 'op2 payment') is not null as x \gset
reset role;
select id as pay2 from public.payments where booking_id = :'bk2' \gset

-- ---------------------------------------------------------------- booking prefix
select test.fails($$insert into public.tenants(slug, name, jurisdiction_code, booking_prefix) values ('copycat', 'Copycat', 'PG', 'IF')$$,
  'duplicate key', 'the IF booking prefix belongs to one operator only');
select test.ok((select booking_prefix from public.tenants where id = :'t1') = 'IF', 'IsiFleets keeps the IF prefix');

-- ---------------------------------------------------------------- read isolation, every role
select test.login('admin@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 admin sees no operator 2 rows in any table');
select test.ok((select count(*) from public.bookings) > 0, 'operator 1 admin still sees their own bookings');
reset role;
select test.login('owner2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0, 'operator 2 owner sees no operator 1 rows in any table');
select test.ok((select count(*) from public.bookings) = 1, 'operator 2 owner sees operator 2''s booking');
reset role;
select test.login('admin2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0, 'operator 2 admin sees no operator 1 rows');
reset role;
select test.login('disp2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0, 'operator 2 dispatcher sees no operator 1 rows');
select test.ok((select count(*) from public.bookings) = 1, 'operator 2 dispatcher sees bookings of their location');
reset role;
select test.login('wwk.disp@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 dispatcher sees no operator 2 rows');
reset role;
select test.login('fin1@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 finance officer sees no operator 2 rows');
select test.ok((select count(*) from public.payments) > 0, 'finance officers can see their operator''s payments');
select test.ok((select count(*) from public.customers where tenant_id <> :'t1') = 0, 'finance officers see only their own operator''s customers (needed for refunds and billing)');
reset role;
select test.login('fin2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0 and (select count(*) from public.payments) = 1, 'operator 2 finance sees only operator 2 payments');
reset role;
select test.login('fleet1@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 fleet manager sees no operator 2 rows');
select test.ok((select count(*) from public.vehicles) > 0 and (select count(*) from public.drivers) > 0, 'fleet managers see their operator''s vehicles and drivers');
select test.ok((select count(*) from public.payments) = 0 and (select count(*) from public.customers) = 0, 'fleet managers do not see payments or customers');
reset role;
select test.login('fleet2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0 and (select count(*) from public.vehicles) = 1, 'operator 2 fleet manager sees only operator 2 vehicles');
reset role;
select test.login('john@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 driver sees no operator 2 rows');
select test.ok((select count(*) from public.bookings where id = :'bk2') = 0, 'drivers cannot read another operator''s bookings');
reset role;
select test.login('driver2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0, 'operator 2 driver sees no operator 1 rows');
select test.ok((select count(*) from public.bookings) = 0, 'a driver sees no bookings that are not theirs');
select test.ok((select count(*) from public.customers) = 0, 'drivers cannot read customer records');
reset role;
select test.login('vo1@demo.test');
select test.ok(test.foreign_rows(:'t1') = 0, 'operator 1 vehicle owner sees no operator 2 rows');
select test.ok((select count(*) from public.vehicles where owner_id is distinct from :'own1') = 0, 'vehicle owners see only their own vehicles');
select test.ok((select count(*) from public.vehicle_owners where id <> :'own1') = 0, 'vehicle owners see only their own owner record');
reset role;
select test.login('vo2@op2.test');
select test.ok(test.foreign_rows(:'t2') = 0 and (select count(*) from public.vehicles) = 1, 'operator 2 vehicle owner sees only their vehicle');
reset role;
select test.login('stranger@demo.test');
select test.ok(test.foreign_rows('00000000-0000-0000-0000-000000000000') = 0, 'a signed-in user with no operator sees nothing');
reset role;

-- shared login (member of both): sees one operator at a time, switches explicitly
select test.login('shared@both.test');
select test.ok(public.current_tenant_id() = :'t1' and test.foreign_rows(:'t1') = 0, 'a person in two operators works in one at a time');
select public.set_active_tenant(:'t2') is not null as x \gset
select test.ok(public.current_tenant_id() = :'t2' and test.foreign_rows(:'t2') = 0, 'switching operator changes what they see');
select test.fails(format($$select public.set_active_tenant(%L)$$, gen_random_uuid()), 'not a member', 'nobody can switch into an operator they do not belong to');
select public.set_active_tenant(:'t1') is not null as x \gset
reset role;

-- ---------------------------------------------------------------- write isolation (direct API)
select test.login('admin@demo.test');
select test.try(format($$update public.bookings set pickup_landmark = 'hacked' where id = %L$$, :'bk2'));
select test.try(format($$delete from public.payments where id = %L$$, :'pay2'));
select test.try(format($$update public.vehicles set colour = 'hacked' where id = %L$$, :'veh2'));
select test.try(format($$delete from public.service_zones where location_id = %L$$, :'loc2'));
reset role;
select test.ok((select pickup_landmark is distinct from 'hacked' from public.bookings where id = :'bk2'), 'operator 1 admin cannot update an operator 2 booking');
select test.ok(exists (select 1 from public.payments where id = :'pay2'), 'operator 1 admin cannot delete an operator 2 payment');
select test.ok((select colour is distinct from 'hacked' from public.vehicles where id = :'veh2'), 'operator 1 admin cannot update an operator 2 vehicle');
select test.ok(exists (select 1 from public.service_zones where location_id = :'loc2'), 'operator 1 admin cannot delete operator 2 zones');
select test.login('admin@demo.test');
select test.fails(format($$insert into public.service_zones(location_id, name) values (%L, 'Injected')$$, :'loc2'),
  'row-level security|another operator|cannot be moved', 'operator 1 admin cannot create records in operator 2');
select test.fails(format($$insert into public.locations(code, name, province, tenant_id) values ('HAK', 'Hack', 'NCD', %L)$$, :'t2'),
  'row-level security|another operator|cannot be moved', 'a manipulated tenant_id is refused');
select test.fails(format($$update public.locations set tenant_id = %L where id = %L$$, :'t2', :'pom'),
  'row-level security|another operator|cannot be moved', 'records cannot be handed to another operator');
select test.fails(format($$update public.vehicles set owner_id = %L where id = %L$$, :'own2', :'veh1'),
  'another operator', 'a record cannot be linked to another operator''s record');
reset role;
select test.login('owner2@op2.test');
select test.fails(format($$update public.drivers set location_id = %L where id = %L$$, :'pom', :'drv2'),
  'another operator', 'operator 2 cannot move its driver onto an operator 1 location');
reset role;

-- ---------------------------------------------------------------- functions with manipulated ids
select test.login('admin@demo.test');
select test.fails(format($$select public.assign_vehicle_to_driver(%L, %L, null)$$, :'drv2', :'veh2'), '', 'assign vehicle: another operator''s driver/vehicle refused');
select test.fails(format($$select public.assign_vehicle_to_driver(%L, %L, null)$$, :'drv1', :'veh2'), '', 'assign vehicle: own driver + another operator''s vehicle refused');
select test.fails(format($$select public.record_payment(%L, 5, 'cash', null, null, null)$$, :'bk2'), '', 'record payment on another operator''s booking refused');
select test.fails(format($$select public.verify_payment(%L, true, null)$$, :'pay2'), '', 'verify another operator''s payment refused');
select test.fails(format($$select public.cancel_booking(%L, 'x')$$, :'bk2'), '', 'cancel another operator''s booking refused');
select test.fails(format($$select public.confirm_booking(%L, 50, null, null)$$, :'bk2'), '', 'confirm another operator''s booking refused');
select test.fails(format($$select public.assign_booking(%L, %L, %L, 50, null)$$, :'bk2', :'drv1', :'veh1'), '', 'dispatch another operator''s booking refused');
select test.fails(format($$select public.assign_booking(%L, %L, %L, 50, null)$$, :'bkp1', :'drv2', :'veh2'), 'not found|another operator|different operating location', 'dispatch own booking to another operator''s driver refused');
select test.fails(format($$select public.set_driver_verification(%L, 'suspended', 'x')$$, :'drv2'), '', 'suspend another operator''s driver refused');
select test.fails(format($$select public.staff_set_driver_availability(%L, 'offline')$$, :'drv2'), '', 'change another operator''s driver availability refused');
select test.fails(format($$select public.transfer_driver(%L, %L)$$, :'drv1', :'loc2'), '', 'transfer own driver into another operator refused');
select test.fails(format($$select public.transfer_vehicle(%L, %L)$$, :'veh2', :'pom'), '', 'take another operator''s vehicle refused');
select test.fails(format($$select public.waive_prepayment(%L, 'x')$$, :'bk2'), '', 'waive another operator''s prepayment refused');
select test.fails(format($$select public.record_fuel_price(%L, 'petrol', 5, current_date, 'x', null, null)$$, :'loc2'), '', 'record fuel price for another operator refused');
select test.fails(format($$select public.create_staff_booking(jsonb_build_object('location_id', %L, 'customer_name', 'X', 'customer_phone', '72000009', 'pickup_location', 'aa', 'destination', 'bb'))$$, :'loc2'),
  '', 'create a staff booking in another operator refused');
select test.ok((public.dashboard_summary(:'loc2') ->> 'bookings_today') is null or (public.dashboard_summary(:'loc2') ->> 'bookings_today')::int = 0,
  'dashboard for another operator''s location shows nothing');
select test.ok((select count(*) from public.report_daily_operations(current_date - 7, current_date + 7, :'loc2')) = 0,
  'reports for another operator''s location return nothing');
reset role;
select test.login('john@demo.test');
select test.fails(format($$select public.driver_respond(%L, true, null)$$, :'bk2'), '', 'a driver cannot accept another operator''s booking');
select test.fails(format($$select public.update_trip_status(%L, 'driver_en_route', null)$$, :'bk2'), 'not found', 'a driver cannot update another operator''s trip');
select test.fails(format($$select public.record_payment(%L, 5, 'cash', null, null, null)$$, :'bk2'), 'not found', 'a driver cannot record a payment on another operator''s booking');
select test.fails(format($$select public.record_payment(%L, 5, 'cash', null, null, null)$$, :'bkp1'), 'not found', 'a driver cannot record a payment on an unassigned booking of their own operator');
reset role;
select test.login('fin1@demo.test');
select test.fails(format($$select public.verify_payment(%L, true, null)$$, :'pay2'), '', 'finance officer cannot verify another operator''s payment');
select test.fails(format($$select public.cancel_booking(%L, 'x')$$, :'bk1'), '', 'finance officers cannot dispatch or cancel bookings');
reset role;
select test.login('fleet1@demo.test');
select test.fails(format($$select public.set_driver_verification(%L, 'suspended', 'x')$$, :'drv2'), '', 'fleet manager cannot suspend another operator''s driver');
select test.fails(format($$select public.record_payment(%L, 5, 'cash', null, null, null)$$, :'bk1'), '', 'fleet managers cannot record payments');
reset role;

-- ---------------------------------------------------------------- roles cannot be self-assigned
select test.login('admin2@op2.test');
select test.fails($$update public.profiles set role = 'super_admin' where id = auth.uid()$$, 'permission denied', 'users cannot edit their own profile role');
select test.fails($$update public.tenant_memberships set role = 'operator_owner' where user_id = auth.uid()$$, 'permission denied', 'users cannot edit memberships directly');
select test.fails(format($$insert into public.tenant_memberships(tenant_id, user_id, role) values (%L, auth.uid(), 'operator_owner')$$, :'t1'), 'permission denied', 'users cannot add themselves to an operator');
select test.fails($$select public.set_member_role(auth.uid(), 'operator_owner')$$, 'own role', 'users cannot change their own role through the function');
select test.fails(format($$select public.set_member_role(test.uid(%L), 'operator_owner')$$, 'disp2@op2.test'),
  'Only an operator owner', 'an operator admin cannot create owners');
select test.fails(format($$select public.set_member_role(test.uid(%L), 'dispatcher')$$, 'owner2@op2.test'),
  'Only an operator owner', 'an operator admin cannot demote an owner');
select test.fails(format($$select public.set_member_role(test.uid(%L), 'dispatcher')$$, 'fin1@demo.test'),
  'not a member', 'an operator admin cannot change another operator''s staff');
select test.fails($$insert into public.platform_staff(user_id, role) values (auth.uid(), 'platform_owner')$$, 'permission denied', 'nobody can make themselves Zotkat staff');
select test.fails(format($$select public.set_member_role(test.uid(%L), 'operator_admin')$$, 'driver2@op2.test'),
  'Only staff roles', 'drivers cannot be turned into admins from the staff page');
select (public.set_member_role(test.uid('disp2@op2.test'), 'finance_officer', true, array[]::uuid[]) ->> 'role') as r \gset
select test.ok(:'r' = 'finance_officer', 'an operator admin can change a dispatcher to finance officer');
select (public.set_member_role(test.uid('disp2@op2.test'), 'dispatcher', true, array[:'loc2']::uuid[]) ->> 'role') as r \gset
select test.fails(format($$select public.set_member_role(test.uid(%L), 'dispatcher', true, array[%L]::uuid[])$$, 'disp2@op2.test', :'pom'),
  'Unknown location', 'dispatchers cannot be given another operator''s location');
select test.ok(jsonb_array_length(public.list_members()) = (select count(*) from public.tenant_memberships where tenant_id = :'t2'),
  'the staff list shows only this operator''s members');
reset role;
select test.ok((select role = 'dispatcher' from public.profiles p join auth.users u on u.id = p.id where u.email = 'disp2@op2.test'),
  'role changes are mirrored and audited');
select test.ok((select count(*) from public.audit_logs where table_name = 'tenant_memberships' and tenant_id = :'t2' and action = 'UPDATE') >= 2,
  'membership changes are in the operator''s audit log');
select test.login('disp2@op2.test');
select test.fails($$select public.list_members()$$, 'Not authorised', 'dispatchers cannot list staff');
reset role;

-- ---------------------------------------------------------------- settings per operator
select test.login('owner2@op2.test');
select public.set_setting('company_name', '"Op2 Rides"') is not null as x \gset
select public.set_setting('require_payment_before_dispatch', '1') is not null as x \gset
select test.ok((select value #>> '{}' from jsonb_to_recordset(public.get_settings()) as s(key text, value jsonb) where key = 'company_name') = 'Op2 Rides',
  'an operator sees its own settings');
select test.fails($$select public.set_setting('google_routes_daily_limit', '99999')$$, 'Not authorised', 'operators cannot change platform settings');
select test.try($$update public.settings set value = '1' where key = 'tenant_onboarding_enabled'$$);
select test.fails($$update public.tenant_settings set value = '"x"' where key = 'company_name'$$, 'permission denied', 'settings are changed through set_setting only');
select test.fails($$select public.set_setting('timezone', '"Mars/Olympus"')$$, 'Unknown time zone', 'time zone values are validated');
reset role;
select test.ok((select value #>> '{}' from public.settings where key = 'tenant_onboarding_enabled') = '0', 'operators cannot edit the platform catalogue directly');
select test.ok((select value #>> '{}' from public.tenant_settings where tenant_id = :'t1' and key = 'company_name') <> 'Op2 Rides'
               and (select value #>> '{}' from public.tenant_settings where tenant_id = :'t1' and key = 'require_payment_before_dispatch') = '0',
  'changing operator 2 settings leaves IsiFleets settings untouched');
select test.login('admin2@op2.test');
select test.fails($$select public.set_setting('require_mfa_for_admins', '1')$$, 'Only an operator owner', 'only owners change security settings');
reset role;
select test.anon_from('test-operator.mobility.zotkat.test');
select test.ok((public.get_booking_options() -> 'settings' ->> 'company_name') = 'Op2 Rides'
               and (public.get_booking_options() -> 'operator' ->> 'slug') = 'test-operator'
               and (select bool_and((l ->> 'id')::uuid = :'loc2') from jsonb_array_elements(public.get_booking_options() -> 'locations') l),
  'operator 2''s website shows only operator 2''s name, settings and locations');
reset role;
select test.anon_from('app.example.test');
select test.ok((public.get_booking_options() -> 'operator' ->> 'slug') = :'t1slug'
               and not exists (select 1 from jsonb_array_elements(public.get_booking_options() -> 'locations') l where (l ->> 'id')::uuid = :'loc2'),
  'unregistered addresses (the current app URL) keep serving IsiFleets');
reset role;
select test.anon_from('unverified.example.test');
select test.ok((public.get_booking_options() -> 'operator' ->> 'slug') <> 'test-operator', 'an unverified domain does not select an operator');
reset role;
select test.login('owner2@op2.test');
select public.set_setting('require_payment_before_dispatch', '0') is not null as x \gset
reset role;

-- ---------------------------------------------------------------- public (anonymous) access
select test.anon();
select test.fails('select * from public.bookings', 'permission denied', 'the public cannot read bookings');
select test.fails('select * from public.customers', 'permission denied', 'the public cannot read customers');
select test.fails('select * from public.tenant_settings', 'permission denied', 'the public cannot read operator settings');
select test.fails(format($$select public.cancel_booking(%L, 'x')$$, :'bk2'), '', 'the public cannot call staff functions');
select test.fails('select public.list_members()', 'permission denied', 'the public cannot list staff');
select test.fails('select public.platform_list_tenants()', 'permission denied', 'the public cannot call platform functions');
select test.fails($$select public._booking_json('x')$$, 'permission denied', 'internal helpers are not callable');
reset role;
select test.login('owner2@op2.test');
select test.fails(format($$select * from public.current_pricing_rule(%L)$$, :'pom'), 'permission denied', 'another operator''s pricing rules cannot be read by location id');
select test.fails(format($$select public.location_ride_types(%L)$$, :'pom'), 'permission denied', 'another operator''s fleet summary cannot be read by location id');
select test.fails(format($$select public.simulate_fare_v2(jsonb_build_object('location_id', %L, 'trip_km', 5))$$, :'pom'), 'Not authorised', 'another operator''s fares cannot be simulated');
reset role;
select test.anon();
reset role;
select test.anon_from('app.example.test');
select test.fails(format($$select public.get_booking_by_token(%L)$$, :'tok2'), 'another operator', 'tracking: an operator 2 booking cannot be opened through IsiFleets'' site');
select test.fails(format($$select public.nearby_cars(%L)$$, :'loc2'), 'another operator', 'nearby cars: another operator''s location is refused');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name', 'X', 'customer_phone', '72000011', 'pickup_location', 'aa', 'destination', 'bb', 'booking_type', 'scheduled', 'scheduled_at', %L))$$, :'loc2', (now() + interval '1 day')::text),
  'another operator', 'public booking into another operator''s location through the wrong site is refused');
select test.ok((public.get_booking_by_token(:'tok1') ->> 'reference') like 'IF-%', 'IsiFleets tracking links keep working');
reset role;
select test.anon_from('test-operator.mobility.zotkat.test');
select test.ok((public.get_booking_by_token(:'tok2') ->> 'reference') like 'TO-%', 'operator 2 tracking works on operator 2''s site');
select test.fails(format($$select public.get_booking_by_token(%L)$$, :'tok1'), 'another operator', 'an IsiFleets booking cannot be opened through operator 2''s site');
reset role;
select test.service();
select test.ok(public.quote_context(:'loc2', 'https://test-operator.mobility.zotkat.test') is not null, 'server quote context works for the right site');
select test.fails(format($$select public.quote_context(%L, 'https://app.example.test')$$, :'loc2'), 'another operator', 'server quote context refuses the wrong site');
reset role;

-- ---------------------------------------------------------------- storage
select test.login('admin@demo.test');
select test.fails(format($$insert into storage.objects(bucket_id, name) values ('payment-proofs', %L)$$, :'bk2' || '/proof.jpg'),
  'row-level security', 'storage: cannot upload a payment proof to another operator''s booking');
insert into storage.objects(bucket_id, name) values ('payment-proofs', :'bk1' || '/proof.jpg');
select test.ok(true, 'storage: staff can upload proofs for their own operator''s booking');
reset role;
select test.login('owner2@op2.test');
select test.ok((select count(*) from storage.objects where bucket_id = 'payment-proofs') = 0, 'storage: another operator''s payment proofs are invisible');
insert into storage.objects(bucket_id, name) values ('payment-proofs', :'bk2' || '/proof.jpg');
select test.fails(format($$insert into storage.objects(bucket_id, name) values ('vehicle-photos', %L)$$, :'veh1' || '/front.jpg'),
  'row-level security', 'storage: cannot upload photos for another operator''s vehicle');
insert into storage.objects(bucket_id, name) values ('vehicle-photos', :'veh2' || '/front.jpg');
reset role;
select test.login('fin1@demo.test');
select test.ok((select count(*) from storage.objects where bucket_id = 'payment-proofs') = 1, 'storage: finance officers see their own operator''s proofs only');
select test.fails(format($$insert into storage.objects(bucket_id, name) values ('vehicle-photos', %L)$$, :'veh1' || '/side.jpg'),
  'row-level security', 'storage: finance officers cannot upload vehicle photos');
reset role;
select test.login('fleet2@op2.test');
insert into storage.objects(bucket_id, name) values ('vehicle-photos', :'veh2' || '/side.jpg');
select test.ok(true, 'storage: fleet managers can upload their own operator''s vehicle photos');
reset role;

-- ---------------------------------------------------------------- realtime and table coverage
select test.ok((select count(*) from pg_publication_tables pt where pt.pubname = 'supabase_realtime' and pt.schemaname = 'public'
                and not (pt.tablename = any(public._tenant_tables()))) = 0,
  'realtime: every published table is operator-owned (realtime applies the same RLS as reads)');
select test.ok((select count(*) from unnest(public._tenant_tables()) t
                where not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = t
                                  and p.policyname = 'tenant_isolation' and p.permissive = 'RESTRICTIVE')) = 0,
  'every operator-owned table has the restrictive tenant isolation policy');
select test.ok((select string_agg(c.relname, ',') from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'public' and c.relkind = 'r'
                  and not (c.relname = any(public._tenant_tables()))
                  and c.relname not in ('tenants', 'tenant_domains', 'tenant_memberships', 'platform_staff', 'tenant_access_grants',
                                        'tenant_settings', 'jurisdictions', 'settings', 'profiles', 'google_api_usage', 'route_cache', 'public_request_log',
                                        'rate_limits')) is null,
  'every table is either operator-owned or a reviewed platform table');
select test.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity) = 0, 'row level security is on for every table');
select test.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace, unnest(array['anon', 'authenticated']) r
                where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
                  and (has_table_privilege(r, c.oid, 'TRUNCATE') or has_table_privilege(r, c.oid, 'TRIGGER')
                       or has_table_privilege(r, c.oid, 'REFERENCES'))) = 0,
  'API roles hold no TRUNCATE, TRIGGER or REFERENCES on any table (TRUNCATE would bypass row level security)');

-- ---------------------------------------------------------------- Zotkat support access (grants) and MFA
select test.login('owner2@op2.test');
select test.fails($$select public.grant_platform_access('stranger@demo.test', 'dispatcher', 2, 'help with setup')$$, 'not an active Zotkat staff', 'access can only be granted to Zotkat staff');
select test.fails($$select public.grant_platform_access('support@zotkat.test', 'operator_admin', 2, 'help with setup')$$, 'cannot be given', 'support staff cannot be given admin access');
select test.fails($$select public.grant_platform_access('support@zotkat.test', 'dispatcher', 500, 'help with setup')$$, 'up to', 'access is time-limited by the operator''s maximum');
select (public.grant_platform_access('support@zotkat.test', 'dispatcher', 2, 'Help set up the dispatch board') ->> 'grant_id') as g1 \gset
select (public.grant_platform_access('agent@zotkat.test', 'operator_admin', 4, 'Managed service: configure pricing') ->> 'grant_id') as g2 \gset
reset role;
select test.ok((select count(*) from public.audit_logs where table_name = 'tenant_access_grants' and tenant_id = :'t2') = 2,
  'support access grants are in the operator''s audit log');
select test.login('support@zotkat.test');
select test.ok(public.current_tenant_id() is null and (select count(*) from public.bookings) = 0, 'support staff without MFA get no operator access');
reset role;
select test.login_mfa('support@zotkat.test');
select test.ok(public.current_tenant_id() = :'t2' and public.current_tenant_role() = 'dispatcher', 'support staff with MFA work inside the operator that granted access');
select test.ok(test.foreign_rows(:'t2') = 0, 'support staff see nothing of other operators');
select test.ok((select count(*) from public.customers) = 0, 'support staff get no customer list (no unrestricted personal data)');
select test.ok((select count(*) from public.bookings) = 1, 'a dispatcher grant shows the operator''s dispatch board');
select test.fails($$select public.list_members()$$, 'Not authorised', 'support staff (dispatcher grant) cannot manage staff');
select test.ok((select count(*) from public.audit_logs) = 0, 'support staff cannot read audit logs');
reset role;
select test.login_mfa('agent@zotkat.test');
select test.ok(public.is_super_admin(), 'a managed-service agent works with the role the operator granted');
select test.fails(format($$select public.set_member_role(test.uid(%L), 'operator_admin')$$, 'disp2@op2.test'),
  'Zotkat support access cannot', 'granted staff cannot change roles');
select test.fails($$select public.grant_platform_access('support@zotkat.test', 'dispatcher', 2, 'self extend')$$, 'cannot grant', 'granted staff cannot grant access');
select test.fails($$select public.admin_authorise_account('create_user', 'dispatcher')$$, 'cannot manage accounts', 'granted staff cannot create logins');
select test.ok((select count(*) from public.audit_logs where actor_level = 'platform_grant') = 0, 'nothing done yet under the grant');
select public.set_setting('company_tagline', '"Configured by Zotkat"') is not null as x \gset
reset role;
select test.ok((select actor_level from public.audit_logs where table_name = 'tenant_settings' and new_data ->> 'key' = 'company_tagline'
                order by created_at desc limit 1) = 'platform_grant', 'work done under a grant is labelled as Zotkat access in the audit log');
update public.tenant_memberships set expires_at = now() - interval '1 minute' where grant_id = :'g2';
select test.login_mfa('agent@zotkat.test');
select test.ok(public.current_tenant_id() is null, 'expired access stops working');
reset role;
select test.login('owner2@op2.test');
select public.revoke_platform_access(:'g1') is not null as x \gset
select test.ok((select not (g ->> 'active')::boolean and g ->> 'revoked_at' is not null from jsonb_array_elements(public.list_platform_access()) g where g ->> 'id' = :'g1'),
  'the operator can see and revoke Zotkat access');
reset role;
select test.login_mfa('support@zotkat.test');
select test.ok(public.current_tenant_id() is null, 'revoked access stops immediately');
reset role;
select test.login('admin@demo.test');
select test.fails(format($$select public.revoke_platform_access(%L)$$, :'g1'), 'Not authorised', 'another operator cannot touch operator 2''s grants');
reset role;

-- operators can require MFA for their owners/admins
select test.login('owner2@op2.test');
select public.set_setting('require_mfa_for_admins', '1') is not null as x \gset
reset role;
select test.login('admin2@op2.test');
select test.ok(public.current_tenant_id() is null and (select count(*) from public.bookings) = 0, 'with MFA required, an admin without MFA has no access');
reset role;
select test.login_mfa('admin2@op2.test');
select test.ok(public.current_tenant_id() = :'t2', 'with MFA required, an admin with MFA has access');
reset role;
select test.login('disp2@op2.test');
select test.ok(public.current_tenant_id() = :'t2', 'MFA requirement applies to owners/admins only');
reset role;
select test.login_mfa('owner2@op2.test');
select public.set_setting('require_mfa_for_admins', '0') is not null as x \gset
reset role;

-- ---------------------------------------------------------------- platform functions
select test.login('admin@demo.test');
select test.fails('select public.platform_list_tenants()', 'Not authorised', 'an IsiFleets super admin is NOT a Zotkat platform admin');
reset role;
select test.login('support@zotkat.test');
select test.fails('select public.platform_list_tenants()', 'MFA', 'platform functions require MFA');
reset role;
select test.login_mfa('support@zotkat.test');
select test.ok(jsonb_array_length(public.platform_list_tenants()) = 2, 'platform staff with MFA see the operator list');
select test.ok(not (public.platform_list_tenants()::text ~ '@|67579990001'), 'the operator list carries no personal data');
select test.fails($$select public.platform_create_tenant('newco', 'New Co', 'NC')$$, 'Not authorised', 'support staff cannot create operators');
select test.fails($$select public.platform_set_staff('stranger@demo.test', 'platform_admin')$$, 'Not authorised', 'support staff cannot appoint platform staff');
select test.fails($$select public.set_setting('tenant_onboarding_enabled', '1')$$, 'Not authorised', 'support staff cannot change platform settings');
reset role;
select test.login_mfa('admin@demo.test');
select test.fails($$select public.platform_bootstrap_owner('admin@demo.test')$$, 'permission denied', 'nobody can make themselves platform owner through the API');
reset role;
select test.service();
select test.fails($$select public.platform_bootstrap_owner('nobody@nowhere.test')$$, 'No account', 'bootstrap needs an existing account');
reset role;
insert into auth.users(email) values ('unverified@zotkat.test');
select test.service();
select test.fails($$select public.platform_bootstrap_owner('unverified@zotkat.test')$$, 'not been verified', 'bootstrap needs a verified email');
select (public.platform_bootstrap_owner('owner1@demo.test') ->> 'role') as r \gset
select test.ok(:'r' = 'platform_owner', 'the service role can name the first platform owner once');
select test.fails($$select public.platform_bootstrap_owner('fin1@demo.test')$$, 'already exists', 'bootstrap cannot run twice');
reset role;
select test.ok((select role = 'operator_owner' from public.tenant_memberships m join auth.users u on u.id = m.user_id
                where u.email = 'owner1@demo.test' and m.tenant_id = :'t1'), 'platform ownership is separate from operator ownership');
select test.login('owner1@demo.test');
select test.fails('select public.platform_list_tenants()', 'MFA', 'the platform owner also needs MFA');
reset role;
select test.login_mfa('owner1@demo.test');
select test.fails($$select public.platform_create_tenant('newco', 'New Co', 'NC')$$, 'switched off', 'operator onboarding stays off until approved');
select test.fails($$select public.platform_create_tenant('newco2', 'New Co', 'IF')$$, 'switched off', 'even the owner cannot reuse the IF prefix (and onboarding is off)');
select test.fails(format($$select public.platform_set_tenant_status(%L, 'suspended')$$, :'t1'), 'cannot be suspended', 'the default operator cannot be suspended from the app');
select (public.platform_set_tenant_operating_model(:'t2', 'hybrid') ->> 'operating_model') as m \gset
select test.ok(:'m' = 'hybrid', 'the platform owner can set an operator''s operating model');
select test.fails(format($$select public.platform_set_tenant_operating_model(%L, 'franchise')$$, :'t2'), 'check constraint', 'operating models are limited to self_service / managed / hybrid');
select test.fails(format($$select public.platform_set_tenant_domain(%L, 'test-operator.mobility.zotkat.test', 'custom')$$, :'t1'),
  'another operator', 'a domain cannot be taken from another operator');
select test.fails($$select public.platform_set_staff('owner1@demo.test', 'platform_support')$$, 'own platform role', 'the platform owner cannot demote themselves');
reset role;
select test.ok((select count(*) from public.audit_logs where table_name in ('platform_staff', 'tenants') and actor_level in ('platform', 'system')) >= 2,
  'platform changes are audited at platform level');

-- ---------------------------------------------------------------- account management (admin-users)
select test.login('admin@demo.test');
select test.fails(format($$select public.admin_authorise_account('set_password', null, test.uid(%L))$$, 'admin2@op2.test'),
  'does not belong', 'an IsiFleets admin cannot reset an operator 2 password');
select test.fails(format($$select public.admin_authorise_account('set_password', null, test.uid(%L))$$, 'shared@both.test'),
  'shared with another', 'a login shared with another operator cannot be reset by one operator');
select test.fails(format($$select public.admin_authorise_account('set_password', null, test.uid(%L))$$, 'owner1@demo.test'),
  'shared with another', 'operator admins cannot reset a Zotkat staff password');
select test.fails($$select public.admin_authorise_account('create_user', 'operator_owner')$$, 'Only an operator owner', 'operator admins cannot create owners');
select test.ok((public.admin_authorise_account('create_user', 'super_admin') ->> 'tenant_id')::uuid = :'t1', 'new logins are created in the admin''s own operator');
select test.ok((public.admin_authorise_account('set_password', null, test.uid('wwk.disp@demo.test')) ->> 'role') = 'dispatcher',
  'admins can reset their own staff''s passwords');
reset role;
select test.login('wwk.disp@demo.test');
select test.fails($$select public.admin_authorise_account('create_user', 'dispatcher')$$, 'Only an operator owner or administrator', 'dispatchers cannot create logins');
reset role;
insert into auth.users(email) values ('newdriver@op2.test');
select test.service();
select (public._admin_add_member(:'t2', test.uid('newdriver@op2.test'), 'dispatcher',
        test.uid('owner2@op2.test'), 'New Disp', null, array[:'loc2', :'pom']::uuid[]) ->> 'role') as r \gset
reset role;
select test.ok((select count(*) from public.user_locations ul join auth.users u on u.id = ul.user_id where u.email = 'newdriver@op2.test') = 1,
  'new staff are only given locations of their own operator');
select test.login('admin2@op2.test');
select test.fails(format($$select public._admin_add_member(%L, auth.uid(), 'operator_owner', auth.uid())$$, :'t2'), 'permission denied',
  'the account-linking helper is server-only');
reset role;

-- a removed staff member is not brought back by an auth metadata change
reset role;
update public.tenant_memberships set is_active = false where user_id = test.uid('fin2@op2.test');
update auth.users set raw_app_meta_data = '{"role":"finance_officer","provider":"google"}' where email = 'fin2@op2.test';
select test.ok((select not is_active from public.tenant_memberships where user_id = test.uid('fin2@op2.test'))
               and (select role is null from public.profiles where id = test.uid('fin2@op2.test')),
  'a disabled account stays disabled when its sign-in metadata changes');

-- ---------------------------------------------------------------- integrity
select test.ok((select count(*) from public.tenant_integrity_report() where missing_tenant > 0 or cross_tenant_links > 0) = 0,
  'integrity clean after all cross-operator attempts');

select 'TENANT ISOLATION TESTS COMPLETE';
