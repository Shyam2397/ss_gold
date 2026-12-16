const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..');
const binDir = path.join(repoRoot, 'postgres-runtime', 'postgres', 'bin');
const DB_NAME = 'ss_gold_test_crashrecovery';
const DB_USER = 'ss_gold';

const {
  APP_DB_USER,
  BUNDLED_PG_MAJOR,
  ensureAppDatabase,
  ensureBundledPostgres,
  ensureInitialized,
  getOrLoadDbPassword,
  getPostgresDataDir,
  getRestoreJournalPath,
  readRestoreJournal,
  resolvePostgresBinDir,
  startPostgres,
  stopPostgres,
  validateDataDirectory,
  writeRestoreJournal,
} = require('../main/database');
const { createManualBackup, restoreBackup } = require('../main/backupRestore');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function runPsql({ port, password, database = 'postgres', sql }) {
  return new Promise((resolve, reject) => {
    const psql = path.join(binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
    execFile(
      psql,
      ['-h', '127.0.0.1', '-p', String(port), '-U', DB_USER, '-d', database, '-t', '-A', '-c', sql],
      { env: { ...process.env, PGPASSWORD: password }, timeout: 30000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) err.message = `${err.message}\n${String(stderr || '').trim()}`.trim();
        if (err) reject(err);
        else resolve(String(stdout).trim());
      }
    );
  });
}

async function queryMarker(port, password) {
  return runPsql({ port, password, database: DB_NAME, sql: "SELECT value FROM crash_marker WHERE id = 1" });
}

async function stopScenarioPostgres({ dataDir, userDataDir, port, password }) {
  if (!port || !fs.existsSync(dataDir)) return;
  try {
    await stopPostgres({
      binDir, dataDir, userDataDir, port, user: APP_DB_USER, password, host: '127.0.0.1',
    });
  } catch (err) {
    // stopPostgres already refuses to signal unverified clusters. Surface other
    // failures only if the postmaster is demonstrably still alive.
    const pidPath = path.join(dataDir, 'postmaster.pid');
    if (fs.existsSync(pidPath)) throw err;
  }
}

