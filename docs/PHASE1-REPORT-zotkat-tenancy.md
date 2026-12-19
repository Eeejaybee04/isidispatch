# Zotkat Mobility — Phase 1 implementation report (tenancy foundation)

| | |
|---|---|
| Date | 19 December 2026 |
| Scope | **Phase 1 only**, as approved. Phase 2 has not been started. |
| Production | Supabase project `vklwvqixldlqhlpzeuqm`, migration `20261219000021_tenancy_foundation` applied and recorded |
| Branch | `ccr-a26e2888-xznbqy` |
| Status | **Awaiting your review and approval.** Phase 2 starts only after approval. |

**Summary.** The database now knows about operators (tenants). **IsiFleets** was created as the first and default
tenant. Every existing operational record (bookings, customers, drivers, vehicles, payments, pricing, audit and so on)
now carries IsiFleets' tenant id. A database guard stops any record from being linked to another operator's data or
moved between operators. Customers, drivers and staff see no change: the app, branding, logins, prices and
permissions behave exactly as before. The production data was backed up first, the backup was proven restorable, the
migration was rehearsed on an exact copy of production, and production was checked before and after. Not one business
value changed.

---

## 1. Changes made

1. **Backup before migration** (production): an exact logical export of all 30 public tables, stored outside the
   database, and an in-database snapshot schema `backup_phase1_20261219` (30 tables, closed to the public API). Both
   were checksum-verified against production. The export was restored into a fresh database and matched exactly.
2. **Tenant structure** (new tables, see §3): jurisdictions, tenants, tenant domains, tenant memberships and platform
   staff.
3. **First tenant:** "IsiFleets" (slug `isifleets`, status active, jurisdiction Papua New Guinea, default tenant). The
   name is read from the existing `company_name` setting. It is not hardcoded.
4. **Tenant identifiers:** a `tenant_id` column (required, indexed, foreign key to `tenants`) on 25 operator-owned
   tables. All existing rows were assigned to IsiFleets.
5. **Tenant guard** (trigger `trg_00_tenant` on those 25 tables), which runs on every insert and update:
   - fills in the tenant automatically: from the parent record (location, booking, driver, vehicle, customer,
     owner, service class, payment intent), otherwise the default tenant. Existing app code therefore did not need
     to change.
   - **rejects** a record whose parent belongs to another operator ("This record links to another operator's …").
   - **rejects** moving a record to another operator.
6. **Memberships:** every login with a role now has a matching IsiFleets membership:
   - super_admin becomes `operator_admin`; dispatcher, driver and vehicle_owner keep the same names.
   - The membership stays in sync automatically when a login is created or its role changes.
   - `profiles.role` is **still what grants access**. Memberships are prepared for Phase 2.
7. **Integrity report:** `tenant_integrity_report()` (service role only) lists, per table, rows without a tenant and
   links that cross tenants.
8. **Audit:** row-level auditing was paused only for the backfill. One summary audit entry `TENANCY_PHASE1` records
   the assignment.
9. **Documentation:** the plan is updated for the Zotkat Mobility identity: names, provisional domains, IP-ownership
   caveat, billing models, AI principles and Phase 1 status. The README has a platform note. `.env.example` documents
   a provisional `PLATFORM_BASE_DOMAIN`.
10. **Backup tooling** saved in the repository, without data: export and restore-builder scripts.

**Not changed (by design):**
- frontend code, branding, colours, texts
- existing RLS policies and database functions
- Edge Functions
- storage, settings, prices, fuel data
- the Replit deployment

No domain rows were created, because the domains are provisional. No billing exists.

## 2. Files

| File | Status | Purpose |
|---|---|---|
| `supabase/migrations/20261219000021_tenancy_foundation.sql` | new | The Phase 1 migration: one transaction, safe to re-run |
| `supabase/rollback/20261219000021_tenancy_foundation_down.sql` | new | Reverses the migration (one transaction) |
| `supabase/tests/25_tenancy_phase1.sql` | new | 26 automated database checks for Phase 1, including a second test tenant |
| `scripts/db-backup/export_rows.py` | new | Exact logical backup (row literals + checksums manifest) |
| `scripts/db-backup/build_restore.py` | new | Builds an all-or-nothing `restore.sql` from a backup |
| `docs/PLAN-multi-tenant-platform.md` | updated | Zotkat Mobility identity, domains, billing models, AI principles, Phase 1 status, new decisions D11–D12 |
| `docs/PHASE1-REPORT-zotkat-tenancy.md` | new | This report |
| `README.md` | updated | Platform note (customer branding untouched) |
| `.env.example` | updated | Provisional `PLATFORM_BASE_DOMAIN` (not read by code yet) |

## 3. Database tables

**New tables:**

| Table | Contents now | Access |
|---|---|---|
| `jurisdictions` | 1 row: PG, Papua New Guinea, PGK, +675, Pacific/Port_Moresby, regulator ICCC | Logged-in users may read |
| `tenants` | 1 row: IsiFleets (active, self_service, PG, default) | A user sees only tenants they are an active member of |
| `tenant_domains` | empty (domains provisional) | Server only |
| `tenant_memberships` | 3 rows (one per existing login) | A user sees only their own membership (super admin sees all) |
| `platform_staff` | empty (Zotkat owner login still to be named, decision D11) | Server only |

