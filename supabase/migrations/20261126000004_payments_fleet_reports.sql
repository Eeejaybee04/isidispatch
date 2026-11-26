-- =============================================================================
-- IsiDispatch — Payments, fleet administration, reports, realtime, grants
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Record a payment (driver or staff).
--   * cash by a driver      -> collection driver_cash,     status verified (held by driver until remitted)
--   * cash by staff         -> collection company_account, status verified
--   * any electronic method -> collection company_account, status pending_verification
-- Electronic payments only count once a super admin verifies them.
-- -----------------------------------------------------------------------------
create or replace function public.record_payment(
  p_booking uuid, p_amount numeric, p_method public.payment_method,
  p_reference text default null, p_proof_path text default null, p_notes text default null)
returns public.payments language plpgsql volatile security definer set search_path = public as $$
declare
  v public.bookings; v_driver uuid := public.current_driver_id(); v_is_driver boolean;
  v_committed numeric; v_row public.payments;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  v_is_driver := v_driver is not null and v.driver_id = v_driver;
  if not (v_is_driver or public.has_location_access(v.location_id)) then perform public._err('Booking not found'); end if;
  if v.status = 'cancelled' then perform public._err('Cannot record payment on a cancelled booking'); end if;
  if v_is_driver and v.status not in ('accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed') then
    perform public._err('Accept the booking before recording payment');
  end if;
  if v.confirmed_fare is null then perform public._err('The fare must be confirmed before recording payment'); end if;
  if p_amount is null or p_amount <= 0 then perform public._err('Please enter a valid amount'); end if;
  if p_method <> 'cash' and coalesce(trim(p_reference), '') = '' and p_proof_path is null then
    perform public._err('Enter the transaction reference or attach proof of payment');
  end if;

  select coalesce(sum(case when kind = 'payment' then amount else -amount end), 0) into v_committed
  from public.payments where booking_id = v.id and status <> 'rejected';
  if v_committed + p_amount > v.confirmed_fare then
    perform public._err('Amount exceeds the outstanding balance of K' ||
      to_char(greatest(v.confirmed_fare - v_committed, 0), 'FM999999990.00'));
  end if;

  insert into public.payments(booking_id, location_id, driver_id, kind, amount, method, collection, status,
         reference_number, proof_path, notes, recorded_by, verified_by, verified_at)
  values (v.id, v.location_id, v.driver_id, 'payment', round(p_amount, 2), p_method,
          case when p_method = 'cash' and v_is_driver then 'driver_cash'::public.payment_collection
               else 'company_account'::public.payment_collection end,
          case when p_method = 'cash' then 'verified'::public.payment_record_status
               else 'pending_verification'::public.payment_record_status end,
          nullif(trim(p_reference), ''), p_proof_path, p_notes, auth.uid(),
          case when p_method = 'cash' then auth.uid() end,
          case when p_method = 'cash' then now() end)
  returning * into v_row;

  perform public._recalc_payment(v.id);
  perform public._log(v.id, 'payment', v.status, v.status, v.driver_id,
    'K' || to_char(p_amount, 'FM999999990.00') || ' ' || p_method::text ||
    case when p_method = 'cash' then '' else ' (awaiting verification)' end);
  if p_method <> 'cash' then
    perform public._notify_staff(v.location_id, 'payment_verify', 'Verify payment for ' || v.reference,
      'K' || to_char(p_amount, 'FM999999990.00') || ' via ' || p_method::text, v.id);
  end if;
  return v_row;
end $$;

