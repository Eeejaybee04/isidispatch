-- =============================================================================
-- IsiDispatch — DEMONSTRATION DATA ONLY
-- Every record here is fictional and prefixed/marked "[DEMO]".
-- Do NOT run this in production. Remove with: supabase/demo_cleanup.sql
-- =============================================================================

-- Demo service zones
insert into public.service_zones(location_id, name, description, sort_order)
select l.id, z.name, '[DEMO] zone', z.ord
from public.locations l
join (values
  ('POM', 'Town', 1), ('POM', 'Boroko', 2), ('POM', 'Waigani', 3), ('POM', 'Gordons', 4),
  ('POM', 'Gerehu', 5), ('POM', 'Airport (Jacksons)', 6), ('POM', 'Edai Town', 7),
  ('WWK', 'Town', 1), ('WWK', 'Yawasoro', 2), ('WWK', 'Airport (Boram)', 3), ('WWK', 'Kreer', 4), ('WWK', 'Moem', 5)
) as z(code, name, ord) on z.code = l.code
on conflict (location_id, name) do nothing;

-- Demo fares (illustrative only — administrators must configure real fares)
insert into public.fare_rules(location_id, fare_type, name, pickup_zone_id, destination_zone_id, amount, notes)
select l.id, f.ftype::public.fare_type, f.name,
       (select id from public.service_zones where location_id = l.id and name = f.pz),
       (select id from public.service_zones where location_id = l.id and name = f.dz),
       f.amount, '[DEMO] illustrative fare'
from public.locations l
join (values
  ('WWK', 'zone_to_zone', 'Town ⇄ Yawasoro', 'Town', 'Yawasoro', 25.00),
  ('WWK', 'airport_transfer', 'Town ⇄ Airport', 'Town', 'Airport (Boram)', null),
  ('WWK', 'zone_to_zone', 'Town ⇄ Kreer', 'Town', 'Kreer', 15.00),
  ('POM', 'airport_transfer', 'Edai Town ⇄ Airport', 'Edai Town', 'Airport (Jacksons)', null),
  ('POM', 'zone_to_zone', 'Boroko ⇄ Waigani', 'Boroko', 'Waigani', null),
  ('POM', 'zone_to_zone', 'Town ⇄ Boroko', 'Town', 'Boroko', 30.00)
) as f(code, ftype, name, pz, dz, amount) on f.code = l.code;

update public.fare_rules set fare_type = 'custom_quote' where amount is null and fare_type = 'zone_to_zone';

insert into public.fare_rules(location_id, fare_type, name, amount, notes)
select id, 'minimum', 'Minimum fare', 10.00, '[DEMO] illustrative minimum' from public.locations;

-- Demo owners
insert into public.vehicle_owners(full_name, phone, notes) values
  ('[DEMO] Owner Kila Investments', '67570000001', '[DEMO]'),
  ('[DEMO] Owner Sepik Holdings',  '67570000002', '[DEMO]');

-- Demo vehicles
insert into public.vehicles(location_id, owner_id, registration_number, make, model, year, colour, category, seating_capacity,
                            registration_expiry, insurance_expiry, notes)
select l.id, o.id, v.reg, v.make, v.model, v.yr, v.colour, v.cat::public.vehicle_category, v.seats,
       current_date + 300, current_date + 300, '[DEMO]'
from (values
  ('POM', '[DEMO] Owner Kila Investments', 'DEMO-P01', 'Toyota', 'Corolla', 2019, 'White', 'sedan', 4),
  ('POM', '[DEMO] Owner Kila Investments', 'DEMO-P02', 'Toyota', 'Hiace', 2018, 'Silver', 'van', 12),
  ('WWK', '[DEMO] Owner Sepik Holdings', 'DEMO-W01', 'Toyota', 'RAV4', 2017, 'Blue', 'suv', 4),
  ('WWK', '[DEMO] Owner Sepik Holdings', 'DEMO-W02', 'Nissan', 'Navara', 2020, 'Grey', 'ute', 4)
) as v(code, owner, reg, make, model, yr, colour, cat, seats)
join public.locations l on l.code = v.code
join public.vehicle_owners o on o.full_name = v.owner
on conflict (tenant_id, registration_number) do nothing;

-- Demo drivers (no login yet — link via Admin → Drivers → "Create login")
insert into public.drivers(location_id, full_name, phone, licence_number, licence_expiry, notes, verification_status)
select l.id, d.name, d.phone, d.lic, current_date + 400, '[DEMO]', 'approved'
from (values
  ('POM', '[DEMO] Driver Peter', '67571000001', 'DEMO-L-001'),
  ('POM', '[DEMO] Driver Grace', '67571000002', 'DEMO-L-002'),
  ('WWK', '[DEMO] Driver John',  '67571000003', 'DEMO-L-003'),
  ('WWK', '[DEMO] Driver Mary',  '67571000004', 'DEMO-L-004')
) as d(code, name, phone, lic)
join public.locations l on l.code = d.code;

-- Demo driver ⇄ vehicle assignments
insert into public.vehicle_assignments(driver_id, vehicle_id, notes)
select d.id, v.id, '[DEMO]'
from (values ('[DEMO] Driver Peter', 'DEMO-P01'), ('[DEMO] Driver Grace', 'DEMO-P02'),
             ('[DEMO] Driver John', 'DEMO-W01'), ('[DEMO] Driver Mary', 'DEMO-W02')) as x(driver, reg)
join public.drivers d on d.full_name = x.driver
join public.vehicles v on v.registration_number = x.reg;

-- Demo contact numbers (replace with official IsiFleets numbers)
update public.tenant_settings set value = '"67570000000"' where key = 'company_whatsapp' and value = 'null'::jsonb
   and tenant_id = (select id from public.tenants where is_default);
update public.tenant_settings set value = '"+675 7000 0000"' where key = 'company_phone' and value = 'null'::jsonb
   and tenant_id = (select id from public.tenants where is_default);
update public.locations set operating_hours = '{}'::jsonb;
