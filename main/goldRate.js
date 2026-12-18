const fs = require('fs');
const path = require('path');
const log = require('electron-log');

// Live Chennai gold-rate feed (main process).
//
// Source: https://www.livechennai.com - the only permitted provider.
//   - gold_silverrate.asp          -> 24K & 22K per-gram + "Last Update Time"
//   - 18k_goldrate_chennai.asp     -> 18K per-gram (NEVER derived from 22K/24K)
//
// Design:
//  - All network I/O lives here in the main process; the renderer only talks
//    IPC. fetchImpl is injected (Electron net.fetch in production, stub in
//    tests) so the module stays plain-node loadable.
//  - Rates are cached as ONE atomic snapshot in <userData>/gold-rate-cache.json.
//    A refresh only replaces the cache when ALL THREE karats validate against
//    TODAY's date (Asia/Kolkata) - a missing/unpublished/invalid value never
//    overwrites the last good rates.
//  - Schedule: 10:00 and 17:00 IST every day (IST is a fixed UTC+5:30 offset,
//    no DST). A single setTimeout chain; startup catch-up runs once if today
//    has no validated rate yet. Manual refresh shares the same in-flight
//    promise - overlapping requests are impossible.
//  - "Morning"/"Evening" is derived from the source's own Last Update Time
//    (before 14:00 IST = morning publication, otherwise evening). The site
//    does not label sessions explicitly.

const MAIN_PAGE_URL = 'https://www.livechennai.com/gold_silverrate.asp';
const PAGE_18K_URL = 'https://www.livechennai.com/18k_goldrate_chennai.asp';
const CACHE_FILENAME = 'gold-rate-cache.json';
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000; // Asia/Kolkata = UTC+5:30, no DST
const SCHEDULE_MINUTES = [10 * 60, 17 * 60]; // 10:00 AM and 5:00 PM IST
const FETCH_TIMEOUT_MS = 20000;
const MAX_BODY_BYTES = 512 * 1024;
const MORNING_CUTOFF_HOUR = 14; // IST hour separating morning/evening publications
const MIN_RATE = 500;
const MAX_RATE = 200000;
const STARTUP_CATCHUP_DELAY_MS = 20 * 1000;

const MONTHS = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8,
  oct: 9, nov: 10, dec: 11,
};

const pad2 = (n) => String(n).padStart(2, '0');
const toISODate = (y, m, d) => `${y}-${pad2(m + 1)}-${pad2(d)}`;

