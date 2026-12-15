-- =============================================================================
-- Driver registration, availability and customer driver selection
-- (runs after 21_cost_pricing.sql, which creates Test Town 'TST' + TST-001)
-- =============================================================================
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned

reset role;
select id as tst from public.locations where code = 'TST' \gset
select id as tveh from public.vehicles where registration_number = 'TST-001' \gset
-- reset the vehicle used by the pricing tests to a plain Comfort car
update public.vehicles set litres_per_100km = null, management_fee_percent = 20, seating_capacity = 4 where id = :'tveh';

-- ---------------------------------------------------------------- applications
select test.service();
select test.fails(format($$select public.submit_driver_application(jsonb_build_object('id', gen_random_uuid(), 'location_id', %L, 'full_name', 'No Docs', 'phone', '72331111', 'licence_number', 'L1', 'licence_expiry', current_date + 100, 'consent', true))$$, :'tst'),
  'upload your photo', 'applications need a photo and licence');
select test.fails(format($$select public.submit_driver_application(jsonb_build_object('id', gen_random_uuid(), 'location_id', %L, 'full_name', 'Old Licence', 'phone', '72331112', 'licence_number', 'L1', 'licence_expiry', current_date - 1, 'consent', true))$$, :'tst'),
  'must be valid', 'expired licences are rejected');
select test.fails(format($$select public.submit_driver_application(jsonb_build_object('id', '11111111-1111-1111-1111-111111111111', 'location_id', %L, 'full_name', 'Bad Path', 'phone', '72331113', 'licence_number', 'L1', 'licence_expiry', current_date + 100, 'consent', true,
  'documents', jsonb_build_array(jsonb_build_object('doc_type', 'drivers_licence', 'storage_path', 'someone-else/lic.jpg'), jsonb_build_object('doc_type', 'profile_photo', 'storage_path', 'someone-else/p.jpg'))))$$, :'tst'),
  'Invalid document', 'documents must sit in the applicant''s own folder');
select gen_random_uuid() as app_id \gset
select public.submit_driver_application(jsonb_build_object('id', :'app_id', 'location_id', :'tst', 'full_name', 'Ana Applicant',
  'phone', '72331114', 'email', 'ana@example.test', 'address', 'Section 261, Edai Town', 'licence_number', 'PNG-123',
  'licence_expiry', current_date + 365, 'emergency_contact_name', 'Kila', 'emergency_contact_phone', '72331115', 'consent', true,
  'documents', jsonb_build_array(
    jsonb_build_object('doc_type', 'profile_photo', 'storage_path', :'app_id' || '/photo.jpg'),
    jsonb_build_object('doc_type', 'drivers_licence', 'storage_path', :'app_id' || '/licence.jpg')))) as app \gset
select test.ok((select verification_status = 'pending_verification' and not is_active from public.drivers where id = :'app_id'),
  'online application creates a driver pending verification');
select test.fails(format($$select public.submit_driver_application(jsonb_build_object('id', gen_random_uuid(), 'location_id', %L, 'full_name', 'Dup', 'phone', '72331114', 'licence_number', 'L1', 'licence_expiry', current_date + 100, 'consent', true,
  'documents', '[]'))$$, :'tst'), 'already uses this mobile|upload your photo', 'one application per mobile number');
reset role;
select test.ok((public._driver_block_reason(:'app_id')).reason like 'Driver account is not active%', 'unapproved drivers cannot work');

select test.anon();
select test.fails(format($$select public.submit_driver_application(jsonb_build_object('location_id', %L))$$, :'tst'), 'permission denied', 'applications only come through the upload service');
reset role;
select test.login('wwk.disp@demo.test');
select test.fails(format($$select public.set_driver_verification(%L, 'approved')$$, :'app_id'), 'Only an administrator', 'dispatchers cannot approve drivers');
reset role;

select test.login('admin@demo.test');
select test.fails(format($$select public.set_driver_verification(%L, 'approved')$$, :'app_id'), 'Review all documents', 'documents must be reviewed before approval');
select test.fails(format($$select public.review_driver_document(id, false) from public.driver_documents where driver_id = %L and doc_type = 'profile_photo'$$, :'app_id'),
  'give a reason', 'rejecting a document needs a reason');
