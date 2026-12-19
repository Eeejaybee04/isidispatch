-- Phase 2 window, step 3: in-database snapshot of every public table at the moment of the freeze.
-- Not reachable through the API. Kept until the owner decides to drop it.
begin;
create schema backup_phase2_20261219;
revoke all on schema backup_phase2_20261219 from public, anon, authenticated, service_role;
do $$ declare t text; begin
  for t in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1 loop
    execute format('create table backup_phase2_20261219.%I as table public.%I', t, t);
  end loop;
end $$;
commit;
select json_object_agg(t, ok) as snapshot_matches from (
  select c.relname t, (xpath('/row/ok/text()', query_to_xml(format(
    'select (select count(*) from public.%1$I) = (select count(*) from backup_phase2_20261219.%1$I) as ok', c.relname), false, true, '')))[1]::text ok
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r') s;
