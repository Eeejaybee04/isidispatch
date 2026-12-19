# Zotkat Mobility — multi-tenant platform: architecture review and migration plan

Status (19 December 2026): **Phase 1 (tenancy foundation) is applied to production.** Its results are in
[`PHASE1-REPORT-zotkat-tenancy.md`](PHASE1-REPORT-zotkat-tenancy.md).
**Phase 2 (tenant isolation, roles, platform administration) is developed and validated on staging copies of
production, but not deployed.** See [`PHASE2-REPORT-zotkat-isolation.md`](PHASE2-REPORT-zotkat-isolation.md) and
[`BACKUP-RESTORE.md`](BACKUP-RESTORE.md). Production deployment awaits approval of
[`PHASE2-DEPLOYMENT-CHECKLIST.md`](PHASE2-DEPLOYMENT-CHECKLIST.md). Infrastructure: [`INFRASTRUCTURE.md`](INFRASTRUCTURE.md).
First written 18 December 2026 (commit `a70c06f`); updated for the Zotkat Mobility identity.

Goal: one centrally maintained mobility platform licensed to many independent transport operators.

### Platform identity (decision received 19 December 2026)

| Item | Name |
|---|---|
| Parent company | **Zotkat Technologies** |
| Platform | **Zotkat Mobility** |
| Dispatch and booking module | **Zotkat Dispatch** |
| First subscribing tenant (operator) | **IsiFleets** (Isiway Transport Solutions, PNG) |
| Model | Multi-tenant, white-label SaaS |

- **Ownership:** Zotkat Technologies is intended to own the core software, *subject to confirmation of existing
  intellectual property ownership*. IsiFleets is the first subscribing tenant, not the owner of the platform.
- **White label:** each operator has its own branding, domain, apps, records, pricing, fuel settings, payment
  settings, business rules, reports, notifications and user roles. **IsiFleets' customer-facing branding is not
  replaced with Zotkat branding.** Zotkat branding appears mainly in the platform-owner admin and the product website.
- **Shared infrastructure must never result in unauthorised sharing of tenant data.**

### Domains (provisional — not yet confirmed)

| Purpose | Proposed hostname |
|---|---|
| Company website | `zotkat.com` |
| Platform product site | `mobility.zotkat.com` |
| Platform-owner admin | `admin.mobility.zotkat.com` |
| IsiFleets (first tenant) | `isifleets.mobility.zotkat.com` |
| Any operator | `{tenant}.mobility.zotkat.com` |
| Public API | `api.mobility.zotkat.com` |

Rules: domains are **never hardcoded**. The platform base domain comes from an environment variable
(`PLATFORM_BASE_DOMAIN`, documented in `.env.example`, not yet read by any code), and each tenant's hostnames are
data in `tenant_domains` (kinds: `platform_subdomain`, `custom`, `legacy`). Custom domains for white-label customers
are supported by the same table. The current Replit address stays as a `legacy` domain for IsiFleets until a
confirmed domain is live. No domain rows are created until the names are confirmed.

---

## 1. Current architecture (what exists today)

| Layer | Today | Multi-tenant readiness |
|---|---|---|
| Frontend | One React/Vite PWA on one Replit deployment. Public booking, `/track`, `/driver`, `/admin`. | Single brand compiled in (Tailwind colours, manifest, ~46 "IsiFleets" strings). |
| Database | Supabase Postgres: 27 tables, 2 views, 19 enums, 114 functions, 50 RLS policies. | No tenant concept. "Locations" are IsiFleets branches. |
| Access control | `profiles.role` ∈ super_admin / dispatcher / driver / vehicle_owner. `has_location_access()` and `is_super_admin()` drive RLS. | `super_admin` sees **everything**. A second operator's admin would see IsiFleets data. |
| Configuration | One global `settings` key/value table (~37 business keys: company name, bank account, fees, payment provider …). | Every setting is company-wide; nothing per operator. |
| Pricing | `pricing_rules` / `service_classes` / `fare_rules` per location; ICCC fare cap; fuel prices synced from ICCC per location. | Pricing is already per location, which helps. ICCC/PNG rules are hardcoded (~70 mentions). |
| Payments | `payments`, `payment_intents`, `payments` Edge Function with sandbox/BSP adapters; provider chosen by global setting. | One provider for the whole system. |
| Edge Functions | fare-quote, driver-apply, payments, admin-users, fuel-price-sync. All use the service role. | The service role bypasses RLS, so each function would need to filter by tenant itself. |
| Storage | Buckets: payment-proofs, driver-documents (private), vehicle-photos (public). | Paths are not tenant-prefixed. |
| Uniques that clash between operators | `customers.phone`, `vehicles.registration_number`, `locations.code`, `bookings.reference` (prefix `IF-`), `drivers` phone. | Must become unique **per tenant**. |
| Live data | 2 locations, 3 customers, 4 drivers, 4 vehicles, 8 bookings, 0 payments, 195 audit rows (at the Phase 1 backup) (mostly demo/test). | Small, so migration risk is low. It still must be preserved. |