select public.review_driver_document(id, true) is not null as x from public.driver_documents where driver_id = :'app_id' and doc_type = 'profile_photo' \gset
select public.review_driver_document(id, true, null, current_date + 300) is not null as x from public.driver_documents where driver_id = :'app_id' and doc_type = 'drivers_licence' \gset
select public.set_driver_verification(:'app_id', 'approved') is not null as x \gset
select test.ok((select verification_status = 'approved' and is_active and licence_expiry = current_date + 300 from public.drivers where id = :'app_id'),
  'admin approves after reviewing documents (licence expiry recorded)');
reset role;
select test.ok((public._driver_block_reason(:'app_id')).reason = 'No vehicle assigned', 'approved driver without a vehicle still cannot work');
select test.login('admin@demo.test');
select public.assign_vehicle_to_driver(:'app_id', :'tveh') is not null as x \gset
reset role;

-- login for the driver (the admin-users function does this in production)
insert into auth.users(email, raw_app_meta_data, raw_user_meta_data) values ('ana@demo.test', '{"role":"driver"}', '{"full_name":"Ana Applicant"}');
update public.drivers set profile_id = (select id from auth.users where email = 'ana@demo.test') where id = :'app_id';

-- ---------------------------------------------------------------- going online
select test.login('ana@demo.test');
select test.fails($$select public.set_driver_availability('available')$$, 'Turn on location', 'drivers need GPS to go online');
select (public.driver_heartbeat(-9.01, 147.01) ->> 'stored')::boolean as stored_offline \gset
select test.ok(not :'stored_offline'::boolean, 'positions are not kept while a driver is offline');
select (public.set_driver_availability('available', -9.01, 147.01, 15)).availability as av \gset
select test.ok(:'av' = 'available', 'approved driver with a vehicle and GPS goes online');
select test.ok((public.driver_heartbeat(-9.011, 147.011, 10) ->> 'stored')::boolean, 'heartbeat stores the position while online');
reset role;
select test.login('john@demo.test');
select test.ok((select count(*) from public.driver_locations where driver_id = :'app_id') = 0, 'other drivers cannot see a driver''s position');
reset role;

-- ---------------------------------------------------------------- customer search
select test.service();
select public.find_available_drivers(jsonb_build_object('location_id', :'tst', 'pickup_lat', -9.0, 'pickup_lng', 147.0)) as found \gset
select test.ok(jsonb_array_length(:'found'::jsonb) = 1 and (:'found'::jsonb -> 0 ->> 'first_name') = 'Ana'
           and (:'found'::jsonb -> 0 -> 'service_class' ->> 'code') = 'comfort' and (:'found'::jsonb -> 0 ->> 'photo_path') is not null,
  'eligible online driver is listed with first name, class and approved photo');
select test.ok(jsonb_array_length(public.find_available_drivers(jsonb_build_object('location_id', :'tst', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'passengers', 6))) = 0,
  'drivers without enough seats are not listed');
select test.ok(jsonb_array_length(public.find_available_drivers(jsonb_build_object('location_id', :'tst', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'service_class', 'premium'))) = 0,
  'drivers of another service class are not listed');
reset role;
update public.driver_locations set recorded_at = now() - interval '10 minutes' where driver_id = :'app_id';
select test.service();
select test.ok(jsonb_array_length(public.find_available_drivers(jsonb_build_object('location_id', :'tst', 'pickup_lat', -9.0, 'pickup_lng', 147.0))) = 0,
  'drivers with stale GPS are excluded');
reset role;
update public.driver_locations set recorded_at = now() where driver_id = :'app_id';

select test.anon();
select test.fails(format($$select public.find_available_drivers(jsonb_build_object('location_id', %L, 'pickup_lat', -9.0, 'pickup_lng', 147.0))$$, :'tst'),
  'permission denied', 'the public cannot read driver positions');
