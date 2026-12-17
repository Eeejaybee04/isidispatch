import { Check, MessageCircle, Phone } from 'lucide-react';
import { Card, PaymentBadge, StatusBadge, cx } from '@/components/ui';
import { BOOKING_STATUS, CLOSED_STATUSES, CUSTOMER_STEPS, VEHICLE_CATEGORIES } from '@/lib/constants';
import { displayPhone, pgk, pngDateTime, waLink } from '@/lib/format';
import { PaymentInstructions } from '@/components/PaymentInstructions';
import type { TrackedBooking } from '@/lib/types';
import { siteUrl } from '@/lib/publicApi';

export function shareText(b: TrackedBooking, token: string) {
  return `IsiFleets booking ${b.reference}\n${b.pickup_location} → ${b.destination}\n` +
    `${b.booking_type === 'scheduled' ? `Pickup: ${pngDateTime(b.scheduled_at)}\n` : ''}` +
    `Track: ${siteUrl()}/track/${token}`;
}

export function TrackedSummary({ b, token }: { b: TrackedBooking; token: string }) {
  const step = BOOKING_STATUS[b.status].step;
  const closed = CLOSED_STATUSES.includes(b.status) && b.status !== 'trip_completed';
  // Customer-chosen driver: request → accept → trip (no dispatch queue steps)
  const steps = b.driver_selected ? CUSTOMER_STEPS.filter((s) => s !== 'pending' && s !== 'confirmed') : CUSTOMER_STEPS;
  const label = (s: string) => (b.driver_selected && s === 'assigned' ? 'Request sent' : BOOKING_STATUS[s as keyof typeof BOOKING_STATUS].label);
  const fare = b.confirmed_fare ?? b.estimated_fare;
  const contactWa = b.location.contact_whatsapp;
  return (
    <div className="space-y-4">
      <Card>
        <div className="p-5">
          <p className="text-xs font-medium uppercase tracking-wide text-gray-500">Booking reference</p>
          <p className="mt-1 font-mono text-2xl font-bold tracking-wider text-brand-800">{b.reference}</p>
          <div className="mt-2 flex flex-wrap gap-2"><StatusBadge status={b.status} />{fare != null && <PaymentBadge status={b.payment_status} />}</div>
          {b.status === 'cancelled' && <p className="mt-2 text-sm text-red-700">This booking was cancelled.</p>}
        </div>
        {!closed && (
          <ol className={cx('grid gap-1 border-t border-gray-100 px-5 py-4', steps.length > 6 ? 'grid-cols-4 sm:grid-cols-8' : 'grid-cols-3 sm:grid-cols-6')}>
            {steps.map((s, i) => {
              const done = BOOKING_STATUS[s].step <= step;
              return (
                <li key={s} className="flex flex-col items-center text-center">
                  <span className={cx('flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-bold',
                    done ? 'bg-brand-600 text-white' : 'bg-gray-200 text-gray-500')}>{done ? <Check className="h-3.5 w-3.5" /> : i + 1}</span>
                  <span className={cx('mt-1 text-[10px] leading-tight', done ? 'text-ink' : 'text-gray-400')}>{label(s)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </Card>

      <Card>
        <dl className="divide-y divide-gray-100 text-sm">
          {[
            ['Location', b.location.name],
            ['Pickup', <>{b.pickup_location}{b.pickup_landmark && <span className="block text-xs text-gray-500">Landmark: {b.pickup_landmark}</span>}</>],
            ['Destination', b.destination],
            ...(b.distance_km != null ? [['Distance', `${Number(b.distance_km).toFixed(1)} km`]] : []),
            ['When', b.booking_type === 'scheduled' ? pngDateTime(b.scheduled_at) : 'Ride now'],
            ['Passengers', b.passengers],
            [b.confirmed_fare != null ? 'Confirmed fare' : 'Estimated fare', fare != null ? pgk(fare) : 'Dispatch will confirm'],
            ...(b.estimated_pickup_at ? [['Estimated pickup', pngDateTime(b.estimated_pickup_at)]] : []),
            ...(b.service_class ? [['Ride', b.service_class]] : []),
            ...(b.driver_name && !closed ? [['Driver', b.driver_name]] : []),
            ...(b.vehicle && !closed ? [['Vehicle', <>
              <span className="font-mono font-semibold">{b.vehicle.registration}</span>
              <span className="block text-xs text-gray-500">{[b.vehicle.colour, b.vehicle.make, b.vehicle.model, VEHICLE_CATEGORIES[b.vehicle.category]].filter(Boolean).join(' · ')}</span>
            </>]] : []),
          ].map(([k, v], i) => (
            <div key={i} className="flex gap-4 px-5 py-3"><dt className="w-32 shrink-0 text-gray-500">{k}</dt><dd className="min-w-0 flex-1 font-medium text-ink">{v}</dd></div>
          ))}
        </dl>
      </Card>

      {!closed && b.payment_status !== 'paid' && !b.pay_online && !(b.driver_selected && b.status === 'assigned') && (
        <PaymentInstructions method={b.payment_method} reference={b.reference}
          amountDue={fare != null ? Number(fare) - Number(b.amount_paid ?? 0) : null} />
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <a href={waLink(null, shareText(b, token))} target="_blank" rel="noreferrer"
          className="inline-flex h-12 items-center justify-center gap-2 rounded-lg bg-[#1f9d55] px-4 font-semibold text-white hover:bg-[#188046]">
          <MessageCircle className="h-5 w-5" /> Share via WhatsApp
        </a>
        {contactWa ? (
          <a href={waLink(contactWa, `Hello IsiFleets, about my booking ${b.reference}`)} target="_blank" rel="noreferrer"
            className="inline-flex h-12 items-center justify-center gap-2 rounded-lg bg-white px-4 font-semibold text-ink ring-1 ring-gray-300 hover:bg-gray-50">
            <MessageCircle className="h-5 w-5 text-brand-600" /> Message IsiFleets {b.location.name}
          </a>
        ) : b.location.contact_phone ? (
          <a href={`tel:${b.location.contact_phone}`} className="inline-flex h-12 items-center justify-center gap-2 rounded-lg bg-white px-4 font-semibold text-ink ring-1 ring-gray-300">
            <Phone className="h-5 w-5 text-brand-600" /> Call {displayPhone(b.location.contact_phone)}
          </a>
        ) : null}
      </div>
      <p className="text-center text-xs text-gray-500">For your safety, please contact IsiFleets through the official channel rather than the driver directly.</p>
    </div>
  );
}
