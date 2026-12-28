/* ==========================================================================
   Soldati · Monitor en vivo
   --------------------------------------------------------------------------
   Solo funciona dentro de la app de escritorio (desktop/), que expone
   window.liveApi. Fuentes:
   - FOS (fos-oot.adminml.com) · /api/monitor/report/v2/facility/ARXCF1
       bipeados = Σ summary.totalInhub de los días de CPT siguientes hasta que
       uno venga vacío (misma regla que el Monitor FOS de escritorio).
       Armado de HU por CPT/zona = cpts[].details[] de esos reportes.
   - EasyDocking · locations/excel/<hoy>/<hoy>/xls, procesado con el MISMO
       worker de "Registros descarga" (workers/registros.worker.js), así que
       aplica las mismas reglas que la carga manual (descarga + add, con
       CANT PAQUETES, sin chofer vacío, excluye horas 01 y 02).
   Las demás pestañas NO se tocan: siguen usando los CSV que se cargan a mano.
   ========================================================================== */
import { nf, pf, pct, esc } from '../core/formatters.js';
import { state } from '../core/state.js';
import { onceWorker } from '../core/workers.js';
import { huConfig } from '../core/config.js';
import { huTone, huActiveUsers, huCptRows, huSeparateAir } from '../domain/tms.js';
import { fmtDuration } from '../core/time.js';
import { volumes, audit, AUDIT_ESTADOS, dmy, statusHtml as gsStatus, connect as gsConnect, refresh as gsRefresh, available as gsAvailable } from '../core/gsheets.js';
import { copyElementImage, copyCanvasImage } from '../ui/snapshot.js';
import { vehiclePlan, vehicleBoxData, vehicleBoxHtml } from './planVsReal.js';
import { pieCard } from './mix.js';
import { masters } from '../core/config.js';

// Un mismo archivo para los dos monitores en vivo: se importa con «&site=echeverria» para Echeverría
// (cada import es una instancia aparte, con su estado, sus claves guardadas y su pestaña).
const SITE = new URL(import.meta.url).searchParams.get('site') === 'echeverria' ? 'echeverria' : 'soldati';
const SITES_CFG = {
  soldati: { facility: 'ARXCF1', name: 'Soldati', aud: 'PLO Soldati', root: 'view-live-soldati', tmsInput: 'tmsS', fc: 'fcS' },
  echeverria: { facility: 'ARXBA3', name: 'Echeverría', aud: 'EEV Echeverría', root: 'view-live-echeverria', tmsInput: 'tmsE', fc: 'fcE' }
};
const SC = SITES_CFG[SITE], FACILITY = SC.facility, NAME = SC.name;
// Busca solo dentro de la pestaña de este site (los dos monitores usan los mismos id). Afuera solo
// se buscan los campos de Resumen ejecutivo.
const GLOBAL_IDS = new Set(['tmsS', 'tmsE', 'fcS', 'fcE', 'analysisDate']);
const rootEl = () => document.getElementById(SC.root) || document.body;
const $ = id => rootEl().querySelector('#' + CSS.escape(id)) || (GLOBAL_IDS.has(id) ? document.getElementById(id) : null);
const TZ = 'America/Argentina/Buenos_Aires';
const REG_URL = './workers/registros.worker.js?v=live-1';
const LS = {
  projection: 'live_projection_' + SITE,
  interval: 'live_interval_' + SITE,
  samples: 'live_samples_' + SITE,
  adjust: 'live_adjust_' + SITE,
  hucfg: 'live_hucfg_' + SITE,
  target: 'live_target_' + SITE,     // hora de fin del inhub (velocidad necesaria)
  hist: 'live_inhub_hist_' + SITE,   // inhub neto por día operativo (para % auditado)
  mlf: 'live_mlf_' + SITE,           // ocupación MLF leída por HU { hu: [porcentaje, leído_ms] }
  dims: 'live_bo_dims',              // medidas del back office { shipment: [largo, ancho, alto, peso_g] }
  cmp: 'live_cmp_' + SITE,           // bitácora FOS vs TMS por día operativo { día: [filas] }
  cortes: 'live_cortes_' + SITE,     // rango de los cortes horarios { from, to }
  meliFos: 'live_meli_fos_' + SITE,  // Meli Air: lecturas del FOS del día operativo { day, s: [[t, etiq, en HU, cerrado]] }
  meliTms: 'live_meli_tms_' + SITE   // Meli Air: piezas por usuario y hora desde el TMS en vivo
};
const EXC_URL = './workers/exclusion.worker.js?v=live-4';

const api = () => window.liveApi;
const live = {
  started: false, timer: null, busy: false,
  fos: null, fosError: '', fosNeedsLogin: false,
  ed: null, edError: '', edNeedsLogin: false,
  lastRun: null, expanded: new Set(), groupBy: 'cptola', cptFilter: '',
  audDays: 7, audUserDay: '', audPieDay: '',
  tms: null, tmsError: '', tmsNeedsLogin: false, tmsBusy: false, tmsPaused: false,
  mlfVer: 'm84', mlfEst: 'all', mlfQ: ''
};

// ---------- utilidades ----------
// Lo guardado se lee del disco una sola vez y queda en memoria (antes se volvía a leer y convertir en
// cada cálculo; con un archivo de exclusión grande eso trababa la app). Solo este monitor escribe sus claves.
const MEM = new Map();
const lsGet = (k, d) => {
  if (MEM.has(k)) { const v = MEM.get(k); return v === undefined ? d : v; }
  let v; try { const raw = localStorage.getItem(k); v = raw === null ? undefined : JSON.parse(raw); } catch { v = undefined; }
  MEM.set(k, v); return v === undefined ? d : v;
};
const lsSet = (k, v) => { MEM.set(k, v); try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento */ } };
const hora = iso => new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: TZ });
const fecha = iso => new Date(iso).toLocaleDateString('es-AR', { timeZone: TZ });
const fechaHora = iso => iso ? new Date(iso).toLocaleString('es-AR', { hourCycle: 'h23', timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
const N = v => v == null || !Number.isFinite(Number(v)) ? '—' : nf.format(Math.round(Number(v)));
const P = v => v == null || !Number.isFinite(Number(v)) ? '—' : pf.format(Number(v)) + '%';
const sum = (a, f) => a.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const tone = v => v == null ? '' : v >= 95 ? 'lv-good' : v >= 80 ? 'lv-warn' : 'lv-bad';
const aging = iso => { if (!iso) return ''; const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000)); return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'; };

// Proyectado: el escrito a mano para el día operativo; si no, el último de la hoja «Volúmenes»
// (Ciudad); si no, el del Resumen ejecutivo.
function projInfo() {
  const m = lsGet(LS.projection, null);
  if (m && typeof m === 'object' && m.day === opDay() && Number(m.v) > 0) return { v: Number(m.v), src: 'escrito a mano', manual: true };
  const vol = volumes();
  if (vol?.[SITE] > 0) return { v: vol[SITE], src: 'hoja Volúmenes · ' + dmy(vol.date) + (vol.estado ? ' · ' + vol.estado : '') + (vol.hora ? ' ' + vol.hora : '') };
  const fc = Number($(SC.fc)?.value) || 0;
  return { v: fc, src: fc ? 'Resumen ejecutivo' : 'sin proyectado' };
}
function projection() { return projInfo().v; }
// Hora de fin del inhub: la de esta pestaña; si no se cambió, la de Operación (22:00 por defecto)
const validHHMM = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '');
function targetTime() { const t = lsGet(LS.target, ''); return validHHMM(t) ? t : state.config.speedTargetTime?.[SITE] || '22:00'; }
// Horas que faltan hasta una hora del día operativo (si la hora es anterior al inicio del inhub,
// es de la madrugada siguiente: p. ej. 05:00). Si ya pasó, da negativo (no hay más tiempo ese día).
function hoursUntil(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number), [y, mo, d] = opDay().split('-').map(Number);
  const end = new Date(y, mo - 1, d + ((h || 0) < adj().startHour ? 1 : 0), h || 0, m || 0, 0);
  return (end - Date.now()) / 3600000;
}

// ---------- día operativo ----------
// El día operativo arranca a la hora de inicio del inhub (default 09:00) y dura hasta esa hora del día
// siguiente: entre las 00:00 y las 09:00 se sigue mostrando la operación del día anterior.
const isoOf = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
function opDay() {
  const a = lsGet(LS.adjust, {}) || {}, st = Number.isInteger(a.startHour) ? a.startHour : 9;
  const d = new Date(); if (d.getHours() < st) d.setDate(d.getDate() - 1);
  return isoOf(d);
}
const opDayLabel = () => { const [y, m, d] = opDay().split('-'); return d + '/' + m; };

