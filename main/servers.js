const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const fetch = require('node-fetch');
const log = require('electron-log');

const { PORTS } = require('./constants');
const { state } = require('./state');
const { ROOT_DIR, findAvailablePort, killPort, metrics, getOrCreateJwtSecret, safeKillPid } = require('./infrastructure');
const { ensureBundledPostgres, ensureAppDatabase, stopPostgres, getPostgresDataDir, BUNDLED_PG_MAJOR } = require('./database');
const { migrateLegacyToBundled, readDbMode } = require('./legacyMigration');

const APP_VERSION = (() => {
  try { return require('../package.json').version; } catch (_) { return 'unknown'; }
})();

// Support-assisted legacy credentials override (never from renderer/IPC).
function legacyCandidatesFromEnv() {
  const port = Number(process.env.SSG_LEGACY_PORT);
  if (!Number.isInteger(port) || port <= 0) return undefined;
  return [{
    host: process.env.SSG_LEGACY_HOST || '127.0.0.1',
    port,
    user: process.env.SSG_LEGACY_DB_USER || 'postgres',
    password: process.env.SSG_LEGACY_DB_PASSWORD || 'postgres',
    database: process.env.SSG_LEGACY_DB_NAME || 'gold_testing',
  }];
}

function waitForPidExit(pid, timeoutMs) {
  if (!pid) return Promise.resolve(true);
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      let alive = true;
      try { process.kill(pid, 0); } catch (_) { alive = false; }
      if (!alive) { clearInterval(timer); resolve(true); return; }
      if (Date.now() > deadline) { clearInterval(timer); resolve(false); }
    }, 200);
  });
}

// Ordered graceful shutdown of the bundled stack (packaged mode only):
// backend pool closes via its /shutdown endpoint (SIGTERM handler), then
// ONLY our identity-verified PostgreSQL instance is stopped. Never uses
// taskkill against PostgreSQL; repeated calls are safe (state cleared).
async function shutdownBackendAndBundledPostgres() {
  const bundled = state.bundledDb;
  if (!bundled) return;

  const proc = state.backendServer;
  if (proc && proc.pid) {
    let exited = false;
    if (state.backendPort && state.shutdownToken) {
      try {
        await fetch(`http://127.0.0.1:${state.backendPort}/shutdown`, {
          method: 'POST',
          headers: { 'x-ssg-shutdown-token': state.shutdownToken },
          signal: AbortSignal.timeout(5000),
        });
        exited = await waitForPidExit(proc.pid, 10000);
      } catch (_) { /* fall through to signals */ }
    }
    if (!exited) {
      try { proc.kill('SIGTERM'); } catch (_) {}
      exited = await waitForPidExit(proc.pid, 5000);
    }
    if (!exited) {
      log.warn('Backend did not exit gracefully; force-killing backend only (PostgreSQL is handled separately, never force-killed)');
      await safeKillPid(proc.pid, 'backend server');
    }
    state.backendServer = null;
  }

  try {
    await stopPostgres({
      binDir: bundled.binDir,
      dataDir: bundled.dataDir,
      userDataDir: bundled.userDataDir,
      port: bundled.connection.port,
      user: bundled.connection.user,
      password: bundled.connection.password,
    });
    log.info('Bundled PostgreSQL stopped.');
  } catch (err) {
    log.error(`Failed to stop bundled PostgreSQL gracefully (left running, data preserved; next launch will adopt it after identity verification): ${err.message}`);
  }
  state.bundledDb = null;
  state.shutdownToken = null;
}

const MAX_BACKEND_LOG_LINES = 120;

function pushBackendLog(buffer, stream, chunk) {
  const text = String(chunk || '');
  if (!text) return;
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  for (const line of lines) {
    const entry = `[${stream}] ${line}`;
    log.info(`[Backend]: ${line}`);
    buffer.push(entry);
    if (buffer.length > MAX_BACKEND_LOG_LINES) buffer.shift();
  }
}

function getBackendReadyTimeoutMs() {
  const raw = process.env.BACKEND_READY_TIMEOUT_MS;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  if (Number.isFinite(parsed) && parsed >= 5000) return parsed;
  return 60000;
}

