-- =============================================================================
-- Zotkat Mobility — Phase 2 (4/4): operator and platform administration
--
-- Operator side (an operator's owners/admins, inside their own operator only):
--   my_context, set_active_tenant, list_members, set_member_role,
--   get_settings, set_setting,
--   grant_platform_access / revoke_platform_access / list_platform_access
--     (time-limited, role-limited access for named Zotkat staff — the only way
--      Zotkat staff can see an operator's data; every step is audited)
-- Platform side (Zotkat staff, MFA required):
--   platform_list_tenants, platform_set_staff, platform_create_tenant
--   (off until onboarding is approved), platform_set_tenant_status,
--   platform_set_tenant_operating_model, platform_set_tenant_domain,
--   platform_assign_operator_owner
-- Server side (service role only):
--   platform_bootstrap_owner — names the first Zotkat platform owner. NOT run
--     by any migration: it is run once, after the owner confirms their login.
--   admin_authorise_account / _admin_add_member — used by the admin-users
--     edge function so account creation and password resets stay inside the
--     caller's operator.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
create or replace function public._actor_level()
returns text language sql stable security definer set search_path = public as $$
  select case
    when auth.uid() is null then case when public._jwt_role() = 'anon' then 'public' else 'system' end
    when exists (select 1 from public._my_membership() m where m.grant_id is not null) then 'platform_grant'
    when public.current_tenant_id() is not null then 'operator'
    when exists (select 1 from public.platform_staff s where s.user_id = auth.uid()) then 'platform'
    else 'public' end
$$;

create or replace function public._audit(p_action text, p_table text, p_record text, p_data jsonb, p_tenant uuid)
returns void language sql security definer set search_path = public as $$
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data, tenant_id, actor_level)
  values (auth.uid(), p_action, p_table, p_record, p_data, p_tenant, public._actor_level());
$$;

create or replace function public._require_platform(p_roles text[])
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then perform public._err('Not signed in'); end if;
  if not exists (select 1 from public.platform_staff s where s.user_id = auth.uid() and s.is_active
                 and (p_roles is null or s.role = any(p_roles))) then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if public.current_aal() <> 'aal2' then
    raise exception 'Sign in with your authenticator app (MFA) to use Zotkat platform functions' using errcode = '42501';
  end if;
end $$;

create or replace function public._user_by_email(p_email text)
returns uuid language sql stable security definer set search_path = public as $$
  select id from auth.users where lower(email) = lower(trim(p_email))
$$;

-- -----------------------------------------------------------------------------
-- Operator side
-- -----------------------------------------------------------------------------
create or replace function public.my_context()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'user_id', auth.uid(),
    'aal', public.current_aal(),
    'tenant', (select jsonb_build_object('id', t.id, 'slug', t.slug, 'name', t.name, 'status', t.status,
                                         'operating_model', t.operating_model, 'booking_prefix', t.booking_prefix)
                 from public.tenants t where t.id = public.current_tenant_id()),
    'role', public.current_tenant_role(),
    'app_role', public.current_app_role(),
    'via_platform_grant', exists (select 1 from public._my_membership() m where m.grant_id is not null),
    -- memberships the user could use, including ones that need MFA first
    'memberships', coalesce((select jsonb_agg(jsonb_build_object(
          'tenant_id', t.id, 'name', t.name, 'role', m.role, 'expires_at', m.expires_at,
          'via_platform_grant', m.grant_id is not null,
          'mfa_required', m.grant_id is not null
             or (m.role in ('operator_owner', 'operator_admin')
                 and coalesce((select (s.value #>> '{}')::numeric from public.tenant_settings s
                               where s.tenant_id = m.tenant_id and s.key = 'require_mfa_for_admins'), 0) = 1))
          order by t.name)
        from public.tenant_memberships m join public.tenants t on t.id = m.tenant_id
        where m.user_id = auth.uid() and m.is_active and t.status in ('active', 'onboarding')
          and (m.expires_at is null or m.expires_at > now())), '[]'::jsonb),
    'platform_role', (select s.role from public.platform_staff s where s.user_id = auth.uid() and s.is_active),
    'platform_active', public.is_platform_staff())
$$;

create or replace function public.set_active_tenant(p_tenant uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then perform public._err('Not signed in'); end if;
  if not exists (select 1 from public.tenant_memberships m join public.tenants t on t.id = m.tenant_id
                 where m.user_id = auth.uid() and m.tenant_id = p_tenant and m.is_active
                   and t.status in ('active', 'onboarding') and (m.expires_at is null or m.expires_at > now())) then
    raise exception 'You are not a member of that operator' using errcode = '42501';
  end if;
  perform set_config('app.syncing', '1', true);
  update public.profiles set active_tenant_id = p_tenant where id = auth.uid();
  perform set_config('app.syncing', '', true);
  perform public._sync_profile_role(auth.uid());
  return public.my_context();
end $$;

create or replace function public.list_members()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_t uuid := public.current_tenant_id();
begin
  if not public.is_super_admin() then raise exception 'Not authorised' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'user_id', m.user_id, 'email', u.email, 'full_name', p.full_name, 'phone', p.phone,
      'role', m.role, 'is_active', m.is_active, 'expires_at', m.expires_at, 'grant_id', m.grant_id,
      'location_ids', coalesce((select jsonb_agg(ul.location_id) from public.user_locations ul
                                join public.locations l on l.id = ul.location_id
                                where ul.user_id = m.user_id and l.tenant_id = v_t), '[]'::jsonb),
      'is_me', m.user_id = auth.uid())
      order by m.is_active desc, m.role, p.full_name)
    from public.tenant_memberships m
    join public.profiles p on p.id = m.user_id
    left join auth.users u on u.id = m.user_id
    where m.tenant_id = v_t), '[]'::jsonb);
