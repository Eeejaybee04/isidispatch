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
  class Map { constructor(el, opts) { listeners(this); this.el = el; this.center = opts.center; window.__fakeMap = this;
      el.style.background = 'repeating-linear-gradient(45deg,#e5efe9,#e5efe9 12px,#f5f7f6 12px,#f5f7f6 24px)'; }
    setCenter(c) { this.center = c; } panTo(c) { this.center = c; } fitBounds() {} setZoom() {} }
  class Marker { constructor(o) { listeners(this); this.pos = o.position; this.title = o.title; this.map = o.map;
      if (o.map && o.title) { this.dot = document.createElement('div'); this.dot.textContent = o.title === 'Pickup' ? '🟢 A' : o.title === 'Destination' ? '🔴 B' : '⬛';
        this.dot.style.cssText = 'position:absolute;font:600 13px sans-serif;background:#fff;border-radius:8px;padding:2px 6px;box-shadow:0 1px 3px #0003';
        this.dot.style.left = o.title === 'Pickup' ? '30%' : '62%'; this.dot.style.top = o.title === 'Pickup' ? '55%' : '30%'; o.map.el.appendChild(this.dot); } }
    setMap(m) { if (!m && this.dot) this.dot.remove(); } setPosition(p) { this.pos = p; } }
  class LatLngBounds { extend() {} }
  class Polyline { constructor(o) { this.o = o; (window.__lines ||= []).push(this); } setMap(m) { if (!m) this.removed = true; } }
  class Geocoder { async geocode(req) {
      if (req.location) return { results: [{ types: ['route'], formatted_address: `Pinned street ${req.location.lat.toFixed(3)}, Port Moresby, Papua New Guinea` }] };
      return { results: [{ formatted_address: `${req.address}, Port Moresby, Papua New Guinea`, geometry: { location: new LatLng(-9.47, 147.20) } }] }; } }
  window.google = { maps: { Map, Marker, LatLngBounds, Geocoder, LatLng, Polyline, SymbolPath: { CIRCLE: 0 } } };
  window.__fakeMapClick = (lat, lng) => window.__fakeMap._l.click.forEach((f) => f({ latLng: new LatLng(lat, lng) }));
};

let step = 0;
async function check(name, fn) { step++; try { await fn(); console.log(`ok ${step} - ${name}`); } catch (e) { console.log(`FAIL ${step} - ${name}\n${e.message}`); throw e; } }
const shot = (p, n) => p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });
const errors = [];
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ ...devices['Pixel 5'], geolocation: { latitude: -9.4438, longitude: 147.1803 }, permissions: ['geolocation'] });
  await ctx.addInitScript(FAKE_GOOGLE);
  const c = await ctx.newPage();
  c.on('pageerror', (e) => errors.push(e.message));
  let total;
  await check('Port Moresby booking shows the map', async () => {
    await c.goto(BASE + '/book?location=POM');
    await c.getByTestId('map').waitFor();
    await c.getByText('Set your pickup and destination on the map').waitFor();
  });
  await check('pickup pins itself from the phone GPS (no tap needed)', async () => {
    await c.waitForFunction(() => document.querySelector('input[value^="Pinned street -9.444"]'));
  });
  await check('tapping “Where to?” opens a full-screen map to pin the destination', async () => {
    await c.getByRole('button', { name: /Where to\? Pick on map/ }).click();
    const dlg = c.getByRole('dialog', { name: 'Choose your destination on the map' });
    await dlg.waitFor();
    if (!(await dlg.getByRole('button', { name: 'Confirm destination' }).isDisabled())) throw new Error('confirm enabled before pin');
    await c.evaluate(() => window.__fakeMapClick(-9.4700, 147.2000));
    await dlg.getByText(/Pinned street -9\.470/).waitFor();
    await shot(c, '19-fullscreen-destination');
    await dlg.getByRole('button', { name: 'Confirm destination' }).click();
    await dlg.waitFor({ state: 'detached' });
    await c.waitForFunction(() => document.querySelector('input[value^="Pinned street -9.470"]'));
  });
  await check('instant upfront fare with a breakdown, and the road route drawn on the map', async () => {
    await c.getByTestId('quote-total').waitFor();
    total = await c.getByTestId('quote-total').textContent();
    if (!/^K\d+\.00$/.test(total)) throw new Error('unexpected total ' + total);
    await c.getByRole('button', { name: /How is this calculated/ }).click();
    await c.getByText('Trip distance').waitFor();
    await c.getByText(/ICCC petrol price K6\.20/).waitFor();
    await c.waitForFunction(() => (window.__lines || []).some((l) => !l.removed && l.o.path.length > 2 && l.o.strokeOpacity > 0));
    await shot(c, '20-map-booking-mobile');
  });
  await check('search a destination by name re-prices the trip', async () => {
    await c.getByLabel('Search destination').fill('Vision City');
    await c.getByRole('button', { name: 'Search', exact: true }).click();
    await c.getByRole('textbox', { name: 'Destination', exact: true }).and(c.locator('[value^="Vision City"]')).waitFor();
    await c.getByTestId('quote-total').waitFor();
  });
  await check('booking with the quote is confirmed at the upfront fare', async () => {
    total = await c.getByTestId('quote-total').textContent();
    await c.getByLabel('Your name').fill('Map Customer');
    await c.getByLabel('Mobile number').fill('7333 1111');
    await c.getByRole('button', { name: 'Book my ride' }).click();
    await c.getByText('Booking received').waitFor();
    await c.getByText('Confirmed', { exact: true }).first().waitFor();
    await c.getByText('Confirmed fare').waitFor();
    await c.getByText(total).first().waitFor();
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
    await a.getByTestId('quote-total').filter({ hasText: 'K29.00' }).waitFor();
    await shot(a, '22-pricing-admin');
  });
  await check('admin publishes new pricing and the calculator uses it', async () => {
    await a.getByLabel('Flag-fall (K)', { exact: true }).fill('6');
    await a.getByRole('button', { name: 'Publish new pricing' }).click();
    await a.getByText(/New pricing published/).waitFor();
    await a.getByRole('button', { name: 'Calculate', exact: true }).click();
    await a.getByTestId('quote-total').filter({ hasText: 'K31.00' }).waitFor();
  });
  await check('booking drawer shows the fare basis', async () => {
    await a.goto(BASE + '/admin/bookings');
    await a.getByRole('cell', { name: /IF-POM-/ }).first().click();
    await a.getByText('Fare basis').waitFor();
    await a.getByText(/Map distance .* km · petrol K6\.20\/L/).waitFor();
  });
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
} finally { await browser.close(); }
console.log(`\nPRICING E2E PASSED (${step} checks)`);
