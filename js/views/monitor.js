/*--------- MONITOR DE EVENTO ---------*/

import { $ } from '../core/dom.js';
import { nf, pf, pct } from '../core/formatters.js';
import { state } from '../core/state.js';
import { huSeparateAir, huCptRows, huActiveUsers } from '../domain/tms.js';
import { masters, huConfig } from '../core/config.js';
import { hoursUntil } from '../core/time.js';
import { inhubStats } from '../domain/inhubManual.js?v=20261209-inhub-reset-2';

/*--------- AGGREGATE ---------*/

function aggregate(siteFilter = null) {
  let totalConPost = 0, vol = 0, big = 0, sb = 0;
  let huEtiquetado = 0, huAbierto = 0, huCerrado = 0, huPendiente = 0;
  let meliEtiquetado = 0, meliAbierto = 0, meliCerrado = 0, meliPendiente = 0;
  let fc = 0;
  const siteSpeeds = [];
  let realSpeed = 0, requiredSpeed = 0, speedSites = 0, anyEstimated = false;
  const cptMap = new Map();   // CPT normales (no MELI Air)
  const veh = { chasis: 0, camioneta: 0, semi: 0, total: 0 };
  const pkgByHour = Array(24).fill(0);  // ED (registros.byHour)
  let lastTs = null;
  const start = state.config.curveStart || 9;

  for (const site of ['soldati', 'echeverria']) {
    if (siteFilter && site !== siteFilter) continue;
    const d = state.sites[site];
    const t = d.tms, a = d.arrivals, r = d.registros;
    const siteFc = Number(document.getElementById(site === 'soldati' ? 'fcS' : 'fcE')?.value) || 0;
    fc += siteFc;
    const stats = inhubStats(site);
    // Misma fuente, hora objetivo y redondeos que Resumen Inhub · Descarga.
    const siteTarget = huConfig(site).targetTime || '22:00';
    const siteLast = stats.ts || r?.lastTs || null;
    const siteRemaining = hoursUntil(siteLast, siteTarget);
    const siteRequired = siteFc && stats.total !== null && siteRemaining > 0
      ? Math.max(0, siteFc - stats.total) / siteRemaining : null;
    const siteReal = Number.isFinite(stats.speed) ? stats.speed : null;
    const siteGap = siteReal !== null && siteRequired !== null
      ? Math.round(siteReal) - Math.round(siteRequired) : null;
    const available = siteReal !== null && siteRequired !== null;
    siteSpeeds.push({
      site, name: site === 'soldati' ? 'Soldati' : 'Echeverría',
      real: siteReal, required: siteRequired, gap: siteGap,
      estimated: stats.method === 'estimated', target: siteTarget,
      time: siteLast, available
    });
    if (available) {
      // Sumamos los valores visibles redondeados; coincide con cada fila HU.
      realSpeed += Math.round(siteReal);
      requiredSpeed += Math.round(siteRequired);
      speedSites++;
      if (stats.method === 'estimated') anyEstimated = true;
    }

    if (t) {
      totalConPost += t.totalConPost || 0;
      vol += t.vol || 0;
      big += t.big || 0;
      sb  += t.sb  || 0;
      if (t.maxInTs && (!lastTs || t.maxInTs > lastTs)) lastTs = t.maxInTs;

      const separated = huSeparateAir(t);

      // HU normal (sin MELI Air)
      const normTot = separated.normal.hu?.totals || {};
      huEtiquetado += normTot.etiquetado || 0;
      huAbierto    += normTot.abierto    || 0;
      huCerrado    += normTot.cerrado    || 0;
      huPendiente  += normTot.pendiente  || 0;

      // MELI Air
      const meliTot = separated.meli.hu?.totals || {};
      meliEtiquetado += meliTot.etiquetado || 0;
      meliAbierto    += meliTot.abierto    || 0;
      meliCerrado    += meliTot.cerrado    || 0;
      meliPendiente  += meliTot.pendiente  || 0;

      // CPT rows normales
      for (const row of huCptRows(site, separated.normal)) {
        const k = String(row.cpt);
        if (!cptMap.has(k)) cptMap.set(k, { cpt: k, etiquetado: 0, abierto: 0, cerrado: 0, pendiente: 0 });
        const g = cptMap.get(k);
        g.etiquetado += row.etiquetado; g.abierto += row.abierto;
        g.cerrado    += row.cerrado;    g.pendiente += row.pendiente;
      }

      // (no se acumula t.by TMS en pkgByHour — se usa ED de registros)
    }

    // ED (registros): fuente para los cortes Pre — igual que % ED acumulado en Curvas
    if (r?.byHour) r.byHour.forEach((v, h) => { pkgByHour[h] += Number(v || 0); });

    const src = r?.vehiclesByHour || a?.h || null;
    if (src) for (let h = 0; h < 24; h++) {
      veh.chasis    += Number(src[h]?.chasis    || 0);
      veh.camioneta += Number(src[h]?.camioneta || 0);
      veh.semi      += Number(src[h]?.semi      || 0);
      veh.total     += Number(src[h]?.veh       || 0);
    }
    if (r?.lastTs && (!lastTs || r.lastTs > lastTs)) lastTs = r.lastTs;
  }

  return {
    fc, totalConPost, vol, big, sb,
    pctVol: totalConPost ? pct(vol, totalConPost) : 0,
    huEtiquetado, huAbierto, huCerrado, huPendiente,
    huAvance: huEtiquetado ? pct(huAbierto + huCerrado, huEtiquetado) : 0,
    meliEtiquetado, meliAbierto, meliCerrado, meliPendiente,
    meliAvance: meliEtiquetado ? pct(meliAbierto + meliCerrado, meliEtiquetado) : 0,
    cptRows: [...cptMap.values()].sort((a, b) => String(a.cpt).localeCompare(String(b.cpt), 'es', { numeric: true })),
    veh, pkgByHour, lastTs, start,
    sprVolCon: veh.total > 0 && totalConPost > 0 ? vol / veh.total : null,
    sprVolSin: veh.total > 0 && totalConPost > 0 ? Math.max(0, vol - big - sb) / veh.total : null,
    realSpeed: speedSites > 0 ? realSpeed : null,
    requiredSpeed: speedSites > 0 ? requiredSpeed : null,
    speedGap: speedSites > 0 ? realSpeed - requiredSpeed : null,
    speedSites, anyEstimated, siteSpeeds,
    spr: veh.total > 0 ? Math.round(pkgByHour.reduce((s, v) => s + v, 0) / veh.total) : null
  };
}