// ---------- ajuste del inhub (excluir post CPT) ----------
// Inicio del inhub, MELI Air y modo del archivo: se guardan siempre.
// Cantidad manual y archivo: valen para el día operativo en que se cargaron.
let excFile = null; // último archivo cargado (para recalcular si cambia la hora de inicio o el modo)
// Un TMS sin ingresos del día operativo es de otro día: con él «días anteriores» sería todo el archivo
// (pasó con el TMS de ayer: restaba 310.755 piezas y dejaba el monitor en 0). No se usa.
const excValid = c => !c || c.mode === 'todos' || ((c.dentro || 0) + (c.antes || 0) + (c.post00 || 0)) > 0;
const excRejectMsg = name => 'El TMS «' + name + '» no tiene ingresos del día operativo ' + opDay().split('-').reverse().join('/') + ': es de otro día, no se usa para excluir. Cargá el TMS de hoy.';
function adj() {
  const a = lsGet(LS.adjust, {}) || {}, day = opDay(), same = a.day === day;
  if (same && a.csv && !excValid(a.csv)) { live.excRejected = a.csv.fileName; a.csv = null; lsSet(LS.adjust, a); }
  return { startHour: Number.isInteger(a.startHour) ? a.startHour : 9, huStart: Number.isInteger(a.huStart) ? a.huStart : 0, excludeAir: a.excludeAir !== false, fileMode: ['fuera', 'horario', 'todos'].includes(a.fileMode) ? a.fileMode : 'fuera',
    huAllDays: a.huAllDays === true, feOff: a.feOff === true, fosSel: same && Array.isArray(a.fosSel) ? a.fosSel : null, fosSeen: same && Array.isArray(a.fosSeen) ? a.fosSeen : null,
    manual: same ? Math.max(0, Number(a.manual) || 0) : 0, csv: same ? a.csv || null : null };
}
function saveAdj(patch) {
  const a = lsGet(LS.adjust, {}) || {}, day = opDay();
  const base = a.day === day ? a : { startHour: a.startHour, huStart: a.huStart, excludeAir: a.excludeAir, fileMode: a.fileMode, huAllDays: a.huAllDays, feOff: a.feOff };
  lsSet(LS.adjust, { ...base, ...patch, day });
}
const isAirZone = z => /_A$/i.test(String(z || '').trim());
// Shipments del archivo que se restan del bipeado (sin los de MELI Air si MELI Air ya se excluye entero)
// Con los earlies automáticos del FOS activos, los de días anteriores del archivo no se restan (los toma el FOS).
const feOwnsAnt = () => !adj().feOff && !!adj().csv && adj().csv.antCount != null;
function csvExcl() {
  const a = adj(), c = a.csv; if (!c) return 0;
  const skipAnt = feOwnsAnt();
  const base = (c.count || 0) - (skipAnt ? c.antCount || 0 : 0);
  if (!c.byZone || !a.excludeAir) return Math.max(0, base);
  let air = 0; for (const [z, v] of Object.entries(c.byZone)) if (isAirZone(z)) air += (v.total || 0) - (skipAnt ? v.antTotal || 0 : 0);
  return Math.max(0, base - air);
}
const excluded = () => adj().manual + csvExcl() + feExcl();
// ---------- Earlies pendientes del FOS (automático) ----------
// Lista «Paquetes listos para assembly» (sin HU) de cada zona y CPT con pendientes: los paquetes con último
// movimiento anterior al inicio del día operativo son earlies de días anteriores y se restan, por zona,
// del bipeado y del Control HU. Los que ya están en el archivo de exclusión no se cuentan dos veces.
// Los earlies que ya tienen HU o están despachados no figuran ahí: para esos sigue el TMS.
const FE_EVERY = 5 * 60000;
// Corte = día operativo a la hora de «Armado de HU desde» (00:00 por defecto): early = de días anteriores.
// Lo que entró entre las 00:00 y el inicio del inhub del mismo día no es early (eso lo maneja el archivo).
function feCut() { const [y, m, d] = opDay().split('-').map(Number); return new Date(y, m - 1, d, huStartHour(), 0, 0).getTime(); }
let feMemo = null;
function feData() {
  const f = live.fe, a = adj(); if (!f || f.day !== opDay() || a.feOff || f.cut !== feCut()) return null;
  const days = new Set(fosReps().map(r => r.day)), dk = [...days].join(',');
  if (feMemo && feMemo.f === f && feMemo.c === a.csv && feMemo.air === a.excludeAir && feMemo.dk === dk) return feMemo.v;
  const ex = new Set(feOwnsAnt() ? [] : a.csv?.exIds || []), byZone = {}, byDay = {}, byKey = {}, huKey = {}; let n = 0, air = 0, dup = 0;
  for (const [id, v] of f.ids) {
    if (v.day && !days.has(v.day)) continue; // solo los días tildados en «Días del FOS»
    if (ex.has(id)) { dup++; continue; }
    byZone[v.zone] = (byZone[v.zone] || 0) + 1; n++;
    const kk = feKey(v.day, v.zone, v.cpt); byKey[kk] = (byKey[kk] || 0) + 1;
    const d = v.t ? new Date(v.t).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }) : '?'; byDay[d] = (byDay[d] || 0) + 1;
    if (isAirZone(v.zone)) air++;
  }
  // earlies con HU: piezas de HUs con último movimiento de días anteriores
  const huZone = {}; let hN = 0, hAir = 0, hCount = 0;
  for (const h of f.hus || []) {
    if (h.day && !days.has(h.day)) continue;
    const z = (huZone[h.zone] ||= { ab: 0, ce: 0 }); if (h.open) z.ab += h.n; else z.ce += h.n;
    const hk = (huKey[feKey(h.day, h.zone, h.cpt)] ||= { ab: 0, ce: 0 }); if (h.open) hk.ab += h.n; else hk.ce += h.n;
    hN += h.n; hCount++; if (isAirZone(h.zone)) hAir += h.n;
    const d = h.t ? new Date(h.t).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }) : '?'; byDay[d] = (byDay[d] || 0) + h.n;
  }
  const v = { n, air, byZone, byDay, byKey, huKey, dup, at: f.at, errors: f.errors, huZone, hN, hAir, hCount };
  feMemo = { f, c: a.csv, air: a.excludeAir, dk, v }; return v;
}
// Export para validar: un renglón por shipment excluido, con de dónde sale y por qué.
function exportEarlies() {
  const fmt = t => t ? new Date(t).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '') : '';
  const WHY = { anterior: 'Early (día anterior)', antes: 'Antes de la hora de inicio', post00: 'Después de las 00:00', todos: 'Archivo completo' };
  const a = adj(), ex = new Set(a.csv?.exIds || []), rows = [];
  const fe = live.fe && live.fe.day === opDay() && !a.feOff ? live.fe : null;
  const own = feOwnsAnt(), exD = own ? new Set() : ex;
  if (fe) for (const [id, v] of fe.ids) rows.push([id, 'FOS (sin HU)', 'Early (día anterior)', v.zone, v.cpt ? fmt(Date.parse(v.cpt)) : '', v.day || '', fmt(v.t), '', 'Pendiente de HU', 1, exD.has(id) ? 'Ya contado en el archivo' : 'Sí', isAirZone(v.zone) ? 'Sí' : 'No']);
  if (fe) for (const h of fe.hus || []) rows.push(['HU ' + h.hu, 'FOS (HU)', 'Early con HU (día anterior)', h.zone, h.cpt ? fmt(Date.parse(h.cpt)) : '', h.day || '', fmt(h.t), '', h.st, h.n, 'Sí', isAirZone(h.zone) ? 'Sí' : 'No']);
  const feIds = fe ? fe.ids : new Map();
  if (live.excRows && a.csv) for (const [id, zone, st, why, tmin] of live.excRows) rows.push([id, 'TMS (' + (a.csv.fileName || 'archivo') + ')', WHY[why] || why, zone, '', '', '', fmt(tmin != null ? tmin * 60000 : null), st, 1, own && why === 'anterior' ? 'No (los de días anteriores los toma el FOS)' : feIds.has(id) ? 'Sí (también en FOS)' : 'Sí', isAirZone(zone) ? 'Sí' : 'No']);
  else if (a.csv?.exIds) for (const id of a.csv.exIds) rows.push([id, 'TMS (' + (a.csv.fileName || 'archivo') + ')', 'Excluido por archivo (volvé a cargarlo para ver el detalle)', '', '', '', '', '', '', 1, feIds.has(id) ? 'Sí (también en FOS)' : 'Sí', '']);
  if (!rows.length) { alert('No hay shipments excluidos para exportar en este día operativo.'); return; }
  const head = ['Shipment / HU', 'Origen', 'Motivo', 'Zona', 'CPT', 'Día reporte FOS', 'Último movimiento (FOS)', 'Ingreso inhub (TMS)', 'Estado', 'Piezas', 'Se resta', 'MELI Air'];
  const q = v => { const x = String(v ?? ''); return /[;"\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
  const csv = '\uFEFF' + [head, ...rows].map(r => r.map(q).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const l = document.createElement('a'); l.href = url; l.download = 'earlies_' + SITE + '_' + opDay() + '.csv';
  document.body.appendChild(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function feExcl() { const f = feData(); return f ? Math.max(0, f.n + f.hN - (adj().excludeAir ? f.air + f.hAir : 0)) : 0; }
async function refreshEarlies(force) {
  if (!api()?.fosEarlies || adj().feOff || live.feBusy || !live.fos) return;
  if (!force && live.fe && live.fe.day === opDay() && live.fe.cut === feCut() && Date.now() - live.fe.at < FE_EVERY) return;
  const items = [], day = opDay();
  for (const r of fosReps()) for (const g of r.data?.cpts || []) for (const d of g.details || []) {
    const pend = (Number(d.totalInhub) || 0) - (Number(d.processed) || 0), proc = Number(d.processed) || 0, cpt = d.cpt || g.cpt;
    const t = Date.parse(cpt || ''); if ((pend <= 0 && proc <= 0) || !d.zone || !t) continue;
    items.push({ day: r.day, zone: d.zone, cpt: new Date(t).toISOString().replace('.000Z', 'Z'), pend: pend > 0, hu: proc > 0 });
  }
  live.feBusy = true;
  const cut = feCut(), r = await api().fosEarlies(SITE, items, new Date(cut).toISOString());
  live.feBusy = false;
  if (r.ok) {
    const ids = new Map();
    for (const x of r.data.results || []) for (const [id, t] of x.found || []) if (!ids.has(id)) ids.set(id, { zone: x.zone, t: Date.parse(t) || null, cpt: x.cpt, day: x.day });
    const seenHu = new Set(), hus = [];
    for (const x of r.data.results || []) for (const [hu, n, st, t] of x.hus || []) { if (!hu || seenHu.has(hu)) continue; seenHu.add(hu); hus.push({ hu, n, st, open: /open/i.test(st), t: Date.parse(t) || null, zone: x.zone, cpt: x.cpt, day: x.day }); }
    live.fe = { day, cut, at: r.data.at, ids, hus, items: items.length, errors: (r.data.results || []).filter(x => x.error).length }; live.feError = '';
  } else live.feError = r.error;
  paint();
}
// Descuento por zona para el Control HU y el detalle: { inhub, processed, closed }
// Reparte las exclusiones entre los renglones del FOS sin repetirlas. Una misma zona aparece en varios
// días (y a veces CPT): antes cada renglón restaba la exclusión completa de la zona, y con varios días
// tildados los earlies se restaban dos o más veces en el proceso. Ahora los earlies del FOS van al
// renglón exacto (día, zona y CPT) y lo del archivo se descuenta una sola vez por zona.
const feKey = (day, zone, cpt) => { const t = Date.parse(cpt || ''); return day + '|' + String(zone || '').trim() + '|' + (t ? new Date(t).toISOString().replace('.000Z', 'Z') : ''); };
function makeExcl() {
  const fd = feData(), z0 = adj().csv?.byZone || {}, sk = feOwnsAnt(), rem = new Map();
  const csvZ = zone => { if (!rem.has(zone)) { const z = z0[zone]; { const ab = z ? (z.ab || 0) - (sk ? z.antAb || 0 : 0) : 0, ce = z ? (z.ce || 0) - (sk ? z.antCe || 0 : 0) : 0, et = z ? (z.et || 0) - (sk ? z.antEt || 0 : 0) : 0; rem.set(zone, z ? { ab, ce, pe: Math.max(0, et - ab - ce) } : null); } } return rem.get(zone); };
  return (rep, g, d) => {
    const et0 = Number(d.totalInhub) || 0, pr0 = Number(d.processed) || 0, ce0 = Number(d.totalClosed) || 0, k = feKey(rep.day, d.zone, d.cpt || g.cpt);
    const fp = fd?.byKey?.[k] || 0, fh = fd?.huKey?.[k] || { ab: 0, ce: 0 };
    let inhub = fp + fh.ab + fh.ce, processed = fh.ab + fh.ce, closed = fh.ce;
    const z = csvZ(String(d.zone || '').trim());
    if (z) { // lo del archivo: hasta lo que queda en este renglón (cerrado, abierto, pendiente) y se descuenta de la zona
      const avCe = Math.max(0, ce0 - closed), avAb = Math.max(0, (pr0 - ce0) - (processed - closed)), avPe = Math.max(0, (et0 - pr0) - (inhub - processed));
      const ce = Math.min(z.ce, avCe), ab = Math.min(z.ab, avAb), pe = Math.min(z.pe, avPe);
      z.ce -= ce; z.ab -= ab; z.pe -= pe;
      inhub += ce + ab + pe; processed += ce + ab; closed += ce;
    }
    return { inhub, processed, closed };
  };
}
function zoneExcl(zone) {
  const z = adj().csv?.byZone?.[zone], fd = feData(), f = fd?.byZone?.[zone] || 0, h = fd?.huZone?.[zone];
  if (!z && !f && !h) return null;
  const sk = feOwnsAnt() && z, et = z ? (z.et || 0) - (sk ? z.antEt || 0 : 0) : 0, ab = z ? (z.ab || 0) - (sk ? z.antAb || 0 : 0) : 0, ce = z ? (z.ce || 0) - (sk ? z.antCe || 0 : 0) : 0;
  return { inhub: et + f + (h ? h.ab + h.ce : 0), processed: ab + ce + (h ? h.ab + h.ce : 0), closed: ce + (h ? h.ce : 0) };
}
// Bipeado neto = FOS − MELI Air (si está excluido) − exclusiones manuales/archivo
function bipNeto(s) { if (!s) return null; return Math.max(0, s.bipeados - (adj().excludeAir ? s.meliAir : 0) - excluded()); }
// Paquetes de EasyDocking desde la hora de inicio del inhub
function edFrom(r) {
  const st = adj().startHour, by = r?.byHour || [], vh = r?.vehiclesByHour || [];
  let pk = 0, veh = 0, prevPk = 0, prevVeh = 0;
  for (let h = 0; h < 24; h++) { if (h >= st) { pk += by[h] || 0; veh += vh[h]?.veh || 0; } else { prevPk += by[h] || 0; prevVeh += vh[h]?.veh || 0; } }
  return { pk, veh, prevPk, prevVeh };
}
// Hora desde la que se arma HU («Armado de HU desde», 00:00 por defecto): lo ingresado entre esa hora y el
// inicio del inhub se resta del bipeado pero sigue contando en el Control HU, como en el monitor por CSV.
function huStartHour() { return Math.min(adj().huStart, adj().startHour); }
async function procesarExclusion(file) {
  const info = $('lvAdjInfo'); if (info) info.textContent = 'Leyendo ' + file.name + '…';
  try {
    const st = adj().startHour, hs = huStartHour();
    const r = await onceWorker(EXC_URL, { type: 'PROCESS_EXCLUSION', file, day: opDay(), startHour: st, huStartHour: hs, mode: adj().fileMode }, p => { if (info) info.textContent = 'Leyendo ' + file.name + '… ' + Math.round(p * 100) + '%'; });
    if (!excValid(r)) { live.excRejected = file.name; if (info) info.textContent = '⚠ ' + excRejectMsg(file.name); paint(); return; }
    live.excRejected = '';
    excFile = file; live.excRows = r.exRows || null;
    saveAdj({ csv: { exIds: r.exIds || null, antCount: r.antCount, count: r.count, mode: r.mode, fileName: r.fileName, startHour: st, day: r.day, unicos: r.unicos, antes: r.antes, post00: r.post00, times: r.times, dentro: r.dentro, anteriores: r.anteriores, sinFecha: r.sinFecha, byZone: r.byZone, sinZona: r.sinZona, huStart: r.huStart, huKeep: r.huKeep, at: Date.now() } });
  } catch (e) { if (info) info.textContent = '⚠ ' + e.message; return; }
  paint();
}
// El CSV de TMS de Soldati cargado en Resumen ejecutivo sirve como archivo de exclusión:
// trae la hora de ingreso de cada shipment, así que se excluye lo de antes de la hora de inicio
// y lo de después de las 00:00 (modo «fuera del horario»). Se usa solo si ese día no hay otro archivo.
const tmsFile = () => state.sites[SITE]?.files?.tms || null;
const tmsKey = () => { const f = tmsFile(); return f ? f.name + '|' + f.size + '|' + f.lastModified : ''; };
function usarTmsResumen(manual) {
  const f = tmsFile();
  if (!f) { if (manual) alert('Primero cargá el CSV de TMS de ' + NAME + ' en Resumen ejecutivo (no hace falta procesarlo).'); return; }
  live.autoTms = tmsKey();
  if (adj().fileMode === 'todos') saveAdj({ fileMode: 'fuera' });
  const sel = $('lvExcMode'); if (sel) sel.value = adj().fileMode;
  procesarExclusion(f);
}
function autoTmsResumen() {
  const k = tmsKey(); if (!k || live.autoTms === k || adj().csv) return;
  usarTmsResumen(false);
}
function adjInfoText() {
  const a = adj(), c = a.csv, parts = [], hh = h => String(h).padStart(2, '0') + ':00';
  if (a.manual) parts.push('Cantidad manual: ' + N(a.manual));
  if (c) {
    if (c.mode === 'fuera' || c.mode === 'horario') {
      const ant = c.mode === 'fuera';
      parts.push('Archivo «' + esc(c.fileName) + '»: ' + N(c.count) + ' shipments fuera del inhub del ' + opDayLabel() + ' (' + (ant ? N(c.anteriores) + ' de días anteriores / earlies, ' : '') + N(c.antes) + ' antes de las ' + hh(c.startHour) + ' y ' + N(c.post00) + ' después de las 00:00)' +
        ' · quedan ' + N(c.dentro) + ' dentro del horario' + (!ant && c.anteriores ? ', ' + N(c.anteriores) + ' de días anteriores (no excluidos)' : '') + (c.sinFecha ? ', ' + N(c.sinFecha) + ' sin fecha de ingreso (no excluidos)' : ''));
      if (c.startHour !== a.startHour) parts.push('⚠ el archivo se calculó con inicio ' + hh(c.startHour) + '; volvé a cargarlo');
    } else parts.push('Archivo «' + esc(c.fileName) + '»: se excluyen sus ' + N(c.count) + ' shipments');
    if (c.byZone) {
      let et = 0, ab = 0, ce = 0; const sk = feOwnsAnt(); for (const [z, v] of Object.entries(c.byZone)) { if (a.excludeAir && isAirZone(z)) continue; et += v.et - (sk ? v.antEt || 0 : 0); ab += v.ab - (sk ? v.antAb || 0 : 0); ce += v.ce - (sk ? v.antCe || 0 : 0); }
      parts.push('en el Control HU se descuentan ' + N(et) + ' etiquetados (' + N(ab) + ' en HU abierta, ' + N(ce) + ' en HU cerrada, ' + N(et - ab - ce) + ' pendientes)' +
        (c.huStart != null ? '; el armado de HU cuenta desde las ' + hh(c.huStart) + (c.huKeep ? ', así que ' + N(c.huKeep) + ' ingresados entre las ' + hh(c.huStart) + ' y las ' + hh(c.startHour) + ' siguen en el Control HU' : '') : ''));
      if (c.huStart != null && c.huStart !== huStartHour()) parts.push('⚠ «Armado de HU desde» cambió a las ' + hh(huStartHour()) + '; volvé a cargar el archivo');
      if (c.huStart == null) parts.push('⚠ archivo cargado con una versión anterior: volvé a cargarlo para que el Control HU cuente desde el inicio del armado de HU');
    }
  }
  // piezas del resumen del FOS que no están en ninguna zona/CPT del detalle: cuentan en el bipeado
  // (que sale del total del resumen) pero no en ningún CPT del proceso
  { const reps = fosReps(); let det = 0; for (const r of reps) for (const g of r.data?.cpts || []) for (const d of g.details || []) det += Number(d.totalInhub) || 0;
    const gap = sum(reps, repTot) - det;
    if (reps.length && Math.abs(gap) >= 1) parts.push('<b class="lv-warn-txt">' + N(gap) + ' piezas del total del FOS no tienen zona/CPT en el detalle</b>: cuentan en el bipeado pero no en ningún CPT del proceso'); }
  const fe = feData();
  if (!a.feOff) parts.push(fe ? '<b>Earlies del FOS (automático): ' + N(feExcl()) + '</b> = ' + N(fe.n) + ' sin HU + ' + N(fe.hN) + ' en ' + N(fe.hCount) + ' HUs de días anteriores' + (Object.keys(fe.byDay).length ? ' (' + Object.entries(fe.byDay).sort().map(([d, n]) => d + ': ' + N(n)).join(' · ') + ')' : '') + ' · paquetes y HUs con último movimiento antes de las ' + hh(huStartHour()) + ' del ' + opDayLabel() + (c && c.antCount != null && c.antCount ? ' · los ' + N(c.antCount) + ' de días anteriores del archivo no se restan (los toma el FOS)' : c && c.antCount == null && c.anteriores ? ' · ⚠ volvé a cargar el archivo para no restar dos veces los de días anteriores' : '') + (fe.dup ? ' · ' + N(fe.dup) + ' ya estaban en el archivo' : '') + ' · leído ' + new Date(fe.at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }) + (fe.errors ? ' · ⚠ ' + fe.errors + ' zonas sin respuesta' : '') : live.feBusy ? 'Earlies pendientes del FOS: leyendo…' : live.feError ? '⚠ Earlies pendientes del FOS: ' + esc(live.feError) : 'Earlies pendientes del FOS: se leen con la próxima actualización');
  const s = fosSummary(), air = a.excludeAir && s ? s.meliAir : 0;
  if (a.excludeAir) parts.unshift('MELI Air: ' + (s ? N(air) : '—') + ' (zonas _A)');
  return '<b>Día operativo ' + opDayLabel() + '</b> (hasta las ' + hh(a.startHour) + ' del día siguiente) · ' +
    (parts.length ? '<b>Total a excluir de los bipeados FOS: ' + N(excluded() + air) + '</b> · ' + parts.join(' · ') : 'Sin exclusiones cargadas para este día.') + (live.excRejected && !c ? ' <b class="lv-warn-txt">⚠ ' + esc(excRejectMsg(live.excRejected)) + '</b>' : '') + (c && fosReps().length && excluded() > 0.5 * sum(fosReps(), repTot) ? ' <b class="lv-warn-txt">⚠ Se excluye más de la mitad de lo bipeado del FOS: revisá que el archivo sea el TMS de hoy.</b>' : '');
}

// Inhub neto (FOS − MELI Air − exclusiones) del día operativo, para el % auditado de la Auditoría PLO
function saveInhubHist(s) {
  const h = lsGet(LS.hist, {}) || {}, n = bipNeto(s); if (n == null) return;
  h[opDay()] = n;
  const keep = Object.keys(h).sort().slice(-90); const out = {}; for (const k of keep) out[k] = h[k];
  lsSet(LS.hist, out);
}

// ---------- velocidad real (muestras de bipeados) ----------
// Cada lectura guarda el bipeado y MELI Air de cada día de reporte (d), así se pueden marcar o desmarcar
// «Días del FOS» sin perder la velocidad.
const repTot = r => Number(r.data?.summary?.totalInhub) || 0;
const repAir = r => sum(r.data?.cpts || [], g => sum(g.details || [], d => isAirZone(d.zone) ? d.totalInhub : 0));
function addSample() {
  const all = live.fos?.reports || [], reps = all.filter(r => !r.own); if (!reps.length) return;
  const bipeados = sum(reps, repTot), air = sum(reps, repAir);
  const dm = {}; for (const r of all) dm[r.day] = [repTot(r), repAir(r)];
  let s = lsGet(LS.samples, []); const now = Date.now();
  if (!Array.isArray(s)) s = [];
  const last = s[s.length - 1];
  if (last && bipeados < last.b) s = [];           // bajó el total: cambió el día → reinicia
  s.push({ t: now, b: bipeados, a: air || 0, d: dm });
  s = s.filter(x => now - x.t <= 12 * 3600000);  // 12 h: alcanza para congelar la velocidad pasada la medianoche
  lsSet(LS.samples, s);
}
// Velocidad real = crecimiento del bipeado en ~la última hora.
// - Solo con lecturas dentro del inhub del día operativo (desde la hora de inicio hasta las 00:00):
//   después de las 00:00 todo lo bipeado es post 00 hs, así que queda la de la última hora antes del corte.
// - Se restan los shipments del archivo de exclusión bipeados dentro de esa ventana (por su hora de ingreso).
function opWindow() {
  const [y, m, d] = opDay().split('-').map(Number), st = adj().startHour;
  return { from: new Date(y, m - 1, d, st, 0, 0).getTime(), to: new Date(y, m - 1, d + 1, 0, 0, 0).getTime() };
}
function realSpeedInfo() {
  let s = lsGet(LS.samples, []); if (!Array.isArray(s)) return null;
  const w = opWindow(), now = Date.now(), frozen = now >= w.to;
  s = s.filter(x => x.t >= w.from && x.t < w.to); if (s.length < 2) return null;
  const last = s[s.length - 1]; if (!frozen && now - last.t > 10 * 60000) return null;
  const target = last.t - 3600000;
  let base = s[0]; for (const x of s) if (x.t <= target) base = x;
  const hrs = (last.t - base.t) / 3600000;
  if (hrs < 0.25) return null;
  const sel = fosReps().map(r => r.day), noAir = adj().excludeAir;
  const val = (x, k) => (x.d[k]?.[0] || 0) - (noAir ? (x.d[k]?.[1] || 0) : 0);
  // shipments del archivo bipeados dentro de la ventana medida
  const times = adj().csv?.times || []; let ex = 0;
  if (times.length) { const lo = base.t / 60000, hi = last.t / 60000; for (const t of times) { if (t > hi) break; if (t > lo) ex++; } }
  if (!last.d) return { speed: Math.max(0, (last.b - base.b - ex) / hrs), frozen, excl: ex, until: last.t };
  // Cada día del FOS se mide desde la primera lectura en que apareció dentro de la ventana: un día
  // que se suma recién (p. ej. los días después de un feriado) no cuenta todas sus piezas como
  // bipeadas en la última hora (eso daba velocidades falsas como 90.000 pzs/h).
  let speed = 0;
  for (const k of sel) {
    if (last.d[k] == null) continue;
    const from = s.find(x => x.t >= base.t && x.d && x.d[k] != null); if (!from) continue;
    const h = (last.t - from.t) / 3600000; if (h < 0.25) continue;
    speed += (val(last, k) - val(from, k)) / h;
  }
  return { speed: Math.max(0, speed - ex / hrs), frozen, excl: ex, until: last.t };
}
function realSpeed() { const r = realSpeedInfo(); return r ? r.speed : null; }

// ---------- datos FOS ----------
// Días de reporte del FOS que se suman. Por defecto, todos los días siguientes con piezas (un viernes:
// sábado + domingo + lunes, porque lo que sale el lunes figura en el reporte del lunes). Se pueden
// marcar a mano para el día operativo, incluido el reporte con fecha del mismo día.
// Con días elegidos a mano, un día nuevo que aparece después (p. ej. el FOS reparte por feriados) se suma solo.
function fosReps() {
  const r = live.fos?.reports || [], a = adj(), sel = a.fosSel, seen = a.fosSeen;
  return sel ? r.filter(x => sel.includes(x.day) || (!x.own && seen && !seen.includes(x.day))) : r.filter(x => !x.own);
}
function mainRep() { const r = (live.fos?.reports || []).filter(x => !x.own); return r.find(x => repTot(x) > 0) || r[0] || null; }
const DOW = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const dayLbl = day => DOW[new Date(day + 'T12:00:00').getDay()] + ' ' + day.slice(8, 10) + '/' + day.slice(5, 7);
function fosSummary() {
  const reps = fosReps(); if (!reps.length) return null;
  const S = k => sum(reps, r => k(r.data?.summary || {}));
  const main = (mainRep() || reps[0]).data?.summary || {};
  return {
    meliAir: sum(reps, r => sum(r.data?.cpts || [], g => sum(g.details || [], d => isAirZone(d.zone) ? d.totalInhub : 0))),
    bipeados: S(s => s.totalInhub), procesadas: S(s => s.processed?.value), enHuCerrado: S(s => s.packagesInClosedHu?.value),
    huCargada: S(s => s.huLoaded?.value), avanceHuMain: main.packagesInClosedHu?.percentage, oot: main.oot?.percentage,
    ootParcial: main.oot?.partialPercentage, rfd: main.rfd?.percentage, dias: reps.map(r => dayLbl(r.day) + ' (' + N(r.data?.summary?.totalInhub) + ')')
  };
}
function zonas() {
  const out = [];
  const noAir = adj().excludeAir;
  const exAt = makeExcl();
  for (const rep of fosReps()) for (const g of rep.data?.cpts || []) for (let d of g.details || []) {
    if (noAir && isAirZone(d.zone)) continue;
    const w = d.wave || g.wave || {}, ex = exAt(rep, g, d);
    d = { ...d, totalInhub: Math.max(0, (Number(d.totalInhub) || 0) - ex.inhub), processed: Math.max(0, (Number(d.processed) || 0) - ex.processed), totalClosed: Math.max(0, (Number(d.totalClosed) || 0) - ex.closed) };
    const h = (d.hus || []).reduce((a, x) => { for (const k of ['total', 'opened', 'closed', 'loaded', 'sent']) a[k] = (a[k] || 0) + (Number(x[k]) || 0); return a; }, {});
    out.push({
      day: rep.day, cptIso: d.cpt || g.cpt, fecha: fecha(d.cpt || g.cpt), cpt: hora(d.cpt || g.cpt),
      ola: w.name && !/^<|^$/.test(w.name) ? w.name : (w.number != null ? 'Ola ' + w.number : ''), olaColor: w.color && CSS.supports('color', w.color) ? w.color : '#98a2b3',
      zona: d.zone, piezas: Number(d.totalInhub) || 0, procesadas: Number(d.processed) || 0, enHuCerrado: Number(d.totalClosed) || 0,
      pendHu: (Number(d.totalInhub) || 0) - (Number(d.totalClosed) || 0), avance: pct(Number(d.totalClosed) || 0, Number(d.totalInhub) || 0),
      outOnTime: Number(d.outOnTime) || 0, oot: Number(d.ootPercentage), listos: Number(d.readyForAssembly) || 0,
      husAbiertas: h.opened || 0, husCerradas: h.closed || 0, husCargadas: h.loaded || 0, husEnviadas: h.sent || 0, atrasos: Number(d.gateOutDelayed) || 0,
      estado: d.status || ''
    });
  }
  return out;
}
function filas() {
  const m = new Map();
  for (const z of zonas()) {
    const k = live.groupBy === 'cpt' ? z.cptIso : z.cptIso + '|' + z.ola;
    if (!m.has(k)) m.set(k, { key: k, cptIso: z.cptIso, cpt: z.cpt, fecha: z.fecha, day: z.day, ola: live.groupBy === 'cpt' ? '' : z.ola, olaColor: z.olaColor, zonas: [] });
    m.get(k).zonas.push(z);
  }
  return [...m.values()].sort((a, b) => a.cptIso.localeCompare(b.cptIso) || a.ola.localeCompare(b.ola)).map(f => {
    const Z = f.zonas, S = k => sum(Z, x => x[k]);
    return { ...f, piezas: S('piezas'), procesadas: S('procesadas'), enHuCerrado: S('enHuCerrado'), pendHu: S('pendHu'), avance: pct(S('enHuCerrado'), S('piezas')),
      oot: pct(S('outOnTime'), S('piezas')), listos: S('listos'), husAbiertas: S('husAbiertas'), husEnviadas: S('husEnviadas'), atrasos: S('atrasos') };
  });
}

// ---------- exportar ----------
function csv(rows, name) {
  if (!rows.length) { alert('No hay datos para exportar.'); return; }
  const cols = Object.keys(rows[0]);
  const f = v => v == null ? '' : (typeof v === 'string' && /^\d{10,}$/.test(v)) ? '="' + v + '"' : typeof v === 'number' ? String(Math.round(v * 100) / 100).replace('.', ',') : '"' + String(v).replace(/"/g, '""') + '"';
  const txt = '﻿' + [cols.join(';'), ...rows.map(r => cols.map(c => f(r[c])).join(';'))].join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/csv;charset=utf-8' }));
  a.download = name + '_' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const COLS_CPT = f => ({ fecha: f.fecha, cpt: f.cpt, ola: f.ola, piezas: f.piezas, procesadas: f.procesadas, enHuCerrado: f.enHuCerrado, pendHu: f.pendHu, avance: f.avance, oot: f.oot, listosAssembly: f.listos, husAbiertas: f.husAbiertas, husEnviadas: f.husEnviadas, atrasos: f.atrasos });
const COLS_Z = z => ({ fecha: z.fecha, cpt: z.cpt, ola: z.ola, zona: z.zona, piezas: z.piezas, procesadas: z.procesadas, enHuCerrado: z.enHuCerrado, pendHu: z.pendHu, avance: z.avance, oot: z.oot, listosAssembly: z.listos, husAbiertas: z.husAbiertas, husCerradas: z.husCerradas, husCargadas: z.husCargadas, husEnviadas: z.husEnviadas, atrasos: z.atrasos, estado: z.estado });

// ---------- shipments pendientes de armado (readyForAssembly) ----------
function rfaUrl(z) {
  return 'https://fos-oot.adminml.com/api/monitor/packages/readyForAssembly?' + new URLSearchParams({
    logisticCenterId: FACILITY, day: z.day, zone: z.zona, cpt: z.cptIso, logisticType: 'hub', flow: 'sales'
  });
}
async function traerShipments(z) {
  let url = rfaUrl(z), items = [], total = null, pages = 0, warn = '';
  while (url && pages < 100) {
    const r = await api().fosGet(url); if (!r.ok) throw new Error(r.needsLogin ? 'Sesión FOS vencida: tocá «Conectar FOS».' : r.error);
    const j = r.data || {}; pages++;
    const lote = j.results || []; items.push(...lote); if (j.size != null) total = Number(j.size);
    const nx = j.links?.next;
    if (!nx || !lote.length || (total != null && items.length >= total)) break;
    if (/^(https?:|\/|\?)/.test(nx)) url = new URL(nx, url).href; else { warn = 'paginación no reconocida'; break; }
  }
  const rows = items.map(x => ({ fecha: z.fecha, cpt: z.cpt, ola: z.ola, zona: z.zona, shipmentId: String(x.shipmentId ?? ''), tipoPaquete: x.packageType ?? '',
    ultimoEvento: fechaHora(x.lastEventDate), aging: aging(x.lastEventDate), logisticType: x.logisticType ?? '' }));
  return { rows, total, warn };
}
function modal(html) {
  let m = $('lvModal');
  if (!m) { m = document.createElement('div'); m.id = 'lvModal'; m.className = 'lv-modal'; rootEl().appendChild(m); m.addEventListener('click', e => { if (e.target === m) modal(''); }); }
  m.style.display = html ? 'flex' : 'none';
  m.innerHTML = html ? '<div class="lv-modal-box"><button class="smallbtn ghost lv-x" id="lvModalX">✕ Cerrar</button>' + html + '</div>' : '';
  const x = $('lvModalX'); if (x) x.onclick = () => modal('');
}
const shipTable = rows => !rows.length ? '<p class="muted">Sin shipments pendientes.</p>' :
  '<div class="scroll"><table><tr>' + Object.keys(rows[0]).map(k => '<th>' + k + '</th>').join('') + '</tr>' +
  rows.slice(0, 1000).map(r => '<tr>' + Object.values(r).map(v => '<td>' + esc(v) + '</td>').join('') + '</tr>').join('') + '</table></div>' +
  (rows.length > 1000 ? '<p class="muted">Se muestran 1.000; el CSV trae todos.</p>' : '');
async function verShipments(z) {
  modal('<h3>Shipments pendientes de armado · CPT ' + z.cpt + ' · ' + esc(z.zona) + '</h3><p>Cargando…</p>');
  try {
    const r = await traerShipments(z);
    const show = rows => {
      modal('<h3>Shipments pendientes de armado · CPT ' + z.cpt + ' · ' + esc(z.zona) + '</h3><p class="muted">' + N(rows.length) + (r.total != null ? ' de ' + N(r.total) : '') + ' shipments' + (r.warn ? ' · ⚠ ' + r.warn : '') + '</p><button class="primary" id="lvShipCsv">Exportar CSV</button>' +
        (api()?.boDims ? ' <button class="secondary" id="lvShipDims">Agregar medidas (back office)</button> <span id="lvShipDimsMsg" class="muted"></span>' : '') + shipTable(rows));
      $('lvShipCsv').onclick = () => csv(rows, 'shipments_' + z.zona + '_cpt' + z.cpt.replace(':', ''));
      const b = $('lvShipDims'); if (b) b.onclick = async () => {
        try { const c = await traerMedidas(rows.slice(0, 1000).map(x => x.shipmentId), (a, n) => { $('lvShipDimsMsg').textContent = 'Consultando ' + a + ' de ' + n + '…'; }); show(rows.map(x => ({ ...x, ...dimCols(x.shipmentId, c) }))); }
        catch (e) { $('lvShipDimsMsg').textContent = e.message; }
      };
    };
    show(r.rows);
  } catch (e) { modal('<h3>Shipments</h3><p>No se pudo traer la lista: ' + esc(e.message) + '</p>'); }
}
async function exportarShipments() {
  const zs = zonas().filter(z => z.listos > 0 && (!live.cptFilter || z.cptIso === live.cptFilter));
  if (!zs.length) { alert('No hay zonas con shipments pendientes de armado' + (live.cptFilter ? ' en ese CPT.' : '.')); return; }
  let cancel = false; const rows = [], fallas = [];
  for (let i = 0; i < zs.length && !cancel; i++) {
    modal('<h3>Exportando shipments pendientes</h3><p>Zona ' + (i + 1) + ' de ' + zs.length + ': ' + esc(zs[i].zona) + ' (CPT ' + zs[i].cpt + ') · ' + N(rows.length) + ' shipments</p><button class="secondary" id="lvCancel">Cancelar</button>');
    $('lvCancel').onclick = () => { cancel = true; };
    try { rows.push(...(await traerShipments(zs[i])).rows); } catch { fallas.push(zs[i].zona + ' ' + zs[i].cpt); }
    await new Promise(r => setTimeout(r, 300));
  }
  if (rows.length) csv(rows, 'shipments_pendientes' + (live.cptFilter ? '_cpt' + hora(live.cptFilter).replace(':', '') : '_todos'));
  modal('<h3>Listo</h3><p>' + N(rows.length) + ' shipments de ' + zs.length + ' zonas' + (cancel ? ' (cancelado)' : '') + '.</p>' + (fallas.length ? '<p>⚠ Fallaron: ' + esc(fallas.join(', ')) + '</p>' : ''));
}

// ---------- TMS en vivo: HUs, usuarios activos y MLF ----------
// Listado de HUs del TMS (abiertas cada minuto, cerradas cada 5 min). Users activos = usuarios con
// el último movimiento de alguna HU en los últimos N minutos (los de Control HU, 10 por defecto).
// MLF = % de ocupación de cada HU, leído de su detalle en el TMS (abiertas cada ~2,5 min; cerradas una vez).
const TMS_FIN_EVERY = 5 * 60 * 1000, MLF_EVERY = 150 * 1000, MLF_REV = 30;
const tmsFresh = () => !!live.tms?.at && Date.now() - live.tms.at < 5 * 60 * 1000;
function opStartMs() { const st = adj().startHour; return new Date(opDay() + 'T' + String(st).padStart(2, '0') + ':00:00-03:00').getTime(); }
function zoneCptMap() {
  const m = new Map(), main = mainRep();
  for (const g of main?.data?.cpts || []) for (const d of g.details || [])
    m.set(String(d.zone || '').trim().toUpperCase(), Number(new Date(d.cpt || g.cpt).toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ })));
  return m;
}
function tmsHuRows() {
  const t = live.tms; if (!t) return [];
  const from = opStartMs(), zc = zoneCptMap(), cache = lsGet(LS.mlf, {}) || {}, seen = new Set(), out = [];
  const add = (x, est) => {
    if (!x?.h || seen.has(x.h)) return;
    if (est === 'Cerrada' && Math.max(Date.parse(x.tf || '') || 0, Date.parse(x.tc || '') || 0) < from) return; // cerradas de otro día operativo
    seen.add(x.h);
    const z = String(x.z || '').trim(), c = cache[x.h];
    out.push({ ...x, z, est, cpt: zc.get(z.toUpperCase()), air: isAirZone(z), p: c ? c[0] : null });
  };
  (t.open || []).forEach(x => add(x, 'Abierta')); (t.fin || []).forEach(x => add(x, 'Cerrada'));
  return out;
}
function tmsUsers() {
  if (!tmsFresh()) return null;
  const mins = Math.max(1, Number(huConfig(SITE).activeMinutes) || 10), now = Date.now(), byCpt = new Map(), uniq = new Set(), air = new Set();
  let last = 0;
  for (const x of tmsHuRows()) {
    const t = Date.parse(x.ut || ''); if (!x.u || !t) continue; last = Math.max(last, t);
    if (now - t > mins * 60000) continue;
    if (x.air) { air.add(x.u); continue; }
    uniq.add(x.u);
    if (x.cpt != null) { if (!byCpt.has(String(x.cpt))) byCpt.set(String(x.cpt), new Set()); byCpt.get(String(x.cpt)).add(x.u); }
  }
  return { m: new Map([...byCpt].map(([k, v]) => [k, v.size])), uniq: uniq.size, dup: [...byCpt.values()].reduce((n, v) => n + v.size, 0), air: air.size, at: last || now, tms: true, mins };
}
async function refreshMlf() {
  if (!api()?.tmsMlf || !live.tms) return;
  const cache = lsGet(LS.mlf, {}) || {}, now = Date.now(), rows = tmsHuRows();
  const abiertas = rows.filter(x => x.est === 'Abierta' && (!cache[x.h] || now - cache[x.h][1] > MLF_EVERY)).sort((a, b) => (cache[a.h]?.[1] || 0) - (cache[b.h]?.[1] || 0));
  // cerradas: una lectura después del cierre alcanza
  const cerradas = rows.filter(x => x.est === 'Cerrada' && (!cache[x.h] || cache[x.h][1] < (Date.parse(x.tf || '') || 0)));
  const pedir = [...abiertas, ...cerradas].slice(0, 80).map(x => x.h);
  if (!pedir.length) return;
  const r = await api().tmsMlf(pedir, SITE);
  if (!r.ok) { if (r.needsLogin) { live.tmsNeedsLogin = true; live.tmsPaused = true; } return; }
  for (const h of pedir) if (r.data[h] != null) cache[h] = [r.data[h], Date.now()];
  const vivos = new Set(rows.map(x => x.h)), out = {};
  for (const [k, v] of Object.entries(cache)) if (vivos.has(k)) out[k] = v;
  lsSet(LS.mlf, out);
}
async function refreshTms(force) {
  if (!api()?.tmsHus || live.tmsBusy || (live.tmsPaused && !force)) return;
  // HUs abiertas: como mucho una vez por minuto con la pestaña (o Meli Air) a la vista; si no, cada 4 minutos
  const seen = visible() || (SITE === 'soldati' && document.getElementById('view-meli-air')?.classList.contains('active'));
  if (!force && live.tms?.at && Date.now() - live.tms.at < (seen ? 55000 : 240000)) return;
  live.tmsBusy = true;
  try {
    const needFin = force || !live.tms?.finAt || Date.now() - live.tms.finAt > TMS_FIN_EVERY;
    const r = await api().tmsHus({ finished: needFin, site: SITE });
    // control: las zonas de las HUs tienen que ser las del FOS de este site; si casi ninguna coincide,
    // la sesión del TMS está mirando otro centro logístico («Estás viendo»)
    const zc = zoneCptMap(), items = r.ok ? [...(r.data.created?.items || []), ...(r.data.finished?.items || [])] : [];
    const withZone = items.filter(x => String(x.z || '').trim()), hits = withZone.filter(x => zc.has(String(x.z).trim().toUpperCase())).length;
    if (r.ok && zc.size && withZone.length >= 20 && hits / withZone.length < 0.3) {
      live.tms = null; live.tmsNeedsLogin = false; live.tmsPaused = true;
      live.tmsError = 'El TMS conectado muestra otro centro: tocá «Conectar TMS», elegí ' + FACILITY + ' en «Estás viendo» (arriba a la derecha) y cerrá la ventana.';
    } else if (r.ok) {
      const t = live.tms || { open: [], fin: [] };
      t.open = r.data.created?.items || []; t.totOpen = r.data.created?.tot || t.open.length; t.at = Date.now();
      if (r.data.finished) { t.fin = r.data.finished.items || []; t.totFin = r.data.finished.tot || t.fin.length; t.finAt = Date.now(); }
      live.tms = t; live.tmsError = ''; live.tmsNeedsLogin = false; live.tmsPaused = false;
      meliRecordTms();
      await refreshMlf();
    } else {
      live.tmsError = r.needsLogin ? '' : r.error; live.tmsNeedsLogin = !!r.needsLogin;
      if (r.needsLogin) live.tmsPaused = true; // no insistir hasta que se conecte
    }
  } finally { live.tmsBusy = false; }
  paint();
}
const semMlf = p => p == null ? 'na' : p >= 100 ? 'g' : p >= 70 ? 'y' : p >= 40 ? 'o' : 'r';
const SEM_TXT = { r: 'Crítico (menos de 40 %)', o: 'Bajo (40 a 69 %)', y: 'Casi (70 a 99 %)', g: 'Completo (100 % o más)', na: 'Sin dato todavía' };
function paintMlf() {
  if (!api()?.tmsHus) return '';
  const head = '<div class="aud-head"><h3>HUs en vivo · MLF (TMS)</h3>';
  if (!live.tms) return '<section class="aud-card mlf-card" id="lvMlf">' + head + '</div><p class="muted">' + (live.tmsNeedsLogin ? 'Tocá «Conectar TMS» e iniciá sesión: trae las HUs abiertas y cerradas, quién las arma y su ocupación MLF.' : live.tmsError ? esc(live.tmsError) : live.tmsBusy ? 'Leyendo HUs del TMS…' : 'Tocá «Conectar TMS» para ver las HUs en vivo.') + '</p></section>';
  const t0 = tmsHuRows().filter(x => !(adj().excludeAir && x.air)), q = live.mlfQ.trim().toLowerCase();
  const base = t0.filter(x => (live.mlfEst === 'all' || x.est === live.mlfEst) && (!q || x.h.toLowerCase().includes(q) || x.z.toLowerCase().includes(q) || x.u.toLowerCase().includes(q)));
  base.forEach(x => { x.s = semMlf(x.p); x.rev = x.n < MLF_REV && x.s !== 'g' && x.s !== 'na'; });
  const V = live.mlfVer, L = base.filter(x => V === 'm84' ? x.p != null && x.p <= 84 : V === 'rev' ? x.rev : V === 'bajo' ? x.s !== 'g' && x.s !== 'na' : true);
  const ord = { r: 0, o: 1, y: 2, na: 3, g: 4 };
  L.sort((a, b) => (b.rev - a.rev) || (ord[a.s] - ord[b.s]) || ((a.p ?? 999) - (b.p ?? 999)) || (a.n - b.n));
  const cnt = { r: 0, o: 0, y: 0, g: 0, na: 0 }; base.forEach(x => cnt[x.s]++);
  const conDato = base.filter(x => x.p != null), prom = conDato.length ? sum(conDato, x => x.p) / conDato.length : null;
  const u = tmsUsers(), abiertas = t0.filter(x => x.est === 'Abierta').length, cerradas = t0.filter(x => x.est === 'Cerrada').length;
  const S = new Map(); for (const x of L) { const k = x.z || '—'; const g = S.get(k) || { z: k, cpt: x.cpt, hu: 0, n: 0, rev: 0, pp: 0, pc: 0 }; g.hu++; g.n += x.n; if (x.rev) g.rev++; if (x.p != null) { g.pp += x.p; g.pc++; } S.set(k, g); }
  const SA = [...S.values()].sort((a, b) => b.rev - a.rev || b.hu - a.hu);
  const hm = iso => { const d = Date.parse(iso || ''); return d ? new Date(d).toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', timeZone: TZ }) : '—'; };
  const bar = x => x.p == null ? '<span class="mlf-p s-na">…</span>' : '<span class="mlf-p s-' + x.s + '"><b>' + Math.round(x.p) + ' %</b><em><u style="width:' + Math.min(100, x.p) + '%"></u></em></span>';
  const opt = (v, l, sel) => '<option value="' + v + '"' + (sel ? ' selected' : '') + '>' + l + '</option>';
  const MAX = 300, when = new Date(live.tms.at).toLocaleTimeString('es-AR', { hourCycle: 'h23' });
  const faltan = base.length - conDato.length;
  return '<section class="aud-card mlf-card" id="lvMlf">' + head + '<span class="muted">TMS en vivo · ' + when + (live.tmsError ? ' · ⚠ ' + esc(live.tmsError) : '') + '</span></div>' +
    '<div class="mlf-kpis"><div><span>HUs abiertas</span><b>' + N(abiertas) + '</b></div><div><span>Cerradas en el día</span><b>' + N(cerradas) + '</b></div><div><span>Users activos</span><b>' + (u ? N(u.uniq + (adj().excludeAir ? 0 : u.air)) : '—') + '</b></div><div><span>MLF promedio</span><b>' + (prom == null ? '—' : Math.round(prom) + ' %') + '</b></div><div class="' + (base.filter(x => x.rev).length ? 'wa' : '') + '"><span>A revisar (&lt; ' + MLF_REV + ' pzs)</span><b>' + N(base.filter(x => x.rev).length) + '</b></div></div>' +
    '<div class="mlf-sem">' + ['r', 'o', 'y', 'g', 'na'].map(c => '<span class="mlf-chip s-' + c + '" title="' + SEM_TXT[c] + '"><i></i>' + SEM_TXT[c].split(' (')[0] + ' <b>' + N(cnt[c]) + '</b></span>').join('') + '</div>' +
    '<div class="aud-tools" data-snap-hide><label>Ver <select id="lvMlfVer">' + opt('m84', 'HU con 84 % o menos', V === 'm84') + opt('bajo', 'Todas bajo 100 %', V === 'bajo') + opt('rev', 'A revisar (menos de ' + MLF_REV + ' pzs)', V === 'rev') + opt('todas', 'Todas las HU', V === 'todas') + '</select></label>' +
    '<label>Estado <select id="lvMlfEst">' + opt('all', 'Abiertas y cerradas', live.mlfEst === 'all') + opt('Abierta', 'Abiertas', live.mlfEst === 'Abierta') + opt('Cerrada', 'Cerradas', live.mlfEst === 'Cerrada') + '</select></label>' +
    '<label>Buscar <input id="lvMlfQ" type="search" value="' + esc(live.mlfQ) + '" placeholder="HU, subca o usuario"></label>' +
    '<button class="smallbtn primary" id="lvCopyMlf">📋 Copiar imagen</button><button class="smallbtn ghost" id="lvMlfCsv">Exportar CSV</button><span id="lvCopyMlfMsg" class="muted"></span></div>' +
    '<div class="aud-wrap mlf-list"><table class="aud-table"><tr><th class="aud-left">N° HU</th><th class="aud-left">Subca</th><th>CPT</th><th>MLF</th><th>Piezas</th><th class="aud-left">Estado</th><th class="aud-left">Armó</th><th class="aud-left">Posición</th><th>Creada</th><th>Cerrada</th></tr>' +
    (L.length ? L.slice(0, MAX).map(x => '<tr class="' + (x.rev ? 'mlf-rev' : '') + '"><td class="aud-left mono">' + esc(x.h) + '</td><td class="aud-left">' + esc(x.z || '—') + '</td><td>' + (x.cpt == null ? '—' : String(x.cpt).padStart(2, '0') + ':00') + '</td><td>' + bar(x) + '</td><td class="aud-strong">' + N(x.n) + (x.rev ? ' <span class="mlf-revtag">revisar</span>' : '') + '</td><td class="aud-left">' + x.est + '</td><td class="aud-left">' + esc(x.u || '—') + '</td><td class="aud-left">' + esc(x.pos || '—') + '</td><td>' + hm(x.tc) + '</td><td>' + (x.tf ? hm(x.tf) : '—') + '</td></tr>').join('') : '<tr><td colspan="10">No hay HUs para este filtro.</td></tr>') +
    '</table>' + (L.length > MAX ? '<p class="muted">Se muestran ' + MAX + ' de ' + N(L.length) + '; el CSV trae todas.</p>' : '') + '</div>' +
    '<div class="aud-wrap aud-users"><table class="aud-table"><tr><th class="aud-left">Subca (de la lista)</th><th>CPT</th><th>HU</th><th>A revisar</th><th>MLF prom.</th></tr>' +
    (SA.length ? SA.slice(0, 25).map(g => { const m = g.pc ? g.pp / g.pc : null; return '<tr><td class="aud-left">' + esc(g.z) + '</td><td>' + (g.cpt == null ? '—' : String(g.cpt).padStart(2, '0') + ':00') + '</td><td>' + N(g.hu) + '</td><td>' + (g.rev ? '<b>' + N(g.rev) + '</b>' : '') + '</td><td>' + (m == null ? '—' : '<span class="mlf-p s-' + semMlf(m) + '"><b>' + Math.round(m) + ' %</b></span>') + '</td></tr>'; }).join('') : '<tr><td colspan="5">—</td></tr>') + '</table></div>' +
    '<p class="lv-oc-foot" data-snap-hide>MLF = % de ocupación de cada HU según su detalle en el TMS. Rojo menos de 40 %, naranja 40 a 69 %, amarillo 70 a 99 %, verde 100 % o más. «Revisar» = HU bajo 100 % con menos de ' + MLF_REV + ' piezas. Abiertas: ' + N(live.tms.totOpen || 0) + ' en el TMS; cerradas: las del día operativo (el TMS da hasta 4.000).' + (faltan > 0 ? ' Leyendo ocupación: faltan ' + N(faltan) + ' HU.' : '') + (adj().excludeAir ? ' Sin MELI Air.' : '') + '</p></section>';
}
function mlfCsv() {
  const rows = tmsHuRows().map(x => ({ hu: x.h, subca: x.z, cpt: x.cpt == null ? '' : String(x.cpt).padStart(2, '0') + ':00', mlf: x.p == null ? '' : Math.round(x.p * 10) / 10, piezas: x.n, estado: x.est, armo: x.u, posicion: x.pos, creada: fechaHora(x.tc), cerrada: x.tf ? fechaHora(x.tf) : '', ultimo_movimiento: fechaHora(x.ut) }));
  csv(rows, 'hus_mlf_' + opDay());
}

// ---------- Back office: medidas y peso por shipment ----------
function dimsCache() { return lsGet(LS.dims, {}) || {}; }
async function traerMedidas(ids, onp) {
  const cache = dimsCache(), faltan = [...new Set(ids.map(String))].filter(id => /^\d{6,15}$/.test(id) && !cache[id]);
  for (let i = 0; i < faltan.length; i += 100) {
    const lote = faltan.slice(i, i + 100);
    const r = await api().boDims(lote);
    if (!r.ok) throw new Error(r.needsLogin ? 'Falta iniciar sesión en el back office: tocá «Conectar back office».' : r.error);
    for (const [id, d] of Object.entries(r.data)) if (d && !d.err) cache[id] = [d.l, d.w, d.h, d.g];
    if (onp) onp(Math.min(faltan.length, i + 100), faltan.length);
  }
  const keys = Object.keys(cache), out = {}; for (const k of keys.slice(-6000)) out[k] = cache[k];
  lsSet(LS.dims, out);
  return out;
}
const dimCols = (id, cache) => { const d = cache[String(id)]; return d ? { largo_cm: d[0], ancho_cm: d[1], alto_cm: d[2], peso_kg: Math.round(d[3]) / 1000 } : { largo_cm: '', ancho_cm: '', alto_cm: '', peso_kg: '' }; };
function medidasModal(prefill) {
  modal('<h3>Medidas y peso · back office de envíos</h3><p class="muted">Pegá shipments (uno por renglón o separados por coma). Se consultan de a 4 y quedan guardados en esta PC.</p>' +
    '<textarea id="lvDimIds" rows="6" style="width:100%">' + esc(prefill || '') + '</textarea><p><button class="primary" id="lvDimGo">Consultar medidas</button> <button class="secondary" id="lvDimBo">Conectar back office</button> <span id="lvDimMsg" class="muted"></span></p><div id="lvDimOut"></div>');
  $('lvDimBo').onclick = () => api().connectBo();
  $('lvDimGo').onclick = async () => {
    const ids = [...new Set(($('lvDimIds').value.match(/\d{6,15}/g) || []))].slice(0, 2000);
    if (!ids.length) { $('lvDimMsg').textContent = 'No encontré números de shipment.'; return; }
    try {
      const cache = await traerMedidas(ids, (a, b) => { $('lvDimMsg').textContent = 'Consultando ' + a + ' de ' + b + '…'; });
      const rows = ids.map(id => ({ shipment: id, ...dimCols(id, cache) }));
      $('lvDimMsg').textContent = rows.filter(r => r.largo_cm !== '').length + ' de ' + rows.length + ' con medidas';
      $('lvDimOut').innerHTML = '<button class="smallbtn ghost" id="lvDimCsv">Exportar CSV</button>' + shipTable(rows);
      $('lvDimCsv').onclick = () => csv(rows, 'medidas_backoffice');
    } catch (e) { $('lvDimMsg').textContent = e.message; }
  };
}

// ---------- Meli Air en vivo (lo usa la pestaña «Meli Air en vivo») ----------
// Zonas Meli Air: terminadas en _A (y _B si aparece). Cada lectura del FOS guarda etiquetado, en HU
// (abierto + cerrado) y cerrado de esas zonas; la pestaña arma el hora a hora con las diferencias.
const isMeliZone = z => /_[AB]$/i.test(String(z || '').trim());
function meliFosNow() {
  const reps = fosReps(); if (!reps.length) return null;
  let et = 0, pr = 0, ce = 0; const byDay = {};
  for (const r of reps) { const b = byDay[r.day] = [0, 0, 0];
    for (const g of r.data?.cpts || []) for (const d of g.details || []) {
      if (!isMeliZone(d.zone)) continue;
      b[0] += Number(d.totalInhub) || 0; b[1] += Number(d.processed) || 0; b[2] += Number(d.totalClosed) || 0;
    }
    et += b[0]; pr += b[1]; ce += b[2];
  }
  return { et, pr: Math.min(pr, et), ce, byDay };
}
function meliRecordFos() {
  const n = meliFosNow(); if (!n) return;
  const day = opDay(); let m = lsGet(LS.meliFos, null);
  if (!m || m.day !== day || !Array.isArray(m.s)) m = { day, s: [], off: [0, 0, 0], days: null };
  // Si se suma o se quita un día del FOS (feriados, días elegidos), su total no es bipeo de este
  // momento: se corre la base para que el hora a hora no pegue un salto falso.
  m.off ||= [0, 0, 0];
  const now = Object.keys(n.byDay);
  if (m.days && m.s.length) {
    const added = now.filter(k => !m.days.includes(k)), gone = m.days.filter(k => !now.includes(k));
    for (const k of added) for (let i = 0; i < 3; i++) m.off[i] += n.byDay[k][i];
    for (const k of gone) for (let i = 0; i < 3; i++) m.off[i] -= (m.last?.[k]?.[i] || 0);
  }
  m.days = now; m.last = n.byDay;
  const et = n.et - m.off[0], pr = Math.min(et, n.pr - m.off[1]);
  m.s.push([Date.now(), et, pr, n.ce - m.off[2], Math.max(0, n.et - n.pr)]); // [5] = pendiente real del FOS
  if (m.s.length > 2200) m.s = m.s.slice(-2200);
  lsSet(LS.meliFos, m);
  window.dispatchEvent(new CustomEvent('live:meli-update'));
}
// TMS en vivo: cada lectura compara las piezas de cada HU Meli Air con la anterior y la diferencia se le
// suma al usuario que la movió, en la hora de la lectura. Al conectar por primera vez solo toma la base.
function meliRecordTms() {
  const day = opDay(), now = Date.now(), h = new Date(now).getHours();
  let m = lsGet(LS.meliTms, null);
  if (!m || m.day !== day) m = { day, last: 0, hu: {}, u: {}, seen: {} };
  const first = !m.last, rows = tmsHuRows().filter(x => isMeliZone(x.z));
  for (const x of rows) {
    const n = Number(x.n) || 0, prev = m.hu[x.h];
    let add = 0;
    if (prev == null) { const tc = Date.parse(x.tc || '') || 0; if (!first && tc >= m.last - 120000) add = n; }
    else if (n > prev) add = n - prev;
    m.hu[x.h] = n;
    if (add > 0 && x.u) { const u = (m.u[x.u] ||= {}); u[h] = (u[h] || 0) + add; }
    const ut = Date.parse(x.ut || '') || 0; if (x.u && ut > (m.seen[x.u] || 0)) m.seen[x.u] = ut;
  }
  m.last = now;
  lsSet(LS.meliTms, m);
  window.dispatchEvent(new CustomEvent('live:meli-update'));
}
export function meliSnapshot() {
  const fosLs = lsGet(LS.meliFos, null), tmsLs = lsGet(LS.meliTms, null), day = opDay();
  const mins = Math.max(1, Number(huConfig(SITE).activeMinutes) || 10), now = Date.now();
  const rows = tmsFresh() ? tmsHuRows().filter(x => isMeliZone(x.z)) : [];
  const activos = new Set(rows.filter(x => x.u && now - (Date.parse(x.ut || '') || 0) <= mins * 60000).map(x => x.u));
  return {
    day, startHour: adj().startHour, now,
    fos: meliFosNow(), fosAt: live.lastRun ? live.lastRun.getTime() : null, fosOk: !!live.fos && !live.fosError, fosError: live.fosError, fosNeedsLogin: live.fosNeedsLogin,
    samples: fosLs && fosLs.day === day ? fosLs.s : [],
    tms: tmsLs && tmsLs.day === day ? tmsLs : null, tmsOk: tmsFresh(), tmsNeedsLogin: live.tmsNeedsLogin,
    activos: [...activos], activeMins: mins, abiertas: rows.filter(x => x.est === 'Abierta').length,
    tmsFile: tmsFile()
  };
}
export const meliRefreshNow = () => refresh(true);
// La misma fila «Armado de HU · MELI Air» del Control HU (con sus exclusiones), para que la pestaña
// Meli Air muestre exactamente esos números.
export function meliHuRow() {
  const h = huRowsFos(); if (!h?.air) return null;
  const a = h.air; return { et: a.etiquetado, ab: a.abierto, ce: a.cerrado, pend: a.pendiente, av: a.etiquetado ? 100 * (a.abierto + a.cerrado) / a.etiquetado : null };
}

// ---------- consulta ----------
// El Excel de EasyDocking se procesa en un worker que queda abierto (antes se creaba uno nuevo en
// cada lectura y cada vez cargaba la librería de Excel entera) y solo cuando el archivo cambió.
let regWorker = null;
function regRun(payload) {
  return new Promise((res, rej) => {
    regWorker ||= new Worker(REG_URL);
    const w = regWorker;
    w.onmessage = e => { const m = e.data || {}; if (m.type === 'RESULT') res(m.result); if (m.type === 'ERROR') rej(new Error(m.message)); };
    w.onerror = e => { w.terminate(); if (regWorker === w) regWorker = null; rej(new Error(e.message || 'Worker error')); };
    w.postMessage(payload);
  });
}
// Sin sesión no se insiste en cada lectura (abrir la página de inicio de sesión en segundo plano
// cada 30 s trababa la máquina): se vuelve a probar al conectar o cada 10 minutos.
const PAUSE_MS = 10 * 60 * 1000;
const skip = until => until && Date.now() < until;
async function refresh(force) {
  if (!api() || live.busy) return;
  live.busy = true; paintStatus();
  const day = opDay(), manual = force === true;
  const off = { ok: false, paused: true };
  const [fos, ed] = await Promise.all([
    !manual && skip(live.fosPausedUntil) ? off : api().fetchFos(SITE, day),
    !manual && skip(live.edPausedUntil) ? off : api().fetchEasyDocking(day, SITE)
  ]);
  if (fos.paused) { /* sin sesión: espera */ }
  else if (fos.ok) {
    live.fos = fos.data; live.fosError = ''; live.fosNeedsLogin = false;
    const s = fosSummary(); if (s) { addSample(); saveInhubHist(s); meliRecordFos(); }
  } else { live.fosError = fos.error; live.fosNeedsLogin = !!fos.needsLogin; live.fosPausedUntil = fos.needsLogin ? Date.now() + PAUSE_MS : 0; }
  if (fos.ok) { live.fosPausedUntil = 0; refreshEarlies(manual); }
  if (ed.paused) { /* sin sesión: espera */ }
  else if (ed.ok && live.ed && ed.data.base64 === live.edB64 && ed.data.date === live.ed.date) {
    live.ed.fetchedAt = ed.data.fetchedAt; live.edError = ''; live.edNeedsLogin = false; live.edPausedUntil = 0; // sin cambios: no se reprocesa
  } else if (ed.ok) {
    try {
      const bin = atob(ed.data.base64), u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const file = new File([u8], 'easydocking_' + ed.data.date + '.xls');
      const result = await regRun({ type: 'PROCESS_REGISTROS', file, day: ed.data.date });
      live.edB64 = ed.data.base64; live.edPausedUntil = 0;
      live.ed = { ...result, date: ed.data.date, fetchedAt: ed.data.fetchedAt }; live.edError = ''; live.edNeedsLogin = false;
      // lo mismo alimenta el «Real automático» de Plan vs Real · Vehículos cuando no hay Arribos/Registros cargados
      state.sites[SITE].liveEd = { vehiclesByHour: result.vehiclesByHour, date: ed.data.date, fetchedAt: ed.data.fetchedAt || Date.now() };
      window.dispatchEvent(new CustomEvent('live:ed-update', { detail: { site: SITE } }));
    } catch (e) { live.edError = 'No se pudo procesar el Excel de EasyDocking: ' + e.message; }
  } else { live.edError = ed.error; live.edNeedsLogin = !!ed.needsLogin; live.edPausedUntil = ed.needsLogin ? Date.now() + PAUSE_MS : 0; }
  live.lastRun = new Date(); live.busy = false;
  paint();
  refreshTms();
}
function schedule() {
  clearInterval(live.timer);
  const secs = Number(lsGet(LS.interval, 60)) || 60;
  live.timer = setInterval(refresh, secs * 1000);
}

// ---------- pintado ----------
function statusChip(label, ok, needsLogin, err, when) {
  const cls = ok ? 'lv-chip ok' : needsLogin ? 'lv-chip warn' : err ? 'lv-chip bad' : 'lv-chip';
  const hh = when ? new Date(when).toLocaleTimeString('es-AR', { hourCycle: 'h23' }) : '';
  const txt = ok ? 'conectado' + (hh ? ' · ' + hh : '') : needsLogin ? 'falta iniciar sesión' : err ? esc(err) + (hh ? ' · se muestran los datos de las ' + hh : '') + ' · reintenta solo' : 'sin datos';
  return '<span class="' + cls + '"><b>' + label + '</b> ' + txt + '</span>';
}
function paintStatus() {
  const el = $('lvStatus'); if (!el) return;
  el.innerHTML = statusChip('FOS', !!live.fos && !live.fosError, live.fosNeedsLogin, live.fosError, live.fos?.fetchedAt) +
    statusChip('EasyDocking', !!live.ed && !live.edError, live.edNeedsLogin, live.edError, live.ed?.fetchedAt) +
    (api()?.tmsHus ? statusChip('TMS', tmsFresh() && !live.tmsError, live.tmsNeedsLogin, live.tmsError, live.tms?.at) : '') +
    (gsAvailable() ? gsStatus(esc) : '') +
    (live.busy ? '<span class="lv-chip">Actualizando…</span>' : live.lastRun ? '<span class="muted">Última consulta ' + live.lastRun.toLocaleTimeString('es-AR', { hourCycle: 'h23' }) + '</span>' : '');
}

function kpi(label, value, sub, cls) {
  return '<div class="kpi ' + (cls || '') + '"><span>' + label + '</span><b>' + value + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
}

// ---------- panel de velocidades (estilo OCASA) ----------
const N0 = v => v == null || !Number.isFinite(Number(v)) ? '—' : nf.format(Math.round(Number(v)));
const P0 = v => v == null || !Number.isFinite(Number(v)) ? '—' : Math.round(Number(v)) + '%';
function speedData() {
  const fc = projection(), s = fosSummary(), exc = excluded();
  const arr = live.ed ? edFrom(live.ed).pk : null;
  const bipFos = s ? s.bipeados : null, bip = bipNeto(s), air = s && adj().excludeAir ? s.meliAir : 0;
  const hrs = hoursUntil(targetTime());
  const need = fc && bip != null && hrs > 0 ? Math.max(0, fc - bip) / hrs : null;
  const real = realSpeed();
  const diff = real != null && need != null ? real - need : null;
  const upd = [live.fos?.fetchedAt, live.ed?.fetchedAt].filter(Boolean);
  return {
    fc, arr, bip, bipFos, exc, air, need, real, diff,
    when: upd.length ? new Date(Math.max(...upd)).toLocaleTimeString('es-AR', { hourCycle: 'h23' }) : '--:--:--',
    rows: [
      ['Proyectado', N0(fc), fc ? '%' : ''],
      ['Arribado', N0(arr), fc && arr != null ? P0(pct(arr, fc)) : ''],
      ['Bipeado', N0(bip), fc && bip != null ? P0(pct(bip, fc)) : ''],
      ['Arribado - Bipeado', arr != null && bip != null ? N0(arr - bip) : '—', fc && arr != null && bip != null ? P0(pct(arr - bip, fc)) : ''],
      ['Descarga x Hora', N0(need), fc && need != null ? P0(pct(need, fc)) : ''],
      ['Proyectado - Bipeado', fc && bip != null ? N0(fc - bip) : '—', fc && bip != null ? P0(pct(fc - bip, fc)) : '']
    ]
  };
}
const diffTxt = d => d == null ? '' : (d >= 0 ? '+' : '−') + nf.format(Math.round(Math.abs(d)));
function paintSpeed() {
  const d = speedData();
  const rows = d.rows.map(([a, b, c]) => '<tr><td>' + a + '</td><td>' + b + '</td><td>' + c + '</td></tr>').join('');
  const dcls = d.diff == null ? '' : d.diff >= 0 ? 'lv-up' : 'lv-down';
  return '<section class="lv-ocasa"><div class="lv-oc-head"><span>Últ. Actualización</span></div>' +
    '<div class="lv-oc-brand"><b>' + d.when + '</b><span>OCASA ↗</span></div>' +
    '<table class="lv-oc-table">' + rows + '<tr class="lv-oc-gap"><td colspan="3"></td></tr>' +
    '<tr><td>Velocidad Real</td><td>' + N0(d.real) + '</td><td class="' + dcls + '">' + diffTxt(d.diff) + '</td></tr></table>' +
    '<p class="lv-oc-foot">' + [
      d.real == null ? 'Velocidad real: se calcula con al menos 15 min de lecturas dentro del inhub del día operativo.' : 'Velocidad real vs descarga x hora necesaria hasta las ' + targetTime() + ': verde = arriba, rojo = abajo.',
      (() => { const r = realSpeedInfo(); if (!r) return ''; return (r.frozen ? 'Velocidad congelada en la última hora antes de las 00:00 (lo de después es post 00 hs).' : '') + (r.excl ? ' Se descontaron ' + nf.format(r.excl) + ' shipments del archivo bipeados en esa hora.' : ''); })(),
      (d.exc || d.air) && d.bipFos != null ? 'Bipeado ajustado: FOS ' + nf.format(d.bipFos) + (d.air ? ' − MELI Air ' + nf.format(d.air) : '') + (d.exc ? ' − ' + nf.format(d.exc) + ' excluidos' : '') + '.' : '',
      'Arribado desde las ' + String(adj().startHour).padStart(2, '0') + ':00.'
    ].filter(Boolean).join(' ') + '</p>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyImg">📋 Copiar imagen</button><button class="smallbtn ghost" id="lvCopyTxt">Copiar texto</button><span id="lvCopyMsg" class="muted"></span></div></section>';
}
// Dibuja el panel en un canvas para copiarlo como imagen (WhatsApp, mail, etc.)
function speedCanvas() {
  const d = speedData(), sc = 2, W = 640, rowH = 44, gap = 6, M = 20;
  const rows = [...d.rows, null, ['Velocidad Real', N0(d.real), diffTxt(d.diff)]];
  const H = 140 + rows.length * (rowH + gap) + 14;
  const c = document.createElement('canvas'); c.width = W * sc; c.height = H * sc;
  const g = c.getContext('2d'); g.scale(sc, sc);
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  g.textBaseline = 'middle'; g.textAlign = 'center';
  g.fillStyle = '#f6d33c'; g.font = 'bold 24px Arial'; g.fillText('Últ. Actualización', W / 2, 28);
  g.fillStyle = '#5fd39a'; g.fillRect(0, 54, W, 3);
  g.fillStyle = '#fff'; g.font = 'bold 36px Arial'; g.textAlign = 'right'; g.fillText(d.when, W / 2 - 12, 98);
  g.textAlign = 'left'; g.fillText('OCASA ↗', W / 2 + 18, 98);
  // anchos: etiqueta 47 % · valor 30 % · % / diferencia 23 %
  const inner = W - 2 * M - 2 * gap, w0 = Math.round(inner * 0.47), w1 = Math.round(inner * 0.30), w2 = inner - w0 - w1;
  const xs = [[M, w0], [M + w0 + gap, w1], [M + w0 + w1 + 2 * gap, w2]];
  let y = 136;
  rows.forEach((r, i) => {
    if (!r) { y += rowH / 2; return; }
    const last = i === rows.length - 1;
    r.forEach((txt, j) => {
      const [x, w] = xs[j];
      g.fillStyle = last && j === 2 ? (d.diff == null ? '#555' : d.diff >= 0 ? '#16a34a' : '#dc2626') : '#555';
      g.fillRect(x, y, w, rowH);
      g.fillStyle = last && j === 2 ? '#fff' : '#f6d33c';
      let size = 22; g.font = 'bold ' + size + 'px Arial';
      while (g.measureText(txt).width > w - 12 && size > 12) { size--; g.font = 'bold ' + size + 'px Arial'; }
      g.textAlign = 'center'; g.fillText(txt, x + w / 2, y + rowH / 2 + 1);
    });
    y += rowH + gap;
  });
  return c;
}
async function copyCanvas(canvas, msgId, fileName) {
  const msg = $(msgId), t = await copyCanvasImage(canvas, fileName);
  if (msg) msg.textContent = t;
  setTimeout(() => { if (msg) msg.textContent = ''; }, 4000);
}
const copySpeedImage = () => copyCanvas(speedCanvas(), 'lvCopyMsg', 'velocidades');
async function copySpeedText() {
  const d = speedData();
  const txt = ['Últ. Actualización ' + d.when, ...d.rows.map(r => r[0] + ': ' + r[1] + (r[2] && r[2] !== '%' ? ' (' + r[2] + ')' : '')), 'Velocidad Real: ' + N0(d.real) + (d.diff != null ? ' (' + diffTxt(d.diff) + ' vs objetivo)' : '')].join('\n');
  const msg = $('lvCopyMsg');
  try { await navigator.clipboard.writeText(txt); if (msg) msg.textContent = 'Texto copiado ✔'; } catch { if (msg) msg.textContent = 'No se pudo copiar.'; }
  setTimeout(() => { if (msg) msg.textContent = ''; }, 4000);
}

// ---------- Control HU (mismos estilos que la pestaña Control HU) ----------
// Etiquetado = totalInhub · HU-Cerrado = totalClosed · HU-Abierto = processed − totalClosed
// Pend. HU = totalInhub − processed · % Avance = processed / totalInhub · MELI Air = zonas terminadas en _A
// Se usa el día de CPT principal (el siguiente día de reporte).
function huRowsFos() {
  const main = mainRep(); if (!main) return null;
  const byCpt = new Map(), air = { etiquetado: 0, abierto: 0, cerrado: 0, pendiente: 0 };
  // El proceso usa siempre los mismos días tildados en «Días del FOS» que el bipeado (así dan igual)
  const sel = fosReps(), reps = sel.includes(main) ? [main, ...sel.filter(r => r !== main)] : (sel.length ? sel : [main]);
  const exAt = makeExcl();
  reps.forEach((rep, ri) => { for (const g of rep.data?.cpts || []) for (const d of g.details || []) {
    const ex = exAt(rep, g, d);
    const et = Math.max(0, (Number(d.totalInhub) || 0) - ex.inhub), pr = Math.min(et, Math.max(0, (Number(d.processed) || 0) - ex.processed)), ce = Math.min(pr, Math.max(0, (Number(d.totalClosed) || 0) - ex.closed));
    const x = { etiquetado: et, abierto: Math.max(0, pr - ce), cerrado: ce, pendiente: Math.max(0, et - pr) };
    const target = /_A$/i.test(String(d.zone || '').trim()) ? air : (() => {
      const h = Number(new Date(d.cpt || g.cpt).toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ }));
      // los CPT de los días siguientes (p. ej. el lunes, o los días después de un feriado) se suman en
      // la misma fila de su CPT: el cuadro queda con los CPT de siempre (0, 1, 2…)
      const key = h;
      if (!byCpt.has(key)) byCpt.set(key, { cpt: h, ord: h, etiquetado: 0, abierto: 0, cerrado: 0, pendiente: 0 });
      return byCpt.get(key);
    })();
    for (const k in x) target[k] += x[k];
  } });
  const rows = [...byCpt.values()].sort((a, b) => a.ord - b.ord);
  const tot = rows.reduce((a, r) => { for (const k of ['etiquetado', 'abierto', 'cerrado', 'pendiente']) a[k] += r[k]; return a; }, { etiquetado: 0, abierto: 0, cerrado: 0, pendiente: 0 });
  return { rows, tot, air, day: main.day };
}
// Conectados por CPT (CSV TMS de Soldati, mismas funciones que Control HU; CPT = número del maestro de SubCA)
function usersByCpt() {
  const t = state.sites[SITE]?.tms; if (!t?.hu) return null;
  const sp = huSeparateAir(t), rows = huCptRows(SITE, sp.normal);
  return {
    m: new Map(rows.map(r => [String(r.cpt), r.users.size])),
    uniq: new Set(huActiveUsers(SITE, sp.normal).map(x => x.user)).size,
    dup: rows.reduce((n, r) => n + r.users.size, 0),
    air: new Set(huActiveUsers(SITE, sp.meli).map(x => x.user)).size,
    at: t.hu.maxOutTs
  };
}
function huViewData() {
  const h = huRowsFos(); if (!h) return null;
  const obj = hucfg().green, u = usersByCpt(), mode = hucfg().mode;
  const av = x => x.etiquetado ? pct(x.abierto + x.cerrado, x.etiquetado) : 0;
  const users = cpt => u ? (u.m.get(String(cpt)) ?? 0) : null;
  const totalUsers = u ? (mode === 'byCpt' ? u.dup : u.uniq) : null;
  const upd = live.fos?.fetchedAt ? new Date(live.fos.fetchedAt).toLocaleTimeString('es-AR', { hourCycle: 'h23' }) : '-';
  // Users en vivo (TMS): columna aparte, solo en pantalla (la imagen copiada usa la del CSV)
  const lu = api()?.tmsHus ? tmsUsers() : undefined;
  const liveUsers = cpt => lu ? (lu.m.get(String(cpt)) ?? 0) : null;
  const liveTotal = lu ? (mode === 'byCpt' ? lu.dup : lu.uniq) : null;
  return { ...h, obj, bigObj: hucfg().bigGreen, u, mode, av, users, totalUsers, upd, showAir: !adj().excludeAir, lu, liveUsers, liveTotal, hasLive: lu !== undefined };
}
function paintHuControl() {
  const v = huViewData();
  if (!v) return '<section class="hu-dashboard lv-hudash"><p class="muted">' + (live.fosNeedsLogin ? 'Tocá «Conectar FOS» e iniciá sesión.' : live.fosError ? esc(live.fosError) : 'Esperando datos de FOS…') + '</p></section>';
  const P2 = x => pf.format(x) + '%', t = v.tot, a = v.air, uN = x => x == null ? '—' : nf.format(x);
  const pill = x => '<span class="hu-pill ' + huTone(v.av(x), v.obj) + '">' + P2(v.av(x)) + '</span>';
  const ub = x => '<span class="lv-ubadge">' + uN(x) + '</span>';
  const pctTd = x => '<td class="lv-pct ' + huTone(v.av(x), v.obj) + '">' + P2(v.av(x)) + '</td>';
  const lh = v.hasLive ? '<th class="lv-livecol" title="Usuarios con movimiento en alguna HU del TMS en los últimos minutos">En vivo<br>(TMS)</th>' : '';
  const lc = x => v.hasLive ? '<td class="lv-livecol"><span class="lv-ubadge lv-ulive">' + uN(x) + '</span></td>' : '';
  return '<section class="hu-dashboard lv-hudash"><div class="hu-kpi-panel"><table class="hu-summary"><tr class="hu-summary-update"><td colspan="4">Última actualización &nbsp;<span class="hu-update-time">' + v.upd + '</span></td></tr>' +
    '<tr><td>TOTAL Piezas</td><td>' + nf.format(t.etiquetado) + '</td></tr><tr><td>Piezas con HU Abierto</td><td>' + nf.format(t.abierto) + '</td></tr><tr><td>Piezas HU Cerrado</td><td>' + nf.format(t.cerrado) + '</td></tr><tr><td>Piezas Pendientes de HU</td><td>' + nf.format(t.pendiente) + '</td></tr></table>' +
    '<div class="hu-big ' + huTone(v.av(t), v.bigObj) + '" title="Verde recién desde ' + pf.format(v.bigObj) + '%">' + P2(v.av(t)) + '</div></div>' +
    (v.showAir ? '<section class="hu-air-compact"><h3>Armado de HU · MELI Air</h3><table class="hu-table"><tr><th>CPT</th><th>Etiquetado</th><th>HU-Abierto</th><th>HU-Cerrado</th><th>Pend. HU</th><th>% Avance</th><th>Users activos</th>' + lh + '</tr><tr class="hu-air-row"><td>00:00</td><td>' + nf.format(a.etiquetado) + '</td><td>' + nf.format(a.abierto) + '</td><td>' + nf.format(a.cerrado) + '</td><td>' + nf.format(a.pendiente) + '</td>' + pctTd(a) + '<td>' + ub(v.u ? v.u.air : null) + '</td>' + lc(v.lu ? v.lu.air : null) + '</tr></table></section>' : '') +
    '<div class="hu-titlebar">CONTROL - CPT / XD</div><h3>Armado de HU · General (sin MELI Air)</h3>' +
    '<div class="hu-scroll hu-cpt-full"><table class="hu-table"><tr><th>CPT</th><th>Etiquetado</th><th>HU-Abierto</th><th>HU-Cerrado</th><th>Pend. HU</th><th>% Avance</th><th>% Share</th><th>Users activos</th>' + lh + '</tr>' +
    v.rows.map(x => '<tr><td>' + x.cpt + '</td><td>' + nf.format(x.etiquetado) + '</td><td>' + nf.format(x.abierto) + '</td><td>' + nf.format(x.cerrado) + '</td><td class="hu-pend">' + nf.format(x.pendiente) + '</td>' + pctTd(x) + '<td>' + P2(pct(x.etiquetado, t.etiquetado)) + '</td><td>' + ub(v.users(x.cpt)) + '</td>' + lc(v.liveUsers(x.cpt)) + '</tr>').join('') +
    '<tr class="total"><td>Total</td><td>' + nf.format(t.etiquetado) + '</td><td>' + nf.format(t.abierto) + '</td><td>' + nf.format(t.cerrado) + '</td><td>' + nf.format(t.pendiente) + '</td>' + pctTd(t) + '<td>100,00%</td><td>' + ub(v.totalUsers) + '</td>' + lc(v.liveTotal) + '</tr></table></div>' +
    '<div class="lv-oc-actions"><label class="lv-green">Verde desde <input id="lvHuGreen" type="number" min="0" max="100" step="0.5" value="' + hucfg().green + '"> %</label><label class="lv-green">% grande verde desde <input id="lvHuBigGreen" type="number" min="0" max="100" step="0.1" value="' + hucfg().bigGreen + '"> %</label><button class="smallbtn primary" id="lvCopyHu">📋 Copiar imagen</button>' + (v.hasLive ? '<button class="smallbtn primary" id="lvCopyHuLive">📋 Copiar imagen con conectados en vivo</button>' : '') + '<span id="lvCopyHuMsg" class="muted"></span></div></section>';
}
// Imagen del Control HU (mismo contenido que el panel), pensada para leerse en WhatsApp:
// letras grandes y los totales resaltados en amarillo.
function huCanvas(liveCol = false) {
  // Imagen del Control HU con el mismo formato que la pantalla (cuadritos violeta, totales en amarillo,
  // % avance verde o rojo según «Verde desde»). No lleva la columna «En vivo (TMS)».
  const v = huViewData(); if (!v) return null;
  if (liveCol && !v.lu) return null;
  // liveCol: la columna de usuarios sale del TMS en vivo (en lugar del CSV)
  const uAir = liveCol ? v.lu.air : v.u ? v.u.air : null, uCpt = cpt => liveCol ? v.liveUsers(cpt) : v.users(cpt), uTot = liveCol ? v.liveTotal : v.totalUsers;
  const uHead = liveCol ? 'En vivo (TMS)' : 'Users activos';
  const sc = 2, W = 1100, M = 18, G = 5, rh = 44, sh = 50, t = v.tot, a = v.air, P2 = x => pf.format(x) + '%', uN = x => x == null ? '—' : nf.format(x);
  // paleta del tablero OCASA: negro, bordes celestes, encabezados grises, filas alternadas negro / azul
  const BG = '#000000', CELL = '#0d0d0d', ALT = '#1f2b3d', ALTT = '#6fa8dc', HEAD = '#d9d9d9', CYAN = '#00e5ff', YEL = '#ffd400', OK = '#00b050', BAD = '#ff5050', AIR = '#7030a0', SW = 720;
  const rows = v.rows.length + 2, H = M + 5 * (sh + G) + 16 + (v.showAir ? 2 * (rh + G) + 34 : 0) + 56 + 26 + rows * (rh + G) + 20;
  const c = document.createElement('canvas'); c.width = W * sc; c.height = H * sc;
  const g = c.getContext('2d'); g.scale(sc, sc); g.textBaseline = 'middle';
  const good = x => v.av(x) >= v.obj;
  g.fillStyle = BG; g.fillRect(0, 0, W, H);
  const txt = (s, x, y, o = {}) => { g.font = (o.bold === false ? '' : 'bold ') + (o.size || 18) + 'px Arial'; g.fillStyle = o.color || '#fff'; g.textAlign = o.align || 'center'; g.fillText(s, x, y); };
  const box = (x, y, w, h, bg, line) => { g.fillStyle = bg; g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, 4); else g.rect(x, y, w, h); g.fill(); if (line) { g.strokeStyle = line; g.lineWidth = 2; g.stroke(); } };
  // resumen
  let y = M;
  box(M, y, SW, sh, CELL, CYAN); txt('Última actualización', M + SW / 2 - 70, y + sh / 2, { size: 21 }); txt(v.upd, M + SW - 18, y + sh / 2, { size: 26, color: CYAN, align: 'right' }); y += sh + G;
  const lw = SW * 0.62, vw = SW - lw - G;
  [['TOTAL Piezas', t.etiquetado, true], ['Piezas con HU Abierto', t.abierto], ['Piezas HU Cerrado', t.cerrado], ['Piezas Pendientes de HU', t.pendiente]].forEach(([l, n, main]) => {
    box(M, y, lw, sh, CELL, CYAN); box(M + lw + G, y, vw, sh, CELL, CYAN);
    txt(l, M + lw / 2, y + sh / 2, { size: main ? 23 : 20, color: main ? YEL : '#fff' });
    txt(nf.format(n), M + SW - 18, y + sh / 2, { size: main ? 32 : 27, align: 'right', color: main ? YEL : '#fff' });
    y += sh + G;
  });
  const bx = M + SW + 12, bw = W - M - bx, bh = 5 * sh + 4 * G;
  box(bx, M, bw, bh, v.av(t) >= v.bigObj ? OK : BAD, CYAN);
  txt('% Avance', bx + bw / 2, M + 38, { size: 21, color: '#fff' });
  txt(P2(v.av(t)), bx + bw / 2, M + bh / 2 + 12, { size: 58, color: '#fff' });
  y = M + bh + 16;
  // tabla en cuadritos
  const table = (cols, data, yy) => {
    const ws = cols.map(c => c[1]), tw = ws.reduce((p, q) => p + q, 0) + G * (ws.length - 1), sx = (W - tw) / 2;
    const row = (cells, ry, st) => {
      let x = sx;
      cells.forEach((cell, i) => {
        const pctCell = cell && typeof cell === 'object';
        box(x, ry, ws[i], rh, pctCell ? (cell.ok ? OK : BAD) : st.bg, st.line);
        txt(pctCell ? cell.t : String(cell ?? ''), x + ws[i] / 2, ry + rh / 2, { size: st.size || 19, color: pctCell ? '#fff' : st.color });
        x += ws[i] + G;
      });
    };
    row(cols.map(c => c[0]), yy, { bg: HEAD, color: '#000', size: 16 }); yy += rh + G;
    data.forEach((d, i) => { row(d.cells, yy, d.total ? { bg: CELL, color: YEL, size: 22, line: YEL } : d.air ? { bg: AIR, color: '#fff' } : i % 2 ? { bg: ALT, color: ALTT } : { bg: CELL, color: '#fff' }); yy += rh + G; });
    return yy;
  };
  const pctOf = x => ({ t: P2(v.av(x)), ok: good(x) });
  if (v.showAir) {
    txt('Armado de HU · MELI Air', W / 2, y + 10, { size: 18, color: '#ffe699' }); y += 26;
    y = table([['CPT', 100], ['Etiquetado', 145], ['HU-Abierto', 145], ['HU-Cerrado', 145], ['Pend. HU', 130], ['% Avance', 155], [uHead, 145]],
      [{ air: true, cells: ['00:00', nf.format(a.etiquetado), nf.format(a.abierto), nf.format(a.cerrado), nf.format(a.pendiente), pctOf(a), uN(uAir)] }], y) + 8;
  }
  box(M, y, W - 2 * M, 42, CELL, '#555'); txt('CONTROL - CPT / XD', W / 2, y + 21, { size: 20 }); y += 56;
  txt('Armado de HU · General (sin MELI Air)', W / 2, y, { size: 18, color: '#ffe699' }); y += 20;
  table([['CPT', 88], ['Etiquetado', 140], ['HU-Abierto', 135], ['HU-Cerrado', 135], ['Pend. HU', 120], ['% Avance', 145], ['% Share', 115], [uHead, 135]],
    [...v.rows.map(x => ({ cells: [String(x.cpt), nf.format(x.etiquetado), nf.format(x.abierto), nf.format(x.cerrado), nf.format(x.pendiente), pctOf(x), P2(pct(x.etiquetado, t.etiquetado)), uN(uCpt(x.cpt))] })),
     { total: true, cells: ['Total', nf.format(t.etiquetado), nf.format(t.abierto), nf.format(t.cerrado), nf.format(t.pendiente), pctOf(t), '100,00%', uN(uTot)] }], y);
  return c;
}
const copyHuImage = () => { const c = huCanvas(); if (c) copyCanvas(c, 'lvCopyHuMsg', 'control_hu'); };
const copyHuImageLive = () => {
  const c = huCanvas(true);
  if (c) copyCanvas(c, 'lvCopyHuMsg', 'control_hu_en_vivo');
  else { const m = $('lvCopyHuMsg'); if (m) m.textContent = 'Sin conectados en vivo: tocá «Conectar TMS».'; }
};

// ---------- conectados necesarios (como «Datos operativos» de Control HU) ----------
// Avance: FOS en vivo. Conectados: CSV de TMS de Soldati cargado (sin duplicados / por CPT) o número manual.
function hucfg() {
  const base = huConfig(SITE), c = lsGet(LS.hucfg, {}) || {};
  const numOr = (v, d) => Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d;
  return {
    targetPct: Math.max(0, Math.min(100, numOr(c.targetPct, base.targetPct ?? 65))),
    targetTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(c.targetTime || '') ? c.targetTime : (base.targetTime || '22:00'),
    prod: Math.max(1, numOr(c.prod, base.prod || 190)),
    mode: (c.mode || base.connectedMode) === 'byCpt' ? 'byCpt' : 'unique',
    manual: Math.max(0, Math.round(numOr(c.manual, 0))),
    green: Math.max(0, Math.min(100, numOr(c.green, base.objective ?? 65))),
    bigGreen: Math.max(0, Math.min(100, numOr(c.bigGreen, 99.5))) // el % grande va aparte: rojo hasta llegar a este valor
  };
}
const saveHucfg = patch => lsSet(LS.hucfg, { ...(lsGet(LS.hucfg, {}) || {}), ...patch });
function conectadosCsv() {
  const tl = state.sites[SITE]?.tms?.hu ? null : tmsUsers(); // primero el CSV; si no hay CSV, el TMS en vivo
  if (tl) return { unique: tl.uniq + (adj().excludeAir ? 0 : tl.air), byCpt: tl.dup + (adj().excludeAir ? 0 : tl.air), at: tl.at, tms: true };
  const t = state.sites[SITE]?.tms; if (!t?.hu) return null;
  const tt = adj().excludeAir ? huSeparateAir(t).normal : t;
  const users = huActiveUsers(SITE, tt);
  return { unique: new Set(users.map(x => x.user)).size, byCpt: huCptRows(SITE, tt).reduce((n, x) => n + x.users.size, 0), at: t.hu.maxOutTs };
}
function planHu() {
  const c = hucfg(), h = huRowsFos(), fc = projection();
  const processed = h ? h.tot.abierto + h.tot.cerrado + (adj().excludeAir ? 0 : h.air.abierto + h.air.cerrado) : null;
  const goal = fc ? Math.ceil(fc * c.targetPct / 100) : null;
  const remaining = goal != null && processed != null ? Math.max(0, goal - processed) : null;
  const hours = Math.max(0, hoursUntil(c.targetTime));
  const pph = remaining != null && hours > 0 ? remaining / hours : null;
  const need = pph != null ? Math.ceil(pph / c.prod) : null;
  const cs = conectadosCsv();
  const active = c.manual > 0 ? c.manual : cs ? (c.mode === 'byCpt' ? cs.byCpt : cs.unique) : null;
  const gap = need != null && active != null ? active - need : null;
  return { c, fc, processed, goal, remaining, hours, pph, need, cs, active, gap, realProd: active != null ? active * c.prod : null };
}
function paintConectados() {
  const p = planHu(), c = p.c, opt = (v, l, sel) => '<option value="' + v + '"' + (sel ? ' selected' : '') + '>' + l + '</option>';
  const src = c.manual > 0 ? 'cargados a mano' : p.cs ? (p.cs.tms ? 'del TMS en vivo (' : 'del CSV TMS (') + (c.mode === 'byCpt' ? 'con duplicados por CPT' : 'sin duplicados') + ')' + (p.cs.at ? ' · actividad hasta ' + new Date(p.cs.at).toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : '') : 'sin dato: cargá el TMS de ' + NAME + ' o escribí la cantidad';
  const row = (a, b, cls) => '<tr><td>' + a + '</td><td' + (cls ? ' class="' + cls + '"' : '') + '>' + b + '</td></tr>';
  const gapCls = p.gap == null ? '' : p.gap >= 0 ? 'lv-ok' : 'lv-bad';
  const big = (l, val, cls) => '<div class="lv-cb ' + (cls || '') + '"><span>' + l + '</span><b>' + val + '</b></div>';
  return '<section class="lv-con2"><div id="lvConBox" class="lv-conbox"><div class="lv-cb-title">Conectados · objetivo ' + pf.format(c.targetPct) + '% a las ' + c.targetTime + ' · ' + N(c.prod) + ' pza/h</div>' +
    '<div class="lv-cb-row">' + big('Conectados actuales', N(p.active)) + big('Necesarios', p.need == null ? (p.fc ? '—' : 'Sin proy.') : N(p.need), 'lv-need') + big('Brecha', p.gap == null ? '—' : (p.gap > 0 ? '+' : '') + N(p.gap), gapCls) + '</div>' +
    '<table class="lv-cb-table">' +
    row('Objetivo en piezas', p.goal == null ? 'Cargar proyectado' : N(p.goal)) +
    row('Piezas procesadas (abierto + cerrado)', N(p.processed)) +
    row('Piezas faltantes para el objetivo', N(p.remaining)) +
    row('Horas restantes', fmtDuration(p.hours)) +
    row('Piezas por hora necesarias', p.pph == null ? '—' : N(Math.ceil(p.pph))) +
    row('Producción real por hora', N(p.realProd)) +
    row('Capacidad hasta ' + c.targetTime, p.realProd == null ? '—' : N(p.realProd * p.hours)) +
    '</table></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyCon">📋 Copiar imagen</button><span id="lvCopyConMsg" class="muted"></span></div>' +
    '<details class="lv-con-cfg"' + (live.conOpen ? ' open' : '') + '><summary>Ajustar objetivo, hora, productividad y conectados</summary><div class="lv-con-form">' +
    '<label>Objetivo avance % <input id="lvHuPct" type="number" min="0" max="100" step="0.1" value="' + c.targetPct + '"></label>' +
    '<label>Hora objetivo <input id="lvHuTime" type="time" value="' + c.targetTime + '"></label>' +
    '<label>Prod. objetivo pza/h por persona <input id="lvHuProd" type="number" min="1" step="1" value="' + c.prod + '"></label>' +
    '<label>Conteo conectados <select id="lvHuMode">' + opt('unique', 'Sin duplicados', c.mode !== 'byCpt') + opt('byCpt', 'Con duplicados (por CPT)', c.mode === 'byCpt') + '</select></label>' +
    '<label>Conectados a mano <input id="lvHuManual" type="number" min="0" step="1" value="' + (c.manual || '') + '" placeholder="usar CSV"></label>' +
    '</div></details><p class="lv-oc-foot">Conectados ' + src + (p.cs ? ' · únicos ' + N(p.cs.unique) + ' · por CPT ' + N(p.cs.byCpt) : '') + '. Avance de FOS en vivo' + (adj().excludeAir ? ' sin MELI Air' : ' con MELI Air') + '.</p></section>';
}

// ---------- Plan vs Real · Vehículos (mismo plan que la pestaña Plan vs Real; real = EasyDocking en vivo) ----------
function paintVeh() {
  const plan = vehiclePlan(SITE), hasPlan = Object.keys(plan || {}).length > 0;
  if (!live.ed && !hasPlan) return '';
  const now = new Date().toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  return '<section class="lv-veh">' + vehicleBoxHtml(vehicleBoxData(plan, live.ed?.vehiclesByHour), 'Plan vs Real · Vehículos · ' + now, 'lvVehBox') +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyVeh">📋 Copiar imagen</button><span id="lvCopyVehMsg" class="muted"></span></div>' +
    (live.ed ? '' : '<p class="lv-oc-foot">Real: falta conectar EasyDocking.</p>') + (hasPlan ? '' : '<p class="lv-oc-foot">Sin plan: cargalo en Plan vs Real o conectá Google.</p>') + '</section>';
}

// ---------- Cortes horarios en vivo (EasyDocking): pre 14 / 16 / 18 / 20 y post 20 ----------
// Igual que el Reporte gerencial: pre N = desde «Desde» (la hora de inicio, por defecto) hasta las N (sin incluirla),
// acumulado; post 20 = desde las 20:00 hasta «Hasta». Los dos se eligen arriba del cuadro y quedan guardados. % paquetes sobre el proyectado; % vehículos sobre el total del día.
function paintCortes() {
  const r = live.ed; if (!r?.byHour) return '';
  const cfg = lsGet(LS.cortes, {}) || {}, okH = v => Number.isInteger(v) && v >= 0 && v <= 23;
  const st = okH(cfg.from) ? cfg.from : adj().startHour, to = okH(cfg.to) ? Math.max(cfg.to, st) : 23;
  const pk = r.byHour, vh = r.vehiclesByHour || [], fc = projection();
  const P = h => Number(pk[h]) || 0, V = h => Number(vh[h]?.veh) || 0;
  const rango = (a, b) => Array.from({ length: Math.max(0, Math.min(b, to + 1) - a) }, (_, i) => a + i); // b sin incluir, nunca después de «Hasta»
  const totV = sum(rango(st, 24), V);
  const cortes = [['Pre 14', rango(st, 14)], ['Pre 16', rango(st, 16)], ['Pre 18', rango(st, 18)], ['Pre 20', rango(st, 20)], ['Post 20', rango(Math.max(20, st), 24)]];
  const opt = sel => Array.from({ length: 24 }, (_, h) => '<option value="' + h + '"' + (h === sel ? ' selected' : '') + '>' + String(h).padStart(2, '0') + ':00</option>').join('');
  const pc = (n, d) => d > 0 ? (100 * n / d).toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%' : '—';
  const now = new Date().toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  return '<section class="lv-veh"><div class="lv-cortes-filter"><label>Desde <select id="lvCortesFrom">' + opt(st) + '</select></label><label>Hasta <select id="lvCortesTo">' + opt(to) + '</select></label>' + (okH(cfg.from) || okH(cfg.to) ? '<button type="button" class="smallbtn ghost" id="lvCortesReset">Restablecer</button>' : '') + '</div>' +
    '<div class="veh-box cortes-box" id="lvCortesBox"><div class="veh-title">Cortes horarios · ' + String(st).padStart(2, '0') + ':00 a ' + String(to).padStart(2, '0') + ':59 · ' + now + '</div><table>' +
    '<tr><th></th><th>Paquetes</th><th>% proyect.</th><th>Vehículos</th><th>% vehíc.</th></tr>' +
    cortes.map(([l, hs]) => { const p = sum(hs, P), v = sum(hs, V); return '<tr' + (l === 'Post 20' ? ' class="vb-post"' : '') + '><td>' + l + '</td><td>' + N(p) + '</td><td class="vb-pct">' + pc(p, fc) + '</td><td>' + N(v) + '</td><td class="vb-pct">' + pc(v, totV) + '</td></tr>'; }).join('') +
    '</table></div><div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyCortes">📋 Copiar imagen</button><span id="lvCopyCortesMsg" class="muted"></span></div></section>';
}

// ---------- Mix de paquetes y % voluminoso por CPT (del CSV de TMS cargado; el FOS no trae medidas) ----------
// Mismos cálculos que la pestaña Mix voluminoso (desde su hora «Tomar ingresos desde») y SubCA / CPT.
function paintMixLive() {
  const t = state.sites[SITE]?.tms;
  if (!t?.by) return '<section class="lv-box lv-mix"><div class="lv-box-title">Mix de paquetes</div><p class="muted">Cargá el CSV de TMS de ' + NAME + ' (Resumen o la bitácora) para verlo.</p></section>';
  const st = Number.isInteger(Number(state.config.mixStart?.[SITE])) ? Number(state.config.mixStart[SITE]) : 9;
  const tot = { tot: 0, vol: 0, big: 0, sb: 0 };
  for (let h = st; h < 24; h++) { const x = t.by[h] || {}; for (const k in tot) tot[k] += Number(x[k]) || 0; }
  const pure = Math.max(0, tot.vol - tot.big - tot.sb), paq = Math.max(0, tot.tot - tot.vol);
  return '<section class="lv-box lv-mix"><div id="lvMixBox" class="lv-mix-box">' + pieCard('Mix de paquetes · desde ' + String(st).padStart(2, '0') + ':00 · TMS', [['Paquetería', paq], ['Voluminoso', pure], ['Bigger', tot.big], ['SuperBigger', tot.sb]]) + '</div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyMix">📋 Copiar imagen</button><span id="lvCopyMixMsg" class="muted"></span></div></section>';
}
function paintVolCpt() {
  const t = state.sites[SITE]?.tms; if (!t?.subcaGroups) return '';
  const mp = new Map((masters[SITE] || []).map(x => [String(x.subca).trim().toUpperCase(), x]));
  const m = new Map();
  for (const g of t.subcaGroups) {
    const cfg = mp.get(String(g.subca).trim().toUpperCase()), k = cfg?.cpt === '' || cfg?.cpt == null ? 'Sin CPT' : String(cfg.cpt);
    const x = m.get(k) || { cpt: k, total: 0, vol: 0 }; x.total += Number(g.total) || 0; x.vol += Number(g.vol) || 0; m.set(k, x);
  }
  const rows = [...m.values()].sort((a, b) => (a.cpt === 'Sin CPT') - (b.cpt === 'Sin CPT') || Number(a.cpt) - Number(b.cpt) || String(a.cpt).localeCompare(String(b.cpt)));
  if (!rows.length) return '';
  const T = rows.reduce((a, x) => ({ total: a.total + x.total, vol: a.vol + x.vol }), { total: 0, vol: 0 });
  const p = (n, d) => d ? pf.format(100 * n / d) + '%' : '—';
  const tr = (x, cls) => '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + esc(x.cpt) + '</td><td>' + N(x.total) + '</td><td class="vc-vol">' + p(x.vol, x.total) + '</td><td>' + p(x.total - x.vol, x.total) + '</td></tr>';
  return '<section class="lv-box lv-box-dark"><div id="lvVolCptBox" class="lv-volcpt"><div class="lv-box-title">% Voluminoso por CPT · TMS</div><table><tr><th>CPT</th><th>Piezas</th><th>% Voluminoso</th><th>% Paquetería</th></tr>' +
    rows.map(x => tr(x)).join('') + tr({ cpt: 'Total', ...T }, 'total') + '</table></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyVolCpt">📋 Copiar imagen</button><span id="lvCopyVolCptMsg" class="muted"></span></div></section>';
}

// ---------- SPR en vivo por hora (EasyDocking): misma tabla que «SPR por hora y tipo de vehículo» de Curvas ----------
// Desde la hora de inicio del inhub hasta la hora en curso. Celda = piezas ÷ vehículos de esa hora;
// TOTAL = piezas del rango ÷ vehículos del rango. Camioneta incluye MELI. Sin vehículos: —.
function paintSpr() {
  const r = live.ed; if (!r?.vehiclesByHour) return '';
  const st = adj().startHour, vh = r.vehiclesByHour, pk = r.packagesByTypeHour || {}, all = r.byHour || [];
  const nowH = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ }));
  const lastData = Array.from({ length: 24 }, (_, h) => h).filter(h => h >= st && (Number(vh[h]?.veh) || 0) > 0).pop();
  const end = Math.max(nowH >= st ? nowH : 23, lastData ?? st);
  const hours = Array.from({ length: end - st + 1 }, (_, i) => st + i);
  const val = (p, v) => v > 0 ? nf.format(Math.round(p / v)) : '—';
  const row = (label, ser, k, gen) => {
    const P = sum(hours, h => Number(ser?.[h]) || 0), V = sum(hours, h => Number(vh[h]?.[k]) || 0);
    return '<tr' + (gen ? ' class="spr-general"' : '') + '><th>' + label + '</th>' + hours.map(h => '<td>' + val(Number(ser?.[h]) || 0, Number(vh[h]?.[k]) || 0) + '</td>').join('') + '<td class="matrix-total">' + val(P, V) + '</td></tr>';
  };
  const now = new Date().toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  return '<section class="lv-veh lv-sprm"><div class="lv-sprm-scroll"><div class="lv-sprm-box" id="lvSprBox"><div class="lv-sprm-title" title="EasyDocking en vivo. Piezas ÷ vehículos de cada hora; TOTAL = piezas del rango ÷ vehículos del rango. Camioneta incluye MELI.">SPR por hora · pza/veh · ' + now + '</div><table><thead><tr><th>Vehículo</th>' +
    hours.map(h => '<th>' + String(h).padStart(2, '0') + '</th>').join('') + '<th>TOTAL</th></tr></thead><tbody>' +
    row('Chasis', pk.chasis, 'chasis') + row('Camioneta', pk.camioneta, 'camioneta') + row('Semi', pk.semi, 'semi') + row('Total general', all, 'veh', true) +
    '</tbody></table></div></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopySpr">📋 Copiar imagen</button><span id="lvCopySprMsg" class="muted"></span></div>' +
    '</section>';
}

