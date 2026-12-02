-- The ICCC web notice rounds Port Moresby prices to the toea (K6.19) while the
-- PDF table / admin entries can be exact (K6.1960). Automatic syncs must not
-- replace an existing active price for the same month that is within 1 toea.
create or replace function public.record_fuel_price(
  p_location uuid, p_type public.fuel_type, p_price numeric, p_effective_from date,
  p_source text, p_source_url text default null, p_notes text default null)
returns public.fuel_prices language plpgsql volatile security definer set search_path = public as $$
declare
  v_prev public.fuel_prices; v_row public.fuel_prices; v_status public.fuel_price_status := 'active';
  v_limit numeric := public.setting_num('fuel_auto_approve_change_pct', 25);
  v_is_service boolean := auth.uid() is null;
begin
  if not v_is_service and not public.is_super_admin() then perform public._err('Only an administrator can record fuel prices'); end if;
  if p_price is null or p_price <= 0 or p_price >= 100 then perform public._err('Enter the price in Kina per litre, e.g. 6.19'); end if;
  if p_effective_from is null then perform public._err('Effective date is required'); end if;

  -- Idempotent: an active price for that month already matches (exactly, or within
  -- 1 toea for automatic syncs) → keep it.
  select * into v_row from public.fuel_prices where location_id = p_location and fuel_type = p_type
    and effective_from = p_effective_from and status = 'active'
    and abs(price_per_litre - p_price) < case when v_is_service then 0.01 else 0.00005 end
  order by created_at limit 1;
  if v_row.id is not null then return v_row; end if;

  v_prev := public.current_fuel_price(p_location, p_type, p_effective_from);
  if v_is_service and v_prev.id is not null
     and abs(p_price - v_prev.price_per_litre) / v_prev.price_per_litre * 100 > v_limit then
    v_status := 'pending_review';
  end if;
  if v_status = 'active' then
    update public.fuel_prices set status = 'rejected', notes = coalesce(notes || ' · ', '') || 'Superseded',
           reviewed_by = auth.uid(), reviewed_at = now()
     where location_id = p_location and fuel_type = p_type and effective_from = p_effective_from and status = 'active';
  end if;

  insert into public.fuel_prices(location_id, fuel_type, price_per_litre, effective_from, source, source_url, status, notes, created_by)
  values (p_location, p_type, round(p_price, 4), p_effective_from, p_source, p_source_url, v_status, p_notes, auth.uid())
  returning * into v_row;

  if v_status = 'pending_review' then
    insert into public.notifications(user_id, type, title, body)
    select p.id, 'fuel_review', 'Review new ' || p_type || ' price',
           'K' || to_char(p_price, 'FM990.00') || '/L vs K' || to_char(v_prev.price_per_litre, 'FM990.00') || ' last month'
    from public.profiles p where p.is_active and p.role = 'super_admin';
  end if;
  return v_row;
end $$;
revoke execute on function public.record_fuel_price(uuid, public.fuel_type, numeric, date, text, text, text) from public, anon;
grant execute on function public.record_fuel_price(uuid, public.fuel_type, numeric, date, text, text, text) to authenticated, service_role;
