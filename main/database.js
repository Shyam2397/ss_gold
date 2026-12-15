const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { execFile, execFileSync } = require('child_process');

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
  const validation = validateDataDirectory(dataDir);
  const binaryMajor = await getBinaryMajor(binDir);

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
    await runProcess(initdb, [
      '-D', dataDir,
      '-U', APP_DB_USER,
      '-E', 'UTF8',
      '--locale=C',
      '--auth-host=scram-sha-256',
      '--auth-local=scram-sha-256',
      `--pwfile=${pwfile}`,
    ], { timeoutMs: 300000 });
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

async function probeReady(binDir, host, port) {
  const pgIsReady = path.join(binDir, process.platform === 'win32' ? 'pg_isready.exe' : 'pg_isready');
  try {
    await runProcess(pgIsReady, ['-h', host, '-p', String(port)], { timeoutMs: 10000 });
    return true;
  } catch (_) {
    return false;
  }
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

  for (const port of candidates) {
    if (!(await probeReady(binDir, host, port))) continue;
    const reportedDir = await verifyClusterIdentity({ binDir, host, port, user, password, expectedDataDir: dataDir });
    if (reportedDir) {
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
  while (Date.now() < deadline) {
    if (await probeReady(binDir, host, port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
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
  await runProcess(
    pgCtl,
    ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -h ${host}`, '-w', 'start'],
    { timeoutMs: readyTimeoutMs + 30000 }
  );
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
  const password = getOrLoadDbPassword(userDataDir, { dataDir });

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

  const initResult = await ensureInitialized({ binDir, dataDir, password, expectedMajor: major });

  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const preferred = readStoredPort(userDataDir) || portStart;
    const port = await findFreePort(preferred);
    try {
      const started = await startPostgres({ binDir, dataDir, userDataDir, port, host });
      const reportedDir = await verifyClusterIdentity({
        binDir, host, port, user: APP_DB_USER, password, expectedDataDir: dataDir,
      });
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
  acquireNamedLock,
  ensureBundledPostgres,
};
