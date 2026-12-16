const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  ensureInitialized,
  startPostgres,
  stopPostgres,
  ensureAppDatabase,
  getOrLoadDbPassword,
  getPostgresDataDir,
  findFreePort,
  validateDataDirectory,
  writeRestoreJournal,
  clearRestoreJournal,
  recoverInterruptedRestoreSwitch,
  BUNDLED_PG_MAJOR,
  APP_DB_USER,
} = require('./database');
const {
  captureLegacySnapshot,
  compareSnapshots,
  backupLegacyDatabase,
  restoreIntoBundledTarget,
} = require('./legacyMigration');

// Manual backup / verified restore service (packaged mode, main process).
// Safety invariants:
//  - backups live only in <userData>/db-backups; pre-migration dumps there
//    are classified protected and are NEVER pruned by manual retention
//  - only the latest 10 VERIFIED manual backups are kept; unverified or
//    incomplete files are never auto-deleted
//  - restore verifies SHA-256 + manifest + database identity BEFORE any
//    cluster is prepared, restores into an ISOLATED prepared cluster,
//    compares snapshots, and only then swaps data directories (previous
//    active directory preserved alongside, renames are rollback-safe)
//  - backup and restore share one in-process operation guard
//  - passwords exist only in main-process memory / PGPASSWORD env of child
//    tools; nothing credential-bearing is returned to IPC callers

const MANUAL_PREFIX = 'manual-backup-';
const KEEP_MANUAL_BACKUPS = 10;

const log = (...args) => console.log('[BackupRestore]', ...args);

const runProcess = (file, args, { env, timeoutMs = 300000 } = {}) =>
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

// ---- Operation guard (one backup/restore at a time in this process) ----
let activeOperation = null;
async function withOperation(kind, fn) {
  if (activeOperation) {
    throw new Error(`Another database operation (${activeOperation}) is already in progress`);
  }
  activeOperation = kind;
  try {
    return await fn();
  } finally {
    activeOperation = null;
  }
}

// ---- Filename / path safety (IPC boundary) ----
function validateBackupFileName(name) {
  if (
    typeof name !== 'string' ||
    name !== path.basename(name) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*\.dump$/.test(name) ||
    name.includes('..')
  ) {
    throw new Error(`Invalid backup file name refused: ${String(name).slice(0, 80)}`);
  }
  return name;
}

function resolveBackupPath(backupDir, name) {
  validateBackupFileName(name);
  const resolvedDir = path.resolve(backupDir);
  const resolved = path.resolve(resolvedDir, name);
  if (!resolved.startsWith(resolvedDir + path.sep)) {
    throw new Error('Backup path escapes the backups directory - refused');
  }
  return resolved;
}

