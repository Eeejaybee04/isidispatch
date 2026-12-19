/** Compatibility role used by the app (operator owners and admins are both 'super_admin'). */
export type AppRole = 'super_admin' | 'dispatcher' | 'driver' | 'vehicle_owner' | 'finance_officer' | 'fleet_manager' | 'customer';
/** Role inside one operator (tenant). */
export type TenantRole = 'operator_owner' | 'operator_admin' | 'dispatcher' | 'finance_officer' | 'fleet_manager'
  | 'driver' | 'vehicle_owner' | 'customer';
export type PlatformRole = 'platform_owner' | 'platform_admin' | 'platform_support' | 'platform_finance' | 'platform_service_agent';
export interface TenantSummary { id: string; slug: string; name: string; status: string; operating_model: string; booking_prefix: string }
export interface MembershipSummary { tenant_id: string; name: string; role: TenantRole; expires_at: string | null; via_platform_grant: boolean; mfa_required: boolean }
/** Result of the my_context() database function: what the signed-in user can do right now. */
export interface MyContext {
  user_id: string; aal: 'aal1' | 'aal2';
  tenant: TenantSummary | null; role: TenantRole | null; app_role: AppRole | null; via_platform_grant: boolean;
  memberships: MembershipSummary[]; platform_role: PlatformRole | null; platform_active: boolean;
}
export type BookingStatus =
  | 'pending' | 'confirmed' | 'assigned' | 'accepted' | 'driver_en_route'
  | 'driver_arrived' | 'passenger_picked_up' | 'trip_completed' | 'cancelled' | 'declined' | 'expired';
export type PaymentStatus = 'unpaid' | 'awaiting_verification' | 'partially_paid' | 'paid' | 'refunded';
export type PaymentMethod = 'card' | 'mobile_banking' | 'kina_qr' | 'bsp_pay_link' | 'cash' | 'bank_transfer' | 'bsp_pay' | 'eftpos' | 'corporate_account' | 'other';
export type BookingSource = 'website' | 'phone' | 'whatsapp' | 'facebook' | 'walk_in' | 'corporate';
export type BookingType = 'ride_now' | 'scheduled';
export type DriverAvailability = 'available' | 'busy' | 'on_trip' | 'offline';
export type VehicleStatus = 'available' | 'on_trip' | 'under_maintenance' | 'out_of_service' | 'inactive';
export type VehicleCategory = 'sedan' | 'suv' | 'van' | 'minibus' | 'ute' | 'other';
export type FareType = 'fixed' | 'zone_to_zone' | 'minimum' | 'airport_transfer' | 'scheduled_transfer'
  | 'hourly_hire' | 'daily_hire' | 'custom_quote';
export type ExpenseCategory = 'fuel' | 'driver_wages' | 'driver_bonus' | 'maintenance' | 'spare_parts'
  | 'fleetcare_subscription' | 'other';

export interface Location {
  id: string; code: string; name: string; province: string | null; timezone: string; is_active: boolean;
  operating_hours: Record<string, { open: string; close: string }>; contact_phone: string | null;
  contact_whatsapp: string | null; sort_order: number;
  center_lat: number | null; center_lng: number | null; depot_name: string | null;
  depot_lat: number | null; depot_lng: number | null; iccc_centre_name: string | null;
}
export interface Zone { id: string; location_id: string; name: string; description: string | null; is_active: boolean; sort_order: number }
export interface Profile { id: string; full_name: string; phone: string | null; role: AppRole | null; is_active: boolean }

export interface Booking {
  driver_selected_by_customer?: boolean; reservation_expires_at?: string | null; pickup_verified_at?: string | null;
  service_class_id?: string | null;
  pay_before_dispatch?: boolean; payment_due_at?: string | null;
  id: string; reference: string; location_id: string; customer_id: string | null;
  customer_name: string; customer_phone: string | null; pickup_location: string; pickup_landmark: string | null;
  pickup_zone_id: string | null; destination: string; destination_zone_id: string | null; passengers: number;
  booking_type: BookingType; scheduled_at: string | null; vehicle_category: VehicleCategory | null;
  instructions: string | null; source: BookingSource; status: BookingStatus; estimated_fare: number | null;
  confirmed_fare: number | null; driver_id: string | null; vehicle_id: string | null; assigned_at: string | null;
  estimated_pickup_at: string | null; payment_status: PaymentStatus; amount_paid: number;
  intended_payment_method: PaymentMethod | null; tracking_token: string; cancel_reason: string | null;
  completed_at: string | null; cancelled_at: string | null; created_at: string; updated_at: string;
  pickup_lat: number | null; pickup_lng: number | null;
  destination_lat: number | null; destination_lng: number | null; distance_km: number | null;
  fare_breakdown: FareBreakdown | null; fare_quote_id: string | null;
}

