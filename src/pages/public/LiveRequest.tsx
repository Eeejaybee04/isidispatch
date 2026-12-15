import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Loader2, UserX } from 'lucide-react';
import { Button, Card } from '@/components/ui';
import { mapsEnabled } from '@/lib/maps';
import type { TrackedBooking } from '@/lib/types';

const RideMap = lazy(() => import('@/components/ride/RideMap').then((m) => ({ default: m.RideMap })));

function useCountdown(until: string | null | undefined) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [until]);
  return until ? Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000)) : 0;
}

/** Driver request status for customer-chosen drivers: countdown, retry, PIN and live position. */
export function LiveRequest({ b, onExpire }: { b: TrackedBooking; onExpire: () => void }) {
  const navigate = useNavigate();
  const left = useCountdown(b.status === 'assigned' ? b.reservation_expires_at : null);
  useEffect(() => { if (b.status === 'assigned' && b.reservation_expires_at && left === 0) onExpire(); }, [left]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickup = b.pickup_lat != null ? { lat: Number(b.pickup_lat), lng: Number(b.pickup_lng) } : null;
  const dest = b.destination_lat != null ? { lat: Number(b.destination_lat), lng: Number(b.destination_lng) } : null;
  const driverPos = b.driver_position ? { lat: Number(b.driver_position.lat), lng: Number(b.driver_position.lng) } : null;

  function chooseAgain() {
    navigate('/book', { state: { locationId: b.location_id,
      pickup: pickup ? { pos: pickup, label: b.pickup_location } : undefined,
      destination: dest ? { pos: dest, label: b.destination } : undefined } });
  }

  if (b.status === 'declined' || b.status === 'expired') {
    return (
      <Card className="p-5" data-testid="request-closed">
        <div className="flex items-start gap-3">
          <UserX className="mt-0.5 h-6 w-6 shrink-0 text-red-600" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{b.status === 'declined' ? `${b.driver_name ?? 'The driver'} can't take this ride` : `${b.driver_name ?? 'The driver'} didn't answer in time`}</p>
            <p className="mt-1 text-sm text-gray-600">Nothing has been charged. Choose another driver — your pickup and destination are kept.</p>
          </div>
        </div>
        <Button size="lg" block className="mt-4" onClick={chooseAgain} data-testid="choose-again">Choose another driver</Button>
      </Card>
    );
  }

  if (b.status === 'assigned') {
    return (
      <Card className="p-5" data-testid="request-waiting">
        <div className="flex items-center gap-3">
          <Loader2 className="h-6 w-6 shrink-0 animate-spin text-brand-600" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">Request sent to {b.driver_name}</p>
            <p className="text-sm text-gray-600">Waiting for them to accept{b.reservation_expires_at ? <> · <span className="font-semibold tabular-nums">{left}s</span></> : ''}</p>
          </div>
        </div>
      </Card>
    );
  }

  const live = ['accepted', 'driver_en_route', 'driver_arrived'].includes(b.status);
  if (!live && b.status !== 'passenger_picked_up') return null;
  return (
    <div className="space-y-3">
      {live && b.pickup_pin && (
        <Card className="flex items-center gap-4 p-5" data-testid="pickup-pin">
          <KeyRound className="h-7 w-7 shrink-0 text-brand-600" />
          <div className="min-w-0 flex-1">
            <p className="text-sm text-gray-600">Your pickup PIN — tell the driver when you get in</p>
            <p className="font-mono text-3xl font-bold tracking-[0.3em] text-ink">{b.pickup_pin}</p>
          </div>
        </Card>
      )}
      {mapsEnabled && pickup && (driverPos || dest) && (
        <div className="h-64 overflow-hidden rounded-xl ring-1 ring-gray-200">
          <Suspense fallback={<div className="h-full animate-pulse bg-gray-100" />}>
            <RideMap initialCenter={driverPos ?? pickup} pickup={pickup} destination={b.status === 'passenger_picked_up' ? dest : null}
              driver={driverPos} fit={false} focus={driverPos ? { pos: driverPos, key: Math.round(driverPos.lat * 1e4 + driverPos.lng * 1e4) } : null} />
          </Suspense>
        </div>
      )}
      {!driverPos && live && <p className="text-xs text-gray-500">The driver's position shows here while their app is open.</p>}
    </div>
  );
}
