# SS Gold License Activation — Vendor & Verification Guide

Offline, lifetime, single-machine licenses for SS Gold 2.4.x.
No cloud dependency, no recurring validation, no expiry.

## Components

| Piece | Location | Ships in installer? |
|---|---|---|
| License engine (verify/store) | `main/license.js` | Yes (inside `app.asar`) |
| Packaged startup gate + activation IPC | `main/licenseGate.js` | Yes |
| Activation window | `activation.html` + `activation-preload.js` | Yes |
| **Production** public key | `main/license-key.generated.js` (build-generated, gitignored) | Yes — public keys are safe to ship |
| Embedded **development** public key | `main/license.js` → `EMBEDDED_PUBLIC_KEY_PEM` | Yes, but packaged builds refuse to run on it |
| Vendor signing tool | `tools/license-tool.mjs` | **No** — `tools/` is not in `package.json` `files`/`extraResources` |
| Private signing key | Outside the repo (e.g. `~/.ssg/license-private-key.pem`) | **Never** |
| Stored license | `<userData>/license.json` | Per-install, ACL-protected |

## 1. Generate the vendor keypair (one-time, offline)

```powershell
node tools\license-tool.mjs keygen
# or to a specific external directory:
node tools\license-tool.mjs keygen --out D:\secure\ssg-keys
```

Produces:

- `license-private-key.pem` — **secret**. Store offline (encrypted drive /
  password manager / HSM export). The tool refuses to write keys inside the
  repository and refuses to *use* a private key inside the repository.
- `license-public-key.pem` — the **production** public key. Keep it outside
  the repo at `~/.ssg/license-public-key.pem` (or point
  `SSG_LICENSE_PUBLIC_KEY_FILE` at it at build time). It is embedded into
  the bundle at build time — see "Production key configuration" below.

For development, a throwaway dev keypair exists at `~/.ssg-dev-keys/` on the
build machine; its public half remains embedded in `main/license.js` as
`EMBEDDED_PUBLIC_KEY_PEM`. **Packaged builds refuse to run on the dev key**
(see below), so dev-signed licenses can never activate a release build.

## 1a. Production key configuration (build-time)

`yarn build` runs `scripts/prepare-license-key.mjs` before electron-builder.
It reads the production public key PEM from:

1. `SSG_LICENSE_PUBLIC_KEY_FILE` env var, or
2. `~/.ssg/license-public-key.pem`

and writes `main/license-key.generated.js` (gitignored, regenerated every
build). If no valid Ed25519 public key is found, **the build fails** — a
release can never ship with the development key.

As defence in depth, `main/license.js` also fails closed at runtime: in a
packaged build (`enforceProductionKey`), if only the embedded dev key is
present, every license check returns `production-key-required`.

`yarn dev` needs no key — the gate is skipped entirely when
`app.isPackaged === false`.

## 2. Issue a lifetime license

1. Get the customer's machine fingerprint: the app displays
   `machineHash` (SHA-256 of the normalized Windows MachineGuid) on the
   activation screen (Stage B). For Stage A tooling you can compute it with:

   ```powershell
   node -e "console.log(require('./main/license.js').getMachineFingerprint().machineHash)"
   ```

2. Create `payload.json`:

   ```json
   {
     "licenseVersion": 1,
     "licenseId": "SSG-2026-0001",
     "customerName": "Customer Name",
     "companyName": "Customer Company",
     "machineHash": "<64-hex from step 1>",
     "issuedAt": "2026-12-16T00:00:00.000Z",
     "licenseType": "lifetime"
   }
   ```

3. Sign it:

   ```powershell
   node tools\license-tool.mjs sign --key D:\secure\ssg-keys\license-private-key.pem --payload payload.json --out SSG-2026-0001.lic
   ```

4. Deliver `SSG-2026-0001.lic` to the customer (email / USB / WhatsApp —
   fully offline).

## 3. How verification works

