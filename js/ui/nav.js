import { $ } from '../core/dom.js';

export function initNav() {
  document.querySelectorAll('.nav').forEach(b => b.onclick = () => {
    document.querySelectorAll('.nav').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.view').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    $('view-' + b.dataset.view).classList.add('active');
    document.body.classList.remove('nav-peek');
  });
  // Menú lateral desplegable: oculto deja toda la pantalla para el monitor; ☰ lo muestra encima.
  const KEY = 'ui_nav_collapsed', body = document.body, pin = $('navPin');
  const apply = c => { body.classList.toggle('nav-collapsed', c); body.classList.remove('nav-peek'); if (pin) pin.textContent = c ? '📌 Dejar el menú fijo' : '⟨ Ocultar menú'; };
  let collapsed = false; try { collapsed = localStorage.getItem(KEY) === '1'; } catch { }
  apply(collapsed);
  const set = c => { collapsed = c; try { localStorage.setItem(KEY, c ? '1' : '0'); } catch { } apply(c); };
  if ($('navToggle')) $('navToggle').onclick = () => { if (!collapsed) set(true); else body.classList.toggle('nav-peek'); };
  if (pin) pin.onclick = () => set(!collapsed);
  document.addEventListener('click', e => { if (body.classList.contains('nav-peek') && !e.target.closest('.sidebar, #navToggle')) body.classList.remove('nav-peek'); });
}
