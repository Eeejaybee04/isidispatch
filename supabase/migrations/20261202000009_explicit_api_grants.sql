-- =============================================================================
-- Explicit table privileges for the Supabase API roles.
-- Newer Supabase projects no longer grant table access to anon/authenticated/
-- service_role automatically, so every privilege is granted here explicitly.
-- Row Level Security still decides WHICH rows each user can see or change;
-- these grants only decide which operations are possible at all.
-- Writes to bookings, payments, allocations, history, audit, assignments,
-- fuel prices and quotes remain impossible from the app (functions only).
-- =============================================================================

-- Server-side code (Edge Functions) — full access, still subject to triggers.
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- Customers (anon): no direct table access at all; the public site uses RPCs.
revoke all on all tables in schema public from anon;

-- Signed-in staff & drivers: read (RLS-filtered)
grant select on
  public.settings, public.locations, public.service_zones, public.profiles, public.user_locations,
  public.customers, public.vehicle_owners, public.vehicles, public.drivers, public.vehicle_assignments,
  public.fare_rules, public.bookings, public.booking_status_history, public.payments,
  public.revenue_allocations, public.expenses, public.notifications, public.audit_logs,
  public.fuel_prices, public.pricing_rules, public.fare_quotes,
  public.customer_stats, public.driver_board
to authenticated;

-- Admin-managed reference data (RLS: super admin only, staff for customers)
grant insert, update on public.settings, public.locations, public.customers, public.vehicle_owners,
  public.vehicles, public.drivers, public.expenses to authenticated;
grant insert, update, delete on public.service_zones, public.fare_rules to authenticated;
grant insert, delete on public.user_locations to authenticated;
grant insert on public.pricing_rules to authenticated;

-- Column-limited updates
grant update (full_name, phone, role, is_active) on public.profiles to authenticated;   -- role changes guarded by trigger
grant update (read_at) on public.notifications to authenticated;

-- Explicitly no direct writes (functions only)
revoke insert, update, delete on public.bookings, public.payments, public.revenue_allocations,
  public.booking_status_history, public.audit_logs, public.public_request_log, public.vehicle_assignments,
  public.fuel_prices, public.fare_quotes from authenticated;
revoke all on public.public_request_log from authenticated;
