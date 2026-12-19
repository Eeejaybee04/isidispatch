# Zotkat Mobility — production infrastructure

Last verified: **19 December 2026** (read-only checks through the Supabase Management API; nothing was changed).

## Supabase

| Item | Value |
|---|---|
| Organisation | Zotkat Technologies |
| Plan | Pro (active). The spend cap is left as set by the owner (enabled). |
| Project | `isidispatch` (ref `vklwvqixldlqhlpzeuqm`), created 26 Nov 2026 |
| Region | ap-south-1 (Mumbai) |
| Status | `ACTIVE_HEALTHY` |
| Database | PostgreSQL 17.12 (GA channel) |
| Compute | **Micro**, the Pro default. No compute add-on is selected. Measured: 60 max connections, 224 MB shared buffers. Micro is about 2 shared vCPU and 1 GB RAM. |
| Add-ons | None (no PITR, no custom domain, no larger compute) |
| Daily backups | **7 physical backups**, all `COMPLETED`, taken daily at about 19:10 UTC (05:10 PNG time). Latest: 18 Dec 2026 19:10 UTC. |
| Point-in-time recovery | Not enabled (paid add-on; not enabled by request) |
| Edge functions | `admin-users` v5, `fare-quote` v7, `fuel-price-sync` v4, `driver-apply` v1, `payments` v1, all `ACTIVE` |
| Function secrets (names only) | SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_PUBLISHABLE_KEYS, SUPABASE_SECRET_KEYS, SUPABASE_DB_URL, SUPABASE_JWKS, ALLOWED_ORIGIN, CRON_SECRET, GOOGLE_MAPS_SERVER_KEY |
| Storage | 3 buckets: `payment-proofs` (private), `driver-documents` (private), `vehicle-photos` (public). **0 files.** |
| Logins | 3 |
| Migrations | 21 applied (latest `20261219000021_tenancy_foundation`) |
| In-database snapshot | `backup_phase1_20261219` (kept) |

## Database health (19 Dec 2026)

| Check | Result |
|---|---|
| Services: auth, db, pooler, realtime, rest, storage | All healthy |
| Database size | 19 MB |
| Connections in use | 15 of 60 |
| Cache hit ratio | 100% |
| Queries running longer than 1 minute | 0 |
| Invalid indexes | 0 |
| Inactive replication slots | 0 |
| Dead rows in the largest table | 34 (autovacuum is keeping up) |
| Transaction ID age | 44,126 (far from any limit) |
| Records without an operator / role without membership | 0 / 0 |

Micro is enough for the current load: 19 MB of data and a quarter of the connections in use. If response times
grow, upgrading compute is a paid change and needs approval.

## Application hosting

- **Web app:** Replit deployment (current working URL preserved). The domains under `zotkat.com` are provisional and
  not configured yet.
- **Edge functions:** Supabase (above).
- **Source:** GitHub `eeejaybee04/isidispatch`, working branch `ccr-a26e2888-xznbqy`.

## Backups

The full procedure is in [`BACKUP-RESTORE.md`](BACKUP-RESTORE.md). There are three layers:

1. Supabase daily physical backups: 7 days, kept inside Supabase.
2. An encrypted logical export (database, logins, recovery configuration) and an encrypted storage export, which
   the owner keeps on their own computer and external drive.
3. In-database snapshot schemas taken before each migration. These supplement the other layers only.

## Local rehearsal environment

Phase 2 was rehearsed on PostgreSQL **17.12**, the same version as production, using a portable PostgreSQL build.
Production's grants and default privileges are copied into the local test setup.