/*--------- SVG ICONS (color OCASA #0066CC) ---------*/

const C = '#0066CC';
const ICONS = {
  proyectado:  `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="7" y1="9" x2="17" y2="9"/><line x1="7" y1="13" x2="13" y2="13"/><polyline points="3 9 7 5 11 9"/></svg>`,
  descarga:    `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v13"/><polyline points="8 12 12 16 16 12"/><path d="M3 19h18"/></svg>`,
  voluminoso:  `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><polyline points="3 8 12 3 21 8"/><line x1="12" y1="3" x2="12" y2="21"/></svg>`,
  bigger:      `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-4 0v2"/></svg>`,
  superbigger: `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>`,
  spr:         `<svg viewBox="0 0 24 24" fill="none" stroke="${C}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13" rx="2"/><path d="M16 8h4l3 3v5h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>`
};

/*--------- BARRAS ---------*/

function bars(veh) {
  const total = veh.total || 1;
  return [['Chasis', veh.chasis], ['Camioneta', veh.camioneta], ['Semi', veh.semi]]
    .filter(([, n]) => n > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([label, n]) => {
      const w = pct(n, total);
      return `<div class="mon-brow">
        <span class="mon-blbl">${label}</span>
        <div class="mon-btrack"><div class="mon-bfill" style="width:${Math.max(w, 1)}%"></div></div>
        <span class="mon-bpct">${pf.format(w)}%</span>
      </div>`;
    }).join('');
}

/*--------- TABLA CORTES ---------*/

function cutRows(pkgByHour, start, totalConPost, fc) {
  const cum = h => pkgByHour.slice(start, h).reduce((s, v) => s + v, 0);
  const base = fc || totalConPost || 1;
  return [14, 16, 18, 20].map(h => {
    const n = cum(h);
    return `<tr><td>Pre ${h}</td><td>${nf.format(n)}</td><td>${pf.format(pct(n, base))} %</td></tr>`;
  }).join('');
}

