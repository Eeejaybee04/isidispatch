// E2E: pay in the app before the driver sets off (TEST MODE / sandbox provider).
// Admin turns on test mode → customer books a driver by card → driver accepts and
// must wait → customer pays on the test page → driver is released. Unpaid
// bookings are cancelled after the deadline. Cashless option hides cash.
//   Same setup as selection.mjs (fresh setup-db, mock-postgrest, vite with VITE_GOOGLE_MAPS_API_KEY set), then:
//   node e2e/payments.mjs [screenshotDir]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { FAKE_GOOGLE } from './fake-google.mjs';
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const BASE = process.env.APP_URL || 'http://127.0.0.1:5173';
const OUT = process.argv[2] || 'e2e/screenshots';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', ['-d', process.env.E2E_DB || 'isidispatch_e2e', '-tAX', '-c', q], { encoding: 'utf8' }).trim();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const session = (id, email) => JSON.stringify({
  access_token: `${b64({ alg: 'none' })}.${b64({ sub: id, role: 'authenticated', email, exp: 4102444800 })}.x`,
  refresh_token: 'e2e', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800,
  user: { id, aud: 'authenticated', role: 'authenticated', email, app_metadata: {}, user_metadata: {} },
});

// [DEMO] Driver Peter (Port Moresby, DEMO-P01) gets a login for this test.
const PETER = '00000000-0000-4000-8000-000000000005';
sql(`insert into auth.users(id, email, raw_app_meta_data, raw_user_meta_data) values ('${PETER}', 'peter@demo.test', '{"role":"driver"}', '{"full_name":"[DEMO] Driver Peter"}') on conflict do nothing;
     update public.drivers set profile_id = '${PETER}', availability = 'offline' where full_name = '[DEMO] Driver Peter';`);

let step = 0;
const pages = [];
async function check(name, fn) {
  step++;
  try { await fn(); console.log(`ok ${step} - ${name}`); }
  catch (e) {
    const alerts = (await Promise.all(pages.map((p) => p.locator('[role=alert]').allTextContents().catch(() => [])))).flat();
    console.log(`FAIL ${step} - ${name}\n${e.message}${alerts.length ? `\nOn-screen errors: ${alerts.join(' | ')}` : ''}`);
    throw e;
  }
}
const shot = (p, n) => p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });
const errors = [];