-- Super admin verifies or rejects an electronic payment.
create or replace function public.verify_payment(p_payment uuid, p_approve boolean, p_reason text default null)
returns public.payments language plpgsql volatile security definer set search_path = public as $$
declare v_row public.payments; v_ref text;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can verify payments'); end if;
  select * into v_row from public.payments where id = p_payment for update;
  if v_row.id is null then perform public._err('Payment not found'); end if;
  if v_row.status <> 'pending_verification' then perform public._err('Payment has already been ' || v_row.status); end if;
  if not p_approve and coalesce(trim(p_reason), '') = '' then perform public._err('A rejection reason is required'); end if;
  if v_row.recorded_by = auth.uid() and public.setting_num('require_independent_verification', 1) = 1 then
    perform public._err('Payments must be verified by a different administrator than the one who recorded them');
  end if;

  update public.payments set
    status = case when p_approve then 'verified'::public.payment_record_status else 'rejected'::public.payment_record_status end,
    verified_by = auth.uid(), verified_at = now(),
    rejection_reason = case when p_approve then null else trim(p_reason) end
  where id = p_payment returning * into v_row;

  perform public._recalc_payment(v_row.booking_id);
  select reference into v_ref from public.bookings where id = v_row.booking_id;
  perform public._log(v_row.booking_id, 'payment', null, null, v_row.driver_id,
    'Payment K' || to_char(v_row.amount, 'FM999999990.00') || case when p_approve then ' verified' else ' rejected: ' || p_reason end);
  insert into public.notifications(user_id, type, title, body, booking_id)
  values (v_row.recorded_by, 'payment_' || v_row.status, 'Payment ' || v_row.status || ' for ' || v_ref, p_reason, v_row.booking_id);
  return v_row;
end $$;

create or replace function public.record_refund(
  p_booking uuid, p_amount numeric, p_method public.payment_method, p_reason text)
returns public.payments language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings; v_row public.payments;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can record refunds'); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('A refund reason is required'); end if;
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if p_amount is null or p_amount <= 0 or p_amount > v.amount_paid then
    perform public._err('Refund must be between K0.01 and the amount paid (K' || to_char(v.amount_paid, 'FM999999990.00') || ')');
  end if;
  insert into public.payments(booking_id, location_id, driver_id, kind, amount, method, collection, status,
         notes, recorded_by, verified_by, verified_at)
  values (v.id, v.location_id, v.driver_id, 'refund', round(p_amount, 2), p_method, 'company_account', 'verified',
          trim(p_reason), auth.uid(), auth.uid(), now())
  returning * into v_row;
  perform public._recalc_payment(v.id);
  perform public._log(v.id, 'payment', null, null, v.driver_id, 'Refund K' || to_char(p_amount, 'FM999999990.00') || ': ' || p_reason);
  return v_row;
end $$;

-- Staff confirm that drivers handed over collected cash.
create or replace function public.mark_cash_remitted(p_payment_ids uuid[])
returns int language plpgsql volatile security definer set search_path = public as $$
declare v_count int;
begin
  if not public.is_staff() then perform public._err('Not authorised'); end if;
  update public.payments set cash_remitted_at = now(), cash_remitted_by = auth.uid()
   where id = any(p_payment_ids) and collection = 'driver_cash' and status = 'verified'
     and kind = 'payment' and cash_remitted_at is null and public.has_location_access(location_id);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- -----------------------------------------------------------------------------
