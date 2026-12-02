# IsiDispatch: architecture and design

**Isiway Transport Solutions · IsiFleets · Central Booking & Dispatch System (MVP)**

This document covers spec §23 steps 1–8: specification review, architecture, database and security design, UI design for the three interfaces, the Replit plan and the development checklist.

---

## 1. Specification review: key decisions

| Topic | Decision | Why |
|---|---|---|
| Backend | **Supabase only** (Postgres, Auth, Realtime, Storage). Business logic lives in **SECURITY DEFINER Postgres functions** called via RPC, plus one Edge Function for account creation. No separate Node API server. | Cheapest to run. Rules are enforced next to the data, so nothing depends on the browser. Every write is atomic and audited in the same transaction. |
| Writes | Clients **cannot write** `bookings`, `payments`, `revenue_allocations`, `booking_status_history` or `vehicle_assignments` directly. They can only call functions. | All validation, fare checks and money arithmetic happen server-side (spec §15). |
| Double assignment | Two layers: (1) `assign_booking` locks the booking, driver and vehicle rows (`FOR UPDATE`) and checks eligibility; (2) **partial unique indexes** allow one live job per driver and per vehicle. | The indexes still protect the data if someone edits it directly in the SQL editor. |
| Duplicate bookings | The client generates a `client_request_id` (UUID) once per draft and resends the same ID on every retry. It is a unique column, so a retry returns the original booking. | PNG mobile networks drop connections mid-request. |
| Fares | `fare_rules` per location; `match_fare()` on the server. A rule with a null amount means "custom quote". **A dispatcher must confirm the fare before a driver can be assigned.** | Spec §9. Nothing is hardcoded. |
| Revenue split | `vehicles.management_fee_percent` defaults to `settings.default_management_fee_percent` (20). At trip completion the % and amounts are **snapshotted** into the insert-only `revenue_allocations` table. | Changing a rate later never rewrites history (§11). |
| Payments vs revenue | Separate tables and separate reports. Revenue comes from completed trip fares. Cash and direct payments come only from **verified** payment rows. | An unpaid trip is never counted as cash received (§11). |
| Electronic payments | Always `pending_verification` until a super admin verifies them. By default the verifier must be a different admin from the one who recorded it (`require_independent_verification`). | §10 and fraud control. |
| Driver cash | Driver-recorded cash is `driver_cash`. It counts as paid, but it is "outstanding cash" until staff mark it remitted. | Matches how cash is actually handled in the field. |
| Customer access | No customer accounts. Customers use an unguessable 32-character `tracking_token` link (`/track/:token`). The driver's phone number is never returned. | §5. |
| Driver login | Drivers sign in with their **phone number**, which maps to `<phone>@drivers.isifleets.app`. Admins create these accounts in the UI. | Many drivers have no email address. |
| Time | `timestamptz` in UTC. All reports and UI use `Pacific/Port_Moresby` (UTC+10, no daylight saving). | §14. |
| Locations | A location is just a data row with a `code`, its own reference sequence, zones, fares, opening hours and an active flag. | Adding Lae, Madang and so on needs no code change (§3). |

## 2. Application architecture

```
 Customer phone (PWA)        Dispatcher desktop            Driver Android (PWA)
        │                           │                             │
        └──────────────┬────────────┴──────────────┬──────────────┘
                       │  supabase-js (anon key + user JWT)
        ┌──────────────▼─────────────────────────────▼─────────────┐
        │ Supabase                                                  │
        │  PostgREST ── RLS-filtered reads ── RPC functions ──┐     │
        │  Realtime  ── postgres_changes (RLS applied) ───────┤     │
        │  Auth      ── email/phone+password, app_metadata.role     │
        │  Storage   ── private bucket payment-proofs               │
        │  Edge Fn   ── admin-users (service role, super admin only)│
        │  Postgres  ── tables · triggers (audit, immutability)     │
        └───────────────────────────────────────────────────────────┘
```

**Frontend** (`src/`): React 18 + TypeScript + Tailwind, Vite, `vite-plugin-pwa`.
- `pages/public/*` is the customer site. It is in the main bundle (~99 KB gzipped).
- `pages/admin/*` and `pages/driver/*` are lazy-loaded, so customers never download staff code.
- `lib/` holds the Supabase client, RPC wrappers, formatting (Kina, PNG time, phone normalisation) and CSV export.
- `hooks/useRealtime` refetches when there are changes (debounced), when the app returns to the foreground, and when the network comes back. This is more robust than patching state on flaky links.
- No state library and no data-fetching library. Each page uses a small `useQuery` hook.

**Future integrations (modular seams):**
- `payments.gateway_provider` and `gateway_reference` are reserved for BSP IPG and BSP Pay.
- Gateway callbacks become a new Edge Function that calls `record_payment` and `verify_payment` logic.
- `notifications` can feed WhatsApp Cloud API or SMS workers.
- `vehicle_owners.profile_id` and the `vehicle_owner` role are reserved for the owner portal.

