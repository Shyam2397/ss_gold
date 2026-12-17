// Packaged-build license gate.
//
// Enforces the offline license check BEFORE any PostgreSQL, migration, or
// backend startup. Development mode (app.isPackaged === false) always skips
// the gate - NODE_ENV is deliberately NOT consulted so a packaged build
// cannot be bypassed by environment variables.
//
// All verification lives here in the main process. The renderer only ever
// sees status info and can request activation via a native file picker -
// it never supplies license content, paths it controls, or trust flags.

const fs = require('fs');
const path = require('path');
const log = require('electron-log');
const license = require('./license');

const MAX_LICENSE_FILE_BYTES = 256 * 1024;

let activationWindow = null;
let gateContinuation = null; // { resolve } while the activation window is open
let pendingActivation = null; // verified license payload awaiting continue

function getElectron() {
  // Lazy require so this module stays loadable outside Electron (tests).
  return require('electron');
}

function friendlyMessage(code, fallback) {
  const messages = {
    'no-license-file': 'No license found on this PC. Please select your SS Gold license file to activate.',
    'malformed-license': 'The license file could not be read. Please check the file and try again.',
    'invalid-payload': 'The license file is incomplete or invalid. Please contact support.',
    'invalid-signature': 'This license file is not genuine. Please contact support.',
    'machine-mismatch': 'This license belongs to a different PC. Please contact support for reactivation.',
    'production-key-required': 'This installation cannot validate licenses. Please reinstall SS Gold or contact support.',
    'key-error': 'License verification is unavailable. Please contact support.',
    'machine-guid-missing': 'Could not identify this PC. Please contact support.',
    'machine-guid-read-failed': 'Could not identify this PC. Please contact support.',
    'file-canceled': 'No file selected.',
    'file-not-found': 'The selected file could not be found. Please try again.',
    'file-too-large': 'The selected file is too large to be a license file.',
    'io-error': 'Something went wrong while activating. Please try again or contact support.'
  };
  return messages[code] || fallback || 'License activation failed. Please try again or contact support.';
}

function statusPayload(isPackaged, userDataDir, options = {}) {
  const gate = evaluateLicenseGate({ isPackaged, userDataDir, publicKey: options.publicKey });
  const fingerprint = license.getMachineFingerprint();
  return {
    required: gate.required,
    proceed: gate.proceed,
    licensed: gate.licensed === true,
    code: gate.code || null,
    message: gate.message || null,
    license: gate.license
      ? { licenseId: gate.license.licenseId, customerName: gate.license.customerName, companyName: gate.license.companyName }
      : null,
    machineHash: fingerprint.ok ? fingerprint.machineHash : null,
    keyIsDevelopment: license.getKeyInfo().isDevelopmentKey
  };
}

// Pure gate decision - exported for tests. Never trusts renderer input.
function evaluateLicenseGate({ isPackaged, userDataDir, publicKey } = {}) {
  if (!isPackaged) {
    return { proceed: true, required: false, licensed: false, reason: 'development-mode' };
  }
  const result = license.loadStoredLicense(userDataDir, {
    enforceProductionKey: true,
    publicKey
  });
  if (result.ok && result.licensed) {
    return { proceed: true, required: true, licensed: true, license: result.license };
  }
  return {
    proceed: false,
    required: true,
    licensed: false,
    code: result.code,
    message: friendlyMessage(result.code, result.message)
  };
}

function closeActivationWindow() {
  if (activationWindow && !activationWindow.isDestroyed()) {
    activationWindow.destroy();
  }
  activationWindow = null;
}

