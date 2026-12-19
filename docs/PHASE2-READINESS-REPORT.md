# Zotkat Mobility — Phase 2 final readiness report

| | |
|---|---|
| Prepared | 19 December 2026, 17:45 PNG time |
| Window | Saturday 19 December 2026, 22:00–22:30 PNG time (proposed) |
| Production | `isidispatch`, migration 21 (Phase 1). **Not changed.** |
| Verdict | **Technically ready.** Three owner steps remain: send the public key, verify the downloaded backup, then give final approval. |

## 1. Security

| Requirement | Status | Evidence |
|---|---|---|
| Tenant isolation enforced in the database, not the frontend | ✅ | 25 restrictive isolation policies; write guard on insert, update and delete; 35 scoped functions |
| Cross-operator access refused for every role, manipulated IDs, direct API, storage, realtime, functions | ✅ | `26_tenant_isolation.sql`: 186 checks |
| IsiFleets regressions | ✅ | 462 database checks on PostgreSQL 16 and 17.12; browser tests 20/13/17/13 |
| Service-role use and RLS-bypassing functions reviewed | ✅ | Service key only in edge functions, after a database permission check; internal helpers revoked from the API roles |
| TRUNCATE/TRIGGER/REFERENCES/MAINTAIN removed from the API roles | ✅ | Migration 24, with a test |
| Zotkat staff access only through operator-approved, time-limited, role-limited, MFA-protected grants | ✅ | Tests in suite 26 |
| No privileged platform access to any IsiFleets account | ✅ | 0 platform staff; bootstrap not run; IsiFleets admin stays `operator_admin` |
| No live customer charging | ✅ | Provider `none`, unchanged |
| No credentials in the repository or backups | ✅ | Backups scanned: no keys or tokens. Secrets are kept by name only. |

## 2. Backup

| Requirement | Status |
|---|---|
| Supabase daily backups | ✅ 7 completed (latest 18 Dec 19:10 UTC); none will be restored |
| Encrypted export: schema (migrations plus production's own function, view, policy and column definitions), all records, logins, storage metadata, recovery configuration (grants, cron jobs, realtime, edge functions, secret names, auth settings), migration history, checksums, restore instructions, list of excluded parts | ✅ Built and tested on production (read-only): 75 files, 40 tables, 475 records |
| Storage file contents (separate encrypted export) | ✅ Tested on production: 3 buckets, 0 files. Sample files came back byte-identical. |
| Encrypted before transfer; Claude never receives the private key; the test key is not used | ✅ Ready. The real backup is encrypted to your public key once you send it. |
| Windows verification (`verify-backup.ps1`) with a confirmation code | ✅ Tested: the codes match the ones printed when each backup is made; wrong keys and damaged files are refused |
| Full restore tested | ✅ All 35 public tables restored identically |
| Your confirmation of receipt, decryption and verification | ⏳ Required before the window |

## 3. Migration

| Requirement | Status |
|---|---|
| Production schema equals the repository at migration 21 | ✅ 254 definitions identical; migration history identical |
| Rehearsal on an exact copy of production, same PostgreSQL version (17.12) | ✅ Applied cleanly; 30 business tables unchanged; 33 settings kept; prefix `IF` |
| Old edge functions keep working with the new database | ✅ Checked |
| Fresh drift check inside the window (C5) | Planned |

## 4. Rollback

| Requirement | Status |
|---|---|
| Rollback script regenerated from production's real grants | ✅ |
| Restores schema and grants exactly; keeps every business row | ✅ Rehearsed, with and without the write freeze |
| Re-apply after rollback gives the same result | ✅ |
| Edge functions and web app can be reverted | ✅ Edge functions from commit `38ce9fa`; Replit previous version |

## 5. Transaction protection

- A **write freeze** for the window, rehearsed:
  - every API write is refused with a clear message, and reads continue;
  - the minute-by-minute cron jobs are paused;
  - the migration session is unaffected;
  - nothing is left behind afterwards.
- **Before the freeze:** a pre-flight check for open trips, open payments and open transactions. The window waits if
  any are active.
- **During the freeze:** an in-database snapshot plus a freeze-time encrypted export, which is the exact state at
  migration time.
- **After deployment:** the rollback changes only the schema, so it keeps every record created after the
  deployment. A row restore from a backup is only for damage. It is preceded by a fresh export, so newer records
  can be re-applied.

Details: checklist section D.

## 6. Infrastructure

| Requirement | Status |
|---|---|
| Pro plan, Micro compute, healthy | ✅ |
| PITR not enabled; no paid service activated; spend cap untouched | ✅ |
| No other operator onboarded | ✅ |

## 7. Excluded from backups (documented in `scripts/db-backup/bundle/RESTORE.md`)

- Secret values (API and service keys, cron secret, Google key, SMTP/SMS/OAuth, Vault). Their names are recorded.
- Login sessions, refresh tokens and the auth audit log.
- Edge function source and web app code. Both are in GitHub.
- Dashboard-only platform settings.
- Supabase's own physical backups.
- Older in-database snapshots, logs and analytics.

## 8. Before the window

1. **You:** generate the key pair on Windows and send the public key (`age1…`).
2. **Claude:** takes the production backup encrypted to that key and sends it through the Claude app.
3. **You:** run `verify-backup.ps1` on both files and send back the two confirmation codes.
4. **Claude:** checks the codes against the ones recorded when the backups were made.
5. **You:** give final approval for the 22:00 window, or name another time.
