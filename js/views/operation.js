import { $ } from '../core/dom.js';
import { nf, pf, pct } from '../core/formatters.js';
import { state, names } from '../core/state.js';
import { huConfig } from '../core/config.js';
import { hoursUntil } from '../core/time.js';
import { inhubSource, inhubStats } from '../domain/inhubManual.js?v=20261209-inhub-reset-2';
import { cut, cuts } from '../domain/arrivals.js';
import { drawSpeedCanvas } from '../ui/huCanvas.js?v=hucanvas-1';
import { copyCanvasImage } from '../ui/snapshot.js';

export function speedPanel(site) {
  const d = state.sites[site], r = d.registros, stats = inhubStats(site), t = inhubSource(site), fc = Number($(site === 'soldati' ? 'fcS' : 'fcE')?.value) || 0;
  if (!r && !t && !d.arrivals) return '';
  const target = state.config.speedTargetTime?.[site] || '22:00';
  const lastTs = r?.lastTs || t?.maxInTs || null;
  const arrived = r?.packages ?? d.arrivals?.totalShip ?? 0;
  const bipeado = stats.total ?? 0;
  const hrs = hoursUntil(lastTs, target);
  const required = (fc && hrs > 0) ? Math.max(0, fc - bipeado) / hrs : 0;
  const real = stats.speed;
  const diff = arrived - bipeado, pend = fc ? fc - bipeado : 0;
  const last = lastTs ? new Date(lastTs).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '-';
  return `<div class="speed-panel">
    <div class="speed-head"><h3>Velocidad Inhub / Descarga</h3><label>Hora objetivo<input type="time" data-speed-target="${site}" value="${target}"></label></div>
    <table class="speed-table">
      <tr><td>Últ. actualización</td><td>${last}</td><td></td></tr>
      <tr><td>Proyectado</td><td>${fc ? nf.format(fc) : '-'}</td><td>-</td></tr>
      <tr><td>Arribado</td><td>${nf.format(arrived)}</td><td>${fc ? pf.format(pct(arrived, fc)) + '%' : '-'}</td></tr>
      <tr><td>Bipeado</td><td>${nf.format(bipeado)}</td><td>${fc ? pf.format(pct(bipeado, fc)) + '%' : '-'}</td></tr>
      <tr><td>Arribado - Bipeado</td><td class="${diff < 0 ? 'negnum' : 'posnum'}">${diff > 0 ? '+' : ''}${nf.format(diff)}</td><td>${fc ? pf.format(pct(diff, fc)) + '%' : '-'}</td></tr>
      <tr><td>Proyectado - Bipeado</td><td>${fc ? nf.format(pend) : '-'}</td><td>${fc ? pf.format(pct(pend, fc)) + '%' : '-'}</td></tr>
      <tr><td>Velocidad real descarga</td><td><b>${real == null ? '-' : nf.format(Math.round(real))}</b></td><td>pza/h</td></tr>
      <tr><td>Velocidad necesaria a ${target}</td><td class="${real != null && real >= required ? 'speed-ok' : 'speed-bad'}"><b>${fc ? nf.format(Math.ceil(required)) : '-'}</b></td><td>pza/h</td></tr>
      <tr><td>Brecha velocidad</td><td class="${real != null && real - required >= 0 ? 'speed-ok' : 'speed-bad'}"><b>${fc && Number.isFinite(real) ? (real - required >= 0 ? '+' : '') + nf.format(Math.round(real - required)) : '-'}</b></td><td>pza/h</td></tr>
    </table>
    <div class="speed-note">Velocidad: ${stats.method === 'manual-hour' ? 'piezas informadas manualmente en la hora actual' : stats.method === 'estimated' ? 'ESTIMADA proporcional al bipeado manual; no es velocidad medida' : 'piezas de la hora actual / minutos transcurridos'}. ${t?.kind === 'fos' ? 'Fuente FOS: solo shipments; métricas HU y medidas no disponibles.' : ''}</div>
  </div>`;
}

