// ── Core ──
import { state, dotExclusions } from './core/state.js';
import { $ } from './core/dom.js';
import { nf } from './core/formatters.js';
import { initMasters } from './core/config.js';
import { setManual, clearManual, inhubStart } from './domain/inhubManual.js?v=20261209-fos-manual-1';
import { runT, runInhubFile, runA, runR, runL, progress, status, jready } from './core/workers.js?v=20261111-tms-1';
import { getSession, login, logout, applyRoleFilter } from './core/auth.js';

// ── Domain (re-export for views that need lazy injection) ──

// ── Views ──
import { summary } from './views/summary.js';
import { operation } from './views/operation.js?v=20261112-hu-speed-gap-1';
import { huControl, setRenderAll as setHuRenderAll, setRunT } from './views/huControl.js?v=20261117-cpt-detail-only-1';
import { curves } from './views/curves.js?v=20261117-spr-compact-1';
import { mix } from './views/mix.js?v=20261113-mix-totals-1';
import { subca } from './views/subca.js';
import { jornales, runJ, setRenderAll as setJorRenderAll } from './views/jornales.js';
import { mail, bindMailCopy } from './views/mail.js';
import { reportPreview, doPpt, exportCsv } from './views/report.js';
import { dockDashboard } from './views/docks.js?v=20261117-docks-detail-2';
import { planVsReal } from './views/planVsReal.js?v=20261117-plan-paste-1';
import { huGoalView } from './views/huGoal.js';
import { masterUI } from './views/config.js';
import { monitorEvento } from './views/monitor.js';

// ── UI ──
import { injectUI } from './ui/injectUI.js';
import { initNav } from './ui/nav.js';
import { initFileBindings } from './ui/fileBindings.js';

function bindInhubManual(){
 document.querySelectorAll('[data-inhub-manual-save]').forEach(btn=>btn.onclick=()=>{
  const site=btn.dataset.inhubManualSave,box=btn.closest('.inhub-manual-panel');
  const val=field=>{const raw=box.querySelector('[data-manual-field="'+field+'"]').value.trim();if(!raw)return null;if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw Error('Ingresá una cantidad entera sin separadores.');return Number(raw)};
  try{const total=val('total'),hour=val('hour');setManual(site,inhubStart(site),total,hour);renderAll()}catch(e){alert(e.message)}
 });
 document.querySelectorAll('[data-inhub-manual-reset]').forEach(btn=>btn.onclick=()=>{clearManual(btn.dataset.inhubManualReset,inhubStart(btn.dataset.inhubManualReset));renderAll()});
}
function renderAll() {
  summary();
  operation();
  huControl();
  bindInhubManual();
  curves();
  huGoalView();
  planVsReal();
  dockDashboard();
  mix();
  subca();
  jornales();
  mail();
  reportPreview();
  monitorEvento();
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
  initMasters().then(() => { masterUI(); renderAll(); });
}
