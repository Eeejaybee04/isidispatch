import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Field, Input, Select, cx } from '@/components/ui';
import { useToast } from '@/components/ui/toast';
import { rpc } from '@/lib/supabase';
import { PAYMENT_METHODS } from '@/lib/constants';
import { uuid } from '@/lib/format';
import type { Booking, PaymentMethod } from '@/lib/types';

/** Driver registers a passenger who approached them directly. */
export default function WalkIn() {
  const toast = useToast();
  const navigate = useNavigate();
  const [requestId] = useState(uuid);
  const [f, setF] = useState({ pickup_location: '', destination: '', fare: '', payment_method: 'cash' as PaymentMethod, customer_name: '', customer_phone: '', passengers: '1', payment_reference: '' });
  const [mode, setMode] = useState<'start' | 'done'>('start');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));

  async function submit() {
    setBusy(true); setError(null);
    try {
      const b = await rpc<Booking>('create_walkin_booking', {
        p: { ...f, fare: Number(f.fare), passengers: Number(f.passengers) || 1, customer_phone: f.customer_phone || null,
             complete_now: mode === 'done' && f.payment_method === 'cash', client_request_id: requestId },
      });
      toast(`Walk-in trip ${b.reference} recorded`);
      navigate('/driver', { replace: true });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-bold">Walk-in passenger</h1>
      <p className="text-sm text-gray-600">For passengers who approach you directly. The trip gets a booking reference and counts in your sales.</p>
      <div className="grid grid-cols-2 gap-2">
        {([['start', 'Start trip now'], ['done', 'Trip already done']] as const).map(([v, l]) => (
          <button key={v} onClick={() => setMode(v)} className={cx('h-12 rounded-xl text-sm font-semibold ring-2', mode === v ? 'bg-brand-50 text-brand-800 ring-brand-600' : 'bg-white ring-gray-200')}>{l}</button>
        ))}
      </div>
      <Field label="Pickup location" required><Input big value={f.pickup_location} onChange={(e) => set('pickup_location', e.target.value)} /></Field>
      <Field label="Destination" required><Input big value={f.destination} onChange={(e) => set('destination', e.target.value)} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Fare (K)" required><Input big type="number" inputMode="decimal" min="1" step="0.50" value={f.fare} onChange={(e) => set('fare', e.target.value)} /></Field>
        <Field label="Passengers"><Input big type="number" inputMode="numeric" min="1" value={f.passengers} onChange={(e) => set('passengers', e.target.value)} /></Field>
      </div>
      <Field label="Payment method" required>
        <Select big value={f.payment_method} onChange={(e) => set('payment_method', e.target.value)}>
          {Object.entries(PAYMENT_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
      </Field>
      {mode === 'done' && f.payment_method !== 'cash' && <Alert tone="amber">For electronic payments, start the trip, then complete it and record the payment with its reference or photo.</Alert>}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Passenger name (optional)"><Input big value={f.customer_name} onChange={(e) => set('customer_name', e.target.value)} /></Field>
        <Field label="Phone (optional)"><Input big type="tel" inputMode="tel" value={f.customer_phone} onChange={(e) => set('customer_phone', e.target.value)} /></Field>
      </div>
      {error && <Alert>{error}</Alert>}
      <Button size="xl" block loading={busy} disabled={!f.pickup_location || !f.destination || !f.fare} onClick={submit}>
        {mode === 'done' && f.payment_method === 'cash' ? 'Save trip & cash payment' : 'Start walk-in trip'}
      </Button>
    </div>
  );
}
