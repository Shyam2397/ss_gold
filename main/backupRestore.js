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
const AUTO_PREFIX = 'auto-backup-';
const IMPORTED_PREFIX = 'imported-';
const KEEP_MANUAL_BACKUPS = 10;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB sanity cap for pen-drive imports

// Core SS Gold tables and the columns the application cannot run without.
// Mirrors REQUIRED_COLUMNS in server/src/models/migrations.js - duplicated
// here because the main process must not load the server's pg pool module.
const IMPORT_CORE_TABLES = [
  'users', 'tokens', 'skin_tests', 'pure_exchange', 'entries',
  'expense_master', 'expenses', 'cash_adjustments', 'company_details',
];
const IMPORT_REQUIRED_COLUMNS = {
  users: ['id', 'username', 'password'],
  tokens: ['id', 'token_no', 'date', 'time', 'amount', 'is_paid'],
  skin_tests: ['token_no', 'date', 'time'],
  pure_exchange: ['token_no', 'date', 'time'],
  entries: ['id', 'code', 'name', 'phone_number', 'place'],
  expense_master: ['id', 'expense_name'],
  expenses: ['id', 'date', 'expense_type', 'amount'],
  cash_adjustments: ['id', 'date', 'amount', 'adjustment_type'],
  company_details: ['id', 'name'],
};
// Extra columns migrations v2+ index or otherwise require but inspectState
// does not gate on. Without them the post-swap migration run would fail.
const IMPORT_MIGRATION_REQUIRED_COLUMNS = {
  tokens: ['code'],
  skin_tests: ['code'],
};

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

