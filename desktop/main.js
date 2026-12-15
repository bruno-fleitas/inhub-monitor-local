// Monitor Inhub · app de escritorio (Electron)
// Sirve el monitor web (carpeta "web") desde un servidor local 127.0.0.1 y agrega
// las consultas en vivo a FOS y EasyDocking usando la sesión de cada usuario.
// No guarda usuarios ni contraseñas: cada persona inicia sesión en las páginas reales.
const { app, BrowserWindow, ipcMain, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const http = require('node:http');

const WEB_ROOT = path.join(__dirname, 'web');
const FOS_ORIGIN = 'https://fos-oot.adminml.com';
const FOS_PARTITION = 'persist:fos-inhub';
const ED_ORIGIN = 'https://server4.easydocking.ar';
const ED_LOGIN_URL = ED_ORIGIN + '/meliciudad/root/';
const ED_PARTITION = 'persist:easydocking-inhub';
const TIMEOUT_MS = 30000;
const SITES = { soldati: { facility: 'ARXCF1' } };
// Planillas de Google (solo lectura, con la sesión de Google de cada usuario)
const G_ORIGIN = 'https://docs.google.com';
const G_PARTITION = 'persist:google-inhub';
const G_SHEETS = {
  plan: '1IAK03rbhWPue9XNlfoFFgeM_43lX7KYb0dgAeSUiX9M',   // Volumen de colecta estimado OCASA (Volúmenes, curba de arribos)
  audit: '1tglNaZl4KsMSibIe72ziz3LmQ_3KXFtoSMb17CK-354'   // Auditorías de HU (Acumulado)
};

// Puertos fijos para que el navegador interno conserve lo guardado (proyectados, planes) entre aperturas.
const PORTS = Array.from({ length: 11 }, (_, i) => 17845 + i);
let baseUrl = '';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.env': 'text/plain; charset=utf-8'
};

let mainWindow = null;
let fosLogin = null;
let edLogin = null;
let fosWorker = null;
let edWorker = null;
let gLogin = null;
let gWorker = null;
let csrfToken = '';

const pad = n => String(n).padStart(2, '0');
const isoDay = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
// Día de reporte FOS: el día siguiente, salteando domingo (misma regla que el Monitor FOS).
function nextReportDate(from) {
  const d = new Date(from); d.setDate(d.getDate() + 1);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return d;
}
const monitorUrl = () => FOS_ORIGIN + '/monitor?' + new URLSearchParams({
  selectedDay: isoDay(nextReportDate(new Date())), 'availableFlows[0]': 'sales', selectedLogisticType: 'hub'
});
const reportUrl = (facility, day) => FOS_ORIGIN + '/api/monitor/report/v2/facility/' + facility + '?' + new URLSearchParams({
  flow: 'sales', flows: 'sales', day, timestamp: String(Date.now()), logisticType: 'hub'
});

function withTimeout(promise, ms, message) {
  let t; return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); })]).finally(() => clearTimeout(t));
}
function send(channel, data) { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data); }
function hiddenWindow(partition) {
  const w = new BrowserWindow({ show: false, webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return w;
}

// ---------- servidor local del monitor (solo 127.0.0.1) ----------
function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const full = path.normalize(path.join(WEB_ROOT, rel));
      if (!full.startsWith(WEB_ROOT + path.sep)) { res.writeHead(403); return res.end(); }
      const body = await fs.readFile(full);
      const ext = path.basename(full) === '.env' ? '.env' : path.extname(full).toLowerCase();
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(404); res.end('Not Found'); }
  });
  return new Promise((resolve, reject) => {
    const tryPort = i => {
      if (i >= PORTS.length) return reject(new Error('No hay un puerto libre entre ' + PORTS[0] + ' y ' + PORTS[PORTS.length - 1]));
      server.once('error', () => tryPort(i + 1));
      server.listen(PORTS[i], '127.0.0.1', () => resolve('http://127.0.0.1:' + PORTS[i] + '/'));
    };
    tryPort(0);
  });
}

// ---------- FOS ----------
function attachFosSession() {
  const s = session.fromPartition(FOS_PARTITION);
  s.webRequest.onBeforeSendHeaders({ urls: [FOS_ORIGIN + '/*'] }, (details, cb) => {
    const h = details.requestHeaders || {};
    const k = Object.keys(h).find(n => n.toLowerCase() === 'x-csrf-token');
    if (k && h[k]) csrfToken = String(h[k]);
    cb({ requestHeaders: h });
  });
}