## 3. Database schema

Migrations are in `supabase/migrations/`:

| # | File | Contents |
|---|---|---|
| 1 | `core_schema` | enums, all 18 spec tables + rate-limit log, constraints, indexes |
| 2 | `security_rls` | access helpers, auth trigger, audit trigger, immutability guards, RLS policies, column grants |
| 3 | `booking_dispatch_functions` | booking creation (public/staff/walk-in), fares, assignment, lifecycle, cancellation |
| 4 | `payments_fleet_reports` | payments, verification, refunds, remittance, fleet admin, views, reports, grants, realtime |
| 5 | `default_configuration` | default settings + POM / WWK locations |
| 6 | `storage` | private `payment-proofs` bucket + policies |
| 7 | `distance_pricing` | fuel prices, versioned pricing rules, fare quotes, `compute_fare`, quote/booking integration |
| 8 | `fuel_sync_schedule` | pg_cron job calling `fuel-price-sync` daily on the 1st–15th |
| 9 | `explicit_api_grants` | explicit table privileges (newer Supabase projects grant none by default) |
| 10 | `fuel_sync_tolerance` | automatic sync keeps precise prices within 1 toea |

Main tables and relationships:

```
locations ─┬─< service_zones
           ├─< fare_rules >── service_zones (pickup/destination)
           ├─< drivers ──< vehicle_assignments >── vehicles >── vehicle_owners
           ├─< user_locations >── profiles (= auth.users)
           └─< bookings >── customers
                  ├─< booking_status_history   (append-only, who/when/driver)
                  ├─< payments                 (never deleted, amounts immutable)
                  └─1 revenue_allocations      (insert-only snapshot)
vehicles ─< expenses (void-only)     notifications >── profiles     audit_logs (append-only)
```

- **Money:** `numeric(12,2)` everywhere. A check constraint enforces `management_fee_amount + owner_amount = gross_amount`.
- **References:** `IF-<CODE>-<6 digits>`, generated in `_next_reference()` by `UPDATE locations SET booking_seq = booking_seq + 1 … RETURNING`. The row lock serialises concurrent bookings, so references are unique per location with no gaps.
- **Booking lifecycle:** `pending → confirmed → assigned → accepted → driver_en_route → driver_arrived → passenger_picked_up → trip_completed`, with `cancelled` reachable from any open state. Status can only move forward. A decline or unassign returns the booking to `confirmed`. Payment status is computed separately from verified payments.

## 4. Security model

| Role | Can read | Can do (via functions) |
|---|---|---|
| anon (customer) | nothing directly | `get_booking_options`, `estimate_fare`, `create_public_booking` (honeypot, IP and phone rate limits, idempotency), `get_booking_by_token`, `cancel_booking_by_token` (pending/confirmed only) |
| driver | own driver row, assigned vehicle, own bookings, own payments | set availability; accept/decline; advance own trips; walk-in bookings (fare cap); record payments on own bookings. **Cannot** edit fares, payments or history, delete anything, assign vehicles, or see other drivers. |
| dispatcher | bookings, drivers, vehicles, fares and payments **in assigned locations**; all customers | create phone bookings; confirm fares; assign/unassign; cancel/reschedule; advance trips; record payments; mark cash remitted |
| super_admin | everything | all of the above, plus verify/reject payments, refunds, expenses, fares, locations, vehicles, owners, transfers, settings, staff accounts (Edge Function), revenue reports |

Enforcement layers:
- RLS on every table.
- `revoke` of direct writes on operational tables.
- Column-level grants: notifications allow only `read_at`; profiles cannot change role unless super admin, enforced by trigger.
- Triggers that block deletes and edits of financial history **even for the service role**.
- An audit trigger on 15 tables.
- Roles are assigned via `app_metadata`, which only the service role can set. Self sign-ups get no role. Disable sign-ups in Supabase Auth anyway.
- The service-role key is only used inside the Edge Function. The `VITE_*` variables hold public values only.

## 5. Customer booking interface (`/`, `/book`, `/book/confirmation`, `/track/:token`)

- One mobile-first page. The location is two large cards, then name and phone, then a pickup card (text, optional zone, landmark, location pin), then destination, a passenger stepper, and a Ride now / Schedule toggle.
- A live fare estimate appears once both zones are chosen. Otherwise it says "dispatch confirms".
- The draft autosaves to `localStorage`. An offline banner appears and the submit button waits for a connection. Retries reuse the same request ID. Booking options are cached for instant load.
- The confirmation page shows a large reference, an 8-step status tracker, fare, driver and vehicle, a **Share via WhatsApp** button, and a **Message IsiFleets** button that uses the official location WhatsApp number, not the driver's.
- The tracking page polls every 30 s only while visible (low data use) and stops once the trip is completed or cancelled.