-- Fleet administration (super admin)
-- -----------------------------------------------------------------------------
create or replace function public.assign_vehicle_to_driver(p_driver uuid, p_vehicle uuid, p_notes text default null)
returns void language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers; veh public.vehicles;
begin
  if not public.is_super_admin() then perform public._err('Only an administrator can assign vehicles'); end if;
  select * into d from public.drivers where id = p_driver for update;
  if d.id is null then perform public._err('Driver not found'); end if;
  if exists (select 1 from public.bookings where driver_id = d.id
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;

  update public.vehicle_assignments set ended_at = now(), ended_by = auth.uid()
   where driver_id = d.id and ended_at is null;

  if p_vehicle is null then return; end if;

  select * into veh from public.vehicles where id = p_vehicle for update;
  if veh.id is null then perform public._err('Vehicle not found'); end if;
  if veh.location_id <> d.location_id then perform public._err('Vehicle and driver are in different locations'); end if;
  if veh.status = 'on_trip' then perform public._err('Vehicle is on a trip'); end if;

  update public.vehicle_assignments set ended_at = now(), ended_by = auth.uid()
   where vehicle_id = veh.id and ended_at is null;
  insert into public.vehicle_assignments(driver_id, vehicle_id, assigned_by, notes)
  values (d.id, veh.id, auth.uid(), p_notes);
end $$;

create or replace function public.transfer_driver(p_driver uuid, p_location uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_super_admin() then perform public._err('Not authorised'); end if;
  if exists (select 1 from public.bookings where driver_id = p_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;
  update public.vehicle_assignments va set ended_at = now(), ended_by = auth.uid()
   where va.driver_id = p_driver and va.ended_at is null
     and (select location_id from public.vehicles where id = va.vehicle_id) <> p_location;
  update public.drivers set location_id = p_location where id = p_driver;
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data)
  values (auth.uid(), 'TRANSFER', 'drivers', p_driver::text, jsonb_build_object('location_id', p_location));
end $$;

create or replace function public.transfer_vehicle(p_vehicle uuid, p_location uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_super_admin() then perform public._err('Not authorised'); end if;
  if exists (select 1 from public.bookings where vehicle_id = p_vehicle
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Vehicle has an active trip');
  end if;
  update public.vehicle_assignments va set ended_at = now(), ended_by = auth.uid()
   where va.vehicle_id = p_vehicle and va.ended_at is null
     and (select location_id from public.drivers where id = va.driver_id) <> p_location;
  update public.vehicles set location_id = p_location where id = p_vehicle;
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data)
  values (auth.uid(), 'TRANSFER', 'vehicles', p_vehicle::text, jsonb_build_object('location_id', p_location));
end $$;

-- Staff set driver availability (e.g. driver's phone is off).
create or replace function public.staff_set_driver_availability(p_driver uuid, p_status public.driver_availability)
returns void language plpgsql volatile security definer set search_path = public as $$
declare d public.drivers;
begin
  select * into d from public.drivers where id = p_driver;
  if d.id is null or not public.has_location_access(d.location_id) then perform public._err('Driver not found'); end if;
  if exists (select 1 from public.bookings where driver_id = p_driver
             and status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')) then
    perform public._err('Driver has an active trip');
  end if;
  update public.drivers set availability = p_status where id = p_driver;
end $$;

-- -----------------------------------------------------------------------------
-- Views (security_invoker => caller's RLS applies)
-- -----------------------------------------------------------------------------
create or replace view public.customer_stats with (security_invoker = true) as
select c.*,
  (select count(*) from public.bookings b where b.customer_id = c.id) as total_bookings,
  (select count(*) from public.bookings b where b.customer_id = c.id and b.status = 'trip_completed') as completed_bookings,
  (select coalesce(sum(greatest(b.confirmed_fare - b.amount_paid, 0)), 0) from public.bookings b
    where b.customer_id = c.id and b.status = 'trip_completed') as outstanding_amount,
  (select max(b.created_at) from public.bookings b where b.customer_id = c.id) as last_booking_at
from public.customers c;

create or replace view public.driver_board with (security_invoker = true) as
select d.*, va.vehicle_id, v.registration_number, v.make, v.model, v.colour, v.category, v.seating_capacity,
       v.status as vehicle_status,
       (select b.id from public.bookings b where b.driver_id = d.id
         and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up') limit 1) as active_booking_id
from public.drivers d
left join public.vehicle_assignments va on va.driver_id = d.id and va.ended_at is null
left join public.vehicles v on v.id = va.vehicle_id;

-- -----------------------------------------------------------------------------
-- Reports. Dates are PNG local dates. p_location null = all accessible locations.
-- -----------------------------------------------------------------------------
create or replace function public._loc_ok(p_filter uuid, p_loc uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select (p_filter is null or p_filter = p_loc) and public.has_location_access(p_loc)
$$;

create or replace function public.dashboard_summary(p_location uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_today date := (now() at time zone public.app_tz())::date; r jsonb;
begin
  if not public.is_staff() then perform public._err('Not authorised'); end if;
  select jsonb_build_object(
    'todays_bookings', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                          and (b.created_at at time zone public.app_tz())::date = v_today),
    'pending', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status in ('pending','confirmed')),
    'active_trips', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up')),
    'completed_today', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status = 'trip_completed' and (b.completed_at at time zone public.app_tz())::date = v_today),
    'cancelled_today', (select count(*) from public.bookings b where public._loc_ok(p_location, b.location_id)
                  and b.status = 'cancelled' and (b.cancelled_at at time zone public.app_tz())::date = v_today),
    'available_drivers', (select count(*) from public.drivers d where public._loc_ok(p_location, d.location_id)
                  and d.is_active and d.availability = 'available'),
    'revenue_today', (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b
                  where public._loc_ok(p_location, b.location_id) and b.status = 'trip_completed'
                    and (b.completed_at at time zone public.app_tz())::date = v_today),
    'outstanding_cash', (select coalesce(sum(p.amount), 0) from public.payments p
                  where public._loc_ok(p_location, p.location_id) and p.collection = 'driver_cash'
                    and p.status = 'verified' and p.kind = 'payment' and p.cash_remitted_at is null),
    'pending_verifications', (select count(*) from public.payments p
                  where public._loc_ok(p_location, p.location_id) and p.status = 'pending_verification')
  ) into r;
  return r;
end $$;

create or replace function public.report_daily_operations(p_from date, p_to date, p_location uuid default null)
returns table (day date, location_code text, total_bookings bigint, completed bigint, cancelled bigint,
               average_fare numeric, gross_revenue numeric, cash_collected numeric,
               direct_payments numeric, outstanding numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
begin
  if not public.is_staff() then perform public._err('Not authorised'); end if;
  return query
  with days as (select generate_series(p_from, p_to, interval '1 day')::date as day),
  locs as (select l.id, l.code from public.locations l where public._loc_ok(p_location, l.id)),
  bk as (
    select (b.created_at at time zone public.app_tz())::date as d, b.location_id, count(*) as total,
           count(*) filter (where b.status = 'cancelled') as cancelled
    from public.bookings b where b.location_id in (select id from locs)
      and (b.created_at at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2),
  done as (
    select (b.completed_at at time zone public.app_tz())::date as d, b.location_id, count(*) as completed,
           avg(b.confirmed_fare) as avg_fare, sum(b.confirmed_fare) as gross,
           sum(greatest(b.confirmed_fare - b.amount_paid, 0)) as outstanding
    from public.bookings b where b.location_id in (select id from locs) and b.status = 'trip_completed'
      and (b.completed_at at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2),
  pay as (
    select (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date as d, p.location_id,
           sum(case when p.kind = 'payment' then p.amount else -p.amount end) filter (where p.method = 'cash') as cash,
           sum(case when p.kind = 'payment' then p.amount else -p.amount end) filter (where p.method <> 'cash') as direct
    from public.payments p where p.location_id in (select id from locs) and p.status = 'verified'
      and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to
    group by 1, 2)
  select days.day, locs.code,
         coalesce(bk.total, 0), coalesce(done.completed, 0), coalesce(bk.cancelled, 0),
         round(coalesce(done.avg_fare, 0), 2), coalesce(done.gross, 0), coalesce(pay.cash, 0),
         coalesce(pay.direct, 0), coalesce(done.outstanding, 0)
  from days cross join locs
  left join bk on bk.d = days.day and bk.location_id = locs.id
  left join done on done.d = days.day and done.location_id = locs.id
  left join pay on pay.d = days.day and pay.location_id = locs.id
  order by days.day desc, locs.code;
end $$;

create or replace function public.report_driver_performance(
  p_from date, p_to date, p_location uuid default null, p_driver uuid default null)
returns table (driver_id uuid, driver_name text, location_code text, assigned bigint, accepted bigint,
               declined bigint, completed bigint, sales numeric, sales_today numeric,
               sales_week numeric, sales_month numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare v_today date := (now() at time zone public.app_tz())::date;
begin
  if not public.is_staff() then perform public._err('Not authorised'); end if;
  return query
  select d.id, d.full_name, l.code,
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'assigned'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'accepted'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.booking_status_history h where h.driver_id = d.id and h.event = 'declined'
       and (h.created_at at time zone public.app_tz())::date between p_from and p_to),
    (select count(*) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date between p_from and p_to),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date between p_from and p_to),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date = v_today),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date > v_today - 7),
    (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = d.id and b.status = 'trip_completed'
       and (b.completed_at at time zone public.app_tz())::date > v_today - 30)
  from public.drivers d join public.locations l on l.id = d.location_id
  where public._loc_ok(p_location, d.location_id) and (p_driver is null or d.id = p_driver)
  order by 9 desc, d.full_name;
end $$;

create or replace function public.report_vehicle_revenue(
  p_from date, p_to date, p_location uuid default null, p_vehicle uuid default null)
returns table (vehicle_id uuid, registration_number text, location_code text, owner_name text,
               trips bigint, gross_revenue numeric, management_fees numeric, owner_allocation numeric,
               operating_expenses numeric, fleetcare_subscriptions numeric, owner_net_balance numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
begin
  if not public.is_super_admin() then perform public._err('Only administrators can view revenue reports'); end if;
  return query
  with ra as (
    select a.vehicle_id, count(*) as trips, sum(a.gross_amount) as gross, sum(a.management_fee_amount) as fee,
           sum(a.owner_amount) as owner_amt
    from public.revenue_allocations a
    where (a.allocated_at at time zone public.app_tz())::date between p_from and p_to
      and (p_location is null or a.location_id = p_location)
    group by a.vehicle_id),
  ex as (
    select e.vehicle_id,
           sum(e.amount) as total,
           sum(e.amount) filter (where e.category = 'fleetcare_subscription') as fleetcare
    from public.expenses e
    where not e.is_void and e.expense_date between p_from and p_to
      and (p_location is null or e.location_id = p_location)
    group by e.vehicle_id)
  select v.id, v.registration_number, l.code, o.full_name,
         coalesce(ra.trips, 0), coalesce(ra.gross, 0), coalesce(ra.fee, 0), coalesce(ra.owner_amt, 0),
         coalesce(ex.total, 0), coalesce(ex.fleetcare, 0),
         coalesce(ra.owner_amt, 0) - coalesce(ex.total, 0)
  from public.vehicles v
  join public.locations l on l.id = v.location_id
  left join public.vehicle_owners o on o.id = v.owner_id
  left join ra on ra.vehicle_id = v.id
  left join ex on ex.vehicle_id = v.id
  where (p_vehicle is null or v.id = p_vehicle)
    and (ra.vehicle_id is not null or ex.vehicle_id is not null or p_location is null or v.location_id = p_location)
  order by 6 desc, v.registration_number;
end $$;

create or replace function public.report_location_performance(p_from date, p_to date)
returns table (location_code text, location_name text, total_bookings bigint, completed bigint, cancelled bigint,
               gross_revenue numeric, management_fees numeric, owner_allocation numeric,
               cash_collected numeric, direct_payments numeric, outstanding numeric,
               fleetcare_subscription_revenue numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
begin
  if not public.is_super_admin() then perform public._err('Only administrators can view location reports'); end if;
  return query
  with per as (
    select l.code, l.name,
      (select count(*) from public.bookings b where b.location_id = l.id
         and (b.created_at at time zone public.app_tz())::date between p_from and p_to) as total,
      (select count(*) from public.bookings b where b.location_id = l.id and b.status = 'trip_completed'
         and (b.completed_at at time zone public.app_tz())::date between p_from and p_to) as completed,
      (select count(*) from public.bookings b where b.location_id = l.id and b.status = 'cancelled'
         and (b.created_at at time zone public.app_tz())::date between p_from and p_to) as cancelled,
      (select coalesce(sum(a.gross_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as gross,
      (select coalesce(sum(a.management_fee_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as fee,
      (select coalesce(sum(a.owner_amount), 0) from public.revenue_allocations a where a.location_id = l.id
         and (a.allocated_at at time zone public.app_tz())::date between p_from and p_to) as owner_amt,
      (select coalesce(sum(case when p.kind = 'payment' then p.amount else -p.amount end), 0) from public.payments p
         where p.location_id = l.id and p.status = 'verified' and p.method = 'cash'
         and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to) as cash,
      (select coalesce(sum(case when p.kind = 'payment' then p.amount else -p.amount end), 0) from public.payments p
         where p.location_id = l.id and p.status = 'verified' and p.method <> 'cash'
         and (coalesce(p.verified_at, p.recorded_at) at time zone public.app_tz())::date between p_from and p_to) as direct,
      (select coalesce(sum(greatest(b.confirmed_fare - b.amount_paid, 0)), 0) from public.bookings b
         where b.location_id = l.id and b.status = 'trip_completed'
         and (b.completed_at at time zone public.app_tz())::date between p_from and p_to) as outstanding,
      (select coalesce(sum(e.amount), 0) from public.expenses e where e.location_id = l.id and not e.is_void
         and e.category = 'fleetcare_subscription' and e.expense_date between p_from and p_to) as fleetcare
    from public.locations l)
  select code, name, total, completed, cancelled, gross, fee, owner_amt, cash, direct, outstanding, fleetcare from per
  union all
  select 'ALL', 'Combined company operations', sum(total)::bigint, sum(completed)::bigint, sum(cancelled)::bigint,
         sum(gross), sum(fee), sum(owner_amt), sum(cash), sum(direct), sum(outstanding), sum(fleetcare) from per;
end $$;

-- Driver's own dashboard numbers (only their own data).
create or replace function public.driver_summary(p_from date default null, p_to date default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_driver uuid := public.current_driver_id();
        v_from date := coalesce(p_from, (now() at time zone public.app_tz())::date);
        v_to date := coalesce(p_to, (now() at time zone public.app_tz())::date);
begin
  if v_driver is null then perform public._err('Not authorised'); end if;
  return jsonb_build_object(
    'from', v_from, 'to', v_to,
    'bookings', (select count(*) from public.bookings b where b.driver_id = v_driver
                   and (b.created_at at time zone public.app_tz())::date between v_from and v_to),
    'completed', (select count(*) from public.bookings b where b.driver_id = v_driver and b.status = 'trip_completed'
                   and (b.completed_at at time zone public.app_tz())::date between v_from and v_to),
    'gross_sales', (select coalesce(sum(b.confirmed_fare), 0) from public.bookings b where b.driver_id = v_driver
                   and b.status = 'trip_completed' and (b.completed_at at time zone public.app_tz())::date between v_from and v_to),
    'cash_collected', (select coalesce(sum(p.amount), 0) from public.payments p where p.driver_id = v_driver
                   and p.collection = 'driver_cash' and p.status = 'verified' and p.kind = 'payment'
                   and (p.recorded_at at time zone public.app_tz())::date between v_from and v_to),
    'cash_not_remitted', (select coalesce(sum(p.amount), 0) from public.payments p where p.driver_id = v_driver
                   and p.collection = 'driver_cash' and p.status = 'verified' and p.kind = 'payment' and p.cash_remitted_at is null),
    'direct_payments', (select coalesce(sum(p.amount), 0) from public.payments p where p.driver_id = v_driver
                   and p.collection = 'company_account' and p.status = 'verified' and p.kind = 'payment'
                   and (p.recorded_at at time zone public.app_tz())::date between v_from and v_to),
    'awaiting_verification', (select coalesce(sum(p.amount), 0) from public.payments p where p.driver_id = v_driver
                   and p.status = 'pending_verification'
                   and (p.recorded_at at time zone public.app_tz())::date between v_from and v_to)
  );
end $$;

-- -----------------------------------------------------------------------------
-- Function privileges: revoke default PUBLIC execute, then grant explicitly.
-- -----------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function public.get_booking_options() to anon, authenticated;
grant execute on function public.estimate_fare(uuid, uuid, uuid, public.vehicle_category, public.booking_type) to anon, authenticated;
grant execute on function public.create_public_booking(jsonb) to anon, authenticated;
grant execute on function public.get_booking_by_token(text) to anon, authenticated;
grant execute on function public.cancel_booking_by_token(text, text) to anon, authenticated;

-- helpers used inside RLS policies must be callable by authenticated
grant execute on function public.current_app_role() to authenticated;
grant execute on function public.is_super_admin() to authenticated;
grant execute on function public.is_staff() to authenticated;
grant execute on function public.has_location_access(uuid) to authenticated;
grant execute on function public.current_driver_id() to authenticated;
grant execute on function public.normalize_phone(text) to anon, authenticated;
grant execute on function public.is_location_open(uuid, timestamptz) to authenticated;

grant execute on function public.create_staff_booking(jsonb) to authenticated;
grant execute on function public.confirm_booking(uuid, numeric, timestamptz, text) to authenticated;
grant execute on function public.assign_booking(uuid, uuid, uuid, numeric, timestamptz) to authenticated;
grant execute on function public.unassign_booking(uuid, text) to authenticated;
grant execute on function public.driver_respond(uuid, boolean, text) to authenticated;
grant execute on function public.update_trip_status(uuid, public.booking_status, text) to authenticated;
grant execute on function public.cancel_booking(uuid, text) to authenticated;
grant execute on function public.reschedule_booking(uuid, timestamptz, text) to authenticated;
grant execute on function public.set_driver_availability(public.driver_availability) to authenticated;
grant execute on function public.create_walkin_booking(jsonb) to authenticated;
grant execute on function public.record_payment(uuid, numeric, public.payment_method, text, text, text) to authenticated;
grant execute on function public.verify_payment(uuid, boolean, text) to authenticated;
grant execute on function public.record_refund(uuid, numeric, public.payment_method, text) to authenticated;
grant execute on function public.mark_cash_remitted(uuid[]) to authenticated;
grant execute on function public.assign_vehicle_to_driver(uuid, uuid, text) to authenticated;
grant execute on function public.transfer_driver(uuid, uuid) to authenticated;
grant execute on function public.transfer_vehicle(uuid, uuid) to authenticated;
grant execute on function public.staff_set_driver_availability(uuid, public.driver_availability) to authenticated;
grant execute on function public.dashboard_summary(uuid) to authenticated;
grant execute on function public.report_daily_operations(date, date, uuid) to authenticated;
grant execute on function public.report_driver_performance(date, date, uuid, uuid) to authenticated;
grant execute on function public.report_vehicle_revenue(date, date, uuid, uuid) to authenticated;
grant execute on function public.report_location_performance(date, date) to authenticated;
grant execute on function public.driver_summary(date, date) to authenticated;

revoke all on public.customer_stats, public.driver_board from anon;
grant select on public.customer_stats, public.driver_board to authenticated;

-- -----------------------------------------------------------------------------
-- Realtime (postgres_changes honours RLS, so users only receive rows they can read)
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.bookings, public.notifications, public.drivers, public.payments;
  end if;
end $$;
