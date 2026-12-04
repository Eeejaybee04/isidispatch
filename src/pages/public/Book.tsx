import { lazy, Suspense } from 'react';
import { Spinner } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { cachedBookingOptions, getBookingOptions } from '@/lib/publicApi';
import { mapsEnabled } from '@/lib/maps';
import ClassicBooking from './ClassicBooking';

// The map flow is only downloaded when Google Maps is configured.
const RideFlow = lazy(() => import('./RideFlow'));

/**
 * /book — map-first ride booking (pin pickup & destination on a satellite map,
 * upfront fares per vehicle type) when Google Maps and distance pricing are set
 * up; otherwise the classic typed-address form (dispatch confirms the fare).
 */
export default function Book() {
  const { data: options, loading } = useQuery(
    async () => getBookingOptions().catch((e) => { const c = cachedBookingOptions(); if (c) return c; throw e; }), []);
  const mapFlow = mapsEnabled && options?.locations.some((l) => l.distance_pricing && l.center_lat != null);
  if (loading && !options && mapsEnabled) return <Spinner />;
  if (mapFlow && options) return <Suspense fallback={<Spinner />}><RideFlow options={options} /></Suspense>;
  return <ClassicBooking />;
}
