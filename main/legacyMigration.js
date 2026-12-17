const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { resolvePostgresBinDir, probeReady, BUNDLED_PG_MAJOR } = require('./database');

// Legacy external-PostgreSQL -> bundled-PostgreSQL migration importer.
// Safety invariants:
//  - the legacy database is only ever READ (pg_dump + SELECTs); it is never
//    written to, and its data directory is never touched
//  - detection never guesses credentials: documented shipped defaults are
//    the only automatic candidates; anything reachable-but-unauthenticated
//    returns 'blocked' (support-assisted credentials required), never a
//    silent skip of a detected database
//  - an existing SS Gold database is recognised by table fingerprint, so an
//    unrelated PostgreSQL instance is never mistaken for a customer database
//  - restore target must not already contain tables; failed restores of a
//    target created by THIS run are cleaned up (that target only)
//  - db-mode.json (the switch) is written atomically, LAST, only after
//    backup + restore + verification all succeed; absent marker = the app
//    keeps using the legacy external database (rollback by doing nothing)
//  - passwords travel only via PGPASSWORD env; never argv, logs, or the
//    returned metadata/marker objects

const CORE_TABLES = [
  'users', 'tokens', 'skin_tests', 'pure_exchange', 'entries',
  'expense_master', 'expenses', 'cash_adjustments', 'company_details',
];

const log = (...args) => console.log('[LegacyMigration]', ...args);

function markTiming(label, startedAt) {
  log(`timing ${label}: ${Date.now() - startedAt}ms`);
  return Date.now();
}

const runProcess = (file, args, { env, timeoutMs = 180000 } = {}) =>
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

const binExe = (binDir, name) => path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name);

// Parse the major version from a SHOW server_version string
// (e.g. "18.6 (Debian 18.6-1.pgdg12+2)" -> 18). Null when unverifiable.
function parseMajorVersion(serverVersion) {
  if (typeof serverVersion !== 'string') return null;
  const match = /^\s*(\d+)/.exec(serverVersion);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  return Number.isInteger(major) && major > 0 ? major : null;
}

// Compatibility gate: only sources at or below the bundled major may be
// imported (newer dumps cannot be relied on to restore into older servers).
// Missing/malformed versions are unverifiable and therefore blocked.
function evaluateSourceMajorGate(serverVersion) {
  const major = parseMajorVersion(serverVersion);
  if (major === null) {
    return {
      allowed: false, major,
      reason: 'version-unverifiable',
      detail: 'Legacy PostgreSQL version could not be determined from the server identity. Migration stopped; no backup, restore, or switch was attempted.',
    };
  }
  if (major > BUNDLED_PG_MAJOR) {
    return {
      allowed: false, major,
      reason: 'source-major-newer-than-bundled',
      detail: `Legacy PostgreSQL major ${major} is newer than the bundled major ${BUNDLED_PG_MAJOR}. Migration stopped before backup/restore; keep using the external database or upgrade the bundled binaries first.`,
    };
  }
  return { allowed: true, major };
}

function assertValidIdentifier(name, label) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name || '') || (name && name.length > 63)) {
    throw new Error(`Invalid ${label} refused: ${String(name).slice(0, 64)}`);
  }
}

// The documented shipped defaults (server config defaults + PG default port).
function buildDefaultLegacyCandidates() {
  return [
    { host: '127.0.0.1', port: 5433, user: 'postgres', password: 'postgres', database: 'gold_testing' },
    { host: '127.0.0.1', port: 5432, user: 'postgres', password: 'postgres', database: 'gold_testing' },
  ];
}

async function psqlQuery(binDir, conn, database, sql) {
  const { stdout } = await runProcess(
    binExe(binDir, 'psql'),
    ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', database, '-t', '-A', '-c', sql],
    { env: { ...process.env, PGPASSWORD: conn.password }, timeoutMs: 30000 }
  );
  return stdout.trim();
}

