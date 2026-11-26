-- Removes the [DEMO] records created by seed.sql once real data is configured.
-- Demo records that already have trips/payments are deactivated instead of deleted
-- (financial history is never removed).
begin;
update public.vehicles set status = 'inactive' where notes = '[DEMO]';
update public.drivers set is_active = false, availability = 'offline' where notes = '[DEMO]';
update public.vehicle_assignments set ended_at = now() where notes = '[DEMO]' and ended_at is null;
update public.fare_rules set is_active = false where notes like '[DEMO]%';
update public.service_zones set is_active = false where description = '[DEMO] zone';
update public.vehicle_owners set is_active = false where notes = '[DEMO]';
commit;
