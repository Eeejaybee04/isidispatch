# Zotkat Mobility — Phase 2 report (tenant isolation, roles, platform administration)

| | |
|---|---|
| Date | 19 December 2026 |
| Branch | `ccr-a26e2888-xznbqy` (commits 38ba937, 801eea8 and the backup/report commit) |
| Production | **Unchanged.** It is still at migration 21 (Phase 1). Phase 2 is **not deployed**. |
| Status | Developed and validated on staging copies of production. Revalidated on PostgreSQL 17.12, the same version as production. **Awaiting approval of [`PHASE2-DEPLOYMENT-CHECKLIST.md`](PHASE2-DEPLOYMENT-CHECKLIST.md).** |

## Summary

Phase 2 makes each operator a sealed space, enforced inside the database rather than by the app's screens.

- **Isolation:** every operator-owned table carries a restrictive isolation policy and a write guard. All 35
  callable functions work only inside the caller's operator.
- **Roles:** memberships are now the source of truth for roles. Zotkat staff reach an operator only through a
  grant: one the operator approves, that expires, and that is limited to a role, with MFA required.
- **Public pages:** they pick the operator from verified domains on the server.

A synthetic second operator ("test-operator") was attacked from every role: reads, writes, manipulated IDs,
direct API calls, storage, realtime and functions. None of the attacks crossed operators. IsiFleets behaves exactly
as before.

Nothing was deleted. No operator was onboarded. No one has been made platform owner. No charging was enabled.

## Phase 1 verification (production, read-only, 19 Dec)

- 1 tenant: `isifleets`, the default.
- 0 records without a tenant (bookings, customers, drivers, payments).
- 8 bookings intact.
- Every role-holding profile has a matching membership.
- 0 platform staff.
- 25 tenant guards present.
- Migration 21 recorded.

---

## 1. Database changes

| Migration | Contents |
|---|---|
| `20261220000022_tenant_roles.sql` | New role values: `operator_owner`, `finance_officer`, `fleet_manager`, `customer` |
| `20261220000023_tenant_isolation.sql` | Membership-based role helpers, isolation policies, write guard on insert/update/delete, `tenant_settings`, booking prefix, operating model, per-operator unique keys, Zotkat access grants, audit actor level, server-side public tenant resolution |
| `20261220000024_tenant_scoped_functions.sql` | All 35 public functions scoped to the caller's operator: booking, dispatch, trips, payments, quotes, nearby cars, tracking, reports and so on. Per-operator reference numbers and notifications. Tenant-checked storage policies. Pricing internals closed to direct calls |
| `20261220000025_platform_admin.sql` | Operator administration functions (context, operator switching, members, settings, Zotkat access grants) and platform functions for Zotkat staff (tenants, staff, status, operating model, domains, owner assignment). Server-only bootstrap and account-authorisation functions |

**Settings.**
- Settings are now per operator (`tenant_settings`). IsiFleets' 33 values were copied unchanged.
- Platform-wide settings (for example `public_fallback_tenant`, `tenant_onboarding_enabled`) are separate.

**Booking prefix.**
- `IF` is stored in `tenants.booking_prefix`, with a unique constraint, so `IF` belongs only to IsiFleets.

**Unique keys.**
- Customer phone, vehicle registration, location and service class are now unique per operator.
- Login identity (`auth.users`) stays globally unique.

**Operating model.**
- `self_service`, `managed` or `hybrid`. IsiFleets is `self_service`.

**Domains.**
- Stored in `tenant_domains`. Only domains marked verified are used.
- No domain rows were created, because the domains are provisional. The current app URL keeps working, through the
  `public_fallback_tenant` setting (IsiFleets).

## 2. Application changes

**Login and session.**
- Roles and the current operator come from `my_context`.
- The login screen asks for an MFA code whenever the account requires one.
- New **Security** page for setting up and removing an authenticator app.
- Neutral, operator-free text on the shared screens.

**Admin.**
- Navigation follows the role (finance officer, fleet manager and so on).
- Shows the operator name, an operator switcher for multi-operator logins, and a banner whenever Zotkat support
  access is active.

**Settings page.**
- Staff roles, operator settings and platform settings use server functions.
- New "Zotkat support access" card: the operator grants or revokes time-limited access.
- The Google usage card is visible to platform staff only.

**Edge functions.**
- `admin-users` checks the caller's own permission in the database, using their own token, before using the service
  key. New logins are created inside the caller's operator.
- `fare-quote`, `driver-apply` and `payments` pass the request origin so that the database resolves the operator.
  Each now gets its payment mode from the server.

**Unchanged.**
- The service-role key is used only inside edge functions, never in `VITE_` variables.
- No customer-facing branding was changed. Removing IsiFleets branding from the shared UI is Phase 3.

## 3. RLS policies

**Isolation policy.**
- Every one of the 25 operator-owned tables has a **RESTRICTIVE** `tenant_isolation` policy.
- A row is visible only when its tenant equals the caller's current operator: `_my_membership()`, or the server
  context for public functions.
