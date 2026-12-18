const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Client } = require('pg');
const { pool, config } = require('../config/database');

const MIGRATIONS = [
  require('./migrations/0001-baseline'),
  require('./migrations/0002-indexes'),
  require('./migrations/0003-triggers'),
  require('./migrations/0004-token-counter'),
  require('./migrations/0005-company-whatsapp'),
];

const CORE_TABLES = [
  'users',
  'tokens',
  'skin_tests',
  'pure_exchange',
  'entries',
  'expense_master',
  'expenses',
  'cash_adjustments',
  'company_details',
];

const REQUIRED_COLUMNS = {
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

const ADVISORY_LOCK_KEY = 727001;
const PROCESS_TIMEOUT_MS = 300000;

const runProcess = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: PROCESS_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${file} failed: ${err.message}\n${stderr || ''}`.trim();
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });

// Development safety: never migrate the production database from a dev run
// unless explicitly opted in. Packaged production runs NODE_ENV=production
// and is unaffected.
function assertDevGuard() {
  if (
    process.env.NODE_ENV === 'development' &&
    config.database === 'gold_testing' &&
    process.env.SSG_ALLOW_PROD_MIGRATION !== '1'
  ) {
    throw new Error(
      'Refusing to run migrations: NODE_ENV=development with DB_NAME=gold_testing. ' +
      'Use a disposable test database (e.g. ss_gold_test_*) for development testing, ' +
      'or set SSG_ALLOW_PROD_MIGRATION=1 if this is truly intended.'
    );
  }
}

async function inspectState(client) {
  const tablesRes = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  );
  const present = new Set(tablesRes.rows.map((r) => r.table_name));
  const corePresent = CORE_TABLES.filter((t) => present.has(t));
  const isFresh = corePresent.length === 0;

  let appliedVersions = [];
  if (present.has('schema_migrations')) {
    const applied = await client.query('SELECT version FROM schema_migrations ORDER BY version');
    appliedVersions = applied.rows.map((r) => r.version);
  }

  if (!isFresh) {
    const colsRes = await client.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [corePresent]
    );
    const colsByTable = {};
    for (const row of colsRes.rows) {
      (colsByTable[row.table_name] = colsByTable[row.table_name] || []).push(row);
    }
    const problems = [];
    for (const table of corePresent) {
      const have = new Set((colsByTable[table] || []).map((c) => c.column_name));
      for (const required of REQUIRED_COLUMNS[table]) {
        if (!have.has(required)) problems.push(`${table} is missing expected column ${required}`);
      }
    }
    const weightCol = (colsByTable.tokens || []).find((c) => c.column_name === 'weight');
    if (weightCol && weightCol.data_type !== 'numeric') {
      problems.push(`tokens.weight has unexpected type ${weightCol.data_type} (expected numeric)`);
    }
    if (problems.length > 0) {
      throw new Error(`Unexpected existing schema detected - refusing to migrate:\n- ${problems.join('\n- ')}`);
    }

    if (present.has('tokens')) {
      const strayPaid = await client.query(
        'SELECT count(*)::int AS n FROM tokens WHERE is_paid IS NULL OR is_paid NOT IN (0, 1)'
      );
      if (strayPaid.rows[0].n > 0) {
        throw new Error(
          `Unexpected data detected - refusing to migrate: ${strayPaid.rows[0].n} tokens row(s) have is_paid outside (0,1). ` +
          'Fix the data manually first; migrations never silently rewrite customer values.'
        );
      }
    }
    for (const child of ['skin_tests', 'pure_exchange']) {
      if (present.has(child) && present.has('tokens')) {
        const orphans = await client.query(
          `SELECT count(*)::int AS n FROM ${child} c WHERE NOT EXISTS (SELECT 1 FROM tokens t WHERE t.token_no = c.token_no)`
        );
        if (orphans.rows[0].n > 0) {
          throw new Error(
            `Unexpected data detected - refusing to migrate: ${orphans.rows[0].n} ${child} row(s) reference a token_no that does not exist in tokens.`
          );
        }
      }
    }
  }

  return { isFresh, corePresent, appliedVersions, present };
}

async function captureSnapshot(queryable, presentTables) {
  const snapshot = {};
  const present = new Set(presentTables);
  const adminUser = process.env.DEFAULT_ADMIN_USERNAME || 'ADMIN';
  for (const table of presentTables) {
    if (table === 'users') {
      const r = await queryable.query('SELECT count(*)::text AS n FROM users WHERE username <> $1', [adminUser]);
      snapshot['count:users_excl_admin'] = r.rows[0].n;
    } else {
      const r = await queryable.query(`SELECT count(*)::text AS n FROM ${table}`);
      snapshot[`count:${table}`] = r.rows[0].n;
    }
  }
  if (present.has('tokens')) {
    const r = await queryable.query("SELECT COALESCE(SUM(amount),0)::text AS total FROM tokens WHERE is_paid = 1");
    snapshot['sum:tokens_paid_amount'] = r.rows[0].total;
  }
  if (present.has('expenses')) {
    const r = await queryable.query('SELECT COALESCE(SUM(amount),0)::text AS total FROM expenses');
    snapshot['sum:expenses_amount'] = r.rows[0].total;
  }
  if (present.has('cash_adjustments')) {
    const r = await queryable.query(
      `SELECT (COALESCE(SUM(amount) FILTER (WHERE adjustment_type='addition'),0)
              - COALESCE(SUM(amount) FILTER (WHERE adjustment_type='deduction'),0))::text AS total
       FROM cash_adjustments`
    );
    snapshot['sum:cash_adjustments_net'] = r.rows[0].total;
  }
  return snapshot;
}

function compareSnapshots(before, after) {
  const mismatches = [];
  for (const [key, value] of Object.entries(before)) {
    if (after[key] !== value) mismatches.push(`${key}: before=${value} after=${after[key]}`);
  }
  return mismatches;
}

function getBackupDir() {
  return (
    process.env.SSG_BACKUP_DIR ||
    path.join(__dirname, '..', '..', 'db-backups')
  );
}

async function findPgTool(toolName) {
  const exe = process.platform === 'win32' ? `${toolName}.exe` : toolName;
  const candidates = [];

  const envPath = toolName === 'pg_dump' ? process.env.PG_DUMP_PATH : process.env.PG_RESTORE_PATH;
  if (envPath) {
    // Explicit configuration is authoritative: a bogus override must fail
    // loudly here, never silently fall back to a different binary.
    if (!fs.existsSync(envPath)) {
      throw new Error(`${toolName} not found at configured ${toolName === 'pg_dump' ? 'PG_DUMP_PATH' : 'PG_RESTORE_PATH'}: ${envPath} - backup aborted`);
    }
    return envPath;
  }

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'postgres', 'bin', exe));
  }

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const pgRoot = path.join(programFiles, 'PostgreSQL');
  try {
    const versions = fs.readdirSync(pgRoot).sort().reverse();
    for (const v of versions) candidates.push(path.join(pgRoot, v, 'bin', exe));
  } catch (_) {
    // No PostgreSQL install dir - fall through to PATH probe.
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Last resort: bare name on PATH (spawn will fail cleanly if absent).
  try {
    await runProcess(toolName, ['--version'], process.env);
    return toolName;
  } catch (_) {
    throw new Error(
      `Cannot locate ${toolName}. Searched: ${candidates.join(', ') || '(no candidates)'} and PATH. ` +
      `Set ${toolName === 'pg_dump' ? 'PG_DUMP_PATH' : 'PG_RESTORE_PATH'} to fix. Backup is mandatory before migrating an existing database.`
    );
  }
}

function siblingTool(pgDump, toolName) {
  if (path.isAbsolute(pgDump)) {
    const exe = process.platform === 'win32' ? `${toolName}.exe` : toolName;
    const sibling = path.join(path.dirname(pgDump), exe);
    if (fs.existsSync(sibling)) return sibling;
  }
  return null;
}

async function backupAndValidate(snapshot, presentTables, fromVersion, toVersion) {
  const pgDump = await findPgTool('pg_dump');
  const pgRestore = siblingTool(pgDump, 'pg_restore') || (await findPgTool('pg_restore'));
  const credEnv = { ...process.env, PGPASSWORD: String(config.password ?? '') };
  const baseArgs = ['-h', String(config.host), '-p', String(config.port), '-U', String(config.user)];

  const backupDir = getBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(backupDir, `pre-migration-${stamp}-v${fromVersion}-to-v${toVersion}.dump`);

  await runProcess(pgDump, [...baseArgs, '-d', config.database, '-Fc', '-f', file], credEnv);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`pg_dump produced no usable backup file at ${file} - migration aborted`);
  }
  const listing = await runProcess(pgRestore, ['--list', file], credEnv);
  if (!listing.stdout || listing.stdout.trim().length === 0) {
    throw new Error(`pg_restore --list could not parse backup ${file} - migration aborted`);
  }

  const scratchName = `ss_gold_restorecheck_${Date.now()}`;
  if (!/^ss_gold_restorecheck_\d+$/.test(scratchName)) {
    throw new Error('Internal error generating scratch database name - migration aborted');
  }

  const maint = new Client({ ...config, database: 'postgres' });
  await maint.connect();
  try {
    await maint.query(`CREATE DATABASE ${scratchName}`);
  } finally {
    await maint.end();
  }

  let scratchClient = null;
  try {
    await runProcess(
      pgRestore,
      [...baseArgs, '-d', scratchName, '--no-owner', '--no-privileges', file],
      credEnv
    );
    scratchClient = new Client({ ...config, database: scratchName });
    await scratchClient.connect();
    const scratchSnapshot = await captureSnapshot(scratchClient, presentTables);
    const mismatches = compareSnapshots(snapshot, scratchSnapshot);
    if (mismatches.length > 0) {
      throw new Error(
        `Restore validation failed (data in backup does not match live database):\n- ${mismatches.join('\n- ')}`
      );
    }
  } finally {
    if (scratchClient) await scratchClient.end().catch(() => {});
    const cleanup = new Client({ ...config, database: 'postgres' });
    try {
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${scratchName}`);
    } catch (err) {
      console.warn(`[Migrations] WARNING: could not drop scratch database ${scratchName}: ${err.message}`);
    } finally {
      await cleanup.end().catch(() => {});
    }
  }

  console.log(`[Migrations] Verified pre-migration backup: ${file}`);
  return file;
}