function classifyBackup(name) {
  if (name.startsWith(MANUAL_PREFIX)) return 'manual';
  if (name.startsWith('pre-bundled-migration-')) return 'pre-bundled-migration';
  if (name.startsWith('pre-migration-')) return 'pre-migration';
  return 'other';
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

async function psqlQuery(binDir, conn, database, sql) {
  const { stdout } = await runProcess(
    binExe(binDir, 'psql'),
    ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', database, '-t', '-A', '-c', sql],
    { env: { ...process.env, PGPASSWORD: conn.password }, timeoutMs: 30000 }
  );
  return stdout.trim();
}

async function listPresentTables(binDir, conn) {
  const out = await psqlQuery(binDir, conn, conn.database,
    "SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  return out ? out.split(',').filter(Boolean) : [];
}

function readManifest(dumpPath) {
  const sidecar = `${dumpPath}.json`;
  if (!fs.existsSync(sidecar)) return { manifest: null, issue: 'missing-manifest' };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  } catch (_) {
    return { manifest: null, issue: 'invalid-manifest-json' };
  }
  const structuralIssues = [];
  if (!parsed || typeof parsed !== 'object') structuralIssues.push('manifest-not-object');
  else {
    if (!/^[0-9a-f]{64}$/.test(parsed.dumpSha256 || '')) structuralIssues.push('manifest-sha-invalid');
    if (parsed.dumpFile !== path.basename(dumpPath)) structuralIssues.push('manifest-dump-name-mismatch');
    if (!parsed.snapshot || typeof parsed.snapshot !== 'object' || typeof parsed.snapshot.counts !== 'object' || !parsed.snapshot.counts) {
      structuralIssues.push('manifest-snapshot-missing');
    }
    if (!parsed.source || typeof parsed.source.database !== 'string') structuralIssues.push('manifest-source-missing');
  }
  return { manifest: parsed, issue: structuralIssues.length ? structuralIssues.join(',') : null };
}

async function verifyBackupFile({ binDir, backupDir, name }) {
  const dumpPath = resolveBackupPath(backupDir, name);
  const issues = [];
  let manifest = null;
  let manifestIssue = null;

  const exists = fs.existsSync(dumpPath);
  if (!exists) issues.push('missing-file');

  const read = readManifest(dumpPath);
  manifest = read.manifest;
  if (read.issue) issues.push(read.issue);

  if (exists && manifest && !read.issue) {
    const actualSha = await sha256File(dumpPath);
    if (actualSha !== manifest.dumpSha256) issues.push('sha256-mismatch');
    try {
      const listing = await runProcess(binExe(binDir, 'pg_restore'), ['--list', dumpPath], { timeoutMs: 60000 });
      if (!/TABLE public tokens/.test(listing.stdout) || !/TABLE public users/.test(listing.stdout)) {
        issues.push('archive-missing-expected-tables');
      }
    } catch (_) {
      issues.push('archive-unreadable');
    }
  }

  return {
    ok: issues.length === 0,
    name,
    kind: classifyBackup(name),
    issues,
    manifest: manifest || undefined,
  };
}

function summarizeManifest(manifest) {
  if (!manifest) return {};
  return {
    createdAt: manifest.createdAt || null,
    appVersion: manifest.appVersion || null,
    serverVersion: manifest.source?.serverVersion || null,
    database: manifest.source?.database || null,
    companyName: manifest.snapshot?.totals?.companyName || null,
    paidTokensTotal: manifest.snapshot?.totals?.paidTokens || null,
  };
}

async function listBackups({ binDir, backupDir }) {
  if (!fs.existsSync(backupDir)) return [];
  const names = fs.readdirSync(backupDir).filter((f) => f.endsWith('.dump')).sort().reverse();
  const entries = [];
  for (const name of names) {
    const dumpPath = path.join(backupDir, name);
    const stat = fs.statSync(dumpPath);
    const verification = await verifyBackupFile({ binDir, backupDir, name });
    entries.push({
      name,
      kind: verification.kind,
      bytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      verified: verification.ok,
      issues: verification.issues,
      ...summarizeManifest(verification.manifest),
    });
  }
  return entries;
}

async function pruneVerifiedManualBackups({ binDir, backupDir, keep = KEEP_MANUAL_BACKUPS }) {
  if (!fs.existsSync(backupDir)) return { deleted: [], keptVerified: 0 };
  const names = fs.readdirSync(backupDir).filter((f) => f.endsWith('.dump') && classifyBackup(f) === 'manual');
  const verified = [];
  for (const name of names) {
    const v = await verifyBackupFile({ binDir, backupDir, name });
    if (v.ok) verified.push({ name, mtime: fs.statSync(path.join(backupDir, name)).mtimeMs });
  }
  verified.sort((a, b) => b.mtime - a.mtime);
  const deleted = [];
  for (const entry of verified.slice(keep)) {
    const dumpPath = resolveBackupPath(backupDir, entry.name);
    fs.unlinkSync(dumpPath);
    try { fs.unlinkSync(`${dumpPath}.json`); } catch (_) {}
    deleted.push(entry.name);
    log(`Pruned old verified manual backup: ${entry.name}`);
  }
  return { deleted, keptVerified: Math.min(verified.length, keep) };
}

async function createManualBackup({ binDir, connection, backupDir, appVersion, keepManual = KEEP_MANUAL_BACKUPS }) {
  return withOperation('backup', async () => {
    const presentTables = await listPresentTables(binDir, connection);
    const snapshot = await captureLegacySnapshot(binDir, { ...connection, __presentTables: presentTables });
    let serverVersion = null;
    try { serverVersion = await psqlQuery(binDir, connection, connection.database, 'SHOW server_version'); } catch (_) {}
    const result = await backupLegacyDatabase({
      binDir,
      source: { ...connection, serverVersion },
      backupDir,
      appVersion,
      snapshot,
      filePrefix: MANUAL_PREFIX.replace(/-$/, ''),
      kind: 'manual',
    });
    const prune = await pruneVerifiedManualBackups({ binDir, backupDir, keep: keepManual });
    log(`Manual backup created: ${path.basename(result.dumpFile)} (pruned ${prune.deleted.length} old verified)`);
    return {
      status: 'created',
      file: path.basename(result.dumpFile),
      sha256: result.sha256,
      bytes: result.bytes,
      pruned: prune.deleted,
    };
  });
}

async function restoreBackup({
  binDir, backupDir, userDataDir, name, activeConnection, hooks,
  portStart = 55450, onProgress,
}) {
  validateBackupFileName(name);
  const progress = (phase) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ phase }); } catch (_) {}
    }
  };
  return withOperation('restore', async () => {
    const verification = await verifyBackupFile({ binDir, backupDir, name });
    if (!verification.ok) {
      throw new Error(`Backup verification failed (${verification.issues.join(', ')}). Restore refused; active database unchanged.`);
    }
    const manifest = verification.manifest;
    if (manifest.source.database !== activeConnection.database) {
      throw new Error(
        `Backup database identity mismatch: backup is from database '${manifest.source.database}', active database is '${activeConnection.database}'. Restore refused.`
      );
    }
    progress('prepare');

    const ts = Date.now();
    const password = getOrLoadDbPassword(userDataDir, { dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR) });
    const preparedRoot = path.join(userDataDir, `postgres-data-restore-${ts}`);
    const preparedDataDir = getPostgresDataDir(preparedRoot, BUNDLED_PG_MAJOR);
    await ensureInitialized({ binDir, dataDir: preparedDataDir, password, expectedMajor: BUNDLED_PG_MAJOR });
    const port = await findFreePort(portStart);
    const preparedConn = { host: '127.0.0.1', port, user: 'ss_gold', password, database: activeConnection.database };
    await startPostgres({ binDir, dataDir: preparedDataDir, userDataDir: preparedRoot, port });

    let preparedStopped = false;
    try {
      await ensureAppDatabase({
        binDir, host: '127.0.0.1', port, user: 'ss_gold', password, databaseName: activeConnection.database,
      });
      progress('restore');
      await restoreIntoBundledTarget({
        binDir, target: preparedConn, targetDatabase: activeConnection.database,
        dumpFile: resolveBackupPath(backupDir, name),
      });
      progress('verify');
      const present = await listPresentTables(binDir, preparedConn);
      const restoredSnap = await captureLegacySnapshot(binDir, { ...preparedConn, __presentTables: present });
      const mismatches = compareSnapshots(manifest.snapshot, restoredSnap);
      if (mismatches.length > 0) {
        throw new Error(
          `Post-restore verification FAILED:\n- ${mismatches.join('\n- ')}\n` +
          'Active database unchanged; prepared cluster preserved for inspection.'
        );
      }
    } catch (err) {
      try {
        await stopPostgres({
          binDir, dataDir: preparedDataDir, userDataDir: preparedRoot,
          port, user: 'ss_gold', password,
        });
        preparedStopped = true;
      } catch (_) { /* reported via original error */ }
      throw err;
    }

    await stopPostgres({
      binDir, dataDir: preparedDataDir, userDataDir: preparedRoot,
      port, user: 'ss_gold', password,
    });
    preparedStopped = true;

    progress('switch');
    const activeDir = getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR);
    const preservedDir = path.join(userDataDir, 'postgres-data', `${BUNDLED_PG_MAJOR}.pre-restore-${ts}`);
    const hadActiveDirectory = fs.existsSync(activeDir);
    const journalBase = {
      operationId: `${ts}-${crypto.randomBytes(8).toString('hex')}`,
      phase: 'switch-start',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expectedMajor: BUNDLED_PG_MAJOR,
      activeDataDir: activeDir,
      preservedDataDir: preservedDir,
      preparedDataDir,
      hadActiveDirectory,
    };
    // Persist switch intent before stopping the active database or doing any
    // destructive directory rename. The journal contains paths/phase only.
    writeRestoreJournal(userDataDir, journalBase);

    const renameBeforeSwitch = (source, dest, label) => {
      if (!fs.existsSync(source)) throw new Error(`${label}: source directory does not exist: ${source}`);
      if (fs.existsSync(dest)) throw new Error(`${label}: destination already exists (refusing to overwrite): ${dest}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(source, dest);
      if (fs.existsSync(source) || !fs.existsSync(dest)) {
        throw new Error(`${label}: rename did not produce the expected state (${source} -> ${dest})`);
      }
      const validation = validateDataDirectory(dest);
      if (validation.state !== 'initialized' || validation.version !== BUNDLED_PG_MAJOR) {
        throw new Error(`${label}: destination ${dest} is not an initialized PostgreSQL ${BUNDLED_PG_MAJOR} cluster after rename`);
      }
      return validation;
    };

    let backendHealthy = false;
    try {
      await hooks.stopActive();
      if (hadActiveDirectory) {
        writeRestoreJournal(userDataDir, { ...journalBase, phase: 'active-moving' });
        renameBeforeSwitch(activeDir, preservedDir, 'active -> preserved');
        writeRestoreJournal(userDataDir, { ...journalBase, phase: 'active-preserved' });
      }
      writeRestoreJournal(userDataDir, { ...journalBase, phase: 'prepared-moving' });
      renameBeforeSwitch(preparedDataDir, activeDir, 'prepared -> active');
      writeRestoreJournal(userDataDir, { ...journalBase, phase: 'prepared-installed' });
      await hooks.startBackend({ skipRestoreRecovery: true });
      backendHealthy = true;
    } catch (err) {
      if (backendHealthy) throw err;
      try {
        await recoverInterruptedRestoreSwitch({
          binDir, userDataDir, major: BUNDLED_PG_MAJOR, host: '127.0.0.1', portStart,
        });
      } catch (recoveryErr) {
        throw new Error(
          `Restore switch failed (${err.message}); verified rollback could not be completed: ${recoveryErr.message}. ` +
          'Journal and all directories preserved; startup/restore stopped for support recovery.'
        );
      }
      let restartError = null;
      try { await hooks.startBackend(); } catch (restartErr) { restartError = restartErr; }
      throw new Error(
        `Restore switch failed and was rolled back after verification: ${err.message}.` +
        `${restartError ? ` Backend restart after rollback also failed: ${restartError.message}` : ''} ` +
        `Original database verified at ${activeDir}; prepared cluster preserved at ${preparedDataDir}.`
      );
    }

    try {
      writeRestoreJournal(userDataDir, { ...journalBase, phase: 'backend-verified' });
      clearRestoreJournal(userDataDir);
    } catch (finalizeErr) {
      throw new Error(
        `Restore backend is healthy on the restored database, but journal finalization failed; ` +
        `journal retained for startup recovery: ${finalizeErr.message}`
      );
    }
    progress('done');
    const preservedExists = fs.existsSync(preservedDir);
    log(`Restore complete from ${name}; previous active data preserved${preservedExists ? ` at ${preservedDir}` : ''}.`);
    return { status: 'restored', backupFile: name, preservedDir: preservedExists ? preservedDir : null };
  });
}

module.exports = {
  MANUAL_PREFIX,
  KEEP_MANUAL_BACKUPS,
  validateBackupFileName,
  classifyBackup,
  verifyBackupFile,
  listBackups,
  createManualBackup,
  pruneVerifiedManualBackups,
  restoreBackup,
};
