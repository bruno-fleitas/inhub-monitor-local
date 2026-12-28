// Exclusión de piezas para el Monitor en vivo.
// Acepta CSV, TXT o Excel (.xlsx/.xls; también un Excel con todo el CSV pegado en una sola columna).
//  - Exportación del TMS (con "Inbound Date Included"): según el modo
//      'fuera' → shipments ingresados FUERA del inhub del día operativo: días anteriores (earlies,
//                p. ej. del viernes que salen el lunes), antes de la hora de inicio (madrugada)
//                o después de las 00:00 (día siguiente o más)
//      'horario' → igual que 'fuera' pero sin excluir los de días anteriores
//      'todos' → todos los shipments del archivo
//  - Lista de shipments (columna Shipment ID o un número por renglón): siempre 'todos'.
// Devuelve además el detalle por zona (Labeling Zone) y estado (Hub Status), con la misma
// clasificación que Control HU: etiquetado / HU abierto (in_packing_list) / HU cerrado.
// Mensaje: { type:'PROCESS_EXCLUSION', file, day:'YYYY-MM-DD' (día operativo), startHour:9, huStartHour:0, mode:'auto'|'fuera'|'todos' }
// El armado de HU arranca antes que el inhub (huStartHour, como en el Control HU del CSV): lo ingresado
// el mismo día entre huStartHour y startHour se resta del inhub pero NO del Control HU (byZone.et/ab/ce).
const DEC = new TextDecoder('utf-8');
const norm = s => String(s ?? '').replace(/[   ]/g, ' ').replace(/[\r\n\t_]+/g, ' ').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
const SHIP_NAMES = ['Shipment ID', 'SHIPMENT_ID', 'SHIPMENT ID', 'SHIPMENT', 'Shipment', 'Nro de shipment', 'Envio', 'Envío'];
const IN_NAMES = ['Inbound Date Included'];
const ZONE_NAMES = ['Labeling Zone', 'SubCA', 'Subca', 'Zona'];
const STATUS_NAMES = ['Hub Status'];
const statusOf = s => String(s ?? '').trim().replace(/dispatched/g, 'HU despachado').replace(/in_dispatch/g, 'HU en despacho').replace(/outbound_finished/g, 'HU finalizado');
const ETIQ = new Set(['authorized_by_carrier', 'devolution_HU despachado', 'devolution_HU en despacho', 'devolution_HU finalizado', 'devolution_in_hub_reject', 'HU despachado', 'HU en despacho', 'HU finalizado', 'in_hub', 'in_hub_finished', 'in_hub_reject', 'in_packing_list', 'label_printed', 'no_choices_available', 'not_manifested_to_carrier', 'not_received_on_carrier']);
const ABIERTO = new Set(['in_packing_list']);
const CERRADO = new Set(['HU despachado', 'HU finalizado', 'HU en despacho']);

function parts(v) {
  if (v == null || v === '') return null; const s = String(v).trim();
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return { d: +m[1], m: +m[2], y: +m[3], h: m[4] !== undefined ? +m[4] : null, mi: m[5] !== undefined ? +m[5] : 0 };
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3], h: m[4] !== undefined ? +m[4] : null, mi: m[5] !== undefined ? +m[5] : 0 };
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
const dayNum = (y, m, d) => y * 10000 + m * 100 + d;