// options.migrations exists ONLY as a test seam (deliberate-failure tests
// pass a synthetic failing migration). Production startup uses MIGRATIONS.
async function runMigrations(options = {}) {
  const migrations = [...(options.migrations || MIGRATIONS)].sort((a, b) => a.version - b.version);
  assertDevGuard();

  const client = await pool.connect();
  let lockHeld = false;
  try {
    const state = await inspectState(client);
    const applied = new Set(state.appliedVersions);
    const pending = migrations.filter((m) => !applied.has(m.version));
    console.log(
      `[Migrations] database=${config.database} fresh=${state.isFresh} ` +
      `applied=[${[...applied].join(',')}] pending=[${pending.map((m) => m.version).join(',')}]`
    );
    if (pending.length === 0) {
      console.log('[Migrations] Schema is up to date - no migrations pending');
      return { applied: [], fresh: state.isFresh };
    }

    let snapshot = null;
    if (!state.isFresh) {
      snapshot = await captureSnapshot(client, state.corePresent);
      const fromVersion = applied.size > 0 ? Math.max(...applied) : 'none';
      await backupAndValidate(snapshot, state.corePresent, fromVersion, pending[pending.length - 1].version);
    }

    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         name TEXT NOT NULL,
         applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
       )`
    );
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    lockHeld = true;

    const appliedNow = [];
    for (const migration of pending) {
      try {
        await client.query('BEGIN');
        await migration.up(client);
        await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
          migration.version,
          migration.name,
        ]);
        await client.query('COMMIT');
        appliedNow.push(migration.version);
        console.log(`[Migrations] Applied v${migration.version} (${migration.name})`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(
          `Migration v${migration.version} (${migration.name}) failed and was rolled back; startup aborted. Cause: ${err.message}`
        );
      }
    }

    if (snapshot) {
      const after = await captureSnapshot(client, state.corePresent);
      const mismatches = compareSnapshots(snapshot, after);
      if (mismatches.length > 0) {
        throw new Error(
          'Post-migration data verification FAILED - business data changed unexpectedly:\n' +
          `- ${mismatches.join('\n- ')}\n` +
          'Restore the pre-migration backup from the db-backups folder before restarting.'
        );
      }
      console.log('[Migrations] Post-migration data verification passed (row counts and totals unchanged)');
    }

    return { applied: appliedNow, fresh: state.isFresh };
  } finally {
    if (lockHeld) {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {});
    }
    client.release();
  }
}

module.exports = { runMigrations, MIGRATIONS, captureSnapshot, compareSnapshots };
