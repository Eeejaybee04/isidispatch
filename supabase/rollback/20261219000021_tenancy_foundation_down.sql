-- =============================================================================
-- ROLLBACK for 20261219000021_tenancy_foundation.sql (Zotkat Mobility Phase 1)
--
-- Removes everything Phase 1 added and returns the schema to migration 20.
-- No business rows are deleted: only the added tenant_id columns, the new
-- platform tables and their functions/triggers are dropped.
-- Run as the database owner (postgres), then:
--   delete from supabase_migrations.schema_migrations where version = '20261219000021';
-- A full data snapshot also exists in schema backup_phase1_20261219.
-- =============================================================================
begin;
drop trigger if exists trg_profiles_membership on public.profiles;
do $$
declare t text;
begin
  foreach t in array array['locations', 'service_zones', 'user_locations', 'customers', 'vehicle_owners', 'service_classes',
               'vehicles', 'drivers', 'vehicle_assignments', 'driver_documents', 'driver_locations',
               'pricing_rules', 'fare_rules', 'fuel_prices', 'fare_quotes', 'bookings', 'booking_status_history',
               'booking_pins', 'payments', 'payment_intents', 'payment_webhook_events', 'revenue_allocations',
               'expenses', 'notifications', 'audit_logs'] loop
    execute format('drop trigger if exists trg_00_tenant on public.%I', t);
    execute format('alter table public.%I drop column if exists tenant_id', t);
  end loop;
end $$;
drop function if exists public.tenant_integrity_report();
drop function if exists public.tg_set_tenant();
drop function if exists public.tg_profiles_membership();
drop function if exists public._tenant_role_for(public.app_role);
drop function if exists public._tenant_parents();
drop function if exists public._tenant_tables();
drop function if exists public._default_tenant_id();
drop policy if exists tenants_member_read on public.tenants;
drop table if exists public.platform_staff;
drop table if exists public.tenant_memberships;
drop table if exists public.tenant_domains;
drop table if exists public.tenants;
drop table if exists public.jurisdictions;
drop type if exists public.tenant_role;
commit;
