import { useState } from 'react';
import { Card, EmptyState, Input, PaymentBadge, Spinner, StatusBadge, QueryError } from '@/components/ui';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { SOURCES } from '@/lib/constants';
import { kina, pngDateTime, pngToday } from '@/lib/format';
import type { Booking } from '@/lib/types';

/** Read-only trip history (drivers cannot edit or delete records). */
export default function DriverBookings() {
  const { driver } = useAuth();
  const [day, setDay] = useState(pngToday());
  const q = useQuery(async () => driver ? (await must(supabase.from('bookings').select('*').eq('driver_id', driver.id)
    .gte('created_at', new Date(`${day}T00:00:00+10:00`).toISOString())
    .lt('created_at', new Date(new Date(`${day}T00:00:00+10:00`).getTime() + 86400000).toISOString())
    .order('created_at', { ascending: false }))) as Booking[] : [], [driver?.id, day]);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2"><h1 className="text-xl font-bold">My trips</h1><QueryError error={q.error} onRetry={q.reload} />
        <Input type="date" className="w-44" value={day} max={pngToday()} onChange={(e) => setDay(e.target.value)} aria-label="Day" /></div>
      {q.loading ? <Spinner /> : !(q.data ?? []).length ? <Card><EmptyState title="No trips on this day" /></Card> : (
        <ul className="space-y-2">
          {q.data!.map((b) => (
            <li key={b.id} className="rounded-xl bg-white p-3 shadow-sm ring-1 ring-gray-200">
              <div className="flex items-center justify-between gap-2"><span className="font-mono text-sm font-bold">{b.reference}</span><StatusBadge status={b.status} /></div>
              <p className="mt-1 text-sm">{b.pickup_location} → {b.destination}</p>
              <div className="mt-2 flex items-center justify-between text-xs text-gray-500">
                <span>{pngDateTime(b.created_at)} · {SOURCES[b.source]}</span>
                <span className="flex items-center gap-2"><strong className="text-sm text-ink">{kina(b.confirmed_fare)}</strong><PaymentBadge status={b.payment_status} /></span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
