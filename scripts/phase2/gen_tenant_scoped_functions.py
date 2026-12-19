#!/usr/bin/env python3
"""Generate migration 24: tenant-scoped versions of existing functions.
Reads current definitions from a database built with migrations 1-21 and applies
exact text patches (each must match exactly once). Output is plain SQL."""
import subprocess, sys

DB, OUT = sys.argv[1], sys.argv[2]

def fdef(name):
    out = subprocess.run(['psql', '-d', DB, '-tAX', '-c',
        f"select pg_get_functiondef(p.oid) from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='{name}'"],
        check=True, capture_output=True, text=True).stdout
    assert out.count('CREATE OR REPLACE FUNCTION') == 1, name
    return out.strip()

BRAND = "' || public._brand_name() || '"
P = {}  # name -> list of (old, new)

def add(name, old, new):
    P.setdefault(name, []).append((old, new))

for n in ['_insert_booking', '_reserve_driver', 'cancel_booking_by_token', 'confirm_pickup', 'create_fare_quote',
          'create_public_booking', 'create_public_booking_v2', 'payment_open_intent', 'submit_driver_application',
          'waive_prepayment']:
    add(n, 'IsiFleets', None)   # None = replace every occurrence with the operator's name

ORIGIN = "  if nullif(p ->> 'client_origin', '') is not null then perform set_config('app.client_origin', p ->> 'client_origin', true); end if;\n"

add('_insert_booking',
    "    perform public._err('Please choose an active operating location');\n  end if;\n",
    "    perform public._err('Please choose an active operating location');\n  end if;\n"
    "  perform public._set_ctx(v_loc.tenant_id);\n"
    "  if p_is_public then perform public._assert_public_tenant(v_loc.tenant_id); end if;\n")

add('cancel_booking_by_token',
    "  if v.id is null then perform public._err('Booking not found'); end if;\n",
    "  if v.id is null then perform public._err('Booking not found'); end if;\n"
    "  perform public._set_ctx(v.tenant_id);\n  perform public._assert_public_tenant(v.tenant_id);\n")

add('create_fare_quote',
    "  if v_loc.id is null then perform public._err('Unknown or inactive location'); end if;\n",
    "  if v_loc.id is null then perform public._err('Unknown or inactive location'); end if;\n" + ORIGIN +
    "  perform public._set_ctx(v_loc.tenant_id);\n  perform public._assert_public_tenant(v_loc.tenant_id);\n")

# create_public_booking: know the operator before reading its limits
add('create_public_booking',
    "  v_ip_limit int := public.setting_num('public_booking_ip_limit_per_15min', 8)::int;\n"
    "  v_phone_limit int := public.setting_num('public_booking_open_per_phone', 3)::int;\nbegin\n",
    "  v_ip_limit int;\n  v_phone_limit int;\n  v_tenant uuid;\nbegin\n"
    "  select tenant_id into v_tenant from public.locations where id = public._uuid_or_null(p ->> 'location_id');\n"
    "  if v_tenant is not null then\n    perform public._set_ctx(v_tenant);\n    perform public._assert_public_tenant(v_tenant);\n  end if;\n"
    "  v_ip_limit := public.setting_num('public_booking_ip_limit_per_15min', 8)::int;\n"
    "  v_phone_limit := public.setting_num('public_booking_open_per_phone', 3)::int;\n")
add('create_public_booking',
    "    select * into v_existing from public.bookings where client_request_id = v_req;\n    if v_existing.id is not null then",
    "    select * into v_existing from public.bookings where client_request_id = v_req and tenant_id is not distinct from v_tenant;\n    if v_existing.id is not null then")
add('create_public_booking',
    "where customer_phone = v_phone and status in ('pending', 'confirmed')",
    "where customer_phone = v_phone and tenant_id = v_tenant and status in ('pending', 'confirmed')")
add('create_public_booking',
    "exception when unique_violation then\n  select * into v_existing from public.bookings where client_request_id = v_req;",
    "exception when unique_violation then\n  select * into v_existing from public.bookings where client_request_id = v_req and tenant_id is not distinct from v_tenant;")

add('create_public_booking_v2',
    "begin\n  if v_method is not null",
    "begin\n  perform public._set_ctx((select tenant_id from public.locations where id = public._uuid_or_null(p ->> 'location_id')));\n  if v_method is not null")