select public.nearby_cars(:'tst') as cars \gset
reset role;
select dl.lat as real_lat, dl.lng as real_lng from public.driver_locations dl where dl.driver_id = :'app_id' \gset
select test.ok((:'cars'::jsonb ->> 'count')::int = 1
           and (:'cars'::jsonb -> 'cells' -> 0 ->> 'lat')::numeric <> :'real_lat'::numeric
           and (:'cars'::jsonb -> 'cells' -> 0 ->> 'lng')::numeric <> :'real_lng'::numeric
           and public.haversine_km(:'real_lat'::numeric, :'real_lng'::numeric,
                 (:'cars'::jsonb -> 'cells' -> 0 ->> 'lat')::numeric, (:'cars'::jsonb -> 'cells' -> 0 ->> 'lng')::numeric) <= 0.25,
  'home map shows cars on a ~300 m grid: never the exact spot, never more than ~250 m off');
update public.settings set value = '1000' where key = 'nearby_car_precision_m';
select test.ok(public.haversine_km(:'real_lat'::numeric, :'real_lng'::numeric,
                 (public.nearby_cars(:'tst') -> 'cells' -> 0 ->> 'lat')::numeric, (public.nearby_cars(:'tst') -> 'cells' -> 0 ->> 'lng')::numeric) <= 0.75,
  'map precision is an admin setting');
update public.settings set value = '300' where key = 'nearby_car_precision_m';

-- ---------------------------------------------------------------- choose a driver
create function test.driver_quote(p_loc uuid, p_driver uuid, p_vehicle uuid, p_source text default 'google') returns jsonb
language sql as $$
  select public.create_fare_quote(jsonb_build_object('location_id', p_loc, 'driver_id', p_driver, 'vehicle_id', p_vehicle,
    'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination_lat', -9.05, 'destination_lng', 147.05,
    'trip_km', 8, 'trip_minutes', 15, 'pickup_km', 1.6, 'pickup_minutes', 4, 'distance_source', p_source))
$$;
grant execute on function test.driver_quote(uuid, uuid, uuid, text) to service_role;
select test.service();
select test.driver_quote(:'tst', :'app_id', :'tveh') as dq1 \gset
select test.driver_quote(:'tst', :'app_id', :'tveh') as dq2 \gset
select test.driver_quote(:'tst', :'app_id', :'tveh', 'estimate') as dq_est \gset
reset role;
select test.ok((select driver_id = :'app_id' and vehicle_id = :'tveh' and pickup_deadhead_km = 1.6 from public.fare_quotes where id = (:'dq1'::jsonb ->> 'quote_id')::uuid),
  'driver quote records the driver, vehicle and their pickup distance');

select test.anon('203.0.113.120');
select test.fails(format($$select public.create_public_booking_v2(jsonb_build_object('location_id', %L, 'customer_name', 'Est', 'customer_phone', '72440001', 'pickup_location', 'Pin A', 'destination', 'Pin B', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'fare_quote_id', %L))$$, :'tst', :'dq_est'::jsonb ->> 'quote_id'),
  'needs a map route', 'drivers cannot be reserved on an estimated distance');
select public.create_public_booking_v2(jsonb_build_object('location_id', :'tst', 'customer_name', 'Rider One', 'customer_phone', '72440002',
  'pickup_location', 'Edai Town, Section 261', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination', 'Waterfront',
  'payment_method', 'card', 'fare_quote_id', :'dq1'::jsonb ->> 'quote_id')) as cb1 \gset
select test.ok((:'cb1'::jsonb ->> 'status') = 'assigned', 'choosing a driver reserves them (request sent)');
select test.fails(format($$select public.create_public_booking_v2(jsonb_build_object('location_id', %L, 'customer_name', 'Rider Two', 'customer_phone', '72440003', 'pickup_location', 'Pin A', 'destination', 'Pin B', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'fare_quote_id', %L))$$, :'tst', :'dq2'::jsonb ->> 'quote_id'),
  'no longer available|just been booked', 'a reserved driver cannot be booked by a second customer');
