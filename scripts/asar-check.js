const asar = require('@electron/asar');
const pkg = 'dist/win-unpacked/resources/app.asar';
const files = asar.listPackage(pkg);
const norm = files.map(f => f.replace(/\\/g, '/'));
for (const want of ['/activation.html','/activation-preload.js','/main/license.js','/main/licenseGate.js','/preload.js','/splash.html','/main.js','/client/dist/index.html'])
  console.log(want, norm.includes(want));
let hits = [];
for (const f of files) {
  try {
    const c = asar.extractFile(pkg, f);
    if (Buffer.isBuffer(c) && c.includes('PRIVATE KEY')) hits.push(f);
  } catch (_) {}
}
console.log('asar files containing PRIVATE KEY marker:', hits.length, hits.slice(0, 5));