async function fosPage() {
  if (!fosWorker || fosWorker.isDestroyed()) { fosWorker = hiddenWindow(FOS_PARTITION); fosWorker.on('closed', () => { fosWorker = null; }); }
  const url = fosWorker.webContents.getURL();
  if (!url.startsWith(FOS_ORIGIN + '/monitor')) {
    await withTimeout(fosWorker.loadURL(monitorUrl()), TIMEOUT_MS, 'FOS tardó demasiado en cargar.');
    if (!fosWorker.webContents.getURL().startsWith(FOS_ORIGIN + '/monitor')) throw new Error('SIN_SESION_FOS');
    await new Promise(r => setTimeout(r, 1500)); // deja que la página pida su primer reporte (toma el token)
  }
  return fosWorker.webContents;
}

async function getJsonIn(wc, url, headers) {
  const r = await wc.executeJavaScript(`(async () => {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), ${TIMEOUT_MS});
    try {
      const res = await fetch(${JSON.stringify(url)}, { credentials: 'include', cache: 'no-store', headers: ${JSON.stringify(headers || {})}, signal: c.signal });
      return { status: res.status, text: await res.text() };
    } catch (e) { return { error: e.name === 'AbortError' ? 'tiempo de espera agotado' : e.message }; }
    finally { clearTimeout(t); }
  })()`, true);
  if (r.error) throw new Error(r.error);
  if (r.status === 401 || r.status === 403) throw new Error('SIN_SESION_FOS');
  if (r.status < 200 || r.status >= 300) throw new Error('FOS respondió HTTP ' + r.status);
  if (r.status === 204 || !r.text.trim()) return null;
  try { return JSON.parse(r.text); } catch { throw new Error('SIN_SESION_FOS'); }
}

async function fosGet(url) {
  let wc = await fosPage();
  const headers = { Accept: 'application/json, text/plain, */*' };
  if (csrfToken) headers['x-csrf-token'] = csrfToken;
  try { return await getJsonIn(wc, url, headers); }
  catch (e) {
    if (e.message !== 'SIN_SESION_FOS') throw e;
    // reintento con la página recargada (renueva token); si sigue fallando, falta iniciar sesión
    await withTimeout(fosWorker.loadURL(monitorUrl()), TIMEOUT_MS, 'FOS tardó demasiado en cargar.');
    if (!fosWorker.webContents.getURL().startsWith(FOS_ORIGIN + '/monitor')) throw e;
    await new Promise(r => setTimeout(r, 1500));
    wc = fosWorker.webContents; if (csrfToken) headers['x-csrf-token'] = csrfToken;
    return getJsonIn(wc, url, headers);
  }
}

// Trae los reportes de los días de CPT siguientes al día operativo hasta que uno venga vacío (máx. 7).
// opDay (YYYY-MM-DD) lo decide la página: entre las 00:00 y la hora de inicio del inhub sigue siendo el día anterior.
const validDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const dayToDate = v => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d, 12, 0, 0); };
async function fetchFosReports(site, opDay) {
  const facility = (SITES[site] || SITES.soldati).facility;
  const reports = []; let d = validDay(opDay) ? dayToDate(opDay) : new Date();
  for (let i = 0; i < 7; i++) {
    d = nextReportDate(d);
    const day = isoDay(d);
    const data = await fosGet(reportUrl(facility, day));
    const total = Number(data?.summary?.totalInhub) || 0;
    if (!total && i > 0) break;
    reports.push({ day, data });
    if (!total) break;
  }
  return { facility, fetchedAt: Date.now(), reports };
}