// «Copiar imagen» / «Copiar texto» del cuadro OCASA (misma imagen que el monitor en vivo)
const ocImg = {};
if (!window.__ocCopyBound) {
  window.__ocCopyBound = true;
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-occopy],[data-octext]'); if (!b) return;
    const site = b.dataset.occopy || b.dataset.octext, d = ocImg[site], msg = document.querySelector('[data-ocmsg="' + site + '"]'); if (!d) return;
    let r;
    if (b.dataset.occopy) r = await copyCanvasImage(drawSpeedCanvas(d), 'velocidades_' + site);
    else {
      const t = ['Últ. Actualización ' + d.when + ' · OCASA', ...d.rows.map(x => x[0] + ': ' + x[1] + (x[2] && x[2] !== '%' ? ' (' + x[2] + ')' : '')), 'Velocidad Real: ' + d.real + (d.diff == null ? '' : ' (' + (d.diff >= 0 ? '+' : '−') + nf.format(Math.abs(d.diff)) + ')')].join('\n');
      try { await navigator.clipboard.writeText(t); r = 'Texto copiado.'; } catch { r = 'No se pudo copiar el texto.'; }
    }
    if (msg) { msg.textContent = r; setTimeout(() => { msg.textContent = ''; }, 4000); }
  });
}
export function huInhubMini(site) {
  const d = state.sites[site], stats = inhubStats(site), t = stats.t, r = d.registros, a = d.arrivals;
  if (!t && !r && !a) return '';
  const fc = Number($(site === 'soldati' ? 'fcS' : 'fcE')?.value) || 0;
  const startHour = stats.start;
  const arrivalStart = Math.max(0, Math.min(23, Number(huConfig(site).arrivalStartHour ?? startHour)));
  const arrived = r?.byHour?.length ? r.byHour.reduce((sum, qty, h) => sum + (h >= arrivalStart ? Number(qty || 0) : 0), 0) : (r?.packages ?? a?.totalShip ?? null);
  const bipeado = stats.total;
  const last = stats.ts || r?.lastTs || null;
  const clock = last ? new Date(last).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—';
  const target = huConfig(site).targetTime || '22:00';
  const remaining = hoursUntil(last, target);
  const hourly = fc && bipeado !== null && remaining > 0 ? Math.max(0, fc - bipeado) / remaining : null;
  const velocity = stats.speed;
  const gap = Number.isFinite(velocity) && Number.isFinite(hourly) ? Math.round(velocity) - Math.round(hourly) : null;
  const gapText = gap === null ? '—' : '<b style="color:' + (gap > 0 ? '#4ade80' : gap < 0 ? '#ff7474' : '#e0edff') + '">' + (gap > 0 ? '+' : '') + nf.format(gap) + '</b>';
  const val = n => n === null ? '—' : nf.format(Math.round(n));
  const percentage = n => fc && n !== null ? pf.format(pct(n, fc)) + '%' : '—';
  const row = (name, n, p) => '<tr><td>' + name + '</td><td>' + val(n) + '</td><td>' + p + '</td></tr>';
  const sourceText = t?.kind === 'fos' ? 'FOS / métricas (shipments, no HU)' : t ? 'TMS · Inbound Date Included' : 'sin fuente';
  const input = (id,value,placeholder)=>'<input class="inhub-manual-input" type="number" min="0" step="1" inputmode="numeric" data-manual-field="'+id+'" data-manual-site="'+site+'" value="'+(value??'')+'" placeholder="'+placeholder+'">';
  const totalField = input('total',stats.manual.total,String(bipeado??'—'));
  const hourField = input('hour',stats.manual.hour,String(stats.hourBase??'—'));
  const sourceLabel = stats.manual.total!==null ? 'MANUAL' : 'CSV';
  const velocityLabel = stats.method==='manual-hour' ? 'Hora actual manual' : stats.method==='estimated' ? 'ESTIMADA por proporción del total manual (no es medición de la hora)' : 'CSV · hora actual';
  const note = t?.kind==='fos' ? '<p class="hu-note">Fuente FOS: solo conteo Inhub por shipment. No se calculan HU, voluminosos, docks ni DOT a partir de esta fuente.</p>' : '';
  return '<div class="hu-inhub-mini"><h3>Resumen Inhub · Descarga</h3>'+note+
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0"><label>Inicio arribado <select data-arrival-start="'+site+'">'+Array.from({length:24},(_,h)=>'<option value="'+h+'" '+(h===arrivalStart?'selected':'')+'>'+String(h).padStart(2,'0')+':00</option>').join('')+'</select></label><button type="button" class="smallbtn primary" data-arrival-apply="'+site+'">Aplicar arribado</button><small>Independiente del inicio de Inhub y HU</small></div>'+
    '<small>Inicio Inhub: '+String(startHour).padStart(2,'0')+':00 · Bipeado calculado desde la hora seleccionada.</small>'+
    (()=>{ // formato tablero OCASA, igual al «Últ. Actualización» del monitor en vivo
      const N0=n=>n===null||!Number.isFinite(Number(n))?'—':nf.format(Math.round(Number(n))), P0=n=>fc&&n!==null&&Number.isFinite(Number(n))?Math.round(pct(n,fc))+'%':'';
      const diff=gap, rows=[['Proyectado',N0(fc||null),fc?'%':''],['Arribado',N0(arrived),P0(arrived)],['Bipeado',N0(bipeado),P0(bipeado)],['Arribado - Bipeado',arrived!==null&&bipeado!==null?N0(arrived-bipeado):'—',arrived!==null&&bipeado!==null?P0(arrived-bipeado):''],['Descarga x Hora',N0(Number.isFinite(hourly)?hourly:null),Number.isFinite(hourly)?P0(hourly):''],['Proyectado - Bipeado',fc&&bipeado!==null?N0(fc-bipeado):'—',fc&&bipeado!==null?P0(fc-bipeado):'']];
      ocImg[site]={when:clock,rows,real:N0(Number.isFinite(velocity)?velocity:null),diff};
      const dTxt=diff===null?'':(diff>=0?'+':'−')+nf.format(Math.abs(diff));
      return '<section class="lv-ocasa lv-ocasa-csv"><div class="lv-oc-head"><span>Últ. Actualización</span></div><div class="lv-oc-brand"><b>'+clock+'</b><span>OCASA ↗</span></div><table class="lv-oc-table">'+rows.map(([a,b,c])=>'<tr><td>'+a+'</td><td>'+b+'</td><td>'+c+'</td></tr>').join('')+'<tr class="lv-oc-gap"><td colspan="3"></td></tr><tr><td>Velocidad Real</td><td>'+N0(Number.isFinite(velocity)?velocity:null)+'</td><td class="'+(diff===null?'':diff>=0?'lv-up':'lv-down')+'">'+dTxt+'</td></tr></table>'+
        '<p class="lv-oc-foot">Velocidad real vs descarga x hora necesaria hasta las '+target+': verde = arriba, rojo = abajo. Arribado desde las '+String(arrivalStart).padStart(2,'0')+':00 · datos de los CSV cargados.</p>'+
        '<div class="lv-oc-actions"><button type="button" class="smallbtn primary" data-occopy="'+site+'">📋 Copiar imagen</button><button type="button" class="smallbtn ghost" data-octext="'+site+'">Copiar texto</button><span class="muted" data-ocmsg="'+site+'"></span></div></section>';
    })()+
    '<div class="inhub-manual-panel"><strong><span>Editar bipeado Inhub</span></strong><div class="inhub-manual-controls"><label>Bipeado acumulado'+totalField+'</label><label>Paquetes de la hora actual (opcional)'+hourField+'</label><button type="button" class="smallbtn primary" data-inhub-manual-save="'+site+'">Aplicar</button><button type="button" class="smallbtn ghost" data-inhub-manual-reset="'+site+'">Volver a CSV</button></div><small>Si modificás solo el acumulado, la velocidad se <b>estima proporcionalmente</b> a la velocidad del CSV; no es una medición. Para una velocidad real ajustada, completá también las piezas de la hora actual. Los datos se guardan únicamente en este navegador, por site, fecha e inicio.</small></div>'+
    '<small>Arribado: '+(r?'Reporte de registros':a?'Arribos':'sin fuente')+' · Bipeado: '+sourceText+' · velocidad: '+velocityLabel+' (pza/h). La última columna es la diferencia real − necesaria. Sin datos: —.</small></div>';
}

