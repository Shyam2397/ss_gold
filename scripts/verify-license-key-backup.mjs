#!/usr/bin/env node
// Recovery-verification helper for the production license private-key backup.
//
// Purpose: after restoring license-private-key.pem from the encrypted offline
// backup into a TEMP folder, prove the restored key is the genuine production
// signing key WITHOUT exposing any key material.
//
// What it checks (in order, fail-fast):
//   1. Restored private key file exists, parses as an Ed25519 PKCS8 PEM, and
//      derives a public key BYTE-IDENTICAL to the production public key.
//      (This alone proves the backup is the real production key.)
//   2. The test license envelope parses, passes the real payload schema, and
//      its Ed25519 signature verifies under the production public key, using
//      the project's own verifyEnvelope() implementation.
//   3. Machine binding is reported separately: a drill license signed for a
//      dummy/other machineHash still proves key validity, so 'machine-mismatch'
//      is reported as SIGNATURE-OK, not failure.
//
// Safety: never prints key contents, signatures, or payload PII. Never writes
// anywhere except the --out report path if given. Never touches userData,
// never activates or stores a license.
//
// Usage:
//   node scripts/verify-license-key-backup.mjs \
//     --key <restored-private.pem> \
//     --envelope <test-license.lic> \
//     [--pubkey <production-public.pem>]   (default: ~/.ssg/license-public-key.pem)
//
// Exit codes: 0 = PASS, 1 = FAIL, 2 = usage/IO error before checks ran.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const licenseEngine = require(path.join(repoRoot, 'main', 'license.js'));

function fail(code, detail) {
  console.log(`RESULT: FAIL`);
  console.log(`CODE:   ${code}`);
  if (detail) console.log(`DETAIL: ${detail}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i++; }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.key || !args.envelope || args.key === true || args.envelope === true) {
  console.error('Usage: verify-license-key-backup.mjs --key <restored-private.pem> --envelope <test.lic> [--pubkey <prod-public.pem>]');
  process.exit(2);
}

const keyPath = path.resolve(args.key);
const envelopePath = path.resolve(args.envelope);
const pubPath = path.resolve(
  typeof args.pubkey === 'string' ? args.pubkey : path.join(os.homedir(), '.ssg', 'license-public-key.pem')
);

// --- Step 0: inputs exist -----------------------------------------------------
for (const [label, p] of [['restored private key', keyPath], ['license envelope', envelopePath], ['production public key', pubPath]]) {
  if (!fs.existsSync(p)) {
    console.log(`RESULT: FAIL`);
    console.log(`CODE:   missing-input`);
    console.log(`DETAIL: ${label} not found (path withheld)`);
    process.exit(1);
  }
}

// --- Step 1: restored private key derives the production public key ------------
let privateKey;
try {
  privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
} catch (_) {
  fail('key-unreadable', 'restored file is not a parseable PEM private key');
}
if (privateKey.asymmetricKeyType !== 'ed25519') {
  fail('key-wrong-type', `expected Ed25519, got ${privateKey.asymmetricKeyType}`);
}

let prodPublicKey;
try {
  prodPublicKey = crypto.createPublicKey(fs.readFileSync(pubPath, 'utf8'));
} catch (_) {
  fail('pubkey-unreadable', 'production public key file is not a parseable PEM');
}

const derivedPubDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const prodPubDer = prodPublicKey.export({ type: 'spki', format: 'der' });
if (!derivedPubDer.equals(prodPubDer)) {
  fail('key-mismatch', 'restored private key does NOT correspond to the production public key - backup is wrong or corrupt');
}
console.log('CHECK key-correspondence: PASS (restored private key derives the production public key)');

// --- Step 2: envelope signature via the real verifier --------------------------
let envelopeText;
try {
  envelopeText = fs.readFileSync(envelopePath, 'utf8');
} catch (_) {
  fail('envelope-unreadable', 'could not read license envelope');
}

const parsed = licenseEngine.parseLicenseText(envelopeText);
if (!parsed.ok) {
  fail(`envelope-${parsed.code}`, 'license envelope failed parsing/schema checks');
}

// Use this machine's real fingerprint so a correctly-bound drill license also
// passes machine-mismatch; a license bound elsewhere reports machine-mismatch,
// which still proves signature validity (checked before binding in verifyEnvelope).
const fingerprint = licenseEngine.getMachineFingerprint();
const expectedMachineHash = fingerprint.ok ? fingerprint.machineHash : '0'.repeat(64);

const prodPem = fs.readFileSync(pubPath, 'utf8');
const verified = licenseEngine.verifyEnvelope(parsed.envelope, {
  publicKey: prodPem,
  expectedMachineHash,
});

if (verified.ok) {
  console.log('CHECK envelope-signature: PASS');
  console.log('CHECK machine-binding:   PASS (bound to this machine)');
  console.log('RESULT: PASS');
  process.exit(0);
}

if (verified.code === 'machine-mismatch') {
  // verifyEnvelope checks signature BEFORE machine binding, so reaching
  // machine-mismatch proves the signature is genuine under the production key.
  console.log('CHECK envelope-signature: PASS');
  console.log('CHECK machine-binding:   SKIP (envelope bound to a different machine - expected for a drill license)');
  console.log('RESULT: PASS');
  process.exit(0);
}

fail(`envelope-${verified.code}`, 'license envelope failed verification under the production public key');
