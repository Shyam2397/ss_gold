const { app, BrowserWindow } = require('electron');
const path = require('path');

// UserData isolation: development runs must never open, initialize, or
// modify the production customer profile (%APPDATA%\ss_gold). Packaged
// builds keep the established production path unchanged; `yarn dev` gets a
// separate %APPDATA%\ss_gold-dev profile (fresh bundled cluster on first
// dev launch). Must run before app ready and before any module reads
// app.getPath('userData').
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'ss_gold-dev'));
}

// Test-only hook: SSG_USERDATA_DIR redirects userData to a disposable
// directory (e.g. automated/UI testing against a throwaway profile). Opt-in
// via environment variable only - normal runs never set it, so customer
// behavior is unchanged. Must run before any module reads
// app.getPath('userData'). Fails closed on invalid input: the path must be
// absolute and must not resolve to (or inside) the real production profile.
const userDataOverride = process.env.SSG_USERDATA_DIR || '';
let userDataOverrideInfo = null;
if (userDataOverride) {
  const resolvedOverride = path.resolve(userDataOverride);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const productionUserData = norm(path.resolve(path.join(app.getPath('appData'), 'ss_gold')));
  const candidate = norm(resolvedOverride);
  const isAbsolute = path.isAbsolute(userDataOverride);
  const insideProduction =
    candidate === productionUserData || candidate.startsWith(productionUserData + path.sep);
  if (!isAbsolute || insideProduction) {
    console.error(
      `[userData] SSG_USERDATA_DIR rejected: path must be absolute and outside the production profile ` +
      `(got "${resolvedOverride}", production="${productionUserData}")`
    );
    process.exit(1);
  }
  app.setPath('userData', resolvedOverride);
  userDataOverrideInfo = { path: resolvedOverride, production: false };
}

// Add logging utility
const log = require('electron-log');
log.transports.file.level = 'info';
log.info('App starting...');
log.info(`app.isPackaged: ${app.isPackaged}`);
{
  const effective = app.getPath('userData');
  const disposable = Boolean(userDataOverrideInfo) || !app.isPackaged;
  log.info(`userData path: ${effective}`);
  log.info(
    `userData mode: ${userDataOverrideInfo ? 'TEST-OVERRIDE (disposable)' : app.isPackaged ? 'PRODUCTION' : 'dev (ss_gold-dev)'}` +
    ` | profile: ${disposable ? 'disposable' : 'PRODUCTION'}`
  );
}

// Enable garbage collection exposure
app.commandLine.appendSwitch('js-flags', '--expose-gc');

const { state } = require('./main/state');
const { metrics } = require('./main/infrastructure');
const { startServers } = require('./main/servers');
const { createWindow, createSplashWindow } = require('./main/windows');
const { registerIpcHandlers } = require('./main/ipc');
const { registerLifecycle, stateManager } = require('./main/lifecycle');
const licenseGate = require('./main/licenseGate');
const autoBackup = require('./main/autoBackup');
const goldRate = require('./main/goldRate');

// Only one copy may run, otherwise two backends would share the same database
// and fight over ports. A second launch focuses the existing window instead.
if (!app.requestSingleInstanceLock()) {
  log.warn('Another instance is already running. Closing this one.');
  app.quit();
  return;
}

app.on('second-instance', () => {
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
  if (state.mainWindow.isMinimized()) state.mainWindow.restore();
  state.mainWindow.show();
  state.mainWindow.focus();
});

registerIpcHandlers();
registerLifecycle();

// Optimize garbage collection for faster startup
if (global.gc) {
  global.gc();
  log.info('Garbage collection forced');
}

