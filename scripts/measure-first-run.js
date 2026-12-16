// Disposable-profile measurement harness for bundled PostgreSQL first-run
// startup timing. Replicates the ensureBundledPostgres sequence used by
// main/servers.js with per-phase wall-clock reporting.
//
// Usage:
//   node scripts/measure-first-run.js launch   [userDataDir]
//   node scripts/measure-first-run.js launch2  [userDataDir]  (same as launch; PG left running -> adopt path)
//   node scripts/measure-first-run.js detect   [userDataDir]  (legacy detection only, read-only)
//   node scripts/measure-first-run.js stop     [userDataDir]
//   node scripts/measure-first-run.js wipe     [userDataDir]
//
// Never touches the real Electron userData dir or any non-disposable profile.

const path = require('path');
const os = require('os');
const fs = require('fs');
const {
  ensureBundledPostgres,
  stopPostgres,
  getOrLoadDbPassword,
  getPostgresDataDir,
  readPostmasterPid,
  isProcessAlive,
  BUNDLED_PG_MAJOR,
} = require('../main/database');
const { detectLegacyDatabase, buildDefaultLegacyCandidates } = require('../main/legacyMigration');

const binDir = path.resolve(__dirname, '..', 'postgres-runtime', 'postgres', 'bin');
const userDataDir = process.argv[3] || path.join(os.tmpdir(), `ssg-measure-${Date.now()}`);
const mode = process.argv[2] || 'launch';

const t0 = Date.now();
const lap = (label) => console.log(`[harness] ${label}: ${Date.now() - t0}ms`);

(async () => {
  console.log(`[harness] mode=${mode} userDataDir=${userDataDir} binDir=${binDir}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  if (mode === 'launch' || mode === 'launch2') {
    const result = await ensureBundledPostgres({
      force: true,
      userDataDir,
      binDir,
      skipAppDatabaseCreate: true,
    });
    lap(`ensureBundledPostgres DONE adopted=${result.adopted} initializedNewCluster=${result.initializedNewCluster} port=${result.port} pid=${result.pid}`);
    const pid = readPostmasterPid(getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR));
    console.log(`[harness] postmaster.pid=${pid} alive=${isProcessAlive(pid)}`);
    return;
  }

  if (mode === 'detect') {
    // Read-only legacy detection, same candidates servers.js uses by default.
    const detection = await detectLegacyDatabase({ binDir, candidates: buildDefaultLegacyCandidates() });
    lap(`detectLegacyDatabase DONE status=${detection.status}`);
    console.log(JSON.stringify({ status: detection.status, probed: detection.probed, source: detection.source ? { host: detection.source.host, port: detection.source.port, database: detection.source.database, serverVersion: detection.source.serverVersion } : null }, null, 2));
    return;
  }

  if (mode === 'stop') {
    const dataDir = getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR);
    const password = getOrLoadDbPassword(userDataDir, { dataDir });
    let port = null;
    try { port = JSON.parse(fs.readFileSync(path.join(userDataDir, 'db-connection.json'), 'utf8')).port; } catch (_) {}
    const result = await stopPostgres({ binDir, dataDir, userDataDir, port, user: 'ss_gold', password });
    lap(`stopPostgres DONE ${JSON.stringify(result)}`);
    return;
  }

  if (mode === 'wipe') {
    const dataDir = getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR);
    const pid = readPostmasterPid(dataDir);
    if (isProcessAlive(pid)) {
      console.log(`[harness] refusing wipe: postmaster pid ${pid} still alive - run stop first`);
      process.exit(2);
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
    lap(`wiped ${userDataDir}`);
    return;
  }

  throw new Error(`unknown mode ${mode}`);
})().catch((err) => {
  lap(`FAILED: ${err.message}`);
  process.exit(1);
});