// ---------- Auditoría PLO (planilla de auditorías, hoja Acumulado) ----------
// Solo Site = CIU y auditores que no son de Echeverría (sin «eev» ni «echeverria» en el nombre).
// Q HU auditado = HU distintas · Q shipments bipeado = renglones con «Shipment Bipeado» completo.
// Faltante / Sobrante / Cruzado / Sin manifestar = renglones con ese Estado (sin manifestar cuenta como desvío).
// % desvío = desvíos ÷ shipments auditados (todos los renglones de la auditoría: OK + desvíos),
//   así un faltante grande no da más de 100 %.
// % auditado s/inhub = Q shipments bipeado ÷ inhub neto de FOS de ese día operativo
//   (bipeado FOS − MELI Air excluido − post CPT/exclusiones), tomado de lo que vio esta app ese día.
// Usuarios: cada renglón con desvío cuenta una vez, así el total coincide con el del resumen.
const AUD_COLS = { Faltante: 'Faltante', Sobrante: 'Sobrante', Cruzado: 'Cruzados', 'Sin manifestar': 'Sin manif.' };
function audData() {
  const a = audit(SITE); if (!a?.days) return null;
  const hist = lsGet(LS.hist, {}) || {}, today = opDay();
  const all = Object.keys(a.days).sort().reverse();
  const dates = live.audDays ? all.slice(0, live.audDays) : all;
  const rows = dates.map(d => {
    const x = a.days[d], des = AUDIT_ESTADOS.reduce((n, k) => n + (x.est[k] || 0), 0);
    let inhub = Number(hist[d]); if (d === today) { const n = bipNeto(fosSummary()); if (n != null) inhub = n; }
    inhub = Number.isFinite(inhub) && inhub > 0 ? inhub : null;
    return { d, hus: x.hus, bip: x.bip, aud: x.rows, est: x.est, des, pDes: x.rows ? 100 * des / x.rows : null, inhub, pAud: inhub ? 100 * x.bip / inhub : null };
  });
  const T = { hus: sum(rows, r => r.hus), bip: sum(rows, r => r.bip), aud: sum(rows, r => r.aud), des: sum(rows, r => r.des), est: {} };
  for (const k of AUDIT_ESTADOS) T.est[k] = sum(rows, r => r.est[k] || 0);
  const withIn = rows.filter(r => r.inhub);
  T.inhub = withIn.length ? sum(withIn, r => r.inhub) : null;
  T.pDes = T.aud ? 100 * T.des / T.aud : null;
  T.pAud = T.inhub ? 100 * sum(withIn, r => r.bip) / T.inhub : null;
  const uDay = live.audUserDay === '*' ? '*' : dates.includes(live.audUserDay) ? live.audUserDay : (rows[0]?.d || '');
  const umap = {};
  for (const d of uDay === '*' ? dates : [uDay]) for (const [u, v] of Object.entries(a.users?.[d] || {})) { const x = umap[u] ??= { total: 0 }; for (const [k, n] of Object.entries(v)) x[k] = (x[k] || 0) + n; }
  const users = Object.entries(umap).map(([u, v]) => ({ u, ...v })).sort((p, q) => (p.u === '(sin usuario)') - (q.u === '(sin usuario)') || q.total - p.total);
  const uRow = uDay === '*' ? T : rows.find(r => r.d === uDay) || null;
  return { rows, T, users, uDay, uRow, dates, all, at: a.at };
}
// Torta de desvíos de auditoría (columna izquierda). Día elegible; % desvío = desvíos ÷ bipeado auditado.
const AUD_PIE = [['Faltante', 'Faltante', '#ff5c5c'], ['Sobrante', 'Sobrante', '#ffad18'], ['Cruzado', 'Cruzados', '#58a6ff'], ['Sin manifestar', 'Sin manifestar', '#b18cff']];
// Etiquetas con línea guía (nombre, cantidad y %) alrededor de la torta, como la de vehículos.
function audPieLabels(items, des) {
  if (!des) return '';
  // en píxeles sobre el cuadro fijo de la torta (340 × 230; centro 170,115; radio 75)
  const W = 300, H = 220, cx = 150, cy = 110, LH = 46;
  const vis = items.filter(x => x.n); let acc = 0;
  const L = vis.map(x => { const a = (acc + x.n / 2) / des * Math.PI * 2 - Math.PI / 2; acc += x.n; return { x, a, right: Math.cos(a) >= 0, y: cy + 88 * Math.sin(a) }; });
  for (const side of [true, false]) { // separa las etiquetas de cada lado para que no se pisen
    const g = L.filter(l => l.right === side).sort((p, q) => p.y - q.y);
    for (let i = 0; i < g.length; i++) g[i].y = Math.max(LH / 2, Math.min(H - LH / 2, i ? Math.max(g[i].y, g[i - 1].y + LH) : g[i].y));
    for (let i = g.length - 2; i >= 0; i--) g[i].y = Math.min(g[i].y, g[i + 1].y - LH);
  }
  return '<svg class="lv-audpie-leader" viewBox="0 0 ' + W + ' ' + H + '">' + L.map(({ x, a, right, y }) => {
    const px = cx + 74 * Math.cos(a), py = cy + 74 * Math.sin(a), x2 = cx + 80 * Math.cos(a), y2 = cy + 80 * Math.sin(a), x3 = right ? W - 70 : 70;
    return '<path d="M ' + px.toFixed(1) + ' ' + py.toFixed(1) + ' L ' + x2.toFixed(1) + ' ' + y2.toFixed(1) + ' L ' + x3 + ' ' + y.toFixed(1) + '" stroke="' + x.c + '" stroke-width="1.3" fill="none"/><circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="3.5" fill="#fff" stroke="' + x.c + '" stroke-width="2"/>';
  }).join('') + '</svg>' + L.map(({ x, right, y }) =>
    '<div class="lv-audpie-label" style="--c:' + x.c + ';' + (right ? 'right:0' : 'left:0') + ';top:' + y.toFixed(1) + 'px"><span>' + (x.l === 'Sin manifestar' ? 'Sin manif.' : x.l) + '</span><b>' + N(x.n) + '</b><em>' + pf.format(100 * x.n / des) + '%</em></div>').join('');
}
function audPieData() {
  const v = audData(); if (!v || !v.rows.length) return null;
  const day = live.audPieDay === '*' ? '*' : v.rows.some(r => r.d === live.audPieDay) ? live.audPieDay : v.rows[0].d;
  const r = day === '*' ? v.T : v.rows.find(x => x.d === day);
  const items = AUD_PIE.map(([k, l, c]) => ({ l, c, n: r.est[k] || 0 }));
  const title = day === '*' ? 'últimos ' + (live.audDays || 'todos los') + ' días' : dmy(day);
  return { v, day, r, items, des: r.des, pDesBip: r.bip ? 100 * r.des / r.bip : null, title };
}
// Imagen dibujada a mano (canvas) para que al pegarla quede igual de prolija que en pantalla.
function audPieCanvas() {
  const d = audPieData(); if (!d) return null;
  const { r, items, des, pDesBip, title } = d, P = x => x == null || !Number.isFinite(x) ? '—' : pf.format(x) + '%';
  const sc = 2, W = 960, H = 600, c = document.createElement('canvas'); c.width = W * sc; c.height = H * sc;
  const g = c.getContext('2d'); g.scale(sc, sc); g.textBaseline = 'middle';
  const F = 'Arial', txt = (t, x, y, o = {}) => { g.font = (o.w || 'bold') + ' ' + (o.size || 16) + 'px ' + F; g.fillStyle = o.color || '#fff'; g.textAlign = o.align || 'left'; g.fillText(t, x, y); };
  const rr = (x, y, w, h, rad, fill, line, lw = 1.5) => { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, rad); else g.rect(x, y, w, h); if (fill) { g.fillStyle = fill; g.fill(); } if (line) { g.strokeStyle = line; g.lineWidth = lw; g.stroke(); } };
  const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, '#101c31'); bg.addColorStop(1, '#0d1729');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H); rr(4, 4, W - 8, H - 8, 18, bg, '#34455f');
  txt('Desvíos de auditoría · ' + SC.aud, 30, 40, { size: 26 }); txt(title + ' · Google Sheets', 30, 70, { size: 14, w: 'normal', color: '#9aaecb' });
  g.fillStyle = '#2b3d55'; g.fillRect(30, 90, W - 60, 1);
  // KPIs
  const kp = [['HUs AUDITADAS', N(r.hus)], ['BIPEADO AUDITADO', N(r.bip)], ['% AUDITADO S/ INHUB', P(r.pAud)], ['TOTAL DESVÍOS', N(des)], ['% DESVÍO S/ BIPEADO', P(pDesBip), true]];
  const kw = (W - 60 - 4 * 12) / 5;
  kp.forEach(([l, val, main], i) => { const x = 30 + i * (kw + 12); rr(x, 106, kw, 78, 10, '#17243a', main ? '#ffd400' : '#33465f', main ? 2.5 : 1.2); txt(l, x + kw / 2, 128, { size: 11.5, color: '#92a8c5', align: 'center' }); txt(val, x + kw / 2, 160, { size: main ? 30 : 27, color: main ? '#ffd400' : '#fff', align: 'center' }); });
  // torta
  const cx = 292, cy = 362, R = 120, Ri = 64;
  g.beginPath(); g.arc(cx, cy, R + 7, 0, Math.PI * 2); g.fillStyle = '#243752'; g.fill();
  let a0 = -Math.PI / 2; const lab = [];
  if (!des) { g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fillStyle = '#2b3d55'; g.fill(); }
  for (const x of items) { if (!x.n || !des) continue; const a1 = a0 + x.n / des * Math.PI * 2; g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, R, a0, a1); g.closePath(); g.fillStyle = x.c; g.fill(); const m = (a0 + a1) / 2; lab.push({ x, a: m, right: Math.cos(m) >= 0, y: cy + (R + 40) * Math.sin(m) }); a0 = a1; }
  g.beginPath(); g.arc(cx, cy, Ri, 0, Math.PI * 2); g.fillStyle = '#101b30'; g.fill(); g.strokeStyle = '#101b30'; g.lineWidth = 6; g.stroke();
  txt(N(des), cx, cy - 8, { size: 36, align: 'center' }); txt('desvíos', cx, cy + 22, { size: 14, w: 'normal', color: '#aabbd4', align: 'center' });
  const LH = 66, LW = 106, top = 205, bot = 540;
  for (const side of [true, false]) {
    const gr = lab.filter(l => l.right === side).sort((p, q) => p.y - q.y);
    for (let i = 0; i < gr.length; i++) gr[i].y = Math.max(top + LH / 2, Math.min(bot - LH / 2, i ? Math.max(gr[i].y, gr[i - 1].y + LH) : gr[i].y));
    for (let i = gr.length - 2; i >= 0; i--) gr[i].y = Math.min(gr[i].y, gr[i + 1].y - LH);
  }
  for (const { x, a, right, y } of lab) {
    const px = cx + (R + 4) * Math.cos(a), py = cy + (R + 4) * Math.sin(a), x2 = cx + (R + 22) * Math.cos(a), y2 = cy + (R + 22) * Math.sin(a);
    const lx = right ? cx + R + 40 : cx - R - 40 - LW, ex = right ? lx : lx + LW;
    g.strokeStyle = x.c; g.lineWidth = 2; g.beginPath(); g.moveTo(px, py); g.lineTo(x2, y2); g.lineTo(ex, y); g.stroke();
    g.beginPath(); g.arc(px, py, 5, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill(); g.strokeStyle = x.c; g.lineWidth = 2.5; g.stroke();
    rr(lx, y - LH / 2 + 4, LW, LH - 8, 8, '#182840', x.c, 1.5);
    txt(x.l, lx + LW / 2, y - 16, { size: 12.5, color: x.c, align: 'center' }); txt(N(x.n), lx + LW / 2, y + 2, { size: 19, align: 'center' }); txt(pf.format(100 * x.n / des) + '%', lx + LW / 2, y + 20, { size: 13, color: x.c, align: 'center' });
  }
  // tarjetas
  const cxL = 584, cw = W - 30 - cxL, ch = 72, cg = 10, cy0 = 214;
  items.forEach((x, i) => {
    const y = cy0 + i * (ch + cg);
    const gr = g.createLinearGradient(cxL, 0, cxL + cw, 0); gr.addColorStop(0, '#192941'); gr.addColorStop(1, '#152238');
    rr(cxL, y, cw, ch, 10, gr, '#33465f', 1.2); g.fillStyle = x.c; g.fillRect(cxL, y + 2, 5, ch - 4);
    g.beginPath(); g.arc(cxL + 24, y + 24, 6, 0, Math.PI * 2); g.fillStyle = x.c; g.fill();
    txt(x.l, cxL + 38, y + 24, { size: 18, color: x.c }); txt(N(x.n), cxL + cw - 16, y + 24, { size: 24, align: 'right' });
    txt(P(des ? 100 * x.n / des : 0) + ' de desvíos', cxL + 38, y + 52, { size: 14, color: '#aabbd4' }); txt(P(r.bip ? 100 * x.n / r.bip : null) + ' s/ bipeado', cxL + cw - 16, y + 52, { size: 14, color: '#aabbd4', align: 'right' });
  });
  g.fillStyle = '#2b3d55'; g.fillRect(30, 552, W - 60, 1);
  txt('TOTAL · ' + N(des) + ' desvíos sobre ' + N(r.bip) + ' bipeados auditados = ' + P(pDesBip), W - 30, 575, { size: 16, color: '#cbd8eb', align: 'right' });
  return c;
}
function paintAudPie() {
  if (!gsAvailable()) return '';
  const d = audPieData(); if (!d) return '';
  const { v, day, r, items, des, pDesBip, title } = d;
  const P = x => x == null || !Number.isFinite(x) ? '—' : pf.format(x) + '%';
  let acc = 0;
  const grad = des ? items.filter(x => x.n).map(x => { const a = acc; acc += 100 * x.n / des; return x.c + ' ' + a + '% ' + acc + '%'; }).join(',') : '#2b3d55 0% 100%';
  const opt = (val, l) => '<option value="' + val + '"' + (val === day ? ' selected' : '') + '>' + l + '</option>';
  return '<section class="lv-audpie-wrap"><div class="lv-cortes-filter" data-snap-hide><label>Día <select id="lvAudPieDay">' + v.rows.map(x => opt(x.d, dmy(x.d))).join('') + opt('*', 'Período (' + (live.audDays ? 'últ. ' + live.audDays : 'todos') + ')') + '</select></label></div>' +
    '<div class="lv-audpie" id="lvAudPie"><div class="lv-audpie-head"><div><h3>Desvíos de auditoría · ' + SC.aud + '</h3><p>' + title + ' · Google Sheets</p></div></div>' +
    '<div class="lv-audpie-kpis"><div><span>HUs auditadas</span><b>' + N(r.hus) + '</b></div><div><span>Bipeado auditado</span><b>' + N(r.bip) + '</b></div><div><span>% auditado s/ inhub</span><b>' + P(r.pAud) + '</b></div><div><span>Total desvíos</span><b>' + N(des) + '</b></div><div class="lv-audpie-main ' + (des ? 'bad' : 'ok') + '"><span>% desvío s/ bipeado</span><b>' + P(pDesBip) + '</b></div></div>' +
    '<div class="lv-audpie-body"><div class="lv-audpie-chart"><div class="lv-audpie-pie" style="background:conic-gradient(' + grad + ')"><div>' + N(des) + '<small>desvíos</small></div></div>' + audPieLabels(items, des) + '</div><div class="lv-audpie-cards">' +
    items.map(x => '<div class="lv-audpie-card" style="--c:' + x.c + '"><div class="t"><b><i></i>' + x.l + '</b><span class="q">' + N(x.n) + '</span></div><div class="s"><span><b>' + P(des ? 100 * x.n / des : 0) + '</b> de desvíos</span><span><b>' + P(r.bip ? 100 * x.n / r.bip : null) + '</b> s/ bipeado</span></div></div>').join('') +
    '</div></div><div class="lv-audpie-foot">TOTAL · ' + N(des) + ' desvíos sobre ' + N(r.bip) + ' bipeados auditados = ' + P(pDesBip) + '</div></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="lvCopyAudPie">📋 Copiar imagen</button><span id="lvCopyAudPieMsg" class="muted"></span></div></section>';
}
function paintAudit() {
  if (!gsAvailable()) return '';
  const v = audData();
  const head = '<div class="aud-head"><h3>Auditoría · ' + SC.aud + '</h3>';
  if (!v) return '<section class="aud-card" id="lvAud">' + head + '</div><p class="muted">Sin datos de auditoría todavía. Tocá «Conectar Google» e iniciá sesión con la cuenta que tiene acceso a la planilla de auditorías.</p></section>';
  const pc = p => p == null ? '—' : pf.format(p) + '%';
  const n0 = n => n ? N(n) : '<span class="aud-zero">0</span>';
  const tr = (label, r, cls) => '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td class="aud-left">' + label + '</td><td>' + N(r.hus) + '</td><td>' + N(r.bip) + '</td>' +
    Object.keys(AUD_COLS).map(k => '<td>' + n0(r.est[k] || 0) + '</td>').join('') +
    '<td class="aud-strong">' + N(r.des) + '</td><td class="aud-strong">' + pc(r.pDes) + '</td><td>' + (r.inhub == null ? '—' : N(r.inhub)) + '</td><td>' + pc(r.pAud) + '</td></tr>';
  const opt = (val, l, sel) => '<option value="' + val + '"' + (sel ? ' selected' : '') + '>' + l + '</option>';
  const top = v.users.filter(u => u.u !== '(sin usuario)').slice(0, 10), sinU = v.users.find(u => u.u === '(sin usuario)');
  const rest = v.users.filter(u => u.u !== '(sin usuario)').slice(10);
  const restT = rest.reduce((a, u) => { a.total += u.total; for (const k of AUDIT_ESTADOS) a[k] = (a[k] || 0) + (u[k] || 0); return a; }, { total: 0 });
  const uLine = (name, u, cls) => '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td class="aud-left">' + name + '</td><td class="aud-strong">' + N(u.total) + '</td>' + AUDIT_ESTADOS.map(k => '<td>' + (u[k] ? N(u[k]) : '') + '</td>').join('') + '</tr>';
  const uTot = v.users.reduce((a, u) => { a.total += u.total; for (const k of AUDIT_ESTADOS) a[k] = (a[k] || 0) + (u[k] || 0); return a; }, { total: 0 });
  const when = v.at ? new Date(v.at).toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : '';
  const uTitle = v.uDay === '*' ? 'período' : dmy(v.uDay);
  return '<section class="aud-card" id="lvAud">' + head + '<span class="muted">' + (SITE === 'echeverria' ? 'Site EEV o auditor de Echeverría' : 'CIU · sin auditores de Echeverría') + ' · leída ' + when + '</span></div>' +
    '<div class="aud-tools" data-snap-hide><label>Días <select id="lvAudDays">' + [[7, 'Últimos 7'], [14, 'Últimos 14'], [30, 'Últimos 30'], [0, 'Todos']].map(([n, l]) => opt(n, l, n === live.audDays)).join('') + '</select></label>' +
    '<label>Usuarios de <select id="lvAudUser">' + opt('*', 'Todo el período', v.uDay === '*') + v.dates.map(d => opt(d, dmy(d), d === v.uDay)).join('') + '</select></label>' +
    '<button class="smallbtn primary" id="lvCopyAud">📋 Copiar imagen</button><button class="smallbtn ghost" id="lvAudRefresh">Actualizar planillas</button><span id="lvCopyAudMsg" class="muted"></span></div>' +
    '<div class="aud-wrap"><table class="aud-table"><tr><th class="aud-left">Fecha</th><th>Q HU<br>auditado</th><th>Q shipments<br>bipeado</th>' + Object.values(AUD_COLS).map(x => '<th>' + x + '</th>').join('') + '<th>Total<br>desvíos</th><th>% desvío</th><th>Inhub FOS<br>neto</th><th>% auditado<br>s/inhub</th></tr>' +
    v.rows.map(r => tr(dmy(r.d).slice(0, 5), r)).join('') + tr('Total', v.T, 'aud-total') + '</table></div>' +
    '<div class="aud-wrap aud-users"><table class="aud-table"><tr><th class="aud-left">Usuarios con desvíos · ' + uTitle + '</th><th>Desvíos</th><th>Faltante</th><th>Sobrante</th><th>Cruzados</th><th>Sin manif.</th></tr>' +
    (top.length || sinU ? top.map(u => uLine(esc(u.u), u)).join('') + (rest.length ? uLine('Otros ' + rest.length + ' usuarios', restT, 'aud-sub') : '') + (sinU ? uLine('Sin usuario de armado', sinU, 'aud-sub') : '') + uLine('Total', uTot, 'aud-total') : '<tr><td colspan="6">Sin desvíos</td></tr>') +
    '</table></div>' +
    (v.uRow && v.uRow.des !== uTot.total ? '<p class="lv-oc-foot">⚠ El total de usuarios (' + N(uTot.total) + ') no coincide con el resumen (' + N(v.uRow.des) + '): tocá «Actualizar planillas».</p>' : '') +
    '<p class="lv-oc-foot" data-snap-hide>% desvío = desvíos ÷ shipments auditados (OK + desvíos). % auditado = bipeados ÷ inhub FOS neto del día (se guarda los días que la app está abierta; si no, «—»). Sin usuario de armado = sobrantes y sin manifestar, que no tienen usuario.</p></section>';
}

