-- =============================================================================
-- Pay in the app before the driver sets off (runs after 22_driver_selection.sql:
-- reuses Test Town 'TST', vehicle TST-001 and driver Ana)
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned

reset role;
select id as tst from public.locations where code = 'TST' \gset
select id as tveh from public.vehicles where registration_number = 'TST-001' \gset
select id as ana from public.drivers where full_name = 'Ana Applicant' \gset
update public.drivers set licence_expiry = current_date + 300, verification_status = 'approved' where id = :'ana';

create function test.ana_ready() returns void language plpgsql as $$
begin
  update public.drivers set availability = 'available' where full_name = 'Ana Applicant';
  insert into public.driver_locations(driver_id, lat, lng, recorded_at)
  select id, -9.01, 147.01, now() from public.drivers where full_name = 'Ana Applicant'
  on conflict (driver_id) do update set recorded_at = now();
end $$;

-- a booking that chose Ana and pays by p_method; returns create_public_booking_v2's result
create function test.ana_booking(p_phone text, p_method text) returns jsonb language plpgsql as $$
declare q jsonb; r jsonb;
  v_loc uuid := (select id from public.locations where code = 'TST');
  v_drv uuid := (select id from public.drivers where full_name = 'Ana Applicant');
  v_veh uuid := (select id from public.vehicles where registration_number = 'TST-001');
begin
  perform test.ana_ready();
  perform test.service();
  q := test.driver_quote(v_loc, v_drv, v_veh);
  reset role;
  perform test.anon('203.0.113.' || right(p_phone, 2));
  r := public.create_public_booking_v2(jsonb_build_object('location_id', v_loc,
    'customer_name', 'Pay Rider', 'customer_phone', p_phone, 'pickup_location', 'Pin A', 'pickup_lat', -9.0, 'pickup_lng', 147.0,
    'destination', 'Pin B', 'payment_method', p_method, 'fare_quote_id', q ->> 'quote_id'));
  reset role;
  return r;
end $$;

create function test.ana_accepts(p_ref text) returns text language plpgsql as $$
declare s text; v_id uuid := (select id from public.bookings where reference = p_ref);
begin
  perform test.login('ana@demo.test');
  s := (public.driver_respond(v_id, true)).status;
  reset role;
  return s;
end $$;

-- ---------------------------------------------------------------- switched off (default)
select test.ok(public._setting_text('online_payment_provider', '?') = 'none', 'online payments are off by default');
select test.ana_booking('72550001', 'card') as off1 \gset
select test.ok(not (:'off1'::jsonb ->> 'pay_online')::boolean, 'with payments off, a card booking works as before');
select test.ana_accepts(:'off1'::jsonb ->> 'reference') as s \gset
select test.service();
select test.fails(format($$select public.payment_open_intent(%L)$$, :'off1'::jsonb ->> 'tracking_token'), 'not available', 'no payment can be opened while switched off');
reset role;
select test.login('ana@demo.test');
select (public.update_trip_status((select id from public.bookings where reference = :'off1'::jsonb ->> 'reference'), 'driver_en_route')).status as s \gset
select test.ok(:'s' = 'driver_en_route', 'driver sets off as before when online payment is off');
reset role;
select test.login('admin@demo.test');
select (public.cancel_booking((select id from public.bookings where reference = :'off1'::jsonb ->> 'reference'), 'test done')).status as s \gset
reset role;

-- ---------------------------------------------------------------- test mode on
update public.settings set value = '"sandbox"' where key = 'online_payment_provider';
select test.anon();
select test.ok((public.get_booking_options() -> 'settings' ->> 'online_payment_provider') = 'sandbox', 'the booking site can see that test mode is on');
select test.fails('select * from public.payment_intents', 'permission denied', 'the public cannot read payment attempts');
select test.fails($$select public.payment_open_intent('x')$$, 'permission denied', 'the public cannot open payments directly (only the payments service)');
reset role;

select test.ana_booking('72550002', 'card') as p1 \gset
select :'p1'::jsonb ->> 'tracking_token' as t1 \gset
select id as b1 from public.bookings where reference = :'p1'::jsonb ->> 'reference' \gset
select test.ok((:'p1'::jsonb ->> 'pay_online')::boolean and (:'p1'::jsonb ->> 'status') = 'assigned', 'card booking is marked pay-before-dispatch');
select test.service();
select test.fails(format($$select public.payment_open_intent(%L)$$, :'t1'), 'wait for the driver', 'no payment is taken before the driver accepts (no refunds on declines)');
reset role;

select test.ana_accepts(:'p1'::jsonb ->> 'reference') as s \gset
select test.ok((select payment_due_at between now() + interval '4 minutes' and now() + interval '6 minutes' from public.bookings where id = :'b1'),
  'accepting starts a 5-minute payment window');