async function listTables(binDir, conn, database) {
  const out = await psqlQuery(binDir, conn, database,
    "SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  return out ? out.split(',').filter(Boolean) : [];
}

async function captureLegacySnapshot(binDir, conn) {
  const present = CORE_TABLES.filter((t) => conn.__presentTables ? conn.__presentTables.includes(t) : true);
  const tables = present.length ? present : CORE_TABLES;
  const counts = {};
  for (const table of tables) {
    try {
      counts[table] = await psqlQuery(binDir, conn, conn.database, `SELECT count(*) FROM ${table}`);
    } catch (_) {
      counts[table] = null;
    }
  }
  const totals = {};
  const tryTotal = async (key, sql) => {
    try { totals[key] = await psqlQuery(binDir, conn, conn.database, sql); } catch (_) { totals[key] = null; }
  };
  if (tables.includes('tokens')) {
    await tryTotal('paidTokens', "SELECT COALESCE(SUM(amount),0) FROM tokens WHERE is_paid = 1");
    await tryTotal('tokenList', "SELECT COALESCE(string_agg(token_no, ',' ORDER BY token_no),'') FROM tokens");
  }
  if (tables.includes('expenses')) {
    await tryTotal('expensesSum', 'SELECT COALESCE(SUM(amount),0) FROM expenses');
  }
  if (tables.includes('cash_adjustments')) {
    await tryTotal('adjustmentsNet',
      "SELECT COALESCE(SUM(amount) FILTER (WHERE adjustment_type='addition'),0) - COALESCE(SUM(amount) FILTER (WHERE adjustment_type='deduction'),0) FROM cash_adjustments");
  }
  if (tables.includes('company_details')) {
    await tryTotal('companyName', 'SELECT name FROM company_details WHERE id = 1');
  }
  return { counts, totals };
}

function compareSnapshots(source, target) {
  const mismatches = [];
  for (const [table, n] of Object.entries(source.counts)) {
    if (target.counts[table] !== n) mismatches.push(`count:${table} source=${n} target=${target.counts[table]}`);
  }
  for (const [key, v] of Object.entries(source.totals)) {
    if (target.totals[key] !== v) mismatches.push(`total:${key} source=${v} target=${target.totals[key]}`);
  }
  return mismatches;
}

// Normalizes a host:port endpoint for self-exclusion comparison. Only an
// exact host+port match excludes a candidate - the bundled cluster holds a
// unique listening socket, so a match is definitive proof the candidate IS
// our own instance, never a foreign server.
function normalizeEndpoint(host, port) {
  const h = (host || '127.0.0.1').trim().toLowerCase();
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return null;
  return `${h}:${p}`;
}

function excludedEndpointSet(excludeEndpoints) {
  const set = new Set();
  for (const ep of excludeEndpoints || []) {
    if (!ep) continue;
    const key = normalizeEndpoint(ep.host, ep.port);
    if (key) set.add(key);
  }
  return set;
}

async function detectLegacyDatabase(options = {}) {
  const binDir = options.binDir || resolvePostgresBinDir(options);
  const candidates = options.candidates || buildDefaultLegacyCandidates();
  const excluded = excludedEndpointSet(options.excludeEndpoints);
  const probed = [];

  for (const candidate of candidates) {
    const host = candidate.host || '127.0.0.1';
    const port = candidate.port;
    if (excluded.has(normalizeEndpoint(host, port))) {
      probed.push({ host, port, skipped: 'bundled-self' });
      continue;
    }
    const probeStart = Date.now();
    const reachable = await probeReady(binDir, host, port);
    markTiming(`legacy pg_isready ${host}:${port} (reachable=${reachable})`, probeStart);
    if (!reachable) {
      probed.push({ host, port, reachable: false });
      continue;
    }

    let identity = null;
    try {
      const out = await psqlQuery(binDir, candidate, candidate.database,
        "SELECT current_database() || '|' || current_user");
      const [dbName, dbUser] = out.split('|');
      identity = { database: dbName, user: dbUser };
    } catch (_) {
      identity = null;
    }
    if (!identity) {
      probed.push({ host, port, reachable: true, authenticated: false });
      return {
        status: 'blocked',
        reason: 'support-assisted-credentials-required',
        detail: `A PostgreSQL server is reachable at ${host}:${port} but the supplied credentials were rejected. ` +
          'Migration stopped: provide the correct legacy credentials explicitly (support-assisted).',
        probed,
      };
    }

    const tables = await listTables(binDir, candidate, candidate.database);
    const corePresent = CORE_TABLES.filter((t) => tables.includes(t));
    const isSSGold = corePresent.includes('users') && corePresent.includes('tokens') && corePresent.length >= 4;
    probed.push({ host, port, reachable: true, authenticated: true, isSSGold, corePresent });
    if (!isSSGold) continue;

    let serverVersion = null;
    try {
      // Injectable probe exists for tests (simulating other majors);
      // production always asks the authenticated server itself.
      serverVersion = options.serverVersionProbe
        ? await options.serverVersionProbe(candidate)
        : await psqlQuery(binDir, candidate, candidate.database, 'SHOW server_version');
    } catch (_) { serverVersion = null; }

    return {
      status: 'found',
      source: {
        host, port,
        user: candidate.user,
        database: candidate.database,
        serverVersion,
        serverMajor: parseMajorVersion(serverVersion),
        tables: corePresent,
      },
      probed,
    };
  }

  return { status: 'none-found', probed };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function backupLegacyDatabase({ binDir, source, backupDir, appVersion, snapshot, filePrefix = 'pre-bundled-migration', kind = 'pre-migration' }) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dumpFile = path.join(backupDir, `${filePrefix}-${stamp}.dump`);
  const env = { ...process.env, PGPASSWORD: source.password };

  await runProcess(
    binExe(binDir, 'pg_dump'),
    ['-h', source.host, '-p', String(source.port), '-U', source.user, '-d', source.database, '-Fc', '-f', dumpFile],
    { env, timeoutMs: 300000 }
  );
  const stat = fs.statSync(dumpFile);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`pg_dump produced no usable backup at ${dumpFile} - migration aborted before touching the target`);
  }
  const listing = await runProcess(binExe(binDir, 'pg_restore'), ['--list', dumpFile], { env, timeoutMs: 60000 });
  if (!/TABLE public tokens/.test(listing.stdout) || !/TABLE public users/.test(listing.stdout)) {
    throw new Error(`Backup archive does not contain expected SS Gold tables - migration aborted`);
  }

  const sha256 = await sha256File(dumpFile);
  const metadata = {
    tool: 'ssg-legacy-migration-backup',
    kind,
    createdAt: new Date().toISOString(),
    appVersion: appVersion || null,
    source: {
      host: source.host, port: source.port, user: source.user,
      database: source.database, serverVersion: source.serverVersion || null,
    },
    snapshot,
    dumpFile: path.basename(dumpFile),
    dumpBytes: stat.size,
    dumpSha256: sha256,
  };
  const sidecarFile = `${dumpFile}.json`;
  fs.writeFileSync(sidecarFile, JSON.stringify(metadata, null, 2), 'utf8');
  log(`Verified legacy backup: ${path.basename(dumpFile)} (${stat.size} bytes, sha256 ${sha256.slice(0, 12)}…)`);
  return { dumpFile, sidecarFile, sha256, bytes: stat.size, metadata };
}