function paintDescargas() {
  const r = live.ed;
  if (!r) return '<p class="muted">' + (live.edNeedsLogin ? 'Tocá «Conectar EasyDocking», iniciá sesión y cerrá esa ventana.' : live.edError ? esc(live.edError) : 'Esperando datos de EasyDocking…') + '</p>';
  const fc = projection(), by = r.byHour || [], veh = r.vehiclesByHour || [];
  const st = adj().startHour, ef = edFrom(r);
  const hours = []; for (let h = st; h < 24; h++) if ((by[h] || 0) > 0 || (veh[h]?.veh || 0) > 0) hours.push(h);
  const prevNote = ef.prevPk || ef.prevVeh ? '<p class="muted lv-note">No se cuentan ' + N(ef.prevPk) + ' paquetes y ' + N(ef.prevVeh) + ' vehículos registrados antes de las ' + String(st).padStart(2, '0') + ':00 (inicio del inhub).</p>' : '';
  if (!hours.length) return prevNote + '<p class="muted">Todavía no hay descargas registradas desde las ' + String(st).padStart(2, '0') + ':00.</p>';
  const max = Math.max(1, ...hours.map(h => by[h] || 0));
  let acum = 0, vacum = 0;
  const rows = hours.map(h => {
    acum += by[h] || 0; vacum += veh[h]?.veh || 0;
    return '<tr><td>' + String(h).padStart(2, '0') + ':00</td><td><div class="lv-bar"><i style="width:' + ((by[h] || 0) / max * 100).toFixed(1) + '%"></i><span>' + N(by[h] || 0) + '</span></div></td><td>' + N(acum) + '</td><td>' + (fc ? P(pct(acum, fc)) : '—') + '</td><td>' + N(veh[h]?.veh || 0) + '</td><td>' + N(veh[h]?.camioneta || 0) + '</td><td>' + N(veh[h]?.chasis || 0) + '</td><td>' + N(veh[h]?.semi || 0) + '</td><td>' + N(vacum) + '</td></tr>';
  }).join('');
  const tv = ef.veh, tp = ef.pk;
  return '<div class="kpi-grid lv-kpis">' + kpi('Paquetes descargados', N(tp), 'desde las ' + String(st).padStart(2, '0') + ':00') + kpi('Vehículos', N(tv), '') +
    kpi('SPR', tv ? N(tp / tv) + ' pza/veh' : '—', 'paquetes ÷ vehículos') + kpi('Último registro', r.lastTs ? new Date(r.lastTs).toLocaleTimeString('es-AR', { hourCycle: 'h23' }) : '—', 'EasyDocking ' + esc(r.date || '')) + '</div>' +
    prevNote + '<div class="scroll"><table class="lv-table"><tr><th>Hora</th><th>Paquetes</th><th>Acumulado</th><th>% proyectado</th><th>Vehículos</th><th>Camioneta</th><th>Chasis</th><th>Semi</th><th>Veh. acum.</th></tr>' + rows + '</table></div>';
}

