# Zotkat Mobility — backup and restore procedure

Applies to the production Supabase project `vklwvqixldlqhlpzeuqm`. Required before every production migration.

## What protects production today

| Layer | Status (19 Dec 2026) | Notes |
|---|---|---|
| Supabase daily backups | **None listed** (`backups: []`) | The project's plan includes no daily backups. Pro includes 7 days. |
| Supabase point-in-time recovery | **Off** | Paid add-on. It is not enabled, because it needs your approval. |
| In-database snapshot `backup_phase1_20261219` | Present | Same database, so it does not protect against loss of the project. It supplements other backups only. |
| Encrypted export (`backup_supabase.py`) | **Ready and tested** | It needs a persistent private destination that you approve (see below). |

## Encrypted export

```bash
# one-time: the platform owner creates a key pair on their own computer and keeps the private key offline
age-keygen -o zotkat-backup.key          # private key: never commit, never paste in chat, keep 2 offline copies
age-keygen -y zotkat-backup.key          # public key (age1…): safe to share; used to encrypt

# take a backup (read-only on production)
SUPABASE_PROJECT_REF=vklwvqixldlqhlpzeuqm SUPABASE_ACCESS_TOKEN=… \
  python3 -I scripts/db-backup/backup_supabase.py <private_folder> <age1…public key>
```

The backup is one encrypted file, `supabase-<ref>-<UTC time>.tar.age`, with a `.sha256` file beside it. It contains:

- **Database:** every public table, as exact Postgres row literals.
- **Logins:** `auth.users`, `auth.identities` and `auth.mfa_factors`. Passwords stay as hashes.
- **Storage:** bucket and object metadata. The script stops if objects exist, because the Management API cannot
  download their bytes. There are 0 objects today.
- **Recovery configuration:**
  - migration history;
  - a schema fingerprint (functions, policies, triggers, snapshot schemas);
  - edge function versions and JWT settings;
  - secret **names**;
  - non-secret auth settings;
  - backup and PITR status.
- **Manifest:** row counts, order-independent checksums of every table, and the sha256 of every file.

The backup never contains secret values, API keys, the service-role key, or SMTP, SMS or OAuth secrets. The
plaintext is deleted as soon as it is encrypted. Without the private key the file cannot be read.

## Verification and restore test

```bash
python3 -I scripts/db-backup/verify_backup.py <file.tar.age> zotkat-backup.key restore_verify
```

The script:

1. checks the encrypted file's sha256;
2. decrypts it into a private temporary folder;
3. checks the sha256 of every file;
4. recomputes the row counts and checksums of all 40 tables (public, auth, storage);
5. builds a scratch local database from the repository migrations up to the backup's migration, restores every
   public table, and compares the checksums inside PostgreSQL.

The plaintext is always deleted afterwards. Never give it the production database.

**Tested 19 Dec 2026** on a fresh production export (migration 21; 35 public tables, 3 logins, 0 storage objects):

- All checks passed. All 35 public tables were restored identically.
- Phase 2 migrations 22–25 were then applied cleanly on top of the restored data: tenant ids complete, prefix
  `IF`, 25 isolation policies.
- A wrong key is refused.
- A file with one changed byte is refused.

## Restoring production (only with the owner's explicit approval)

1. **Stop writes.** Put the app in maintenance mode, or pause the Replit deployment.
2. **Bring the schema to the backup's migration** (`manifest.json` → `_meta.last_migration`).
   - Example: to undo Phase 2, run `supabase/rollback/20261220000022_25_phase2_down.sql`.
3. **Restore the data.** Decrypt the file, then run `python3 -I scripts/db-backup/build_restore.py <folder>` with
   the public table files and the manifest in one folder. Run the generated `restore.sql` as the database owner.
   - It runs in one transaction.
   - It replaces the contents of every backed-up table, so records created after the backup are lost.
4. **Logins (only if auth itself was lost).** In a new Supabase project:
   - insert the `auth/*.rows.json` rows into the same tables in this order: users, identities, mfa_factors;
   - set the secret names listed in `config/secret_names.json`;
   - redeploy the edge functions in `config/edge_functions.json` from the repository.
5. **Check the result.** Run the checksum query from `verify_backup.py` against production and compare it with the
   manifest. Then sign in as a test user, check the booking options page, and track a recent booking.

## Destination and key custody — awaiting approval

Session storage is temporary and is **not** a backup location. The tested file is held only temporarily, in this
session's private folder, encrypted to a **test key** that will be discarded. No production data has been sent to
any external provider.

| Option | Cost | Notes |
|---|---|---|
| A. Supabase Pro daily backups | Pro plan, about US$25/month | 7 days of daily backups, managed by Supabase. Restores the whole project. |
| B. PITR add-on | About US$100/month for 7 days ($200 for 14, $400 for 28), on top of Pro | Restores to any second. Supabase stops taking daily backups when PITR is on. Not covered by the spend cap. Check compute requirements before enabling. |
| C. Encrypted export to private storage you own | Storage cost only | For example, a private bucket on your own cloud account, or an offline drive held by the platform owner. Encrypted to your public key, so the storage provider cannot read it. |

**Recommendation:** use C before every migration, plus A as a standing daily safety net. B is worth considering
once paying operators depend on the platform.

Prices are from Supabase's published pricing; confirm them on supabase.com/pricing before buying. Nothing has been
purchased or enabled.
