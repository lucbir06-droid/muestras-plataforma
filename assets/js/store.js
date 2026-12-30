/* =========================================================
   Millán Academy — capa de datos (Supabase)
   =========================================================

   Todo vive en Supabase (compartido entre dispositivos y protegido
   por los permisos de supabase/schema.sql). Para que el resto del
   código siga leyendo de forma sincrónica, guardamos una copia en
   memoria (C) que se carga al iniciar sesión (Store.load) y se
   refresca después de cada cambio.

   Lo único que sigue en localStorage es la configuración local del
   panel (costos fijos para el punto de equilibrio).
   ========================================================= */

import { sb } from "./supabase-client.js?v=68";

const DB_KEY = "millan_academy_v3";

// Dónde se entrena de verdad (agenda, asistencia, check-in, alta de alumnos).
// Miami, LA, Nueva York, París, etc. son ciudades de origen de alumnos
// internacionales, no sedes propias — eso se muestra aparte en el sitio.
const SEDES = ["Polanco", "Metepec"];
const CATEGORIAS = ["1ra División", "2da División", "3ra División", "4ta División"];
// qué divisiones hay en cada sede (Polanco es más chica: solo 1ra y 2da)
const SEDE_CATEGORIAS = {
  Polanco: ["1ra División", "2da División"],
  Metepec: ["1ra División", "2da División", "3ra División", "4ta División"],
};
const TALLAS = ["Niño - S", "Niño - M", "Niño - L", "Adulto - S", "Adulto - M", "Adulto - L", "Adulto - XL"];
const DIAS_DISPONIBLES = ["martes", "miércoles", "viernes"];
const HORAS_DISPONIBLES = ["19:00", "20:00", "21:00", "22:00"];
const DIA_INDEX = { domingo: 0, lunes: 1, martes: 2, "miércoles": 3, jueves: 4, viernes: 5, sábado: 6 };

function uid(prefix) {
  return prefix + "_" + Math.random().toString(36).slice(2, 9);
}
function iniciales(nombre) {
  return String(nombre || "").split(" ").filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
}
// "YYYY-MM-DD" con la fecha LOCAL (toISOString usaría UTC y puede correr un día)
function toYMD(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function aYMD(valor) {
  if (typeof valor === "string" && /^\d{4}-\d{2}-\d{2}/.test(valor)) return valor.slice(0, 10);
  return toYMD(new Date(valor));
}

/* ---------------- configuración local ---------------- */
function loadLocal() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (raw) return { config: { costosFijosMXN: 45000 }, ...JSON.parse(raw) };
  } catch (e) { /* localStorage no disponible */ }
  return { config: { costosFijosMXN: 45000 } };
}
function saveLocal() {
  try { localStorage.setItem(DB_KEY, JSON.stringify(state)); } catch (e) { /* modo privado / cuota */ }
}
const state = loadLocal();

/* siguiente ocurrencia de un día de la semana, +N semanas */
function proximaFecha(diaNombre, semanasAdelante) {
  const objetivo = DIA_INDEX[diaNombre];
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  let delta = (objetivo - hoy.getDay() + 7) % 7;
  if (delta === 0) delta = 7; // siempre la próxima, no hoy mismo
  return new Date(hoy.getTime() + (delta + semanasAdelante * 7) * 86400000);
}

/* ---------------- copia en memoria + cargadores ---------------- */
const C = {
  alumnos: [], bitacora: [], reservas: [], pagos: [], checkins: [], asistencias: [],
  evidencias: [], solicitudes: [], inscripciones: [], objetivos: [], perfiles: [], mensajes: [],
  bloqueos: [], reportes: [], datosSalud: [],
};

const urlFoto = (bucket, path) => (path ? sb.storage.from(bucket).getPublicUrl(path).data.publicUrl : null);

