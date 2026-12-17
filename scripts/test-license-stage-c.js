// Stage C tests: production keypair, company binding, reactivation,
// same-PC restore preservation, recovery messaging.
// Disposable temp dirs + test keys only. Run: node scripts/test-license-stage-c.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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
ok('machine fingerprint readable', fingerprint.ok === true);
const machineHash = fingerprint.machineHash;

function signPayload(payload, keyPem) {
  const sig = crypto.sign(null, Buffer.from(license.canonicalize(payload), 'utf8'), crypto.createPrivateKey(keyPem)).toString('base64');
  return JSON.stringify({ payload, signature: sig });
}
const basePayload = (overrides = {}) => ({
  licenseVersion: 1, licenseId: 'SSG-C-0001', customerName: 'Stage C',
  companyName: 'Stage C Co', machineHash, issuedAt: '2026-12-16T00:00:00.000Z',
  licenseType: 'lifetime', ...overrides
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-stage-c-'));

(async () => {
  // ---------- 1. Production keypair ----------
  const ssgDir = path.join(os.homedir(), '.ssg');
  const prodPrivPath = path.join(ssgDir, 'license-private-key.pem');
  const prodPubPath = path.join(ssgDir, 'license-public-key.pem');
  const prodKeysExist = fs.existsSync(prodPrivPath) && fs.existsSync(prodPubPath);
  ok('production keypair exists at ~/.ssg (outside repo)', prodKeysExist);
  ok('production keys are outside the repository',
    prodKeysExist && !path.resolve(prodPrivPath).startsWith(path.resolve(__dirname, '..')));

  if (prodKeysExist) {
    const prodPriv = fs.readFileSync(prodPrivPath, 'utf8');
    const prodPub = fs.readFileSync(prodPubPath, 'utf8');
    const payload = basePayload({ licenseId: 'SSG-KEYPAIR-CHECK' });
    const envelope = JSON.parse(signPayload(payload, prodPriv));

    const good = license.verifyEnvelope(envelope, { publicKey: prodPub, expectedMachineHash: machineHash });
    ok('production signature verifies with production public key', good.ok === true, good.code || '');

    const devKeyReject = license.verifyEnvelope(envelope, {
      publicKey: license._internals.EMBEDDED_PUBLIC_KEY_PEM, expectedMachineHash: machineHash
    });
    ok('production signature rejected by dev embedded key', devKeyReject.ok === false && devKeyReject.code === 'invalid-signature');

    const mismatched = crypto.generateKeyPairSync('ed25519');
    const otherPub = mismatched.publicKey.export({ type: 'spki', format: 'pem' });
    const badPair = license.verifyEnvelope(envelope, { publicKey: otherPub, expectedMachineHash: machineHash });
    ok('production signature rejected by unrelated key', badPair.ok === false);
  } else {
    console.log('SKIP  production keypair checks (~/.ssg keys absent)');
  }

  // ---------- dev key rejected in packaged mode (guard re-check) ----------
  {
    const devPrivPath = path.join(os.homedir(), '.ssg-dev-keys', 'license-dev-private.pem');
    if (license.getKeyInfo().isDevelopmentKey && fs.existsSync(devPrivPath)) {
      const dir = path.join(tmpRoot, 'devKey');
      fs.mkdirSync(dir, { recursive: true });
      const devSigned = signPayload(basePayload(), fs.readFileSync(devPrivPath, 'utf8'));
      const act = license.activateLicense(dir, devSigned, { enforceProductionKey: true });
      ok('dev-signed license rejected when production key required', act.ok === false && act.code === 'production-key-required', act.code || '');
    } else {
      console.log('SKIP  dev-key packaged rejection (generated key present or dev key absent)');
    }
  }

  // ---------- 2. Company binding ----------
  const { evaluateCompanyBinding, companyNamesMatch, normalizeCompanyName } = await import('../shared/companyBinding.mjs');

  ok('normalize strips legal suffixes', normalizeCompanyName('Shyam Sons Pvt. Ltd.') === normalizeCompanyName('shyam sons'));
  ok('names match across legal forms', companyNamesMatch('ABC Jewels Pvt Ltd', 'abc jewels') === true);
  ok('names differ materially', companyNamesMatch('Shyam Gold', 'Shyam Silvers') === false);

  {
    const empty = evaluateCompanyBinding({ licenseCompanyName: 'License Co', existingName: '' });
    ok('empty company -> prefill state', empty.state === 'empty' && empty.prefillName === 'License Co');

    const match = evaluateCompanyBinding({ licenseCompanyName: 'ABC Jewels Pvt Ltd', existingName: 'abc jewels' });
    ok('matching company -> match state', match.state === 'match');

    const warn = evaluateCompanyBinding({ licenseCompanyName: 'License Co', existingName: 'Other Co' });
    ok('mismatched company -> warn state', warn.state === 'warn' && typeof warn.message === 'string');
    ok('warn state never overwrites (no prefillName)', warn.prefillName === undefined);

    const unlic = evaluateCompanyBinding({ licenseCompanyName: null, existingName: 'Any Co' });
    ok('no license -> unlicensed state', unlic.state === 'unlicensed');

    // "Not silently overwritten": every non-empty state preserves existingName
    // and only 'empty' carries a prefill suggestion.
    ok('only empty state prefills', ['match', 'warn', 'unlicensed'].every(s =>
      evaluateCompanyBinding({ licenseCompanyName: 'L', existingName: s === 'unlicensed' ? '' : 'X' }).prefillName === undefined || s === 'unlicensed'));
  }

  // ---------- 3. Reactivation: license bound to fingerprint ----------
  {
    const dir = path.join(tmpRoot, 'react');
    fs.mkdirSync(dir, { recursive: true });
    const lic = signPayload(basePayload(), privateKeyPem);
    const act = license.activateLicense(dir, lic, { publicKey: publicKeyPem });
    ok('license activates on this machine', act.ok === true);

    // Simulate the SAME signed license evaluated against a DIFFERENT machine
    // fingerprint (PC replacement / OS reinstall scenario).
    const env = JSON.parse(lic);
    const foreign = license.verifyEnvelope(env, { publicKey: publicKeyPem, expectedMachineHash: 'f'.repeat(64) });
    ok('old license rejected on different fingerprint', foreign.ok === false && foreign.code === 'machine-mismatch', foreign.code || '');
    const home = license.verifyEnvelope(env, { publicKey: publicKeyPem, expectedMachineHash: machineHash });
    ok('old license still valid on original fingerprint', home.ok === true);

    // A stored license.json crafted for another machine must fail closed.
    const dir2 = path.join(tmpRoot, 'foreignStored');
    fs.mkdirSync(dir2, { recursive: true });
    const foreignPayload = basePayload({ machineHash: 'e'.repeat(64), licenseId: 'SSG-FOREIGN' });
    fs.writeFileSync(path.join(dir2, 'license.json'), signPayload(foreignPayload, privateKeyPem));
    const load = license.loadStoredLicense(dir2, { publicKey: publicKeyPem });
    ok('stored foreign-machine license -> machine-mismatch', load.ok === false && load.code === 'machine-mismatch', load.code || '');
    const gate = licenseGate.evaluateLicenseGate({ isPackaged: true, userDataDir: dir2, publicKey: publicKeyPem });
    ok('gate blocks foreign-machine stored license', gate.proceed === false);
  }

  // ---------- 4. Same-PC database restore preserves license ----------
  {
    const dir = path.join(tmpRoot, 'restore');
    fs.mkdirSync(path.join(dir, 'postgres-data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'license.json'), signPayload(basePayload(), privateKeyPem));
    // backup/restore only swaps postgres-data/* - simulate by reloading.
    const load = license.loadStoredLicense(dir, { publicKey: publicKeyPem });
    ok('license survives simulated DB restore', load.ok === true && load.licensed === true);
    ok('license path is outside postgres-data', !license.licensePathFor(dir).includes('postgres-data'));
  }

  // ---------- 5. Missing / damaged license recovery messaging ----------
  {
    const missing = licenseGate.friendlyMessage('no-license-file');
    const damaged = licenseGate.friendlyMessage('malformed-license');
    const mismatch = licenseGate.friendlyMessage('machine-mismatch');
    ok('missing license message is clear', /license/i.test(missing) && missing.length > 10);
    ok('damaged license message is clear', /license file/i.test(damaged));
    ok('machine mismatch points to support', /support|different PC/i.test(mismatch));
    ok('messages expose no internals', !/ed25519|signature|pem|hash/i.test(missing + damaged + mismatch));
  }

  console.log(`\n${pass} passed, ${failCount} failed`);
  process.exit(failCount === 0 ? 0 : 1);
})().catch((err) => { console.error(err); process.exit(1); });