function bindSpeedTargets() {
  document.querySelectorAll('[data-speed-target]').forEach(el => el.onchange = () => {
    state.config.speedTargetTime[el.dataset.speedTarget] = el.value || '22:00';
    operation();
  });
}

export function operation() {
  const start = state.config.curveStart;
  let h = '', any = false;
  for (const site of ['soldati', 'echeverria']) {
    const d = state.sites[site];
    if (!d.tms && !d.fosInhub && !d.arrivals && !d.registros && !d.labellessStandalone && !d.jornalesResult) continue;
    any = true;
    h += `<article class="card"><h2>${names[site]}</h2>`;
    if (d.tms) h += `<div class="kpi-grid"><div class="kpi"><span>Inhub</span><b>${nf.format(d.tms.totalConPost)}</b></div><div class="kpi"><span>MELI Air % HU</span><b>${pf.format(pct(d.tms.meli.processed, d.tms.meli.arrivals))}%</b></div>${d.files.labelless ? `<div class="kpi"><span>Labelless % HU</span><b>${pf.format(pct(d.tms.labelless.processed, d.tms.labelless.arrived))}%</b></div>` : ''}</div>`;
    if (d.fosInhub && !d.tms) h += '<p class="muted"><strong>Fuente FOS:</strong> Inhub solamente. No se infieren HU, medidas ni docks.</p>';
    h += speedPanel(site);
    if (d.arrivals) h += `<h3>Arribos</h3><div class="kpi-grid"><div class="kpi"><span>Vehículos</span><b>${nf.format(d.arrivals.veh)}</b></div><div class="kpi"><span>Paquetes</span><b>${nf.format(d.arrivals.totalShip)}</b></div><div class="kpi"><span>% Semi</span><b>${pf.format(pct(d.arrivals.semi, d.arrivals.veh))}%</b></div><div class="kpi"><span>% Chasis</span><b>${pf.format(pct(d.arrivals.chasis, d.arrivals.veh))}%</b></div><div class="kpi"><span>% Camioneta</span><b>${pf.format(pct(d.arrivals.camionetaOther ?? d.arrivals.camioneta, d.arrivals.veh))}%</b></div><div class="kpi"><span>% Camioneta MELI</span><b>${pf.format(pct(d.arrivals.camionetaMeli || 0, d.arrivals.veh))}%</b></div></div><div class="cols"><div><h4>Cortes paquetes</h4>${cuts(d.arrivals, start, 'packages')}</div><div><h4>Cortes vehículos</h4>${cuts(d.arrivals, start, 'vehicles')}</div></div>`;
    h += '</article>';
  }
  $('operationView').innerHTML = any ? h : '<article class="card empty">Sin datos.</article>';
  bindSpeedTargets();
}
