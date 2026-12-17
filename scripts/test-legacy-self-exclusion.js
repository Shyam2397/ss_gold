// Regression tests: bundled PostgreSQL must never be mistaken for a legacy
// external PostgreSQL server during first-launch migration detection.
//
// Uses REAL disposable PG18 clusters from postgres-runtime (same binaries the
// installer ships). Every cluster lives under a fresh %TEMP% dir and is
// stopped/deleted by this script. No userData, no dev/prod databases touched.
//
// Scenarios:
//  1. Bundled-sim cluster only + candidate pointing at itself -> 'blocked'
//     WITHOUT exclusion (reproduces the shipped bug) and 'none-found' WITH
//     excludeEndpoints (the fix).
//  2. Bundled-sim + genuine legacy gold_testing on another port -> 'found'.
//  3. Reachable legacy server, wrong credentials -> still 'blocked'.
//  4. Full migrateLegacyToBundled with self-exclusion -> 'migrated', marker
//     written, legacy cluster left running and untouched.
//  5. Second launch: ensureBundledPostgres adopts the running cluster.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const repoRoot = path.join(__dirname, '..');
const binDir = path.join(repoRoot, 'postgres-runtime', 'postgres', 'bin');

const {
  APP_DB_USER,
  BUNDLED_PG_MAJOR,
  ensureBundledPostgres,
  ensureInitialized,
  findFreePort,
  getOrLoadDbPassword,
  getPostgresDataDir,
  isPortAvailable,
  startPostgres,
  stopPostgres,
} = require('../main/database');
const {
  detectLegacyDatabase,
  migrateLegacyToBundled,
  readDbMode,
} = require('../main/legacyMigration');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