end $$;

-- Change a staff member's role, active state and dispatch locations.
-- Drivers, vehicle owners and customers are managed from their own pages.
create or replace function public.set_member_role(p_user uuid, p_role public.tenant_role, p_active boolean default true,
                                                  p_location_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_t uuid := public.current_tenant_id();
  m public.tenant_memberships;
  v_staff public.tenant_role[] := array['operator_owner', 'operator_admin', 'dispatcher', 'finance_officer', 'fleet_manager']::public.tenant_role[];
begin
  if not public.is_super_admin() then raise exception 'Not authorised' using errcode = '42501'; end if;
  if exists (select 1 from public._my_membership() x where x.grant_id is not null) then
    raise exception 'Zotkat support access cannot change staff roles' using errcode = '42501';
  end if;
  if p_user = auth.uid() then raise exception 'You cannot change your own role' using errcode = '42501'; end if;
  select * into m from public.tenant_memberships where tenant_id = v_t and user_id = p_user;
  if m.id is null then perform public._err('This person is not a member of your operator'); end if;
  if m.grant_id is not null then perform public._err('Zotkat support access is changed under Support access'); end if;
  if not (m.role = any(v_staff)) or not (p_role = any(v_staff)) then
    perform public._err('Only staff roles can be changed here (drivers, vehicle owners and customers have their own pages)');
  end if;
  if (m.role = 'operator_owner' or p_role = 'operator_owner') and not public.is_operator_owner() then
    raise exception 'Only an operator owner can add or change owners' using errcode = '42501';
  end if;
  if p_location_ids is not null and exists (select 1 from unnest(p_location_ids) x
                                            where not exists (select 1 from public.locations l where l.id = x and l.tenant_id = v_t)) then
    perform public._err('Unknown location');
  end if;
  update public.tenant_memberships set role = p_role, is_active = coalesce(p_active, true) where id = m.id;
  if p_location_ids is not null then
    delete from public.user_locations ul using public.locations l
     where ul.user_id = p_user and l.id = ul.location_id and l.tenant_id = v_t and not (ul.location_id = any(p_location_ids));
    insert into public.user_locations(user_id, location_id)
    select p_user, x from unnest(p_location_ids) x
    where not exists (select 1 from public.user_locations ul where ul.user_id = p_user and ul.location_id = x);
  end if;
  return jsonb_build_object('user_id', p_user, 'role', p_role, 'is_active', coalesce(p_active, true));
end $$;

-- Settings: the operator's own values (tenant scope) and, for Zotkat
-- owners/admins, the platform values.
create or replace function public.get_settings()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_t uuid := public.current_tenant_id();
  v_op boolean := public.is_staff() or public.can_finance() or public.can_fleet();
  v_plat boolean := public.is_platform_staff(array['platform_owner', 'platform_admin']);
begin
  if not v_op and not v_plat then raise exception 'Not authorised' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'key', s.key, 'description', s.description, 'is_public', s.is_public, 'scope', s.scope,
      'value', case when s.scope = 'tenant' then coalesce(ts.value, s.value) else s.value end,
      'updated_at', case when s.scope = 'tenant' then ts.updated_at else s.updated_at end,
      'editable', case when s.scope = 'tenant' then public.is_super_admin() else v_plat end)
      order by s.scope desc, s.key)
    from public.settings s
    left join public.tenant_settings ts on ts.tenant_id = v_t and ts.key = s.key
    where (s.scope = 'tenant' and v_op) or (s.scope = 'platform' and v_plat)), '[]'::jsonb);