- `.lic` file = JSON `{ "payload": {...}, "signature": "<base64>" }`.
- `signature` = Ed25519 over `canonicalize(payload)` — deterministic JSON
  with recursively sorted keys, identical bytes for signer and verifier.
- On activation and on **every** load, `main/license.js`:
  1. parses and validates required fields (`licenseVersion`, `licenseType:
     "lifetime"`, `licenseId`, `customerName`, `companyName`, `machineHash`,
     `issuedAt`),
  2. verifies the Ed25519 signature with the embedded public key,
  3. compares `payload.machineHash` to this PC's fingerprint,
  4. only then atomically stores/accepts `<userData>/license.json`
     (unique tmp name → fsync → `icacls` lockdown → rename, same pattern as
     `db-password`).
- Any failure returns `{ ok:false, code }` — fail closed, always.

## 4. Where the license lives

`<userData>/license.json` — i.e. `%APPDATA%\<app-name>\license.json`.
It survives app reinstalls (`deleteAppDataOnUninstall: false`) and database
backup/restore (restore only touches `postgres-data/`). It does **not**
survive an OS reinstall or a userData wipe — see reactivation below.

## 5. Keeping the private key secure

The production keypair lives at `~/.ssg/` on the build machine
(`license-private-key.pem` / `license-public-key.pem`). Full backup,
recovery-drill, leak-response, and reissue procedures are in
`docs/LICENSE_SUPPORT_RUNBOOK.md`. Summary:

- Never commit it, never copy it onto a customer machine or into the
  build tree, never paste it into tickets/chat.
- Keep an **encrypted offline backup** (VeraCrypt volume / encrypted USB /
  password-manager secure note) in a separate physical location, and run a
  sign+verify recovery drill at least yearly.
- If it leaks: new keypair → rebuild with new public key → re-issue all
  active licenses. There is no revocation list.

## 6. Customer reactivation

The full support workflow — Windows reinstall, PC replacement, motherboard
change, lost `.lic`, damaged userData, same-PC database restore, the vendor
reissue checklist, and the one-active-PC / no-remote-revocation policy —
lives in `docs/LICENSE_SUPPORT_RUNBOOK.md`.

## 7. Security limitations (read before release)

- **MachineGuid is not unspoofable.** It is readable/writable by admins and
  can be changed with registry edits or cloned disk images. It deters casual
  copying, not a determined attacker.
- **App patching.** A user can edit `app.asar` and bypass the check. Electron
  asar integrity raises the bar but is not a hard boundary. Accept this for
  the target market; do not store anything more sensitive behind the check.
- **No expiry enforcement needed** — `licenseType` is `lifetime`; there is
  deliberately no `expiresAt` field.
- **Fingerprint stability**: MachineGuid survives app reinstall and most
  hardware changes, but an OS reinstall produces a new GUID → reactivation
  required (by design).

## 8. Startup gate & development mode

Packaged startup sequence (`main.js`):

1. Single-instance lock (unchanged, still first).
2. `licenseGate.ensureLicensedForStartup()` — re-verifies the stored
   license from disk on **every** launch (`signature + machineHash +
   production-key guard`).
3. If invalid/missing → activation window (`activation.html`) opens; the
   user picks a `.lic` file via a **native** dialog. PostgreSQL, legacy
   migration, and the backend do **not** start until activation succeeds.
4. On success the gate re-reads and re-verifies `license.json` from disk,
   then the normal startup continues exactly once.

The renderer can only call `license-status`, `license-activate`, and
`license-continue` via `activation-preload.js`. It never supplies license
content or paths — the main process owns the file dialog, all validation,
signature verification, fingerprint comparison, and storage. Closing the
activation window without activating exits the app.

`yarn dev` (`app.isPackaged === false`) skips the gate entirely — no
license, no activation window, no PostgreSQL changes. `NODE_ENV` is never
consulted, so a packaged build cannot be bypassed by environment
variables.