// Excel → renglones de texto (si todo vino en una sola columna, cada celda ya es un renglón CSV)
async function excelLines(file) {
  try { importScripts('../vendor/xlsx.full.min.js'); } catch (e) { importScripts('https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js'); }
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false, raw: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
  const width = Math.max(0, ...rows.slice(0, 20).map(r => r.filter(c => String(c).trim() !== '').length));
  if (width <= 1) return rows.map(r => String(r.find(c => String(c).trim() !== '') ?? ''));
  return rows.map(r => r.map(c => { const s = String(c ?? ''); return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(';'));
}

async function process(file, day, startHour, modeReq, huStart) {
  const [y, mo, dd] = String(day).split('-').map(Number), op = dayNum(y, mo, dd);
  const byId = new Map();            // id → { zone, status } de los excluidos (el último renglón manda)
  const all = new Set();
  let headers = null, d = ',', si = -1, ii = -1, zi = -1, ti = -1, mode = '', noHeader = false;
  let rows = 0, sinFecha = 0, antes = 0, post00 = 0, dentro = 0, anteriores = 0, huKeepN = 0;
  const handle = raw => {
    const line = String(raw).replace(/\r$/, ''); if (!line.trim()) return;
    if (!headers && !noHeader) {
      const first = line.replace(/^﻿/, '');
      d = delimOf(first); headers = split(first, d).map(x => x.trim());
      si = idx(headers, SHIP_NAMES); ii = idx(headers, IN_NAMES); zi = idx(headers, ZONE_NAMES); ti = idx(headers, STATUS_NAMES);
      if (si < 0) {
        if (/^\s*"?\d{6,}"?\s*$/.test(first)) { noHeader = true; mode = 'todos'; headers = null; handle(first); return; }
        throw new Error('No encontré una columna de shipments (Shipment ID / SHIPMENT_ID) ni una lista de números.');
      }
      mode = ii >= 0 && modeReq !== 'todos' ? (modeReq === 'horario' ? 'horario' : 'fuera') : 'todos';
      return;
    }
    rows++;
    if (noHeader) { const id = cleanId(line.split(/[;,\t]/)[0]); if (/^\d{6,}$/.test(id)) { all.add(id); byId.set(id, { zone: '', status: '' }); } return; }
    const f = split(line, d); const id = cleanId(f[si]); if (!id) return;
    all.add(id);
    const p = ii >= 0 ? parts(f[ii]) : null;
    const info = { zone: zi >= 0 ? String(f[zi] ?? '').trim() : '', status: ti >= 0 ? statusOf(f[ti]) : '',
      tmin: p && p.h != null ? Math.round(new Date(p.y, p.m - 1, p.d, p.h, p.mi || 0).getTime() / 60000) : null };
    if (mode === 'todos') { info.why = 'todos'; byId.set(id, info); return; }
    if (!p || p.h == null) { sinFecha++; return; }
    const pd = dayNum(p.y, p.m, p.d);
    if (pd === op && p.h < startHour) { antes++; info.why = 'antes'; if (p.h >= huStart) { info.huKeep = true; huKeepN++; } byId.set(id, info); }
    else if (pd > op) { post00++; info.why = 'post00'; byId.set(id, info); }
    else if (pd < op) { anteriores++; info.why = 'anterior'; if (mode === 'fuera') byId.set(id, info); }
    else dentro++;
  };
  const isExcel = /\.(xlsx|xlsm|xls)$/i.test(file.name || '') || new Uint8Array(await file.slice(0, 2).arrayBuffer()).join(',') === '80,75';
  if (isExcel) {
    const lines = await excelLines(file);
    lines.forEach((l, i) => { handle(l); if (i % 20000 === 0) self.postMessage({ type: 'PROGRESS', progress: i / lines.length }); });
  } else {
    const size = file.size, chunk = 4 * 1024 * 1024; let offset = 0, rest = '';
    while (offset < size) {
      const end = Math.min(size, offset + chunk), buf = await file.slice(offset, end).arrayBuffer();
      const text = rest + DEC.decode(buf, { stream: end < size }); offset = end;
      const ls = text.split('\n'); rest = ls.pop() ?? '';
      for (const l of ls) handle(l);
      self.postMessage({ type: 'PROGRESS', progress: offset / size });
    }
    if (rest.trim()) handle(rest);
  }
  // detalle por zona: etiquetado / abierto / cerrado (misma regla que Control HU)
  const byZone = {}; let sinZona = 0; const times = [];
  let antCount = 0;
  for (const { zone, status, tmin, huKeep, why } of byId.values()) {
    if (why === 'anterior') antCount++;
    if (tmin != null) times.push(tmin);
    if (!zone) { sinZona++; continue; }
    const z = byZone[zone] || (byZone[zone] = { total: 0, et: 0, ab: 0, ce: 0 });
    z.total++;
    // los de días anteriores también por separado: si el FOS toma los earlies solo, no se restan dos veces
    if (why === 'anterior') { z.antTotal = (z.antTotal || 0) + 1; if (ETIQ.has(status)) { z.antEt = (z.antEt || 0) + 1; if (ABIERTO.has(status)) z.antAb = (z.antAb || 0) + 1; if (CERRADO.has(status)) z.antCe = (z.antCe || 0) + 1; } }
    if (huKeep) { z.keep = (z.keep || 0) + 1; continue; } // sigue contando en el Control HU
    if (ETIQ.has(status)) { z.et++; if (ABIERTO.has(status)) z.ab++; if (CERRADO.has(status)) z.ce++; }
  }
  times.sort((a, b) => a - b);
  const exIds = byId.size <= 80000 ? [...byId.keys()] : null; // para no restar dos veces con los earlies del FOS
  // detalle para exportar (queda solo en memoria): id, zona, estado, motivo, minuto de ingreso
  const exRows = byId.size <= 80000 ? [...byId].map(([id, x]) => [id, x.zone, x.status, x.why || '', x.tmin]) : null;
  return { mode, count: byId.size, antCount, times, exIds, exRows, rows, unicos: all.size, sinFecha, antes, post00, dentro, anteriores, byZone, sinZona, day, startHour, huStart, huKeep: huKeepN, fileName: file.name };
}

self.onmessage = async e => {
  if (e.data?.type !== 'PROCESS_EXCLUSION') return;
  try { self.postMessage({ type: 'RESULT', result: await process(e.data.file, e.data.day, Number(e.data.startHour) || 0, e.data.mode || 'auto', Math.max(0, Math.min(23, Number(e.data.huStartHour) || 0))) }); }
  catch (err) { self.postMessage({ type: 'ERROR', message: err.message || String(err) }); }
};
