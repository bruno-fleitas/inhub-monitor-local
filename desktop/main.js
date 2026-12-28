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
const ED_PARTITION = 'persist:easydocking-inhub';
const TIMEOUT_MS = 30000;
// Cada site: centro del FOS, cliente de EasyDocking y sesión de TMS propia (cada sesión del TMS
// queda en su centro logístico: Soldati = ARXCF1, Echeverría = ARXBA3).
const SITES = {
  soldati: { facility: 'ARXCF1', ed: 'meliciudad', tms: 'persist:tms-inhub', name: 'Soldati' },
  echeverria: { facility: 'ARXBA3', ed: 'meliecheverria', tms: 'persist:tms-inhub-eev', name: 'Echeverría' }
};
const siteOf = s => (SITES[s] ? s : 'soldati');
const edLoginUrl = site => ED_ORIGIN + '/' + SITES[siteOf(site)].ed + '/root/';
// Planillas de Google (solo lectura, con la sesión de Google de cada usuario)
const G_ORIGIN = 'https://docs.google.com';
const G_PARTITION = 'persist:google-inhub';
const G_SHEETS = {
  plan: '1IAK03rbhWPue9XNlfoFFgeM_43lX7KYb0dgAeSUiX9M',   // Volumen de colecta estimado OCASA (Volúmenes, curba de arribos)
  audit: '1tglNaZl4KsMSibIe72ziz3LmQ_3KXFtoSMb17CK-354'   // Auditorías de HU (Acumulado)
};

// TMS (HUs abiertas/cerradas con su último usuario y su ocupación MLF) y Back office de envíos (medidas)
const TMS_ORIGIN = 'https://tms.adminml.com';
const TMS_PARTITION = 'persist:tms-inhub';
const TMS_HOME = TMS_ORIGIN + '/fos-assembly-reports/hu-list/sales';
const BO_ORIGIN = 'https://shipping-bo.adminml.com';
const BO_PARTITION = 'persist:bo-inhub';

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
const edLogins = {}, edWorkers = {}, tmsLogins = {}, tmsWorkers = {};
let fosWorker = null;
let gLogin = null;
let boLogin = null, boWorker = null;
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
const fosEmpty = new Map(); // facility|día → cuándo dio vacío
async function fetchFosReports(site, opDay) {
  const facility = (SITES[site] || SITES.soldati).facility;
  const base = validDay(opDay) ? dayToDate(opDay) : new Date();
  const reports = [];
  // Reporte con fecha del mismo día operativo (por si se quiere sumar, p. ej. los viernes). No corta si falla.
  try { reports.push({ day: isoDay(base), data: await fosGet(reportUrl(facility, isoDay(base))), own: true }); } catch (e) { /* opcional */ }
  // Días siguientes: se recorren los 8 días que vienen y se suman los que tengan piezas (el primero
  // siempre). No corta en un día vacío: con feriados (p. ej. jueves con piezas, viernes feriado y
  // después sábado, lunes, martes...) el monitor OOT reparte los shipments en varios días.
  // Un día que dio vacío no se vuelve a pedir por 5 minutos, para no cargar al FOS.
  const d = new Date(base);
  for (let i = 0; i < 8; i++) {
    d.setDate(d.getDate() + 1);
    const day = isoDay(d), key = facility + '|' + day;
    if (i > 0 && fosEmpty.get(key) > Date.now() - 5 * 60000) continue;
    const data = await fosGet(reportUrl(facility, day));
    const total = Number(data?.summary?.totalInhub) || 0;
    if (total) fosEmpty.delete(key); else fosEmpty.set(key, Date.now());
    if (total || i === 0) reports.push({ day, data });
  }
  return { facility, fetchedAt: Date.now(), reports };
}

