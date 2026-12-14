// Exclusión de piezas para el Monitor en vivo.
// Acepta:
//  a) CSV de TMS (con "Inbound Date Included"): cuenta shipments únicos ingresados
//     el día indicado ANTES de la hora de inicio del inhub (post CPT / madrugada).
//  b) CSV o lista con una columna de shipments (Shipment ID / SHIPMENT_ID / ...):
//     cuenta todos los shipments únicos de la lista.
//  c) Texto con un número de shipment por renglón (sin encabezado).
// Mensaje: { type:'PROCESS_EXCLUSION', file, day:'YYYY-MM-DD', startHour:9 }
const DEC = new TextDecoder('utf-8');
const norm = s => String(s ?? '').replace(/[   ]/g, ' ').replace(/[\r\n\t_]+/g, ' ').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
const SHIP_NAMES = ['Shipment ID', 'SHIPMENT_ID', 'SHIPMENT ID', 'SHIPMENT', 'Shipment', 'Nro de shipment', 'Envio', 'Envío'];
const IN_NAMES = ['Inbound Date Included'];

function parts(v) {
  if (v == null || v === '') return null; const s = String(v).trim();
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return { d: +m[1], m: +m[2], y: +m[3], h: m[4] !== undefined ? +m[4] : null };
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3], h: m[4] !== undefined ? +m[4] : null };
  return null;
}
function split(line, d) {
  const out = []; let f = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; }
    else if (c === '"') q = true; else if (c === d) { out.push(f); f = ''; } else f += c;
  }
  out.push(f); return out;
}
const delimOf = s => { const c = { ';': s.split(';').length, ',': s.split(',').length, '\t': s.split('\t').length }; return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0]; };
function idx(h, names) { const m = new Map(h.map((x, i) => [norm(x), i])); for (const n of names) { const i = m.get(norm(n)); if (i !== undefined) return i; } return -1; }
const cleanId = v => String(v ?? '').trim().replace(/^="?|"$/g, '').replace(/\.0+$/, '');

async function process(file, day, startHour) {
  const [y, mo, dd] = String(day).split('-').map(Number);
  const ids = new Set(); const all = new Set();
  let headers = null, d = ',', si = -1, ii = -1, mode = '', rest = '', offset = 0, rows = 0, sinFecha = 0, otrosDias = 0, despues = 0, noHeader = false;
  const size = file.size, chunk = 4 * 1024 * 1024;
  const handle = raw => {
    const line = raw.replace(/\r$/, ''); if (!line.trim()) return;
    if (!headers && !noHeader) {
      const first = line.replace(/^﻿/, '');
      d = delimOf(first); headers = split(first, d).map(x => x.trim());
      si = idx(headers, SHIP_NAMES); ii = idx(headers, IN_NAMES);
      if (si < 0) {
        // sin encabezado reconocible: ¿es una lista de números?
        if (/^\s*"?\d{6,}"?\s*$/.test(first)) { noHeader = true; mode = 'lista'; headers = null; handle(first); return; }
        throw new Error('No encontré una columna de shipments (Shipment ID / SHIPMENT_ID) ni una lista de números.');
      }
      mode = ii >= 0 ? 'tms' : 'lista';
      return;
    }
    rows++;
    if (noHeader) { const id = cleanId(line.split(/[;,\t]/)[0]); if (/^\d{6,}$/.test(id)) { ids.add(id); all.add(id); } return; }
    const f = split(line, d); const id = cleanId(f[si]); if (!id) return;
    all.add(id);
    if (mode === 'lista') { ids.add(id); return; }
    const p = parts(f[ii]);
    if (!p || p.h == null) { sinFecha++; return; }
    if (p.y !== y || p.m !== mo || p.d !== dd) { otrosDias++; return; }
    if (p.h < startHour) ids.add(id); else despues++;
  };
  while (offset < size) {
    const end = Math.min(size, offset + chunk), buf = await file.slice(offset, end).arrayBuffer();
    let text = rest + DEC.decode(buf, { stream: end < size }); offset = end;
    const ls = text.split('\n'); rest = ls.pop() ?? '';
    for (const l of ls) handle(l);
    self.postMessage({ type: 'PROGRESS', progress: offset / size });
  }
  if (rest.trim()) handle(rest);
  return { mode, count: ids.size, rows, unicos: all.size, sinFecha, otrosDias, despues, day, startHour, fileName: file.name };
}

self.onmessage = async e => {
  if (e.data?.type !== 'PROCESS_EXCLUSION') return;
  try { self.postMessage({ type: 'RESULT', result: await process(e.data.file, e.data.day, Number(e.data.startHour) || 0) }); }
  catch (err) { self.postMessage({ type: 'ERROR', message: err.message || String(err) }); }
};