async function restoreIntoBundledTarget({ binDir, target, targetDatabase, dumpFile }) {
  assertValidIdentifier(targetDatabase, 'target database name');
  const env = { ...process.env, PGPASSWORD: target.password };

  const existsOut = await psqlQuery(
    binDir, target, 'postgres',
    `SELECT 1 FROM pg_database WHERE datname = '${targetDatabase}'`
  );
  let createdByRun = false;
  if (existsOut.trim() === '1') {
    const tables = await listTables(binDir, target, targetDatabase);
    if (tables.length > 0) {
      throw new Error(
        `Target database ${targetDatabase} already exists and contains tables (${tables.join(', ')}). ` +
        'Refusing to overwrite it - existing targets are never automatically replaced or deleted. ' +
        'Safe manual recovery: (1) stop the app, (2) pg_dump this target database first if it might matter, ' +
        '(3) only if you have confirmed it is disposable/partial from an interrupted import, drop it with ' +
        `psql -d postgres -c "DROP DATABASE ${targetDatabase}" (connections closed first), (4) retry the migration.`
      );
    }
  } else {
    await runProcess(
      binExe(binDir, 'createdb'),
      ['-h', target.host, '-p', String(target.port), '-U', target.user, targetDatabase],
      { env, timeoutMs: 60000 }
    );
    createdByRun = true;
  }

  try {
    await runProcess(
      binExe(binDir, 'pg_restore'),
      ['-h', target.host, '-p', String(target.port), '-U', target.user, '-d', targetDatabase,
       '--no-owner', '--no-privileges', dumpFile],
      { env, timeoutMs: 300000 }
    );
  } catch (err) {
    if (createdByRun) {
      try {
        await runProcess(
          binExe(binDir, 'dropdb'),
          ['-h', target.host, '-p', String(target.port), '-U', target.user, targetDatabase],
          { env, timeoutMs: 60000 }
        );
        log(`Cleaned up partially-restored target database created by this run: ${targetDatabase}`);
      } catch (cleanupErr) {
        log(`WARNING: partial target database ${targetDatabase} could not be dropped (${cleanupErr.message}); remove it manually before retrying.`);
      }
    }
    throw err;
  }
  return { createdByRun };
}

function writeDbModeMarker(userDataDir, payload) {
  const file = path.join(userDataDir, 'db-mode.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function readDbMode(userDataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(userDataDir, 'db-mode.json'), 'utf8'));
    if (parsed && parsed.mode === 'bundled') return parsed;
    return null;
  } catch (_) {
    return null;
  }
}

