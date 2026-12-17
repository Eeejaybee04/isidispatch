import { errorMessage, rpc, supabase } from './supabase';
import type { BookingOptions, FareQuote, PublicBookingResult, RideQuotes, TrackedBooking } from './types';

const OPTIONS_CACHE = 'isd.options.v1';

/** Booking options (locations, zones, public settings). Cached locally so the form opens instantly on slow networks. */
export async function getBookingOptions(): Promise<BookingOptions> {
  const data = await rpc<BookingOptions>('get_booking_options');
  try { localStorage.setItem(OPTIONS_CACHE, JSON.stringify(data)); } catch { /* ignore */ }
  return data;
}
export function cachedBookingOptions(): BookingOptions | undefined {
  try { const s = localStorage.getItem(OPTIONS_CACHE); return s ? JSON.parse(s) : undefined; } catch { return undefined; }
}
export const estimateFare = (location: string, pickupZone: string, destZone: string, category: string | null, type: string) =>
  rpc<{ amount: number | null; is_custom: boolean }>('estimate_fare', {
    p_location: location, p_pickup_zone: pickupZone, p_dest_zone: destZone, p_category: category || null, p_type: type,
  });
export const createPublicBooking = (payload: Record<string, unknown>) => rpc<PublicBookingResult>('create_public_booking', { p: payload });
/** Public booking that also records the customer's payment choice. */
export const createRideBooking = (payload: Record<string, unknown>) => rpc<PublicBookingResult>('create_public_booking_v2', { p: payload });
export const getTrackedBooking = (token: string) => rpc<TrackedBooking | null>('get_booking_by_token', { p_token: token });
/** Same as getTrackedBooking, but first closes a driver request whose answer time has run out. */
export const refreshTrackedBooking = (token: string) => rpc<TrackedBooking | null>('refresh_booking_by_token', { p_token: token });
/** Rough positions (~1 km) of free cars for the home map — never exact driver locations. */
export const getNearbyCars = (location: string) =>
  rpc<{ count: number; cells: { lat: number; lng: number }[] }>('nearby_cars', { p_location: location });
export const cancelTrackedBooking = (token: string, reason: string) => rpc('cancel_booking_by_token', { p_token: token, p_reason: reason });

// Recently made bookings on this device (so customers can find them again without an account).
const RECENT = 'isd.recent.v1';
export interface RecentBooking { reference: string; token: string; at: string; location: string }
export function recentBookings(): RecentBooking[] {
  try { return JSON.parse(localStorage.getItem(RECENT) || '[]'); } catch { return []; }
}
export function rememberBooking(b: RecentBooking) {
  try {
    const list = [b, ...recentBookings().filter((x) => x.token !== b.token)].slice(0, 5);
    localStorage.setItem(RECENT, JSON.stringify(list));
  } catch { /* ignore */ }
}

export function siteUrl(): string {
  return (import.meta.env.VITE_PUBLIC_SITE_URL as string | undefined) || window.location.origin;
}

/** Upfront fare from the fare-quote Edge Function (road distances are worked out on the server). */
export async function getFareQuote(body: {
  location_id: string; pickup: { lat: number; lng: number }; destination: { lat: number; lng: number };
  vehicle_category: string | null; booking_type: string;
}): Promise<FareQuote> {
  const { data, error } = await supabase.functions.invoke('fare-quote', { body });
  if (error) {
    let msg = errorMessage(error);
    try { const ctx = (error as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return data as FareQuote;
}

/** Prices for several vehicle types on one road route (one Google lookup). */
export async function getRideQuotes(body: {
  location_id: string; pickup: { lat: number; lng: number }; destination: { lat: number; lng: number };
  service_classes: string[]; booking_type: string; include_drivers?: boolean; passengers?: number;
}): Promise<RideQuotes> {
  const { data, error } = await supabase.functions.invoke('fare-quote', { body });
  if (error) {
    let msg = errorMessage(error);
    try { const ctx = (error as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return data as RideQuotes;
}

async function paymentsCall<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('payments', { body });
  if (error) {
    let msg = errorMessage(error);
    try { const ctx = (error as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return data as T;
}
/** Open (or reuse) an online payment for the booking; returns the provider's payment page. */
export const startPayment = (token: string) =>
  paymentsCall<{ checkout_url: string; amount: number; currency: string; is_sandbox: boolean; reference: string; expires_at: string }>({ action: 'start', token });
/** TEST MODE only: approve or decline a sandbox payment. No money moves. */
export const sandboxPaymentResult = (token: string, intentId: string, approve: boolean) =>
  paymentsCall<{ status: string }>({ action: 'sandbox_result', token, intent_id: intentId, approve });
