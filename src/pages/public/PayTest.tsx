import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Check, X } from 'lucide-react';
import { Alert, Button, Card, Spinner } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { getTrackedBooking, sandboxPaymentResult } from '@/lib/publicApi';
import { pgk } from '@/lib/format';
import { TestModeBanner } from './PayNow';

/**
 * TEST MODE payment page (online_payment_provider = sandbox).
 * Stands in for the bank's payment page while there is no merchant account.
 * It never asks for card details and no money moves.
 */
export default function PayTest() {
  const { token = '', intentId = '' } = useParams();
  const navigate = useNavigate();
  const { data: b, loading } = useQuery(() => getTrackedBooking(token), [token]);
  const [busy, setBusy] = useState<'yes' | 'no' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function finish(approve: boolean) {
    setBusy(approve ? 'yes' : 'no'); setError(null);
    try {
      await sandboxPaymentResult(token, intentId, approve);
      navigate(`/track/${token}`, { replace: true });
    } catch (e) { setError((e as Error).message); setBusy(null); }
  }

  if (loading && !b) return <Spinner />;
  const due = b ? Number(b.confirmed_fare) - Number(b.amount_paid ?? 0) : null;
  return (
    <div className="mx-auto max-w-md px-4 py-8">
      <Card>
        <div className="space-y-4 p-6" data-testid="pay-test-page">
          <TestModeBanner />
          <h1 className="text-xl font-bold">Test payment</h1>
          <p className="text-sm text-gray-600">
            This page stands in for the bank's payment page while IsiFleets tests online payments.
            Nothing is charged and no card is needed.
          </p>
          {b && (
            <dl className="divide-y divide-gray-100 rounded-lg ring-1 ring-gray-200 text-sm">
              <div className="flex justify-between px-3 py-2"><dt className="text-gray-500">Booking</dt><dd className="font-mono font-semibold">{b.reference}</dd></div>
              <div className="flex justify-between px-3 py-2"><dt className="text-gray-500">Amount</dt><dd className="font-bold">{due != null ? pgk(due) : '—'}</dd></div>
            </dl>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Button size="lg" variant="secondary" icon={<X className="h-5 w-5" />} loading={busy === 'no'} disabled={busy !== null} onClick={() => finish(false)} data-testid="test-decline">Decline</Button>
            <Button size="lg" variant="success" icon={<Check className="h-5 w-5" />} loading={busy === 'yes'} disabled={busy !== null} onClick={() => finish(true)} data-testid="test-approve">Approve test payment</Button>
          </div>
          {error && <Alert>{error}</Alert>}
          <Link to={`/track/${token}`} className="block text-center text-sm text-brand-700 underline">Back to my booking</Link>
        </div>
      </Card>
    </div>
  );
}