// Read-only peek for the session idle-timeout guard: reports which guarded
// database operation (backup/restore) is in flight, or null when idle.
function getActiveOperation() {
  return activeOperation;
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
  if (name.startsWith(AUTO_PREFIX)) return 'auto';
  if (name.startsWith(IMPORTED_PREFIX)) return 'imported';
  if (name.startsWith('pre-bundled-migration-')) return 'pre-bundled-migration';
  if (name.startsWith('pre-migration-')) return 'pre-migration';
  if (name.startsWith('pre-import-safety-')) return 'pre-import-safety';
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

// TOC sanity shared by manifest backups and foreign (pgAdmin) imports: the
// archive must list the two most identifying SS Gold tables.
function archiveHasCoreTables(tocText) {
  return /TABLE public tokens/.test(tocText) && /TABLE public users/.test(tocText);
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

  // Archive readability is assessed independently of the manifest so foreign
  // pgAdmin Custom/Tar backups (which never have one) can still be classified.
  let archiveOk = false;
  let archiveHasCore = false;
  if (exists) {
    try {
      const listing = await runProcess(binExe(binDir, 'pg_restore'), ['--list', dumpPath], { timeoutMs: 60000 });
      archiveOk = typeof listing.stdout === 'string' && listing.stdout.trim().length > 0;
      archiveHasCore = archiveHasCoreTables(listing.stdout);
      if (manifest && !read.issue && !archiveHasCore) issues.push('archive-missing-expected-tables');
    } catch (_) {
      archiveOk = false;
      if (manifest && !read.issue) issues.push('archive-unreadable');
    }
  }

  if (exists && manifest && !read.issue) {
    const actualSha = await sha256File(dumpPath);
    if (actualSha !== manifest.dumpSha256) issues.push('sha256-mismatch');
  }

  // A file is importable when it is a readable pg_restore archive containing
  // the SS Gold core tables, regardless of manifest presence. Full schema and
  // data verification still happens on the prepared cluster before any swap.
  const importable = exists && archiveOk && archiveHasCore && !manifest;

  return {
    ok: issues.length === 0,
    name,
    kind: classifyBackup(name),
    issues,
    manifest: manifest || undefined,
    importable,
    archiveOk,
  };
}

// ---- Foreign (pgAdmin / external) backup import --------------------------------
//
// A foreign backup is a pg_restore-readable archive (PostgreSQL Custom or Tar
// format) WITHOUT an SS Gold manifest. It is staged into db-backups by
// importBackupFile, previewed on an isolated throwaway cluster by
// previewImportBackup, and finally swapped in by restoreBackup's import path -
// which reuses the identical prepared-cluster + journaled-swap + rollback
// machinery as normal restores. Plain SQL is not supported.

// Content-based archive detection: a Custom-format dump starts with the
// "PGDMP" magic, a Tar-format dump has "ustar" at offset 257. Extensions are
// unreliable (pgAdmin/pg_dump output is often mislabeled .sql), so the bytes
// decide. Plain-text SQL has neither signature and stays rejected.
function detectArchiveFormat(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const read = fs.readSync(fd, buf, 0, 512, 0);
    if (read >= 5 && buf.toString('latin1', 0, 5) === 'PGDMP') return 'custom';
    if (read >= 262 && buf.toString('latin1', 257, 262) === 'ustar') return 'tar';
    return null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

async function importBackupFile({ binDir, backupDir, sourcePath }) {
  if (typeof sourcePath !== 'string' || !fs.existsSync(sourcePath)) {
    throw new Error('Selected backup file does not exist.');
  }
  const stat = fs.statSync(sourcePath);
  if (!stat.isFile() || stat.size === 0) throw new Error('Selected backup file is empty.');
  if (stat.size > MAX_IMPORT_BYTES) {
    throw new Error(`Backup file is too large to import (${Math.round(stat.size / 1024 / 1024)} MB > ${MAX_IMPORT_BYTES / 1024 / 1024} MB).`);
  }
  if (!detectArchiveFormat(sourcePath)) {
    throw new Error('Selected file is not a PostgreSQL Custom or Tar backup archive. Plain SQL files are not supported.');
  }
  // Fail fast on unreadable archives before copying into userData.
  const listing = await runProcess(binExe(binDir, 'pg_restore'), ['--list', sourcePath], { timeoutMs: 120000 });
  if (!archiveHasCoreTables(String(listing.stdout || ''))) {
    throw new Error('Selected file is not a readable SS Gold database backup (expected SS Gold tables were not found in the archive).');
  }
  fs.mkdirSync(backupDir, { recursive: true });
  const name = `${IMPORTED_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString('hex')}.dump`;
  const dest = path.join(backupDir, name);
  fs.copyFileSync(sourcePath, dest);
  log(`Imported external backup staged: ${name} (${stat.size} bytes)`);
  return { name, bytes: stat.size };
}

// Deep preflight on the RESTORED prepared cluster: schema compatibility, data
// sanity (the same guards server migrations enforce), sequences, ownership.
// Returns { ok, issues, companyName, counts } - never throws for data issues.
async function verifyImportedSchema({ binDir, conn }) {
  const issues = [];
  const present = await listPresentTables(binDir, conn);
  const presentSet = new Set(present);
  const corePresent = IMPORT_CORE_TABLES.filter((t) => presentSet.has(t));
  const isSSGold = corePresent.includes('users') && corePresent.includes('tokens') && corePresent.length >= 4;
  if (!isSSGold) {
    issues.push(`archive does not contain the SS Gold schema (core tables found: ${corePresent.join(', ') || 'none'})`);
    return { ok: false, issues, companyName: null, counts: {}, corePresent };
  }

  // Required columns across all present core tables.
  const colOut = await psqlQuery(binDir, conn, conn.database,
    "SELECT string_agg(table_name||'.'||column_name, ',') FROM information_schema.columns WHERE table_schema='public'");
  const haveCols = new Set(colOut ? colOut.split(',') : []);
  for (const table of corePresent) {
    for (const col of IMPORT_REQUIRED_COLUMNS[table] || []) {
      if (!haveCols.has(`${table}.${col}`)) issues.push(`missing required column ${table}.${col}`);
    }
    for (const col of IMPORT_MIGRATION_REQUIRED_COLUMNS[table] || []) {
      if (!haveCols.has(`${table}.${col}`)) issues.push(`missing column ${table}.${col} required by schema migrations`);
    }
  }

  // Primary keys must already exist - migrations create indexes/triggers but
  // never constraints, so a dump without them cannot be safely converged.
  const pkOut = await psqlQuery(binDir, conn, conn.database,
    "SELECT string_agg(table_name, ',') FROM information_schema.table_constraints WHERE table_schema='public' AND constraint_type='PRIMARY KEY'");
  const havePks = new Set(pkOut ? pkOut.split(',') : []);
  for (const table of corePresent) {
    if (!havePks.has(table)) issues.push(`missing PRIMARY KEY on ${table}`);
  }

  // Ownership: --no-owner/--no-privileges must leave every core table owned by
  // the bundled superuser, never by a foreign role from the source cluster.
  const ownerOut = await psqlQuery(binDir, conn, conn.database,
    "SELECT string_agg(tablename||'='||tableowner, ',') FROM pg_tables WHERE schemaname='public'");
  const owners = new Map((ownerOut ? ownerOut.split(',') : []).map((kv) => kv.split('=')));
  for (const table of corePresent) {
    const owner = owners.get(table);
    if (owner !== 'ss_gold') issues.push(`${table} is owned by '${owner || 'unknown'}' instead of ss_gold`);
  }

  // Data sanity - mirrors inspectState() guards in server migrations so a bad
  // dump can never reach the swap and brick startup.
  if (presentSet.has('tokens')) {
    const bad = await psqlQuery(binDir, conn, conn.database,
      'SELECT count(*) FROM tokens WHERE is_paid IS NULL OR is_paid NOT IN (0, 1)');
    if (bad !== '0') issues.push(`${bad} token row(s) have is_paid outside (0,1)`);
  }
  for (const child of ['skin_tests', 'pure_exchange']) {
    if (presentSet.has(child) && presentSet.has('tokens')) {
      const orphans = await psqlQuery(binDir, conn, conn.database,
        `SELECT count(*) FROM ${child} c WHERE NOT EXISTS (SELECT 1 FROM tokens t WHERE t.token_no = c.token_no)`);
      if (orphans !== '0') issues.push(`${orphans} ${child} row(s) reference a token_no missing from tokens`);
    }
  }

  // Sequences: every nextval-backed column must have a sequence whose next
  // value cannot collide with existing data (pg_dump -Fc carries setval, but a
  // hand-made or truncated dump might not).
  const seqOut = await psqlQuery(binDir, conn, conn.database,
    `SELECT c.table_name||'|'||c.column_name||'|'||pg_get_serial_sequence('public.'||c.table_name, c.column_name)
     FROM information_schema.columns c
     WHERE c.table_schema='public' AND c.column_default LIKE 'nextval(%'`);
  for (const row of (seqOut ? seqOut.split('\n') : [])) {
    const [table, column, seqRaw] = row.split('|');
    const seq = (seqRaw || '').trim();
    if (!seq) continue;
    const seqIdent = seq.split('.').map((p) => `"${p.replace(/"/g, '""')}"`).join('.');
    const seqState = await psqlQuery(binDir, conn, conn.database,
      `SELECT is_called||'|'||last_value FROM ${seqIdent}`).catch(() => null);
    const maxOut = await psqlQuery(binDir, conn, conn.database,
      `SELECT COALESCE(max("${column.replace(/"/g, '""')}"),0) FROM "${table.replace(/"/g, '""')}"`).catch(() => null);
    if (seqState === null || maxOut === null) { issues.push(`could not verify sequence for ${table}.${column}`); continue; }
    const [isCalled, lastValue] = seqState.split('|');
    const maxId = Number(maxOut);
    const nextValue = (isCalled === 't' || isCalled === 'true') ? Number(lastValue) + 1 : Number(lastValue);
    if (!Number.isFinite(nextValue) || nextValue <= maxId) {
      issues.push(`sequence for ${table}.${column} is stale (next=${nextValue}, max existing=${maxId})`);
    }
  }

  // Counts + company identity for the user confirmation dialog.
  const counts = {};
  for (const table of ['entries', 'tokens', 'skin_tests', 'pure_exchange', 'expenses', 'cash_adjustments', 'users']) {
    if (!presentSet.has(table)) continue;
    try { counts[table] = Number(await psqlQuery(binDir, conn, conn.database, `SELECT count(*) FROM ${table}`)); } catch (_) {}
  }
  let companyName = null;
  if (presentSet.has('company_details')) {
    try { companyName = (await psqlQuery(binDir, conn, conn.database, 'SELECT name FROM company_details WHERE id = 1')) || null; } catch (_) {}
  }

  return { ok: issues.length === 0, issues, companyName, counts, corePresent };
}

// Preview an imported backup: restore it into a disposable prepared cluster,
// run the full schema/data preflight, then tear the cluster down. The directory
// name deliberately does NOT match postgres-data-restore-<digits> so a crash
// mid-preview can never be mistaken for an interrupted journaled restore.
async function previewImportBackup({ binDir, backupDir, userDataDir, name, activeConnection, portStart = 55450 }) {
  validateBackupFileName(name);
  const verification = await verifyBackupFile({ binDir, backupDir, name });
  if (!verification.importable) {
    throw new Error(`Backup is not importable (${(verification.issues || []).join(', ') || 'archive check failed'}).`);
  }
  const password = getOrLoadDbPassword(userDataDir, { dataDir: getPostgresDataDir(userDataDir, BUNDLED_PG_MAJOR) });
  const ts = Date.now();
  const preparedRoot = path.join(userDataDir, `postgres-data-import-preview-${ts}`);
  const preparedDataDir = getPostgresDataDir(preparedRoot, BUNDLED_PG_MAJOR);
  await ensureInitialized({ binDir, dataDir: preparedDataDir, password, expectedMajor: BUNDLED_PG_MAJOR });
  const port = await findFreePort(portStart);
  const preparedConn = { host: '127.0.0.1', port, user: 'ss_gold', password, database: activeConnection.database };
  await startPostgres({ binDir, dataDir: preparedDataDir, userDataDir: preparedRoot, port });
  let report = null;
  let failure = null;
  try {
    await ensureAppDatabase({
      binDir, host: '127.0.0.1', port, user: 'ss_gold', password, databaseName: activeConnection.database,
    });
    await restoreIntoBundledTarget({
      binDir, target: preparedConn, targetDatabase: activeConnection.database,
      dumpFile: resolveBackupPath(backupDir, name),
    });
    report = await verifyImportedSchema({ binDir, conn: preparedConn });
    if (!report.ok) failure = new Error(`Imported data failed verification:\n- ${report.issues.join('\n- ')}`);
  } catch (err) {
    failure = err;
  }
  try {
    await stopPostgres({ binDir, dataDir: preparedDataDir, userDataDir: preparedRoot, port, user: 'ss_gold', password });
  } catch (_) { /* best effort - dir is removed below anyway */ }
  try { fs.rmSync(preparedRoot, { recursive: true, force: true }); } catch (_) {}
  if (failure) throw failure;
  return {
    name,
    companyName: report.companyName,
    counts: report.counts,
    coreTables: report.corePresent.length,
    sizeBytes: fs.statSync(resolveBackupPath(backupDir, name)).size,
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
      importable: verification.importable === true,
      issues: verification.issues,
      ...summarizeManifest(verification.manifest),
    });
  }
  return entries;
}

