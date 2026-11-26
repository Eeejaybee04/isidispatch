import { rpc, supabase, errorMessage } from './supabase';
import type { Booking, BookingStatus, DriverAvailability, PaymentMethod } from './types';

/** Bookings with display joins. RLS limits rows to the user's locations. */
export const BOOKING_SELECT = '*, drivers(full_name), vehicles(registration_number, make, model, colour), locations(code, name)';
export type BookingRow = Booking & {
  drivers: { full_name: string } | null;
  vehicles: { registration_number: string; make: string; model: string; colour: string | null } | null;
  locations: { code: string; name: string } | null;
};

export async function must<T>(p: PromiseLike<{ data: T | null; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(errorMessage(error));
  return data as T;
}

export const api = {
  createStaffBooking: (p: Record<string, unknown>) => rpc<Booking>('create_staff_booking', { p }),
  confirmBooking: (id: string, fare: number, eta: string | null, note?: string) =>
    rpc<Booking>('confirm_booking', { p_booking: id, p_fare: fare, p_estimated_pickup_at: eta, p_note: note ?? null }),
  assignBooking: (id: string, driver: string, vehicle: string | null, fare: number | null, eta: string | null) =>
    rpc<Booking>('assign_booking', { p_booking: id, p_driver: driver, p_vehicle: vehicle, p_fare: fare, p_estimated_pickup_at: eta }),
  unassignBooking: (id: string, reason: string) => rpc<Booking>('unassign_booking', { p_booking: id, p_reason: reason }),
  updateStatus: (id: string, status: BookingStatus, note?: string) =>
    rpc<Booking>('update_trip_status', { p_booking: id, p_status: status, p_note: note ?? null }),
  cancelBooking: (id: string, reason: string) => rpc<Booking>('cancel_booking', { p_booking: id, p_reason: reason }),
  reschedule: (id: string, at: string, note?: string) => rpc<Booking>('reschedule_booking', { p_booking: id, p_scheduled_at: at, p_note: note ?? null }),
  recordPayment: (id: string, amount: number, method: PaymentMethod, reference: string | null, proofPath: string | null, notes: string | null) =>
    rpc('record_payment', { p_booking: id, p_amount: amount, p_method: method, p_reference: reference, p_proof_path: proofPath, p_notes: notes }),
  verifyPayment: (id: string, approve: boolean, reason?: string) => rpc('verify_payment', { p_payment: id, p_approve: approve, p_reason: reason ?? null }),
  recordRefund: (id: string, amount: number, method: PaymentMethod, reason: string) =>
    rpc('record_refund', { p_booking: id, p_amount: amount, p_method: method, p_reason: reason }),
  markCashRemitted: (ids: string[]) => rpc<number>('mark_cash_remitted', { p_payment_ids: ids }),
  assignVehicle: (driver: string, vehicle: string | null, notes?: string) =>
    rpc('assign_vehicle_to_driver', { p_driver: driver, p_vehicle: vehicle, p_notes: notes ?? null }),
  transferDriver: (driver: string, location: string) => rpc('transfer_driver', { p_driver: driver, p_location: location }),
  transferVehicle: (vehicle: string, location: string) => rpc('transfer_vehicle', { p_vehicle: vehicle, p_location: location }),
  staffSetAvailability: (driver: string, status: DriverAvailability) => rpc('staff_set_driver_availability', { p_driver: driver, p_status: status }),
  dashboard: (location: string | null) => rpc<Record<string, number>>('dashboard_summary', { p_location: location }),
};

/** Calls the admin-users Edge Function (runs with the service role on the server, checks caller is super admin). */
export async function adminUsers(body: Record<string, unknown>): Promise<{ user_id?: string; ok?: boolean }> {
  const { data, error } = await supabase.functions.invoke('admin-users', { body });
  if (error) {
    let msg = errorMessage(error);
    try { const ctx = (error as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return data;
}

/** Upload proof of payment to the private `payment-proofs` bucket. */
export async function uploadProof(bookingId: string, file: File): Promise<string> {
  if (file.size > 5 * 1024 * 1024) throw new Error('File is too large (max 5 MB)');
  const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
  const path = `${bookingId}/${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from('payment-proofs').upload(path, file, { upsert: false, contentType: file.type });
  if (error) throw new Error(errorMessage(error));
  return path;
}
export async function proofUrl(path: string): Promise<string | null> {
  const { data } = await supabase.storage.from('payment-proofs').createSignedUrl(path, 300);
  return data?.signedUrl ?? null;
}
