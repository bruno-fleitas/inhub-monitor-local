// ── Core ──
import { state, dotExclusions } from './core/state.js';
import { $ } from './core/dom.js';
import { nf } from './core/formatters.js';
import { initMasters } from './core/config.js';
import { resetManualForSite } from './domain/inhubManual.js?v=20261209-inhub-reset-2';
import { runT, runInhubFile, runA, runR, runL, progress, status, jready } from './core/workers.js?v=20261209-fos-manual-1';
import { getSession, login, logout, applyRoleFilter } from './core/auth.js';

// ── Domain (re-export for views that need lazy injection) ──

// ── Views ──
import { summary } from './views/summary.js';
import { operation } from './views/operation.js?v=20261229-ocasa-5';
import { huControl, setRenderAll as setHuRenderAll, setRunT } from './views/huControl.js?v=20261229-ocasa-5';
import { curves } from './views/curves.js?v=20261217-vd-1';
import { mix } from './views/mix.js?v=20261113-mix-totals-1';
import { subca } from './views/subca.js';
import { voluminoso } from './views/voluminoso.js?v=vol-1';
import { jornales, runJ, setRenderAll as setJorRenderAll } from './views/jornales.js';
import { mail, bindMailCopy } from './views/mail.js';
import { reportPreview, doPpt, exportCsv } from './views/report.js';
import { dockDashboard } from './views/docks.js?v=20261117-docks-detail-2';
import { planVsReal } from './views/planVsReal.js?v=20261217-veh-box-2';
import { huGoalView } from './views/huGoal.js';
import { masterUI } from './views/config.js';
import { liveView, initLive } from './views/live.js?v=live-47';
import { liveView as liveViewE, initLive as initLiveE } from './views/live.js?v=live-47&site=echeverria';
import { initMeliAir } from './views/meliAir.js?v=meli-6';
import { initGoogleSheets, volumes as gsVolumes } from './core/gsheets.js';
import { initSnapshots } from './ui/snapshot.js';
import { monitorEvento } from './views/monitor.js?v=20261209-event-bigger-sb-1';

// ── UI ──
import { injectUI } from './ui/injectUI.js';
import { initNav } from './ui/nav.js';
import { initFileBindings } from './ui/fileBindings.js';

function renderAll() {
  summary();
  operation();
  huControl();
  curves();
  huGoalView();
  planVsReal();
  dockDashboard();
  mix();
  voluminoso();
  subca();
  jornales();
  mail();
  reportPreview();
  monitorEvento();
  liveView();
  liveViewE();
}

// Inject lazy renderAll and runT into views that need them (breaks circular deps)
setHuRenderAll(renderAll);
setRunT(runT);
setJorRenderAll(renderAll);

// ── Initialise UI ──
injectUI();
initNav();
initFileBindings();

// ── Bind action buttons ──
$('jorRun').onclick = runJ;
$('analysisDate').onchange = () => { $('jorDate').value = $('analysisDate').value; };
bindMailCopy();

$('exportBtn').onclick = exportCsv;
$('pptBtn').onclick = () => doPpt($('pptBtn'));
$('pptBtn2').onclick = () => doPpt($('pptBtn2'));

// ── Main process button ──
const siteNames = { soldati: 'Soldati', echeverria: 'Esteban Echeverría' };

$('processBtn').onclick = async () => {
  const anyFile = ['soldati', 'echeverria'].some(site => Object.values(state.sites[site].files).some(Boolean));
  if (!anyFile) { $('message').textContent = 'Cargá al menos un archivo.'; return; }
  state.config.analysisDate = $('analysisDate').value || null;
  state.config.curveStart = +$('curveStart').value || 9;
  state.config.cptStart.soldati = +$('cptS').value || 10;
  state.config.cptStart.echeverria = +$('cptE').value || 10;
  if ($('jorDate')) $('jorDate').value = state.config.analysisDate || $('jorDate').value;
  for (const site of ['soldati', 'echeverria']) dotExclusions[site].clear();
  const jobs = [];
  for (const site of ['soldati', 'echeverria']) {
    if (state.sites[site].files.tms) jobs.push([site, 'tms']);
    if (state.sites[site].files.arrivals) jobs.push([site, 'arr']);
    if (state.sites[site].files.registros) jobs.push([site, 'reg']);
    if (state.sites[site].files.labelless) jobs.push([site, 'lab']);
  }
  try {
    $('processBtn').disabled = true; $('engineStatus').textContent = 'Procesando'; let i = 0;
    for (const [site, type] of jobs) {
      const span = 100 / Math.max(1, jobs.length), base = i * span;
      if (type === 'tms') {
        const parsed=await runInhubFile(site,p=>progress(base+p/100*span,`Procesando archivo ${siteNames[site]}… ${p}%`));
        resetManualForSite(site); // Nueva carga válida: se recupera el dato original del CSV.
        if(parsed.kind==='fos') {state.sites[site].fosInhub=parsed.data;state.sites[site].tms=null;}
        else {state.sites[site].tms=parsed.data;state.sites[site].fosInhub=null;}
      }
      else if (type === 'arr') state.sites[site].arrivals = await runA(site, p => progress(base + p / 100 * span, `Procesando Arribos ${siteNames[site]}…`));
      else if (type === 'reg') state.sites[site].registros = await runR(site, p => progress(base + p / 100 * span, `Procesando registros ${siteNames[site]}…`));
      else if (type === 'lab') state.sites[site].labellessStandalone = await runL(site, p => progress(base + p / 100 * span, `Procesando Labelless ${siteNames[site]}…`));
      i++;
    }
    if (jready.soldati || jready.echeverria) await runJ(); else renderAll();
    progress(100, 'Todo lo cargado fue procesado.'); $('engineStatus').textContent = 'Motor listo'; setTimeout(() => $('progress').classList.add('hidden'), 800);
  } catch (e) { $('engineStatus').textContent = 'Error'; $('message').textContent = 'Error: ' + e.message; }
  finally { $('processBtn').disabled = false; }
};

