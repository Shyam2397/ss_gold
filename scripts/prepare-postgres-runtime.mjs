// Stages the trimmed PostgreSQL 18 runtime for electron-builder
// extraResources: postgres-runtime/postgres/{bin,lib,share,LICENSE}.
// Source is an existing local PG18 installation only (no downloads):
//   $env:PG18_SOURCE_DIR  optional explicit install root
//   default: %ProgramFiles%\PostgreSQL\18 (verified major == 18 via --version)
// Run: node scripts/prepare-postgres-runtime.mjs   (before yarn build)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stagingRoot = path.join(repoRoot, 'postgres-runtime', 'postgres');
const EXPECTED_MAJOR = 18;

const REQUIRED_EXES = [
  'postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'createdb.exe', 'dropdb.exe',
  'pg_dump.exe', 'pg_restore.exe', 'pg_isready.exe', 'psql.exe',
];
// DLLs we deliberately leave behind: wxWidgets GUI stack (only used by the
// excluded stackbuilder.exe GUI) and the test plugin.
const EXCLUDED_DLLS = [/^wx/i, /^testplug\.dll$/i];
// lib: ship every top-level runtime DLL plugin. initdb's default catalog
// creation loads several of them (plpgsql, dict_snowball, ...); trimming to
// a guessed subset broke initdb in validation. Import/build libraries
// (.lib/.a) and the pgxs/pkgconfig trees are still excluded.
const LIB_DLL_PATTERN = /\.dll$/i;
// share: everything except translations (we initdb with --locale=C) and doc.
const EXCLUDED_SHARE_DIRS = new Set(['locale', 'doc']);

function fail(message) {
  console.error(`prepare-postgres-runtime: ${message}`);
  process.exit(1);
}

function postgresMajor(binDir) {
  try {
    const out = execFileSync(path.join(binDir, 'postgres.exe'), ['--version'], { encoding: 'utf8' });
    const match = /PostgreSQL\)\s+(\d+)/.exec(out);
    return match ? Number(match[1]) : null;
  } catch (_) {
    return null;
  }
}

function resolveSource() {
  if (process.env.PG18_SOURCE_DIR) {
    const bin = path.join(process.env.PG18_SOURCE_DIR, 'bin');
    if (postgresMajor(bin) !== EXPECTED_MAJOR) fail(`PG18_SOURCE_DIR does not contain a PostgreSQL ${EXPECTED_MAJOR} installation: ${process.env.PG18_SOURCE_DIR}`);
    return process.env.PG18_SOURCE_DIR;
  }
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const pgRoot = path.join(programFiles, 'PostgreSQL');
  let versions = [];
  try {
    versions = fs.readdirSync(pgRoot).filter((n) => /^\d+(\.\d+)?$/.test(n)).sort((a, b) => parseFloat(b) - parseFloat(a));
  } catch (_) { /* fall through */ }
  for (const v of versions) {
    const bin = path.join(pgRoot, v, 'bin');
    if (postgresMajor(bin) === EXPECTED_MAJOR) return path.join(pgRoot, v);
  }
  fail(`No PostgreSQL ${EXPECTED_MAJOR} installation found under ${pgRoot}. Set PG18_SOURCE_DIR to an existing PG ${EXPECTED_MAJOR} install root.`);
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyTree(srcDir, destDir, skipEntry) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipEntry && skipEntry(entry)) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTree(src, dest, skipEntry);
    else if (entry.isFile()) copyFile(src, dest);
  }
}

const sourceRoot = resolveSource();
const srcBin = path.join(sourceRoot, 'bin');
console.log(`source: ${sourceRoot} (major ${postgresMajor(srcBin)})`);

// Safety: only ever wipe our own generated staging subtree.
const resolvedStaging = path.resolve(stagingRoot);
const expectedStaging = path.join(repoRoot, 'postgres-runtime', 'postgres');
if (resolvedStaging !== expectedStaging) fail(`Refusing to stage to unexpected path: ${resolvedStaging}`);
fs.rmSync(resolvedStaging, { recursive: true, force: true });
fs.mkdirSync(path.join(resolvedStaging, 'bin'), { recursive: true });
fs.mkdirSync(path.join(resolvedStaging, 'lib'), { recursive: true });
fs.mkdirSync(path.join(resolvedStaging, 'share'), { recursive: true });
fs.mkdirSync(path.join(resolvedStaging, 'LICENSE'), { recursive: true });

// bin: required exes + all DLLs except excluded GUI/test ones
for (const exe of REQUIRED_EXES) {
  const src = path.join(srcBin, exe);
  if (!fs.existsSync(src)) fail(`Required executable missing from source install: ${src}`);
  copyFile(src, path.join(resolvedStaging, 'bin', exe));
}
for (const entry of fs.readdirSync(srcBin)) {
  if (!entry.toLowerCase().endsWith('.dll')) continue;
  if (EXCLUDED_DLLS.some((re) => re.test(entry))) continue;
  copyFile(path.join(srcBin, entry), path.join(resolvedStaging, 'bin', entry));
}

// lib: all top-level runtime plugin DLLs (no .lib/.a, no pgxs/pkgconfig)
for (const entry of fs.readdirSync(path.join(sourceRoot, 'lib'))) {
  if (!LIB_DLL_PATTERN.test(entry)) continue;
  copyFile(path.join(sourceRoot, 'lib', entry), path.join(resolvedStaging, 'lib', entry));
}
if (!fs.existsSync(path.join(resolvedStaging, 'lib', 'plpgsql.dll'))) {
  fail('plpgsql.dll missing after lib staging - aborting');
}

// share: everything except translations/doc
copyTree(path.join(sourceRoot, 'share'), path.join(resolvedStaging, 'share'),
  (entry) => entry.isDirectory() && EXCLUDED_SHARE_DIRS.has(entry.name));

// LICENSE: PostgreSQL server license + third-party notices for the shipped tools
const licenseSources = [
  ['server_license.txt', 'PostgreSQL-LICENSE.txt'],
  ['commandlinetools_3rd_party_licenses.txt', 'Third-Party-Notices.txt'],
];
for (const [srcName, destName] of licenseSources) {
  const src = path.join(sourceRoot, srcName);
  if (!fs.existsSync(src)) fail(`License file missing from source install: ${src}`);
  copyFile(src, path.join(resolvedStaging, 'LICENSE', destName));
}

function sizeOf(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += sizeOf(p);
    else if (entry.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

for (const sub of ['bin', 'lib', 'share', 'LICENSE']) {
  const dir = path.join(resolvedStaging, sub);
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(path.relative(resolvedStaging, p));
    }
  })(dir);
  console.log(`${sub}/: ${files.length} files, ${(sizeOf(dir) / 1024 / 1024).toFixed(2)} MB`);
}
console.log(`staged PostgreSQL ${EXPECTED_MAJOR} runtime -> ${resolvedStaging}`);
