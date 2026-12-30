/* ==========================================================================
   Monitor de voluminosos (Soldati y Echeverría) — sale del CSV de TMS cargado
   --------------------------------------------------------------------------
   Voluminoso = todo lo que no es Paquetería (incluye Bigger y SuperBigger),
   con la misma clasificación por medidas que Mix · Voluminosos.
   Base = lo mismo que el Control HU: ingresos del día desde «Inicio HU»
   (sin MELI Air). Procesado = HU abierta + HU cerrada; pendiente = sin HU.
   CPT, ola e indicador (prioritario / standard) salen del maestro de SubCA.
   Se usa en la pestaña «Voluminoso · Monitor» y dentro del monitor en vivo.
   ========================================================================== */
import { nf, pf, esc } from '../core/formatters.js';
import { state, names } from '../core/state.js';
import { masters, huConfig } from '../core/config.js';
import { copyElementImage } from '../ui/snapshot.js';

const OLAS = ['roja', 'rosa', 'amarillo', 'azul', 'verde', 'violeta'];
const OLA_COLOR = { roja: '#ef4444', rojo: '#ef4444', rosa: '#f9a8d4', amarillo: '#facc15', azul: '#3b82f6', verde: '#22c55e', violeta: '#8b5cf6' };
const OLA_DARK_TEXT = new Set(['rosa', 'amarillo', 'verde']);
const open = new Set();            // CPT abiertos (sitio|cpt), se mantiene entre repintadas
// «Verde desde» editable: uno general (total, tipo y ola) y uno por CPT (CPT y sus SubCA). Se guarda en esta compu.
const GKEY = 'inhub_vol_green';
const greenAll = () => { try { return JSON.parse(localStorage.getItem(GKEY) || '{}') || {}; } catch { return {}; } };
function greenCfg(site) { const g = greenAll()[site] || {}; return { general: Number.isFinite(g.general) ? g.general : null, cpt: g.cpt && typeof g.cpt === 'object' ? g.cpt : {} }; }
function setGreen(site, fn) { const all = greenAll(), g = greenCfg(site); fn(g); all[site] = g; try { localStorage.setItem(GKEY, JSON.stringify(all)); } catch { /* sin almacenamiento */ } }
const P = (n, d) => d > 0 ? pf.format(100 * n / d) + '%' : '—';
const N = n => nf.format(Math.round(Number(n) || 0));
const isAir = s => /_A$/i.test(String(s || '').trim());

