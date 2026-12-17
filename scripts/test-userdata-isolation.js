// Disposable Electron smoke test for dev/prod userData isolation.
// Mimics the exact path-selection logic in main.js and prints the resolved
// userData dir. Run: npx electron scripts/test-userdata-isolation.js
const { app } = require('electron');
const path = require('path');

if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'ss_gold-dev'));
}

app.whenReady().then(() => {
  console.log('USERDATA_PATH=' + app.getPath('userData'));
  console.log('IS_PACKAGED=' + app.isPackaged);
  app.exit(0);
});