- Because the policy is restrictive, it narrows every existing role policy and never widens one.

**Write guard (`tg_set_tenant`).**
- Runs on insert, update and delete.
- Refuses to create, move, link or delete across operators (error 42501), even when a request bypasses the app.

**Role policies (after the isolation policy).**
- Customer data is visible to staff and finance. Under a Zotkat grant it is hidden unless the operator granted admin.
- Owners see their own vehicles.
- Drivers see their own trips and the unassigned requests of their own operator.

**Storage.**
- Uploading or changing vehicle photos requires fleet rights and a vehicle in the same operator.
- Payment proofs: owner, staff or finance of the same operator only.

**Closed to the public API.**
- Platform tables and pricing internals.
- Server-only functions: `quote_context`, `payment_provider_mode`, `google_usage_take`, `_admin_add_member` and
  `platform_bootstrap_owner`.
- **Review of RLS bypass:** every security-definer function now resolves the operator itself and asserts it. The
  helpers that bypass RLS are revoked from `anon` and `authenticated`. The service key is used only in edge
  functions, after a database permission check.

## 4. Role architecture

**Platform roles** (`platform_staff`). These grant **no** access to operator data by themselves.
- `platform_owner`, `platform_admin`, `platform_support`, `platform_finance`, `platform_service_agent`.
- All platform functions require MFA (aal2).
- The platform owner cannot change their own role.

**Operator roles** (`tenant_memberships`):
- `operator_owner`, `operator_admin`, `dispatcher`, `finance_officer`, `fleet_manager`, `vehicle_owner`, `driver`,
  `customer`.

**Managed-service access** (`tenant_access_grants`).
- Approved by the operator's owner or admin, with a reason and an expiry (at most 72 hours by default; the
  operator setting `platform_access_max_hours` changes it).
- Limited to a role: admin, dispatcher, finance or fleet at most. Support can receive only dispatcher or
  fleet_manager; finance only finance_officer.
- Revocable. Audited with `actor_level = platform_grant`, and requires MFA.
- Granted staff can never manage roles, grants, logins or security settings.

**Other controls.**
- **Separation:** platform ownership and IsiFleets administration are separate. The IsiFleets super admin became
  `operator_admin` only and was **not** promoted.
- **MFA:** operators can require MFA for their owners and admins (`require_mfa_for_admins`). TOTP enrolment is in
  the app.
- **Bootstrap:** `platform_bootstrap_owner(email)` is server-only. It needs a verified email and refuses if an owner
  already exists. **It has not been run.** It is waiting for your confirmed login.

## 5. Isolation test results

`supabase/tests/26_tenant_isolation.sql` has 186 passing checks. It uses two operators (IsiFleets demo data and
test-operator), with a user in every role of each and colliding phone numbers and registrations.

| Area | Result |
|---|---|
| Reads: every role, over every operator-owned table | 0 rows of the other operator visible |
| Writes through the direct API (insert/update/delete across operators, moving rows, re-linking parents) | All refused |
| About 20 functions called with the other operator's IDs (bookings, drivers, vehicles, payments, quotes, locations) | All refused or empty |
| Public pages: operator from verified domain, fallback, spoofed IDs, cross-operator tracking tokens | Correct operator; cross-operator requests refused |
| Self-assigning or changing roles, editing other operators' settings | Refused |
| Storage: photos and payment proofs across operators | Refused |
| Realtime: published tables all covered by isolation; table catalogue reviewed | Pass |
| Zotkat grants: role limits, expiry, revocation, MFA, no customer list, no admin powers | Pass |
| Platform functions without MFA or without the right platform role | Refused |
| Account management: creating staff in another operator, disabled accounts revived by metadata | Refused |
| Integrity: every row's tenant matches its parent | 0 mismatches |

Bugs found and fixed during testing:
- NULL logic in `update_trip_status` and `record_payment`.
- Owners could not see their own vehicles.
- A support grant exposed the customer list.
- Pricing internals were readable directly.

## 6. Regression results

