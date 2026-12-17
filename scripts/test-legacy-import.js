// Phase 7 regression tests: external pgAdmin Custom-format backup import into
// the bundled PostgreSQL cluster. REAL disposable PG18 clusters only - the
// "old" source cluster simulates a standalone PostgreSQL with an older schema
// (no schema_migrations, no v3 triggers, no v4 token_counter), pg_dump -Fc is
// used to produce a genuine pgAdmin-equivalent .backup file.
//
// Covers: staging, archive validation, schema/data/sequence/ownership
// preflight, wrong-db and bad-data refusal, pre-swap safety backup, journaled
// swap, post-swap migration convergence, and failure paths that must leave the
// active database untouched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..');
const binDir = path.join(repoRoot, 'postgres-runtime', 'postgres', 'bin');

const {
  APP_DB_USER,
  BUNDLED_PG_MAJOR,
  ensureBundledPostgres,
  ensureAppDatabase,
  findFreePort,
  getOrLoadDbPassword,
  getPostgresDataDir,
  isPortAvailable,
  startPostgres,
  stopPostgres,
} = require('../main/database');
const backupRestore = require('../main/backupRestore');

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
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const runProcess = (file, args, { env, timeoutMs = 300000 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: env || process.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${path.basename(file)} failed: ${err.message}\n${String(stderr || '').trim()}`.trim();
        reject(err);
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
const binExe = (n) => path.join(binDir, process.platform === 'win32' ? `${n}.exe` : n);

async function psql({ port, user, password, database = 'postgres', sql }) {
  const { stdout } = await runProcess(
    binExe('psql'),
    ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', database, '-t', '-A', '-c', sql],
    { env: { ...process.env, PGPASSWORD: password }, timeoutMs: 60000 }
  );
  return stdout.trim();
}

async function initCluster({ dataDir, superuser, password }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const pwfile = path.join(path.dirname(dataDir), `.pw-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(pwfile, password, 'utf8');
  try {
    await runProcess(binExe('initdb'), [
      '-D', dataDir, '-U', superuser, '-E', 'UTF8', '--locale=C',
      '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', `--pwfile=${pwfile}`,
    ]);
  } finally { try { fs.unlinkSync(pwfile); } catch (_) {} }
}

// Old-schema SS Gold database: all REQUIRED_COLUMNS + PKs + serial sequences,
// deliberately WITHOUT schema_migrations / v3 triggers / v4 token_counter so
// the post-import migration convergence is genuinely exercised.
const OLD_SCHEMA_DDL = [
  'CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(100) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)',
  `CREATE TABLE tokens (id SERIAL PRIMARY KEY, token_no VARCHAR(50) UNIQUE NOT NULL, code VARCHAR(50),
    name VARCHAR(200), phone_number VARCHAR(50), place VARCHAR(200), date DATE, time TIME,
    amount NUMERIC(12,2) NOT NULL DEFAULT 0, weight NUMERIC(10,3), is_paid INTEGER NOT NULL DEFAULT 0)`,
  'CREATE TABLE skin_tests (token_no VARCHAR(50) PRIMARY KEY, date DATE, time TIME, code VARCHAR(50))',
  'CREATE TABLE pure_exchange (token_no VARCHAR(50) PRIMARY KEY, date DATE, time TIME)',
  'CREATE TABLE entries (id SERIAL PRIMARY KEY, code VARCHAR(50), name VARCHAR(200), phone_number VARCHAR(50), place VARCHAR(200))',
  'CREATE TABLE expense_master (id SERIAL PRIMARY KEY, expense_name VARCHAR(200))',
  'CREATE TABLE expenses (id SERIAL PRIMARY KEY, date DATE, expense_type VARCHAR(100), amount NUMERIC(12,2))',
  'CREATE TABLE cash_adjustments (id SERIAL PRIMARY KEY, date DATE, amount NUMERIC(12,2), adjustment_type VARCHAR(20))',
  'CREATE TABLE company_details (id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1), name VARCHAR(200))',
  "INSERT INTO users (username,password) VALUES ('ADMIN','x'),('OLDUSER','y')",
  "INSERT INTO tokens (token_no,date,time,amount,is_paid) VALUES ('A1','2024-01-01','10:00',500,1),('A2','2024-01-02','11:00',300,0),('B1','2024-01-03','12:00',700,1)",
  "INSERT INTO skin_tests (token_no,date,time) VALUES ('A1','2024-01-01','10:05')",
  "INSERT INTO pure_exchange (token_no,date,time) VALUES ('B1','2024-01-03','12:05')",
  "INSERT INTO entries (code,name,phone_number,place) VALUES ('C1','Walk Customer','999','Madurai')",
  "INSERT INTO expense_master (expense_name) VALUES ('Rent')",
  "INSERT INTO expenses (date,expense_type,amount) VALUES ('2024-01-05','Rent',1000)",
  "INSERT INTO cash_adjustments (date,amount,adjustment_type) VALUES ('2024-01-06',200,'addition')",
  "INSERT INTO company_details (id,name) VALUES (1,'Legacy Jewels')",
];

async function makeSourceDump({ root, label, ddl = OLD_SCHEMA_DDL, extraSql = '', setvalStale = false }) {
  const srcRoot = path.join(root, `src-${label}`);
  const dataDir = path.join(srcRoot, 'data');
  const port = await findFreePort(55700);
  await initCluster({ dataDir, superuser: 'postgres', password: 'srcpw' });
  await startPostgres({ binDir, dataDir, userDataDir: srcRoot, port, host: '127.0.0.1' });
  try {
    await psql({ port, user: 'postgres', password: 'srcpw', database: 'postgres', sql: 'CREATE DATABASE gold_testing' });
    await psql({ port, user: 'postgres', password: 'srcpw', database: 'gold_testing', sql: ddl.join('; ') });
    if (extraSql) await psql({ port, user: 'postgres', password: 'srcpw', database: 'gold_testing', sql: extraSql });
    if (setvalStale) {
      // Force sequence last_value below max(id): dump will carry the stale setval.
      await psql({ port, user: 'postgres', password: 'srcpw', database: 'gold_testing',
        sql: "SELECT setval(pg_get_serial_sequence('tokens','id'), 1)" });
    }
    const dumpPath = path.join(root, `${label}.backup`);
    await runProcess(binExe('pg_dump'), [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'gold_testing',
      '-Fc', '-f', dumpPath,
    ], { env: { ...process.env, PGPASSWORD: 'srcpw' } });
    assert(fs.existsSync(dumpPath) && fs.statSync(dumpPath).size > 0, `dump ${label} not created`);
    return { dumpPath, port, dataDir, srcRoot };
  } finally {
    try { await stopPostgres({ binDir, dataDir, userDataDir: srcRoot, port, user: 'postgres', password: 'srcpw' }); } catch (_) {}
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-import-test-'));
  fs.writeFileSync(path.join(root, '.ssg-import-test'), 'disposable\n', 'utf8');
  console.log(`Disposable test root: ${root}`);

  const userDataDir = path.join(root, 'app-userdata');
  const backupDir = path.join(userDataDir, 'db-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const bundledPassword = getOrLoadDbPassword(userDataDir, { dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR) });

  const liveClusters = []; // {dataDir,userDataDir,port,user,password} for cleanup
  let bundled = null;

  const stopLive = async (c) => {
    try { await stopPostgres({ binDir, dataDir: c.dataDir, userDataDir: c.userDataDir, port: c.port, user: c.user, password: c.password }); } catch (_) {}
  };

  try {
    // Destination: real bundled cluster via ensureBundledPostgres (gold_testing created).
    bundled = await ensureBundledPostgres({
      force: true, binDir, userDataDir,
      portStart: await findFreePort(55800), databaseName: 'gold_testing',
      skipAppDatabaseCreate: false, skipRestoreRecovery: true,
    });
    const activeConn = bundled.connection;
    liveClusters.push({ dataDir: getPostgresDataDir(userDataDir), userDataDir, port: activeConn.port, user: APP_DB_USER, password: bundledPassword });

    // Seed the ACTIVE db with a minimal real schema plus a marker row, so we
    // can prove the import replaced it (and so the pre-import safety backup,
    // which requires users/tokens tables, exercises its real path).
    await ensureAppDatabase({ binDir, host: '127.0.0.1', port: activeConn.port, user: APP_DB_USER, password: bundledPassword, databaseName: 'gold_testing' });
    await psql({ port: activeConn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: [
      'CREATE TABLE users (id SERIAL PRIMARY KEY, username text, password text)',
      'CREATE TABLE tokens (id SERIAL PRIMARY KEY, token_no text, date date, time time, amount numeric, is_paid integer)',
      "INSERT INTO tokens (token_no,date,time,amount,is_paid) VALUES ('ACTIVEMARK','2020-01-01','00:00',1,0)",
    ].join('; ') });

    // --- Source dumps ---------------------------------------------------------
    const good = await makeSourceDump({ root, label: 'good' });
    const wrongDb = await makeSourceDump({ root, label: 'wrongdb', ddl: ['CREATE TABLE unrelated (id integer)'] });
    const missingTables = await makeSourceDump({ root, label: 'missing',
      ddl: [
        'CREATE TABLE users (id SERIAL PRIMARY KEY, username text, password text)',
        'CREATE TABLE tokens (id SERIAL PRIMARY KEY, token_no text, date date, time time, amount numeric, is_paid integer)',
      ] });
    const badPaid = await makeSourceDump({ root, label: 'badpaid',
      extraSql: "INSERT INTO tokens (token_no,date,time,amount,is_paid) VALUES ('X9','2024-01-01','10:00',1,7)" });
    const orphan = await makeSourceDump({ root, label: 'orphan',
      extraSql: "INSERT INTO skin_tests (token_no,date,time) VALUES ('NOPE','2024-01-01','10:00')" });
    const staleSeq = await makeSourceDump({ root, label: 'stale', setvalStale: true });
    const sqlFile = path.join(root, 'plain.sql');
    fs.writeFileSync(sqlFile, 'SELECT 1;\n', 'utf8');

    await test('import staging: valid .backup copied, importable, no manifest', async () => {
      const staged = await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: good.dumpPath });
      assert(staged.name.startsWith('imported-') && staged.name.endsWith('.dump'), `bad staged name ${staged.name}`);
      const v = await backupRestore.verifyBackupFile({ binDir, backupDir, name: staged.name });
      assert(v.importable === true, `expected importable, got ${JSON.stringify({ ok: v.ok, issues: v.issues })}`);
      assert(!v.manifest, 'imported file must not have a manifest');
      assert(v.kind === 'imported', `expected kind imported, got ${v.kind}`);
      good.stagedName = staged.name;
    });

    await test('preview returns company name and record counts', async () => {
      const p = await backupRestore.previewImportBackup({
        binDir, backupDir, userDataDir, name: good.stagedName, activeConnection: activeConn,
      });
      assert(p.companyName === 'Legacy Jewels', `companyName=${p.companyName}`);
      assert(p.counts.tokens === 3, `tokens=${p.counts.tokens}`);
      assert(p.counts.entries === 1 && p.counts.skin_tests === 1, JSON.stringify(p.counts));
      // preview cluster must be gone afterwards
      const leftovers = fs.readdirSync(userDataDir).filter((d) => d.startsWith('postgres-data-import-preview-'));
      assert(leftovers.length === 0, `preview dirs left behind: ${leftovers}`);
    });

    await test('non-pgAdmin archive rejected at staging', async () => {
      let threw = false;
      try { await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: wrongDb.dumpPath }); }
      catch (e) { threw = /SS Gold database backup/.test(e.message); }
      assert(threw, 'wrong-db dump should be refused at staging');
    });

    await test('plain .sql refused at staging', async () => {
      let threw = false;
      try { await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: sqlFile }); }
      catch (e) { threw = /Custom\/Tar|Plain SQL/.test(e.message); }
      assert(threw, '.sql file should be refused');
    });

    await test('missing core tables refused before swap', async () => {
      const staged = await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: missingTables.dumpPath });
      let threw = false;
      try {
        await backupRestore.restoreBackup({
          binDir, backupDir, userDataDir, name: staged.name, activeConnection: activeConn,
          hooks: { stopActive: async () => {}, startBackend: async () => {} },
        });
      } catch (e) { threw = /schema|SS Gold|verification/i.test(e.message); }
      assert(threw, 'restore should refuse missing-tables dump');
      // active untouched: marker row still there
      const s = await psql({ port: activeConn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: "SELECT count(*) FROM tokens WHERE token_no='ACTIVEMARK'" });
      assert(s === '1', 'active database was modified by refused restore');
    });

    for (const [label, dump] of [['bad is_paid', badPaid], ['orphan token', orphan], ['stale sequence', staleSeq]]) {
      await test(`preflight refuses ${label}`, async () => {
        const staged = await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: dump.dumpPath });
        let threw = false; let msg = '';
        try {
          await backupRestore.previewImportBackup({ binDir, backupDir, userDataDir, name: staged.name, activeConnection: activeConn });
        } catch (e) { threw = true; msg = e.message; }
        assert(threw, `${label} should fail preflight`);
        assert(/is_paid|orphan|token_no|sequence|stale/i.test(msg), `unexpected failure reason: ${msg}`);
      });
    }

    await test('full import restore: swap + safety backup + data verified', async () => {
      let stopped = false; let restarted = false;
      const result = await backupRestore.restoreBackup({
        binDir, backupDir, userDataDir, name: good.stagedName, activeConnection: activeConn,
        appVersion: 'import-test',
        hooks: {
          stopActive: async () => { await stopPostgres({ binDir, dataDir: getPostgresDataDir(userDataDir), userDataDir, port: activeConn.port, user: APP_DB_USER, password: bundledPassword }); stopped = true; },
          startBackend: async (opts = {}) => {
            const next = await ensureBundledPostgres({
              force: true, binDir, userDataDir, portStart: activeConn.port, databaseName: 'gold_testing',
              skipAppDatabaseCreate: false, skipRestoreRecovery: Boolean(opts.skipRestoreRecovery),
            });
            restarted = true;
            return next;
          },
        },
      });
      assert(result.status === 'restored', `status=${result.status}`);
      assert(result.import && result.import.companyName === 'Legacy Jewels', 'import report missing company');
      assert(stopped && restarted, 'hooks not invoked');
      // safety backup exists and is verified-classified
      const safety = fs.readdirSync(backupDir).filter((f) => f.startsWith('pre-import-safety-') && f.endsWith('.dump'));
      assert(safety.length >= 1, 'pre-import safety backup missing');
      // re-detect: the restarted cluster port - use stored connection info
      const again = await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: activeConn.port, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true });
      const conn = again.connection;
      liveClusters[0].port = conn.port;
      const comp = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: 'SELECT name FROM company_details WHERE id=1' });
      assert(comp === 'Legacy Jewels', `company=${comp}`);
      const tok = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: 'SELECT count(*) FROM tokens' });
      assert(tok === '3', `tokens=${tok}`);
      const mark = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: "SELECT count(*) FROM tokens WHERE token_no='ACTIVEMARK'" });
      assert(mark === '0', 'active marker survived import (unexpected)');
      const owner = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: "SELECT tableowner FROM pg_tables WHERE tablename='tokens' AND schemaname='public'" });
      assert(owner === 'ss_gold', `tokens owner=${owner}`);
    });

    await test('post-import migrations v1-v4 converge on old schema', async () => {
      const conn = (await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: 55900, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true })).connection;
      liveClusters[0].port = conn.port;
      const child = spawnSync(process.execPath, ['-e', `
        const { runMigrations } = require(${JSON.stringify(path.join(repoRoot, 'server', 'src', 'models', 'migrations.js'))});
        runMigrations().then(r => { console.log('MIGRATIONS_OK ' + JSON.stringify(r)); process.exit(0); })
          .catch(e => { console.log('MIGRATIONS_FAIL ' + e.message); process.exit(1); });
      `], {
        cwd: repoRoot, encoding: 'utf8', timeout: 300000,
        env: { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(conn.port), DB_USER: APP_DB_USER, DB_PASSWORD: bundledPassword, DB_NAME: 'gold_testing', NODE_ENV: 'production' },
      });
      const out = `${child.stdout || ''}\n${child.stderr || ''}`;
      assert(child.status === 0 && out.includes('MIGRATIONS_OK'), `migrations failed: ${out.slice(-800)}`);
      // schema_migrations now records versions; v4 token_counter exists
      const tc = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: "SELECT count(*) FROM information_schema.tables WHERE table_name='token_counter'" });
      assert(tc === '1', 'token_counter missing after migrations');
      // business data preserved through migrations
      const tok = await psql({ port: conn.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: 'SELECT count(*) FROM tokens' });
      assert(tok === '3', `tokens after migrations=${tok}`);
    });

    await test('normal verified backup/restore still works after import changes', async () => {
      const conn = (await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: 55900, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true })).connection;
      liveClusters[0].port = conn.port;
      // create a manual backup of current (imported) data, verify it, restore it
      const created = await backupRestore.createManualBackup({ binDir, connection: conn, backupDir, appVersion: 'import-test' });
      const v = await backupRestore.verifyBackupFile({ binDir, backupDir, name: created.file });
      assert(v.ok === true, `manual backup not verified: ${v.issues}`);
      assert(v.importable === false, 'manifest backup must not be importable');
      // restore it back (no-op data-wise but exercises the full journaled path)
      const res = await backupRestore.restoreBackup({
        binDir, backupDir, userDataDir, name: created.file, activeConnection: conn, appVersion: 'import-test',
        hooks: {
          stopActive: async () => { await stopPostgres({ binDir, dataDir: getPostgresDataDir(userDataDir), userDataDir, port: conn.port, user: APP_DB_USER, password: bundledPassword }); },
          startBackend: async (opts = {}) => ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: conn.port, databaseName: 'gold_testing', skipAppDatabaseCreate: false, skipRestoreRecovery: Boolean(opts.skipRestoreRecovery) }),
        },
      });
      assert(res.status === 'restored', `normal restore status=${res.status}`);
      const again = await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: conn.port, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true });
      liveClusters[0].port = again.connection.port;
      const tok = await psql({ port: again.connection.port, user: APP_DB_USER, password: bundledPassword, database: 'gold_testing', sql: 'SELECT count(*) FROM tokens' });
      assert(tok === '3', `tokens after normal restore=${tok}`);
    });
  } finally {
    for (const c of liveClusters) await stopLive(c);
    // any stray preview/restore clusters: sweep ports is overkill; clusters all stopped above.
    try {
      const tmpRoot = path.resolve(os.tmpdir());
      const resolved = path.resolve(root);
      if (resolved.startsWith(tmpRoot + path.sep) && fs.existsSync(path.join(root, '.ssg-import-test'))) {
        fs.rmSync(resolved, { recursive: true, force: true });
        console.log('Disposable test root cleaned.');
      }
    } catch (err) { console.log(`Cleanup warning: ${err.message} (left at ${root})`); }
  }

  const failures = results.filter((r) => r.status !== 'PASS');
  console.log(`SUMMARY ${results.length - failures.length}/${results.length} passed`);
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => { console.error(err && err.stack || err); process.exitCode = 1; });
