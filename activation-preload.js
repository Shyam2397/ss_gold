const { contextBridge, ipcRenderer } = require('electron');

// Narrow surface for the license activation window only. The renderer can
// ask for status, trigger the native file picker + main-process activation,
// and continue after success. It cannot read license files, supply payloads,
// or influence verification.
contextBridge.exposeInMainWorld('licenseAPI', {
  getStatus: () => ipcRenderer.invoke('license-status'),
  activate: () => ipcRenderer.invoke('license-activate'),
  continue: () => ipcRenderer.invoke('license-continue')
});