select test.login('ana@demo.test');
select test.fails(format($$select public.update_trip_status(%L, 'driver_en_route')$$, :'b1'), 'payment to be confirmed', 'driver cannot set off before the customer pays');
select test.ok((select pay_before_dispatch and payment_due_at is not null from public.bookings where id = :'b1'), 'driver can see the booking is waiting for payment');
reset role;
select test.anon();
select public.get_booking_by_token(:'t1') as tr \gset
select test.ok((:'tr'::jsonb ->> 'pay_online')::boolean and (:'tr'::jsonb ->> 'payment_test_mode')::boolean
           and (:'tr'::jsonb ->> 'payment_due_at') is not null and (:'tr'::jsonb ->> 'can_cancel')::boolean,
  'tracking page shows pay now, TEST MODE, the deadline and lets the customer cancel');
reset role;

-- open, reuse, wrong amount, then paid
select test.service();
select public.payment_open_intent(:'t1') as i1 \gset
select public.payment_open_intent(:'t1') as i1b \gset
select test.ok((:'i1'::jsonb ->> 'intent_id') = (:'i1b'::jsonb ->> 'intent_id') and (:'i1'::jsonb ->> 'is_sandbox')::boolean
           and (:'i1'::jsonb ->> 'amount')::numeric = (select confirmed_fare from public.bookings where id = :'b1'),
  'one open attempt per booking, for the agreed fare, marked sandbox');
select public.payment_set_checkout((:'i1'::jsonb ->> 'intent_id')::uuid, 'SBX-1', '/pay/test/x') is null as x \gset
select public.payment_confirm((:'i1'::jsonb ->> 'intent_id')::uuid, 'sandbox', 'SBX-1', 1.00) as bad \gset
reset role;
select test.ok((:'bad'::jsonb ->> 'status') = 'failed' and (select payment_status = 'unpaid' from public.bookings where id = :'b1')
           and exists (select 1 from public.notifications where type = 'payment_problem' and booking_id = :'b1'),
  'a wrong amount from the provider is not accepted and staff are alerted');
select test.service();
select test.fails(format($$select public.payment_confirm(%L, 'bsp', 'X', 1)$$, :'i1'::jsonb ->> 'intent_id'), 'Unknown payment', 'a provider cannot confirm another provider''s payment');
select public.payment_open_intent(:'t1') as i2 \gset
select test.ok((:'i2'::jsonb ->> 'intent_id') <> (:'i1'::jsonb ->> 'intent_id'), 'customer can try again after a failed attempt');
select public.payment_confirm((:'i2'::jsonb ->> 'intent_id')::uuid, 'sandbox', 'SBX-2', (:'i2'::jsonb ->> 'amount')::numeric) as ok1 \gset
select public.payment_confirm((:'i2'::jsonb ->> 'intent_id')::uuid, 'sandbox', 'SBX-2', (:'i2'::jsonb ->> 'amount')::numeric) as ok2 \gset
reset role;
select test.ok((:'ok1'::jsonb ->> 'status') = 'succeeded' and (:'ok2'::jsonb ->> 'duplicate')::boolean
           and (select count(*) from public.payments where booking_id = :'b1') = 1,
  'confirmation is recorded once even if the provider repeats it');
select test.ok((select payment_status = 'paid' and payment_due_at is null from public.bookings where id = :'b1')
           and (select status = 'verified' and is_sandbox and gateway_provider = 'sandbox' and recorded_by is null
                       and collection = 'company_account' and notes like 'SANDBOX%' from public.payments where booking_id = :'b1'),
  'booking is paid; the payment is verified, company-collected and clearly marked SANDBOX');
select test.ok((select count(*) from public.notifications n join public.drivers d on d.profile_id = n.user_id
                where d.id = :'ana' and n.type = 'payment_received' and n.booking_id = :'b1') = 1, 'driver is told the customer has paid');
select test.fails(format($$update public.payments set gateway_reference = 'changed' where booking_id = %L$$, :'b1'), 'cannot be modified', 'gateway payment details cannot be edited');
select test.service();
select test.fails(format($$select public.payment_open_intent(%L)$$, :'t1'), 'already paid', 'a paid booking cannot be charged twice');
reset role;
select test.login('ana@demo.test');
select (public.update_trip_status(:'b1', 'driver_en_route')).status as s \gset
select test.ok(:'s' = 'driver_en_route', 'after payment the driver sets off');
select test.fails(format($$select public.payment_confirm(%L, 'sandbox', 'X', 1)$$, :'i2'::jsonb ->> 'intent_id'), 'permission denied', 'drivers cannot confirm payments');
reset role;
select test.login('admin@demo.test');
select (public.cancel_booking(:'b1', 'test done')).status as s \gset
reset role;
select test.ok(exists (select 1 from public.notifications where type = 'refund_needed' and booking_id = :'b1'),
  'cancelling a booking paid online tells staff a refund is needed');

