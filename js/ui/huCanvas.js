// Imagen del Control HU en formato tablero OCASA (la misma del monitor en vivo y de la pestaña Control HU
// con CSV): resumen con el % grande, MELI Air en violeta, la tabla por CPT en cuadritos y los totales
// en amarillo. Pensada para pegarse en WhatsApp.
// También el cuadro «Últ. Actualización · OCASA» (velocidades): drawSpeedCanvas({ when, rows, real, diff }).
// v = { upd, tot, air, rows, showAir, av(x), obj, bigObj, uHead, uAir, uCpt(cpt), uTot }
import { nf, pf, pct } from '../core/formatters.js';

export function drawHuCanvas(v) {
  const { uHead, uAir, uCpt, uTot } = v;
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

// Cuadro «Últ. Actualización · OCASA»: rows = [[etiqueta, valor, %], …]; real = texto; diff = número (verde ≥ 0, rojo < 0)
export function drawSpeedCanvas(d) {
  const sc = 2, W = 640, rowH = 44, gap = 6, M = 20;
  const diffTxt = x => x == null ? '' : (x >= 0 ? '+' : '−') + nf.format(Math.round(Math.abs(x)));
  const rows = [...d.rows, null, ['Velocidad Real', d.real, diffTxt(d.diff)]];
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
