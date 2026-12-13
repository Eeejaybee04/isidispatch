-- =============================================================================
-- 1. Pricing: share the driver's daily depot ⇄ city commute across trips.
--    Instead of charging each customer for the full drive from the depot
--    (e.g. Edai Town), a small "commute share" is added to every fare:
--        commute share = commute round-trip km × cost per km ÷ trips per day
--    The round trip defaults to 2 × depot→city-centre distance × road factor.
--    Charging depot → pickup per trip becomes opt-in (charge_pickup_from_depot).
--    The return trip for OUT-OF-TOWN destinations is still charged.
-- 2. Customer payment choices: Visa card, mobile/internet banking, Kina Bank QR,
--    BSP payment link, cash — with IsiFleets' payment details in public settings.
-- 3. Booking options show this month's fuel prices; tracking shows the payment choice.
-- =============================================================================
alter table public.pricing_rules
  add column charge_pickup_from_depot boolean not null default false,
  add column commute_round_trip_km numeric(8,2) check (commute_round_trip_km >= 0),   -- null = automatic
  add column commute_trips_per_day numeric(6,2) not null default 10 check (commute_trips_per_day > 0);

create or replace function public.compute_fare(
  p_location uuid, p_category public.vehicle_category, p_trip_km numeric, p_trip_minutes numeric,
  p_pickup_deadhead_km numeric, p_return_km numeric, p_out_of_town boolean,
  p_rule_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  r public.pricing_rules;
  v_cat text := coalesce(p_category, 'sedan')::text;
  v_fuel_type public.fuel_type;
  v_fuel public.fuel_prices;
  v_l100 numeric;
  v_fuel_km numeric; v_cost_km numeric;
  v_trip numeric; v_time numeric;
  v_pickup_billable numeric; v_return_billable numeric; v_deadhead numeric;
  v_commute_km numeric; v_commute numeric; v_loc public.locations;
  v_sub numeric; v_cont numeric; v_margin numeric; v_raw numeric; v_rounded numeric; v_cap numeric; v_total numeric;
  v_capped boolean := false; v_min_applied boolean := false;
begin
  if p_rule_id is not null then select * into r from public.pricing_rules where id = p_rule_id;
  else r := public.current_pricing_rule(p_location); end if;
  if r.id is null then perform public._err('Distance pricing is not configured for this location'); end if;
  if not r.is_enabled then perform public._err('Distance pricing is switched off for this location'); end if;
  if p_trip_km is null or p_trip_km < 0 then perform public._err('Invalid trip distance'); end if;

  v_fuel_type := coalesce(r.fuel_types ->> v_cat, r.fuel_types ->> 'other', 'petrol')::public.fuel_type;
  v_l100 := coalesce((r.consumption ->> v_cat)::numeric, (r.consumption ->> 'other')::numeric);
  if v_l100 is null then perform public._err('No fuel consumption configured for ' || v_cat); end if;
  v_fuel := public.current_fuel_price(p_location, v_fuel_type);
  if v_fuel.id is null then perform public._err('No ' || v_fuel_type || ' price recorded for this location yet'); end if;

  v_fuel_km := v_fuel.price_per_litre * v_l100 / 100;
  v_cost_km := v_fuel_km + r.running_cost_per_km;

  v_trip := p_trip_km * v_cost_km;
  v_time := coalesce(p_trip_minutes, 0) * r.per_minute;
  -- Depot → pickup is charged per trip only when the location opts in;
  -- otherwise drivers' daily Edai ⇄ city commute is shared across the day's trips.
  v_pickup_billable := case when r.charge_pickup_from_depot
    then greatest(coalesce(p_pickup_deadhead_km, 0) - r.free_pickup_km, 0) else 0 end;
  select * into v_loc from public.locations where id = p_location;
  v_commute_km := coalesce(r.commute_round_trip_km,
    case when v_loc.depot_lat is not null and v_loc.center_lat is not null
         then 2 * public.haversine_km(v_loc.depot_lat, v_loc.depot_lng, v_loc.center_lat, v_loc.center_lng) * r.road_factor
         else 0 end);
  v_commute := v_commute_km * v_cost_km / r.commute_trips_per_day;
  v_return_billable := case when p_out_of_town and r.charge_return_out_of_town then coalesce(p_return_km, 0) else 0 end;
  v_deadhead := (v_pickup_billable + v_return_billable) * v_cost_km * r.deadhead_charge_pct / 100;

  v_sub := r.flag_fall + v_trip + v_time + v_deadhead + v_commute;
  v_cont := v_sub * r.contingency_pct / 100;
  v_margin := (v_sub + v_cont) * r.margin_pct / 100;
  v_raw := v_sub + v_cont + v_margin;
  if v_raw < r.minimum_fare then v_raw := r.minimum_fare; v_min_applied := true; end if;
  v_rounded := ceil(v_raw / r.round_to) * r.round_to;

  v_total := v_rounded;
  if r.apply_regulated_cap then
    v_cap := round(r.cap_flag_fall + r.cap_per_km * p_trip_km, 2);
    if v_total > v_cap then v_total := v_cap; v_capped := true; end if;
  end if;

  return jsonb_build_object(
    'total', round(v_total, 2),
    'pricing_rule_id', r.id,
    'vehicle_category', v_cat,
    'fuel', jsonb_build_object('type', v_fuel_type, 'price_per_litre', v_fuel.price_per_litre,
                               'effective_from', v_fuel.effective_from, 'source', v_fuel.source,
                               'litres_per_100km', v_l100),
    'fuel_cost_per_km', round(v_fuel_km, 4),
    'cost_per_km', round(v_cost_km, 4),
    'trip_km', round(p_trip_km, 2), 'trip_minutes', p_trip_minutes,
    'pickup_deadhead_km', round(coalesce(p_pickup_deadhead_km, 0), 2),
    'billable_pickup_km', round(v_pickup_billable, 2),
    'out_of_town', coalesce(p_out_of_town, false),
    'return_km', round(v_return_billable, 2),
    'commute_km', round(v_commute_km, 2), 'commute_trips_per_day', r.commute_trips_per_day,
    'lines', jsonb_build_array(
      jsonb_build_object('key', 'flag_fall', 'label', 'Flag-fall', 'amount', round(r.flag_fall, 2)),
      jsonb_build_object('key', 'trip', 'label', 'Trip distance', 'amount', round(v_trip, 2)),
      jsonb_build_object('key', 'time', 'label', 'Trip time', 'amount', round(v_time, 2)),
      jsonb_build_object('key', 'deadhead', 'label', 'Driver travel from depot / return', 'amount', round(v_deadhead, 2)),
      jsonb_build_object('key', 'commute', 'label', 'Driver commute share (depot ⇄ city)', 'amount', round(v_commute, 2)),
      jsonb_build_object('key', 'contingency', 'label', 'Unforeseen costs', 'amount', round(v_cont, 2)),
      jsonb_build_object('key', 'margin', 'label', 'Service margin', 'amount', round(v_margin, 2))),
    'calculated', round(v_raw, 2),
    'rounded', round(v_rounded, 2),
    'minimum_applied', v_min_applied,
    'regulated_cap', v_cap,
    'capped', v_capped
  );
end $$;

-- ---------------------------------------------------------------------------
-- Payment details shown to customers (fill in Admin → Settings)
-- ---------------------------------------------------------------------------
insert into public.settings(key, value, description, is_public) values
  ('payment_bank_name', 'null', 'Bank for mobile/internet banking transfers (e.g. BSP, Kina Bank)', true),
  ('payment_account_name', 'null', 'Account name customers transfer to', true),
  ('payment_account_number', 'null', 'Account number customers transfer to', true),
  ('payment_bsb', 'null', 'BSB / branch code', true),
  ('payment_kina_qr_url', 'null', 'Link to the IsiFleets Kina Bank QR code image (customers scan it)', true),
  ('payment_card_note', '"Pay by Visa or Mastercard on the driver''s card machine, or ask for a secure card payment link."', 'What customers see for card payments', true)
on conflict (key) do nothing;

create or replace function public.create_public_booking_v2(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_res jsonb; v_method text := nullif(p ->> 'payment_method', '');
begin
  if v_method is not null and v_method not in
     ('card', 'mobile_banking', 'kina_qr', 'bsp_pay_link', 'cash', 'bsp_pay', 'bank_transfer', 'eftpos', 'corporate_account', 'other') then
    perform public._err('Unknown payment method');
  end if;
  v_res := public.create_public_booking(p - 'payment_method');
  if v_method is not null and not coalesce((v_res ->> 'duplicate')::boolean, false) then
    update public.bookings set intended_payment_method = v_method::public.payment_method
     where reference = v_res ->> 'reference' and intended_payment_method is null;
  end if;
  return v_res;
end $$;

-- This month's fuel prices per location, for the public site.
create or replace function public.location_fuel(p_location uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'petrol', (select price_per_litre from public.current_fuel_price(p_location, 'petrol')),
    'diesel', (select price_per_litre from public.current_fuel_price(p_location, 'diesel')),
    'effective_from', (select effective_from from public.current_fuel_price(p_location, 'petrol')))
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
        'fuel', public.location_fuel(l.id),
        'zones', coalesce((select jsonb_agg(jsonb_build_object('id', z.id, 'name', z.name) order by z.sort_order, z.name)
                           from public.service_zones z where z.location_id = l.id and z.is_active), '[]'::jsonb)
      ) order by l.sort_order, l.name)
      from public.locations l where l.is_active), '[]'::jsonb),
    'settings', coalesce((select jsonb_object_agg(key, value) from public.settings where is_public), '{}'::jsonb)
  )