function copyDirectory(source, dest) {
  assert(fs.existsSync(source), `template directory missing: ${source}`);
  assert(!fs.existsSync(dest), `destination already exists: ${dest}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(source, dest, { recursive: true });
}

async function setupCluster({ root, dataDir, password, port, value, amount }) {
  await ensureInitialized({ binDir, dataDir, password, expectedMajor: BUNDLED_PG_MAJOR });
  await startPostgres({ binDir, dataDir, userDataDir: root, port, host: '127.0.0.1' });
  try {
    await ensureAppDatabase({
      binDir, host: '127.0.0.1', port, user: APP_DB_USER, password, databaseName: DB_NAME,
    });
    const sql = [
      'CREATE TABLE users (id integer PRIMARY KEY, username text NOT NULL, password text NOT NULL)',
      'CREATE TABLE tokens (id integer PRIMARY KEY, token_no text NOT NULL, amount numeric NOT NULL, is_paid integer NOT NULL)',
      'CREATE TABLE crash_marker (id integer PRIMARY KEY, value text NOT NULL)',
      "INSERT INTO users VALUES (1, 'ADMIN', 'test-only')",
      `INSERT INTO tokens VALUES (1, 'T-1', ${amount}, 1)`,
      `INSERT INTO crash_marker VALUES (1, '${value}')`,
    ].join('; ');
    await runPsql({ port, password, database: DB_NAME, sql });
  } finally {
    await stopPostgres({
      binDir, dataDir, userDataDir: root, port, user: APP_DB_USER, password, host: '127.0.0.1',
    });
  }
}

async function childRecoverMain() {
  const [, , , userDataDir, portStart, databaseName] = process.argv;
  const result = await ensureBundledPostgres({
    force: true,
    binDir,
    userDataDir,
    portStart: Number(portStart),
    databaseName,
    skipAppDatabaseCreate: false,
  });
  process.stdout.write(`RESULT_JSON:${JSON.stringify({
    port: result.connection.port,
    database: result.connection.database,
    user: result.connection.user,
    adopted: result.adopted,
    initializedNewCluster: result.initializedNewCluster,
  })}\n`);
}

async function childStartOnlyMain() {
  const [, , , userDataDir, dataDir, port] = process.argv;
  const started = await startPostgres({
    binDir, dataDir, userDataDir, port: Number(port), host: '127.0.0.1',
  });
  process.stdout.write(`RESULT_JSON:${JSON.stringify({ port: started.port, pid: started.pid })}\n`);
}

if (process.argv.includes('--recover')) {
  childRecoverMain().then(() => process.exit(0)).catch((err) => {
    process.stderr.write(`RESULT_ERROR:${err && err.stack || err}\n`);
    process.exit(3);
  });
} else if (process.argv.includes('--start-only')) {
  childStartOnlyMain().then(() => process.exit(0)).catch((err) => {
    process.stderr.write(`RESULT_ERROR:${err && err.stack || err}\n`);
    process.exit(3);
  });
} else {
  main().catch((err) => {
    console.error(err && err.stack || err);
    process.exitCode = 1;
  });
}

async function main() {
  assert(fs.existsSync(path.join(binDir, process.platform === 'win32' ? 'postgres.exe' : 'postgres')), 'bundled PostgreSQL binaries not found');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssg-crash-recovery-'));
  const markerPath = path.join(root, '.ssg-crash-recovery-test');
  fs.writeFileSync(markerPath, 'ssg-step63-disposable-test\n', 'utf8');
  console.log(`Disposable test root: ${root}`);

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

  const baseUserData = path.join(root, 'base-userdata');
  const originalDataDir = getPostgresDataDir(baseUserData);
  const restoredRoot = path.join(baseUserData, 'restored-base');
  const restoredDataDir = getPostgresDataDir(restoredRoot);
  const basePassword = getOrLoadDbPassword(baseUserData, { dataDir: originalDataDir });
  const basePasswordFile = path.join(baseUserData, 'db-password');

  await setupCluster({
    root: baseUserData, dataDir: originalDataDir, password: basePassword,
    port: 55450, value: 'original', amount: 10,
  });
  await setupCluster({
    root: restoredRoot, dataDir: restoredDataDir, password: basePassword,
    port: 55451, value: 'restored', amount: 20,
  });

  let scenarioSeq = 0;
  function makeScenario(label, layout) {
    scenarioSeq += 1;
    const ts = 1730000000000 + scenarioSeq * 1000;
    const userDataDir = path.join(root, `scenario-${label}`);
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.copyFileSync(basePasswordFile, path.join(userDataDir, 'db-password'));
    const A = getPostgresDataDir(userDataDir);
    const P = path.join(userDataDir, 'postgres-data', `18.pre-restore-${ts}`);
    const Rroot = path.join(userDataDir, `postgres-data-restore-${ts}`);
    const R = getPostgresDataDir(Rroot);
    if (layout.A) copyDirectory(layout.A === 'original' ? originalDataDir : restoredDataDir, A);
    if (layout.P) copyDirectory(originalDataDir, P);
    if (layout.R) copyDirectory(restoredDataDir, R);
    let journal = null;
    if (layout.journal) {
      journal = writeRestoreJournal(userDataDir, {
        operationId: `${ts}-test-${label}`,
        phase: layout.journal.phase,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expectedMajor: BUNDLED_PG_MAJOR,
        activeDataDir: A,
        preservedDataDir: P,
        preparedDataDir: R,
        hadActiveDirectory: layout.journal.hadActiveDirectory !== false,
      });
      const serialized = JSON.stringify(journal).toLowerCase();
      assert(!serialized.includes('password') && !serialized.includes(basePassword), 'journal must not contain credentials');
    }
    return {
      label, userDataDir, A, P, R, Rroot, ts,
      portStart: 55500 + scenarioSeq * 100,
      password: basePassword,
    };
  }

  function runChild(args) {
    return spawnSync(process.execPath, [__filename, ...args], {
      cwd: repoRoot, encoding: 'utf8', timeout: 600000,
    });
  }

  function runRecoveryChild(scenario) {
    const res = runChild(['--recover', scenario.userDataDir, String(scenario.portStart), DB_NAME]);
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const match = combined.match(/RESULT_JSON:(\{.*\})/);
    assert(res.status === 0 && match, `recovery child failed (status=${res.status}): ${combined}`);
    return { ...JSON.parse(match[1]), raw: combined };
  }

  async function assertRecoveredToOriginal(scenario, childResult) {
    const value = await queryMarker(childResult.port, scenario.password);
    assert(value === 'original', `expected original marker, got ${value}`);
    assert(!fs.existsSync(getRestoreJournalPath(scenario.userDataDir)), 'restore journal was not cleared');
    assert(readRestoreJournal(scenario.userDataDir) === null, 'restore journal still readable after recovery');
    const validation = validateDataDirectory(scenario.A);
    assert(validation.state === 'initialized' && validation.version === BUNDLED_PG_MAJOR, 'active directory is not initialized PG18');
    assert(!fs.existsSync(scenario.P), 'preserved original directory should have been moved back to active');
    assert(fs.existsSync(scenario.R), 'rolled-back/prepared directory should be preserved');
    assert(validateDataDirectory(scenario.R).version === BUNDLED_PG_MAJOR, 'preserved prepared directory has wrong major');
  }

  async function runScenario(label, layout, prepare) {
    const scenario = makeScenario(label, layout);
    let childResult = null;
    try {
      if (prepare) await prepare(scenario);
      childResult = runRecoveryChild(scenario);
      await assertRecoveredToOriginal(scenario, childResult);
    } finally {
      if (childResult) {
        await stopScenarioPostgres({
          dataDir: scenario.A, userDataDir: scenario.userDataDir,
          port: childResult.port, password: scenario.password,
        });
      }
    }
    return scenario;
  }

  await test('point-1-before-A-to-P', async () => {
    await runScenario('point1', {
      A: 'original', R: true,
      journal: { phase: 'switch-start' },
    });
  });

  await test('point-2-after-A-to-P-before-R-to-A', async () => {
    await runScenario('point2', {
      P: true, R: true,
      journal: { phase: 'active-preserved' },
    });
  });

  await test('point-3-after-R-to-A-before-backend-start', async () => {
    await runScenario('point3', {
      A: 'restored', P: true,
      journal: { phase: 'prepared-installed' },
    });
  });

  await test('point-4-after-PG-start-before-health', async () => {
    await runScenario('point4', {
      A: 'restored', P: true,
      journal: { phase: 'prepared-installed' },
    }, async (scenario) => {
      await startPostgres({
        binDir, dataDir: scenario.A, userDataDir: scenario.userDataDir,
        port: scenario.portStart, host: '127.0.0.1',
      });
    });
  });

  await test('point-5a-during-rollback-A-to-R-done', async () => {
    await runScenario('point5a', {
      P: true, R: true,
      journal: { phase: 'recovering-original' },
    });
  });

  await test('point-5b-during-rollback-P-to-A-done', async () => {
    await runScenario('point5b', {
      A: 'original', R: true,
      journal: { phase: 'recovering-original' },
    });
  });

  await test('point-6-app-shutdown-restart-new-process', async () => {
    await runScenario('point6', {
      A: 'restored', P: true,
      journal: { phase: 'prepared-installed' },
    }, async (scenario) => {
      const res = runChild(['--start-only', scenario.userDataDir, scenario.A, String(scenario.portStart)]);
      assert(res.status === 0, `start-only child failed: ${res.stdout}\n${res.stderr}`);
    });
  });

  await test('legacy-interrupted-artifacts-without-journal-fail-closed', async () => {
    const scenario = makeScenario('legacy-no-journal', { P: true, R: true, journal: null });
    const res = runChild(['--recover', scenario.userDataDir, String(scenario.portStart), DB_NAME]);
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert(res.status !== 0, 'recovery child unexpectedly succeeded');
    assert(combined.includes('Restore crash recovery stopped startup'), 'missing fail-closed recovery error');
    assert(combined.includes('no restore journal was found'), 'missing legacy artifact explanation');
    assert(!fs.existsSync(scenario.A), 'empty active directory was initialized over interrupted artifacts');
    assert(fs.existsSync(scenario.P) && fs.existsSync(scenario.R), 'preserved/prepared directories were not preserved');
    assert(!fs.existsSync(getRestoreJournalPath(scenario.userDataDir)), 'journal unexpectedly created');
  });

  await test('regression-genuine-first-install', async () => {
    const userDataDir = path.join(root, 'first-install-userdata');
    fs.mkdirSync(userDataDir, { recursive: true });
    const result = await ensureBundledPostgres({
      force: true, binDir, userDataDir, portStart: 55900,
      databaseName: DB_NAME, skipAppDatabaseCreate: false,
    });
    try {
      assert(result.initializedNewCluster === true, 'first install did not initialize a new cluster');
      const exists = await runPsql({
        port: result.connection.port, password: result.connection.password,
        database: 'postgres', sql: `SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'`,
      });
      assert(exists === '1', 'first-install disposable database was not created');
      assert(!fs.existsSync(getRestoreJournalPath(userDataDir)), 'journal unexpectedly present after first install');
    } finally {
      await stopPostgres({
        binDir, dataDir: getPostgresDataDir(userDataDir), userDataDir,
        port: result.connection.port, user: APP_DB_USER, password: result.connection.password,
      });
    }
  });

  await test('regression-normal-backup-and-restore', async () => {
    const scenario = makeScenario('normal-restore', { A: 'original', journal: null });
    const backupDir = path.join(scenario.userDataDir, 'db-backups');
    let restoredBaseConn = null;
    let activeConnInfo = null;
    let afterConn = null;
    try {
      await startPostgres({
        binDir, dataDir: restoredDataDir, userDataDir: restoredRoot, port: 55451, host: '127.0.0.1',
      });
      restoredBaseConn = { host: '127.0.0.1', port: 55451, user: APP_DB_USER, password: basePassword, database: DB_NAME };
      const created = await createManualBackup({
        binDir, connection: restoredBaseConn, backupDir, appVersion: 'step63-test',
      });
      await stopPostgres({
        binDir, dataDir: restoredDataDir, userDataDir: restoredRoot,
        port: 55451, user: APP_DB_USER, password: basePassword,
      });
      restoredBaseConn = null;

      const bundled = await ensureBundledPostgres({
        force: true, binDir, userDataDir: scenario.userDataDir,
        portStart: scenario.portStart, databaseName: DB_NAME, skipAppDatabaseCreate: false,
      });
      activeConnInfo = bundled.connection;

      const result = await restoreBackup({
        binDir, backupDir, userDataDir: scenario.userDataDir,
        name: created.file, activeConnection: activeConnInfo,
        portStart: scenario.portStart,
        hooks: {
          stopActive: async () => {
            await stopPostgres({
              binDir, dataDir: scenario.A, userDataDir: scenario.userDataDir,
              port: activeConnInfo.port, user: APP_DB_USER, password: scenario.password,
            });
          },
          startBackend: async (opts = {}) => {
            const next = await ensureBundledPostgres({
              force: true, binDir, userDataDir: scenario.userDataDir,
              portStart: scenario.portStart, databaseName: DB_NAME,
              skipAppDatabaseCreate: false,
              skipRestoreRecovery: Boolean(opts.skipRestoreRecovery),
            });
            afterConn = next.connection;
          },
        },
      });

      assert(result.status === 'restored', 'normal restore did not report restored');
      assert(afterConn, 'normal restore backend hook did not start');
      assert(!fs.existsSync(getRestoreJournalPath(scenario.userDataDir)), 'journal not cleared after healthy normal restore');
      const value = await queryMarker(afterConn.port, scenario.password);
      assert(value === 'restored', `expected restored marker after normal restore, got ${value}`);
      assert(fs.existsSync(scenario.P) || fs.existsSync(result.preservedDir || ''), 'preserved original directory missing after normal restore');
    } finally {
      if (restoredBaseConn) {
        await stopScenarioPostgres({ dataDir: restoredDataDir, userDataDir: restoredRoot, port: restoredBaseConn.port, password: basePassword });
      }
      const connToStop = afterConn || activeConnInfo;
      if (connToStop) {
        await stopScenarioPostgres({ dataDir: scenario.A, userDataDir: scenario.userDataDir, port: connToStop.port, password: scenario.password });
      }
    }
  });

  const failures = results.filter((r) => r.status !== 'PASS');
  console.log(`SUMMARY ${results.length - failures.length}/${results.length} passed`);
  if (failures.length) {
    console.log(`FAILURES retained for inspection: ${root}`);
    process.exitCode = 1;
    return;
  }

  const tmpRoot = path.resolve(os.tmpdir());
  const resolvedRoot = path.resolve(root);
  assert(resolvedRoot.startsWith(tmpRoot + path.sep), 'refusing cleanup outside temp root');
  assert(fs.existsSync(markerPath), 'refusing cleanup without ownership marker');
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
  console.log('Disposable test root cleaned after verified ownership check.');
}
