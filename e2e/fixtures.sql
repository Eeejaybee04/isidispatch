-- E2E fixture accounts ([DEMO]) — same as created by the admin-users edge function.
insert into auth.users(id, email, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-4000-8000-000000000001', 'admin@demo.test', '{"role":"super_admin"}', '{"full_name":"[DEMO] Admin"}'),
  ('00000000-0000-4000-8000-000000000002', 'wwk.disp@demo.test', '{"role":"dispatcher"}', '{"full_name":"[DEMO] Wewak Dispatcher"}'),
  ('00000000-0000-4000-8000-000000000003', 'john@demo.test', '{"role":"driver"}', '{"full_name":"[DEMO] Driver John"}'),
  ('00000000-0000-4000-8000-000000000004', 'mary@demo.test', '{"role":"driver"}', '{"full_name":"[DEMO] Driver Mary"}');
insert into public.user_locations(user_id, location_id)
select '00000000-0000-4000-8000-000000000002', id from public.locations where code = 'WWK';
update public.drivers set profile_id = '00000000-0000-4000-8000-000000000003', availability = 'available' where full_name = '[DEMO] Driver John';
update public.drivers set profile_id = '00000000-0000-4000-8000-000000000004', availability = 'available' where full_name = '[DEMO] Driver Mary';
update public.locations set contact_whatsapp = '67570000000', contact_phone = '67570000000';