export interface FareLine { key: string; label: string; amount: number }
export interface FareBreakdown {
  total: number; vehicle_category: string; trip_km: number; trip_minutes: number | null;
  pickup_deadhead_km: number; billable_pickup_km: number; out_of_town: boolean; return_km: number;
  fuel: { type: 'petrol' | 'diesel'; price_per_litre: number; effective_from: string; source: string; litres_per_100km: number };
  fuel_cost_per_km: number; cost_per_km: number; lines: FareLine[]; calculated: number; rounded: number;
  minimum_applied: boolean; regulated_cap: number | null; capped: boolean;
  distance_source?: 'google' | 'estimate'; depot?: string | null;
  // cost-based pricing
  pricing_model?: 'per_km' | 'cost_based'; currency?: string;
  service_class?: { id: string; code: string; name: string };
  pickup_km?: number; charged_pickup_km?: number; repositioning_km?: number; operating_km?: number; duty_minutes?: number;
  operating_cost?: number; cost_with_contingency?: number; required?: number;
  allocation?: { management_fee_pct: number; management_fee: number; owner_allocation: number; payment_fees: number;
                 owner_margin_pct: number; owner_surplus: number };
}
export interface FareQuote extends FareBreakdown { quote_id: string; expires_at: string; location_id: string; route_polyline?: string | null }

export interface Driver {
  id: string; profile_id: string | null; location_id: string; full_name: string; phone: string | null;
  licence_number: string | null; licence_expiry: string | null; availability: DriverAvailability;
  is_active: boolean; notes: string | null;
  email?: string | null; address?: string | null; emergency_contact_name?: string | null; emergency_contact_phone?: string | null;
  verification_status?: DriverVerification; verification_note?: string | null; applied_at?: string | null;
  rating_avg?: number | null; rating_count?: number;
}
export type DriverVerification = 'registration_incomplete' | 'pending_verification' | 'approved' | 'rejected' | 'suspended' | 'expired_documents';
export interface DriverDocument {
  id: string; driver_id: string; doc_type: 'profile_photo' | 'national_id' | 'drivers_licence' | 'police_clearance' | 'permit' | 'other';
  storage_path: string; expires_on: string | null; status: 'pending' | 'approved' | 'rejected'; note: string | null; created_at: string;
}
export interface DriverBoardRow extends Driver {
  vehicle_id: string | null; registration_number: string | null; make: string | null; model: string | null;
  colour: string | null; category: VehicleCategory | null; seating_capacity: number | null;
  vehicle_status: VehicleStatus | null; active_booking_id: string | null;
  gps_lat?: number | null; gps_lng?: number | null; gps_at?: string | null; gps_fresh?: boolean | null; service_class_name?: string | null;
}
export interface Vehicle {
  id: string; location_id: string; owner_id: string | null; registration_number: string; make: string; model: string;
  year: number | null; colour: string | null; category: VehicleCategory; seating_capacity: number; status: VehicleStatus;
  registration_expiry: string | null; insurance_expiry: string | null; management_fee_percent: number; notes: string | null;
  service_class_id?: string | null; litres_per_100km?: number | null; fuel_type?: 'petrol' | 'diesel' | null; photo_path?: string | null;
}
export interface VehicleOwner {
  id: string; full_name: string; phone: string | null; email: string | null; bank_name: string | null;
  bank_account_name: string | null; bank_account_number: string | null; notes: string | null; is_active: boolean;
}
export interface FareRule {
  id: string; location_id: string; fare_type: FareType; name: string; pickup_zone_id: string | null;
  destination_zone_id: string | null; vehicle_category: VehicleCategory | null; amount: number | null;
  unit: 'trip' | 'hour' | 'day'; is_bidirectional: boolean; is_active: boolean; notes: string | null;
}
export interface Payment {
  id: string; booking_id: string; location_id: string; driver_id: string | null; kind: 'payment' | 'refund';
  amount: number; method: PaymentMethod; collection: 'driver_cash' | 'company_account';
  status: 'pending_verification' | 'verified' | 'rejected'; reference_number: string | null; proof_path: string | null;
  notes: string | null; recorded_by: string | null; recorded_at: string;
  gateway_provider?: string | null; gateway_reference?: string | null; is_sandbox?: boolean; verified_by: string | null; verified_at: string | null;
  rejection_reason: string | null; cash_remitted_at: string | null;
}
export interface CustomerStats {
  id: string; full_name: string; phone: string; preferred_location_id: string | null; notes: string | null;
  is_corporate: boolean; created_at: string; total_bookings: number; completed_bookings: number;
  outstanding_amount: number; last_booking_at: string | null;
}
export interface Notification {
  id: string; user_id: string; type: string; title: string; body: string | null; booking_id: string | null;
  read_at: string | null; created_at: string;
}
export interface HistoryRow {
  id: string; booking_id: string; event: string; from_status: BookingStatus | null; to_status: BookingStatus | null;
  driver_id: string | null; changed_by: string | null; actor_role: string; note: string | null; created_at: string;
}

