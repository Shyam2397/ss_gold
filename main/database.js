const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { execFile, execFileSync, spawn } = require('child_process');

// Bundled PostgreSQL lifecycle manager (packaged mode only; development
// keeps using the external PostgreSQL from server/.env, untouched).
//
// Safety invariants:
//  - data lives only under Electron userData (never Program Files / asar)
//  - initdb runs ONLY on an absent/empty data directory; a non-empty
//    directory without a valid PG_VERSION stops everything
//  - a running instance is adopted ONLY after cluster identity is proven
//    (SHOW data_directory must equal our resolved data directory)
//  - foreign PostgreSQL processes are never adopted, signalled, or killed
//  - the generated password is never logged and never passed on argv
//    (env PGPASSWORD or a short-lived pwfile that is deleted immediately)
//  - all child processes use execFile/spawn argument arrays (no shell)

const BUNDLED_PG_MAJOR = 18;
const APP_DB_NAME = 'gold_testing';
const APP_DB_USER = 'ss_gold';
const DEFAULT_PORT = 5433;
const ADVISORY_SCAN_PORTS = 20;

const log = (...args) => console.log('[BundledPostgres]', ...args);

// Per-phase startup timings. A handful of lines per launch; kept unconditional
// so first-run diagnostics are always available in the app log.
function markTiming(label, startedAt) {
  log(`timing ${label}: ${Date.now() - startedAt}ms`);
  return Date.now();
}

const runProcess = (file, args, { env, timeoutMs = 120000 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: env || process.env, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${path.basename(file)} failed: ${err.message}\n${String(stderr || '').trim()}`.trim();
        reject(err);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });

function getElectronApp() {
  try {
    const electron = require('electron');
    return electron && electron.app ? electron.app : null;
  } catch (_) {
    return null;
  }
}

// --- Paths ---------------------------------------------------------------

function resolvePostgresBinDir(options = {}) {
  const env = options.env || process.env;
  const exe = process.platform === 'win32' ? 'postgres.exe' : 'postgres';

  if (env.SSG_POSTGRES_BIN_DIR) {
    if (fs.existsSync(path.join(env.SSG_POSTGRES_BIN_DIR, exe))) return env.SSG_POSTGRES_BIN_DIR;
    throw new Error(`SSG_POSTGRES_BIN_DIR set but no ${exe} found at: ${env.SSG_POSTGRES_BIN_DIR}`);
  }

  const candidates = [];
  const resourcesPath = options.resourcesPath || process.resourcesPath;
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'postgres', 'bin'));

  // Packaged mode is deterministic: only the bundled resources (or the
  // explicit env override above) may be used - never whatever PostgreSQL
  // happens to be installed on the customer machine.
  const app = getElectronApp();
  const isPackaged = options.isPackaged !== undefined ? options.isPackaged : Boolean(app && app.isPackaged);
  if (!isPackaged) {
    const programFiles = options.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
    try {
      const versions = fs
        .readdirSync(path.join(programFiles, 'PostgreSQL'))
        .filter((name) => /^\d+(\.\d+)?$/.test(name))
        .sort((a, b) => parseFloat(b) - parseFloat(a));
      for (const v of versions) candidates.push(path.join(programFiles, 'PostgreSQL', v, 'bin'));
    } catch (_) {
      // No PostgreSQL install dir - fall through to the explicit error below.
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, exe))) return candidate;
  }
  throw new Error(
    `Bundled PostgreSQL binaries not found. Searched: ${candidates.join(', ') || '(no candidates)'}. ` +
    'Ship binaries under resources/postgres/bin (packaging step) or set SSG_POSTGRES_BIN_DIR.'
  );
}

function resolveUserDataDir(options = {}) {
  if (options.userDataDir) return options.userDataDir;
  const app = getElectronApp();
  if (!app) throw new Error('Electron app unavailable: pass userDataDir explicitly outside Electron');
  return app.getPath('userData');
}

function getPostgresDataDir(userDataDir, major = BUNDLED_PG_MAJOR) {
  return path.join(userDataDir, 'postgres-data', String(major));
}

async function getBinaryMajor(binDir) {
  const exe = path.join(binDir, process.platform === 'win32' ? 'postgres.exe' : 'postgres');
  const { stdout } = await runProcess(exe, ['--version']);
  const match = /PostgreSQL\)\s+(\d+)/.exec(stdout);
  if (!match) throw new Error(`Could not parse PostgreSQL version from: ${stdout.trim()}`);
  return Number(match[1]);
}

// --- Credentials -----------------------------------------------------------

const PASSWORD_FORMAT = /^[0-9a-f]{96}$/;

function isValidPasswordFormat(value) {
  return typeof value === 'string' && PASSWORD_FORMAT.test(value);
}

// Explicit restrictive ACL on Windows (POSIX mode bits are ignored there):
// inheritance removed, only the owning user + SYSTEM + Administrators.
// SIDs are locale-independent. Throws on failure - caller decides whether
// that is fatal (creation) or best-effort (loading an existing file).
function applyWindowsAcl(filePath) {
  if (process.platform !== 'win32') return;
  const username = os.userInfo().username;
  execFileSync('icacls', [
    filePath,
    '/inheritance:r',
    '/grant:r',
    `${username}:(F)`,
    '*S-1-5-18:(F)',
    '*S-1-5-32-544:(F)',
  ], { windowsHide: true, timeout: 15000 });
}

function clusterDependsOnPassword(dataDir) {
  if (!dataDir) return false;
  try {
    return validateDataDirectory(dataDir).state === 'initialized';
  } catch (err) {
    if (err.code === 'PG_DATA_DIR_INVALID') return true;
    throw err;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Cross-process lock file with ownership token. The creator writes
// "<pid>\n<token>\n<ts>"; steal is allowed ONLY when the recorded owner is
// demonstrably dead (pid not alive) or the content is unparseable and old.
// A live owner's lock is never stolen on age alone. Release unlinks only
// if the file still carries our token (never a successor's).
function acquireNamedLock(lockPath, { timeoutMs = 10000, staleMs = 15000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${token}\n${Date.now()}\n`);
      return () => {
        try {
          const current = fs.readFileSync(lockPath, 'utf8');
          if (current.split('\n')[1] === token) fs.unlinkSync(lockPath);
        } catch (_) { /* already gone - fine */ }
        try { fs.closeSync(fd); } catch (_) {}
      };
    } catch (err) {
      // Windows can surface a contended lock file as EPERM/EACCES/EBUSY
      // (sharing violation) rather than EEXIST - all mean "held by another
      // process", so retry until the deadline instead of crashing.
      if (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY') throw err;

      let content = null;
      try { content = fs.readFileSync(lockPath, 'utf8'); } catch (_) { continue; }
      const [pidText, ownerToken] = content.split('\n');
      const ownerPid = parseInt(pidText, 10);
      const ownerKnown = Number.isInteger(ownerPid) && ownerPid > 0 && /^[0-9a-f]{32}$/.test(ownerToken || '');
      if (ownerKnown && isProcessAlive(ownerPid)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for lock ${path.basename(lockPath)} held by live pid ${ownerPid}`);
        }
        sleepSync(25);
        continue;
      }
      if (!ownerKnown) {
        // Unparseable contents: only steal after staleMs with unchanged content.
        let stat;
        try { stat = fs.statSync(lockPath); } catch (_) { continue; }
        if (Date.now() - stat.mtimeMs <= staleMs) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for lock ${path.basename(lockPath)}`);
          sleepSync(25);
          continue;
        }
      }
      // Owner dead (or stale unparseable): re-verify unchanged, then steal.
      try {
        if (fs.readFileSync(lockPath, 'utf8') === content) fs.unlinkSync(lockPath);
      } catch (_) { /* vanished - retry */ }
    }
  }
}