function openFosLogin() {
  if (fosLogin && !fosLogin.isDestroyed()) { fosLogin.focus(); return; }
  fosLogin = new BrowserWindow({ width: 1100, height: 820, title: 'Iniciar sesión en FOS', webPreferences: { partition: FOS_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const w = fosLogin;
  const check = () => {
    if (w.isDestroyed()) return;
    if (w.webContents.getURL().startsWith(FOS_ORIGIN + '/monitor')) {
      send('live:status', { source: 'fos', ok: true, message: 'Sesión FOS iniciada' });
      setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 2500);
    }
  };
  w.webContents.on('did-navigate', check); w.webContents.on('did-navigate-in-page', check); w.webContents.on('did-finish-load', check);
  w.on('closed', () => { if (fosLogin === w) fosLogin = null; if (fosWorker && !fosWorker.isDestroyed()) fosWorker.close(); send('live:login-closed', { source: 'fos' }); });
  w.loadURL(monitorUrl()).catch(e => send('live:status', { source: 'fos', ok: false, message: 'No se pudo abrir FOS: ' + e.message }));
}

// ---------- EasyDocking ----------
async function edPage() {
  if (!edWorker || edWorker.isDestroyed()) { edWorker = hiddenWindow(ED_PARTITION); edWorker.on('closed', () => { edWorker = null; }); }
  if (!edWorker.webContents.getURL().startsWith(ED_ORIGIN)) {
    // La página de EasyDocking a veces tarda en terminar de cargar. Alcanza con que esté abierta
    // en su dominio (la sesión ya está guardada), así que no se corta por una carga lenta.
    try { await withTimeout(edWorker.loadURL(ED_LOGIN_URL), 45000, 'EasyDocking tardó demasiado en abrir.'); }
    catch (e) {
      await new Promise(r => setTimeout(r, 1500));
      if (!edWorker || edWorker.isDestroyed() || !edWorker.webContents.getURL().startsWith(ED_ORIGIN)) throw e;
    }
  }
  return edWorker.webContents;
}

async function fetchEasyDocking(opDay) {
  const wc = await edPage();
  const date = validDay(opDay) ? opDay : isoDay(new Date());
  const url = ED_ORIGIN + '/meliciudad/root/locations/excel/' + date + '/' + date + '/xls';
  const r = await wc.executeJavaScript(`(async () => {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), ${TIMEOUT_MS});
    try {
      const res = await fetch(${JSON.stringify(url)}, { credentials: 'include', cache: 'no-store', signal: c.signal });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok) return { status: res.status, ct };
      const b = new Uint8Array(await res.arrayBuffer()); let s = '';
      for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
      return { status: res.status, ct, base64: btoa(s) };
    } catch (e) { return { error: e.name === 'AbortError' ? 'tiempo de espera agotado' : e.message }; }
    finally { clearTimeout(t); }
  })()`, true);
  if (r.error) throw new Error('EasyDocking: ' + r.error);
  if (r.status === 401 || r.status === 403 || /text\/html/i.test(r.ct || '')) throw new Error('SIN_SESION_ED');
  if (r.status < 200 || r.status >= 300 || !r.base64) throw new Error('EasyDocking respondió HTTP ' + (r.status || '?'));
  if (Buffer.from(r.base64.slice(0, 64), 'base64').toString('utf8').trimStart().startsWith('<')) throw new Error('SIN_SESION_ED');
  return { date, fetchedAt: Date.now(), base64: r.base64 };
}

function openEdLogin() {
  if (edLogin && !edLogin.isDestroyed()) { edLogin.focus(); return; }
  edLogin = new BrowserWindow({ width: 1100, height: 820, title: 'Iniciar sesión en EasyDocking (cerrá esta ventana al terminar)', webPreferences: { partition: ED_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const w = edLogin;
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { if (edLogin === w) edLogin = null; if (edWorker && !edWorker.isDestroyed()) edWorker.close(); send('live:login-closed', { source: 'ed' }); });
  w.loadURL(ED_LOGIN_URL).catch(e => send('live:status', { source: 'ed', ok: false, message: 'No se pudo abrir EasyDocking: ' + e.message }));
}

// ---------- Google Sheets ----------
// Se lee con la consulta "gviz" de Google en formato CSV, desde una página de docs.google.com
// abierta en segundo plano (misma sesión que la ventana de inicio de sesión). No se publica nada.
function attachGoogleSession() {
  const s = session.fromPartition(G_PARTITION);
  // Google no deja iniciar sesión desde navegadores "embebidos": se presenta como Chrome común.
  s.setUserAgent(s.getUserAgent().replace(/\s?(Electron|monitor-inhub-desktop|Monitor ?Inhub)\/\S+/gi, ''));
}
async function gPage() {
  if (!gWorker || gWorker.isDestroyed()) { gWorker = hiddenWindow(G_PARTITION); gWorker.on('closed', () => { gWorker = null; }); }
  if (!gWorker.webContents.getURL().startsWith(G_ORIGIN)) await withTimeout(gWorker.loadURL(G_ORIGIN + '/robots.txt'), TIMEOUT_MS, 'Google tardó demasiado en responder.');
  return gWorker.webContents;
}
async function googleCsv(key, params) {
  const id = G_SHEETS[key]; if (!id) throw new Error('Planilla no permitida');
  const q = new URLSearchParams({ tqx: 'out:csv', headers: '1' });
  if (params?.sheet) q.set('sheet', String(params.sheet));
  if (params?.gid) q.set('gid', String(params.gid));
  if (params?.tq) q.set('tq', String(params.tq));
  const url = G_ORIGIN + '/spreadsheets/d/' + id + '/gviz/tq?' + q;
  const wc = await gPage();
  const r = await wc.executeJavaScript(`(async () => {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 60000);
    try {
      const res = await fetch(${JSON.stringify(url)}, { credentials: 'include', cache: 'no-store', signal: c.signal });
      return { status: res.status, ct: res.headers.get('content-type') || '', url: res.url, text: await res.text() };
    } catch (e) { return { error: e.name === 'AbortError' ? 'tiempo de espera agotado' : e.message }; }
    finally { clearTimeout(t); }
  })()`, true);
  // sin sesión Google redirige al inicio de sesión (otro dominio): el fetch falla o vuelve HTML
  if (r.error) throw new Error(/fetch|network|cors/i.test(r.error) ? 'SIN_SESION_GOOGLE' : 'Google: ' + r.error);
  if (r.status === 401 || r.status === 403 || !String(r.url || '').startsWith(G_ORIGIN) || /text\/html/i.test(r.ct)) {
    if (r.status === 400 || /google-visualization|Invalid query/i.test(r.text || '')) throw new Error('La planilla rechazó la consulta (¿cambió el nombre de una hoja o columna?)');
    throw new Error('SIN_SESION_GOOGLE');
  }
  if (r.status < 200 || r.status >= 300) throw new Error('Google respondió HTTP ' + r.status);
  return r.text;
}
function openGoogleLogin() {
  if (gLogin && !gLogin.isDestroyed()) { gLogin.focus(); return; }
  gLogin = new BrowserWindow({ width: 1000, height: 780, title: 'Iniciar sesión en Google (se cierra sola al terminar)', webPreferences: { partition: G_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const w = gLogin;
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const target = G_ORIGIN + '/spreadsheets/d/' + G_SHEETS.plan;
  const check = () => {
    if (w.isDestroyed()) return;
    if (w.webContents.getURL().startsWith(target)) {
      send('live:status', { source: 'google', ok: true, message: 'Sesión Google iniciada' });
      setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 2000);
    }
  };
  w.webContents.on('did-navigate', check); w.webContents.on('did-finish-load', check);
  w.on('closed', () => { if (gLogin === w) gLogin = null; if (gWorker && !gWorker.isDestroyed()) gWorker.close(); send('live:login-closed', { source: 'google' }); });
  w.loadURL('https://accounts.google.com/ServiceLogin?' + new URLSearchParams({ continue: target + '/edit' }))
    .catch(e => send('live:status', { source: 'google', ok: false, message: 'No se pudo abrir Google: ' + e.message }));
}

// ---------- IPC ----------
const wrap = fn => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { return { ok: false, error: e.message || String(e), needsLogin: /^SIN_SESION/.test(e.message || '') }; }
};
ipcMain.handle('live:connect-fos', () => { openFosLogin(); return { ok: true }; });
ipcMain.handle('live:connect-ed', () => { openEdLogin(); return { ok: true }; });
ipcMain.handle('live:fetch-fos', wrap((site, opDay) => fetchFosReports(site, opDay)));
ipcMain.handle('live:fetch-ed', wrap(async opDay => {
  try { return await fetchEasyDocking(opDay); }
  catch (e) {
    if (/^SIN_SESION/.test(e.message)) throw e;
    await new Promise(r => setTimeout(r, 3000));   // un reintento ante demoras o cortes momentáneos
    return fetchEasyDocking(opDay);
  }
}));
ipcMain.handle('live:fos-get', wrap(url => {
  if (typeof url !== 'string' || !url.startsWith(FOS_ORIGIN + '/api/monitor/')) throw new Error('Dirección no permitida');
  return fosGet(url);
}));
ipcMain.handle('live:app-version', () => app.getVersion());
ipcMain.handle('live:connect-google', () => { openGoogleLogin(); return { ok: true }; });
ipcMain.handle('live:google-csv', wrap((key, params) => googleCsv(key, params)));

// ---------- ventana principal ----------
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 650, title: 'Monitor Inhub', backgroundColor: '#0b1321',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  mainWindow.removeMenu();
  // enlaces externos se abren en el navegador del sistema
  mainWindow.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url) && !url.startsWith(baseUrl)) shell.openExternal(url); return { action: 'deny' }; });
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) mainWindow.webContents.toggleDevTools();
    if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) mainWindow.webContents.reload();
  });
  mainWindow.loadURL(baseUrl + 'index.html');
  mainWindow.on('closed', () => {
    mainWindow = null;
    [fosWorker, edWorker, gWorker].forEach(w => { if (w && !w.isDestroyed()) w.close(); });
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(async () => {
    try { baseUrl = await startServer(); }
    catch (e) { const { dialog } = require('electron'); dialog.showErrorBox('Monitor Inhub', e.message); app.quit(); return; }
    attachFosSession();
    attachGoogleSession();
    createMainWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
