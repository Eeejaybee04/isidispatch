import { useState } from 'react';
import { Badge, Card, Input, Spinner, QueryError } from '@/components/ui';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { rpc, supabase } from '@/lib/supabase';
import { PAYMENT_METHODS } from '@/lib/constants';
import { kina, pngDateTime, pngToday } from '@/lib/format';
import type { Payment } from '@/lib/types';

/** The driver's own sales and payments only (RLS prevents seeing anyone else's). */
export default function DriverSales() {
  const { driver } = useAuth();
  const [from, setFrom] = useState(pngToday());
  const [to, setTo] = useState(pngToday());
  const q = useQuery(async () => {
    const [summary, payments] = await Promise.all([
      rpc<Record<string, number>>('driver_summary', { p_from: from, p_to: to }),
      must(supabase.from('payments').select('*, bookings(reference)').eq('driver_id', driver!.id)
        .gte('recorded_at', new Date(`${from}T00:00:00+10:00`).toISOString())
        .lt('recorded_at', new Date(new Date(`${to}T00:00:00+10:00`).getTime() + 86400000).toISOString())
        .order('recorded_at', { ascending: false })),
    ]);
    return { summary, payments: payments as unknown as (Payment & { bookings: { reference: string } })[] };
  }, [from, to, driver?.id]);
  const s = q.data?.summary;
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-bold">My sales</h1><QueryError error={q.error} onRetry={q.reload} />
      <div className="flex items-center gap-2">
        <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
        <span className="text-gray-400">–</span>
        <Input type="date" value={to} max={pngToday()} onChange={(e) => setTo(e.target.value)} aria-label="To" />
      </div>
      <div className="flex gap-3 text-xs font-medium text-brand-600">
        <button onClick={() => { setFrom(pngToday()); setTo(pngToday()); }}>Today</button>
        <button onClick={() => { setFrom(pngToday(-6)); setTo(pngToday()); }}>This week</button>
        <button onClick={() => { setFrom(pngToday(-29)); setTo(pngToday()); }}>30 days</button>
      </div>
      {!s ? <Spinner /> : (
        <div className="grid grid-cols-2 gap-3">
          {[['Completed trips', s.completed], ['Gross sales', kina(s.gross_sales)], ['Cash collected', kina(s.cash_collected)],
            ['Direct company payments', kina(s.direct_payments)], ['Awaiting verification', kina(s.awaiting_verification)], ['Cash to hand in (all time)', kina(s.cash_not_remitted)]]
            .map(([k, v]) => <div key={k as string} className="rounded-xl bg-white p-3 shadow-sm ring-1 ring-gray-200"><p className="text-xs text-gray-500">{k}</p><p className="mt-1 text-xl font-bold tabular-nums">{v}</p></div>)}
        </div>
      )}
      <Card title="Payments recorded">
        <ul className="divide-y divide-gray-100">
          {(q.data?.payments ?? []).length === 0 && <li className="p-4 text-center text-sm text-gray-500">No payments in this period</li>}
          {(q.data?.payments ?? []).map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
              <div><p className="font-semibold">{kina(p.amount)} · {PAYMENT_METHODS[p.method]}</p><p className="text-xs text-gray-500">{p.bookings?.reference} · {pngDateTime(p.recorded_at)}</p></div>
              <Badge tone={p.status === 'verified' ? 'green' : p.status === 'rejected' ? 'red' : 'amber'}>{p.method === 'cash' ? (p.cash_remitted_at ? 'handed in' : 'cash held') : p.status.replace('_', ' ')}</Badge>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
