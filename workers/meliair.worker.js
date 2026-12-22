// Meli Air hora a hora desde el CSV del TMS (zonas terminadas en _A o _B).
// Ventana = día operativo: desde la hora de inicio (9) hasta la misma hora del día siguiente.
// Devuelve, por minuto de la ventana, lo que arribó (Inbound Date Included) y lo bipeado en HU
// (Outbound Included Date), piezas por usuario y hora, el arrastre de días anteriores y los
// minutos sin bipeo (huecos de más de N minutos entre una pieza y la siguiente).
const DEC = new TextDecoder('utf-8');
const norm = s => String(s ?? '').replace(/[\u00A0\u2007\u202F]/g, ' ').replace(/[\r\n\t_]+/g, ' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
function parts(v) {
  if (v == null || v === '') return null; const s = String(v).trim();
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  return null;
}
function line(l, d) { const out = []; let f = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; } else if (c === '"') q = true; else if (c === d) { out.push(f); f = ''; } else f += c; } out.push(f); return out; }
const delim = s => (s.split(';').length > s.split(',').length ? ';' : ',');
function idx(h, names) { const m = new Map(h.map((x, i) => [norm(x), i])); for (const n of names) { const i = m.get(norm(n)); if (i !== undefined) return i; } return -1; }
const PEND = new Set(['in_hub', 'label_printed', 'authorized_by_carrier', 'in_hub_finished', 'in_packing_list']);
const isMeli = z => /_[ab]$/i.test(String(z || '').trim());

async function run(file, day, startHour, meliStart, gapMin) {
  const [y, mo, d] = day.split('-').map(Number);
  const w0 = new Date(y, mo - 1, d, startHour, 0, 0).getTime(), w1 = w0 + 24 * 3600000, old = w0 - 7 * 86400000;
  const N = 24 * 60, arr = new Array(N).fill(0), proc = new Array(N).fill(0), procOld = new Array(N).fill(0);
  const users = {}, scans = [], userScans = {};
  let backlog = 0, maxTs = 0, rows = 0, meliRows = 0, I = null, head = null, dl = ',';
  const v = (r, i) => { const x = i >= 0 ? (r[i] ?? '') : ''; return /^\s*null\s*$/i.test(x) ? '' : x; };
  function setup(h) {
    I = { inDate: idx(h, ['Inbound Date Included']), outDate: idx(h, ['Outbound Included Date']), outId: idx(h, ['Outbound ID']), zone: idx(h, ['Labeling Zone', 'SubCA']), status: idx(h, ['Hub Status']), outUser: idx(h, ['Outbound User IDs', 'Outbound User ID']) };
    if (I.inDate < 0 || I.zone < 0) throw new Error('El CSV no parece del TMS: falta «Inbound Date Included» o «Labeling Zone».');
  }
  function row(r) {
    rows++;
    const zone = String(v(r, I.zone)).trim(); if (!isMeli(zone)) return;
    meliRows++;
    const tin = parts(v(r, I.inDate)), tout = String(v(r, I.outId)).trim() ? parts(v(r, I.outDate)) : null, st = String(v(r, I.status)).trim();
    if (tin && tin > maxTs) maxTs = tin; if (tout && tout > maxTs) maxTs = tout;
    if (tin != null && tin >= w0 && tin < w1) arr[Math.floor((tin - w0) / 60000)]++;
    if (tin != null && tin < w0 && tin >= old && (tout ? tout >= w0 : PEND.has(st))) backlog++;
    if (tout != null && tout >= w0 && tout < w1) {
      const k = Math.floor((tout - w0) / 60000), hi = Math.floor(k / 60);
      proc[k]++; if (tin != null && tin < w0) procOld[k]++;
      scans.push(tout);
      const u = String(v(r, I.outUser)).split(/[,|]/)[0].trim() || 'sin usuario';
      (users[u] ||= new Array(24).fill(0))[hi]++;
      (userScans[u] ||= []).push(tout);
    }
  }
  const size = file.size, chunk = 4 * 1024 * 1024; let off = 0, rest = '';
  while (off < size) {
    const end = Math.min(size, off + chunk), t = rest + DEC.decode(await file.slice(off, end).arrayBuffer(), { stream: end < size }); off = end;
    const ls = t.split('\n'); rest = ls.pop() ?? '';
    for (let raw of ls) { raw = raw.replace(/\r$/, ''); if (!raw.trim()) continue; if (!head) { dl = delim(raw); head = line(raw, dl).map(x => x.replace(/^\uFEFF/, '').trim()); setup(head); continue; } row(line(raw, dl)); }
    self.postMessage({ type: 'PROGRESS', progress: Math.min(99, Math.round(off / size * 100)) });
  }
  if (rest.trim() && head) row(line(rest.replace(/\r$/, ''), dl));
  if (!head) throw new Error('El archivo está vacío.');
  // minutos sin bipeo desde el inicio de Meli Air (huecos de más de gapMin minutos entre piezas)
  const idle = new Array(24).fill(0), from = w0 + Math.max(0, meliStart - startHour) * 3600000, until = Math.min(w1, maxTs || w1);
  scans.sort((a, b) => a - b);
  const addIdle = (a, b) => { for (let t = a; t < b;) { const hi = Math.floor((t - w0) / 3600000), he = w0 + (hi + 1) * 3600000, e = Math.min(b, he); if (hi >= 0 && hi < 24) idle[hi] += (e - t) / 60000; t = e; } };
  let prev = from;
  for (const t of scans) { if (t < from) continue; if (t - prev > gapMin * 60000) addIdle(prev, t); prev = t; }
  if (until - prev > gapMin * 60000) addIdle(prev, until);
  // tiempo activo por usuario: suma de los tramos entre piezas de hasta 10 min (+1 min por la primera)
  const uStats = Object.entries(userScans).map(([u, ts]) => {
    ts.sort((a, b) => a - b); let act = 1;
    for (let i = 1; i < ts.length; i++) { const g = (ts[i] - ts[i - 1]) / 60000; if (g <= 10) act += g; }
    return { u, n: ts.length, first: ts[0], last: ts[ts.length - 1], activeMin: act, h: users[u] };
  }).sort((a, b) => b.n - a.n);
  return { day, w0, startHour, rows, meliRows, maxTs, backlog, arr, proc, procOld, idle, users: uStats, name: file.name };
}
self.onmessage = async e => {
  if (e.data?.type !== 'MELI_AIR') return;
  try { const x = e.data; self.postMessage({ type: 'RESULT', result: await run(x.file, x.day, Number(x.startHour) || 9, Number(x.meliStart) || 16, Number(x.gapMin) || 5) }); }
  catch (err) { self.postMessage({ type: 'ERROR', message: err.message || String(err) }); }
};
