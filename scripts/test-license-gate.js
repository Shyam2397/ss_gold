// Stage B license-gate tests. Disposable temp dirs + ephemeral keys only.
// Covers: gate decision matrix, activation/retry flow, dev-key release guard,
// build-time key preparation, and startup-ordering invariants.
// Run: node scripts/test-license-gate.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const license = require('../main/license.js');
const licenseGate = require('../main/licenseGate.js');

let pass = 0;
let failCount = 0;
const ok = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS  ${label}${extra ? '  ->  ' + extra : ''}`); }
  else { failCount++; console.log(`FAIL  ${label}${extra ? '  ->  ' + extra : ''}`); }
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

const fingerprint = license.getMachineFingerprint();
ok('machine fingerprint readable', fingerprint.ok === true, fingerprint.code || '');
const machineHash = fingerprint.machineHash;

function signLicense(payload, keyPem = privateKeyPem) {
  const key = crypto.createPrivateKey(keyPem);
  const sig = crypto.sign(null, Buffer.from(license.canonicalize(payload), 'utf8'), key).toString('base64');
  return JSON.stringify({ payload, signature: sig });
}

const basePayload = (overrides = {}) => ({
  licenseVersion: 1,
  licenseId: 'SSG-GATE-0001',
  customerName: 'Gate Customer',
  companyName: 'Gate Company',
  machineHash,
  issuedAt: '2026-12-16T00:00:00.000Z',
  licenseType: 'lifetime',
  ...overrides
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-license-gate-'));
const userDataDir = path.join(tmpRoot, 'userData');
fs.mkdirSync(userDataDir, { recursive: true });
const licenseFile = path.join(userDataDir, 'license.json');

// ---------- 1. First packaged launch without license ----------
{
  const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir, publicKey: publicKeyPem });
  ok('packaged + no license -> blocked', gate.proceed === false && gate.required === true);
  ok('packaged + no license -> code no-license-file', gate.code === 'no-license-file', gate.code || '');
  ok('friendly message is customer-safe', /license/i.test(gate.message || '') && !/signature|pem|ed25519/i.test(gate.message || ''));
}

// ---------- 9. Development mode without license ----------
{
  const gate = licenseGate.evaluateLicenseGate({ isPackaged: false, userDataDir });
  ok('dev mode -> always proceeds', gate.proceed === true && gate.required === false);
}

// ---------- 2/3. Valid activation then restart ----------
{
  const licText = signLicense(basePayload());
  const act = license.activateLicense(userDataDir, licText, { publicKey: publicKeyPem });
  ok('valid license activates', act.ok === true && act.licensed === true, act.code || '');
  ok('license.json stored atomically', fs.existsSync(licenseFile));

  const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir, publicKey: publicKeyPem });
  ok('restart with stored license -> proceeds', gate.proceed === true && gate.licensed === true);
  ok('gate exposes customer/company', gate.license.customerName === 'Gate Customer' && gate.license.companyName === 'Gate Company');

  const status = licenseGate.statusPayload(true, userDataDir, { publicKey: publicKeyPem });
  ok('status payload shape', status.ok !== false && status.licensed === true && typeof status.machineHash === 'string' && status.machineHash.length === 64);
  ok('status exposes no secrets', !('signature' in (status.license || {})) && !('payload' in (status.license || {})));
}

// ---------- 5/7. Tampered stored license ----------
{
  const tampered = JSON.parse(fs.readFileSync(licenseFile, 'utf8'));
  tampered.payload.customerName = 'Mallory';
  fs.writeFileSync(licenseFile, JSON.stringify(tampered));
  const res = license.loadStoredLicense(userDataDir, { publicKey: publicKeyPem });
  ok('tampered stored license -> invalid-signature', res.ok === false && res.code === 'invalid-signature', res.code || '');
  const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir, publicKey: publicKeyPem });
  ok('tampered stored license -> gate blocks', gate.proceed === false);
}

// ---------- 8. Activation retry after failure ----------
{
  const bad = signLicense(basePayload(), crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const failAct = license.activateLicense(userDataDir, bad, { publicKey: publicKeyPem });
  ok('retry: bad signature fails', failAct.ok === false && failAct.code === 'invalid-signature');

  const good = license.activateLicense(userDataDir, signLicense(basePayload()), { publicKey: publicKeyPem });
  ok('retry: valid license succeeds after failure', good.ok === true && good.licensed === true);
  const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir, publicKey: publicKeyPem });
  ok('retry: gate proceeds after success', gate.proceed === true);
}

// ---------- 6. License belonging to another PC ----------
{
  const otherDir = path.join(tmpRoot, 'otherUserData');
  fs.mkdirSync(otherDir, { recursive: true });
  const foreign = signLicense(basePayload({ machineHash: 'b'.repeat(64) }));
  const res = license.activateLicense(otherDir, foreign, { publicKey: publicKeyPem });
  ok('foreign-PC license -> machine-mismatch', res.ok === false && res.code === 'machine-mismatch', res.code || '');
  // A foreign-PC license is never stored, so the gate sees no license file.
  const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir: otherDir, publicKey: publicKeyPem });
  ok('foreign-PC license -> gate blocks', gate.proceed === false && gate.code === 'no-license-file', gate.code || '');
}

// ---------- 10. Packaged build with development key must be rejected ----------
{
  const devPrivPath = path.join(os.homedir(), '.ssg-dev-keys', 'license-dev-private.pem');
  if (license.getKeyInfo().isDevelopmentKey && fs.existsSync(devPrivPath)) {
    const devSigned = signLicense(basePayload(), fs.readFileSync(devPrivPath, 'utf8'));
    const dir = path.join(tmpRoot, 'devKeyDir');
    fs.mkdirSync(dir, { recursive: true });
    const act = license.activateLicense(dir, devSigned, { enforceProductionKey: true });
    ok('dev-signed license rejected when production key required', act.ok === false && act.code === 'production-key-required', act.code || '');
    const load = license.loadStoredLicense(dir, { enforceProductionKey: true });
    ok('stored dev-signed license rejected when production key required', load.ok === false);
  } else {
    console.log('SKIP  dev-key guard (generated production key present or dev private key unavailable)');
  }
}

// ---------- 10b. Build-time key preparation ----------
{
  const script = path.join(__dirname, 'prepare-license-key.mjs');
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-empty-home-'));

  // No key anywhere -> build must fail.
  let failed = false;
  try {
    execFileSync(process.execPath, [script], {
      env: { ...process.env, USERPROFILE: emptyHome, HOME: emptyHome },
      stdio: 'pipe'
    });
  } catch (err) { failed = err.status !== 0; }
  ok('prepare-license-key fails closed with no key', failed === true);

  // Valid key -> build succeeds and emits generated module.
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-test-keys-'));
  const pubPath = path.join(keyDir, 'pub.pem');
  fs.writeFileSync(pubPath, publicKeyPem);
  const genFile = path.join(__dirname, '..', 'main', 'license-key.generated.js');
  const hadGenerated = fs.existsSync(genFile);
  const savedGen = hadGenerated ? fs.readFileSync(genFile, 'utf8') : null;
  try {
    execFileSync(process.execPath, [script], {
      env: { ...process.env, SSG_LICENSE_PUBLIC_KEY_FILE: pubPath },
      stdio: 'pipe'
    });
    ok('prepare-license-key writes generated module', fs.existsSync(genFile));
    const mod = require(genFile);
    ok('generated module exports valid ed25519 public key',
      crypto.createPublicKey(mod).asymmetricKeyType === 'ed25519');
  } finally {
    // Restore prior state so the dev-key guard tests stay meaningful.
    if (hadGenerated) fs.writeFileSync(genFile, savedGen); else if (fs.existsSync(genFile)) fs.unlinkSync(genFile);
  }
}

// ---------- 11/12. Startup-ordering invariants (source-level regression guard) ----------
{
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const gateIdx = mainSrc.indexOf('ensureLicensedForStartup');
  const serversIdx = mainSrc.indexOf('startServers({');
  const lockIdx = mainSrc.indexOf('requestSingleInstanceLock');
  ok('single-instance lock acquired before license gate', lockIdx !== -1 && gateIdx !== -1 && lockIdx < gateIdx);
  ok('license gate runs before startServers', gateIdx !== -1 && serversIdx !== -1 && gateIdx < serversIdx);
  ok('gate failure path quits before servers', /licenseGateResult\.proceed[\s\S]{0,200}app\.quit\(\)/.test(mainSrc));
  // Regression: activation window must stay alive (hidden) until the splash
  // window exists, else window-all-closed quits the app mid-startup.
  const splashIdx = mainSrc.indexOf('createSplashWindow()');
  const dismissIdx = mainSrc.indexOf('dismissActivationWindow()');
  ok('activation window dismissed only after splash exists',
    splashIdx !== -1 && dismissIdx !== -1 && dismissIdx > splashIdx);

  const gateSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'licenseGate.js'), 'utf8');
  ok('licenseGate never imports servers/database', !/require\('\.\/(servers|database)'\)/.test(gateSrc));
  ok('license-activate uses native dialog (no renderer-supplied path)', /dialog\.showOpenDialog/.test(gateSrc) && !/filePath.*ipcRenderer|event\.sender/.test(gateSrc));

  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'activation-preload.js'), 'utf8');
  ok('activation preload exposes only 3 narrow APIs',
    (preloadSrc.match(/ipcRenderer\.invoke\('license-/g) || []).length === 3);
}

console.log(`\n${pass} passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