// Shows the activation window and resolves true once a valid license has been
// activated AND the user continues, or false if the window is closed first.
function promptForActivation(userDataDir) {
  return new Promise((resolve) => {
    const { BrowserWindow } = getElectron();
    const { getIconPath } = require('./infrastructure');

    closeActivationWindow();
    pendingActivation = null;

    activationWindow = new BrowserWindow({
      width: 560,
      height: 640,
      minWidth: 480,
      minHeight: 560,
      center: true,
      resizable: false,
      maximizable: false,
      show: false,
      icon: getIconPath(),
      webPreferences: {
        preload: path.join(__dirname, '..', 'activation-preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    gateContinuation = { resolve };

    activationWindow.once('ready-to-show', () => {
      if (activationWindow && !activationWindow.isDestroyed()) {
        activationWindow.show();
        activationWindow.focus();
      }
    });

    activationWindow.on('closed', () => {
      activationWindow = null;
      if (gateContinuation) {
        const { resolve: done } = gateContinuation;
        gateContinuation = null;
        pendingActivation = null;
        done(false);
      }
    });

    activationWindow.loadFile(path.join(__dirname, '..', 'activation.html')).catch((error) => {
      log.error('Failed to load license activation window:', error);
      if (gateContinuation) {
        const { resolve: done } = gateContinuation;
        gateContinuation = null;
        done(false);
      }
    });
  });
}

// Entry point called from main.js before any services start.
// Returns { proceed:true, ... } when the app may continue startup, or
// { proceed:false } when the user dismissed activation (caller should quit).
async function ensureLicensedForStartup({ isPackaged, userDataDir } = {}) {
  const gate = evaluateLicenseGate({ isPackaged, userDataDir });
  if (gate.proceed) {
    return { proceed: true, alreadyLicensed: gate.licensed === true, gate };
  }

  log.info(`License gate: activation required (code=${gate.code || 'unknown'})`);
  const activated = await promptForActivation(userDataDir);

  if (!activated) {
    return { proceed: false, gate };
  }

  // Re-verify from disk - never trust the in-memory activation result alone.
  const recheck = evaluateLicenseGate({ isPackaged: true, userDataDir });
  if (!recheck.proceed) {
    log.warn(`License gate: post-activation re-check failed (code=${recheck.code || 'unknown'})`);
    closeActivationWindow();
    return { proceed: false, gate: recheck };
  }

  // Keep the (now hidden) activation window alive until the splash window
  // exists - closing it here would leave zero windows during startup and
  // trigger window-all-closed -> app.quit() mid-launch.
  if (activationWindow && !activationWindow.isDestroyed()) {
    activationWindow.hide();
  }
  return { proceed: true, activated: true, gate: recheck };
}

// Called once the splash window exists; safe to call when no activation
// window is open (no-op).
function dismissActivationWindow() {
  closeActivationWindow();
}

// --- IPC handlers (main-process only; registered once at startup) ---

function registerLicenseIpcHandlers() {
  const { ipcMain, dialog } = getElectron();
  const userDataDir = () => getElectron().app.getPath('userData');
  const isPackaged = () => getElectron().app.isPackaged;

  ipcMain.handle('license-status', () => {
    try {
      return { ok: true, ...statusPayload(isPackaged(), userDataDir()) };
    } catch (err) {
      log.error('license-status failed:', err);
      return { ok: false, message: 'Could not check license status.' };
    }
  });

  ipcMain.handle('license-activate', async () => {
    try {
      const parent = activationWindow && !activationWindow.isDestroyed()
        ? activationWindow
        : getElectron().BrowserWindow.getFocusedWindow() || undefined;

      const picked = await dialog.showOpenDialog(parent, {
        title: 'Select SS Gold License File',
        buttonLabel: 'Activate',
        properties: ['openFile'],
        filters: [
          { name: 'SS Gold License', extensions: ['lic', 'json'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      });

      if (picked.canceled || !picked.filePaths || picked.filePaths.length === 0) {
        return { ok: true, activated: false, code: 'file-canceled', message: friendlyMessage('file-canceled') };
      }

      const filePath = picked.filePaths[0];
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (_) {
        return { ok: true, activated: false, code: 'file-not-found', message: friendlyMessage('file-not-found') };
      }
      if (!stat.isFile()) {
        return { ok: true, activated: false, code: 'file-not-found', message: friendlyMessage('file-not-found') };
      }
      if (stat.size > MAX_LICENSE_FILE_BYTES) {
        return { ok: true, activated: false, code: 'file-too-large', message: friendlyMessage('file-too-large') };
      }

      const text = fs.readFileSync(filePath, 'utf8');
      const result = license.activateLicense(userDataDir(), text, {
        enforceProductionKey: isPackaged()
      });

      if (result.ok && result.licensed) {
        pendingActivation = result.license;
        log.info(`License activated: ${result.license.licenseId} (${result.license.customerName})`);
        return {
          ok: true,
          activated: true,
          license: {
            licenseId: result.license.licenseId,
            customerName: result.license.customerName,
            companyName: result.license.companyName
          }
        };
      }

      return {
        ok: true,
        activated: false,
        code: result.code || 'io-error',
        message: friendlyMessage(result.code, result.message)
      };
    } catch (err) {
      log.error('license-activate failed:', err);
      return { ok: false, activated: false, message: 'Something went wrong during activation. Please try again or contact support.' };
    }
  });

  ipcMain.handle('license-continue', () => {
    if (!pendingActivation || !gateContinuation) {
      return { ok: false, message: 'No pending activation.' };
    }
    const licenseInfo = pendingActivation;
    pendingActivation = null;
    const { resolve: done } = gateContinuation;
    gateContinuation = null;
    log.info(`License gate: continuing startup for ${licenseInfo.licenseId}`);
    done(true);
    return { ok: true };
  });
}

module.exports = {
  evaluateLicenseGate,
  statusPayload,
  ensureLicensedForStartup,
  dismissActivationWindow,
  registerLicenseIpcHandlers,
  friendlyMessage,
  MAX_LICENSE_FILE_BYTES
};