async function waitForHttpOk(url, { timeoutMs = 20000, intervalMs = 500, isCancelled } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (typeof isCancelled === 'function' && isCancelled()) return false;
    try {
      const res = await fetch(url, { method: 'GET' });
      if (res.ok) return true;
    } catch (error) {
      // keep polling
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

async function waitForBackendHealth(port, { timeoutMs, isCancelled, onAttempt } = {}) {
  const startedAt = Date.now();
  const intervalMs = 500;
  const healthUrl = `http://127.0.0.1:${port}/health`;
  let lastError = null;
  let attempts = 0;
  while (Date.now() - startedAt < timeoutMs) {
    attempts += 1;
    if (typeof isCancelled === 'function' && isCancelled()) {
      return { ok: false, attempts, lastError: lastError || new Error('Backend process exited before becoming ready') };
    }
    try {
      const res = await fetch(healthUrl, { method: 'GET' });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json && json.status === 'healthy') {
          return { ok: true, attempts, lastError: null, body: json };
        }
        lastError = new Error(`Health response not healthy (status=${json && json.status ? json.status : 'unknown'})`);
      } else {
        lastError = new Error(`Health check HTTP ${res.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    if (typeof onAttempt === 'function') onAttempt(attempts, lastError);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { ok: false, attempts, lastError: lastError || new Error('Timed out waiting for backend health') };
}

// Correct server startup function
async function startServers(options = {}) {
  const progress = (phase, label) => {
    log.info(`[Startup] ${label}`);
    if (typeof options.onProgress === 'function') {
      try { options.onProgress({ phase, label }); } catch (_) {}
    }
  };
  metrics.startMeasure('servers-startup');
  try {
    log.info('Starting servers...');

    // Generated once per install and kept in userData. Passing it in the child
    // environment overrides any value that may still sit in a bundled .env.
    const jwtSecret = getOrCreateJwtSecret();

    if (!app.isPackaged) {
      const externalViteUrl = process.env.ELECTRON_START_URL;
      if (externalViteUrl) {
        const externalBackendUrl = process.env.ELECTRON_BACKEND_URL || 'http://localhost:5009';
        const viteEndpoint = new URL(externalViteUrl);
        const backendEndpoint = new URL(externalBackendUrl);
        PORTS.VITE = Number(viteEndpoint.port) || (viteEndpoint.protocol === 'https:' ? 443 : 80);
        PORTS.SERVER = Number(backendEndpoint.port) || (backendEndpoint.protocol === 'https:' ? 443 : 80);
        state.backendPort = PORTS.SERVER;
        log.info(`Using externally managed development servers - Vite: ${viteEndpoint.origin}, Server: ${backendEndpoint.origin}`);
        const [viteReady, serverReady] = await Promise.all([
          waitForHttpOk(viteEndpoint.toString(), { timeoutMs: 20000, intervalMs: 500 }),
          waitForBackendHealth(PORTS.SERVER, { timeoutMs: 20000 }).then((r) => r.ok),
        ]);
        if (!viteReady || !serverReady) {
          throw new Error('External development servers failed to become ready in time (check backend health/db/logs)');
        }
        const startupTime = metrics.endMeasure('servers-startup');
        log.info(`Servers started in ${startupTime}ms`);
        return;
      }

      // In development, start both Vite and backend servers
      await Promise.all([killPort(PORTS.VITE), killPort(PORTS.SERVER)]);
      log.info('Existing development ports cleaned');

      const [vitePort, serverPort] = await Promise.all([
        findAvailablePort(PORTS.VITE),
        findAvailablePort(PORTS.SERVER),
      ]);
      log.info(`Found available ports - Vite: ${vitePort}, Server: ${serverPort}`);

      PORTS.VITE = vitePort;
      PORTS.SERVER = serverPort;
      state.backendPort = serverPort;

      // --- Bundled PostgreSQL (development) ---
      // Dev runs the same bundled-cluster architecture as packaged mode, but
      // rooted at the disposable ss_gold-dev userData directory - never the
      // production profile. Binaries come from the staged postgres-runtime
      // (scripts/prepare-postgres-runtime.mjs) or SSG_POSTGRES_BIN_DIR.
      const devUserDataDir = app.getPath('userData');
      const devExe = process.platform === 'win32' ? 'postgres.exe' : 'postgres';
      const devRuntimeBin = path.join(ROOT_DIR, 'postgres-runtime', 'postgres', 'bin');
      const devBinDir = process.env.SSG_POSTGRES_BIN_DIR ||
        (fs.existsSync(path.join(devRuntimeBin, devExe)) ? devRuntimeBin : undefined);
      let devBundledDb = null;
      try {
        progress('starting-postgresql', 'Starting PostgreSQL…');
        devBundledDb = await ensureBundledPostgres({
          force: true,
          userDataDir: devUserDataDir,
          binDir: devBinDir,
          portStart: (() => {
            const envPortStart = Number(process.env.SSG_PG_PORT_START);
            return Number.isInteger(envPortStart) && envPortStart > 0 ? envPortStart : undefined;
          })(),
          databaseName: process.env.SSG_DB_NAME || undefined,
          skipRestoreRecovery: Boolean(options.skipRestoreRecovery),
        });
        state.bundledDb = {
          connection: devBundledDb.connection,
          binDir: devBundledDb.binDir,
          dataDir: getPostgresDataDir(devUserDataDir, BUNDLED_PG_MAJOR),
          userDataDir: devUserDataDir,
          startedByUs: !devBundledDb.adopted,
        };
        state.shutdownToken = crypto.randomBytes(24).toString('hex');
        log.info(`Dev bundled PostgreSQL ready on ${devBundledDb.connection.host}:${devBundledDb.connection.port} (adopted=${devBundledDb.adopted})`);
      } catch (err) {
        throw new Error(`Development database startup failed: ${err.message}`);
      }
      progress('starting-application', 'Starting application…');

      const devServerDir = path.join(ROOT_DIR, 'server');
      const devNodemonBin = path.join(devServerDir, 'node_modules', 'nodemon', 'bin', 'nodemon.js');
      const devBackendArgs = fs.existsSync(devNodemonBin)
        ? [devNodemonBin, '-r', 'dotenv/config', 'server.js']
        : [path.join(devServerDir, 'server.js')];

      await Promise.all([
        new Promise((resolve, reject) => {
          state.backendServer = spawn(process.execPath, devBackendArgs, {
            stdio: 'pipe',
            cwd: devServerDir,
            windowsHide: true,
            env: {
              ...process.env,
              PORT: state.backendPort,
              NODE_ENV: 'development',
              // process.execPath is electron.exe in dev; run the backend as
              // plain Node, identical to the packaged backend spawn.
              ELECTRON_RUN_AS_NODE: '1',
              SSG_BACKUP_DIR: path.join(devUserDataDir, 'db-backups'),
              SSG_SHUTDOWN_TOKEN: state.shutdownToken,
              // Let the server's migration/backup tooling find the same
              // bundled pg_dump/pg_restore binaries this launch uses.
              PG_DUMP_PATH: path.join(devBundledDb.binDir, process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'),
              PG_RESTORE_PATH: path.join(devBundledDb.binDir, process.platform === 'win32' ? 'pg_restore.exe' : 'pg_restore'),
              DB_HOST: devBundledDb.connection.host,
              DB_PORT: String(devBundledDb.connection.port),
              DB_NAME: devBundledDb.connection.database,
              DB_USER: devBundledDb.connection.user,
              DB_PASSWORD: devBundledDb.connection.password,
              ...(jwtSecret ? { JWT_SECRET: jwtSecret } : {}),
            },
          });
          state.backendServer.stdout.on('data', (data) => log.info(`[Backend]: ${data}`));
          state.backendServer.stderr.on('data', (data) => log.error(`[Backend Error]: ${data}`));
          state.backendServer.on('error', (err) => {
            log.error('Failed to start backend server (dev):', err);
            reject(err);
          });
          state.backendServer.on('spawn', () => {
            log.info('Backend server spawned (dev, pid=' + (state.backendServer.pid || 'unknown') + ')');
            resolve();
          });
          state.backendServer.on('exit', (code, signal) => {
            log.error(`Backend server process exited (dev, exit event) code=${code}, signal=${signal}`);
          });
          state.backendServer.on('close', (code, signal) => {
            log.error(`Backend server process closed (dev, close event) code=${code}, signal=${signal}`);
          });
        }),
        new Promise((resolve, reject) => {
          const viteCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
          state.viteServer = spawn(viteCommand, ['run', 'dev', '--', '--port', vitePort, '--strictPort'], {
            stdio: 'pipe',
            cwd: path.join(ROOT_DIR, 'client'),
            shell: true,
            windowsHide: true,
          });
          state.viteServer.stdout.on('data', (data) => log.info(`[Vite]: ${data}`));
          state.viteServer.stderr.on('data', (data) => log.error(`[Vite Error]: ${data}`));
          state.viteServer.on('error', reject);
          state.viteServer.on('spawn', () => {
            log.info('Vite server spawned');
            resolve();
          });
        }),
      ]);

      log.info('All development servers started');

      const [viteReady, serverReady] = await Promise.all([
        waitForHttpOk(`http://localhost:${PORTS.VITE}`, { timeoutMs: 20000, intervalMs: 500 }),
        waitForBackendHealth(PORTS.SERVER, { timeoutMs: 20000 }).then((r) => r.ok),
      ]);

      if (!viteReady || !serverReady) {
        throw new Error('Development servers failed to become ready in time (check backend health/db/logs)');
      }
    } else {
      // In production, only start the backend server
      state.productionServerPort = await findAvailablePort(PORTS.SERVER);
      state.backendPort = state.productionServerPort;
      log.info(`Production server port: ${state.productionServerPort}`);

      // --- Bundled PostgreSQL (packaged mode only) ---
      // Force bundled mode explicitly: never rely on ambient NODE_ENV.
      // Sequence: start/adopt cluster (no app DB created yet) -> legacy
      // detection/import (backup+verify+switch) -> create app DB if fresh
      // -> spawn backend with injected DB env. Any failure stops startup;
      // there is no silent fallback to external PostgreSQL.
      const userDataDir = app.getPath('userData');
      let bundledDb = null;
      try {
        progress('preparing-database', 'Preparing database…');
        progress('starting-postgresql', 'Starting PostgreSQL…');
        const envPortStart = Number(process.env.SSG_PG_PORT_START);
        bundledDb = await ensureBundledPostgres({
          force: true,
          userDataDir,
          portStart: Number.isInteger(envPortStart) && envPortStart > 0 ? envPortStart : undefined,
          databaseName: process.env.SSG_DB_NAME || undefined,
          skipAppDatabaseCreate: true,
          skipRestoreRecovery: Boolean(options.skipRestoreRecovery),
        });
        state.bundledDb = {
          connection: bundledDb.connection,
          binDir: bundledDb.binDir,
          dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR),
          userDataDir,
          startedByUs: !bundledDb.adopted,
        };
        state.shutdownToken = crypto.randomBytes(24).toString('hex');

        const existingMode = readDbMode(userDataDir);
        if (existingMode?.mode === 'bundled' && !bundledDb.initializedNewCluster) {
          progress('verifying-database', 'Verifying database…');
        } else {
          const legacyResult = await migrateLegacyToBundled({
            target: bundledDb.connection,
            targetDatabase: bundledDb.connection.database,
            backupDir: path.join(userDataDir, 'db-backups'),
            userDataDir,
            appVersion: APP_VERSION,
            candidates: legacyCandidatesFromEnv(),
            // The bundled cluster itself is listening before detection runs;
            // without this exclusion a fresh install on the default port 5433
            // is mistaken for an unreachable-credential legacy server.
            excludeEndpoints: [{
              host: bundledDb.connection.host,
              port: bundledDb.connection.port,
            }],
            onProgress: (evt) => {
              const labels = {
                detect: 'Checking for existing database…',
                backup: 'Migrating existing database…',
                restore: 'Migrating existing database…',
                verify: 'Verifying database…',
                switch: 'Verifying database…',
              };
              progress(evt.phase, labels[evt.phase] || 'Preparing database…');
            },
          });
          if (legacyResult.status === 'blocked') {
            const detail = legacyResult.detail || legacyResult.reason || 'support-assisted credentials required';
            throw new Error(
              `Existing database migration is blocked: ${detail} ` +
              'The bundled database was not switched into use and your existing database is unchanged. ' +
              'Please contact support with the legacy database credentials.'
            );
          }
          progress('verifying-database', 'Verifying database…');
        }

        await ensureAppDatabase({
          binDir: bundledDb.binDir,
          host: bundledDb.connection.host,
          port: bundledDb.connection.port,
          user: bundledDb.connection.user,
          password: bundledDb.connection.password,
          databaseName: bundledDb.connection.database,
        });
      } catch (err) {
        progress('failed', 'Failed / Support required');
        if (bundledDb && !bundledDb.adopted) {
          try {
            await stopPostgres({
              binDir: bundledDb.binDir,
              dataDir: state.bundledDb.dataDir,
              userDataDir,
              port: bundledDb.connection.port,
              user: bundledDb.connection.user,
              password: bundledDb.connection.password,
            });
            log.info('Bundled PostgreSQL stopped after startup failure (started by this launch).');
          } catch (cleanupErr) {
            log.error(`Failed to stop bundled PostgreSQL after startup failure: ${cleanupErr.message} (left running; next launch will adopt it after identity verification)`);
          }
          state.bundledDb = null;
          state.shutdownToken = null;
        }
        throw new Error(`Database startup failed: ${err.message}`);
      }
      progress('starting-application', 'Starting application…');

      const packagedServerDir = path.join(process.resourcesPath, 'server');
      const bundledServerPath = app.isPackaged
        ? [
            path.join(packagedServerDir, 'server.bundle.js'),
            path.join(packagedServerDir, 'dist', 'server.bundle.js'),
          ].find((candidate) => fs.existsSync(candidate)) || null
        : null;
      const useBundledServer = Boolean(bundledServerPath);

      const serverPath = app.isPackaged
        ? bundledServerPath || path.join(packagedServerDir, 'server.js')
        : path.join(ROOT_DIR, 'server', 'server.js');
      // Keep cwd at the server root (not the bundle's dist dir) so dotenv finds
      // resources/server/.env and any relative paths resolve as before.
      const serverDir = app.isPackaged ? packagedServerDir : path.join(ROOT_DIR, 'server');
      const serverCommand = app.isPackaged ? process.execPath : 'node';

      if (app.isPackaged) {
        log.info(`Production backend entry: ${useBundledServer ? 'bundled (server.bundle.js)' : 'source (server.js, bundle not found)'}`);
      }
      log.info(`Production runtime: app.isPackaged=${app.isPackaged}, serverCommand=${serverCommand}`);
      if (app.isPackaged) {
        log.info(`ELECTRON_RUN_AS_NODE will be set for backend process (value=1)`);
      }
      log.info(`Starting production server from: ${serverPath}`);
      log.info(`Working directory for server: ${serverDir}`);
      log.info(
        `Backend env: PORT=${state.backendPort}, NODE_ENV=production, ELECTRON_RUN_AS_NODE=${app.isPackaged ? '1' : '(unset)'}`
      );

      const backendLogBuffer = [];
      let backendExitInfo = null;
      let backendErrorEvent = null;

      state.backendServer = spawn(serverCommand, [serverPath], {
        cwd: serverDir,
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          PORT: state.backendPort,
          SSG_BACKUP_DIR: path.join(app.getPath('userData'), 'db-backups'),
          ...(state.bundledDb ? {
            DB_HOST: state.bundledDb.connection.host,
            DB_PORT: String(state.bundledDb.connection.port),
            DB_NAME: state.bundledDb.connection.database,
            DB_USER: state.bundledDb.connection.user,
            DB_PASSWORD: state.bundledDb.connection.password,
            SSG_SHUTDOWN_TOKEN: state.shutdownToken,
            // Same bundled pg tools the migration runner must find (see dev spawn).
            PG_DUMP_PATH: path.join(state.bundledDb.binDir, process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'),
            PG_RESTORE_PATH: path.join(state.bundledDb.binDir, process.platform === 'win32' ? 'pg_restore.exe' : 'pg_restore'),
          } : {}),
          NODE_ENV: 'production',
          ...(jwtSecret ? { JWT_SECRET: jwtSecret } : {}),
          ...(app.isPackaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        },
      });

      const backendProc = state.backendServer;

      backendProc.stdout.on('data', (data) => {
        pushBackendLog(backendLogBuffer, 'stdout', data);
      });

      backendProc.stderr.on('data', (data) => {
        pushBackendLog(backendLogBuffer, 'stderr', data);
      });

      backendProc.on('error', (err) => {
        backendErrorEvent = err;
        log.error('Failed to start/spawn backend server (error event):', err);
      });

      backendProc.on('spawn', () => {
        log.info('Backend server spawned for production (pid=' + (backendProc.pid || 'unknown') + ')');
      });

      backendProc.on('exit', (code, signal) => {
        backendExitInfo = { code, signal };
        log.error(`Backend server process exited (exit event) with code=${code}, signal=${signal}`);
      });

      backendProc.on('close', (code, signal) => {
        backendExitInfo = { code, signal };
        log.error(`Backend server process closed (close event) with code=${code}, signal=${signal}`);
      });

      const readyTimeoutMs = getBackendReadyTimeoutMs();
      log.info(`Waiting for backend health at http://127.0.0.1:${state.backendPort}/health (timeout=${readyTimeoutMs}ms)`);

      const isBackendGone = () =>
        backendExitInfo !== null || backendErrorEvent !== null || !backendProc || backendProc.exitCode !== null;

      const healthResult = await waitForBackendHealth(state.productionServerPort, {
        timeoutMs: readyTimeoutMs,
        isCancelled: isBackendGone,
        onAttempt: (attempts, lastError) => {
          if (attempts % 4 === 0) {
            log.warn(
              `Backend health not ready yet (attempts=${attempts}, lastError=${lastError && lastError.message ? lastError.message : String(lastError)})`
            );
          }
        },
      });

      if (!healthResult.ok) {
        const tail = backendLogBuffer.length ? `\n--- Backend last ${backendLogBuffer.length} log line(s) ---\n${backendLogBuffer.join('\n')}` : '\n--- Backend log buffer empty (no stdout/stderr captured) ---';
        const details = [
          `Production backend failed readiness check.`,
          `serverPath=${serverPath}`,
          `cwd=${serverDir}`,
          `serverCommand=${serverCommand}`,
          `ELECTRON_RUN_AS_NODE=${app.isPackaged ? '1' : '(unset)'}`,
          `PORT=${state.backendPort}`,
          `NODE_ENV=production`,
          `healthUrl=http://127.0.0.1:${state.backendPort}/health`,
          `timeoutMs=${readyTimeoutMs}`,
          `healthAttempts=${healthResult.attempts}`,
          `lastHealthError=${healthResult.lastError && healthResult.lastError.message ? healthResult.lastError.message : String(healthResult.lastError)}`,
          `backendErrorEvent=${backendErrorEvent ? (backendErrorEvent.stack || backendErrorEvent.message || String(backendErrorEvent)) : 'none'}`,
          `backendExit=${backendExitInfo ? `code=${backendExitInfo.code}, signal=${backendExitInfo.signal}` : 'none'}`,
          `backendPid=${backendProc && backendProc.pid ? backendProc.pid : 'none'}`,
          tail,
        ].join('\n');
        log.error(details);
        throw new Error(
          `Production server failed to become healthy in time (http://127.0.0.1:${state.backendPort}/health). See logs for backend output and exit/error details.`
        );
      }

      log.info(`Production server is ready (health OK after ${healthResult.attempts} attempt(s)).`);
      progress('ready', 'Ready');
    }

    state.serverReady = true;
    const startupTime = metrics.endMeasure('servers-startup');
    log.info(`Servers started in ${startupTime}ms`);
  } catch (error) {
    log.error('Server startup failed:', error && error.stack ? error.stack : error);
    if (state.bundledDb) {
      try {
        await shutdownBackendAndBundledPostgres();
      } catch (cleanupErr) {
        log.error(`Bundled shutdown after startup failure also failed: ${cleanupErr.message}`);
      }
    }
    throw error;
  }
}

module.exports = { waitForServer: waitForHttpOk, startServers, shutdownBackendAndBundledPostgres };
