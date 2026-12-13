// E2E: Uber-style map booking with instant distance pricing, and the admin
// Pricing & Fuel page. Google Maps is replaced by a small fake (no API key or
// network needed) that implements just the parts the app uses.
//   Same setup as journey.mjs (setup-db, mock-postgrest, vite), then:
//   node e2e/pricing.mjs [screenshotDir]
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const BASE = process.env.APP_URL || 'http://127.0.0.1:5173';
const OUT = process.argv[2] || 'e2e/screenshots';
fs.mkdirSync(OUT, { recursive: true });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const session = (id, email) => JSON.stringify({
  access_token: `${b64({ alg: 'none' })}.${b64({ sub: id, role: 'authenticated', email, exp: 4102444800 })}.x`,
  refresh_token: 'e2e', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800,
  user: { id, aud: 'authenticated', role: 'authenticated', email, app_metadata: {}, user_metadata: {} },
});

// Minimal fake of the Google Maps JS API used by MapPicker.
const FAKE_GOOGLE = () => {
  const listeners = (o) => { o._l = {}; o.addListener = (ev, fn) => { (o._l[ev] ||= []).push(fn); return { remove() {} }; }; };
  class LatLng { constructor(lat, lng) { this._lat = lat; this._lng = lng; } lat() { return this._lat; } lng() { return this._lng; } }
  class Map { constructor(el, o) { listeners(this); this.el = el; this.c = o.center; this.type = o.mapTypeId; window.__fakeMap = this;
      el.style.background = 'repeating-linear-gradient(45deg,#3a4a3f,#3a4a3f 12px,#4b5d50 12px,#4b5d50 24px)'; setTimeout(() => this._idle(), 0); }
    _idle() { (this._l.idle || []).forEach((f) => f()); }
    getCenter() { return new LatLng(this.c.lat, this.c.lng); }
    setCenter(c) { this.c = c; setTimeout(() => this._idle(), 0); } panTo(c) { this.c = c; setTimeout(() => this._idle(), 0); }
    setZoom() {} fitBounds() { setTimeout(() => this._idle(), 0); } setMapTypeId(t) { this.type = t; } }
  class Marker { constructor(o) { this.o = o; (window.__markers ||= []).push(this); } setMap(m) { if (!m) this.removed = true; } setPosition() {} addListener() {} }
  class Polyline { constructor(o) { this.o = o; (window.__lines ||= []).push(this); } setMap(m) { if (!m) this.removed = true; } }
  class LatLngBounds { extend() {} }
  class Geocoder { async geocode(req) {
      if (req.location) return { results: [{ types: ['route'], formatted_address: `Pinned street ${req.location.lat.toFixed(3)}, Port Moresby, Papua New Guinea` }] };
      return { results: [{ formatted_address: `${req.address}, Port Moresby, Papua New Guinea`, geometry: { location: new LatLng(-9.47, 147.20) } }] }; } }
  window.google = { maps: { Map, Marker, LatLngBounds, Geocoder, LatLng, Polyline, SymbolPath: { CIRCLE: 0 } } };
  window.__fakePan = (lat, lng) => window.__fakeMap.panTo({ lat, lng });
};

