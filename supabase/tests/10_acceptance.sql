-- =============================================================================
-- IsiDispatch acceptance tests (spec §22) — run with supabase/tests/run.sh
-- Executes as real API roles (anon / authenticated) so RLS is exercised.
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned

create schema test;
grant usage on schema test to anon, authenticated;

create function test.login(p_email text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', (select id::text from auth.users where email = p_email), false);
  perform set_config('request.jwt.claims', '', false);
  perform set_config('role', 'authenticated', false);
end $$;
-- Signed in with a second factor (MFA): the JWT carries aal2
create function test.login_mfa(p_email text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', (select id::text from auth.users where email = p_email), false);
  perform set_config('request.jwt.claims', json_build_object('sub', (select id from auth.users where email = p_email),
                     'role', 'authenticated', 'aal', 'aal2')::text, false);
  perform set_config('role', 'authenticated', false);
end $$;
-- Settings are per operator (Phase 2): change the default operator's value,
-- or the platform value for platform-scope keys.
create function test.set_setting(p_key text, p_value jsonb, p_tenant uuid default null) returns void language plpgsql as $$
begin
  if (select scope from public.settings where key = p_key) = 'platform' then
    update public.settings set value = p_value where key = p_key;
  else
    insert into public.tenant_settings(tenant_id, key, value)
    values (coalesce(p_tenant, (select id from public.tenants where is_default)), p_key, p_value)
    on conflict (tenant_id, key) do update set value = excluded.value;
  end if;
end $$;
create function test.anon(p_ip text default '203.0.113.10') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '', false);
  perform set_config('request.jwt.claims', '', false);
  perform set_config('request.headers', json_build_object('x-forwarded-for', p_ip)::text, false);
  perform set_config('role', 'anon', false);
end $$;
create function test.ok(p_cond boolean, p_msg text) returns void language plpgsql as $$
begin
  if p_cond is not true then raise exception 'ASSERTION FAILED: %', p_msg; end if;
  raise notice 'ok - %', p_msg;
end $$;
create function test.fails(p_sql text, p_pattern text, p_msg text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm ~* p_pattern then raise notice 'ok - % (rejected: %)', p_msg, sqlerrm; return; end if;
    raise exception 'ASSERTION FAILED: % — wrong error: %', p_msg, sqlerrm;
  end;
  raise exception 'ASSERTION FAILED: % — statement succeeded but should have failed', p_msg;
end $$;
grant execute on all functions in schema test to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Fixture users (would be created by the admin-users edge function)
-- ---------------------------------------------------------------------------
insert into auth.users(email, raw_app_meta_data, raw_user_meta_data) values
  ('admin@demo.test',  '{"role":"super_admin"}', '{"full_name":"[DEMO] Admin"}'),
  ('admin2@demo.test', '{"role":"super_admin"}', '{"full_name":"[DEMO] Admin Two"}'),
  ('wwk.disp@demo.test', '{"role":"dispatcher"}', '{"full_name":"[DEMO] Wewak Dispatcher"}'),
  ('pom.disp@demo.test', '{"role":"dispatcher"}', '{"full_name":"[DEMO] POM Dispatcher"}'),
  ('john@demo.test',  '{"role":"driver"}', '{"full_name":"[DEMO] Driver John"}'),
  ('mary@demo.test',  '{"role":"driver"}', '{"full_name":"[DEMO] Driver Mary"}'),
  ('peter@demo.test', '{"role":"driver"}', '{"full_name":"[DEMO] Driver Peter"}'),
  ('selfsignup@demo.test', '{}', '{"full_name":"Random signup"}');

insert into public.user_locations(user_id, location_id)
select u.id, l.id from auth.users u, public.locations l
where (u.email = 'wwk.disp@demo.test' and l.code = 'WWK') or (u.email = 'pom.disp@demo.test' and l.code = 'POM');

update public.drivers d set profile_id = u.id from auth.users u
where (d.full_name = '[DEMO] Driver John' and u.email = 'john@demo.test')
   or (d.full_name = '[DEMO] Driver Mary' and u.email = 'mary@demo.test')
   or (d.full_name = '[DEMO] Driver Peter' and u.email = 'peter@demo.test');
update public.drivers set availability = 'available';

select id as wwk from public.locations where code = 'WWK' \gset
select id as pom from public.locations where code = 'POM' \gset
select id as z_town from public.service_zones where location_id = :'wwk' and name = 'Town' \gset
select id as z_yaw from public.service_zones where location_id = :'wwk' and name = 'Yawasoro' \gset
select id as john from public.drivers where full_name = '[DEMO] Driver John' \gset
select id as mary from public.drivers where full_name = '[DEMO] Driver Mary' \gset
select id as peter from public.drivers where full_name = '[DEMO] Driver Peter' \gset
select id as w01 from public.vehicles where registration_number = 'DEMO-W01' \gset
select id as w02 from public.vehicles where registration_number = 'DEMO-W02' \gset
select test.ok((select role is null and not is_active from public.profiles p join auth.users u on u.id = p.id
                where u.email = 'selfsignup@demo.test'), 'self sign-up gets no role and no access');

-- ---------------------------------------------------------------------------
-- 1. Public customers in Wewak and Port Moresby submit bookings
-- ---------------------------------------------------------------------------
select test.anon();
select test.ok((public.get_booking_options() -> 'locations') @> '[{"code":"WWK"},{"code":"POM"}]', 'public options list both locations');
select test.ok((public.estimate_fare(:'wwk', :'z_yaw', :'z_town') ->> 'amount')::numeric = 25, 'zone fare estimate (bidirectional) K25');

select public.create_public_booking(jsonb_build_object(
  'location_id', :'wwk', 'customer_name', 'Demo Customer Wewak', 'customer_phone', '7123 4567',
  'pickup_location', 'Wewak Town market', 'pickup_zone_id', :'z_town', 'pickup_landmark', 'Near the BSP branch',
  'destination', 'Yawasoro', 'destination_zone_id', :'z_yaw', 'passengers', 2, 'booking_type', 'ride_now',
  'client_request_id', '11111111-1111-1111-1111-111111111111')) as wb \gset
select (:'wb'::jsonb ->> 'reference') as wref, (:'wb'::jsonb ->> 'tracking_token') as wtok \gset
select test.ok(:'wref' = 'IF-WWK-000001', 'Wewak reference format IF-WWK-000001');

-- retry with same client_request_id = same booking, no duplicate
select test.ok((public.create_public_booking(jsonb_build_object(
  'location_id', :'wwk', 'customer_name', 'Demo Customer Wewak', 'customer_phone', '+675 7123-4567',
  'pickup_location', 'Wewak Town market', 'destination', 'Yawasoro',
  'client_request_id', '11111111-1111-1111-1111-111111111111')) ->> 'reference') = :'wref',
  'retried submission returns the same booking (idempotent)');

select public.create_public_booking(jsonb_build_object(
  'location_id', :'pom', 'customer_name', 'Demo Customer POM', 'customer_phone', '72000001',
  'pickup_location', 'Boroko, near Food World', 'destination', 'Jacksons Airport',
  'booking_type', 'scheduled', 'scheduled_at', (now() + interval '1 day')::text)) as pb \gset
select test.ok((:'pb'::jsonb ->> 'reference') = 'IF-POM-000001', 'Port Moresby reference IF-POM-000001');

select test.fails($$select public.create_public_booking('{"website":"spam","location_id":"x"}')$$, 'could not be submitted', 'honeypot blocks bots');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name','A','customer_phone','12','pickup_location','aa','destination','bb'))$$, :'wwk'),
  'valid mobile', 'invalid phone rejected');
select test.fails(format($$select public.create_public_booking(jsonb_build_object('location_id', %L, 'customer_name','A','customer_phone','71111111','pickup_location','aa','destination','bb','booking_type','scheduled','scheduled_at', now()::text))$$, :'wwk'),
  '10 minutes', 'scheduled booking in the past rejected');
select public.create_public_booking(jsonb_build_object('location_id', :'wwk', 'customer_name','Fare Tamper','customer_phone','71111111',
  'pickup_location','aa','destination','bb','confirmed_fare',1)) as tamper \gset
select test.ok((select public.get_booking_by_token(:'wtok') ->> 'status') = 'pending', 'track page reads status via token');
select test.ok(public.get_booking_by_token('short') is null, 'bad token returns nothing');
select test.fails('select * from public.bookings', 'permission denied', 'anon cannot read bookings table');
select test.fails('select * from public.customers', 'permission denied', 'anon cannot read customers table');

-- rate limit: same IP floods
select set_config('test.pom', :'pom', false) is not null as x \gset
do $$ begin
  for i in 1..10 loop
    perform public.create_public_booking(jsonb_build_object(
      'location_id', current_setting('test.pom'), 'customer_name', 'Flood',
      'customer_phone', '7300000' || i, 'pickup_location', 'xx', 'destination', 'yy'));
  end loop;
  raise exception 'ASSERTION FAILED: rate limit not enforced';
exception when others then
  if sqlerrm !~ 'Too many' then raise; end if;
  raise notice 'ok - IP rate limit enforced (%)', sqlerrm;
end $$;
reset role;
-- discard flood bookings so they don't affect later counts
select count(*) from public.bookings where customer_name = 'Flood' \gset flood_
select test.ok(:flood_count = 0, 'rate-limited batch rolled back');
select test.ok((select confirmed_fare is null from public.bookings where reference = :'tamper'::jsonb ->> 'reference'),
  'customer-supplied confirmed fare is ignored server-side');
update public.bookings set status = 'cancelled', cancel_reason = 'test cleanup' where reference = :'tamper'::jsonb ->> 'reference';

-- ---------------------------------------------------------------------------
-- 2. Both bookings appear in the central dashboard; location scoping
-- ---------------------------------------------------------------------------
select test.login('admin@demo.test');
select test.ok((select count(*) from public.bookings where status <> 'cancelled') = 2, 'super admin sees bookings from all locations');
select test.ok((public.dashboard_summary() ->> 'pending')::int = 2, 'dashboard counts pending across locations');
reset role;
select test.login('wwk.disp@demo.test');
select test.ok((select count(*) from public.bookings where status <> 'cancelled') = 1 and (select reference from public.bookings where status <> 'cancelled') = :'wref',
  'Wewak dispatcher only sees Wewak bookings');
select id as wid from public.bookings where reference = :'wref' \gset
reset role;
select id as pid from public.bookings where reference = 'IF-POM-000001' \gset
select test.login('wwk.disp@demo.test');
select test.fails(format('select public.confirm_booking(%L, 50)', :'pid'), 'not found', 'Wewak dispatcher cannot touch POM booking');

-- ---------------------------------------------------------------------------
-- 3. Assignment only to eligible driver + vehicle in the same location
-- ---------------------------------------------------------------------------
select test.fails(format('select public.assign_booking(%L, %L)', :'wid', :'john'), 'Confirm the fare', 'fare must be confirmed before assignment');
select public.confirm_booking(:'wid', 25) is not null as x \gset
select test.ok((select status = 'confirmed' and confirmed_fare = 25 from public.bookings where id = :'wid'), 'dispatcher confirmed fare');
select test.fails(format('select public.assign_booking(%L, %L)', :'wid', :'peter'), 'not found|different operating location', 'cannot assign a Port Moresby driver to a Wewak booking');
select test.fails(format('select public.assign_booking(%L, %L, %L)', :'wid', :'john', :'w02'), 'assigned to another driver', 'cannot use a vehicle assigned to another driver');
select public.assign_booking(:'wid', :'john') is not null as x \gset
select test.ok((select status = 'assigned' and driver_id = :'john' and vehicle_id = :'w01' from public.bookings where id = :'wid'), 'booking assigned to John + DEMO-W01');

-- double assignment prevention: second booking to same driver
reset role;
select test.login('wwk.disp@demo.test');
select (public.create_staff_booking(jsonb_build_object(
  'location_id', :'wwk', 'source', 'phone', 'customer_name', 'Demo Phone Caller', 'customer_phone', '74445555',
  'pickup_location', 'Kreer market', 'destination', 'Wewak Town', 'confirmed_fare', 15))).id as phone_id \gset
select test.ok((select source = 'phone' and status = 'confirmed' from public.bookings where id = :'phone_id'), 'dispatcher created telephone booking');
select test.fails(format('select public.assign_booking(%L, %L)', :'phone_id', :'john'), 'not available|active trip', 'driver with a live job cannot be double-assigned');
select test.fails(format('select public.assign_booking(%L, %L, %L)', :'phone_id', :'mary', :'w01'), 'not available|assigned to another', 'vehicle with a live job cannot be double-assigned');
reset role;
-- even bypassing the function checks, the DB unique index blocks it
select test.fails(format($$update public.bookings set status='assigned', driver_id=%L, vehicle_id=%L where id=%L$$, :'john', :'w02', :'phone_id'),
  'uq_bookings_driver_live', 'database unique index prevents double assignment even for direct SQL');

-- ---------------------------------------------------------------------------
-- 4. Driver receives, declines → back to queue; accepts; completes; pays
-- ---------------------------------------------------------------------------
select test.login('john@demo.test');
select test.ok((select count(*) from public.notifications where type = 'booking_assigned') = 1, 'driver received assignment notification');
select test.ok((select count(*) from public.bookings) = 1, 'driver only sees own bookings');
select public.driver_respond(:'wid', false, 'Flat tyre') is not null as x \gset
reset role;
select test.ok((select status = 'confirmed' and driver_id is null from public.bookings where id = :'wid'), 'declined booking returns to dispatch queue');
select test.ok((select availability = 'available' from public.drivers where id = :'john'), 'driver released after decline');
select test.ok((select count(*) from public.booking_status_history where booking_id = :'wid' and event = 'declined' and driver_id = :'john') = 1,
  'decline recorded with driver + timestamp');

select test.login('wwk.disp@demo.test');
select public.assign_booking(:'wid', :'john') is not null as x \gset
reset role;
select test.login('john@demo.test');
select public.driver_respond(:'wid', true) is not null as x \gset
select test.fails(format($$select public.update_trip_status(%L, 'accepted')$$, :'wid'), 'Cannot change status', 'cannot move status backwards');
select public.update_trip_status(:'wid', 'driver_en_route') is not null as x \gset
select public.update_trip_status(:'wid', 'driver_arrived') is not null as x \gset
select test.ok((public.get_booking_by_token(:'wtok') ->> 'driver_name') = '[DEMO] Driver John', 'customer sees driver name');
select test.ok((public.get_booking_by_token(:'wtok') -> 'vehicle' ->> 'registration') = 'DEMO-W01', 'customer sees vehicle registration');
select test.ok(public.get_booking_by_token(:'wtok')::text !~ '67571000003', 'driver phone never exposed to customer');
select public.update_trip_status(:'wid', 'passenger_picked_up') is not null as x \gset
select public.update_trip_status(:'wid', 'trip_completed') is not null as x \gset
select test.ok((select status = 'trip_completed' and payment_status = 'unpaid' from public.bookings where id = :'wid'), 'trip completed, still unpaid');
select test.fails(format($$select public.record_payment(%L, 30, 'cash')$$, :'wid'), 'exceeds', 'cannot overpay beyond fare');
select test.fails(format($$select public.record_payment(%L, 10, 'bsp_pay')$$, :'wid'), 'reference', 'electronic payment needs a reference or proof');
select (public.record_payment(:'wid', 10, 'cash')).id as cash_pay \gset
select (public.record_payment(:'wid', 15, 'bsp_pay', 'BSP-REF-123')).id as bsp_pay \gset
select test.ok((select payment_status = 'awaiting_verification' and amount_paid = 10 from public.bookings where id = :'wid'),
  'electronic payment stays unverified; only cash counts');
-- driver restrictions
select test.fails(format($$update public.payments set amount = 1 where id = %L$$, :'cash_pay'), 'permission denied', 'driver cannot edit payments');
select test.fails(format($$delete from public.payments where id = %L$$, :'cash_pay'), 'permission denied', 'driver cannot delete payments');
select test.fails(format($$update public.bookings set confirmed_fare = 99 where id = %L$$, :'wid'), 'permission denied', 'driver cannot modify fares');
select test.fails(format($$select public.verify_payment(%L, true)$$, :'bsp_pay'), 'Only an administrator', 'driver cannot verify payments');
select test.fails(format($$insert into public.vehicle_assignments(driver_id, vehicle_id) values (%L, %L)$$, :'john', :'w02'), 'permission denied', 'driver cannot self-assign vehicles');
reset role;
select test.login('mary@demo.test');
select test.ok((select count(*) from public.payments) = 0, 'another driver cannot see John''s payments');
select test.ok((select count(*) from public.bookings) = 0, 'another driver cannot see John''s bookings');
reset role;

-- dispatcher cannot verify; admin verifies
select test.login('wwk.disp@demo.test');
select test.fails(format($$select public.verify_payment(%L, true)$$, :'bsp_pay'), 'Only an administrator', 'dispatcher cannot verify electronic payments');
select test.ok((select count(*) from public.revenue_allocations) = 0, 'dispatcher cannot see revenue allocations');
reset role;
select test.login('admin@demo.test');
select public.verify_payment(:'bsp_pay', true) is not null as x \gset
select test.ok((select payment_status = 'paid' and amount_paid = 25 from public.bookings where id = :'wid'), 'verified payment marks booking paid');
select test.ok((select gross_amount = 25 and management_fee_amount = 5 and owner_amount = 20 and management_fee_percent = 20
                from public.revenue_allocations where booking_id = :'wid'), 'revenue split K25 → K5 Isiway / K20 owner');
reset role;

-- historical splits unchanged when rate changes
update public.vehicles set management_fee_percent = 25 where id = :'w01';
select test.ok((select management_fee_amount = 5 from public.revenue_allocations where booking_id = :'wid'), 'historical split unchanged after rate update');
select test.fails(format($$update public.revenue_allocations set owner_amount = 0 where booking_id = %L$$, :'wid'), 'not permitted', 'revenue allocations are immutable (even for SQL)');
select test.fails(format($$delete from public.bookings where id = %L$$, :'wid'), 'cannot be deleted', 'completed bookings cannot be deleted');
select test.fails(format($$delete from public.payments where id = %L$$, :'cash_pay'), 'cannot be deleted', 'payments cannot be deleted');
update public.vehicles set management_fee_percent = 20 where id = :'w01';

-- ---------------------------------------------------------------------------
-- 5. Walk-in passenger registered by driver
-- ---------------------------------------------------------------------------
select test.login('mary@demo.test');
select public.create_walkin_booking(jsonb_build_object(
  'pickup_location', 'Moem barracks gate', 'destination', 'Wewak Town', 'fare', 20, 'payment_method', 'cash',
  'complete_now', true, 'client_request_id', '22222222-2222-2222-2222-222222222222')) is not null as x \gset
select test.ok((select source = 'walk_in' and status = 'trip_completed' and payment_status = 'paid' and reference like 'IF-WWK-%'
                from public.bookings where client_request_id = '22222222-2222-2222-2222-222222222222'), 'walk-in trip recorded, completed and paid');
select test.ok((public.driver_summary() ->> 'gross_sales')::numeric = 20 and (public.driver_summary() ->> 'cash_not_remitted')::numeric = 20,
  'walk-in included in driver sales and cash held');
select public.create_walkin_booking(jsonb_build_object(
  'pickup_location', 'Moem barracks gate', 'destination', 'Wewak Town', 'fare', 20, 'payment_method', 'cash',
  'complete_now', true, 'client_request_id', '22222222-2222-2222-2222-222222222222')) is not null as x \gset
select test.ok((select count(*) from public.bookings where source = 'walk_in') = 1, 'walk-in retry does not duplicate');
reset role;

-- ---------------------------------------------------------------------------
-- 6. Reports by location / driver / vehicle; cash remittance
-- ---------------------------------------------------------------------------
select test.login('admin@demo.test');
select test.ok((select gross_revenue = 45 and cash_collected = 30 and direct_payments = 15 and outstanding = 0
                from public.report_location_performance(current_date - 1, current_date + 1) where location_code = 'WWK'),
  'location report: gross K45, cash K30, direct K15, outstanding K0');
select test.ok((select sales = 25 and declined = 1 and accepted = 1 and assigned = 2
                from public.report_driver_performance(current_date - 1, current_date + 1, :'wwk') where driver_id = :'john'),
  'driver report: assigned 2, accepted 1, declined 1, sales K25');
select test.ok((select gross_revenue = 25 and management_fees = 5 and owner_allocation = 20
                from public.report_vehicle_revenue(current_date - 1, current_date + 1) where vehicle_id = :'w01'), 'vehicle revenue report');
select test.ok((public.dashboard_summary(:'wwk') ->> 'outstanding_cash')::numeric = 30, 'outstanding driver cash K30');
select public.mark_cash_remitted(array(select id from public.payments where collection = 'driver_cash')) as remitted \gset
select test.ok(:remitted = 2 and (public.dashboard_summary(:'wwk') ->> 'outstanding_cash')::numeric = 0, 'cash remittance recorded');
-- expenses and owner net balance
insert into public.expenses(vehicle_id, category, amount, expense_date, description, recorded_by)
values (:'w01', 'fuel', 5, current_date, '[DEMO] fuel', auth.uid());
select test.ok((select owner_net_balance = 15 from public.report_vehicle_revenue(current_date - 1, current_date + 1) where vehicle_id = :'w01'),
  'owner net balance = owner allocation − expenses');
select test.ok((select count(*) from public.audit_logs where table_name = 'payments') >= 3, 'payment changes are audit-logged');
select test.ok((select count(*) from public.audit_logs where table_name = 'bookings' and action = 'UPDATE') > 0, 'booking changes are audit-logged');
-- self-verification guard
select (public.create_staff_booking(jsonb_build_object('location_id', :'pom', 'customer_name', 'Corp Demo', 'customer_phone', '76660000',
  'pickup_location', 'Waigani', 'destination', 'Town', 'confirmed_fare', 40, 'source', 'corporate'))).id as corp \gset
select (public.record_payment(:'corp', 40, 'bank_transfer', 'TT-1')).id as tt \gset
select test.fails(format($$select public.verify_payment(%L, true)$$, :'tt'), 'different administrator', 'admin cannot verify own recorded payment');
reset role;
select test.login('admin2@demo.test');
select test.fails(format($$select public.verify_payment(%L, false)$$, :'tt'), 'reason', 'rejection needs a reason');
select public.verify_payment(:'tt', false, 'Not received in bank') is not null as x \gset
select test.ok((select payment_status = 'unpaid' from public.bookings where id = :'corp'), 'rejected payment leaves booking unpaid');
reset role;

-- ---------------------------------------------------------------------------
-- 7. Cancellation and customer self-cancel
-- ---------------------------------------------------------------------------
select test.anon();
select test.ok((public.cancel_booking_by_token(:'pb'::jsonb ->> 'tracking_token', 'Plans changed') ->> 'status') = 'cancelled', 'customer can cancel pending booking via token');
reset role;
select test.login('wwk.disp@demo.test');
select test.fails(format($$select public.cancel_booking(%L, '')$$, :'phone_id'), 'reason', 'cancellation needs a reason');
select public.cancel_booking(:'phone_id', 'Customer no-show') is not null as x \gset
select test.fails(format($$select public.cancel_booking(%L, 'again')$$, :'phone_id'), 'already', 'cannot cancel twice');
reset role;

select 'ACCEPTANCE TESTS COMPLETE';