// "Now" shifted into IST wall-clock; UTC getters then yield IST fields.
function istNow() {
  return new Date(Date.now() + IST_OFFSET_MS);
}
function istTodayISO() {
  const t = istNow();
  return toISODate(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
}
// IST wall time -> absolute epoch ms.
function istToEpoch(y, m, d, hh, mm, ss = 0) {
  return Date.UTC(y, m, d, hh, mm, ss) - IST_OFFSET_MS;
}

function parseDateDMY(raw) {
  // Accepts "18/Dec/2026" and "18/December/2026" -> {y,m,d} or null
  const m = /^(\d{1,2})[\/\-.]([A-Za-z]+)[\/\-.](\d{4})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (month === undefined) return null;
  const d = Number(m[1]);
  const y = Number(m[3]);
  if (!Number.isInteger(d) || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return { y, m: month, d };
}

function parseDateNumericDMY(raw) {
  // "18/12/2026" -> {y,m,d}
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return { y, m: mo - 1, d };
}

function parseClock(raw) {
  // "9:38:18 AM" / "09:38 AM" -> {hh,mm,ss} 24h or null
  const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?/i.exec(String(raw || ''));
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] ? Number(m[3]) : 0;
  const mer = (m[4] || '').toUpperCase();
  if (mer === 'PM' && hh < 12) hh += 12;
  if (mer === 'AM' && hh === 12) hh = 0;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return { hh, mm, ss };
}

function stripTags(fragment) {
  return String(fragment || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ');
}

function parseAmount(raw) {
  const cleaned = String(raw || '').replace(/[^\d.]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---- Parsers (pure - fixture-testable) -------------------------------------

// Main page: table.gold-rates first body row =
//   date-col | 24K 1gm | 24K 8gm | 22K 1gm | 22K 8gm
// plus "Last Update Time: DD/MM/YYYY h:mm:ss AM".
function parseMainPage(html) {
  const text = String(html || '');
  if (!text.includes('gold-rates') && !/Last Update Time/i.test(text)) {
    throw new Error('Unexpected page content - gold rate table not found.');
  }

  const upd = /Last Update Time:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}:\d{2}:\d{2}\s*[AP]M)/i.exec(text);
  if (!upd) throw new Error('Last Update Time not found on gold rate page.');
  const updDate = parseDateNumericDMY(upd[1]);
  const updClock = parseClock(upd[2]);
  if (!updDate || !updClock) throw new Error('Could not parse Last Update Time.');
  const updateAt = new Date(istToEpoch(updDate.y, updDate.m, updDate.d, updClock.hh, updClock.mm, updClock.ss)).toISOString();

  // First data row of the gold-rates table.
  const tableMatch = /<table[^>]*class="[^"]*gold-rates[^"]*"[\s\S]*?<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(text);
  if (!tableMatch) throw new Error('Gold rate table body not found.');
  const firstRow = /<tr[^>]*>([\s\S]*?)<\/tr>/i.exec(tableMatch[1]);
  if (!firstRow) throw new Error('No rate rows found.');

  const rowHtml = firstRow[1];
  const dateCell = /date-col[^>]*>([\s\S]*?)<\/td>/i.exec(rowHtml);
  const rateDate = dateCell ? parseDateDMY(stripTags(dateCell[1])) : null;
  if (!rateDate) throw new Error('Rate row date not found or unparseable.');

  // All "<i class=fa fa-inr></i> amount" cells in order: [24K-1g, 24K-8g, 22K-1g, 22K-8g]
  const amounts = [...rowHtml.matchAll(/fa-inr[^<]*<\/i>\s*([\d,]+(?:\.\d+)?)/gi)]
    .map((m) => parseAmount(m[1]));
  if (amounts.length < 4 || amounts.slice(0, 4).some((a) => a === null)) {
    throw new Error(`Expected 4 rate columns, got ${amounts.length} parseable.`);
  }
  const rate24k = amounts[0];
  const rate22k = amounts[2];

  return {
    rate24k,
    rate22k,
    rateDate: toISODate(rateDate.y, rateDate.m, rateDate.d),
    sourceUpdateAt: updateAt,
    updateHourIST: updClock.hh,
  };
}

// 18K page: "LAST UPDATE TIME:h:mm:ss AM" (time only) + first table row
// "18/December/2026 | 9560.00 | 76480.00 | 95600.00" (1g, 8g, 10g).
function parse18kPage(html) {
  const text = String(html || '');
  const upd = /LAST UPDATE TIME\s*:\s*(\d{1,2}:\d{2}:\d{2}\s*[AP]M)/i.exec(text);
  if (!upd) throw new Error('18K page Last Update Time not found.');
  const updClock = parseClock(upd[1]);
  if (!updClock) throw new Error('Could not parse 18K update time.');

  // First row carrying a full-month date followed by the 1-gram amount.
  const row = /(\d{1,2})\/(January|February|March|April|May|June|July|August|September|October|November|December)\/(\d{4})<\/font><\/td>\s*<td[^>]*>\s*<font[^>]*>(?:&nbsp;|\s)*([\d,]+(?:\.\d+)?)/i.exec(text);
  if (!row) throw new Error('18K rate row not found.');
  const month = MONTHS[row[2].toLowerCase()];
  const d = Number(row[1]);
  const y = Number(row[3]);
  if (month === undefined || d < 1 || d > 31 || y < 2000 || y > 2100) {
    throw new Error('18K rate row date invalid.');
  }
  const rate18k = parseAmount(row[4]);
  if (rate18k === null) throw new Error('18K rate value invalid.');

  const rateDate = toISODate(y, month, d);
  const updateAt = new Date(istToEpoch(y, month, d, updClock.hh, updClock.mm, updClock.ss)).toISOString();
  return { rate18k, rateDate, sourceUpdateAt: updateAt, updateHourIST: updClock.hh };
}

function validateSnapshot({ rate24k, rate22k, rate18k, rateDate, sourceUpdateAt }) {
  const today = istTodayISO();
  if (rateDate !== today) {
    throw new Error(`Rate date ${rateDate} is not today (${today}) - site has not published today's rate yet.`);
  }
  for (const [name, v] of [['24K', rate24k], ['22K', rate22k], ['18K', rate18k]]) {
    if (!Number.isFinite(v) || v < MIN_RATE || v > MAX_RATE) {
      throw new Error(`${name} rate ${v} outside plausible range.`);
    }
  }
  // Karat ordering is physically required; catches column-mixup parsing bugs.
  if (!(rate18k < rate22k && rate22k < rate24k)) {
    throw new Error(`Rate ordering implausible (18K=${rate18k}, 22K=${rate22k}, 24K=${rate24k}).`);
  }
  if (!sourceUpdateAt || Number.isNaN(Date.parse(sourceUpdateAt))) {
    throw new Error('Source update timestamp missing.');
  }
}

// ---- Scheduler runtime ------------------------------------------------------

let deps = null;
let state = null; // { cache, status }
let timer = null;
let inFlight = null;
let started = false;

const cachePathFor = (dir) => path.join(path.resolve(dir), CACHE_FILENAME);

function defaultState() {
  return {
    cache: null, // { rate24k, rate22k, rate18k, rateDate, session, sourceUpdateAt, fetchedAt, lastSuccessAt }
    status: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastResult: null, // 'success' | 'error' | 'unpublished' | 'offline'
    },
  };
}

function loadState(dir) {
  const base = defaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePathFor(dir), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (parsed.cache && typeof parsed.cache === 'object') base.cache = parsed.cache;
      if (parsed.status && typeof parsed.status === 'object') {
        base.status = { ...base.status, ...parsed.status };
      }
    }
  } catch (_) {
    // Missing/corrupt cache -> empty state; next successful refresh rebuilds it.
  }
  return base;
}