end $$;

create or replace function public.set_setting(p_key text, p_value jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_scope text; v_t uuid := public.current_tenant_id();
begin
  select scope into v_scope from public.settings where key = p_key;
  if v_scope is null then perform public._err('Unknown setting'); end if;
  if p_value is null then perform public._err('A value is required'); end if;
  if v_scope = 'platform' then
    perform public._require_platform(array['platform_owner', 'platform_admin']);
    update public.settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
    perform public._audit('SET_PLATFORM_SETTING', 'settings', p_key, jsonb_build_object('key', p_key, 'value', p_value), null);
    return jsonb_build_object('key', p_key, 'value', p_value, 'scope', v_scope);
  end if;
  if not public.is_super_admin() then raise exception 'Not authorised' using errcode = '42501'; end if;
  if p_key in ('require_mfa_for_admins', 'platform_access_max_hours') then
    if not public.is_operator_owner() then raise exception 'Only an operator owner can change security settings' using errcode = '42501'; end if;
    if exists (select 1 from public._my_membership() x where x.grant_id is not null) then
      raise exception 'Zotkat support access cannot change security settings' using errcode = '42501';
    end if;
  end if;
  if p_key = 'timezone' and not exists (select 1 from pg_timezone_names where name = p_value #>> '{}') then
    perform public._err('Unknown time zone');
  end if;
  if p_key = 'platform_access_max_hours' and not ((p_value #>> '{}')::numeric between 1 and 720) then
    perform public._err('Support access can last between 1 and 720 hours');
  end if;
  insert into public.tenant_settings(tenant_id, key, value, updated_by, updated_at)
  values (v_t, p_key, p_value, auth.uid(), now())
  on conflict (tenant_id, key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();
  return jsonb_build_object('key', p_key, 'value', p_value, 'scope', v_scope);
end $$;

-- Let a named Zotkat staff member work inside this operator for a limited time
create or replace function public.grant_platform_access(p_email text, p_role public.tenant_role, p_hours numeric, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_t uuid := public.current_tenant_id();
  v_user uuid := public._user_by_email(p_email);
  v_prole text;
  v_max numeric := coalesce(public.setting_num('platform_access_max_hours', 72), 72);
  v_grant public.tenant_access_grants;
  v_existing public.tenant_memberships;
begin
  if not public.is_super_admin() then raise exception 'Not authorised' using errcode = '42501'; end if;
  if exists (select 1 from public._my_membership() x where x.grant_id is not null) then
    raise exception 'Zotkat support access cannot grant access' using errcode = '42501';
  end if;
  select role into v_prole from public.platform_staff where user_id = v_user and is_active;
  if v_prole is null then perform public._err('That email is not an active Zotkat staff account'); end if;
  if p_role not in ('operator_admin', 'dispatcher', 'finance_officer', 'fleet_manager') then
    perform public._err('Zotkat staff can be given an admin, dispatcher, finance or fleet role only');
  end if;
  -- least privilege: each Zotkat role can receive only the access its job needs
  if (v_prole = 'platform_support' and p_role not in ('dispatcher', 'fleet_manager'))
     or (v_prole = 'platform_finance' and p_role <> 'finance_officer') then
    perform public._err('A ' || replace(v_prole, '_', ' ') || ' cannot be given the ' || replace(p_role::text, '_', ' ') || ' role');
  end if;
  if p_hours is null or p_hours <= 0 or p_hours > v_max then
    perform public._err('Access can last up to ' || v_max || ' hours');
  end if;
  select * into v_existing from public.tenant_memberships where tenant_id = v_t and user_id = v_user;
  if v_existing.id is not null and v_existing.grant_id is null then
    perform public._err('This person already has a normal account in your operator');
  end if;
  insert into public.tenant_access_grants(tenant_id, user_id, role, reason, expires_at, granted_by)
  values (v_t, v_user, p_role, trim(p_reason), now() + make_interval(secs => (p_hours * 3600)::int), auth.uid())
  returning * into v_grant;
  insert into public.tenant_memberships(tenant_id, user_id, role, is_active, expires_at, grant_id, created_by)
  values (v_t, v_user, p_role, true, v_grant.expires_at, v_grant.id, auth.uid())
  on conflict (tenant_id, user_id) do update
    set role = excluded.role, is_active = true, expires_at = excluded.expires_at, grant_id = excluded.grant_id, created_by = excluded.created_by;
  return jsonb_build_object('grant_id', v_grant.id, 'expires_at', v_grant.expires_at, 'role', p_role);
end $$;

create or replace function public.revoke_platform_access(p_grant uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g public.tenant_access_grants;
begin
  select * into g from public.tenant_access_grants where id = p_grant;
  if g.id is null then perform public._err('Unknown access grant'); end if;
  -- the operator's own owners/admins, the Zotkat staff member themselves, or the platform owner
  if not ((public.is_super_admin() and public.current_tenant_id() = g.tenant_id
           and not exists (select 1 from public._my_membership() x where x.grant_id is not null))
          or g.user_id = auth.uid()
          or public.is_platform_staff(array['platform_owner'])) then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  update public.tenant_access_grants set revoked_at = coalesce(revoked_at, now()), revoked_by = coalesce(revoked_by, auth.uid())
   where id = p_grant;
  perform set_config('app.tenant_id', g.tenant_id::text, true);
  update public.tenant_memberships set is_active = false, expires_at = least(coalesce(expires_at, now()), now())
   where grant_id = p_grant;
  return jsonb_build_object('grant_id', p_grant, 'revoked', true);
end $$;

create or replace function public.list_platform_access()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_super_admin() then raise exception 'Not authorised' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', g.id, 'email', u.email, 'full_name', p.full_name, 'role', g.role, 'reason', g.reason,
      'starts_at', g.starts_at, 'expires_at', g.expires_at, 'revoked_at', g.revoked_at,
      'active', g.revoked_at is null and g.expires_at > now(),
      'granted_by', (select full_name from public.profiles where id = g.granted_by))
      order by g.created_at desc)
    from public.tenant_access_grants g
    join public.profiles p on p.id = g.user_id
    left join auth.users u on u.id = g.user_id
    where g.tenant_id = public.current_tenant_id()), '[]'::jsonb);
end $$;

-- -----------------------------------------------------------------------------
-- Platform side (Zotkat staff, MFA required)
-- -----------------------------------------------------------------------------
-- Operators at a glance — no customer, driver or staff personal data
create or replace function public.platform_list_tenants()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public._require_platform(null);
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', t.id, 'slug', t.slug, 'name', t.name, 'status', t.status, 'operating_model', t.operating_model,
      'jurisdiction', t.jurisdiction_code, 'booking_prefix', t.booking_prefix, 'is_default', t.is_default,
      'created_at', t.created_at,
      'locations', (select count(*) from public.locations l where l.tenant_id = t.id),
      'drivers', (select count(*) from public.drivers d where d.tenant_id = t.id and d.is_active),
      'vehicles', (select count(*) from public.vehicles v where v.tenant_id = t.id),
      'domains', coalesce((select jsonb_agg(jsonb_build_object('hostname', d.hostname, 'kind', d.kind,
                                     'is_primary', d.is_primary, 'verified', d.verified_at is not null))
                           from public.tenant_domains d where d.tenant_id = t.id), '[]'::jsonb))
      order by t.created_at)
    from public.tenants t), '[]'::jsonb);