/*--------- TABLA CPT: normales + fila MELI Air + Total ---------*/

function buildCptTable(d) {
  // Solo CPT 0 y CPT 1
  const rows = d.cptRows.filter(r => r.cpt === '0' || r.cpt === '1' || r.cpt === 0 || r.cpt === 1);

  // totales solo de CPT 0 y CPT 1
  const normTot = rows.reduce((s, r) => ({
    etiquetado: s.etiquetado + r.etiquetado,
    abierto:    s.abierto    + r.abierto,
    cerrado:    s.cerrado    + r.cerrado,
    pendiente:  s.pendiente  + r.pendiente
  }), { etiquetado: 0, abierto: 0, cerrado: 0, pendiente: 0 });

  // total global = CPT 0 + CPT 1 + MELI Air
  const grandTot = {
    etiquetado: normTot.etiquetado + d.meliEtiquetado,
    abierto:    normTot.abierto    + d.meliAbierto,
    cerrado:    normTot.cerrado    + d.meliCerrado,
    pendiente:  normTot.pendiente  + d.meliPendiente
  };

  const tr = (lbl, r, cls = '') => {
    const shp = r.abierto + r.cerrado;
    const av  = r.etiquetado ? pct(shp, r.etiquetado) : 0;
    const avCls = av >= 65 ? 'mon-ok' : 'mon-bad';
    return `<tr class="${cls}">
      <td>${lbl}</td>
      <td>${nf.format(r.etiquetado)}</td>
      <td>${nf.format(shp)}</td>
      <td>${nf.format(r.pendiente)}</td>
      <td class="${avCls}">${pf.format(av)} %</td>
    </tr>`;
  };

  const cptNormalRows = rows.map(r => tr('CPT ' + r.cpt, r)).join('');

  const meliRow = tr('Meli Air', {
    etiquetado: d.meliEtiquetado,
    abierto:    d.meliAbierto,
    cerrado:    d.meliCerrado,
    pendiente:  d.meliPendiente
  }, 'mon-tr-meli');

  const totalRow = tr('Total', grandTot, 'mon-tr-bold');

  return cptNormalRows + meliRow + totalRow;
}

/*--------- MODAL ---------*/

let _modal = null;

export function monitorEvento() {
  const host = $('monitorView');
  if (!host) return;
  const d = aggregate();
  const anyData = d.totalConPost > 0 || d.huEtiquetado > 0;
  host.innerHTML = anyData
    ? `<button class="mon-openbtn primary">📺 Abrir Monitor de Evento</button>`
    : `<p class="muted" style="padding:20px">Procesá TMS y Arribos para ver el monitor.</p>`;
  if (anyData) host.querySelector('.mon-openbtn').onclick = () => openMonitor(d);
}