-- provider notifications are processed once
select test.service();
select public.payment_log_event('sandbox', 'evt-1', null, '{"a":1}') as e1 \gset
select public.payment_log_event('sandbox', 'evt-1', null, '{"a":1}') as e2 \gset
reset role;
select test.ok(:'e1'::boolean and not :'e2'::boolean, 'repeated provider notifications are ignored');

-- ---------------------------------------------------------------- not paid in time
select test.ana_booking('72550003', 'card') as p3 \gset
select id as b3 from public.bookings where reference = :'p3'::jsonb ->> 'reference' \gset
select test.ana_accepts(:'p3'::jsonb ->> 'reference') as s \gset
select test.service();
select public.payment_open_intent(:'p3'::jsonb ->> 'tracking_token') as i3 \gset
reset role;
update public.bookings set payment_due_at = now() - interval '1 second' where id = :'b3';
select test.service();
select test.fails(format($$select public.payment_open_intent(%L)$$, :'p3'::jsonb ->> 'tracking_token'), 'run out', 'no new payment after the deadline');
select public.expire_unpaid_bookings() as n \gset
reset role;
select test.ok(:'n'::int = 1 and (select status = 'cancelled' and cancel_reason like 'Payment was not received%' from public.bookings where id = :'b3')
           and (select availability = 'available' from public.drivers where id = :'ana')
           and (select status = 'expired' from public.payment_intents where id = (:'i3'::jsonb ->> 'intent_id')::uuid),
  'unpaid booking is cancelled after the window and the driver is freed');
select test.service();
select public.payment_confirm((:'i3'::jsonb ->> 'intent_id')::uuid, 'sandbox', 'LATE', (:'i3'::jsonb ->> 'amount')::numeric) as late \gset
reset role;
select test.ok((select count(*) from public.payments where booking_id = :'b3') = 1
           and exists (select 1 from public.notifications where type = 'refund_needed' and booking_id = :'b3'),
  'money that arrives late is still recorded and flagged for refund');

-- ---------------------------------------------------------------- customer cancels while paying
select test.ana_booking('72550004', 'card') as p4 \gset
select test.ana_accepts(:'p4'::jsonb ->> 'reference') as s \gset
select test.anon();
select test.ok((public.cancel_booking_by_token(:'p4'::jsonb ->> 'tracking_token', 'Changed my mind') ->> 'status') = 'cancelled',
  'customer can cancel while the driver waits for payment');
reset role;
select test.ok((select availability = 'available' from public.drivers where id = :'ana'), 'driver is freed when the customer cancels');

-- ---------------------------------------------------------------- staff waive
select test.ana_booking('72550005', 'card') as p5 \gset
select id as b5 from public.bookings where reference = :'p5'::jsonb ->> 'reference' \gset
select test.ana_accepts(:'p5'::jsonb ->> 'reference') as s \gset
select test.login('admin@demo.test');
select test.fails(format($$select public.waive_prepayment(%L, '')$$, :'b5'), 'Give a reason', 'waiving online payment needs a reason');
select (public.waive_prepayment(:'b5', 'Customer will pay cash')).pay_before_dispatch as w \gset
reset role;
select test.login('ana@demo.test');
select (public.update_trip_status(:'b5', 'driver_en_route')).status as s \gset
select test.ok(not :'w'::boolean and :'s' = 'driver_en_route', 'staff can let a booking go ahead without online payment');
reset role;
select test.login('admin@demo.test');
select (public.cancel_booking(:'b5', 'test done')).status as s \gset
reset role;

-- cash is untouched by online payment
select test.ana_booking('72550006', 'cash') as p6 \gset
select test.ok(not (:'p6'::jsonb ->> 'pay_online')::boolean, 'cash bookings never wait for online payment');
select test.login('admin@demo.test');
select (public.cancel_booking((select id from public.bookings where reference = :'p6'::jsonb ->> 'reference'), 'test done')).status as s \gset
reset role;

-- ---------------------------------------------------------------- cashless option
update public.settings set value = '0' where key = 'cash_bookings_allowed';
select test.ana_ready();
select test.service();
select test.driver_quote(:'tst', :'ana', :'tveh') as q7 \gset
reset role;
select test.anon('203.0.113.77');
select test.fails(format($$select public.create_public_booking_v2(jsonb_build_object('location_id', %L, 'customer_name', 'Cash', 'customer_phone', '72550007', 'pickup_location', 'A', 'destination', 'B', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'payment_method', 'cash', 'fare_quote_id', %L))$$, :'tst', :'q7'::jsonb ->> 'quote_id'),
  'cashless', 'when cashless, app bookings cannot choose cash');
reset role;
update public.settings set value = '1' where key = 'cash_bookings_allowed';
update public.settings set value = '"none"' where key = 'online_payment_provider';

select 'ONLINE PAYMENT TESTS COMPLETE';