// Earlies pendientes: la lista «Paquetes listos para assembly» del FOS (sin HU) de cada zona y CPT,
// ordenada del último movimiento más viejo al más nuevo. Se recorre solo hasta llegar a paquetes con
// movimiento del día operativo; lo anterior al corte son earlies de días anteriores.
async function fosEarlies(site, items, cutoff) {
  const facility = SITES[siteOf(site)].facility, cut = Date.parse(cutoff);
  if (!Array.isArray(items) || !Number.isFinite(cut)) throw new Error('Pedido de earlies inválido.');
  const one = async it => {
    const found = [], seen = new Set(); let after = null, afterDate = null, page = 1, total = 0;
    for (let guard = 0; guard < 60; guard++) {
      const q = new URLSearchParams({ logisticCenterId: facility, day: String(it.day), zone: String(it.zone), cpt: String(it.cpt), logisticType: 'hub', flow: 'sales', sort: 'asc', sortBy: 'lastEventDate', size: '50' });
      if (after) { q.set('searchAfter', after); q.set('searchAfterDate', afterDate); q.set('page', String(page)); }
      const r = await fosGet(FOS_ORIGIN + '/api/monitor/packages/readyForAssembly?' + q);
      const res = Array.isArray(r?.results) ? r.results : []; total = Number(r?.size) || total;
      let stop = !res.length, fresh = 0;
      for (const x of res) {
        const id = String(x?.shipmentId || ''); if (!id || seen.has(id)) continue;
        seen.add(id); fresh++;
        const t = Date.parse(x.lastEventDate || '');
        if (t && t < cut) found.push([id, String(x.lastEventDate)]); else stop = true;
      }
      if (stop || !fresh || (total && seen.size >= total)) break;
      const last = res[res.length - 1]; after = String(last.shipmentId); afterDate = String(last.lastEventDate); page++;
    }
    return found;
  };
  // HUs de la zona y CPT (abiertas, cerradas o despachadas) con último movimiento anterior al corte:
  // sus piezas son earlies que ya tienen HU (el FOS de hoy las sigue contando).
  const hus = async it => {
    const q = new URLSearchParams({ cpt: String(it.cpt), zone: String(it.zone), flow: 'sales', logisticType: 'hub' });
    const r = await fosGet(FOS_ORIGIN + '/api/monitor/hu/facility/' + encodeURIComponent(facility) + '?' + q);
    return (Array.isArray(r?.hus) ? r.hus : []).filter(h => { const t = Date.parse(h?.lastEventDate || ''); return t && t < cut; })
      .map(h => [String(h.huId || ''), Number(h.packages) || 0, String(h.status || ''), String(h.lastEventDate || '')]);
  };
  const both = async it => ({ zone: it.zone, cpt: it.cpt, day: it.day, found: it.pend ? await one(it) : [], hus: it.hu ? await hus(it) : [] });
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (i < items.length) { const it = items[i++]; try { out.push(await both(it)); } catch (e) { if (e.message === 'SIN_SESION_FOS') throw e; out.push({ ...it, found: [], hus: [], error: e.message }); } } }));
  return { at: Date.now(), cutoff, results: out };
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
// Una sola ventana oculta para los dos sites, con una página liviana del dominio (no la aplicación
// de EasyDocking, que queda corriendo y consume): la descarga del Excel solo necesita las cookies.
async function edPage() {
  let edWorker = edWorkers.shared;
  if (!edWorker || edWorker.isDestroyed()) { edWorker = edWorkers.shared = hiddenWindow(ED_PARTITION); const w = edWorker; w.on('closed', () => { if (edWorkers.shared === w) edWorkers.shared = null; }); }
  if (!edWorker.webContents.getURL().startsWith(ED_ORIGIN)) {
    try { await withTimeout(edWorker.loadURL(ED_ORIGIN + '/robots.txt'), 45000, 'EasyDocking tardó demasiado en abrir.'); }
    catch (e) {
      await new Promise(r => setTimeout(r, 1500));
      if (!edWorker || edWorker.isDestroyed() || !edWorker.webContents.getURL().startsWith(ED_ORIGIN)) throw e;
    }
  }
  return edWorker.webContents;
}

