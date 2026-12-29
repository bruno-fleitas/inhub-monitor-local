# Inhub Monitor Local

Aplicación local de alto rendimiento para el monitor operativo Inhub de Soldati y Esteban Echeverría.

## Objetivo

Procesar localmente los archivos operativos del Inhub y visualizar dashboards ejecutivos sin exponer datos sensibles. La aplicación corre 100% en el navegador como SPA vanilla JS, sin bundler ni frameworks, usando Web Workers para el procesamiento pesado.

Fuentes de datos soportadas:
- TMS (Inhub c/Post CPT, Inhub s/Post, Mix volumétrico, Bigger, SuperBigger)
- Arribos (vehículos, paquetes, tipo de unidad)
- Labelless (cruce con TMS)
- MELI Air (tracking HU separado)
- Registros / Easy Docking (velocidad de descarga, SPR)
- Dotación / Jornales (antigüedad de personal)
- SubCA / CPT (participación y rankings)
- DOT - Dispatch On Time (cumplimiento de CPT)
- Vista Mail (resumen formateado para correo)
- Exportación a PowerPoint y CSV consolidado

## Arquitectura

Monolito modular hexagonal en vanilla JS (ES modules nativos del navegador). Sin dependencias de build ni npm. Todo el código es `type="module"` y se carga directamente desde `index.html`.

```
js/
├── app.js                    ← Entry point / composition root
├── config/                   ← JSON estáticos (masterS.json, masterE.json)
├── core/                     ← Capa de infraestructura compartida
│   ├── dom.js                ← $ helper (getElementById)
│   ├── formatters.js         ← nf, pf, pct, esc, huPercent2
│   ├── state.js              ← state, setFile, names, subcaFilters, dotExclusions
│   ├── time.js               ← hoursUntil, hoursToTarget, fmtDuration
│   ├── config.js             ← masters, initMasters, save, huConfig
│   └── workers.js            ← onceWorker, runT/A/R/L, jw, loadJ, calcJ, progress, status
├── domain/                   ← Capa de dominio (lógica de negocio pura)
│   ├── tms.js                ← classify, num, HU tracking, DOT compliance
│   ├── arrivals.js           ← universe, cut, cuts, buildArrivalCurve, cutoffShare
│   ├── jornales.js           ← classifyTenure, daysBetween
│   └── storage.js            ← cacheSet, cacheGet (IndexedDB)
├── views/                    ← Capa de adaptadores de UI (un módulo por dashboard)
│   ├── summary.js            ← summary()
│   ├── operation.js          ← operation(), speedPanel(), huInhubMini()
│   ├── huControl.js          ← huControl(), huDashboard(), DOT monitor
│   ├── curves.js             ← curves(), flowCurve(), matrices, vehicleDistribution
│   ├── mix.js                ← mix(), pieCard(), packagePie(), vehiclePie()
│   ├── subca.js              ← subca(), filtros, rankings, tablas
│   ├── jornales.js           ← jornales(), runJ(), modal de detalle
│   ├── mail.js               ← mail(), mailHTML(), copy handlers
│   ├── report.js             ← reportPreview(), exportPpt(), exportCsv()
│   ├── docks.js              ← dockDashboard()
│   ├── planVsReal.js         ← planVsReal()
│   ├── huGoal.js             ← huGoalView(), huHourlyGoalPlan()
│   └── config.js             ← masterUI() (editor de SubCA)
└── ui/                       ← Infraestructura de UI
    ├── nav.js                ← initNav()
    ├── fileBindings.js       ← initFileBindings()
    └── injectUI.js            ← injectUI()
```

### Reglas de la arquitectura

1. **`core/`** no depende de `views/` ni `domain/`. Es la base.
2. **`domain/`** contiene lógica pura sin tocar el DOM. Depende solo de `core/`.
3. **`views/`** renderiza HTML desde datos del estado y lógica de dominio. Depende de `core/` y `domain/`.
4. **`ui/`** maneja infraestructura de interfaz (navegación, bindings, inyección de DOM).
5. **`app.js`** es el composition root: importa todo, inyecta dependencias circulares via callbacks (`setRenderAll`, `setRunT`), y maneja el botón de procesar.
6. **Workers** (`workers/`) no se modificaron. Se consumen desde `core/workers.js`.

### Dependencias circulares

`renderAll()` se define en `app.js` pero varias vistas necesitan llamarlo (HU control, jornales, etc.). Para evitar imports circulares, se usa inyección de callbacks:

```js
// app.js
import { setRenderAll as setHuRenderAll, setRunT } from './views/huControl.js';
setHuRenderAll(renderAll);  // inyecta la referencia
setRunT(runT);              // inyecta el worker runner
```

### Documentación

Cada módulo tiene:
- Un bloque JSDoc en el header explicando su responsabilidad en la arquitectura
- `@param` y `@returns` en cada función exportada

## Rendimiento

