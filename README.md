# IsiDispatch

**IsiDispatch** is the central booking and dispatch system for **IsiFleets** (Isiway Transport Solutions, Papua New Guinea). It launches with Port Moresby and Wewak, and more locations can be added without code changes.

> **Platform note:** this codebase is becoming **Zotkat Mobility** (by Zotkat Technologies), a multi-tenant white-label platform; its dispatch module is **Zotkat Dispatch**. IsiFleets is the first operator (tenant) and keeps its own customer-facing branding. See [`docs/PLAN-multi-tenant-platform.md`](docs/PLAN-multi-tenant-platform.md) and [`docs/PHASE1-REPORT-zotkat-tenancy.md`](docs/PHASE1-REPORT-zotkat-tenancy.md).

*One platform. Multiple locations. Multiple vehicle owners. One central booking centre.*

| Customer booking (mobile) | Dispatch overview | Driver app (mobile) |
|---|---|---|
| <img src="docs/screenshots/02-booking-form-mobile.png" width="220"> | <img src="docs/screenshots/04-admin-overview.png" width="420"> | <img src="docs/screenshots/07-driver-incoming.png" width="220"> |

- **Customers** book without an account, get a reference like `IF-WWK-000001` and follow their trip on a secure tracking link.
- **Dispatchers** confirm fares, assign eligible drivers in real time, take phone and WhatsApp bookings, and record and verify payments.
- **Drivers** accept trips, move them through each status, register walk-in passengers and see their own sales.
- **Administrators** manage locations, fares, vehicles, owners and staff, verify electronic payments, and run revenue reports split 20/80 by default (configurable per vehicle).

Architecture, schema, security model, UI design and the development checklist are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## Distance-based pricing (Uber-style)

