-- Phase 2 window, step 2: write freeze.
-- Every insert/update/delete/truncate on a public table coming through the API (PostgREST / edge functions:
-- session user "authenticator", or the anon/authenticated/service_role roles) fails with a clear
-- "maintenance" error, so no booking or payment can be half-written or lost. Reads keep working.
-- The minute-by-minute cron jobs are paused (only those that were active; resumed by 05_freeze_off.sql).
-- The migration session (postgres via the Management API) is not affected.
begin;
create schema if not exists zotkat_maintenance;
revoke all on schema zotkat_maintenance from public;
create table if not exists zotkat_maintenance.paused_jobs (jobid bigint primary key, jobname text, paused_at timestamptz default now());
create or replace function zotkat_maintenance.block_writes() returns trigger language plpgsql as $$
begin
  if session_user = 'authenticator' or current_user in ('anon', 'authenticated', 'service_role') then
    raise exception 'The booking system is being updated. Please try again in a few minutes.' using errcode = '55000';
  end if;
  return null;
end $$;
grant usage on schema zotkat_maintenance to anon, authenticated, service_role;
grant execute on function zotkat_maintenance.block_writes() to anon, authenticated, service_role;
do $$ declare t text; begin
  for t in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') loop
    execute format('create trigger zz_maintenance_freeze before insert or update or delete or truncate on public.%I '
                   'for each statement execute function zotkat_maintenance.block_writes()', t);
  end loop;
  if to_regclass('cron.job') is not null then
    insert into zotkat_maintenance.paused_jobs(jobid, jobname)
      select jobid, jobname from cron.job where active on conflict do nothing;
    perform cron.alter_job(jobid, active := false) from zotkat_maintenance.paused_jobs;
  end if;
end $$;
commit;
select (select count(*) from pg_trigger where tgname = 'zz_maintenance_freeze') as tables_frozen,
       (select count(*) from zotkat_maintenance.paused_jobs) as cron_jobs_paused;
