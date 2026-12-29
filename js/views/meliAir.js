// Pestaña «Meli Air en vivo» (Soldati). Solo visible para el usuario que la desbloquea (Ctrl+Shift+M).
// Datos:
//  - FOS en vivo (cada lectura del monitor en vivo): etiquetado y en HU de las zonas _A/_B → arribo y
//    bipeado por hora con las diferencias entre lecturas, pendiente sin HU actual y minutos sin bipeo.
//  - TMS en vivo: usuarios activos y piezas por usuario y hora (crecimiento de cada HU Meli Air).
//  - CSV del TMS (el de Resumen o uno cargado acá): completa las horas sin lecturas en vivo con datos
//    exactos por minuto, el arrastre de días anteriores y la productividad por usuario.
import { $ } from '../core/dom.js';
import { nf, pf, esc } from '../core/formatters.js';
import { onceWorker } from '../core/workers.js';
import { copyElementImage } from '../ui/snapshot.js';
import { meliSnapshot, meliRefreshNow, meliHuRow } from './live.js?v=live-47';

const SITE = 'soldati', WORKER = './workers/meliair.worker.js?v=meli-1';
const LS = { cfg: 'meli_cfg_' + SITE, csv: 'meli_csv_' + SITE, unlock: 'meli_unlock' };
const OWNER = 'brufle';
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento */ } };
const N = x => x == null || !Number.isFinite(x) ? '—' : nf.format(Math.round(x));
const P = x => x == null || !Number.isFinite(x) ? '—' : pf.format(x) + '%';
const HH = h => String(((h % 24) + 24) % 24).padStart(2, '0') + ':00';
const hm = t => t ? new Date(t).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
const H = 3600000;

function cfg() {
  const c = lsGet(LS.cfg, {}) || {};
  const int = (v, d, lo, hi) => Number.isFinite(Number(v)) && v !== '' && v != null ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : d;
  return { obj: int(c.obj, 858, 1, 100000), from: int(c.from, 16, 0, 23), to: int(c.to, 23, 1, 24), gap: int(c.gap, 5, 1, 60) };
}
const saveCfg = p => lsSet(LS.cfg, { ...(lsGet(LS.cfg, {}) || {}), ...p });
const unlocked = () => lsGet(LS.unlock, '') === OWNER;
const ma = { csv: null, csvBusy: false, csvMsg: '', fileKey: '', timer: null, ready: false };

// ---------- CSV del TMS ----------
// El CSV solo sirve si tiene datos del día operativo (último movimiento después de la hora de inicio).
// Un CSV de otro día daría un arrastre y un hora a hora falsos: se avisa y no se usa.
function csvFor(day) {
  const c = ma.csv || lsGet(LS.csv, null); ma.csvStale = null;
  if (!c || c.day !== day) return null;
  ma.csv = c;
  if (!c.maxTs || c.maxTs < c.w0 + 15 * 60000) { ma.csvStale = c; return null; }
  return c;
}
async function loadCsv(file, day, startHour) {
  if (!file || ma.csvBusy) return;
  ma.csvBusy = true; ma.csvMsg = 'Leyendo ' + file.name + '… 0%'; paint();
  try {
    const c = cfg();
    const r = await onceWorker(WORKER, { type: 'MELI_AIR', file, day, startHour, meliStart: c.from, gapMin: c.gap }, p => { ma.csvMsg = 'Leyendo ' + file.name + '… ' + Math.round(p) + '%'; const m = $('maCsvMsg'); if (m) m.textContent = ma.csvMsg; });
    ma.csv = r; lsSet(LS.csv, r);
    ma.csvMsg = r.meliRows ? '' : 'El CSV no tiene piezas de zonas _A/_B.';
  } catch (e) { ma.csvMsg = 'No se pudo leer el TMS: ' + e.message; }
  ma.csvBusy = false; paint();
}
const fileKey = f => f ? f.name + '|' + f.size + '|' + f.lastModified : '';

// ---------- cálculo ----------
function interp(s, t, k) {
  if (!s.length || t < s[0][0] || t > s[s.length - 1][0]) return null;
  let lo = 0, hi = s.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (s[m][0] <= t) lo = m; else hi = m; }
  const a = s[lo], b = s[hi]; if (b[0] === a[0]) return a[k];
  return a[k] + (b[k] - a[k]) * (t - a[0]) / (b[0] - a[0]);
}
const sumMin = (arr, w0, a, b) => { let n = 0; for (let k = Math.max(0, Math.floor((a - w0) / 60000)); k < Math.min(arr.length, Math.ceil((b - w0) / 60000)); k++) n += arr[k]; return n; };

