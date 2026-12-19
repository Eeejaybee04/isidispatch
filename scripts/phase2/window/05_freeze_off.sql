-- Phase 2 window, last step: lift the write freeze and resume the paused cron jobs.
begin;
do $$ declare t text; begin
  for t in select c.relname from pg_trigger g join pg_class c on c.oid = g.tgrelid
           where g.tgname = 'zz_maintenance_freeze' and c.relnamespace = 'public'::regnamespace loop
    execute format('drop trigger zz_maintenance_freeze on public.%I', t);
  end loop;
  if to_regclass('cron.job') is not null and to_regclass('zotkat_maintenance.paused_jobs') is not null then
    perform cron.alter_job(jobid, active := true) from zotkat_maintenance.paused_jobs;
  end if;
end $$;
drop schema if exists zotkat_maintenance cascade;
commit;
select (select count(*) from pg_trigger where tgname = 'zz_maintenance_freeze') as triggers_left,
       (select count(*) from pg_namespace where nspname = 'zotkat_maintenance') as maintenance_schema_left;
