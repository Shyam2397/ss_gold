const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getLogoPath: () => ipcRenderer.invoke('get-logo-path'),
  getLogoUrl: () => ipcRenderer.invoke('get-logo-url'),
  getCompanyDetails: () => ipcRenderer.invoke('get-company-details'),
  notifySplashBrandingReady: () => ipcRenderer.send('splash-branding-ready')
});
