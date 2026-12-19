-- =============================================================================
-- Zotkat Mobility — Phase 2 (1/4): role names
--
-- New enum values are added in their own migration because PostgreSQL cannot
-- use a value in the same transaction that adds it.
--
-- Operator (tenant) roles:
--   operator_owner, operator_admin, dispatcher, finance_officer, fleet_manager,
--   vehicle_owner, driver, customer
-- app_role is the compatibility role the existing app reads from profiles.role;
-- it now mirrors the user's role in their active operator.
-- Purely additive. Enum values cannot be removed without rebuilding the type,
-- so the rollback leaves them in place (unused values are harmless).
-- =============================================================================

alter type public.tenant_role add value if not exists 'operator_owner' before 'operator_admin';
alter type public.tenant_role add value if not exists 'finance_officer';
alter type public.tenant_role add value if not exists 'fleet_manager';
alter type public.tenant_role add value if not exists 'customer';

alter type public.app_role add value if not exists 'finance_officer';
alter type public.app_role add value if not exists 'fleet_manager';
alter type public.app_role add value if not exists 'customer';