/** Datos del monitor de voluminosos de un site, o null si no hay TMS cargado. */
export function volData(site) {
  const t = state.sites[site]?.tms; if (!t?.hu?.subca) return null;
  const mp = new Map((masters[site] || []).map(x => [String(x.subca).trim().toUpperCase(), x]));
  const subs = t.hu.subca.filter(g => !isAir(g.subca)).map(g => {
    const c = mp.get(String(g.subca).trim().toUpperCase());
    const vEt = Number(g.vEt) || 0, vPr = (Number(g.vAb) || 0) + (Number(g.vCe) || 0);
    return { subca: g.subca, cpt: c?.cpt ?? 'Sin CPT', ola: String(c?.ola || '').trim().toLowerCase() || 'sin ola', ind: c?.indicador || 'sin indicador', et: Number(g.etiquetado) || 0, v: vEt, pr: Math.min(vEt, vPr), pe: Math.max(0, vEt - vPr) };
  });
  const add = (a, x) => { a.et += x.et; a.v += x.v; a.pr += x.pr; a.pe += x.pe; return a; };
  const zero = () => ({ et: 0, v: 0, pr: 0, pe: 0 });
  const T = subs.reduce(add, zero());
  const group = key => { const m = new Map(); for (const x of subs) { const k = String(x[key]); if (!m.has(k)) m.set(k, { k, ...zero(), subs: [] }); const g = m.get(k); add(g, x); g.subs.push(x); } return m; };
  const cptM = group('cpt'), olaM = group('ola'), indM = group('ind');
  const cpts = [...cptM.values()].sort((a, b) => (a.k === 'Sin CPT') - (b.k === 'Sin CPT') || Number(a.k) - Number(b.k) || a.k.localeCompare(b.k));
  for (const c of cpts) c.subs.sort((a, b) => b.v - a.v || String(a.subca).localeCompare(String(b.subca)));
  const olas = [...olaM.values()].sort((a, b) => (OLAS.indexOf(a.k) + 1 || 99) - (OLAS.indexOf(b.k) + 1 || 99));
  const inds = ['prioritario', 'standard', ...[...indM.keys()].filter(k => k !== 'prioritario' && k !== 'standard')].filter(k => indM.has(k)).map(k => indM.get(k));
  // MELI Air va aparte (igual que en el Control HU): lo mostramos para que cierre con Mix · Voluminosos
  const air = t.hu.subca.filter(g => isAir(g.subca)).reduce((a, g) => ({ et: a.et + (Number(g.etiquetado) || 0), v: a.v + (Number(g.vEt) || 0), pr: a.pr + (Number(g.vAb) || 0) + (Number(g.vCe) || 0) }), { et: 0, v: 0, pr: 0 });
  const ts = t.hu.maxOutTs || t.maxInTs;
  const upd = ts ? new Date(ts).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
  const old = t.hu.subca.length && t.hu.subca.every(g => g.vEt == null);
  const gc = greenCfg(site), base = Number(huConfig(site).cptObjective) || 99.5, obj = gc.general ?? base;
  for (const c of cpts) { const v = Number(gc.cpt[c.k]); c.obj = Number.isFinite(v) ? v : obj; c.own = Number.isFinite(v); }
  return { site, T, air, cpts, olas, inds, upd, obj, base, ownGeneral: gc.general != null, start: t.huStartHour, old };
}

const tone = (x, obj) => x.v ? (100 * x.pr / x.v >= obj ? 'vm-good' : 'vm-bad') : '';
const olaCell = k => { const c = OLA_COLOR[k]; return c ? '<td class="vm-ola" style="background:' + c + ';color:' + (OLA_DARK_TEXT.has(k) ? '#111' : '#fff') + '">' + esc(k) + '</td>' : '<td class="vm-ola">' + esc(k) + '</td>'; };

/** Cuadro de CPT con triangulito: al tocar un CPT se ven sus SubCA. */
function cptTreeHtml(d, id) {
  const row = (x, label, cls, extra = '', obj = d.obj) => '<tr class="' + cls + '"' + extra + '><td class="vm-l">' + label + '</td><td>' + N(x.et) + '</td><td class="vm-v">' + N(x.v) + '</td><td>' + P(x.v, x.et) + '</td><td>' + N(x.pr) + '</td><td class="vm-pend">' + N(x.pe) + '</td><td class="vm-pct ' + tone(x, obj) + '" title="Verde desde ' + pf.format(obj) + '%">' + P(x.pr, x.v) + '</td></tr>';
  const body = d.cpts.map(c => {
    const k = d.site + '|' + c.k, isOpen = open.has(k);
    return row(c, '<span class="vm-tri">' + (isOpen ? '▾' : '▸') + '</span> CPT ' + esc(c.k) + ' <small>(' + c.subs.length + ' SubCA · verde ' + pf.format(c.obj) + '%)</small>', 'vm-cpt', ' data-volx="' + esc(k) + '"', c.obj) +
      c.subs.map(s => row(s, esc(s.subca) + ' <small>' + esc(s.ola) + ' · ' + esc(s.ind) + '</small>', 'vm-sub' + (isOpen ? '' : ' vm-hide'), ' data-volp="' + esc(k) + '"', c.obj)).join('');
  }).join('');
  return '<div class="vm-box vm-tree" id="' + id + '-tree"><div class="vm-title">Voluminoso por CPT y SubCA · ' + esc(names[d.site]) + ' · ' + d.upd + '</div>' +
    '<table><thead><tr><th>CPT / SubCA</th><th>Piezas</th><th>Voluminoso</th><th>% Vol.</th><th>Procesado</th><th>Pendiente</th><th>% Avance</th></tr></thead><tbody>' + body +
    row(d.T, 'Total', 'vm-total') + '</tbody></table></div>';
}

