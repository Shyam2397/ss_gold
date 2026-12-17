// Controlled restore test: the REAL Desktop backup 10-10-26AF.sql (a PGDMP
// Custom-format archive mislabeled .sql) copied to a .dump, run through the
// actual Phase 7 import pipeline on a DISPOSABLE userData. The original file
// is never modified - SHA-256 is verified identical before and after.
//
// MANUAL REGRESSION TEST ONLY - DO NOT RUN IN GENERIC CI:
//   * Requires the real file at %USERPROFILE%\Desktop\10-10-26AF.sql
//     (customer data; not part of the repository and not present on CI/dev
//     machines in general). The test fails immediately if it is absent.
//   * Spawns disposable PostgreSQL clusters and runs the real import +
//     migration pipeline; takes several minutes and binds local ports.
//   * Run on demand with:  node scripts/test-real-import.js
// Expected values were established by read-only archive inspection:
//   tokens 10831, skin_tests 10771, pure_exchange 4774, users 1,
//   company_details 1, entries 420, expenses 90, expense_master 5,
//   cash_adjustments 92.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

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
  startPostgres,
  stopPostgres,
} = require('../main/database');
const backupRestore = require('../main/backupRestore');

const ORIGINAL = path.join(os.homedir(), 'Desktop', '10-10-26AF.sql');
const EXPECTED = { tokens: 10831, skin_tests: 10771, pure_exchange: 4774, users: 1, entries: 420, expenses: 90, cash_adjustments: 92 };

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, status: 'PASS' }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, status: 'FAIL', error: e.message }); console.log(`FAIL ${name}: ${e.message}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const runProcess = (file, args, { env, timeoutMs = 300000 } = {}) =>
  new Promise((resolve, reject) => {
    const { execFile } = require('child_process');
    execFile(file, args, { env: env || process.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.message = `${path.basename(file)} failed: ${err.message}\n${String(stderr || '').trim()}`.trim(); reject(err); }
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
const binExe = (n) => path.join(binDir, process.platform === 'win32' ? `${n}.exe` : n);
async function psql({ port, user = APP_DB_USER, password, database = 'gold_testing', sql }) {
  const { stdout } = await runProcess(binExe('psql'),
    ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', database, '-t', '-A', '-c', sql],
    { env: { ...process.env, PGPASSWORD: password }, timeoutMs: 120000 });
  return stdout.trim();
}

async function main() {
  assert(fs.existsSync(ORIGINAL), `original backup not found: ${ORIGINAL}`);
  const shaBefore = sha256(ORIGINAL);
  console.log(`Original: ${ORIGINAL} (${fs.statSync(ORIGINAL).size} bytes) sha256=${shaBefore.slice(0, 16)}…`);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-real-import-'));
  fs.writeFileSync(path.join(root, '.ssg-real-import-test'), 'disposable\n', 'utf8');
  console.log(`Disposable test root: ${root}`);

  const userDataDir = path.join(root, 'app-userdata');
  const backupDir = path.join(userDataDir, 'db-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const bundledPassword = getOrLoadDbPassword(userDataDir, { dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR) });

  const live = [];
  const stopLive = async (c) => {
    try { await stopPostgres({ binDir, dataDir: c.dataDir, userDataDir: c.userDataDir, port: c.port, user: c.user, password: c.password }); } catch (_) {}
  };

  try {
    // Disposable destination cluster + minimal active schema with marker row.
    const bundled = await ensureBundledPostgres({
      force: true, binDir, userDataDir, portStart: await findFreePort(55800),
      databaseName: 'gold_testing', skipAppDatabaseCreate: false, skipRestoreRecovery: true,
    });
    const activeConn = bundled.connection;
    live.push({ dataDir: getPostgresDataDir(userDataDir), userDataDir, port: activeConn.port, user: APP_DB_USER, password: bundledPassword });
    await ensureAppDatabase({ binDir, host: '127.0.0.1', port: activeConn.port, user: APP_DB_USER, password: bundledPassword, databaseName: 'gold_testing' });
    await psql({ port: activeConn.port, password: bundledPassword, sql: [
      'CREATE TABLE users (id SERIAL PRIMARY KEY, username text, password text)',
      'CREATE TABLE tokens (id SERIAL PRIMARY KEY, token_no text, date date, time time, amount numeric, is_paid integer)',
      "INSERT INTO tokens (token_no,date,time,amount,is_paid) VALUES ('ACTIVEMARK','2020-01-01','00:00',1,0)",
    ].join('; ') });

    let stagedName;
    await test('stage 1: import staging accepts .sql-named PGDMP archive directly', async () => {
      const staged = await backupRestore.importBackupFile({ binDir, backupDir, sourcePath: ORIGINAL });
      assert(staged.name.startsWith('imported-') && staged.name.endsWith('.dump'), staged.name);
      stagedName = staged.name;
    });

    await test('stage 2: preview on isolated cluster returns company + counts', async () => {
      const p = await backupRestore.previewImportBackup({ binDir, backupDir, userDataDir, name: stagedName, activeConnection: activeConn });
      assert(p.companyName && p.companyName.length > 0, 'company name missing');
      for (const [t, n] of Object.entries(EXPECTED)) {
        assert(p.counts[t] === n, `preview ${t}=${p.counts[t]} expected ${n}`);
      }
      console.log(`  company="${p.companyName}" counts=${JSON.stringify(p.counts)}`);
      const leftovers = fs.readdirSync(userDataDir).filter((d) => d.startsWith('postgres-data-import-preview-'));
      assert(leftovers.length === 0, `preview dirs left: ${leftovers}`);
    });

    await test('stage 3-7: restoreBackup - preflight, safety backup, swap, verify', async () => {
      const result = await backupRestore.restoreBackup({
        binDir, backupDir, userDataDir, name: stagedName, activeConnection: activeConn,
        appVersion: 'real-import-test',
        hooks: {
          stopActive: async () => { await stopPostgres({ binDir, dataDir: getPostgresDataDir(userDataDir), userDataDir, port: activeConn.port, user: APP_DB_USER, password: bundledPassword }); },
          startBackend: async (opts = {}) => ensureBundledPostgres({
            force: true, binDir, userDataDir, portStart: activeConn.port, databaseName: 'gold_testing',
            skipAppDatabaseCreate: false, skipRestoreRecovery: Boolean(opts.skipRestoreRecovery),
          }),
        },
      });
      assert(result.status === 'restored', `status=${result.status}`);
      assert(result.import && result.import.companyName, 'import report missing');
      assert(result.import.safetyBackup, 'safety backup name missing');
      const safety = path.join(backupDir, result.import.safetyBackup);
      assert(fs.existsSync(safety) && fs.statSync(safety).size > 0, 'safety backup file missing');
      console.log(`  safety backup: ${result.import.safetyBackup} (${fs.statSync(safety).size} bytes)`);
      // preserved dir exists (old active data kept)
      assert(result.preservedDir && fs.existsSync(result.preservedDir), 'preserved dir missing');

      const again = await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: activeConn.port, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true });
      const conn = again.connection;
      live[0].port = conn.port;
      for (const [t, n] of Object.entries(EXPECTED)) {
        const c = await psql({ port: conn.port, password: bundledPassword, sql: `SELECT count(*) FROM ${t}` });
        assert(Number(c) === n, `post-restore ${t}=${c} expected ${n}`);
      }
      const mark = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT count(*) FROM tokens WHERE token_no='ACTIVEMARK'" });
      assert(mark === '0', 'active marker survived - swap did not replace data');
      const owner = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT tableowner FROM pg_tables WHERE tablename='tokens' AND schemaname='public'" });
      assert(owner === 'ss_gold', `tokens owner=${owner}`);
      const badPaid = await psql({ port: conn.port, password: bundledPassword, sql: 'SELECT count(*) FROM tokens WHERE is_paid IS NULL OR is_paid NOT IN (0,1)' });
      assert(badPaid === '0', `is_paid violations=${badPaid}`);
      const orphans = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT (SELECT count(*) FROM skin_tests s WHERE NOT EXISTS (SELECT 1 FROM tokens t WHERE t.token_no=s.token_no)) + (SELECT count(*) FROM pure_exchange p WHERE NOT EXISTS (SELECT 1 FROM tokens t WHERE t.token_no=p.token_no))" });
      assert(orphans === '0', `orphans=${orphans}`);
      const staleSeq = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT count(*) FROM (SELECT c.table_name, c.column_name, pg_get_serial_sequence('public.'||c.table_name,c.column_name) seq FROM information_schema.columns c WHERE c.table_schema='public' AND c.column_default LIKE 'nextval(%') x JOIN LATERAL (SELECT 1) y ON true" }).catch(() => 'skip');
      // direct sequence check: last_value >= max(id) for serial tables
      const seqCheck = await psql({ port: conn.port, password: bundledPassword, sql: `
        SELECT string_agg(x.t||'='||(CASE WHEN x.nextv <= x.maxid THEN 'STALE' ELSE 'ok' END), ',')
        FROM (SELECT 'tokens' t, (SELECT last_value+CASE WHEN is_called THEN 1 ELSE 0 END FROM tokens_id_seq) nextv, (SELECT max(id) FROM tokens) maxid
              UNION ALL SELECT 'users', (SELECT last_value+CASE WHEN is_called THEN 1 ELSE 0 END FROM users_id_seq), (SELECT max(id) FROM users)) x` });
      assert(!/STALE/.test(seqCheck), `stale sequences: ${seqCheck}`);
      console.log(`  post-restore verified: counts OK, owner=${owner}, orphans=0, seq=${seqCheck}`);
    });

    await test('stage 8: migrations v1-v4 converge on real imported data', async () => {
      const conn = (await ensureBundledPostgres({ force: true, binDir, userDataDir, portStart: 55900, databaseName: 'gold_testing', skipAppDatabaseCreate: true, skipRestoreRecovery: true })).connection;
      live[0].port = conn.port;
      const child = spawnSync(process.execPath, ['-e', `
        const { runMigrations } = require(${JSON.stringify(path.join(repoRoot, 'server', 'src', 'models', 'migrations.js'))});
        runMigrations().then(r => { console.log('MIGRATIONS_OK ' + JSON.stringify(r)); process.exit(0); })
          .catch(e => { console.log('MIGRATIONS_FAIL ' + e.message); process.exit(1); });
      `], {
        cwd: repoRoot, encoding: 'utf8', timeout: 300000,
        env: { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(conn.port), DB_USER: APP_DB_USER, DB_PASSWORD: bundledPassword, DB_NAME: 'gold_testing', NODE_ENV: 'production' },
      });
      const out = `${child.stdout || ''}\n${child.stderr || ''}`;
      assert(child.status === 0 && out.includes('MIGRATIONS_OK'), `migrations failed: ${out.slice(-600)}`);
      const tc = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT count(*) FROM information_schema.tables WHERE table_name='token_counter'" });
      assert(tc === '1', 'token_counter missing');
      const idx = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname LIKE 'idx_%'" });
      assert(Number(idx) >= 6, `expected >=6 idx_ indexes, got ${idx}`);
      for (const [t, n] of Object.entries(EXPECTED)) {
        const c = await psql({ port: conn.port, password: bundledPassword, sql: `SELECT count(*) FROM ${t}` });
        assert(Number(c) === n, `post-migration ${t}=${c} expected ${n}`);
      }
      const tokCols = await psql({ port: conn.port, password: bundledPassword, sql: "SELECT count(*) FROM information_schema.columns WHERE table_name='tokens' AND column_name IN ('created_at','updated_at')" });
      assert(tokCols === '2', 'tokens timestamps not converged');
      console.log(`  migrations OK: token_counter=1, idx_*=${idx}, all counts preserved`);
    });

    await test('original .sql file unchanged (sha256)', async () => {
      assert(sha256(ORIGINAL) === shaBefore, 'ORIGINAL FILE MODIFIED');
      assert(fs.statSync(ORIGINAL).size === 925103, 'size changed');
    });
  } finally {
    for (const c of live) await stopLive(c);
    try {
      const tmpRoot = path.resolve(os.tmpdir());
      const resolved = path.resolve(root);
      if (resolved.startsWith(tmpRoot + path.sep) && fs.existsSync(path.join(root, '.ssg-real-import-test'))) {
        fs.rmSync(resolved, { recursive: true, force: true });
        console.log('Disposable test root cleaned.');
      }
    } catch (e) { console.log(`Cleanup warning: ${e.message} (left at ${root})`); }
  }

  const failures = results.filter((r) => r.status !== 'PASS');
  console.log(`SUMMARY ${results.length - failures.length}/${results.length} passed`);
  if (failures.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; });