function openMonitor(d) {
  if (_modal) _modal.remove();

  const clock = d.lastTs
    ? new Date(d.lastTs).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    : '—';

  const huSHP = d.huAbierto + d.huCerrado;

  // fc mutable: permite sobreescribir el proyectado desde el modal
  let fcOverride = d.fc || 0;

  _modal = document.createElement('div');
  _modal.className = 'mon-overlay';
  _modal.innerHTML = `
  <div class="mon-screen">

    <!-- HEADER -->
    <div class="mon-hdr">
      <div class="mon-hdr-brand">
        <img src="./ocasa.png" alt="OCASA" class="mon-hdr-logo">
      </div>
      <div class="mon-hdr-center">
        <div class="mon-hdr-clock">${clock}</div>
        <div class="mon-hdr-update">🕐 Última actualización · ${clock}</div>
      </div>
      <div class="mon-hdr-right">
        <button class="mon-x" title="Cerrar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
    </div>

    <!-- KPI STRIP -->
    <div class="mon-kpis">
      <div class="mon-kpi mon-kpi-fc">
        <div class="mon-kpi-icon">${ICONS.proyectado}</div>
        <div class="mon-kpi-lbl">
          Proyectado
          <button class="mon-fc-edit-btn" title="Modificar proyectado"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
        </div>
        <div class="mon-kpi-val mon-fc-display">${fcOverride ? nf.format(fcOverride) : '—'}</div>
        <div class="mon-fc-edit-wrap mon-fc-hidden">
          <input class="mon-fc-input" type="number" min="0" step="1" placeholder="Nuevo proyectado" value="${fcOverride || ''}">
          <div class="mon-fc-actions">
            <button class="mon-fc-confirm"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><polyline points="20 6 9 17 4 12"/></svg> Aplicar</button>
            <button class="mon-fc-cancel"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="11" height="11"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
          </div>
        </div>
      </div>
      <div class="mon-kpi">
        <div class="mon-kpi-icon">${ICONS.descarga}</div>
        <div class="mon-kpi-lbl">Total descargado CPT</div>
        <div class="mon-kpi-val">${nf.format(d.totalConPost)}</div>
        <div class="mon-kpi-sub mon-fc-pct">${fcOverride ? `${pf.format(pct(d.totalConPost, fcOverride))}% del proy.` : ''}</div>
      </div>
      <div class="mon-kpi mon-kpi-accent">
        <div class="mon-kpi-icon">${ICONS.voluminoso}</div>
        <div class="mon-kpi-lbl">% Voluminoso</div>
        <div class="mon-kpi-val">${pf.format(d.pctVol)} %</div>
      </div>
      <div class="mon-kpi">
        <div class="mon-kpi-icon">${ICONS.bigger}</div>
        <div class="mon-kpi-lbl">Bigger</div>
        <div class="mon-kpi-val">${nf.format(d.big)}</div>
      </div>
      <div class="mon-kpi">
        <div class="mon-kpi-icon">${ICONS.superbigger}</div>
        <div class="mon-kpi-lbl">Superbigger</div>
        <div class="mon-kpi-val">${nf.format(d.sb)}</div>
      </div>
      <div class="mon-kpi">
        <div class="mon-kpi-icon">${ICONS.spr}</div>
        <div class="mon-kpi-lbl">SPR</div>
        <div class="mon-kpi-val">${d.spr !== null ? nf.format(d.spr) : '—'}</div>
        ${d.veh.total ? `<div class="mon-kpi-sub">${nf.format(d.veh.total)} vehículos</div>` : ''}
      </div>
    </div>

    <!-- COMPARATIVO DE VELOCIDADES POR SITE: MISMA FUENTE QUE RESUMEN INHUB -->
    <div class="mon-speed-panel">
      <div class="mon-section-heading">VELOCIDAD DE DESCARGA · REAL VS. NECESARIA <small>piezas por hora</small></div>
      <div class="mon-speed-matrix">
        <div class="mon-speed-matrix-head"><span>Site</span><span>Real</span><span>Necesaria</span><span>Diferencia</span></div>
        ${d.siteSpeeds.map(x => `<div class="mon-speed-matrix-row">
          <div class="mon-speed-site"><strong>${x.name}</strong><small>${x.time ? new Date(x.time).toLocaleTimeString('es-AR', {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : 'Sin TMS'} · objetivo ${x.target}</small></div>
          <strong>${x.real === null ? '—' : nf.format(Math.round(x.real))}</strong>
          <strong>${x.required === null ? '—' : nf.format(Math.round(x.required))}</strong>
          <strong class="${x.gap === null ? 'mon-speed-neutral' : x.gap >= 0 ? 'mon-ok' : 'mon-bad'}">${x.gap === null ? '—' : (x.gap > 0 ? '+' : '') + nf.format(x.gap)}</strong>
        </div>`).join('')}
        <div class="mon-speed-matrix-row mon-speed-total">
          <div class="mon-speed-site"><strong>TOTAL ${d.speedSites < 2 ? '· parcial' : '· ambos sites'}</strong><small>${d.speedSites} de 2 sites con datos suficientes</small></div>
          <strong>${d.realSpeed === null ? '—' : nf.format(d.realSpeed)}</strong>
          <strong>${d.requiredSpeed === null ? '—' : nf.format(d.requiredSpeed)}</strong>
          <strong class="${d.speedGap === null ? 'mon-speed-neutral' : d.speedGap >= 0 ? 'mon-ok' : 'mon-bad'}">${d.speedGap === null ? '—' : (d.speedGap > 0 ? '+' : '') + nf.format(d.speedGap)}</strong>
        </div>
      </div>
      <div class="mon-speed-footnote">Misma regla que Resumen Inhub: velocidad por hora actual; necesaria según proyectado pendiente y objetivo por site. ${d.anyEstimated ? 'Atención: hay una velocidad estimada por edición manual.' : ''} Cada site indica su hora de actualización.</div>
    </div>

    <!-- ULTIMA ACTUALIZACION -->
    <div class="mon-update-bar">
      <span class="mon-update-dot"></span>
      Última actualización · <strong>${clock}</strong>
    </div>

    <!-- PANEL COMPLETO INDEPENDIENTE POR SITE -->
    <div class="mon-site-stack">
      ${['soldati','echeverria'].map(site => {
        const sd=aggregate(site);
        const hasTms=!!state.sites[site].tms;
        const hasED=!!state.sites[site].registros?.byHour;
        const hasVehicles=sd.veh.total>0;
        const raw=state.sites[site], records=raw.registros, arrival=raw.arrivals;
        const arrivalStart=Math.max(0,Math.min(23,Number(huConfig(site).arrivalStartHour ?? huConfig(site).inhubStartHour ?? 0)));
        // Misma regla que huInhubMini: ED por hora desde inicio arribado; fallback fuente Arribos.
        const arrived=records?.byHour?.length
          ? records.byHour.reduce((sum,n,h)=>sum+(h>=arrivalStart?Number(n||0):0),0)
          : (records?.packages ?? arrival?.totalShip ?? null);
        const volPure=Math.max(0,sd.vol-sd.big-sd.sb);
        const num=n=>n===null?'—':nf.format(n);
        const percentage=(value,base)=>base>0&&value!==null?pf.format(pct(value,base))+'%':'—';
        const metric=(label,value,percentageText,subtitle='')=>`<div class="mon-site-metric">
          <div class="mon-site-metric-label">${label}</div>
          <strong class="mon-site-metric-value">${value}</strong>
          <div class="mon-site-metric-pct">${percentageText}</div>
          ${subtitle?`<small>${subtitle}</small>`:''}
        </div>`;
        const name=site==='soldati'?'SOLDATI':'ESTEBAN ECHEVERRÍA';
        return `<section class="mon-site-section" aria-label="Detalle de ${name}">
          <h3 class="mon-site-title">${name} <small>· Control operativo por site</small></h3>
          <div class="mon-site-metrics">
            ${metric('PROYECTADO',sd.fc>0?num(sd.fc):'—',sd.fc>0?'100,00% del proyectado':'Sin proyectado')}
            ${metric('TOTAL DESCARGADO',hasTms?num(sd.totalConPost):'—',hasTms?percentage(sd.totalConPost,sd.fc)+' del proyectado':'Sin TMS')}
            ${metric('TOTAL ARRIBADO',num(arrived),percentage(arrived,sd.fc)+' del proyectado',arrived!==null?'Desde '+String(arrivalStart).padStart(2,'0')+':00':'Sin registros de arribo')}
            ${metric('VOLUMINOSO · CON BIGGER Y SUPERBIGGER',hasTms?num(sd.vol):'—',hasTms?percentage(sd.vol,sd.totalConPost)+' del descargado':'Sin TMS')}
            ${metric('VOLUMINOSO · SIN BIGGER NI SUPERBIGGER',hasTms?num(volPure):'—',hasTms?percentage(volPure,sd.totalConPost)+' del descargado':'Sin TMS')}
          </div>
          <div class="mon-site-body">
            <div class="mon-card mon-card-bars">
              <div class="mon-part-title">DISTRIBUCIÓN DE VEHÍCULOS</div>
              ${hasVehicles?bars(sd.veh):'<div class="mon-no-data">Sin datos de vehículos</div>'}
            </div>
            <div class="mon-bigrow">
              <div class="mon-card mon-bigcard">
                <div class="mon-big-lbl">SHP EN HU · SIN MELI AIR</div>
                <div class="mon-big-val">${hasTms?nf.format(sd.huAbierto+sd.huCerrado):'—'}</div>
              </div>
              <div class="mon-card mon-bigcard">
                <div class="mon-big-lbl">% AVANCE HU · SIN MELI AIR</div>
                <div class="mon-big-val ${sd.huAvance>=65?'mon-ok':'mon-bad'}">${hasTms?pf.format(sd.huAvance)+' %':'—'}</div>
              </div>
            </div>
            <div class="mon-card mon-card-table">
              <div class="mon-part-title">PAQUETES POR CORTE · PRE</div>
              ${hasED?`<table class="mon-tbl"><thead><tr><th>Corte</th><th>Paquetes Pre</th><th>% Proyectado</th></tr></thead><tbody>${cutRows(sd.pkgByHour,sd.start,sd.totalConPost,sd.fc)}</tbody></table>`:'<div class="mon-no-data">Sin registro ED para cortes</div>'}
            </div>
            <div class="mon-card mon-card-table">
              <div class="mon-part-title">CONTROL HU · CPT</div>
              ${hasTms?`<table class="mon-tbl"><thead><tr><th>Tipo CPT</th><th>Descargado</th><th>SHP en HU</th><th>Pend. HU</th><th>% Avance</th></tr></thead><tbody>${buildCptTable(sd)}</tbody></table>`:'<div class="mon-no-data">Sin TMS para Control HU</div>'}
            </div>
          </div>
        </section>`;
      }).join('')}
    </div>
  </div>`;

  document.body.appendChild(_modal);

  // ── Lógica edición del proyectado ──
  const fcDisplay  = _modal.querySelector('.mon-fc-display');
  const fcPct      = _modal.querySelector('.mon-fc-pct');
  const fcEditWrap = _modal.querySelector('.mon-fc-edit-wrap');
  const fcInput    = _modal.querySelector('.mon-fc-input');
  const fcEditBtn  = _modal.querySelector('.mon-fc-edit-btn');
  const fcConfirm  = _modal.querySelector('.mon-fc-confirm');
  const fcCancel   = _modal.querySelector('.mon-fc-cancel');

  function openFcEdit() {
    fcDisplay.classList.add('mon-fc-hidden');
    fcEditWrap.classList.remove('mon-fc-hidden');
    fcInput.focus();
    fcInput.select();
  }

  function closeFcEdit() {
    fcEditWrap.classList.add('mon-fc-hidden');
    fcDisplay.classList.remove('mon-fc-hidden');
  }

  function applyFc() {
    const val = parseInt(fcInput.value, 10);
    if (!isNaN(val) && val > 0) {
      fcOverride = val;
      // Sincronizar con los inputs principales para que el resto del dashboard sea consistente
      // Distribuimos el total proporcionalmente si había fc previo por site, o 50/50 si no
      const prevFcS = Number(document.getElementById('fcS')?.value) || 0;
      const prevFcE = Number(document.getElementById('fcE')?.value) || 0;
      const prevTotal = prevFcS + prevFcE;
      if (prevTotal > 0) {
        const ratioS = prevFcS / prevTotal;
        const elS = document.getElementById('fcS');
        const elE = document.getElementById('fcE');
        if (elS) elS.value = Math.round(val * ratioS);
        if (elE) elE.value = val - Math.round(val * ratioS);
      } else {
        // Si no había proyectado previo, ponemos todo en soldati
        const elS = document.getElementById('fcS');
        if (elS) elS.value = val;
      }
      // Actualizar display
      fcDisplay.textContent = nf.format(fcOverride);
      fcPct.textContent = `${pf.format(pct(d.totalConPost, fcOverride))}% del proy.`;
      // Reabrimos el monitor con los dos sites y la comparación ya recalculados.
      openMonitor(aggregate());
      return;
    }
    closeFcEdit();
  }

  fcEditBtn.onclick = openFcEdit;
  fcConfirm.onclick = applyFc;
  fcCancel.onclick  = closeFcEdit;
  fcInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') applyFc();
    if (e.key === 'Escape') closeFcEdit();
  });

  // ── Cierre del modal ──
  const close = () => { _modal?.remove(); _modal = null; };
  _modal.querySelector('.mon-x').onclick = close;
  _modal.addEventListener('click', e => { if (e.target === _modal) close(); });
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); }
  });
}