What already helps:
- The booking, pricing, dispatch, payment and audit logic all lives in database functions. That logic is the reusable engine, and every rule is enforced server-side.
- Branch-level scoping (`location_id` on almost every row) gives a clean place to add a tenant key.
- Immutable financial records, audit triggers and the payment-provider adapter pattern carry over as-is.

---

## 2. Target architecture

### 2.1 Tenancy model — recommendation

**Shared database, shared schema, `tenant_id` on every tenant-owned row, enforced by Postgres RLS.** This is the standard Supabase approach.

- One codebase and one migration path. Every operator gets fixes and features at the same time ("centrally maintained").
- Isolation is enforced by the database, not just the UI. Automated tests prove that tenant A can never read or write tenant B.
- Later option: a dedicated Supabase project for a large operator that requires physical separation. Same code, different connection.

Rejected options:
- Schema-per-tenant: hard to keep 100+ functions in sync.
- Database-per-tenant from day one: cost and operational load for a small team.

### 2.2 Two levels of administration

| Level | Who | Sees |
|---|---|---|
| **Platform** | Platform owner, platform support | Tenants, plans, subscriptions, licences, invoices, feature flags, platform health. **No tenant operational data** unless a time-limited, audited *support access* is opened. |
| **Tenant** | Operator admin, dispatcher, driver, vehicle owner, customer | Only their own tenant. Branch (location) restrictions keep working inside a tenant. |

Roles move from `profiles.role` to **`tenant_memberships (user_id, tenant_id, role)`** (roles: `operator_admin`, `dispatcher`, `driver`, `vehicle_owner`). Zotkat staff go in `platform_staff (user_id, role)` (roles: `platform_owner` = Zotkat super-admin, `platform_support`). Today's IsiFleets `super_admin` becomes `operator_admin` of IsiFleets. *Phase 1 created these tables and mirrors `profiles.role` into memberships. Phase 2 (built, not deployed) makes memberships the source of truth, with the roles `operator_owner`, `operator_admin`, `dispatcher`, `finance_officer`, `fleet_manager`, `vehicle_owner`, `driver` and `customer`; platform roles grant no operator access except through operator-approved grants.*

### 2.3 Tenant resolution

| Caller | How the tenant is known |
|---|---|
| Customer website / PWA | Hostname → `tenant_domains` (e.g. `isifleets.<platform-domain>` or a custom domain). Public RPCs take the tenant from the resolved host, never from free user input. |
| Logged-in staff/driver | `current_tenant_id()` from membership. If a user belongs to several tenants they choose one, stored as an "active tenant" claim. |
| Edge Functions | Resolve from host/token, then call RPCs with an explicit tenant. A shared helper refuses to run a query without one. |
| Webhooks (payments, telematics) | Tenant-specific URL + signature/secret looked up per tenant. |
| API clients | API key → tenant (hashed keys, scopes). |

### 2.4 Table classification