// ── Boot ──

// Mostrar app si ya hay sesion
const existingSession = getSession();
if (existingSession) showApp(existingSession);

// Login form
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('loginSubmit');
  const err = $('loginError');
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Verificando...';
  try {
    const user = await login($('loginUser').value, $('loginPass').value);
    showApp(user);
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ingresar';
  }
});

function showApp(user) {
  $('loginOverlay').classList.add('hidden');
  $('appSidebar').style.display = '';
  $('appMain').style.display = '';
  $('userInfo').textContent = `${user.nombre} ${user.apellido} · ${user.rol}`;
  $('logoutBtn').style.display = '';
  $('logoutBtn').onclick = logout;
  applyRoleFilter();
  initMasters().then(() => { masterUI(); applyVolumes(); renderAll(); initLive(); initLiveE(); initMeliAir(); initGoogleSheets(); initSnapshots(); });
}

// Proyectado automático: último renglón de la hoja «Volúmenes» (Ciudad → Soldati, Echeverría → Echeverría).
// Solo completa el campo si está vacío o sigue con el último valor automático (lo escrito a mano se respeta).
function applyVolumes() {
  const v = gsVolumes(); if (!v) return false;
  let changed = false;
  for (const [suf, n] of [['S', v.soldati], ['E', v.echeverria]]) {
    const el = $('fc' + suf); if (!el || !(n > 0)) continue;
    if (!el.value || el.value === el.dataset.auto) {
      if (el.value !== String(n)) changed = true;
      el.value = String(n); el.dataset.auto = String(n);
      el.title = 'Automático: hoja Volúmenes del ' + v.date.split('-').reverse().join('/') + (v.estado ? ' (' + v.estado + ')' : '') + '. Si lo cambiás, queda tu valor.';
    }
  }
  return changed;
}
// Bitácora FOS vs TMS (monitor en vivo): procesa solo el TMS del site que se carga ahí
window.addEventListener('live:process-tms', async e => {
  const site = e.detail?.site === 'echeverria' ? 'echeverria' : 'soldati', file = e.detail?.file; if (!file) return;
  state.sites[site].files.tms = file;
  state.config.analysisDate = $('analysisDate').value || null;
  state.config.cptStart[site] = +$(site === 'soldati' ? 'cptS' : 'cptE').value || 10;
  try {
    const parsed = await runInhubFile(site, p => progress(p, `Procesando TMS ${site === 'soldati' ? 'Soldati' : 'Echeverría'}… ${p}%`));
    resetManualForSite(site);
    if (parsed.kind === 'fos') { state.sites[site].fosInhub = parsed.data; state.sites[site].tms = null; }
    else { state.sites[site].tms = parsed.data; state.sites[site].fosInhub = null; }
    renderAll(); setTimeout(() => $('progress')?.classList.add('hidden'), 800);
    window.dispatchEvent(new CustomEvent('live:tms-done', { detail: { ok: parsed.kind === 'tms', kind: parsed.kind, file, at: e.detail.at, site } }));
  } catch (err) { window.dispatchEvent(new CustomEvent('live:tms-done', { detail: { ok: false, error: err.message, file, site } })); }
});
window.addEventListener('live:ed-update', () => { const a = document.activeElement; if (a && a.closest && a.closest('#planView') && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return; planVsReal(); });
window.addEventListener('gsheets:update', () => { if (applyVolumes()) renderAll(); else planVsReal(); });