function acquirePasswordLock(userDataDir) {
  return acquireNamedLock(path.join(userDataDir, '.db-password.lock'));
}

// Remove orphaned atomic-write temp files. Runs only under the password
// lock, so no compliant writer is active; additionally a temp whose
// embedded pid is still alive is always left alone.
function sweepStalePasswordTmps(userDataDir) {
  let entries = [];
  try { entries = fs.readdirSync(userDataDir); } catch (_) { return; }
  for (const entry of entries) {
    const match = /^db-password\.tmp-(\d+)-[0-9a-f]+$/.exec(entry);
    if (!match) continue;
    const ownerPid = parseInt(match[1], 10);
    if (ownerPid && isProcessAlive(ownerPid)) continue;
    try { fs.unlinkSync(path.join(userDataDir, entry)); } catch (_) {}
  }
}

function writePasswordAtomically(passwordPath, secret) {
  const tmpPath = `${passwordPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, secret, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    applyWindowsAcl(tmpPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw new Error(`Failed to apply Windows ACL to database password file: ${err.message}`);
  }
  fs.renameSync(tmpPath, passwordPath);
}

function getOrLoadDbPassword(userDataDir, options = {}) {
  const passwordPath = path.join(userDataDir, 'db-password');
  fs.mkdirSync(userDataDir, { recursive: true });
  const release = acquirePasswordLock(userDataDir);
  try {
    sweepStalePasswordTmps(userDataDir);
    if (fs.existsSync(passwordPath)) {
      let existing;
      try {
        existing = fs.readFileSync(passwordPath, 'utf8').trim();
      } catch (err) {
        throw new Error(`Failed to read database password file: ${err.message}`);
      }
      if (isValidPasswordFormat(existing)) {
        try { applyWindowsAcl(passwordPath); } catch (err) {
          log(`WARNING: could not refresh ACL on db-password: ${err.message}`);
        }
        return existing;
      }
      // Empty/truncated/corrupt: never silently mint a replacement when an
      // initialized cluster may depend on the previous password.
      if (clusterDependsOnPassword(options.dataDir)) {
        throw new Error(
          'Existing db-password file is empty/corrupt but an initialized PostgreSQL cluster depends on it. ' +
          'Refusing to generate a replacement password. Restore the file from backup or recover manually.'
        );
      }
      log('Existing db-password file is empty/invalid and no initialized cluster depends on it - regenerating.');
    } else if (clusterDependsOnPassword(options.dataDir)) {
      // File completely absent but an initialized cluster depends on the
      // previous password: STOP. Generating a replacement would silently
      // lock the app out of its own cluster forever.
      throw new Error(
        'db-password file is missing but an initialized PostgreSQL cluster depends on it. ' +
        'Refusing to generate a replacement password. Restore the file from backup or recover manually ' +
        '(support runbook: restore db-password, or reset the cluster password via a temporary local-trust edit).'
      );
    }

    const secret = crypto.randomBytes(48).toString('hex');
    writePasswordAtomically(passwordPath, secret);
    log('Generated a new per-install database password.');
    return secret;
  } finally {
    release();
  }
}

// --- Data directory validation ---------------------------------------------

function validateDataDirectory(dataDir) {
  if (!fs.existsSync(dataDir)) return { state: 'absent', dataDir };
  const entries = fs.readdirSync(dataDir);
  if (entries.length === 0) return { state: 'empty', dataDir };

  const versionPath = path.join(dataDir, 'PG_VERSION');
  if (!fs.existsSync(versionPath)) {
    const err = new Error(
      `Refusing to initialize non-empty data directory without PG_VERSION: ${dataDir} ` +
      `(${entries.length} entries present). Manual inspection required; nothing was modified.`
    );
    err.code = 'PG_DATA_DIR_INVALID';
    throw err;
  }
  const versionText = fs.readFileSync(versionPath, 'utf8').trim();
  const major = parseInt(versionText, 10);
  if (!/^\d+(\.\d+)?$/.test(versionText) || Number.isNaN(major)) {
    const err = new Error(
      `Refusing to use data directory with invalid PG_VERSION "${versionText}": ${dataDir}. Nothing was modified.`
    );
    err.code = 'PG_DATA_DIR_INVALID';
    throw err;
  }
  return { state: 'initialized', dataDir, version: major };
}

async function ensureInitialized({ binDir, dataDir, password, expectedMajor = BUNDLED_PG_MAJOR }) {
  let timingStart = Date.now();
  const validation = validateDataDirectory(dataDir);
  const binaryMajor = await getBinaryMajor(binDir);
  timingStart = markTiming('data-dir-validate+binary-version', timingStart);

  if (validation.state === 'initialized') {
    if (validation.version !== binaryMajor) {
      throw new Error(
        `PostgreSQL major mismatch: data directory is version ${validation.version} but bundled binaries are ${binaryMajor}. ` +
        'Refusing to start; a dump/restore major upgrade is required (separate approved step).'
      );
    }
    if (binaryMajor !== expectedMajor) {
      throw new Error(`Bundled binary major ${binaryMajor} does not match expected ${expectedMajor}.`);
    }
    return { initialized: false, alreadyInitialized: true };
  }

  if (binaryMajor !== expectedMajor) {
    throw new Error(`Bundled binary major ${binaryMajor} does not match expected ${expectedMajor}; refusing to initdb.`);
  }

  fs.mkdirSync(dataDir, { recursive: true });
  // Keep the initdb password file inside the protected userData tree (never
  // %TEMP%) and clear any leftovers from a previously crashed initdb first.
  // Crash residue is therefore confined to userData, same ACL boundary as
  // db-password, and is removed on the next ensure call before proceeding.
  const userDataRoot = path.resolve(dataDir, '..', '..');
  for (const entry of fs.readdirSync(userDataRoot)) {
    if (entry.startsWith('.initdb-pw-')) {
      try { fs.unlinkSync(path.join(userDataRoot, entry)); } catch (_) {}
    }
  }
  const pwfile = path.join(userDataRoot, `.initdb-pw-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(pwfile, password, { encoding: 'utf8', mode: 0o600 });
  try { applyWindowsAcl(pwfile); } catch (err) { log(`WARNING: could not ACL initdb pwfile: ${err.message}`); }
  try {
    const initdb = path.join(binDir, process.platform === 'win32' ? 'initdb.exe' : 'initdb');
    const initdbStart = Date.now();
    await runProcess(initdb, [
      '-D', dataDir,
      '-U', APP_DB_USER,
      '-E', 'UTF8',
      '--locale=C',
      '--auth-host=scram-sha-256',
      '--auth-local=scram-sha-256',
      `--pwfile=${pwfile}`,
    ], { timeoutMs: 300000 });
    markTiming('initdb', initdbStart);
  } finally {
    try { fs.unlinkSync(pwfile); } catch (_) { /* best effort */ }
  }

  const after = validateDataDirectory(dataDir);
  if (after.state !== 'initialized') {
    throw new Error(`initdb finished but ${dataDir} has no valid PG_VERSION - refusing to continue`);
  }
  log('Initialized new bundled PostgreSQL data directory.');
  return { initialized: true, alreadyInitialized: false };
}