- Web Workers para TMS (streaming por chunks de 4MB), Jornales (worker persistente), Arribos, Registros y Labelless.
- Worker de Jornales es persistente: se carga una vez y se reutiliza para múltiples análisis sin reindexar.
- Índices en memoria para evitar recalcular todo ante cada filtro.
- Cache local (IndexedDB) para datos ya procesados.
- Progreso visible durante cargas pesadas.

## Seguridad de datos

**No subir a este repositorio archivos reales de operación ni datos personales.**

El `.gitignore` bloquea por defecto CSV y archivos Excel. Los datos se procesan localmente en la computadora del usuario.

## Inicio rápido en Windows

1. Descargar el repositorio como ZIP y descomprimirlo.
2. Hacer doble clic en `ABRIR_MONITOR.bat`.
3. El navegador se abre automáticamente en una dirección local (`127.0.0.1`).
4. Mantener abierta la ventana negra mientras se usa el monitor.
5. Para cerrar el monitor, cerrar esa ventana.

No requiere Python. Usa PowerShell, incluido normalmente en Windows.

## Regla de migración

Cada cálculo migrado debe compararse contra el monitor actual antes de considerarse terminado.


## App de escritorio (Monitor Inhub.exe) y Monitor en vivo

La carpeta `desktop/` empaqueta este mismo monitor como app de Windows (Electron), sin instalación:

- `desktop/main.js`: sirve el monitor desde `127.0.0.1` (puertos 17845–17855) y agrega las consultas en vivo.
- `desktop/preload.js`: expone `window.liveApi` a la página (solo consultas; sin acceso a archivos).
- `desktop/build-portable.py`: arma el `.zip` portable a partir de un motor Electron x64 descomprimido.
- `js/views/live.js`: pestaña **Soldati · Monitor en vivo** (solo visible dentro de la app de escritorio).

Fuentes en vivo (con la sesión de cada usuario; no se guardan contraseñas):

| Dato | Fuente | Regla |
|---|---|---|
| Bipeados | FOS `report/v2/facility/ARXCF1` | Σ `summary.totalInhub` de los días de CPT siguientes (salteando domingo) hasta uno vacío |
| Armado de HU por CPT/zona | FOS `cpts[].details[]` | % avance = `totalClosed / totalInhub`; OOT = `outOnTime / totalInhub` |
| Shipments pendientes de armado | FOS `packages/readyForAssembly` | por CPT + zona, paginado |
| Descargas por hora / vehículos | EasyDocking `locations/excel/<hoy>/<hoy>/xls` | mismo worker que *Registros descarga* (descarga + add, con CANT PAQUETES) |
| Día operativo | hora de inicio del inhub (default 09:00) | entre 00:00 y la hora de inicio se sigue consultando el día anterior (FOS y EasyDocking) |
| Ajuste post CPT / post 00 hs | manual / `workers/exclusion.worker.js` (modo por defecto: excluye días anteriores/earlies, antes de la hora de inicio y después de las 00:00; o el CSV de TMS de Soldati elegido en Resumen ejecutivo, que se usa solo si ese día no hay otro archivo) | bipeados − (cantidad manual + shipments del CSV/Excel del TMS ingresados antes de la hora de inicio o después de las 00:00 del día operativo, o todos los de una lista); también se descuentan por zona y estado del Control HU |
| Control HU con exclusiones | mismo archivo | el armado de HU cuenta desde «Armado de HU desde» (00:00): lo ingresado entre esa hora y el inicio del inhub se resta del bipeado pero no del Control HU; earlies y post 00 se restan de los dos |
| Velocidad real | lecturas de bipeados guardadas | (último − hace ~1 h) / horas; requiere ≥ 15 min de lecturas |
| Descarga necesaria por hora | proyectado − bipeados | ÷ horas hasta la hora de **Fin del inhub** de la pestaña en vivo (si no se cambió, la de Operación; 22:00 por defecto) |
| Proyectado | Google Sheets «Volumen de colecta estimado OCASA», hoja **Volúmenes** | última fecha operativa; si se repite, el último renglón (la corrección). Ciudad → Soldati, Echeverría → Echeverría. Completa *Proyectado 09:00* del Resumen y el de la pestaña en vivo; lo escrito a mano se respeta |
| Plan vs Real · Vehículos | misma planilla, hojas **curba de arribos** / **curba de arribos Echeverria** | plan por hora (Camioneta, Chasis, Semi) de la fecha elegida; automática = fecha de análisis si está en la planilla, si no la última. Si se edita o pega un plan pasa a manual |
| Auditoría PLO | Google Sheets de auditorías, hoja **Acumulado** | Site = CIU y auditor (columna «-») sin «eev»/«echeverria». Q HU = HU distintas; Q shipments bipeado = renglones con *Shipment Bipeado*; faltante/sobrante/cruzado/sin manifestar por *Estado*; % desvío = (falt + sobr + cruz + sin manif) ÷ shipments auditados (todos los renglones); % auditado = bipeados ÷ inhub FOS neto del día (guardado por la app); usuarios desde *Usuarios armado*, cada renglón una vez (varios usuarios = grupo «a + b»), así el total coincide con el resumen |