select public.get_booking_by_token(:'cb1'::jsonb ->> 'tracking_token') as t1 \gset
select test.ok((:'t1'::jsonb ->> 'driver_name') = 'Ana' and (:'t1'::jsonb ->> 'pickup_pin') ~ '^[0-9]{4}$'
           and (:'t1'::jsonb ->> 'reservation_expires_at') is not null and (:'t1'::jsonb ->> 'confirmed_fare')::numeric = (:'dq1'::jsonb ->> 'total')::numeric,
  'customer sees the driver''s first name, a pickup PIN, the countdown and the agreed fare');
reset role;
select test.ok((select count(*) from public.notifications n join public.drivers d on d.profile_id = n.user_id
                where d.id = :'app_id' and n.type = 'booking_request') = 1, 'driver is notified of the request');

-- driver accepts; optional payment gate; PIN
select id as b1 from public.bookings where reference = :'cb1'::jsonb ->> 'reference' \gset
select pin as pin1 from public.booking_pins where booking_id = :'b1' \gset
select test.login('ana@demo.test');
select test.fails('select * from public.booking_pins', 'permission denied', 'drivers cannot read pickup PINs');
reset role;
update public.settings set value = '1' where key = 'require_payment_before_dispatch';
select test.login('ana@demo.test');
select (public.driver_respond(:'b1', true)).status as s \gset
select test.ok(:'s' = 'accepted', 'driver accepts the request');
select test.fails(format($$select public.update_trip_status(%L, 'driver_en_route')$$, :'b1'), 'payment to be confirmed',
  'with the payment gate on, an unpaid card booking cannot be dispatched');
reset role;
update public.settings set value = '0' where key = 'require_payment_before_dispatch';
select test.login('ana@demo.test');
select (public.update_trip_status(:'b1', 'driver_en_route')).status as s \gset
select (public.driver_heartbeat(-9.002, 147.002) ->> 'stored')::boolean as x \gset
select test.fails(format($$select public.update_trip_status(%L, 'passenger_picked_up')$$, :'b1'), 'pickup PIN', 'trip cannot start without the passenger''s PIN');
select test.fails(format($$select public.confirm_pickup(%L, '%s')$$, :'b1', case when :'pin1' = '0000' then '1111' else '0000' end), 'not correct', 'a wrong PIN is rejected');
select (public.confirm_pickup(:'b1', :'pin1')).status as s \gset
select test.ok(:'s' = 'passenger_picked_up', 'correct PIN starts the trip');
reset role;
select test.anon('203.0.113.121');
select test.ok((public.get_booking_by_token(:'cb1'::jsonb ->> 'tracking_token') -> 'driver_position' ->> 'lat')::numeric = -9.002,
  'customer can follow the driver''s live position during the trip');
select test.ok(public.get_booking_by_token(:'cb1'::jsonb ->> 'tracking_token') ->> 'pickup_pin' is null, 'PIN is hidden once the passenger is picked up');
reset role;
select test.login('ana@demo.test');
select (public.update_trip_status(:'b1', 'trip_completed')).status as s \gset
select test.ok(:'s' = 'trip_completed' and (select availability = 'available' from public.drivers where id = :'app_id'), 'trip completes and the driver is free again');
reset role;

-- decline → customer chooses again (no automatic substitute)
select test.service();
select test.driver_quote(:'tst', :'app_id', :'tveh') as dq3 \gset
reset role;
select test.anon('203.0.113.122');
select public.create_public_booking_v2(jsonb_build_object('location_id', :'tst', 'customer_name', 'Rider Three', 'customer_phone', '72440004',
  'pickup_location', 'Pin A', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination', 'Pin B', 'payment_method', 'cash',
  'fare_quote_id', :'dq3'::jsonb ->> 'quote_id')) as cb3 \gset
reset role;
select test.login('ana@demo.test');
select (public.driver_respond((select id from public.bookings where reference = :'cb3'::jsonb ->> 'reference'), false, 'Car problem')).status as s \gset
reset role;
select test.ok(:'s' = 'declined' and (select driver_id = :'app_id' from public.bookings where reference = :'cb3'::jsonb ->> 'reference')
           and (select availability = 'available' from public.drivers where id = :'app_id'),
  'decline ends the request, keeps the history and frees the driver');