| Suite | Result |
|---|---|
| Database: suites 10–26 (acceptance, pricing, payments, driver selection, Google usage, Phase 1) | **ALL PASSED**: 462 checks, on PostgreSQL 16 and on 17.12 (production's version) |
| TypeScript, production build | Clean |
| Unit tests (vitest) | 55 passed |
| Browser journeys: booking, pricing, driver selection, payments | 20 / 13 / 17 / 13 passed |
| Staging rehearsal on an exact copy of production | Migrations 22–25 applied cleanly; business data identical (hash); IsiFleets' 33 settings preserved; prefix `IF`; admin sees all 8 bookings and 2 locations; public booking options and tracking of `IF-POM-000008` work |
| Full rehearsal from today's production export on PostgreSQL 17.12 (`scripts/phase2/rehearse.py`) | Production rebuilt locally (rows, grants and schema identical); Phase 2 applied; 30 business tables unchanged; 33 settings kept; rollback returns schema and rows exactly; re-applying is identical |
| Old edge functions against the Phase 2 database (deployment window) | The old quote call and the old payment-setting read both still work |

## 7. Backup and restore status

See `docs/BACKUP-RESTORE.md`.

**Done:**
- An encrypted backup tool (`scripts/db-backup/backup_supabase.py`). It covers the database, logins, storage
  metadata and recovery configuration, and never secret values.
- A verifier (`verify_backup.py`).
- A fresh production backup was taken today (read-only) and fully verified: 40 tables checksummed; all 35 public
  tables restored identically into a scratch database. Wrong keys and tampered files are refused.
- The in-database snapshot from Phase 1 is preserved.

**Infrastructure (updated 19 Dec):** Pro plan active, with **7 completed daily physical backups** (latest 18 Dec
19:10 UTC). PITR is not enabled. Compute is Micro. All services are healthy (see `docs/INFRASTRUCTURE.md`).

**Added since the first report:**
- `storage_backup.py`: an encrypted backup of storage file contents, tested on production (3 buckets, 0 files) and on
  sample files.
- `--passphrase` mode, plus two ways to save backups permanently on your own drive (`BACKUP-RESTORE.md`).
- Each backup now records production's grants, and `rehearse.py` repeats the whole rehearsal from a backup.

**Waiting on you:** choose how the pre-migration backup reaches your drive (checklist item B2). The tested backups
here are temporary and encrypted to a test key.

## 8. Remaining vulnerabilities and limitations

1. **No point-in-time recovery.** Recovery is to a daily backup (up to 24 hours of loss) or to the pre-migration
   encrypted export. PITR is a paid option for later.
2. **Spoofable Origin header.** Public requests choose their operator from the Origin header. It can be spoofed, but
   it only selects which operator's public booking page is used. All signed-in access depends on membership, and
   cross-operator records are refused by the guard.
3. **Public booking while signed in elsewhere.** A staff member of operator A who is signed in cannot make a public
   booking on operator B's site (the guard refuses). They must sign out first.
4. **Stale role label after a grant expires.** The `profiles.role` label can stay out of date. Access follows the
   membership, so permissions are correct; only the label is stale.
5. **No MFA reset tool.** A lost authenticator needs a server-side reset.
6. **Platform staff notifications are transitional.** They go to the default operator's admins.
7. **IsiFleets-specific names remain**, for compatibility: the driver login email domain `drivers.isifleets.app`
   and some UI branding. Planned for Phase 3.
8. **One operator per login in `admin-users`.** It cannot add an existing login to a second operator (by design for
   now).
9. **Rollback must match production.** The rollback was generated from today's production schema and must be
   regenerated if production changes before deployment.
10. **Auth restore is checked by checksum only.** Restoring the auth tables into a full Supabase instance is
    documented but was not exercised locally.

## 9. Rollback

`supabase/rollback/20261220000022_25_phase2_down.sql` runs in one transaction.

What it does:
- Refuses if a second operator has data.
- Copies IsiFleets' settings back.
- Removes grant and new-role memberships (`operator_owner` becomes `operator_admin`).
- Restores every function, policy, trigger, constraint, index, column, storage policy and permission to the exact
  pre-Phase-2 state.
- Deletes the migration records.

Regenerated on 19 Dec from today's production export, on PostgreSQL 17.12, with production's real grants. Verified:
- **Schema:** identical to production before Phase 2, including all grants.
- **Data:** identical, apart from the 49 audit rows recording the change and IsiFleets' `updated_at` timestamp.
- **Re-applying** Phase 2 afterwards gives identical results.

If data is damaged, restore from the backup as described in `docs/BACKUP-RESTORE.md`.

## Production deployment

See [`PHASE2-DEPLOYMENT-CHECKLIST.md`](PHASE2-DEPLOYMENT-CHECKLIST.md): pre-conditions, owner actions, ordered steps,
checks, rollback plan and remaining blockers.

**Hardening added during revalidation:** production's Supabase default privileges give the anonymous and signed-in
roles TRUNCATE, REFERENCES, TRIGGER and MAINTAIN on every table. TRUNCATE ignores row level security. Migration 24
now revokes them, a test checks it, and the rollback restores production's exact grants.

## 10. Proposed Phase 3 plan

1. **Tenant-aware branding:** names, logos, colours, emails and driver login domains from tenant settings. Remove
   IsiFleets text from the shared UI.
2. **Platform console:** a `admin.mobility.zotkat.com` UI for tenant lifecycle, domains (DNS verification), staff
   and grants, with MFA reset and an audit viewer.
3. **Domain routing:** DNS and TLS for `{tenant}.mobility.zotkat.com`, with automatic domain verification.
4. **Onboarding workflow** for a pilot operator. It needs your approval and all isolation tests green on
   production.
5. **Operational hardening:** scheduled encrypted backups to the approved destination, monitoring and alerts,
   rate limits per operator.
6. **Commercial:** licence plans and usage metering (no live customer charging until a payment provider is approved).