function compute() {
  const snap = meliSnapshot(), c = cfg(), csv = csvFor(snap.day), s = snap.samples || [];
  const [y, m, d] = snap.day.split('-').map(Number), st = csv ? csv.startHour : snap.startHour;
  const w0 = new Date(y, m - 1, d, st, 0, 0).getTime(), now = snap.now;
  const cover = csv ? Math.min(csv.maxTs || 0, w0 + 24 * H) : 0;
  const sFirst = s.length ? s[0][0] : null, sLast = s.length ? s[s.length - 1][0] : null;
  const meliFrom = w0 + ((c.from - st + 24) % 24) * H, meliTo = w0 + ((c.to - st + 24) % 24 || 24) * H;
  // minutos sin bipeo en vivo: tramos de lecturas seguidas sin crecer el «en HU» con pendiente > 0
  const idleLive = new Array(24).fill(0);
  { let run = [], runStart = null;
    const flush = () => { if (runStart != null && run.length) { const len = run.reduce((a, x) => a + (x[1] - x[0]), 0); if (len >= c.gap * 60000) for (const [a, b] of run) { const i = Math.floor((a - w0) / H); if (i >= 0 && i < 24) idleLive[i] += (b - a) / 60000; } } run = []; runStart = null; };
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1], b = s[i];
      if (b[0] - a[0] > 4 * 60000 || a[0] < Math.max(meliFrom, cover)) { flush(); continue; }
      if (b[2] <= a[2] && a[1] - a[2] > 0) { if (runStart == null) runStart = a[0]; run.push([a[0], b[0]]); } else flush();
    }
    flush();
  }
  // piezas por usuario y hora (CSV para las horas cubiertas; TMS en vivo para el resto)
  const users = new Map(), uRow = u => { if (!users.has(u)) users.set(u, { u, h: new Array(24).fill(0), n: 0, first: null, last: null, activeMin: null, live: false }); return users.get(u); };
  if (csv) for (const x of csv.users) { const r = uRow(x.u); for (let i = 0; i < 24; i++) if (w0 + (i + 1) * H <= cover || i === Math.floor((cover - w0) / H)) r.h[i] += x.h[i] || 0; r.first = x.first; r.last = x.last; r.activeMin = x.activeMin; }
  if (snap.tms) for (const [u, byH] of Object.entries(snap.tms.u || {})) { const r = uRow(u); for (const [ch, n] of Object.entries(byH)) { const i = (Number(ch) - st + 24) % 24; if (w0 + i * H >= cover && i < 24) r.h[i] += n; } const seen = snap.tms.seen?.[u]; if (seen && (!r.last || seen > r.last)) r.last = seen; }
  for (const u of snap.activos) uRow(u).live = true;
  for (const r of users.values()) r.n = r.h.reduce((a, b) => a + b, 0);

  const rows = []; let q = csv ? csv.backlog : null, cumArr = 0, cumBip = 0;
  for (let i = 0; i < 24; i++) {
    const H0 = w0 + i * H, H1 = H0 + H, clock = (st + i) % 24, inMeli = H0 >= meliFrom && H0 < meliTo;
    const obj = inMeli ? c.obj : null, future = H0 > now;
    let arr = 0, bip = 0, old = 0, covered = 0, src = [];
    if (csv && H0 < cover) { const e = Math.min(H1, cover); arr += sumMin(csv.arr, w0, H0, e); bip += sumMin(csv.proc, w0, H0, e); old += sumMin(csv.procOld, w0, H0, e); covered += e - H0; src.push('TMS'); }
    // Cortes de cada hora a las xx:59 (no a las xx:00): justo en la hora en punto cierran CPT y el
    // FOS puede bajar el acumulado, lo que daba horas con bipeo negativo (post mortem del 23/12).
    const C0 = H0 - 60000, C1 = H1 - 60000;
    const lf = Math.max(C0, cover || -Infinity, sFirst ?? Infinity), lt = Math.min(C1, sLast ?? -Infinity, now);
    let startPend = null;
    if (s.length && lt > lf) {
      const e0 = interp(s, lf, 1), e1 = interp(s, lt, 1), p0 = interp(s, lf, 2), p1 = interp(s, lt, 2);
      if (e0 != null && e1 != null) { arr += Math.max(0, e1 - e0); bip += Math.max(0, p1 - p0); covered += lt - lf; src.push('vivo'); if (q == null) { const pe = interp(s, lf, 4); startPend = pe != null && !Number.isNaN(pe) ? pe : Math.max(0, e0 - p0); } }
    }
    const span = Math.max(0, Math.min(H1, now) - H0), has = covered > 0, partial = has && covered < span - 3 * 60000, running = now >= H0 && now < H1;
    if (startPend != null) q = startPend;
    let acum = null, quedo = null;
    if (has && q != null) { acum = q + arr; quedo = Math.max(0, acum - bip); q = quedo; }
    if (has) { cumArr += arr; cumBip += bip; }
    const idle = (csv && H1 <= cover ? csv.idle[i] || 0 : 0) + idleLive[i];
    const nUsers = [...users.values()].filter(r => r.h[i] > 0).length;
    const objNowH = obj != null && running ? obj * (now - H0) / H : obj; // la hora en curso se compara con el objetivo proporcional
    rows.push({ i, clock, H0, H1, has, partial, running, future, arr: has ? arr : null, bip: has ? bip : null, old, acum, quedo, cumArr, cumBip, obj, objNowH, diff: has && obj != null ? bip - objNowH : null, idle: has && H0 >= meliFrom ? idle : null, nUsers: has ? nUsers : null, src: src.join(' + ') });
  }
  const totArr = cumArr, base = (csv ? csv.backlog : 0) + totArr;
  for (const r of rows) if (r.has) { r.pArr = totArr ? 100 * r.cumArr / totArr : null; r.pBipAc = base ? 100 * r.cumBip / base : null; r.pBip = r.acum ? 100 * r.bip / r.acum : null; r.pSin = r.acum ? 100 * r.quedo / r.acum : null; }
  // KPIs
  const lastQ = [...rows].reverse().find(r => r.quedo != null)?.quedo ?? null;
  const pendFos = snap.fos ? Math.max(0, snap.fos.et - snap.fos.pr) : null;
  let vel = null;
  if (s.length >= 2 && now - sLast < 10 * 60000) { const t0 = Math.max(sFirst, sLast - H), p0 = interp(s, t0, 2); if (sLast - t0 >= 15 * 60000) vel = Math.max(0, (s[s.length - 1][2] - p0) * H / (sLast - t0)); }
  if (vel == null) { const r = [...rows].reverse().find(x => x.has && !x.partial && !x.running); if (r) vel = r.bip; }
  const meliRows = rows.filter(r => r.H0 >= meliFrom && r.H0 < meliTo);
  const objDay = meliRows.length * c.obj;
  const bipMeli = meliRows.reduce((a, r) => a + (r.bip || 0), 0);
  const elapsedH = Math.max(0, Math.min(now, meliTo) - meliFrom) / H, objNow = Math.min(objDay, elapsedH * c.obj);
  const remH = Math.max(0, meliTo - Math.max(now, meliFrom)) / H;
  const need = remH > 0 ? Math.max(0, objDay - bipMeli) / remH : null;
  const proy = vel != null ? bipMeli + vel * remH : null;
  const activos = snap.activos.length, prod = activos && vel != null ? vel / activos : null;
  const idleTot = rows.reduce((a, r) => a + (r.idle || 0), 0);
  const bipOld = rows.reduce((a, r) => a + (r.old || 0), 0);
  return { snap, c, csv, rows, users: [...users.values()].filter(r => r.n > 0 || r.live).sort((a, b) => b.n - a.n), totArr, cumBip, base, backlog: csv ? csv.backlog : null, pendFos, lastQ, vel, objDay, objNow, bipMeli, need, proy, remH, activos, prod, idleTot, bipOld, meliFrom, meliTo, cover, w0, st };
}

