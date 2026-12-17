-- =============================================================================
-- Pay in the app before the driver sets off
--
-- Customers who choose an online method (card) pay after the driver accepts
-- and before the driver drives to the pickup. The driver is held for a short
-- payment window; if no payment arrives the booking is cancelled and the
-- driver is released.
--
-- Payments go through a provider adapter (Edge Function "payments"):
--   none     — online payment switched off (default; nothing changes)
--   sandbox  — TEST MODE: no money moves, every record is marked sandbox
--   bsp      — BSP online payments, connected once BSP issues merchant details
--
-- Card details never reach IsiFleets: the customer pays on the provider's own
-- page and the provider tells us the result. Only service_role (the Edge
-- Function) can open, confirm or fail a payment.
-- =============================================================================

insert into public.settings(key, value, description, is_public) values
  ('online_payment_provider', '"none"', 'Online payments: none (off), sandbox (TEST MODE — no money taken) or bsp (only once BSP merchant details are set up)', true),
  ('online_payment_methods', '["card"]', 'Payment methods paid online before the driver sets off', true),
  ('online_payment_minutes', '5', 'Minutes the customer has to pay after the driver accepts before the booking is cancelled', true),
  ('cash_bookings_allowed', '1', '1 = customers may choose to pay the driver in cash; 0 = cashless (app bookings must be paid online)', true)
on conflict (key) do nothing;