// Retention is per backup class: manual backups keep the historical rule of
// 10 verified files, automatic backups keep whatever the user configured.
// Only VERIFIED files of the requested class are ever deleted - unverified,
// incomplete, imported, and safety/migration dumps are never touched.
async function pruneVerifiedBackups({ binDir, backupDir, kind, keep }) {
  if (!fs.existsSync(backupDir)) return { deleted: [], keptVerified: 0 };
  const names = fs.readdirSync(backupDir).filter((f) => f.endsWith('.dump') && classifyBackup(f) === kind);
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
    log(`Pruned old verified ${kind} backup: ${entry.name}`);
  }
  return { deleted, keptVerified: Math.min(verified.length, keep) };
}

const pruneVerifiedManualBackups = ({ binDir, backupDir, keep = KEEP_MANUAL_BACKUPS }) =>
  pruneVerifiedBackups({ binDir, backupDir, kind: 'manual', keep });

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

// Scheduled automatic backup: identical verified pipeline as the manual
// path, but files are classed 'auto' (auto-backup-*.dump) and pruned against
// the user-configured retention instead of the fixed manual keep-count.
// The shared withOperation('backup') guard means an automatic run can never
// overlap a manual backup or a restore.
async function createAutoBackup({ binDir, connection, backupDir, appVersion, keepAuto }) {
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
      filePrefix: AUTO_PREFIX.replace(/-$/, ''),
      kind: 'auto',
    });
    const prune = await pruneVerifiedBackups({ binDir, backupDir, kind: 'auto', keep: keepAuto });
    log(`Automatic backup created: ${path.basename(result.dumpFile)} (pruned ${prune.deleted.length} old verified)`);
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
  portStart = 55450, onProgress, appVersion,
}) {
  validateBackupFileName(name);
  const progress = (phase) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ phase }); } catch (_) {}
    }
  };
  return withOperation('restore', async () => {
    const verification = await verifyBackupFile({ binDir, backupDir, name });
    // Foreign pgAdmin imports have no manifest: they are accepted only when
    // the archive itself is readable and contains the SS Gold core tables.
    // Everything downstream (prepared cluster, schema preflight, journaled
    // swap, rollback) is identical to a normal verified restore.
    const isImport = !verification.manifest;
    if (isImport ? !verification.importable : !verification.ok) {
      const why = isImport
        ? `not a readable SS Gold archive (${(verification.issues || []).join(', ') || 'archive check failed'})`
        : `verification failed (${verification.issues.join(', ')})`;
      throw new Error(`Backup ${why}. Restore refused; active database unchanged.`);
    }
    const manifest = verification.manifest || null;
    if (manifest && manifest.source.database !== activeConnection.database) {
      throw new Error(
        `Backup database identity mismatch: backup is from database '${manifest.source.database}', active database is '${activeConnection.database}'. Restore refused.`
      );
    }
    let importReport = null;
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
      if (manifest) {
        const present = await listPresentTables(binDir, preparedConn);
        const restoredSnap = await captureLegacySnapshot(binDir, { ...preparedConn, __presentTables: present });
        const mismatches = compareSnapshots(manifest.snapshot, restoredSnap);
        if (mismatches.length > 0) {
          throw new Error(
            `Post-restore verification FAILED:\n- ${mismatches.join('\n- ')}\n` +
            'Active database unchanged; prepared cluster preserved for inspection.'
          );
        }
      } else {
        // Import path: deep schema/data/sequence/ownership preflight instead
        // of manifest snapshot comparison (no source snapshot exists).
        importReport = await verifyImportedSchema({ binDir, conn: preparedConn });
        if (!importReport.ok) {
          throw new Error(
            `Imported data failed schema/data verification:\n- ${importReport.issues.join('\n- ')}\n` +
            'Active database unchanged; prepared cluster preserved for inspection.'
          );
        }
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

    // Imports only: while the active cluster is still running, take a verified
    // SS Gold backup of the CURRENT data before any swap. If anything goes
    // wrong afterwards the customer has both the preserved directory and a
    // restorable backup.
    if (isImport) {
      progress('safety-backup');
      const activePresent = await listPresentTables(binDir, activeConnection);
      const activeSnap = await captureLegacySnapshot(binDir, { ...activeConnection, __presentTables: activePresent });
      let activeVersion = null;
      try { activeVersion = await psqlQuery(binDir, activeConnection, activeConnection.database, 'SHOW server_version'); } catch (_) {}
      const safety = await backupLegacyDatabase({
        binDir,
        source: { ...activeConnection, serverVersion: activeVersion },
        backupDir,
        appVersion: appVersion || null,
        snapshot: activeSnap,
        filePrefix: 'pre-import-safety',
        kind: 'pre-import-safety',
      });
      if (importReport) importReport.safetyBackup = path.basename(safety.dumpFile);
      log(`Pre-import safety backup verified: ${path.basename(safety.dumpFile)}`);
    }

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
    return {
      status: 'restored',
      backupFile: name,
      preservedDir: preservedExists ? preservedDir : null,
      ...(isImport && importReport ? { import: importReport } : {}),
    };
  });
}

module.exports = {
  MANUAL_PREFIX,
  AUTO_PREFIX,
  IMPORTED_PREFIX,
  KEEP_MANUAL_BACKUPS,
  MAX_IMPORT_BYTES,
  validateBackupFileName,
  classifyBackup,
  verifyBackupFile,
  importBackupFile,
  verifyImportedSchema,
  previewImportBackup,
  listBackups,
  createManualBackup,
  pruneVerifiedManualBackups,
  pruneVerifiedBackups,
  createAutoBackup,
  getActiveOperation,
  restoreBackup,
};
