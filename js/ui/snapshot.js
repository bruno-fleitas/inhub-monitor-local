/* ==========================================================================
   «Copiar imagen» para cualquier gráfico o tabla
   --------------------------------------------------------------------------
   Copia el bloque tal como se ve (con sus estilos) como imagen PNG al
   portapapeles, para pegarlo en WhatsApp o en un mail. Si el portapapeles no
   lo permite, descarga la imagen. Los botones se agregan solos a los bloques
   de gráficos y tablas de todas las pestañas (SNAP_SELECTOR).
   ========================================================================== */
export const SNAP_SELECTOR = [
  '.pie-card', '.flow-curve', '.plan-chart', '.plan-table-wrap', '.vehicle-dist', '.speed-panel',
  '.rank-card', '.kpi-grid', '.hu-dashboard', '.mix-hourly', '.report-preview', '.mail-sheet',
  '.view .scroll', '.view .hu-scroll', '.view .chart', '.snap-target'
].join(',');
// Dentro de estas zonas no se agregan botones (ya tienen los suyos o son formularios)
const SKIP = '#liveView, #view-resumen .source-grid, .login-overlay, .snap-btn';

const SKIP_PROPS = /^(transition|animation|cursor|pointer-events|will-change|caret|user-select|-webkit-user|outline)/;
function inlineStyles(src, dst) {
  const cs = getComputedStyle(src);
  let css = '';
  for (let i = 0; i < cs.length; i++) { const p = cs[i]; if (!SKIP_PROPS.test(p)) css += p + ':' + cs.getPropertyValue(p) + ';'; }
  dst.setAttribute('style', css);
  if (src.tagName === 'INPUT' || src.tagName === 'TEXTAREA') dst.setAttribute('value', src.value);
  if (src.tagName === 'SELECT') { const o = dst.querySelectorAll('option'); o.forEach((x, i) => { if (i === src.selectedIndex) x.setAttribute('selected', ''); else x.removeAttribute('selected'); }); }
  const a = src.children, b = dst.children;
  for (let i = 0; i < a.length; i++) if (b[i]) inlineStyles(a[i], b[i]);
}

export async function elementCanvas(el, scale = 2) {
  const clone = el.cloneNode(true);
  inlineStyles(el, clone);
  clone.querySelectorAll('.snap-btn, .snap-msg, [data-snap-hide]').forEach(x => x.remove());
  // el bloque entero, aunque tenga scroll
  const w = Math.max(el.scrollWidth, el.offsetWidth);
  let h = Math.max(el.scrollHeight, el.offsetHeight);
  // lo que no va en la imagen (botones, selectores) no ocupa lugar
  el.querySelectorAll('[data-snap-hide]').forEach(x => { if (getComputedStyle(x).position !== 'absolute') { const cs = getComputedStyle(x); h -= x.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0); } });
  clone.style.overflow = 'visible'; clone.style.maxHeight = 'none'; clone.style.height = h + 'px'; clone.style.width = w + 'px'; clone.style.margin = '0';
  clone.querySelectorAll('*').forEach(x => { if (x.style.position === 'sticky') x.style.position = 'static'; });
  let bg = getComputedStyle(el).backgroundColor, p = el.parentElement;
  while ((!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') && p) { bg = getComputedStyle(p).backgroundColor; p = p.parentElement; }
  if (!bg || bg === 'rgba(0, 0, 0, 0)') bg = '#ffffff';
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  const xml = new XMLSerializer().serializeToString(clone);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><foreignObject x="0" y="0" width="100%" height="100%">' + xml + '</foreignObject></svg>';
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await img.decode();
  const c = document.createElement('canvas'); c.width = Math.ceil(w * scale); c.height = Math.ceil(h * scale);
  const g = c.getContext('2d'); g.fillStyle = bg; g.fillRect(0, 0, c.width, c.height); g.scale(scale, scale); g.drawImage(img, 0, 0);
  return c;
}

export async function copyCanvasImage(canvas, fileName = 'imagen') {
  try {
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return 'Imagen copiada ✔ (pegala con Ctrl+V)';
  } catch {
    const a = document.createElement('a'); a.href = canvas.toDataURL('image/png');
    a.download = fileName + '_' + new Date().toTimeString().slice(0, 5).replace(':', '') + '.png'; a.click();
    return 'No se pudo copiar; se descargó la imagen.';
  }
}

export async function copyElementImage(el, msgEl, fileName) {
  const say = t => { if (msgEl) { msgEl.textContent = t; clearTimeout(msgEl._t); msgEl._t = setTimeout(() => { msgEl.textContent = ''; }, 4000); } };
  say('Generando imagen…');
  try { say(await copyCanvasImage(await elementCanvas(el), fileName || 'grafico')); }
  catch (e) { say('No se pudo generar la imagen: ' + (e.message || e)); }
}

function addButton(el) {
  if (el.dataset.snap || el.closest(SKIP) || el.parentElement?.closest('[data-snap]')) return;
  if (el.offsetWidth < 160 || el.offsetHeight < 60) return; // bloques chicos u ocultos
  el.dataset.snap = '1';
  if (getComputedStyle(el).position === 'static') el.classList.add('snap-rel');
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'snap-btn'; b.title = 'Copiar imagen (para WhatsApp o mail)'; b.textContent = '📋 Copiar imagen';
  const m = document.createElement('span'); m.className = 'snap-msg';
  b.onclick = ev => { ev.stopPropagation(); copyElementImage(el, m, (el.closest('.view')?.id || 'grafico').replace('view-', '')); };
  el.append(b, m);
}
export function decorate(root = document) {
  root.querySelectorAll('.view.active').forEach(v => v.querySelectorAll(SNAP_SELECTOR).forEach(addButton));
}
let timer = null;
export function initSnapshots() {
  const main = document.getElementById('appMain'); if (!main) return;
  const run = () => { clearTimeout(timer); timer = setTimeout(() => decorate(main), 150); };
  new MutationObserver(muts => { if (muts.some(m => ![...m.addedNodes, ...m.removedNodes].every(n => n.nodeType === 1 && (n.classList?.contains('snap-btn') || n.classList?.contains('snap-msg'))))) run(); })
    .observe(main, { childList: true, subtree: true });
  document.addEventListener('click', e => { if (e.target.closest?.('.nav')) run(); });
  run();
}