function paintHu() {
  if (!live.fos) return '<p class="muted">' + (live.fosNeedsLogin ? 'Tocá «Conectar FOS» e iniciá sesión con tu cuenta.' : live.fosError ? esc(live.fosError) : 'Esperando datos de FOS…') + '</p>';
  const F = filas(); if (!F.length) return '<p class="muted">FOS no informó CPT para los días consultados.</p>';
  const T = k => sum(F, f => f[k]);
  const cpts = [...new Set(F.map(f => f.cptIso))];
  const rows = F.map(f => '<tr class="lv-row" data-k="' + esc(f.key) + '"><td>' + (live.expanded.has(f.key) ? '▾ ' : '▸ ') + f.cpt + '</td><td class="lv-left">' + (f.ola ? '<i class="lv-dot" style="background:' + f.olaColor + '"></i>' + esc(f.ola) : '') + '</td>' +
    '<td>' + N(f.piezas) + '</td><td>' + N(f.procesadas) + '</td><td>' + N(f.enHuCerrado) + '</td><td>' + N(f.pendHu) + '</td><td class="' + tone(f.avance) + '">' + P(f.avance) + '</td><td class="' + tone(f.oot) + '">' + P(f.oot) + '</td><td>' + N(f.listos) + '</td><td>' + N(f.husAbiertas) + '</td><td>' + N(f.husEnviadas) + '</td><td>' + N(f.atrasos) + '</td></tr>' +
    (live.expanded.has(f.key) ? f.zonas.slice().sort((a, b) => b.pendHu - a.pendHu).map(z => '<tr class="lv-zone"><td>↳</td><td class="lv-left">' + esc(z.zona) + (z.listos ? ' <button class="smallbtn primary" data-ship="' + esc(f.key) + '||' + esc(z.zona) + '">📦 ' + N(z.listos) + '</button>' : '') + '</td><td>' + N(z.piezas) + '</td><td>' + N(z.procesadas) + '</td><td>' + N(z.enHuCerrado) + '</td><td>' + N(z.pendHu) + '</td><td>' + P(z.avance) + '</td><td>' + P(z.oot) + '</td><td>' + N(z.listos) + '</td><td>' + N(z.husAbiertas) + '</td><td>' + N(z.husEnviadas) + '</td><td>' + N(z.atrasos) + '</td></tr>').join('') : '')).join('');
  return '<div class="lv-bar-tools">' +
    '<label>Agrupar <select id="lvGroup"><option value="cptola"' + (live.groupBy === 'cptola' ? ' selected' : '') + '>CPT + ola</option><option value="cpt"' + (live.groupBy === 'cpt' ? ' selected' : '') + '>Solo CPT</option></select></label>' +
    '<label>CPT para exportar <select id="lvCpt"><option value="">Todos</option>' + cpts.map(c => '<option value="' + c + '"' + (c === live.cptFilter ? ' selected' : '') + '>' + fecha(c) + ' ' + hora(c) + '</option>').join('') + '</select></label>' +
    '<button class="smallbtn ghost" id="lvExpCpt">Exportar por CPT</button><button class="smallbtn ghost" id="lvExpZona">Exportar por zona</button><button class="smallbtn primary" id="lvExpShip">Exportar shipments pendientes</button>' +
    '<span class="muted">Clic en un CPT para ver sus zonas · 📦 = shipments pendientes de armado</span></div>' +
    '<div class="scroll lv-hu"><table class="lv-table"><tr><th>CPT</th><th>Ola</th><th>Piezas</th><th>Procesadas</th><th>En HU cerrado</th><th>Pend. HU</th><th>% Avance</th><th>OOT</th><th>Listos assembly</th><th>HUs abiertas</th><th>HUs enviadas</th><th>Atrasos</th></tr>' + rows +
    '<tr class="lv-total"><td colspan="2">TOTAL</td><td>' + N(T('piezas')) + '</td><td>' + N(T('procesadas')) + '</td><td>' + N(T('enHuCerrado')) + '</td><td>' + N(T('pendHu')) + '</td><td>' + P(pct(T('enHuCerrado'), T('piezas'))) + '</td><td>' + P(pct(sum(F, f => f.oot * f.piezas / 100), T('piezas'))) + '</td><td>' + N(T('listos')) + '</td><td>' + N(T('husAbiertas')) + '</td><td>' + N(T('husEnviadas')) + '</td><td>' + N(T('atrasos')) + '</td></tr></table></div>';
}

