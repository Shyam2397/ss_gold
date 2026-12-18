const { app, ipcMain, shell, dialog, net } = require('electron');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const log = require('electron-log');

const { state, getBackendBaseUrl } = require('./state');
const backupRestore = require('./backupRestore');
const { resolvePostgresBinDir } = require('./database');
const { startServers, shutdownBackendAndBundledPostgres } = require('./servers');

const APP_VERSION_FOR_BACKUP = (() => {
  try { return require('../package.json').version; } catch (_) { return 'unknown'; }
})();
const {
  getLogoPath,
  writeSplashBrandingCache,
  getCompanyDetailsFromBackend
} = require('./infrastructure');
const { revealApplication } = require('./windows');
const printing = require('./printing');
const licenseGate = require('./licenseGate');
const autoBackup = require('./autoBackup');
const goldRate = require('./goldRate');

function registerIpcHandlers() {
  licenseGate.registerLicenseIpcHandlers();

  ipcMain.on('toMain', (event, data) => {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send('fromMain', data);
    }
  });

  ipcMain.on('memoryInfo', (event, memoryInfo) => {
    const usage = memoryInfo && memoryInfo.process;
    if (!usage) return;
    if (usage.heapUsed > 0.9 * usage.heapTotal) {
      log.warn('High memory usage detected');
      if (global.gc) global.gc();
    }
  });

  ipcMain.handle('getWindowState', () => {
    if (!state.mainWindow || state.mainWindow.isDestroyed()) return null;
    return state.mainWindow.getBounds();
  });

  ipcMain.on('setWindowState', (event, bounds) => {
    if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
    if (!bounds || typeof bounds !== 'object') return;
    state.mainWindow.setBounds(bounds);
  });

  ipcMain.handle('get-api-url', () => {
    return getBackendBaseUrl();
  });

  ipcMain.handle('get-logo-path', () => {
    return getLogoPath();
  });

  ipcMain.handle('get-logo-url', () => {
    const logoPath = getLogoPath();
    return logoPath ? pathToFileURL(logoPath).href : '';
  });

  ipcMain.handle('get-company-details', () => {
    return getCompanyDetailsFromBackend();
  });

  ipcMain.handle('cache-splash-branding', (_event, details) => {
    writeSplashBrandingCache(details);
    return true;
  });

  ipcMain.on('splash-branding-ready', () => {
    state.splashBrandingReady = true;
    revealApplication();
  });

  ipcMain.on('renderer-content-ready', () => {
    state.contentReady = true;
    revealApplication();
  });

  ipcMain.handle('get-system-memory', () => {
    return {
      total: os.totalmem(),
      free: os.freemem(),
    };
  });

  // ============================================================
  // WHATSAPP SHARING IPC HANDLER
  // ============================================================
  //
  // Hands the pre-filled WhatsApp link to the OS so nothing opens as a new
  // Electron window. The `whatsapp://` scheme is registered by the WhatsApp
  // desktop app, so on those machines the chat is focused directly and silently.
  // If that protocol is not registered, fall back to the wa.me web link, which
  // the default browser handles.
  ipcMain.handle('send-whatsapp', async (_event, payload) => {
    const phoneNumber = String(payload?.phoneNumber || '').replace(/\D/g, '');
    const text = String(payload?.message || '');

    if (!phoneNumber || !text) {
      return { success: false, error: 'Missing phone number or message.' };
    }

    const encodedText = encodeURIComponent(text);
    const candidates = [
      `whatsapp://send?phone=${phoneNumber}&text=${encodedText}`,
      `https://wa.me/${phoneNumber}?text=${encodedText}`
    ];

    for (const url of candidates) {
      try {
        await shell.openExternal(url);
        return { success: true, used: url };
      } catch (error) {
        log.warn(`openExternal failed for ${url.split('?')[0]}:`, error.message);
      }
    }

    return { success: false, error: 'Could not open WhatsApp on this system.' };
  });

  // ============================================================
  // PRINTER MANAGEMENT IPC HANDLERS
  // ============================================================

  ipcMain.handle('get-available-printers', async () => {
    try {
      if (!state.mainWindow) {
        return [];
      }
      const printers = await state.mainWindow.webContents.getPrintersAsync();
      log.info(`Found ${printers.length} available printers`);
      return printers.map(p => ({
        name: p.name,
        displayName: p.displayName || p.name,
        description: p.description || '',
        isDefault: p.isDefault || false,
        status: p.status || 0,
        options: p.options || {}
      }));
    } catch (error) {
      log.error('Error getting printers:', error);
      return [];
    }
  });

  ipcMain.handle('get-printer-settings', () => printing.getPrinterSettings());
  ipcMain.handle('save-printer-settings', printing.updatePrinterSettings);

  // Wrap print entry points so the session idle-timeout guard can tell when
  // a print job (including an open print dialog) is still in flight.
  let activePrintJobs = 0;
  const trackPrintJob = (fn) => async (...args) => {
    activePrintJobs += 1;
    try {
      return await fn(...args);
    } finally {
      activePrintJobs -= 1;
    }
  };

  ipcMain.handle('silent-print-token', trackPrintJob(printing.silentPrintToken));
  ipcMain.handle('silent-print-pure-exchange', trackPrintJob(printing.silentPrintPureExchange));
  ipcMain.handle('silent-print-customer-statement', trackPrintJob(printing.silentPrintCustomerStatement));
  ipcMain.handle('silent-print-skin-test', trackPrintJob(printing.silentPrintSkinTest));
  ipcMain.handle('test-print', trackPrintJob(printing.testPrint));

  // Read-only busy probe for the renderer's session idle-timeout: true while
  // a guarded database operation (manual/auto backup, restore, import) or a
  // print job is in flight, so the session is never ended mid-operation.
  ipcMain.handle('session-busy-check', () => {
    const dbOp = backupRestore.getActiveOperation();
    if (dbOp) return { busy: true, reason: `database-${dbOp}` };
    if (activePrintJobs > 0) return { busy: true, reason: 'printing' };
    return { busy: false, reason: null };
  });

  // ============================================================
  // END PRINTER MANAGEMENT IPC HANDLERS
  // ============================================================

  // ============================================================
  // PHOTO STUDIO - IMAGE EXPORT
  // ============================================================
  ipcMain.handle('save-image', async (_event, payload) => {
    try {
      if (!payload || !payload.buffer) {
        return { success: false, error: 'No image data provided.' };
      }
      const suggested = payload.defaultPath || 'photo.png';
      const result = await dialog.showSaveDialog(state.mainWindow, {
        title: 'Export image',
        defaultPath: path.join(require('os').homedir(), 'Pictures', suggested),
        filters:
          payload.filters && payload.filters.length
            ? payload.filters
            : [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }
      await fs.promises.writeFile(result.filePath, Buffer.from(payload.buffer));
      log.info(`Photo Studio exported image to ${result.filePath}`);
      return { success: true, path: result.filePath };
    } catch (error) {
      log.error('save-image failed:', error);
      return { success: false, error: error.message };
    }
  });
  // ============================================================
  // END PHOTO STUDIO - IMAGE EXPORT
  // ============================================================

  // ============================================================
  // DATABASE BACKUP & RESTORE (packaged bundled mode only)
  // Narrow handlers: renderer supplies only a backup file NAME (validated
  // in backupRestore); credentials never cross IPC in either direction.
  // ============================================================
  const backupDirPath = () => path.join(app.getPath('userData'), 'db-backups');
  const activeConnection = () => (state.bundledDb ? state.bundledDb.connection : null);
  const activeBinDir = () => (state.bundledDb && state.bundledDb.binDir) || resolvePostgresBinDir();

  ipcMain.handle('backup-list', async () => {
    try {
      const backups = await backupRestore.listBackups({
        binDir: activeBinDir(),
        backupDir: backupDirPath(),
      });
      return { success: true, backups, bundledActive: Boolean(activeConnection()) };
    } catch (error) {
      log.error('backup-list failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('backup-create', async () => {
    try {
      const connection = activeConnection();
      if (!connection) {
        return { success: false, error: 'Bundled database is not active in this session (packaged mode required).' };
      }
      const result = await backupRestore.createManualBackup({
        binDir: activeBinDir(),
        connection,
        backupDir: backupDirPath(),
        appVersion: APP_VERSION_FOR_BACKUP,
      });
      return { success: true, ...result };
    } catch (error) {
      log.error('backup-create failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('backup-verify', async (_event, name) => {
    try {
      backupRestore.validateBackupFileName(name);
      const result = await backupRestore.verifyBackupFile({
        binDir: activeBinDir(),
        backupDir: backupDirPath(),
        name,
      });
      return { success: true, ok: result.ok, issues: result.issues };
    } catch (error) {
      log.error('backup-verify failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('backup-restore', async (_event, payload) => {
    try {
      const { name, confirm } = payload || {};
      if (confirm !== true) {
        return { success: false, error: 'Restore requires explicit confirmation.' };
      }
      const connection = activeConnection();
      if (!connection) {
        return { success: false, error: 'Bundled database is not active in this session (packaged mode required).' };
      }
      const result = await backupRestore.restoreBackup({
        binDir: activeBinDir(),
        backupDir: backupDirPath(),
        userDataDir: app.getPath('userData'),
        name,
        activeConnection: connection,
        appVersion: APP_VERSION_FOR_BACKUP,
        hooks: {
          stopActive: () => shutdownBackendAndBundledPostgres(),
          startBackend: (opts) => startServers(opts || {}),
        },
      });
      return { success: true, ...result };
    } catch (error) {
      log.error('backup-restore failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  // Import an external pgAdmin Custom/Tar backup: the main process owns the
  // file picker and stages a validated copy into db-backups. The renderer
  // never supplies a filesystem path.
  ipcMain.handle('backup-import', async () => {
    try {
      const picked = await dialog.showOpenDialog({
        title: 'Select Old SS Gold Database Backup',
        properties: ['openFile'],
        filters: [{ name: 'PostgreSQL backup', extensions: ['backup', 'dump', 'sql'] }],
      });
      if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
        return { success: true, canceled: true };
      }
      const result = await backupRestore.importBackupFile({
        binDir: activeBinDir(),
        backupDir: backupDirPath(),
        sourcePath: picked.filePaths[0],
      });
      return { success: true, ...result };
    } catch (error) {
      log.error('backup-import failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  // Preflight an imported backup on a disposable cluster and return the
  // company identity + record counts for the confirmation dialog. Nothing is
  // restored into the active database by this call.
  ipcMain.handle('backup-import-preview', async (_event, name) => {
    try {
      backupRestore.validateBackupFileName(name);
      const connection = activeConnection();
      if (!connection) {
        return { success: false, error: 'Bundled database is not active in this session (packaged mode required).' };
      }
      const result = await backupRestore.previewImportBackup({
        binDir: activeBinDir(),
        backupDir: backupDirPath(),
        userDataDir: app.getPath('userData'),
        name,
        activeConnection: connection,
      });
      return { success: true, ...result };
    } catch (error) {
      log.error('backup-import-preview failed:', error.message);
      return { success: false, error: error.message };
    }
  });
  // ============================================================
  // END DATABASE BACKUP & RESTORE
  // ============================================================

  // ============================================================
  // AUTOMATIC BACKUP SCHEDULE (same verified pipeline as manual backups)
  // ============================================================
  const autoBackupDeps = () => ({
    userDataDir: app.getPath('userData'),
    getConnection: activeConnection,
    getBinDir: () => (state.bundledDb && state.bundledDb.binDir) || resolvePostgresBinDir(),
    backupDir: backupDirPath,
    appVersion: APP_VERSION_FOR_BACKUP,
  });

  ipcMain.handle('auto-backup-get', () => {
    try {
      autoBackup.init(autoBackupDeps());
      return { success: true, ...autoBackup.getStatus() };
    } catch (error) {
      log.error('auto-backup-get failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('auto-backup-set', (_event, payload) => {
    try {
      autoBackup.init(autoBackupDeps());
      const result = autoBackup.setSettings(payload && payload.settings ? payload.settings : payload);
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      return { success: true, ...result };
    } catch (error) {
      log.error('auto-backup-set failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('auto-backup-run', async () => {
    try {
      autoBackup.init(autoBackupDeps());
      const result = await autoBackup.runNow();
      return { success: true, ...result };
    } catch (error) {
      log.error('auto-backup-run failed:', error.message);
      return { success: false, error: error.message };
    }
  });
  // ============================================================
  // END AUTOMATIC BACKUP SCHEDULE
  // ============================================================

  // ============================================================
  // LIVE GOLD RATE (LiveChennai - main-process fetch/cache/scheduler)
  // ============================================================
  const goldRateDeps = () => ({
    userDataDir: app.getPath('userData'),
    // Electron net.fetch honours system proxy settings; falls back handled
    // inside goldRate via the injected implementation only.
    fetchImpl: (url, opts) => net.fetch(url, opts),
    onUpdate: () => pushGoldRateStatus(),
  });

  const pushGoldRateStatus = () => {
    try {
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send('gold-rate-updated', goldRate.getStatus());
      }
    } catch (_) { /* window may be mid-teardown */ }
  };

  ipcMain.handle('gold-rate-get', () => {
    try {
      goldRate.init(goldRateDeps());
      return { success: true, ...goldRate.getStatus() };
    } catch (error) {
      log.error('gold-rate-get failed:', error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('gold-rate-refresh', async () => {
    try {
      goldRate.init(goldRateDeps());
      const result = await goldRate.refresh('manual-ipc');
      pushGoldRateStatus();
      return { success: true, ...result };
    } catch (error) {
      log.error('gold-rate-refresh failed:', error.message);
      return { success: false, error: error.message };
    }
  });
  // ============================================================
  // END LIVE GOLD RATE
  // ============================================================
}

module.exports = { registerIpcHandlers };