# payment_open_intent: read the provider of the booking's operator
add('payment_open_intent',
    "  v_provider text := public._setting_text('online_payment_provider', 'none');\n",
    "  v_provider text;\n")
add('payment_open_intent',
    "  if v_provider not in ('sandbox', 'bsp') then perform public._err('Online payment is not available. Please pay as arranged with IsiFleets.'); end if;\n"
    "  select * into b from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;\n"
    "  if b.id is null then perform public._err('Booking not found'); end if;\n",
    "  select * into b from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;\n"
    "  if b.id is null then perform public._err('Booking not found'); end if;\n"
    "  perform public._set_ctx(b.tenant_id);\n  perform public._assert_public_tenant(b.tenant_id);\n"
    "  v_provider := public._setting_text('online_payment_provider', 'none');\n"
    "  if v_provider not in ('sandbox', 'bsp') then perform public._err('Online payment is not available. Please pay as arranged with IsiFleets.'); end if;\n")
add('payment_open_intent',
    "    insert into public.payment_intents(booking_id, provider, method, amount, is_sandbox, expires_at)\n    values (b.id, v_provider, b.intended_payment_method, v_due, v_provider = 'sandbox',",
    "    insert into public.payment_intents(booking_id, provider, method, amount, currency, is_sandbox, expires_at)\n    values (b.id, v_provider, b.intended_payment_method, v_due, coalesce(public._tenant_currency(b.tenant_id), 'PGK'), v_provider = 'sandbox',")

add('submit_driver_application',
    "  if v_loc.id is null then perform public._err('Please choose where you will drive'); end if;\n",
    "  if v_loc.id is null then perform public._err('Please choose where you will drive'); end if;\n" + ORIGIN +
    "  perform public._set_ctx(v_loc.tenant_id);\n  perform public._assert_public_tenant(v_loc.tenant_id);\n")
add('submit_driver_application',
    "if exists (select 1 from public.drivers where phone = v_phone) then",
    "if exists (select 1 from public.drivers where phone = v_phone and tenant_id = v_loc.tenant_id) then")

add('assign_vehicle_to_driver',
    "  if not public.is_super_admin() then perform public._err('Only an administrator can assign vehicles'); end if;",
    "  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can assign vehicles'); end if;")
add('assign_vehicle_to_driver',
    "  if d.id is null then perform public._err('Driver not found'); end if;",
    "  if d.id is null or d.tenant_id <> public.current_tenant_id() then perform public._err('Driver not found'); end if;")
add('assign_vehicle_to_driver',
    "  if veh.id is null then perform public._err('Vehicle not found'); end if;",
    "  if veh.id is null or veh.tenant_id <> public.current_tenant_id() then perform public._err('Vehicle not found'); end if;")

add('compute_fare_v2',
    "  if r.id is null then perform public._err('Pricing is not configured for this location'); end if;\n",
    "  if r.id is null then perform public._err('Pricing is not configured for this location'); end if;\n"
    "  if nullif(p ->> 'location_id', '') is not null and r.location_id <> (p ->> 'location_id')::uuid then\n"
    "    perform public._err('Pricing rule does not belong to this location');\n  end if;\n")
add('compute_fare_v2',
    "    if veh.id is null then perform public._err('Unknown vehicle'); end if;\n",
    "    if veh.id is null or veh.tenant_id <> v_loc.tenant_id then perform public._err('Unknown vehicle'); end if;\n")
add('compute_fare_v2',
    "    select * into sc from public.service_classes where code = p ->> 'service_class';",
    "    select * into sc from public.service_classes where code = p ->> 'service_class' and tenant_id = v_loc.tenant_id;")
add('compute_fare_v2',
    "  if sc.id is null then perform public._err('Unknown service class'); end if;",
    "  if sc.id is null or sc.tenant_id <> v_loc.tenant_id then perform public._err('Unknown service class'); end if;")
add('compute_fare_v2', "'currency', 'PGK',", "'currency', coalesce(public._tenant_currency(v_loc.tenant_id), 'PGK'),")

add('_compute_fare_per_km',
    "  if r.id is null then perform public._err('Distance pricing is not configured for this location'); end if;\n",
    "  if r.id is null then perform public._err('Distance pricing is not configured for this location'); end if;\n"
    "  if r.location_id <> p_location then perform public._err('Pricing rule does not belong to this location'); end if;\n")