async function migrateLegacyToBundled(options = {}) {
  const binDir = options.binDir || resolvePostgresBinDir(options);
  const targetDatabase = options.targetDatabase || 'gold_testing';
  assertValidIdentifier(targetDatabase, 'target database name');
  const target = options.target;
  if (!target || !target.host || !target.port || !target.user || !target.password) {
    throw new Error('migrateLegacyToBundled requires target {host, port, user, password} for the bundled cluster');
  }
  const backupDir = options.backupDir;
  const userDataDir = options.userDataDir;
  if (!backupDir || !userDataDir) {
    throw new Error('migrateLegacyToBundled requires backupDir and userDataDir');
  }
  const progress = (phase, status, extra = {}) => {
    if (typeof options.onProgress === 'function') {
      try { options.onProgress({ phase, status, ...extra }); } catch (_) {}
    }
    log(`progress ${phase}: ${status}`);
  };

  progress('detect', 'started');
  const detection = await detectLegacyDatabase({
    binDir,
    candidates: options.candidates,
    serverVersionProbe: options.serverVersionProbe,
    excludeEndpoints: options.excludeEndpoints,
  });
  if (detection.status === 'none-found') {
    progress('detect', 'none-found');
    return { status: 'no-legacy-found', probed: detection.probed };
  }
  if (detection.status === 'blocked') {
    progress('detect', 'blocked');
    return { status: 'blocked', reason: detection.reason, detail: detection.detail, probed: detection.probed };
  }

  const sourceConn = {
    ...detection.source,
    password: (options.candidates || buildDefaultLegacyCandidates()).find(
      (c) => c.port === detection.source.port && c.host === detection.source.host
    )?.password,
  };
  if (!sourceConn.password) {
    progress('detect', 'blocked');
    return { status: 'blocked', reason: 'support-assisted-credentials-required', detail: 'Source credentials unavailable to importer.', probed: detection.probed };
  }
  progress('detect', 'found', { port: sourceConn.port, database: sourceConn.database });

  // Major-version gate: evaluated inside the importer, before backup,
  // restore, or any switch write. Unverifiable or newer-than-bundled
  // sources stop here with the legacy database untouched.
  const gate = evaluateSourceMajorGate(detection.source.serverVersion);
  if (!gate.allowed) {
    progress('detect', 'blocked');
    return { status: 'blocked', reason: gate.reason, detail: gate.detail, serverMajor: gate.major, probed: detection.probed };
  }

  const sourceWithTables = { ...sourceConn, __presentTables: detection.source.tables };
  const before = await captureLegacySnapshot(binDir, sourceWithTables);
  progress('backup', 'started');
  const backup = await backupLegacyDatabase({
    binDir, source: sourceConn, backupDir, appVersion: options.appVersion, snapshot: before,
  });
  progress('backup', 'verified', { dumpFile: path.basename(backup.dumpFile) });

  progress('restore', 'started');
  const { createdByRun } = await restoreIntoBundledTarget({
    binDir, target, targetDatabase, dumpFile: backup.dumpFile,
  });
  progress('restore', 'completed');

  progress('verify', 'started');
  const targetConn = { ...target, database: targetDatabase, __presentTables: detection.source.tables };
  const after = await captureLegacySnapshot(binDir, targetConn);
  const mismatches = compareSnapshots(before, after);
  if (mismatches.length > 0) {
    if (createdByRun) {
      const env = { ...process.env, PGPASSWORD: target.password };
      await runProcess(binExe(binDir, 'dropdb'),
        ['-h', target.host, '-p', String(target.port), '-U', target.user, targetDatabase],
        { env, timeoutMs: 60000 }).catch((e) => log(`WARNING: could not drop unverified target ${targetDatabase}: ${e.message}`));
    }
    throw new Error(
      `Post-restore verification FAILED - target does not match source:\n- ${mismatches.join('\n- ')}\n` +
      'Migration aborted before switch; legacy database remains active and untouched.'
    );
  }
  progress('verify', 'passed');

  const marker = writeDbModeMarker(userDataDir, {
    mode: 'bundled',
    database: targetDatabase,
    port: target.port,
    migratedAt: new Date().toISOString(),
    source: {
      host: sourceConn.host, port: sourceConn.port,
      database: sourceConn.database, serverVersion: detection.source.serverVersion,
    },
    backupFile: path.basename(backup.dumpFile),
    backupSha256: backup.sha256,
  });
  progress('switch', 'completed');
  log(`Legacy migration complete; db-mode marker written: ${marker}`);
  return {
    status: 'migrated',
    backupFile: backup.dumpFile,
    sidecarFile: backup.sidecarFile,
    backupSha256: backup.sha256,
    snapshot: before,
    markerFile: marker,
  };
}

module.exports = {
  parseMajorVersion,
  evaluateSourceMajorGate,
  buildDefaultLegacyCandidates,
  detectLegacyDatabase,
  captureLegacySnapshot,
  compareSnapshots,
  backupLegacyDatabase,
  restoreIntoBundledTarget,
  writeDbModeMarker,
  readDbMode,
  migrateLegacyToBundled,
};
