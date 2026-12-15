// End-to-end journey through the real UI (Playwright + mock REST + real PostgreSQL).
//   1. e2e/setup-db.sh   2. node e2e/mock-postgrest.mjs   3. vite dev with VITE_SUPABASE_URL=http://127.0.0.1:3999
//   4. node e2e/journey.mjs [screenshotDir]
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright'); // preinstalled globally in CI images; or: npm i -D playwright
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const sql = (q) => execFileSync('psql', ['-d', process.env.E2E_DB || 'isidispatch_e2e', '-tAX', '-c', q], { encoding: 'utf8' }).trim();

const BASE = process.env.APP_URL || 'http://127.0.0.1:5173';
const OUT = process.argv[2] || 'e2e/screenshots';
fs.mkdirSync(OUT, { recursive: true });
const USERS = {
  admin: { id: '00000000-0000-4000-8000-000000000001', email: 'admin@demo.test' },
  dispatcher: { id: '00000000-0000-4000-8000-000000000002', email: 'wwk.disp@demo.test' },
  john: { id: '00000000-0000-4000-8000-000000000003', email: 'john@demo.test' },
  mary: { id: '00000000-0000-4000-8000-000000000004', email: 'mary@demo.test' },
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const session = (u) => JSON.stringify({
  access_token: `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: u.id, role: 'authenticated', email: u.email, exp: 4102444800 })}.x`,
  refresh_token: 'e2e', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800,
  user: { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, app_metadata: {}, user_metadata: {} },
});

let step = 0;
const results = [];
async function check(name, fn) {
  step++;
  try { await fn(); results.push(`ok ${step} - ${name}`); console.log(`ok ${step} - ${name}`); }
  catch (e) { results.push(`FAIL ${step} - ${name}: ${e.message.split('\n')[0]}`); console.log(`FAIL ${step} - ${name}\n${e.message}`); throw e; }
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });

const browser = await chromium.launch();
const errors = [];
async function ctxFor(user, opts = {}) {
  const ctx = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1360, height: 900 }, ...opts });
  if (user) await ctx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* about:blank */ } }, session(user));
  ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(`${p.url()}: ${e.message}`)));
  return ctx;
}

