# Zotkat Mobility — Phase 2 production deployment checklist

**Status: awaiting the owner's approval. Nothing below has been run on production.**
Target: production project `isidispatch` (`vklwvqixldlqhlpzeuqm`), currently at migration 21 (Phase 1).

## A. Pre-conditions (verified 19 Dec 2026)

| # | Check | Result |
|---|---|---|
| A1 | Supabase Pro active; daily backups available | ✅ 7 completed physical backups, latest 18 Dec 19:10 UTC |
| A2 | Compute size | ✅ Micro (Pro default): 60 connections, 15 in use, database 19 MB |
| A3 | Database and services healthy | ✅ All services healthy; no long queries, invalid indexes or idle slots |
| A4 | Phase 1 intact | ✅ 1 operator (IsiFleets); 0 records without an operator; all roles have memberships; 25 guards |
| A5 | Production schema equals the repository at migration 21 | ✅ 254 functions, policies and triggers identical; migration history identical |
| A6 | Database tests, PostgreSQL 16 and **17.12** (production's version) | ✅ 462/462 checks on each |
| A7 | Browser regression tests | ✅ journey 20, pricing 13, driver selection 17, payments 13 |
| A8 | Rehearsal from today's production export on PostgreSQL 17.12 (`scripts/phase2/rehearse.py`) | ✅ Passed (details below) |
| A9 | Rollback regenerated from production's real grants and verified | ✅ `supabase/rollback/20261220000022_25_phase2_down.sql` |
| A10 | Encrypted export and storage export tested on production (read-only) | ✅ Verified and restore-tested |
| A11 | No paid service enabled; spend cap untouched; no PITR | ✅ |

**Rehearsal details (A8):**
- Production rebuilt locally: rows, grants and schema all checked against production.
- Migrations 22–25 applied.
- Business data unchanged in 30 tables. IsiFleets' 33 settings kept. Booking prefix `IF`. 25 isolation policies.
  0 platform staff.
- No TRUNCATE rights left for the API roles.
- The rollback returns the schema exactly and the rows exactly. The only changes are 49 audit rows recording the
  change and the IsiFleets `updated_at` timestamp.
- Re-applying Phase 2 after the rollback gives an identical schema.

## B. Owner actions before the window

| # | Action | Who |
|---|---|---|
| B1 | **Approve this checklist** | Owner |
| B2 | Choose how the pre-migration backup reaches your drive: Method A (run on your computer) or Method B (Claude encrypts to your public key and you download). See `BACKUP-RESTORE.md`. | Owner |
| B3 | Pick a quiet window (few bookings). Expected duration about 30 minutes, with about 5 minutes of possible disruption for signed-in staff. | Owner |
| B4 | Optional: tell IsiFleets staff that they will be asked to sign in again after the update | Owner |

## C. Deployment steps (in order)

**Before the change:**
1. **Fresh backups.**
   - An encrypted database export and a storage export, saved to your drive (B2) and verified.
   - Record the time of the latest Supabase daily backup.
2. **In-database snapshot.** Copy every public table into a new schema, `backup_phase2_<date>`, closed to the API.
   Check its row counts against the export manifest.
3. **Last drift check.** Re-run `rehearse.py` on the export from step 1.
   - It must pass.
   - The rollback it generates must equal the committed one. If production changed, the regenerated rollback is
     used and committed.

**The change:**

4. **Apply migrations 22–25** one at a time, each in its own transaction, and record them in the migration history.
5. **Deploy the 4 changed edge functions** right after step 4: `admin-users`, `fare-quote`, `driver-apply`,
   `payments`. `fuel-price-sync` is unchanged.
6. **Publish the web app** (Replit) from the branch. The new app needs the new database, so it goes last.

**Check production:**

7. **Database checks:**
   - 0 records without an operator; prefix `IF`; 25 isolation policies;
   - IsiFleets' settings identical; memberships match profiles;
   - 0 platform staff; no TRUNCATE rights for the API roles;
   - business-row checksums equal the step-1 export.
8. **App checks:**
   - the public booking page shows IsiFleets with its prices;
   - tracking of a recent booking (`IF-POM-…`) works;
   - an admin sign-in sees all bookings and locations;
   - Settings shows staff and settings;
   - the driver app signs in and goes online;
   - the payments page loads;
   - the Security page can enrol MFA.
9. **Watch** errors and the audit log for 24 hours.

**After the deployment, separately approved:**

10. Confirm the verified platform-owner login. Then run `platform_bootstrap_owner(<email>)` and enrol MFA.

**Between steps 4 and 6 (a few minutes):** signed-in staff may see errors until the new app is published. Customers
can still book: the old edge functions keep working with the new database. Checked on the rehearsal: the old quote
call and the old payment-setting read both succeed. Don't add or change staff during
this window.

## D. Rollback plan

| Situation | Action |
|---|---|
| A step in C4 fails | The failed migration's transaction rolls back by itself. Run the Phase 2 rollback for anything already applied, then stop. |
| Checks in C7 or C8 fail | 1. Republish the previous web app version on Replit.<br>2. Redeploy the 4 edge functions from commit `38ce9fa`.<br>3. Run `supabase/rollback/20261220000022_25_phase2_down.sql` (one transaction).<br>4. Check with the step-1 checksums. |
| Data damaged | Restore rows from the snapshot (C2) or the export (C1), as described in `BACKUP-RESTORE.md`. A Supabase daily backup restore is the last resort and needs your decision. |

The rollback refuses to run once a second operator has data.

## E. Remaining blockers and open items

| # | Item | Blocks deployment? |
|---|---|---|
| E1 | Your approval of this checklist (B1) | **Yes** |
| E2 | Pre-migration backup saved to your drive: method chosen (B2) | **Yes** (taken during the window) |
| E3 | Deployment window chosen (B3) | **Yes** |
| E4 | Verified platform-owner login confirmed | No. It blocks only step C10. |
| E5 | PITR not enabled | No. The 7 daily backups plus your encrypted copy are the recovery path. Consider PITR when paying operators depend on the platform (about US$100/month, needs approval). |
| E6 | IsiFleets branding still in shared screens; MFA reset tooling; domains not configured | No. These are Phase 3 items. |
| E7 | Micro compute | No, enough for current load. Revisit before onboarding operators. |