async function fetchEasyDocking(opDay, site) {
  const wc = await edPage();
  const date = validDay(opDay) ? opDay : isoDay(new Date());
  const url = edLoginUrl(site) + 'locations/excel/' + date + '/' + date + '/xls';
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

function openEdLogin(site) {
  site = siteOf(site);
  if (edLogins[site] && !edLogins[site].isDestroyed()) { edLogins[site].focus(); return; }
  const w = edLogins[site] = new BrowserWindow({ width: 1100, height: 820, title: 'Iniciar sesión en EasyDocking ' + SITES[site].name + ' (cerrá esta ventana al terminar)', webPreferences: { partition: ED_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { if (edLogins[site] === w) edLogins[site] = null; const k = edWorkers.shared; if (k && !k.isDestroyed()) k.close(); send('live:login-closed', { source: 'ed', site }); });
  w.loadURL(edLoginUrl(site)).catch(e => send('live:status', { source: 'ed', site, ok: false, message: 'No se pudo abrir EasyDocking: ' + e.message }));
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

// ---------- TMS: HUs y MLF ----------
// Se consulta desde una página del TMS abierta en segundo plano, con la sesión del usuario.
async function tmsPage(site) {
  site = siteOf(site);
  let tmsWorker = tmsWorkers[site];
  if (!tmsWorker || tmsWorker.isDestroyed()) { tmsWorker = tmsWorkers[site] = hiddenWindow(SITES[site].tms); const w = tmsWorker; w.on('closed', () => { if (tmsWorkers[site] === w) tmsWorkers[site] = null; }); }
  if (!tmsWorker.webContents.getURL().startsWith(TMS_ORIGIN + '/')) {
    await withTimeout(tmsWorker.loadURL(TMS_HOME), 45000, 'El TMS tardó demasiado en abrir.');
    if (!tmsWorker.webContents.getURL().startsWith(TMS_ORIGIN + '/')) throw new Error('SIN_SESION_TMS');
  }
  return tmsWorker.webContents;
}
const tmsRun = async (code, ms = 120000, site = 'soldati') => {
  const wc = await tmsPage(site);
  const r = await withTimeout(wc.executeJavaScript(code, true), ms, 'El TMS tardó demasiado en responder.');
  if (r && r.error) { if (/sesi[oó]n|401|403|fetch/i.test(r.error)) { const k = tmsWorkers[siteOf(site)]; if (k && !k.isDestroyed()) k.close(); throw new Error('SIN_SESION_TMS'); } throw new Error('TMS: ' + r.error); }
  return r;
};
// Listado de HUs (estado created = abiertas, finished = cerradas). Se trae en páginas, de a 4 a la vez.
async function tmsHus(opts) {
  const caps = { created: 1500, finished: Math.min(Math.max(Number(opts?.finishedCap) || 4000, 0), 6000) };
  const want = opts?.finished ? ['created', 'finished'] : ['created'];
  return tmsRun(`(async () => {
    const U = '/fos-assembly-reports/api/bff/containers-view/search';
    const pg = async (status, off, lim) => {
      const r = await fetch(U, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pagination: { limit: lim, offset: off, total: 0, pageSelected: Math.floor(off / lim) + 1 }, sort: { by: 'created_date', type: 'desc' }, view: { status: [status], flow: 'sales' } }) });
      if (r.status === 401 || r.status === 403) throw new Error('sesión vencida');
      if (!r.ok) { let d = ''; try { d = (await r.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160); } catch (e) {} throw new Error('HTTP ' + r.status + (d ? ' · ' + d : '')); }
      const t = await r.text(); if (t.charAt(0) === '<') throw new Error('sesión vencida');
      return JSON.parse(t);
    };
    const dt = s => s && String(s).indexOf('0001') !== 0 ? s : null;
    const slim = x => { const c = x.container || {}, m = x.mouting || {}, l = x.last_event || {}; let n = m.count;
      if (n == null) { n = 0; ((x.count && x.count.children) || []).forEach(k => { n += k.count || 0; }); }
      return { h: String((c.content || {}).code || ''), z: String(c.outbound_channel || ''), n: Number(n) || 0, u: String(l.user_id || (x.users || [])[0] || ''), ut: l.date || '', pos: String((m.position || {}).name || ''), tc: c.date_created || '', tf: dt(m.finished_date) }; };
    const all = async (status, cap) => {
      const j = await pg(status, 0, 20), tot = (j.pagination && j.pagination.total) || 0, first = j.results || [];
      const step = Math.max(1, first.length || 20), items = first.map(slim), offs = [];
      for (let o = step; o < Math.min(tot, cap); o += step) offs.push(o);
      let i = 0; const run = async () => { while (i < offs.length) { const o = offs[i++]; const r = await pg(status, o, step); (r.results || []).forEach(x => items.push(slim(x))); } };
      await Promise.all([run(), run(), run(), run()]);
      return { tot, items };
    };
    try {
      const out = {};
      for (const st of ${JSON.stringify(want)}) out[st] = await all(st, ${JSON.stringify(caps)}[st]);
      return out;
    } catch (e) { return { error: e.message || String(e) }; }
  })()`, 180000, opts?.site);
}
// Ocupación MLF (%) de cada HU, leída de su página de detalle (corta la descarga apenas encuentra el dato)
async function tmsMlf(hus, site) {
  const list = (Array.isArray(hus) ? hus : []).map(String).filter(h => /^[A-Za-z0-9_-]{4,40}$/.test(h)).slice(0, 80);
  if (!list.length) return {};
  return tmsRun(`(async () => {
    const one = async h => {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 20000);
      try {
        const r = await fetch('/fos-assembly-reports/v2/hu-detail/' + encodeURIComponent(h), { credentials: 'include', signal: ac.signal });
        if (r.status === 401 || r.status === 403) throw new Error('sesión vencida');
        if (!r.ok) return null;
        const rd = r.body.getReader(), dec = new TextDecoder(); let s = '', b = 0;
        for (;;) { const o = await rd.read(); if (o.done) return null; b += o.value.length; s += dec.decode(o.value, { stream: true });
          const m = s.match(/load\\\\?":\\{[^}]*\\}/); if (m) { ac.abort(); const p = m[0].match(/percentage\\\\?":([\\d.]+)/); return p ? +p[1] : null; }
          if (b > 250000) { ac.abort(); return null; } }
      } catch (e) { if (/sesi/.test(e.message)) throw e; return null; } finally { clearTimeout(tm); }
    };
    try {
      const L = ${JSON.stringify(list)}, out = {}; let i = 0;
      const run = async () => { while (i < L.length) { const h = L[i++]; const p = await one(h); if (p != null) out[h] = p; } };
      await Promise.all([run(), run(), run(), run(), run(), run()]);
      return { map: out };
    } catch (e) { return { error: e.message || String(e) }; }
  })()`, 150000, site).then(r => r.map || {});
}
// Soldati se cierra sola al entrar. Echeverría queda abierta para elegir el centro ARXBA3
// («Estás viendo», arriba a la derecha) y se cierra a mano.
function openTmsLogin(site) {
  site = siteOf(site);
  if (tmsLogins[site] && !tmsLogins[site].isDestroyed()) { tmsLogins[site].focus(); return; }
  const auto = site === 'soldati';
  const w = tmsLogins[site] = new BrowserWindow({ width: 1100, height: 820, title: auto ? 'Iniciar sesión en TMS (se cierra sola al terminar)' : 'TMS ' + SITES[site].name + ': iniciá sesión, elegí el centro ' + SITES[site].facility + ' arriba a la derecha y cerrá esta ventana', webPreferences: { partition: SITES[site].tms, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const check = () => {
    if (w.isDestroyed() || !auto) return;
    if (w.webContents.getURL().startsWith(TMS_HOME)) { send('live:status', { source: 'tms', site, ok: true, message: 'Sesión TMS iniciada' }); setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 2500); }
  };
  w.webContents.on('did-navigate', check); w.webContents.on('did-navigate-in-page', check); w.webContents.on('did-finish-load', check);
  w.on('closed', () => { if (tmsLogins[site] === w) tmsLogins[site] = null; const k = tmsWorkers[site]; if (k && !k.isDestroyed()) k.close(); send('live:login-closed', { source: 'tms', site }); });
  w.loadURL(TMS_HOME).catch(e => send('live:status', { source: 'tms', site, ok: false, message: 'No se pudo abrir TMS: ' + e.message }));
}

// ---------- Back office de envíos: medidas y peso por shipment ----------
async function boPage() {
  if (!boWorker || boWorker.isDestroyed()) { boWorker = hiddenWindow(BO_PARTITION); boWorker.on('closed', () => { boWorker = null; }); }
  if (!boWorker.webContents.getURL().startsWith(BO_ORIGIN + '/')) {
    await withTimeout(boWorker.loadURL(BO_ORIGIN + '/robots.txt'), 45000, 'El back office tardó demasiado en abrir.');
    if (!boWorker.webContents.getURL().startsWith(BO_ORIGIN + '/')) throw new Error('SIN_SESION_BO');
  }
  return boWorker.webContents;
}
async function boDims(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(id => /^\d{6,15}$/.test(id)))].slice(0, 300);
  if (!list.length) return {};
  const wc = await boPage();
  const r = await withTimeout(wc.executeJavaScript(`(async () => {
    const re1 = /"dimensions":\\{"length":"([\\d.]+)","width":"([\\d.]+)","height":"([\\d.]+)","weight":"([\\d.]+)"\\}/;
    const re2 = /"dimensions":\\{"width":([\\d.]+),"length":([\\d.]+),"weight":([\\d.]+),"height":([\\d.]+)\\}/;
    const parse = t => { let m = re1.exec(t); if (m) return { l: +m[1], w: +m[2], h: +m[3], g: +m[4] }; m = re2.exec(t); if (m) return { w: +m[1], l: +m[2], g: +m[3], h: +m[4] }; return null; };
    const one = async id => {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 25000);
      try {
        const r = await fetch('/sauron/shipments/shipment/' + id, { credentials: 'include', signal: ac.signal });
        if (r.status === 401 || r.status === 403) throw new Error('sesión vencida');
        if (!r.ok) return null;
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', got = 0;
        for (;;) { const c = await rd.read(); if (c.done) return parse(buf); buf += dec.decode(c.value, { stream: true }); got += c.value.length;
          const p = parse(buf); if (p) { ac.abort(); return p; } if (got > 700000) { ac.abort(); return null; } }
      } catch (e) { if (/sesi|Failed to fetch/i.test(e.message)) throw new Error('sesión vencida'); return null; } finally { clearTimeout(tm); }
    };
    try {
      const L = ${JSON.stringify(list)}, out = {}; let i = 0;
      const run = async () => { while (i < L.length) { const id = L[i++]; const p = await one(id); out[id] = p || { err: 'sin datos' }; } };
      await Promise.all([run(), run(), run(), run()]);
      return { map: out };
    } catch (e) { return { error: e.message || String(e) }; }
  })()`, true), 300000, 'El back office tardó demasiado en responder.');
  if (r && r.error) { if (/sesi/i.test(r.error)) { if (boWorker && !boWorker.isDestroyed()) boWorker.close(); throw new Error('SIN_SESION_BO'); } throw new Error('Back office: ' + r.error); }
  return r.map || {};
}
function openBoLogin() {
  if (boLogin && !boLogin.isDestroyed()) { boLogin.focus(); return; }
  boLogin = new BrowserWindow({ width: 1100, height: 820, title: 'Back office de envíos: iniciá sesión y cerrá esta ventana', webPreferences: { partition: BO_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const w = boLogin;
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { if (boLogin === w) boLogin = null; if (boWorker && !boWorker.isDestroyed()) boWorker.close(); send('live:login-closed', { source: 'bo' }); });
  w.loadURL(BO_ORIGIN + '/sauron/').catch(e => send('live:status', { source: 'bo', ok: false, message: 'No se pudo abrir el back office: ' + e.message }));
}

// ---------- IPC ----------
const wrap = fn => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { return { ok: false, error: e.message || String(e), needsLogin: /^SIN_SESION/.test(e.message || '') }; }
};
ipcMain.handle('live:connect-fos', () => { openFosLogin(); return { ok: true }; });
ipcMain.handle('live:connect-ed', (_e, site) => { openEdLogin(site); return { ok: true }; });
ipcMain.handle('live:fetch-fos', wrap((site, opDay) => fetchFosReports(site, opDay)));
ipcMain.handle('live:fos-earlies', wrap((site, items, cutoff) => fosEarlies(site, items, cutoff)));
ipcMain.handle('live:fetch-ed', wrap(async (opDay, site) => {
  try { return await fetchEasyDocking(opDay, site); }
  catch (e) {
    if (/^SIN_SESION/.test(e.message)) throw e;
    await new Promise(r => setTimeout(r, 3000));   // un reintento ante demoras o cortes momentáneos
    return fetchEasyDocking(opDay, site);
  }
}));
ipcMain.handle('live:fos-get', wrap(url => {
  if (typeof url !== 'string' || !url.startsWith(FOS_ORIGIN + '/api/monitor/')) throw new Error('Dirección no permitida');
  return fosGet(url);
}));
ipcMain.handle('live:app-version', () => app.getVersion());
ipcMain.handle('live:connect-google', () => { openGoogleLogin(); return { ok: true }; });
ipcMain.handle('live:connect-tms', (_e, site) => { openTmsLogin(site); return { ok: true }; });
ipcMain.handle('live:connect-bo', () => { openBoLogin(); return { ok: true }; });
ipcMain.handle('live:tms-hus', wrap(opts => tmsHus(opts)));
ipcMain.handle('live:tms-mlf', wrap((hus, site) => tmsMlf(hus, site)));
ipcMain.handle('live:bo-dims', wrap(ids => boDims(ids)));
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
    [fosWorker, gWorker, boWorker, ...Object.values(edWorkers), ...Object.values(tmsWorkers)].forEach(w => { if (w && !w.isDestroyed()) w.close(); });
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
