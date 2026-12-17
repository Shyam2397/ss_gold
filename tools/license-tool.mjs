#!/usr/bin/env node
// Vendor-side SS Gold license signing tool. NOT shipped in the application:
// package.json "files"/"extraResources" do not include tools/, and the
// private key is loaded from an external path only.
//
// Usage:
//   node tools/license-tool.mjs keygen [--out <dir>]
//   node tools/license-tool.mjs sign --key <privateKey.pem> --payload <payload.json> [--out <license.lic>]
//
// payload.json example:
//   {
//     "licenseVersion": 1,
//     "licenseId": "SSG-2026-0001",
//     "customerName": "Customer Name",
//     "companyName": "Company Name",
//     "machineHash": "<64-hex sha256 of normalized MachineGuid - get from the customer's app fingerprint display>",
//     "issuedAt": "2026-12-16T00:00:00.000Z",
//     "licenseType": "lifetime"
//   }
//
// Private key resolution order for `sign`:
//   --key <path>  >  $SSG_LICENSE_PRIVATE_KEY_FILE  >  ~/.ssg/license-private-key.pem
// The key path must resolve OUTSIDE this repository - the tool refuses keys
// inside the repo so a private key can never be committed accidentally.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const licenseEngine = require(path.join(repoRoot, 'main', 'license.js'));

function fail(message) {
  console.error(`license-tool: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i++; }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function defaultKeyDir() {
  return process.env.SSG_LICENSE_KEY_DIR || path.join(os.homedir(), '.ssg');
}

function resolvePrivateKeyPath(explicit) {
  const candidate = explicit || process.env.SSG_LICENSE_PRIVATE_KEY_FILE || path.join(defaultKeyDir(), 'license-private-key.pem');
  const resolved = path.resolve(candidate);
  if (resolved === repoRoot || resolved.startsWith(repoRoot + path.sep)) {
    fail(`Refusing to use a private key inside the repository: ${resolved}`);
  }
  if (!fs.existsSync(resolved)) {
    fail(`Private key not found: ${resolved} (run "keygen" first or pass --key)`);
  }
  return resolved;
}

function cmdKeygen(args) {
  const outDir = path.resolve(args.out || defaultKeyDir());
  if (outDir === repoRoot || outDir.startsWith(repoRoot + path.sep)) {
    fail(`Refusing to write keys inside the repository: ${outDir}`);
  }
  const privPath = path.join(outDir, 'license-private-key.pem');
  const pubPath = path.join(outDir, 'license-public-key.pem');
  // Never silently overwrite an existing keypair - losing the private half of
  // an issued-key set would orphan every license signed with it.
  if (!args.force && (fs.existsSync(privPath) || fs.existsSync(pubPath))) {
    fail(`Keypair already exists in ${outDir}. Refusing to overwrite. ` +
      'Pass --force only if you intend to retire the existing keys.');
  }
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }));
  console.log(`Generated Ed25519 license keypair:`);
  console.log(`  private: ${privPath}  (KEEP SECRET - never commit, never ship)`);
  console.log(`  public:  ${pubPath}`);
  console.log('');
  console.log('The public key is picked up automatically by `yarn build`');
  console.log('(scripts/prepare-license-key.mjs reads ~/.ssg/license-public-key.pem');
  console.log(' or $SSG_LICENSE_PUBLIC_KEY_FILE). No source changes needed.');
}

function cmdSign(args) {
  if (!args.payload) fail('sign requires --payload <payload.json>');
  const payloadPath = path.resolve(args.payload);
  if (!fs.existsSync(payloadPath)) fail(`Payload file not found: ${payloadPath}`);
  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));

  const errors = licenseEngine.validatePayload(payload);
  if (errors.length > 0) fail(`Payload validation failed:\n- ${errors.join('\n- ')}`);

  const keyPath = resolvePrivateKeyPath(args.key === true ? undefined : args.key);
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
  const canonical = Buffer.from(licenseEngine.canonicalize(payload), 'utf8');
  const signature = crypto.sign(null, canonical, privateKey).toString('base64');
  const envelope = { payload, signature };

  const outPath = args.out ? path.resolve(args.out) : payloadPath.replace(/\.json$/i, '') + '.lic';
  fs.writeFileSync(outPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
  console.log(`Signed license written: ${outPath}`);
  console.log(`  licenseId: ${payload.licenseId}`);
  console.log(`  customer:  ${payload.customerName}`);
  console.log(`  machine:   ${payload.machineHash.slice(0, 16)}…`);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
if (command === 'keygen') cmdKeygen(args);
else if (command === 'sign') cmdSign(args);
else fail('Usage: license-tool.mjs <keygen|sign> [options]  (see file header)');