Customers drop a **pickup pin** (or use their phone's GPS) and a **destination pin** on Google Maps and see an upfront fare:

```
fare = flag-fall + trip km × (fuel cost/km + running cost/km)
     + driver travel from the depot (beyond the free km) + return to depot for out-of-town trips
     + unforeseen-costs % + IsiFleets margin %   → minimum fare → rounded up
     → capped at the ICCC maximum taxi fare (on by default)
fuel cost/km = this month's ICCC fuel price × vehicle L/100 km
```

- **Fuel prices** come from ICCC's monthly notice on iccc.gov.pg. The `fuel-price-sync` function runs daily on the 1st–15th (pg_cron). It records the exact Port Moresby price and applies ICCC's "all other centres" average change to other locations. Unusual changes (over 25 %) wait for admin approval in **Admin → Pricing & Fuel**, where prices can also be entered manually from the ICCC PDF.
- **Road distances** come from the Google Routes API via the `fare-quote` function, which uses a server key. Customers can't fake distances. Without a server key, distances are estimated (straight line × road factor) and the fare stays an estimate for dispatch to confirm.
- **PNG taxi fares are regulated by the ICCC.** The cap (default K5.00 + K6.70/km, the Oct–Dec 2026 interim fare) keeps every quote at or below the approved maximum. Update it when ICCC gazettes new fares.

### Google Maps setup
1. In Google Cloud Console, create a project, enable billing, and enable **Maps JavaScript API**, **Geocoding API** and **Routes API**.
2. **Browser key:** restrict it to *Websites* → `https://angelic-unwritten-deal.replit.app/*` (and your custom domain), and to the Maps JavaScript and Geocoding APIs. Add it in Replit as `VITE_GOOGLE_MAPS_API_KEY`, then republish.
3. **Server key:** restrict it to the Routes API. Add it in Supabase → Edge Functions → Secrets as `GOOGLE_MAPS_SERVER_KEY`.
4. In **Admin → Pricing & Fuel**, set the depot (e.g. Edai Town) and review all fare settings.

## Stack

React 18 · TypeScript · Tailwind CSS · Vite · PWA · Supabase (PostgreSQL, Auth, Realtime, Storage, Edge Functions) · Replit · GitHub

## Repository layout

```
src/                     React app (public site, /admin dashboard, /driver portal)
supabase/migrations/     SQL migrations (schema, RLS, functions, reports, config, storage)
supabase/seed.sql        DEMONSTRATION data only ([DEMO] records)
supabase/demo_cleanup.sql  deactivates the demo data once real data exists
supabase/functions/admin-users/   Edge Function to create staff/driver logins
supabase/tests/          database acceptance tests (plain PostgreSQL)
e2e/                     browser end-to-end journey (test-only REST stand-in)
docs/                    architecture & design, screenshots
```

## Environment variables

| Variable | Where | Notes |
|---|---|---|
| `VITE_SUPABASE_URL` | Replit Secrets / `.env` | Supabase → Project Settings → API → Project URL |
| `VITE_SUPABASE_ANON_KEY` | Replit Secrets / `.env` | The **anon public** key. Safe in the browser because RLS protects the data. |
| `VITE_PUBLIC_SITE_URL` | optional | Public URL used in WhatsApp share links (defaults to the current origin) |
| `ALLOWED_ORIGIN` | Supabase Edge Function secret | Your site URL (CORS for the Edge Functions) |
| `VITE_GOOGLE_MAPS_API_KEY` | Replit Secrets / `.env` | Google Maps **browser** key, restricted to your domain (optional) |
| `GOOGLE_MAPS_SERVER_KEY` | Supabase Edge Function secret | Google **Routes API** key for `fare-quote` (optional) |
| `CRON_SECRET` | Supabase Edge Function secret | Shared secret for the scheduled `fuel-price-sync` (also stored in Vault as `fuel_sync_secret`) |

> ⚠️ Never put the **service_role** key in any `VITE_*` variable or in the repo. Only the Edge Function uses it, and Supabase provides it to the function automatically.

## Setup

### 1. Supabase project
1. Create a project at supabase.com. Region: **Sydney (ap-southeast-2)** is closest to PNG.
2. Apply the migrations, either way:
   - **CLI:** `npx supabase link --project-ref <ref>`, then `npx supabase db push`
   - **Dashboard:** run each file in `supabase/migrations/` in order in the SQL Editor
3. (Optional, for testing) run `supabase/seed.sql` to load the `[DEMO]` zones, fares, vehicles and drivers.
4. **Auth → Providers → Email:** turn **off** "Allow new users to sign up" and "Confirm email". Admins create every account.
5. Deploy the Edge Function: `npx supabase functions deploy admin-users`, then `npx supabase secrets set ALLOWED_ORIGIN=https://your-site`.
6. **Create the first super administrator:** in Auth → Users, use *Add user* (email and password), then run this in the SQL Editor:
   ```sql
   update public.profiles set role = 'super_admin', is_active = true, full_name = 'Your Name'
   where id = (select id from auth.users where email = 'you@example.com');
   ```
   After that, add all other staff and drivers in the app: **Settings → Staff accounts** and **Drivers → Create login**.
7. **Database → Backups:** confirm daily backups are on. Point-in-time recovery is recommended for financial data.

### 2. Run locally / on Replit
```bash
cp .env.example .env      # fill in URL + anon key (on Replit: use Secrets)
npm install
npm run dev               # http://localhost:5173
```

### 3. Configure the business (Admin)
1. **Locations:** contact phone and official WhatsApp number, operating hours, service zones
2. **Fare Management:** real fares per location. Demo fares are illustrative only.
3. **Vehicle Owners → Vehicles** (set the management fee % if it differs from the 20% default) **→ Drivers** (assign a vehicle and create a login)
4. **Settings:** company phone and WhatsApp, rate limits, walk-in fare cap
5. Run `supabase/demo_cleanup.sql` to deactivate the demo records.

Drivers sign in at `/login` with their **phone number** and the temporary password you give them.

## Deployment (Replit)

`.replit` is set up for a **Static Deployment**:
- **Build:** `npm ci && npm run build`
- **Public directory:** `dist`
- **Rewrite:** every route serves `index.html`

Add the two `VITE_*` secrets **before** building, because Vite embeds them at build time. Click **Deploy → Static**, then optionally attach a custom domain such as `book.isifleets.com.pg`. The PWA installs from the browser menu ("Add to Home screen"), with no app store needed.

## Testing

```bash
npm test             # unit tests incl. the ICCC notice reader against 16 real notices
npm run typecheck
npm run test:db      # 109 database assertions (acceptance + pricing); needs local PostgreSQL
```

The database suite runs the real migrations on plain PostgreSQL with a small Supabase stub. It exercises the spec's acceptance criteria as the anon, dispatcher, driver and admin roles: both locations booking, location scoping, eligible-only assignment, double-assignment prevention, decline back to the queue, the full trip lifecycle, unverified electronic payments, the 20/80 split and its history, walk-ins, reports, audit logs, and that drivers cannot edit or delete records.

**Browser end-to-end** (19 checks through the real UI):
```bash
npm run e2e:db                                                         # build isidispatch_e2e
DATABASE_URL=postgresql:///isidispatch_e2e npm run e2e:api &           # test-only REST stand-in
VITE_SUPABASE_URL=http://127.0.0.1:3999 VITE_SUPABASE_ANON_KEY=<unsigned anon JWT> npm run dev &
npm run e2e                                                            # screenshots in e2e/screenshots
```
`e2e/mock-postgrest.mjs` is a **test-only** stand-in for the Supabase REST API. It trusts unsigned tokens, so never deploy it.

## Security summary

- Row Level Security on every table. Dispatchers see only their assigned locations; drivers see only their own trips and payments.
- Every booking, dispatch and payment change goes through server-side functions that validate fares, transitions and permissions.
- Financial history is protected by database triggers: payments, revenue allocations, status history and audit logs cannot be deleted or rewritten, and completed trips cannot be modified.
- Public endpoints: honeypot field, per-IP and per-phone rate limits, idempotency keys, 192-bit tracking tokens.
- Electronic payments stay *Awaiting Verification* until a (different) administrator verifies them.

---
IsiFleets — *Your Ride. Made Easy.*
