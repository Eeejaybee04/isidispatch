import { Banknote, CreditCard, Link2, QrCode, Smartphone } from 'lucide-react';
import { useQuery } from '@/hooks/useQuery';
import { cachedBookingOptions, getBookingOptions } from '@/lib/publicApi';
import { PAYMENT_METHODS } from '@/lib/constants';
import { pgk } from '@/lib/format';
import type { PaymentMethod } from '@/lib/types';

export const PAYMENT_ICONS: Partial<Record<PaymentMethod, typeof CreditCard>> = {
  card: CreditCard, mobile_banking: Smartphone, kina_qr: QrCode, bsp_pay_link: Link2, cash: Banknote,
};

/**
 * "How to pay" for the method the customer chose. Online card charging needs a
 * merchant gateway (BSP IPG / Kina Bank) — until IsiFleets has one, card is paid
 * on the driver's card machine or via a payment link IsiFleets sends.
 */
export function PaymentInstructions({ method, reference, amountDue }: { method: PaymentMethod | null; reference: string; amountDue: number | null }) {
  const { data } = useQuery(async () => cachedBookingOptions() ?? getBookingOptions(), []);
  if (!method) return null;
  const s = (data?.settings ?? {}) as Record<string, string | null>;
  const Icon = PAYMENT_ICONS[method] ?? Banknote;
  const amount = amountDue != null && amountDue > 0 ? <strong>{pgk(amountDue)}</strong> : 'your fare';
  return (
    <div className="rounded-xl bg-white p-4 ring-1 ring-gray-200" data-testid="payment-instructions">
      <p className="flex items-center gap-2 font-semibold"><Icon className="h-5 w-5 text-brand-600" /> Paying by {PAYMENT_METHODS[method]}</p>
      <div className="mt-2 space-y-1 text-sm text-gray-700">
        {method === 'card' && <p>{s.payment_card_note || 'Pay by Visa or Mastercard on the driver’s card machine, or ask for a secure card payment link.'} Amount: {amount}.</p>}
        {method === 'mobile_banking' && (s.payment_account_number ? (
          <>
            <p>Transfer {amount} using mobile or internet banking:</p>
            <dl className="mt-1 grid grid-cols-[auto,1fr] gap-x-3 rounded-lg bg-gray-50 p-3 font-medium">
              {s.payment_bank_name && <><dt className="text-gray-500">Bank</dt><dd>{s.payment_bank_name}</dd></>}
              {s.payment_account_name && <><dt className="text-gray-500">Name</dt><dd>{s.payment_account_name}</dd></>}
              <dt className="text-gray-500">Account</dt><dd className="font-mono">{s.payment_account_number}</dd>
              {s.payment_bsb && <><dt className="text-gray-500">BSB</dt><dd className="font-mono">{s.payment_bsb}</dd></>}
              <dt className="text-gray-500">Reference</dt><dd className="font-mono">{reference}</dd>
            </dl>
            <p className="text-xs text-gray-500">Use your booking reference so we can match your payment. Show the driver your transfer receipt.</p>
          </>
        ) : <p>IsiFleets will send you the account details to transfer {amount}. Use <span className="font-mono">{reference}</span> as the reference.</p>)}
        {method === 'kina_qr' && (s.payment_kina_qr_url ? (
          <>
            <p>Scan the IsiFleets Kina Bank QR code to pay {amount}, with reference <span className="font-mono">{reference}</span>:</p>
            <img src={s.payment_kina_qr_url} alt="IsiFleets Kina Bank QR code" className="mt-2 h-48 w-48 rounded-lg bg-white object-contain ring-1 ring-gray-200" />
          </>
        ) : <p>Your driver will show the IsiFleets Kina Bank QR code to scan. Amount: {amount}.</p>)}
        {method === 'bsp_pay_link' && <p>IsiFleets will send a secure BSP payment link for {amount} to your phone / WhatsApp. Tap the link to pay.</p>}
        {method === 'cash' && <p>Pay the driver {amount} in cash at the end of your trip.</p>}
      </div>
    </div>
  );
}
