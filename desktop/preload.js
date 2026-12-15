// Puente seguro entre la página del monitor y la app de escritorio.
// Solo expone las consultas en vivo; la página no tiene acceso a Node ni a archivos.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('liveApi', {
  isDesktop: true,
  connectFos: () => ipcRenderer.invoke('live:connect-fos'),
  connectEasyDocking: () => ipcRenderer.invoke('live:connect-ed'),
  fetchFos: (site, opDay) => ipcRenderer.invoke('live:fetch-fos', site, opDay),
  fetchEasyDocking: opDay => ipcRenderer.invoke('live:fetch-ed', opDay),
  fosGet: url => ipcRenderer.invoke('live:fos-get', url),
  connectGoogle: () => ipcRenderer.invoke('live:connect-google'),
  googleCsv: (key, params) => ipcRenderer.invoke('live:google-csv', key, params),
  version: () => ipcRenderer.invoke('live:app-version'),
  onStatus: cb => { const l = (_e, d) => cb(d); ipcRenderer.on('live:status', l); return () => ipcRenderer.removeListener('live:status', l); },
  onLoginClosed: cb => { const l = (_e, d) => cb(d); ipcRenderer.on('live:login-closed', l); return () => ipcRenderer.removeListener('live:login-closed', l); }
});