export interface PublicLocation {
  id: string; code: string; name: string; province: string | null; contact_phone: string | null;
  contact_whatsapp: string | null; operating_hours: Record<string, { open: string; close: string }>;
  is_open_now: boolean; zones: { id: string; name: string }[];
  center_lat: number | null; center_lng: number | null; distance_pricing: boolean;
  ride_types?: RideType[];
  fuel?: { petrol: number | null; diesel: number | null; effective_from: string | null };
}
export interface BookingOptions { locations: PublicLocation[]; settings: Record<string, unknown> }
export interface PublicBookingResult { reference: string; tracking_token: string; status: BookingStatus; duplicate: boolean }
export interface TrackedBooking {
  reference: string; status: BookingStatus; booking_type: BookingType; scheduled_at: string | null; created_at: string;
  customer_name: string; passengers: number; pickup_location: string; pickup_landmark: string | null; destination: string;
  estimated_fare: number | null; confirmed_fare: number | null; estimated_pickup_at: string | null;
  distance_km: number | null; payment_method: PaymentMethod | null; amount_paid: number;
  payment_status: PaymentStatus; location: { name: string; code: string; contact_phone: string | null; contact_whatsapp: string | null };
  driver_name: string | null;
  vehicle: { registration: string; make: string; model: string; colour: string | null; category: VehicleCategory } | null;
  can_cancel: boolean; timeline: { status: BookingStatus; at: string }[];
  /** Pay in the app before the driver sets off */
  pay_online?: boolean; payment_due_at?: string | null; payment_test_mode?: boolean;
  driver_selected?: boolean; reservation_expires_at?: string | null; cancel_reason?: string | null; pickup_pin?: string | null;
  service_class?: string | null; location_id?: string;
  pickup_lat?: number | null; pickup_lng?: number | null; destination_lat?: number | null; destination_lng?: number | null;
  driver_position?: { lat: number; lng: number; heading: number | null; at: string } | null;
}

export interface RideType { id: string; code: string; name: string; description: string | null; seats: number; vehicles: number }
export interface AvailableDriver {
  driver_id: string; first_name: string; verified: boolean; rating: number | null; rating_count: number; trips: number; photo_url: string | null;
  vehicle: { make: string; model: string; colour: string | null; year: number | null; seats: number; photo_url: string | null };
  service_class: { id: string; code: string; name: string };
  pickup_km: number; pickup_minutes: number; quote_id: string; total: number; expires_at: string; quote: FareQuote;
}
export interface RideQuotes {
  route_polyline: string | null; distance_source: 'google' | 'estimate';
  trip_km: number; trip_minutes: number | null; quotes: FareQuote[];
  drivers?: AvailableDriver[]; drivers_note?: 'scheduled' | 'no_route' | 'none_available' | null;
}
export interface ServiceClass {
  id: string; code: string; name: string; description: string | null; sort_order: number; is_active: boolean;
  litres_per_100km: number; fuel_type: 'petrol' | 'diesel'; wear_per_km: number | null; labour_per_minute: number | null;
  base_cost: number | null; minimum_fare: number | null; owner_margin_pct: number | null; management_fee_pct: number | null;
}