// --- Ports -------------------------------------------------------------------

function isPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

async function findFreePort(startPort = DEFAULT_PORT, attempts = ADVISORY_SCAN_PORTS, probe = isPortAvailable) {
  for (let port = startPort; port < startPort + attempts; port++) {
    if (await probe(port)) return port;
  }
  throw new Error(`No free port found in range ${startPort}-${startPort + attempts - 1}`);
}

// --- Process identity / ownership --------------------------------------------

function readPostmasterPid(dataDir) {
  const pidPath = path.join(dataDir, 'postmaster.pid');
  if (!fs.existsSync(pidPath)) return null;
  const firstLine = fs.readFileSync(pidPath, 'utf8').split(/\r?\n/)[0];
  const pid = parseInt(firstLine, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

// pg_isready pays a fixed ~2s "no response" penalty per dead port on Windows
// (libpq connect-timeout path), so the 20-port advisory scan cost ~40s on
// first launch. A plain TCP connect to a refused loopback port fails in
// milliseconds, so closed ports are filtered before spawning pg_isready.
// Loopback only: remote hosts keep full pg_isready semantics.
function probeTcpOpen(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeReady(binDir, host, port) {
  if (LOOPBACK_HOSTS.has(host) && !(await probeTcpOpen(host, port))) return false;
  const pgIsReady = path.join(binDir, process.platform === 'win32' ? 'pg_isready.exe' : 'pg_isready');
  try {
    await runProcess(pgIsReady, ['-h', host, '-p', String(port)], { timeoutMs: 10000 });
    return true;
  } catch (_) {
    return false;
  }
}

// pg_ctl start spawns postmaster.exe, which inherits pg_ctl's stdout/stderr
// pipe handles on Windows. execFile resolves on 'close' (all stdio drained),
// so a piped pg_ctl call appears to hang until timeout even though pg_ctl
// exits in ~1s (measured: exit event at ~1.1s, callback never fired while the
// postmaster lived). Redirecting pg_ctl output to the postgres log file gives
// the postmaster an inherited FILE handle instead - harmless - and the
// promise resolves on pg_ctl's real exit.
function runPgCtlToLogFile(pgCtl, args, logFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    let outFd;
    let errFd;
    try {
      outFd = fs.openSync(logFile, 'a');
      errFd = fs.openSync(logFile, 'a');
    } catch (openErr) {
      if (outFd !== undefined) { try { fs.closeSync(outFd); } catch (_) {} }
      return reject(new Error(`Failed to open PostgreSQL log file for pg_ctl output: ${openErr.message}`));
    }
    let child;
    try {
      child = spawn(pgCtl, args, { stdio: ['ignore', outFd, errFd], windowsHide: true });
    } catch (spawnErr) {
      try { fs.closeSync(outFd); } catch (_) {}
      try { fs.closeSync(errFd); } catch (_) {}
      return reject(spawnErr);
    } finally {
      // The child holds its own duplicated handles; parent copies can close.
      try { fs.closeSync(outFd); } catch (_) {}
      try { fs.closeSync(errFd); } catch (_) {}
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) {}
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`${path.basename(pgCtl)} failed: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${path.basename(pgCtl)} timed out after ${timeoutMs}ms`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${path.basename(pgCtl)} exited with code ${code} (see ${logFile})`));
      }
    });
  });
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Prove a responding server IS our cluster: authenticated SHOW data_directory
// must equal our resolved data directory. Returns the reported dir or null.
async function verifyClusterIdentity({ binDir, host, port, user, password, expectedDataDir }) {
  const psql = path.join(binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
  try {
    const { stdout } = await runProcess(
      psql,
      ['-h', host, '-p', String(port), '-U', user, '-d', 'postgres', '-t', '-A', '-c', 'SHOW data_directory'],
      { env: { ...process.env, PGPASSWORD: password }, timeoutMs: 15000 }
    );
    const reported = stdout.trim();
    if (!reported) return null;
    return normalizePathForCompare(reported) === normalizePathForCompare(expectedDataDir) ? reported : null;
  } catch (_) {
    return null;
  }
}

async function detectExistingManagedInstance({ binDir, dataDir, userDataDir, user, password, host = '127.0.0.1', scanStartPort = DEFAULT_PORT }) {
  const postmasterPid = readPostmasterPid(dataDir);
  const pidAlive = isProcessAlive(postmasterPid);

  const storedPort = readStoredPort(userDataDir);
  const candidates = [];
  if (storedPort) candidates.push(storedPort);
  for (let p = scanStartPort; p < scanStartPort + ADVISORY_SCAN_PORTS; p++) {
    if (!candidates.includes(p)) candidates.push(p);
  }

  const detectStart = Date.now();
  for (const port of candidates) {
    const probeStart = Date.now();
    const ready = await probeReady(binDir, host, port);
    const probeMs = Date.now() - probeStart;
    if (probeMs > 500) log(`timing pg_isready port ${port}: ${probeMs}ms`);
    if (!ready) continue;
    const reportedDir = await verifyClusterIdentity({ binDir, host, port, user, password, expectedDataDir: dataDir });
    if (reportedDir) {
      markTiming(`existing-instance-detect (adopted port ${port})`, detectStart);
      return { adopted: true, port, pid: pidAlive ? postmasterPid : null, dataDir: reportedDir };
    }
    // Responding PostgreSQL that is not verifiably ours: never adopt, never signal.
    log(`Port ${port} is held by a PostgreSQL instance that is not verifiably ours - leaving it untouched.`);
  }

  if (pidAlive) {
    throw new Error(
      `PostgreSQL postmaster (pid ${postmasterPid}) for ${dataDir} appears alive but cluster identity could not be verified. ` +
      'Refusing to start a second instance or adopt it. Manual inspection required.'
    );
  }
  markTiming(`existing-instance-detect (${candidates.length} ports probed, none adopted)`, detectStart);
  return { adopted: false };
}

function readStoredPort(userDataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(userDataDir, 'db-connection.json'), 'utf8'));
    return Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536 ? parsed.port : null;
  } catch (_) {
    return null;
  }
}

function storeConnectionInfo(userDataDir, { port, major }) {
  const file = path.join(userDataDir, 'db-connection.json');
  const payload = { port, major, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// --- Start / stop --------------------------------------------------------------

async function waitReady({ binDir, host, port, timeoutMs = 30000 }) {
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  let attempts = 0;
  while (Date.now() < deadline) {
    attempts += 1;
    if (await probeReady(binDir, host, port)) {
      markTiming(`wait-ready (${attempts} pg_isready attempts)`, startedAt);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  markTiming(`wait-ready TIMED OUT after ${attempts} attempts`, startedAt);
  return false;
}

function assertValidDatabaseName(databaseName) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(databaseName || '') || (databaseName && databaseName.length > 63)) {
    throw new Error(`Invalid database name refused: ${String(databaseName).slice(0, 64)}`);
  }
}

async function ensureAppDatabase({ binDir, host, port, user, password, databaseName }) {
  assertValidDatabaseName(databaseName);
  const psql = path.join(binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
  const env = { ...process.env, PGPASSWORD: password };
  const exists = await runProcess(
    psql,
    ['-h', host, '-p', String(port), '-U', user, '-d', 'postgres', '-t', '-A', '-c', `SELECT 1 FROM pg_database WHERE datname = '${databaseName}'`],
    { env, timeoutMs: 15000 }
  );
  if (exists.stdout.trim() === '1') return false;
  const createdb = path.join(binDir, process.platform === 'win32' ? 'createdb.exe' : 'createdb');
  await runProcess(createdb, ['-h', host, '-p', String(port), '-U', user, databaseName], { env, timeoutMs: 60000 });
  return true;
}

async function startPostgres({ binDir, dataDir, userDataDir, port, host = '127.0.0.1', readyTimeoutMs = 60000 }) {
  const pgCtl = path.join(binDir, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
  const logFile = path.join(userDataDir, 'postgres.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const pgCtlStart = Date.now();
  // pg_ctl's own stdout/stderr go to a dedicated file: pg_ctl -l already opens
  // postgres.log for the postmaster, and pointing its stdio at the same file
  // causes a Windows sharing violation.
  await runPgCtlToLogFile(
    pgCtl,
    ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -h ${host}`, '-w', 'start'],
    path.join(userDataDir, 'pg_ctl.log'),
    readyTimeoutMs + 30000
  );
  markTiming('pg_ctl -w start', pgCtlStart);
  if (!(await waitReady({ binDir, host, port, timeoutMs: readyTimeoutMs }))) {
    throw new Error(`PostgreSQL did not become ready on ${host}:${port} within ${readyTimeoutMs}ms (see ${logFile})`);
  }
  return { pid: readPostmasterPid(dataDir), port };
}

// Stop ONLY after proving the running server is our cluster: an
// authenticated SHOW data_directory must match our data directory on a
// candidate port. Unverifiable => refuse to signal anything.
async function stopPostgres({ binDir, dataDir, userDataDir, port, user, password, host = '127.0.0.1', timeoutMs = 60000 }) {
  const pid = readPostmasterPid(dataDir);
  if (!pid || !isProcessAlive(pid)) return { stopped: false, alreadyStopped: true };

  const effectiveUserDataDir = userDataDir || path.resolve(dataDir, '..', '..');
  const candidates = [];
  if (port) candidates.push(port);
  const stored = readStoredPort(effectiveUserDataDir);
  if (stored && !candidates.includes(stored)) candidates.push(stored);
  if (!user || !password || candidates.length === 0) {
    throw new Error(
      'Refusing to stop PostgreSQL: cannot verify cluster identity (missing port/user/password). ' +
      'Pass the managed connection details; unverified processes are never signalled.'
    );
  }
  let verified = false;
  for (const candidatePort of candidates) {
    const reported = await verifyClusterIdentity({
      binDir, host, port: candidatePort, user, password, expectedDataDir: dataDir,
    });
    if (reported) { verified = true; break; }
  }
  if (!verified) {
    throw new Error(
      `Refusing to stop PostgreSQL: cluster identity could not be verified for ${dataDir} (pid ${pid}). ` +
      'The process was NOT signalled. Manual inspection required.'
    );
  }

  const pgCtl = path.join(binDir, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
  await runProcess(pgCtl, ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { timeoutMs: timeoutMs + 30000 });
  if (isProcessAlive(pid)) {
    throw new Error(`PostgreSQL postmaster (pid ${pid}) did not stop within timeout - left running, nothing was force-killed`);
  }
  log('Stopped bundled PostgreSQL.');
  return { stopped: true, alreadyStopped: false };
}

// Cleanup for a start attempt made by THIS invocation only: stop the
// instance iff identity verifies as ours; otherwise report explicitly.
async function cleanupStartedInstance({ binDir, dataDir, userDataDir, port, user, password, host = '127.0.0.1' }) {
  const reported = port
    ? await verifyClusterIdentity({ binDir, host, port, user, password, expectedDataDir: dataDir })
    : null;
  if (!reported) {
    log(`Cleanup: started instance on port ${port} could not be identity-verified - NOT stopping it.`);
    return { cleaned: false, reason: 'identity-unverified' };
  }
  try {
    await stopPostgres({ binDir, dataDir, userDataDir, port, user, password, host });
    log('Cleanup: stopped instance started by failed startup attempt.');
    return { cleaned: true };
  } catch (err) {
    log(`Cleanup FAILED to stop started instance on port ${port}: ${err.message}`);
    return { cleaned: false, reason: err.message };
  }
}

// --- Persistent restore-switch journal and crash recovery --------------------
//
// The manual restore directory switch is two renames (A -> P, then R -> A).
// Those renames are not atomic as a pair, so a process/OS crash between them
// must never be mistaken for a genuine first install. The journal below is
// written before the switch, updated before/after each rename, and cleared
// only after the restored backend is healthy (or after recovery has proven
// the original cluster usable). It contains paths/phase metadata only: never
// passwords, connection strings, or other credentials.

const RESTORE_JOURNAL_FILENAME = 'restore-switch.json';
const RESTORE_JOURNAL_PHASES = new Set([
  'switch-start',
  'active-moving',
  'active-preserved',
  'prepared-moving',
  'prepared-installed',
  'backend-verified',
  'recovering-original',
  'original-restored',
]);

function getRestoreJournalPath(userDataDir) {
  return path.join(path.resolve(userDataDir), RESTORE_JOURNAL_FILENAME);
}

function fsyncDirectoryBestEffort(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (_) {
    // Some platforms/filesystems do not support directory fsync. The journal
    // file itself is fsynced before rename; directory fsync is best-effort.
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function restoreRecoveryError(message) {
  const err = new Error(
    `Restore crash recovery stopped startup: ${message} ` +
    'Journal and all restore directories were preserved; manual/support recovery is required before automatic initialization.'
  );
  err.code = 'RESTORE_RECOVERY_AMBIGUOUS';
  return err;
}

function validateRestoreJournal(payload, userDataDir, expectedMajor = BUNDLED_PG_MAJOR) {
  const fail = (message) => { throw restoreRecoveryError(`invalid restore journal: ${message}`); };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('not an object');
  if (payload.version !== 1) fail('unsupported version');
  if (typeof payload.operationId !== 'string' || !payload.operationId) fail('missing operationId');
  if (!RESTORE_JOURNAL_PHASES.has(payload.phase)) fail(`unknown phase ${String(payload.phase)}`);
  if (payload.expectedMajor !== expectedMajor) fail(`expectedMajor ${String(payload.expectedMajor)} does not match ${expectedMajor}`);
  if (typeof payload.hadActiveDirectory !== 'boolean') fail('hadActiveDirectory must be boolean');
  for (const field of ['createdAt', 'updatedAt']) {
    if (typeof payload[field] !== 'string' || Number.isNaN(Date.parse(payload[field]))) fail(`invalid ${field}`);
  }

  const root = path.resolve(userDataDir);
  const activeDataDir = path.resolve(String(payload.activeDataDir || ''));
  if (activeDataDir !== getPostgresDataDir(root, expectedMajor)) fail('activeDataDir is outside the expected per-install location');

  const preservedDataDir = path.resolve(String(payload.preservedDataDir || ''));
  const preservedName = new RegExp(`^${expectedMajor}\\.pre-restore-\\d+$`);
  if (
    path.dirname(preservedDataDir) !== path.join(root, 'postgres-data') ||
    !preservedName.test(path.basename(preservedDataDir))
  ) fail('preservedDataDir is outside the expected per-install location');

  const preparedDataDir = path.resolve(String(payload.preparedDataDir || ''));
  const preparedPostgresDataDir = path.dirname(preparedDataDir);
  const preparedRoot = path.dirname(preparedPostgresDataDir);
  if (
    path.dirname(preparedRoot) !== root ||
    !/^postgres-data-restore-\d+$/.test(path.basename(preparedRoot)) ||
    path.basename(preparedPostgresDataDir) !== 'postgres-data' ||
    path.basename(preparedDataDir) !== String(expectedMajor)
  ) fail('preparedDataDir is outside the expected per-install location');

  return {
    version: 1,
    operationId: payload.operationId,
    phase: payload.phase,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
    expectedMajor,
    activeDataDir,
    preservedDataDir,
    preparedDataDir,
    preparedRoot,
    hadActiveDirectory: payload.hadActiveDirectory,
  };
}

function writeRestoreJournal(userDataDir, payload) {
  const root = path.resolve(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  const now = new Date().toISOString();
  const journal = validateRestoreJournal({
    ...payload,
    version: 1,
    createdAt: payload.createdAt || now,
    updatedAt: now,
  }, root, payload.expectedMajor || BUNDLED_PG_MAJOR);

  const finalPath = getRestoreJournalPath(root);
  const tmpPath = `${finalPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw new Error(`Failed to persist restore journal atomically: ${err.message}`);
  }
  fsyncDirectoryBestEffort(root);
  return journal;
}

function readRestoreJournal(userDataDir, expectedMajor = BUNDLED_PG_MAJOR) {
  const journalPath = getRestoreJournalPath(userDataDir);
  if (!fs.existsSync(journalPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  } catch (err) {
    throw restoreRecoveryError(`restore journal is not valid JSON (${err.message})`);
  }
  return validateRestoreJournal(parsed, userDataDir, expectedMajor);
}

function clearRestoreJournal(userDataDir) {
  const journalPath = getRestoreJournalPath(userDataDir);
  if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
  fsyncDirectoryBestEffort(path.resolve(userDataDir));
}

function findRestoreArtifacts(userDataDir, major = BUNDLED_PG_MAJOR) {
  const root = path.resolve(userDataDir);
  const preserved = [];
  const prepared = [];
  const dataRoot = path.join(root, 'postgres-data');
  try {
    const preservedRe = new RegExp(`^${major}\\.pre-restore-\\d+$`);
    for (const entry of fs.readdirSync(dataRoot)) {
      if (preservedRe.test(entry)) preserved.push(path.join(dataRoot, entry));
    }
  } catch (_) {}
  try {
    for (const entry of fs.readdirSync(root)) {
      if (!/^postgres-data-restore-\d+$/.test(entry)) continue;
      const preparedRoot = path.join(root, entry);
      const dataDir = path.join(preparedRoot, 'postgres-data', String(major));
      if (fs.existsSync(dataDir)) prepared.push({ root: preparedRoot, dataDir });
    }
  } catch (_) {}
  return { preserved, prepared };
}

function safeValidateDataDirectory(dataDir) {
  try {
    return validateDataDirectory(dataDir);
  } catch (err) {
    return { state: 'invalid', dataDir, error: err };
  }
}

function loadExistingDbPasswordForRecovery(userDataDir) {
  const passwordPath = path.join(path.resolve(userDataDir), 'db-password');
  if (!fs.existsSync(passwordPath)) return null;
  const value = fs.readFileSync(passwordPath, 'utf8').trim();
  return isValidPasswordFormat(value) ? value : null;
}

function renameRestoreDirectorySync(source, dest, label) {
  if (!fs.existsSync(source)) throw new Error(`${label}: source directory does not exist: ${source}`);
  if (fs.existsSync(dest)) throw new Error(`${label}: destination already exists (refusing to overwrite): ${dest}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(source, dest);
  } catch (err) {
    throw new Error(`${label}: rename failed (${source} -> ${dest}): ${err.message}; directories preserved`);
  }
  if (fs.existsSync(source) || !fs.existsSync(dest)) {
    throw new Error(`${label}: rename did not produce the expected state (${source} -> ${dest}); directories preserved for inspection`);
  }
  return validateDataDirectory(dest);
}

async function stopRunningClusterIfNeeded({ binDir, dataDir, clusterUserDataDir, password, host = '127.0.0.1', portStart = DEFAULT_PORT, label }) {
  const pid = readPostmasterPid(dataDir);
  if (!pid || !isProcessAlive(pid)) return { stopped: false };
  let existing;
  try {
    existing = await detectExistingManagedInstance({
      binDir, dataDir, userDataDir: clusterUserDataDir, user: APP_DB_USER, password, host, scanStartPort: portStart,
    });
  } catch (err) {
    throw restoreRecoveryError(`${label} postmaster pid ${pid} is alive but cluster identity could not be verified before a recovery rename: ${err.message}`);
  }
  if (!existing.adopted) {
    throw restoreRecoveryError(`${label} postmaster pid ${pid} is alive but could not be identity-verified before a recovery rename; nothing was signalled`);
  }
  try {
    await stopPostgres({
      binDir, dataDir, userDataDir: clusterUserDataDir, port: existing.port, user: APP_DB_USER, password, host,
    });
  } catch (err) {
    throw restoreRecoveryError(`${label} could not be stopped before a recovery rename: ${err.message}`);
  }
  return { stopped: true, port: existing.port };
}

async function verifyRecoveredClusterUsable({
  binDir, userDataDir, dataDir, password,
  expectedMajor = BUNDLED_PG_MAJOR, host = '127.0.0.1', portStart = DEFAULT_PORT,
  clusterUserDataDir,
}) {
  const effectiveClusterUserDataDir = clusterUserDataDir || userDataDir;
  const validation = validateDataDirectory(dataDir);
  const binaryMajor = await getBinaryMajor(binDir);
  if (validation.state !== 'initialized' || validation.version !== expectedMajor || binaryMajor !== expectedMajor) {
    throw new Error(
      `recovered directory ${dataDir} is not an initialized PostgreSQL ${expectedMajor} cluster ` +
      `(state=${validation.state}, version=${validation.version || 'none'}, binary=${binaryMajor})`
    );
  }

  // A running recovered cluster always has a live postmaster.pid in its data
  // directory. If that pid is absent/dead, probing the whole advisory port
  // range is unnecessary: findFreePort/start below plus SHOW data_directory
  // identity verification still prove the cluster we start is the recovered
  // directory, and occupied foreign ports are skipped rather than signalled.
  const postmasterPid = readPostmasterPid(dataDir);
  const existing = (postmasterPid && isProcessAlive(postmasterPid))
    ? await detectExistingManagedInstance({
      binDir, dataDir, userDataDir: effectiveClusterUserDataDir, user: APP_DB_USER, password, host, scanStartPort: portStart,
    })
    : { adopted: false };
  let port = existing.adopted ? existing.port : null;
  let identityVerified = false;
  try {
    if (!existing.adopted) {
      port = await findFreePort(portStart);
      await startPostgres({ binDir, dataDir, userDataDir: effectiveClusterUserDataDir, port, host });
    }
    const reported = await verifyClusterIdentity({
      binDir, host, port, user: APP_DB_USER, password, expectedDataDir: dataDir,
    });
    if (!reported) throw new Error(`started/adopted PostgreSQL at ${dataDir} failed cluster identity verification`);
    identityVerified = true;

    const psql = path.join(binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
    const { stdout } = await runProcess(
      psql,
      ['-h', host, '-p', String(port), '-U', APP_DB_USER, '-d', 'postgres', '-t', '-A', '-c', 'SELECT 1'],
      { env: { ...process.env, PGPASSWORD: password }, timeoutMs: 15000 }
    );
    if (stdout.trim() !== '1') throw new Error(`recovered PostgreSQL at ${dataDir} did not answer SELECT 1`);
  } catch (err) {
    if (port && identityVerified) {
      try {
        await stopPostgres({
          binDir, dataDir, userDataDir: effectiveClusterUserDataDir, port, user: APP_DB_USER, password, host,
        });
      } catch (stopErr) {
        throw new Error(`${err.message}; additionally failed to stop identity-verified recovered cluster: ${stopErr.message}`);
      }
    }
    throw err;
  }

  await stopPostgres({
    binDir, dataDir, userDataDir: effectiveClusterUserDataDir, port, user: APP_DB_USER, password, host,
  });
  return { port, adopted: existing.adopted, verified: true };
}

async function recoverInterruptedRestoreSwitch(options = {}) {
  const binDir = options.binDir || resolvePostgresBinDir(options);
  const userDataDir = path.resolve(resolveUserDataDir(options));
  const major = options.major || options.expectedMajor || BUNDLED_PG_MAJOR;
  const activeDataDir = getPostgresDataDir(userDataDir, major);
  const host = options.host || '127.0.0.1';
  const portStart = options.portStart || DEFAULT_PORT;

  let journal = null;
  try {
    journal = readRestoreJournal(userDataDir, major);
  } catch (err) {
    throw restoreRecoveryError(err.message.replace(/^Restore crash recovery stopped startup: /, ''));
  }

  const artifacts = findRestoreArtifacts(userDataDir, major);
  const activeState = safeValidateDataDirectory(activeDataDir);

  if (!journal) {
    const hasArtifacts = artifacts.preserved.length > 0 || artifacts.prepared.length > 0;
    if (hasArtifacts && activeState.state !== 'initialized') {
      throw restoreRecoveryError(
        `no restore journal was found but interrupted restore artifacts exist ` +
        `(preserved=${artifacts.preserved.length}, prepared=${artifacts.prepared.length}) and the active directory is ${activeState.state}`
      );
    }
    return { recovered: false, password: null, artifacts, activeState: activeState.state };
  }

  const preservedDataDir = journal.preservedDataDir;
  const preparedDataDir = journal.preparedDataDir;
  const states = {
    active: activeState,
    preserved: safeValidateDataDirectory(preservedDataDir),
    prepared: safeValidateDataDirectory(preparedDataDir),
  };

  let binaryMajor;
  try {
    binaryMajor = await getBinaryMajor(binDir);
  } catch (err) {
    throw restoreRecoveryError(`could not verify bundled PostgreSQL major version: ${err.message}`);
  }

  const describe = (state) => `${state.state}${state.version ? ` v${state.version}` : ''}`;
  const assertInitialized = (state, label) => {
    if (state.state !== 'initialized' || state.version !== major || binaryMajor !== major) {
      throw restoreRecoveryError(
        `${label} at ${state.dataDir} is ${describe(state)}; expected initialized PostgreSQL major ${major} (binary major ${binaryMajor})`
      );
    }
  };

  const anyInitialized = Object.values(states).some((s) => s.state === 'initialized');
  if (!anyInitialized) {
    throw restoreRecoveryError(
      `journal operation ${journal.operationId} phase ${journal.phase} has no initialized candidate directory ` +
      `(A=${describe(states.active)}, P=${describe(states.preserved)}, R=${describe(states.prepared)})`
    );
  }

  const password = loadExistingDbPasswordForRecovery(userDataDir);
  if (!password) {
    throw restoreRecoveryError('db-password is missing/invalid but an initialized restore candidate directory exists; refusing to mint a replacement');
  }

  const writePhase = (phase) => {
    try {
      journal = writeRestoreJournal(userDataDir, { ...journal, phase });
      return journal;
    } catch (err) {
      throw restoreRecoveryError(`could not persist recovery phase ${phase}: ${err.message}`);
    }
  };
  const verifyUsable = async (dataDir, label, clusterUserDataDir = userDataDir) => {
    try {
      return await verifyRecoveredClusterUsable({
        binDir, userDataDir, dataDir, password, expectedMajor: major, host, portStart, clusterUserDataDir,
      });
    } catch (err) {
      throw restoreRecoveryError(`${label} could not be verified usable at ${dataDir}: ${err.message}`);
    }
  };
  const renameVerified = async (source, dest, label) => {
    let validation;
    try {
      validation = renameRestoreDirectorySync(source, dest, label);
    } catch (err) {
      throw restoreRecoveryError(err.message);
    }
    if (validation.state !== 'initialized' || validation.version !== major || binaryMajor !== major) {
      throw restoreRecoveryError(`${label}: destination ${dest} is ${describe(validation)} after rename; expected initialized major ${major}`);
    }
    return validation;
  };

  if (journal.phase === 'backend-verified') {
    assertInitialized(states.active, 'committed restored active directory');
    if (states.prepared.state !== 'absent') {
      throw restoreRecoveryError('journal is backend-verified but the prepared directory still exists');
    }
    if (states.preserved.state === 'initialized') assertInitialized(states.preserved, 'preserved original directory');
    else if (states.preserved.state !== 'absent') throw restoreRecoveryError(`preserved directory is ${describe(states.preserved)}`);
    await verifyUsable(activeDataDir, 'committed restored active directory');
    clearRestoreJournal(userDataDir);
    log(`Restore recovery committed backend-verified restore ${journal.operationId}; journal cleared.`);
    return { recovered: true, action: 'committed-restored', password, journal };
  }

  if (!journal.hadActiveDirectory) {
    throw restoreRecoveryError(
      `journal operation ${journal.operationId} phase ${journal.phase} has no original active directory to roll back to; ` +
      `prepared/restored directories were preserved for support (A=${describe(states.active)}, P=${describe(states.preserved)}, R=${describe(states.prepared)})`
    );
  }

  if (states.active.state === 'initialized' && states.preserved.state === 'absent') {
    assertInitialized(states.active, 'original active directory');
    writePhase('original-restored');
    await verifyUsable(activeDataDir, 'original active directory');
    clearRestoreJournal(userDataDir);
    log(`Restore recovery confirmed original database already active for ${journal.operationId}; journal cleared.`);
    return { recovered: true, action: 'already-original', password, journal };
  }

  if (states.active.state === 'absent' && states.preserved.state === 'initialized' && states.prepared.state === 'initialized') {
    assertInitialized(states.preserved, 'preserved original directory');
    assertInitialized(states.prepared, 'prepared restore directory');
    writePhase('recovering-original');
    await stopRunningClusterIfNeeded({
      binDir, userDataDir, dataDir: preservedDataDir, clusterUserDataDir: userDataDir,
      password, host, portStart, label: 'preserved original directory',
    });
    await renameVerified(preservedDataDir, activeDataDir, 'preserved original -> active');
    writePhase('original-restored');
    await verifyUsable(activeDataDir, 'recovered original active directory');
    clearRestoreJournal(userDataDir);
    log(`Restore recovery rolled back ${journal.operationId} by restoring the preserved original database; journal cleared.`);
    return { recovered: true, action: 'rolled-back-original', password, journal };
  }

  if (states.active.state === 'initialized' && states.preserved.state === 'initialized' && states.prepared.state === 'absent') {
    assertInitialized(states.active, 'restored active directory');
    assertInitialized(states.preserved, 'preserved original directory');
    writePhase('recovering-original');
    await stopRunningClusterIfNeeded({
      binDir, userDataDir, dataDir: activeDataDir, clusterUserDataDir: userDataDir,
      password, host, portStart, label: 'restored active directory',
    });
    await renameVerified(activeDataDir, preparedDataDir, 'restored active -> prepared');
    await verifyUsable(preparedDataDir, 'rolled-back prepared directory', journal.preparedRoot);
    await stopRunningClusterIfNeeded({
      binDir, userDataDir, dataDir: preservedDataDir, clusterUserDataDir: userDataDir,
      password, host, portStart, label: 'preserved original directory',
    });
    await renameVerified(preservedDataDir, activeDataDir, 'preserved original -> active');
    writePhase('original-restored');
    await verifyUsable(activeDataDir, 'recovered original active directory');
    clearRestoreJournal(userDataDir);
    log(`Restore recovery rolled back ${journal.operationId} to the preserved original database; journal cleared.`);
    return { recovered: true, action: 'rolled-back-original', password, journal };
  }

  throw restoreRecoveryError(
    `unexpected directory state for journal operation ${journal.operationId} phase ${journal.phase}: ` +
    `A=${describe(states.active)} (${activeDataDir}), P=${describe(states.preserved)} (${preservedDataDir}), R=${describe(states.prepared)} (${preparedDataDir})`
  );
}

// --- Top-level entry (future servers.js integration point) ---------------------

async function ensureBundledPostgresInternal(options = {}) {
  const app = getElectronApp();
  const isPackaged = Boolean(app && app.isPackaged);
  if (!options.force && !isPackaged) {
    return { mode: 'external', skipped: true };
  }
  // Step 4 wiring note: a packaged launch that inherits NODE_ENV=development
  // from the shell would also skip bundled mode here. The packaged entry
  // point (servers.js) must therefore pass force:true (or clear NODE_ENV)
  // explicitly instead of relying on ambient environment - dev behaviour
  // via yarn dev remains unchanged.
  if (!options.force && process.env.NODE_ENV === 'development') {
    return { mode: 'external', skipped: true };
  }

  const binDir = options.binDir || resolvePostgresBinDir(options);
  const userDataDir = resolveUserDataDir(options);
  const major = options.major || BUNDLED_PG_MAJOR;
  const dataDir = getPostgresDataDir(userDataDir, major);
  const databaseName = options.databaseName || APP_DB_NAME;
  assertValidDatabaseName(databaseName);
  const host = options.host || '127.0.0.1';
  const portStart = options.portStart || DEFAULT_PORT;

  fs.mkdirSync(userDataDir, { recursive: true });
  let password = null;
  const recoveryStart = Date.now();
  if (!options.skipRestoreRecovery) {
    const restoreRecovery = await recoverInterruptedRestoreSwitch({
      binDir, userDataDir, major, host, portStart,
    });
    password = restoreRecovery.password || null;
  }
  markTiming('restore-recovery-check', recoveryStart);
  const passwordStart = Date.now();
  if (!password) {
    password = getOrLoadDbPassword(userDataDir, { dataDir });
  }
  markTiming('password-load-or-create (incl. ACL)', passwordStart);

  const existing = await detectExistingManagedInstance({
    binDir, dataDir, userDataDir, user: APP_DB_USER, password, host, scanStartPort: portStart,
  });
  if (existing.adopted) {
    const binaryMajor = await getBinaryMajor(binDir);
    if (binaryMajor !== major) {
      throw new Error(
        `Refusing to adopt running cluster: bundled binary major ${binaryMajor} does not match expected ${major}. ` +
        'The running process was not signalled; align binaries/data directory via a dump/restore upgrade.'
      );
    }
    if (!options.skipAppDatabaseCreate) {
      await ensureAppDatabase({ binDir, host, port: existing.port, user: APP_DB_USER, password, databaseName });
    }
    storeConnectionInfo(userDataDir, { port: existing.port, major });
    log(`Adopted running bundled PostgreSQL on port ${existing.port} (pid ${existing.pid ?? 'unknown'}).`);
    return {
      mode: 'bundled', adopted: true, port: existing.port, pid: existing.pid, binDir, initializedNewCluster: false,
      connection: { host, port: existing.port, database: databaseName, user: APP_DB_USER, password },
    };
  }

  const initStart = Date.now();
  const initResult = await ensureInitialized({ binDir, dataDir, password, expectedMajor: major });
  markTiming('ensure-initialized total', initStart);

  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const preferred = readStoredPort(userDataDir) || portStart;
    const portFindStart = Date.now();
    const port = await findFreePort(preferred);
    markTiming(`find-free-port (chose ${port})`, portFindStart);
    try {
      const started = await startPostgres({ binDir, dataDir, userDataDir, port, host });
      const identityStart = Date.now();
      const reportedDir = await verifyClusterIdentity({
        binDir, host, port, user: APP_DB_USER, password, expectedDataDir: dataDir,
      });
      markTiming('verify-cluster-identity', identityStart);
      if (!reportedDir) {
        throw new Error('Started PostgreSQL failed cluster identity verification - refusing to use it');
      }
      if (!options.skipAppDatabaseCreate) {
        await ensureAppDatabase({ binDir, host, port, user: APP_DB_USER, password, databaseName });
      }
      storeConnectionInfo(userDataDir, { port, major });
      log(`Bundled PostgreSQL started on ${host}:${port} (pid ${started.pid ?? 'unknown'}).`);
      return {
        mode: 'bundled', adopted: false, port, pid: started.pid, binDir,
        initializedNewCluster: initResult.initialized,
        connection: { host, port, database: databaseName, user: APP_DB_USER, password },
      };
    } catch (err) {
      lastError = err;
      const cleanup = await cleanupStartedInstance({
        binDir, dataDir, userDataDir, port, user: APP_DB_USER, password, host,
      }).catch((cleanupErr) => ({ cleaned: false, reason: cleanupErr.message }));
      log(
        `Start attempt on port ${port} failed: ${err.message} - trying another port ` +
        `(cleanup: ${cleanup.cleaned ? 'stopped instance started by this attempt' : `not stopped (${cleanup.reason})`})`
      );
      if (!cleanup.cleaned && cleanup.reason !== 'identity-unverified') {
        lastError = new Error(`${err.message} | cleanup of started instance reported: ${cleanup.reason}`);
      }
    }
  }
  throw lastError || new Error('Failed to start bundled PostgreSQL');
}

// Memoized entry point: concurrent callers share ONE in-flight
// initialization/start operation (same-process race protection). The
// promise clears on settle so later sequential calls re-evaluate normally.
let inFlightEnsure = null;
function ensureBundledPostgres(options = {}) {
  if (inFlightEnsure) return inFlightEnsure;
  inFlightEnsure = (async () => {
    const app = getElectronApp();
    const isPackaged = Boolean(app && app.isPackaged);
    if (!options.force && (!isPackaged || process.env.NODE_ENV === 'development')) {
      return ensureBundledPostgresInternal(options);
    }
    // Cross-process startup lock: serializes initdb/start across
    // independent Node/Electron processes sharing this userData. The
    // cluster state is (re)detected only after acquiring it, inside the
    // internal implementation. Ownership-checked release (see lock impl).
    const userDataDir = resolveUserDataDir(options);
    const releaseStartupLock = acquireNamedLock(
      path.join(userDataDir, '.postgres-startup.lock'),
      { timeoutMs: 180000 }
    );
    try {
      return await ensureBundledPostgresInternal(options);
    } finally {
      releaseStartupLock();
    }
  })().finally(() => {
    inFlightEnsure = null;
  });
  return inFlightEnsure;
}

module.exports = {
  BUNDLED_PG_MAJOR,
  APP_DB_NAME,
  APP_DB_USER,
  DEFAULT_PORT,
  resolvePostgresBinDir,
  resolveUserDataDir,
  getPostgresDataDir,
  getBinaryMajor,
  getOrLoadDbPassword,
  validateDataDirectory,
  ensureInitialized,
  findFreePort,
  isPortAvailable,
  readPostmasterPid,
  isProcessAlive,
  probeReady,
  verifyClusterIdentity,
  detectExistingManagedInstance,
  startPostgres,
  stopPostgres,
  ensureAppDatabase,
  cleanupStartedInstance,
  RESTORE_JOURNAL_FILENAME,
  getRestoreJournalPath,
  writeRestoreJournal,
  readRestoreJournal,
  clearRestoreJournal,
  findRestoreArtifacts,
  recoverInterruptedRestoreSwitch,
  verifyRecoveredClusterUsable,
  acquireNamedLock,
  applyWindowsAcl,
  ensureBundledPostgres,
};
