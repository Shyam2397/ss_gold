const { app, BrowserWindow } = require('electron');

// Add logging utility
const log = require('electron-log');
log.transports.file.level = 'info';
log.info('App starting...');
log.info(`app.isPackaged: ${app.isPackaged}`);

// Enable garbage collection exposure
app.commandLine.appendSwitch('js-flags', '--expose-gc');

const { state } = require('./main/state');
const { metrics } = require('./main/infrastructure');
const { startServers } = require('./main/servers');
const { createWindow, createSplashWindow } = require('./main/windows');
const { registerIpcHandlers } = require('./main/ipc');
const { registerLifecycle, stateManager } = require('./main/lifecycle');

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