create or replace function public._setting_text(p_key text, p_default text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select value #>> '{}' from public.settings where key = p_key), p_default)
$$;
revoke execute on function public._setting_text(text, text) from public, anon, authenticated;

-- Is this method paid online right now?
create or replace function public._is_online_method(p_method public.payment_method)
returns boolean language sql stable security definer set search_path = public as $$
  select p_method is not null
     and public._setting_text('online_payment_provider', 'none') <> 'none'
     and coalesce((select value ? p_method::text from public.settings where key = 'online_payment_methods'), false)
$$;
revoke execute on function public._is_online_method(public.payment_method) from public, anon, authenticated;

alter table public.bookings
  add column if not exists pay_before_dispatch boolean not null default false,
  add column if not exists payment_due_at timestamptz;

-- Gateway payments have no staff member recording them.
alter table public.payments alter column recorded_by drop not null;
alter table public.payments add column if not exists is_sandbox boolean not null default false;
alter table public.payments drop constraint if exists payments_recorded_by_check;
alter table public.payments add constraint payments_recorded_by_check
  check (recorded_by is not null or gateway_provider is not null);

create or replace function public.tg_payments_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Payment records cannot be deleted' using errcode = 'P0001';
  end if;
  if new.amount <> old.amount or new.method <> old.method or new.booking_id <> old.booking_id
     or new.kind <> old.kind or new.collection <> old.collection
     or new.recorded_by is distinct from old.recorded_by or new.recorded_at <> old.recorded_at
     or new.gateway_provider is distinct from old.gateway_provider
     or new.gateway_reference is distinct from old.gateway_reference
     or new.is_sandbox <> old.is_sandbox then
    raise exception 'Recorded payment details cannot be modified' using errcode = 'P0001';
  end if;
  if old.status <> 'pending_verification' and new.status <> old.status then
    raise exception 'Payment verification has already been decided' using errcode = 'P0001';
  end if;
  return new;
end $$;

-- -----------------------------------------------------------------------------
-- One row per payment attempt at the provider
-- -----------------------------------------------------------------------------
create table if not exists public.payment_intents (
  id              uuid primary key default gen_random_uuid(),
  booking_id      uuid not null references public.bookings(id),
  provider        text not null check (provider in ('sandbox', 'bsp')),
  method          public.payment_method not null,
  amount          numeric(12,2) not null check (amount > 0),
  currency        text not null default 'PGK',
  status          text not null default 'created'
                  check (status in ('created', 'pending', 'succeeded', 'failed', 'cancelled', 'expired')),
  is_sandbox      boolean not null,
  provider_ref    text,
  checkout_url    text,
  failure_reason  text,
  payment_id      uuid references public.payments(id),
  expires_at      timestamptz not null,
  paid_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (provider <> 'sandbox' or is_sandbox)
);
create index if not exists idx_payment_intents_booking on public.payment_intents(booking_id, created_at desc);
create unique index if not exists uq_payment_intents_provider_ref on public.payment_intents(provider, provider_ref) where provider_ref is not null;

-- Raw provider notifications, kept once each (replays are ignored).
create table if not exists public.payment_webhook_events (
  id           bigint generated always as identity primary key,
  provider     text not null,
  event_id     text not null,
  intent_id    uuid references public.payment_intents(id),
  payload      jsonb not null,
  processed_at timestamptz,
  error        text,
  received_at  timestamptz not null default now(),
  unique (provider, event_id)
);

alter table public.payment_intents enable row level security;
alter table public.payment_webhook_events enable row level security;
revoke all on public.payment_intents, public.payment_webhook_events from anon, authenticated;
grant select on public.payment_intents to authenticated;
grant all on public.payment_intents, public.payment_webhook_events to service_role;
create policy payment_intents_staff_read on public.payment_intents for select to authenticated
  using (exists (select 1 from public.bookings b where b.id = booking_id and public.has_location_access(b.location_id)));
create policy payment_webhook_events_admin_read on public.payment_webhook_events for select to authenticated
  using (public.is_super_admin());
grant select on public.payment_webhook_events to authenticated;

-- -----------------------------------------------------------------------------
-- Bookings: mark online-paid bookings and start the payment window on accept
-- -----------------------------------------------------------------------------
create or replace function public.tg_bookings_payment()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_minutes int; v_due timestamptz;
begin
  if tg_op = 'INSERT' or new.intended_payment_method is distinct from old.intended_payment_method then
    if new.status in ('pending', 'confirmed', 'assigned', 'accepted') and new.payment_status <> 'paid' then
      new.pay_before_dispatch := public._is_online_method(new.intended_payment_method);
    end if;
  end if;
  if new.pay_before_dispatch and new.payment_status <> 'paid' and new.status = 'accepted'
     and (tg_op = 'INSERT' or old.status is distinct from 'accepted' or new.payment_due_at is null) then
    v_minutes := public.setting_num('online_payment_minutes', 5)::int;
    v_due := now() + make_interval(mins => v_minutes);
    -- scheduled rides accepted well ahead: pay up to an hour before pickup
    if new.booking_type = 'scheduled' and new.scheduled_at - interval '1 hour' > v_due then
      v_due := new.scheduled_at - interval '1 hour';
    end if;
    new.payment_due_at := v_due;
  end if;
  if new.payment_status = 'paid' or not new.pay_before_dispatch then
    new.payment_due_at := null;
  end if;
  return new;
end $$;
drop trigger if exists trg_bookings_payment on public.bookings;
create trigger trg_bookings_payment before insert or update on public.bookings
  for each row execute function public.tg_bookings_payment();

-- Money taken online for a booking that then closes: staff must refund it.
create or replace function public.tg_bookings_refund_alert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('cancelled', 'declined', 'expired') and old.status is distinct from new.status
     and new.amount_paid > 0
     and exists (select 1 from public.payments p where p.booking_id = new.id and p.gateway_provider is not null
                   and p.kind = 'payment' and p.status = 'verified') then
    perform public._notify_staff(new.location_id, 'refund_needed', 'Refund needed: ' || new.reference,
      'The customer paid K' || to_char(new.amount_paid, 'FM999990.00') || ' online but the booking is ' || new.status
      || '. Refund through the payment provider, then record the refund.', new.id);
  end if;
  return null;
end $$;
drop trigger if exists trg_bookings_refund_alert on public.bookings;
create trigger trg_bookings_refund_alert after update of status on public.bookings
  for each row execute function public.tg_bookings_refund_alert();

-- -----------------------------------------------------------------------------
-- Driver cannot set off until an online payment is confirmed
-- -----------------------------------------------------------------------------
create or replace function public.update_trip_status(p_booking uuid, p_status public.booking_status, p_note text default null)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare
  v public.bookings;
  v_driver uuid := public.current_driver_id();
  v_order text[] := array['accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed'];
  v_from int; v_to int;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if not (public.has_location_access(v.location_id) or (v_driver is not null and v.driver_id = v_driver)) then
    perform public._err('Booking not found');
  end if;

  v_from := array_position(v_order, v.status::text);
  v_to := array_position(v_order, p_status::text);
  if v_from is null or v_to is null or v_to <= v_from then
    perform public._err('Cannot change status from ' || v.status || ' to ' || p_status);
  end if;

  if v.status = 'accepted' and v.payment_status <> 'paid' and (
       v.pay_before_dispatch
    or (public.setting_num('require_payment_before_dispatch', 0) = 1
        and coalesce(v.intended_payment_method, 'cash') not in ('cash', 'corporate_account'))) then
    perform public._err('Waiting for the customer''s payment to be confirmed');
  end if;
  if p_status in ('passenger_picked_up', 'trip_completed') and v.pickup_verified_at is null
     and exists (select 1 from public.booking_pins where booking_id = v.id)
     and v_driver is not null and v.driver_id = v_driver then
    perform public._err('Enter the passenger''s 4-digit pickup PIN first');
  end if;

  if p_status = 'trip_completed' then
    perform public._complete_trip(v.id);
  else
    update public.bookings set status = p_status where id = v.id;
    if p_status = 'passenger_picked_up' then
      update public.drivers set availability = 'on_trip' where id = v.driver_id;
    end if;
  end if;

  perform public._log(v.id, 'status', v.status, p_status, v.driver_id, p_note);
  select * into v from public.bookings where id = p_booking;
  return v;
end $$;

-- STAFF: let a booking go ahead without online payment (customer will pay another way).
create or replace function public.waive_prepayment(p_booking uuid, p_reason text)
returns public.bookings language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings;
begin
  select * into v from public.bookings where id = p_booking for update;
  if v.id is null or not public.has_location_access(v.location_id) then perform public._err('Booking not found'); end if;
  if not v.pay_before_dispatch then perform public._err('This booking is not waiting for an online payment'); end if;
  if coalesce(trim(p_reason), '') = '' then perform public._err('Give a reason (for example: customer will pay cash)'); end if;
  update public.bookings set pay_before_dispatch = false, payment_due_at = null where id = v.id returning * into v;
  perform public._log(v.id, 'payment', v.status, v.status, v.driver_id, 'Online payment waived: ' || trim(p_reason));
  perform public._notify_driver(v.driver_id, 'payment_waived', v.reference || ': you can start the pickup',
    'IsiFleets let this booking go ahead without online payment. Collect the fare as instructed.', v.id);
  return v;
end $$;
revoke execute on function public.waive_prepayment(uuid, text) from public, anon;
grant execute on function public.waive_prepayment(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- SERVICE ROLE (Edge Function): open, confirm, fail
-- -----------------------------------------------------------------------------
create or replace function public.payment_open_intent(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  b public.bookings; i public.payment_intents;
  v_provider text := public._setting_text('online_payment_provider', 'none');
  v_due numeric;
begin
  if v_provider not in ('sandbox', 'bsp') then perform public._err('Online payment is not available. Please pay as arranged with IsiFleets.'); end if;
  select * into b from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if b.id is null then perform public._err('Booking not found'); end if;
  if b.status in ('trip_completed', 'cancelled', 'declined', 'expired') then perform public._err('This booking is ' || b.status || ' and cannot be paid online'); end if;
  if b.status = 'assigned' then perform public._err('Please wait for the driver to accept before paying'); end if;
  if not public._is_online_method(b.intended_payment_method) then perform public._err('This booking is not set up for online payment'); end if;
  if b.confirmed_fare is null then perform public._err('The fare has not been confirmed yet'); end if;
  v_due := b.confirmed_fare - coalesce(b.amount_paid, 0);
  if b.payment_status = 'paid' or v_due <= 0 then perform public._err('This booking is already paid'); end if;
  if b.payment_due_at is not null and b.payment_due_at < now() then perform public._err('The time to pay has run out'); end if;

  -- close stale attempts; reuse an open one for the same amount and provider
  update public.payment_intents set status = 'expired', updated_at = now()
   where booking_id = b.id and status in ('created', 'pending') and (expires_at < now() or amount <> v_due or provider <> v_provider);
  select * into i from public.payment_intents
   where booking_id = b.id and status in ('created', 'pending') order by created_at desc limit 1;
  if i.id is null then
    if (select count(*) from public.payment_intents where booking_id = b.id) >= 10 then
      perform public._err('Too many payment attempts. Please call IsiFleets.');
    end if;
    insert into public.payment_intents(booking_id, provider, method, amount, is_sandbox, expires_at)
    values (b.id, v_provider, b.intended_payment_method, v_due, v_provider = 'sandbox',
            least(coalesce(b.payment_due_at, now() + interval '30 minutes'), now() + interval '30 minutes'))
    returning * into i;
  end if;
  return jsonb_build_object('intent_id', i.id, 'provider', i.provider, 'amount', i.amount, 'currency', i.currency,
    'is_sandbox', i.is_sandbox, 'checkout_url', i.checkout_url, 'provider_ref', i.provider_ref,
    'reference', b.reference, 'expires_at', i.expires_at, 'status', i.status);
end $$;

create or replace function public.payment_set_checkout(p_intent uuid, p_provider_ref text, p_checkout_url text)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  update public.payment_intents set provider_ref = coalesce(p_provider_ref, provider_ref), checkout_url = p_checkout_url,
         status = 'pending', updated_at = now()
   where id = p_intent and status in ('created', 'pending');
  if not found then perform public._err('Payment attempt is closed'); end if;
end $$;

-- The provider says the payment went through. Safe to call more than once.
create or replace function public.payment_confirm(p_intent uuid, p_provider text, p_provider_ref text, p_amount numeric)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare i public.payment_intents; b public.bookings; v_pay uuid;
begin
  select * into i from public.payment_intents where id = p_intent for update;
  if i.id is null or i.provider <> p_provider then perform public._err('Unknown payment'); end if;
  if i.status = 'succeeded' then
    return jsonb_build_object('status', 'succeeded', 'duplicate', true, 'payment_id', i.payment_id);
  end if;
  if p_amount is null or round(p_amount, 2) <> i.amount then
    update public.payment_intents set status = 'failed', failure_reason = 'Amount mismatch: provider reported ' || coalesce(p_amount::text, 'none'),
           updated_at = now() where id = i.id;
    select * into b from public.bookings where id = i.booking_id;
    perform public._notify_staff(b.location_id, 'payment_problem', 'Payment check failed: ' || b.reference,
      'The provider reported a different amount than was asked. Check the provider account before refunding or confirming.', b.id);
    return jsonb_build_object('status', 'failed', 'reason', 'amount_mismatch');
  end if;
  -- a payment that arrives after the attempt expired is still money received: record it

  select * into b from public.bookings where id = i.booking_id for update;
  insert into public.payments(booking_id, location_id, driver_id, kind, amount, method, collection, status,
                              reference_number, gateway_provider, gateway_reference, is_sandbox, verified_at, notes)
  values (b.id, b.location_id, b.driver_id, 'payment', i.amount, i.method, 'company_account', 'verified',
          b.reference, i.provider, coalesce(p_provider_ref, i.provider_ref), i.is_sandbox, now(),
          case when i.is_sandbox then 'SANDBOX TEST PAYMENT — no money was taken' else 'Paid online' end)
  returning id into v_pay;
  update public.payment_intents set status = 'succeeded', paid_at = now(), payment_id = v_pay,
         provider_ref = coalesce(p_provider_ref, provider_ref), updated_at = now()
   where id = i.id;
  perform public._recalc_payment(b.id);
  perform public._log(b.id, 'payment', b.status, b.status, b.driver_id,
    case when i.is_sandbox then 'TEST payment (sandbox, no money taken) ' else 'Paid online ' end || 'K' || to_char(i.amount, 'FM999990.00'));
  select * into b from public.bookings where id = b.id;
  if b.status in ('cancelled', 'declined', 'expired') then
    perform public._notify_staff(b.location_id, 'refund_needed', 'Refund needed: ' || b.reference,
      'An online payment arrived after the booking was ' || b.status || '. Refund it through the payment provider, then record the refund.', b.id);
  elsif b.payment_status = 'paid' and b.status = 'accepted' then
    perform public._notify_driver(b.driver_id, 'payment_received', 'Customer has paid — start pickup',
      b.reference || ': ' || b.pickup_location, b.id);
  end if;
  return jsonb_build_object('status', 'succeeded', 'payment_id', v_pay, 'booking_payment_status', b.payment_status);
end $$;

create or replace function public.payment_fail(p_intent uuid, p_reason text, p_cancelled boolean default false)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  update public.payment_intents set status = case when p_cancelled then 'cancelled' else 'failed' end,
         failure_reason = left(coalesce(p_reason, 'Payment not completed'), 300), updated_at = now()
   where id = p_intent and status in ('created', 'pending');
end $$;

-- Record a provider notification once; returns false if it was seen before.
create or replace function public.payment_log_event(p_provider text, p_event_id text, p_intent uuid, p_payload jsonb)
returns boolean language plpgsql volatile security definer set search_path = public as $$
begin
  insert into public.payment_webhook_events(provider, event_id, intent_id, payload) values (p_provider, p_event_id, p_intent, p_payload);
  return true;
exception when unique_violation then
  return false;
end $$;

create or replace function public.payment_event_done(p_provider text, p_event_id text, p_error text default null)
returns void language sql volatile security definer set search_path = public as $$
  update public.payment_webhook_events set processed_at = now(), error = p_error where provider = p_provider and event_id = p_event_id;
$$;

-- Unpaid after the payment window: cancel and free the driver.
create or replace function public._expire_unpaid(p_booking uuid)
returns boolean language plpgsql volatile security definer set search_path = public as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null or not b.pay_before_dispatch or b.payment_status = 'paid' or b.payment_due_at is null
     or b.payment_due_at > now() or b.status not in ('accepted') then
    return false;
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(), payment_due_at = null,
         cancel_reason = 'Payment was not received in time'
   where id = b.id;
  update public.payment_intents set status = 'expired', updated_at = now() where booking_id = b.id and status in ('created', 'pending');
  perform public._release(b.driver_id, b.vehicle_id);
  perform public._log(b.id, 'cancelled', b.status, 'cancelled', b.driver_id, 'Payment was not received in time');
  perform public._notify_driver(b.driver_id, 'booking_cancelled', 'Booking ' || b.reference || ' cancelled',
    'The customer did not pay in time. You are free for the next job.', b.id);
  perform public._notify_staff(b.location_id, 'booking_cancelled', 'Unpaid booking ' || b.reference || ' cancelled', 'Payment was not received in time', b.id);
  return true;
end $$;

create or replace function public.expire_unpaid_bookings()
returns int language plpgsql volatile security definer set search_path = public as $$
declare v uuid; n int := 0;
begin
  for v in select id from public.bookings
            where pay_before_dispatch and payment_status <> 'paid' and status = 'accepted' and payment_due_at < now() loop
    if public._expire_unpaid(v) then n := n + 1; end if;
  end loop;
  update public.payment_intents set status = 'expired', updated_at = now()
   where status in ('created', 'pending') and expires_at < now() - interval '1 day';
  return n;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'payment_open_intent(text)', 'payment_set_checkout(uuid, text, text)', 'payment_confirm(uuid, text, text, numeric)',
    'payment_fail(uuid, text, boolean)', 'payment_log_event(text, text, uuid, jsonb)', 'payment_event_done(text, text, text)',
    '_expire_unpaid(uuid)', 'expire_unpaid_bookings()'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- Public booking: cashless option
-- -----------------------------------------------------------------------------
create or replace function public.create_public_booking_v2(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_res jsonb; v_method text := nullif(p ->> 'payment_method', ''); v_id uuid;
begin
  if v_method is not null and v_method not in
     ('card', 'mobile_banking', 'kina_qr', 'bsp_pay_link', 'cash', 'bsp_pay', 'bank_transfer', 'eftpos', 'corporate_account', 'other') then
    perform public._err('Unknown payment method');
  end if;
  if public.setting_num('cash_bookings_allowed', 1) = 0 and coalesce(v_method, 'cash') = 'cash' then
    perform public._err('IsiFleets is cashless. Please choose card or another electronic payment.');
  end if;
  v_res := public.create_public_booking(p - 'payment_method');
  if not coalesce((v_res ->> 'duplicate')::boolean, false) then
    select id into v_id from public.bookings where reference = v_res ->> 'reference';
    if v_method is not null then
      update public.bookings set intended_payment_method = v_method::public.payment_method
       where id = v_id and intended_payment_method is null;
    end if;
    perform public._reserve_driver(v_id, nullif(p ->> 'fare_quote_id', '')::uuid);
    select v_res || jsonb_build_object('status', status, 'pay_online', pay_before_dispatch) into v_res from public.bookings where id = v_id;
  end if;
  return v_res;
end $$;

-- -----------------------------------------------------------------------------
-- Tracking page: payment state, and cancel while waiting to pay
-- -----------------------------------------------------------------------------
create or replace function public.get_booking_by_token(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reference', b.reference, 'status', b.status, 'booking_type', b.booking_type,
    'scheduled_at', b.scheduled_at, 'created_at', b.created_at,
    'customer_name', b.customer_name, 'passengers', b.passengers,
    'pickup_location', b.pickup_location, 'pickup_landmark', b.pickup_landmark,
    'destination', b.destination, 'distance_km', b.distance_km,
    'pickup_lat', b.pickup_lat, 'pickup_lng', b.pickup_lng,
    'destination_lat', b.destination_lat, 'destination_lng', b.destination_lng,
    'location_id', b.location_id,
    'estimated_fare', b.estimated_fare, 'confirmed_fare', b.confirmed_fare,
    'estimated_pickup_at', b.estimated_pickup_at, 'payment_status', b.payment_status,
    'payment_method', b.intended_payment_method, 'amount_paid', b.amount_paid,
    'pay_online', b.pay_before_dispatch,
    'payment_due_at', b.payment_due_at,
    'payment_test_mode', b.pay_before_dispatch and public._setting_text('online_payment_provider', 'none') = 'sandbox',
    'driver_selected', b.driver_selected_by_customer,
    'reservation_expires_at', b.reservation_expires_at,
    'cancel_reason', case when b.status in ('declined', 'expired', 'cancelled') then b.cancel_reason end,
    'pickup_pin', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived')
                       then (select pin from public.booking_pins where booking_id = b.id) end,
    'pin_required', exists (select 1 from public.booking_pins where booking_id = b.id),
    'service_class', (select sc.name from public.service_classes sc where sc.id = coalesce(b.service_class_id, v.service_class_id)),
    'location', jsonb_build_object('name', l.name, 'code', l.code,
                                   'contact_phone', l.contact_phone, 'contact_whatsapp', l.contact_whatsapp),
    'driver_name', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                        then case when b.driver_selected_by_customer then public._first_name(d.full_name) else d.full_name end end,
    'vehicle', case when b.status in ('assigned','accepted','driver_en_route','driver_arrived','passenger_picked_up','trip_completed')
                    then jsonb_build_object('registration', v.registration_number, 'make', v.make, 'model', v.model,
                                            'colour', v.colour, 'category', v.category) end,
    'driver_position', case when b.status in ('accepted','driver_en_route','driver_arrived','passenger_picked_up')
                             and dl.recorded_at > now() - interval '5 minutes'
                            then jsonb_build_object('lat', dl.lat, 'lng', dl.lng, 'heading', dl.heading, 'at', dl.recorded_at) end,
    'can_cancel', b.status in ('pending', 'confirmed', 'assigned')
                  or (b.status = 'accepted' and b.pay_before_dispatch and b.payment_status <> 'paid'),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', h.to_status, 'at', h.created_at) order by h.created_at)
                          from public.booking_status_history h
                          where h.booking_id = b.id and h.to_status is not null
                            and h.event in ('created','status','accepted','assigned','fare_confirmed','cancelled','declined','expired')), '[]'::jsonb)
  )
  from public.bookings b
  join public.locations l on l.id = b.location_id
  left join public.drivers d on d.id = b.driver_id
  left join public.vehicles v on v.id = b.vehicle_id
  left join public.driver_locations dl on dl.driver_id = b.driver_id
  where b.tracking_token = p_token and length(p_token) >= 24
$$;

create or replace function public.refresh_booking_by_token(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_id uuid;
begin
  select id into v_id from public.bookings where tracking_token = p_token and length(p_token) >= 24;
  if v_id is not null then
    perform public._expire_reservation(v_id);
    perform public._expire_unpaid(v_id);
  end if;
  return public.get_booking_by_token(p_token);
end $$;

create or replace function public.cancel_booking_by_token(p_token text, p_reason text default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v public.bookings;
begin
  select * into v from public.bookings where tracking_token = p_token and length(p_token) >= 24 for update;
  if v.id is null then perform public._err('Booking not found'); end if;
  if not (v.status in ('pending', 'confirmed', 'assigned')
          or (v.status = 'accepted' and v.pay_before_dispatch and v.payment_status <> 'paid')) then
    perform public._err('This booking can no longer be cancelled online. Please call IsiFleets.');
  end if;
  update public.bookings set status = 'cancelled', cancelled_at = now(), reservation_expires_at = null, payment_due_at = null,
         cancel_reason = coalesce(nullif(left(trim(p_reason), 300), ''), 'Cancelled by customer')
   where id = v.id;
  update public.payment_intents set status = 'cancelled', updated_at = now() where booking_id = v.id and status in ('created', 'pending');
  perform public._release(v.driver_id, v.vehicle_id);
  perform public._log(v.id, 'cancelled', v.status, 'cancelled', null, 'Cancelled by customer');
  perform public._notify_driver(v.driver_id, 'booking_cancelled', 'Booking ' || v.reference || ' cancelled by the customer', null, v.id);
  perform public._notify_staff(v.location_id, 'booking_cancelled', 'Customer cancelled ' || v.reference, p_reason, v.id);
  return jsonb_build_object('reference', v.reference, 'status', 'cancelled');
end $$;

-- -----------------------------------------------------------------------------
-- Schedule: close unpaid bookings every minute
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_namespace where nspname = 'cron') then
    raise notice 'pg_cron not present — skipping schedule';
    return;
  end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'expire-unpaid-bookings';
  perform cron.schedule('expire-unpaid-bookings', '* * * * *', 'select public.expire_unpaid_bookings()');
end $$;