add('dashboard_summary', "  if not public.is_staff() then", "  if not (public.is_staff() or public.can_finance() or public.can_fleet()) then")
add('report_daily_operations', "  if not public.is_staff() then", "  if not (public.is_staff() or public.can_finance()) then")
add('report_driver_performance', "  if not public.is_staff() then", "  if not (public.is_staff() or public.can_finance() or public.can_fleet()) then")
add('report_location_performance', "  if not public.is_super_admin() then", "  if not public.can_finance() then")
add('report_location_performance', "    from public.locations l)", "    from public.locations l where l.tenant_id = public.current_tenant_id())")
add('report_vehicle_revenue', "  if not public.is_super_admin() then", "  if not public.can_finance() then")
add('report_vehicle_revenue', "  where (p_vehicle is null or v.id = p_vehicle)", "  where v.tenant_id = public.current_tenant_id() and (p_vehicle is null or v.id = p_vehicle)")

add('mark_cash_remitted', "  if not public.is_staff() then", "  if not (public.is_staff() or public.can_finance()) then")
add('mark_cash_remitted', "and cash_remitted_at is null and public.has_location_access(location_id);",
    "and cash_remitted_at is null\n     and (public.has_location_access(location_id) or (public.can_finance() and tenant_id = public.current_tenant_id()));")

add('record_fuel_price',
    "  if not v_is_service and not public.is_super_admin() then perform public._err('Only an administrator can record fuel prices'); end if;",
    "  if not v_is_service and not (public.can_fleet() and public._tenant_loc(p_location)) then\n"
    "    perform public._err('Only an administrator or fleet manager can record fuel prices');\n  end if;\n"
    "  perform public._set_ctx((select tenant_id from public.locations where id = p_location));")
add('record_fuel_price',
    "    from public.profiles p where p.is_active and p.role = 'super_admin';",
    "    from public.tenant_memberships m join public.profiles p on p.id = m.user_id\n"
    "    where m.tenant_id = (select tenant_id from public.locations where id = p_location) and m.is_active and m.grant_id is null\n"
    "      and m.role in ('operator_owner', 'operator_admin', 'fleet_manager');")
add('record_fuel_price', "  v_limit numeric := public.setting_num('fuel_auto_approve_change_pct', 25);\n", "  v_limit numeric;\n")
add('record_fuel_price', "  if p_price is null or p_price <= 0", "  v_limit := public.setting_num('fuel_auto_approve_change_pct', 25);\n  if p_price is null or p_price <= 0")

add('record_payment', "  if not (v_is_driver or public.has_location_access(v.location_id)) then",
    "  if not (v_is_driver or public.has_location_access(v.location_id) or (public.can_finance() and v.tenant_id = public.current_tenant_id())) then")

add('record_refund', "  if not public.is_super_admin() then perform public._err('Only an administrator can record refunds'); end if;",
    "  if not public.can_finance() then perform public._err('Only an administrator or finance officer can record refunds'); end if;")
add('record_refund', "  if v.id is null then perform public._err('Booking not found'); end if;",
    "  if v.id is null or v.tenant_id <> public.current_tenant_id() then perform public._err('Booking not found'); end if;")

add('refresh_booking_by_token', "declare v_id uuid;", "declare v_id uuid; v_tenant uuid;")
add('refresh_booking_by_token', "  select id into v_id from public.bookings", "  select id, tenant_id into v_id, v_tenant from public.bookings")
add('refresh_booking_by_token', "  if v_id is not null then\n",
    "  if v_id is not null then\n    perform public._set_ctx(v_tenant);\n    perform public._assert_public_tenant(v_tenant);\n")

add('review_driver_document', "  if not public.is_super_admin() then perform public._err('Only an administrator can review documents'); end if;",
    "  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can review documents'); end if;")
add('review_driver_document', "  if doc.id is null then", "  if doc.id is null or doc.tenant_id <> public.current_tenant_id() then")
add('review_fuel_price', "  if not public.is_super_admin() then perform public._err('Only an administrator can review fuel prices'); end if;",
    "  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can review fuel prices'); end if;")
add('review_fuel_price', "  if v.id is null or v.status <> 'pending_review' then",
    "  if v.id is null or v.status <> 'pending_review' or v.tenant_id <> public.current_tenant_id() then")
add('set_driver_verification', "  if not public.is_super_admin() then perform public._err('Only an administrator can verify drivers'); end if;",
    "  if not public.can_fleet() then perform public._err('Only an administrator or fleet manager can verify drivers'); end if;")