New type: `tenant_role` (operator_admin, dispatcher, driver, vehicle_owner).

**`tenant_id` added to 25 tables:**
- locations, service_zones, user_locations
- customers, vehicle_owners, service_classes, vehicles, drivers, vehicle_assignments
- driver_documents, driver_locations
- pricing_rules, fare_rules, fuel_prices, fare_quotes
- bookings, booking_status_history, booking_pins
- payments, payment_intents, payment_webhook_events, revenue_allocations, expenses
- notifications, audit_logs

It is required everywhere except `audit_logs`, where platform-level events have no tenant.

**Unchanged and platform-level for now:** `profiles` (logins), `settings`, `public_request_log`, `route_cache`,
`google_api_usage`.

## 4. Migration results

| Step | Where | Result |
|---|---|---|
| Backup export + checksums | Production → off-database files | 30 tables. Counts and per-table checksums recorded (e.g. 8 bookings, 3 customers, 4 drivers, 4 vehicles, 195 audit rows, 0 payments) |
| In-database snapshot | Production `backup_phase1_20261219` | 30 tables. Checksums match production. Not reachable through the public API |
| Restore proof | Fresh local DB at migration 20 | All 30 tables restored identical to production |
| Rehearsal | Exact copy of production | Applied cleanly. 0 business values changed, 0 missing tenants, 0 cross-tenant links |
| Rollback rehearsal | Same copy | Data identical to before, no tenant columns left. Re-applying afterwards was clean |
| **Production** | `vklwvqixldlqhlpzeuqm` | **Applied in one transaction and recorded as `20261219000021`** |

The rehearsal caught one problem in my own restore tooling, which never touched production: restored ids were not
followed by a counter reset. It now resets the counters, and that was re-proven.

## 5. Data validation (production, before vs after)

- **Business data:** a fingerprint of every row in all 30 original tables, with the new `tenant_id` left out, was
  taken before and after. The two fingerprints are **identical for all 30 tables**. Row counts are unchanged. The one
  new audit row is the documented summary entry.
- **Same as rehearsal:** the production fingerprint before migration equalled the rehearsal copy's, so the rehearsal
  ran on exactly the live data.
- **Integrity report:** all 19 non-empty operator tables show **0 rows without a tenant and 0 cross-tenant links**.
- **Relationships:** every child record's tenant equals its parent's (the integrity report checks all eight parent
  links). All foreign keys are intact.
- **Memberships:** 3 active memberships for 3 logins with roles.
- **Live smoke tests after migration:**
  - public site loads (HTTP 200)
  - live fare quote works and the new quote was stored under IsiFleets automatically (served from the route cache,
    no extra Google cost)
  - nearby-cars and booking tracking (`IF-POM-000008`) respond normally
  - the public cannot read tenants or memberships

## 6. Regression tests

All of these ran against the full migration set, including Phase 1:

| Suite | Result |
|---|---|
| Database checks (`supabase/tests/run.sh`) | **272 passed, 0 failed** (includes the 26 new Phase 1 checks) |
| Unit tests (vitest) | **55 passed** |
| TypeScript check + production build | passed |
| End-to-end: customer → dispatch → driver journey | **20/20** |
| End-to-end: pricing | **13/13** |
| End-to-end: driver selection | **17/17** |
| End-to-end: online payments (sandbox) | **13/13** |

**The new Phase 1 checks use a second test tenant (`test-operator`, local test database only — not production) and
prove:**
- its records inherit its tenant
- a record cannot point at an IsiFleets parent
- a booking cannot be moved onto another tenant's location
- records cannot change tenant
- the public cannot read tenants, memberships or the integrity report
- a driver sees only their own membership and tenant
- users cannot create tenants or read platform staff or domains

## 7. Security

- No authentication or security control was weakened:
  - every existing RLS policy and function is unchanged
  - the new tables deny the public by default
  - the integrity report and internal helpers are server-only
- No service-role key in the frontend. No secrets were added, printed or committed.
- The tenant guard is enforced **in the database** and cannot be bypassed from the browser.
- The backup snapshot schema is closed to the public and logged-in API roles.
- The backup files contain personal data (customer names and phones). They are **not** committed to the repository.

> **Important — Phase 1 is not tenant isolation yet.** Access is still decided by today's roles. An IsiFleets
> `super_admin` would see a second operator's data if one existed. This is why **no other production operator may be
> onboarded until Phase 2 isolation tests pass**, exactly as your decision document requires.

## 8. Known issues and limitations

1. **Isolation is Phase 2.** Policies and functions do not filter by tenant yet (see the warning above).
2. **Settings and logins are platform-wide** until Phase 2/3:
   - `settings` (company name, bank details, fees, payment provider) is one set
   - `profiles.role` is still global