function saveState() {
  try {
    const tmp = `${cachePathFor(deps.userDataDir)}.tmp-${process.pid}`;
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, cachePathFor(deps.userDataDir));
  } catch (err) {
    log.warn('gold-rate: failed to persist cache:', err.message);
  }
}

async function fetchText(url) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await deps.fetchImpl(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res ? res.status : 'error'} fetching ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BODY_BYTES) throw new Error('Response too large.');
    return buf.toString('utf8');
  } finally {
    clearTimeout(t);
  }
}

// The actual refresh. Deduped through `inFlight` - scheduler, startup
// catch-up and manual refresh can never overlap.
async function performRefresh(reason) {
  const st = state;
  st.status.lastAttemptAt = new Date().toISOString();
  st.status.lastResult = null;
  try {
    const [mainHtml, html18k] = await Promise.all([
      fetchText(MAIN_PAGE_URL),
      fetchText(PAGE_18K_URL),
    ]);
    const main = parseMainPage(mainHtml);
    const k18 = parse18kPage(html18k);

    // Cross-page consistency: both must describe the same rate date.
    if (main.rateDate !== k18.rateDate) {
      throw new Error(`Rate date mismatch between pages (${main.rateDate} vs ${k18.rateDate}).`);
    }

    const snapshot = {
      rate24k: main.rate24k,
      rate22k: main.rate22k,
      rate18k: k18.rate18k,
      rateDate: main.rateDate,
      session: main.updateHourIST < MORNING_CUTOFF_HOUR ? 'morning' : 'evening',
      sourceUpdateAt: main.sourceUpdateAt < k18.sourceUpdateAt ? main.sourceUpdateAt : k18.sourceUpdateAt,
      fetchedAt: new Date().toISOString(),
    };
    validateSnapshot(snapshot);

    const now = new Date().toISOString();
    st.cache = { ...snapshot, lastSuccessAt: now };
    st.status.lastResult = 'success';
    st.status.lastSuccessAt = now;
    st.status.lastError = null;
    saveState();
    log.info(`gold-rate: refresh success (${reason}) ${snapshot.rate24k}/${snapshot.rate22k}/${snapshot.rate18k} for ${snapshot.rateDate} [${snapshot.session}]`);
    return { ok: true, ...snapshot };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    const unpublished = /not today|has not published/i.test(msg);
    st.status.lastResult = unpublished ? 'unpublished' : 'error';
    st.status.lastError = msg;
    saveState();
    log.warn(`gold-rate: refresh failed (${reason}): ${msg}`);
    return { ok: false, error: msg, unpublished, cache: st.cache };
  }
}

