import type { BookingSource, BookingStatus, DriverAvailability, ExpenseCategory, FareType, PaymentMethod, PaymentStatus, VehicleCategory, VehicleStatus } from './types';

type Tone = 'gray' | 'blue' | 'amber' | 'green' | 'red' | 'violet' | 'teal';

export const BOOKING_STATUS: Record<BookingStatus, { label: string; tone: Tone; step: number }> = {
  pending: { label: 'Pending', tone: 'amber', step: 1 },
  confirmed: { label: 'Confirmed', tone: 'blue', step: 2 },
  assigned: { label: 'Assigned', tone: 'violet', step: 3 },
  accepted: { label: 'Accepted', tone: 'teal', step: 4 },
  driver_en_route: { label: 'Driver En Route', tone: 'teal', step: 5 },
  driver_arrived: { label: 'Driver Arrived', tone: 'teal', step: 6 },
  passenger_picked_up: { label: 'Passenger Picked Up', tone: 'green', step: 7 },
  trip_completed: { label: 'Trip Completed', tone: 'green', step: 8 },
  cancelled: { label: 'Cancelled', tone: 'red', step: 0 },
  declined: { label: 'Driver Declined', tone: 'red', step: 0 },
  expired: { label: 'Request Expired', tone: 'red', step: 0 },
};
export const CLOSED_STATUSES: BookingStatus[] = ['trip_completed', 'cancelled', 'declined', 'expired'];
export const LIVE_STATUSES: BookingStatus[] = ['assigned', 'accepted', 'driver_en_route', 'driver_arrived', 'passenger_picked_up'];
export const QUEUE_STATUSES: BookingStatus[] = ['pending', 'confirmed'];
export const CUSTOMER_STEPS: BookingStatus[] = ['pending', 'confirmed', 'assigned', 'accepted', 'driver_en_route', 'driver_arrived', 'passenger_picked_up', 'trip_completed'];

export const PAYMENT_STATUS: Record<PaymentStatus, { label: string; tone: Tone }> = {
  unpaid: { label: 'Unpaid', tone: 'gray' },
  awaiting_verification: { label: 'Awaiting Verification', tone: 'amber' },
  partially_paid: { label: 'Partially Paid', tone: 'blue' },
  paid: { label: 'Paid', tone: 'green' },
  refunded: { label: 'Refunded', tone: 'red' },
};

export const PAYMENT_METHODS: Record<PaymentMethod, string> = {
  card: 'Visa / Mastercard', mobile_banking: 'Mobile / internet banking', kina_qr: 'Kina Bank QR',
  bsp_pay_link: 'BSP payment link', cash: 'Cash',
  bank_transfer: 'Bank transfer', bsp_pay: 'BSP Pay', eftpos: 'EFTPOS',
  corporate_account: 'Corporate account', other: 'Other approved method',
};
/** Methods customers can choose when booking, in IsiFleets' preferred order. */
export const CUSTOMER_PAYMENTS: PaymentMethod[] = ['card', 'mobile_banking', 'kina_qr', 'bsp_pay_link', 'cash'];

export const SOURCES: Record<BookingSource, string> = {
  website: 'Customer website', phone: 'Phone call', whatsapp: 'WhatsApp', facebook: 'Facebook',
  walk_in: 'Walk-in passenger', corporate: 'Corporate booking',
};

export const AVAILABILITY: Record<DriverAvailability, { label: string; tone: Tone }> = {
  available: { label: 'Available', tone: 'green' }, busy: { label: 'Busy', tone: 'amber' },
  on_trip: { label: 'On Trip', tone: 'blue' }, offline: { label: 'Offline', tone: 'gray' },
};

export const VEHICLE_STATUS: Record<VehicleStatus, { label: string; tone: Tone }> = {
  available: { label: 'Available', tone: 'green' }, on_trip: { label: 'On Trip', tone: 'blue' },
  under_maintenance: { label: 'Under Maintenance', tone: 'amber' }, out_of_service: { label: 'Out of Service', tone: 'red' },
  inactive: { label: 'Inactive', tone: 'gray' },
};

export const VEHICLE_CATEGORIES: Record<VehicleCategory, string> = {
  sedan: 'Sedan', suv: 'SUV', van: 'Van', minibus: 'Minibus', ute: 'Ute / 4x4', other: 'Other',
};

export const FARE_TYPES: Record<FareType, string> = {
  fixed: 'Fixed fare', zone_to_zone: 'Zone to zone', minimum: 'Minimum fare', airport_transfer: 'Airport transfer',
  scheduled_transfer: 'Scheduled transfer', hourly_hire: 'Hourly hire', daily_hire: 'Daily vehicle hire',
  custom_quote: 'Custom quote',
};

export const EXPENSE_CATEGORIES: Record<ExpenseCategory, string> = {
  fuel: 'Fuel', driver_wages: 'Driver wages', driver_bonus: 'Driver performance bonus', maintenance: 'Maintenance',
  spare_parts: 'Spare parts', fleetcare_subscription: 'FleetCare subscription', other: 'Other',
};

export const TONE_CLASSES: Record<Tone, string> = {
  gray: 'bg-gray-100 text-gray-700 ring-gray-200',
  blue: 'bg-blue-50 text-blue-700 ring-blue-200',
  amber: 'bg-amber-50 text-amber-800 ring-amber-200',
  green: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  red: 'bg-red-50 text-red-700 ring-red-200',
  violet: 'bg-violet-50 text-violet-700 ring-violet-200',
  teal: 'bg-teal-50 text-teal-800 ring-teal-200',
};
export type { Tone };
