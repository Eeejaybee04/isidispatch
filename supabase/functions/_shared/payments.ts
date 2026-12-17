// Online payment providers (pure code, unit-tested; no Deno globals here).
//
// Every provider works the same way: we open a payment attempt for the exact
// amount, send the customer to the provider's own payment page (card details
// never touch IsiFleets), and the provider tells us the result. A payment is
// only accepted when the provider confirms it for the exact amount.

export type ProviderName = 'sandbox' | 'bsp';

export interface Intent {
  intent_id: string; provider: ProviderName; amount: number; currency: string; is_sandbox: boolean;
  reference: string; checkout_url: string | null; provider_ref: string | null; expires_at: string; status: string;
}
export interface CheckoutContext { token: string; returnUrl: string; webhookUrl: string }
export interface Checkout { checkoutUrl: string; providerRef: string | null }
/** What a provider notification means for us. */
export interface ProviderEvent {
  eventId: string; intentId: string | null; providerRef: string | null;
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'ignore'; amount: number | null; reason?: string;
}

export class ProviderNotConnected extends Error {}

export interface PaymentProvider {
  name: ProviderName;
  createCheckout(intent: Intent, ctx: CheckoutContext, env: (k: string) => string | undefined): Promise<Checkout>;
  /** Verify a provider notification (signature etc.) and read it. Throws if it cannot be trusted. */
  parseNotification(rawBody: string, headers: Headers, env: (k: string) => string | undefined): Promise<ProviderEvent>;
}

/**
 * TEST MODE. No money moves. The "payment page" is IsiFleets' own test page,
 * which only offers Approve / Decline buttons (it never asks for a card).
 */
export const sandboxProvider: PaymentProvider = {
  name: 'sandbox',
  createCheckout(intent, ctx) {
    return Promise.resolve({
      checkoutUrl: `/track/${encodeURIComponent(ctx.token)}/pay-test/${intent.intent_id}`,
      providerRef: `SANDBOX-${intent.intent_id.slice(0, 8).toUpperCase()}`,
    });
  },
  parseNotification() {
    return Promise.reject(new Error('The test provider does not send notifications'));
  },
};

/** What BSP must provide before real payments can be switched on. */
export const BSP_REQUIREMENTS = [
  'BSP e-commerce (Internet Payment Gateway) merchant account for IsiFleets',
  'BSP integration guide / API documentation for hosted checkout',
  'Merchant ID and API credentials (test and live)',
  'BSP test environment address and test cards',
  'How BSP confirms a payment to us (notification URL and how it is signed)',
];

/**
 * BSP online payments. BSP runs its own Internet Payment Gateway and does not
 * publish its API, so this stays switched off until BSP sends IsiFleets the
 * integration guide and merchant credentials. It never pretends to succeed.
 */
export const bspProvider: PaymentProvider = {
  name: 'bsp',
  createCheckout() {
    return Promise.reject(new ProviderNotConnected(
      'BSP online payments are not connected yet. IsiFleets is waiting for BSP merchant details.'));
  },
  parseNotification() {
    return Promise.reject(new ProviderNotConnected('BSP notifications are not connected yet'));
  },
};

export const PROVIDERS: Record<ProviderName, PaymentProvider> = { sandbox: sandboxProvider, bsp: bspProvider };

export function providerFor(name: unknown): PaymentProvider | null {
  return typeof name === 'string' && Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name as ProviderName] : null;
}

/** Tracking tokens are long random strings; reject anything else early. */
export function validToken(t: unknown): t is string {
  return typeof t === 'string' && /^[A-Za-z0-9_-]{24,128}$/.test(t);
}
export function validUuid(t: unknown): t is string {
  return typeof t === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t);
}

/** Customer-facing wording for database errors raised by the payment functions. */
export function friendlyError(msg: string): string {
  const known = ['not available', 'not found', 'cannot be paid', 'wait for the driver', 'not set up for online',
    'not been confirmed', 'already paid', 'run out', 'Too many payment', 'closed'];
  return known.some((k) => msg.toLowerCase().includes(k.toLowerCase())) ? msg : 'Payment could not be started. Please try again.';
}
