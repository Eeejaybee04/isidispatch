-- =============================================================================
-- IsiDispatch — private storage bucket for proof-of-payment photos
-- Path convention: payment-proofs/<booking_id>/<timestamp>.<ext>
-- Skipped automatically when the storage schema is absent (plain PostgreSQL tests).
-- =============================================================================
do $outer$
begin
  if not exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    raise notice 'storage schema not present — skipping bucket setup';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('payment-proofs', 'payment-proofs', false, 5242880,
          array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'])
  on conflict (id) do nothing;

  -- Upload: staff for their locations, or the driver assigned to the booking.
  execute $p$
    create policy payment_proofs_insert on storage.objects for insert to authenticated
    with check (
      bucket_id = 'payment-proofs' and exists (
        select 1 from public.bookings b
        where b.id::text = (storage.foldername(name))[1]
          and (public.has_location_access(b.location_id) or b.driver_id = public.current_driver_id())))
  $p$;
  -- Read: same people. No update/delete policies => proofs cannot be replaced or removed.
  execute $p$
    create policy payment_proofs_select on storage.objects for select to authenticated
    using (
      bucket_id = 'payment-proofs' and exists (
        select 1 from public.bookings b
        where b.id::text = (storage.foldername(name))[1]
          and (public.has_location_access(b.location_id) or b.driver_id = public.current_driver_id())))
  $p$;
end
$outer$;