const mapAlumno = (r) => ({
  id: r.id, nombre: r.nombre, categoria: r.categoria, sedes: r.sedes || [], coach: r.coach, coachId: r.coach_id,
  moneda: r.moneda || "MXN", telefono: r.telefono || "", correo: r.correo || "", tallaPlayera: r.talla_playera || "",
  activo: r.activo, avatar: r.avatar || iniciales(r.nombre), objetivos: r.objetivos || [],
  evaluacion: r.evaluacion || { tactica: 0, tecnica: 0, fisico: 0, comentarios: "" },
  alta: r.alta, codigoVinculo: r.codigo_vinculo,
  fechaPagoInicial: r.fecha_pago_inicial, periodicidadPago: r.periodicidad_pago,
  fechaPagoFijadaEn: r.fecha_pago_fijada_en || null,
  // un extra vencido cuenta como apagado (ver habitos_vence en schema.sql)
  habitosPremium: extraActivo(r.habitos_premium, r.habitos_vence), habitosVence: r.habitos_vence || null,
  coachIa: extraActivo(r.coach_ia, r.coach_ia_vence), coachIaVence: r.coach_ia_vence || null,
});
function extraActivo(prendido, vence) {
  if (!prendido) return false;
  if (!vence) return true;
  const hoy = new Date();
  const hoyTxt = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(hoy.getDate()).padStart(2, "0")}`;
  return vence >= hoyTxt;
}
const mapBitacora = (r) => ({ id: r.id, alumnoId: r.alumno_id, tipo: r.tipo, nota: r.nota, autor: r.autor, fecha: r.fecha });
// la fecha de una reserva es un día (sin hora): la dejamos al mediodía local para que ninguna zona horaria la corra de día
const mapReserva = (r) => ({
  id: r.id, alumnoId: r.alumno_id, fecha: `${r.fecha}T12:00:00`, hora: r.hora, tipo: r.tipo,
  duracion: r.duracion, sede: r.sede, estado: r.estado,
});
const mapPago = (r) => ({
  id: r.id, alumnoId: r.alumno_id, concepto: r.concepto, metodo: r.metodo, monto: Number(r.monto),
  moneda: r.moneda, periodicidad: r.periodicidad, fecha: r.fecha, estado: r.estado,
  registradoEn: r.registrado_en || r.fecha,
});
const mapCheckin = (r) => ({
  id: r.id, nombre: r.nombre, sede: r.sede, tipo: r.tipo || "entrada", resumen: r.resumen,
  fotoUrl: urlFoto("checkins", r.foto_path), estado: r.estado, fecha: r.fecha, registradoPor: r.registrado_por,
});
const mapAsistencia = (r) => ({
  id: r.id, alumnoId: r.alumno_id, fecha: r.fecha, sede: r.sede, presente: r.presente, registradoPor: r.registrado_por,
});
const mapEvidencia = (r) => ({
  id: r.id, alumnoId: r.alumno_id, alumnoNombre: r.alumno_nombre, tipo: r.tipo, comentario: r.comentario,
  fotoUrl: urlFoto("evidencias", r.foto_path), fecha: r.fecha,
  feedback: r.feedback, feedbackAutor: r.feedback_autor,
});
const mapSolicitud = (r) => ({
  id: r.id, nombre: r.nombre, edad: r.edad, telefono: r.telefono, pais: r.pais, zona: r.zona, sede: r.sede,
  mensaje: r.mensaje, estado: r.estado, fecha: r.fecha, userId: r.user_id, correo: r.correo || "",
});
const mapInscripcion = (r) => ({
  id: r.id, nombre: r.nombre, telefono: r.telefono, planId: r.plan_id, duracionId: r.duracion_id,
  planNombre: r.plan_nombre, duracionLabel: r.duracion_label, monto: Number(r.monto), moneda: r.moneda,
  tallaPlayera: r.talla_playera, estado: r.estado, fecha: r.fecha,
});
const mapObjetivo = (r) => ({ id: r.id, categoria: r.categoria, profe: r.profe, titulo: r.titulo, detalle: r.detalle, fecha: r.fecha });
const mapPerfil = (r) => ({
  id: r.id, nombre: r.nombre, telefono: r.telefono, pais: r.pais, rol: r.rol, rolSolicitado: r.rol_solicitado,
  bio: r.bio || "", fotoUrl: urlFoto("avatares", r.foto_path),
});
const mapMensaje = (r) => ({
  id: r.id, tipo: r.tipo, sede: r.sede, categoria: r.categoria, profeId: r.profe_id, alumnoId: r.alumno_id,
  autorId: r.autor_id, autorNombre: r.autor_nombre, autorRol: r.autor_rol, contenido: r.contenido, fecha: r.creado_en,
});
const mapDatoSalud = (r) => ({
  id: r.id, alumnoId: r.alumno_id, tipo: r.tipo, fecha: r.fecha, valor: Number(r.valor),
  detalle: r.detalle, platformId: r.platform_id, fuente: r.fuente, datos: r.datos || null,
});

const TABLAS = {
  alumnos:       { tabla: "alumnos",             orden: ["alta", false],   map: mapAlumno },
  bitacora:      { tabla: "bitacora",            orden: ["fecha", false],  map: mapBitacora },
  reservas:      { tabla: "reservas",            orden: ["fecha", true],   map: mapReserva },
  pagos:         { tabla: "pagos",               orden: ["fecha", false],  map: mapPago },
  checkins:      { tabla: "checkins",            orden: ["fecha", false],  map: mapCheckin },
  asistencias:   { tabla: "asistencias",         orden: ["fecha", false],  map: mapAsistencia },
  evidencias:    { tabla: "evidencias",          orden: ["fecha", false],  map: mapEvidencia },
  solicitudes:   { tabla: "solicitudes",         orden: ["fecha", false],  map: mapSolicitud },
  inscripciones: { tabla: "inscripciones",       orden: ["fecha", false],  map: mapInscripcion },
  objetivos:     { tabla: "objetivos_categoria", orden: ["fecha", false],  map: mapObjetivo },
  perfiles:      { tabla: "perfiles",            orden: ["creado_en", true], map: mapPerfil },
  mensajes:      { tabla: "mensajes",            orden: ["creado_en", true], map: mapMensaje },
  datosSalud:    { tabla: "datos_salud",         orden: ["fecha", true],   map: mapDatoSalud },
  bloqueos:      { tabla: "bloqueos",            orden: ["creado_en", false], map: (r) => ({ id: r.bloqueado_id, nombre: r.bloqueado_nombre }) },
  // solo le llegan al dueño (los demás reciben la lista vacía por RLS)
  reportes:      { tabla: "reportes_mensajes",   orden: ["creado_en", false], map: (r) => ({
    id: r.id, mensajeId: r.mensaje_id, autorId: r.autor_id, autorNombre: r.autor_nombre, contenido: r.contenido,
    reportadoPor: r.reportado_por_nombre, motivo: r.motivo, estado: r.estado, fecha: r.creado_en,
  }) },
};

// tablas que no se pudieron traer en el último intento (por mala señal):
// el panel avisa con un botón de "Reintentar" en vez de mostrar listas vacías
const fallidas = new Set();
const esDeRed = (error) => /load failed|failed to fetch|networkerror|network request failed|timeout/i.test(String(error?.message || error));

async function cargar(clave) {
  const def = TABLAS[clave];
  const { data, error } = await sb.from(def.tabla).select("*").order(def.orden[0], { ascending: def.orden[1] });
  if (error) {
    console.warn(`No se pudo cargar "${def.tabla}":`, error.message);
    if (esDeRed(error)) fallidas.add(clave);
    return;
  }
  fallidas.delete(clave);
  C[clave] = (data || []).map(def.map);
}

let cargandoPara = null;   // promesa en curso (evita cargar dos veces a la vez)
let cargadoDe = null;      // id de la cuenta para la que ya está cargado

async function insertar(tabla, filas) {
  const { data, error } = await sb.from(tabla).insert(filas).select();
  if (error) throw error;
  return data;
}

export const Store = {
  SEDES, CATEGORIAS, SEDE_CATEGORIAS, TALLAS, DIAS_DISPONIBLES, HORAS_DISPONIBLES,

  /* ---- ciclo de vida ---- */
  // carga todo lo que la cuenta actual tiene permiso de ver
  load(userId) {
    if (cargadoDe === userId) return Promise.resolve();
    if (cargandoPara && cargandoPara.userId === userId) return cargandoPara.promesa;
    const promesa = Promise.all(Object.keys(TABLAS).map(cargar)).then(() => { cargadoDe = userId; });
    cargandoPara = { userId, promesa };
    return promesa;
  },
  clear() {
    for (const k of Object.keys(C)) C[k] = [];
    fallidas.clear();
    cargadoDe = null;
    cargandoPara = null;
  },
  recargar(...claves) { return Promise.all(claves.map(cargar)); },
  hayDatosSinCargar() { return fallidas.size > 0; },
  // vuelve a traer todas las tablas (lo que cambió otra persona mientras
  // esta pantalla estaba abierta: profe asignado, pagos, mensajes…)
  refrescar() { return Promise.all(Object.keys(TABLAS).map(cargar)); },

  /* ---- alumnos ---- */
  alumnos() { return C.alumnos; },
  // para listas/estadísticas del staff: deja afuera a los dados de baja
  // (su ficha y su historial siguen intactos, solo no aparecen en el roster)
  alumnosActivos() { return C.alumnos.filter((a) => a.activo !== false); },
  alumnosDeBaja() { return C.alumnos.filter((a) => a.activo === false); },
  alumno(id) { return C.alumnos.find((a) => a.id === id) || null; },
  async addAlumno(d) {
    const [fila] = await insertar("alumnos", {
      nombre: d.nombre, categoria: d.categoria, sedes: d.sedes, coach: d.coach || null, coach_id: d.coachId || null,
      moneda: d.moneda, telefono: d.telefono, correo: d.correo, talla_playera: d.tallaPlayera, avatar: iniciales(d.nombre),
    });
    await cargar("alumnos");
    return mapAlumno(fila);
  },
  // solo el dueño agrega/quita sedes de un alumno — por ejemplo, uno que
  // entrena en Polanco Y en Metepec (se controla en la UI, igual que la
  // categoría / el profe a cargo)
  async asignarSedes(alumnoId, sedes) {
    const { error } = await sb.from("alumnos").update({ sedes }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  async actualizarEvaluacion(id, patch) {
    const a = this.alumno(id);
    const evaluacion = { ...(a?.evaluacion || {}), ...patch };
    const { error } = await sb.from("alumnos").update({ evaluacion }).eq("id", id);
    if (error) throw error;
    await cargar("alumnos");
  },
  async asignarCoach(alumnoId, coachId) {
    const coach = C.perfiles.find((p) => p.id === coachId);
    const { error } = await sb.from("alumnos").update({ coach_id: coachId || null, coach: coach?.nombre || null }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  // solo el dueño asigna/cambia la división de un jugador (se controla en
  // la UI, igual que el profe a cargo — ver AlumnoDetail en app.js)
  async asignarCategoria(alumnoId, categoria) {
    const { error } = await sb.from("alumnos").update({ categoria: categoria || null }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  // el alumno/papá solo puede declarar su fecha de pago UNA vez (ver
  // declararFechaPago / declarar_fecha_pago). Si se equivocó, o hay que
  // corregirla más adelante, la única forma es que el dueño la edite acá
  // (se controla en la UI, igual que la categoría / el profe a cargo).
  //
  // Lo que fija el dueño MANDA: se guarda además el momento en que la fijó
  // (fecha_pago_fijada_en), y los pagos registrados antes de ese momento
  // dejan de contar para la fecha de corte (ver fechaVencimiento en app.js).
  // Así, si pone "10 de octubre", la fecha de corte es el 10 de octubre
  // aunque hubiera un pago cargado antes.
  async corregirFechaPago(alumnoId, fecha, periodicidad) {
    const base = { fecha_pago_inicial: fecha || null, periodicidad_pago: fecha ? (periodicidad || "mensual") : null };
    let { error } = await sb.from("alumnos")
      .update({ ...base, fecha_pago_fijada_en: fecha ? new Date().toISOString() : null }).eq("id", alumnoId);
    // si la base todavía no tiene esa columna (falta correr schema.sql), al
    // menos se guarda la fecha como antes
    if (error && /fecha_pago_fijada_en/.test(error.message || "")) {
      ({ error } = await sb.from("alumnos").update(base).eq("id", alumnoId));
    }
    if (error) throw error;
    await cargar("alumnos");
  },
  // Pone el mismo día del mes como fecha límite a TODOS los alumnos activos
  // (ej. "todos pagan a más tardar el 10"). A diferencia de corregir uno por
  // uno, esto NO descarta los pagos ya registrados: quien pagó este mes
  // sigue al corriente y su siguiente límite es el mes que viene.
  async fijarDiaLimiteATodos(fechaYMD) {
    let { error } = await sb.from("alumnos")
      .update({ fecha_pago_inicial: fechaYMD, fecha_pago_fijada_en: null }).eq("activo", true);
    if (error && /fecha_pago_fijada_en/.test(error.message || "")) {
      ({ error } = await sb.from("alumnos").update({ fecha_pago_inicial: fechaYMD }).eq("activo", true));
    }
    if (error) throw error;
    const r2 = await sb.from("alumnos").update({ periodicidad_pago: "mensual" }).eq("activo", true).is("periodicidad_pago", null);
    if (r2.error) throw r2.error;
    await cargar("alumnos");
  },
  // dar de baja / reactivar sin borrar nada (historial, pagos, evidencias
  // quedan intactos) — a diferencia de eliminarAlumno, que sí borra todo.
  async cambiarActivo(alumnoId, activo) {
    const { error } = await sb.from("alumnos").update({ activo }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  async guardarContacto(alumnoId, { telefono, correo }) {
    const { error } = await sb.from("alumnos").update({ telefono: telefono || null, correo: correo || null }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  // cuentas ligadas al alumno, con su correo (solo le responde al dueño)
  async contactoDe(alumnoId) {
    const { data, error } = await sb.rpc("contacto_alumno", { p_alumno: alumnoId });
    if (error) throw error;
    return data || [];
  },
  // el dueño prende/apaga un extra a mano (alumnos de prueba, o un pago que
  // no pasó por la app). Prendido a mano no vence; los pagos de Mercado Pago
  // ponen su fecha solos (webhook-mp).
  async cambiarHabitosPremium(alumnoId, habitosPremium) {
    const { error } = await sb.from("alumnos").update({ habitos_premium: habitosPremium, habitos_vence: null }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  async cambiarCoachIa(alumnoId, coachIa) {
    const { error } = await sb.from("alumnos").update({ coach_ia: coachIa, coach_ia_vence: null }).eq("id", alumnoId);
    if (error) throw error;
    await cargar("alumnos");
  },
  async eliminarAlumno(id) {
    const { error } = await sb.from("alumnos").delete().eq("id", id);
    if (error) throw error;
    await Promise.all(["alumnos", "bitacora", "reservas", "pagos", "asistencias", "evidencias"].map(cargar));
  },
  // el papá / alumno escribe el código que le dio la academia
  async vincularAlumno(codigo) {
    const { error } = await sb.rpc("vincular_alumno", { p_codigo: codigo });
    if (error) throw error;
    await Promise.all(Object.keys(TABLAS).map(cargar));
  },
  // el papá/alumno declara SU fecha de pago una sola vez — la base de
  // datos rechaza el pedido si ya estaba puesta (ver declarar_fecha_pago)
  async declararFechaPago(alumnoId, fecha, periodicidad) {
    const { error } = await sb.rpc("declarar_fecha_pago", { p_alumno_id: alumnoId, p_fecha: fecha, p_periodicidad: periodicidad });
    if (error) throw error;
    await cargar("alumnos");
  },

  /* ---- staff (para asignar profes) ---- */
  perfiles() { return C.perfiles; },
  coaches() { return C.perfiles.filter((p) => p.rol === "profe" || p.rol === "dueño"); },
  profesPendientes() { return C.perfiles.filter((p) => p.rol === "alumno" && p.rolSolicitado === "profe"); },
  async aprobarProfe(id) {
    const { error } = await sb.from("perfiles").update({ rol: "profe" }).eq("id", id);
    if (error) throw error;
    await cargar("perfiles");
  },
  // le quita el acceso de profe (vuelve a ser cuenta de alumno/papá) y deja
  // sin profe a los alumnos que tenía, incluidos los dados de baja, para que
  // los vea cualquier profe y se puedan reasignar. Se borra también su
  // solicitud para que no vuelva a salir en "Profes por aprobar".
  async quitarProfe(id) {
    const { error: e1 } = await sb.from("alumnos").update({ coach_id: null, coach: null }).eq("coach_id", id);
    if (e1) throw e1;
    const { error: e2 } = await sb.from("perfiles").update({ rol: "alumno", rol_solicitado: null }).eq("id", id);
    if (e2) throw e2;
    await Promise.all([cargar("alumnos"), cargar("perfiles")]);
  },
  // solo el dueño puede cambiar el rol de una cuenta (lo exige la base de datos)
  async cambiarRol(id, rol) {
    const { error } = await sb.from("perfiles").update({ rol }).eq("id", id);
    if (error) throw error;
    await cargar("perfiles");
  },

  /* ---- bitácora / reportes ---- */
  bitacoraDe(alumnoId) {
    return C.bitacora.filter((b) => b.alumnoId === alumnoId).sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
  },
  async addBitacora({ alumnoId, tipo, nota, fecha, autor }) {
    await insertar("bitacora", { alumno_id: alumnoId, tipo, nota, autor, fecha: fecha || new Date().toISOString() });
    await cargar("bitacora");
  },

  /* ---- agenda ---- */
  reservas() {
    return C.reservas.slice().sort((a, b) => new Date(a.fecha.slice(0, 10) + "T" + a.hora) - new Date(b.fecha.slice(0, 10) + "T" + b.hora));
  },
  async addReserva({ alumnoId = null, fecha, hora, tipo, duracion, sede, estado = "confirmada" }) {
    const filas = await insertar("reservas", { alumno_id: alumnoId, fecha: aYMD(fecha), hora, tipo, duracion, sede, estado });
    await cargar("reservas");
    return filas?.[0]?.id || null;
  },
  async borrarReserva(id) {
    const { error } = await sb.from("reservas").delete().eq("id", id);
    if (error) throw error;
    await cargar("reservas");
  },
  async reservar(id, alumnoId) {
    const { error } = await sb.from("reservas").update({ alumno_id: alumnoId, estado: "confirmada" }).eq("id", id);
    if (error) throw error;
    await cargar("reservas");
  },
  // crea huecos disponibles para los próximos martes/miércoles/viernes a las 4 horas fijas
  async generarHorariosSemana(sede, semanas = 1) {
    const filas = [];
    for (let s = 0; s < semanas; s++) {
      for (const dia of DIAS_DISPONIBLES) {
        const fecha = toYMD(proximaFecha(dia, s));
        for (const hora of HORAS_DISPONIBLES) {
          const yaExiste = C.reservas.some((r) => r.fecha.slice(0, 10) === fecha && r.hora === hora && r.sede === sede);
          if (!yaExiste) filas.push({ alumno_id: null, fecha, hora, tipo: "Entrenamiento individual", duracion: 60, sede, estado: "disponible" });
        }
      }
    }
    if (filas.length) {
      await insertar("reservas", filas);
      await cargar("reservas");
    }
    return filas.length;
  },

  /* ---- asistencia ---- */
  asistencias() { return C.asistencias; },
  asistenciasDe(fecha, sede) { return C.asistencias.filter((a) => a.fecha === fecha && a.sede === sede); },
  asistenciasAlumno(alumnoId) { return C.asistencias.filter((a) => a.alumnoId === alumnoId); },
  // veces que asistió en los últimos N días
  conteoAsistencia(alumnoId, dias = 30) {
    const desde = toYMD(new Date(Date.now() - dias * 86400000));
    return C.asistencias.filter((a) => a.alumnoId === alumnoId && a.presente && a.fecha >= desde).length;
  },
  // items: [{ alumnoId, presente }]
  async guardarAsistencias(fecha, sede, items, registradoPor) {
    if (!items.length) return;
    const filas = items.map((i) => ({ alumno_id: i.alumnoId, fecha, sede, presente: i.presente, registrado_por: registradoPor }));
    const { error } = await sb.from("asistencias").upsert(filas, { onConflict: "alumno_id,fecha,sede" });
    if (error) throw error;
    await cargar("asistencias");
  },

  /* ---- solicitudes de clase de prueba ---- */
  solicitudes() { return C.solicitudes; },
  async addSolicitud(e) {
    await insertar("solicitudes", {
      nombre: e.nombre, edad: e.edad, telefono: e.telefono, pais: e.pais, zona: e.zona, sede: e.sede, mensaje: e.mensaje,
    });
    await cargar("solicitudes");
  },
  async actualizarSolicitud(id, estado) {
    const { error } = await sb.from("solicitudes").update({ estado }).eq("id", id);
    if (error) throw error;
    await cargar("solicitudes");
  },
  // el dueño confirma la clase de prueba: esto da de alta al alumno con los
  // datos de la solicitud y liga la cuenta que la mandó — así se desbloquea
  // toda la app para esa cuenta sin tener que pedirle ningún código.
  async confirmarSolicitud(s) {
    const [fila] = await insertar("alumnos", {
      nombre: s.nombre, sedes: [s.sede], telefono: s.telefono || null, correo: s.correo || null, avatar: iniciales(s.nombre),
    });
    // alumno_id: si la pidió en la página y todavía no crea su cuenta, al
    // crearla se liga sola (ligar_solicitud). La cuenta se lee de vuelta
    // porque pudo crearla después de que se cargó esta lista.
    const { data: guardada, error: errEstado } = await sb.from("solicitudes")
      .update({ estado: "confirmada", alumno_id: fila.id }).eq("id", s.id).select("user_id").single();
    if (errEstado) throw errEstado;
    if (guardada.user_id) {
      const { error } = await sb.from("alumno_usuarios").insert({ alumno_id: fila.id, user_id: guardada.user_id });
      if (error) throw error;
    }
    await Promise.all(["alumnos", "solicitudes"].map(cargar));
    return { ...mapAlumno(fila), conCuenta: !!guardada.user_id };
  },

  /* ---- inscripciones ---- */
  inscripciones() { return C.inscripciones; },
  async addInscripcion(e) {
    await insertar("inscripciones", {
      nombre: e.nombre, telefono: e.telefono, plan_id: e.planId, duracion_id: e.duracionId,
      plan_nombre: e.planNombre, duracion_label: e.duracionLabel, monto: e.monto, moneda: e.moneda,
      talla_playera: e.tallaPlayera,
    });
    await cargar("inscripciones");
  },
  async actualizarInscripcion(id, estado) {
    const { error } = await sb.from("inscripciones").update({ estado }).eq("id", id);
    if (error) throw error;
    await cargar("inscripciones");
  },

  /* ---- mi perfil (foto y bio) ---- */
  async guardarPerfil(userId, { bio, fotoBlob }) {
    const patch = { bio: bio || null };
    if (fotoBlob) {
      // nombre nuevo cada vez: así el navegador no se queda con la foto vieja
      patch.foto_path = `${userId}-${Date.now()}.jpg`;
      const { error: upErr } = await sb.storage.from("avatares").upload(patch.foto_path, fotoBlob, { contentType: "image/jpeg" });
      if (upErr) throw upErr;
    }
    const { data, error } = await sb.from("perfiles").update(patch).eq("id", userId).select().maybeSingle();
    if (error) throw error;
    await cargar("perfiles");
    return data ? mapPerfil(data) : null;
  },

  /* ---- pagos ---- */
  pagos() { return C.pagos.slice().sort((a, b) => new Date(b.fecha) - new Date(a.fecha)); },
  async addPago(e) {
    const fila = {
      alumno_id: e.alumnoId || null, concepto: e.concepto, metodo: e.metodo, monto: e.monto, moneda: e.moneda,
      periodicidad: e.periodicidad || null, estado: e.estado || "pendiente",
    };
    if (e.fecha) fila.fecha = e.fecha; // si no, la base pone "ahora"
    await insertar("pagos", fila);
    await cargar("pagos");
  },
  // un cobro que estaba "pendiente" ya se pagó: cuenta desde hoy
  async marcarPagoPagado(id, periodicidad) {
    const patch = { estado: "pagado", fecha: new Date().toISOString() };
    if (periodicidad) patch.periodicidad = periodicidad;
    const { error } = await sb.from("pagos").update(patch).eq("id", id);
    if (error) throw error;
    await cargar("pagos");
  },
  async borrarPago(id) {
    const { error } = await sb.from("pagos").delete().eq("id", id);
    if (error) throw error;
    await cargar("pagos");
  },
  // avisa una sola vez por (alumno, tipo de aviso, fecha de corte): si ya se
  // había mandado ese mismo aviso antes, devuelve false y no hay que volver
  // a notificar. Se apoya en la restricción "unique" de la tabla — así no
  // hace falta consultar primero (sin condición de carrera).
  async intentarMarcarRecordatorio(alumnoId, tipo, fechaVenc) {
    const { error } = await sb.from("recordatorios_enviados")
      .insert({ alumno_id: alumnoId, tipo, fecha_venc: fechaVenc });
    if (error) {
      if (error.code === "23505") return false; // ya se había mandado
      throw error;
    }
    return true;
  },

  /* ---- check-in / check-out ---- */
  checkins() { return C.checkins.slice().sort((a, b) => new Date(b.fecha) - new Date(a.fecha)); },
  // devuelve el registro creado (para poder marcar después si el email salió o no)
  async addCheckin({ nombre, sede, tipo = "entrada", resumen = null, fotoBlob = null, estado = "guardado" }) {
    let fotoPath = null;
    if (fotoBlob) {
      fotoPath = `${Date.now()}-${uid("ck")}.jpg`;
      const { error: upErr } = await sb.storage.from("checkins").upload(fotoPath, fotoBlob, { contentType: "image/jpeg" });
      if (upErr) throw upErr;
    }
    const [fila] = await insertar("checkins", { nombre, sede, tipo, resumen, foto_path: fotoPath, estado });
    await cargar("checkins");
    return mapCheckin(fila);
  },
  async updateCheckin(id, patch) {
    const { error } = await sb.from("checkins").update(patch).eq("id", id);
    if (error) throw error;
    await cargar("checkins");
  },

  /* ---- objetivos por categoría (sección de profes) ---- */
  objetivosCategoria() { return C.objetivos.slice().sort((a, b) => new Date(b.fecha) - new Date(a.fecha)); },
  async addObjetivoCategoria(e) {
    await insertar("objetivos_categoria", { categoria: e.categoria, profe: e.profe, titulo: e.titulo, detalle: e.detalle });
    await cargar("objetivos");
  },

  /* ---- evidencias (pruebas que sube el alumno: gym, comidas, etc.) ---- */
  evidencias() { return C.evidencias; },
  evidenciasDe(alumnoId) { return C.evidencias.filter((e) => e.alumnoId === alumnoId); },
  // el comentario del profe sobre un hábito que subió el alumno
  async comentarEvidencia(id, feedback, autor) {
    const { error } = await sb.from("evidencias")
      .update({ feedback, feedback_autor: autor, feedback_fecha: new Date().toISOString() }).eq("id", id);
    if (error) throw error;
    await cargar("evidencias");
  },
  async addEvidencia({ alumnoId, alumnoNombre, tipo, comentario, fotoBlob }) {
    let fotoPath = null;
    if (fotoBlob) {
      fotoPath = `${Date.now()}-${uid("ev")}.jpg`;
      const { error: upErr } = await sb.storage.from("evidencias").upload(fotoPath, fotoBlob, { contentType: "image/jpeg" });
      if (upErr) throw upErr;
    }
    await insertar("evidencias", { alumno_id: alumnoId, alumno_nombre: alumnoNombre, tipo, comentario, foto_path: fotoPath });
    await cargar("evidencias");
  },

  /* ---- datos de salud (Apple Salud / Health Connect, vía HealthKit) ---- */
  datosSaludDe(alumnoId) {
    return C.datosSalud.filter((d) => d.alumnoId === alumnoId).sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
  },
  // guarda los agregados diarios (calorías, sueño, pasos) y los entrenamientos
  // que llegan del reloj. Todo se identifica por (alumno, platform_id): en
  // los diarios es "tipo|fecha" (se pisa el de ese día), en los
  // entrenamientos el id que les da HealthKit/Health Connect — por eso un
  // re-sync no duplica.
  async sincronizarSalud(alumnoId, diarios, entrenamientos) {
    if (diarios.length) {
      const { error } = await sb.from("datos_salud")
        .upsert(diarios.map((d) => ({
          alumno_id: alumnoId, tipo: d.tipo, fecha: d.fecha, valor: d.valor,
          platform_id: `${d.tipo}|${d.fecha}`, fuente: "Apple Health",
        })), { onConflict: "alumno_id,platform_id" });
      if (error) throw error;
    }
    if (entrenamientos.length) {
      const { error } = await sb.from("datos_salud")
        .upsert(entrenamientos.map((w) => ({
          alumno_id: alumnoId, tipo: "entrenamiento", fecha: w.fecha, valor: w.valor,
          detalle: w.detalle, platform_id: w.platformId, fuente: "Apple Health", datos: w.datos,
        })), { onConflict: "alumno_id,platform_id" });
      if (error) throw error;
    }
    await cargar("datosSalud");
  },
  datoSalud(id) { return C.datosSalud.find((d) => d.id === id) || null; },
  // peso (kg) y estatura (cm) a mano. El id lleva la cuenta que lo anotó: cada
  // quien solo puede corregir lo suyo (ver "datos_salud actualizar")
  async guardarMedidas(alumnoId, { peso, estatura }, userId, fecha) {
    const filas = [["peso", peso], ["estatura", estatura]].filter(([, valor]) => valor)
      .map(([tipo, valor]) => ({ alumno_id: alumnoId, tipo, fecha, valor, platform_id: `${tipo}|${fecha}|${userId}`, fuente: "Manual" }));
    const { error } = await sb.from("datos_salud").upsert(filas, { onConflict: "alumno_id,platform_id" });
    if (error) throw error;
    await cargar("datosSalud");
  },

  /* ---- chat (canales por sede+categoría + mensajes directos con un profe) ---- */
  // sin los mensajes de quien esta cuenta bloqueó
  mensajes() {
    if (!C.bloqueos.length) return C.mensajes;
    const bloqueados = new Set(C.bloqueos.map((b) => b.id));
    return C.mensajes.filter((m) => !bloqueados.has(m.autorId));
  },
  mensajesCategoria(sede, categoria) {
    return this.mensajes().filter((m) => m.tipo === "categoria" && m.sede === sede && m.categoria === categoria)
      .sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
  },
  mensajesDirectos(alumnoId, profeId) {
    return this.mensajes().filter((m) => m.tipo === "directo" && m.alumnoId === alumnoId && m.profeId === profeId)
      .sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
  },
  async enviarMensajeCategoria(sede, categoria, contenido, autorId, autorNombre, autorRol) {
    await insertar("mensajes", { tipo: "categoria", sede, categoria, contenido, autor_id: autorId, autor_nombre: autorNombre, autor_rol: autorRol });
    await cargar("mensajes");
  },
  async enviarMensajeDirecto(alumnoId, profeId, contenido, autorId, autorNombre, autorRol) {
    await insertar("mensajes", { tipo: "directo", alumno_id: alumnoId, profe_id: profeId, contenido, autor_id: autorId, autor_nombre: autorNombre, autor_rol: autorRol });
    await cargar("mensajes");
  },

  /* ---- moderación del chat: reportar, bloquear, borrar ---- */
  bloqueados() { return C.bloqueos; },
  async bloquear(userId, nombre) {
    const { error } = await sb.from("bloqueos").upsert({ bloqueado_id: userId, bloqueado_nombre: nombre });
    if (error) throw error;
    await cargar("bloqueos");
  },
  async desbloquear(userId) {
    const { error } = await sb.from("bloqueos").delete().eq("bloqueado_id", userId);
    if (error) throw error;
    await cargar("bloqueos");
  },
  async reportarMensaje(m, motivo, reportadoPorNombre) {
    // sin .select(): quien reporta no tiene permiso de leer la tabla de reportes
    const { error } = await sb.from("reportes_mensajes").insert({
      mensaje_id: m.id, autor_id: m.autorId, autor_nombre: m.autorNombre, contenido: m.contenido,
      reportado_por_nombre: reportadoPorNombre, motivo,
    });
    if (error) throw error;
  },
  reportesPendientes() { return C.reportes.filter((r) => r.estado === "pendiente"); },
  async cerrarReporte(id) {
    const { error } = await sb.from("reportes_mensajes").update({ estado: "revisado" }).eq("id", id);
    if (error) throw error;
    await cargar("reportes");
  },
  async borrarMensaje(id) {
    const { error } = await sb.from("mensajes").delete().eq("id", id);
    if (error) throw error;
    await cargar("mensajes");
  },

  /* ---- configuración local (punto de equilibrio) ---- */
  config() { return state.config; },
  setCostosFijos(monto) {
    state.config.costosFijosMXN = monto;
    saveLocal();
  },
};

export { toYMD };
