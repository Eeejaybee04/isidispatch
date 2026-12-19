-- Google Maps usage guard: route memory and daily limit
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned
reset role;
select test.anon();
select test.fails($$select public.google_usage_take('routes', 1)$$, 'permission denied', 'the public cannot touch the Google allowance');
select test.fails($$select * from public.route_cache$$, 'permission denied', 'the public cannot read cached routes');
reset role;
select test.service();
select test.ok(public.route_cache_get('k1') is null, 'unknown trip is not cached');
select public.route_cache_put('k1', '{"tripKm": 8.4, "polyline": "abc"}') is null as x \gset
select test.ok((public.route_cache_get('k1') ->> 'tripKm')::numeric = 8.4, 'a trip''s road distance is remembered');
reset role;
update public.route_cache set created_at = now() - interval '25 hours' where cache_key = 'k1';
select test.service();
select test.ok(public.route_cache_get('k1') is null, 'remembered routes expire after route_cache_hours');
reset role;
update public.settings set value = '12' where key = 'google_routes_daily_limit';
delete from public.google_api_usage;
select test.service();
select test.ok(public.google_usage_take('routes', 10), 'calls within the daily limit are allowed');
select test.ok(not public.google_usage_take('route_matrix', 3), 'a call that would pass the daily limit is refused');
select test.ok(not public.google_usage_take('routes', 5), 'later calls over the limit that day are refused too');
select public.google_usage_hit('routes') is null as x \gset
reset role;
select test.ok((select sum(units) = 10 and sum(refused) = 2 and sum(cache_hits) = 1 from public.google_api_usage), 'usage, refusals and cache savings are counted');
select test.ok((select count(*) from public.notifications where type = 'google_limit') = (select count(*) from public.profiles where is_active and role = 'super_admin'),
  'administrators are told once when the limit is reached');
select test.login('admin@demo.test');
select test.ok((select count(*) from public.google_api_usage) >= 1, 'administrators can see Google usage');
reset role;
select test.login('wwk.disp@demo.test');
select test.ok((select count(*) from public.google_api_usage) = 0, 'dispatchers cannot see Google usage');
reset role;
update public.settings set value = '2000' where key = 'google_routes_daily_limit';
delete from public.google_api_usage;
select 'GOOGLE USAGE TESTS COMPLETE';
