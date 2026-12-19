-- Phase 2 window, step 1: is it safe to start? (read-only)
-- Shows open API transactions, trips in progress, payments in flight and recent writes.
select json_build_object(
  'now_png', to_char(now() at time zone 'Pacific/Port_Moresby', 'YYYY-MM-DD HH24:MI:SS'),
  'migration', (select max(version) from supabase_migrations.schema_migrations),
  'open_api_transactions', (select count(*) from pg_stat_activity
      where usename = 'authenticator' and state in ('active', 'idle in transaction', 'idle in transaction (aborted)')
        and pid <> pg_backend_pid()),
  'oldest_open_transaction_s', (select coalesce(max(extract(epoch from now() - xact_start))::int, 0) from pg_stat_activity
      where xact_start is not null and pid <> pg_backend_pid() and usename in ('authenticator', 'postgres')),
  'bookings_in_progress', (select json_object_agg(status, n) from (select status::text, count(*) n from public.bookings
      where status::text not in ('trip_completed', 'cancelled', 'declined', 'expired') group by 1) s),
  'payment_intents_open', (select count(*) from public.payment_intents
      where status in ('created', 'pending') and coalesce(expires_at, now()) >= now()),
  'writes_last_15_min', json_build_object(
      'bookings', (select count(*) from public.bookings where greatest(created_at, updated_at) > now() - interval '15 minutes'),
      'payments', (select count(*) from public.payments where recorded_at > now() - interval '15 minutes'),
      'audit', (select count(*) from public.audit_logs where created_at > now() - interval '15 minutes')),
  'drivers_online', (select count(*) from public.drivers where availability::text = 'available'),
  'freeze_active', exists (select 1 from pg_trigger where tgname = 'zz_maintenance_freeze')
) as preflight;
