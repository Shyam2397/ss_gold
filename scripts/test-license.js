// Stage A license-engine tests. Disposable temp dirs only; generates an
// ephemeral Ed25519 keypair per run (no real keys, nothing committed).
// Run: node scripts/test-license.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  canonicalize,
  getMachineFingerprint,
  parseLicenseText,
  verifyEnvelope,
  activateLicense,
  loadStoredLicense,
} = require('../main/license.js');

let pass = 0;
let failCount = 0;
const ok = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS  ${label}${extra ? '  ->  ' + extra : ''}`); }
  else { failCount++; console.log(`FAIL  ${label}${extra ? '  ->  ' + extra : ''}`); }
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const OTHER = crypto.generateKeyPairSync('ed25519');
const otherPublicKeyPem = OTHER.publicKey.export({ type: 'spki', format: 'pem' });

const fingerprint = getMachineFingerprint();
ok('machine fingerprint readable on this host', fingerprint.ok === true, fingerprint.code || '');
const machineHash = fingerprint.machineHash;

function signPayload(payload, keyPem = privateKeyPem) {
  const key = crypto.createPrivateKey(keyPem);
  const sig = crypto.sign(null, Buffer.from(canonicalize(payload), 'utf8'), key).toString('base64');
  return JSON.stringify({ payload, signature: sig });
}

const basePayload = () => ({
  licenseVersion: 1,
  licenseId: 'SSG-TEST-0001',
  customerName: 'Test Customer',
  companyName: 'Test Company',
  machineHash,
  issuedAt: '2026-12-16T00:00:00.000Z',
  licenseType: 'lifetime',
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-license-test-'));
const userData = path.join(tmpRoot, 'userData');
fs.mkdirSync(userData, { recursive: true });

// ---------- canonicalization determinism ----------
{
  const a = { b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } };
  const b = { a: { c: 'x', d: [3, { y: 2, z: 1 }] }, b: 1 };
  ok('canonicalize is key-order independent', canonicalize(a) === canonicalize(b));
}

// ---------- parse ----------
{
  const r = parseLicenseText('not json');
  ok('malformed JSON rejected', r.ok === false && r.code === 'malformed-license');
  const r2 = parseLicenseText(JSON.stringify({ payload: basePayload() }));
  ok('missing signature rejected', r2.ok === false && r2.code === 'malformed-license');
  const r3 = parseLicenseText('');
  ok('empty license rejected', r3.ok === false);
}

// ---------- verifyEnvelope ----------
{
  const env = JSON.parse(signPayload(basePayload()));
  const r = verifyEnvelope(env, { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('valid signature + matching fingerprint', r.ok === true && r.license.licenseId === 'SSG-TEST-0001');

  const wrongMachine = verifyEnvelope(env, { publicKey: publicKeyPem, expectedMachineHash: 'a'.repeat(64) });
  ok('wrong PC fingerprint -> machine-mismatch', wrongMachine.ok === false && wrongMachine.code === 'machine-mismatch');

  // Tamper: change customerName after signing (re-serialize without re-signing)
  const tampered = JSON.parse(signPayload(basePayload()));
  tampered.payload.customerName = 'Mallory';
  const r2 = verifyEnvelope(tampered, { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('modified customerName -> invalid-signature', r2.ok === false && r2.code === 'invalid-signature');

  const tampered2 = JSON.parse(signPayload(basePayload()));
  tampered2.payload.companyName = 'Other Co';
  const r3 = verifyEnvelope(tampered2, { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('modified companyName -> invalid-signature', r3.ok === false && r3.code === 'invalid-signature');

  const tampered3 = JSON.parse(signPayload(basePayload()));
  tampered3.payload.machineHash = 'b'.repeat(64);
  const r4 = verifyEnvelope(tampered3, { publicKey: publicKeyPem, expectedMachineHash: 'b'.repeat(64) });
  ok('modified machineHash -> invalid-signature', r4.ok === false && r4.code === 'invalid-signature');

  const wrongKey = signPayload(basePayload(), OTHER.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const r5 = verifyEnvelope(JSON.parse(wrongKey), { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('signature from wrong key -> invalid-signature', r5.ok === false && r5.code === 'invalid-signature');

  const badSig = JSON.parse(signPayload(basePayload()));
  badSig.signature = Buffer.alloc(64, 7).toString('base64');
  const r6 = verifyEnvelope(badSig, { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('random signature -> invalid-signature', r6.ok === false && r6.code === 'invalid-signature');

  for (const field of ['licenseVersion', 'licenseId', 'customerName', 'companyName', 'machineHash', 'issuedAt', 'licenseType']) {
    const p = basePayload();
    delete p[field];
    const text = signPayload(p);
    const r7 = verifyEnvelope(JSON.parse(text), { publicKey: publicKeyPem, expectedMachineHash: machineHash });
    ok(`missing ${field} -> invalid-payload`, r7.ok === false && r7.code === 'invalid-payload');
  }

  const wrongType = basePayload(); wrongType.licenseType = 'subscription';
  const r8 = verifyEnvelope(JSON.parse(signPayload(wrongType)), { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('non-lifetime licenseType rejected', r8.ok === false && r8.code === 'invalid-payload');

  const wrongVer = basePayload(); wrongVer.licenseVersion = 2;
  const r9 = verifyEnvelope(JSON.parse(signPayload(wrongVer)), { publicKey: publicKeyPem, expectedMachineHash: machineHash });
  ok('unknown licenseVersion rejected', r9.ok === false && r9.code === 'invalid-payload');
}

// ---------- activateLicense / loadStoredLicense ----------
{
  const missing = loadStoredLicense(userData, { publicKey: publicKeyPem });
  ok('missing license file -> no-license-file', missing.ok === false && missing.code === 'no-license-file');

  const badText = activateLicense(userData, 'garbage{', { publicKey: publicKeyPem });
  ok('activate with malformed text fails closed', badText.ok === false && badText.code === 'malformed-license');

  const validText = signPayload(basePayload());
  const act = activateLicense(userData, validText, { publicKey: publicKeyPem });
  ok('activate valid license', act.ok === true && act.licensed === true);
  ok('license.json written', fs.existsSync(path.join(userData, 'license.json')));

  const loaded = loadStoredLicense(userData, { publicKey: publicKeyPem });
  ok('stored license re-verifies', loaded.ok === true && loaded.license.customerName === 'Test Customer');

  // Tamper the stored file: flip a character inside customerName value.
  const storedPath = path.join(userData, 'license.json');
  const storedJson = JSON.parse(fs.readFileSync(storedPath, 'utf8'));
  storedJson.payload.customerName = 'Evil Corp';
  fs.writeFileSync(storedPath, JSON.stringify(storedJson, null, 2));
  const tamperedLoad = loadStoredLicense(userData, { publicKey: publicKeyPem });
  ok('tampered stored license fails closed', tamperedLoad.ok === false && tamperedLoad.code === 'invalid-signature');

  // A license signed by a different key is rejected at activation and never
  // reaches disk; loading the (absent) stored license also fails closed.
  const otherDir = path.join(tmpRoot, 'userData2');
  fs.mkdirSync(otherDir, { recursive: true });
  const wrongKeyText = signPayload(basePayload(), OTHER.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const wrongKeyAct = activateLicense(otherDir, wrongKeyText, { publicKey: publicKeyPem });
  ok('wrong-key license rejected at activation', wrongKeyAct.ok === false && wrongKeyAct.code === 'invalid-signature');
  ok('wrong-key license never written to disk', !fs.existsSync(path.join(otherDir, 'license.json')));
  const wrongKeyLoad = loadStoredLicense(otherDir, { publicKey: publicKeyPem });
  ok('wrong-key stored license fails closed', wrongKeyLoad.ok === false && wrongKeyLoad.code === 'no-license-file');

  // Atomic-write failure: userDataDir is a FILE, so mkdir/open must fail.
  const fileAsDir = path.join(tmpRoot, 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'x');
  const ioFail = activateLicense(fileAsDir, validText, { publicKey: publicKeyPem });
  ok('atomic-write/io failure fails closed', ioFail.ok === false && ioFail.code === 'io-error', ioFail.code || '');

  // Development-mode compatibility: everything above ran in plain node with
  // explicit userDataDir - no Electron app object required. Also confirm the
  // module loads without electron present.
  ok('engine runs without Electron (dev/plain-node compatible)', typeof getMachineFingerprint === 'function');
}

// ---------- private key never referenced ----------
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'license.js'), 'utf8');
  ok('license.js contains no private key material', !/PRIVATE KEY-----/.test(src));
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}

console.log(`\nSUMMARY ${pass}/${pass + failCount} passed`);
process.exit(failCount === 0 ? 0 : 1);