add('set_driver_verification', "  if d.id is null then perform public._err('Driver not found'); end if;",
    "  if d.id is null or d.tenant_id <> public.current_tenant_id() then perform public._err('Driver not found'); end if;")
add('staff_set_driver_availability', "  if d.id is null or not public.has_location_access(d.location_id) then",
    "  if d.id is null or not (public.has_location_access(d.location_id) or (public.can_fleet() and d.tenant_id = public.current_tenant_id())) then")
add('transfer_driver', "  if not public.is_super_admin() then perform public._err('Not authorised'); end if;",
    "  if not public.can_fleet() or not public._tenant_loc(p_location)\n"
    "     or not exists (select 1 from public.drivers where id = p_driver and tenant_id = public.current_tenant_id()) then\n"
    "    perform public._err('Not authorised');\n  end if;")
add('transfer_vehicle', "  if not public.is_super_admin() then perform public._err('Not authorised'); end if;",
    "  if not public.can_fleet() or not public._tenant_loc(p_location)\n"
    "     or not exists (select 1 from public.vehicles where id = p_vehicle and tenant_id = public.current_tenant_id()) then\n"
    "    perform public._err('Not authorised');\n  end if;")
add('verify_payment', "  if not public.is_super_admin() then perform public._err('Only an administrator can verify payments'); end if;",
    "  if not public.can_finance() then perform public._err('Only an administrator or finance officer can verify payments'); end if;")
add('verify_payment', "  if v_row.id is null then perform public._err('Payment not found'); end if;",
    "  if v_row.id is null or v_row.tenant_id <> public.current_tenant_id() then perform public._err('Payment not found'); end if;")
add('apply_fuel_average_change', "where is_active and not (id = any(coalesce(p_exclude, '{}'))) loop",
    "where is_active and not (id = any(coalesce(p_exclude, '{}')))\n             and (auth.uid() is null or tenant_id = public.current_tenant_id()) loop")
add('_expire_reservation', "  select * into b from public.bookings where id = p_booking for update;\n",
    "  select * into b from public.bookings where id = p_booking for update;\n  perform public._set_ctx(b.tenant_id);\n")
add('_expire_unpaid', "  select * into b from public.bookings where id = p_booking for update;\n",
    "  select * into b from public.bookings where id = p_booking for update;\n  perform public._set_ctx(b.tenant_id);\n")

add('find_available_drivers', "  v_radius numeric := public.setting_num('driver_search_radius_km', 25);\n", "  v_radius numeric;\n")
add('find_available_drivers', "  v_limit int := least(coalesce(nullif(p ->> 'limit', '')::int, public.setting_num('driver_search_limit', 15)::int), 25);\n",
    "  v_limit int;\n")
add('find_available_drivers', "begin\n  if v_plat is null",
    "begin\n" + ORIGIN +
    "  perform public._set_ctx((select tenant_id from public.locations where id = v_loc));\n"
    "  perform public._assert_public_tenant((select tenant_id from public.locations where id = v_loc));\n"
    "  v_radius := public.setting_num('driver_search_radius_km', 25);\n"
    "  v_limit := least(coalesce(nullif(p ->> 'limit', '')::int, public.setting_num('driver_search_limit', 15)::int), 25);\n"
    "  if v_plat is null")

# Pre-existing NULL logic: with no driver on the booking, "v.driver_id = v_driver"
# is NULL, so "if not (... or NULL)" did not refuse. Make the checks strictly boolean.
add('update_trip_status', "  if not (public.has_location_access(v.location_id) or (v_driver is not null and v.driver_id = v_driver)) then",
    "  if not (public.has_location_access(v.location_id) or coalesce(v_driver is not null and v.driver_id = v_driver, false)) then")
add('record_payment', "  v_is_driver := v_driver is not null and v.driver_id = v_driver;",
    "  v_is_driver := coalesce(v_driver is not null and v.driver_id = v_driver, false);")

out = []
for name, patches in P.items():
    src = fdef(name)
    for old, new in sorted(patches, key=lambda x: x[1] is None):
        if new is None:
            assert old in src, (name, old)
            src = src.replace(old, BRAND)
        else:
            c = src.count(old)
            assert c == 1, (name, c, old[:80])
            src = src.replace(old, new)
    out.append(f"-- {name}\n{src};\n")

open(OUT, 'w').write('\n'.join(out))
print('functions:', len(P))
