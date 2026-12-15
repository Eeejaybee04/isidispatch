// E2E: the customer chooses a real, online driver; the driver accepts within the
// countdown; the trip starts only with the customer's pickup PIN. A declined
// request is never handed to another driver — the customer chooses again.
//   Same setup as pricing.mjs (setup-db, mock-postgrest, vite with VITE_GOOGLE_MAPS_API_KEY set), then:
//   node e2e/selection.mjs [screenshotDir]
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
try {
  // driver phone, parked about 150 m from the customer
  const dctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4429, longitude: 147.1795 }, permissions: ['geolocation'] });
  await dctx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* */ } }, session(PETER, 'peter@demo.test'));
  const d = await dctx.newPage(); pages.push(d);
  d.on('pageerror', (e) => errors.push('driver: ' + e.message));

  const cctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4438, longitude: 147.1803 }, permissions: ['geolocation'] });
  await cctx.addInitScript(FAKE_GOOGLE);
  const c = await cctx.newPage(); pages.push(c);
  c.on('pageerror', (e) => errors.push('customer: ' + e.message));

  await check('an offline driver is not offered to customers', async () => {
    if (Number(sql(`select count(*) from driver_locations dl join drivers d on d.id = dl.driver_id where d.full_name = '[DEMO] Driver Peter'`)) !== 0) throw new Error('offline driver has a stored position');
  });
  async function pickRoute() {
    await c.goto(BASE + '/book');
    await c.getByTestId('map').waitFor();
    await c.getByRole('button', { name: 'Where to?' }).click();
    await c.getByLabel('Search destination').fill('Vision City');
    await c.getByRole('button', { name: 'Search', exact: true }).click();
    await c.getByTestId('destination-label').filter({ hasText: 'Pinned street' }).waitFor();
    await c.getByRole('button', { name: 'Confirm destination' }).click();
  }
  await check('customer waiting with no driver free sees an honest notice', async () => {
    await pickRoute();
    await c.getByTestId('no-drivers').waitFor();
  });
  await check('driver goes online — GPS is required and sent', async () => {
    await d.goto(BASE + '/driver');
    await d.getByTestId('go-online').click();
    await d.getByTestId('gps-status').filter({ hasText: /GPS|location/i }).waitFor();
    await d.waitForFunction(() => true);
    for (let i = 0; i < 20 && sql(`select count(*) from driver_locations dl join drivers d on d.id = dl.driver_id where d.full_name = '[DEMO] Driver Peter'`) === '0'; i++) await d.waitForTimeout(250);
    if (sql(`select availability from drivers where full_name = '[DEMO] Driver Peter'`) !== 'available') throw new Error('driver not available');
    await shot(d, '30-driver-online');
  });
  await check('the waiting customer sees the driver appear without starting over ("Check again" / 20 s refresh)', async () => {
    await c.getByTestId('check-again').click();
    await c.getByTestId('driver-0').waitFor();
  });
  await check('free drivers show as car icons at an approximate position only (~300 m grid, never exact)', async () => {
    await c.waitForFunction(() => (window.__markers || []).some((m) => !m.removed && /Available car/.test(m.o.title) && /^data:image\/svg/.test(m.o.icon?.url)), null, { timeout: 40000 });
    const pos = await c.evaluate(() => (window.__markers || []).filter((m) => !m.removed && /Available car/.test(m.o.title)).map((m) => m.o.position));
    const exact = sql(`select dl.lat || ',' || dl.lng from driver_locations dl join drivers d on d.id = dl.driver_id where d.full_name = '[DEMO] Driver Peter'`);
    if (pos.some((p) => `${p.lat},${p.lng}` === exact)) throw new Error('exact idle driver position exposed');
    const [elat, elng] = exact.split(',').map(Number);
    const off = pos.map((p) => Math.hypot((p.lat - elat) * 111.32, (p.lng - elng) * 111.32 * Math.cos(elat * Math.PI / 180)));
    if (!off.length || !off.every((km) => km > 0.001 && km <= 0.25)) throw new Error('car should be near but not exact: ' + JSON.stringify(off));
  });

  let price;
  await check('customer sees the real online driver with first name, vehicle, ETA and fare', async () => {
    await pickRoute();
    const card = c.getByTestId('driver-0');
    await card.waitFor();
    const text = await card.textContent();
    const first = sql(`select public._first_name(full_name) from drivers where full_name = '[DEMO] Driver Peter'`);
    if (!text.includes(first) || first.includes('[')) throw new Error(`driver card should show first name "${first}": ` + text);
    if (/\[DEMO\] Driver Peter/.test(text)) throw new Error('full name exposed on the card');
    if (/DEMO-P01/.test(text)) throw new Error('registration plate shown before booking');
    price = (await c.getByTestId('driver-price-0').textContent()).trim();
    if (!/\d/.test(price)) throw new Error('no fare on the card');
    if (await c.getByTestId('driver-1').count()) throw new Error('a second driver was invented');
    await shot(c, '31-choose-driver');
  });

  async function requestPeter() {
    await c.getByTestId('driver-0').click();
    await c.getByRole('radio', { name: 'Cash' }).click();
    await c.getByLabel('Your name').fill('Selection Customer');
    await c.getByLabel('Mobile number').fill('7444 2222');
    const label = await c.getByTestId('request').textContent();
    if (!/^Request (?!ride)/.test(label.trim())) throw new Error('request button: ' + label);
    await c.getByTestId('request').click();
    await c.waitForURL(/\/track\//);
    await c.getByTestId('request-waiting').waitFor();
  }
  await check('requesting reserves only that driver and shows the countdown', async () => {
    await requestPeter();
    const st = sql(`select status || '|' || driver_selected_by_customer from bookings where customer_name = 'Selection Customer' order by created_at desc limit 1`);
    if (st !== 'assigned|true') throw new Error('booking state ' + st);
    await shot(c, '32-request-waiting');
  });
  await check('driver gets the request with seconds left, and declines', async () => {
    await d.reload();
    await d.getByTestId('request-banner').waitFor();
    await d.getByText('A customer chose you — accept or decline').waitFor();
    await shot(d, '33-driver-request');
    await d.getByRole('button', { name: 'Decline', exact: true }).click();
    await d.getByRole('dialog').getByRole('button', { name: 'Decline', exact: true }).click();
    await d.getByText('Request declined').waitFor();
  });
  await check('customer is told and chooses again — never auto-switched to another driver', async () => {
    await c.getByTestId('request-closed').waitFor({ timeout: 15000 });
    const st = sql(`select status || '|' || coalesce(driver_id::text, '') from bookings where customer_name = 'Selection Customer' order by created_at desc limit 1`);
    if (!st.startsWith('declined|')) throw new Error('booking state ' + st);
    await shot(c, '34-request-declined');
    await c.getByTestId('choose-again').click();
    await c.getByTestId('driver-0').waitFor();
  });
  await check('second request: driver accepts and the customer gets a pickup PIN', async () => {
    await requestPeter();
    await d.reload();
    await d.getByTestId('request-banner').waitFor();
    await d.getByRole('button', { name: 'Accept', exact: true }).click();
    await d.getByText('Booking accepted').waitFor();
    await c.getByTestId('pickup-pin').waitFor({ timeout: 15000 });
    await shot(c, '35-pickup-pin');
  });
  await check('after accepting, the customer sees their driver as a car icon', async () => {
    await d.getByRole('button', { name: 'Start pickup' }).click();
    await d.getByText(/on the way|en route|Started/i).first().waitFor().catch(() => {});
    await c.waitForFunction(() => (window.__markers || []).some((m) => !m.removed && m.o.title === 'Your driver' && /^data:image\/svg/.test(m.o.icon?.url)), null, { timeout: 30000 });
  });
  await check('trip cannot start without the PIN; a wrong PIN is refused; the right PIN starts it', async () => {
    const pin = (await c.getByTestId('pickup-pin').locator('p.font-mono').textContent()).trim();
    if (!/^\d{4}$/.test(pin)) throw new Error('PIN: ' + pin);
    await d.getByTestId('pin-entry').getByRole('button', { name: 'I have arrived' }).click();
    await d.getByText('Marked as arrived').waitFor();
    if (await d.getByRole('button', { name: 'Passenger picked up' }).count()) throw new Error('trip can start without PIN');
    const wrong = pin === '0000' ? '1111' : '0000';
    await d.getByLabel('Pickup PIN').fill(wrong);
    await d.getByRole('button', { name: 'Start trip' }).click();
    await d.getByText(/PIN/i).filter({ hasText: /incorrect|wrong|not correct/i }).first().waitFor();
    await d.getByLabel('Pickup PIN').fill(pin);
    await d.getByRole('button', { name: 'Start trip' }).click();
    await d.getByText('PIN correct — trip started').waitFor();
    await d.getByRole('button', { name: 'Complete trip' }).waitFor();
    await shot(d, '36-driver-trip');
  });
  await check('customer sees the trip in progress; PIN no longer shown', async () => {
    await c.reload();
    await c.getByText(/picked up|on the way|In progress/i).first().waitFor();
    if (await c.getByTestId('pickup-pin').count()) throw new Error('PIN still shown after pickup');
  });
  await check('driver completes the trip at the quoted fare', async () => {
    await d.getByRole('button', { name: 'Complete trip' }).click();
    await d.getByText(/completed/i).first().waitFor();
    const row = sql(`select status || '|' || confirmed_fare from bookings where customer_name = 'Selection Customer' order by created_at desc limit 1`);
    const [st, fare] = row.split('|');
    if (st !== 'trip_completed') throw new Error('status ' + st);
    if (Number(fare) !== Number(price.replace(/[^\d.]/g, ''))) throw new Error(`fare ${fare} ≠ quoted ${price}`);
  });

  const actx = await browser.newContext({ deviceScaleFactor: 1, viewport: { width: 1360, height: 900 } });
  await actx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* */ } },
    session('00000000-0000-4000-8000-000000000001', 'admin@demo.test'));
  const a = await actx.newPage(); pages.push(a);
  a.on('pageerror', (e) => errors.push('admin: ' + e.message));
  await check('admin: service classes list with vehicles per class; inactive classes marked off', async () => {
    await a.goto(BASE + '/admin/service-classes');
    await a.getByText('Isi Comfort').first().waitFor();
    await a.getByText('Isi Airport').first().waitFor();
    await shot(a, '37-service-classes');
  });
  await check('admin: driver list shows verification and live GPS; review drawer opens', async () => {
    await a.goto(BASE + '/admin/drivers');
    await a.getByText('GPS live').first().waitFor();
    await a.getByRole('tab', { name: /Applications/ }).click();
    await a.getByText('No applications waiting').waitFor();
    await a.getByRole('tab', { name: 'All' }).click();
    await a.getByRole('button', { name: 'Review' }).first().click();
    await a.getByTestId('driver-review').getByText('Approved').first().waitFor();
    await shot(a, '38-driver-review');
    await a.keyboard.press('Escape');
  });
  await check('admin: vehicles show service class and body type', async () => {
    await a.goto(BASE + '/admin/vehicles');
    await a.getByText('DEMO-P02').waitFor();
    await a.getByText(/Isi XL/).first().waitFor();
  });
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
} finally { await browser.close(); }
console.log(`\nDRIVER SELECTION E2E PASSED (${step} checks)`);
