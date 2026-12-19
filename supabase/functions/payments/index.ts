// IsiFleets — payments Edge Function
//
// Public (anon key) actions, by booking tracking token:
//   { action: 'start', token }                          → { checkout_url, amount, is_sandbox }
//   { action: 'sandbox_result', token, intent_id, approve } (TEST MODE only)
// Provider notifications (no JWT; the provider adapter verifies them):
//   POST ?notify=<provider>  with the provider's own body
//
// The database functions it calls are service_role only. Card details never
// reach IsiFleets: customers pay on the provider's page.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { clientIp, cors, json } from '../_shared/http.ts';
import { friendlyError, providerFor, ProviderNotConnected, validToken, validUuid, type Intent } from '../_shared/payments.ts';

const env = (k: string) => Deno.env.get(k);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const db = createClient(env('SUPABASE_URL')!, env('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const url = new URL(req.url);

  // ---------------------------------------------------------------- provider notification
  const notify = url.searchParams.get('notify');
  if (notify) {
    const provider = providerFor(notify);
    if (!provider) return json({ error: 'Unknown provider' }, 404);
    const raw = await req.text();
    let ev;
    try { ev = await provider.parseNotification(raw, req.headers, env); }
    catch (e) { console.error(`${notify} notification rejected:`, (e as Error).message); return json({ error: 'Rejected' }, e instanceof ProviderNotConnected ? 501 : 400); }
    let intentId = ev.intentId;
    if (!intentId && ev.providerRef) {
      const { data } = await db.from('payment_intents').select('id').eq('provider', notify).eq('provider_ref', ev.providerRef).maybeSingle();
      intentId = data?.id ?? null;
    }
    const { data: fresh } = await db.rpc('payment_log_event', { p_provider: notify, p_event_id: ev.eventId, p_intent: intentId, p_payload: JSON.parse(raw || '{}') });
    if (!fresh) return json({ ok: true, duplicate: true });
    let err: string | null = null;
    if (!intentId) err = 'No matching payment attempt';
    else if (ev.outcome === 'succeeded') {
      const { error } = await db.rpc('payment_confirm', { p_intent: intentId, p_provider: notify, p_provider_ref: ev.providerRef, p_amount: ev.amount });
      err = error?.message ?? null;
    } else if (ev.outcome === 'failed' || ev.outcome === 'cancelled') {
      const { error } = await db.rpc('payment_fail', { p_intent: intentId, p_reason: ev.reason ?? null, p_cancelled: ev.outcome === 'cancelled' });
      err = error?.message ?? null;
    }
    await db.rpc('payment_event_done', { p_provider: notify, p_event_id: ev.eventId, p_error: err });
    return json({ ok: !err }, err ? 500 : 200);   // non-200 asks the provider to retry
  }

  // ---------------------------------------------------------------- customer actions
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  if (!validToken(body.token)) return json({ error: 'Booking not found' }, 404);
  const token = body.token;

  const { data: allowed } = await db.rpc('check_rate_limit', { p_action: 'payment', p_ip: clientIp(req), p_limit: 60, p_window_minutes: 60 });
  if (!allowed) return json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429);

  if (body.action === 'start') {
    const { data, error } = await db.rpc('payment_open_intent', { p_token: token });
    if (error) return json({ error: friendlyError(error.message) }, 400);
    const intent = data as Intent;
    const out = (checkout_url: string) => json({ checkout_url, amount: intent.amount, currency: intent.currency,
      is_sandbox: intent.is_sandbox, reference: intent.reference, expires_at: intent.expires_at });
    if (intent.checkout_url && intent.status === 'pending') return out(intent.checkout_url);
    const provider = providerFor(intent.provider)!;
    const site = env('PUBLIC_SITE_URL') ?? req.headers.get('origin') ?? '';
    try {
      const c = await provider.createCheckout(intent, {
        token, returnUrl: `${site}/track/${token}`, webhookUrl: `${env('SUPABASE_URL')}/functions/v1/payments?notify=${intent.provider}`,
      }, env);
      const { error: e2 } = await db.rpc('payment_set_checkout', { p_intent: intent.intent_id, p_provider_ref: c.providerRef, p_checkout_url: c.checkoutUrl });
      if (e2) return json({ error: friendlyError(e2.message) }, 400);
      return out(c.checkoutUrl);
    } catch (e) {
      await db.rpc('payment_fail', { p_intent: intent.intent_id, p_reason: (e as Error).message, p_cancelled: false });
      console.error('checkout failed:', (e as Error).message);
      return json({ error: e instanceof ProviderNotConnected ? 'Online payment is not available yet. Please call the operator.' : 'The payment page could not be opened. Please try again.' }, 502);
    }
  }

  if (body.action === 'sandbox_result') {
    // TEST MODE only: the test page's Approve / Decline buttons. No money moves.
    if (!validUuid(body.intent_id)) return json({ error: 'Payment not found' }, 404);
    // the payment provider setting of the operator that owns this payment
    const { data: mode } = await db.rpc('payment_provider_mode', { p_intent: body.intent_id });
    if (mode !== 'sandbox') return json({ error: 'Test mode is off' }, 403);
    const { data: row } = await db.from('payment_intents').select('id, amount, provider, is_sandbox, provider_ref, bookings!inner(tracking_token)')
      .eq('id', body.intent_id).maybeSingle();
    const b = row as unknown as { id: string; amount: number; provider: string; is_sandbox: boolean; provider_ref: string | null; bookings: { tracking_token: string } } | null;
    if (!b || b.provider !== 'sandbox' || !b.is_sandbox || b.bookings.tracking_token !== token) return json({ error: 'Payment not found' }, 404);
    if (body.approve === true) {
      const { data, error } = await db.rpc('payment_confirm', { p_intent: b.id, p_provider: 'sandbox', p_provider_ref: b.provider_ref, p_amount: b.amount });
      if (error) return json({ error: friendlyError(error.message) }, 400);
      return json(data);
    }
    await db.rpc('payment_fail', { p_intent: b.id, p_reason: 'Declined on the test page', p_cancelled: false });
    return json({ status: 'failed' });
  }

  return json({ error: 'Unknown action' }, 400);
});