3. **Uniques are still global:**
   - customer phone, vehicle registration, location code and service-class code are unique across all operators
   - booking references use the `IF-` prefix for everyone

   All of this changes in Phase 2.
4. **Default-tenant fallback:** records with no parent are given IsiFleets automatically. This keeps the app working
   now; Phase 2 replaces it with the caller's resolved tenant and removes the fallback.
5. **Payment webhooks:** `payment_webhook_events` from a provider default to IsiFleets until per-tenant webhook URLs
   exist (Phase 6).
6. **Shared caches:** `route_cache` and `google_api_usage` are shared across operators. They hold no customer data, but
   the Google daily limit is platform-wide.
7. **Rollback keeps one audit row:** the rollback leaves the `TENANCY_PHASE1` summary row, because the audit log is
   append-only by design.
8. **Backups:**
   - Supabase point-in-time recovery is **off** and no Supabase platform backups were listed (decision D8).
   - The off-database backup files sit in this session's temporary workspace, which is deleted when the session
     ends.
   - The **durable** copy is the in-database snapshot `backup_phase1_20261219`. Recommendation: keep it until Phase 2
     is approved, then drop it.
   - If you want an off-site copy, I can hand you the backup as a private file.
9. **Placeholders:**
   - IsiFleets `service_type` is set to `self_service` (decision D12).
   - `platform_staff` is empty (decision D11).
   - The domains and Zotkat's IP ownership are still to be confirmed.

## 9. Rollback instructions

Use these only if Phase 1 must be undone. Nothing in the app depends on Phase 1 yet, so rolling back does not break
the app.

**A. Undo the structure (keeps all current data):**
```sql
-- 1. Run as the database owner (Supabase SQL editor or Management API):
\i supabase/rollback/20261219000021_tenancy_foundation_down.sql
-- 2. Then remove the migration record:
delete from supabase_migrations.schema_migrations where version = '20261219000021';
```
- What it removes: the tenant guards, the `tenant_id` columns, the helper functions and the five new tables, all in
  one transaction.
- What it keeps: every booking, customer and payment created since Phase 1. They simply lose their tenant column.
- Rehearsed on the production copy: data identical afterwards.

**B. Restore the data to the moment before Phase 1 (only if data was damaged):**
- Option 1 — from the in-database snapshot. For each table, as owner, inside a transaction with
  `set local session_replication_role = replica`:
  ```sql
  truncate public.<t> cascade;
  insert into public.<t> select * from backup_phase1_20261219.<t>;
  ```
  Do this after step A, so the columns match again. Then reset the id counters, as `build_restore.py` does.
- Option 2 — from the exported files: `python3 -I scripts/db-backup/build_restore.py <backup_dir>`, then run the
  generated `restore.sql` (one transaction). Proven on a fresh database.
- ⚠️ Either option **replaces** records created after the backup. Use it only with your explicit approval.

## 10. Proposed Phase 2 steps (for review — not started)

1. **Decisions first:** name the Zotkat platform-owner login (D11), IsiFleets' service type (D12), and confirm the
   domains.
2. **Tenant context:** `current_tenant_id()` from the active membership (with tenant choice for multi-tenant users);
   `is_platform_owner()` from `platform_staff`.
3. **RLS isolation:**
   - add `tenant_id = current_tenant_id()` to every policy on the 25 tenant tables (49 policies today)
   - split `super_admin` into IsiFleets `operator_admin` and Zotkat `platform_owner`
   - platform staff get **no standing access** to tenant data (time-limited, audited support access only)
4. **Tenant-aware functions:** review all 127 database functions so each checks the tenant explicitly. This covers
   public booking, quotes, tracking, driver offers, payments and reports.
5. **Server-side tenant resolution:**
   - public calls resolve the tenant from the request hostname via `tenant_domains`, never from user input
   - Edge Functions (fare-quote, payments, driver-apply, admin-users, fuel-price-sync) use one shared helper that
     refuses to query without a tenant
6. **Per-tenant uniques:**
   - customer phone, vehicle registration, location code and service-class code become unique per tenant
   - the booking reference prefix becomes a tenant setting (IsiFleets keeps `IF-`)
7. **Storage:** tenant-prefixed paths and policies for the payment-proofs, driver-documents and vehicle-photos
   buckets. Existing files are moved with a verified mapping.
8. **Remove the default-tenant fallback,** so new records require a resolved tenant.
9. **Audit logging:** add tenant and actor level to every audit entry; log platform staff access.
10. **Automated cross-tenant test suite:**
    - create a separate test tenant with overlapping phones and registrations
    - for every table, RPC, Edge Function and storage path, prove it **cannot access, modify or delete any IsiFleets
      data**, and the reverse
    - add a catalogue guard that fails if any public table lacks `tenant_id` and RLS
11. **Same safety process as Phase 1:** backup, rehearsal on a production copy, regression suites, rollback script,
    and a report for your approval.
12. **Gate:** no additional production operator is onboarded until the Phase 2 security tests pass and you approve.
