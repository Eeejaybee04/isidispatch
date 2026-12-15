-- =============================================================================
-- New states for customer driver selection (separate migration: enum values
-- must be committed before they are used).
--   booking_status: 'declined' (selected driver said no), 'expired' (driver did
--   not answer in time) — both terminal; the customer picks another driver.
-- =============================================================================
alter type public.booking_status add value if not exists 'declined';
alter type public.booking_status add value if not exists 'expired';

create type public.driver_verification as enum (
  'registration_incomplete', 'pending_verification', 'approved', 'rejected', 'suspended', 'expired_documents'
);
create type public.driver_document_type as enum (
  'profile_photo', 'national_id', 'drivers_licence', 'police_clearance', 'permit', 'other'
);
create type public.document_status as enum ('pending', 'approved', 'rejected');
