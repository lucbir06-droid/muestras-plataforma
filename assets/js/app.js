import { Store, toYMD } from "./store.js?v=70";
import { PLANES, EXTRAS, fmtMXN, encontrarDuracion } from "./planes.js?v=70";
import { sb, enlaceCorreo, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./supabase-client.js?v=70";

/* =========================================================
   Millán Academy — app (panel interno)
   Router por hash + render manual. Sin build, sin framework:
   así se puede editar directo en GitHub sin instalar nada.

   Tres roles, cada uno ve solo lo suyo (los permisos reales viven
   en supabase/schema.sql; acá además se esconde lo que no aplica):
     dueño  → todo
     profe  → sus alumnos, agenda, asistencia, check-in/out, reportes
     alumno → lo suyo (o de sus hijos): evidencias, agenda, reportes,
              suscripción, clases de prueba

   Los "?v=70" en los imports de arriba son para que el navegador de
   quien visita el sitio baje siempre la versión nueva de estos
   archivos, no una guardada de antes. Cuando edites CUALQUIER .js
   (este archivo, store.js, planes.js o
   supabase-client.js), subí ese número acá y en cada lugar donde
   aparezca "?v=70" en el proyecto (app/index.html, store.js e
   index.html también lo usan).
   ========================================================= */

const view = document.getElementById("view");
const pageTitle = document.getElementById("pageTitle");
const sidenav = document.getElementById("sidenav");

/* ---------------- roles ---------------- */
let session = null;
let perfil = null;
let perfilError = false;
// true mientras se está mandando el formulario de login/registro. Evita que
// route() (disparado por onAuthStateChange justo al loguearte) confunda un
// login recién exitoso con "ya había sesión, quiere cambiar de cuenta" y te
// vuelva a cerrar la sesión que acabás de abrir.
let autenticando = false;
// abrió el enlace del correo para cambiar su contraseña: hasta que la guarde
// (o cancele) solo se muestra ese formulario
let recuperando = enlaceCorreo === "recuperar";

const rol = () => perfil?.rol || "alumno";
const esDueno = () => rol() === "dueño";
const esStaff = () => rol() === "dueño" || rol() === "profe";
const esAlumno = () => rol() === "alumno";

const TODOS = ["dueño", "profe", "alumno"];
const STAFF = ["dueño", "profe"];

const NAV = [
  { path: "/", label: "Panel", icon: "i-dashboard", roles: TODOS },
  { path: "/checkin", label: "Check-in", icon: "i-camera", roles: STAFF, countKey: "checkinsError" },
  { path: "/checkout", label: "Check-out", icon: "i-exit", roles: STAFF },
  { path: "/asistencia", label: "Asistencia", icon: "i-list", roles: STAFF },
  { path: "/evidencias", label: "Hábitos", icon: "i-task", roles: TODOS },
  { path: "/alumnos", label: "Alumnos", icon: "i-users", roles: STAFF },
  { path: "/agenda", label: "Agenda", icon: "i-calendar", roles: TODOS },
  // solo los dueños confirman clases de prueba: a los profes no les sirve
  { path: "/clases-prueba", label: "Clases de prueba", icon: "i-play", roles: ["dueño", "alumno"], countKey: "solicitudesPendientes" },
  { path: "/inscribirse", label: "Inscripciones", labelAlumno: "Inscribirme", icon: "i-check", roles: ["dueño", "alumno"], countKey: "inscripcionesPendientes" },
  { path: "/coach-ia", label: "Coach IA", icon: "i-play", roles: TODOS },
  { path: "/profes", label: "Objetivos de profes", icon: "i-target", roles: TODOS },
  { path: "/reportes", label: "Reportes", icon: "i-chart", roles: TODOS },
  { path: "/pagos", label: "Pagos", labelAlumno: "Mi suscripción", corto: "Pagos", icon: "i-card", roles: ["dueño", "alumno"], countKey: "pagosPendientes" },
  { path: "/duenos", label: "Dueños", icon: "i-shield", roles: ["dueño"], countKey: "profesPendientes" },
  { path: "/chat", label: "Chat", icon: "i-chat", roles: TODOS },
  { path: "/cuenta", label: "Mi cuenta", icon: "i-shield", roles: TODOS },
];

// En el teléfono el menú es una barra de pestañas abajo: las 4 secciones
// que más usa cada tipo de cuenta + "Más" (el resto, en una hoja).
const TABS_POR_ROL = {
  "alumno": ["/", "/agenda", "/chat", "/pagos"],
  "profe": ["/", "/checkin", "/asistencia", "/chat"],
  "dueño": ["/", "/alumnos", "/pagos", "/chat"],
};

// La clase de prueba se usa una sola vez: ya confirmada, no hay más que
// hacer en esa sección y lo que sigue es inscribirse a un plan.
function clasePruebaUsada() {
  return esAlumno() && Store.solicitudes().some((s) => s.userId === perfil?.id && s.estado === "confirmada");
}
function navVisible(item) {
  if (!item.roles.includes(rol())) return false;
  if (item.path === "/clases-prueba" && clasePruebaUsada()) return false;
  // En la app de iPhone, Hábitos Premium no se ofrece ni se menciona: la
  // sección solo existe para quien ya lo tiene activo (ver EN_APP_IPHONE).
  if (item.path === "/evidencias" && EN_APP_IPHONE && esAlumno() && !Store.alumnos().some((a) => a.habitosPremium)) return false;
  if (item.path === "/coach-ia" && !coachIaEnMenu()) return false;
  return true;
}

// Los alumnos "de" quien está viendo: el dueño y el profe ven a TODOS los
// alumnos activos (antes el profe solo veía a los suyos — Millán pidió que
// cualquier profe pueda ver a cualquier alumno, por ejemplo en Reportes);
// el papá/alumno, a los ligados a su cuenta. Lo único que sigue siendo
// solo del dueño son los datos de pago, gateados aparte con esDueno() en
// cada pantalla — esta función no cambia eso.
function misAlumnos() {
  if (esAlumno()) return Store.alumnos();
  return Store.alumnosActivos();
}

function itemDeRuta(path) {
  return NAV.find((n) => n.path === path || (n.path === "/inscribirse" && path.startsWith("/inscribirse")));
}
function rutaPermitida(path) {
  if (path.startsWith("/alumnos/")) return true; // detalle: lo que se ve lo decide el permiso de la base
  const item = itemDeRuta(path);
  return !item || item.roles.includes(rol());
}

const TIPOS_SESION = ["Reporte de sesión", "Entrenamiento individual", "Análisis de video", "Preparación física", "Clase de prueba", "Diagnóstico"];
const TIPOS_SLOT = [
  { tipo: "Diagnóstico", duracion: 20 },
  { tipo: "Clase de prueba", duracion: 45 },
  { tipo: "Entrenamiento individual", duracion: 60 },
];
const SEDES_AGENDA = [...Store.SEDES, "Online"];
const METODOS_PAGO = ["Mercado Pago", "Stripe", "PayPal", "Wise", "Efectivo", "Transferencia"];
const TIPOS_EVIDENCIA = ["Entrenamiento", "Recuperación", "Nutrición"];

/* ---------------- helpers ---------------- */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// "2026-09-20" (solo día) se lee como día LOCAL; new Date("2026-09-20") lo leería en UTC y lo correría un día atrás
function parseFecha(v) {
  if (v instanceof Date) return v;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date(v);
}
function fmtDate(v) {
  return parseFecha(v).toLocaleDateString("es-MX", { weekday: "short", day: "2-digit", month: "short" });
}
function fmtDateLong(v) {
  return parseFecha(v).toLocaleDateString("es-MX", { day: "2-digit", month: "long", year: "numeric" });
}
function fmtMoney(amount, currency) {
  return new Intl.NumberFormat("es-MX", { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
}
function daysAgo(v) {
  return Math.max(0, Math.round((Date.now() - parseFecha(v).getTime()) / 86400000));
}
function icon(name) {
  return `<svg viewBox="0 0 24 24"><use href="#${name}"/></svg>`;
}
function badge(text, kind) {
  return `<span class="badge badge-${kind}">${esc(text)}</span>`;
}
function estadoBadge(estado) {
  const map = {
    pendiente: ["Pendiente", "warn"],
    confirmada: ["Confirmada", "ok"],
    rechazada: ["Rechazada", "crit"],
    disponible: ["Disponible", "muted"],
    pagado: ["Pagado", "ok"],
  };
  const [label, kind] = map[estado] || [estado, "muted"];
  return badge(label, kind);
}
function toast(msg) {
  let el = document.getElementById("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2600);
}
function errMsg(err) {
  const m = String(err?.message || err || "");
  if (/row-level security|permission|policy/i.test(m)) return "Tu cuenta no tiene permiso para hacer esto.";
  if (/C[oó]digo no v[aá]lido/i.test(m)) return "Ese código no es válido. Revísalo con la academia.";
  window.maAnotar?.("no se pudo guardar", m); // el motivo real queda en la página de diagnóstico
  if (/column|schema cache|does not exist|could not find/i.test(m)) return "Falta actualizar la base de datos de la academia. Avísale a quien administra la app.";
  if (/load failed|failed to fetch|networkerror|network request failed/i.test(m)) return "No hay conexión. Revisa tu señal e intenta de nuevo.";
  return "No se pudo completar. Intenta de nuevo.";
}
function alumnoOptions(selectedId) {
  return Store.alumnosActivos()
    .map((a) => `<option value="${a.id}" ${a.id === selectedId ? "selected" : ""}>${esc(a.nombre)} · ${esc(a.categoria || "")}</option>`)
    .join("");
}
// divisiones válidas para un alumno según TODAS sus sedes (la misma
// división tiene que existir en cada una — ej. Polanco no tiene 3ra/4ta)
function categoriasParaSedes(sedes) {
  if (!sedes?.length) return Store.CATEGORIAS;
  return sedes.map((s) => Store.SEDE_CATEGORIAS[s] || []).reduce((acc, cats) => acc.filter((c) => cats.includes(c)));
}
function avgAvance(alumno) {
  if (!alumno.objetivos?.length) return 0;
  return Math.round(alumno.objetivos.reduce((s, o) => s + o.avance, 0) / alumno.objetivos.length);
}
function barra(label, valor) {
  return `<div class="goal" style="margin:0;"><div class="rowline"><span>${esc(label)}</span><em>${valor}%</em></div><div class="track"><div class="fill" style="width:${valor}%"></div></div></div>`;
}

/* estado de la suscripción de un alumno según sus pagos */
function sumarPeriodo(fecha, periodicidad) {
  const d = new Date(parseFecha(fecha)); // parseFecha: "2026-10-10" es el 10 local, no el 9 por la zona horaria
  d.setMonth(d.getMonth() + (periodicidad === "anual" ? 12 : periodicidad === "6meses" ? 6 : 1));
  return d;
}
// el día (sin hora), en hora local
function diaLocal(v) {
  const d = new Date(parseFecha(v));
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// La FECHA LÍMITE DE PAGO de un alumno: el día en que se le vence lo que
// todavía no tiene pagado. Ese día aún está a tiempo; al día siguiente
// aparece como vencido. La app nunca da un mes por pagado solo porque pasó
// el tiempo: la fecha avanza únicamente cuando se registra un pago.
//
//  - Cada alumno tiene su fecha límite (fechaPagoInicial) y cada cuánto se
//    repite (periodicidadPago): el 10 de octubre, 10 de noviembre…
//  - Sin pagos registrados: debe la fecha límite más reciente que ya llegó
//    (o la primera, si todavía no llega).
//  - Cada pago registrado cubre la fecha límite que estaba pendiente y la
//    recorre un periodo, pague antes o después: límite el 10, paga el 3 o
//    el 25 → su siguiente límite es el 10 del mes que sigue.
//  - El primer pago que se registra cuenta para la fecha límite que le
//    queda más cerca; de ahí en adelante cada pago recorre la siguiente.
//  - Si el dueño fija la fecha a mano, esa manda: los pagos cargados antes
//    de ese momento ya no cuentan.
//  - Sin fecha límite fijada: se cuenta un periodo desde el último pago.
// null si no hay ni pagos ni fecha límite.
function fechaVencimiento(alumnoId) {
  const a = Store.alumno(alumnoId);
  const fijadaEn = a?.fechaPagoFijadaEn ? new Date(a.fechaPagoFijadaEn) : null;
  const pagos = Store.pagos()
    .filter((p) => p.alumnoId === alumnoId && p.estado === "pagado" && p.periodicidad && (!fijadaEn || new Date(p.registradoEn) > fijadaEn))
    .sort((x, y) => new Date(x.fecha) - new Date(y.fecha)); // del más viejo al más nuevo
  const ancla = a?.fechaPagoInicial ? diaLocal(a.fechaPagoInicial) : null;
  const cadaCuanto = a?.periodicidadPago || "mensual";
  if (!ancla) {
    const ultimo = pagos[pagos.length - 1];
    return ultimo ? diaLocal(sumarPeriodo(ultimo.fecha, ultimo.periodicidad)) : null;
  }

  // la fecha límite más reciente (ancla, ancla + 1 periodo, …) que no pasa de `tope`
  const limiteHasta = (tope) => {
    if (ancla > tope) return null;
    let d = ancla;
    for (let i = 0; i < 600; i++) {
      const sig = diaLocal(sumarPeriodo(d, cadaCuanto));
      if (sig > tope) break;
      d = sig;
    }
    return d;
  };
  const masDias = (d, n) => { const r = new Date(d); r.setDate(r.getDate() + n); return r; };
  const unPeriodoAntes = (d) => { const r = new Date(d); r.setMonth(r.getMonth() - (cadaCuanto === "anual" ? 12 : cadaCuanto === "6meses" ? 6 : 1)); return r; };

  let limite = null; // la fecha límite pendiente después de aplicar cada pago
  for (const p of pagos) {
    const dia = diaLocal(p.fecha);
    // dejó de pagar más de un periodo completo: se retoma desde donde va el calendario
    const retoma = limite && dia > masDias(sumarPeriodo(limite, cadaCuanto), 15);
    if (limite && !retoma) { limite = diaLocal(sumarPeriodo(limite, p.periodicidad)); continue; }
    // primer pago (o el primero al regresar): cuenta para la fecha límite que
    // le queda MÁS CERCA, antes o después. Límite el 10: quien paga el 3 o
    // el 20 de octubre está pagando lo del 10 de octubre.
    const antes = limiteHasta(dia) || unPeriodoAntes(ancla);
    const despues = diaLocal(sumarPeriodo(antes, cadaCuanto));
    const cubre = dia - antes <= despues - dia ? antes : despues;
    if (cubre < ancla) continue; // un pago de antes de que empezara su calendario
    limite = diaLocal(sumarPeriodo(cubre, p.periodicidad));
  }
  return limite || limiteHasta(diaLocal(new Date())) || ancla;
}

function estadoSuscripcion(alumnoId) {
  const pendiente = Store.pagos().find((p) => p.alumnoId === alumnoId && p.estado === "pendiente");
  const vence = fechaVencimiento(alumnoId);
  if (vence) {
    const hoy = diaLocal(new Date());
    if (vence > hoy) return { texto: "Activa", kind: "ok", detalle: `Fecha límite de pago: ${fmtDateLong(vence)}`, vence };
    if (vence.getTime() === hoy.getTime()) return { texto: "Vence hoy", kind: "warn", detalle: "Hoy es tu fecha límite de pago.", vence };
    return { texto: "Vencida", kind: "crit", detalle: `Venció el ${fmtDateLong(vence)}`, vence };
  }
  if (pendiente) return { texto: "Pago pendiente", kind: "warn", detalle: `${pendiente.concepto} · ${fmtMoney(pendiente.monto, pendiente.moneda)}`, vence: null };
  return { texto: "Sin suscripción", kind: "muted", detalle: "Todavía no hay pagos registrados.", vence: null };
}

/* ---------------- router ---------------- */
function currentPath() {
  return location.hash.slice(1).split("?")[0] || "/";
}
function currentFullPath() {
  return location.hash.slice(1) || "/";
}

let ultimaRuta = null;
let paseTrasEntrar = null;
let avisoEnlace = false;
let sesionLista = false; // hasta que init() lee la sesión guardada no se sabe si hay que mostrar la entrada
function render() {
  const path = currentPath();
  renderNav(path);

  let title = "Panel";
  let html = "";

  if (!rutaPermitida(path)) {
    title = "Acceso restringido";
    html = `<div class="empty">Esta sección no está disponible para tu cuenta. <a href="#/" style="color:var(--accent-2)">Volver al panel</a>.</div>`;
  } else if (path === "/") {
    title = "Panel";
    html = esAlumno() ? PanelAlumno() : Dashboard();
  } else if (path === "/checkin") {
    title = "Check-in";
    html = Checkin();
  } else if (path === "/checkout") {
    title = "Check-out";
    html = Checkout();
  } else if (path === "/asistencia") {
    title = "Asistencia";
    html = Asistencia();
  } else if (path === "/evidencias") {
    title = "Hábitos";
    html = Evidencias();
  } else if (path === "/alumnos") {
    title = "Alumnos";
    html = AlumnosList();
  } else if (path.startsWith("/alumnos/")) {
    const id = path.split("/")[2];
    const a = Store.alumno(id);
    title = a ? a.nombre : "Alumno";
    html = AlumnoDetail(id);
  } else if (path.startsWith("/credencial/")) {
    title = "Credencial";
    html = Credencial(path.split("/")[2]);
  } else if (path.startsWith("/pase/")) {
    title = "Revisar pase";
    html = PaseEscaneado(path.split("/")[2]);
  } else if (path === "/agenda") {
    title = "Agenda";
    html = Agenda();
  } else if (path === "/clases-prueba") {
    title = "Clases de prueba";
    html = ClasesPrueba();
  } else if (path === "/inscribirse") {
    title = esAlumno() ? "Inscribirme" : "Inscripciones";
    html = Inscribirse(currentFullPath());
  } else if (path === "/coach-ia") {
    title = "Coach IA";
    html = CoachIA();
  } else if (path === "/profes") {
    title = "Objetivos de profes";
    html = Profes();
  } else if (path === "/reportes") {
    title = "Reportes";
    html = Reportes();
  } else if (path === "/pagos") {
    title = esAlumno() ? "Mi suscripción" : "Pagos";
    html = esAlumno() ? MiSuscripcion() : Pagos();
  } else if (path === "/duenos") {
    title = "Panel de dueños";
    html = Duenos();
  } else if (path === "/chat") {
    title = "Chat";
    html = Chat(currentFullPath());
  } else if (path === "/cuenta") {
    title = "Mi cuenta";
    html = MiCuenta();
  } else {
    title = "No encontrado";
    html = `<div class="empty">No encontramos esa página. <a href="#/" style="color:var(--accent-2)">Volver al panel</a>.</div>`;
  }

  if (Store.hayDatosSinCargar()) {
    html = `<div class="mp-note aviso-red">
        <div><b>Faltó cargar parte de la información.</b> Suele ser la señal: por eso puede que veas listas vacías.</div>
        <button type="button" class="btn btn-primary btn-sm" data-action="recargar-datos">Reintentar</button>
      </div>` + html;
  }
  pageTitle.textContent = title;
  view.innerHTML = html;
  const topAvatar = document.getElementById("topAvatar");
  if (topAvatar) { topAvatar.innerHTML = avatarPerfil(perfil); topAvatar.hidden = false; }
  // la entrada animada y el volver arriba solo al cambiar de sección: el
  // chat se redibuja cada pocos segundos y no debe parpadear ni saltar
  if (path !== ultimaRuta) {
    ultimaRuta = path;
    if (path.startsWith("/alumnos/") && esDueno()) cargarContacto(path.split("/")[2]);
    if (path.startsWith("/credencial/")) cargarCredencial(path.split("/")[2]);
    if (path.startsWith("/pase/") && esStaff()) cargarPase(path.split("/")[2]);
    window.scrollTo(0, 0);
    view.classList.remove("entra");
    void view.offsetWidth; // reinicia la animación
    view.classList.add("entra");
  }

  if (path === "/pagos" && currentFullPath().includes("alumno=")) {
    document.getElementById("registrarPago")?.scrollIntoView({ block: "start" });
  }
  if (path === "/chat") {
    iniciarPollChat();
    const box = document.getElementById("chatMessages");
    if (box) box.scrollTop = box.scrollHeight;
  } else {
    detenerPollChat();
  }
}

// mientras estás en /chat, revisa cada pocos segundos si hay mensajes nuevos
// (sin esto, el chat solo se actualizaría al mandar vos un mensaje)
let chatPollId = null;
function iniciarPollChat() {
  if (chatPollId) return;
  chatPollId = setInterval(async () => {
    if (currentPath() !== "/chat" || !session) return detenerPollChat();
    await Store.recargar("mensajes");
    // si justo estás escribiendo un mensaje, no reconstruyas la pantalla:
    // antes esto borraba lo que llevabas tecleado a mitad de escribir
    // (el redibujado reemplaza el <form> entero por uno vacío de nuevo)
    const escribiendo = document.activeElement?.closest?.(".chat-form");
    if (currentPath() === "/chat" && !escribiendo) render();
  }, 6000);
}
function detenerPollChat() {
  if (chatPollId) { clearInterval(chatPollId); chatPollId = null; }
}

function renderNav(path) {
  const counts = {
    solicitudesPendientes: esDueno() ? Store.solicitudes().filter((s) => s.estado === "pendiente").length : 0,
    pagosPendientes: esDueno() ? Store.pagos().filter((p) => p.estado === "pendiente").length : 0,
    checkinsError: Store.checkins().filter((c) => c.estado === "error").length,
    inscripcionesPendientes: esDueno() ? Store.inscripciones().filter((i) => i.estado === "pendiente de pago").length : 0,
    profesPendientes: esDueno() ? Store.profesPendientes().length : 0,
  };
  sidenav.innerHTML = NAV
    .filter(navVisible)
    .map((item) => {
      const on = path === item.path || path.startsWith(item.path + "/") || (item.path === "/inscribirse" && path.startsWith("/inscribirse"));
      const count = item.countKey ? counts[item.countKey] : 0;
      const label = esAlumno() && item.labelAlumno ? item.labelAlumno : item.label;
      return `<a href="#${item.path}" class="${on ? "on" : ""}"${on ? ' aria-current="page"' : ""}>${icon(item.icon)}<span>${label}</span>${count ? `<span class="badge-count">${count}</span>` : ""}</a>`;
    }).join("");

  // teléfono: barra de pestañas + hoja "Más"
  const activa = (item) => path === item.path || path.startsWith(item.path + "/") || (item.path === "/inscribirse" && path.startsWith("/inscribirse"));
  const etiqueta = (item, corta) => (corta && item.corto) || (esAlumno() && item.labelAlumno) || item.label;
  const mias = NAV.filter(navVisible);
  const principales = (TABS_POR_ROL[rol()] || TABS_POR_ROL.alumno).map((p) => mias.find((i) => i.path === p)).filter(Boolean);
  const resto = mias.filter((i) => !principales.includes(i));
  const enResto = resto.some(activa);
  const pendientesResto = resto.reduce((s, i) => s + (i.countKey ? counts[i.countKey] : 0), 0);
  tabbar.innerHTML = principales.map((item) => {
    const count = item.countKey ? counts[item.countKey] : 0;
    return `<a href="#${item.path}" class="${activa(item) ? "on" : ""}">${icon(item.icon)}<span>${etiqueta(item, true)}</span>${count ? `<i class="punto">${count}</i>` : ""}</a>`;
  }).join("") + `<button type="button" id="tabMas" class="${enResto ? "on" : ""}" aria-haspopup="dialog">${icon("i-more")}<span>Más</span>${pendientesResto ? `<i class="punto">${pendientesResto}</i>` : ""}</button>`;
  navSheetItems.innerHTML = resto.map((item) => {
    const count = item.countKey ? counts[item.countKey] : 0;
    return `<a href="#${item.path}" class="${activa(item) ? "on" : ""}">${icon(item.icon)}<span>${etiqueta(item, false)}</span>${count ? `<i class="punto">${count}</i>` : ""}</a>`;
  }).join("");
}

const tabbar = document.getElementById("tabbar");
const navSheet = document.getElementById("navSheet");
const navSheetItems = document.getElementById("navSheetItems");
function abrirSheet(abierta) {
  navSheet.hidden = !abierta;
  document.body.classList.toggle("sheet-abierta", abierta);
}
tabbar.addEventListener("click", (e) => {
  if (e.target.closest("#tabMas")) abrirSheet(navSheet.hidden);
});
navSheet.addEventListener("click", (e) => {
  if (e.target.closest("[data-cerrar-sheet]") || e.target.closest("a")) abrirSheet(false);
});
document.getElementById("logoutBtnSheet").addEventListener("click", () => { abrirSheet(false); cerrarSesion(); });
// sin sesión (login/registro) no hay menú
function ocultarNav() {
  const topAvatar = document.getElementById("topAvatar");
  if (topAvatar) topAvatar.hidden = true;
  tabbar.innerHTML = "";
  abrirSheet(false);
}

/* ---------------- login / registro / sesión ---------------- */

// trae el perfil (y sobre todo el rol) de quien está logueado
let perfilPedidoId = 0; // evita que una respuesta vieja (de otra cuenta) pise a la más nueva
async function cargarPerfil() {
  if (!session) { perfil = null; return; }
  if (perfil && perfil.id === session.user.id) return;
  const usuario = session.user.id;
  const miPedido = ++perfilPedidoId;
  const { data, error } = await sb.from("perfiles").select("*").eq("id", usuario).maybeSingle();
  if (miPedido !== perfilPedidoId) return; // llegó tarde: ya hay una cuenta más nueva cargando/cargada
  perfilError = !!error || !data;
  perfil = data
    ? {
      id: data.id, nombre: data.nombre, rol: data.rol, rolSolicitado: data.rol_solicitado, bio: data.bio || "",
      fotoUrl: data.foto_path ? sb.storage.from("avatares").getPublicUrl(data.foto_path).data.publicUrl : null,
    }
    : { id: usuario, nombre: session.user.email, rol: "alumno", rolSolicitado: null, bio: "", fotoUrl: null };
}

function AuthShell(mode, inner) {
  // el logo se toma del que ya está en el menú: así la ruta sirve igual en
  // la web ("../assets") y dentro de la app ("./assets")
  const logo = document.querySelector(".side-brand img")?.src || "";
  const img = logo.replace(/logo-128\.png.*$/, "");
  return `<div class="auth">
    <div class="auth-escena" aria-hidden="true">
      <div class="auth-arco"></div>
      <img src="${img}portero-m.webp" width="640" height="821" alt="" />
    </div>
    <div class="auth-caja">
      <div class="auth-marca">
        <img src="${logo}" alt="" />
        <div><h2>Millán Academy</h2><p>Academia de porteros</p></div>
      </div>
      ${mode === "nueva" ? "" : `<div class="auth-tabs">
        <button type="button" id="tabLogin" class="${mode === "login" ? "on" : ""}" aria-pressed="${mode === "login"}">Iniciar sesión</button>
        <button type="button" id="tabSignup" class="${mode === "signup" ? "on" : ""}" aria-pressed="${mode === "signup"}">Crear cuenta</button>
      </div>`}
      ${inner}
      <p class="auth-ayuda">¿No te deja entrar? <a href="diagnostico.html">Revisar mi conexión</a></p>
    </div>
  </div>`;
}

function LoginView(errorMsg, infoMsg) {
  return AuthShell("login", `
      ${infoMsg ? `<div class="mp-note" style="margin-bottom:16px;">${esc(infoMsg)}</div>` : ""}
      ${errorMsg ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:16px;">${esc(errorMsg)}</div>` : ""}
      <form id="authForm">
        <div class="field"><label>Correo</label><input name="email" type="email" required autocomplete="username" /></div>
        <div class="field"><label>Contraseña</label><input name="password" type="password" required autocomplete="current-password" /></div>
        <button class="btn btn-primary btn-sm" type="submit" style="width:100%;">Entrar</button>
        <p class="auth-olvide"><a href="#/recuperar">¿Olvidaste tu contraseña?</a></p>
      </form>`);
}

/* ---------------- recuperar contraseña ---------------- */
const avisoAuth = (texto, mal) => texto ? `<div class="mp-note" role="status" style="${mal ? "border-color:var(--crit);background:var(--crit-soft);" : ""}margin-bottom:16px;">${esc(texto)}</div>` : "";

function errorContrasena(error) {
  const m = error.message || "";
  if (/load failed|failed to fetch|networkerror|network request failed/i.test(m)) return "No pudimos conectar con el servidor. Revisa tu señal o tu wifi e intenta de nuevo.";
  if (error.status === 429 || /rate limit|security purposes/i.test(m)) return "Ya pediste un correo hace poco. Espera unos minutos y vuelve a intentar.";
  if (/different from the old/i.test(m)) return "Esa ya es tu contraseña. Escribe una distinta.";
  if (/at least|weak/i.test(m)) return "Esa contraseña es muy débil. Usa una más larga, con letras y números.";
  if (/session|jwt|expired/i.test(m)) return "El enlace ya venció. Cancela y pide otro correo.";
  return "No se pudo completar. Intenta de nuevo en un momento.";
}

// paso 1: pide el correo con el enlace
function showRecuperar(errorMsg, correo = document.querySelector("#authForm [name=email]")?.value || "") {
  pageTitle.textContent = "Recuperar contraseña";
  view.style.maxWidth = "none"; view.style.padding = "0";
  view.innerHTML = AuthShell("login", `
      ${avisoAuth(errorMsg, true)}
      <h3 class="auth-titulo">Recupera tu contraseña</h3>
      <p class="auth-texto">Escribe el correo de tu cuenta y te mandamos un enlace para poner una nueva.</p>
      <form id="recuperarForm">
        <div class="field"><label for="recCorreo">Correo</label><input id="recCorreo" name="email" type="email" required autocomplete="username" value="${esc(correo)}" /></div>
        <button class="btn btn-primary btn-sm" type="submit" style="width:100%;">Enviar enlace</button>
      </form>
      <p class="auth-olvide"><a href="#/login">Volver a iniciar sesión</a></p>`);
  wireAuthForms();
  document.getElementById("recuperarForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const boton = e.target.querySelector("button"), email = e.target.email.value.trim();
    boton.disabled = true; boton.textContent = "Enviando…";
    // siempre a la web: el enlace se abre en el navegador, también si lo pidió desde la app
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: "https://millanacademy.com/app/" });
    if (currentPath() !== "/recuperar") return; // ya se fue a otra pantalla
    if (error) { showRecuperar(errorContrasena(error), email); return; }
    // no se dice si el correo existe o no: así nadie puede averiguar quién tiene cuenta
    showLogin(null, `Si ${email} tiene una cuenta, le llega un correo con el enlace. Revisa también la carpeta de spam. Después de cambiarla, entra aquí con la nueva.`);
  });
}

// paso 2: abrió el enlace del correo
function showNuevaContrasena(errorMsg) {
  pageTitle.textContent = "Nueva contraseña";
  view.style.maxWidth = "none"; view.style.padding = "0";
  view.innerHTML = AuthShell("nueva", `
      ${avisoAuth(errorMsg, true)}
      <h3 class="auth-titulo">Pon tu nueva contraseña</h3>
      <p class="auth-texto">Para la cuenta ${esc(session.user.email)}.</p>
      <form id="nuevaForm">
        <input type="text" name="usuario" autocomplete="username" value="${esc(session.user.email)}" hidden />
        <div class="field"><label for="nueva1">Contraseña nueva</label><input id="nueva1" name="password" type="password" required minlength="6" autocomplete="new-password" /></div>
        <div class="field"><label for="nueva2">Repítela</label><input id="nueva2" name="repetida" type="password" required minlength="6" autocomplete="new-password" /></div>
        <button class="btn btn-primary btn-sm" type="submit" style="width:100%;">Guardar contraseña</button>
      </form>
      <p class="auth-olvide"><button type="button" class="link" id="cancelarNueva">Cancelar</button></p>`);
  document.getElementById("cancelarNueva").addEventListener("click", async () => {
    recuperando = false;
    await sb.auth.signOut({ scope: "local" });
    session = null;
    location.hash = "#/login"; route();
  });
  document.getElementById("nuevaForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, boton = f.querySelector("button[type=submit]");
    if (f.password.value !== f.repetida.value) { showNuevaContrasena("Las dos contraseñas no son iguales. Escríbelas de nuevo."); return; }
    boton.disabled = true; boton.textContent = "Guardando…";
    const { error } = await sb.auth.updateUser({ password: f.password.value });
    if (error) { showNuevaContrasena(errorContrasena(error)); return; }
    recuperando = false;
    toast("Contraseña guardada");
    location.hash = "#/"; route();
  });
}

// clase pedida en la página sin cuenta (la guarda assets/js/reservar.js)
function reservaPendiente() {
  try {
    const r = JSON.parse(localStorage.getItem("ma_reserva") || "null");
    return r && r.token && Date.now() - r.cuando < 60 * 86400000 ? r : null;
  } catch { return null; }
}
async function ligarReserva() {
  const r = reservaPendiente();
  if (!r) return;
  if (!esAlumno()) return; // un profe o dueño probando la página: no es suya
  const { data, error } = await sb.rpc("ligar_solicitud", { p_token: r.token });
  if (error) { console.warn("No se pudo ligar la reserva:", error.message); return; } // se intenta otra vez al volver a entrar
  localStorage.removeItem("ma_reserva");
  if (data) await Store.refrescar();
}

function SignupView(errorMsg) {
  const reserva = reservaPendiente();
  const profe = !reserva && currentFullPath().includes("rol=profe"); // enlace "Soy profe" de la página
  const val = (v) => v ? `value="${esc(v)}"` : "";
  return AuthShell("signup", `
      ${reserva && !errorMsg ? avisoAuth(`Listo, ya recibimos la clase de prueba de ${reserva.nombre}. Crea tu cuenta para ver cuándo la confirman.`) : ""}
      ${errorMsg ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:16px;">${esc(errorMsg)}</div>` : ""}
      <form id="authForm">
        <div class="field"><label>Nombre completo</label><input name="nombre" required /></div>
        <div class="field"><label>Soy…</label>
          <select name="rol" onchange="
            const f = this.closest('form'), c = f.querySelector('.codigo-extra');
            c.hidden = this.value === 'alumno';
            f.elements.codigo.required = this.value !== 'alumno';
            c.querySelector('label').textContent = this.value === 'dueño' ? 'Código de dueño' : 'Código de profe';
            c.querySelector('small').textContent = 'Te lo da el dueño de la academia. Sin este código no se puede crear la cuenta.';">
            <option value="alumno">Alumno o papá/mamá</option>
            <option value="profe" ${profe ? "selected" : ""}>Profe</option>
            <option value="dueño">Dueño</option>
          </select>
        </div>
        <div class="field codigo-extra" ${profe ? "" : "hidden"}>
          <label>Código de profe</label>
          <input name="codigo" autocomplete="off" ${profe ? "required" : ""} />
          <small style="display:block;margin-top:6px;font-size:.74rem;color:var(--muted);">Te lo da el dueño de la academia. Sin este código no se puede crear la cuenta.</small>
        </div>
        <div class="field"><label>Correo</label><input name="email" type="email" required autocomplete="username" ${val(reserva?.correo)} /></div>
        <div class="field"><label>Teléfono (opcional)</label><input name="telefono" type="tel" ${val(reserva?.telefono)} placeholder="+52 55 0000 0000" autocomplete="tel" /></div>
        <div class="field"><label>País (opcional)</label><input name="pais" placeholder="México" autocomplete="country-name" /></div>
        <div class="field"><label>Contraseña</label><input name="password" type="password" required minlength="6" autocomplete="new-password" /></div>
        <button class="btn btn-primary btn-sm" type="submit" style="width:100%;">Crear cuenta</button>
        <p style="font-size:.74rem;color:var(--muted);margin-top:12px;text-align:center;">
          Al crear tu cuenta aceptas el <a href="https://millanacademy.com/privacidad/" target="_blank" rel="noopener" style="color:var(--accent-2);">aviso de privacidad</a>
          y las <a href="https://millanacademy.com/privacidad/#normas" target="_blank" rel="noopener" style="color:var(--accent-2);">normas de uso</a>:
          no se tolera contenido ofensivo ni abuso hacia otros usuarios.
        </p>
      </form>`);
}

function showLogin(errorMsg, infoMsg) {
  pageTitle.textContent = "Iniciar sesión";
  view.style.maxWidth = "none";
  view.style.padding = "0";
  view.innerHTML = LoginView(errorMsg, infoMsg);
  wireAuthForms();
}
function showSignup(errorMsg) {
  pageTitle.textContent = "Crear cuenta";
  view.style.maxWidth = "none";
  view.style.padding = "0";
  view.innerHTML = SignupView(errorMsg);
  wireAuthForms();
}

function wireAuthForms() {
  const toSignup = document.getElementById("tabSignup");
  if (toSignup) toSignup.addEventListener("click", () => showSignup());
  const toLogin = document.getElementById("tabLogin");
  if (toLogin) toLogin.addEventListener("click", () => showLogin());

  const form = document.getElementById("authForm");
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    const email = form.email.value.trim();
    const password = form.password.value;
    autenticando = true;

    try {
      if (form.elements.nombre) {
        // ---- crear cuenta ----
        const { data, error } = await sb.auth.signUp({
          email, password,
          options: { data: { nombre: form.nombre.value.trim(), telefono: form.telefono.value.trim(), pais: form.pais.value.trim(), rol: form.rol.value, codigo: form.codigo.value.trim() } },
        });
        if (error) {
          let msg = error.message;
          if (msg.includes("already registered")) msg = "Ese correo ya tiene una cuenta — inicia sesión.";
          // si el trigger rechaza el registro por el código, Supabase solo dice "Database error saving new user"
          else if (/database error/i.test(msg) && form.rol.value !== "alumno") msg = "El código no es correcto. Pídeselo al dueño de la academia.";
          showSignup(msg);
          return;
        }
        // avisa a Millán por email que se creó una cuenta — no bloquea el
        // alta ni se le muestra nada a quien se está registrando si falla
        {
          const rolLabel = { alumno: "Alumno o papá/mamá", profe: "Profe", dueño: "Dueño" }[form.rol.value] || form.rol.value;
          notificarEmail({
            subject: `Nueva cuenta — ${form.nombre.value.trim()} (${rolLabel})`,
            message: `${form.nombre.value.trim()} se registró como ${rolLabel}.\n\nCorreo: ${email}\nTeléfono: ${form.telefono.value.trim()}\nPaís: ${form.pais.value.trim()}`,
          }).catch(() => {});
        }
        if (data.session) {
          // ya quedó logueado: sacamos el hash de /registro para que route()
          // no lo confunda después con "quiere cambiar de cuenta"
          location.hash = "#/";
        } else {
          showLogin(null, "Cuenta creada. Si te pedimos confirmar el correo, revisa tu bandeja de entrada y después inicia sesión aquí.");
        }
      } else {
        // ---- iniciar sesión ----
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) {
          const sinRed = /load failed|failed to fetch|networkerror|network request failed/i.test(error.message);
          showLogin(error.message.includes("Invalid") ? "Correo o contraseña incorrectos."
            : sinRed ? "No pudimos conectar con el servidor. Revisa tu señal o tu wifi y vuelve a tocar Entrar."
            : error.message);
        } else {
          location.hash = "#" + (paseTrasEntrar || "/"); // mismo motivo que arriba
          paseTrasEntrar = null;
        }
      }
    } finally {
      autenticando = false;
    }
  });
}

async function route() {
  if (!sesionLista) return; // init() llama a route() en cuanto la tiene
  const path = currentPath();
  const side = document.querySelector(".side");
  const eyebrow = document.getElementById("topbarEyebrow");

  if (!session) {
    perfil = null;
    Store.clear();
    side.style.display = "none";
    ocultarNav();
    if (eyebrow) eyebrow.textContent = "Millán Academy";
    if (path.startsWith("/pase/")) paseTrasEntrar = path; // escaneó un pase sin sesión: vuelve a él al entrar
    if (path === "/registro") showSignup();
    else if (path === "/recuperar") showRecuperar();
    else if (enlaceCorreo && !avisoEnlace) {
      avisoEnlace = true; // una sola vez: el enlace del correo no sirvió
      history.replaceState(null, "", "#/recuperar");
      showRecuperar("Ese enlace ya venció o ya se usó. Escribe tu correo y te mandamos otro.", "");
    } else showLogin();
    return;
  }

  if (recuperando) {
    side.style.display = "none";
    ocultarNav();
    if (eyebrow) eyebrow.textContent = "Millán Academy";
    showNuevaContrasena();
    return;
  }
  if (path === "/recuperar") { location.hash = "#/"; return; } // ya entró: no hay nada que recuperar

  // ya tiene sesión pero quiere entrar a login/registro: seguro quiere
  // probar u obtener OTRA cuenta. Antes esto solo rebotaba al panel sin
  // avisar nada, y parecía que "no pasaba nada" al crear una cuenta nueva
  // (en realidad nunca se llegaba a mostrar el formulario). Ahora cerramos
  // la sesión anterior y mostramos el formulario que pidió, con un aviso.
  // "autenticando" evita que esto se dispare por error justo cuando la
  // sesión que acaba de llegar es la de un login/registro recién exitoso
  // hecho desde esta misma pantalla (si no, te cerraba la sesión que
  // acababas de abrir y el login parecía que "no funcionaba").
  if (path === "/registro" || path === "/login") {
    // ya se está resolviendo un login/registro desde este mismo formulario:
    // no hay nada que renderizar todavía (el hash está a punto de cambiar
    // a "#/" solo) — evita mostrar "página no encontrada" de paso.
    if (autenticando) return;
    const nombreAnterior = perfil?.nombre || session.user.email;
    await sb.auth.signOut();
    session = null; perfil = null; Store.clear();
    side.style.display = "none";
    ocultarNav();
    if (eyebrow) eyebrow.textContent = "Millán Academy";
    const aviso = `Cerramos la sesión de ${nombreAnterior} para que puedas ${path === "/registro" ? "crear una cuenta nueva" : "iniciar con otra cuenta"}.`;
    if (path === "/registro") showSignup(); else showLogin(null, aviso);
    return;
  }

  side.style.display = "";
  view.style.maxWidth = "";
  view.style.padding = "";
  const usuario = session.user.id;
  if (!perfil || perfil.id !== usuario) {
    pageTitle.textContent = "Cargando…";
    view.innerHTML = `<div class="empty">Cargando tu panel…</div>`;
  }
  await Promise.all([cargarPerfil(), Store.load(usuario)]);
  if (!session || session.user.id !== usuario) return; // cerró sesión mientras cargaba

  await ligarReserva();
  if (!session || session.user.id !== usuario) return;

  if (eyebrow && perfil) {
    const rolLabel = { "dueño": "Dueño", "profe": "Profe", "alumno": "Alumno / papá" }[perfil.rol] || perfil.rol;
    eyebrow.textContent = `${perfil.nombre} · ${rolLabel}`;
  }
  render();
  if (esDueno()) revisarAvisosPagos(); // no bloquea el render, se manda en segundo plano
  iniciarPush(usuario); // idem; solo hace algo dentro de la app del teléfono
}

/* ---------------- notificaciones push (solo en la app nativa) ---------------- */
// En el navegador window.Capacitor no existe y todo esto queda apagado. En
// la app (mobile/), sync-web.js agrega capacitor.js antes de este módulo.
// Por ahora solo iPhone: en Android el plugin necesita Firebase configurado
// (google-services.json) y sin eso la app se cierra al pedir el registro.
const Push = window.Capacitor?.getPlatform?.() === "ios" ? window.Capacitor.registerPlugin("PushNotifications") : null;

// Capgo (actualizaciones en vivo): le manda el código nuevo a la app ya
// instalada sin pasar por la revisión de Apple/Google cada vez. Si esto NO
// se llama, Capgo entiende que la actualización rompió algo y revierte sola
// a la última versión que sí funcionaba — por eso se llama recién después
// del primer render exitoso (ver init() más abajo), nunca antes.
const Updater = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.registerPlugin("CapacitorUpdater") : null;

// Apple Salud / Health Connect (HealthKit): solo existe en la app nativa.
// Es parte de Hábitos Premium — cada alumno conecta su propio reloj desde
// su cuenta (ver sincronizarAppleSalud más abajo).
//
// HealthKit ya está activado en Apple Developer y de vuelta en el
// entitlements/Info.plist de iOS.
//
// isPluginAvailable: este código también les llega por Capgo a las apps
// instaladas antes de la 1.2, que no traen el plugin — ahí el botón daría
// '"Health" plugin is not implemented on ios'. Sin plugin, no se muestra.
const HEALTHKIT_LISTO = true;
const HealthKit = HEALTHKIT_LISTO && window.Capacitor?.isNativePlatform?.() && window.Capacitor.isPluginAvailable?.("Health")
  ? window.Capacitor.registerPlugin("Health") : null;

let pushToken = null;      // el "número" de este teléfono para Apple/Google
let pushUsuario = null;    // a qué cuenta está registrado ahora
let pushEscuchando = false;

async function iniciarPush(usuario) {
  if (!Push || pushUsuario === usuario) return;
  pushUsuario = usuario;
  try {
    if (!pushEscuchando) {
      pushEscuchando = true;
      Push.addListener("registration", async (t) => {
        pushToken = t.value;
        const { error } = await sb.rpc("registrar_dispositivo", { p_token: t.value, p_plataforma: window.Capacitor.getPlatform() });
        if (error) console.warn("No se pudo registrar el teléfono para notificaciones:", error.message);
      });
      Push.addListener("registrationError", (err) => console.warn("El teléfono no pudo registrarse para notificaciones:", err));
      // llegó una notificación con la app abierta: traer lo nuevo
      Push.addListener("pushNotificationReceived", () => refrescarDatos());
      // tocó la notificación: abrir la sección de la que avisaba
      Push.addListener("pushNotificationActionPerformed", (accion) => {
        const ruta = accion.notification?.data?.ruta;
        if (ruta) location.hash = "#" + ruta;
        refrescarDatos(); // lo que avisaba la notificación todavía no está cargado
      });
    }
    let permiso = await Push.checkPermissions();
    if (permiso.receive === "prompt") permiso = await Push.requestPermissions();
    if (permiso.receive === "granted") await Push.register();
  } catch (err) {
    console.warn("No se pudieron activar las notificaciones:", err);
  }
}

// le avisa al resto del canal/hilo que hay un mensaje nuevo. La función del
// servidor decide sola a quién (busca el último mensaje de esta cuenta), así
// que acá no se manda ni el texto ni los destinatarios.
function avisarMensajeNuevo() {
  sb.functions.invoke("enviar-push", { body: { tipo: "mensaje" } })
    .catch((err) => console.warn("No se pudo mandar la notificación del mensaje:", err));
}

// le avisa al papá/alumno que le agendaron una clase (el recordatorio del
// día anterior lo manda sola la función programada revisar-avisos-pago)
function avisarClaseNueva(reservaId) {
  if (!reservaId) return;
  sb.functions.invoke("enviar-push", { body: { tipo: "clase", reservaId } })
    .catch((err) => console.warn("No se pudo avisar de la clase nueva:", err));
}

async function cerrarSesion() {
  // este teléfono deja de recibir los avisos de la cuenta que sale
  if (pushToken) await sb.rpc("quitar_dispositivo", { p_token: pushToken }).then(() => {}, () => {});
  pushUsuario = null;
  // signOut() le avisa al servidor y recién después borra la sesión de este
  // dispositivo: si esa llamada falla o se queda colgada (mala conexión, otra
  // pestaña abierta trabando la sesión), el botón parecía no hacer nada. Si
  // en unos segundos no salió, se borra la sesión local a mano y se recarga.
  const limite = new Promise((ok) => setTimeout(() => ok({ error: new Error("tiempo agotado") }), 4000));
  const res = await Promise.race([sb.auth.signOut().catch((error) => ({ error })), limite]);
  if (res?.error || session) {
    console.warn("signOut no terminó, se cierra la sesión local:", res?.error);
    Object.keys(localStorage)
      .filter((k) => k.startsWith("sb-") && k.includes("auth-token"))
      .forEach((k) => localStorage.removeItem(k));
    location.hash = "#/login";
    location.reload();
  }
}

// una vez por día (por pestaña), si sos dueño: revisa qué alumnos vencen en
// 3 días o ya vencieron y todavía no se avisó, y le manda a Millán un solo
// email con el resumen. Además, a los 5 y a los 3 días, le manda un
// recordatorio directo al propio alumno/papá (al correo que registraron).
// Cada aviso se manda una sola vez (se marca en recordatorios_enviados)
// aunque abra la app varias veces el mismo día.
//
// Esto SOLO corre si alguien con cuenta de dueño abre el panel ese día
// exacto — si nadie entra, el aviso se pierde (no se "atrasa" ni se
// recupera después). Por eso también existe la versión automática en
// supabase/functions/revisar-avisos-pago/, disparada por un Cron de
// Supabase: hace exactamente lo mismo pero sola, sin depender de que
// nadie use la app. Las dos comparten la tabla recordatorios_enviados,
// así que nunca se duplica un aviso aunque corran el mismo día.
let avisosRevisadosHoy = null;
async function revisarAvisosPagos() {
  const hoyStr = toYMD(new Date());
  if (avisosRevisadosHoy === hoyStr) return;
  avisosRevisadosHoy = hoyStr;
  try {
    const hoy = new Date(new Date().toDateString());
    const lineas = [];
    for (const a of Store.alumnos().filter((x) => x.activo)) {
      const venc = fechaVencimiento(a.id);
      if (!venc) continue;
      const dias = Math.round((venc - hoy) / 86400000);
      if (dias === 3) {
        if (await Store.intentarMarcarRecordatorio(a.id, "por_vencer", toYMD(venc))) {
          lineas.push(`• ${a.nombre} (${a.categoria || "sin división"} · ${a.sedes.join("/")}) — vence en 3 días, el ${fmtDateLong(venc)}.`);
        }
      } else if (dias < 0) {
        if (await Store.intentarMarcarRecordatorio(a.id, "vencido", toYMD(venc))) {
          lineas.push(`• ${a.nombre} (${a.categoria || "sin división"} · ${a.sedes.join("/")}) — VENCIÓ el ${fmtDateLong(venc)} y todavía no hay un pago nuevo registrado.`);
        }
      }
      // aparte del resumen para Millán, un recordatorio directo al propio
      // alumno/papá (al correo que registraron) a los 5 y a los 3 días
      if (a.correo && (dias === 5 || dias === 3 || dias === 0)) {
        const tipo = dias === 5 ? "alumno_5dias" : dias === 3 ? "alumno_3dias" : "alumno_hoy";
        if (await Store.intentarMarcarRecordatorio(a.id, tipo, toYMD(venc))) {
          await notificarEmail({
            to: a.correo,
            subject: dias === 0 ? "Hoy es tu fecha límite de pago — Millán Academy" : `Tu pago vence en ${dias} días — Millán Academy`,
            message: `Hola ${a.nombre}!\n\n` +
              (dias === 0 ? `Hoy, ${fmtDateLong(venc)}, es tu fecha límite de pago en Millán Academy.\n\n`
                : `Tu fecha límite de pago en Millán Academy es el ${fmtDateLong(venc)} (en ${dias} días).\n\n`) +
              `Puedes pagar desde la app, en "Mi suscripción". Si ya pagaste, no hagas caso a este mensaje.\n\n— Millán Academy`,
          }).catch((err) => console.warn("No se pudo avisar por email a", a.nombre, err));
        }
      }
    }
    if (lineas.length) {
      await notificarEmail({
        subject: `Avisos de pago — ${lineas.length} alumno${lineas.length > 1 ? "s" : ""}`,
        message: `Resumen de fechas límite de pago de hoy:\n\n${lineas.join("\n")}`,
      });
    }
  } catch (err) {
    console.warn("No se pudieron revisar los avisos de pago:", err);
  }
}

async function init() {
  const { data } = await sb.auth.getSession();
  session = data.session;
  sesionLista = true;
  sb.auth.onAuthStateChange((_event, newSession) => {
    const cambio = (newSession?.user?.id || null) !== (session?.user?.id || null);
    session = newSession;
    // la sesión se abrió en otra pestaña (ej. el enlace del correo) mientras esta
    // estaba en la entrada: se pasa al panel. Con route() la cerraría en las dos.
    if (cambio && newSession && !autenticando && ["/login", "/registro"].includes(currentPath())) { location.hash = "#/"; return; }
    if (cambio) route();
  });
  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) logoutBtn.addEventListener("click", cerrarSesion);
  route();
  Updater?.notifyAppReady().catch((err) => console.warn("Capgo notifyAppReady:", err));
}

window.addEventListener("hashchange", route);

// Los datos se cargan una sola vez al entrar. Sin esto, lo que cambiaba otra
// persona (ej. el dueño te asigna profe, o te llega un mensaje directo) no
// aparecía hasta cerrar y volver a abrir la app — se notaba sobre todo en el
// teléfono, donde la app queda abierta de fondo por días.
let ultimoRefresco = Date.now();
async function refrescarDatos() {
  if (!session || !perfil) return;
  ultimoRefresco = Date.now();
  await Store.refrescar();
  if (!session) return;
  // si está a mitad de llenar un formulario, no redibujar: se borraría lo escrito
  const escribiendo = document.activeElement?.closest?.("#view form");
  if (!escribiendo) render();
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() - ultimoRefresco > 15000) refrescarDatos();
});

/* ---------------- panel: dueño / profe ---------------- */

function Dashboard() {
  const alumnos = misAlumnos();
  const reservas = Store.reservas();
  const solicitudes = Store.solicitudes();
  const pagos = Store.pagos();

  const proximas = reservas.filter((r) => parseFecha(r.fecha) >= new Date(new Date().toDateString())).slice(0, 5);
  const pendientes = solicitudes.filter((s) => s.estado === "pendiente").slice(0, 3);
  const sesionesSemana = reservas.filter((r) => {
    const diff = (parseFecha(r.fecha) - Date.now()) / 86400000;
    return r.estado === "confirmada" && diff >= 0 && diff <= 7;
  }).length;
  const hoy = toYMD(new Date());
  const asistieronHoy = Store.asistencias().filter((a) => a.fecha === hoy && a.presente).length;
  const porAprobar = esDueno() ? Store.profesPendientes().length : 0;
  const solicitudesPend = solicitudes.filter((s) => s.estado === "pendiente").length;
  const pagosPend = pagos.filter((p) => p.estado === "pendiente").length;

  return `
    ${perfilError ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:20px;"><b>No pudimos cargar tu perfil.</b> Si es la primera vez que se usa esta versión, hay que correr <code>supabase/schema.sql</code> en Supabase (ver README).</div>` : ""}
    ${porAprobar ? `<div class="mp-note" style="margin-bottom:20px;"><b>${porAprobar} profe${porAprobar > 1 ? "s esperan" : " espera"} tu aprobación.</b> <a href="#/duenos" style="color:var(--accent-2)">Revisar</a></div>` : ""}
    <div class="arco-dia ${esDueno() ? "" : "tres"}">
      ${zona("Asistieron hoy", asistieronHoy, "/asistencia", "hoy")}
      ${zona("Sesiones esta semana", sesionesSemana, "/agenda")}
      ${zona("Alumnos activos", alumnos.length, "/alumnos")}
      ${esDueno() ? zona("Solicitudes pendientes", solicitudesPend, "/clases-prueba", solicitudesPend ? "prendida" : "") : ""}
      ${esDueno() ? zona("Pagos pendientes", pagosPend, "/pagos", pagosPend ? "prendida" : "") : ""}
    </div>
    <div class="linea-gol"></div>

    <div class="${esDueno() ? "dos" : ""}">
      <div class="block">
        <div class="block-head"><h3>Próximas sesiones</h3><a href="#/agenda">Ver agenda</a></div>
        ${proximas.length ? proximas.map((r, i) => reservaRow(r, i === 0)).join("") : `<div class="empty">No hay sesiones agendadas todavía.</div>`}
      </div>
      ${esDueno() ? `
      <div class="block">
        <div class="block-head"><h3>Solicitudes de clase de prueba</h3><a href="#/clases-prueba">Ver todas</a></div>
        ${pendientes.length ? pendientes.map(solicitudRow).join("") : `<div class="empty">No hay solicitudes pendientes.</div>`}
      </div>` : ""}
    </div>

    <div class="block">
      <div class="block-head"><h3>Alumnos recientes</h3><a href="#/alumnos">Ver todos</a></div>
      ${alumnos.length ? alumnos.slice(0, 4).map(alumnoCard).join("") : `<div class="empty">Todavía no hay alumnos${esDueno() ? ". Agrega el primero en la sección Alumnos." : "."}</div>`}
    </div>
  `;
}

// una zona del arco: un dato del día que lleva a su sección. Se prende de
// verde (clase "prendida") cuando hay algo por atender.
function zona(texto, valor, ruta, clase = "") {
  return `<a class="zona ${clase} ${valor === 0 ? "cero" : ""}" href="#${ruta}"><span class="q">${texto}</span><span class="n">${valor}</span></a>`;
}

function reservaRow(r, sigue = false) {
  const alumno = r.alumnoId ? Store.alumno(r.alumnoId) : null;
  return `
    <div class="renglon ${sigue === true ? "sigue" : ""}">
      <div class="hora">${esc(r.hora)}<small>${fmtDate(r.fecha)}</small></div>
      <div>
        <div class="quien">${alumno ? esc(alumno.nombre) : "Hueco disponible"}</div>
        <div class="que">${esc(r.tipo)}, ${r.duracion} min, ${esc(r.sede)}</div>
      </div>
      ${estadoBadge(r.estado)}
    </div>`;
}

function solicitudRow(s) {
  return `
    <div class="row-card">
      <div class="grow">
        <div class="row-title">${esc(s.nombre)} · ${s.edad} años</div>
        <div class="row-sub">${[s.pais && `${s.pais}${s.zona ? ` (${s.zona})` : ""}`, s.telefono, `pidió sede ${s.sede}`].filter(Boolean).map(esc).join(" · ")}</div>
      </div>
      ${estadoBadge(s.estado)}
    </div>`;
}

function alumnoCard(a) {
  const top = a.objetivos?.[0];
  const sus = esDueno() ? estadoSuscripcion(a.id) : null;
  return `
    <a class="renglon" href="#/alumnos/${a.id}">
      <div class="avatar-sm">${esc(a.avatar)}</div>
      <div>
        <div class="quien">${esc(a.nombre)}</div>
        <div class="que">${esc(a.categoria || "sin división")}, ${esc(a.sedes.join(" y "))}</div>
      </div>
      ${rol() === "profe" ? (
        !a.coachId ? badge("Sin profe asignado", "muted")
        : a.coachId === perfil.id ? badge("Tu alumno", "ok")
        : badge(`Profe: ${a.coach || "otro"}`, "muted")
      ) : sus ? badge(sus.vence ? (sus.kind === "crit" ? `Venció ${fmtDate(sus.vence)}` : `Límite: ${fmtDate(sus.vence)}`) : sus.texto, sus.kind) : ""}
      ${top ? `
        <div class="meta-obj"><span>${esc(top.titulo)}</span><em>${top.avance}%</em>
          <div class="track"><div class="fill" style="width:${top.avance}%"></div></div>
        </div>` : ""}
    </a>`;
}

/* ---------------- panel: alumno / papá ---------------- */

function VincularAlumno() {
  return `
    <div class="card" style="max-width:520px;">
      <h3 style="margin-bottom:8px;">Vincula a tu alumno</h3>
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;">
        Para ver la agenda, los reportes y la suscripción, escribe el código que te dio la
        academia (lo encuentra el profe o el dueño en la ficha del alumno).
      </p>
      <form data-action="vincular" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
        <div class="field" style="margin:0;flex:1;min-width:180px;"><label>Código</label>
          <input name="codigo" required placeholder="Ej. 3F9A12BC" style="text-transform:uppercase;letter-spacing:.1em;" /></div>
        <button class="btn btn-primary btn-sm" type="submit">Vincular</button>
      </form>
    </div>`;
}

function PanelAlumno() {
  const alumnos = Store.alumnos();
  const aviso = perfil?.rolSolicitado === "profe"
    ? `<div class="mp-note" style="margin-bottom:20px;"><b>Tu cuenta de profe está pendiente de aprobación.</b> Cuando el dueño la apruebe verás aquí tus alumnos, tu agenda y el check-in. Mientras tanto tienes acceso como alumno.</div>`
    : "";
  const errorPerfil = perfilError
    ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:20px;"><b>No pudimos cargar tu perfil.</b> Avísale a la academia.</div>` : "";
  if (!alumnos.length) return errorPerfil + aviso + AlumnoSinAlumno();
  return errorPerfil + aviso + alumnos.map(resumenAlumno).join("") + `
    <div class="block"><p style="font-size:.8rem;color:var(--muted);">¿Tienes otro hijo en la academia?</p>
      <a class="btn btn-ghost btn-sm" style="margin-top:10px;" href="#/clases-prueba?otro=1">Pedir su clase de prueba</a></div>`;
}

function resumenAlumno(a) {
  const sus = estadoSuscripcion(a.id);
  const hoy = new Date(new Date().toDateString());
  const proxima = Store.reservas().find((r) => r.alumnoId === a.id && parseFecha(r.fecha) >= hoy);
  const ultimo = Store.bitacoraDe(a.id)[0];
  return `
    <div class="block">
      <div class="ficha-cab">
        <div class="avatar-sm">${esc(a.avatar)}</div>
        <div>
          <div class="quien">${esc(a.nombre)}</div>
          <div class="que">${esc(a.categoria || "sin división")}, ${esc(a.sedes.join(" y "))}${a.coach ? `, profe ${esc(a.coach)}` : ""}</div>
        </div>
      </div>
      <div class="arco-dia familia">
        ${proxima
          ? `<a class="zona hoy" href="#/agenda"><span class="q">Próxima sesión<small>${fmtDate(proxima.fecha)}, ${esc(proxima.sede)}</small></span><span class="n">${esc(proxima.hora)}</span></a>`
          : `<a class="zona hoy cero" href="#/agenda"><span class="q">Próxima sesión</span><span class="n txt">Sin fecha</span></a>`}
        ${zona("Asistencias en 30 días", Store.conteoAsistencia(a.id, 30), `/alumnos/${a.id}`)}
        <a class="zona ${sus.kind === "crit" || sus.kind === "warn" ? "prendida" : ""}" href="#/pagos"><span class="q">Suscripción<small>${esc(sus.detalle)}</small></span><span class="n txt">${esc(sus.texto)}</span></a>
      </div>
      <div class="linea-gol"></div>
      ${ultimo ? `
        <div class="reporte">
          <h3>Último reporte del profe</h3>
          <p>${esc(ultimo.nota)}</p>
          <div class="que">${ultimo.autor ? `${esc(ultimo.autor)}, ` : ""}${fmtDate(ultimo.fecha)}</div>
        </div>` : ""}
      <div class="row-actions">
        ${a.habitosPremium || !EN_APP_IPHONE ? `<a class="btn btn-primary btn-sm" href="#/evidencias">${icon("i-task")} ${a.habitosPremium ? "Subir hábito" : "Hábitos Premium"}</a>` : ""}
        <a class="btn btn-ghost btn-sm" href="#/alumnos/${a.id}">Ver reportes y ficha</a>
        <a class="btn btn-ghost btn-sm" href="#/pagos">Mi suscripción</a>
        <a class="btn btn-ghost btn-sm" href="#/credencial/${a.id}">Credencial</a>
      </div>
    </div>`;
}

function MiSuscripcion() {
  const alumnos = Store.alumnos();
  if (!alumnos.length) return AlumnoSinAlumno();
  return alumnos.map((a) => {
    const sus = estadoSuscripcion(a.id);
    const pagos = Store.pagos().filter((p) => p.alumnoId === a.id);
    const diasParaVencer = sus.vence ? Math.round((sus.vence - new Date(new Date().toDateString())) / 86400000) : null;
    const avisoPago = sus.kind === "crit"
      ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:14px;"><b>Tu pago está pendiente.</b> Si ya pagaste, la academia lo registra en cuanto lo confirme; si no, puedes pagar aquí abajo.</div>`
      : diasParaVencer !== null && diasParaVencer <= 3
        ? `<div class="mp-note" style="margin-bottom:14px;"><b>Tu pago vence en ${diasParaVencer === 0 ? "0 días — hoy" : diasParaVencer === 1 ? "1 día" : `${diasParaVencer} días`}.</b> Renueva a tiempo para no perder acceso.</div>`
        : "";
    const periodicidadLabel = { mensual: "Mensual", "6meses": "6 meses", anual: "Anual" };
    const declararFecha = a.fechaPagoInicial
      ? `<p style="font-size:.78rem;color:var(--muted);margin-bottom:14px;">Tu pago es <b>${periodicidadLabel[a.periodicidadPago] || a.periodicidadPago}</b>, desde el ${fmtDate(a.fechaPagoInicial)}.</p>`
      : `<form data-action="declarar-fecha-pago" data-alumno="${a.id}" class="card" style="margin-bottom:14px;">
          <p style="font-size:.8rem;color:var(--ink-soft);margin-bottom:12px;max-width:60ch;">
            Dinos cuál es tu fecha límite de pago. Por ejemplo, si pagas a más tardar cada día 10, pon el 10
            que te toca (este mes o el próximo). Cada pago aparece como recibido cuando la academia lo confirma.
          </p>
          <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
            <div class="field" style="margin:0;"><label>Tu fecha límite de pago</label><input name="fecha" type="date" required /></div>
            <div class="field" style="margin:0;"><label>¿Cada cuánto pagas?</label>
              <select name="periodicidad"><option value="mensual">Mensual</option><option value="6meses">6 meses</option><option value="anual">Anual</option></select>
            </div>
            <button class="btn btn-ghost btn-sm" type="submit">Guardar fecha de pago</button>
          </div>
          <p style="width:100%;font-size:.74rem;color:var(--muted);margin:0;">Solo se puede poner una vez — de ahí en más se calcula sola cada ciclo.</p>
        </form>`;
    return `
      <div class="block">
        <div class="block-head"><h3>${esc(a.nombre)}</h3>${badge(sus.texto, sus.kind)}</div>
        <p style="font-size:.86rem;color:var(--muted);margin-bottom:14px;">${esc(sus.detalle)}</p>
        ${sus.vence ? `<a class="btn btn-ghost btn-sm" style="margin-bottom:14px;" href="#/credencial/${a.id}">Ver credencial</a>` : ""}
        ${declararFecha}
        ${avisoPago}
        <div class="card scrollx">
          ${pagos.length ? `
            <table class="tbl">
              <thead><tr><th>Concepto</th><th>Método</th><th>Importe</th><th>Fecha</th><th>Estado</th></tr></thead>
              <tbody>${pagos.map((p) => `<tr>
                <td>${esc(p.concepto)}</td><td>${esc(p.metodo)}</td>
                <td class="num">${fmtMoney(p.monto, p.moneda)}</td><td>${fmtDate(p.fecha)}</td><td>${estadoBadge(p.estado)}</td>
              </tr>`).join("")}</tbody>
            </table>` : `<div class="empty" style="border:0;">Todavía no hay pagos registrados.</div>`}
        </div>
      </div>`;
  }).join("") + PlanesPago();
}

/* ---------------- credencial y Apple Wallet ---------------- */
// Todo lo arma la función wallet-pase (estado, folio, foto y QR), con la
// misma cuenta que fechaVencimiento: así la credencial de la app, el pase
// de Wallet y lo que ve el profe al escanear dicen siempre lo mismo.
const credenciales = {}; // por alumno: lo que respondió wallet-pase, o { error }
let paseLeido = null;

async function pedirWallet(cuerpo) {
  const { data, error } = await sb.functions.invoke("wallet-pase", { body: cuerpo });
  const motivo = data?.message || (await error?.context?.json?.().catch(() => null))?.message;
  if (error || !data?.success) throw Object.assign(new Error(motivo || "No se pudo cargar. Revisa tu conexión e intenta de nuevo."), { claro: true });
  return data;
}
async function cargarCredencial(id) {
  try { credenciales[id] = await pedirWallet({ accion: "credencial", alumnoId: id }); }
  catch (err) { credenciales[id] = { error: err.message }; }
  if (currentPath() === `/credencial/${id}`) render();
}
async function cargarPase(qr) {
  paseLeido = null;
  let leido;
  try { leido = await pedirWallet({ accion: "escanear", qr }); }
  catch (err) { leido = { error: err.message }; }
  if (currentPath() !== `/pase/${qr}`) return; // ya abrió otro pase u otra pantalla
  paseLeido = leido;
  render();
}

// Apple Wallet solo existe en iPhone (en iPad y Mac el pase no se puede usar igual)
const ES_IPHONE = window.Capacitor?.getPlatform?.() === "ios" || /iPhone|iPod/.test(navigator.userAgent);
const ESTADO_PASE = { vigente: "Vigente", vencido: "Vencido", baja: "De baja" };

function Credencial(id) {
  const a = Store.alumno(id);
  if (!a) return `<div class="empty">No encontramos este alumno. <a href="#/" style="color:var(--accent-2)">Volver al panel</a>.</div>`;
  const volver = `<a href="#/${esStaff() ? `alumnos/${a.id}` : "pagos"}" class="volver-cred">${icon("i-back")} ${esStaff() ? "Volver a la ficha" : "Mi suscripción"}</a>`;
  const d = credenciales[id];
  if (!d) return `${volver}<div class="empty">Cargando la credencial…</div>`;
  if (d.error) return `${volver}<div class="empty">${esc(d.error)} <button type="button" class="link" data-action="recargar-credencial" data-id="${a.id}">Reintentar</button></div>`;
  const c = d.credencial;
  if (!c) return `${volver}<div class="empty">La credencial aparece cuando ${esc(a.nombre)} tenga su fecha límite de pago o su primer pago registrado.${esAlumno() ? ` <a href="#/pagos" style="color:var(--accent-2)">Ir a Mi suscripción</a>.` : ""}</div>`;
  const vigente = c.estado === "vigente";
  const dato = (k, v) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`;
  return `
    ${volver}
    <div class="cred-zona">
      <article class="credencial ${vigente ? "" : "vencida"}" aria-label="Credencial de ${esc(c.nombre)}">
        <header><img src="../assets/img/wallet/logo${vigente ? "" : "-gris"}@2x.png" alt="" /><b>Millán Academy</b>
          <p><span>${esc(c.mes)}</span><strong>${ESTADO_PASE[c.estado]}</strong></p></header>
        <div class="cred-quien"><div><span>Portero</span><h3>${esc(c.nombre)}</h3></div>
          ${d.foto ? `<img src="${esc(d.foto)}" alt="Foto de ${esc(c.nombre)}" />` : ""}</div>
        <dl>${dato(vigente ? "Válido hasta" : "Venció el", c.venceTexto)}${dato("Sede", c.sede)}${vigente
          ? dato("División", c.division) + dato("Plan", c.plan)
          : c.estado === "vencido" ? dato("Para renovarlo", "Paga en la app") : ""}</dl>
        <figure><svg viewBox="-2 -2 ${d.qr.lado + 4} ${d.qr.lado + 4}" shape-rendering="crispEdges" role="img" aria-label="Código QR de la credencial"><path d="${esc(d.qr.d)}" /></svg>
          <figcaption>${esc(c.folio)}</figcaption></figure>
      </article>
      <div class="cred-lado">
        ${d.wallet && ES_IPHONE ? `
          <button type="button" class="btn btn-primary" data-action="agregar-wallet" data-id="${a.id}">Agregar a Apple Wallet</button>
          <p class="row-sub">Se abre Safari para guardarla. Se actualiza sola cuando pagas o cuando se vence.</p>`
        : d.wallet ? `<p class="row-sub">Para guardarla en Apple Wallet, abre esta página en un iPhone. En cualquier otro teléfono, enseña esta pantalla.</p>`
        : `<p class="row-sub">Enseña esta pantalla cuando el profe te pida la credencial.</p>`}
        <form data-action="foto-credencial" data-alumno="${a.id}">
          <label class="btn btn-ghost btn-sm">${d.foto ? "Cambiar foto" : "Agregar foto del alumno"}
            <input type="file" accept="image/*" data-foto-credencial="${a.id}" class="solo-lector" /></label>
          ${d.foto ? `<button type="button" class="link" data-action="borrar-foto-credencial" data-id="${a.id}">Quitar foto</button>` : ""}
        </form>
        <p class="row-sub">La foto solo la ven su familia y el personal de la academia.</p>
      </div>
    </div>`;
}

// lo que ve el personal al escanear el QR con la cámara del teléfono
function PaseEscaneado() {
  if (!esStaff()) return `<div class="empty">Este código lo revisa el personal de la academia. <a href="#/" style="color:var(--accent-2)">Ir al panel</a>.</div>`;
  if (!paseLeido) return `<div class="empty">Revisando el pase…</div>`;
  if (paseLeido.error) return `<div class="empty">${esc(paseLeido.error)}</div>`;
  const { credencial: c, nombre, foto, alumnoId } = paseLeido;
  const texto = !c ? "Sin fecha de pago" : ESTADO_PASE[c.estado];
  return `
    <div class="pase-leido ${c?.estado === "vigente" ? "vigente" : ""}">
      <strong>${texto}</strong>
      ${c ? `<p>${c.estado === "vigente" ? "Válido hasta el" : "Su fecha límite fue el"} ${esc(c.venceTexto)}</p>` : `<p>Todavía no tiene fecha límite ni pagos registrados.</p>`}
    </div>
    <div class="ficha-cab">
      ${foto ? `<img class="pase-foto" src="${esc(foto)}" alt="Foto de ${esc(nombre)}" />` : ""}
      <div><div class="quien">${esc(nombre)}</div>${c ? `<div class="que">${esc(c.division)}, ${esc(c.sede)}. Folio ${esc(c.folio)}</div>` : ""}</div>
    </div>
    <a class="btn btn-ghost btn-sm" href="#/alumnos/${esc(alumnoId)}">Ver ficha</a>`;
}

// recorta al centro, en cuadro, con las esquinas redondeadas que pide Apple
function fotoParaPase(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const T = 270, lado = Math.min(img.width, img.height), k = document.createElement("canvas");
      k.width = k.height = T;
      const x = k.getContext("2d");
      x.beginPath(); x.moveTo(24, 0);
      x.arcTo(T, 0, T, T, 24); x.arcTo(T, T, 0, T, 24); x.arcTo(0, T, 0, 0, 24); x.arcTo(0, 0, T, 0, 24);
      x.closePath(); x.clip();
      // en fotos de pie la cara suele ir arriba: se corta más de abajo
      x.drawImage(img, (img.width - lado) / 2, (img.height - lado) / 4, lado, lado, 0, 0, T, T);
      URL.revokeObjectURL(url);
      resolve(k.toDataURL("image/png").split(",")[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("no-image")); };
    img.src = url;
  });
}

/* ---------------- fotos ---------------- */
function resizeImage(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width, height } = img;
      if (width > height && width > maxDim) { height = Math.round((height * maxDim) / width); width = maxDim; }
      else if (height > maxDim) { width = Math.round((width * maxDim) / height); height = maxDim; }
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no-blob"))), "image/jpeg", quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("no-image")); };
    img.src = url;
  });
}

// avisa a Millán por email — llama a la Edge Function "notificar-email"
// (supabase/functions/notificar-email), que manda el correo con Resend.
// La Access Key de Resend vive como secret en Supabase, nunca en el
// navegador. Viaja autenticada sola (sb.functions.invoke manda la sesión
// de quien está logueado), así que solo la puede usar la app.
async function notificarEmail({ subject, message, fotoBlob, to }) {
  const fotoBase64 = fotoBlob ? await blobABase64(fotoBlob) : null;
  const { data, error } = await sb.functions.invoke("notificar-email", { body: { subject, message, fotoBase64, to } });
  if (error) throw error;
  if (!data?.success) throw new Error(data?.message || "error");
}
function blobABase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("no se pudo leer la foto"));
    reader.readAsDataURL(blob);
  });
}

/* ---------------- check-in / check-out ---------------- */

// Campo de foto: un recuadro grande que al tocarlo abre la cámara del
// teléfono (capture) y muestra la foto tomada. El <input> real queda
// invisible encima de todo el recuadro, así el toque le llega directo (en
// iPhone es lo más confiable) y "required" sigue funcionando.
function campoFoto({ etiqueta, requerida = false, ayuda = "Toca para abrir la cámara" }) {
  return `
    <div class="field">
      <label>${etiqueta}${requerida ? "" : " (opcional)"}</label>
      <div class="foto-campo">
        <img class="foto-vista" alt="" hidden />
        <div class="foto-vacia">
          ${icon("i-camera")}
          <b>Tomar foto</b>
          <span>${ayuda}</span>
        </div>
        <div class="foto-cambiar" hidden>${icon("i-refresh")} Volver a tomar</div>
        <input name="foto" type="file" accept="image/*" capture="environment" data-foto ${requerida ? "required" : ""} aria-label="${etiqueta}" />
      </div>
    </div>`;
}

function Checkin() {
  const checkins = Store.checkins();
  return `
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:60ch;">
        Cuando llegas a la cancha, toca el recuadro y tómate una foto con la cámara del teléfono.
        Queda guardada y le llega un email a Millán al instante. Al terminar, haz el
        <a href="#/checkout" style="color:var(--accent-2)">check-out</a> con el reporte de tus alumnos.
      </p>
      <form class="card" data-action="checkin" style="max-width:460px;">
        <div class="field"><label>Nombre del profe</label><input name="nombre" required value="${esc(perfil?.nombre || "")}" /></div>
        <div class="field"><label>Sede</label>
          <select name="sede">${Store.SEDES.map((s) => `<option>${s}</option>`).join("")}</select>
        </div>
        ${campoFoto({ etiqueta: "Foto de llegada", requerida: true })}
        <button class="btn btn-primary btn-sm" type="submit">${icon("i-camera")} Enviar check-in</button>
      </form>
    </div>

    <div class="block">
      <div class="block-head"><h3>${esDueno() ? "Check-ins y check-outs recientes" : "Mis check-ins y check-outs"}</h3></div>
      <div class="list">
        ${checkins.length ? checkins.map(checkinRow).join("") : `<div class="empty">Todavía no hay registros.</div>`}
      </div>
    </div>
  `;
}

function checkinRow(c) {
  const estados = {
    enviando: ["Enviando…", "warn"],
    enviado: ["Millán notificado", "ok"],
    guardado: ["Guardado sin email", "muted"],
    error: ["No se pudo enviar", "crit"],
  };
  const [label, kind] = estados[c.estado] || ["", "muted"];
  const iniciales = c.nombre.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const hora = new Date(c.fecha).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
  const esSalida = c.tipo === "salida";
  return `
    <div class="row-card" style="align-items:flex-start;">
      ${c.fotoUrl
        ? `<img src="${c.fotoUrl}" alt="" style="width:44px;height:44px;border-radius:9px;object-fit:cover;flex:none;border:1px solid var(--line);" />`
        : `<div class="avatar-sm">${esc(iniciales)}</div>`}
      <div class="grow">
        <div class="row-title">${esc(c.nombre)} <span style="color:var(--muted);font-weight:500;">· ${esc(c.sede)}</span></div>
        <div class="row-sub">${fmtDate(c.fecha)}, ${hora}</div>
        ${c.resumen ? `<div class="row-sub" style="margin-top:6px;white-space:pre-line;color:var(--ink-soft);">${esc(c.resumen)}</div>` : ""}
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;align-items:flex-end;">
        ${badge(esSalida ? "Salida" : "Entrada", esSalida ? "warn" : "ok")}
        ${badge(label, kind)}
      </div>
    </div>`;
}

async function handleCheckin(form) {
  const nombre = form.elements.nombre.value.trim();
  const sede = form.elements.sede.value;
  const file = form.elements.foto.files[0];
  if (!nombre || !file) return;
  form.querySelector("button[type=submit]").disabled = true;

  let fotoBlob, registro;
  try {
    fotoBlob = await resizeImage(file, 1400, 0.82);
    registro = await Store.addCheckin({ nombre, sede, tipo: "entrada", fotoBlob, estado: "enviando" });
    toast("Check-in guardado");
  } catch (err) {
    toast(errMsg(err));
    render();
    return;
  }
  render();

  try {
    await notificarEmail({
      subject: `Check-in — ${nombre} en ${sede}`,
      message: `${nombre} llegó a la sede ${sede} y subió su foto de check-in.\n\n` +
        `Fecha: ${new Date(registro.fecha).toLocaleString("es-MX")}\n` +
        (registro.fotoUrl ? `Foto: ${registro.fotoUrl}` : ""),
      fotoBlob,
    });
    await Store.updateCheckin(registro.id, { estado: "enviado" });
    toast("Millán fue notificado por email");
  } catch (err) {
    console.error("notificarEmail (check-in):", err);
    await Store.updateCheckin(registro.id, { estado: "error" }).catch(() => {});
    toast(`No se pudo notificar por email (${err.message || "error desconocido"}) — el check-in quedó guardado igual`);
  }
  render();
}

// el check-out y la asistencia comparten "sede y fecha" elegidas arriba del formulario
const ctxCheckout = { sede: Store.SEDES[0], fecha: toYMD(new Date()) };
const ctxAsistencia = { sede: Store.SEDES[0], fecha: toYMD(new Date()), categoria: "" };

function filaAsistencia(a, presente, conReporte) {
  return `
    <div class="att-row">
      <label class="att-check">
        <input type="checkbox" name="presente_${a.id}" ${presente ? "checked" : ""} />
        <span>${esc(a.nombre)}</span>
        <small>${esc(a.categoria || "")} · ${Store.conteoAsistencia(a.id, 30)} asist. (30 d)</small>
      </label>
      ${conReporte ? `<textarea name="reporte_${a.id}" placeholder="Reporte de ${esc(a.nombre)}: qué trabajaron, cómo estuvo, qué mejorar…"></textarea>` : ""}
    </div>`;
}

function Checkout() {
  const { sede, fecha } = ctxCheckout;
  const alumnos = Store.alumnosActivos().filter((a) => a.sedes.includes(sede));
  const yaMarcados = new Map(Store.asistenciasDe(fecha, sede).map((a) => [a.alumnoId, a.presente]));
  const salidas = Store.checkins().filter((c) => c.tipo === "salida").slice(0, 5);
  return `
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:62ch;">
        Al terminar el entrenamiento: marca quién asistió, escribe el reporte de cada alumno y
        envíalo. Los reportes le llegan a cada alumno/papá en su panel, y Millán recibe el resumen.
      </p>
      <form class="card" data-action="checkout">
        <div class="field-row">
          <div class="field"><label>Sede</label>
            <select name="sede" data-ctx="checkout">${Store.SEDES.map((s) => `<option ${s === sede ? "selected" : ""}>${s}</option>`).join("")}</select></div>
          <div class="field"><label>Fecha</label><input type="date" name="fecha" value="${fecha}" data-ctx="checkout" /></div>
        </div>
        ${alumnos.length ? `<div class="att-list">${alumnos.map((a) => filaAsistencia(a, yaMarcados.get(a.id) ?? false, true)).join("")}</div>`
          : `<div class="empty" style="margin:14px 0;">No tienes alumnos en la sede ${esc(sede)}.</div>`}
        <div class="field"><label>Resumen general de la sesión (opcional)</label>
          <textarea name="resumen" placeholder="Cómo estuvo la sesión en general, incidencias, pendientes…"></textarea></div>
        ${campoFoto({ etiqueta: "Foto de salida", ayuda: "Toca para tomar la foto del cierre del entrenamiento" })}
        <button class="btn btn-primary btn-sm" type="submit" ${alumnos.length ? "" : "disabled"}>${icon("i-exit")} Hacer check-out y enviar reporte</button>
      </form>
    </div>
    <div class="block">
      <div class="block-head"><h3>Check-outs recientes</h3></div>
      <div class="list">${salidas.length ? salidas.map(checkinRow).join("") : `<div class="empty">Todavía no hay check-outs.</div>`}</div>
    </div>`;
}

async function handleCheckout(form) {
  const sede = form.elements.sede.value;
  const fecha = form.elements.fecha.value;
  const alumnos = Store.alumnosActivos().filter((a) => a.sedes.includes(sede));
  if (!alumnos.length) return;
  form.querySelector("button[type=submit]").disabled = true;

  const marcas = alumnos.map((a) => ({
    a, presente: form.elements["presente_" + a.id].checked, reporte: form.elements["reporte_" + a.id].value.trim(),
  }));
  const general = form.elements.resumen.value.trim();
  const archivoFoto = form.elements.foto?.files[0] || null;
  const presentes = marcas.filter((m) => m.presente);
  const ausentes = marcas.filter((m) => !m.presente);
  const conReporte = presentes.filter((m) => m.reporte);

  const lineas = [
    `Check-out de ${perfil.nombre} · ${sede} · ${fmtDateLong(fecha)}`,
    `Asistieron ${presentes.length} de ${marcas.length}${presentes.length ? ": " + presentes.map((m) => m.a.nombre).join(", ") : ""}`,
  ];
  if (ausentes.length) lineas.push(`Faltaron: ${ausentes.map((m) => m.a.nombre).join(", ")}`);
  if (conReporte.length) lineas.push("Reportes:", ...conReporte.map((m) => `• ${m.a.nombre}: ${m.reporte}`));
  if (general) lineas.push(`Resumen: ${general}`);
  const resumen = lineas.join("\n");

  let registro, fotoBlob = null;
  try {
    if (archivoFoto) fotoBlob = await resizeImage(archivoFoto, 1400, 0.82);
    await Store.guardarAsistencias(fecha, sede, marcas.map((m) => ({ alumnoId: m.a.id, presente: m.presente })), perfil.nombre);
    for (const m of conReporte) {
      await Store.addBitacora({
        alumnoId: m.a.id, tipo: "Reporte de sesión", nota: m.reporte, autor: perfil.nombre,
        fecha: new Date(`${fecha}T12:00:00`).toISOString(),
      });
    }
    registro = await Store.addCheckin({ nombre: perfil.nombre, sede, tipo: "salida", resumen, fotoBlob, estado: "enviando" });
    toast("Check-out registrado — reportes enviados");
  } catch (err) {
    toast(errMsg(err));
    render();
    return;
  }
  render();

  try {
    await notificarEmail({
      subject: `Check-out — ${perfil.nombre} en ${sede}`,
      message: resumen + (registro.fotoUrl ? `\n\nFoto: ${registro.fotoUrl}` : ""),
      fotoBlob: fotoBlob || undefined,
    });
    await Store.updateCheckin(registro.id, { estado: "enviado" });
    toast("Millán fue notificado por email");
  } catch (err) {
    console.error("notificarEmail (check-out):", err);
    await Store.updateCheckin(registro.id, { estado: "error" }).catch(() => {});
    toast(`No se pudo notificar por email (${err.message || "error desconocido"}) — el check-out quedó guardado igual`);
  }
  render();
}

/* ---------------- asistencia ---------------- */

function Asistencia() {
  const { sede, fecha, categoria } = ctxAsistencia;
  const alumnos = Store.alumnosActivos().filter((a) => a.sedes.includes(sede) && (!categoria || a.categoria === categoria));
  const yaMarcados = new Map(Store.asistenciasDe(fecha, sede).map((a) => [a.alumnoId, a.presente]));

  // sesiones recientes: cuántos asistieron cada día
  const porDia = new Map();
  Store.asistencias().forEach((a) => {
    const k = `${a.fecha}|${a.sede}`;
    const v = porDia.get(k) || { fecha: a.fecha, sede: a.sede, total: 0, presentes: 0 };
    v.total++;
    if (a.presente) v.presentes++;
    porDia.set(k, v);
  });
  const recientes = [...porDia.values()].sort((a, b) => b.fecha.localeCompare(a.fecha)).slice(0, 8);

  return `
    <div class="block">
      <form class="card" data-action="guardar-asistencia">
        <div class="field-row" style="grid-template-columns:1fr 1fr 1fr;">
          <div class="field"><label>Sede</label>
            <select name="sede" data-ctx="asistencia">${Store.SEDES.map((s) => `<option ${s === sede ? "selected" : ""}>${s}</option>`).join("")}</select></div>
          <div class="field"><label>Fecha</label><input type="date" name="fecha" value="${fecha}" data-ctx="asistencia" /></div>
          <div class="field"><label>Categoría</label>
            <select name="categoria" data-ctx="asistencia"><option value="">Todas</option>${Store.CATEGORIAS.map((c) => `<option ${c === categoria ? "selected" : ""}>${c}</option>`).join("")}</select></div>
        </div>
        ${alumnos.length ? `<div class="att-list">${alumnos.map((a) => filaAsistencia(a, yaMarcados.get(a.id) ?? false, false)).join("")}</div>
          <p style="font-size:.76rem;color:var(--muted);margin-bottom:14px;">Marca a quienes asistieron. Los que dejes sin marcar se guardan como "faltó".</p>`
          : `<div class="empty" style="margin:14px 0;">No hay alumnos para esta sede${categoria ? " y categoría" : ""}.</div>`}
        <button class="btn btn-primary btn-sm" type="submit" ${alumnos.length ? "" : "disabled"}>${icon("i-list")} Guardar asistencia</button>
      </form>
    </div>

    <div class="block">
      <div class="block-head"><h3>Sesiones recientes</h3></div>
      <div class="list">
        ${recientes.length ? recientes.map((r) => `
          <div class="row-card">
            <div class="grow"><div class="row-title">${fmtDateLong(r.fecha)} · ${esc(r.sede)}</div>
              <div class="row-sub">${r.presentes} de ${r.total} alumnos asistieron</div></div>
            ${badge(`${Math.round((r.presentes / r.total) * 100)}%`, r.presentes === r.total ? "ok" : "warn")}
          </div>`).join("") : `<div class="empty">Todavía no hay asistencias registradas.</div>`}
      </div>
    </div>`;
}

/* ---------------- hábitos premium (entrenamiento, recuperación, nutrición) ----------------
   Reemplaza lo que antes era "Evidencias": ahora es un add-on pago
   aparte de la mensualidad (ver HABITOS_PREMIUM en planes.js) — solo
   quien lo tiene activo puede subir hábitos nuevos. El dueño lo activa
   a mano desde la ficha del alumno cuando confirma el cobro (ver
   AlumnoDetail / cambiarHabitosPremium). */

// Pide permiso de Apple Salud / Health Connect y trae calorías, pasos,
// sueño (últimos 7 días) y entrenamientos (últimos 30) al alumno indicado.
// Cada tipo de dato va en su propio try/catch: si uno falla (ej. el reloj
// no tiene datos de sueño todavía), los demás se guardan igual.
async function sincronizarAppleSalud(alumnoId) {
  if (!HealthKit) throw new Error("Apple Salud solo está disponible desde la app del celular");
  const disponible = await HealthKit.isAvailable();
  if (!disponible.available) throw new Error("Este dispositivo no tiene Salud/Health Connect disponible");

  await HealthKit.requestAuthorization({ read: ["steps", "calories", "sleep", "workouts", "heartRate"] });

  const hoy = new Date();
  const desde = new Date(hoy.getTime() - 7 * 86400000);
  const diarios = [];
  const fallos = [];

  for (const [hkTipo, tipo] of [["steps", "pasos"], ["calories", "calorias"]]) {
    try {
      const { samples } = await HealthKit.queryAggregated({
        dataType: hkTipo, startDate: desde.toISOString(), endDate: hoy.toISOString(), bucket: "day", aggregation: "sum",
      });
      for (const s of samples) if (s.value) diarios.push({ tipo, fecha: toYMD(new Date(s.startDate)), valor: Math.round(s.value) });
    } catch (err) { console.warn(`No se pudo leer "${hkTipo}" de Salud:`, err); fallos.push(hkTipo); }
  }

  // el sueño no se puede agregar por día directo (ver docs del plugin) — se
  // suma a mano, en minutos, sin contar los tramos "despierto"/"en la cama".
  // La noche cuenta para el día en que uno DESPIERTA: lo que empieza después
  // de las 6 p.m. es del día siguiente. Si se usara el día en que empieza cada
  // tramo, una noche que cruza la medianoche se partiría en dos días y el
  // promedio saldría a la mitad.
  try {
    const noches = Array.from({ length: 7 }, (_, n) => toYMD(new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - n)));
    const inicio = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - 7, 18);
    const { samples } = await HealthKit.readSamples({ dataType: "sleep", startDate: inicio.toISOString(), endDate: hoy.toISOString(), limit: 3000 });
    const porNoche = new Map();
    for (const m of samples) {
      if (m.sleepState === "awake" || m.sleepState === "inBed") continue;
      const ini = new Date(m.startDate).getTime(), fin = new Date(m.endDate).getTime();
      const noche = toYMD(new Date(ini + 6 * 3600000));
      if (noches.includes(noche) && fin > ini) porNoche.set(noche, [...(porNoche.get(noche) || []), [ini, fin]]);
    }
    if (porNoche.size) for (const noche of noches) {
      const minutos = Math.round(minutosSinRepetir(porNoche.get(noche) || []));
      // en 0 solo se guarda para corregir una noche que quedó mal registrada
      if (minutos || Store.datosSaludDe(alumnoId).some((d) => d.tipo === "sueno" && d.fecha === noche)) {
        diarios.push({ tipo: "sueno", fecha: noche, valor: minutos });
      }
    }
  } catch (err) { console.warn("No se pudo leer el sueño de Salud:", err); fallos.push("sleep"); }

  let entrenamientos = [];
  try {
    const desdeEntrenos = new Date(hoy.getTime() - 30 * 86400000);
    const { workouts } = await HealthKit.queryWorkouts({ startDate: desdeEntrenos.toISOString(), endDate: hoy.toISOString(), limit: 50 });
    const guardados = new Map(Store.datosSaludDe(alumnoId).filter((d) => d.tipo === "entrenamiento").map((d) => [d.platformId, d.datos]));
    entrenamientos = workouts.map((w) => {
      const platformId = w.platformId || `${w.startDate}|${w.workoutType}`;
      const datos = { inicio: w.startDate, fin: w.endDate };
      if (w.totalEnergyBurned) datos.kcal = Math.round(w.totalEnergyBurned);
      if (w.totalDistance) datos.metros = Math.round(w.totalDistance);
      if (w.sourceName) datos.origen = w.sourceName;
      const vueltas = (w.workoutEvents || []).filter((v) => v.type === "lap" && v.durationSeconds >= 1);
      if (vueltas.length > 1) datos.vueltas = vueltas.slice(0, 60).map((v) => ({ seg: Math.round(v.durationSeconds), ...(v.distanceMeters ? { metros: Math.round(v.distanceMeters) } : {}) }));
      if (guardados.get(platformId)?.fc) datos.fc = guardados.get(platformId).fc;
      return { fecha: toYMD(new Date(w.startDate)), valor: Math.round(w.duration / 60), detalle: w.workoutType, platformId, datos };
    });
    // el ritmo cardiaco se pide por entrenamiento, y una sola vez: de cuatro en
    // cuatro para no saturar el teléfono
    const sinPulso = entrenamientos.filter((e) => !e.datos.fc && e.datos.fin).slice(0, 20);
    for (let i = 0; i < sinPulso.length; i += 4) {
      await Promise.all(sinPulso.slice(i, i + 4).map(async (e) => {
        try {
          const { samples } = await HealthKit.readSamples({ dataType: "heartRate", startDate: e.datos.inicio, endDate: e.datos.fin, limit: 5000 });
          const fc = resumirPulso(samples, new Date(e.datos.inicio).getTime());
          if (fc) e.datos.fc = fc;
        } catch (err) { console.warn("No se pudo leer el ritmo cardiaco:", err); }
      }));
    }
  } catch (err) { console.warn("No se pudieron leer los entrenamientos de Salud:", err); fallos.push("workouts"); }

  await Store.sincronizarSalud(alumnoId, diarios, entrenamientos);
  return { diarios: diarios.length, entrenamientos: entrenamientos.length, fallos };
}

// minutos cubiertos por los tramos, sin contar dos veces lo que se encima
// (el iPhone y el reloj pueden registrar la misma noche)
function minutosSinRepetir(tramos) {
  let total = 0, hasta = 0;
  for (const [ini, fin] of [...tramos].sort((a, b) => a[0] - b[0])) {
    if (fin > hasta) { total += fin - Math.max(ini, hasta); hasta = fin; }
  }
  return total / 60000;
}

// de cientos de lecturas del reloj a lo que se guarda: promedio, máximo,
// mínimo y una serie de hasta 40 puntos [minuto, latidos] para la gráfica
function resumirPulso(muestras, inicio) {
  const lecturas = muestras.filter((m) => m.value > 0)
    .map((m) => [(new Date(m.startDate).getTime() - inicio) / 60000, m.value]).sort((a, b) => a[0] - b[0]);
  if (!lecturas.length) return null;
  const valores = lecturas.map((l) => l[1]);
  const media = (arr) => Math.round(arr.reduce((t, v) => t + v, 0) / arr.length);
  const paso = Math.max(1, lecturas[lecturas.length - 1][0] / 40);
  const grupos = new Map();
  for (const [min, bpm] of lecturas) {
    const g = Math.floor(Math.max(min, 0) / paso);
    grupos.set(g, [...(grupos.get(g) || []), bpm]);
  }
  return {
    prom: media(valores), max: Math.round(Math.max(...valores)), min: Math.round(Math.min(...valores)),
    serie: [...grupos].map(([g, v]) => [Math.round(g * paso), media(v)]),
  };
}

// resultado de la última sincronización por alumno: se queda escrito en la
// tarjeta porque el aviso (toast) desaparece en menos de 3 segundos. Si el
// permiso está apagado, Apple no da error: solo entrega cero datos.
const estadoSalud = {};
function textoSalud({ diarios, entrenamientos, fallos }) {
  if (fallos.length) return `No se pudo leer: ${fallos.join(", ")}. Llegaron ${diarios} datos diarios y ${entrenamientos} entrenamientos.`;
  if (!diarios && !entrenamientos) return "Apple Salud no entregó datos. Revisa en el iPhone: Configuración → Salud → Acceso a datos y dispositivos → Millán Academy → Activar todo.";
  return `Sincronizado: ${diarios} datos diarios y ${entrenamientos} entrenamientos.`;
}

// nombres de Apple Salud en español; lo que no esté aquí sale como "Entrenamiento"
const NOMBRES_ENTRENO = {
  soccer: "Fútbol", strengthTraining: "Fuerza", traditionalStrengthTraining: "Fuerza", functionalStrengthTraining: "Fuerza funcional",
  weightlifting: "Pesas", coreTraining: "Core", highIntensityIntervalTraining: "Intervalos de alta intensidad", crossTraining: "Entrenamiento cruzado",
  mixedCardio: "Cardio", running: "Carrera", runningTreadmill: "Carrera en caminadora", walking: "Caminata", hiking: "Senderismo",
  cycling: "Bicicleta", bikingStationary: "Bicicleta fija", swimming: "Natación", swimmingPool: "Natación", swimmingOpenWater: "Natación en aguas abiertas",
  elliptical: "Elíptica", rowing: "Remo", rowingMachine: "Remo", stairClimbing: "Escaladora", stairs: "Escaleras", stepTraining: "Step", jumpRope: "Saltar la cuerda",
  yoga: "Yoga", pilates: "Pilates", flexibility: "Flexibilidad", stretching: "Estiramientos", cooldown: "Vuelta a la calma",
  preparationAndRecovery: "Preparación y recuperación", mindAndBody: "Cuerpo y mente", basketball: "Básquetbol", volleyball: "Voleibol",
  handball: "Balonmano", tennis: "Tenis", tableTennis: "Tenis de mesa", baseball: "Béisbol", americanFootball: "Futbol americano", boxing: "Box",
  kickboxing: "Kickboxing", martialArts: "Artes marciales", gymnastics: "Gimnasia", trackAndField: "Atletismo", dance: "Baile", cardioDance: "Baile",
};
const nombreEntreno = (e) => NOMBRES_ENTRENO[e.detalle] || "Entrenamiento";
const horasMin = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`);
const minSeg = (seg) => `${Math.floor(seg / 60)}:${String(Math.round(seg) % 60).padStart(2, "0")}`;
const kilometros = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m} m`);
const horaCorta = (iso) => new Date(iso).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: false });

// lo del reloj ya resumido: últimos 7 días con dato de cada tipo (el 0 de
// sueño es una noche corregida, no una noche sin dormir)
function saludReciente(datos) {
  const ultimos = (tipo) => datos.filter((d) => d.tipo === tipo && d.valor > 0).slice(0, 7);
  const promedio = (arr) => (arr.length ? Math.round(arr.reduce((t, d) => t + d.valor, 0) / arr.length) : null);
  const noches = ultimos("sueno");
  return {
    pasos: promedio(ultimos("pasos")), calorias: promedio(ultimos("calorias")), sueno: promedio(noches), noches,
    entrenos: datos.filter((d) => d.tipo === "entrenamiento")
      .sort((a, b) => (b.datos?.inicio || b.fecha).localeCompare(a.datos?.inicio || a.fecha)),
  };
}

function resumenSalud(datos) {
  const { pasos, calorias, sueno, noches, entrenos } = saludReciente(datos);
  if (pasos === null && calorias === null && sueno === null && !entrenos.length) return "";
  return `
    <div class="block">
      <div class="block-head"><h3>Apple Salud</h3></div>
      <div class="stats">
        ${pasos !== null ? `<div class="card stat"><span class="n">${pasos.toLocaleString("es-MX")}</span><span class="l">Pasos · promedio diario</span></div>` : ""}
        ${calorias !== null ? `<div class="card stat"><span class="n">${calorias}</span><span class="l">Calorías · promedio diario</span></div>` : ""}
        ${sueno !== null ? `<div class="card stat"><span class="n">${horasMin(sueno)}</span><span class="l">Sueño · promedio por noche<br/>Última: ${horasMin(noches[0].valor)}, ${fmtDate(noches[0].fecha)}</span></div>` : ""}
      </div>
      ${entrenos.length ? `
      <p class="row-sub" style="margin-bottom:10px;">Toca un entrenamiento para ver su desglose.</p>
      <div class="list">${entrenos.slice(0, 10).map((e) => entrenoRow(e, noches)).join("")}</div>` : ""}
    </div>`;
}

function entrenoRow(e, noches) {
  const d = e.datos || {};
  const fc = d.fc;
  const ritmo = d.metros >= 500 && /running|walking|hiking/i.test(e.detalle || "") ? (e.valor * 60) / (d.metros / 1000) : null;
  const noche = noches.find((n) => n.fecha === e.fecha);
  const cifras = [
    ["Duración", horasMin(e.valor)],
    d.inicio && ["Horario", `${horaCorta(d.inicio)} a ${horaCorta(d.fin)}`],
    d.kcal && ["Calorías activas", `${d.kcal} kcal`],
    d.metros && ["Distancia", kilometros(d.metros)],
    ritmo && ["Ritmo", `${minSeg(ritmo)} por km`],
    fc && ["Pulso promedio", `${fc.prom} lpm`],
    fc && ["Pulso máximo", `${fc.max} lpm`],
    fc && ["Pulso mínimo", `${fc.min} lpm`],
    noche && ["Sueño de esa noche", horasMin(noche.valor)],
  ].filter(Boolean);
  const conCoach = esAlumno() && coachIaDisponible() && Store.alumno(e.alumnoId)?.coachIa;
  return `
    <details class="entreno">
      <summary><span class="grow"><b class="row-title">${esc(nombreEntreno(e))}</b><span class="row-sub">${fmtDate(e.fecha)} · ${horasMin(e.valor)}</span></span></summary>
      <dl class="entreno-cifras">${cifras.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
      ${fc?.serie.length > 2 ? graficaPulso(fc) : `<p class="row-sub">${!d.inicio
        ? "Este entrenamiento se trajo antes de que existiera el desglose. Vuelve a sincronizar desde la app para completarlo."
        : "Sin pulso registrado. Si entrenaste con reloj, activa Frecuencia cardiaca para Millán Academy en la app Salud y vuelve a sincronizar."}</p>`}
      ${d.vueltas ? `<div class="entreno-vueltas"><b>Vueltas</b><ol>${d.vueltas.map((v) => `<li>${minSeg(v.seg)}${v.metros ? ` · ${kilometros(v.metros)}` : ""}</li>`).join("")}</ol></div>` : ""}
      ${d.origen ? `<p class="row-sub">Registrado con ${esc(d.origen)}</p>` : ""}
      ${conCoach ? `<button type="button" class="btn btn-ghost btn-sm" data-action="entreno-al-coach" data-id="${e.id}">Preguntarle al Coach IA</button>` : ""}
    </details>`;
}

// pulso a lo largo del entrenamiento; al tocarla se lee cada punto
function graficaPulso({ serie, min, max }) {
  const piso = Math.floor(Math.min(min, ...serie.map((p) => p[1])) / 10) * 10, techo = Math.ceil(max / 10) * 10;
  const ultimo = serie[serie.length - 1][0] || 1;
  const x = (m) => ((m / ultimo) * 100).toFixed(2), y = (b) => (100 - ((b - piso) / (techo - piso || 1)) * 100).toFixed(2);
  const linea = serie.map(([m, b], i) => `${i ? "L" : "M"}${x(m)} ${y(b)}`).join("");
  return `
    <figure class="pulso">
      <figcaption>Pulso durante el entrenamiento <output>Toca la gráfica para ver cada minuto</output></figcaption>
      <div class="pulso-caja"><span class="pulso-ejes"><i>${techo}</i><i>${piso}</i></span>
        <div class="pulso-plano" data-serie="${esc(JSON.stringify(serie))}">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="area" d="${linea}L100 100L${x(serie[0][0])} 100Z"/><path class="linea" d="${linea}"/></svg>
          <span class="pulso-guia" hidden></span>
        </div></div>
      <div class="pulso-tiempo"><span>0 min</span><span>${ultimo} min</span></div>
      <details class="pulso-tabla"><summary>Ver los datos</summary><ul>${serie.map(([m, b]) => `<li>Min ${m}: ${b} lpm</li>`).join("")}</ul></details>
    </figure>`;
}
for (const tipo of ["pointermove", "pointerdown"]) document.addEventListener(tipo, (e) => {
  const plano = e.target.closest?.(".pulso-plano");
  if (!plano) return;
  const serie = JSON.parse(plano.dataset.serie), caja = plano.getBoundingClientRect();
  const minuto = ((e.clientX - caja.left) / caja.width) * serie[serie.length - 1][0];
  const [m, bpm] = serie.reduce((a, b) => (Math.abs(b[0] - minuto) < Math.abs(a[0] - minuto) ? b : a));
  const guia = plano.querySelector(".pulso-guia");
  guia.hidden = false;
  guia.style.left = `${(m / serie[serie.length - 1][0]) * 100}%`;
  plano.closest(".pulso").querySelector("output").textContent = `${bpm} lpm en el minuto ${m}`;
});

// un entrenamiento en palabras, para el Coach IA
function entrenoEnTexto(e) {
  const d = e.datos || {};
  return [`${nombreEntreno(e)}, ${fmtDate(e.fecha)}, ${e.valor} min`, d.kcal && `${d.kcal} kcal activas`, d.metros && kilometros(d.metros),
    d.fc && `pulso promedio ${d.fc.prom}, máximo ${d.fc.max} y mínimo ${d.fc.min} lpm`].filter(Boolean).join(", ");
}

/* ---------------- peso y estatura ----------------
   Los anota la familia (o el dueño) y queda el historial. Aquí nunca se
   califican ni se manda el peso al Coach IA: casi todos son menores. */
function PesoEstatura(a) {
  const datos = Store.datosSaludDe(a.id);
  const de = (tipo) => datos.filter((d) => d.tipo === tipo);
  const peso = de("peso"), estatura = de("estatura");
  const puede = esAlumno() || esDueno();
  if (!puede && !peso.length && !estatura.length) return "";
  const num = (v) => v.toLocaleString("es-MX", { maximumFractionDigits: 1 });
  const crecio = estatura.length > 1 ? estatura[0].valor - estatura[estatura.length - 1].valor : 0;
  const historial = [...peso, ...estatura].sort((x, y) => y.fecha.localeCompare(x.fecha));
  return `
    <div class="block">
      <div class="block-head"><h3>Peso y estatura${esAlumno() && Store.alumnos().length > 1 ? ` · ${esc(a.nombre)}` : ""}</h3></div>
      ${historial.length ? `<div class="stats">
        <div class="card stat"><span class="n">${estatura.length ? `${num(estatura[0].valor)} cm` : "—"}</span><span class="l">Estatura${estatura.length ? ` · ${fmtDate(estatura[0].fecha)}` : ""}${crecio > 0 ? `<br/>Creció ${num(crecio)} cm desde ${fmtDateLong(estatura[estatura.length - 1].fecha)}` : ""}</span></div>
        <div class="card stat"><span class="n">${peso.length ? `${num(peso[0].valor)} kg` : "—"}</span><span class="l">Peso${peso.length ? ` · ${fmtDate(peso[0].fecha)}` : ""}</span></div>
      </div>` : ""}
      ${puede ? `
      <form class="card" data-action="guardar-medidas" data-alumno="${a.id}" style="max-width:460px;">
        <div class="field-row">
          <div class="field"><label for="est-${a.id}">Estatura (cm)</label><input id="est-${a.id}" name="estatura" type="number" inputmode="decimal" min="80" max="230" step="0.1" placeholder="Ej. 165" /></div>
          <div class="field"><label for="peso-${a.id}">Peso (kg)</label><input id="peso-${a.id}" name="peso" type="number" inputmode="decimal" min="15" max="180" step="0.1" placeholder="Ej. 55" /></div>
        </div>
        <button class="btn btn-ghost btn-sm" type="submit">Guardar medidas</button>
        <p class="row-sub" style="margin-top:10px;">Los ven ${esAlumno() ? "tu familia" : "la familia"} y los profes. Puedes llenar solo uno.</p>
      </form>` : ""}
      ${historial.length > 2 ? `<details style="margin-top:14px;"><summary class="row-sub" style="cursor:pointer;">Ver historial</summary>
        <div class="list">${historial.map((d) => `<div class="row-card"><div class="grow">${d.tipo === "peso" ? "Peso" : "Estatura"}: ${num(d.valor)} ${d.tipo === "peso" ? "kg" : "cm"}</div><span class="row-sub">${fmtDateLong(d.fecha)}</span></div>`).join("")}</div></details>` : ""}
    </div>`;
}

function Evidencias() {
  const alumnos = Store.alumnos();
  const evidencias = Store.evidencias();
  if (!alumnos.length && esAlumno()) return AlumnoSinAlumno();

  if (esAlumno() && !alumnos.some((a) => a.habitosPremium)) return HabitosUpsell(evidencias);

  if (esStaff()) return HabitosStaff();

  const alumnosPremium = alumnos;
  return `
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:60ch;">
        Hábitos Premium: la prueba de que se hizo lo que el profe pidió en
        <b>entrenamiento</b>, <b>recuperación</b> o <b>nutrición</b>. Queda guardado con
        foto, fecha y comentario para que el profe lo revise.
      </p>
      ${alumnosPremium.map((a) => `${HealthKit ? `
        <div class="card" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px;">
          <div class="grow">
            <div class="row-title" style="font-size:.92rem;">Apple Salud${alumnosPremium.length > 1 ? ` · ${esc(a.nombre)}` : ""}</div>
            <div class="row-sub">Trae sueño, pasos, calorías y entrenamientos con su pulso.</div>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-action="sincronizar-salud" data-alumno="${a.id}">Conectar / sincronizar</button>
          ${estadoSalud[a.id] ? `<div class="row-sub" style="flex-basis:100%;">${esc(estadoSalud[a.id])}</div>` : ""}
        </div>` : ""}
        ${resumenSalud(Store.datosSaludDe(a.id))}
        ${PesoEstatura(a)}`).join("")}
      ${alumnosPremium.length ? `
      <form class="card" data-action="evidencia" style="max-width:460px;">
        <div class="field"><label>Alumno</label>
          <select name="alumnoId" required>${alumnosPremium.map((a) => `<option value="${a.id}">${esc(a.nombre)} · ${esc(a.categoria || "")}</option>`).join("")}</select></div>
        <div class="field"><label>Hábito</label>
          <select name="tipo">${TIPOS_EVIDENCIA.map((t) => `<option>${t}</option>`).join("")}</select>
        </div>
        <div class="field"><label>Comentario</label><textarea name="comentario" placeholder="Ej. Entrenamiento de fuerza, 45 min"></textarea></div>
        ${campoFoto({ etiqueta: "Foto", requerida: true })}
        <button class="btn btn-primary btn-sm" type="submit">${icon("i-task")} Subir hábito</button>
      </form>` : `<div class="empty">Todavía no hay alumnos con Hábitos Premium activo.</div>`}
    </div>

    <div class="block">
      <div class="block-head"><h3>${esAlumno() ? "Mis hábitos" : "Hábitos recientes"}</h3></div>
      <div class="list">
        ${evidencias.length ? evidencias.map(evidenciaRow).join("") : `<div class="empty">Todavía no hay registros.</div>`}
      </div>
    </div>
  `;
}

// Hábitos para el staff: no suben ni pagan nada. Ven qué alumnos suyos
// tienen Hábitos Premium, lo que cada uno fue subiendo, y le dejan su
// comentario a cada registro (el alumno lo ve en su lista).
function HabitosStaff() {
  const conPlan = misAlumnos().filter((a) => a.habitosPremium);
  const ids = new Set(misAlumnos().map((a) => a.id));
  const evidencias = Store.evidencias().filter((e) => esDueno() || ids.has(e.alumnoId));
  const sinRevisar = evidencias.filter((e) => !e.feedback).length;
  return `
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:62ch;">
        Hábitos Premium es un extra que contratan los alumnos; a ti no te cuesta nada.
        Aquí ves quiénes de ${esDueno() ? "la academia" : "tus alumnos"} lo tienen y lo que van subiendo de
        <b>entrenamiento</b>, <b>recuperación</b> y <b>nutrición</b>, para que les dejes tu comentario.
      </p>
      <div class="stats">
        <div class="card stat"><span class="n">${conPlan.length}</span><span class="l">Alumnos con Hábitos Premium</span></div>
        <div class="card stat"><span class="n">${sinRevisar}</span><span class="l">Registros sin comentar</span></div>
      </div>
      ${conPlan.length ? `
      <div class="list">
        ${conPlan.map((a) => {
          const suyos = evidencias.filter((e) => e.alumnoId === a.id);
          return `<a class="row-card" href="#/alumnos/${a.id}">
            <div class="avatar-sm">${esc(a.avatar)}</div>
            <div class="grow"><div class="row-title">${esc(a.nombre)}</div>
              <div class="row-sub">${suyos.length ? `${suyos.length} registro${suyos.length > 1 ? "s" : ""} · último ${fmtDate(suyos[0].fecha)}` : "Todavía no sube nada"}</div></div>
            ${badge("Premium", "ok")}
          </a>`;
        }).join("")}
      </div>` : `<div class="empty">Todavía no hay alumnos con Hábitos Premium activo.</div>`}
    </div>

    <div class="block">
      <div class="block-head"><h3>Lo que han subido</h3></div>
      <div class="list">
        ${evidencias.length ? evidencias.map(evidenciaRow).join("") : `<div class="empty">Todavía no hay registros.</div>`}
      </div>
    </div>`;
}

// Dentro de la app de iPhone no se muestra ni el precio ni el botón de pago
// de Hábitos Premium (ni un link a donde pagarlo): es una función digital
// de la app, y Apple solo deja cobrar esas con su propio sistema de pagos —
// rechaza la app si ve un cobro externo o una invitación a pagar en otro
// lado. En la web y en Android se sigue cobrando con Mercado Pago.
const EN_APP_IPHONE = window.Capacitor?.getPlatform?.() === "ios";

// Los dos extras (Hábitos Premium y Coach IA): qué tiene activo cada alumno
// de la cuenta, hasta cuándo, y los botones para pagar con Mercado Pago
// (ver EXTRAS en planes.js). En el iPhone solo se muestra el estado.
function ExtrasOferta() {
  const alumnos = Store.alumnos();
  if (!alumnos.length) return "";
  const estado = (activo, vence) => activo
    ? badge(vence ? `Activo hasta el ${fmtDateLong(vence)}` : "Activo", "ok")
    : badge("No activo", "muted");
  const boton = (a, id, texto, principal) => `
    <button type="button" class="btn ${principal ? "btn-primary" : "btn-ghost"} btn-sm" data-action="pagar-extra"
      data-alumno="${a.id}" data-extra="${id}">${texto} · ${fmtMXN(EXTRAS[id].precio)}</button>`;
  return `
    <div class="block">
      <div class="card" style="max-width:620px;">
        <div class="row-title" style="font-size:1.05rem;">Extras: Hábitos Premium y Coach IA</div>
        <p style="font-size:.86rem;color:var(--ink-soft);margin:10px 0 6px;max-width:58ch;">
          <b>Hábitos Premium</b>: subes tu entrenamiento, recuperación y nutrición y tu profe te los revisa.
          <b>Coach IA</b>: tu entrenador de técnica con IA; le preguntas, te arma rutinas y revisa tus videos.
        </p>
        ${EN_APP_IPHONE ? "" : `<p style="font-size:.82rem;color:var(--muted);margin-bottom:14px;">
          ${fmtMXN(EXTRAS.habitos.precio)} al mes cada uno, o <b>${fmtMXN(EXTRAS.ambos.precio)} al mes los dos</b>. Aparte de tu mensualidad.</p>`}
        ${alumnos.map((a) => {
          const h = a.habitosPremium, c = a.coachIa;
          const botones = EN_APP_IPHONE ? [] : !h && !c
            ? [boton(a, "ambos", "Los dos", true), boton(a, "habitos", "Solo Hábitos"), boton(a, "coach", "Solo Coach IA")]
            : h && !c ? [boton(a, "sumar-coach", "Sumar Coach IA", true), ...(a.habitosVence ? [boton(a, "habitos", "Renovar Hábitos")] : [])]
            : !h && c ? [boton(a, "sumar-habitos", "Sumar Hábitos", true), ...(a.coachIaVence ? [boton(a, "coach", "Renovar Coach IA")] : [])]
            : a.habitosVence || a.coachIaVence ? [boton(a, "ambos", "Renovar los dos", true)] : [];
          return `
          <div style="border-top:1px solid var(--line);padding-top:12px;margin-top:12px;">
            ${alumnos.length > 1 ? `<div class="row-title" style="font-size:.92rem;margin-bottom:6px;">${esc(a.nombre)}</div>` : ""}
            <div class="row-sub" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
              Hábitos Premium ${estado(h, a.habitosVence)} · Coach IA ${estado(c, a.coachIaVence)}
            </div>
            ${(h && !c) || (!h && c) ? `<p style="font-size:.76rem;color:var(--muted);margin-bottom:8px;">Sumar el otro cuesta solo la diferencia y te queda con la misma fecha de vencimiento.</p>` : ""}
            ${botones.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap;">${botones.join("")}</div>` : ""}
          </div>`;
        }).join("")}
        ${EN_APP_IPHONE ? "" : `<p style="font-size:.72rem;color:var(--muted);margin-top:12px;">Se paga con Mercado Pago, un mes a la vez, y se activa solo en cuanto se aprueba el pago.</p>`}
      </div>
    </div>`;
}

function HabitosUpsell(evidencias) {
  return `
    ${ExtrasOferta()}
    ${evidencias.length ? `
    <div class="block">
      <div class="block-head"><h3>Mis hábitos (de antes de Hábitos Premium)</h3></div>
      <div class="list">${evidencias.map(evidenciaRow).join("")}</div>
    </div>` : ""}
  `;
}

function evidenciaRow(e) {
  const tipoKind = e.tipo === "Entrenamiento" ? "ok" : e.tipo === "Nutrición" ? "warn" : "muted";
  return `
    <div class="row-card">
      ${e.fotoUrl
        ? `<img src="${e.fotoUrl}" alt="" style="width:48px;height:48px;border-radius:9px;object-fit:cover;flex:none;border:1px solid var(--line);" />`
        : `<div class="avatar-sm">${esc(e.alumnoNombre.slice(0, 2).toUpperCase())}</div>`}
      <div class="grow">
        <div class="row-title">${esc(e.alumnoNombre)}</div>
        ${e.comentario ? `<div class="row-sub" style="margin-top:2px;">${esc(e.comentario)}</div>` : ""}
        <div class="row-sub" style="margin-top:2px;">${fmtDate(e.fecha)}</div>
        ${e.feedback ? `<div class="habito-feedback"><b>${esc(e.feedbackAutor || "Tu profe")}:</b> ${esc(e.feedback)}</div>` : ""}
        ${esStaff() ? `
        <form data-action="comentar-habito" data-id="${e.id}" class="habito-comentar">
          <input name="feedback" required autocomplete="off" placeholder="${e.feedback ? "Cambiar tu comentario…" : "Déjale tu comentario…"}" />
          <button class="btn btn-ghost btn-sm" type="submit">${e.feedback ? "Actualizar" : "Comentar"}</button>
        </form>` : ""}
      </div>
      ${badge(e.tipo, tipoKind)}
    </div>`;
}

async function handleEvidencia(form) {
  const alumnoId = form.elements.alumnoId.value;
  const alumno = Store.alumno(alumnoId);
  const tipo = form.elements.tipo.value;
  const comentario = form.elements.comentario.value.trim();
  const file = form.elements.foto.files[0];
  if (!alumno || !file) return;
  form.querySelector("button[type=submit]").disabled = true;

  try {
    const fotoBlob = await resizeImage(file, 1280, 0.8);
    await Store.addEvidencia({ alumnoId, alumnoNombre: alumno.nombre, tipo, comentario, fotoBlob });
    toast("Hábito subido");
  } catch (err) {
    toast(errMsg(err));
  }
  render();
}

/* ---------------- coach IA ---------------- */

// En la app nativa solo aparece en los binarios que ya lo traen de fábrica
// (los que pasan por revisión con la 1.3): Apple no permite estrenar una
// función grande por actualización en vivo, hay que declarar en App Privacy
// el envío de datos a un tercero, y grabar video desde la app necesita el
// permiso de micrófono en el Info.plist. Esa versión es la primera que trae
// el plugin Clipboard (lo usa "Copiar"), así que se reconoce por él: a las
// apps anteriores, que reciben este código por Capgo, no les aparece.
const ES_APP_NATIVA = !!window.Capacitor?.isNativePlatform?.();
const Portapapeles = ES_APP_NATIVA && window.Capacitor.isPluginAvailable?.("Clipboard")
  ? window.Capacitor.registerPlugin("Clipboard") : null;
const COACH_IA_EN_APP = !!Portapapeles;
const SEGUNDOS_MAX_VIDEO = 60;
const FOTOGRAMAS_POR_VIDEO = 8;
const COACH_MAX_MENSAJES = 20;   // los últimos turnos que se mandan como contexto
const COACH_MAX_GUARDADAS = 30;

const COACH_SUGERENCIAS = [
  { titulo: "Analizar mi video", texto: "Analiza la técnica en este video y dime qué corregir primero.", adjuntar: true },
  { titulo: "Plan de una semana", texto: "Hazme un plan de entrenamiento de una semana para portero. Pregúntame primero lo que necesites saber." },
  { titulo: "Mejorar una técnica", texto: "Quiero mejorar mis salidas en centros. ¿Por dónde empiezo?" },
  { titulo: "Antes del partido", texto: "Dame una rutina de calentamiento de portero para antes de un partido." },
];

const COACH_DESCANSO = { titulo: "Mi descanso", texto: "¿Cómo dormí estos días y cómo ajusto mi entrenamiento de esta semana?" };

function coachIaDisponible() {
  if (ES_APP_NATIVA && !COACH_IA_EN_APP) return false;
  return esStaff() || Store.alumnos().some((a) => a.coachIa);
}
// En el menú también aparece para quien no lo tiene, con la oferta para
// pagarlo — menos en el iPhone, donde no se puede invitar a pagar afuera.
function coachIaEnMenu() {
  if (coachIaDisponible()) return true;
  if (ES_APP_NATIVA && !COACH_IA_EN_APP) return false;
  return esAlumno() && !EN_APP_IPHONE && Store.alumnos().length > 0;
}

// Las conversaciones se guardan solo en este dispositivo (texto, sin imágenes):
// la academia no las recibe. Los fotogramas viven en memoria mientras la
// pantalla siga abierta, para poder hacer preguntas de seguimiento sobre el video.
const coachIa = {
  convs: null, duenoId: null, activaId: null, fotos: {},
  borrador: "", archivo: null, permisoVideo: false,
  enviando: false, estado: "", parcial: "", restantes: null, listaAbierta: false, menuAdjuntar: false,
};

function coachClave(tipo) { return `ma_coach_${tipo}_${perfil?.id}`; }
function coachLeer(tipo, porDefecto) {
  try { return JSON.parse(localStorage.getItem(coachClave(tipo))) ?? porDefecto; } catch { return porDefecto; }
}
function coachEscribir(tipo, valor) {
  try { localStorage.setItem(coachClave(tipo), JSON.stringify(valor)); } catch { /* sin espacio o bloqueado: sigue en memoria */ }
}
function coachConvs() {
  if (coachIa.duenoId !== perfil?.id) {
    Object.assign(coachIa, { convs: coachLeer("convs", []), duenoId: perfil?.id, activaId: null, fotos: {}, borrador: "", archivo: null, restantes: null });
  }
  return coachIa.convs;
}
function coachGuardar() {
  coachIa.convs = coachIa.convs.filter((c) => c.mensajes.length)
    .sort((a, b) => b.actualizada - a.actualizada).slice(0, COACH_MAX_GUARDADAS);
  coachEscribir("convs", coachIa.convs);
}
function coachActiva() { return coachConvs().find((c) => c.id === coachIa.activaId) || null; }
function coachNueva() {
  coachIa.activaId = null;
  coachIa.borrador = "";
  coachIa.archivo = null;
  coachIa.permisoVideo = false;
  coachIa.listaAbierta = false;
  coachIa.menuAdjuntar = false;
}

// En la computadora basta un selector de archivos. En la app del teléfono,
// el WebView de Android sin "capture" solo abre la galería (y con "capture"
// solo la cámara), así que se ofrecen las tres opciones por separado.
function coachAdjuntarHtml() {
  if (!ES_APP_NATIVA) {
    return `<label class="coach-adjuntar" aria-label="Adjuntar video o foto">
      ${icon("i-plus")}
      <input type="file" id="coachArchivo" data-coach-archivo accept="video/*,image/*" hidden />
    </label>`;
  }
  const opcion = (id, texto, attrs) => `<label class="coach-opcion">${texto}<input type="file" id="${id}" data-coach-archivo ${attrs} hidden /></label>`;
  return `<div class="coach-adjuntar-app">
    <button type="button" class="coach-adjuntar" data-coach="menu-adjuntar" aria-label="Adjuntar video o foto" aria-expanded="${coachIa.menuAdjuntar}">${icon(coachIa.menuAdjuntar ? "i-x" : "i-plus")}</button>
    ${coachIa.menuAdjuntar ? `<div class="coach-menu-adjuntar">
      ${opcion("coachArchivo", "Elegir de la galería", 'accept="video/*,image/*"')}
      ${opcion("coachGrabar", "Grabar video", 'accept="video/*" capture="environment"')}
      ${opcion("coachFoto", "Tomar foto", 'accept="image/*" capture="environment"')}
    </div>` : ""}
  </div>`;
}

function coachMensajeHtml(m, i) {
  if (m.role === "user") {
    return `<div class="coach-msg yo">
      ${m.adjunto ? `<div class="coach-adjunto">${icon("i-play")} ${esc(m.adjunto)}</div>` : ""}
      ${m.content ? `<div>${esc(m.content)}</div>` : ""}
    </div>`;
  }
  return `<div class="coach-msg ia">
    <div>${esc(m.content)}</div>
    <button type="button" class="coach-copiar" data-coach="copiar" data-i="${i}">Copiar</button>
  </div>`;
}

// Sueño, actividad y entrenamientos del reloj para el Coach IA. Apagado hasta
// que la familia lo prende (son datos de salud, casi siempre de un menor, que
// salen a Anthropic); el staff no puede mandarlos. Sin nombre, peso ni estatura.
function coachAlumnosConSalud() {
  if (!esAlumno()) return [];
  return Store.alumnos().filter((a) => a.coachIa && Store.datosSaludDe(a.id).some((d) => d.valor > 0 && !["peso", "estatura"].includes(d.tipo)));
}
// por qué no sale la casilla de Apple Salud, en vez de esconderla sin decir nada
function coachSaludFalta() {
  if (esStaff()) return `<p class="coach-nota">El Coach IA solo lee el sueño y los entrenamientos desde la cuenta del alumno o de su familia.</p>`;
  if (!Store.alumnos().some((a) => a.coachIa && a.habitosPremium)) return "";
  return `<p class="coach-nota">¿Quieres que tome en cuenta tu sueño y tus entrenamientos? En la app del teléfono, entra a <a href="#/evidencias" style="color:var(--accent-2)">Hábitos</a> y toca "Conectar / sincronizar". Después aparece aquí la casilla para activarlo.</p>`;
}
function coachAlumnoSalud() {
  const id = coachLeer("salud", null);
  return coachAlumnosConSalud().find((a) => a.id === id) || null;
}
function coachSaludTexto() {
  const a = coachAlumnoSalud();
  if (!a) return "";
  const r = saludReciente(Store.datosSaludDe(a.id));
  return [
    `Hoy es ${fmtDate(new Date())}.`,
    r.noches.length && `Sueño por noche (día en que despertó): ${r.noches.map((n) => `${fmtDate(n.fecha)} ${horasMin(n.valor)}`).join("; ")}. Promedio ${horasMin(r.sueno)}.`,
    r.pasos !== null && `Pasos, promedio diario: ${r.pasos}.`,
    r.calorias !== null && `Calorías activas, promedio diario: ${r.calorias}.`,
    r.entrenos.length && `Últimos entrenamientos:\n${r.entrenos.slice(0, 8).map((e) => `- ${entrenoEnTexto(e)}`).join("\n")}`,
  ].filter(Boolean).join("\n");
}

function CoachIA() {
  if (!coachIaDisponible()) return coachIaEnMenu() ? ExtrasOferta() : `<div class="empty">Coach IA no está disponible para esta cuenta.</div>`;
  const convs = coachConvs();
  const conv = coachActiva();
  const mensajes = conv?.mensajes || [];
  const permiso = coachLeer("permiso", false);
  const conSalud = coachAlumnosConSalud(), saludDe = coachAlumnoSalud();
  const sugerencias = saludDe ? [COACH_DESCANSO, ...COACH_SUGERENCIAS] : COACH_SUGERENCIAS;
  return `
    <div class="coach ${coachIa.listaAbierta ? "lista-abierta" : ""}">
      <aside class="coach-lista">
        <button type="button" class="btn btn-primary btn-sm" data-coach="nueva">${icon("i-plus")} Nueva conversación</button>
        <div class="coach-convs">
          ${convs.length ? convs.map((c) => `
            <div class="coach-conv ${c.id === coachIa.activaId ? "on" : ""}">
              <button type="button" class="coach-conv-abrir" data-coach="abrir" data-id="${c.id}">${esc(c.titulo)}</button>
              <button type="button" class="coach-conv-borrar" data-coach="borrar" data-id="${c.id}" aria-label="Borrar conversación">${icon("i-x")}</button>
            </div>`).join("") : `<p class="coach-nota">Tus conversaciones aparecerán aquí. Se guardan solo en este dispositivo.</p>`}
        </div>
      </aside>

      <section class="coach-chat">
        <div class="coach-barra">
          <button type="button" class="btn btn-ghost btn-sm" data-coach="lista">${icon("i-list")} Conversaciones${convs.length ? ` (${convs.length})` : ""}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-coach="nueva">${icon("i-plus")} Nueva</button>
        </div>

        <div class="coach-mensajes" id="coachMensajes">
          ${mensajes.length || coachIa.enviando ? "" : `
            <div class="coach-inicio">
              <h3>¿Qué quieres mejorar hoy?</h3>
              <p class="coach-nota">Pregunta lo que sea de técnica o entrenamiento, o sube un video de una jugada. Complementa a tu profe, no lo sustituye.</p>
              <div class="coach-sugerencias">
                ${sugerencias.map((s) => `<button type="button" data-coach="sugerencia" data-i="${COACH_SUGERENCIAS.indexOf(s)}"><b>${esc(s.titulo)}</b><span>${esc(s.texto)}</span></button>`).join("")}
              </div>
            </div>`}
          ${mensajes.map(coachMensajeHtml).join("")}
          ${coachIa.enviando ? `<div class="coach-msg ia"><div id="coachParcial">${esc(coachIa.parcial)}</div><div class="coach-pensando" id="coachEstado">${esc(coachIa.parcial ? "" : coachIa.estado)}</div></div>` : ""}
          <div id="coachFin"></div>
        </div>

        ${permiso ? `
        <form class="coach-escribir" data-action="coach-ia">
          ${coachIa.archivo ? `
            <div class="coach-archivo">
              <span>${icon("i-play")} ${esc(coachNombreArchivo(coachIa.archivo))}</span>
              <button type="button" data-coach="quitar-archivo" aria-label="Quitar archivo">${icon("i-x")}</button>
            </div>
            <label class="coach-permiso">
              <input type="checkbox" name="permisoVideo" ${coachIa.permisoVideo ? "checked" : ""} required />
              <span>Si sale un menor, soy su papá o mamá o tengo su permiso.</span>
            </label>` : ""}
          ${conSalud.map((a) => `
            <label class="coach-permiso">
              <input type="checkbox" data-coach-salud="${a.id}" ${saludDe?.id === a.id ? "checked" : ""} />
              <span>Tomar en cuenta el sueño, la actividad y los entrenamientos${conSalud.length > 1 ? ` de ${esc(a.nombre)}` : ""} de Apple Salud. Se envían a Anthropic con cada pregunta.</span>
            </label>`).join("") || coachSaludFalta()}
          <div class="coach-fila">
            ${coachAdjuntarHtml()}
            <textarea name="pregunta" id="coachTexto" rows="1" maxlength="2000" placeholder="${mensajes.length ? "Pregunta algo más…" : "Escribe tu pregunta…"}">${esc(coachIa.borrador)}</textarea>
            <button class="btn btn-primary btn-sm" type="submit" ${coachIa.enviando ? "disabled" : ""}>Enviar</button>
          </div>
          <p class="coach-nota">La IA puede equivocarse: confírmalo con tu profe.${coachIa.restantes !== null ? ` Te quedan ${coachIa.restantes} consultas hoy.` : ""}</p>
        </form>` : `
        <div class="card coach-acepto">
          <p>Coach IA envía tus preguntas, y las imágenes que elijas de un video o foto, a <b>Anthropic</b>, la empresa de la IA Claude, para generar la respuesta. La academia no las guarda. <a href="https://millanacademy.com/privacidad/#coach-ia" target="_blank" rel="noopener">Más información</a>.</p>
          <button type="button" class="btn btn-primary btn-sm" data-coach="aceptar">Acepto, empezar</button>
        </div>`}
      </section>
    </div>`;
}

function coachAjustarTexto(el = document.getElementById("coachTexto")) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight + 2, 160)}px`;
}

function coachBajar() {
  requestAnimationFrame(() => {
    coachAjustarTexto();
    document.getElementById("coachFin")?.scrollIntoView({ block: "end" });
  });
}

// Saca imágenes del video aquí mismo: el video completo nunca sale del dispositivo.
function fotogramasDeVideo(file) {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    const fallar = (mensaje) => { clearTimeout(vigilante); URL.revokeObjectURL(url); reject(new Error(mensaje)); };
    const NO_SE_PUDO = "No pudimos leer ese video. Prueba con otro formato, como MP4.";
    const vigilante = setTimeout(() => fallar(NO_SE_PUDO), 20000);

    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.onerror = () => fallar(NO_SE_PUDO);
    // Safari en iPhone (y el WebView de la app) a veces no carga ningún
    // cuadro hasta que el video se reproduce: con loadedmetadata basta para
    // empezar, y un play/pause en silencio lo destraba antes de buscar cuadros.
    let empezado = false;
    video.onloadedmetadata = video.onloadeddata = async () => {
      if (empezado) return;
      empezado = true;
      if (video.readyState < 2) {
        try { await video.play(); video.pause(); } catch { /* sin permiso para reproducir: se intenta igual */ }
      }
      const dur = video.duration;
      if (!Number.isFinite(dur) || dur <= 0) return fallar(NO_SE_PUDO);
      if (dur > SEGUNDOS_MAX_VIDEO) return fallar(`El video dura ${Math.round(dur)} segundos. Recórtalo a ${SEGUNDOS_MAX_VIDEO} o menos, solo con la jugada.`);
      const escala = Math.min(1, 768 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * escala);
      canvas.height = Math.round(video.videoHeight * escala);
      const ctx = canvas.getContext("2d");
      const salida = [];
      try {
        for (let i = 0; i < FOTOGRAMAS_POR_VIDEO; i++) {
          await new Promise((listo) => { video.onseeked = listo; video.currentTime = dur * (i + 0.5) / FOTOGRAMAS_POR_VIDEO; });
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          salida.push(canvas.toDataURL("image/jpeg", 0.7).split(",")[1]);
        }
      } catch {
        return fallar(NO_SE_PUDO);
      }
      clearTimeout(vigilante);
      URL.revokeObjectURL(url);
      resolve(salida);
    };
    video.src = url;
    video.load();
  });
}

// En Android, lo que viene de algunas galerías o de la cámara llega sin tipo:
// se adivina por la extensión.
function coachEsImagen(file) {
  if (file.type) return file.type.startsWith("image/");
  return /\.(jpe?g|png|gif|webp|heic|heif)$/i.test(file.name || "");
}
function coachNombreArchivo(file) {
  return file.name || (coachEsImagen(file) ? "Foto" : "Video");
}

async function coachImagenes(file) {
  if (coachEsImagen(file)) {
    try { return [await blobABase64(await resizeImage(file, 768, 0.7))]; }
    catch { throw new Error("No pudimos leer esa foto. Prueba con otra, en JPG o PNG."); }
  }
  return fotogramasDeVideo(file);
}

// Los últimos turnos, empezando siempre con un mensaje del usuario. Las
// imágenes solo viajan si su mensaje sigue dentro de esos turnos.
function coachPeticion(conv, fotos) {
  let desde = Math.max(conv.mensajes.length - COACH_MAX_MENSAJES, 0);
  if (conv.mensajes[desde]?.role !== "user") desde++;
  const mensajes = conv.mensajes.slice(desde).map((m) => ({ role: m.role, content: m.content }));
  const videoEn = fotos && fotos.indice >= desde ? fotos.indice - desde : -1;
  return { mensajes, videoEn, fotogramas: videoEn >= 0 ? fotos.fotogramas : [] };
}

// Va pintando la respuesta conforme llega. La función manda una línea JSON
// por pedazo: {"t":"texto"}, y al final {"fin":true,"restantes":n} o {"error":"…"}.
async function coachLeerRespuesta(res, alTexto) {
  if (!res.ok || !res.body) {
    const cuerpo = await res.json().catch(() => null);
    throw new Error(cuerpo?.message || "El Coach IA no está disponible ahora. Intenta más tarde.");
  }
  const lector = res.body.getReader();
  const decodificador = new TextDecoder();
  let resto = "", fin = null;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    resto += decodificador.decode(value, { stream: true });
    const lineas = resto.split("\n");
    resto = lineas.pop();
    for (const linea of lineas) {
      if (!linea.trim()) continue;
      const dato = JSON.parse(linea);
      if (dato.error) throw new Error(dato.error);
      if (dato.t) alTexto(dato.t);
      if (dato.fin) fin = dato;
    }
  }
  if (!fin) throw new Error("Se cortó la conexión. Intenta de nuevo.");
  return fin;
}

async function handleCoachIa(form) {
  if (coachIa.enviando) return;
  const pregunta = form.elements.pregunta.value.trim();
  const file = coachIa.archivo;
  if (!pregunta && !file) return toast("Escribe una pregunta o adjunta un video.");

  coachConvs();
  let conv = coachActiva();
  const eraNueva = !conv;
  if (!conv) {
    conv = { id: String(Date.now()), titulo: "", mensajes: [], actualizada: Date.now() };
    coachIa.convs.unshift(conv);
    coachIa.activaId = conv.id;
  }
  coachIa.enviando = true;
  coachIa.parcial = "";
  coachIa.estado = file ? (coachEsImagen(file) ? "Revisando la foto…" : "Revisando el video…") : "Pensando…";
  coachIa.borrador = "";
  coachIa.menuAdjuntar = false;
  conv.mensajes.push({ role: "user", content: pregunta, ...(file ? { adjunto: coachNombreArchivo(file) } : {}) });
  render();
  coachBajar();

  const indice = conv.mensajes.length - 1;
  try {
    let fotos = coachIa.fotos[conv.id];
    if (file) fotos = { fotogramas: await coachImagenes(file), indice };
    coachIa.estado = "Pensando…";
    const estado = document.getElementById("coachEstado");
    if (estado) estado.textContent = coachIa.estado;

    const { data: { session } } = await sb.auth.getSession();
    const res = await fetch(`${SUPABASE_URL}/functions/v1/coach-ia`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session?.access_token}`, apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ ...coachPeticion(conv, fotos), salud: coachSaludTexto() }),
    });
    const fin = await coachLeerRespuesta(res, (texto) => {
      coachIa.parcial += texto;
      const parcial = document.getElementById("coachParcial");
      if (parcial) parcial.textContent = coachIa.parcial;
      const pensando = document.getElementById("coachEstado");
      if (pensando) pensando.textContent = "";
      coachBajar();
    });

    conv.mensajes.push({ role: "assistant", content: coachIa.parcial });
    conv.actualizada = Date.now();
    if (!conv.titulo) conv.titulo = (pregunta || `${file && coachEsImagen(file) ? "Foto" : "Video"}: ${file ? coachNombreArchivo(file) : ""}`).slice(0, 50);
    if (fotos) coachIa.fotos[conv.id] = fotos;
    coachIa.restantes = fin.restantes ?? coachIa.restantes;
    coachIa.archivo = null;
    coachIa.permisoVideo = false;
    coachGuardar();
  } catch (err) {
    // no se manda a medias: la pregunta regresa a la caja para volver a intentar
    conv.mensajes.pop();
    coachIa.borrador = pregunta;
    if (eraNueva) { coachIa.convs = coachIa.convs.filter((c) => c !== conv); coachIa.activaId = null; }
    toast(err?.message || "No se pudo completar. Intenta de nuevo.");
  } finally {
    coachIa.enviando = false;
    coachIa.parcial = "";
    render();
    coachBajar();
  }
}