/** Mini monitor estilo planilla «MONITOR VOLUMINOSOS – ESTADO OPERATIVO». */
function miniHtml(d, id) {
  const T = d.T, site = esc(names[d.site]);
  // cada cuadrito se puede copiar solo (el 📋 chico no sale en la imagen)
  const part = (key, html) => '<div class="vm-part" id="' + id + '-' + key + '"><button type="button" class="vm-pcopy" data-snap-hide data-volcopy="' + id + '-' + key + '" title="Copiar solo este cuadro">📋</button>' + html + '</div>';
  return '<div class="vm-box vm-mini" id="' + id + '-mini"><div class="vm-head">MONITOR VOLUMINOSOS · ' + esc(names[d.site]).toUpperCase() + ' · ' + d.upd + '</div><div class="vm-grid"><div class="vm-col">' +
    part('res', '<table class="vm-t"><tr><th colspan="3">Resumen voluminoso · ' + site + ' · ' + d.upd + '</th></tr><tr><th>Indicador</th><th>Cantidad</th><th>%</th></tr>' +
    '<tr><td class="vm-l">Piezas voluminosas</td><td><b>' + N(T.v) + '</b></td><td>' + P(T.v, T.et) + ' <small>del inhub</small></td></tr>' +
    '<tr><td class="vm-l">Procesadas</td><td><b>' + N(T.pr) + '</b></td><td class="vm-pct ' + tone(T, d.obj) + '">' + P(T.pr, T.v) + '</td></tr>' +
    '<tr><td class="vm-l">Pendientes</td><td><b class="vm-pend">' + N(T.pe) + '</b></td><td>' + P(T.pe, T.v) + '</td></tr>' +
    '<tr class="vm-air"><td class="vm-l">MELI Air aparte <small>(no sumado)</small></td><td>' + N(d.air.v) + '</td><td>' + P(d.air.pr, d.air.v) + ' <small>avance</small></td></tr></table>') +
    part('tipo', '<table class="vm-t"><tr><th colspan="4">Voluminoso por tipo · ' + site + ' · ' + d.upd + '</th></tr><tr><th>Tipo</th><th>Cantidad</th><th>% del vol.</th><th>% avance</th></tr>' +
    d.inds.map(x => '<tr><td class="vm-l">' + esc(x.k) + '</td><td>' + N(x.v) + '</td><td>' + P(x.v, T.v) + '</td><td class="vm-pct ' + tone(x, d.obj) + '">' + P(x.pr, x.v) + '</td></tr>').join('') + '</table>') +
    part('ola', '<table class="vm-t"><tr><th colspan="4">Voluminoso por ola · ' + site + ' · ' + d.upd + '</th></tr><tr><th>Ola</th><th>Cantidad</th><th>% del vol.</th><th>% avance en HU</th></tr>' +
    d.olas.map(x => '<tr>' + olaCell(x.k) + '<td>' + N(x.v) + '</td><td>' + P(x.v, T.v) + '</td><td class="vm-pct ' + tone(x, d.obj) + '">' + P(x.pr, x.v) + '</td></tr>').join('') + '</table>') +
    '</div><div class="vm-col">' + part('cpt', '<table class="vm-t"><tr><th colspan="6">Voluminoso por CPT · ' + site + ' · ' + d.upd + '</th></tr><tr><th colspan="3">Voluminoso por CPT</th><th colspan="3">Procesado por CPT</th></tr><tr><th>CPT</th><th>Piezas vol.</th><th>% del vol.</th><th>Procesado</th><th>Pendiente</th><th>% avance</th></tr>' +
    d.cpts.map((c, i) => '<tr class="' + (i % 2 ? 'vm-alt' : '') + '"><td>' + esc(c.k) + '</td><td>' + N(c.v) + '</td><td>' + P(c.v, T.v) + '</td><td>' + N(c.pr) + '</td><td class="vm-pend">' + (c.pe ? N(c.pe) : '—') + '</td><td class="vm-pct ' + tone(c, c.obj) + '">' + P(c.pr, c.v) + '</td></tr>').join('') +
    '<tr class="vm-total"><td>Total</td><td>' + N(T.v) + '</td><td>100%</td><td>' + N(T.pr) + '</td><td>' + N(T.pe) + '</td><td class="vm-pct ' + tone(T, d.obj) + '">' + P(T.pr, T.v) + '</td></tr></table>') + '</div></div>' +
    '<div class="vm-foot">Voluminoso = no paquetería (incluye Bigger y SuperBigger) · ingresos desde ' + String(d.start ?? 0).padStart(2, '0') + ':00 · sin MELI Air (voluminoso + MELI Air = ' + N(T.v + d.air.v) + ', comparable con Mix · Voluminosos con la misma hora de inicio) · % avance verde: general desde ' + pf.format(d.obj) + '%' + (d.cpts.some(c => c.own) ? ', por CPT: ' + d.cpts.filter(c => c.own).map(c => esc(c.k) + ' ' + pf.format(c.obj) + '%').join(' · ') : '') + '</div></div>';
}