// ---------- Bitácora FOS vs TMS (Looker) ----------
// Cada TMS que se carga acá queda como una fila: hora en que se cargó (reloj de la PC), último bipeo que trae
// el archivo, TMS «Inhub c/Post CPT» y el FOS leído en ese momento, bruto (suma de los días del FOS marcados,
// sin exclusiones ni MELI Air) y ajustado (el bipeado del panel de velocidades). Diferencia = FOS − TMS.
function cmpRows() { const all = lsGet(LS.cmp, {}) || {}; return Array.isArray(all[opDay()]) ? all[opDay()] : []; }
function cmpSave(rows) { const all = lsGet(LS.cmp, {}) || {}; all[opDay()] = rows; const keep = Object.keys(all).sort().slice(-20), out = {}; for (const k of keep) out[k] = all[k]; lsSet(LS.cmp, out); }
function cmpAdd(file, at, snap) {
  const t = state.sites[SITE]?.tms; if (!t) return;
  const rows = cmpRows();
  rows.push({ at, file: file?.name || '', lastBip: t.maxInTs || null, tms: t.totalConPost ?? t.total ?? null, ...snap });
  rows.sort((a, b) => a.at - b.at); cmpSave(rows);
}
function cmpSnap() {
  const s = fosSummary();
  return { fosAt: live.fos?.fetchedAt || null, fosB: s ? s.bipeados : null, fosN: s ? bipNeto(s) : null };
}
const hhmm = ms => ms ? new Date(ms).toLocaleTimeString('es-AR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : '—';
function cmpChart(rows) {
  const pts = rows.filter(r => r.tms != null);
  if (pts.length < 2) return '';
  const W = 760, H = 230, L = 64, R = 16, T = 16, B = 34, xs = pts.map(r => r.at), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const vals = pts.flatMap(r => [r.tms, r.fosB, r.fosN].filter(v => v != null)), y0 = Math.min(...vals) * 0.98, y1 = Math.max(...vals) * 1.02;
  const X = v => L + (x1 > x0 ? (v - x0) / (x1 - x0) : 0.5) * (W - L - R), Y = v => T + (1 - (v - y0) / ((y1 - y0) || 1)) * (H - T - B);
  const line = (k, c, dash) => { const p = pts.filter(r => r[k] != null); return p.length ? '<polyline fill="none" stroke="' + c + '" stroke-width="2.5"' + (dash ? ' stroke-dasharray="6 4"' : '') + ' points="' + p.map(r => X(r.at).toFixed(1) + ',' + Y(r[k]).toFixed(1)).join(' ') + '"/>' + p.map(r => '<circle cx="' + X(r.at).toFixed(1) + '" cy="' + Y(r[k]).toFixed(1) + '" r="3" fill="' + c + '"/>').join('') : ''; };
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => y0 + f * (y1 - y0));
  return '<svg class="cmp-chart" viewBox="0 0 ' + W + ' ' + H + '" width="100%">' +
    ticks.map(v => '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '" stroke="#e5eaf1"/><text x="' + (L - 6) + '" y="' + (Y(v) + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="#64748b">' + N(Math.round(v)) + '</text>').join('') +
    pts.map(r => '<text x="' + X(r.at).toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" font-size="11" fill="#64748b">' + hhmm(r.at) + '</text>').join('') +
    line('tms', '#0f2f57') + line('fosB', '#ea580c', true) + line('fosN', '#16a34a') +
    '</svg><div class="cmp-legend"><span style="color:#0f2f57">● TMS (Looker)</span><span style="color:#ea580c">● FOS bruto</span><span style="color:#16a34a">● FOS ajustado</span></div>';
}
function paintBitacora() {
  if (!api()) return '';
  const rows = cmpRows(), dif = (a, b) => a == null || b == null ? '—' : (a - b > 0 ? '+' : '') + N(a - b);
  const pc = (a, b) => a == null || !b ? '—' : ((a - b) / b * 100).toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
  return '<section class="aud-card cmp-card" id="lvCmp"><div class="aud-head"><h3>Bitácora FOS vs TMS (Looker) · ' + opDayLabel() + '</h3><span class="muted">cada carga de TMS queda registrada con el FOS de ese momento</span></div>' +
    '<div class="aud-tools" data-snap-hide><label class="lv-file">Cargar TMS de ' + NAME + ' <input id="lvCmpFile" type="file" accept=".csv,.txt"></label>' +
    '<button class="smallbtn primary" id="lvCopyCmp">📋 Copiar imagen</button><button class="smallbtn ghost" id="lvCmpCsv">Exportar CSV</button>' + (rows.length ? '<button class="smallbtn ghost" id="lvCmpClear">Borrar el día</button>' : '') + '<span id="lvCmpMsg" class="muted"></span></div>' +
    (rows.length ? '<div class="aud-wrap"><table class="aud-table"><tr><th>Hora de carga</th><th>Último bipeo<br>en el TMS</th><th>TMS (Looker)<br>Inhub c/Post CPT</th><th>FOS bruto</th><th>Dif. bruto</th><th>%</th><th>FOS ajustado</th><th>Dif. ajustado</th><th>%</th><th data-snap-hide></th></tr>' +
      rows.map((r, i) => '<tr><td class="aud-strong">' + hhmm(r.at) + '</td><td>' + hhmm(r.lastBip) + '</td><td class="aud-strong">' + N(r.tms) + '</td><td>' + N(r.fosB) + '</td><td class="aud-strong">' + dif(r.fosB, r.tms) + '</td><td>' + pc(r.fosB, r.tms) + '</td><td>' + N(r.fosN) + '</td><td class="aud-strong">' + dif(r.fosN, r.tms) + '</td><td>' + pc(r.fosN, r.tms) + '</td><td data-snap-hide><button class="smallbtn ghost" data-cmp-del="' + i + '" title="Borrar esta fila">✕</button></td></tr>').join('') +
      '</table></div>' + cmpChart(rows) : '<p class="muted">Cargá acá el TMS de ' + NAME + ' cada vez que lo descargues (cada 15 minutos). Se procesa solo y se guarda una fila con la hora de tu PC y el FOS de ese momento.</p>') +
    '<p class="lv-oc-foot">Hora de carga = reloj de esta PC al elegir el archivo; el FOS es la lectura en vivo de ese momento. FOS bruto = días del FOS marcados, sin exclusiones y con MELI Air. FOS ajustado = el bipeado del panel de velocidades' + (adj().excludeAir ? ' (sin MELI Air' : ' (con MELI Air') + ', menos exclusiones). Diferencia = FOS − TMS; % sobre el TMS.</p></section>';
}

function paintComparacion() {
  const t = state.sites[SITE]?.tms, r = state.sites[SITE]?.registros, s = fosSummary();
  if (!t && !r) return '<p class="muted">Cargá y procesá el TMS y/o Registros descarga de ' + NAME + ' en Resumen ejecutivo para comparar lo en vivo con lo cargado a mano.</p>';
  const row = (label, vivo, manual, nota) => '<tr><td class="lv-left">' + label + '</td><td>' + N(vivo) + '</td><td>' + N(manual) + '</td><td>' + (vivo != null && manual != null ? (vivo - manual >= 0 ? '+' : '') + N(vivo - manual) : '—') + '</td><td class="lv-left muted">' + nota + '</td></tr>';
  return '<div class="scroll"><table class="lv-table"><tr><th>Indicador</th><th>En vivo</th><th>CSV cargado</th><th>Diferencia</th><th>Fuente</th></tr>' +
    row('Bipeado / Inhub', bipNeto(s), t?.totalConPost ?? null, 'FOS ajustado (− ' + (adj().excludeAir ? 'MELI Air y ' : '') + 'exclusiones) vs TMS «Inhub c/Post CPT»') +
    row('Paquetes descargados', live.ed ? edFrom(live.ed).pk : null, r ? edFrom(r).pk : null, 'EasyDocking en vivo vs Registros cargado, ambos desde la hora de inicio') +
    row('Vehículos', live.ed ? edFrom(live.ed).veh : null, r ? edFrom(r).veh : null, 'Mismo cálculo, desde la hora de inicio') +
    '</table></div><p class="muted lv-note">El CSV refleja el momento en que lo descargaste; lo en vivo, la última consulta. Si las reglas coinciden, la diferencia es lo que ingresó entre ambos momentos.</p>';
}

// Mientras se escribe en un campo de la zona de datos no se repinta (se perdería lo tipeado).
// Solo se espera para redibujar mientras se escribe (texto, número, hora). Una casilla o una lista se
// aplican al instante: antes, al tildar «Control HU con los días siguientes» la casilla quedaba con el
// foco y el cuadro no se actualizaba hasta hacer clic en otro lado.
const editing = host => { const ae = document.activeElement; return !!ae && host.contains(ae) && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && !/^(checkbox|radio|file|button|submit)$/i.test(ae.type))); };
function deferPaint(host) {
  if (live.pendingPaint) return;
  live.pendingPaint = true;
  host.addEventListener('focusout', function wait() {
    setTimeout(() => { if (editing(host)) return; host.removeEventListener('focusout', wait); live.pendingPaint = false; paint(); }, 0);
  });
}
// Solo se dibuja la pestaña que está a la vista: con dos monitores en vivo (y la lectura cada pocos
// segundos) redibujar las pestañas ocultas hacía lenta toda la app. Los datos se siguen leyendo igual
// y la pestaña se dibuja al abrirla.
const visible = () => rootEl().classList.contains('active');
function paint() {
  if (!visible()) { live.dirty = true; autoTmsResumen(); return; }
  live.dirty = false;
  paintStatus();
  const ai = $('lvAdjInfo'); if (ai) ai.innerHTML = adjInfoText();
  const bt = $('lvExcTms'); if (bt) { const f = tmsFile(); bt.textContent = f ? 'Usar el TMS de Resumen (' + f.name + ')' : 'Usar el TMS de Resumen'; bt.disabled = !f; }
  autoTmsResumen();
  const mi = $('lvExcN'); if (mi && document.activeElement !== mi) mi.value = adj().manual || '';
  const fd = $('lvFosDays');
  if (fd && !fd.contains(document.activeElement)) {
    const reps = live.fos?.reports || [], on = new Set(fosReps().map(r => r.day));
    fd.innerHTML = reps.length ? '<b>Días del FOS:</b> ' + reps.map(r => '<label class="lv-check" title="' + (r.own ? 'Reporte con fecha del mismo día operativo: normalmente es el inhub del día anterior' : 'Reporte del FOS de ese día') + '"><input type="checkbox" data-fosday="' + r.day + '"' + (on.has(r.day) ? ' checked' : '') + '> ' + dayLbl(r.day) + ' · ' + N(repTot(r)) + (r.own ? ' (del día)' : '') + '</label>').join('') + (adj().fosSel ? ' <button type="button" class="smallbtn ghost" id="lvFosAuto">Automático</button>' : '') : '';
    const fa = $('lvFosAuto'); if (fa) fa.onclick = () => { saveAdj({ fosSel: null, fosSeen: null }); paint(); };
  }
  const pi = projInfo(), fi = $('lvFc'), fs = $('lvFcSrc');
  if (fi && document.activeElement !== fi) { fi.value = pi.manual ? pi.v : ''; fi.placeholder = pi.v ? nf.format(pi.v) : 'paquetes'; }
  if (fs) fs.textContent = pi.v ? (pi.manual ? 'escrito a mano (borralo para volver al automático)' : 'automático: ' + pi.src) : 'sin proyectado: conectá Google o escribilo';
  const host = $('lvData'); if (!host) return;
  // al elegir una opción de una lista se suelta el foco, así el cuadro se actualiza enseguida
  if (!host.dataset.selBlur) { host.dataset.selBlur = '1'; host.addEventListener('change', e => { if (e.target.tagName === 'SELECT' || /^(checkbox|radio)$/i.test(e.target.type || '')) e.target.blur(); }, true); }
  if (editing(host)) { deferPaint(host); return; }
  const scroll = host.querySelector('.lv-hu')?.scrollTop || 0;
  host.innerHTML =
    '<div class="lv-top"><div class="lv-left">' + paintSpeed() + paintSpr() + paintMixLive() + paintVeh() + paintCortes() + paintAudPie() + '</div><div class="lv-right">' + paintHuControl() + paintConectados() + paintVolCpt() + '</div></div>' +
    paintAudit() +
    paintBitacora() +
    (api()?.tmsHus ? '<details class="lv-fold" id="lvMlfFold"' + (live.mlfOpen ? ' open' : '') + '><summary>HUs en vivo · MLF (TMS) · tocá para ver u ocultar</summary>' + paintMlf() + '</details>' : '') +
    (fosSummary() ? '<p class="muted lv-note">Días de reporte del FOS sumados en el bipeado y la velocidad: ' + esc(fosSummary().dias.join(' + ')) + (adj().fosSel ? ' (elegidos a mano)' : ' (automático)') + '</p>' : '') +
    '<article class="card"><h2>Descargas en vivo · EasyDocking</h2>' + paintDescargas() + '</article>' +
    '<article class="card"><h2>Detalle por CPT, ola y zona · shipments pendientes</h2>' + paintHu() + '</article>' +
    '<article class="card"><h2>En vivo vs CSV cargado</h2>' + paintComparacion() + '</article>';
  const hu = host.querySelector('.lv-hu'); if (hu) hu.scrollTop = scroll;
  host.querySelectorAll('tr.lv-row').forEach(tr => tr.onclick = () => { const k = tr.dataset.k; live.expanded.has(k) ? live.expanded.delete(k) : live.expanded.add(k); paint(); });
  host.querySelectorAll('[data-ship]').forEach(b => b.onclick = ev => {
    ev.stopPropagation(); const [k, zn] = b.dataset.ship.split('||'); const f = filas().find(x => x.key === k); const z = f?.zonas.find(x => x.zona === zn); if (z) verShipments(z);
  });
  const g = $('lvGroup'); if (g) g.onchange = () => { live.groupBy = g.value; live.expanded.clear(); paint(); };
  const c = $('lvCpt'); if (c) c.onchange = () => { live.cptFilter = c.value; };
  const e1 = $('lvExpCpt'); if (e1) e1.onclick = () => csv(filas().filter(f => !live.cptFilter || f.cptIso === live.cptFilter).map(COLS_CPT), 'vivo_hu_por_cpt');
  const e2 = $('lvExpZona'); if (e2) e2.onclick = () => csv(zonas().filter(z => !live.cptFilter || z.cptIso === live.cptFilter).map(COLS_Z), 'vivo_hu_por_zona');
  const e3 = $('lvExpShip'); if (e3) e3.onclick = exportarShipments;
  const ci = $('lvCopyImg'); if (ci) ci.onclick = copySpeedImage;
  const ch = $('lvCopyHu'); if (ch) ch.onclick = copyHuImage;
  const chl = $('lvCopyHuLive'); if (chl) chl.onclick = copyHuImageLive;
  const bind = (id, key, conv) => { const el = $(id); if (el) el.onchange = () => { saveHucfg({ [key]: conv(el.value) }); setTimeout(paint, 0); }; };
  bind('lvHuGreen', 'green', Number); bind('lvHuBigGreen', 'bigGreen', Number); bind('lvHuPct', 'targetPct', Number); bind('lvHuTime', 'targetTime', v => v); bind('lvHuProd', 'prod', Number);
  bind('lvHuMode', 'mode', v => v); bind('lvHuManual', 'manual', v => Math.max(0, Math.round(Number(v) || 0)));
  const ct = $('lvCopyTxt'); if (ct) ct.onclick = copySpeedText;
  const ad = $('lvAudDays'); if (ad) ad.onchange = () => { live.audDays = Number(ad.value); setTimeout(paint, 0); };
  const ap = $('lvAudPieDay'); if (ap) ap.onchange = () => { live.audPieDay = ap.value; setTimeout(paint, 0); };
  const apc = $('lvCopyAudPie'); if (apc) apc.onclick = () => { const cv = audPieCanvas(); if (cv) copyCanvas(cv, 'lvCopyAudPieMsg', 'desvios_auditoria'); };
  const au = $('lvAudUser'); if (au) au.onchange = () => { live.audUserDay = au.value; setTimeout(paint, 0); };
  const ca = $('lvCopyAud'); if (ca) ca.onclick = () => copyElementImage($('lvAud'), $('lvCopyAudMsg'), 'auditoria_plo');
  const cc = $('lvCopyCon'); if (cc) cc.onclick = () => copyElementImage($('lvConBox'), $('lvCopyConMsg'), 'conectados');
  const cd = rootEl().querySelector('.lv-con-cfg'); if (cd) cd.ontoggle = () => { live.conOpen = cd.open; };
  const cf = $('lvCmpFile'); if (cf) cf.onchange = e => {
    const f = e.target.files?.[0]; if (!f) return;
    live.cmpPending = { at: Date.now(), snap: cmpSnap(), file: f };
    const m = $('lvCmpMsg'); if (m) m.textContent = 'Procesando ' + f.name + '…';
    window.dispatchEvent(new CustomEvent('live:process-tms', { detail: { file: f, at: live.cmpPending.at, site: SITE } }));
  };
  const cx = $('lvCopyCmp'); if (cx) cx.onclick = () => copyElementImage($('lvCmp'), $('lvCmpMsg'), 'fos_vs_tms');
  const cs = $('lvCmpCsv'); if (cs) cs.onclick = () => csv(cmpRows().map(r => ({ hora_carga: hhmm(r.at), ultimo_bipeo_tms: hhmm(r.lastBip), tms_inhub_c_post_cpt: r.tms, fos_bruto: r.fosB, dif_bruto: r.fosB == null || r.tms == null ? '' : r.fosB - r.tms, fos_ajustado: r.fosN, dif_ajustado: r.fosN == null || r.tms == null ? '' : r.fosN - r.tms, archivo: r.file, lectura_fos: hhmm(r.fosAt) })), 'fos_vs_tms_' + opDay());
  const cl = $('lvCmpClear'); if (cl) cl.onclick = () => { if (confirm('¿Borrar la bitácora de este día operativo?')) { cmpSave([]); paint(); } };
  rootEl().querySelectorAll('[data-cmp-del]').forEach(b => b.onclick = () => { const r = cmpRows(); r.splice(Number(b.dataset.cmpDel), 1); cmpSave(r); paint(); });
  const cpS = $('lvCopySpr'); if (cpS) cpS.onclick = () => copyElementImage($('lvSprBox'), $('lvCopySprMsg'), 'spr_en_vivo');
  const cf1 = $('lvCortesFrom'), cf2 = $('lvCortesTo');
  if (cf1) cf1.onchange = () => { lsSet(LS.cortes, { ...(lsGet(LS.cortes, {}) || {}), from: Number(cf1.value) }); setTimeout(paint, 0); };
  if (cf2) cf2.onchange = () => { lsSet(LS.cortes, { ...(lsGet(LS.cortes, {}) || {}), to: Number(cf2.value) }); setTimeout(paint, 0); };
  const cfr = $('lvCortesReset'); if (cfr) cfr.onclick = () => { lsSet(LS.cortes, {}); paint(); };
  const cco = $('lvCopyCortes'); if (cco) cco.onclick = () => copyElementImage($('lvCortesBox'), $('lvCopyCortesMsg'), 'cortes_horarios');
  const mf = $('lvMlfFold'); if (mf) mf.ontoggle = () => { live.mlfOpen = mf.open; };
  const cmx = $('lvCopyMix'); if (cmx) cmx.onclick = () => copyElementImage($('lvMixBox'), $('lvCopyMixMsg'), 'mix_paquetes');
  const cvc = $('lvCopyVolCpt'); if (cvc) cvc.onclick = () => copyElementImage($('lvVolCptBox'), $('lvCopyVolCptMsg'), 'voluminoso_por_cpt');
  const cv = $('lvCopyVeh'); if (cv) cv.onclick = () => copyElementImage($('lvVehBox'), $('lvCopyVehMsg'), 'plan_vs_real_vehiculos');
  const ar = $('lvAudRefresh'); if (ar) ar.onclick = () => gsRefresh();
  const mv = $('lvMlfVer'); if (mv) mv.onchange = () => { live.mlfVer = mv.value; setTimeout(paint, 0); };
  const me = $('lvMlfEst'); if (me) me.onchange = () => { live.mlfEst = me.value; setTimeout(paint, 0); };
  const mq = $('lvMlfQ'); if (mq) mq.onchange = () => { live.mlfQ = mq.value; setTimeout(paint, 0); };
  const mc = $('lvCopyMlf'); if (mc) mc.onclick = () => copyElementImage($('lvMlf'), $('lvCopyMlfMsg'), 'hus_mlf');
  const mx = $('lvMlfCsv'); if (mx) mx.onclick = mlfCsv;
}

