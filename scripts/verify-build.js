const asar = require('@electron/asar');
const fs = require('fs');
const pkg = 'dist/win-unpacked/resources/app.asar';
const mig = asar.extractFile(pkg, 'main/legacyMigration.js').toString();
const srv = asar.extractFile(pkg, 'main/servers.js').toString();
console.log('legacyMigration has bundled-self+excludeEndpoints:', mig.includes('bundled-self') && mig.includes('excludeEndpoints'));
console.log('servers passes excludeEndpoints:', srv.includes('excludeEndpoints'));
const src = asar.extractFile(pkg, 'main/license-key.generated.js').toString();
const gen = JSON.parse(src.match(/module\.exports = (\".*\");?/s)[1]).replace(/\s+/g, '');
const prod = fs.readFileSync(process.env.USERPROFILE + '/.ssg/license-public-key.pem', 'utf8').replace(/\s+/g, '');
const dev = fs.readFileSync(process.env.USERPROFILE + '/.ssg-dev-keys/license-dev-public.pem', 'utf8').replace(/\s+/g, '');
console.log('pubkey==prod:', gen === prod, '| pubkey==dev:', gen === dev);
const files = asar.listPackage(pkg).map(f => f.replace(/\\/g, '/'));
console.log('tools/ present:', files.some(f => f.startsWith('/tools/')));
console.log('scripts/ present:', files.some(f => f.startsWith('/scripts/')));
console.log('license-key.generated present:', files.includes('/main/license-key.generated.js'));
let hits = [];
for (const f of asar.listPackage(pkg)) {
  try { const c = asar.extractFile(pkg, f); if (Buffer.isBuffer(c) && c.includes('PRIVATE KEY')) hits.push(f); } catch (_) {}
}
console.log('PRIVATE KEY markers:', hits.length, hits.slice(0, 5));
for (const w of ['/activation.html', '/activation-preload.js', '/main/license.js', '/main/licenseGate.js', '/main.js']) {
  console.log(w, files.includes(w));
}
