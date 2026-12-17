const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { applyWindowsAcl } = require('./database');

// Offline lifetime-license engine (Stage A: core verification/storage only -
// no UI, no IPC, no startup wiring yet).
//
// Design:
//  - A .lic file is a JSON envelope { payload, signature }.
//  - payload is a versioned object (see REQUIRED fields below); signature is
//    base64 Ed25519 over canonicalize(payload) - a deterministic JSON form with
//    recursively sorted keys, so signer and verifier always produce identical
//    bytes regardless of key order or whitespace.
//  - The PRIVATE signing key never ships. Only the public key below is
//    embedded. It is a DEVELOPMENT key: replace with the production public key
//    at release (see docs/LICENSE_ACTIVATION.md).
//  - Machine binding uses the Windows MachineGuid registry value, normalized
//    (trim + lowercase) then SHA-256 hashed. MachineGuid is stable across app
//    reinstalls but NOT unspoofable and NOT stable across OS reinstalls or
//    some hardware/firmware changes - documented limitation, see the doc.
//  - Everything fails closed: missing/malformed/tampered/mismatched licenses
//    all produce { ok:false } / { licensed:false } with a reason code.
//  - This module is Electron-free: callers pass userDataDir explicitly, so it
//    works identically in packaged main, dev main, and plain-node tests.

const LICENSE_VERSION = 1;
const LICENSE_TYPE = 'lifetime';
const LICENSE_FILENAME = 'license.json';
const MACHINE_HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_LICENSE_BYTES = 64 * 1024;

