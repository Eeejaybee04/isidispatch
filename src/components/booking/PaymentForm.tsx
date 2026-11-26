import { useState } from 'react';
import { Alert, Button, Field, Input, Select, Textarea } from '../ui';
import { useToast } from '../ui/toast';
import { api, uploadProof } from '@/lib/adminApi';
import { PAYMENT_METHODS } from '@/lib/constants';
import { kina } from '@/lib/format';
import type { PaymentMethod } from '@/lib/types';

/** Record a payment. Cash counts immediately; electronic payments wait for admin verification. */
export function PaymentForm({ bookingId, outstanding, defaultMethod, onDone, big }: {
  bookingId: string; outstanding: number; defaultMethod?: PaymentMethod | null; onDone: () => void; big?: boolean;
}) {
  const toast = useToast();
  const [amount, setAmount] = useState(outstanding > 0 ? outstanding.toFixed(2) : '');
  const [method, setMethod] = useState<PaymentMethod>(defaultMethod ?? 'cash');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true); setError(null);
    try {
      const proof = file ? await uploadProof(bookingId, file) : null;
      await api.recordPayment(bookingId, Number(amount), method, reference.trim() || null, proof, notes.trim() || null);
      toast(method === 'cash' ? 'Cash payment recorded' : 'Payment recorded — awaiting admin verification');
      onDone();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-600">Outstanding: <strong className="text-ink">{kina(outstanding)}</strong></p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Amount (K)" required>
          <Input big={big} type="number" inputMode="decimal" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Payment method" required>
          <Select big={big} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            {Object.entries(PAYMENT_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </Field>
      </div>
      {method !== 'cash' && (
        <>
          <Field label="Transaction reference" hint="Required unless you attach a photo of the receipt / screenshot">
            <Input big={big} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. BSP Pay ref / EFTPOS receipt no." />
          </Field>
          <Field label="Proof of payment (photo)">
            <input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-3 file:py-2 file:font-semibold file:text-brand-800" />
          </Field>
          <Alert tone="amber">Electronic payments are marked <strong>Awaiting Verification</strong> until an administrator confirms the money was received.</Alert>
        </>
      )}
      <Field label="Notes"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      {error && <Alert>{error}</Alert>}
      <Button block size={big ? 'xl' : 'md'} variant="success" loading={busy} onClick={submit} disabled={!amount || Number(amount) <= 0}>Record payment</Button>
    </div>
  );
}