| HUs en vivo · MLF | TMS `fos-assembly-reports/api/bff/containers-view/search` (HUs created/finished) y `v2/hu-detail/{HU}` (ocupación) | abiertas cada minuto, cerradas cada 5 min (solo las del día operativo); MLF de abiertas cada ~2,5 min y de cerradas una vez. Semáforo: rojo < 40 %, naranja 40–69, amarillo 70–99, verde ≥ 100. «Revisar» = bajo 100 % con < 30 piezas |
| Días del FOS | reportes `report/v2` del día operativo y siguientes | por defecto suma los días siguientes con piezas (sábado y domingo vacíos no cortan: un viernes llega al lunes); se pueden marcar a mano por día operativo, incluido el reporte del mismo día; las lecturas de velocidad guardan cada día por separado |
| SPR en vivo | EasyDocking en vivo (mismo cálculo que «SPR por hora y tipo de vehículo») | tabla por hora y tipo (piezas ÷ vehículos de cada hora; TOTAL = rango) desde la hora de inicio hasta la hora en curso |
| Echeverría · Monitor en vivo | FOS ARXBA3, EasyDocking meliecheverria, TMS (sesión propia en ARXBA3), Google | mismas reglas que Soldati; auditorías = Site EEV o auditor «eev»/«echeverr» |
| Earlies pendientes (FOS) | FOS /api/monitor/packages/readyForAssembly por zona y CPT | sin HU con lastEventDate anterior al inicio del día operativo; se restan del bipeado y por zona del Control HU; sin duplicar con el archivo de exclusión |
| Meli Air en vivo (pestaña privada, Ctrl+Shift+M) | FOS y TMS en vivo + CSV del TMS | zonas _A/_B; hora a hora por diferencia de lecturas del FOS; el CSV completa las horas sin lecturas; ocioso = minutos seguidos sin bipeo con pendiente |
| Cortes horarios en vivo | EasyDocking en vivo | pre 14/16/18/20 = desde la hora de inicio hasta esa hora (acumulado), post 20 = 20:00 a 23:59; paquetes ÷ proyectado, vehículos ÷ total del día |
| Bitácora FOS vs TMS | TMS cargado en la bitácora (procesa solo Soldati) + lectura FOS en vivo de ese momento | fila por carga: hora de la PC, último bipeo del TMS, TMS «Inhub c/Post CPT», FOS bruto (días marcados, sin exclusiones, con MELI Air) y FOS ajustado (bipeado del panel); diferencia = FOS − TMS |
| Cuadro Plan vs Real · Vehículos | plan de la pestaña (planilla o manual) · real de Arribos/Registros o, si no hay, EasyDocking en vivo (Soldati, app de escritorio) | totales 09 a 23 h por tipo; diferencia = real − plan; % = tipo ÷ total real |
| Users activos (Control HU y conectados) | CSV TMS (columna «Users activos», la que va en la imagen); al lado, columna «En vivo (TMS)» solo en pantalla. Conectados: CSV, y si no hay CSV el TMS en vivo | usuarios con el último movimiento de alguna HU en los últimos *activeMinutes* (10) minutos; CPT por la zona del reporte FOS |
| Medidas y peso | Back office de envíos `sauron/shipments/shipment/{id}` | a pedido (botón «Medidas (back office)» o en la lista de shipments pendientes); de a 4, guardadas en la PC |

Google Sheets se lee en solo lectura con la sesión de Google de cada usuario (botón **Conectar Google**), con la consulta `gviz` en CSV; la auditoría ya viene agrupada por Google (no se bajan los ~120.000 renglones). Lo último leído queda guardado en la PC y se relee cada 10 minutos.

Otras funciones de la app y de la web: botón **📋 Copiar imagen** en los gráficos y tablas de todas las pestañas (`js/ui/snapshot.js`, copia el bloque tal cual se ve) y menú lateral desplegable (☰), que recuerda si quedó oculto.

Las demás pestañas no cambian: siguen funcionando con los CSV cargados a mano. En la versión web la pestaña en vivo no aparece.

## Versión web (HTML de GitHub Pages) · formato OCASA con copiar imagen

En el HTML (sin datos en vivo, todo desde los CSV que se suben):
- **Control HU · Soldati / Echeverría**: resumen con % grande, MELI Air y tabla por CPT con el formato OCASA del monitor de escritorio; «Verde desde», «% grande verde desde» (99,5 por defecto) y «📋 Copiar imagen». Los usuarios activos salen del CSV cargado.
- **Resumen Inhub · Descarga**: cuadro «Últ. Actualización · OCASA» con «📋 Copiar imagen» y «Copiar texto».
- El dibujo de las imágenes es uno solo (`js/ui/huCanvas.js`) y lo usan la web y la app de escritorio.
- Las pestañas en vivo quedan ocultas en la web: solo aparecen dentro de la app de escritorio.