## 6. Central dispatch dashboard (`/admin/*`)

- Desktop-first layout with a sidebar and a global **location filter** (All / POM / WWK / …) shared by every page.
- **Overview:** the 8 summary cards from the spec, a pending-verification alert and a queue preview.
- **Bookings:** table and Kanban views; filters for search (reference, phone, name), status, source and date range; CSV export.
- **Booking drawer:** context-aware actions (confirm fare/ETA, assign, unassign, advance status, reschedule, record payment, refund, cancel), a WhatsApp confirmation to the customer, the full history timeline and payment lines with proof.
- **Live Dispatch:** a queue sorted by due time (urgent bookings flagged), live trips, and a driver board where availability can be changed.
- **Assignment dialog:** lists only that location's drivers. Ineligible drivers (busy, offline, no vehicle, not enough seats) are shown but disabled.
- **Notifications:** a realtime bell, plus browser notifications when the tab is in the background.

## 7. Driver mobile interface (`/driver/*`)

- Bottom navigation (Home, Trips, Walk-in, Sales) with 48–56 px tap targets, aimed at small Android screens.
- **Home:** driver and vehicle details, three availability buttons, and the current job card with **one primary action per stage**: Accept/Decline → Start pickup → I have arrived → Passenger picked up → Complete trip → Record payment. New assignments trigger a beep and vibration.
- **Walk-in:** pickup, destination, fare and payment method; either "Start trip now" or "Trip already done" (cash).
- **Sales:** the driver's own totals (gross, cash, direct, awaiting verification, cash to hand in) and their payment list. Read-only.

## 8. Replit implementation plan

1. Import the GitHub repo into Replit (Node.js 20 module; `.replit` is included).
2. Create the Supabase project and apply the migrations (see README).
3. Add the Replit Secrets `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
4. `npm install`, then `npm run dev` for development (port 5173 is exposed).
5. Deploy as a **Static Deployment**: the build runs `npm run build`, serves `dist/`, and rewrites SPA routes to `index.html` (configured in `.replit`).
6. Deploy the Edge Function with the Supabase CLI: `supabase functions deploy admin-users`.

## 9. Development checklist

**Phase 1: core booking system** ✅
- [x] Multi-location schema (POM, WWK) with location-scoped staff
- [x] Customer booking portal (ride now / scheduled, landmarks, pin, fare estimate)
- [x] Secure booking references and tracking links
- [x] Staff and driver authentication, role-based access, RLS
- [x] Driver and vehicle registration, vehicle assignment, transfers
- [x] Manual dispatch with double-assignment protection (function + unique index)
- [x] Real-time updates (Realtime + refetch) and in-app notifications
- [x] Full status lifecycle with an audited history; decline returns the booking to the queue
- [x] Manual phone, WhatsApp, Facebook and corporate bookings with returning-customer lookup
- [x] Walk-in passenger bookings by drivers

**Phase 2: financial management** ✅ (MVP scope)
- [x] Fare configuration (zone-to-zone, airport, minimum, hourly/daily, custom quote)
- [x] Payment recording with proof upload; admin verification; refunds
- [x] Driver cash tracking and remittance
- [x] Automatic revenue allocation (snapshotted), configurable per vehicle
- [x] Expense recording (void-only); FleetCare reported as subscription revenue
- [x] Daily operations, driver, vehicle and location reports; CSV export

**Testing**
- [x] 74 database acceptance assertions (`npm run test:db`)
- [x] 10 unit tests (`npm test`)
- [x] 19-step browser E2E journey through the real UI against the real database (`e2e/`)

**Next (before go-live)**
- [ ] Create the production Supabase project, apply migrations, deploy the Edge Function
- [ ] Configure real zones, fares, contact numbers and opening hours; run `supabase/demo_cleanup.sql`
- [ ] Turn on Supabase daily backups / PITR; set `ALLOWED_ORIGIN` on the Edge Function
- [ ] Pilot with one dispatcher and two drivers per location

**Distance pricing (added Dec 2026)** ✅
- [x] Google Maps pin picker (GPS pickup, tap/drag/search destination), upfront quotes
- [x] Server-side Routes distances (depot → pickup → destination → depot), estimate fallback
- [x] Monthly ICCC fuel sync with admin review, manual entry, history
- [x] Versioned pricing rules, fare calculator, ICCC maximum fare cap
- [ ] Add Google API keys; set depot coordinates; confirm fare settings and regulatory position with ICCC

**Phases 3–4 (not in the MVP):** WhatsApp Business API, SMS, an AI booking assistant, Tok Pisin, GPS tracking, automatic allocation, payment gateways, the owner portal, corporate accounts, Zoho Books, loyalty programmes and IsiWallet.