// ---------- pintado ----------
const tone = (v, ok) => v == null ? '' : ok ? 'ma-ok' : 'ma-bad';
function kpis(d) {
  // Resumen fácil de leer: una barra de avance contra el objetivo + 4 números grandes y el resto chiquito.
  const k = (l, v, sub, cls = '', tip = '') => '<div class="ma-kpi ' + cls + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><span>' + l + '</span><b>' + v + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
  const mini = (l, v, tip = '') => '<div class="ma-mini"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><span>' + l + '</span><b>' + v + '</b></div>';
  const pBip = d.base ? 100 * d.cumBip / d.base : null, dif = d.bipMeli - d.objNow;
  const hu = meliHuRow();
  const huRow = hu ? '<div class="ma-hu"><div class="ma-hu-t">Armado de HU MELI Air (FOS) · igual al Control HU</div><div class="ma-hu-line">' +
    mini('Etiquetado', N(hu.et)) + mini('HU abierto', N(hu.ab)) + mini('HU cerrado', N(hu.ce)) + mini('Pendiente de HU', '<em class="ma-y">' + N(hu.pend) + '</em>') +
    '<div class="ma-mini ' + tone(hu.av, hu.av >= 99.5) + '"><span>% avance</span><b>' + P(hu.av) + '</b></div></div></div>' : '';
  const firstLive = d.snap.samples.length ? d.snap.samples[0][0] : null, desde = d.csv ? HH(d.st) : firstLive ? hm(firstLive) : '—';
  // barra: bipeado del horario Meli Air vs objetivo del día, con la marca de «a esta hora»
  const pct = x => d.objDay ? Math.max(0, Math.min(100, 100 * x / d.objDay)) : 0;
  const bar = '<div class="ma-prog"><div class="ma-prog-t"><span><b>Bipeado Meli Air: ' + N(d.bipMeli) + '</b> de <b>' + N(d.objDay) + '</b> del objetivo del día (' + HH(d.c.from) + ' a ' + HH(d.c.to) + ' · ' + N(d.c.obj) + '/h)</span>' +
    '<span class="' + (dif >= 0 ? 'ma-pos' : 'ma-neg') + '">' + (dif >= 0 ? 'Vamos adelantados ' : 'Vamos atrasados ') + N(Math.abs(dif)) + ' piezas</span></div>' +
    '<div class="ma-prog-bar"><i class="' + (dif >= 0 ? 'ok' : 'bad') + '" style="width:' + pct(d.bipMeli) + '%"></i><u style="left:' + pct(d.objNow) + '%" title="Objetivo a esta hora: ' + N(d.objNow) + '"></u></div>' +
    '<div class="ma-prog-l"><span>0</span><span>▲ objetivo a esta hora: ' + N(d.objNow) + '</span><span>' + N(d.objDay) + '</span></div></div>';
  return huRow + bar + '<div class="ma-kpis ma-kpis-main">' +
    k('Pendiente sin HU', N(d.lastQ ?? d.pendFos), 'lo que falta bipear ahora', 'ma-warn') +
    k('Velocidad última hora', N(d.vel) + '<small> pzs/h</small>', 'necesaria ' + N(d.need) + ' pzs/h' + (d.remH ? ' · ' + pf.format(d.remH) + ' h restantes' : ''), tone(d.vel, d.need == null || d.vel >= d.need)) +
    k('Proyección al cierre', N(d.proy), 'objetivo ' + N(d.objDay), tone(d.proy, d.proy >= d.objDay)) +
    k('% bipeado', P(pBip), 'sobre arrastre + arribado', tone(pBip, pBip >= 99.5)) +
    '</div><div class="ma-minis">' +
    mini('Arrastre otros días', N(d.backlog), 'Piezas Meli Air de otros días que a las ' + HH(d.st) + ' seguían sin HU (sale del CSV del TMS de hoy)') +
    mini('Arribado hoy', N(d.totArr) + ' <small>desde ' + desde + '</small>') +
    mini('Bipeado en HU', N(d.cumBip)) +
    mini('Usuarios activos', d.snap.tmsOk ? N(d.activos) : '—', d.snap.tmsOk ? 'últimos ' + d.snap.activeMins + ' min (TMS)' : 'conectá el TMS') +
    mini('Pzs/h por usuario', N(d.prod)) +
    mini('Tiempo ocioso', N(d.idleTot) + ' min', 'minutos sin bipeo con pendiente (más de ' + d.c.gap + ' min seguidos)') +
    '</div>';
}
// Gráficos simples: 1) por hora, arribó vs bipeado con el objetivo (verde si llegó, rojo si no);
// 2) cuánto quedó sin HU al cierre de cada hora (si sube, se acumula).
function chart(d) {
  const last = d.rows.findLastIndex(y => y.has);
  if (last < 0) return '';
  const first = Math.max(0, d.rows.findIndex(y => y.has || y.obj != null));
  const show = d.rows.slice(first, Math.max(last, d.rows.findLastIndex(y => y.obj != null)) + 1);
  const W = 900, n = show.length, L = 40, R = 10;
  const bw = (W - L - R) / n;
  // escala «redonda» con el máximo justo arriba del dato más alto (sin tanto espacio vacío)
  const scale = raw => { const step = [25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000].find(v => raw / 5 <= v) || Math.ceil(raw / 50000) * 10000; return { max: step * Math.max(1, Math.ceil(raw / step)), step }; };
  // --- 1) por hora
  const H1 = 250, T1 = 24, B1 = 30;
  const sc1 = scale(Math.max(1, ...show.map(x => Math.max(x.arr || 0, x.bip || 0, x.obj || 0))) * 1.12), max1 = sc1.max;
  const Y1 = v => T1 + (H1 - T1 - B1) * (1 - v / max1);
  const grid = (Y, sc, Wd) => Array.from({ length: Math.round(sc.max / sc.step) + 1 }, (_, k) => { const v = sc.step * k; return '<line x1="' + L + '" x2="' + (Wd - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" class="ma-grid"/><text x="' + (L - 5) + '" y="' + (Y(v) + 4) + '" text-anchor="end" class="ma-ax">' + N(v) + '</text>'; }).join('');
  const lab = (x, y, t, cls) => '<text x="' + x + '" y="' + y + '" text-anchor="middle" class="' + cls + '">' + t + '</text>';
  let g1 = '';
  show.forEach((x, i) => {
    const x0 = L + bw * i, w = bw * .36;
    if (x.arr != null) g1 += '<rect x="' + (x0 + bw * .1) + '" y="' + Y1(x.arr) + '" width="' + w + '" height="' + (H1 - B1 - Y1(x.arr)) + '" rx="2" class="ma-bar-arr"><title>' + HH(x.clock) + ' · arribó ' + N(x.arr) + '</title></rect>' + (x.arr ? lab(x0 + bw * .1 + w / 2, Y1(x.arr) - 4, N(x.arr), 'ma-vl ma-vl-a') : '');
    if (x.bip != null) {
      const ok = x.objNowH == null || x.bip >= x.objNowH;
      g1 += '<rect x="' + (x0 + bw * .54) + '" y="' + Y1(x.bip) + '" width="' + w + '" height="' + (H1 - B1 - Y1(x.bip)) + '" rx="2" class="' + (ok ? 'ma-bar-ok' : 'ma-bar-bad') + '"><title>' + HH(x.clock) + ' · bipeado ' + N(x.bip) + (x.obj != null ? ' · objetivo ' + N(x.objNowH) : '') + '</title></rect>' + (x.bip || x.obj != null ? lab(x0 + bw * .54 + w / 2, Y1(x.bip) - 4, N(x.bip), 'ma-vl ' + (ok ? 'ma-vl-ok' : 'ma-vl-bad')) : '');
    }
    if (x.obj != null) g1 += '<line x1="' + (x0 + 2) + '" x2="' + (x0 + bw - 2) + '" y1="' + Y1(x.obj) + '" y2="' + Y1(x.obj) + '" class="ma-obj"/>';
    g1 += lab(x0 + bw / 2, H1 - B1 + 17, String(x.clock).padStart(2, '0') + (x.running ? '*' : ''), 'ma-ax' + (x.running ? ' ma-ax-now' : ''));
  });
  const c1 = '<div class="ma-card ma-chart"><div class="ma-card-h"><h3>¿Llegamos al objetivo cada hora?</h3><div class="ma-legend"><i class="lg-arr"></i>Arribó <i class="lg-ok"></i>Bipeado (llegó) <i class="lg-bad"></i>Bipeado (no llegó) <i class="lg-obj"></i>Objetivo ' + N(d.c.obj) + '/h</div></div>' +
    '<svg viewBox="0 0 ' + W + ' ' + H1 + '" class="ma-svg">' + grid(Y1, sc1, W) + g1 + '</svg><p class="ma-help">Cada hora: la barra celeste es lo que llegó y la otra lo que se bipeó en HU. Verde = llegó al objetivo de la hora, rojo = no llegó. * = hora en curso (se compara con el objetivo proporcional).</p></div>';
  // --- 2) pendiente sin HU al cierre de cada hora
  const pts = show.map((x, i) => x.quedo == null ? null : { i, v: x.quedo, x }).filter(Boolean);
  let c2 = '';
  if (pts.length) {
    const H2 = 190, T2 = 22, B2 = 28, sc2 = scale(Math.max(1, ...pts.map(p => p.v)) * 1.15), max2 = sc2.max, Y2 = v => T2 + (H2 - T2 - B2) * (1 - v / max2), X = i => L + bw * i + bw / 2;
    const line = pts.map((p, k) => (k ? 'L' : 'M') + X(p.i) + ' ' + Y2(p.v)).join('');
    const area = line + 'L' + X(pts[pts.length - 1].i) + ' ' + (H2 - B2) + 'L' + X(pts[0].i) + ' ' + (H2 - B2) + 'Z';
    const dots = pts.map((p, k) => { const up = k && p.v > pts[k - 1].v; return '<circle cx="' + X(p.i) + '" cy="' + Y2(p.v) + '" r="4" class="' + (up ? 'ma-q-up' : 'ma-q-dn') + '"><title>' + HH(p.x.clock) + ' · quedó sin HU ' + N(p.v) + '</title></circle>' + lab(X(p.i), Y2(p.v) - 8, N(p.v), 'ma-vl ' + (up ? 'ma-vl-bad' : 'ma-vl-ok')); }).join('');
    const xl = show.map((x, i) => lab(X(i), H2 - B2 + 16, String(x.clock).padStart(2, '0'), 'ma-ax')).join('');
    const a = pts[0].v, z = pts[pts.length - 1].v;
    c2 = '<div class="ma-card ma-chart"><div class="ma-card-h"><h3>Pendiente sin HU al cierre de cada hora</h3><span class="ma-sub ' + (z > a ? 'ma-neg' : 'ma-pos') + '">' + (z > a ? '▲ se está acumulando' : '▼ va bajando') + ' (' + N(a) + ' → ' + N(z) + ')</span></div>' +
      '<svg viewBox="0 0 ' + W + ' ' + H2 + '" class="ma-svg">' + grid(Y2, sc2, W) + '<path d="' + area + '" class="ma-q-area"/><path d="' + line + '" class="ma-q-line"/>' + dots + xl + '</svg>' +
      '<p class="ma-help">Lo que quedó sin bipear al terminar cada hora (arrastre + arribado − bipeado). Punto rojo = subió respecto de la hora anterior, verde = bajó.</p></div>';
  }
  return '<div class="ma-charts">' + c1 + c2 + '</div>';
}
function hourTable(d) {
  const last = Math.max(15, d.rows.findLastIndex(y => y.has || y.obj != null));
  const rows = d.rows.slice(0, last + 1);
  const td = (v, cls = '') => '<td class="' + cls + '">' + v + '</td>';
  const tot = rows.filter(r => r.has);
  const body = rows.map(r => {
    const dim = !r.has ? ' ma-dim' : '', tag = r.running ? ' <em class="ma-tag">en curso</em>' : r.partial ? ' <em class="ma-tag" title="Hay minutos sin datos en esta hora">parcial</em>' : '';
    const dcls = r.diff == null ? '' : r.diff >= 0 ? 'ma-pos' : 'ma-neg';
    return '<tr class="' + (r.obj != null ? 'ma-inmeli' : '') + dim + '">' + td(HH(r.clock) + tag, 'ma-h') + td(N(r.arr)) + td(N(r.acum)) + td(N(r.bip), 'ma-b') + td(P(r.pBip)) + td(N(r.quedo)) + td(P(r.pSin)) + td(P(r.pArr)) + td(P(r.pBipAc)) +
      td(r.obj == null ? '—' : N(r.obj) + (r.running ? '<small class="ma-prop">' + N(r.objNowH) + ' a ' + hm(d.snap.now) + '</small>' : '')) + td(r.diff == null ? '—' : (r.diff > 0 ? '+' : '') + N(r.diff), dcls) + td(N(r.nUsers)) + td(r.nUsers && r.bip != null ? N(r.bip / r.nUsers) : '—') + td(r.idle == null ? '—' : N(r.idle), r.idle > 0 ? 'ma-neg' : '') + td(r.src || '—', 'ma-src') + '</tr>';
  }).join('');
  const sum = k => tot.reduce((a, r) => a + (r[k] || 0), 0), oT = rows.reduce((a, r) => a + (r.has && r.obj != null ? r.objNowH : 0), 0), bT = rows.reduce((a, r) => a + (r.has && r.obj != null ? r.bip : 0), 0);
  const foot = '<tr class="ma-tot"><td>Total</td><td>' + N(sum('arr')) + '</td><td>—</td><td>' + N(sum('bip')) + '</td><td>' + P(d.base ? 100 * d.cumBip / d.base : null) + '</td><td>' + N(d.lastQ) + '</td><td>—</td><td>—</td><td>—</td><td>' + N(oT) + '</td><td class="' + (bT - oT >= 0 ? 'ma-pos' : 'ma-neg') + '">' + (bT - oT > 0 ? '+' : '') + N(bT - oT) + '</td><td>' + N(d.users.filter(u => u.n).length) + '</td><td>—</td><td>' + N(d.idleTot) + '</td><td class="ma-src"></td></tr>';
  return '<div class="ma-card" id="maHourCard"><div class="ma-card-h"><h3>Meli Air · hora a hora · ' + d.snap.day.split('-').reverse().join('/') + '</h3><span class="ma-sub">Objetivo ' + N(d.c.obj) + '/h de ' + HH(d.c.from) + ' a ' + HH(d.c.to) + (d.backlog != null ? ' · arrastre ' + N(d.backlog) : '') + '</span></div>' +
    '<div class="ma-scroll"><table class="ma-table"><thead><tr><th title="Cada hora va de xx:59 a xx:59 (ej. 17:00 = de 16:59 a 17:59)">Hora</th><th>Arribó</th><th>Acumulado a bipear</th><th>Bipeado en HU</th><th>% bipeado</th><th>Quedó sin HU</th><th>% sin HU</th><th>% arribado acumulado</th><th>% bipeado acumulado</th><th>Objetivo por hora</th><th>Diferencia con objetivo</th><th>Usuarios</th><th>Pzs por usuario</th><th>Min. ociosos</th><th class="ma-src">Fuente</th></tr></thead><tbody>' + body + foot + '</tbody></table></div></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="maCopyHour">📋 Copiar imagen</button><span id="maCopyHourMsg" class="muted"></span></div>';
}
function userTable(d) {
  if (!d.users.length) return '<div class="ma-card"><h3>Productividad por usuario</h3><p class="muted">Sin datos de usuarios todavía: conectá el TMS en el monitor en vivo o cargá el CSV del TMS.</p></div>';
  const hrs = d.rows.filter(r => d.users.some(u => u.h[r.i] > 0));
  const head = '<tr><th>Usuario</th><th>Estado</th><th>Piezas</th><th>Pzs/h trabajada</th><th>Tiempo activo</th><th>Primera</th><th>Última</th>' + hrs.map(r => '<th>' + String(r.clock).padStart(2, '0') + '</th>').join('') + '</tr>';
  const maxH = Math.max(1, ...d.users.flatMap(u => hrs.map(r => u.h[r.i])));
  const body = d.users.map(u => {
    const hw = u.h.filter(x => x > 0).length, pph = hw ? u.n / hw : null;
    return '<tr><td class="ma-u">' + esc(u.u) + '</td><td>' + (u.live ? '<span class="ma-on">● activo</span>' : '<span class="ma-off">○</span>') + '</td><td class="ma-b">' + N(u.n) + '</td><td class="' + (pph == null ? '' : pph >= d.c.obj / Math.max(1, d.activos || 1) ? 'ma-pos' : '') + '">' + N(pph) + '</td><td>' + (u.activeMin != null ? fmtMin(u.activeMin) : '—') + '</td><td>' + hm(u.first) + '</td><td>' + hm(u.last) + '</td>' +
      hrs.map(r => { const v = u.h[r.i]; return '<td class="ma-heat" style="--a:' + (v ? (0.15 + 0.75 * v / maxH).toFixed(2) : 0) + '">' + (v ? N(v) : '') + '</td>'; }).join('') + '</tr>';
  }).join('');
  return '<div class="ma-card" id="maUserCard"><div class="ma-card-h"><h3>Productividad por usuario · Meli Air</h3><span class="ma-sub">Piezas bipeadas en HU por hora · ' + N(d.users.length) + ' usuarios</span></div><div class="ma-scroll"><table class="ma-table ma-users"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>' +
    '<p class="ma-foot" data-snap-hide>Pzs/h trabajada = piezas ÷ horas en las que bipeó. Tiempo activo (solo con CSV) = suma de los tramos entre piezas de hasta 10 minutos. En vivo, las piezas se le suman al último usuario que movió cada HU.</p></div>' +
    '<div class="lv-oc-actions"><button class="smallbtn primary" id="maCopyUsers">📋 Copiar imagen</button><span id="maCopyUsersMsg" class="muted"></span></div>';
}
const fmtMin = m => m >= 60 ? Math.floor(m / 60) + ' h ' + String(Math.round(m % 60)).padStart(2, '0') + ' min' : Math.round(m) + ' min';
function status(d) {
  const s = d.snap, chip = (l, ok, txt) => '<span class="lv-chip ' + (ok ? 'ok' : 'warn') + '">' + l + ': ' + txt + '</span>';
  return chip('FOS', s.fosOk && s.samples.length, s.fosOk ? (s.samples.length ? 'en vivo · ' + N(s.samples.length) + ' lecturas hoy' : 'esperando lectura') : s.fosNeedsLogin ? 'conectá el FOS en el monitor en vivo' : (s.fosError || 'sin datos')) +
    chip('TMS en vivo', s.tmsOk, s.tmsOk ? 'conectado' : 'conectá el TMS en el monitor en vivo') +
    chip('CSV TMS', !!d.csv, d.csv ? esc(d.csv.name) + ' · hasta ' + hm(d.csv.maxTs) : ma.csvStale ? '«' + esc(ma.csvStale.name) + '» es de otro día (último dato ' + new Date(ma.csvStale.maxTs).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) + '): no se usa, cargá el de hoy' : 'sin cargar (completa las horas sin lecturas)');
}
function paint() {
  const host = $('meliAirView'); if (!host || !ma.ready) return;
  if (!unlocked()) { host.innerHTML = '<article class="card"><h2>Meli Air en vivo</h2><p>Pestaña bloqueada.</p></article>'; return; }
  const ae = document.activeElement; if (ae && host.contains(ae) && /^(INPUT|SELECT)$/.test(ae.tagName)) return;
  const snap = meliSnapshot();
  // usa solo el CSV de TMS de Resumen ejecutivo si cambió
  const k = fileKey(snap.tmsFile); if (k && k !== ma.fileKey && !ma.csvBusy) { ma.fileKey = k; loadCsv(snap.tmsFile, snap.day, snap.startHour); }
  const d = compute(), c = d.c;
  const opt = (sel, lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i).map(h => '<option value="' + h + '"' + (h === sel ? ' selected' : '') + '>' + HH(h).replace('24:00', '24:00') + '</option>').join('');
  host.innerHTML =
    '<article class="card ma-head"><div class="ma-title"><h2>Meli Air en vivo · Soldati</h2><div class="lv-status">' + status(d) + '</div></div>' +
    '<div class="lv-controls"><label>Objetivo por hora <input id="maObj" type="number" min="1" step="1" value="' + c.obj + '"></label>' +
    '<label>Meli Air desde <select id="maFrom">' + opt(c.from, 0, 23) + '</select></label><label>hasta <select id="maTo">' + opt(c.to, 1, 24) + '</select></label>' +
    '<label title="Minutos seguidos sin bipeo, con piezas pendientes, para contar como ocioso">Ocioso desde <input id="maGap" type="number" min="1" max="60" value="' + c.gap + '"> min</label>' +
    '<label class="lv-file">Cargar CSV del TMS <input id="maFile" type="file" accept=".csv,.txt"></label>' +
    '<button class="secondary" id="maNow">Actualizar ahora</button><button class="smallbtn ghost" id="maLock" title="Oculta esta pestaña (Ctrl+Shift+M para volver a abrirla)">Ocultar pestaña</button><span id="maCsvMsg" class="muted">' + esc(ma.csvMsg) + '</span></div></article>' +
    kpis(d) + chart(d) + hourTable(d) + userTable(d);
  $('maObj').onchange = e => { saveCfg({ obj: Number(e.target.value) }); e.target.blur(); paint(); };
  $('maFrom').onchange = e => { saveCfg({ from: Number(e.target.value) }); e.target.blur(); reloadCsv(); paint(); };
  $('maTo').onchange = e => { saveCfg({ to: Number(e.target.value) }); e.target.blur(); paint(); };
  $('maGap').onchange = e => { saveCfg({ gap: Number(e.target.value) }); e.target.blur(); reloadCsv(); paint(); };
  $('maFile').onchange = e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { ma.ownFile = f; loadCsv(f, snap.day, snap.startHour); } };
  $('maNow').onclick = () => meliRefreshNow();
  $('maLock').onclick = () => { lsSet(LS.unlock, ''); applyNav(); };
  const ch = $('maCopyHour'); if (ch) ch.onclick = async () => { // la columna «Fuente» no va en la imagen
    const el = $('maHourCard'); el.classList.add('ma-snapping');
    try { await copyElementImage(el, $('maCopyHourMsg'), 'meli_air_hora_a_hora'); } finally { el.classList.remove('ma-snapping'); }
  };
  const cu = $('maCopyUsers'); if (cu) cu.onclick = () => copyElementImage($('maUserCard'), $('maCopyUsersMsg'), 'meli_air_usuarios');
}
function reloadCsv() { const snap = meliSnapshot(), f = ma.ownFile || snap.tmsFile; if (f) loadCsv(f, snap.day, snap.startHour); }

// ---------- acceso ----------
function applyNav() {
  const b = document.querySelector('.nav[data-view="meli-air"]'); if (!b) return;
  b.hidden = !unlocked();
  if (!unlocked() && b.classList.contains('active')) document.querySelector('.nav[data-view="live-soldati"]')?.click();
  paint();
}
function unlockModal() {
  if (document.getElementById('maUnlock')) return;
  const w = document.createElement('div'); w.id = 'maUnlock'; w.className = 'ma-modal';
  w.innerHTML = '<div class="ma-modal-box"><h3>Meli Air en vivo</h3><p>Usuario</p><input id="maUser" type="text" autocomplete="off"><div class="ma-modal-b"><button class="primary" id="maOk">Abrir</button><button class="secondary" id="maCancel">Cancelar</button></div><p id="maErr" class="muted"></p></div>';
  document.body.appendChild(w);
  const close = () => w.remove(), ok = () => {
    if ($('maUser').value.trim().toLowerCase() === OWNER) { lsSet(LS.unlock, OWNER); close(); applyNav(); document.querySelector('.nav[data-view="meli-air"]')?.click(); }
    else $('maErr').textContent = 'Usuario no habilitado.';
  };
  $('maOk').onclick = ok; $('maCancel').onclick = close; $('maUser').onkeydown = e => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') close(); };
  $('maUser').focus();
}
export function initMeliAir() {
  if (ma.ready) return; ma.ready = true;
  document.addEventListener('keydown', e => { if (e.ctrlKey && e.shiftKey && (e.key === 'M' || e.key === 'm')) { e.preventDefault(); if (unlocked()) document.querySelector('.nav[data-view="meli-air"]')?.click(); else unlockModal(); } });
  const visible = () => $('view-meli-air')?.classList.contains('active');
  window.addEventListener('live:meli-update', () => { if (visible()) paint(); });
  document.querySelector('.nav[data-view="meli-air"]')?.addEventListener('click', () => setTimeout(paint, 0));
  ma.timer = setInterval(() => { if (visible()) paint(); }, 60000);
  applyNav();
}