end $$;

create or replace function public.platform_set_staff(p_email text, p_role text, p_active boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_user uuid := public._user_by_email(p_email);
begin
  perform public._require_platform(array['platform_owner']);
  if v_user is null then perform public._err('No account with that email'); end if;
  if v_user = auth.uid() then raise exception 'You cannot change your own platform role' using errcode = '42501'; end if;
  if p_role not in ('platform_owner', 'platform_admin', 'platform_support', 'platform_finance', 'platform_service_agent') then
    perform public._err('Unknown platform role');
  end if;
  insert into public.platform_staff(user_id, role, is_active, created_by)
  values (v_user, p_role, coalesce(p_active, true), auth.uid())
  on conflict (user_id) do update set role = excluded.role, is_active = excluded.is_active;
  return jsonb_build_object('user_id', v_user, 'role', p_role, 'is_active', coalesce(p_active, true));
end $$;

create or replace function public.platform_create_tenant(p_slug text, p_name text, p_booking_prefix text,
  p_jurisdiction text default 'PG', p_operating_model text default 'self_service')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t uuid; v_tz text; v_cur text;
begin
  perform public._require_platform(array['platform_owner', 'platform_admin']);
  if coalesce((select (value #>> '{}')::numeric from public.settings where key = 'tenant_onboarding_enabled'), 0) <> 1 then
    perform public._err('Operator onboarding is switched off (tenant_onboarding_enabled)');
  end if;
  select timezone, currency_code into v_tz, v_cur from public.jurisdictions where code = p_jurisdiction;
  if v_tz is null then perform public._err('Unknown jurisdiction'); end if;
  insert into public.tenants(slug, name, jurisdiction_code, status, operating_model, booking_prefix)
  values (lower(trim(p_slug)), trim(p_name), p_jurisdiction, 'onboarding', p_operating_model, upper(trim(p_booking_prefix)))
  returning id into v_t;
  insert into public.tenant_settings(tenant_id, key, value)
  select v_t, s.key, case s.key when 'company_name' then to_jsonb(trim(p_name))
                                when 'timezone' then to_jsonb(v_tz)
                                when 'currency' then to_jsonb(v_cur)
                                else s.value end
  from public.settings s where s.scope = 'tenant'
  on conflict (tenant_id, key) do nothing;
  return jsonb_build_object('tenant_id', v_t, 'status', 'onboarding');
end $$;

create or replace function public.platform_set_tenant_status(p_tenant uuid, p_status text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public._require_platform(array['platform_owner', 'platform_admin']);
  if (select is_default from public.tenants where id = p_tenant) and p_status <> 'active' then
    perform public._err('The default operator cannot be suspended from the app');
  end if;
  update public.tenants set status = p_status where id = p_tenant;
  if not found then perform public._err('Unknown operator'); end if;
  return jsonb_build_object('tenant_id', p_tenant, 'status', p_status);
end $$;

create or replace function public.platform_set_tenant_operating_model(p_tenant uuid, p_model text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public._require_platform(array['platform_owner', 'platform_admin']);
  update public.tenants set operating_model = p_model where id = p_tenant;
  if not found then perform public._err('Unknown operator'); end if;
  return jsonb_build_object('tenant_id', p_tenant, 'operating_model', p_model);
end $$;

-- Hostnames only count for public tenant resolution once verified_at is set
create or replace function public.platform_set_tenant_domain(p_tenant uuid, p_hostname text, p_kind text,
  p_primary boolean default false, p_verified boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_host text := lower(trim(p_hostname)); v_id uuid;
begin
  perform public._require_platform(array['platform_owner', 'platform_admin']);
  if exists (select 1 from public.tenant_domains where hostname = v_host and tenant_id <> p_tenant) then
    perform public._err('That address belongs to another operator');
  end if;
  perform set_config('app.tenant_id', p_tenant::text, true);
  if p_primary then update public.tenant_domains set is_primary = false where tenant_id = p_tenant and hostname <> v_host; end if;
  insert into public.tenant_domains(tenant_id, hostname, kind, is_primary, verified_at)
  values (p_tenant, v_host, p_kind, coalesce(p_primary, false), case when p_verified then now() end)
  on conflict (hostname) do update set kind = excluded.kind, is_primary = excluded.is_primary,
    verified_at = case when p_verified then coalesce(public.tenant_domains.verified_at, now()) end
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'hostname', v_host, 'verified', p_verified);
end $$;

create or replace function public.platform_assign_operator_owner(p_tenant uuid, p_email text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_user uuid := public._user_by_email(p_email);
begin
  perform public._require_platform(array['platform_owner', 'platform_admin']);
  if v_user is null then perform public._err('No account with that email'); end if;
  if not exists (select 1 from public.tenants where id = p_tenant) then perform public._err('Unknown operator'); end if;
  perform set_config('app.tenant_id', p_tenant::text, true);
  insert into public.tenant_memberships(tenant_id, user_id, role, is_active, created_by)
  values (p_tenant, v_user, 'operator_owner', true, auth.uid())
  on conflict (tenant_id, user_id) do update set role = 'operator_owner', is_active = true, grant_id = null, expires_at = null;
  return jsonb_build_object('tenant_id', p_tenant, 'user_id', v_user, 'role', 'operator_owner');
end $$;

-- -----------------------------------------------------------------------------
-- Server side (service role only)
-- -----------------------------------------------------------------------------
-- Names the first Zotkat platform owner. Run once, by hand, after the owner
-- has confirmed which verified login to use. Refuses if an owner exists.
create or replace function public.platform_bootstrap_owner(p_email text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_user uuid := public._user_by_email(p_email);
begin
  if public._is_end_user() then raise exception 'Not authorised' using errcode = '42501'; end if;
  if exists (select 1 from public.platform_staff where role = 'platform_owner' and is_active) then
    perform public._err('A platform owner already exists; use platform_set_staff');
  end if;
  if v_user is null then perform public._err('No account with that email'); end if;
  if (select to_jsonb(u) ->> 'email_confirmed_at' from auth.users u where u.id = v_user) is null then
    perform public._err('That email address has not been verified');
  end if;
  insert into public.profiles(id, full_name) values (v_user, '') on conflict (id) do nothing;
  insert into public.platform_staff(user_id, role, is_active) values (v_user, 'platform_owner', true)
  on conflict (user_id) do update set role = 'platform_owner', is_active = true;
  return jsonb_build_object('user_id', v_user, 'role', 'platform_owner',
    'note', 'Platform functions require the owner to sign in with an authenticator app (MFA).');
end $$;

-- Called by the admin-users edge function with the CALLER's token: decides
-- whether the caller may create an account / reset a password, and in which
-- operator. Returns the operator id.
create or replace function public.admin_authorise_account(p_action text, p_role text default null, p_target uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_t uuid := public.current_tenant_id();
  v_role public.tenant_role;
  v_target public.tenant_memberships;
begin
  if not public.is_super_admin() then
    raise exception 'Only an operator owner or administrator can manage accounts' using errcode = '42501';
  end if;
  if exists (select 1 from public._my_membership() x where x.grant_id is not null) then
    raise exception 'Zotkat support access cannot manage accounts' using errcode = '42501';
  end if;
  if p_action = 'create_user' then
    v_role := case p_role when 'super_admin' then 'operator_admin' else p_role end::public.tenant_role;
    if v_role = 'customer' then perform public._err('Customers create their own accounts'); end if;
    if v_role = 'operator_owner' and not public.is_operator_owner() then
      raise exception 'Only an operator owner can add owners' using errcode = '42501';
    end if;
    return jsonb_build_object('tenant_id', v_t, 'role', v_role);
  elsif p_action = 'set_password' then
    if p_target is null or p_target = auth.uid() then perform public._err('Use "change password" for your own account'); end if;
    select * into v_target from public.tenant_memberships where tenant_id = v_t and user_id = p_target;
    if v_target.id is null or v_target.grant_id is not null then
      raise exception 'This account does not belong to your operator' using errcode = '42501';
    end if;
    -- a login shared with another operator, or a Zotkat staff login, is not this operator's to reset
    if exists (select 1 from public.tenant_memberships where user_id = p_target and tenant_id <> v_t)
       or exists (select 1 from public.platform_staff where user_id = p_target) then
      raise exception 'This account is shared with another organisation; ask the person to reset it themselves' using errcode = '42501';
    end if;
    if v_target.role = 'operator_owner' and not public.is_operator_owner() then
      raise exception 'Only an operator owner can reset an owner''s password' using errcode = '42501';
    end if;
    return jsonb_build_object('tenant_id', v_t, 'role', v_target.role);
  end if;
  perform public._err('Unknown action');
end $$;

-- Links a newly created login to an operator (service role only; the edge
-- function calls admin_authorise_account first and passes its result).
create or replace function public._admin_add_member(p_tenant uuid, p_user uuid, p_role public.tenant_role, p_actor uuid,
  p_full_name text default null, p_phone text default null, p_location_ids uuid[] default null, p_driver uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if public._is_end_user() then raise exception 'Not authorised' using errcode = '42501'; end if;
  perform set_config('app.tenant_id', p_tenant::text, true);
  insert into public.profiles(id, full_name, phone) values (p_user, coalesce(p_full_name, ''), p_phone)
  on conflict (id) do update set full_name = coalesce(nullif(excluded.full_name, ''), public.profiles.full_name),
                                 phone = coalesce(excluded.phone, public.profiles.phone);
  insert into public.tenant_memberships(tenant_id, user_id, role, is_active, created_by)
  values (p_tenant, p_user, p_role, true, p_actor)
  on conflict (tenant_id, user_id) do update set role = excluded.role, is_active = true, grant_id = null, expires_at = null;
  if p_location_ids is not null then
    insert into public.user_locations(user_id, location_id)
    select p_user, l.id from public.locations l where l.id = any(p_location_ids) and l.tenant_id = p_tenant
    on conflict do nothing;
  end if;
  if p_driver is not null then
    update public.drivers set profile_id = p_user where id = p_driver and tenant_id = p_tenant and profile_id is null;
    if not found then perform public._err('Driver not found, or already has a login'); end if;
  end if;
  perform public._sync_profile_role(p_user);
  insert into public.audit_logs(actor_id, action, table_name, record_id, new_data, tenant_id, actor_level)
  values (p_actor, 'CREATE_USER', 'auth.users', p_user::text,
          jsonb_build_object('role', p_role, 'driver_id', p_driver, 'location_ids', p_location_ids), p_tenant, 'operator');
  return jsonb_build_object('user_id', p_user, 'tenant_id', p_tenant, 'role', p_role);
end $$;

-- -----------------------------------------------------------------------------
-- Permissions
-- -----------------------------------------------------------------------------
revoke execute on function public._actor_level(), public._audit(text, text, text, jsonb, uuid), public._require_platform(text[]),
  public._user_by_email(text), public.platform_bootstrap_owner(text),
  public._admin_add_member(uuid, uuid, public.tenant_role, uuid, text, text, uuid[], uuid)
  from public, anon, authenticated;
grant execute on function public.platform_bootstrap_owner(text),
  public._admin_add_member(uuid, uuid, public.tenant_role, uuid, text, text, uuid[], uuid) to service_role;

revoke execute on function public.my_context(), public.set_active_tenant(uuid), public.list_members(),
  public.set_member_role(uuid, public.tenant_role, boolean, uuid[]), public.get_settings(), public.set_setting(text, jsonb),
  public.grant_platform_access(text, public.tenant_role, numeric, text), public.revoke_platform_access(uuid),
  public.list_platform_access(), public.platform_list_tenants(), public.platform_set_staff(text, text, boolean),
  public.platform_create_tenant(text, text, text, text, text), public.platform_set_tenant_status(uuid, text),
  public.platform_set_tenant_operating_model(uuid, text), public.platform_set_tenant_domain(uuid, text, text, boolean, boolean),
  public.platform_assign_operator_owner(uuid, text), public.admin_authorise_account(text, text, uuid)
  from public, anon;
grant execute on function public.my_context(), public.set_active_tenant(uuid), public.list_members(),
  public.set_member_role(uuid, public.tenant_role, boolean, uuid[]), public.get_settings(), public.set_setting(text, jsonb),
  public.grant_platform_access(text, public.tenant_role, numeric, text), public.revoke_platform_access(uuid),
  public.list_platform_access(), public.platform_list_tenants(), public.platform_set_staff(text, text, boolean),
  public.platform_create_tenant(text, text, text, text, text), public.platform_set_tenant_status(uuid, text),
  public.platform_set_tenant_operating_model(uuid, text), public.platform_set_tenant_domain(uuid, text, text, boolean, boolean),
  public.platform_assign_operator_owner(uuid, text), public.admin_authorise_account(text, text, uuid)
  to authenticated, service_role;

commit;