// ---------- entrada ----------
export function liveView() {
  const host = $('liveView'); if (!host) return;
  if (!api()) {
    host.innerHTML = '<article class="card"><h2>' + NAME + ' · Monitor en vivo</h2><p>El monitor en vivo funciona en la <b>app de escritorio</b> (Monitor Inhub.exe), porque necesita conectarse a FOS y EasyDocking con tu sesión. En la versión web seguí usando las pestañas con los CSV.</p></article>';
    return;
  }
  if (host.dataset.ready) { paint(); return; }
  host.dataset.ready = '1';
  const iv = Number(lsGet(LS.interval, 60)) || 60;
  host.innerHTML =
    '<article class="card lv-head"><div class="lv-title"><h2>' + NAME + ' · Monitor en vivo</h2><div id="lvStatus" class="lv-status"></div></div>' +
    '<div class="lv-controls">' +
    '<button class="primary" id="lvFos">Conectar FOS</button><button class="primary" id="lvEd">Conectar EasyDocking</button>' + (api()?.connectTms ? '<button class="primary" id="lvTms" title="HUs abiertas y cerradas, quién las arma y su ocupación MLF">Conectar TMS</button>' : '') + (api()?.connectBo ? '<button class="secondary" id="lvBo" title="Medidas y peso de cada shipment">Medidas (back office)</button>' : '') + (gsAvailable() ? '<button class="primary" id="lvGoogle" title="Para leer el proyectado (Volúmenes), el plan de vehículos y las auditorías">Conectar Google</button>' : '') + '<button class="secondary" id="lvNow">Actualizar ahora</button>' +
    '<label>Actualizar cada <select id="lvIv">' + [[30, '30 s'], [60, '1 min'], [120, '2 min'], [300, '5 min']].map(([v, l]) => '<option value="' + v + '"' + (v === iv ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></label>' +
    '<label>Proyectado <input id="lvFc" type="number" min="0" step="1000" value="' + (projInfo().manual ? projection() : '') + '" placeholder="' + (projection() || 'paquetes') + '"><span id="lvFcSrc" class="lv-src"></span></label>' +
    '<label>Fin del inhub <input id="lvEnd" type="time" value="' + targetTime() + '"><span class="lv-src">velocidad necesaria hasta esta hora</span></label>' +
    '</div><p class="muted lv-note">Las otras pestañas siguen funcionando con los CSV que cargás a mano. Esta pestaña consulta FOS y EasyDocking con tu sesión, sin guardar contraseñas.</p></article>' +
    '<article class="card lv-adj"><h2>Ajuste del inhub · excluir post CPT</h2>' +
    '<div class="lv-controls">' +
    '<label>Armado de HU desde <select id="lvHuStart" title="Lo ingresado entre esta hora y el inicio del inhub se resta del bipeado pero sigue contando en el Control HU">' + Array.from({ length: 13 }, (_, h) => '<option value="' + h + '"' + (h === adj().huStart ? ' selected' : '') + '>' + String(h).padStart(2, '0') + ':00</option>').join('') + '</select></label>' +
    '<label>Inicio del inhub <select id="lvStart">' + Array.from({ length: 13 }, (_, h) => '<option value="' + h + '"' + (h === adj().startHour ? ' selected' : '') + '>' + String(h).padStart(2, '0') + ':00</option>').join('') + '</select></label>' +
    '<label class="lv-check"><input id="lvAir" type="checkbox"' + (adj().excludeAir ? ' checked' : '') + '> Excluir MELI Air</label>' +
    '<label class="lv-check" title="Resta solos los earlies del FOS: paquetes sin HU y HUs con último movimiento de días anteriores (cada 5 minutos)"><input id="lvFe" type="checkbox"' + (adj().feOff ? '' : ' checked') + '> Excluir earlies (FOS)</label>' +
    '<span class="lv-fosdays" id="lvFosDays"></span>' +

    '<label>Excluir cantidad <input id="lvExcN" type="number" min="0" step="1" placeholder="piezas"></label>' +
    '<label>Archivo <select id="lvExcMode">' + [['fuera', 'Excluir fuera del horario + días anteriores (earlies)'], ['horario', 'Excluir solo fuera del horario (no los días anteriores)'], ['todos', 'Excluir todos los shipments']].map(([v, l]) => '<option value="' + v + '"' + (adj().fileMode === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></label>' +
    '<label class="lv-file">Excluir por archivo <input id="lvExcFile" type="file" accept=".csv,.txt,.xlsx,.xls"></label>' +
    '<button class="smallbtn primary" id="lvExcTms" title="Usa el CSV de TMS de ' + NAME + ' cargado en Resumen ejecutivo">Usar el TMS de Resumen</button>' +
    '<button class="smallbtn ghost" id="lvExcClear">Quitar exclusiones del día</button>' +
    '<button class="smallbtn ghost" id="lvExcExport" title="Baja un CSV con cada shipment excluido (earlies del FOS y del archivo) para validar">⬇ Exportar earlies (CSV)</button>' +
    '</div><p id="lvAdjInfo" class="lv-note"></p>' +
    '<p class="muted lv-note">Archivo (CSV o Excel del TMS, o lista de shipments). «Fuera del horario»: excluye los ingresados antes de la hora de inicio o después de las 00:00 del día operativo. «Todos»: excluye todos los shipments del archivo (por ejemplo, un archivo que ya tiene solo los post 00 hs). Se restan del bipeado y, por zona y estado, del Control HU. EasyDocking se cuenta desde la hora de inicio y solo con la fecha del día operativo. Lo cargado vale para el día operativo.</p></article>' +
    '<div id="lvData"></div>';
  $('lvFos').onclick = () => api().connectFos();
  $('lvEd').onclick = () => api().connectEasyDocking(SITE);
  $('lvNow').onclick = () => { live.tmsPaused = false; refresh(true); };
  $('lvIv').onchange = e => { lsSet(LS.interval, Number(e.target.value)); schedule(); };
  $('lvFc').onchange = e => { const n = Number(e.target.value); lsSet(LS.projection, n > 0 ? { day: opDay(), v: n } : null); paint(); };
  $('lvEnd').onchange = e => { lsSet(LS.target, validHHMM(e.target.value) ? e.target.value : ''); if (!validHHMM(e.target.value)) e.target.value = targetTime(); paint(); };
  if ($('lvGoogle')) $('lvGoogle').onclick = () => gsConnect();
  if ($('lvTms')) $('lvTms').onclick = () => api().connectTms(SITE);
  if ($('lvBo')) $('lvBo').onclick = () => medidasModal('');
  $('lvHuStart').onchange = e => { saveAdj({ huStart: Number(e.target.value) }); refreshEarlies(true); if (excFile && adj().csv && adj().csv.mode !== 'todos') procesarExclusion(excFile); else paint(); };
  $('lvStart').onchange = e => { saveAdj({ startHour: Number(e.target.value) }); refreshEarlies(true); if (excFile && adj().csv && adj().csv.mode !== 'todos') procesarExclusion(excFile); else { paint(); refresh(); } };
  $('lvExcMode').onchange = e => { saveAdj({ fileMode: e.target.value }); if (excFile) procesarExclusion(excFile); else paint(); };
  $('lvAir').onchange = e => { saveAdj({ excludeAir: e.target.checked }); live.expanded.clear(); paint(); };
  $('lvFe').onchange = e => { saveAdj({ feOff: !e.target.checked }); live.expanded.clear(); paint(); if (e.target.checked) refreshEarlies(true); };
  $('lvFosDays').onchange = e => {
    if (!e.target.matches('input[data-fosday]')) return;
    const sel = [...rootEl().querySelectorAll('#lvFosDays input[data-fosday]:checked')].map(x => x.dataset.fosday);
    saveAdj({ fosSel: sel, fosSeen: (live.fos?.reports || []).map(r => r.day) }); live.expanded.clear(); paint();
  };
  $('lvExcN').onchange = e => { const n = Math.max(0, Math.round(Number(e.target.value) || 0)); saveAdj({ manual: n }); paint(); };
  $('lvExcFile').onchange = e => { const f = e.target.files?.[0]; if (f) procesarExclusion(f); e.target.value = ''; };
  $('lvExcExport').onclick = exportEarlies;
  $('lvExcClear').onclick = () => { if (!confirm('¿Quitar la cantidad manual y el archivo de exclusión de este día operativo?')) return; excFile = null; live.autoTms = tmsKey(); saveAdj({ manual: 0, csv: null }); paint(); };
  $('lvExcTms').onclick = () => usarTmsResumen(true);
  paint();
}

export function initLive() {
  if (live.started || !api()) return;
  live.started = true;
  const mine = d => !d?.site || d.site === SITE; // TMS y EasyDocking avisan de qué site es la sesión
  api().onLoginClosed(d => { if (!mine(d)) return; if (d?.source === 'tms') { live.tmsPaused = false; setTimeout(() => refreshTms(true), 800); } else if (d?.source !== 'bo' && d?.source !== 'google') setTimeout(() => refresh(true), 800); });
  api().onStatus(d => { if (!mine(d)) return; if (d?.source === 'fos' && d.ok) setTimeout(() => refresh(true), 3000); if (d?.source === 'tms' && d.ok) { live.tmsPaused = false; setTimeout(() => refreshTms(true), 3000); } });
  window.addEventListener('gsheets:update', () => { if ($('lvData')) paint(); });
  window.addEventListener('live:tms-done', e => {
    if ((e.detail?.site || 'soldati') !== SITE) return;
    const p = live.cmpPending; live.cmpPending = null;
    if (p && e.detail?.ok && e.detail.file === p.file) cmpAdd(p.file, p.at, p.snap);
    setTimeout(() => { paint(); const m = $('lvCmpMsg'); if (m) m.textContent = e.detail?.ok ? 'Fila agregada ✔' : 'No se pudo procesar: ' + (e.detail?.error || (e.detail?.kind === 'fos' ? 'el archivo es del FOS, no del TMS' : 'archivo no reconocido')); }, 50);
  });
  // al elegir el CSV de TMS en Resumen ejecutivo, se usa para excluir lo de fuera del horario
  const tin = $(SC.tmsInput); if (tin) tin.addEventListener('change', () => setTimeout(paint, 50));
  document.querySelector('.nav[data-view="' + SC.root.replace('view-', '') + '"]')?.addEventListener('click', () => setTimeout(() => { if (live.dirty || !$('lvData')) paint(); }, 0));
  liveView();
  refresh();
  schedule();
}
try { (window.__lvDbg ||= {})[SITE] = { refresh, paint, refreshTms, live, huRowsFos, fosReps, mainRep }; } catch { /* solo para pruebas */ }
try { (window.__lvCanvas ||= {})[SITE] = { audPie: audPieCanvas, hu: huCanvas }; if (SITE === 'soldati') Object.assign(window.__lvCanvas, { audPie: audPieCanvas, hu: huCanvas }); } catch { /* solo para pruebas */ }