const browser = await chromium.launch();
const peterBooking = (cust) => `select status || '|' || payment_status || '|' || pay_before_dispatch from bookings where customer_name = '${cust}' order by created_at desc limit 1`;
try {
  const actx = await browser.newContext({ deviceScaleFactor: 1, viewport: { width: 1360, height: 900 } });
  await actx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* */ } },
    session('00000000-0000-4000-8000-000000000001', 'admin@demo.test'));
  const a = await actx.newPage(); pages.push(a);
  a.on('pageerror', (e) => errors.push('admin: ' + e.message));

  await check('online payment is off by default', async () => {
    if (sql(`select value #>> '{}' from tenant_settings where tenant_id = (select id from tenants where is_default) and key = 'online_payment_provider'`) !== 'none') throw new Error('default should be none');
  });
  await check('admin switches on TEST MODE (BSP shown as not connected yet)', async () => {
    await a.goto(BASE + '/admin/settings');
    const card = a.getByTestId('online-payments');
    await card.waitFor();
    await card.getByText('BSP — not connected yet').waitFor();
    await card.getByRole('tab', { name: 'Test mode (no money)' }).click();
    await card.getByTestId('save-online-payments').click();
    await a.getByText('Online payment settings saved').waitFor();
    await card.getByText(/TEST MODE is on/).waitFor();
    if (sql(`select value #>> '{}' from tenant_settings where tenant_id = (select id from tenants where is_default) and key = 'online_payment_provider'`) !== 'sandbox') throw new Error('setting not saved');
    await shot(a, '40-admin-online-payments');
  });

  const dctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4429, longitude: 147.1795 }, permissions: ['geolocation'] });
  await dctx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* */ } }, session(PETER, 'peter@demo.test'));
  const d = await dctx.newPage(); pages.push(d);
  d.on('pageerror', (e) => errors.push('driver: ' + e.message));
  const cctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4438, longitude: 147.1803 }, permissions: ['geolocation'] });
  await cctx.addInitScript(FAKE_GOOGLE);
  const c = await cctx.newPage(); pages.push(c);
  c.on('pageerror', (e) => errors.push('customer: ' + e.message));

  await check('driver goes online', async () => {
    await d.goto(BASE + '/driver');
    await d.getByTestId('go-online').click();
    for (let i = 0; i < 20 && sql(`select availability from drivers where full_name = '[DEMO] Driver Peter'`) !== 'available'; i++) await d.waitForTimeout(250);
    if (sql(`select availability from drivers where full_name = '[DEMO] Driver Peter'`) !== 'available') throw new Error('driver not available');
  });

  async function book(customer, method = 'Card') {
    await c.goto(BASE + '/book');
    await c.getByTestId('map').waitFor();
    await c.getByRole('button', { name: 'Where to?' }).click();
    await c.getByLabel('Search destination').fill('Vision City');
    await c.getByRole('button', { name: 'Search', exact: true }).click();
    await c.getByTestId('destination-label').filter({ hasText: 'Pinned street' }).waitFor();
    await c.getByRole('button', { name: 'Confirm destination' }).click();
    await c.getByTestId('driver-0').click();
    await c.getByRole('radio', { name: method }).click();
    await c.getByLabel('Your name').fill(customer);
    await c.getByLabel('Mobile number').fill('7444 3333');
  }
  async function requestAndAccept() {
    await c.getByTestId('request').click();
    await c.waitForURL(/\/track\//);
    await d.reload();
    await d.getByTestId('request-banner').waitFor();
    await d.getByRole('button', { name: 'Accept', exact: true }).click();
    await d.getByText('Booking accepted').waitFor();
  }

  await check('choosing card explains pay-after-accept and shows TEST MODE', async () => {
    await book('Paying Customer');
    await c.getByTestId('pay-online-note').filter({ hasText: 'TEST MODE' }).waitFor();
    await shot(c, '41-card-note');
  });
  await check('driver accepts but is told to wait for payment — no "Start pickup"', async () => {
    await requestAndAccept();
    await d.getByTestId('awaiting-payment').waitFor();
    if (await d.getByRole('button', { name: 'Start pickup' }).count()) throw new Error('driver can set off before payment');
    if (sql(peterBooking('Paying Customer')) !== 'accepted|unpaid|true') throw new Error(sql(peterBooking('Paying Customer')));
    await shot(d, '42-driver-awaiting-payment');
  });
  let amount;
  await check('customer sees Pay now with the amount, a countdown and the TEST MODE label', async () => {
    const pay = c.getByTestId('pay-now');
    await pay.waitFor({ timeout: 15000 });
    await pay.getByTestId('test-mode').waitFor();
    await pay.getByTestId('pay-countdown').waitFor();
    amount = (await pay.getByTestId('pay-amount').textContent()).trim();
    const fare = sql(`select confirmed_fare from bookings where customer_name = 'Paying Customer' order by created_at desc limit 1`);
    if (Number(amount.replace(/[^\d.]/g, '')) !== Number(fare)) throw new Error(`amount ${amount} ≠ fare ${fare}`);
    await shot(c, '43-pay-now');
  });
  await check('the test payment page never asks for a card; declining keeps the booking unpaid', async () => {
    await c.getByTestId('pay-button').click();
    await c.getByTestId('pay-test-page').waitFor();
    if (await c.locator('input').count()) throw new Error('test page has input fields');
    await shot(c, '44-pay-test-page');
    await c.getByTestId('test-decline').click();
    await c.getByTestId('pay-now').waitFor();
    if (!sql(peterBooking('Paying Customer')).startsWith('accepted|unpaid')) throw new Error('should still be unpaid');
  });
  await check('approving the test payment marks the booking paid (sandbox, no money)', async () => {
    await c.getByTestId('pay-button').click();
    await c.getByTestId('test-approve').click();
    await c.waitForURL(/\/track\/[^/]+$/);
    await c.getByText('Paid', { exact: true }).first().waitFor({ timeout: 15000 });
    if (await c.getByTestId('pay-now').count()) throw new Error('Pay now still shown');
    const p = sql(`select p.is_sandbox || '|' || p.gateway_provider || '|' || p.status || '|' || p.amount from payments p join bookings b on b.id = p.booking_id where b.customer_name = 'Paying Customer'`);
    if (!p.startsWith('true|sandbox|verified|')) throw new Error('payment row ' + p);
    await shot(c, '45-paid');
  });
  await check('driver is released to start the pickup and sees "Paid online"', async () => {
    await d.getByRole('button', { name: 'Start pickup' }).waitFor({ timeout: 15000 });
    await d.getByTestId('paid-online').waitFor();
    await shot(d, '46-driver-paid');
    await d.getByRole('button', { name: 'Start pickup' }).click();
    await d.getByText('Start pickup').first().waitFor();
    for (let i = 0; i < 20 && !sql(peterBooking('Paying Customer')).startsWith('driver_en_route'); i++) await d.waitForTimeout(250);
    if (!sql(peterBooking('Paying Customer')).startsWith('driver_en_route|paid')) throw new Error(sql(peterBooking('Paying Customer')));
  });
  await check('admin sees the payment labelled TEST — no money', async () => {
    await a.goto(BASE + '/admin/payments');
    await a.getByRole('tab', { name: 'All payments' }).click();
    await a.getByText('TEST — no money').first().waitFor();
    await shot(a, '47-admin-payments');
  });

  // free Peter for the next booking
  sql(`with c as (update bookings set status = 'cancelled', cancelled_at = now(), cancel_reason = 'e2e' where customer_name = 'Paying Customer' and status not in ('cancelled','trip_completed') returning driver_id, vehicle_id)
       select public._release(driver_id, vehicle_id) from c`);
  await check('unpaid after the deadline: booking cancelled and the driver freed', async () => {
    sql(`update drivers set availability = 'available' where full_name = '[DEMO] Driver Peter'; update driver_locations set recorded_at = now() where driver_id = (select id from drivers where full_name = '[DEMO] Driver Peter')`);
    await book('Slow Payer');
    await requestAndAccept();
    await c.getByTestId('pay-now').waitFor({ timeout: 15000 });
    sql(`update bookings set payment_due_at = now() - interval '1 second' where customer_name = 'Slow Payer'`);
    await c.reload();
    await c.getByText('This booking was cancelled.').waitFor();
    if (!sql(peterBooking('Slow Payer')).startsWith('cancelled|unpaid')) throw new Error(sql(peterBooking('Slow Payer')));
    if (sql(`select availability from drivers where full_name = '[DEMO] Driver Peter'`) !== 'available') throw new Error('driver not freed');
    await d.reload();
    await d.getByTestId('go-online').or(d.getByText(/No job|Waiting for/i)).first().waitFor().catch(() => {});
    if (await d.getByTestId('awaiting-payment').count()) throw new Error('driver still waiting');
    await shot(c, '48-unpaid-cancelled');
  });
  await check('cashless option hides Cash for customers', async () => {
    await a.goto(BASE + '/admin/settings');
    const card = a.getByTestId('online-payments');
    await card.getByLabel('Customers may pay the driver in cash').uncheck();
    await card.getByTestId('save-online-payments').click();
    await a.getByText('Online payment settings saved').waitFor();
    await c.goto(BASE + '/book');
    await c.getByTestId('map').waitFor();
    await c.getByRole('button', { name: 'Where to?' }).click();
    await c.getByLabel('Search destination').fill('Vision City');
    await c.getByRole('button', { name: 'Search', exact: true }).click();
    await c.getByTestId('destination-label').filter({ hasText: 'Pinned street' }).waitFor();
    await c.getByRole('button', { name: 'Confirm destination' }).click();
    await c.getByTestId('driver-0').click();
    await c.getByRole('radio', { name: 'Card' }).waitFor();
    if (await c.getByRole('radio', { name: 'Cash' }).count()) throw new Error('cash still offered');
  });
  await check('admin switches online payment off again', async () => {
    const card = a.getByTestId('online-payments');
    await card.getByLabel('Customers may pay the driver in cash').check();
    await card.getByRole('tab', { name: 'Off' }).click();
    await card.getByTestId('save-online-payments').click();
    await a.getByText('Online payment settings saved').waitFor();
    if (sql(`select string_agg(value #>> '{}', ',' order by key) from tenant_settings where tenant_id = (select id from tenants where is_default) and key in ('cash_bookings_allowed','online_payment_provider')`) !== '1,none') throw new Error('not restored');
  });
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
} finally { await browser.close(); }
console.log(`\nONLINE PAYMENT E2E PASSED (${step} checks)`);
