-- =============================================================================
-- Schedule the ICCC fuel price check: daily 09:15 PNG time on the 1st–15th
-- (ICCC publishes between ~5th and 11th; the sync is idempotent).
-- Needs Supabase's pg_cron + pg_net and two Vault secrets created once:
--   select vault.create_secret('<project-url>/functions/v1/fuel-price-sync', 'fuel_sync_url');
--   select vault.create_secret('<random secret, same as CRON_SECRET>', 'fuel_sync_secret');
-- Skipped on plain PostgreSQL (tests).
-- =============================================================================
do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net') then
    raise notice 'pg_cron/pg_net not available — skipping fuel sync schedule';
    return;
  end if;
  create extension if not exists pg_cron;
  create extension if not exists pg_net;
  perform cron.unschedule(jobid) from cron.job where jobname = 'iccc-fuel-price-sync';
  perform cron.schedule('iccc-fuel-price-sync', '15 23 1-15 * *', $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'fuel_sync_url'),
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'fuel_sync_secret')),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000)
    where exists (select 1 from vault.decrypted_secrets where name = 'fuel_sync_url')
  $job$);
end
$outer$;