/** Panel completo de un site (cuadro con triangulitos + mini monitor), con sus botones. */
function greenHtml(d) {
  const inp = (attr, val, ph) => '<input type="number" min="0" max="100" step="0.1" ' + attr + ' value="' + (val ?? '') + '" placeholder="' + ph + '">';
  const own = d.cpts.filter(c => c.own).length;
  return '<details class="vm-green"><summary>🟩 Cuándo se pinta verde el % avance <small>(general ' + pf.format(d.obj) + '%' + (own ? ' · ' + own + ' CPT con su propio valor' : '') + ')</small></summary>' +
    '<div class="vm-green-b"><label class="vm-green-gen">General (total, tipo y ola) · verde desde ' + inp('data-volg="' + d.site + '"', d.ownGeneral ? d.obj : '', pf.format(d.base)) + ' %</label>' +
    '<div class="vm-green-cpts"><b>Por CPT:</b>' + d.cpts.map(c => '<label>CPT ' + esc(c.k) + ' ' + inp('data-volgc="' + d.site + '|' + esc(c.k) + '"', c.own ? c.obj : '', pf.format(d.obj)) + '%</label>').join('') + '</div>' +
    '<div class="vm-green-n"><span>Vacío = usa el general. El general vacío usa el «Obj. cierre CPT» del Control HU (' + pf.format(d.base) + '%). El de cada CPT también pinta sus SubCA. Queda guardado en esta compu.</span> <button type="button" class="smallbtn ghost" data-volgreset="' + d.site + '">Restablecer</button></div></div></details>';
}

export function volPanelHtml(site, ctx = 'tab') {
  const d = volData(site), id = 'vm-' + ctx + '-' + site;
  if (!d) return '<section class="vm-panel"><div class="vm-box"><div class="vm-title">Voluminoso · ' + esc(names[site]) + '</div><p class="vm-empty">Cargá y procesá el CSV de TMS de ' + esc(names[site]) + ' para verlo.</p></div></section>';
  if (d.old) return '<section class="vm-panel"><div class="vm-box"><div class="vm-title">Voluminoso · ' + esc(names[site]) + '</div><p class="vm-empty">Volvé a procesar el CSV de TMS para ver el voluminoso procesado.</p></div></section>';
  return '<section class="vm-panel" data-vm-site="' + site + '" data-vm-ctx="' + ctx + '">' + greenHtml(d) + cptTreeHtml(d, id) +
    '<div class="vm-actions"><button type="button" class="smallbtn" data-volall="' + site + '">Abrir todos</button><button type="button" class="smallbtn" data-volnone="' + site + '">Cerrar todos</button><button type="button" class="smallbtn primary" data-volcopy="' + id + '-tree">📋 Copiar imagen del cuadro por CPT</button><span class="muted vm-msg"></span></div>' +
    miniHtml(d, id) +
    '<div class="vm-actions"><button type="button" class="smallbtn primary" data-volcopy="' + id + '-mini">📋 Copiar monitor entero</button><button type="button" class="smallbtn" data-volcopy="' + id + '-res">📋 Resumen</button><button type="button" class="smallbtn" data-volcopy="' + id + '-tipo">📋 Por tipo</button><button type="button" class="smallbtn" data-volcopy="' + id + '-ola">📋 Por ola</button><button type="button" class="smallbtn" data-volcopy="' + id + '-cpt">📋 Por CPT</button><span class="muted vm-msg vm-msg-mini"></span></div></section>';
}