let step = 0;
let currentPage = null;
async function check(name, fn) {
  step++;
  try { await fn(); console.log(`ok ${step} - ${name}`); }
  catch (e) {
    const alerts = currentPage ? await currentPage.locator('[role=alert]').allTextContents().catch(() => []) : [];
    console.log(`FAIL ${step} - ${name}\n${e.message}${alerts.length ? `\nOn-screen errors: ${alerts.join(' | ')}` : ''}`);
    throw e;
  }
}
const shot = (p, n) => p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });
const errors = [];
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4438, longitude: 147.1803 }, permissions: ['geolocation'] });
  await ctx.addInitScript(FAKE_GOOGLE);
  const c = await ctx.newPage(); currentPage = c;
  c.on('pageerror', (e) => errors.push(e.message));
  let vanPrice;
  await check('homepage: current location → See prices opens the satellite map at the drop-off step', async () => {
    await c.goto(BASE + '/');
    await c.getByRole('button', { name: /Use my current location/ }).click();
    await c.getByText('Current location', { exact: true }).waitFor();
    await shot(c, '17-homepage-mobile');
    await c.getByRole('button', { name: /See prices/ }).click();
    await c.getByText('Where to?', { exact: true }).waitFor();                      // destination step, pickup already set
    await c.getByTestId('destination-label').waitFor();
    await c.getByRole('button', { name: 'Back' }).click();                           // back to pickup shows the GPS address
    await c.getByTestId('pickup-label').filter({ hasText: 'Pinned street -9.444' }).waitFor();
  });
  await check('booking opens a full-screen satellite map at the phone’s location', async () => {
    await c.goto(BASE + '/book');
    await c.getByTestId('map').waitFor();
    await c.getByTestId('center-pin').waitFor();
    if ((await c.evaluate(() => window.__fakeMap.type)) !== 'hybrid') throw new Error('not satellite');
    await c.getByTestId('pickup-label').filter({ hasText: 'Pinned street -9.444' }).waitFor();   // GPS position, no tap
  });
  await check('map / satellite toggle', async () => {
    await c.getByRole('button', { name: 'Switch to map view' }).click();
    if ((await c.evaluate(() => window.__fakeMap.type)) !== 'roadmap') throw new Error('toggle failed');
    await c.getByRole('button', { name: 'Switch to satellite view' }).click();
  });
  await check('moving the map under the centre pin changes the pickup', async () => {
    await c.evaluate(() => window.__fakePan(-9.4450, 147.1810));
    await c.getByTestId('pickup-label').filter({ hasText: 'Pinned street -9.445' }).waitFor();
    await c.getByLabel('Landmark').fill('Blue gate');
    await shot(c, '18-pickup-satellite');
  });
  await check('“Where to?” → search or move the map to pin the destination, then confirm', async () => {
    await c.getByRole('button', { name: 'Where to?' }).click();
    await c.getByLabel('Search destination').fill('Vision City');
    await c.getByRole('button', { name: 'Search', exact: true }).click();
    await c.getByTestId('destination-label').filter({ hasText: 'Pinned street -9.470' }).waitFor();
    await c.evaluate(() => window.__fakePan(-9.4800, 147.2100));
    await c.getByTestId('destination-label').filter({ hasText: 'Pinned street -9.480' }).waitFor();
    await shot(c, '19-destination-pin');
    await c.getByRole('button', { name: 'Confirm destination' }).click();
  });
  await check('choose a ride: route drawn and a price for each vehicle type', async () => {
    await c.getByTestId('price-sedan').waitFor();
    await c.getByTestId('price-van').waitFor();
    const sedan = Number((await c.getByTestId('price-sedan').textContent()).replace(/[^\d.]/g, ''));
    vanPrice = await c.getByTestId('price-van').textContent();
    if (!(Number(vanPrice.replace(/[^\d.]/g, '')) > sedan)) throw new Error(`van (${vanPrice}) should cost more than sedan (${sedan}) — more fuel`);
    await c.waitForFunction(() => (window.__lines || []).some((l) => !l.removed && l.o.path.length > 2));
    await c.getByRole('radio', { name: /Van/ }).click();
    await c.getByRole('button', { name: 'How is this price calculated?' }).click();
    await c.getByText(/ICCC diesel price/).waitFor();
    await shot(c, '20-choose-ride');
  });
  await check('confirm request books the van at its upfront fare; Visa first in payment order; Kina QR instructions shown', async () => {
    const methods = await c.getByRole('radiogroup', { name: 'Payment method' }).getByRole('radio').allTextContents();
    if (methods.join('|') !== 'Visa / Mastercard|Mobile / internet banking|Kina Bank QR|BSP payment link|Cash') throw new Error('payment order: ' + methods.join('|'));
    await c.getByRole('radio', { name: 'Kina Bank QR' }).click();
    await c.getByLabel('Your name').fill('Map Customer');
    await c.getByLabel('Mobile number').fill('7333 1111');
    await c.getByRole('button', { name: /Confirm request/ }).click();
    await c.getByText('Booking received').waitFor();
    await c.getByText('Confirmed fare').waitFor();
    await c.getByText(vanPrice).first().waitFor();
    await c.getByTestId('payment-instructions').getByText('Paying by Kina Bank QR').waitFor();
    await shot(c, '21-map-confirmation-mobile');
  });

  const actx = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1360, height: 900 } });
  await actx.addInitScript((s) => { try { localStorage.setItem('sb-127-auth-token', s); } catch { /* */ } },
    session('00000000-0000-4000-8000-000000000001', 'admin@demo.test'));
  const a = await actx.newPage();
  a.on('pageerror', (e) => errors.push(e.message));
  await check('admin Pricing & Fuel shows ICCC fuel prices', async () => {
    await a.goto(BASE + '/admin/pricing');
    await a.getByText('K6.20/L').first().waitFor();
    await a.getByText('K6.69/L').first().waitFor();
    await a.getByRole('link', { name: /ICCC notice/ }).first().waitFor();
  });
  await check('fare calculator: 10 km sedan = K29', async () => {
    await a.getByRole('button', { name: 'Calculate', exact: true }).click();
    await a.getByTestId('quote-total').filter({ hasText: 'PGK 29.00' }).waitFor();
    await shot(a, '22-pricing-admin');
  });
  await check('admin publishes new pricing and the calculator uses it', async () => {
    await a.getByLabel('Flag-fall (K)', { exact: true }).fill('6');
    await a.getByRole('button', { name: 'Publish new pricing' }).click();
    await a.getByText(/New pricing published/).waitFor();
    await a.getByRole('button', { name: 'Calculate', exact: true }).click();
    await a.getByTestId('quote-total').filter({ hasText: 'PGK 31.00' }).waitFor();
  });
  await check('booking drawer shows the fare basis', async () => {
    await a.goto(BASE + '/admin/bookings');
    await a.getByRole('cell', { name: /IF-POM-/ }).first().click();
    await a.getByText('Fare basis').waitFor();
    await a.getByText(/Map distance .* km · diesel K6\.69\/L/).waitFor();
  });
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
} finally { await browser.close(); }
console.log(`\nPRICING E2E PASSED (${step} checks)`);