app.whenReady().then(async () => {
  metrics.startMeasure('app-startup');
  try {
    // License gate: packaged builds must hold a valid license BEFORE any
    // PostgreSQL, migration, or backend startup. Dev mode always proceeds.
    const licenseGateResult = await licenseGate.ensureLicensedForStartup({
      isPackaged: app.isPackaged,
      userDataDir: app.getPath('userData')
    });
    if (!licenseGateResult.proceed) {
      log.warn('License activation was not completed. Exiting.');
      app.quit();
      return;
    }

    // Create splash window immediately for better perceived performance
    const reportProgress = ({ label }) => {
      log.info(`[Startup] ${label}`);
      const splash = state.splashWindow;
      if (splash && !splash.isDestroyed()) {
        splash.webContents.executeJavaScript(
          `(() => { const el = document.querySelector('.loading span'); if (el) el.textContent = ${JSON.stringify(label)}; })()`
        ).catch(() => {});
      }
    };
    const backendReadyPromise = startServers({ onProgress: reportProgress }).catch(error => {
      log.error('Failed to start servers:', error);
      throw error;
    });
    createSplashWindow();
    // Splash now exists - safe to release the hidden activation window
    // without triggering window-all-closed during startup.
    licenseGate.dismissActivationWindow();

    // Start servers and window creation in parallel
    const serverPromise = backendReadyPromise;

    // Recover state in parallel with server startup
    const statePromise = Promise.resolve().then(() => {
      try {
        const lastState = stateManager.recover();
        if (lastState && Date.now() - lastState.timestamp < 30000) {
          log.info('Recovering from previous session');
          return lastState;
        }
      } catch (error) {
        log.warn('Failed to recover state:', error.message);
      }
      return null;
    });

    // Wait for both server and state to be ready
    const [_, recoveredState] = await Promise.all([serverPromise, statePromise]);

    // Ensure server readiness is marked before creating window
    state.serverReady = true;

    // Automatic backup scheduler: starts its timer chain now that the
    // bundled database connection object exists. Disabled by default; only
    // runs the verified backup pipeline through the shared operation guard.
    try {
      autoBackup.init({
        userDataDir: app.getPath('userData'),
        getConnection: () => (state.bundledDb ? state.bundledDb.connection : null),
        getBinDir: () => (state.bundledDb && state.bundledDb.binDir) || require('./main/database').resolvePostgresBinDir(),
        backupDir: () => path.join(app.getPath('userData'), 'db-backups'),
        appVersion: require('./package.json').version,
      });
      autoBackup.start();
    } catch (error) {
      log.warn('Auto backup scheduler failed to start:', error.message);
    }

    // Live gold-rate feed (LiveChennai): starts the 10:00/17:00 IST schedule
    // and a one-time startup catch-up when today has no validated rate yet.
    // Fetch failures never touch the last good cached snapshot.
    try {
      const { net } = require('electron');
      goldRate.init({
        userDataDir: app.getPath('userData'),
        fetchImpl: (url, opts) => net.fetch(url, opts),
        onUpdate: () => {
          try {
            if (state.mainWindow && !state.mainWindow.isDestroyed()) {
              state.mainWindow.webContents.send('gold-rate-updated', goldRate.getStatus());
            }
          } catch (_) { /* window may be mid-teardown */ }
        },
      });
      goldRate.start();
    } catch (error) {
      log.warn('Gold rate service failed to start:', error.message);
    }

    // Create main window with recovered state
    try {
      await createWindow(recoveredState);
    } catch (error) {
      log.error('Failed to create window:', error);
      app.quit();
      return;
    }

    const startupTime = metrics.endMeasure('app-startup');
    log.info(`Application started in ${startupTime}ms`);

    // Save state periodically with error handling
    setInterval(() => {
      try {
        stateManager.save();
      } catch (error) {
        log.warn('Periodic state save failed:', error.message);
      }
    }, 30000);

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
    });
  } catch (error) {
    log.error('Failed to start application:', error);
    if (state.splashWindow && !state.splashWindow.isDestroyed()) {
      try {
        await state.splashWindow.webContents.executeJavaScript(
          `(() => { const el = document.querySelector('.loading span'); if (el) el.textContent = 'Startup failed. Please contact support.'; })()`
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } catch (_) { /* splash already gone */ }
    }
    if (state.splashWindow) state.splashWindow.destroy();
    app.quit();
  }
});
