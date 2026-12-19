# Zotkat Mobility — backup and restore procedure

Applies to the production Supabase project `isidispatch` (`vklwvqixldlqhlpzeuqm`). A backup is required before every
production migration. Never commit backups, keys, tokens or passwords to GitHub.

## Backup layers

| Layer | Status (19 Dec 2026) | What it protects against |
|---|---|---|
| Supabase daily backups (Pro) | **Active**: 7 completed physical backups, latest 18 Dec 19:10 UTC | Damage or loss within the last 7 days. Restored by Supabase, whole project at once. |
| Point-in-time recovery | Not enabled (paid add-on) | — |
| Encrypted database export (`backup_supabase.py`) | Tested on production | Anything, including loss of the Supabase account. You hold the only key. |
| Encrypted storage export (`storage_backup.py`) | Tested on production (0 files today) | Loss of uploaded files (payment proofs, documents, photos) |
| In-database snapshot schema | `backup_phase1_20261219`; `backup_phase2_<date>` is taken during deployment | Quick row-level comparison or repair after a migration. It is not a real backup, because it lives in the same database. |

**Do not restore a Supabase daily backup without a decision from the owner.** A restore replaces the whole project
and loses everything written after the backup.

## What the encrypted exports contain

**Database export:** one `supabase-<ref>-<UTC time>.tar.age` file, with a `.sha256` file beside it.
- Every public table, as exact Postgres row literals.
- Logins: `auth.users`, `auth.identities` and `auth.mfa_factors`. Passwords stay hashed.
- Storage bucket and file metadata.
- Recovery configuration:
  - migration history and a schema fingerprint;
  - table and function grants;
  - edge function versions;
  - secret **names**;
  - non-secret auth settings;
  - backup and PITR status.
- A manifest with row counts, checksums of every table, and the sha256 of every file.

**Storage export:** one `storage-<ref>-<UTC time>.tar.age` file, holding the content of every file in every bucket,
the bucket settings, and the size and sha256 of each file.

**Never included:** secret values, API keys, service keys, or SMTP, SMS or OAuth secrets. The plaintext is deleted as
soon as it is encrypted.

## Saving a backup permanently on your computer or external drive

### Method A (recommended): run the backup on your own computer

Production data then goes straight from Supabase to your machine. It never touches anyone else's storage.

1. **Install the tools once.**
   - Windows (PowerShell): `winget install Python.Python.3.12` and `winget install FiloSottile.age`
   - macOS: `brew install python age`
   - Linux: `sudo apt install python3 age`
2. **Get the scripts.** Download `backup_supabase.py`, `storage_backup.py`, `verify_backup.py` and
   `build_restore.py` from the repository folder `scripts/db-backup/` on GitHub (or clone the repository).
3. **Create a temporary Supabase access token.** In the Supabase dashboard: Account → Access Tokens → Generate new
   token. It gives full access to your account, so **delete it once the backup is done**.
4. **Run the database backup.** Write it straight to the external drive. You'll be asked twice for a passphrase:
   - Use a long one (at least 5 random words).
   - Store it in a password manager, not on the same drive. **Without it the backup cannot be opened.**

   Windows PowerShell (change `E:\zotkat-backups` to your drive):
   ```powershell
   $env:SUPABASE_PROJECT_REF="vklwvqixldlqhlpzeuqm"; $env:SUPABASE_ACCESS_TOKEN="<paste token here, in your terminal only>"
   python -I backup_supabase.py E:\zotkat-backups --passphrase
   ```
   macOS / Linux:
   ```bash
   SUPABASE_PROJECT_REF=vklwvqixldlqhlpzeuqm SUPABASE_ACCESS_TOKEN=<token> \
     python3 -I backup_supabase.py /Volumes/Backup/zotkat --passphrase
   ```
5. **Storage files** (only when there are files; there are 0 today). In the dashboard, go to Project Settings → API
   Keys and copy the secret key. Then:
   ```bash
   SUPABASE_URL=https://vklwvqixldlqhlpzeuqm.supabase.co SUPABASE_SECRET_KEY=<secret key> \
     python3 -I storage_backup.py backup <drive folder> --passphrase
   ```
6. **Check the files.**
   - `python3 -I verify_backup.py <file.tar.age> --passphrase` should end with `BACKUP VERIFIED`.
   - `python3 -I storage_backup.py verify <file.tar.age> --passphrase` should end with `STORAGE BACKUP VERIFIED`.
7. **Keep two copies:** the external drive plus one other place you control, such as a second drive kept elsewhere.
   Delete the access token (step 3). Clear the terminal history if the token was typed into it.

### Method B: Claude prepares the file and you download it (chosen 19 Dec 2026)