const runProcess = (file, args, { env, timeoutMs = 120000 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: env || process.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${path.basename(file)} failed: ${err.message}\n${String(stderr || '').trim()}`.trim();
        reject(err);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });

const binExe = (name) => path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name);
const pgIsReady = async (port) => {
  try {
    await runProcess(binExe('pg_isready'), ['-h', '127.0.0.1', '-p', String(port)], { timeoutMs: 10000 });
    return true;
  } catch (_) { return false; }
};

async function psql({ port, user, password, database = 'postgres', sql }) {
  const { stdout } = await runProcess(
    binExe('psql'),
    ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', database, '-t', '-A', '-c', sql],
    { env: { ...process.env, PGPASSWORD: password }, timeoutMs: 30000 }
  );
  return stdout.trim();
}

// initdb a cluster whose superuser is `postgres` (legacy-style), scram auth.
async function initLegacyCluster({ dataDir, password }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const pwfile = path.join(path.dirname(dataDir), `.pw-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(pwfile, password, { encoding: 'utf8', mode: 0o600 });
  try {
    await runProcess(binExe('initdb'), [
      '-D', dataDir, '-U', 'postgres', '-E', 'UTF8', '--locale=C',
      '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', `--pwfile=${pwfile}`,
    ], { timeoutMs: 300000 });
  } finally {
    try { fs.unlinkSync(pwfile); } catch (_) {}
  }
}

// Core tables the migration fingerprint + snapshot logic expects, with the
// exact columns captureLegacySnapshot queries.
const LEGACY_DDL = [
  'CREATE TABLE users (id integer PRIMARY KEY, username text)',
  'CREATE TABLE tokens (id integer PRIMARY KEY, token_no text, amount numeric, is_paid integer)',
  'CREATE TABLE skin_tests (id integer PRIMARY KEY)',
  'CREATE TABLE pure_exchange (id integer PRIMARY KEY)',
  'CREATE TABLE entries (id integer PRIMARY KEY)',
  'CREATE TABLE expense_master (id integer PRIMARY KEY)',
  'CREATE TABLE expenses (id integer PRIMARY KEY, amount numeric)',
  'CREATE TABLE cash_adjustments (id integer PRIMARY KEY, adjustment_type text, amount numeric)',
  'CREATE TABLE company_details (id integer PRIMARY KEY, name text)',
  "INSERT INTO users VALUES (1,'ADMIN'),(2,'USER1')",
  "INSERT INTO tokens VALUES (1,'T-1',100,1),(2,'T-2',50,0)",
  'INSERT INTO skin_tests VALUES (1)',
  'INSERT INTO pure_exchange VALUES (1)',
  'INSERT INTO entries VALUES (1),(2),(3)',
  'INSERT INTO expense_master VALUES (1)',
  'INSERT INTO expenses VALUES (1,200.50)',
  "INSERT INTO cash_adjustments VALUES (1,'addition',500),(2,'deduction',100)",
  "INSERT INTO company_details VALUES (1,'Legacy Jewels')",
];

async function setupLegacyDatabase({ dataDir, port, password }) {
  await initLegacyCluster({ dataDir, password });
  await startPostgres({ binDir, dataDir, userDataDir: path.dirname(path.dirname(dataDir)), port, host: '127.0.0.1' });
  await psql({ port, user: 'postgres', password, database: 'postgres', sql: 'CREATE DATABASE gold_testing' });
  await psql({ port, user: 'postgres', password, database: 'gold_testing', sql: LEGACY_DDL.join('; ') });
}

async function stopClusterQuietly({ dataDir, userDataDir, port, user, password }) {
  try {
    await stopPostgres({ binDir, dataDir, userDataDir, port, user, password, host: '127.0.0.1' });
  } catch (err) {
    // Fall back to pg_ctl stop for foreign-superuser clusters where identity
    // verification credentials differ; only used on disposable test dirs.
    try {
      await runProcess(binExe('pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { timeoutMs: 60000 });
    } catch (_) { /* already stopped */ }
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-legacy-selftest-'));
  fs.writeFileSync(path.join(root, '.ssg-legacy-selftest'), 'disposable\n', 'utf8');
  console.log(`Disposable test root: ${root}`);

  const bundledRoot = path.join(root, 'bundled-userdata');
  const bundledDataDir = getPostgresDataDir(bundledRoot);
  const bundledPassword = getOrLoadDbPassword(bundledRoot, { dataDir: bundledDataDir });

  const legacyRoot = path.join(root, 'legacy-cluster');
  const legacyDataDir = path.join(legacyRoot, 'data');
  const legacyPassword = 'legacy-test-pw';

  let bundledPort = null;
  let legacyPort = null;

  try {
    // --- Disposable clusters -------------------------------------------------
    const portBase = await findFreePort(55600);
    bundledPort = portBase;
    legacyPort = portBase + 1;
    for (const p of [bundledPort, legacyPort]) {
      if (!(await isPortAvailable(p))) throw new Error(`test port ${p} not free`);
    }

    // Bundled-sim: same shape as production (superuser ss_gold, scram, pwfile).
    await ensureInitialized({ binDir, dataDir: bundledDataDir, password: bundledPassword, expectedMajor: BUNDLED_PG_MAJOR });
    await startPostgres({ binDir, dataDir: bundledDataDir, userDataDir: bundledRoot, port: bundledPort, host: '127.0.0.1' });

    // Legacy-sim: superuser postgres/postgres-style, gold_testing with core tables.
    await setupLegacyDatabase({ dataDir: legacyDataDir, port: legacyPort, password: legacyPassword });

    const bundledEndpoint = { host: '127.0.0.1', port: bundledPort };
    const legacyEndpoint = { host: '127.0.0.1', port: legacyPort };
    const selfCandidate = [{ host: '127.0.0.1', port: bundledPort, user: 'postgres', password: 'postgres', database: 'gold_testing' }];

    await test('bug-repro: bundled endpoint without exclusion is blocked', async () => {
      const det = await detectLegacyDatabase({ binDir, candidates: selfCandidate });
      // This is the pre-fix behaviour: reachable (our own postmaster) but the
      // postgres role does not exist -> blocked. Documents the bug we fixed.
      if (det.status !== 'blocked') {
        throw new Error(`expected pre-fix 'blocked', got ${det.status}`);
      }
    });

    await test('fix: bundled endpoint excluded -> none-found', async () => {
      const det = await detectLegacyDatabase({
        binDir, candidates: selfCandidate, excludeEndpoints: [bundledEndpoint],
      });
      if (det.status !== 'none-found') throw new Error(`expected none-found, got ${det.status}`);
      const entry = det.probed.find((p) => p.port === bundledPort);
      if (!entry || entry.skipped !== 'bundled-self') {
        throw new Error(`expected probed entry skipped=bundled-self, got ${JSON.stringify(entry)}`);
      }
    });

    await test('genuine legacy on other port still detected', async () => {
      const det = await detectLegacyDatabase({
        binDir,
        candidates: [
          { host: '127.0.0.1', port: bundledPort, user: 'postgres', password: 'postgres', database: 'gold_testing' },
          { host: '127.0.0.1', port: legacyPort, user: 'postgres', password: legacyPassword, database: 'gold_testing' },
        ],
        excludeEndpoints: [bundledEndpoint],
      });
      if (det.status !== 'found') throw new Error(`expected found, got ${det.status} (${det.reason || ''})`);
      if (det.source.port !== legacyPort) throw new Error(`wrong source port ${det.source.port}`);
      const self = det.probed.find((p) => p.port === bundledPort);
      if (!self || self.skipped !== 'bundled-self') throw new Error('self endpoint was probed instead of skipped');
    });

    await test('wrong credentials on genuine legacy still blocked', async () => {
      const det = await detectLegacyDatabase({
        binDir,
        candidates: [{ host: '127.0.0.1', port: legacyPort, user: 'postgres', password: 'definitely-wrong', database: 'gold_testing' }],
      });
      if (det.status !== 'blocked') throw new Error(`expected blocked, got ${det.status}`);
      if (det.reason !== 'support-assisted-credentials-required') throw new Error(`unexpected reason ${det.reason}`);
    });

    await test('full migration with self-exclusion succeeds, legacy untouched', async () => {
      const migRoot = path.join(root, 'migrate-userdata');
      fs.mkdirSync(migRoot, { recursive: true });
      const result = await migrateLegacyToBundled({
        binDir,
        target: { host: '127.0.0.1', port: bundledPort, user: APP_DB_USER, password: bundledPassword },
        targetDatabase: 'gold_testing',
        backupDir: path.join(migRoot, 'db-backups'),
        userDataDir: migRoot,
        appVersion: 'selftest',
        candidates: [
          { host: '127.0.0.1', port: bundledPort, user: 'postgres', password: 'postgres', database: 'gold_testing' },
          { host: '127.0.0.1', port: legacyPort, user: 'postgres', password: legacyPassword, database: 'gold_testing' },
        ],
        excludeEndpoints: [bundledEndpoint],
      });
      if (result.status !== 'migrated') throw new Error(`expected migrated, got ${result.status} (${result.reason || result.detail || ''})`);
      if (!readDbMode(migRoot)) throw new Error('db-mode.json marker not written');
      // Target received the data.
      const cnt = await psql({
        port: bundledPort, user: APP_DB_USER, password: bundledPassword,
        database: 'gold_testing', sql: 'SELECT count(*) FROM tokens',
      });
      if (cnt !== '2') throw new Error(`expected 2 tokens in target, got ${cnt}`);
      // Foreign legacy cluster still alive and untouched (never adopted/stopped).
      if (!(await pgIsReady(legacyPort))) throw new Error('legacy cluster was stopped or damaged by migration');
      const legacyCnt = await psql({ port: legacyPort, user: 'postgres', password: legacyPassword, database: 'gold_testing', sql: 'SELECT count(*) FROM tokens' });
      if (legacyCnt !== '2') throw new Error(`legacy source data changed: ${legacyCnt}`);
    });

    await test('second launch adopts running bundled cluster', async () => {
      // bundledRoot's cluster is still running from setup; ensureBundledPostgres
      // must adopt it (initializedNewCluster=false) rather than re-initdb.
      const again = await ensureBundledPostgres({
        force: true, binDir, userDataDir: bundledRoot,
        portStart: bundledPort, databaseName: 'gold_testing',
        skipAppDatabaseCreate: true, skipRestoreRecovery: true,
      });
      if (!again.adopted) throw new Error('expected adopted=true on second launch');
      if (again.initializedNewCluster !== false) throw new Error('re-initialized an existing cluster');
      if (again.connection.port !== bundledPort) throw new Error(`adopted wrong port ${again.connection.port}`);
    });
  } finally {
    // Cleanup: stop both disposable clusters, then remove the temp root.
    if (bundledPort) {
      await stopClusterQuietly({
        dataDir: bundledDataDir, userDataDir: bundledRoot, port: bundledPort,
        user: APP_DB_USER, password: bundledPassword,
      });
    }
    if (legacyPort && fs.existsSync(legacyDataDir)) {
      await stopClusterQuietly({
        dataDir: legacyDataDir, userDataDir: legacyRoot, port: legacyPort,
        user: 'postgres', password: legacyPassword,
      });
    }
    try {
      const tmpRoot = path.resolve(os.tmpdir());
      const resolved = path.resolve(root);
      if (resolved.startsWith(tmpRoot + path.sep) && fs.existsSync(path.join(root, '.ssg-legacy-selftest'))) {
        fs.rmSync(resolved, { recursive: true, force: true });
        console.log('Disposable test root cleaned.');
      }
    } catch (err) {
      console.log(`Cleanup warning: ${err.message} (left at ${root})`);
    }
  }

  const failures = results.filter((r) => r.status !== 'PASS');
  console.log(`SUMMARY ${results.length - failures.length}/${results.length} passed`);
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
});