// DEVELOPMENT PUBLIC KEY - NOT a production key. The matching private key is
// deliberately NOT in this repository (kept outside the repo per
// docs/LICENSE_ACTIVATION.md). Replace this constant with the production
// public key at release; licenses signed by any other key will fail closed.
const EMBEDDED_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEASjqadGOUEirFKQtZ4V9lvRJ5H46QlM7H3smaul0qS/8=
-----END PUBLIC KEY-----
`;

// Production public key, generated at build time by
// scripts/prepare-license-key.mjs into main/license-key.generated.js
// (gitignored - it is regenerated on every build, never committed).
// Resolution order: explicit option (tests/tools) > generated build key >
// embedded development key. A packaged build with only the dev key fails
// closed when enforceProductionKey is set (see verifyEnvelope).
let GENERATED_PUBLIC_KEY_PEM = null;
try {
  GENERATED_PUBLIC_KEY_PEM = require('./license-key.generated.js');
} catch (_) {
  GENERATED_PUBLIC_KEY_PEM = null;
}

function keySourceFor(publicKeyOption) {
  if (publicKeyOption !== undefined) return { pem: publicKeyOption, isDevelopmentKey: false, source: 'explicit' };
  if (GENERATED_PUBLIC_KEY_PEM) return { pem: GENERATED_PUBLIC_KEY_PEM, isDevelopmentKey: false, source: 'generated-build-key' };
  return { pem: EMBEDDED_PUBLIC_KEY_PEM, isDevelopmentKey: true, source: 'embedded-development-key' };
}

function getKeyInfo() {
  const { isDevelopmentKey, source } = keySourceFor(undefined);
  return { isDevelopmentKey, source };
}

// Deterministic JSON: object keys sorted recursively, no whitespace. Both the
// vendor signer and this verifier call canonicalize() so the signed bytes are
// identical on every platform.
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

// --- Machine fingerprint -----------------------------------------------------

// Reads HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid via `reg query`
// (argument array, no shell). Returns { ok, machineHash } - never throws.
function getMachineFingerprint() {
  try {
    if (process.platform !== 'win32') {
      return { ok: false, code: 'unsupported-platform', message: 'Machine fingerprint is only implemented for Windows.' };
    }
    const stdout = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }
    );
    const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(stdout);
    if (!match) {
      return { ok: false, code: 'machine-guid-missing', message: 'MachineGuid value not found in registry.' };
    }
    const machineGuid = match[1].trim().toLowerCase();
    if (!machineGuid) {
      return { ok: false, code: 'machine-guid-missing', message: 'MachineGuid value is empty.' };
    }
    const machineHash = crypto.createHash('sha256').update(machineGuid, 'utf8').digest('hex');
    return { ok: true, machineGuid, machineHash };
  } catch (err) {
    return { ok: false, code: 'machine-guid-unavailable', message: `Could not read MachineGuid: ${err.message}` };
  }
}

// --- License payload -----------------------------------------------------------

const fail = (code, message, extra = {}) => ({ ok: false, licensed: false, code, message, ...extra });

function validatePayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['payload is not an object'];
  }
  if (payload.licenseVersion !== LICENSE_VERSION) {
    errors.push(`licenseVersion must be ${LICENSE_VERSION} (got ${JSON.stringify(payload.licenseVersion)})`);
  }
  if (payload.licenseType !== LICENSE_TYPE) {
    errors.push(`licenseType must be "${LICENSE_TYPE}" (got ${JSON.stringify(payload.licenseType)})`);
  }
  for (const field of ['licenseId', 'customerName', 'companyName', 'machineHash', 'issuedAt']) {
    if (typeof payload[field] !== 'string' || payload[field].length === 0) {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  if (typeof payload.customerName === 'string' && payload.customerName.length > 200) {
    errors.push('customerName exceeds 200 characters');
  }
  if (typeof payload.companyName === 'string' && payload.companyName.length > 200) {
    errors.push('companyName exceeds 200 characters');
  }
  if (typeof payload.machineHash === 'string' && !MACHINE_HASH_PATTERN.test(payload.machineHash)) {
    errors.push('machineHash must be a 64-char lowercase hex SHA-256 digest');
  }
  if (typeof payload.issuedAt === 'string' && Number.isNaN(Date.parse(payload.issuedAt))) {
    errors.push('issuedAt is not a parseable date');
  }
  return errors;
}

// The public view of a verified license - excludes the signature bytes.
function publicLicense(payload) {
  return {
    licenseVersion: payload.licenseVersion,
    licenseId: payload.licenseId,
    customerName: payload.customerName,
    companyName: payload.companyName,
    machineHash: payload.machineHash,
    issuedAt: payload.issuedAt,
    licenseType: payload.licenseType,
  };
}

// --- Envelope parsing / verification -------------------------------------------

// Parses .lic text (JSON { payload, signature }). Never throws.
function parseLicenseText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return fail('malformed-license', 'License content is empty.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_LICENSE_BYTES) {
    return fail('malformed-license', 'License file is too large.');
  }
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (err) {
    return fail('malformed-license', `License file is not valid JSON: ${err.message}`);
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return fail('malformed-license', 'License envelope is not an object.');
  }
  if (!envelope.payload || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)) {
    return fail('malformed-license', 'License envelope is missing a payload object.');
  }
  if (typeof envelope.signature !== 'string' || envelope.signature.length === 0) {
    return fail('malformed-license', 'License envelope is missing a signature.');
  }
  return { ok: true, envelope };
}

function resolvePublicKey(publicKeyOption) {
  return crypto.createPublicKey(keySourceFor(publicKeyOption).pem);
}

// Verifies signature over the canonical payload, then binds to THIS machine.
// Order matters: signature first (proves vendor origin), fingerprint second.
function verifyEnvelope(envelope, { publicKey, expectedMachineHash, enforceProductionKey } = {}) {
  const errors = validatePayload(envelope.payload);
  if (errors.length > 0) {
    return fail('invalid-payload', `License payload failed validation: ${errors.join('; ')}`, { errors });
  }

  // Release guard: a packaged build running on the embedded DEVELOPMENT key
  // must fail closed - dev-signed licenses are never acceptable in production.
  if (enforceProductionKey && publicKey === undefined && keySourceFor(undefined).isDevelopmentKey) {
    return fail('production-key-required', 'This build does not contain a production license key.');
  }

  let key;
  try {
    key = resolvePublicKey(publicKey);
  } catch (err) {
    return fail('key-error', `Public key could not be loaded: ${err.message}`);
  }

  let signatureOk = false;
  try {
    const canonical = Buffer.from(canonicalize(envelope.payload), 'utf8');
    const signature = Buffer.from(envelope.signature, 'base64');
    if (signature.length === 0) return fail('invalid-signature', 'License signature is empty or not base64.');
    signatureOk = crypto.verify(null, canonical, key, signature);
  } catch (err) {
    return fail('invalid-signature', `Signature verification error: ${err.message}`);
  }
  if (!signatureOk) {
    return fail('invalid-signature', 'License signature does not match the payload (tampered or wrong key).');
  }

  if (envelope.payload.machineHash !== expectedMachineHash) {
    return fail('machine-mismatch', 'License was issued for a different machine.');
  }

  return { ok: true, payload: envelope.payload, license: publicLicense(envelope.payload) };
}

// --- Atomic storage ------------------------------------------------------------

function licensePathFor(userDataDir) {
  return path.join(path.resolve(userDataDir), LICENSE_FILENAME);
}

// Same atomic-write + Windows ACL pattern as db-password (writePasswordAtomically
// in database.js): unique tmp name, fsync, restrictive ACL, rename.
function writeLicenseAtomically(licensePath, contents) {
  const tmpPath = `${licensePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, contents, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    applyWindowsAcl(tmpPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw new Error(`Failed to apply Windows ACL to license file: ${err.message}`);
  }
  fs.renameSync(tmpPath, licensePath);
}

