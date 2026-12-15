# SS Gold — Database Backup & Restore Runbook

For support engineers. Golden rules first:

1. **Never delete or rename the live data directory by hand while SS Gold is running.**
2. **Never share `db-password` or any `.env` file** — not by screenshot, copy, or upload.
3. **Backups contain full customer data.** Treat `.dump` files like the database itself.
4. A restore only *switches* to the restored data after verification. The previous
   database directory is always preserved alongside — nothing is overwritten in place.

---

## 1. Where everything lives

| What | Location |
|---|---|
| Bundled PostgreSQL binaries | `<install>\resources\postgres\` (`bin\`, `lib\`, `share\`, `LICENSE\`) |
| **Live customer database** | `%APPDATA%\SS Gold\postgres-data\18\` (versioned by PG major) |
| Previous database (after a restore switch) | `%APPDATA%\SS Gold\postgres-data\18.pre-restore-<timestamp>\` |
| Prepared (not-yet-switched) clusters | `%APPDATA%\SS Gold\postgres-data-restore-<timestamp>\` |
| **Backups** | `%APPDATA%\SS Gold\db-backups\` — `manual-backup-*.dump` (+ `.json` sidecar), `pre-migration-*.dump`, `pre-bundled-migration-*.dump` |
| Database password (per install) | `%APPDATA%\SS Gold\db-password` — **secret, never collect this file** |
| Connection record (port only, no secrets) | `%APPDATA%\SS Gold\db-connection.json` |
| Mode marker (bundled vs legacy external) | `%APPDATA%\SS Gold\db-mode.json` |
| App log | `%APPDATA%\SS Gold\logs\main.log` |
| Legacy external database (pre-migration installs only) | wherever the customer's own PostgreSQL installation put it — SS Gold never deletes it |

The installer and uninstaller never touch `userData`. Uninstalling SS Gold leaves
all of the above in place.

## 2. Create and verify a backup (customer action)

1. Sign in as **Administrator** → Settings → **Database** tab.
2. Click **Create Backup**. Wait for “Backup created and verified”.
3. The backup appears in the history list with a **Verified** badge, company name,
   date, app/PG versions and size. Keep the latest 10 *verified manual* backups;
   older verified manual backups are pruned automatically **only after** a newer
   verified one exists. Pre-migration/pre-upgrade backups are never auto-deleted,
   and neither is anything unverified or incomplete.

Manual equivalent (bundled binaries, password from `db-password` — never type it
into a shared terminal transcript):

```
resources\postgres\bin\pg_dump.exe -h 127.0.0.1 -p <port from db-connection.json> ^
  -U ss_gold -d gold_testing -Fc -f manual-backup-<timestamp>.dump
resources\postgres\bin\pg_restore.exe --list manual-backup-<timestamp>.dump
```

## 3. Restore a backup safely (customer action)

1. Settings → Database. Check the row’s **company name, date and versions** — stop
   if they are not this customer’s.
2. Click **Restore**, read the warning, confirm. The flow is:
   verify SHA-256 + manifest → restore into an **isolated prepared cluster** →
   compare counts/financial totals/token list against the manifest → only then
   stop the app, swap data directories (previous preserved beside the new one),
   and restart.
3. If anything fails verification, the active database is **not** switched and
   nothing is overwritten. Report the exact on-screen error to support.

Manual equivalent is *not* recommended for customers — refer to support.

## 4. `db-password` missing or corrupt

Symptoms: app refuses to start at the PostgreSQL step; log says the password file
is missing/empty/corrupt **but an initialized cluster depends on it**.

- The app deliberately does **not** invent a replacement password — that would
  silently lock everyone out of the existing cluster.
- Recovery options, in order:
  1. Restore `db-password` from the customer's backup/safe copy (it must be the
     original 96-hex-character file).
  2. If no copy exists, support procedure: stop SS Gold fully, temporarily set
     `pg_hba.conf` local/host trust **only on loopback**, start the cluster,
     `ALTER USER ss_gold PASSWORD '<new-random>'`, set the same value into a
     fresh `db-password` file (ACL-restricted), restart PostgreSQL normally,
     restore SCRAM lines in `pg_hba.conf`, restart the app. Test the login
     before handing the machine back. Never commit the new password anywhere.

## 5. Interrupted migration or restore

- **Interrupted app upgrade / migration:** the pre-migration dump in
  `db-backups\` (created before anything was applied) is the recovery point.
  The app refuses to start on a half-migrated schema rather than limp on.
  Restore per §3 (or manually with `pg_restore` into a scratch database first
  to inspect), then relaunch.
- **Interrupted restore:** the active database was not switched (switch happens
  last, after verification). Prepared clusters sit in
  `postgres-data-restore-<timestamp>\`; after confirming the active app works,
  they can be deleted manually. A `18.pre-restore-<timestamp>` folder is the
  *previous live database* — keep it until the customer confirms the restored
  data, then it can be archived/deleted by support.
- **Power loss during PostgreSQL operation:** PostgreSQL WAL recovery runs
  automatically on next start; just relaunch SS Gold.

## 6. Before reinstalling or upgrading (data preservation checklist)

1. Settings → Database → **Create Backup**; confirm **Verified**.
2. Copy the `.dump` **and** its `.json` sidecar somewhere outside the PC
   (pendrive/cloud) if the shop PC itself is being replaced.
3. Note the company name shown in the backup history — use it to confirm identity
   after any restore.
4. Reinstall/upgrade freely: installer and uninstaller never delete `userData`.
   On first launch, bundled mode adopts the existing cluster in
   `postgres-data\18\` automatically after identity verification.

## 7. Safe diagnostics (collecting logs without leaking secrets)

Collect: `%APPDATA%\SS Gold\logs\main.log`, the on-screen error text, app version
(Settings → About), and the *names* (not contents) of files in `db-backups\`.

**Never collect or transmit:** `db-password`, `jwt-secret`, any `.env`, `.dump`
files, or screenshots showing connection strings. If a log line ever contains a
password-like token, treat the file as compromised and rotate `db-password`
per §4 before sharing further.

## 8. Application cannot start — triage order

1. Read `logs\main.log` tail for the first `[Startup]` / `[Migrations]` /
   `[BundledPostgres]` error.
2. **“migration is blocked … credentials”** → legacy DB credentials needed (§3
   support-assisted path); do not create an empty database to "make it work".
3. **“identity could not be verified”** → a PostgreSQL process is running but is
   not provably this install’s cluster. Do not kill anything by port. Check
   `postgres-data\18\postmaster.pid` age, confirm with support.
4. **Password file errors** → §4.
5. **Port already in use** → close other SS Gold/PostgreSQL instances only with
   the shop's knowledge; the app itself scans for a free port and never kills
   foreign processes.
6. Still stuck → preserve `postgres-data\`, `db-backups\`, `db-password`
   (existence only), and `logs\` exactly as-is and escalate with §7 material.
