-- =============================================================================
-- IsiDispatch — Default configuration (editable by administrators)
-- These are configuration defaults, not hardcoded business rules: every value
-- can be changed in Admin → Settings / Locations without a code change.
-- =============================================================================

insert into public.settings(key, value, description, is_public) values
  ('default_management_fee_percent', '20', 'Default Isiway management fee % for new vehicle agreements (owner receives the remainder)', false),
  ('company_name', '"IsiFleets"', 'Brand name shown to customers', true),
  ('company_tagline', '"Your Ride. Made Easy."', 'Tagline shown on the public site', true),
  ('company_phone', 'null', 'Official IsiFleets phone number for customers', true),
  ('company_whatsapp', 'null', 'Official IsiFleets WhatsApp number (digits incl. 675) for customers', true),
  ('currency', '"PGK"', 'Currency code', true),
  ('public_booking_ip_limit_per_15min', '8', 'Max public booking submissions per IP address per 15 minutes', false),
  ('public_booking_open_per_phone', '3', 'Max open (pending/confirmed) public bookings per phone number within 24h', false),
  ('walkin_max_fare', '2000', 'Maximum fare (K) a driver may enter for a walk-in passenger', false),
  ('require_independent_verification', '1', '1 = payments must be verified by a different admin than the one who recorded them', false)
on conflict (key) do nothing;

-- Initial operating locations. Further locations (Lae, Madang, Mount Hagen,
-- Kokopo ...) are added from Admin → Locations; no code changes are required.
insert into public.locations(code, name, province, sort_order) values
  ('POM', 'Port Moresby', 'National Capital District', 1),
  ('WWK', 'Wewak', 'East Sepik Province', 2)
on conflict (code) do nothing;
