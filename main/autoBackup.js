const fs = require('fs');
const path = require('path');
const log = require('electron-log');
const backupRestore = require('./backupRestore');

// Automatic database backup scheduler (main process).
//
// Design:
//  - Configuration + last-run status live in <userData>/auto-backup.json.
//    Defaults are DISABLED so existing installations never start backing up
//    until an administrator explicitly turns the feature on.
//  - The scheduler is a single setTimeout chain (no intervals), rescheduled
//    after every attempt. It only fires createAutoBackup, which shares the
//    backupRestore withOperation('backup') guard - an automatic run can
//    never overlap a manual backup, restore, or migration.
//  - Every run goes through the same verified pg_dump + manifest + SHA-256
//    pipeline as manual backups; retention pruning only ever deletes
//    VERIFIED 'auto' class files, never manual/imported/safety dumps.
//  - If the bundled database is not active when a run comes due (dev mode,
//    early startup), the attempt is recorded as 'skipped' and the next
//    scheduled slot is used - no unsafe fallback.
//  - Electron-free like license.js: callers pass userDataDir and dependency
//    getters, so the module is loadable in plain-node tests.

const CONFIG_FILENAME = 'auto-backup.json';
const DEFAULT_SETTINGS = {
  enabled: false,
  frequency: 'daily', // 'daily' | 'weekly'
  dayOfWeek: 1, // 0=Sunday .. 6=Saturday (used when frequency='weekly')
  time: '08:00', // local HH:mm
  retention: 10,
};
const MIN_RETENTION = 1;
const MAX_RETENTION = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
// Delay before the first catch-up attempt after app start, so the bundled
// database and backend have time to come up.
const STARTUP_RUN_DELAY_MS = 90 * 1000;

const FREQUENCIES = new Set(['daily', 'weekly']);
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const configPathFor = (userDataDir) => path.join(path.resolve(userDataDir), CONFIG_FILENAME);

function defaultState() {
  return {
    settings: { ...DEFAULT_SETTINGS },
    status: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastFile: null,
      lastResult: null, // 'success' | 'error' | 'skipped' | 'busy'
    },
  };
}