// En la app, el portapapeles del navegador no siempre está permitido dentro
// del WebView: se usa el plugin nativo, y si no, el método viejo.
async function coachCopiar(texto) {
  try {
    if (Portapapeles) await Portapapeles.write({ string: texto });
    else await navigator.clipboard.writeText(texto);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = texto;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* sin soporte */ }
    area.remove();
    return ok;
  }
}

document.addEventListener("click", async (e) => {
  const boton = e.target.closest("[data-coach]");
  if (!boton) return;
  const accion = boton.dataset.coach;
  if (accion === "aceptar") coachEscribir("permiso", true);
  if (accion === "nueva" && !coachIa.enviando) coachNueva();
  if (accion === "lista") coachIa.listaAbierta = !coachIa.listaAbierta;
  if (accion === "menu-adjuntar") coachIa.menuAdjuntar = !coachIa.menuAdjuntar;
  if (accion === "abrir" && !coachIa.enviando) {
    coachIa.activaId = boton.dataset.id;
    coachIa.listaAbierta = false;
    coachIa.borrador = "";
    coachIa.archivo = null;
  }
  if (accion === "borrar" && !coachIa.enviando) {
    if (!confirm("¿Borrar esta conversación?")) return;
    const id = boton.dataset.id;
    coachIa.convs = coachIa.convs.filter((c) => c.id !== id);
    delete coachIa.fotos[id];
    if (coachIa.activaId === id) coachIa.activaId = null;
    coachGuardar();
  }
  if (accion === "quitar-archivo") { coachIa.archivo = null; coachIa.permisoVideo = false; }
  if (accion === "sugerencia") {
    const s = COACH_SUGERENCIAS[boton.dataset.i] || COACH_DESCANSO;
    coachIa.borrador = s.texto;
    render();
    coachAjustarTexto();
    if (s.adjuntar && ES_APP_NATIVA) { coachIa.menuAdjuntar = true; render(); }
    else if (s.adjuntar) document.getElementById("coachArchivo")?.click();
    else document.getElementById("coachTexto")?.focus();
    return;
  }
  if (accion === "copiar") {
    const m = coachActiva()?.mensajes[boton.dataset.i];
    if (!m) return;
    toast(await coachCopiar(m.content) ? "Copiado" : "No se pudo copiar");
    return;
  }
  render();
  if (accion === "abrir") coachBajar();
});