// Un solo manejador para todas las copias del panel (pestaña y monitor en vivo)
function bind() {
  if (window.__volBound) return; window.__volBound = true;
  document.addEventListener('click', ev => {
    const x = ev.target.closest('[data-volx]');
    if (x) {
      const k = x.dataset.volx, now = !open.has(k); if (now) open.add(k); else open.delete(k);
      const box = x.closest('table');
      box.querySelectorAll('tr[data-volp]').forEach(r => { if (r.dataset.volp === k) r.classList.toggle('vm-hide', !now); });
      const tri = x.querySelector('.vm-tri'); if (tri) tri.textContent = now ? '▾' : '▸';
      return;
    }
    const all = ev.target.closest('[data-volall],[data-volnone]');
    if (all) {
      const site = all.dataset.volall || all.dataset.volnone, on = !!all.dataset.volall;
      const panel = all.closest('.vm-panel');
      panel.querySelectorAll('tr[data-volx]').forEach(r => { const k = r.dataset.volx; if (on) open.add(k); else open.delete(k); const t = r.querySelector('.vm-tri'); if (t) t.textContent = on ? '▾' : '▸'; });
      panel.querySelectorAll('tr[data-volp]').forEach(r => r.classList.toggle('vm-hide', !on));
      void site; return;
    }
    const c = ev.target.closest('[data-volcopy]');
    if (c) { const el = document.getElementById(c.dataset.volcopy); if (el) copyElementImage(el, c.parentElement.querySelector('.vm-msg') || c.closest('.vm-panel')?.querySelector('.vm-msg-mini'), c.dataset.volcopy.replace(/^vm-(tab|lv)-/, 'voluminoso_')); }
  });
}
bind();

// Cambiar el «verde desde»: guarda y repinta los paneles de voluminoso abiertos de ese site
function repaintPanels(site) {
  document.querySelectorAll('.vm-panel[data-vm-site="' + site + '"]').forEach(p => {
    const keep = p.querySelector('details.vm-green')?.open, tmp = document.createElement('div');
    tmp.innerHTML = volPanelHtml(site, p.dataset.vmCtx || 'tab');
    const n = tmp.firstElementChild; if (keep) n.querySelector('details.vm-green')?.setAttribute('open', '');
    p.replaceWith(n);
  });
}
if (!window.__volGreenBound) {
  window.__volGreenBound = true;
  const num = v => { const x = parseFloat(String(v).replace(',', '.')); return Number.isFinite(x) ? Math.max(0, Math.min(100, x)) : null; };
  document.addEventListener('change', ev => {
    const g = ev.target.closest('[data-volg]'), gc = ev.target.closest('[data-volgc]');
    if (g) { const site = g.dataset.volg, v = num(g.value); setGreen(site, c => { c.general = v; }); repaintPanels(site); }
    else if (gc) { const [site, cpt] = gc.dataset.volgc.split('|'), v = num(gc.value); setGreen(site, c => { if (v == null) delete c.cpt[cpt]; else c.cpt[cpt] = v; }); repaintPanels(site); }
  });
  document.addEventListener('click', ev => { const r = ev.target.closest('[data-volgreset]'); if (r) { const site = r.dataset.volgreset; setGreen(site, c => { c.general = null; c.cpt = {}; }); repaintPanels(site); } });
}

/** Pestaña «Voluminoso · Monitor»: los dos sites, uno debajo del otro. */
export function voluminoso() {
  const el = document.getElementById('volView'); if (!el) return;
  el.innerHTML = '<div class="vm-tab">' + ['soldati', 'echeverria'].map(s => '<article class="card vm-card"><h2>' + esc(names[s]) + ' · Voluminoso</h2>' + volPanelHtml(s, 'tab') + '</article>').join('') + '</div>';
}
