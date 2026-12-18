// Date-handling regression tests for the DD-MM-YYYY -> Postgres DATE bug.
//
// Runs the REAL server controllers (tokens, skin_tests, expenses,
// cash_adjustments, pure_exchange) against a DISPOSABLE bundled PostgreSQL
// cluster with the real migration schema. Verifies:
//   - ISO 'YYYY-MM-DD' payloads store the exact calendar day (incl. year
//     boundaries), under both MDY and DMY session DateStyle.
//   - Display-formatted 'DD-MM-YYYY' payloads are rejected with HTTP 400,
//     never reaching Postgres (previously 500 / 22008).
//   - Invalid calendar dates ('2026-02-30') are rejected with 400.
//   - token_counter / token numbering behaviour is unchanged.
//   - Pre-existing rows are not modified.
//
// Disposable only: everything lives under a marked %TEMP% root and is
// removed afterwards. No production or customer database is contacted.

const fs = require('fs');
const os = require('os');
const path = require('path');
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

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, status: 'PASS' }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, status: 'FAIL', error: e.message }); console.log(`FAIL ${name}: ${e.message}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const runProcess = (file, args, { env, timeoutMs = 120000 } = {}) =>
  new Promise((resolve, reject) => {
    const { execFile } = require('child_process');
    execFile(file, args, { env: env || process.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.message = `${path.basename(file)} failed: ${err.message}\n${String(stderr || '').trim()}`.trim(); reject(err); }
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
const binExe = (n) => path.join(binDir, process.platform === 'win32' ? `${n}.exe` : n);

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-date-test-'));
  fs.writeFileSync(path.join(root, '.ssg-date-test'), 'disposable\n', 'utf8');
  console.log(`Disposable test root: ${root}`);

  const userDataDir = path.join(root, 'app-userdata');
  const bundledPassword = getOrLoadDbPassword(userDataDir, { dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR) });
  const live = [];
  let pool = null;

  try {
    const bundled = await ensureBundledPostgres({
      force: true, binDir, userDataDir, portStart: await findFreePort(55850),
      databaseName: 'gold_testing', skipAppDatabaseCreate: false, skipRestoreRecovery: true,
    });
    const conn = bundled.connection;
    live.push({ dataDir: getPostgresDataDir(userDataDir), userDataDir, port: conn.port, user: APP_DB_USER, password: bundledPassword });
    await ensureAppDatabase({ binDir, host: '127.0.0.1', port: conn.port, user: APP_DB_USER, password: bundledPassword, databaseName: 'gold_testing' });

    // Real schema via the real migration runner (child process, env-scoped).
    const mig = spawnSync(process.execPath, ['-e', `
      const { runMigrations } = require(${JSON.stringify(path.join(repoRoot, 'server', 'src', 'models', 'migrations.js'))});
      runMigrations().then(r => { console.log('MIGRATIONS_OK ' + JSON.stringify(r)); process.exit(0); })
        .catch(e => { console.log('MIGRATIONS_FAIL ' + e.message); process.exit(1); });
    `], {
      cwd: repoRoot, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(conn.port), DB_USER: APP_DB_USER, DB_PASSWORD: bundledPassword, DB_NAME: 'gold_testing', NODE_ENV: 'production' },
    });
    assert(mig.status === 0 && mig.stdout.includes('MIGRATIONS_OK'), `migrations failed: ${(mig.stdout || '') + (mig.stderr || '')}`.slice(-500));
    console.log('  migrations applied (real schema incl. token_counter)');

    // Point the server's pg pool at the disposable cluster, then load the
    // real controllers.
    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = String(conn.port);
    process.env.DB_USER = APP_DB_USER;
    process.env.DB_PASSWORD = bundledPassword;
    process.env.DB_NAME = 'gold_testing';
    process.env.NODE_ENV = 'test';

    ({ pool } = require(path.join(repoRoot, 'server', 'src', 'config', 'database')));
    const tokensController = require(path.join(repoRoot, 'server', 'src', 'controllers', 'tokensController'));
    const skinTestsController = require(path.join(repoRoot, 'server', 'src', 'controllers', 'skinTestsController'));
    const expensesController = require(path.join(repoRoot, 'server', 'src', 'controllers', 'expensesController'));
    const cashAdjustmentController = require(path.join(repoRoot, 'server', 'src', 'controllers', 'cashAdjustmentController'));
    const pureExchangeController = require(path.join(repoRoot, 'server', 'src', 'controllers', 'pureExchangeController'));

    const mkRes = () => {
      const r = { statusCode: 200, body: null };
      r.status = (c) => { r.statusCode = c; return r; };
      r.json = (b) => { r.body = b; return r; };
      return r;
    };
    const mkReq = (body = {}, params = {}) => ({ body, params, query: {} });
    const call = async (fn, body, params) => {
      const res = mkRes();
      await fn(mkReq(body, params), res);
      return res;
    };
    const psql = async (sql) => {
      const { stdout } = await runProcess(binExe('psql'),
        ['-h', '127.0.0.1', '-p', String(conn.port), '-U', APP_DB_USER, '-d', 'gold_testing', '-t', '-A', '-c', sql],
        { env: { ...process.env, PGPASSWORD: bundledPassword } });
      return stdout.trim();
    };

    // ---- Baseline: prove the original failure mode on this cluster ---------
    await test('repro: raw DD-MM-YYYY fails under default MDY DateStyle (22008)', async () => {
      const style = await psql('SHOW DateStyle');
      assert(/MDY/i.test(style), `expected MDY DateStyle, got ${style}`);
      let failed = null;
      try {
        await pool.query("INSERT INTO tokens (token_no,date,time,code,name,test,weight,sample,amount,is_paid) VALUES ('REPRO','17-12-2026','10:00','0001','x','t',1,'s',1,0)");
      } catch (e) { failed = e; }
      assert(failed, 'DD-MM-YYYY insert unexpectedly succeeded under MDY');
      assert(failed.code === '22008', `expected 22008, got ${failed.code}: ${failed.message}`);
      await pool.query("DELETE FROM tokens WHERE token_no='REPRO'").catch(() => {});
    });

    // ---- createToken -------------------------------------------------------
    let tokenId;
    await test('createToken: ISO 2026-12-17 stores 2026-12-17', async () => {
      const res = await call(tokensController.createToken, {
        date: '2026-12-17', time: '10:30', code: '1234', name: 'Test User',
        test: 'Skin Testing', weight: '10.500', sample: 'S1', amount: '5000.00',
      });
      assert(res.statusCode === 201, `status=${res.statusCode} body=${JSON.stringify(res.body)}`);
      const stored = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD')||'|'||time FROM tokens WHERE token_no='${res.body.tokenNo}'`);
      assert(stored.startsWith('2026-12-17|'), `stored=${stored}`);
      tokenId = res.body.id;
    });

    await test('createToken: rejects DD-MM-YYYY with 400 (not 500)', async () => {
      const res = await call(tokensController.createToken, {
        date: '17-12-2026', time: '10:30', code: '1234', name: 'X',
        test: 't', weight: '1', sample: 's', amount: '1',
      });
      assert(res.statusCode === 400, `status=${res.statusCode}`);
      assert(/YYYY-MM-DD/i.test(res.body.error || ''), `error=${res.body.error}`);
      const n = await psql("SELECT count(*) FROM tokens WHERE name='X'");
      assert(n === '0', 'rejected row was inserted');
    });

    await test('createToken: year boundaries 2026-01-01 and 2026-12-31', async () => {
      for (const [iso, dmy] of [['2026-01-01', '01-01-2026'], ['2026-12-31', '31-12-2026']]) {
        const res = await call(tokensController.createToken, {
          date: iso, time: '09:15', code: '9999', name: `B${dmy}`, test: 't',
          weight: '1', sample: 's', amount: '1', tokenNo: `B${dmy.slice(0, 2)}`,
        });
        assert(res.statusCode === 201, `${iso}: status=${res.statusCode} ${JSON.stringify(res.body)}`);
        const stored = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD') FROM tokens WHERE id=${res.body.id}`);
        assert(stored === iso, `${iso} stored as ${stored}`);
      }
    });

    await test('createToken: impossible date 2026-02-30 rejected 400', async () => {
      const res = await call(tokensController.createToken, {
        date: '2026-02-30', time: '10:00', code: '1', name: 'X', test: 't',
        weight: '1', sample: 's', amount: '1',
      });
      assert(res.statusCode === 400, `status=${res.statusCode}`);
    });

    await test('createToken: bad time rejected 400', async () => {
      const res = await call(tokensController.createToken, {
        date: '2026-12-17', time: '25:99', code: '1', name: 'X', test: 't',
        weight: '1', sample: 's', amount: '1',
      });
      assert(res.statusCode === 400, `status=${res.statusCode}`);
    });

    // ---- token_counter behaviour ------------------------------------------
    await test('token_counter: explicit non-sequential tokenNo leaves counter untouched', async () => {
      const before = await psql('SELECT letter||token_number FROM token_counter WHERE id=1');
      const res = await call(tokensController.createToken, {
        tokenNo: 'CUSTOM-1', date: '2026-12-17', time: '11:00', code: '1', name: 'Custom',
        test: 't', weight: '1', sample: 's', amount: '1',
      });
      assert(res.statusCode === 201, `status=${res.statusCode} ${JSON.stringify(res.body)}`);
      const after = await psql('SELECT letter||token_number FROM token_counter WHERE id=1');
      assert(before === after, `counter moved ${before} -> ${after}`);
    });

    await test('token_counter: empty tokenNo auto-assigns and advances counter', async () => {
      const before = await psql('SELECT letter||token_number FROM token_counter WHERE id=1');
      const res = await call(tokensController.createToken, {
        tokenNo: '', date: '2026-12-17', time: '11:05', code: '1', name: 'Auto',
        test: 't', weight: '1', sample: 's', amount: '1',
      });
      assert(res.statusCode === 201, `status=${res.statusCode} ${JSON.stringify(res.body)}`);
      assert(/^[A-Z]\d+$/.test(res.body.tokenNo), `auto tokenNo=${res.body.tokenNo}`);
      const after = await psql('SELECT letter||token_number FROM token_counter WHERE id=1');
      assert(after !== before, `counter did not advance (${before} -> ${after})`);
    });

    // ---- updateToken --------------------------------------------------------
    await test('updateToken: ISO update stores correct date', async () => {
      const customId = await psql("SELECT id FROM tokens WHERE token_no='CUSTOM-1'");
      assert(customId, 'CUSTOM-1 row missing');
      const res = await call(tokensController.updateToken, {
        tokenNo: 'CUSTOM-1', date: '2026-06-15', time: '14:45', code: '2', name: 'Renamed',
        test: 'Photo Testing', weight: '2.500', sample: 'S2', amount: '7500.00',
      }, { id: customId });
      assert(res.statusCode === 200, `status=${res.statusCode} ${JSON.stringify(res.body)}`);
      const stored = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD') FROM tokens WHERE id=${customId}`);
      assert(stored === '2026-06-15', `stored=${stored}`);
    });

    await test('updateToken: DD-MM-YYYY rejected 400, row unchanged', async () => {
      const customId = await psql("SELECT id FROM tokens WHERE token_no='CUSTOM-1'");
      const res = await call(tokensController.updateToken, {
        tokenNo: 'CUSTOM-1', date: '15-06-2026', time: '14:45', code: '2', name: 'Renamed',
        test: 't', weight: '1', sample: 's', amount: '1',
      }, { id: customId });
      assert(res.statusCode === 400, `status=${res.statusCode}`);
      const stored = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD')||'|'||name FROM tokens WHERE token_no='CUSTOM-1'`);
      assert(stored === '2026-06-15|Renamed', `row changed: ${stored}`);
    });

    // ---- other controllers --------------------------------------------------
    await test('skinTests: ISO create 201, DD-MM-YYYY rejected 400', async () => {
      const ok = await call(skinTestsController.createSkinTest, {
        tokenNo: 'CUSTOM-1', date: '2026-12-17', time: '10:30', name: 'Test User',
        weight: '10.5', sample: 'S1', highest: '1', average: '1',
      });
      assert(ok.statusCode === 201, `ISO status=${ok.statusCode} ${JSON.stringify(ok.body)}`);
      const bad = await call(skinTestsController.createSkinTest, {
        tokenNo: 'CUSTOM-2', date: '17-12-2026', time: '10:30', name: 'X', weight: '1', sample: 's',
      });
      assert(bad.statusCode === 400, `DMY status=${bad.statusCode}`);
      const stored = await psql("SELECT TO_CHAR(date,'YYYY-MM-DD') FROM skin_tests WHERE token_no='CUSTOM-1'");
      assert(stored === '2026-12-17', `stored=${stored}`);
    });

    await test('expenses: ISO create 201, DD-MM-YYYY rejected 400', async () => {
      const ok = await call(expensesController.createExpense, {
        date: '2026-12-17', expense_type: 'Test Expense', amount: '100', paid_to: 'X', pay_mode: 'Cash', remarks: '',
      });
      assert(ok.statusCode === 201, `ISO status=${ok.statusCode} ${JSON.stringify(ok.body)}`);
      const bad = await call(expensesController.createExpense, {
        date: '17-12-2026', expense_type: 'Test Expense', amount: '100',
      });
      assert(bad.statusCode === 400, `DMY status=${bad.statusCode}`);
    });

    await test('cash_adjustments: ISO create 201, DD-MM-YYYY rejected 400', async () => {
      const ok = await call(cashAdjustmentController.createCashAdjustment, {
        date: '2026-12-17', time: '10:30', amount: '50', adjustment_type: 'addition',
        reason: 'test', entered_by: 'ADMIN',
      });
      assert(ok.statusCode === 201, `ISO status=${ok.statusCode} ${JSON.stringify(ok.body)}`);
      const bad = await call(cashAdjustmentController.createCashAdjustment, {
        date: '17-12-2026', time: '10:30', amount: '50', adjustment_type: 'addition',
      });
      assert(bad.statusCode === 400, `DMY status=${bad.statusCode}`);
    });

    await test('pure_exchange: ISO create 201, DD-MM-YYYY rejected 400', async () => {
      const ok = await call(pureExchangeController.createPureExchange, {
        token_no: 'CUSTOM-1', date: '2026-12-17', time: '10:30', weight: '1',
        highest: '1', hWeight: '1', average: '1', aWeight: '1',
        goldFineness: '1', gWeight: '1', exGold: '1', exWeight: '1',
      });
      assert(ok.statusCode === 200, `ISO status=${ok.statusCode} ${JSON.stringify(ok.body)}`);
      // RETURNING * must also surface 'YYYY-MM-DD' text, not a shifted Date.
      assert(ok.body.data && ok.body.data.date === '2026-12-17', `response date=${ok.body.data && ok.body.data.date}`);
      const bad = await call(pureExchangeController.createPureExchange, {
        token_no: 'CUSTOM-2', date: '17-12-2026', time: '10:30',
      });
      assert(bad.statusCode === 400, `DMY status=${bad.statusCode}`);
    });

    // ---- DateStyle robustness ----------------------------------------------
    await test('DateStyle DMY: ISO still stores the same calendar day', async () => {
      await psql(`ALTER DATABASE gold_testing SET DateStyle TO 'SQL, DMY'`);
      try {
        // New session picks up the DB-level setting.
        const style = await psql('SHOW DateStyle');
        assert(/DMY/i.test(style), `expected DMY, got ${style}`);
        const res = await call(tokensController.createToken, {
          date: '2026-12-17', time: '12:00', code: '1', name: 'DMYTest', test: 't',
          weight: '1', sample: 's', amount: '1',
        });
        assert(res.statusCode === 201, `status=${res.statusCode}`);
        const stored = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD') FROM tokens WHERE id=${res.body.id}`);
        assert(stored === '2026-12-17', `under DMY stored=${stored}`);
        // And the dangerous ambiguity, demonstrated: the same DMY-looking
        // string means a different day under DMY - which is why the API must
        // never accept it.
        const amb = await psql(`SET DateStyle TO 'SQL, DMY'; SELECT '17-12-2026'::date`);
        // SQL,DMY displays as DD/MM/YYYY - '17/12/2026' is 17 Dec, proving the
        // same literal means a different day depending on DateStyle.
        assert(/17\/12\/2026|2026-12-17/.test(amb), `DMY parse unexpected: ${amb}`);
      } finally {
        await psql(`ALTER DATABASE gold_testing RESET DateStyle`);
      }
    });

    // ---- Existing data untouched --------------------------------------------
    await test('pre-existing rows unmodified by validation changes', async () => {
      const counts = await psql(`SELECT (SELECT count(*) FROM tokens)||'|'||(SELECT count(*) FROM skin_tests)||'|'||(SELECT count(*) FROM expenses)||'|'||(SELECT count(*) FROM cash_adjustments)||'|'||(SELECT count(*) FROM pure_exchange)`);
      const sentinel = await psql(`SELECT TO_CHAR(date,'YYYY-MM-DD')||'|'||name FROM tokens WHERE token_no='CUSTOM-1'`);
      assert(sentinel === '2026-06-15|Renamed', `sentinel changed: ${sentinel}`);
      console.log(`  counts: ${counts}`);
    });
  } finally {
    for (const c of live) {
      try { await stopPostgres({ binDir, dataDir: c.dataDir, userDataDir: c.userDataDir, port: c.port, user: c.user, password: c.password }); } catch (_) {}
    }
    try { if (pool) await pool.end(); } catch (_) {}
    try {
      if (root.startsWith(os.tmpdir()) && fs.existsSync(path.join(root, '.ssg-date-test'))) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    } catch (_) {}
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
