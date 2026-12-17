import { useEffect, useState } from 'react';
import { CreditCard, FlaskConical, ShieldCheck } from 'lucide-react';
import { Alert, Button, Card } from '@/components/ui';
import { startPayment } from '@/lib/publicApi';
import { PAYMENT_METHODS } from '@/lib/constants';
import { pgk } from '@/lib/format';
import type { TrackedBooking } from '@/lib/types';

/** Should the tracking page ask the customer to pay now? */
export const needsOnlinePayment = (b: TrackedBooking) =>
  Boolean(b.pay_online) && b.payment_status !== 'paid' && ['confirmed', 'accepted'].includes(b.status) && b.confirmed_fare != null;

export function TestModeBanner() {
  return (
    <p className="flex items-center gap-2 rounded-lg bg-amber-100 px-3 py-2 text-xs font-bold uppercase tracking-wide text-amber-900" data-testid="test-mode">
      <FlaskConical className="h-4 w-4" /> Test mode — no real money is taken
    </p>
  );
}

function useCountdown(until: string | null | undefined) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  if (!until) return null;
  const s = Math.max(0, Math.round((new Date(until).getTime() - now) / 1000));
  return { seconds: s, label: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` };
}

export function PayNow({ b, token, onChange }: { b: TrackedBooking; token: string; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const left = useCountdown(b.payment_due_at);
  const due = Number(b.confirmed_fare) - Number(b.amount_paid ?? 0);
  const method = b.payment_method ? PAYMENT_METHODS[b.payment_method] : 'Card';
  useEffect(() => { if (left && left.seconds === 0) onChange(); }, [left?.seconds === 0]); // eslint-disable-line react-hooks/exhaustive-deps

  async function pay() {
    setBusy(true); setError(null);
    try {
      const r = await startPayment(token);
      if (r.checkout_url.startsWith('/')) window.location.assign(r.checkout_url);
      else window.location.href = r.checkout_url;   // provider's own secure page
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }

  return (
    <Card>
      <div className="space-y-3 p-5" data-testid="pay-now">
        {b.payment_test_mode && <TestModeBanner />}
        <div>
          <p className="text-lg font-bold">{b.status === 'accepted' ? `${b.driver_name ?? 'Your driver'} accepted — please pay to confirm` : 'Pay for your ride'}</p>
          <p className="text-sm text-gray-600">Your driver sets off as soon as your payment is confirmed.</p>
        </div>
        <div className="flex items-end justify-between">
          <span className="text-3xl font-bold tabular-nums" data-testid="pay-amount">{pgk(due)}</span>
          {left && b.status === 'accepted' && (
            <span className={left.seconds < 60 ? 'text-sm font-semibold text-red-700' : 'text-sm text-gray-600'} data-testid="pay-countdown">
              Pay within <span className="tabular-nums">{left.label}</span>
            </span>
          )}
        </div>
        <Button size="xl" block icon={<CreditCard className="h-5 w-5" />} loading={busy} onClick={pay} data-testid="pay-button">
          Pay {pgk(due)} — {method}
        </Button>
        {error && <Alert>{error}</Alert>}
        <p className="flex items-center gap-1.5 text-xs text-gray-500">
          <ShieldCheck className="h-4 w-4 text-emerald-700" />
          {b.payment_test_mode ? 'Test payment page — it never asks for a card.' : 'You pay on the bank\'s secure page. IsiFleets never sees your card details.'}
        </p>
        <p className="text-xs text-gray-500">If you don't pay in time the booking is cancelled and the driver is released.</p>
      </div>
    </Card>
  );
}
