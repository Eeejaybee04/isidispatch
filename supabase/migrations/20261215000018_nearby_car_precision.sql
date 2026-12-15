-- Free cars on the customer map: snap positions to an adjustable grid (default
-- about 300 m) instead of 0.01° (~1.1 km). Exact idle positions stay private:
-- every car in the same grid square is shown once, at the square's centre.
insert into public.settings(key, value, description, is_public) values
  ('nearby_car_precision_m', '300',
   'Free cars on the customer map are shown on a grid of this size (metres) so exact waiting spots stay private. Minimum 100.', false)
on conflict (key) do nothing;

create or replace function public.nearby_cars(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with g as (select greatest(public.setting_num('nearby_car_precision_m', 300), 100) / 111320.0 as step),
  cells as (
    select distinct
           round((floor(dl.lat / g.step) + 0.5) * g.step, 5) as lat,
           round((floor(dl.lng / (g.step / cos(radians(dl.lat))::numeric)) + 0.5) * (g.step / cos(radians(dl.lat))::numeric), 5) as lng
    from public.drivers d
    join public.driver_locations dl on dl.driver_id = d.id
    cross join g
    where d.location_id = p_location and d.availability = 'available' and d.is_active and d.verification_status = 'approved'
      and dl.recorded_at > now() - make_interval(secs => public.setting_num('driver_gps_stale_seconds', 120)::int)
      and not exists (select 1 from public.bookings b where b.driver_id = d.id
                      and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up'))
  )
  select jsonb_build_object('count', (select count(*) from cells),
           'cells', coalesce((select jsonb_agg(jsonb_build_object('lat', lat, 'lng', lng)) from cells), '[]'::jsonb))
$$;
revoke execute on function public.nearby_cars(uuid) from public;
grant execute on function public.nearby_cars(uuid) to anon, authenticated, service_role;
