-- =============================================================================
-- Keep the Google Maps bill under control
--
-- * Route memory: the same trip (pins within ~10 m) reuses the road distance
--   Google gave earlier instead of asking again. Routing is traffic-unaware,
--   so the distance does not change.
-- * Daily safety limit: after N Google route units in a PNG day the app stops
--   calling Google and prices from estimates; admins are told once that day.
-- * Usage counter per day, shown to administrators.
-- =============================================================================

insert into public.settings(key, value, description, is_public) values
  ('google_routes_daily_limit', '2000', 'Most Google route units the app may use per day (1 unit = 1 route or 1 matrix element). Above it, fares are estimated and drivers are not listed until the next day. 0 = no Google calls.', false),
  ('route_cache_hours', '24', 'Hours a trip''s road distance is reused for the same pins (within about 10 m) before asking Google again', false)
on conflict (key) do nothing;

create table if not exists public.route_cache (
  cache_key  text primary key,
  value      jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.google_api_usage (
  day        date not null,
  api        text not null,
  units      int not null default 0,
  cache_hits int not null default 0,
  refused    int not null default 0,
  primary key (day, api)
);

alter table public.route_cache enable row level security;
alter table public.google_api_usage enable row level security;
revoke all on public.route_cache, public.google_api_usage from anon, authenticated;
grant all on public.route_cache, public.google_api_usage to service_role;
grant select on public.google_api_usage to authenticated;
create policy google_api_usage_admin_read on public.google_api_usage for select to authenticated using (public.is_super_admin());

create or replace function public._png_today()
returns date language sql stable as $$ select (now() at time zone public.app_tz())::date $$;

create or replace function public.route_cache_get(p_key text)
returns jsonb language sql stable security definer set search_path = public as $$
  select value from public.route_cache
   where cache_key = p_key
     and created_at > now() - make_interval(hours => public.setting_num('route_cache_hours', 24)::int)
$$;

create or replace function public.route_cache_put(p_key text, p_value jsonb)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  insert into public.route_cache(cache_key, value) values (p_key, p_value)
  on conflict (cache_key) do update set value = excluded.value, created_at = now();
  -- keep the table small
  if random() < 0.02 then
    delete from public.route_cache where created_at < now() - interval '7 days';
  end if;
end $$;

create or replace function public.google_usage_hit(p_api text)
returns void language sql volatile security definer set search_path = public as $$
  insert into public.google_api_usage(day, api, cache_hits) values (public._png_today(), p_api, 1)
  on conflict (day, api) do update set cache_hits = google_api_usage.cache_hits + 1;
$$;

-- Reserve p_units of today's allowance. False = limit reached, do not call Google.
create or replace function public.google_usage_take(p_api text, p_units int)
returns boolean language plpgsql volatile security definer set search_path = public as $$
declare
  v_limit int := public.setting_num('google_routes_daily_limit', 2000)::int;
  v_used int; v_refused int;
begin
  perform pg_advisory_xact_lock(hashtext('google_usage'));
  select coalesce(sum(units), 0), coalesce(sum(refused), 0) into v_used, v_refused
    from public.google_api_usage where day = public._png_today();
  if v_used + greatest(p_units, 1) > v_limit then
    insert into public.google_api_usage(day, api, refused) values (public._png_today(), p_api, 1)
    on conflict (day, api) do update set refused = google_api_usage.refused + 1;
    if v_refused = 0 then
      insert into public.notifications(user_id, type, title, body)
      select p.id, 'google_limit', 'Google Maps daily limit reached',
             'The app used its ' || v_limit || ' Google route units for today. Fares are estimated and drivers are not listed until tomorrow. Raise google_routes_daily_limit in Settings if this is real demand.'
        from public.profiles p where p.is_active and p.role = 'super_admin';
    end if;
    return false;
  end if;
  insert into public.google_api_usage(day, api, units) values (public._png_today(), p_api, greatest(p_units, 1))
  on conflict (day, api) do update set units = google_api_usage.units + greatest(p_units, 1);
  return true;
end $$;

revoke execute on function public.route_cache_get(text), public.route_cache_put(text, jsonb),
  public.google_usage_hit(text), public.google_usage_take(text, int) from public, anon, authenticated;
grant execute on function public.route_cache_get(text), public.route_cache_put(text, jsonb),
  public.google_usage_hit(text), public.google_usage_take(text, int) to service_role;