// lo que se está escribiendo sobrevive si la pantalla se redibuja
document.addEventListener("input", (e) => {
  if (e.target.id !== "coachTexto") return;
  coachIa.borrador = e.target.value;
  coachAjustarTexto(e.target);
});
document.addEventListener("change", (e) => {
  if (e.target.name === "permisoVideo") coachIa.permisoVideo = e.target.checked;
  if (e.target.dataset?.coachSalud) {
    coachEscribir("salud", e.target.checked ? e.target.dataset.coachSalud : null);
    render();
  }
  if (e.target.matches("[data-coach-archivo]") && e.target.files[0]) {
    coachIa.archivo = e.target.files[0];
    coachIa.menuAdjuntar = false;
    render();
  }
});
// en computadora, Enter envía y Shift+Enter hace salto de línea
document.addEventListener("keydown", (e) => {
  if (e.target.id !== "coachTexto" || e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  if (window.matchMedia("(max-width:900px)").matches) return;
  e.preventDefault();
  e.target.form?.requestSubmit();
});

/* ---------------- alumnos ---------------- */

function AlumnosList() {
  const alumnos = misAlumnos();
  const coaches = Store.coaches();
  const deBaja = esDueno() ? Store.alumnosDeBaja() : [];
  return `
    ${esDueno() ? `
    <div class="block">
      <details class="card panel">
        <summary class="plegable">
          Agregar alumno
        </summary>
        <form data-action="add-alumno" style="margin-top:18px;">
          <div class="field-row">
            <div class="field"><label>Nombre</label><input name="nombre" required placeholder="Nombre y apellido" /></div>
            <div class="field"><label>Categoría</label>
              <select name="categoria">${Store.CATEGORIAS.map((c) => `<option>${c}</option>`).join("")}</select>
            </div>
          </div>
          <div class="field-row">
            <div class="field"><label>Sede(s) de entrenamiento</label>
              <div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:8px;">
                ${Store.SEDES.map((s) => `<label style="display:flex;align-items:center;gap:6px;font-weight:400;"><input type="checkbox" name="sedes" value="${esc(s)}" /> ${esc(s)}</label>`).join("")}
              </div>
            </div>
            <div class="field"><label>Profe a cargo</label>
              <select name="coachId"><option value="">Sin asignar</option>${coaches.map((c) => `<option value="${c.id}">${esc(c.nombre)}</option>`).join("")}</select>
            </div>
          </div>
          <div class="field-row">
            <div class="field"><label>Teléfono (alumno o papá/mamá)</label><input name="telefono" placeholder="+52 55 0000 0000" /></div>
            <div class="field"><label>Correo (alumno o papá/mamá)</label><input name="correo" type="email" placeholder="correo@ejemplo.com" /></div>
          </div>
          <div class="field"><label>Moneda en la que paga</label>
            <select name="moneda"><option value="MXN">MXN — paga desde México</option><option value="USD">USD — alumno internacional (Stripe/PayPal)</option></select>
          </div>
          <div class="field"><label>Talla de playera</label>
            <select name="tallaPlayera">${Store.TALLAS.map((t) => `<option>${t}</option>`).join("")}</select>
          </div>
          <div class="field">
            <label>Método de alta</label>
            <select name="metodoAlta" onchange="this.closest('form').querySelector('.pago-extra').hidden = (this.value !== 'Transferencia')">
              <option value="">Sin pago registrado (paga después por Mercado Pago)</option>
              <option value="Transferencia">Ya pagó por transferencia — activar cuenta</option>
            </select>
          </div>
          <div class="field-row pago-extra" hidden>
            <div class="field"><label>Periodicidad</label>
              <select name="periodicidad"><option value="mensual">Mensual</option><option value="6meses">6 meses</option><option value="anual">Anual</option></select>
            </div>
            <div class="field"><label>Monto recibido</label>
              <input name="monto" type="number" min="0" step="0.01" placeholder="0.00" />
            </div>
          </div>
          <button class="btn btn-primary btn-sm" type="submit">Agregar alumno</button>
        </form>
      </details>
    </div>` : ""}

    ${alumnos.length ? Store.SEDES.map((sede) => alumnosPorSede(sede, alumnos)).join("")
      : `<div class="empty">Todavía no hay alumnos cargados.</div>`}

    ${deBaja.length ? `
    <div class="block">
      <details class="card panel">
        <summary class="plegable">
          Dados de baja (${deBaja.length})
        </summary>
        <div class="list" style="margin-top:14px;">
          ${deBaja.map((a) => `
            <div class="row-card">
              <a class="grow" href="#/alumnos/${a.id}"><div class="row-title">${esc(a.nombre)}</div><div class="row-sub">${esc(a.categoria || "sin división")} · ${esc(a.sedes.join(" / "))}</div></a>
              <button class="btn btn-ghost btn-sm" data-action="reactivar-alumno" data-id="${a.id}" data-nombre="${esc(a.nombre)}">Reactivar</button>
            </div>`).join("")}
        </div>
      </details>
    </div>` : ""}
  `;
}

// una sección por sede, y dentro de cada una una sub-sección por división —
// así es mucho más fácil encontrar a un alumno que en una sola lista larga.
function alumnosPorSede(sede, alumnos) {
  const deLaSede = alumnos.filter((a) => a.sedes.includes(sede));
  if (!deLaSede.length) return "";
  const divisiones = Store.SEDE_CATEGORIAS[sede] || Store.CATEGORIAS;
  const sinDivision = deLaSede.filter((a) => !divisiones.includes(a.categoria));
  return `
    <div class="block">
      <div class="block-head"><h3>${esc(sede)} <span class="badge badge-muted" style="margin-left:8px;">${deLaSede.length}</span></h3></div>
      ${divisiones.map((cat) => {
        const de = deLaSede.filter((a) => a.categoria === cat);
        if (!de.length) return "";
        return `
          <p class="subtitulo">${esc(cat)}</p>
          <div class="alumno-grid">${de.map(alumnoCard).join("")}</div>`;
      }).join("")}
      ${sinDivision.length ? `
        <p class="subtitulo">Sin división asignada</p>
        <div class="alumno-grid">${sinDivision.map(alumnoCard).join("")}</div>` : ""}
    </div>`;
}

/* ---------------- contacto ---------------- */
// 10 dígitos = número de México sin lada de país
function paraWhatsApp(tel) {
  const d = String(tel || "").replace(/\D/g, "");
  return d.length === 10 ? "52" + d : d.length > 10 ? d : "";
}
function botonesContacto(tel, correo) {
  const wa = paraWhatsApp(tel);
  return `<div class="contacto-botones">
    ${wa ? `<a class="btn btn-primary btn-sm" href="https://wa.me/${wa}" target="_blank" rel="noopener">WhatsApp</a>` : ""}
    ${tel ? `<a class="btn btn-ghost btn-sm" href="tel:${esc(String(tel).replace(/[^\d+]/g, ""))}">Llamar</a>` : ""}
    ${correo ? `<a class="btn btn-ghost btn-sm" href="mailto:${esc(correo)}">Correo</a>` : ""}
  </div>`;
}
const contactos = {}; // cuentas ligadas por alumno (se piden aparte: traen el correo)

function ContactoAlumno(a) {
  return `
    <div class="card contacto" style="margin-bottom:24px;">
      <h3>Datos de contacto</h3>
      <div class="contacto-fila">
        <div><b>${esc(a.telefono || "Sin teléfono")}</b><span>${esc(a.correo || "Sin correo")}</span></div>
        ${botonesContacto(a.telefono, a.correo)}
      </div>
      <div id="contactoCuentas" data-id="${a.id}">${cuentasLigadas(a.id)}</div>
      <details>
        <summary class="plegable">Editar teléfono y correo</summary>
        <form data-action="guardar-contacto" data-alumno="${a.id}" style="margin-top:16px;">
          <div class="field-row">
            <div class="field"><label>Teléfono</label><input name="telefono" type="tel" value="${esc(a.telefono)}" /></div>
            <div class="field"><label>Correo</label><input name="correo" type="email" value="${esc(a.correo)}" /></div>
          </div>
          <button class="btn btn-ghost btn-sm" type="submit">Guardar contacto</button>
        </form>
      </details>
    </div>`;
}
function cuentasLigadas(id) {
  const lista = contactos[id];
  if (!lista) return `<p class="row-sub">Buscando las cuentas ligadas…</p>`;
  if (lista.error) return `<p class="row-sub">No se pudieron cargar las cuentas ligadas.</p>`;
  if (!lista.length) return `<p class="row-sub">Ninguna cuenta ligada todavía. Comparte el código de abajo para que se vincule.</p>`;
  return lista.map((c) => `
    <div class="contacto-fila">
      <div><b>${esc(c.nombre || "Cuenta ligada")}</b><span>${esc(c.correo)}</span>${c.telefono || c.pais ? `<span>${esc([c.telefono, c.pais].filter(Boolean).join(", "))}</span>` : ""}</div>
      ${botonesContacto(c.telefono, c.correo)}
    </div>`).join("");
}
// solo repinta su pedacito: así no borra lo que el dueño esté escribiendo en la ficha
async function cargarContacto(id) {
  try { contactos[id] = await Store.contactoDe(id); }
  catch (err) { console.warn("contacto:", err.message); contactos[id] = { error: true }; }
  const caja = document.getElementById("contactoCuentas");
  if (caja?.dataset.id === id) caja.innerHTML = cuentasLigadas(id);
}

function AlumnoDetail(id) {
  const a = Store.alumno(id);
  if (!a) return `<div class="empty">No encontramos este alumno. <a href="#/${esStaff() ? "alumnos" : ""}" style="color:var(--accent-2)">Volver</a>.</div>`;

  const staff = esStaff();
  const bitacora = Store.bitacoraDe(id);
  const reservas = Store.reservas().filter((r) => r.alumnoId === id);
  const proxima = reservas.find((r) => parseFecha(r.fecha) >= new Date(new Date().toDateString()));
  const asistencias = Store.asistenciasAlumno(id).slice().sort((x, y) => y.fecha.localeCompare(x.fecha)).slice(0, 8);
  const evidencias = Store.evidenciasDe(id);
  const datosSalud = Store.datosSaludDe(id);
  const ev = a.evaluacion || { tactica: 0, tecnica: 0, fisico: 0, comentarios: "" };
  const sus = estadoSuscripcion(id);

  return `
    <a href="#/${staff ? "alumnos" : ""}" style="display:inline-flex;align-items:center;gap:6px;font-size:.78rem;color:var(--muted);margin-bottom:18px;">
      ${icon("i-back")} ${staff ? "Todos los alumnos" : "Volver al panel"}
    </a>

    <div class="card" style="display:flex;gap:18px;align-items:center;flex-wrap:wrap;margin-bottom:24px;">
      <div class="avatar-sm" style="width:56px;height:56px;font-size:1rem;">${esc(a.avatar)}</div>
      <div style="flex:1;min-width:200px;">
        <div class="row-title" style="font-size:1.1rem;">${esc(a.nombre)}</div>
        <div class="row-sub">${esc(a.categoria || "sin división")} · ${esc(a.sedes.join(" / "))}${a.coach ? ` · profe ${esc(a.coach)}` : ""} · alta hace ${daysAgo(a.alta)} días</div>
        ${staff && !esDueno() && (a.telefono || a.correo) ? `<div class="row-sub" style="margin-top:4px;">${[a.telefono, a.correo].filter(Boolean).map(esc).join(" · ")}</div>` : ""}
        ${a.tallaPlayera ? `<div class="row-sub">Playera: ${esc(a.tallaPlayera)}</div>` : ""}
      </div>
      <div style="text-align:right;">
        ${badge(sus.texto, sus.kind)}
        ${staff ? `<div class="row-sub" style="margin-top:6px;">${esc(sus.detalle)}</div>` : ""}
        <a class="btn btn-ghost btn-sm" style="margin-top:10px;" href="#/credencial/${a.id}">Ver credencial</a>
      </div>
    </div>

    ${esDueno() ? ContactoAlumno(a) : ""}

    ${staff ? `
    <div class="card" style="margin-bottom:24px;display:flex;gap:16px;align-items:center;flex-wrap:wrap;">
      <div style="flex:1;min-width:220px;">
        <div class="row-sub">Código para que el papá o el alumno vincule su cuenta</div>
        <div class="row-title tabular" style="font-size:1.25rem;letter-spacing:.14em;margin-top:2px;">${esc(a.codigoVinculo || "—")}</div>
      </div>
      ${esDueno() ? `
      <form data-action="asignar-coach" data-alumno="${a.id}" style="display:flex;gap:8px;align-items:flex-end;">
        <div class="field" style="margin:0;"><label>Profe a cargo</label>
          <select name="coachId"><option value="">Sin asignar</option>${Store.coaches().map((c) => `<option value="${c.id}" ${c.id === a.coachId ? "selected" : ""}>${esc(c.nombre)}</option>`).join("")}</select></div>
        <button class="btn btn-ghost btn-sm" type="submit">Guardar</button>
      </form>
      <form data-action="asignar-categoria" data-alumno="${a.id}" style="display:flex;gap:8px;align-items:flex-end;">
        <div class="field" style="margin:0;"><label>División</label>
          <select name="categoria">
            <option value="">Sin división</option>
            ${categoriasParaSedes(a.sedes).map((c) => `<option ${c === a.categoria ? "selected" : ""}>${esc(c)}</option>`).join("")}
          </select></div>
        <button class="btn btn-ghost btn-sm" type="submit">Guardar</button>
      </form>
      <form data-action="asignar-sedes" data-alumno="${a.id}" style="display:flex;gap:10px;align-items:flex-end;">
        <div class="field" style="margin:0;"><label>Sede(s)</label>
          <div style="display:flex;gap:10px;flex-wrap:wrap;padding-top:6px;">
            ${Store.SEDES.map((s) => `<label style="display:flex;align-items:center;gap:6px;font-weight:400;"><input type="checkbox" name="sedes" value="${esc(s)}" ${a.sedes.includes(s) ? "checked" : ""} /> ${esc(s)}</label>`).join("")}
          </div>
        </div>
        <button class="btn btn-ghost btn-sm" type="submit">Guardar</button>
      </form>
      <form data-action="corregir-fecha-pago" data-alumno="${a.id}" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;">
        <div class="field" style="margin:0;"><label>Fecha límite de pago</label>
          <input name="fecha" type="date" value="${a.fechaPagoInicial || ""}" /></div>
        <div class="field" style="margin:0;"><label>Se repite cada</label>
          <select name="periodicidad">
            <option value="mensual" ${!a.periodicidadPago || a.periodicidadPago === "mensual" ? "selected" : ""}>Mes</option>
            <option value="6meses" ${a.periodicidadPago === "6meses" ? "selected" : ""}>6 meses</option>
            <option value="anual" ${a.periodicidadPago === "anual" ? "selected" : ""}>Año</option>
          </select></div>
        <button class="btn btn-primary btn-sm" type="submit">Guardar fecha</button>
        <p style="width:100%;font-size:.74rem;color:var(--muted);margin:0;">
          ${(() => { const v = fechaVencimiento(a.id); return v ? `Hoy su fecha límite de pago es el <b style="color:var(--ink)">${fmtDateLong(v)}</b>. ` : ""; })()}Lo que pongas aquí manda: esa pasa a ser su fecha límite, sin importar los pagos registrados antes. Cuando registres su siguiente pago, avanza sola.
        </p>
      </form>` : ""}
    </div>` : ""}

    ${esDueno() ? `
    <div class="card" style="margin-bottom:24px;display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap;">
      <form data-action="cobrar-monto" data-alumno="${a.id}" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;flex:1;min-width:260px;">
        <div class="field" style="margin:0;"><label>Monto que tiene que pagar</label>
          <input name="monto" type="number" min="0" step="0.01" placeholder="0.00" required /></div>
        <div class="field" style="margin:0;"><label>Moneda</label>
          <select name="moneda"><option value="MXN" ${a.moneda !== "USD" ? "selected" : ""}>MXN</option><option value="USD" ${a.moneda === "USD" ? "selected" : ""}>USD</option></select></div>
        <input type="hidden" name="concepto" value="Mensualidad" />
        <button class="btn btn-ghost btn-sm" type="submit">Avisarle el monto</button>
        <p style="width:100%;font-size:.72rem;color:var(--muted);margin:0;">Queda como "Pago pendiente" y ${esc(a.nombre)} lo ve de inmediato en su suscripción, con el monto exacto.</p>
      </form>
      <a class="btn btn-primary btn-sm" href="#/pagos?alumno=${a.id}">Registrar su pago</a>
      <button class="btn btn-ghost btn-sm" data-action="${a.habitosPremium ? "quitar-habitos-premium" : "activar-habitos-premium"}" data-id="${a.id}" data-nombre="${esc(a.nombre)}">
        ${a.habitosPremium ? "Quitar Hábitos Premium" : "Activar Hábitos Premium"}
      </button>
      <button class="btn btn-ghost btn-sm" data-action="${a.coachIa ? "quitar-coach-ia" : "activar-coach-ia"}" data-id="${a.id}" data-nombre="${esc(a.nombre)}">
        ${a.coachIa ? "Quitar Coach IA" : "Activar Coach IA"}
      </button>
      <button class="btn btn-ghost btn-sm" data-action="${a.activo === false ? "reactivar-alumno" : "dar-de-baja"}" data-id="${a.id}" data-nombre="${esc(a.nombre)}">
        ${a.activo === false ? "Reactivar alumno" : "Dar de baja"}
      </button>
    </div>
    ${a.habitosPremium || a.coachIa ? `<div class="mp-note" style="margin-bottom:24px;">
      ${[a.habitosPremium && `<b>Hábitos Premium</b> ${a.habitosVence ? `pagado hasta el ${fmtDateLong(a.habitosVence)}` : "activo (sin vencimiento, lo activaste a mano)"}`,
        a.coachIa && `<b>Coach IA</b> ${a.coachIaVence ? `pagado hasta el ${fmtDateLong(a.coachIaVence)}` : "activo (sin vencimiento, lo activaste a mano)"}`]
        .filter(Boolean).join(" · ")}
    </div>` : ""}
    ${a.activo === false ? `<div class="mp-note" style="margin-bottom:24px;"><b>${esc(a.nombre)} está dado de baja.</b> No aparece en el roster ni en los avisos de pago, pero su historial sigue intacto.</div>` : ""}` : ""}

    <div class="stats">
      <div class="card stat"><span class="n">${bitacora.length}</span><span class="l">Reportes y sesiones</span></div>
      <div class="card stat"><span class="n">${Store.conteoAsistencia(id, 30)}</span><span class="l">Asistencias (30 días)</span></div>
      <div class="card stat"><span class="n">${avgAvance(a)}%</span><span class="l">Avance de objetivos</span></div>
      <div class="card stat"><span class="n" style="font-size:1rem;">${proxima ? fmtDate(proxima.fecha) : "—"}</span><span class="l">Próxima sesión</span></div>
    </div>

    ${a.objetivos?.length ? `
      <div class="block">
        <div class="block-head"><h3>Objetivos</h3></div>
        <div class="card">
          ${a.objetivos.map((o) => `
            <div class="goal">
              <div class="rowline"><span>${esc(o.titulo)}</span><em>${o.avance}%</em></div>
              <div class="track"><div class="fill" style="width:${o.avance}%"></div></div>
            </div>`).join("")}
        </div>
      </div>` : ""}

    <div class="block">
      <div class="block-head"><h3>Ficha del jugador</h3></div>
      ${staff ? `
      <form class="card" data-action="update-evaluacion" data-alumno="${a.id}">
        <div class="field-row" style="grid-template-columns:1fr 1fr 1fr;">
          <div class="field"><label>Táctica — ${ev.tactica}%</label>
            <input type="range" min="0" max="100" name="tactica" value="${ev.tactica}"
              oninput="this.previousElementSibling.textContent = this.previousElementSibling.textContent.replace(/—.*/, '— ' + this.value + '%')" />
          </div>
          <div class="field"><label>Técnica — ${ev.tecnica}%</label>
            <input type="range" min="0" max="100" name="tecnica" value="${ev.tecnica}"
              oninput="this.previousElementSibling.textContent = this.previousElementSibling.textContent.replace(/—.*/, '— ' + this.value + '%')" />
          </div>
          <div class="field"><label>Físico — ${ev.fisico}%</label>
            <input type="range" min="0" max="100" name="fisico" value="${ev.fisico}"
              oninput="this.previousElementSibling.textContent = this.previousElementSibling.textContent.replace(/—.*/, '— ' + this.value + '%')" />
          </div>
        </div>
        <div class="field"><label>Comentarios</label>
          <textarea name="comentarios" placeholder="Impresión general del jugador...">${esc(ev.comentarios || "")}</textarea>
        </div>
        <button class="btn btn-primary btn-sm" type="submit">Guardar ficha</button>
      </form>` : `
      <div class="card" style="display:grid;gap:10px;">
        ${barra("Táctica", ev.tactica)}${barra("Técnica", ev.tecnica)}${barra("Físico", ev.fisico)}
        ${ev.comentarios ? `<p style="font-size:.86rem;color:var(--ink-soft);margin-top:6px;">${esc(ev.comentarios)}</p>` : ""}
      </div>`}
    </div>

    ${staff ? `
    <div class="block">
      <div class="block-head"><h3>Registrar sesión</h3></div>
      <form class="card" data-action="add-bitacora" data-alumno="${a.id}">
        <div class="field-row">
          <div class="field"><label>Tipo de sesión</label>
            <select name="tipo">${TIPOS_SESION.map((t) => `<option>${t}</option>`).join("")}</select>
          </div>
          <div class="field"><label>Fecha</label><input type="date" name="fecha" value="${toYMD(new Date())}" /></div>
        </div>
        <div class="field"><label>Notas</label><textarea name="nota" placeholder="Qué trabajaron, qué mejoró, qué falta..." required></textarea></div>
        <button class="btn btn-primary btn-sm" type="submit">Guardar en la bitácora</button>
      </form>
    </div>` : ""}

    <div class="block">
      <div class="block-head"><h3>${staff ? "Bitácora" : "Reportes de los profes"}</h3></div>
      ${bitacora.length ? `
        <div class="card timeline">
          ${bitacora.map((b) => `
            <div class="tl-item">
              <div class="tl-date">${fmtDate(b.fecha)}</div>
              <div><span class="tl-kind">${esc(b.tipo)}${b.autor ? ` · ${esc(b.autor)}` : ""}</span><p>${esc(b.nota)}</p></div>
            </div>`).join("")}
        </div>` : `<div class="empty">Todavía no hay reportes.</div>`}
    </div>

    <div class="block">
      <div class="block-head"><h3>Asistencia reciente</h3></div>
      ${asistencias.length ? `<div class="list">${asistencias.map((s) => `
        <div class="row-card"><div class="grow"><div class="row-title">${fmtDateLong(s.fecha)}</div><div class="row-sub">${esc(s.sede || "")}</div></div>
          ${badge(s.presente ? "Asistió" : "Faltó", s.presente ? "ok" : "crit")}</div>`).join("")}</div>`
        : `<div class="empty">Todavía no hay asistencias registradas.</div>`}
    </div>

    ${reservas.length ? `
      <div class="block">
        <div class="block-head"><h3>Reservas</h3></div>
        <div class="list">${reservas.map((r) => reservaRow(r)).join("")}</div>
      </div>` : ""}

    ${PesoEstatura(a)}

    ${resumenSalud(datosSalud)}

    <div class="block">
      <div class="block-head"><h3>Hábitos</h3><a href="#/evidencias">Ver más</a></div>
      ${evidencias.length ? `<div class="list">${evidencias.map(evidenciaRow).join("")}</div>` : `<div class="empty">${a.habitosPremium ? "Todavía no hay registros." : "No tiene Hábitos Premium activo."}</div>`}
    </div>
  `;
}

/* ---------------- agenda ---------------- */

// qué mes se está viendo, qué día está tocado y si está abierto el
// formulario de "agregar clase" de ese día
const ctxAgenda = { mes: toYMD(new Date()).slice(0, 7), dia: toYMD(new Date()), agregando: false };

function nombreCorto(alumno) {
  return alumno ? alumno.nombre.split(" ")[0] : "Libre";
}

// Calendario del mes a todo el ancho, como el del teléfono: cada día es
// una celda con sus clases adentro (hora + alumno; en pantallas chicas solo
// la hora) y se toca para ver el detalle y agregar.
function CalendarioAgenda(byDay) {
  const [anio, mes] = ctxAgenda.mes.split("-").map(Number);
  const primero = new Date(anio, mes - 1, 1);
  const diasDelMes = new Date(anio, mes, 0).getDate();
  const huecos = (primero.getDay() + 6) % 7; // la semana empieza en lunes
  const hoy = toYMD(new Date());
  const nombreMes = primero.toLocaleDateString("es-MX", { month: "long" });
  const MAX = 3; // clases visibles por celda; el resto va como "+N"
  const celdas = [];
  for (let i = 0; i < huecos; i++) celdas.push(`<span class="cal-dia vacio"></span>`);
  for (let d = 1; d <= diasDelMes; d++) {
    const key = `${ctxAgenda.mes}-${String(d).padStart(2, "0")}`;
    const sesiones = (byDay[key] || []).slice().sort((a, b) => a.hora.localeCompare(b.hora));
    const clases = ["cal-dia", key === hoy ? "hoy" : "", key === ctxAgenda.dia ? "sel" : "", key < hoy ? "pasado" : ""].join(" ");
    celdas.push(`<button type="button" class="${clases}" data-action="agenda-dia" data-dia="${key}" aria-label="${fmtDateLong(key)}${sesiones.length ? `, ${sesiones.length} clases` : ""}">
      <b>${d}</b>
      <span class="cal-evs">
        ${sesiones.slice(0, MAX).map((r) => `<span class="cal-ev ${r.estado === "disponible" ? "libre" : ""}"><em>${esc(r.hora)}</em><i>${esc(nombreCorto(r.alumnoId ? Store.alumno(r.alumnoId) : null))}</i></span>`).join("")}
        ${sesiones.length > MAX ? `<span class="cal-mas">+${sesiones.length - MAX}</span>` : ""}
      </span>
    </button>`);
  }
  // completa la última semana para que la cuadrícula cierre pareja
  while (celdas.length % 7) celdas.push(`<span class="cal-dia vacio"></span>`);
  return `
    <div class="calendario">
      <div class="cal-cabecera">
        <h2><b>${esc(nombreMes)}</b> ${anio}</h2>
        <div class="cal-navs">
          <button type="button" class="cal-nav" data-action="agenda-mes" data-delta="-1" aria-label="Mes anterior">‹</button>
          <button type="button" class="cal-hoy" data-action="agenda-hoy">Hoy</button>
          <button type="button" class="cal-nav" data-action="agenda-mes" data-delta="1" aria-label="Mes siguiente">›</button>
        </div>
      </div>
      <div class="cal-semana"><span>Lun</span><span>Mar</span><span>Mié</span><span>Jue</span><span>Vie</span><span>Sáb</span><span>Dom</span></div>
      <div class="cal-grid">${celdas.join("")}</div>
    </div>`;
}

// lo que pasa el día tocado: sus clases y, para el staff, agregar una
function DiaAgenda(byDay) {
  const dia = ctxAgenda.dia;
  if (!dia) return "";
  const sesiones = (byDay[dia] || []).slice().sort((a, b) => a.hora.localeCompare(b.hora));
  const titulo = parseFecha(dia).toLocaleDateString("es-MX", { weekday: "long", day: "numeric", month: "long" });
  const pasado = dia < toYMD(new Date());
  return `
    <div class="cal-detalle">
      <div class="block-head">
        <h3>${esc(titulo)}</h3>
        ${esStaff() && !ctxAgenda.agregando ? `<button type="button" class="btn btn-primary btn-sm" data-action="agenda-agregar">${icon("i-plus")} Agregar clase</button>` : ""}
      </div>

      ${esStaff() && ctxAgenda.agregando ? `
      <form class="card" data-action="add-clase-dia" style="margin-bottom:14px;">
        <div class="field-row">
          <div class="field"><label>Hora</label><input type="time" name="hora" required value="19:00" /></div>
          <div class="field"><label>Tipo de clase</label>
            <select name="tipo">${TIPOS_SLOT.map((t) => `<option value="${t.tipo}" ${t.tipo === "Entrenamiento individual" ? "selected" : ""}>${t.tipo} · ${t.duracion} min</option>`).join("")}</select>
          </div>
        </div>
        <div class="field-row">
          <div class="field"><label>Sede</label>
            <select name="sede">${SEDES_AGENDA.map((s) => `<option>${s}</option>`).join("")}</select>
          </div>
          <div class="field"><label>Alumno</label>
            <select name="alumnoId"><option value="">Dejar como hueco disponible</option>${alumnoOptions()}</select>
          </div>
        </div>
        <div class="row-actions">
          <button class="btn btn-primary btn-sm" type="submit">Guardar clase</button>
          <button class="btn btn-ghost btn-sm" type="button" data-action="agenda-agregar">Cancelar</button>
        </div>
        <p style="font-size:.76rem;color:var(--muted);margin-top:12px;">
          Si eliges un alumno, le llega una notificación ahora y un recordatorio un día antes de la clase.
        </p>
      </form>` : ""}

      ${sesiones.length ? sesiones.map(slotRow).join("")
        : `<div class="empty">${pasado ? "No hubo clases este día." : esStaff() ? "No hay clases este día. Toca “Agregar clase” para crear una." : "No tienes clases este día."}</div>`}
    </div>`;
}

function Agenda() {
  const reservas = Store.reservas();
  const byDay = {};
  reservas.forEach((r) => {
    const key = r.fecha.slice(0, 10);
    (byDay[key] ||= []).push(r);
  });
  const proximas = reservas.filter((r) => r.fecha.slice(0, 10) >= toYMD(new Date()) && r.estado !== "disponible").slice(0, 4);

  return `
    ${CalendarioAgenda(byDay)}
    ${DiaAgenda(byDay)}

    ${esAlumno() && proximas.length ? `
    <div class="block" style="margin-top:26px;">
      <div class="block-head"><h3>Tus próximas clases</h3></div>
      ${proximas.map((r) => `
        <div class="slot">
          <div class="time">${esc(r.hora)}</div>
          <div class="grow"><div class="row-title">${esc(fmtDateLong(r.fecha.slice(0, 10)))}</div>
            <div class="sub">${esc(r.tipo)} · ${r.duracion} min · ${esc(r.sede)}</div></div>
          ${estadoBadge(r.estado)}
        </div>`).join("")}
    </div>` : ""}

    ${esStaff() ? `
    <details class="card panel" style="margin-top:26px;">
      <summary class="plegable">
        Generar horarios fijos de la semana
      </summary>
      <form data-action="generar-horarios" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-top:18px;">
        <div class="field" style="margin:0;min-width:180px;">
          <label>Sede</label>
          <select name="sede">${Store.SEDES.map((s) => `<option>${s}</option>`).join("")}</select>
        </div>
        <button class="btn btn-ghost btn-sm" type="submit">${icon("i-calendar")} Martes/miércoles/viernes 7–10pm</button>
      </form>
      <p style="font-size:.76rem;color:var(--muted);margin-top:12px;">
        Crea huecos disponibles para los próximos martes, miércoles y viernes a las 19:00, 20:00, 21:00 y 22:00 en la sede elegida.
      </p>
    </details>` : ""}
  `;
}

function slotRow(r) {
  const alumno = r.alumnoId ? Store.alumno(r.alumnoId) : null;
  const disponible = r.estado === "disponible";
  return `
    <div class="slot">
      <div class="time">${esc(r.hora)}</div>
      <div class="grow">
        <div class="row-title">${alumno ? esc(alumno.nombre) : disponible ? "Hueco disponible" : esc(r.tipo)}</div>
        <div class="sub">${esc(r.tipo)} · ${r.duracion} min · ${esc(r.sede)}</div>
      </div>
      ${disponible && esStaff() ? `
        <form data-action="reservar-slot" data-id="${r.id}" style="display:flex;gap:8px;align-items:center;">
          <select name="alumnoId" required style="min-width:170px;">
            <option value="" disabled selected>Asignar alumno…</option>
            ${alumnoOptions()}
          </select>
          <button class="btn btn-primary btn-sm" type="submit">Reservar</button>
        </form>
      ` : estadoBadge(r.estado)}
      ${esStaff() ? `<button type="button" class="link link-crit slot-borrar" data-action="borrar-clase" data-id="${r.id}" data-nombre="${esc(alumno?.nombre || "")}">Eliminar</button>` : ""}
    </div>`;
}

/* ---------------- clases de prueba ---------------- */

function SolicitudForm(titulo, bajada) {
  return `
    <div class="block">
      <div class="block-head"><h3>${esc(titulo)}</h3></div>
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:60ch;">${esc(bajada)}</p>
      <form class="card" data-action="add-solicitud">
        <div class="field-row">
          <div class="field"><label>Nombre del jugador</label><input name="nombre" required placeholder="Nombre y apellido" /></div>
          <div class="field"><label>Edad</label><input name="edad" type="number" min="4" max="23" required /></div>
        </div>
        <div class="field-row">
          <div class="field"><label>Teléfono (opcional)</label><input name="telefono" type="tel" placeholder="+52 55 0000 0000" /></div>
          <div class="field"><label>País (opcional)</label><input name="pais" placeholder="México" /></div>
        </div>
        <div class="field-row">
          <div class="field"><label>Zona horaria (opcional)</label><input name="zona" placeholder="GMT-6" /></div>
          <div class="field"><label>Sede de interés</label>
            <select name="sede">${SEDES_AGENDA.map((s) => `<option>${s}</option>`).join("")}</select>
          </div>
        </div>
        <div class="field"><label>Mensaje</label><textarea name="mensaje" placeholder="Categoría, disponibilidad, algo que debamos saber..."></textarea></div>
        <button class="btn btn-primary btn-sm" type="submit">Enviar solicitud</button>
      </form>
    </div>`;
}

// alumno/papá sin ningún alumno ligado todavía: en vez de pedirle un código,
// lo mandamos derecho a reservar su clase de prueba. En cuanto el dueño la
// confirma, se crea el alumno y se liga esta cuenta sola — ahí se desbloquea
// el resto de la app (agenda, reportes, chat, suscripción — Hábitos
// Premium es aparte, ver Evidencias()/HabitosUpsell más abajo).
function AlumnoSinAlumno() {
  const misSolicitudes = Store.solicitudes().filter((s) => s.userId === perfil?.id);
  const pendiente = misSolicitudes.find((s) => s.estado === "pendiente");
  const rechazada = !pendiente && misSolicitudes.some((s) => s.estado === "rechazada");

  if (pendiente) {
    return `<div class="mp-note">
      <b>Tu solicitud de clase de prueba está en revisión.</b> En cuanto la academia la confirme
      vas a poder ver tu agenda, tus reportes, usar el chat y todo lo demás.
    </div>`;
  }
  const aviso = rechazada
    ? `<div class="mp-note" style="border-color:var(--crit);background:var(--crit-soft);margin-bottom:18px;">
        Tu solicitud anterior no fue confirmada. Puedes mandar una nueva.
      </div>`
    : "";
  return aviso + SolicitudForm(
    "Reserva tu clase de prueba",
    "Para activar tu cuenta (agenda, reportes, chat, suscripción) primero pide tu clase de prueba. En cuanto la academia la confirme, se desbloquea todo.",
  );
}

function ClasesPrueba() {
  const solicitudes = Store.solicitudes();
  const staff = esStaff();
  // ya la usó: lo que sigue es inscribirse. El formulario solo vuelve a
  // aparecer si la pide para otro hijo (?otro=1, desde su panel).
  const paraOtro = currentFullPath().includes("otro=1");
  if (clasePruebaUsada() && !paraOtro) {
    return `
      <div class="card" style="max-width:520px;text-align:center;padding:30px 22px;">
        <div class="hecho-icono">${icon("i-check")}</div>
        <div class="row-title" style="font-size:1.1rem;margin-bottom:8px;">Ya usaste tu clase de prueba</div>
        <p style="font-size:.88rem;color:var(--muted);margin-bottom:20px;">
          La clase de prueba es una sola vez. Para seguir entrenando con nosotros, el siguiente paso es elegir tu plan.
        </p>
        <a class="btn btn-primary" href="#/inscribirse" style="width:100%;">Elegir mi plan</a>
        <p style="font-size:.76rem;color:var(--muted);margin-top:16px;">
          ¿Es para otro hijo? <a href="#/clases-prueba?otro=1" style="color:var(--accent-2);">Pide su clase de prueba</a>.
        </p>
      </div>`;
  }
  return `
    ${SolicitudForm(paraOtro ? "Clase de prueba para otro hijo" : "Pedir una clase de prueba", "Llena el formulario y la academia te contacta para confirmar día y hora.")}
    <div class="block">
      <div class="block-head"><h3>${staff ? "Solicitudes recibidas" : "Mis solicitudes"}</h3></div>
      <div class="list">
        ${solicitudes.length ? solicitudes.map(solicitudFull).join("") : `<div class="empty">Todavía no hay solicitudes.</div>`}
      </div>
    </div>
  `;
}

function solicitudFull(s) {
  return `
    <div class="row-card">
      <div class="grow">
        <div class="row-title">${esc(s.nombre)} · ${s.edad} años · ${esc(s.sede)}</div>
        <div class="row-sub">${[s.telefono || "sin teléfono", [s.pais, s.zona ? `(${s.zona})` : ""].filter(Boolean).join(" "), fmtDate(s.fecha)].filter(Boolean).map(esc).join(" · ")}</div>
        ${s.mensaje ? `<div class="row-sub" style="margin-top:6px;color:var(--ink-soft);">"${esc(s.mensaje)}"</div>` : ""}
        ${esStaff() && s.correo ? `<div class="row-sub">${esc(s.correo)}</div>` : ""}
        ${esStaff() && !s.userId ? `<div class="row-sub">La pidió en la página; todavía no crea su cuenta.</div>` : ""}
        ${esStaff() ? botonesContacto(s.telefono, s.correo) : ""}
      </div>
      ${s.estado === "pendiente" && esStaff() ? `
        <div class="row-actions">
          <button class="btn btn-primary btn-sm" data-action="solicitud-estado" data-id="${s.id}" data-estado="confirmada">Confirmar</button>
          <button class="btn btn-ghost btn-sm" data-action="solicitud-estado" data-id="${s.id}" data-estado="rechazada">Rechazar</button>
        </div>
      ` : estadoBadge(s.estado)}
    </div>`;
}

/* ---------------- reportes ---------------- */

function Reportes() {
  const alumnos = misAlumnos();
  if (!alumnos.length && esAlumno()) return AlumnoSinAlumno();
  return `
    <div class="list">
      ${alumnos.length ? alumnos.map((a) => {
        const ev = a.evaluacion || { tactica: 0, tecnica: 0, fisico: 0 };
        return `
        <a class="card row-card" href="#/alumnos/${a.id}" style="align-items:flex-start;">
          <div class="avatar-sm">${esc(a.avatar)}</div>
          <div class="grow">
            <div class="row-title">${esc(a.nombre)} <span style="color:var(--muted);font-weight:500;">· ${esc(a.categoria)} · ${esc(a.sedes.join(" / "))}</span></div>
            <div style="margin-top:10px;display:grid;gap:8px;max-width:420px;">
              ${barra("Táctica", ev.tactica)}${barra("Técnica", ev.tecnica)}${barra("Físico", ev.fisico)}
            </div>
          </div>
          <div style="text-align:right;">
            <div class="row-title tabular">${avgAvance(a)}%</div>
            <div class="row-sub">avance de objetivos</div>
            ${esDueno() ? (() => {
              const sus = estadoSuscripcion(a.id);
              return sus.vence ? `<div style="margin-top:8px;">${badge(sus.kind === "crit" ? `Venció ${fmtDate(sus.vence)}` : `Límite: ${fmtDate(sus.vence)}`, sus.kind)}</div>` : "";
            })() : ""}
          </div>
        </a>`;
      }).join("") : `<div class="empty">Todavía no hay reportes.</div>`}
    </div>
  `;
}

/* ---------------- pagos (dueño) ---------------- */

// Cuánto paga normalmente un alumno, para no tener que teclearlo cada mes:
// lo último que pagó o, si todavía no hay pagos, la mensualidad de su sede.
function montoSugerido(a) {
  const ultimo = Store.pagos().find((p) => p.alumnoId === a.id && p.estado === "pagado" && p.periodicidad === "mensual");
  if (ultimo) return { monto: ultimo.monto, moneda: ultimo.moneda || "MXN" };
  const planId = a.sedes.includes("Polanco") && a.sedes.includes("Metepec") ? "ambas" : a.sedes.includes("Polanco") ? "polanco" : a.sedes.includes("Metepec") ? "metepec" : null;
  const mensual = PLANES.find((p) => p.id === planId)?.duraciones.find((d) => d.id === "mensual");
  return mensual ? { monto: mensual.real, moneda: "MXN" } : null;
}

// renglón de un alumno con su fecha de corte: tocarlo abre "Registrar pago"
// con ese alumno ya elegido, y "Ya pagó" lo registra de un toque
function filaCorte(a, etiqueta, kind) {
  const sug = montoSugerido(a);
  return `
    <div class="row-card fila-corte">
      <a class="grow" href="#/pagos?alumno=${a.id}">
        <div class="row-title">${esc(a.nombre)}</div>
        <div class="row-sub">${esc(a.categoria || "sin división")} · ${esc(a.sedes.join(" / "))}</div>
        <div style="margin-top:8px;">${badge(etiqueta, kind)}</div>
      </a>
      <button type="button" class="btn btn-primary btn-sm" data-action="ya-pago" data-id="${a.id}"
        data-nombre="${esc(a.nombre)}" data-monto="${sug?.monto ?? ""}" data-moneda="${sug?.moneda || "MXN"}">Ya pagó</button>
    </div>`;
}

// Registrar a mano un pago que ya se recibió (transferencia, efectivo…).
// Por default es la mensualidad: al guardarlo, la próxima fecha de pago
// del alumno pasa a un mes después de la fecha del pago.
function RegistrarPago(alumnoPreelegido) {
  const elegido = alumnoPreelegido ? Store.alumno(alumnoPreelegido) : null;
  const sug = elegido ? montoSugerido(elegido) : null;
  return `
    <div class="block" id="registrarPago">
      <div class="block-head"><h3>Registrar un pago recibido${elegido ? ` — ${esc(elegido.nombre)}` : ""}</h3></div>
      <form class="card" data-action="add-pago">
        <div class="field"><label>¿Quién pagó?</label>
          <select name="alumnoId" required><option value="" disabled ${alumnoPreelegido ? "" : "selected"}>Elegir alumno…</option>${alumnoOptions(alumnoPreelegido)}</select>
        </div>
        <div class="field-row">
          <div class="field"><label>¿Cuánto pagó?</label><input name="monto" type="number" inputmode="decimal" min="0" step="0.01" required placeholder="0.00" value="${sug?.monto ?? ""}" /></div>
          <div class="field"><label>Moneda</label><select name="moneda"><option>MXN</option><option>USD</option></select></div>
        </div>
        <div class="field-row">
          <div class="field"><label>¿Cómo pagó?</label>
            <select name="metodo">${METODOS_PAGO.map((m) => `<option ${m === "Transferencia" ? "selected" : ""}>${m}</option>`).join("")}</select>
          </div>
          <div class="field"><label>¿Qué día pagó?</label><input name="fecha" type="date" value="${toYMD(new Date())}" max="${toYMD(new Date())}" required /></div>
        </div>
        <div class="field"><label>¿Qué cubre?</label>
          <select name="periodicidad">
            <option value="mensual" selected>Mensualidad — su próximo pago es en 1 mes</option>
            <option value="6meses">6 meses — su próximo pago es en 6 meses</option>
            <option value="anual">Anual — su próximo pago es en 1 año</option>
            <option value="">Otro cobro — no cambia su fecha de pago</option>
          </select>
        </div>
        <div class="field"><label>Nota (opcional)</label><input name="concepto" placeholder="Ej. Mensualidad de octubre" /></div>
        <button class="btn btn-primary" type="submit" style="width:100%;">Registrar pago</button>
        <p style="font-size:.76rem;color:var(--muted);margin-top:12px;">
          Queda como pagado y el alumno lo ve de inmediato en su suscripción, con su nueva fecha de pago.
        </p>
      </form>
    </div>`;
}

function Pagos() {
  const pagos = Store.pagos();
  const preelegido = new URLSearchParams(currentFullPath().split("?")[1] || "").get("alumno") || "";
  const ingresosMXN = pagos.filter((p) => p.estado === "pagado" && p.moneda === "MXN").reduce((s, p) => s + p.monto, 0);
  const ingresosUSD = pagos.filter((p) => p.estado === "pagado" && p.moneda === "USD").reduce((s, p) => s + p.monto, 0);
  const pendientes = pagos.filter((p) => p.estado === "pendiente").length;
  const fechas = Store.alumnosActivos()
    .map((a) => ({ a, vence: fechaVencimiento(a.id) }))
    .filter((x) => x.vence)
    .sort((x, y) => x.vence - y.vence);

  return `
    <div class="stats">
      <div class="card stat"><span class="n">${fmtMoney(ingresosMXN, "MXN")}</span><span class="l">Ingresos (MXN)</span></div>
      <div class="card stat"><span class="n">${fmtMoney(ingresosUSD, "USD")}</span><span class="l">Ingresos (USD)</span></div>
      <div class="card stat"><span class="n">${pendientes}</span><span class="l">Pagos pendientes</span></div>
    </div>

    ${RegistrarPago(preelegido)}

    ${fechas.length ? `
    <div class="block">
      <div class="block-head"><h3>Fecha límite de pago por alumno</h3></div>
      <div class="list">
        ${fechas.map(({ a, vence }) => {
          const vencido = vence < new Date(new Date().toDateString());
          return filaCorte(a, vencido ? `Venció ${fmtDate(vence)}` : `Límite: ${fmtDate(vence)}`, vencido ? "crit" : "ok");
        }).join("")}
      </div>
    </div>` : ""}

    <div class="block">
      <div class="block-head"><h3>Planes</h3></div>
      <div class="plans">
        ${PLANES.map((p) => `
          <div class="card plan">
            <div class="row-title">${esc(p.nombre)}</div>
            <div class="price">${fmtMXN(p.duraciones[0].real)} <small>/ mes</small></div>
            <ul>${p.duraciones.map((d) => `<li>${esc(d.label)}: ${fmtMXN(d.real)}</li>`).join("")}</ul>
          </div>`).join("")}
      </div>

      <div class="block-head"><h3>Métodos</h3></div>
      <div class="methods">
        ${METODOS_PAGO.map((m) => `<span>${m}</span>`).join("")}
      </div>

      ${PLANES.some((p) => p.duraciones.some((d) => !d.linkPago)) ? `
      <div class="mp-note">
        <b>Todavía falta un link de Mercado Pago.</b> Crea el link de pago que falte y pégalo en
        <code>assets/js/planes.js</code> (pasos en el README). Mientras tanto esta pantalla lleva el
        registro de cobros manuales (efectivo, transferencia).
      </div>` : ""}
    </div>

    <div class="block">
      <details class="card panel">
        <summary class="plegable">
          Poner el mismo día límite a todos
        </summary>
        <form data-action="dia-limite-todos" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-top:16px;">
          <div class="field" style="margin:0;"><label>Todos pagan a más tardar el día</label>
            <input name="dia" type="number" min="1" max="28" value="10" required style="max-width:110px;" /></div>
          <button class="btn btn-ghost btn-sm" type="submit">Aplicar a todos</button>
        </form>
        <p style="font-size:.76rem;color:var(--muted);margin-top:12px;">
          Cambia la fecha límite de pago de todos los alumnos activos a ese día de cada mes. No borra pagos: quien ya pagó este mes
          queda al corriente. Los que no tengan pago registrado aparecen como vencidos al día siguiente del límite.
        </p>
      </details>
    </div>

    <div class="block">
      <div class="block-head"><h3>Movimientos</h3></div>
      <div class="card scrollx">
        ${pagos.length ? `
        <table class="tbl">
          <thead><tr><th>Alumno</th><th>Concepto</th><th>Método</th><th>Fecha</th><th>Importe</th><th>Estado</th><th></th></tr></thead>
          <tbody>
            ${pagos.map((p) => {
              const a = p.alumnoId ? Store.alumno(p.alumnoId) : null;
              return `<tr>
                <td>${a ? `<a class="rowlink" href="#/alumnos/${a.id}">${esc(a.nombre)}</a>` : "—"}</td>
                <td>${esc(p.concepto)}</td>
                <td>${esc(p.metodo)}</td>
                <td>${fmtDate(p.fecha)}</td>
                <td class="num">${fmtMoney(p.monto, p.moneda)}</td>
                <td>${estadoBadge(p.estado)}</td>
                <td class="pago-acciones">
                  ${p.estado === "pendiente" ? `<button type="button" class="link" data-action="marcar-pagado" data-id="${p.id}" data-nombre="${esc(a?.nombre || "este alumno")}" data-periodicidad="${p.periodicidad || ""}">Marcar pagado</button>` : ""}
                  <button type="button" class="link link-crit" data-action="borrar-pago" data-id="${p.id}">Eliminar</button>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>` : `<div class="empty" style="border:0;">Todavía no hay pagos registrados.</div>`}
      </div>
    </div>
  `;
}

/* ---------------- inscripciones ---------------- */

function planDurOptions(selectedPlan, selectedDur) {
  const opts = [];
  for (const plan of PLANES) {
    for (const dur of plan.duraciones) {
      const sel = plan.id === selectedPlan && dur.id === selectedDur ? "selected" : "";
      opts.push(`<option value="${plan.id}:${dur.id}" ${sel}>${esc(plan.nombre)} · ${esc(dur.label)} · ${fmtMXN(dur.real)}</option>`);
    }
  }
  return opts.join("");
}

// grid de planes con botón directo a Mercado Pago (el mismo link que ya usa
// el sitio público) — así pagar desde adentro del panel es igual de fácil
// que desde afuera. Si un plan todavía no tiene link cargado, el botón
// manda al formulario de abajo para que la academia lo gestione a mano.
function PlanesPago() {
  const mios = Store.alumnos();
  return `
    <div class="block">
      <div class="block-head"><h3>Elige tu plan y paga con Mercado Pago</h3></div>
      ${mios.length > 1 ? `
      <div class="field" style="max-width:360px;"><label>¿Para quién es el pago?</label>
        <select id="pagoParaAlumno">${mios.map((a) => `<option value="${a.id}">${esc(a.nombre)}</option>`).join("")}</select>
      </div>` : ""}
      <div class="plans">
        ${PLANES.map((p) => `
          <div class="card plan">
            <div class="row-title">${esc(p.nombre)}</div>
            ${p.detalle ? `<div class="row-sub">${esc(p.detalle)}</div>` : ""}
            <ul>
              ${p.duraciones.map((d) => `
                <li style="list-style:none;padding:0;margin-top:6px;">
                  <div class="row-sub">${esc(d.label)}</div>
                  <div class="price" style="margin-bottom:8px;">${fmtMXN(d.real)}</div>
                  ${d.linkPago && mios.length
                    ? `<button type="button" class="btn btn-primary btn-sm" style="width:100%;" data-action="pagar-mp"
                         data-plan="${p.id}" data-dur="${d.id}" data-alumno="${mios[0].id}" data-link="${d.linkPago}">Pagar con Mercado Pago</button>`
                    : `<a class="btn ${d.linkPago ? "btn-primary" : "btn-ghost"} btn-sm" style="width:100%;"
                         href="${d.linkPago || `#/inscribirse?plan=${p.id}&dur=${d.id}`}" ${d.linkPago ? 'target="_blank" rel="noopener"' : ""}>
                        ${d.linkPago ? "Pagar con Mercado Pago" : "Pedir este plan"}
                      </a>`}
                </li>`).join("")}
            </ul>
          </div>`).join("")}
      </div>
      <p style="font-size:.78rem;color:var(--muted);margin-top:-16px;margin-bottom:30px;max-width:60ch;">
        ¿Alumno internacional que paga en USD (Stripe/PayPal/Wise)? Usa el formulario de abajo —
        la academia te contacta para coordinar el pago y activar tu cuenta.
      </p>
    </div>`;
}

function Inscribirse(fullPath) {
  const query = fullPath.includes("?") ? fullPath.split("?")[1] : "";
  const params = new URLSearchParams(query);
  const found = encontrarDuracion(params.get("plan"), params.get("dur"));
  const inscripciones = Store.inscripciones();

  return `
    ${esAlumno() ? PlanesPago() : ""}
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:60ch;">
        ${esAlumno()
          ? "¿No pudiste pagar directo arriba, o tu plan todavía no tiene link? Manda tu inscripción y la academia te contacta para activar tu cuenta."
          : "Elige tu plan y déjanos tus datos. Si el plan ya tiene un link de pago de Mercado Pago conectado, el botón del sitio te lleva directo a pagar; si no, la academia recibe tu inscripción, te contacta y activa tu cuenta al confirmar el pago."}
      </p>
      ${found ? `<div class="mp-note" style="margin-bottom:16px;">Plan preseleccionado: <b>${esc(found.plan.nombre)} · ${esc(found.dur.label)}</b> — ${fmtMXN(found.dur.real)}</div>` : ""}
      <form class="card" data-action="inscribirse" style="max-width:460px;">
        <div class="field"><label>Nombre del jugador</label><input name="nombre" required placeholder="Nombre y apellido" /></div>
        <div class="field"><label>Teléfono (opcional)</label><input name="telefono" type="tel" placeholder="+52 55 0000 0000" /></div>
        <div class="field"><label>Plan</label>
          <select name="planDur">${planDurOptions(params.get("plan"), params.get("dur"))}</select>
        </div>
        <div class="field"><label>Talla de playera</label>
          <select name="tallaPlayera">${Store.TALLAS.map((t) => `<option>${t}</option>`).join("")}</select>
        </div>
        <button class="btn btn-primary btn-sm" type="submit">Enviar inscripción</button>
      </form>
    </div>

    <div class="block">
      <div class="block-head"><h3>${esDueno() ? "Inscripciones recibidas" : "Mis inscripciones"}</h3></div>
      <div class="list">
        ${inscripciones.length ? inscripciones.map(inscripcionRow).join("") : `<div class="empty">Todavía no hay inscripciones.</div>`}
      </div>
    </div>
  `;
}

function inscripcionRow(i) {
  return `
    <div class="row-card">
      <div class="grow">
        <div class="row-title">${esc(i.nombre)} · ${esc(i.planNombre)} · ${esc(i.duracionLabel)}</div>
        <div class="row-sub">${esc(i.telefono)} · talla ${esc(i.tallaPlayera)} · ${fmtMoney(i.monto, i.moneda)} · ${fmtDate(i.fecha)}</div>
      </div>
      ${i.estado === "pendiente de pago"
        ? (esDueno()
          ? `<button class="btn btn-primary btn-sm" data-action="inscripcion-estado" data-id="${i.id}" data-estado="activada">Marcar pagada y activar</button>`
          : badge("Pendiente de pago", "warn"))
        : badge("Activada", "ok")}
    </div>`;
}

/* ---------------- objetivos de profes ---------------- */

function Profes() {
  const objetivos = Store.objetivosCategoria();
  return `
    ${esStaff() ? `
    <div class="block">
      <p style="font-size:.86rem;color:var(--muted);margin-bottom:16px;max-width:60ch;">
        Lo que cada categoría está trabajando esta semana — lo ven los profes y también
        los alumnos y sus familias.
      </p>
      <form class="card" data-action="add-objetivo-categoria">
        <div class="field"><label>Categoría</label>
          <select name="categoria">${Store.CATEGORIAS.map((c) => `<option>${c}</option>`).join("")}</select>
        </div>
        <div class="field"><label>Título</label><input name="titulo" required placeholder="Ej. Juego aéreo bajo presión" /></div>
        <div class="field"><label>Detalle</label><textarea name="detalle" placeholder="En qué consiste, qué se busca lograr..."></textarea></div>
        <button class="btn btn-primary btn-sm" type="submit">Publicar objetivo</button>
      </form>
    </div>` : `
    <p style="font-size:.86rem;color:var(--muted);margin-bottom:18px;max-width:60ch;">
      Esto es lo que cada categoría está trabajando con sus profes.
    </p>`}

    ${Store.CATEGORIAS.map((cat) => {
      const items = objetivos.filter((o) => o.categoria === cat);
      return `
      <div class="block">
        <div class="block-head"><h3>${esc(cat)}</h3></div>
        <div class="list">
          ${items.length ? items.map((o) => `
            <div class="row-card">
              <div class="grow">
                <div class="row-title">${esc(o.titulo)}</div>
                ${o.detalle ? `<div class="row-sub" style="margin-top:4px;">${esc(o.detalle)}</div>` : ""}
                <div class="row-sub" style="margin-top:4px;">${esc(o.profe || "")} · ${fmtDate(o.fecha)}</div>
              </div>
            </div>`).join("") : `<div class="empty">Sin objetivos publicados todavía.</div>`}
        </div>
      </div>`;
    }).join("")}
  `;
}

/* ---------------- dueños ---------------- */

// lo cobrado en cada mes, del actual hacia atrás. El mes sale de la fecha del
// pago, así que el "este mes" arranca solo en $0 cada día 1. El mes en curso
// siempre viene primero, aunque todavía no tenga pagos.
function cobradoPorMes(pagos, hoy = new Date()) {
  const clave = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const meses = new Map();
  const mes = (d) => {
    const k = clave(d);
    if (!meses.has(k)) meses.set(k, { clave: k, inicio: new Date(d.getFullYear(), d.getMonth(), 1), MXN: 0, USD: 0, pagos: 0 });
    return meses.get(k);
  };
  mes(hoy);
  for (const p of pagos) {
    if (p.estado !== "pagado" || (p.moneda !== "MXN" && p.moneda !== "USD")) continue;
    const m = mes(parseFecha(p.fecha));
    m[p.moneda] += p.monto;
    m.pagos += 1;
  }
  const actual = clave(hoy);
  return [...meses.values()].filter((m) => m.clave <= actual).sort((a, b) => b.clave.localeCompare(a.clave));
}

function Duenos() {
  const alumnos = Store.alumnosActivos();
  const pagos = Store.pagos();
  const hoy = new Date(new Date().toDateString());
  const conVencimiento = alumnos
    .map((a) => ({ a, vence: fechaVencimiento(a.id) }))
    .filter((x) => x.vence);
  const vencidos = conVencimiento.filter((x) => x.vence < hoy).sort((x, y) => x.vence - y.vence);
  const porVencer = conVencimiento
    .filter((x) => x.vence >= hoy && Math.round((x.vence - hoy) / 86400000) <= 7)
    .sort((x, y) => x.vence - y.vence);
  const ingresosMXN = pagos.filter((p) => p.estado === "pagado" && p.moneda === "MXN").reduce((s, p) => s + p.monto, 0);
  const ingresosUSD = pagos.filter((p) => p.estado === "pagado" && p.moneda === "USD").reduce((s, p) => s + p.monto, 0);
  const meses = cobradoPorMes(pagos);
  const esteMes = meses[0];
  const nombreMes = (m) => m.inicio.toLocaleDateString("es-MX", { month: "long", year: "numeric" }).replace(/^./, (l) => l.toUpperCase());
  const pendientes = pagos.filter((p) => p.estado === "pendiente");
  const totalPendienteMXN = pendientes.filter((p) => p.moneda === "MXN").reduce((s, p) => s + p.monto, 0);
  const nuevosDelMes = alumnos.filter((a) => daysAgo(a.alta) <= 30).length;
  const porAprobar = Store.profesPendientes();

  const mensualesMXN = pagos.filter((p) => p.moneda === "MXN" && p.periodicidad === "mensual" && p.estado === "pagado");
  const promedioMensual = mensualesMXN.length ? Math.round(mensualesMXN.reduce((s, p) => s + p.monto, 0) / mensualesMXN.length) : 3349;
  const costosFijos = Store.config().costosFijosMXN;
  const puntoEquilibrio = promedioMensual > 0 ? Math.ceil(costosFijos / promedioMensual) : 0;
  const faltan = Math.max(0, puntoEquilibrio - alumnos.length);

  return `
    ${porAprobar.length ? `
    <div class="block">
      <div class="block-head"><h3>Profes por aprobar</h3></div>
      <div class="list">
        ${porAprobar.map((p) => `
          <div class="row-card">
            <div class="grow"><div class="row-title">${esc(p.nombre)}</div><div class="row-sub">${esc(p.telefono || "")} · ${esc(p.pais || "")}</div></div>
            <button class="btn btn-primary btn-sm" data-action="aprobar-profe" data-id="${p.id}" data-nombre="${esc(p.nombre)}">Aprobar como profe</button>
          </div>`).join("")}
      </div>
    </div>` : ""}

    <div class="stats">
      <div class="card stat"><span class="n">${fmtMoney(esteMes.MXN, "MXN")}</span><span class="l">Cobrado este mes (MXN)</span></div>
      <div class="card stat"><span class="n">${fmtMoney(esteMes.USD, "USD")}</span><span class="l">Cobrado este mes (USD)</span></div>
      <div class="card stat"><span class="n">${fmtMoney(totalPendienteMXN, "MXN")}</span><span class="l">Por cobrar (MXN)</span></div>
      <div class="card stat"><span class="n">${nuevosDelMes}</span><span class="l">Alumnos nuevos (30 días)</span></div>
    </div>

    ${vencidos.length || porVencer.length ? `
    <div class="block">
      <div class="block-head"><h3>Fechas límite de pago</h3></div>
      ${vencidos.length ? `
        <p class="subtitulo mal">Vencidos, por cobrar</p>
        <div class="list" style="margin-bottom:18px;">
          ${vencidos.map(({ a, vence }) => filaCorte(a, `Venció ${fmtDate(vence)}`, "crit")).join("")}
        </div>` : ""}
      ${porVencer.length ? `
        <p class="subtitulo espera">Vencen esta semana</p>
        <div class="list">
          ${porVencer.map(({ a, vence }) => filaCorte(a, `Límite ${fmtDate(vence)}`, "warn")).join("")}
        </div>` : ""}
    </div>` : ""}

    <div class="block">
      <div class="block-head"><h3>Cobrado por mes</h3></div>
      <div class="list">
        ${meses.map((m, i) => `
          <div class="row-card">
            <div class="grow">
              <div class="row-title">${nombreMes(m)}</div>
              <div class="row-sub">${i === 0 ? "Este mes · " : ""}${m.pagos} ${m.pagos === 1 ? "pago" : "pagos"}${m.USD ? ` · ${fmtMoney(m.USD, "USD")}` : ""}</div>
            </div>
            <b>${fmtMoney(m.MXN, "MXN")}</b>
          </div>`).join("")}
      </div>
    </div>

    <div class="block">
      <div class="block-head"><h3>Estado de resultados</h3></div>
      <div class="card">
        <p style="font-size:.9rem;color:var(--ink-soft);">
          Este mes se sumaron <b>${nuevosDelMes} alumnos</b> nuevos. Tienes <b>${alumnos.length}</b>
          alumnos activos en total, con <b>${fmtMoney(ingresosMXN, "MXN")}</b> y
          <b>${fmtMoney(ingresosUSD, "USD")}</b> cobrados hasta ahora.
        </p>
      </div>
    </div>

    <div class="block">
      <div class="block-head"><h3>Punto de equilibrio</h3></div>
      <form class="card" data-action="set-costos-fijos" style="max-width:420px;margin-bottom:14px;display:flex;gap:10px;align-items:flex-end;">
        <div class="field" style="margin:0;flex:1;"><label>Costos fijos mensuales (MXN)</label>
          <input name="costos" type="number" min="0" step="100" value="${costosFijos}" />
        </div>
        <button class="btn btn-ghost btn-sm" type="submit">Guardar</button>
      </form>
      <div class="card">
        <p style="font-size:.9rem;color:var(--ink-soft);">
          Con un plan mensual promedio de <b>${fmtMoney(promedioMensual, "MXN")}</b>, hacen falta
          <b>${puntoEquilibrio} alumnos</b> pagando para cubrir esos costos fijos. Hoy tienes
          <b>${alumnos.length}</b>${faltan > 0 ? ` — faltan <b>${faltan}</b> para llegar al punto de equilibrio.` : ", ya lo superaste."}
        </p>
      </div>
    </div>

    <div class="block">
      <div class="block-head"><h3>Alumnos con pagos pendientes</h3></div>
      <div class="list">
        ${pendientes.length ? pendientes.map((p) => {
          const a = p.alumnoId ? Store.alumno(p.alumnoId) : null;
          return `
          <div class="row-card">
            <div class="grow">
              <div class="row-title">${a ? esc(a.nombre) : "—"}</div>
              <div class="row-sub">${esc(p.concepto)} · ${fmtMoney(p.monto, p.moneda)}</div>
            </div>
            ${badge("Pendiente", "warn")}
          </div>`;
        }).join("") : `<div class="empty">No hay pagos pendientes.</div>`}
      </div>
    </div>

    ${SeccionProfes()}

    <div class="block">
      <div class="block-head"><h3>Cuentas y roles</h3></div>
      <p style="font-size:.8rem;color:var(--muted);margin-bottom:12px;max-width:62ch;">
        Todas las cuentas registradas. Cambia el rol de quien lo necesite: el rol define a qué
        secciones y datos tiene acceso cada quien.
      </p>
      <div class="card scrollx">
        <table class="tbl">
          <thead><tr><th>Nombre</th><th>Contacto</th><th>Rol</th><th></th></tr></thead>
          <tbody>
            ${Store.perfiles().map((p) => {
              const yo = p.id === perfil?.id;
              return `<tr>
                <td>${esc(p.nombre)}${yo ? ` ${badge("Tú", "muted")}` : ""}${p.rol === "alumno" && p.rolSolicitado === "profe" ? ` ${badge("Pidió ser profe", "warn")}` : ""}</td>
                <td>${esc(p.telefono || "—")}${p.pais ? ` · ${esc(p.pais)}` : ""}</td>
                <td colspan="2">
                  <form data-action="cambiar-rol" data-id="${p.id}" style="display:flex;gap:8px;align-items:center;">
                    <select name="rol" ${yo ? "disabled" : ""} style="min-width:150px;">
                      ${[["alumno", "Alumno / papá"], ["profe", "Profe"], ["dueño", "Dueño"]].map(([v, l]) => `<option value="${v}" ${p.rol === v ? "selected" : ""}>${l}</option>`).join("")}
                    </select>
                    ${yo ? "" : `<button class="btn btn-ghost btn-sm" type="submit">Guardar</button>`}
                  </form>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>

    <div class="block">
      <div class="block-head"><h3>Todos los alumnos</h3></div>
      <div class="card scrollx">
        ${alumnos.length ? `
        <table class="tbl">
          <thead><tr><th>Nombre</th><th>Categoría</th><th>Sede</th><th>Profe</th><th>Contacto</th><th></th></tr></thead>
          <tbody>
            ${alumnos.map((a) => `
              <tr>
                <td><a class="rowlink" href="#/alumnos/${a.id}">${esc(a.nombre)}</a></td>
                <td>${esc(a.categoria)}</td>
                <td>${esc(a.sedes.join(" / "))}</td>
                <td>${esc(a.coach || "—")}</td>
                <td>${esc(a.telefono || "—")}</td>
                <td><button class="btn btn-ghost btn-sm" data-action="eliminar-alumno" data-id="${a.id}" data-nombre="${esc(a.nombre)}">Eliminar</button></td>
              </tr>`).join("")}
          </tbody>
        </table>` : `<div class="empty" style="border:0;">Todavía no hay alumnos.</div>`}
      </div>
    </div>
  `;
}

// solo lectura: la cuenta de cada profe y los alumnos que tiene asignados.
// El correo no sale aquí porque vive en Authentication, no en perfiles.
function SeccionProfes() {
  const profes = Store.perfiles().filter((p) => p.rol === "profe");
  const alumnos = Store.alumnosActivos();
  const sinProfe = alumnos.filter((a) => !a.coachId).length;
  return `
    <div class="block">
      <div class="block-head"><h3>Profes</h3></div>
      ${sinProfe ? `<p style="font-size:.8rem;color:var(--muted);margin-bottom:12px;">${sinProfe} ${sinProfe === 1 ? "alumno sin profe asignado" : "alumnos sin profe asignado"}: todos los profes los pueden ver.</p>` : ""}
      <div class="list">
        ${profes.length ? profes.map((p) => {
          const suyos = alumnos.filter((a) => a.coachId === p.id);
          return `
          <div class="card">
            <div style="display:flex;gap:12px;align-items:center;">
              ${avatarPerfil(p)}
              <div class="grow">
                <div class="row-title">${esc(p.nombre)}</div>
                <div class="row-sub">${esc(p.telefono || "Sin teléfono")}${p.pais ? ` · ${esc(p.pais)}` : ""}</div>
              </div>
              <button class="btn btn-ghost btn-sm" data-action="quitar-profe" data-id="${p.id}" data-nombre="${esc(p.nombre)}">Quitar como profe</button>
            </div>
            ${p.bio ? `<p class="perfil-bio">${esc(p.bio)}</p>` : ""}
            <details style="margin-top:12px;">
              <summary style="cursor:pointer;font-size:.86rem;">${suyos.length} ${suyos.length === 1 ? "alumno asignado" : "alumnos asignados"}</summary>
              ${suyos.length ? `<div style="margin-top:8px;">${suyos.map((a) => `
                <div class="row-sub" style="padding:6px 0;"><a class="rowlink" href="#/alumnos/${a.id}">${esc(a.nombre)}</a> · ${esc(a.categoria || "")}</div>`).join("")}</div>` : ""}
            </details>
          </div>`;
        }).join("") : `<div class="empty">Todavía no hay cuentas de profe.</div>`}
      </div>
    </div>`;
}

/* ---------------- chat (vista previa) ---------------- */

function fmtHora(fecha) {
  return new Date(fecha).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
}

/* ---------------- mi cuenta ---------------- */
// foto de perfil (o las iniciales si todavía no sube una)
function avatarPerfil(p, clase = "") {
  const iniciales = String(p?.nombre || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  return p?.fotoUrl
    ? `<img class="avatar-foto ${clase}" src="${p.fotoUrl}" alt="" />`
    : `<div class="avatar-foto avatar-iniciales ${clase}">${esc(iniciales)}</div>`;
}

function MiCuenta() {
  const rolLabel = { "dueño": "Dueño", "profe": "Profe", "alumno": "Alumno / papá" }[perfil.rol] || perfil.rol;
  return `
    <div class="block" style="max-width:520px;">
      <div class="card perfil-card">
        <div class="perfil-cabecera">
          ${avatarPerfil(perfil, "grande")}
          <div>
            <div class="row-title" style="font-size:1.1rem;">${esc(perfil.nombre)}</div>
            <div class="row-sub">${esc(session.user.email)} · ${esc(rolLabel)}</div>
          </div>
        </div>
        ${perfil.bio ? `<p class="perfil-bio">${esc(perfil.bio)}</p>` : ""}
        <div class="row-actions" style="margin-top:16px;">
          <button class="btn btn-ghost btn-sm ico-linea" type="button" data-action="cerrar-sesion">${icon("i-exit")} Cerrar sesión</button>
          <a class="btn btn-ghost btn-sm" href="https://millanacademy.com/privacidad/" target="_blank" rel="noopener">Aviso de privacidad</a>
        </div>
      </div>
    </div>

    <div class="block" style="max-width:520px;">
      <div class="block-head"><h3>Personalizar mi perfil</h3></div>
      <form class="card" data-action="guardar-perfil">
        <div class="field">
          <label>Foto de perfil</label>
          <label class="perfil-foto-campo">
            <span class="perfil-foto-vista">${avatarPerfil(perfil, "grande")}</span>
            <span class="perfil-foto-texto"><b>${perfil.fotoUrl ? "Cambiar foto" : "Subir foto"}</b><small>Toca para elegir una de tu galería o tomarla</small></span>
            <input name="foto" type="file" accept="image/*" data-foto-perfil />
          </label>
        </div>
        <div class="field">
          <label>Sobre mí</label>
          <textarea name="bio" maxlength="280" placeholder="${esStaff() ? "Ej. Entrenador de porteros, ex profesional. Trabajo técnica y juego aéreo." : "Ej. Portero de 1ra División, 14 años. Mi ídolo es…"}">${esc(perfil.bio || "")}</textarea>
        </div>
        <button class="btn btn-primary btn-sm" type="submit">Guardar perfil</button>
      </form>
    </div>

    ${Store.bloqueados().length ? `
    <div class="block" style="max-width:520px;">
      <div class="block-head"><h3>Usuarios bloqueados</h3></div>
      <div class="list">
        ${Store.bloqueados().map((b) => `
        <div class="row-card">
          <div class="grow"><div class="row-title">${esc(b.nombre || "Usuario")}</div><div class="row-sub">No ves sus mensajes en el chat.</div></div>
          <button class="btn btn-ghost btn-sm" type="button" data-action="desbloquear-usuario" data-id="${b.id}">Desbloquear</button>
        </div>`).join("")}
      </div>
    </div>` : ""}

    <div class="block" style="max-width:520px;">
      <div class="block-head"><h3>Eliminar mi cuenta</h3></div>
      <form class="card" data-action="eliminar-cuenta" style="border-color:var(--crit);">
        <p style="font-size:.86rem;color:var(--ink-soft);margin-bottom:12px;">
          Se borra para siempre tu acceso, tu perfil (nombre, teléfono, país), tus mensajes de chat
          y los hábitos y fotos que subiste. No se puede deshacer.
        </p>
        <p style="font-size:.8rem;color:var(--muted);margin-bottom:16px;">
          La ficha del alumno en la academia (asistencia, reportes y pagos) no se borra con tu cuenta,
          porque es el registro de la academia y el alumno puede seguir entrenando. Si también quieres
          que se elimine, pídeselo a la academia.
        </p>
        <div class="field">
          <label>Escribe ELIMINAR para confirmar</label>
          <input name="confirmacion" required autocomplete="off" autocapitalize="characters" placeholder="ELIMINAR" />
        </div>
        <button class="btn btn-sm" type="submit" style="background:var(--crit);color:#fff;">Eliminar mi cuenta</button>
      </form>
    </div>`;
}

function ChatMensajeBubble(m) {
  const mio = m.autorId === perfil?.id;
  const etiquetaRol = m.autorRol === "dueño" ? " · Dueño" : m.autorRol === "profe" ? " · Profe" : "";
  return `
    <div class="chat-msg ${mio ? "mio" : ""}">
      <div class="chat-msg-meta">${esc(m.autorNombre)}${mio ? "" : etiquetaRol}</div>
      <div class="chat-msg-bubble">${esc(m.contenido)}</div>
      <div class="chat-msg-hora">${fmtHora(m.fecha)}</div>
      ${mio && !esDueno() ? "" : `
      <div class="chat-msg-acciones">
        ${mio ? "" : `<button type="button" data-action="reportar-mensaje" data-id="${m.id}">Reportar</button>
        <button type="button" data-action="bloquear-usuario" data-id="${m.autorId}" data-nombre="${esc(m.autorNombre)}">Bloquear</button>`}
        ${esDueno() ? `<button type="button" data-action="borrar-mensaje" data-id="${m.id}">Eliminar</button>` : ""}
      </div>`}
    </div>`;
}

// solo el dueño: mensajes que alguien reportó y siguen sin revisar
function ReportesPendientes() {
  const reportes = esDueno() ? Store.reportesPendientes() : [];
  if (!reportes.length) return "";
  return `
    <div class="block">
      <div class="block-head"><h3>Mensajes reportados</h3></div>
      <div class="list">
        ${reportes.map((r) => `
        <div class="row-card" style="border-color:var(--crit);">
          <div class="grow">
            <div class="row-title">${esc(r.autorNombre || "Alguien")}: “${esc(r.contenido || "")}”</div>
            <div class="row-sub">Lo reportó ${esc(r.reportadoPor || "un usuario")}${r.motivo ? ` — ${esc(r.motivo)}` : ""} · ${fmtHora(r.fecha)}</div>
          </div>
          <div class="row-actions">
            ${r.mensajeId ? `<button class="btn btn-sm" type="button" style="background:var(--crit);color:#fff;" data-action="borrar-mensaje" data-id="${r.mensajeId}" data-reporte="${r.id}">Eliminar mensaje</button>` : ""}
            <button class="btn btn-ghost btn-sm" type="button" data-action="cerrar-reporte" data-id="${r.id}">Marcar revisado</button>
          </div>
        </div>`).join("")}
      </div>
      <p style="font-size:.76rem;color:var(--muted);margin-top:10px;">
        Para sacar a alguien de la academia en la app, da de baja su acceso desde Dueños o Alumnos.
      </p>
    </div>`;
}

function ChatCategoria(sede, categoria) {
  const msgs = Store.mensajesCategoria(sede, categoria);
  return `
    <div class="chat-panel">
      <div class="chat-messages" id="chatMessages">
        ${msgs.length ? msgs.map(ChatMensajeBubble).join("") : `<div class="empty">Todavía no hay mensajes en este canal — ¡sé el primero en escribir!</div>`}
      </div>
      <form data-action="mensaje-categoria" class="chat-form">
        <input type="hidden" name="sede" value="${esc(sede)}" />
        <input type="hidden" name="categoria" value="${esc(categoria)}" />
        <input name="contenido" placeholder="Escribe un mensaje…" required autocomplete="off" />
        <button class="btn btn-primary btn-sm" type="submit">Enviar</button>
      </form>
    </div>`;
}

function ChatDMStaff(params) {
  const yo = perfil.id;
  const soyDueno = esDueno();
  const alumnoId = params.get("alumno") || "";
  const profeId = params.get("profe") || (soyDueno ? "" : yo);
  const alumnos = misAlumnos();
  const coaches = Store.coaches();
  const alumno = alumnoId ? Store.alumno(alumnoId) : null;

  const nav = soyDueno
    ? `location.hash='#/chat?tab=dm&alumno='+document.getElementById('selAlumno').value+'&profe='+(document.getElementById('selProfe').value||'')`
    : `location.hash='#/chat?tab=dm&alumno='+document.getElementById('selAlumno').value+'&profe=${yo}'`;

  const picker = `
    <div class="chat-dm-picker">
      <div class="field"><label>Alumno</label>
        <select id="selAlumno" onchange="${nav}">
          <option value="">Elegir…</option>
          ${alumnos.map((a) => `<option value="${a.id}" ${a.id === alumnoId ? "selected" : ""}>${esc(a.nombre)}</option>`).join("")}
        </select>
      </div>
      ${soyDueno ? `
      <div class="field"><label>Profe</label>
        <select id="selProfe" onchange="${nav}">
          <option value="">Elegir…</option>
          ${coaches.map((c) => `<option value="${c.id}" ${c.id === profeId ? "selected" : ""}>${esc(c.nombre)}</option>`).join("")}
        </select>
      </div>` : ""}
    </div>`;

  if (!alumno || !profeId) {
    return picker + `<div class="empty" style="margin-top:16px;">Elige un alumno${soyDueno ? " y un profe" : ""} para ver la conversación.</div>`;
  }

  const msgs = Store.mensajesDirectos(alumnoId, profeId);
  return picker + `
    <div class="chat-panel" style="margin-top:16px;">
      <div class="chat-messages" id="chatMessages">
        ${msgs.length ? msgs.map(ChatMensajeBubble).join("") : `<div class="empty">Todavía no hay mensajes con ${esc(alumno.nombre)}.</div>`}
      </div>
      <form data-action="mensaje-directo" class="chat-form">
        <input type="hidden" name="alumnoId" value="${alumnoId}" />
        <input type="hidden" name="profeId" value="${profeId}" />
        <input name="contenido" placeholder="Escribe un mensaje…" required autocomplete="off" />
        <button class="btn btn-primary btn-sm" type="submit">Enviar</button>
      </form>
    </div>`;
}

// Las conversaciones directas de un alumno: la de su profe asignado (aunque
// todavía esté vacía) + cualquier otra que ya tenga mensajes. Un dueño puede
// abrir un hilo con cualquier profe (o consigo mismo), y antes esos mensajes
// le llegaban como notificación al papá pero no los podía ver en ningún lado,
// porque acá solo se mostraba el hilo del profe asignado.
function hilosDirectosDeAlumno(alumno) {
  const hilos = [];
  if (alumno.coachId) hilos.push({ profeId: alumno.coachId, nombre: alumno.coach || "tu profe" });
  for (const m of Store.mensajes()) {
    if (m.tipo !== "directo" || m.alumnoId !== alumno.id || hilos.some((h) => h.profeId === m.profeId)) continue;
    // el nombre del profe sale de algún mensaje que él mismo haya escrito en el hilo
    const suyo = Store.mensajes().find((x) => x.tipo === "directo" && x.alumnoId === alumno.id && x.profeId === m.profeId && x.autorId === m.profeId);
    hilos.push({ profeId: m.profeId, nombre: suyo?.autorNombre || "la academia" });
  }
  return hilos;
}

function ChatDMAlumno(alumnos, params) {
  const alumnoId = params.get("alumno") || alumnos[0]?.id || "";
  const alumno = Store.alumno(alumnoId);
  if (!alumno) return `<div class="empty">No encontramos a tu alumno vinculado.</div>`;
  const hilos = hilosDirectosDeAlumno(alumno);
  if (!hilos.length) {
    return `<div class="empty">${esc(alumno.nombre)} todavía no tiene profe asignado — en cuanto la academia le asigne uno vas a poder escribirle acá.</div>`;
  }
  // sin uno elegido, abre el hilo donde está el mensaje más reciente
  const ultimo = Store.mensajes().filter((m) => m.tipo === "directo" && m.alumnoId === alumno.id)
    .sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0];
  const hilo = hilos.find((h) => h.profeId === params.get("profe"))
    || hilos.find((h) => h.profeId === ultimo?.profeId) || hilos[0];
  const ir = `location.hash='#/chat?tab=dm&alumno='+document.getElementById('selAlumnoDM').value+'&profe='+(document.getElementById('selHiloDM')?.value||'')`;
  const picker = alumnos.length > 1 || hilos.length > 1 ? `
    <div class="chat-dm-picker">
      ${alumnos.length > 1 ? `
      <div class="field"><label>Alumno</label>
        <select id="selAlumnoDM" onchange="location.hash='#/chat?tab=dm&alumno='+this.value">
          ${alumnos.map((a) => `<option value="${a.id}" ${a.id === alumnoId ? "selected" : ""}>${esc(a.nombre)}</option>`).join("")}
        </select>
      </div>` : `<input type="hidden" id="selAlumnoDM" value="${alumnoId}" />`}
      ${hilos.length > 1 ? `
      <div class="field"><label>Conversación con</label>
        <select id="selHiloDM" onchange="${ir}">
          ${hilos.map((h) => `<option value="${h.profeId}" ${h === hilo ? "selected" : ""}>${esc(h.nombre)}</option>`).join("")}
        </select>
      </div>` : ""}
    </div>` : "";
  const msgs = Store.mensajesDirectos(alumnoId, hilo.profeId);
  return picker + `
    <div class="chat-panel" style="${picker ? "margin-top:16px;" : ""}">
      <p style="font-size:.82rem;color:var(--muted);margin:0 0 10px;">Conversación con ${esc(hilo.nombre)}</p>
      <div class="chat-messages" id="chatMessages">
        ${msgs.length ? msgs.map(ChatMensajeBubble).join("") : `<div class="empty">Todavía no hay mensajes. ¡Escríbele a ${esc(hilo.nombre)}!</div>`}
      </div>
      <form data-action="mensaje-directo" class="chat-form">
        <input type="hidden" name="alumnoId" value="${alumnoId}" />
        <input type="hidden" name="profeId" value="${hilo.profeId}" />
        <input name="contenido" placeholder="Escribe un mensaje…" required autocomplete="off" />
        <button class="btn btn-primary btn-sm" type="submit">Enviar</button>
      </form>
    </div>`;
}

// las 6 combinaciones reales de sede+división (Polanco: 1ra-2da, Metepec:
// 1ra-4ta) — un canal de chat es "Polanco · 1ra División", no solo "1ra
// División", porque cada sede entrena por separado.
function canalesChat() {
  const canales = [];
  for (const sede of Store.SEDES) {
    for (const categoria of Store.SEDE_CATEGORIAS[sede] || []) canales.push({ sede, categoria });
  }
  return canales;
}

function Chat(fullPath) {
  const query = fullPath.includes("?") ? fullPath.split("?")[1] : "";
  const params = new URLSearchParams(query);
  const alumnos = Store.alumnos();
  if (esAlumno() && !alumnos.length) return AlumnoSinAlumno();

  // el staff ve los 6 canales; el alumno/papá solo ve el (o los) que
  // coinciden con la sede + división de su(s) propio(s) alumno(s) — y
  // ninguno todavía si no le asignaron división (eso lo hace el dueño)
  const canales = canalesChat().filter((c) =>
    esStaff() || alumnos.some((a) => a.sedes.includes(c.sede) && a.categoria === c.categoria)
  );

  const tabParam = params.get("tab") || "";
  const activo = canales.find((c) => tabParam === `${c.sede}|${c.categoria}`) || (tabParam === "dm" ? null : canales[0] || null);

  const tabs = [
    ...canales.map((c) => `<a href="#/chat?tab=${encodeURIComponent(c.sede + "|" + c.categoria)}" class="chat-tab ${c === activo ? "active" : ""}">${esc(c.sede)} · ${esc(c.categoria.replace(" División", ""))}</a>`),
    `<a href="#/chat?tab=dm" class="chat-tab ${!activo ? "active" : ""}">Mensajes directos</a>`,
  ].join("");

  const body = activo
    ? ChatCategoria(activo.sede, activo.categoria)
    : (esStaff() ? ChatDMStaff(params) : ChatDMAlumno(alumnos, params));

  return `${ReportesPendientes()}<div class="chat-tabs">${tabs}</div>${body}
    <p style="font-size:.74rem;color:var(--muted);margin-top:12px;">
      No se permite contenido ofensivo ni abuso. Puedes reportar un mensaje o bloquear a quien lo escribió;
      la academia revisa los reportes en menos de 24 horas.
    </p>`;
}

/* ---------------- acciones (delegadas) ---------------- */

// cambiar sede / fecha / categoría en asistencia y check-out recarga la lista de alumnos
view.addEventListener("change", (e) => {
  const fotoPerfil = e.target.closest("input[data-foto-perfil]");
  if (fotoPerfil) {
    const archivo = fotoPerfil.files[0];
    if (archivo) {
      fotoPerfil.closest(".perfil-foto-campo").querySelector(".perfil-foto-vista").innerHTML =
        `<img class="avatar-foto grande" src="${URL.createObjectURL(archivo)}" alt="" />`;
    }
    return;
  }
  // tomó (o eligió) una foto: mostrarla en el recuadro
  const foto = e.target.closest("input[data-foto]");
  if (foto) {
    const caja = foto.closest(".foto-campo");
    const vista = caja.querySelector(".foto-vista");
    const archivo = foto.files[0];
    if (vista.src) URL.revokeObjectURL(vista.src);
    if (archivo) vista.src = URL.createObjectURL(archivo);
    vista.hidden = !archivo;
    caja.querySelector(".foto-vacia").hidden = !!archivo;
    caja.querySelector(".foto-cambiar").hidden = !archivo;
    caja.classList.toggle("con-foto", !!archivo);
    return;
  }
  const el = e.target.closest("[data-ctx]");
  if (!el) return;
  const form = el.closest("form");
  const ctx = el.dataset.ctx === "asistencia" ? ctxAsistencia : ctxCheckout;
  ctx.sede = form.elements.sede.value;
  if (form.elements.fecha.value) ctx.fecha = form.elements.fecha.value;
  if (form.elements.categoria) ctx.categoria = form.elements.categoria.value;
  render();
});

view.addEventListener("change", async (e) => {
  const campo = e.target.closest("[data-foto-credencial]");
  if (!campo?.files[0]) return;
  const id = campo.dataset.fotoCredencial;
  toast("Guardando la foto…");
  try {
    credenciales[id] = await pedirWallet({ accion: "guardar-foto", alumnoId: id, png: await fotoParaPase(campo.files[0]) });
    toast("Foto guardada");
  } catch (err) {
    toast(err.claro ? err.message : "No se pudo leer esa foto. Prueba con otra.");
  }
  if (currentPath() === `/credencial/${id}`) render();
});

view.addEventListener("submit", async (e) => {
  const form = e.target.closest("form[data-action]");
  if (!form) return;
  e.preventDefault();
  const action = form.dataset.action;
  if (action === "checkin") return void handleCheckin(form);
  if (action === "checkout") return void handleCheckout(form);
  if (action === "evidencia") return void handleEvidencia(form);
  if (action === "coach-ia") return void handleCoachIa(form);
  const data = Object.fromEntries(new FormData(form).entries());

  try {
    if (action === "add-alumno") {
      const sedes = [...form.querySelectorAll('input[name="sedes"]:checked')].map((el) => el.value);
      if (!sedes.length) { toast("Elegí al menos una sede"); return; }
      const coach = Store.coaches().find((c) => c.id === data.coachId);
      const a = await Store.addAlumno({
        nombre: data.nombre.trim(), categoria: data.categoria, sedes, coach: coach?.nombre, coachId: data.coachId || null,
        moneda: data.moneda, telefono: data.telefono?.trim() || "", correo: data.correo?.trim() || "", tallaPlayera: data.tallaPlayera,
      });
      if (data.metodoAlta === "Transferencia" && Number(data.monto) > 0) {
        await Store.addPago({
          alumnoId: a.id, concepto: `Alta manual · plan ${data.periodicidad}`, metodo: "Transferencia",
          monto: Number(data.monto), moneda: data.moneda, periodicidad: data.periodicidad, estado: "pagado",
        });
        toast(`${a.nombre} agregado y activado. Código de vinculación: ${a.codigoVinculo}`);
      } else {
        toast(`${a.nombre} agregado. Código de vinculación: ${a.codigoVinculo}`);
      }
    } else if (action === "cambiar-rol") {
      if (data.rol === "dueño" && !confirm("Un dueño ve todas las finanzas y puede borrar alumnos. ¿Seguro que quieres darle ese rol?")) return;
      await Store.cambiarRol(form.dataset.id, data.rol);
      toast("Rol actualizado");
    } else if (action === "asignar-coach") {
      await Store.asignarCoach(form.dataset.alumno, data.coachId);
      toast("Profe asignado");
    } else if (action === "asignar-categoria") {
      await Store.asignarCategoria(form.dataset.alumno, data.categoria);
      toast("División actualizada");
    } else if (action === "asignar-sedes") {
      const sedes = [...form.querySelectorAll('input[name="sedes"]:checked')].map((el) => el.value);
      if (!sedes.length) { toast("Elegí al menos una sede"); return; }
      await Store.asignarSedes(form.dataset.alumno, sedes);
      toast("Sedes actualizadas");
    } else if (action === "declarar-fecha-pago") {
      await Store.declararFechaPago(form.dataset.alumno, data.fecha, data.periodicidad);
      toast("Fecha de pago guardada");
    } else if (action === "dia-limite-todos") {
      const dia = Math.min(28, Math.max(1, Number(data.dia) || 10));
      const hoy = new Date();
      const fecha = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(dia).padStart(2, "0")}`;
      const cuantos = Store.alumnosActivos().length;
      if (!confirm(`¿Poner el día ${dia} de cada mes como fecha límite de pago de los ${cuantos} alumnos activos?\n\nEmpieza este mes (${fmtDateLong(fecha)}). No borra pagos.`)) return;
      await Store.fijarDiaLimiteATodos(fecha);
      toast(`Listo — todos pagan a más tardar el día ${dia}`);
    } else if (action === "corregir-fecha-pago") {
      await Store.corregirFechaPago(form.dataset.alumno, data.fecha, data.periodicidad);
      const corte = fechaVencimiento(form.dataset.alumno);
      toast(corte ? `Listo — su fecha límite de pago es el ${fmtDate(corte)}` : "Se quitó su fecha de pago");
    } else if (action === "add-bitacora") {
      await Store.addBitacora({
        alumnoId: form.dataset.alumno, tipo: data.tipo, nota: data.nota.trim(), autor: perfil?.nombre,
        fecha: new Date(`${data.fecha || toYMD(new Date())}T12:00:00`).toISOString(),
      });
      toast("Sesión registrada en la bitácora");
    } else if (action === "update-evaluacion") {
      await Store.actualizarEvaluacion(form.dataset.alumno, {
        tactica: Number(data.tactica), tecnica: Number(data.tecnica), fisico: Number(data.fisico), comentarios: data.comentarios.trim(),
      });
      toast("Ficha actualizada");
    } else if (action === "guardar-asistencia") {
      const { sede, fecha, categoria } = ctxAsistencia;
      const lista = Store.alumnosActivos().filter((a) => a.sedes.includes(sede) && (!categoria || a.categoria === categoria));
      await Store.guardarAsistencias(fecha, sede, lista.map((a) => ({ alumnoId: a.id, presente: form.elements["presente_" + a.id].checked })), perfil?.nombre);
      toast("Asistencia guardada");
    } else if (action === "generar-horarios") {
      const n = await Store.generarHorariosSemana(data.sede, 2);
      toast(n > 0 ? `${n} horarios creados en ${data.sede}` : "Esos horarios ya estaban cargados");
    } else if (action === "add-slot") {
      const tipoInfo = TIPOS_SLOT.find((t) => t.tipo === data.tipo);
      await Store.addReserva({ alumnoId: null, fecha: data.fecha, hora: data.hora, tipo: data.tipo, duracion: tipoInfo?.duracion || 60, sede: data.sede, estado: "disponible" });
      toast("Hueco agregado a la agenda");
    } else if (action === "add-clase-dia") {
      const tipoInfo = TIPOS_SLOT.find((t) => t.tipo === data.tipo);
      const id = await Store.addReserva({
        alumnoId: data.alumnoId || null, fecha: ctxAgenda.dia, hora: data.hora, tipo: data.tipo,
        duracion: tipoInfo?.duracion || 60, sede: data.sede, estado: data.alumnoId ? "confirmada" : "disponible",
      });
      ctxAgenda.agregando = false;
      if (data.alumnoId) avisarClaseNueva(id);
      toast(data.alumnoId ? "Clase agendada — se le avisó al alumno" : "Hueco agregado a la agenda");
    } else if (action === "reservar-slot") {
      if (!data.alumnoId) return;
      await Store.reservar(form.dataset.id, data.alumnoId);
      avisarClaseNueva(form.dataset.id);
      toast("Sesión reservada — se le avisó al alumno");
    } else if (action === "add-solicitud") {
      await Store.addSolicitud({ nombre: data.nombre.trim(), edad: Number(data.edad), telefono: data.telefono.trim(), pais: data.pais.trim(), zona: data.zona.trim(), sede: data.sede, mensaje: data.mensaje?.trim() || "" });
      toast("Solicitud enviada");
    } else if (action === "add-pago") {
      const cubre = { mensual: "Mensualidad", "6meses": "Plan de 6 meses", anual: "Plan anual" }[data.periodicidad] || "Pago";
      // al mediodía local: así ninguna zona horaria lo corre al día anterior
      const fechaPago = data.fecha === toYMD(new Date()) ? new Date() : new Date(`${data.fecha}T12:00:00`);
      await Store.addPago({
        alumnoId: data.alumnoId, concepto: data.concepto.trim() || cubre, metodo: data.metodo, moneda: data.moneda,
        monto: Number(data.monto), periodicidad: data.periodicidad, estado: "pagado", fecha: fechaPago.toISOString(),
      });
      const alumnoPago = Store.alumno(data.alumnoId);
      const proxima = data.periodicidad ? fechaVencimiento(data.alumnoId) : null;
      toast(proxima ? `Pago registrado — ${alumnoPago?.nombre || "el alumno"} paga de nuevo el ${fmtDate(proxima)}` : "Pago registrado");
      if (currentFullPath().includes("alumno=")) location.hash = "#/pagos";
    } else if (action === "cobrar-monto") {
      await Store.addPago({ alumnoId: form.dataset.alumno, concepto: data.concepto.trim(), metodo: "Mercado Pago", moneda: data.moneda, monto: Number(data.monto), estado: "pendiente" });
      toast("Monto avisado — ya aparece en su suscripción");
    } else if (action === "inscribirse") {
      const [planId, durId] = data.planDur.split(":");
      const found = encontrarDuracion(planId, durId);
      await Store.addInscripcion({
        nombre: data.nombre.trim(), telefono: data.telefono.trim(), tallaPlayera: data.tallaPlayera,
        planId, duracionId: durId, planNombre: found?.plan.nombre || planId, duracionLabel: found?.dur.label || durId,
        monto: found?.dur.real || 0, moneda: found?.plan.moneda || "MXN",
      });
      toast("Inscripción enviada — la academia te contacta para confirmar el pago");
    } else if (action === "add-objetivo-categoria") {
      await Store.addObjetivoCategoria({ categoria: data.categoria, profe: perfil?.nombre, titulo: data.titulo.trim(), detalle: data.detalle?.trim() || "" });
      toast("Objetivo publicado");
    } else if (action === "vincular") {
      await Store.vincularAlumno(data.codigo);
      toast("¡Listo! Alumno vinculado");
    } else if (action === "set-costos-fijos") {
      Store.setCostosFijos(Number(data.costos) || 0);
      toast("Costos fijos actualizados");
    } else if (action === "mensaje-categoria") {
      await Store.enviarMensajeCategoria(data.sede, data.categoria, data.contenido.trim(), perfil.id, perfil.nombre, perfil.rol);
      avisarMensajeNuevo();
      form.reset();
    } else if (action === "mensaje-directo") {
      await Store.enviarMensajeDirecto(data.alumnoId, data.profeId, data.contenido.trim(), perfil.id, perfil.nombre, perfil.rol);
      avisarMensajeNuevo();
      form.reset();
    } else if (action === "guardar-perfil") {
      const archivo = form.elements.foto.files[0];
      const boton = form.querySelector("button[type='submit']");
      boton.disabled = true; boton.textContent = "Guardando…";
      const fotoBlob = archivo ? await resizeImage(archivo, 640, 0.85) : null;
      const nuevo = await Store.guardarPerfil(perfil.id, { bio: data.bio.trim(), fotoBlob });
      perfil.bio = data.bio.trim();
      if (nuevo?.fotoUrl) perfil.fotoUrl = nuevo.fotoUrl;
      toast("Perfil actualizado");
    } else if (action === "guardar-contacto") {
      await Store.guardarContacto(form.dataset.alumno, { telefono: data.telefono.trim(), correo: data.correo.trim() });
      toast("Contacto guardado");
    } else if (action === "guardar-medidas") {
      const peso = Number(data.peso) || null, estatura = Number(data.estatura) || null;
      if (!peso && !estatura) { toast("Escribe el peso o la estatura"); return; }
      await Store.guardarMedidas(form.dataset.alumno, { peso, estatura }, perfil.id, toYMD(new Date()));
      toast("Medidas guardadas");
    } else if (action === "comentar-habito") {
      await Store.comentarEvidencia(form.dataset.id, data.feedback.trim(), perfil.nombre);
      toast("Comentario guardado");
    } else if (action === "eliminar-cuenta") {
      if (data.confirmacion.trim().toUpperCase() !== "ELIMINAR") { toast("Escribe ELIMINAR para confirmar"); return; }
      if (!confirm("Tu cuenta se elimina para siempre y no se puede recuperar. ¿Continuar?")) return;
      const boton = form.querySelector("button[type='submit']");
      boton.disabled = true; boton.textContent = "Eliminando…";
      const { data: res, error } = await sb.functions.invoke("eliminar-cuenta");
      // cuando la función responde con error, el motivo viene en el cuerpo
      const motivo = res?.message || (await error?.context?.json?.().catch(() => null))?.message;
      if (error || !res?.success) {
        boton.disabled = false; boton.textContent = "Eliminar mi cuenta";
        toast(motivo || "No se pudo eliminar la cuenta. Intenta de nuevo.");
        return;
      }
      pushUsuario = null;
      await sb.auth.signOut().catch(() => {}); // la cuenta ya no existe: solo limpia la sesión de este dispositivo
      toast("Tu cuenta fue eliminada");
      return;
    }
  } catch (err) {
    toast(errMsg(err));
  }
  render();
});

view.addEventListener("click", async (e) => {
  try {
    if (e.target.closest("[data-action='cerrar-sesion']")) return void cerrarSesion();

    const recargarBtn = e.target.closest("[data-action='recargar-datos']");
    if (recargarBtn) {
      recargarBtn.disabled = true; recargarBtn.textContent = "Cargando…";
      await Store.refrescar();
      render();
      toast(Store.hayDatosSinCargar() ? "Sigue sin conexión — intenta de nuevo en un momento" : "Listo, información actualizada");
      return;
    }

    /* ---- credencial ---- */
    const credBtn = e.target.closest("[data-action='recargar-credencial'],[data-action='borrar-foto-credencial'],[data-action='agregar-wallet']");
    if (credBtn) {
      const { id, action } = credBtn.dataset;
      credBtn.disabled = true;
      try {
        if (action === "recargar-credencial") { delete credenciales[id]; render(); await cargarCredencial(id); }
        else if (action === "agregar-wallet") {
          // Safari muestra la hoja de Wallet; en la app instalada, Capacitor
          // manda a Safari cualquier dirección de fuera (no hace falta código nativo)
          location.href = (await pedirWallet({ accion: "enlace", alumnoId: id })).url;
        } else if (confirm("¿Quitar la foto de la credencial?")) {
          credenciales[id] = await pedirWallet({ accion: "borrar-foto", alumnoId: id });
          render();
        }
      } catch (err) { toast(err.message); }
      credBtn.disabled = false;
      return;
    }

    /* ---- agenda: cambiar de mes / tocar un día ---- */
    const agendaMes = e.target.closest("[data-action='agenda-mes']");
    if (agendaMes) {
      const [anio, mes] = ctxAgenda.mes.split("-").map(Number);
      const otro = new Date(anio, mes - 1 + Number(agendaMes.dataset.delta), 1);
      ctxAgenda.mes = toYMD(otro).slice(0, 7);
      // al cambiar de mes queda tocado "hoy" si cae en ese mes; si no, el día 1
      const hoy = toYMD(new Date());
      ctxAgenda.dia = hoy.startsWith(ctxAgenda.mes) ? hoy : `${ctxAgenda.mes}-01`;
      ctxAgenda.agregando = false;
      return void render();
    }
    const agendaDia = e.target.closest("[data-action='agenda-dia']");
    if (agendaDia) {
      ctxAgenda.dia = agendaDia.dataset.dia;
      ctxAgenda.agregando = false;
      render();
      // en el teléfono el detalle queda debajo del calendario: acercarlo
      document.querySelector(".cal-detalle")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    if (e.target.closest("[data-action='agenda-hoy']")) {
      ctxAgenda.dia = toYMD(new Date());
      ctxAgenda.mes = ctxAgenda.dia.slice(0, 7);
      ctxAgenda.agregando = false;
      return void render();
    }
    if (e.target.closest("[data-action='agenda-agregar']")) {
      ctxAgenda.agregando = !ctxAgenda.agregando;
      return void render();
    }
    const borrarClase = e.target.closest("[data-action='borrar-clase']");
    if (borrarClase) {
      const de = borrarClase.dataset.nombre;
      if (!confirm(de ? `¿Eliminar la clase de ${de}? Se borra de su agenda.` : "¿Eliminar este hueco de la agenda?")) return;
      await Store.borrarReserva(borrarClase.dataset.id);
      toast("Clase eliminada");
      return void render();
    }

    /* ---- "Ya pagó": registra la mensualidad de un toque ---- */
    const yaPagoBtn = e.target.closest("[data-action='ya-pago']");
    if (yaPagoBtn) {
      const { id, nombre, moneda } = yaPagoBtn.dataset;
      let monto = Number(yaPagoBtn.dataset.monto);
      if (!monto) {
        const escrito = prompt(`¿Cuánto pagó ${nombre}? (solo el número)`);
        if (escrito === null) return;
        monto = Number(String(escrito).replace(/[^0-9.]/g, ""));
        if (!monto) { toast("Escribe el monto con números"); return; }
      }
      if (!confirm(`¿Registrar que ${nombre} pagó ${fmtMoney(monto, moneda)}?\n\nMensualidad · Transferencia · hoy.\nSu próxima fecha de pago pasa a dentro de un mes.\n\n(Si fue otro monto, método o día, cancela y toca su nombre.)`)) return;
      yaPagoBtn.disabled = true;
      await Store.addPago({ alumnoId: id, concepto: "Mensualidad", metodo: "Transferencia", moneda, monto, periodicidad: "mensual", estado: "pagado" });
      const proxima = fechaVencimiento(id);
      toast(proxima ? `Listo — ${nombre} paga de nuevo el ${fmtDate(proxima)}` : "Pago registrado");
      return void render();
    }

    /* ---- pagos (dueño) ---- */
    const marcarPagadoBtn = e.target.closest("[data-action='marcar-pagado']");
    if (marcarPagadoBtn) {
      let periodicidad = marcarPagadoBtn.dataset.periodicidad;
      if (!periodicidad) {
        // un cobro pendiente no dice qué cubre: preguntarlo, porque de eso
        // depende que se mueva (o no) la próxima fecha de pago
        const esMensualidad = confirm(
          `¿El pago de ${marcarPagadoBtn.dataset.nombre} es su mensualidad?\n\n` +
          "Aceptar: sí — su próxima fecha de pago pasa a dentro de un mes.\n" +
          "Cancelar: es otro cobro — no cambia su fecha de pago.");
        periodicidad = esMensualidad ? "mensual" : "";
      }
      await Store.marcarPagoPagado(marcarPagadoBtn.dataset.id, periodicidad);
      toast("Pago marcado como pagado");
      return void render();
    }
    const borrarPagoBtn = e.target.closest("[data-action='borrar-pago']");
    if (borrarPagoBtn) {
      if (!confirm("¿Eliminar este pago del registro? Si era el último pago del alumno, su fecha de pago vuelve a la anterior.")) return;
      await Store.borrarPago(borrarPagoBtn.dataset.id);
      toast("Pago eliminado");
      return void render();
    }

    /* ---- pagar con Mercado Pago (se registra solo al aprobarse) ---- */
    const pagarMpBtn = e.target.closest("[data-action='pagar-mp']");
    if (pagarMpBtn) {
      const alumnoId = document.getElementById("pagoParaAlumno")?.value || pagarMpBtn.dataset.alumno;
      const textoOriginal = pagarMpBtn.textContent;
      pagarMpBtn.disabled = true; pagarMpBtn.textContent = "Abriendo Mercado Pago…";
      let url = null;
      try {
        const { data: res, error } = await sb.functions.invoke("crear-pago-mp", {
          body: { alumnoId, planId: pagarMpBtn.dataset.plan, durId: pagarMpBtn.dataset.dur },
        });
        if (!error && res?.success) url = res.url;
        else console.warn("crear-pago-mp:", error || res?.message);
      } catch (err) {
        console.warn("crear-pago-mp:", err);
      }
      pagarMpBtn.disabled = false; pagarMpBtn.textContent = textoOriginal;
      // si el cobro automático todavía no está conectado, se usa el link
      // fijo de siempre (ese pago lo registra la academia a mano)
      location.href = url || pagarMpBtn.dataset.link;
      return;
    }

    /* ---- pagar un extra (Hábitos Premium / Coach IA) con Mercado Pago ---- */
    const pagarExtraBtn = e.target.closest("[data-action='pagar-extra']");
    if (pagarExtraBtn) {
      const textoOriginal = pagarExtraBtn.textContent;
      pagarExtraBtn.disabled = true; pagarExtraBtn.textContent = "Abriendo Mercado Pago…";
      try {
        const { data: res, error } = await sb.functions.invoke("crear-pago-mp", {
          body: { alumnoId: pagarExtraBtn.dataset.alumno, extraId: pagarExtraBtn.dataset.extra },
        });
        if (error || !res?.success) throw new Error(res?.message || "No se pudo abrir Mercado Pago. Intenta de nuevo.");
        location.href = res.url;
      } catch (err) {
        toast(errMsg(err));
        pagarExtraBtn.disabled = false; pagarExtraBtn.textContent = textoOriginal;
      }
      return;
    }

    /* ---- moderación del chat ---- */
    const reportarBtn = e.target.closest("[data-action='reportar-mensaje']");
    if (reportarBtn) {
      const m = Store.mensajes().find((x) => x.id === reportarBtn.dataset.id);
      if (!m) return;
      const motivo = prompt(`¿Por qué reportas el mensaje de ${m.autorNombre}? (opcional)`);
      if (motivo === null) return; // canceló
      await Store.reportarMensaje(m, motivo.trim(), perfil.nombre);
      notificarEmail({
        subject: "Mensaje reportado en el chat — Millán Academy",
        message: `${perfil.nombre} reportó un mensaje de ${m.autorNombre}:\n\n“${m.contenido}”\n\n` +
          `Motivo: ${motivo.trim() || "(sin motivo)"}\n\nRevísalo en la app: Chat → Mensajes reportados.`,
      }).catch((err) => console.warn("No se pudo avisar del reporte por email:", err));
      toast("Reporte enviado. La academia lo revisa en menos de 24 horas.");
      return;
    }
    const bloquearBtn = e.target.closest("[data-action='bloquear-usuario']");
    if (bloquearBtn) {
      const nombre = bloquearBtn.dataset.nombre;
      if (!confirm(`¿Bloquear a ${nombre}? Dejarás de ver sus mensajes. Lo puedes deshacer en Mi cuenta.`)) return;
      await Store.bloquear(bloquearBtn.dataset.id, nombre);
      toast(`Bloqueaste a ${nombre}`);
      return void render();
    }
    const desbloquearBtn = e.target.closest("[data-action='desbloquear-usuario']");
    if (desbloquearBtn) {
      await Store.desbloquear(desbloquearBtn.dataset.id);
      toast("Usuario desbloqueado");
      return void render();
    }
    const borrarMsgBtn = e.target.closest("[data-action='borrar-mensaje']");
    if (borrarMsgBtn) {
      if (!confirm("¿Eliminar este mensaje para todos? No se puede deshacer.")) return;
      await Store.borrarMensaje(borrarMsgBtn.dataset.id);
      if (borrarMsgBtn.dataset.reporte) await Store.cerrarReporte(borrarMsgBtn.dataset.reporte);
      toast("Mensaje eliminado");
      return void render();
    }
    const cerrarReporteBtn = e.target.closest("[data-action='cerrar-reporte']");
    if (cerrarReporteBtn) {
      await Store.cerrarReporte(cerrarReporteBtn.dataset.id);
      toast("Reporte marcado como revisado");
      return void render();
    }

    const solicitudBtn = e.target.closest("[data-action='solicitud-estado']");
    if (solicitudBtn) {
      if (solicitudBtn.dataset.estado === "confirmada") {
        const s = Store.solicitudes().find((x) => x.id === solicitudBtn.dataset.id);
        // si esta misma cuenta ya tiene un alumno con el mismo nombre, seguro
        // es una solicitud duplicada (se manda dos veces por error) — avisar
        // antes de crear otro alumno de la nada para la misma persona.
        const nombreNorm = s.nombre.trim().toLowerCase();
        const yaExiste = Store.alumnos().some((al) => al.nombre.trim().toLowerCase() === nombreNorm);
        if (yaExiste && !confirm(
          `Ya existe un alumno registrado como "${s.nombre}". Si esta solicitud es de la misma persona ` +
          `(mandada dos veces por error), tocá Cancelar y rechazala en vez de confirmarla.\n\n` +
          `¿Confirmar de todas formas y dar de alta a otro alumno con el mismo nombre?`
        )) return render();
        const a = await Store.confirmarSolicitud(s);
        toast(a.conCuenta ? `Clase confirmada: ${a.nombre} ya tiene acceso a la app`
          : `Clase confirmada: ${a.nombre} quedó de alta. Avísale el día y la hora; su cuenta se liga cuando la cree`);
      } else {
        await Store.actualizarSolicitud(solicitudBtn.dataset.id, solicitudBtn.dataset.estado);
        toast("Solicitud rechazada");
      }
      return render();
    }
    const inscripcionBtn = e.target.closest("[data-action='inscripcion-estado']");
    if (inscripcionBtn) {
      await Store.actualizarInscripcion(inscripcionBtn.dataset.id, inscripcionBtn.dataset.estado);
      toast("Inscripción activada");
      return render();
    }
    const aprobarBtn = e.target.closest("[data-action='aprobar-profe']");
    if (aprobarBtn) {
      await Store.aprobarProfe(aprobarBtn.dataset.id);
      toast(`${aprobarBtn.dataset.nombre} ahora es profe`);
      return render();
    }
    const quitarProfeBtn = e.target.closest("[data-action='quitar-profe']");
    if (quitarProfeBtn) {
      const { id, nombre } = quitarProfeBtn.dataset;
      const suyos = Store.alumnos().filter((a) => a.coachId === id).length;
      const aviso = suyos
        ? `\n\nSus ${suyos} ${suyos === 1 ? "alumno queda" : "alumnos quedan"} sin profe asignado (los ven todos los profes) hasta que los reasignes.`
        : "";
      if (!confirm(`${nombre} deja de ser profe: ya no verá alumnos, reportes ni nada del staff. Su cuenta no se borra; queda como cuenta de alumno/papá y puedes volver a hacerlo profe en "Cuentas y roles".${aviso}\n\n¿Quitarlo como profe?`)) return;
      await Store.quitarProfe(id);
      toast(`${nombre} ya no es profe`);
      return render();
    }
    const eliminarBtn = e.target.closest("[data-action='eliminar-alumno']");
    if (eliminarBtn) {
      if (!confirm(`Esto borra a ${eliminarBtn.dataset.nombre} y todo su historial (reportes, asistencia, evidencias). No se puede deshacer. ¿Seguro?`)) return;
      // la foto de su credencial no se borra en cascada: primero la foto. Si
      // falla (o wallet-pase todavía no está publicada), no detiene el borrado
      await pedirWallet({ accion: "borrar-foto", alumnoId: eliminarBtn.dataset.id }).catch((err) => console.warn("No se pudo borrar la foto:", err.message));
      await Store.eliminarAlumno(eliminarBtn.dataset.id);
      toast(`${eliminarBtn.dataset.nombre} eliminado`);
      render();
    }
    const bajaBtn = e.target.closest("[data-action='dar-de-baja']");
    if (bajaBtn) {
      if (!confirm(`${bajaBtn.dataset.nombre} deja de aparecer en el roster y en los avisos de pago. Su historial no se borra y se puede reactivar cuando quieras. ¿Dar de baja?`)) return;
      await Store.cambiarActivo(bajaBtn.dataset.id, false);
      toast(`${bajaBtn.dataset.nombre} dado de baja`);
      render();
    }
    const reactivarBtn = e.target.closest("[data-action='reactivar-alumno']");
    if (reactivarBtn) {
      await Store.cambiarActivo(reactivarBtn.dataset.id, true);
      toast(`${reactivarBtn.dataset.nombre} reactivado`);
      render();
    }
    const activarHabitosBtn = e.target.closest("[data-action='activar-habitos-premium']");
    if (activarHabitosBtn) {
      await Store.cambiarHabitosPremium(activarHabitosBtn.dataset.id, true);
      toast(`Hábitos Premium activado para ${activarHabitosBtn.dataset.nombre}`);
      render();
    }
    const quitarHabitosBtn = e.target.closest("[data-action='quitar-habitos-premium']");
    if (quitarHabitosBtn) {
      if (!confirm(`${quitarHabitosBtn.dataset.nombre} deja de poder subir hábitos nuevos. Lo que ya subió no se borra. ¿Quitar Hábitos Premium?`)) return;
      await Store.cambiarHabitosPremium(quitarHabitosBtn.dataset.id, false);
      toast(`Hábitos Premium desactivado para ${quitarHabitosBtn.dataset.nombre}`);
      render();
    }
    const activarCoachBtn = e.target.closest("[data-action='activar-coach-ia']");
    if (activarCoachBtn) {
      await Store.cambiarCoachIa(activarCoachBtn.dataset.id, true);
      toast(`Coach IA activado para ${activarCoachBtn.dataset.nombre}`);
      render();
    }
    const quitarCoachBtn = e.target.closest("[data-action='quitar-coach-ia']");
    if (quitarCoachBtn) {
      if (!confirm(`${quitarCoachBtn.dataset.nombre} deja de poder usar el Coach IA. ¿Quitarlo?`)) return;
      await Store.cambiarCoachIa(quitarCoachBtn.dataset.id, false);
      toast(`Coach IA desactivado para ${quitarCoachBtn.dataset.nombre}`);
      render();
    }
    const entrenoBtn = e.target.closest("[data-action='entreno-al-coach']");
    if (entrenoBtn) {
      const entreno = Store.datoSalud(entrenoBtn.dataset.id);
      if (!entreno || coachIa.enviando) return;
      coachConvs();
      coachNueva();
      coachIa.borrador = `Explícame este entrenamiento y dime qué sigue: ${entrenoEnTexto(entreno)}.`;
      location.hash = "#/coach-ia";
      return;
    }
    const saludBtn = e.target.closest("[data-action='sincronizar-salud']");
    if (saludBtn) {
      saludBtn.disabled = true;
      toast("Pidiendo permiso y trayendo datos de Salud…");
      try {
        const r = await sincronizarAppleSalud(saludBtn.dataset.alumno);
        estadoSalud[saludBtn.dataset.alumno] = textoSalud(r);
        toast(estadoSalud[saludBtn.dataset.alumno]);
      } catch (err) {
        // aquí sí se muestra el motivo real: el aviso genérico ("revisa tu
        // conexión") no deja saber si falló el permiso, Salud o la base
        window.maAnotar?.("salud", String(err?.message || err));
        estadoSalud[saludBtn.dataset.alumno] = `No se pudo sincronizar: ${err?.message || err}`;
        toast(estadoSalud[saludBtn.dataset.alumno]);
      } finally {
        saludBtn.disabled = false;
      }
      render();
    }
  } catch (err) {
    toast(errMsg(err));
    render();
  }
});

init();
