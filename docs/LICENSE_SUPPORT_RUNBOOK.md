# SS Gold License — Support & Reactivation Runbook

Offline lifetime licenses, one active PC per customer. This document is the
vendor-side procedure for every license recovery scenario. It contains no
secrets — the private key never leaves the vendor key directory.

## Key material (vendor only)

| Item | Location | Notes |
|---|---|---|
| Production private key | `~/.ssg/license-private-key.pem` | **Secret. Never commit, copy, email, or ship.** |
| Production public key | `~/.ssg/license-public-key.pem` | Safe to handle; auto-embedded by `yarn build`. |
| Signing tool | `tools/license-tool.mjs` (repo, not shipped) | `keygen` / `sign` only. |

### Private-key backup & recovery procedure

1. **Primary**: `~/.ssg/license-private-key.pem` on the build machine
   (user profile — ACL'd to your account by Windows defaults).
2. **Encrypted offline backup (required)**: copy the PEM into an encrypted
   container — e.g. a VeraCrypt volume or an encrypted USB drive — and store
   it in a physically separate location (office safe / bank locker).
   Alternatively keep a printed/encrypted copy in a password manager
   "secure note" with a strong unique passphrase.
3. **Recovery drill (do once, then yearly)**: restore the backup to a temp
   dir, run `license-tool.mjs sign` with `--key <restored path>` on a test
   payload, and verify the signature with `license-public-key.pem`
   (`verifyEnvelope` accepts it). If verification fails, the backup is
   corrupt — re-export from primary immediately.
4. **If the private key is lost**: you cannot sign new licenses. Existing
   installs keep working (they verify with the public key already shipped),
   but every future activation/PC-change is impossible until you ship a new
   build with a **new** public key and re-issue licenses to all active
   customers. Treat the backup as critical infrastructure.
5. **If the private key leaks**: treat as compromised — generate a new
   keypair (`keygen --out <new dir>`), rebuild with the new public key,
   re-issue licenses for all active customers, and announce the transition
   window. There is no revocation list; speed of rotation is the mitigation.

## Issuance records (keep offline)

Maintain a simple register (spreadsheet / notebook) per license:

`licenseId | customerName | companyName | machineHash | issuedAt | notes`

This register is how support proves "this is the same customer" when
reactivating, and how you detect a second PC claiming the same license.

## Reactivation scenarios

All scenarios end the same way: **issue a new signed `.lic` for the new
machineHash**. There is no remote revocation — see "One-active-PC policy".

### 1. Windows reinstall (same PC)

- MachineGuid changes → old license fails with `machine-mismatch`.
- UserData is wiped by the OS reinstall anyway, so they see the activation
  window on first launch.
- Process: confirm identity (customer name, company, old licenseId, purchase
  record) → get the **new** machineHash shown on the activation screen →
  issue a replacement `.lic` with the same `licenseId` (or `…-R1`) →
  customer activates. Done.

### 2. PC replacement (customer got a new computer)

- Same as above: new PC shows a new machineHash on its activation screen.
- Confirm the old PC is retired (ask the customer to confirm, or note the
  old machineHash from your register).
- Issue replacement license bound to the new hash. Record `superseded`
  against the old machineHash in your register.

### 3. Motherboard replacement / hardware change

- MachineGuid lives in the OS registry, not the motherboard — a board swap
  usually keeps the same GUID, so the license typically keeps working.
- If the OS was also reinstalled (common with board swaps), treat as
  scenario 1.
- If a fingerprint mismatch appears on otherwise-unchanged hardware, check
  for registry tampering or a cloned image before reissuing — a mismatch is
  the system working as designed.

### 4. Lost license file (`.lic`)

- The license file itself is just the signed envelope; losing it is not a
  security problem as long as `license.json` still exists in userData.
- If the app still runs, **do nothing** — the stored license is what
  matters, not the original `.lic`.
- If userData was also lost (scenarios 1/2), reissue using the registered
  machineHash.
- If the customer needs the file again for records, you can re-send the
  original `.lic` — keep a copy in your issuance records folder.

### 5. Damaged userData (`%APPDATA%\SS Gold\` corrupted)

- If only `license.json` is damaged: the app shows a license error on next
  launch. Restore the file from your issued `.lic` copy (the `.lic` content
  IS the license file format — `license.json` stores the same envelope).
  Alternatively delete `license.json` and re-activate with the `.lic`.
- If the whole userData is damaged: reinstall/re-activate. Database files
  under `postgres-data/` may also be affected — follow the existing
  backup/restore runbook for data recovery; the license reactivates
  independently once userData is healthy.
- Note: `license.json` sits in the userData **root**, outside
  `postgres-data/` — database restores never touch it (verified: restore
  journals only swap `postgres-data` subdirectories).

### 6. Database restore onto the same licensed PC

- **No action needed.** Restore only swaps `postgres-data/` subdirectories;
  `license.json` in userData root is untouched and re-verified on every
  launch. The license survives restore, backup, and app reinstall
  (`deleteAppDataOnUninstall: false`).

## Vendor reissue process (checklist)

1. Verify customer identity: name, company, previous `licenseId`,
   purchase/installation record. For hardware claims, ask for a photo of the
   activation screen showing the **new** machineHash.
2. Create `payload.json` with the **new** `machineHash` (copy all other
   fields from the original; bump `licenseId` suffix e.g. `-R1` for traceability).
3. Sign: `node tools\license-tool.mjs sign --key %USERPROFILE%\.ssg\license-private-key.pem --payload payload.json --out <customer>.lic`
4. Deliver the `.lic` (email/USB/WhatsApp — fully offline).
5. Update the issuance register: new machineHash, reissue date, reason.
6. If the old PC may still be in use, apply the one-active-PC policy below.

## One-active-PC policy & offline revocation limitation

**Limitation (be honest with customers):** licenses are verified entirely
offline. Once a `.lic` is issued for a machineHash, the app on *that*
machine will keep working forever — there is no way to remotely disable it.
A copied `license.json` will not work on a different PC (machineHash
mismatch), but the original licensed PC cannot be "switched off" remotely.

**Policy:**

- One license = one active PC. Reissue for a new PC only after the customer
  confirms the old PC is retired/wiped.
- If a customer is found running the app on two PCs (e.g. both machineHashes
  appear in support tickets), the remedy is contract/support-level, not
  technical: the second PC was never legitimately licensed.
- For high-risk cases, keep the issued `.lic` files: if a key ever leaks,
  rotation + reissue is the only revocation mechanism (see key backup
  procedure).

## What the customer sees (error → meaning)

| Symptom | Meaning | Action |
|---|---|---|
| Activation window on launch | No valid license stored | Activate with `.lic` |
| "belongs to a different PC" | machineHash mismatch (new PC/OS reinstall) | Reactivation (this runbook) |
| "not genuine" | Bad signature — wrong/tampered file | Re-send genuine `.lic` |
| "cannot validate licenses" | Build shipped without production key | Escalate — wrong installer |