function refresh(reason = 'manual') {
  if (!deps) return Promise.resolve({ ok: false, error: 'Gold rate service not initialized.' });
  if (!inFlight) {
    inFlight = performRefresh(reason)
      .finally(() => {
        inFlight = null;
        try { if (deps && deps.onUpdate) deps.onUpdate(getStatus()); } catch (_) {}
      });
  }
  return inFlight;
}

// Next 10:00 or 17:00 IST strictly after `from`.
function computeNextRunAt(from = new Date()) {
  const nowMs = from.getTime();
  const p = istNowPartsFor(from);
  for (const dayOffset of [0, 1]) {
    for (const mins of SCHEDULE_MINUTES) {
      const hh = Math.floor(mins / 60);
      const mm = mins % 60;
      const ms = istToEpoch(p.y, p.m, p.d + dayOffset, hh, mm);
      if (ms > nowMs) return new Date(ms);
    }
  }
  return null;
}

function istNowPartsFor(date) {
  const t = new Date(date.getTime() + IST_OFFSET_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() };
}

// Latest 10:00/17:00 IST slot at or before `from` (checks today, then
// yesterday). Returns epoch ms or null.
function latestDueSlotMs(from = new Date()) {
  const nowMs = from.getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  for (const dayOffset of [0, -1]) {
    const p = istNowPartsFor(new Date(nowMs + dayOffset * dayMs));
    const slots = [...SCHEDULE_MINUTES].sort((a, b) => b - a);
    for (const mins of slots) {
      const ms = istToEpoch(p.y, p.m, p.d, Math.floor(mins / 60), mins % 60);
      if (ms <= nowMs) return ms;
    }
  }
  return null;
}

function clearTimer() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function reschedule() {
  clearTimer();
  const next = computeNextRunAt();
  if (!next) return;
  const delay = Math.max(1000, next.getTime() - Date.now());
  timer = setTimeout(() => { void refresh('scheduled').then(reschedule); }, delay);
  if (timer.unref) timer.unref();
}

function init(nextDeps) {
  deps = {
    userDataDir: nextDeps.userDataDir,
    fetchImpl: nextDeps.fetchImpl,
    onUpdate: nextDeps.onUpdate || null,
  };
  state = loadState(deps.userDataDir);
  return getStatus();
}

function getStatus() {
  if (!deps || !state) return { initialized: false };
  const next = computeNextRunAt();
  return {
    initialized: true,
    cache: state.cache ? { ...state.cache } : null,
    status: { ...state.status },
    nextRunAt: next ? next.toISOString() : null,
    scheduleIST: ['10:00', '17:00'],
    source: 'livechennai',
  };
}

function start() {
  if (!deps || started) return;
  started = true;
  reschedule();
  // Startup catch-up: fire once when the latest due schedule slot (10:00 or
  // 17:00 IST, today or yesterday) has NOT had a successful refresh after it.
  // This covers both "app was closed all day" and "app restarted after the
  // evening slot was missed" - a morning-only cache does not suppress the
  // evening catch-up.
  const due = latestDueSlotMs();
  const lastOk = state.status.lastSuccessAt ? Date.parse(state.status.lastSuccessAt) : 0;
  if (!due || !lastOk || lastOk < due) {
    timer = setTimeout(() => { void refresh('startup-catchup'); }, STARTUP_CATCHUP_DELAY_MS);
    if (timer.unref) timer.unref();
    log.info('gold-rate: scheduled slot missed - scheduling startup catch-up');
  }
}

function stop() {
  clearTimer();
  started = false;
}

module.exports = {
  MAIN_PAGE_URL,
  PAGE_18K_URL,
  CACHE_FILENAME,
  SCHEDULE_MINUTES,
  MORNING_CUTOFF_HOUR,
  IST_OFFSET_MS,
  istTodayISO,
  istToEpoch,
  parseDateDMY,
  parseDateNumericDMY,
  parseClock,
  parseMainPage,
  parse18kPage,
  validateSnapshot,
  computeNextRunAt,
  latestDueSlotMs,
  init,
  getStatus,
  refresh,
  start,
  stop,
};