**1. Create your key pair on Windows, once.** In PowerShell:
```powershell
winget install --id FiloSottile.age            # then close and reopen PowerShell
mkdir $env:USERPROFILE\zotkat-keys
age-keygen -o $env:USERPROFILE\zotkat-keys\zotkat-backup.key
```
`age-keygen` prints `Public key: age1…`.
- Send Claude **only** that `age1…` line. It can only lock files, never open them.
- The `.key` file is your **private key**. Never send it, paste it or upload it.
- Copy the `.key` file to two USB drives kept in different places. Without it the backups cannot be opened.
- Optional: protect the key with a passphrase by keeping it inside an encrypted drive (for example BitLocker To Go).
- To print the public key again: `age-keygen -y $env:USERPROFILE\zotkat-keys\zotkat-backup.key`

**2. Claude makes the backup.** It contains the database export and the storage export, both encrypted to your
public key. Claude sends these files through the Claude app:
- `supabase-….tar.age` and `supabase-….tar.age.sha256`
- `storage-….tar.age` and `storage-….tar.age.sha256`
- `verify-backup.ps1` and `RESTORE.md` (these contain no data)

**3. Save all files** in one folder on your external drive, for example `E:\zotkat-backups\2026-12-19\`.

**4. Verify.** In PowerShell, in that folder:
```powershell
powershell -ExecutionPolicy Bypass -File .\verify-backup.ps1 -Backup .\supabase-<time>.tar.age -Key $env:USERPROFILE\zotkat-keys\zotkat-backup.key
powershell -ExecutionPolicy Bypass -File .\verify-backup.ps1 -Backup .\storage-<time>.tar.age  -Key $env:USERPROFILE\zotkat-keys\zotkat-backup.key
```
Each run ends with `BACKUP VERIFIED   confirmation code: xxxx-xxxx-xxxx-xxxx`. The decrypted copy is deleted
automatically. Send Claude the **two confirmation codes**. They are fingerprints and contain no data. Claude compares
them with the codes recorded when the backups were made.

**5. Keep a second copy** of the folder on another drive.

The encrypted files pass through the Claude app. They cannot be opened without your private key, which never
leaves your computer.

## Verification and restore test

`verify_backup.py <file> <key | --passphrase> [scratch_db]`:
1. checks the encrypted file's sha256;
2. decrypts it into a private temporary folder;
3. checks every file's sha256;
4. recomputes the row counts and checksums of all 40 tables;
5. with `scratch_db`: rebuilds a local database from the repository migrations up to the backup's migration,
   restores every public table, and compares the checksums inside PostgreSQL.

Never give it the production database. The plaintext is always deleted.

`scripts/phase2/rehearse.py <file> <key | --passphrase> <rollback.sql>` does the complete migration rehearsal from a
backup:
1. rebuilds production locally (rows, grants and schema checked against production);
2. applies Phase 2 and checks that IsiFleets' data and settings are unchanged;
3. generates the rollback, runs it and proves that schema and rows return exactly;
4. re-applies Phase 2.

It needs a local PostgreSQL of the same major version as production (17).

### Results, 19 Dec 2026, on PostgreSQL 17.12

| Test | Result |
|---|---|
| Database export of production (read-only) | 35 public tables, 3 logins, 0 files, migration 21 |
| Verification | 47 file checksums and 40 table checksums correct; all 35 public tables restored identically |
| Wrong key / one changed byte | Both refused |
| Storage export of production (read-only) | 3 buckets, 0 files; verified |
| Storage export test with sample files (nested folders, spaces, empty bucket) | All files restored byte-identical; a wrong key was refused |
| Full rehearsal from the export | Passed (see the deployment checklist) |

## Restoring (only with the owner's explicit approval)

1. **Stop writes.** Pause the Replit deployment, or show a maintenance message.
2. **Choose the source.**
   - A Supabase daily backup, for whole-project recovery within 7 days. The owner starts it in the dashboard:
     Database → Backups.
   - Or the encrypted export, as below.
3. **Bring the schema to the export's migration** (`manifest.json` → `_meta.last_migration`). To undo Phase 2, run
   `supabase/rollback/20261220000022_25_phase2_down.sql`.
4. **Restore the rows.** Decrypt the export. Put `public/*.rows.json` and a manifest in one folder, then run
   `python3 -I build_restore.py <folder>`. Run `restore.sql` as `postgres`.
   - It runs in one transaction.
   - It replaces every table, so records written after the backup are lost.
5. **Logins (only if auth was lost).** In a new project:
   - insert `auth/*.rows.json` in this order: users, identities, mfa_factors;
   - set the secrets named in `config/secret_names.json`;
   - redeploy the edge functions from the repository.
6. **Storage.** Recreate the buckets from the storage manifest, then upload `files/<bucket>/<path>` to the same paths.
7. **Check the result.** Compare the table checksums with the manifest. Then sign in, open the booking page and track
   a recent booking.
