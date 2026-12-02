-- Supabase may attach app_metadata (which carries the role set by the
-- admin-users function) AFTER inserting the auth.users row, so the insert
-- trigger can miss it. Also apply the role when app_metadata is updated —
-- but only to fill a missing role, never to override one an admin changed.
create or replace function public.handle_user_role_update()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_role public.app_role;
begin
  begin
    v_role := (new.raw_app_meta_data ->> 'role')::public.app_role;
  exception when others then
    return new;
  end;
  if v_role is null then return new; end if;
  insert into public.profiles (id, full_name, phone, role, is_active)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'full_name', ''), new.raw_user_meta_data ->> 'phone', v_role, true)
  on conflict (id) do update set role = excluded.role, is_active = true
    where public.profiles.role is null;
  return new;
end $$;

drop trigger if exists on_auth_user_role_updated on auth.users;
create trigger on_auth_user_role_updated
  after update of raw_app_meta_data on auth.users
  for each row when (new.raw_app_meta_data is distinct from old.raw_app_meta_data)
  execute function public.handle_user_role_update();

-- Repair accounts created before this fix (role in app_metadata, none in profile).
update public.profiles p set role = (u.raw_app_meta_data ->> 'role')::public.app_role, is_active = true
from auth.users u
where u.id = p.id and p.role is null
  and u.raw_app_meta_data ->> 'role' in ('super_admin', 'dispatcher', 'driver', 'vehicle_owner');