function loadState(userDataDir) {
  const base = defaultState();
  try {
    const raw = fs.readFileSync(configPathFor(userDataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      base.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
      base.status = { ...base.status, ...(parsed.status || {}) };
    }
  } catch (_) {
    // Missing/corrupt file -> safe defaults (disabled).
  }
  return base;
}

function saveState(userDataDir, state) {
  const file = configPathFor(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// Validates + normalizes user-supplied settings. Returns { ok, settings, error }.
function sanitizeSettings(input) {
  const out = { ...DEFAULT_SETTINGS };
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Invalid settings payload.' };
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false.' };
    out.enabled = input.enabled;
  }
  if (input.frequency !== undefined) {
    if (!FREQUENCIES.has(input.frequency)) return { ok: false, error: 'frequency must be "daily" or "weekly".' };
    out.frequency = input.frequency;
  }
  if (input.dayOfWeek !== undefined) {
    const d = Number(input.dayOfWeek);
    if (!Number.isInteger(d) || d < 0 || d > 6) return { ok: false, error: 'dayOfWeek must be 0 (Sunday) through 6 (Saturday).' };
    out.dayOfWeek = d;
  }
  if (input.time !== undefined) {
    if (typeof input.time !== 'string' || !TIME_PATTERN.test(input.time)) {
      return { ok: false, error: 'time must be HH:mm (24-hour).' };
    }
    out.time = input.time;
  }
  if (input.retention !== undefined) {
    const r = Number(input.retention);
    if (!Number.isInteger(r) || r < MIN_RETENTION || r > MAX_RETENTION) {
      return { ok: false, error: `retention must be a whole number between ${MIN_RETENTION} and ${MAX_RETENTION}.` };
    }
    out.retention = r;
  }
  return { ok: true, settings: out };
}

function parseTime(time) {
  const [h, m] = String(time).split(':').map(Number);
  return { h, m };
}

// Next run time at/after `from`, in local time. Daily -> next occurrence of
// HH:mm; weekly -> next occurrence on the configured weekday at HH:mm.
// Returns a Date or null when the schedule is disabled/invalid.
function computeNextRunAt(settings, from = new Date()) {
  if (!settings || settings.enabled !== true) return null;
  const { h, m } = parseTime(settings.time || DEFAULT_SETTINGS.time);
  const base = new Date(from.getTime());
  base.setHours(h, m, 0, 0);
  if (settings.frequency === 'weekly') {
    const target = Number.isInteger(settings.dayOfWeek) ? settings.dayOfWeek : DEFAULT_SETTINGS.dayOfWeek;
    let delta = (target - base.getDay() + 7) % 7;
    if (delta === 0 && base.getTime() <= from.getTime()) delta = 7;
    base.setDate(base.getDate() + delta);
  } else if (base.getTime() <= from.getTime()) {
    base.setDate(base.getDate() + 1);
  }
  return base;
}

// Nominal interval used for the "overdue" warning in the UI.
function intervalMs(settings) {
  return settings && settings.frequency === 'weekly' ? WEEK_MS : DAY_MS;
}

// ---- Scheduler runtime (single setTimeout chain) --------------------------

let deps = null; // { userDataDir, getConnection, getBinDir, appVersion, backupDir }
let timer = null;
let running = false;
let state = null;

function getState() {
  if (!state) state = loadState(deps.userDataDir);
  return state;
}

function persist() {
  try {
    saveState(deps.userDataDir, getState());
  } catch (err) {
    log.warn('auto-backup: failed to persist state:', err.message);
  }
}

function clearTimer() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function reschedule() {
  clearTimer();
  const s = getState().settings;
  if (!s.enabled) return;
  const next = computeNextRunAt(s);
  if (!next) return;
  const delay = Math.max(1000, next.getTime() - Date.now());
  timer = setTimeout(() => { void runScheduled(); }, delay);
  if (timer.unref) timer.unref();
}

async function runBackupNow(reason) {
  if (running) {
    getState().status.lastResult = 'busy';
    return { ran: false, reason: 'busy' };
  }
  running = true;
  const st = getState();
  st.status.lastAttemptAt = new Date().toISOString();
  st.status.lastResult = null;
  try {
    const connection = deps.getConnection ? deps.getConnection() : null;
    if (!connection) {
      st.status.lastResult = 'skipped';
      st.status.lastError = 'Bundled database is not active.';
      log.info(`auto-backup: run skipped (${reason}): bundled database not active`);
      return { ran: false, reason: 'no-database' };
    }
    const result = await backupRestore.createAutoBackup({
      binDir: deps.getBinDir(),
      connection,
      backupDir: deps.backupDir(),
      appVersion: deps.appVersion || null,
      keepAuto: st.settings.retention,
    });
    st.status.lastResult = 'success';
    st.status.lastSuccessAt = new Date().toISOString();
    st.status.lastFile = result.file;
    st.status.lastError = null;
    log.info(`auto-backup: success (${reason}): ${result.file}`);
    return { ran: true, ...result };
  } catch (err) {
    st.status.lastResult = 'error';
    st.status.lastError = err.message || String(err);
    log.warn(`auto-backup: failed (${reason}): ${st.status.lastError}`);
    return { ran: false, reason: 'error', error: st.status.lastError };
  } finally {
    running = false;
    persist();
    reschedule();
  }
}

async function runScheduled() {
  await runBackupNow('scheduled');
}

// Public API ---------------------------------------------------------------

function init(nextDeps) {
  deps = {
    userDataDir: nextDeps.userDataDir,
    getConnection: nextDeps.getConnection,
    getBinDir: nextDeps.getBinDir,
    appVersion: nextDeps.appVersion || null,
    backupDir: nextDeps.backupDir,
  };
  state = loadState(deps.userDataDir);
  return getStatus();
}

function getStatus() {
  if (!deps) return { initialized: false };
  const st = getState();
  const next = computeNextRunAt(st.settings);
  return {
    initialized: true,
    settings: { ...st.settings },
    status: { ...st.status },
    nextRunAt: next ? next.toISOString() : null,
    running,
    backupDir: deps.backupDir(),
    bundledActive: Boolean(deps.getConnection && deps.getConnection()),
  };
}

function setSettings(input) {
  const { ok, settings, error } = sanitizeSettings(input);
  if (!ok) return { ok: false, error };
  const st = getState();
  st.settings = settings;
  persist();
  reschedule();
  return { ok: true, ...getStatus() };
}

async function runNow() {
  if (!deps) return { ok: false, error: 'Auto backup is not initialized.' };
  const result = await runBackupNow('manual');
  return { ok: true, ...result };
}

// Called once after the bundled database may be ready. Schedules the timer
// chain; if the configured interval already elapsed while the app was closed
// (or has never run), performs one catch-up run shortly after startup.
function start() {
  if (!deps) return;
  reschedule();
  const st = getState();
  if (!st.settings.enabled) return;
  const lastRun = st.status.lastAttemptAt ? Date.parse(st.status.lastAttemptAt) : 0;
  const overdue = !lastRun || Date.now() - lastRun > intervalMs(st.settings);
  if (overdue) {
    clearTimer(); // replace the normal next-slot timer with the catch-up run
    timer = setTimeout(() => { void runBackupNow('startup-catchup'); }, STARTUP_RUN_DELAY_MS);
    if (timer.unref) timer.unref();
    log.info('auto-backup: overdue or never run - scheduling startup catch-up');
  }
}

function stop() {
  clearTimer();
}

module.exports = {
  CONFIG_FILENAME,
  DEFAULT_SETTINGS,
  MIN_RETENTION,
  MAX_RETENTION,
  STARTUP_RUN_DELAY_MS,
  sanitizeSettings,
  computeNextRunAt,
  intervalMs,
  loadState,
  configPathFor,
  init,
  getStatus,
  setSettings,
  runNow,
  start,
  stop,
};
