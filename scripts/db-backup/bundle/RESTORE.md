# Restoring this backup

This folder is one decrypted backup of a Supabase project. It contains customer personal data. Keep it private:
keep it only on encrypted or offline storage, never email it, never upload it, and delete decrypted copies when you
are done.

## What is inside

| Path | Contents |
|---|---|
| `manifest.json` | Row count and checksum of every table, plus the sha256 of every file. Check it first. |
| `public/<table>.rows.json` | Every business table (bookings, customers, drivers, vehicles, payments, settings …), as exact PostgreSQL row text |
| `auth/users`, `auth/identities`, `auth/mfa_factors` | Logins. Passwords are stored as one-way hashes, never in plain text. |
| `storage/buckets`, `storage/objects` | Storage bucket settings and the list of stored files. File contents are in the separate `storage-…tar.age` backup. |
| `schema/migrations/*.sql` | The exact SQL that built the database schema, in order |
| `schema/functions.sql`, `views.sql`, `policies.json`, `columns.json` | Production's own definitions, used to cross-check the migrations |
| `config/migrations.json` | Migration history |
| `config/schema_fingerprint.json`, `config/acl.json` | Schema fingerprint and database permissions |
| `config/cron_jobs.json`, `config/realtime_publication.json` | Scheduled jobs and realtime tables |
| `config/edge_functions.json`, `config/secret_names.json` | Edge function versions and the **names** of their secrets |
| `config/auth_settings.json` | Non-secret login settings |
| `config/platform_backups.json` | Supabase daily backup and PITR status when this backup was taken |

## Not included, and how to recover each

| Component | Why it is excluded | How to recover |
|---|---|---|
| Secret values: API keys, service key, `CRON_SECRET`, Google Maps key, SMTP/SMS/OAuth secrets, Vault secrets | Never written to backups | Create new keys at each provider and enter them in Supabase (Edge Functions → Secrets; Vault). Use `config/secret_names.json` as the list. |
| Login sessions, refresh tokens, one-time codes, the auth audit log | Temporary security data | Users sign in again |
| Edge function source code | Kept in GitHub (`supabase/functions`) | Redeploy the versions listed in `config/edge_functions.json` |
| Web app hosting (Replit) settings | Kept in GitHub and Replit | Re-import the repository; set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` |
| Supabase platform settings managed in the dashboard (custom SMTP, rate limits, billing) | Not readable without secrets | Re-enter them from `config/auth_settings.json` and the dashboard |
| Supabase's own daily physical backups | Stay inside Supabase | Restore from the Supabase dashboard (Database → Backups) |
| Older in-database snapshot schemas (`backup_phase…`) | Copies of earlier data | Not needed: the current data is in `public/` |
| Logs, analytics, realtime connection state | Short-lived | — |

## Verify (Windows)

Run `verify-backup.ps1`, which comes with the backup:

```powershell
powershell -ExecutionPolicy Bypass -File .\verify-backup.ps1 -Backup .\supabase-….tar.age -Key $env:USERPROFILE\zotkat-backup.key
```

It checks the download checksum, decrypts into a temporary folder, checks every file against `manifest.json`, prints
a **confirmation code**, and deletes the decrypted copy. Send only the confirmation code back to confirm receipt.
It contains no data.

## Restore (only with the owner's explicit approval)

Restoring replaces data. Records written after this backup was taken are lost unless you save them first.

1. **Stop writes:** use the maintenance freeze `scripts/phase2/window/02_freeze_on.sql`, or pause the web app.
2. **Save the current state first.** Take a fresh backup, so records created after this one can be re-applied.
3. **Bring the schema to `manifest.json` → `_meta.last_migration`.**
   - On a new, empty project: run `schema/migrations/*.sql` in order.
   - On an existing project that is ahead: run the matching rollback from `supabase/rollback/`.
4. **Restore the rows.** Put `public/*.rows.json` in a folder with a `manifest.json` that lists only the public
   tables. Run `python3 -I scripts/db-backup/build_restore.py <folder>`, then run the generated `restore.sql` as
   `postgres`. It runs in one transaction and replaces every public table.
5. **Logins (new project only):** insert `auth/*.rows.json` in this order: users, identities, mfa_factors.
6. **Storage:** recreate the buckets from `storage/buckets.rows.json`. Upload the files from the storage backup to
   the same bucket and path.
7. **Configuration:** recreate the secrets, cron jobs (`config/cron_jobs.json`) and edge functions.
8. **Check the result:** compare row counts and checksums with `manifest.json`
   (`scripts/db-backup/verify_backup.py` does this). Then sign in, open the booking page and track a recent booking.
9. **Re-apply** any records saved in step 2 that are newer than this backup.
10. **Lift the freeze** (`05_freeze_off.sql`).
