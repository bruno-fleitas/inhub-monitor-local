/* ==========================================================================
   Planillas de Google (solo en la app de escritorio)
   --------------------------------------------------------------------------
   Se leen con la sesión de Google del usuario (botón «Conectar Google»), en
   modo solo lectura, con la consulta gviz → CSV. No se publica ni se modifica
   ninguna planilla. Lo último leído queda guardado en esta PC para mostrarlo
   aunque Google no responda.
   - Volumen de colecta estimado OCASA
       · «Volúmenes»: última fecha operativa (si se repite, el último renglón,
         que es la corrección). Ciudad → Soldati · Echeverría → Echeverría.
       · «curba de arribos» / «curba de arribos Echeverria»: plan de vehículos
         por hora (Camioneta, Chasis, Semi) de cada fecha operativa.
   - Auditorías · hoja «Acumulado»: se trae ya agrupado por Google (fecha,
     estado, HU y usuario). Soldati: Site = CIU y auditores que no son de Echeverría.
     Echeverría: Site = EEV o auditor que diga «eev» o «echeverr».
   ========================================================================== */
const api = () => window.liveApi;
const LS = { volumes: 'gs_volumes', curve: site => 'gs_curve_' + site, audit: site => site === 'echeverria' ? 'gs_audit_echeverria' : 'gs_audit' };
const AUDIT_GID = '1003660660';
const CURVE_SHEETS = { soldati: 'curba de arribos', echeverria: 'curba de arribos Echeverria' };
const REFRESH_MS = 10 * 60 * 1000;

export const gs = { status: 'idle', error: '', busy: false, at: null };

const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin espacio */ } };
const emit = () => window.dispatchEvent(new CustomEvent('gsheets:update'));

export const available = () => !!api()?.googleCsv;