| Class | Tables | Change |
|---|---|---|
| Tenant-owned | locations, service_zones, user_locations, customers, vehicle_owners, vehicles, drivers, vehicle_assignments, driver_documents, driver_locations, service_classes, pricing_rules, fare_rules, fare_quotes, bookings, booking_status_history, booking_pins, payments, payment_intents, revenue_allocations, expenses, notifications | Add `tenant_id` (NOT NULL, indexed, composite FKs so a child can never point at another tenant's parent). Add the tenant predicate to RLS. |
| Split | settings | Becomes `setting_definitions` (catalogue: type, default, public?, editable by tenant/platform) + `tenant_settings` + `platform_settings`. |
| Jurisdiction reference (shared, read-only to tenants) | fuel_prices (ICCC), fare caps, currency, phone format, timezone | New `jurisdictions` (PNG first: PGK, +675, Pacific/Port_Moresby, ICCC). A tenant picks a jurisdiction. Fuel prices are synced once per jurisdiction/region, and a tenant can override them. |
| Platform | tenants, tenant_domains, tenant_brands, plans, features, tenant_subscriptions, vehicle_licence_days, platform_invoices, invoice lines, platform_staff, support_access_grants, api_clients, payment_webhook_events, public_request_log | New, or gain `tenant_id` for reference only. |
| Identity | profiles (auth users) | Stays global. Membership decides access. |
| Audit | audit_logs | Add `tenant_id` (nullable for platform events) + actor level. Platform reads of tenant data are logged. |

### 2.5 Core requirements → design

| Requirement | Design |
|---|---|
| Central booking engine | Keep the existing SQL functions and make each one tenant-aware (tenant from context, with an explicit check). No forks per operator. |
| Branding, logos, colours, domains | `tenant_brands`: display name, legal name, logo/icon in a `tenant-branding` bucket, colours, contacts, terms/privacy URLs. The frontend reads public tenant config by hostname. Tailwind uses CSS variables. The PWA manifest and icons are served per domain. `tenant_domains` holds hostname, verified and primary. |
| Pricing and fuel per tenant | Already per location; locations become tenant-owned. The fuel source is per jurisdiction with tenant override. The fare cap is a jurisdiction rule (see decision D6). |
| Database isolation | RLS on every tenant table with `tenant_id = current_tenant_id()`. Composite FKs. A CI test scans `pg_catalog` and **fails if any public table lacks `tenant_id` + RLS**. A cross-tenant test suite tries every RPC and table as tenant B. |
| Independent records | Customers, drivers and vehicles are per tenant. The same phone or registration can exist at two operators, and neither can see the other's. |
| Customer and driver apps | Same PWA, branded per tenant by domain. App-store builds are a later wrapper. |
| Operator admin dashboard | Today's `/admin`, scoped to one tenant and gated by features. |
| Platform super-admin dashboard | New `/platform`: tenants, onboarding wizard, plans, subscriptions, licences, invoices, features, domains, support access, platform audit, system health. |
| Subscription plans | `plans` (fees, included vehicles, per-vehicle price, limits, features) and `tenant_subscriptions` (status: trial / active / past_due / suspended / cancelled; service type: **self_service** or **managed**). |
| Active vehicle licences | A daily job snapshots each tenant's vehicles that are not `inactive` into `vehicle_licence_days`. The billable count for a month comes from that snapshot (rule in D1). Plan limits are enforced when a vehicle is activated. |
| Monthly billing and invoices | A pg_cron job on the 1st drafts `platform_invoices` + lines (plan fee, vehicle licences, managed-service fee, adjustments). The platform owner reviews and issues. Issued invoices are immutable, with sequential numbering and a PDF/HTML invoice. Payment recording and overdue reminders follow. Non-payment leads to **read-only suspension, never deletion**. |
| Tenant payment gateway | `tenant_payment_providers` (provider, test/live, public config). Secrets are kept in **Supabase Vault** and decrypted only inside the payments Edge Function. Tenants and the browser never see them. Webhooks go to per-tenant URLs. Each operator uses **its own merchant account**, so the platform never holds operators' money (keeps the no-wallet rule; see D7). |
| Feature permissions | `features` catalogue → plan features → per-tenant overrides. `has_feature(key)` is checked **in the database functions**, not only by hiding buttons. Examples: driver_selection, online_payments, cost_based_pricing, walk_in, vehicle_owner_reports, api_access, telematics. |
| Telematics and diagnostics API | Phase 8. `telematics_devices` (vehicle ↔ provider device), `vehicle_telemetry` (position, odometer, ignition, fuel, fault codes; partitioned by month), a signed `telematics-ingest` endpoint per device, a versioned REST API with API keys, outbound webhooks and an OpenAPI spec. |
| Self-service and managed | `service_type` on the subscription. Managed tenants can have platform staff as members (audited) and a managed-service fee line on the invoice. |
| Export, audit, backups | Per-tenant export job (CSV/JSON zip → private bucket → signed link, logged). Audit log carries the tenant and actor level. Backups: Supabase daily backups + point-in-time recovery (paid add-on, see D8), nightly encrypted per-tenant logical export to separate storage, and a **restore runbook that is actually tested**. |

---

## 3. Migration strategy

**Expand → migrate → contract.** Each phase is shipped and tested on its own, and the live site keeps working throughout.

1. **Expand:** add new tables and nullable `tenant_id` columns. Nothing reads them yet.
2. **Backfill:** every existing row gets IsiFleets' tenant id. The counts are checked before and after.
3. **Switch:** functions and policies start using the tenant. A second test tenant proves isolation.
4. **Contract:** only after a stable period, drop legacy columns/settings and make `tenant_id` NOT NULL everywhere.

Before every phase: take a database backup, run the full test suite (DB checks, unit, 4 end-to-end suites) and add new tests. Each migration has a written rollback.

---

## 4. Phases

| # | Phase | Main work | Visible change | Rollback |
|---|---|---|---|---|
| 0 | **Decisions and safety** | Answer section 9. Confirm Supabase plan/backups. Take a full backup and save row counts. | None | n/a |
| 1 ✅ | **Tenancy foundation** (done 19 Dec 2026) | `tenants`, `tenant_domains`, `tenant_memberships`, `platform_staff`, `jurisdictions` (PNG). Create tenant "IsiFleets". Add `tenant_id` to all tenant tables, backfill and index it. Auto-fill trigger on insert. | None | Additive: the new columns can be ignored/dropped. |
| 2 | **Isolation switch** | Convert roles to memberships (super_admin → IsiFleets tenant_admin). Add `current_tenant_id()`. Add the tenant predicate to all 50 policies. Make all 114 functions tenant-aware. Per-tenant uniques (phone, registration, location code). Per-tenant booking reference prefix (`IF-` becomes IsiFleets' setting). Tenant-prefixed storage paths (existing files moved). Edge Functions resolve the tenant. **Isolation test suite with a second tenant.** | None for IsiFleets users. | Previous policies/functions kept in a down-migration. Functions are redeployed from the previous commit. |
| 3 | **De-hardcode config and branding** | `setting_definitions`/`tenant_settings`. Move ~37 settings. `tenant_brands` + branding bucket. CSS-variable theme. Per-domain manifest/icons. Replace "IsiFleets"/PGK/+675/ICCC strings with tenant or jurisdiction values. Per-jurisdiction fuel sync. | Same look for IsiFleets, now driven by data. | Old settings table kept read-only until phase 9. |
| 4 | **Platform owner dashboard** | `/platform`: tenants, onboarding, domains, features, support access (time-limited, reason required, audited), platform audit. | New area for platform staff only. | Feature can be hidden; no data impact. |
| 5 | **Plans, licences, billing** | Plans, subscriptions, daily licence snapshot, monthly invoice draft → issue, invoice document, payments against invoices, overdue → read-only suspension. | IsiFleets is placed on an internal "founding" plan (D9). | Billing jobs can be paused; invoices are immutable. |
| 6 | **Per-tenant payment gateways** | Generalise the `payments` function. `tenant_payment_providers` + Vault secrets. Per-tenant webhooks. BSP adapter once BSP details exist. | Each operator configures their own gateway. | Provider set to "off" per tenant. |
| 7 | **Export, audit, backups** | Self-service tenant export. Platform-side audit views. Nightly encrypted exports. Restore drill. | Export button for operator admins. | n/a |
| 8 | **API and telematics** | API keys, REST v1, OpenAPI, telematics ingestion and telemetry storage, outbound webhooks. | Integration settings page. | Feature-flagged. |
| 9 | **Second tenant and cleanup** | Onboard a pilot operator end-to-end. Drop legacy columns/settings. Make NOT NULL final. Pen-test-style review of isolation. | Platform is commercially ready. | Pilot tenant can be suspended. |

Phases 1–3 are the critical path. Nothing commercial can be sold safely before phase 2's isolation tests pass.

---

## 4a. Billing models to prepare for (no production billing yet)

The billing design (phase 5) must support, per tenant and per plan, without hardcoded figures:
monthly subscriptions, per-vehicle licences, per-booking fees, royalties (percentage of fares), premium feature
fees, setup and onboarding fees, managed-service fees and API usage fees. **No production billing and no automatic
charging of customers or operators happens until it is designed, approved and tested.**

## 4b. AI principles (future)

- Critical financial, booking and operational transactions use **deterministic business rules and authorised APIs**,
  never an AI model's judgement.
- Any future AI agent acts only through the same authorised, tenant-scoped APIs as a person, with explicit
  permissions, human approval for consequential actions, and a full audit trail.

## 5. Security principles (non-negotiable)

- Isolation is enforced in Postgres (RLS + composite FKs + tenant-checked functions), never by the frontend alone.
- The service role key stays server-side only. Every Edge Function query is scoped by an explicitly resolved tenant, and tests cover each function.
- Platform staff have **no standing access** to tenant operational data. Support access is granted per tenant, with a reason and an expiry, and every read is audited.
- Gateway secrets live in Vault and are never returned to any client.
- No stored-value wallet. Operators collect fares into their own merchant accounts.
- Financial records stay immutable. A suspended or cancelled tenant becomes read-only, and data is kept for the legally required period before any export/erasure.
- Every migration is reversible, and production data is not overwritten without approval.

## 6. Testing plan

- **Isolation suite:** create tenants A and B with overlapping phone numbers and registrations. For every table and every public/authenticated function, assert that B cannot read or change A's data, including via Storage and Edge Functions.
- **Catalogue guard:** a test fails if any table in `public` lacks `tenant_id` or RLS (allow-list for platform tables).
- **Regression:** existing 230+ DB checks, 53 unit tests, and the journey, pricing, selection and payments end-to-end suites must pass for IsiFleets after every phase.
- **Billing:** licence counting, proration, invoice totals, immutability, suspension.
- **Migration rehearsal:** run each phase against a copy of production data, then compare row counts and booking/payment totals.

## 7. Risks

| Risk | Mitigation |
|---|---|
| A missed function or policy leaks data across tenants | Catalogue guard + isolation suite + phase-2 review before any second tenant. |
| Edge Functions bypass RLS (service role) | One shared tenant-scoped DB helper. Tests per function. |
| Custom domains for many tenants on the current Replit hosting | Not yet verified. Start with subdomains under one platform domain, and confirm Replit's custom-domain limits before promising custom domains (D3). |
| Performance with RLS | Index `tenant_id` first on hot tables. Keep helper functions `stable`. Measure on test data. |
| Point-in-time backups cost extra | Decide budget (D8). The nightly logical export works on any plan. |
| Regulatory (payments, data protection, tax on invoices) | Operators use their own merchant accounts. Tax and invoice wording to be checked with an accountant (D5). |
| Scope: this is a large rebuild of the security layer | Phased delivery, and every phase ships and is tested before the next. |

## 8. Effort (rough, engineering only)

Phase 1: small. Phase 2: large (touches all 114 functions and 50 policies). Phase 3: medium–large. Phases 4–6: medium each. Phases 7–8: medium. Phase 9: small–medium.
Phases 1–2 together are the first milestone worth reviewing.

## 9. Decisions needed before implementation

| # | Decision | Recommendation |
|---|---|---|
| D1 | What counts as a billable "active vehicle" in a month? | Any vehicle active (not `inactive`) on any day of the month, billed per vehicle with no daily proration. Simple and predictable. |
| D2 | Platform name and platform domain | **Answered:** Zotkat Mobility by Zotkat Technologies; domains provisional (see top). Still to confirm: the final domains and the IP ownership. |
| D3 | Domains | Subdomains (`{tenant}.mobility.zotkat.com`, provisional) for all tenants first; custom domains as a paid feature once hosting support is confirmed. |
| D4 | Plans and prices (self-service vs managed) | Example structure: monthly base fee + per active vehicle; managed = base + % of the operator's gross fares or a fixed per-vehicle management fee. Figures are yours to set; nothing is hardcoded. |
| D5 | Invoice tax (e.g. PNG GST 10%), currency and invoice entity (Zotkat Technologies?) | Confirm with your accountant. |
| D6 | Can a tenant turn off a jurisdiction fare cap (ICCC)? | No for PNG tenants. It stays a jurisdiction compliance rule. |
| D7 | Whose merchant account takes customer payments? | Each operator's own. The platform never holds fares. |
| D8 | Backup budget | Enable point-in-time recovery on Supabase for production + nightly encrypted exports. |
| D9 | IsiFleets' own subscription | A "founding tenant" plan with billing switched off but licences still counted, so reporting is real. |
| D10 | Can one driver or customer belong to several operators? | Not for now. Separate records per operator (privacy and simpler isolation). |
| D11 | Who is the Zotkat platform owner login? | Needed in Phase 2 before `platform_staff` gets its first row. Phase 1 left it empty. |
| D12 | IsiFleets service type | Phase 1 set `self_service` as a placeholder. Change to `managed` if Zotkat staff will operate dispatch for IsiFleets. |
