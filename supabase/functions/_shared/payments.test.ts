import { describe, expect, it } from 'vitest';
import { bspProvider, friendlyError, providerFor, sandboxProvider, validToken, validUuid, ProviderNotConnected, type Intent } from './payments';

const intent: Intent = { intent_id: '0b1c2d3e-0000-4000-8000-000000000001', provider: 'sandbox', amount: 42.5, currency: 'PGK',
  is_sandbox: true, reference: 'IF-TST-000001', checkout_url: null, provider_ref: null, expires_at: '', status: 'created' };
const ctx = { token: 'abcdefghijklmnopqrstuvwxyz012345', returnUrl: 'https://x/track/t', webhookUrl: 'https://x/fn' };
const env = () => undefined;

describe('payment providers', () => {
  it('sandbox sends the customer to the in-app TEST page for this booking', async () => {
    const c = await sandboxProvider.createCheckout(intent, ctx, env);
    expect(c.checkoutUrl).toBe(`/track/${ctx.token}/pay-test/${intent.intent_id}`);
    expect(c.providerRef).toBe('SANDBOX-0B1C2D3E');
  });
  it('BSP refuses until BSP merchant details exist (never fakes success)', async () => {
    await expect(bspProvider.createCheckout({ ...intent, provider: 'bsp', is_sandbox: false }, ctx, env)).rejects.toBeInstanceOf(ProviderNotConnected);
    await expect(bspProvider.parseNotification('{}', new Headers(), env)).rejects.toBeInstanceOf(ProviderNotConnected);
  });
  it('sandbox accepts no outside notifications', async () => {
    await expect(sandboxProvider.parseNotification('{"status":"paid"}', new Headers(), env)).rejects.toThrow();
  });
  it('looks up providers by name only', () => {
    expect(providerFor('sandbox')).toBe(sandboxProvider);
    expect(providerFor('none')).toBeNull();
    expect(providerFor('__proto__')).toBeNull();
  });
  it('validates tokens and ids', () => {
    expect(validToken(ctx.token)).toBe(true);
    expect(validToken('short')).toBe(false);
    expect(validToken("abc'; drop table x; --aaaaaaaaaaaa")).toBe(false);
    expect(validUuid(intent.intent_id)).toBe(true);
    expect(validUuid('x')).toBe(false);
  });
  it('keeps internal errors away from customers', () => {
    expect(friendlyError('This booking is already paid')).toBe('This booking is already paid');
    expect(friendlyError('relation "x" does not exist')).toBe('Payment could not be started. Please try again.');
  });
});