// CSV con comillas (RFC 4180)
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}
// "14/12/2026", "2026-12-14" o "14/12/2026 0:00:00" → "2026-12-14"
export function isoDate(v) {
  const t = String(v || '').trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  return '';
}
export const dmy = iso => iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '';
const int = v => { const n = Number(String(v ?? '').replace(/[^\d-]/g, '')); return Number.isFinite(n) ? n : 0; };
const norm = v => String(v || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

async function csv(key, params) {
  const r = await api().googleCsv(key, params);
  if (!r?.ok) { const e = new Error(r?.error || 'Error leyendo Google Sheets'); e.needsLogin = !!r?.needsLogin; throw e; }
  return parseCsv(r.data);
}

// ---------- Volúmenes → proyectado ----------
export function parseVolumes(rows) {
  const h = (rows[0] || []).map(norm), col = name => h.findIndex(x => x === name || x.startsWith(name));
  const iF = col('fecha operativa'), iC = col('ciudad'), iE = col('echeverria'), iS = col('estado'), iH = col('hora recepcion');
  if (iF < 0 || iC < 0 || iE < 0) throw new Error('La hoja «Volúmenes» no tiene las columnas Fecha operativa, Ciudad y Echeverría');
  let best = null;
  rows.slice(1).forEach((r, i) => {
    const date = isoDate(r[iF]); if (!date) return;
    if (!best || date > best.date || date === best.date) best = { date, soldati: int(r[iC]), echeverria: int(r[iE]), estado: String(r[iS] ?? '').trim(), hora: String(r[iH] ?? '').trim(), row: i + 2 };
  });
  if (!best) throw new Error('La hoja «Volúmenes» está vacía');
  return best;
}
export const volumes = () => lsGet(LS.volumes, null);

// ---------- curva de arribos → plan de vehículos ----------
export function parseCurve(rows) {
  const h = (rows[0] || []).map(norm), col = name => h.findIndex(x => x === name);
  let iF = col('fecha operativa'), iH = col('hora'), iCa = col('camioneta'), iCh = col('chasis'), iS = col('semi');
  if ([iF, iH, iCa, iCh, iS].some(i => i < 0)) { [iF, iH, iCa, iCh, iS] = [0, 1, 2, 3, 4]; }
  const dates = {};
  for (const r of rows.slice(1)) {
    const date = isoDate(r[iF]), hour = int(r[iH]); if (!date || hour < 0 || hour > 23 || String(r[iH] ?? '').trim() === '') continue;
    (dates[date] ??= {})[hour] = { camioneta: int(r[iCa]), chasis: int(r[iCh]), semi: int(r[iS]) };
  }
  const list = Object.keys(dates).sort();
  if (!list.length) throw new Error('La hoja de curva de arribos no tiene datos');
  return { dates, latest: list[list.length - 1] };
}
export const curve = site => lsGet(LS.curve(site), null);

// ---------- auditorías ----------
// Usuarios armado viene como "[ext_molinani(2712942)]" o con varios separados por coma.
export function auditUsers(v) {
  const t = String(v || '').replace(/^\s*\[|\]\s*$/g, '').trim(); if (!t) return [];
  return t.split(/\s*,\s*/).map(x => x.replace(/\s*\(\d+\)\s*$/, '').trim()).filter(Boolean);
}
const ESTADOS = ['Faltante', 'Sobrante', 'Cruzado', 'Sin manifestar'];
const estadoKey = v => { const n = norm(v); return n.startsWith('falt') ? 'Faltante' : n.startsWith('sobr') ? 'Sobrante' : n.startsWith('cruz') ? 'Cruzado' : n.startsWith('sin man') ? 'Sin manifestar' : n === 'ok' ? 'OK' : (String(v || '').trim() || 'Sin estado'); };
export function parseAudit(qEstados, qHus, qUsers) {
  const days = {}, users = {};
  const day = d => days[d] ??= { rows: 0, bip: 0, hus: 0, est: {} };
  for (const r of qEstados.slice(1)) { const d = isoDate(r[0]); if (!d) continue; const x = day(d), k = estadoKey(r[1]); x.est[k] = (x.est[k] || 0) + int(r[2]); x.rows += int(r[2]); x.bip += int(r[3]); }
  for (const r of qHus.slice(1)) { const d = isoDate(r[0]); if (d && String(r[1] || '').trim()) day(d).hus++; }
  for (const r of qUsers.slice(1)) {
    const d = isoDate(r[0]), k = estadoKey(r[2]), n = int(r[3]); if (!d || k === 'OK') continue;
    // cada renglón cuenta una sola vez (si armaron varios usuarios, va al grupo «a + b»), así el total coincide con el resumen
    const list = auditUsers(r[1]), u = list.length ? list.join(' + ') : '(sin usuario)';
    const x = ((users[d] ??= {})[u] ??= { total: 0 }); x[k] = (x[k] || 0) + n; x.total += n;
  }
  return { days, users };
}
export const audit = (site = 'soldati') => lsGet(LS.audit(site), null);
export const AUDIT_ESTADOS = ESTADOS;

// ---------- lectura ----------
export async function refresh() {
  if (!available() || gs.busy) return;
  gs.busy = true; emit();
  const errs = []; let login = false;
  const step = async (name, fn) => { try { await fn(); } catch (e) { if (e.needsLogin) login = true; else errs.push(name + ': ' + e.message); } };
  await step('Volúmenes', async () => lsSet(LS.volumes, { ...parseVolumes(await csv('plan', { sheet: 'Volúmenes' })), at: Date.now() }));
  if (!login) for (const site of ['soldati', 'echeverria']) await step('Curva ' + site, async () => lsSet(LS.curve(site), { ...parseCurve(await csv('plan', { sheet: CURVE_SHEETS[site], tq: 'select B, C, D, E, F' })), at: Date.now() }));
  const AUD_WHERE = {
    soldati: "C = 'CIU' and not (lower(Y) contains 'eev' or lower(Y) contains 'echeverr')",
    echeverria: "(upper(C) = 'EEV' or lower(Y) contains 'eev' or lower(Y) contains 'echeverr')"
  };
  for (const site of ['soldati', 'echeverria']) if (!login) await step('Auditorías ' + site, async () => {
    const where = AUD_WHERE[site];
    const q1 = await csv('audit', { gid: AUDIT_GID, tq: 'select A, M, count(C), count(V) where ' + where + ' group by A, M' });
    const q2 = await csv('audit', { gid: AUDIT_GID, tq: 'select A, D, count(C) where ' + where + ' group by A, D' });
    const q3 = await csv('audit', { gid: AUDIT_GID, tq: 'select A, Q, M, count(C) where ' + where + " and M <> 'OK' group by A, Q, M" });
    lsSet(LS.audit(site), { ...parseAudit(q1, q2, q3), at: Date.now() });
  });
  gs.busy = false; gs.at = Date.now();
  gs.status = login ? 'login' : errs.length ? 'error' : 'ok';
  gs.error = login ? 'Falta iniciar sesión en Google' : errs.join(' · ');
  emit();
}
export function connect() { api()?.connectGoogle(); }

let started = false;
export function initGoogleSheets() {
  if (started || !available()) return;
  started = true;
  api().onLoginClosed(d => { if (d?.source === 'google') setTimeout(refresh, 800); });
  api().onStatus(d => { if (d?.source === 'google' && d.ok) setTimeout(refresh, 2500); });
  refresh();
  setInterval(refresh, REFRESH_MS);
}

// Estado para mostrar en pantalla
export function statusHtml(esc = s => s) {
  const when = gs.at ? new Date(gs.at).toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : '';
  const cls = gs.busy ? 'lv-chip' : gs.status === 'ok' ? 'lv-chip ok' : gs.status === 'login' ? 'lv-chip warn' : gs.status === 'error' ? 'lv-chip bad' : 'lv-chip';
  const txt = gs.busy ? 'leyendo…' : gs.status === 'ok' ? 'conectado · ' + when : gs.status === 'login' ? 'falta iniciar sesión' : gs.status === 'error' ? esc(gs.error) : 'sin leer';
  return '<span class="' + cls + '"><b>Google Sheets</b> ' + txt + '</span>';
}
