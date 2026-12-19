# Zotkat Mobility — Phase 2 production deployment checklist

**Status:** provisionally accepted by the owner (19 Dec 2026). Before migration, the owner's **final approval** is
required. Nothing below has been run on production.

- **Target:** production project `isidispatch` (`vklwvqixldlqhlpzeuqm`), currently at migration 21 (Phase 1).
- **Proposed window:** Saturday 19 December 2026, **22:00–22:30 PNG time** (12:00–12:30 UTC).
- The final readiness report is in [`PHASE2-READINESS-REPORT.md`](PHASE2-READINESS-REPORT.md).

## A. Pre-conditions (verified 19 Dec 2026)

| # | Check | Result |
|---|---|---|
| A1 | Supabase Pro; daily backups available | ✅ 7 completed physical backups, latest 18 Dec 19:10 UTC |
| A2 | Compute size | ✅ Micro (Pro default): 60 connections, 15 in use, database 19 MB |
| A3 | Database and services healthy | ✅ All services healthy; no long queries, invalid indexes or idle slots |
| A4 | Phase 1 intact | ✅ 1 operator (IsiFleets); 0 records without an operator; all roles have memberships; 25 guards |
| A5 | Production schema equals the repository at migration 21 | ✅ 254 functions, policies and triggers identical; migration history identical |
| A6 | Database tests on PostgreSQL 16 and **17.12** (production's version) | ✅ 462/462 on each |
| A7 | Browser regression tests | ✅ journey 20, pricing 13, driver selection 17, payments 13 |
| A8 | Full rehearsal from a production export on PostgreSQL 17.12 | ✅ Phase 2 applied; data and settings unchanged; rollback exact; re-apply identical |
| A9 | Rollback regenerated from production's real grants | ✅ `supabase/rollback/20261220000022_25_phase2_down.sql` |
| A10 | Write freeze rehearsed | ✅ API writes blocked and reads allowed; migrations and rollback run under the freeze; nothing left behind; resulting schema identical |
| A11 | Backup tools tested on production (read-only) | ✅ Database and storage exports verified and restore-tested; Windows verifier tested |
| A12 | No paid service enabled; spend cap untouched; no PITR | ✅ |

## B. Owner actions before the window

| # | Action | Status |
|---|---|---|
| B1 | Provisional acceptance of this checklist | ✅ Done |
| B2 | Backup method | ✅ Method B chosen |
| B3 | Generate a key pair on Windows. Send **only** the public key (`age1…`). | ⏳ Waiting |
| B4 | Download the encrypted backup, verify it with `verify-backup.ps1`, and send back the **confirmation codes** | ⏳ Waiting on B3 |
| B5 | **Final approval** to run section C in the window | ⏳ Waiting on B4 |
| B6 | Optional: tell IsiFleets staff that the system will be briefly read-only at 22:00 and that they will sign in again | Owner |

## C. Window steps (only after B5)

All database steps run through the Supabase Management API as `postgres`. Times are PNG time and approximate.

| Time | # | Step | Gate (stop if it fails) |
|---|---|---|---|
| 21:45 | C1 | **Pre-flight** (`scripts/phase2/window/01_preflight.sql`, read-only): open API transactions, trips in progress, open payment intents, writes in the last 15 minutes, drivers online | Stop if a trip is in progress or a payment is open, until it finishes. Check again at 22:00. |
| 22:00 | C2 | **Write freeze on** (`02_freeze_on.sql`). Every write through the API (website, driver app, admin, edge functions) is refused with "The booking system is being updated. Please try again in a few minutes." Reads keep working. The two every-minute cron jobs are paused. | Expect 35 tables frozen and 4 jobs paused |
| 22:01 | C3 | **In-database snapshot** of every table (`03_snapshot.sql` → schema `backup_phase2_20261219`, closed to the API) | Every table's row count equals the live table |
| 22:02 | C4 | **Freeze-time export**: database and storage, encrypted to the owner's public key. This is the exact state at migration time, sent to the owner as a second copy. | Verified with `verify_backup.py` |
| 22:06 | C5 | **Drift check**: `rehearse.py` on the freeze-time export | Must pass; the generated rollback must equal the committed one |
| 22:08 | C6 | **Apply migrations 22, 23, 24, 25**, one transaction each, recorded in the migration history | Each must commit. On error: the transaction undoes itself, then the rollback runs (section D). |
| 22:10 | C7 | **Deploy the 4 changed edge functions**: `admin-users`, `fare-quote`, `driver-apply`, `payments` | All `ACTIVE` with new versions |
| 22:12 | C8 | **Database checks while still frozen** (see E1) | All pass, otherwise roll back |
| 22:15 | C9 | **Write freeze off** (`05_freeze_off.sql`); cron jobs resume | 0 freeze triggers left, 4 jobs active |
| 22:16 | C10 | **Publish the web app** (Replit) from the branch | The new version is served |
| 22:18 | C11 | **Production checks** (see E2) | All pass, otherwise roll back |
| 22:30 | C12 | Report to the owner. Watch errors and the audit log for 24 hours. | — |

**Later, separately approved:** the platform-owner login. No privileged platform access is given to any existing
IsiFleets account without the owner's explicit approval.

## D. Transaction protection and rollback

**No business record can be lost during the window:**
- **During the change (C2–C9):** nothing can be written through the API, so no booking, payment or status change
  can be half-written or lost. Customers who try get a clear "try again in a few minutes" message and nothing is
  saved. Every committed record is in the snapshot (C3) and the freeze-time export (C4).
- **Records created between the downloaded backup and 22:00:** they are in the snapshot (C3) and the freeze-time
  export (C4).
- **Records created after the deployment:** the Phase 2 rollback only changes the schema. It keeps every booking,
  payment, driver, customer and audit row, including ones created after the deployment. It removes only data that
  Phase 2 introduced (support grants and new-role memberships, which it lists first), and it copies IsiFleets'
  settings back.
- **Restoring rows from a backup** is only for damaged data, and only with the owner's approval. Before any restore,
  a fresh export of the current state is taken, so records newer than the backup can be compared by id and
  timestamp and re-applied.

| Situation | Action |
|---|---|
| C1 shows activity | Wait, or move the window. Nothing has been changed. |
| A step in C2–C5 fails | Lift the freeze (C9). Nothing has been changed. Investigate. |
| A migration in C6 fails | Its transaction undoes itself. Run the rollback for migrations already applied (keeping the freeze), verify against C3, then lift the freeze. |
| C8 or C11 fails | Turn the freeze back on, then:<br>1. republish the previous web app on Replit;<br>2. redeploy the 4 edge functions from commit `38ce9fa`;<br>3. run `supabase/rollback/20261220000022_25_phase2_down.sql` (one transaction);<br>4. compare with the C3 snapshot;<br>5. lift the freeze. |
| Data damaged | Freeze on. Repair rows from the C3 snapshot or the C4 export. A Supabase daily backup restore is the last resort and needs the owner's decision. |

The rollback was rehearsed with and without the freeze, and the schema comes back identical to production. It
refuses to run once a second operator has data, which cannot happen because no operator is being onboarded.

## E. Verification

**E1 — database checks (C8, read-only, while frozen):**
- 0 records without an operator.
- Booking prefix `IF`. Existing booking references unchanged (compared with C3).
- 25 restrictive isolation policies. Row level security on every table. No TRUNCATE, TRIGGER or REFERENCES rights
  for the API roles.
- IsiFleets' 33 settings identical. Memberships match profiles. 0 platform staff.
- Business rows identical to the C3 snapshot, apart from the IsiFleets `updated_at` timestamp.
- Storage policies present. The realtime publication is unchanged (`bookings`, `drivers`, `payments`,
  `notifications`, `driver_locations`), and every published table is isolated.

**E2 — production checks (C11).** No fake business records are created:

| Area | Check | Who |
|---|---|---|
| Customer bookings | The public booking page loads IsiFleets' locations, service classes and prices. Tracking of an existing `IF-…` booking works. | Claude (live site, anonymous) |
| Pricing | A fare quote for a known route gives the same price as one taken in C1 | Claude |
| Driver registration | The driver application page opens and lists the documents to upload | Claude |
| Driver login, allocation and dispatch | A driver signs in and sees their screen. An admin sees all 8 bookings and both locations, and the dispatch board lists drivers. | Owner or IsiFleets staff (Claude has no staff passwords) |
| Payments | The payments page loads. The provider is still `none`; no live charging. | Owner (admin) and Claude (database setting) |
| Company settings | Settings shows IsiFleets' values unchanged and the staff list | Owner (admin) and Claude (database compare) |
| Tenant isolation and RLS | Isolation suite (186 checks) re-run on the deployed migrations. Anonymous API probes are refused on platform tables, pricing internals and other operators' data. | Claude |
| Storage | Policies checked in E1. Upload rules are tested on the copy (no test files on production). | Claude |
| Realtime | Realtime service healthy and publication unchanged. A live update on the admin board when a booking changes. | Claude, then owner |
| Integrity | E1 repeated 1 hour later and next morning | Claude |

Writing a test booking or payment on production is **not** done without the owner's approval. If approved, it would
be clearly marked and cancelled. Full write paths are covered by the browser tests and the rehearsal.

## F. Remaining blockers

| # | Item | Blocks? |
|---|---|---|
| F1 | Public key received (B3) | **Yes** |
| F2 | Backup downloaded and verified, confirmation codes received (B4) | **Yes** |
| F3 | Final approval (B5) | **Yes** |
| F4 | Platform-owner login | No. Separate, later. |
| F5 | PITR off | No. Recovery is through the freeze-time export, the snapshot and the daily backups. |
| F6 | Phase 3 items (branding, MFA reset, domains) | No |
