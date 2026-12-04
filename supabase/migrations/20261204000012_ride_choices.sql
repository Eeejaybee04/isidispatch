-- =============================================================================
-- Ride choices for the map-first booking flow:
--   * get_booking_options lists the vehicle types each location actually runs
--     (active, not out of service) with their largest seat count, so customers
--     only see rides IsiFleets can supply;
--   * public bookings record the customer's intended payment method.
-- =============================================================================
create or replace function public.location_ride_types(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('category', category, 'seats', seats, 'vehicles', n)
                            order by array_position(array['sedan','suv','ute','van','minibus','other']::text[], category::text)), '[]'::jsonb)
  from (select category, max(seating_capacity) seats, count(*) n
        from public.vehicles
        where location_id = p_location and status not in ('inactive', 'out_of_service')
        group by category) t
$$;

create or replace function public.get_booking_options()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'locations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'code', l.code, 'name', l.name, 'province', l.province,
        'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp,
        'operating_hours', l.operating_hours, 'is_open_now', public.is_location_open(l.id, now()),
        'center_lat', l.center_lat, 'center_lng', l.center_lng,
        'distance_pricing', coalesce((select r.is_enabled from public.current_pricing_rule(l.id) r), false),
        'ride_types', public.location_ride_types(l.id),
        'zones', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name) order by z.sort_order, z.name)
                           from public.service_zones z where z.location_id = l.id and z.is_active), '[]'::jsonb)
      ) order by l.sort_order, l.name)
      from public.locations l where l.is_active), '[]'::jsonb),
    'settings', coalesce((select jsonb_object_agg(key, value) from public.settings where is_public), '{}'::jsonb)
  )
$$;

-- Wrap the existing public booking to also store the intended payment method.
create or replace function public.create_public_booking_v2(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_res jsonb; v_method text := nullif(p ->> 'payment_method', '');
begin
  if v_method is not null and v_method not in ('cash','bank_transfer','bsp_pay','eftpos','corporate_account','other') then
    perform public._err('Unknown payment method');
  end if;
  v_res := public.create_public_booking(p - 'payment_method');
  if v_method is not null and not coalesce((v_res ->> 'duplicate')::boolean, false) then
    update public.bookings set intended_payment_method = v_method::public.payment_method
     where reference = v_res ->> 'reference' and intended_payment_method is null;
  end if;
  return v_res;
end $$;

revoke execute on function public.location_ride_types(uuid), public.create_public_booking_v2(jsonb) from public;
grant execute on function public.location_ride_types(uuid) to anon, authenticated, service_role;
grant execute on function public.create_public_booking_v2(jsonb) to anon, authenticated, service_role;
grant execute on function public.get_booking_options() to anon, authenticated, service_role;
