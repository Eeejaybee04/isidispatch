# IsiFleets release: driver selection, driver registration, cost-based pricing

Commits `316034f` (database) and `d6775d3` (app) on branch `ccr-a26e2888-xznbqy`.
Rollback point: tag `checkpoint-before-master-prompt` (`1f09fda`).

## What changed

### Customer app
- After pinning pickup and destination, customers see **real online drivers only**. Each card shows the photo, first name, verified badge, rating (or "New"), vehicle, service class, seats, pickup ETA and fare.
- Customers can sort the list (fastest pickup, lowest price, highest rating, class), filter by class, or press **Fastest**.
- If no driver is eligible, customers see an honest notice and can book a class for dispatch instead. No drivers are invented and no fake positions are shown. Nearby cars on the map are rounded to about 1 km.
- Requesting a driver reserves **only that driver** and starts a 30-second countdown (`driver_accept_seconds`).
  - On a decline or timeout the request closes and the customer chooses again. The system never switches to another driver automatically.
  - Once accepted, the customer gets a **4-digit pickup PIN** and sees the driver's live position while the driver is on the way.
- "Apply to drive" link → `/drive/apply`.

### Driver app
- **Online application** (`/drive/apply`) with profile photo, licence and optional ID, police clearance and permit. Files are stored in a private bucket, with a rate limit and spam trap.
- Statuses: Registration incomplete, Pending verification, Approved, Rejected, Suspended, Expired documents.
- **Go online** requires approval, an assigned vehicle and live GPS. A heartbeat runs every 20 s, and drivers with GPS older than 120 s are hidden from customers. Going offline deletes the stored position.
- Request banner with the seconds left, plus Accept and Decline.
- The trip can start only with the customer's PIN. After 5 wrong attempts the PIN is locked, and the driver can never read the PIN.

### Admin
- **Service Classes** page: Isi Comfort, Premium, XL, Airport, Hire, Corporate and Delivery. Each class has fuel use plus optional wear, driver time, base cost, minimum, owner margin and management fee. Classes can be switched on or off, never deleted.
- **Drivers**:
  - Applications / Approved / Rejected tabs.
  - A review drawer with documents (10-minute private links), approve or reject per document, and approve / reject / suspend with a reason.
  - A GPS freshness indicator.
- **Vehicles**: service class, fuel use and fuel type overrides, and photo upload. The old category is now labelled "Body type".
- **Pricing & Fuel**:
  - Choose between the cost-based and simple per-km methods, with all cost inputs.
  - **"Test these values first"** previews a draft in the calculator without touching live prices.
  - The calculator shows the internal money split: management fee, owner allocation, payment fees and owner surplus.
- The dispatcher's fare calculator uses service classes.

### Fare engine (`compute_fare_v2`)
- Total km = trip + pickup (after the free km, capped at the "max pickup charged" setting) + empty return. Fuel = km × L/100 km ÷ 100 × ICCC price, Wear = km × W, Labour = minutes × L.
- Cost = (fuel + wear + labour + base + commute share) × (1 + contingency).
- Fare = (cost + fixed payment fee) ÷ ((1 − management fee)(1 − owner margin) − payment fee %). The minimum fare and rounding up then apply, followed by the ICCC cap.
- Inputs are taken in this order: vehicle, then service class, then location rule. The fixture in the brief returns **K102 (fee K20.40, owner K81.60, surplus K12.74)**; this is tested.
- Quotes last 5 minutes and store every input, including the driver, vehicle, fuel price and rule version. There is no surge pricing.

## IMPORTANT: live prices did not change
The upgrade added the cost-based inputs (starting values: wear K0.45/km, driver time K0.30/min, base K5, owner margin 15 %, management fee 20 %, empty return 20 %, assumed pickup 3 km, max pickup 15 km, 30 km/h). The live method stays **per-km**, and the live prices were checked as identical: POM K28 and WWK K29 for 10 km.

To switch: Admin → Pricing & Fuel → **Cost-based** → adjust → **Test these values first** → **Publish new pricing**.

## Tests (all passing)
| Suite | Result |
|---|---|
| Database (`npm run test:db`) | 198 checks, ALL PASSED |
| Unit (`npm test`) | 47 passed |
| Browser: journey (`e2e/journey.mjs`) | 20/20 |
| Browser: pricing & map (`e2e/pricing.mjs`) | 13/13 |
| Browser: driver selection (`e2e/selection.mjs`) | 13/13 (driver online → customer picks → decline → choose again → accept → wrong/right PIN → complete; admin pages) |
| Live smoke test | fare-quote returns a Google route, class quotes and `drivers: []` / `none_available` |

Not covered by an automated test: the `driver-apply` upload function end to end (its database function is tested), and real phone GPS on a device.

Bugs found and fixed during testing:
- Staff could not load the driver list.
- Per-km quotes failed when no pickup distance was given.
- Drivers could read the pickup PIN.
- First names included "[DEMO]".

## Environment variables
- Frontend (Replit Secrets): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_GOOGLE_MAPS_API_KEY`.
- Edge function secrets (Supabase): `GOOGLE_MAPS_SERVER_KEY`, `ALLOWED_ORIGIN`, `CRON_SECRET`.
- The service-role key is used only inside Edge Functions and never in `VITE_` variables.

## Security review (summary)
- Exact driver positions never leave the server. The search is service-role only, nearby cars are rounded, and a live position is shown only to that booking's customer between acceptance and pickup.
- Pickup PINs live in a table with no client access. PIN checks happen in a SECURITY DEFINER function with a lockout.
- Driver documents sit in a private bucket and are readable only by staff with access to that location.
- Approving, rejecting and suspending drivers, plus all pricing changes, are super-admin only and checked in the database. Pricing versions are immutable.
- Reservations lock the driver row and re-check eligibility. Unique indexes prevent double-booking a driver or vehicle.

## Deployment (done)
1. Migrations 15, 16 and 17 were applied through the Management API and recorded in `supabase_migrations.schema_migrations`. The affected tables were backed up first.
2. The `fare-quote` and `driver-apply` functions were deployed.
3. The app was pushed to GitHub, synced to Replit and published.

## Rollback
- App: redeploy tag `checkpoint-before-master-prompt` on Replit.
- Prices: publish a new per-km version in Pricing & Fuel. Old versions are kept and never edited.
- Database: the new columns and tables are additive and the old app ignores them. To stop customer driver selection without a code change, set every service class's vehicles to off, or have drivers stay offline.

## Blockers
- Card, bank and QR payment gateways need merchant accounts and API credentials (Visa/BSP/Kina). Until then, payments are recorded and verified by staff, and nothing is marked paid automatically.
- Zoho Books sync needs the organisation and its account mapping.
- Ratings collection, driver earnings ledger, airport/waiting charges, full-day hire and scheduled-ride driver selection are not built yet.

## Decisions needed from IsiFleets
1. When to switch each location to cost-based pricing, and the calibrated values (wear, driver time, base cost, margins).
2. The management fee per location or vehicle (default 20 %).
3. GST registration and `tax_pct`.
4. Whether to require payment before dispatch (`require_payment_before_dispatch`, currently off). Whether cash stays allowed.
5. Edai Town: run it as the Port Moresby depot plus a service zone (recommended) or as its own branch.
6. Full-day hire at K900 (needs an approval flow).
7. Money is stored as exact decimals (numeric 12,2) rather than integer toea. These are equally exact; changing would mean rewriting all financial tables.
8. Replace the [DEMO] drivers and vehicles with real ones, set the depot location, and enter Wewak fuel prices.