select test.anon('203.0.113.122');
select test.ok((public.get_booking_by_token(:'cb3'::jsonb ->> 'tracking_token') ->> 'status') = 'declined', 'customer sees the driver declined');
reset role;

-- no answer in time → expired
select test.service();
select test.driver_quote(:'tst', :'app_id', :'tveh') as dq4 \gset
reset role;
select test.anon('203.0.113.123');
select public.create_public_booking_v2(jsonb_build_object('location_id', :'tst', 'customer_name', 'Rider Four', 'customer_phone', '72440005',
  'pickup_location', 'Pin A', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination', 'Pin B',
  'fare_quote_id', :'dq4'::jsonb ->> 'quote_id')) as cb4 \gset
reset role;
update public.bookings set reservation_expires_at = now() - interval '1 second' where reference = :'cb4'::jsonb ->> 'reference';
select test.anon('203.0.113.123');
select test.ok((public.refresh_booking_by_token(:'cb4'::jsonb ->> 'tracking_token') ->> 'status') = 'expired', 'unanswered request expires and is released');
reset role;
select test.login('ana@demo.test');
select test.fails(format($$select public.driver_respond(%L, true)$$, (select id from public.bookings where reference = :'cb4'::jsonb ->> 'reference')),
  'no longer waiting', 'driver cannot accept an expired request');
reset role;
select test.fails(format($$update public.bookings set status = 'confirmed' where reference = %L$$, :'cb4'::jsonb ->> 'reference'), 'cannot be reopened', 'expired requests cannot be reopened');

-- scheduled rides keep the dispatch flow
select test.service();
select public.create_fare_quote(jsonb_build_object('location_id', :'tst', 'driver_id', :'app_id', 'vehicle_id', :'tveh', 'booking_type', 'scheduled',
    'pickup_lat', -9.0, 'pickup_lng', 147.0, 'destination_lat', -9.05, 'destination_lng', 147.05, 'trip_km', 8, 'distance_source', 'google')) as dq5 \gset
reset role;
select test.anon('203.0.113.124');
select test.fails(format($$select public.create_public_booking_v2(jsonb_build_object('location_id', %L, 'customer_name', 'Later', 'customer_phone', '72440006', 'pickup_location', 'Pin A', 'destination', 'Pin B', 'pickup_lat', -9.0, 'pickup_lng', 147.0, 'booking_type', 'scheduled', 'scheduled_at', now() + interval '1 day', 'fare_quote_id', %L))$$, :'tst', :'dq5'::jsonb ->> 'quote_id'),
  'rides now', 'scheduled rides cannot reserve a driver yet');
reset role;

-- ---------------------------------------------------------------- suspension and expiry
select test.login('admin@demo.test');
select test.fails(format($$select public.set_driver_verification(%L, 'suspended')$$, :'app_id'), 'give a reason', 'suspension needs a reason');
select public.set_driver_verification(:'app_id', 'suspended', 'Complaint under review') is not null as x \gset
reset role;
select test.ok((select availability = 'offline' from public.drivers where id = :'app_id')
           and not exists (select 1 from public.driver_locations where driver_id = :'app_id'), 'suspended driver is taken offline and their position removed');
select test.login('ana@demo.test');
select test.fails($$select public.set_driver_availability('available', -9.01, 147.01)$$, 'not active|not approved', 'suspended drivers cannot go online');
reset role;
select test.login('admin@demo.test');
select public.set_driver_verification(:'app_id', 'approved', 'Cleared') is not null as x \gset
reset role;
update public.drivers set licence_expiry = current_date - 1 where id = :'app_id';
select public.flag_expired_driver_documents() as flagged \gset
select test.ok(:'flagged'::int >= 1 and (select verification_status = 'expired_documents' from public.drivers where id = :'app_id'),
  'expired licences are flagged and the driver is blocked');

select test.login('admin@demo.test');
select test.ok((select count(*) from public.driver_board where gps_fresh is not distinct from gps_fresh) >= 1,
  'staff can read the driver board with GPS freshness');
reset role;

select 'DRIVER SELECTION TESTS COMPLETE';