try {
  // ---------------------------------------------------------------- customer (mobile)
  const phone = await ctxFor(null, { ...devices['Pixel 5'] });
  const c = await phone.newPage();
  let trackUrl;
  await check('landing page lists Port Moresby and Wewak', async () => {
    await c.goto(BASE + '/');
    await c.getByRole('heading', { name: /Go anywhere in/ }).waitFor();
    await c.getByLabel('Town').locator('option', { hasText: 'Wewak' }).waitFor({ state: 'attached' });
    await c.getByLabel('Town').locator('option', { hasText: 'Port Moresby' }).waitFor({ state: 'attached' });
    await c.getByRole('button', { name: /See prices/ }).waitFor();
    await c.getByTestId('fuel-POM').getByText('PGK 6.20').waitFor();      // this month's ICCC price, live
    await shot(c, '01-landing-mobile');
  });
  await check('Wewak customer submits a booking (validation first)', async () => {
    await c.goto(BASE + '/book?location=WWK');
    await c.getByRole('button', { name: 'Book my ride' }).click();
    await c.getByText('Enter your name').waitFor();          // client validation
    await c.getByLabel('Your name').fill('Demo Customer Wewak');
    await c.getByLabel('Mobile number').fill('7123 4567');
    await c.getByLabel('Pickup location').fill('Wewak Town market');
    await c.getByLabel('Pickup area').selectOption({ label: 'Town' });
    await c.getByLabel('Landmark (optional)').fill('Near the BSP branch');
    await c.getByRole('textbox', { name: 'Destination', exact: true }).fill('Yawasoro');
    await c.getByLabel('Destination area').selectOption({ label: 'Yawasoro' });
    await c.getByText('Estimated fare:').waitFor();
    await c.getByText('PGK 25.00').first().waitFor();      // server-side estimate from demo fare
    await shot(c, '02-booking-form-mobile');
    await c.getByRole('button', { name: 'Book my ride' }).click();
    await c.getByText('Booking received').waitFor();
    await c.getByText('IF-WWK-000001').waitFor();
    await shot(c, '03-confirmation-mobile');
    trackUrl = await c.getByRole('link', { name: 'Open live status page' }).getAttribute('href');
  });
  await check('Port Moresby customer submits a scheduled booking', async () => {
    await c.goto(BASE + '/book?location=POM');
    await c.getByLabel('Your name').fill('Demo Customer POM');
    await c.getByLabel('Mobile number').fill('7200 0001');
    await c.getByLabel('Pickup location').fill('Boroko, outside Food World');
    await c.getByRole('textbox', { name: 'Destination', exact: true }).fill('Jacksons Airport');
    await c.getByRole('button', { name: 'Schedule for later' }).click();
    const tomorrow = new Date(Date.now() + 36 * 3600e3).toISOString().slice(0, 10);
    await c.getByLabel('Pickup date').fill(tomorrow);
    await c.getByLabel('Pickup time (PNG)').fill('08:30');
    await c.getByRole('button', { name: 'Book my ride' }).click();
    await c.getByText('IF-POM-000001').waitFor();
  });

  // ---------------------------------------------------------------- dispatcher (Wewak only)
  const dctx = await ctxFor(USERS.dispatcher);
  const d = await dctx.newPage();
  await check('Wewak dispatcher sees only the Wewak booking', async () => {
    await d.goto(BASE + '/admin/bookings');
    await d.getByRole('cell', { name: /IF-WWK-000001/ }).waitFor();
    if (await d.getByText('IF-POM-000001').count()) throw new Error('POM booking visible to Wewak dispatcher');
  });
  await check('dispatcher creates a telephone booking for a returning customer', async () => {
    await d.getByRole('button', { name: 'New booking' }).click();
    await d.getByLabel('Customer mobile').fill('71234567');
    await d.getByText(/Returning customer/).waitFor();      // phone lookup found the web customer
    await d.getByRole('textbox', { name: 'Pickup location', exact: true }).fill('Kreer market');
    await d.getByRole('textbox', { name: 'Destination', exact: true }).fill('Wewak Town');
    await d.getByLabel(/Confirmed fare/).fill('15');
    await d.getByRole('button', { name: 'Create booking' }).click();
    await d.getByText('IF-WWK-000002').first().waitFor();
    await d.keyboard.press('Escape');
  });

  // ---------------------------------------------------------------- admin
  const actx = await ctxFor(USERS.admin);
  const a = await actx.newPage();
  await check('admin overview shows both locations in the queue', async () => {
    await a.goto(BASE + '/admin');
    await a.getByText("Today's bookings").waitFor();
    await a.getByText('IF-POM-000001').waitFor();
    await a.getByText('IF-WWK-000001').waitFor();
    await shot(a, '04-admin-overview');
  });
  await check('admin assigns IF-WWK-000001 to John (eligible Wewak driver only)', async () => {
    await a.goto(BASE + '/admin/bookings');
    await a.getByRole('cell', { name: /IF-WWK-000001/ }).click();
    await a.getByRole('button', { name: 'Assign driver' }).click();
    await a.getByText('[DEMO] Driver John').waitFor();
    if (await a.getByText('[DEMO] Driver Peter').count()) throw new Error('POM driver offered for Wewak booking');
    await shot(a, '05-assign-driver');
    await a.getByLabel(/Driver John/).check();
    await a.getByRole('button', { name: /Assign & notify driver/ }).click();
    await a.getByText('Driver assigned — driver notified').waitFor();
    await a.getByText('DEMO-W01').first().waitFor();
    await shot(a, '06-booking-drawer');
    await a.keyboard.press('Escape');
  });
  await check('double assignment is blocked: John is no longer selectable', async () => {
    await a.getByRole('cell', { name: /IF-WWK-000002/ }).click();
    await a.getByRole('button', { name: 'Assign driver' }).click();
    await a.getByText('[DEMO] Driver Mary').waitFor();
    if (!(await a.getByLabel(/Driver John/).isDisabled())) throw new Error('busy driver selectable');
    await a.keyboard.press('Escape'); await a.keyboard.press('Escape');
  });

  // ---------------------------------------------------------------- driver John (mobile)
  const jctx = await ctxFor(USERS.john, { ...devices['Pixel 5'] });
  const j = await jctx.newPage();
  await check('driver sees assigned booking and accepts it', async () => {
    await j.goto(BASE + '/driver');
    await j.getByText('New booking — please accept or decline').waitFor();
    await shot(j, '07-driver-incoming');
    await j.getByRole('button', { name: 'Accept' }).click();
    await j.getByRole('button', { name: 'Start pickup' }).waitFor();
  });
  await check('customer tracking shows driver name and vehicle (no driver phone)', async () => {
    await c.goto(BASE + trackUrl);
    await c.getByText('[DEMO] Driver John').waitFor();
    await c.getByText('DEMO-W01').waitFor();
    if (await c.getByText('7100 0003').count()) throw new Error('driver phone exposed');
    await shot(c, '08-track-mobile');
  });
  await check('driver advances the trip and completes it', async () => {
    for (const label of ['Start pickup', 'I have arrived', 'Passenger picked up', 'Complete trip']) {
      await j.getByRole('button', { name: label }).click();
      await j.getByText(label).last().waitFor();
    }
    await j.getByText('Payment still to record').waitFor();
  });
  await check('driver records an electronic payment — stays unverified', async () => {
    await j.getByRole('button', { name: /Pay K25.00/ }).click();
    await j.getByLabel('Payment method').selectOption('bsp_pay');
    await j.getByLabel('Transaction reference').fill('BSP-E2E-001');
    await shot(j, '09-driver-payment');
    await j.getByRole('button', { name: 'Record payment' }).click();
    await j.getByText('Awaiting admin', { exact: true }).waitFor();
    await shot(j, '10-driver-home-after');
  });

  // ---------------------------------------------------------------- driver Mary walk-in
  const mctx = await ctxFor(USERS.mary, { ...devices['Pixel 5'] });
  const m = await mctx.newPage();
  await check('driver registers a walk-in passenger paid in cash', async () => {
    await m.goto(BASE + '/driver/walk-in');
    await m.getByRole('button', { name: 'Trip already done' }).click();
    await m.getByLabel('Pickup location').fill('Moem barracks gate');
    await m.getByLabel('Destination').fill('Wewak Town');
    await m.getByLabel('Fare (K)').fill('20');
    await shot(m, '11-walkin-mobile');
    await m.getByRole('button', { name: 'Save trip & cash payment' }).click();
    await m.getByText(/Walk-in trip IF-WWK-\d+ recorded/).waitFor();
    await m.goto(BASE + '/driver/sales');
    await m.getByText('K20.00').first().waitFor();
  });

  // ---------------------------------------------------------------- admin verifies + reports
  await check('admin verifies the BSP Pay payment', async () => {
    await a.goto(BASE + '/admin/payments');
    await a.getByText('BSP-E2E-001').waitFor();
    await shot(a, '12-payments-verify');
    await a.getByRole('button', { name: 'Verify' }).click();
    await a.getByText('Payment verified').waitFor();
  });
  await check('dispatch board renders live data', async () => {
    await a.goto(BASE + '/admin/dispatch');
    await a.getByText('IF-POM-000001').waitFor();
    await shot(a, '13-live-dispatch');
  });
  await check('location report shows split K45 gross, cash K20, direct K25', async () => {
    await a.goto(BASE + '/admin/reports');
    await a.getByRole('tab', { name: 'Location performance' }).click();
    const wewak = a.getByRole('row', { name: /^Wewak/ });
    await wewak.getByText('K45.00').waitFor();
    await wewak.getByText('K20.00').first().waitFor();
    await wewak.getByText('K25.00').first().waitFor();
    await shot(a, '14-reports');
  });
  await check('vehicle revenue report: K25 → K5 Isiway / K20 owner', async () => {
    await a.getByRole('tab', { name: 'Vehicle revenue' }).click();
    const row = a.getByRole('row', { name: /DEMO-W01/ });
    await row.getByText('K5.00').waitFor();
    await row.getByText('K20.00').first().waitFor();
  });
  await check('booking board (Kanban) view renders', async () => {
    await a.goto(BASE + '/admin/bookings');
    await a.getByRole('tab', { name: /Board/ }).click();
    await a.getByText('Completed', { exact: true }).waitFor();
    await shot(a, '15-bookings-board');
  });
  await check('dispatcher prices an unpriced booking with the distance calculator', async () => {
    await a.goto(BASE + '/admin/bookings');
    await a.getByRole('tab', { name: /Table/ }).click();
    await a.getByRole('cell', { name: /IF-POM-000001/ }).first().click();
    await a.getByRole('button', { name: 'Confirm fare' }).click();
    await a.getByLabel('Trip distance (km)').fill('10');
    // expected value from the database engine (cost-based, this month's fuel) — not hardcoded
    const want = Number(sql(`select (public.compute_fare_v2(jsonb_build_object('location_id', (select id from locations where code = 'POM'), 'service_class', 'comfort', 'trip_km', 10), null))->>'total'`)).toFixed(2);
    await a.getByRole('button', { name: 'Calculate', exact: true }).click();
    await a.getByRole('button', { name: `Use K${want}` }).click();
    await shot(a, '16-fare-calculator');
    await a.getByRole('dialog').last().getByRole('button', { name: 'Confirm fare' }).click();
    await a.getByText('Fare confirmed').first().waitFor();
    await a.getByText(`K${want}`).first().waitFor();
    await a.keyboard.press('Escape');
  });
  await check('dispatcher cannot open admin-only pages', async () => {
    await d.goto(BASE + '/admin/settings');
    await d.getByText('No access').waitFor();
  });
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
} finally {
  await browser.close();
  fs.writeFileSync(`${OUT}/results.txt`, results.join('\n') + '\n');
}
console.log(`\nE2E JOURNEY PASSED (${step} checks)`);