$$;

-- Tracking page: include the customer's payment choice and what is still owed.
create or replace function public.get_booking_by_token(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reference', b.reference, 'status', b.status, 'booking_type', b.booking_type,
    'scheduled_at', b.scheduled_at, 'created_at', b.created_at,
    'customer_name', b.customer_name, 'passengers', b.passengers,
    'pickup_location', b.pickup_location, 'pickup_landmark', b.pickup_landmark,
    'destination', b.destination, 'distance_km', b.distance_km,
    'estimated_fare', b.estimated_fare, 'confirmed_fare', b.confirmed_fare,
    'estimated_pickup_at', b.estimated_pickup_at, 'payment_status', b.payment_status,
    'payment_method', b.intended_payment_method, 'amount_paid', b.amount_paid,
    'location', jsonb_build_object('name', l.name, 'code', l.code,
                                   'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp),
    'driver_name', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                        then d.full_name end,
    'vehicle', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                    then jsonb_build_object('registration', v.registration_number, 'make', v.make, 'model', v.model,
                                            'colour', v.colour, 'category', v.category) end,
    'can_cancel', b.status in ('pending', 'confirmed'),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', h.to_status, 'at', h.created_at) order by h.created_at)
                          from public.booking_status_history h
                          where h.booking_id = b.id and h.to_status is not null
                            and h.event in ('created','status','accepted','assigned','fare_confirmed','cancelled')), '[]'::jsonb)
  )
  from public.bookings b
  join public.locations l on l.id = b.location_id
  left join public.drivers d on d.id = b.driver_id
  left join public.vehicles v on v.id = b.vehicle_id
  where b.tracking_token = p_token and length(p_token) >= 24
$$;

revoke execute on function public.location_fuel(uuid) from public;
grant execute on function public.location_fuel(uuid) to anon, authenticated, service_role;
grant execute on function public.get_booking_options(), public.get_booking_by_token(text), public.create_public_booking_v2(jsonb) to anon, authenticated, service_role;
grant execute on function public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid) to service_role;
revoke execute on function public.compute_fare(uuid, public.vehicle_category, numeric, numeric, numeric, numeric, boolean, uuid) from public, anon, authenticated;