// Activates a license from .lic text: parse -> fingerprint -> verify -> store.
// Returns { ok:true, license } or { ok:false, licensed:false, code, message }.
// Never throws for expected failure modes.
function activateLicense(userDataDir, licenseText, options = {}) {
  try {
    const parsed = parseLicenseText(licenseText);
    if (!parsed.ok) return parsed;

    const fingerprint = getMachineFingerprint();
    if (!fingerprint.ok) return fingerprint;

    const verified = verifyEnvelope(parsed.envelope, {
      publicKey: options.publicKey,
      expectedMachineHash: fingerprint.machineHash,
      enforceProductionKey: options.enforceProductionKey === true,
    });
    if (!verified.ok) return verified;

    const licensePath = licensePathFor(userDataDir);
    fs.mkdirSync(path.dirname(licensePath), { recursive: true });
    const stored = `${JSON.stringify(parsed.envelope, null, 2)}\n`;
    writeLicenseAtomically(licensePath, stored);
    return { ok: true, licensed: true, license: verified.license, licensePath };
  } catch (err) {
    return fail('io-error', `Failed to store license: ${err.message}`);
  }
}

// Loads and re-verifies the stored license on every call - the on-disk file is
// never trusted without a fresh signature + fingerprint check.
function loadStoredLicense(userDataDir, options = {}) {
  const licensePath = licensePathFor(userDataDir);
  let text;
  try {
    text = fs.readFileSync(licensePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fail('no-license-file', 'No license file found on this installation.');
    return fail('io-error', `Could not read license file: ${err.message}`);
  }

  const parsed = parseLicenseText(text);
  if (!parsed.ok) return parsed;

  const fingerprint = getMachineFingerprint();
  if (!fingerprint.ok) return fingerprint;

  const verified = verifyEnvelope(parsed.envelope, {
    publicKey: options.publicKey,
    expectedMachineHash: fingerprint.machineHash,
    enforceProductionKey: options.enforceProductionKey === true,
  });
  if (!verified.ok) return verified;

  return { ok: true, licensed: true, license: verified.license, licensePath };
}

module.exports = {
  LICENSE_VERSION,
  LICENSE_TYPE,
  LICENSE_FILENAME,
  canonicalize,
  getMachineFingerprint,
  validatePayload,
  publicLicense,
  parseLicenseText,
  verifyEnvelope,
  activateLicense,
  loadStoredLicense,
  licensePathFor,
  getKeyInfo,
  // Exported for the vendor signing tool and tests.
  _internals: { EMBEDDED_PUBLIC_KEY_PEM },
};
