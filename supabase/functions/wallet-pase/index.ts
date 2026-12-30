// Millán Academy — credencial del alumno y pase de Apple Wallet.
//
// Hace cuatro cosas:
//  1. La app pide la credencial de un alumno (datos, foto y QR), el enlace
//     para agregarla a Apple Wallet, o guarda su foto.
//  2. El personal escanea el QR y ve si el alumno está vigente.
//  3. El iPhone registra el pase y pide la versión nueva (rutas /v1/… que
//     define Apple).
//  4. Un Cron revisa cada pocos minutos qué pases cambiaron (pagó, venció,
//     cambió de sede…) y le avisa a los teléfonos que los tienen.
//
// Puesta en marcha (una sola vez):
// 1. Correr supabase/schema.sql (última sección).
// 2. Supabase → Edge Functions → Create function "wallet-pase", pegar este
//    archivo y APAGAR "Verify JWT": el iPhone y el Cron no traen sesión.
//    Cada llamada se valida aquí adentro con su propia clave.
// 3. Secrets (en texto PEM, con todo y las líneas BEGIN/END):
//      WALLET_CERT  = el certificado del Pass Type ID
//      WALLET_KEY   = su llave privada
//      WALLET_WWDR  = el certificado intermedio de Apple que lo firmó
//    El Pass Type ID y el Team ID se leen del certificado. Se renueva cada
//    año: hay que cambiar WALLET_CERT antes de que venza.
// 4. Cron cada 5 minutos: POST {"accion":"revisar"} con el encabezado
//    x-cron-secret = el mismo CRON_SECRET de revisar-avisos-pago.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import forge from "npm:node-forge@1.6.0";
import qrcode from "npm:qrcode-generator@2.0.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// Llave nueva de Supabase; si no está, cae a la vieja (ver webhook-mp).
const SERVICE_ROLE_KEY = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")["default"]
  || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";
// por si al pegar el secreto los saltos de línea quedaron como "\n"
const pem = (nombre: string) => (Deno.env.get(nombre) || "").replace(/\\n/g, "\n").trim();
const WALLET_CERT = pem("WALLET_CERT");
const WALLET_KEY = pem("WALLET_KEY");
const WALLET_WWDR = pem("WALLET_WWDR");
const walletListo = () => !!(WALLET_CERT && WALLET_KEY && WALLET_WWDR);

const SITIO = "https://millanacademy.com";
const BASE = `${SUPABASE_URL}/functions/v1/wallet-pase`;
const APNS = "https://api.push.apple.com/3/device/";
const BUCKET = "fotos-alumnos";

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

/* ---------------- fecha límite y estado ---------------- */
// Misma lógica que fechaVencimiento en app.js y en revisar-avisos-pago: si
// cambia en una, hay que cambiarla en las tres. Todo va en UTC al mediodía.
function dia(v: string | Date): Date {
  const s = typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
  return new Date(`${s}T12:00:00Z`);
}
function diaMx(v: string | Date): Date {
  return dia(new Date(v).toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" }));
}
const mesesDe = (periodicidad: string) => periodicidad === "anual" ? 12 : periodicidad === "6meses" ? 6 : 1;
function sumarPeriodo(fecha: string | Date, periodicidad: string): Date {
  const d = dia(fecha);
  d.setUTCMonth(d.getUTCMonth() + mesesDe(periodicidad));
  return d;
}

type Alumno = {
  id: string; nombre: string; categoria: string | null; sedes: string[] | null; activo: boolean;
  folio: number | null; foto_path: string | null;
  fecha_pago_inicial: string | null; periodicidad_pago: string | null; fecha_pago_fijada_en: string | null;
};
type Pago = { alumno_id: string; estado: string; periodicidad: string | null; fecha: string; registrado_en: string | null };
const COLUMNAS_ALUMNO = "id, nombre, categoria, sedes, activo, folio, foto_path, fecha_pago_inicial, periodicidad_pago, fecha_pago_fijada_en";

function pagosQueCuentan(alumno: Alumno, todos: Pago[]): Pago[] {
  const fijadaEn = alumno.fecha_pago_fijada_en ? new Date(alumno.fecha_pago_fijada_en).getTime() : 0;
  return todos
    .filter((p) => p.alumno_id === alumno.id && p.estado === "pagado" && p.periodicidad
      && (!fijadaEn || new Date(p.registrado_en || p.fecha).getTime() > fijadaEn))
    .sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());
}

function fechaVencimiento(alumno: Alumno, todos: Pago[], hoy: Date): Date | null {
  const pagos = pagosQueCuentan(alumno, todos);
  const ancla = alumno.fecha_pago_inicial ? dia(alumno.fecha_pago_inicial) : null;
  const cadaCuanto = alumno.periodicidad_pago || "mensual";
  if (!ancla) {
    const ultimo = pagos[pagos.length - 1];
    return ultimo ? sumarPeriodo(diaMx(ultimo.fecha), ultimo.periodicidad!) : null;
  }
  const limiteHasta = (tope: Date): Date | null => {
    if (ancla > tope) return null;
    let d = ancla;
    for (let i = 0; i < 600; i++) {
      const sig = sumarPeriodo(d, cadaCuanto);
      if (sig > tope) break;
      d = sig;
    }
    return d;
  };
  const masDias = (d: Date, n: number) => { const r = new Date(d); r.setUTCDate(r.getUTCDate() + n); return r; };
  const unPeriodoAntes = (d: Date) => { const r = new Date(d); r.setUTCMonth(r.getUTCMonth() - mesesDe(cadaCuanto)); return r; };

  let limite: Date | null = null;
  for (const p of pagos) {
    const d = diaMx(p.fecha);
    const retoma = limite && d > masDias(sumarPeriodo(limite, cadaCuanto), 15);
    if (limite && !retoma) { limite = sumarPeriodo(limite, p.periodicidad!); continue; }
    const antes: Date = limiteHasta(d) || unPeriodoAntes(ancla);
    const despues = sumarPeriodo(antes, cadaCuanto);
    const cubre = d.getTime() - antes.getTime() <= despues.getTime() - d.getTime() ? antes : despues;
    if (cubre < ancla) continue;
    limite = sumarPeriodo(cubre, p.periodicidad!);
  }
  return limite || limiteHasta(hoy) || ancla;
}

const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const MESES_LARGOS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
const PLAN: Record<string, string> = { mensual: "Mensual", "6meses": "6 meses", anual: "Anual" };
const fechaCorta = (d: Date) => `${d.getUTCDate()} ${MESES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

type Credencial = {
  estado: "vigente" | "vencido" | "baja"; nombre: string; folio: string; sede: string; division: string;
  plan: string; vence: string; venceTexto: string; mes: string;
};

// null = todavía no hay ni fecha límite ni pagos: no hay qué mostrar
function credencialDe(alumno: Alumno, pagos: Pago[], hoy: Date): Credencial | null {
  const vence = fechaVencimiento(alumno, pagos, hoy);
  if (!vence) return null;
  const ultimo = pagosQueCuentan(alumno, pagos).pop();
  const periodicidad = ultimo?.periodicidad || alumno.periodicidad_pago || "mensual";
  // el mes que ampara: del 15 de enero al 15 de febrero es "Enero"
  const desde = new Date(vence);
  desde.setUTCMonth(desde.getUTCMonth() - mesesDe(periodicidad));
  const corto = (d: Date) => `${MESES[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
  return {
    // el día límite todavía cuenta como vigente, igual que en la app
    estado: alumno.activo === false ? "baja" : vence >= hoy ? "vigente" : "vencido",
    nombre: alumno.nombre,
    folio: `MA-${String(alumno.folio || 0).padStart(4, "0")}`,
    sede: (alumno.sedes || []).join(" y ") || "Sin sede",
    division: alumno.categoria || "Sin división",
    plan: PLAN[periodicidad] || periodicidad,
    vence: vence.toISOString().slice(0, 10),
    venceTexto: fechaCorta(vence),
    mes: periodicidad === "mensual"
      ? `${MESES_LARGOS[desde.getUTCMonth()]} ${desde.getUTCFullYear()}`
      : `${corto(desde)} a ${corto(vence)}`,
  };
}

/* ---------------- el pase (pass.json) ---------------- */
const enlaceQr = (qrToken: string) => `${SITIO}/app/#/pase/${qrToken}`;

let certCache: { cert: forge.pki.Certificate; wwdr: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey; tipo: string; equipo: string } | null = null;
function certificado() {
  if (certCache) return certCache;
  if (!walletListo()) throw new Error("Faltan los secrets WALLET_CERT, WALLET_KEY y WALLET_WWDR");
  const cert = forge.pki.certificateFromPem(WALLET_CERT);
  const campo = (type: string) => cert.subject.attributes.find((a) => a.type === type)?.value as string | undefined;
  const tipo = campo("0.9.2342.19200300.100.1.1"), equipo = campo("2.5.4.11");
  if (!tipo || !equipo) throw new Error("WALLET_CERT no es un certificado de Pass Type ID");
  certCache = {
    cert, tipo, equipo,
    wwdr: forge.pki.certificateFromPem(WALLET_WWDR),
    key: forge.pki.privateKeyFromPem(WALLET_KEY) as forge.pki.rsa.PrivateKey,
  };
  return certCache;
}

type Fila = { alumno_id: string; auth_token: string; qr_token: string; huella: string | null; actualizado_en: string };

function pasePara(alumno: Alumno, c: Credencial, fila: Fila) {
  const { tipo, equipo } = certificado();
  const vigente = c.estado === "vigente";
  return {
    formatVersion: 1,
    passTypeIdentifier: tipo,
    teamIdentifier: equipo,
    serialNumber: alumno.id,
    organizationName: "Millán Academy",
    description: "Credencial de alumno de Millán Academy",
    logoText: "Millán Academy",
    webServiceURL: BASE,
    authenticationToken: fila.auth_token,
    sharingProhibited: true,
    backgroundColor: vigente ? "rgb(10, 12, 10)" : "rgb(74, 77, 73)",
    foregroundColor: "rgb(255, 255, 255)",
    labelColor: vigente ? "rgb(124, 194, 107)" : "rgb(255, 180, 138)",
    // El vigente caduca solo al terminar su día límite, por si al teléfono
    // no le llega el aviso. El vencido NO lleva fecha: Wallet esconde los
    // pases caducados, y este tiene que verse para que renueve.
    ...(vigente ? { expirationDate: `${c.vence}T23:59:59-06:00` } : {}),
    ...(c.estado === "baja" ? { voided: true } : {}),
    barcodes: [{
      format: "PKBarcodeFormatQR", messageEncoding: "iso-8859-1",
      message: enlaceQr(fila.qr_token), altText: c.folio,
    }],
    generic: {
      headerFields: [{
        key: "estado", label: c.mes.toUpperCase(),
        value: vigente ? "VIGENTE" : c.estado === "baja" ? "DE BAJA" : "VENCIDO",
        changeMessage: "Tu credencial de Millán Academy ahora está: %@",
      }],
      primaryFields: [{ key: "nombre", label: "PORTERO", value: c.nombre }],
      secondaryFields: vigente
        ? [
          { key: "vence", label: "VÁLIDO HASTA", value: c.venceTexto },
          { key: "sede", label: "SEDE", value: c.sede },
          { key: "division", label: "DIVISIÓN", value: c.division.replace(/ División$/, "") },
          { key: "plan", label: "PLAN", value: c.plan },
        ]
        : [
          { key: "vence", label: "VENCIÓ EL", value: c.venceTexto },
          { key: "sede", label: "SEDE", value: c.sede },
          { key: "renovar", label: "PARA RENOVARLO", value: "Paga en la app" },
        ],
      backFields: [
        { key: "folio", label: "Folio", value: c.folio },
        { key: "division-completa", label: "División", value: c.division },
        { key: "plan-completo", label: "Plan", value: c.plan },
        { key: "renovacion", label: "Para renovar", value: "Entra a Mi suscripción en la app o en millanacademy.com. En cuanto la academia registra tu pago, este pase se actualiza solo." },
        { key: "contacto", label: "Contacto", value: "Millán Academy\n+52 722 240 4771\nmillanacademymx@gmail.com" },
      ],
    },
  };
}

async function sha256(texto: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const huellaDe = (alumno: Alumno, pase: unknown) => sha256(JSON.stringify([pase, alumno.foto_path]));

/* ---------------- archivo .pkpass (zip + firma) ---------------- */
const utf8 = (s: string) => new TextEncoder().encode(s);
const binario = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return s; };
const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

const TABLA_CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Uint8Array): number {
  let c = 0xFFFFFFFF;
  for (const x of b) c = TABLA_CRC[(c ^ x) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// zip sin comprimir: son un par de JSON y PNG (que ya vienen comprimidos)
function zip(archivos: Record<string, Uint8Array>): Uint8Array {
  const partes: Uint8Array[] = [], indice: Uint8Array[] = [];
  let pos = 0;
  for (const [nombre, datos] of Object.entries(archivos)) {
    const n = utf8(nombre), crc = crc32(datos);
    const local = new Uint8Array(30 + n.length), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(12, 0x21, true);
    l.setUint32(14, crc, true); l.setUint32(18, datos.length, true); l.setUint32(22, datos.length, true); l.setUint16(26, n.length, true);
    local.set(n, 30);
    const central = new Uint8Array(46 + n.length), c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(14, 0x21, true);
    c.setUint32(16, crc, true); c.setUint32(20, datos.length, true); c.setUint32(24, datos.length, true); c.setUint16(28, n.length, true);
    c.setUint32(42, pos, true);
    central.set(n, 46);
    partes.push(local, datos); indice.push(central);
    pos += local.length + datos.length;
  }
  const tam = indice.reduce((s, x) => s + x.length, 0);
  const fin = new Uint8Array(22), f = new DataView(fin.buffer);
  f.setUint32(0, 0x06054b50, true); f.setUint16(8, indice.length, true); f.setUint16(10, indice.length, true);
  f.setUint32(12, tam, true); f.setUint32(16, pos, true);
  const todo = new Uint8Array(pos + tam + 22);
  let i = 0;
  for (const x of [...partes, ...indice, fin]) { todo.set(x, i); i += x.length; }
  return todo;
}

function firmar(manifest: string): Uint8Array {
  const { cert, wwdr, key } = certificado();
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(manifest, "utf8");
  p7.addCertificate(cert);
  p7.addCertificate(wwdr);
  p7.addSigner({
    key, certificate: cert, digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() as unknown as string },
    ],
  });
  p7.sign({ detached: true });
  return bytes(forge.asn1.toDer(p7.toAsn1()).getBytes());
}

// los íconos viven en el sitio (assets/img/wallet) y se guardan en memoria
const imagenes = new Map<string, Uint8Array>();
async function imagen(nombre: string): Promise<Uint8Array> {
  const lista = imagenes.get(nombre);
  if (lista) return lista;
  const res = await fetch(`${SITIO}/assets/img/wallet/${nombre}`);
  if (!res.ok) throw new Error(`No se pudo traer la imagen ${nombre} (${res.status})`);
  const datos = new Uint8Array(await res.arrayBuffer());
  imagenes.set(nombre, datos);
  return datos;
}

async function armarPkpass(alumno: Alumno, pase: { generic: unknown }, vigente: boolean): Promise<Uint8Array> {
  const archivos: Record<string, Uint8Array> = { "pass.json": utf8(JSON.stringify(pase)) };
  const color = vigente ? "" : "-gris";
  await Promise.all(["icon.png", "icon@2x.png", "icon@3x.png", "logo.png", "logo@2x.png", "logo@3x.png"].map(async (n) => {
    archivos[n] = await imagen(n.startsWith("logo") ? n.replace("logo", `logo${color}`) : n);
  }));
  if (alumno.foto_path) {
    const { data } = await admin.storage.from(BUCKET).download(alumno.foto_path);
    if (data) {
      const foto = new Uint8Array(await data.arrayBuffer());
      archivos["thumbnail@2x.png"] = foto;
      archivos["thumbnail@3x.png"] = foto;
    }
  }
  const manifest = JSON.stringify(Object.fromEntries(Object.entries(archivos).map(([n, d]) =>
    [n, forge.md.sha1.create().update(binario(d)).digest().toHex()])));
  archivos["manifest.json"] = utf8(manifest);
  archivos["signature"] = firmar(manifest);
  return zip(archivos);
}

/* ---------------- lectura de datos ---------------- */
const hoyMx = () => diaMx(new Date());

async function pagosDe(ids: string[]): Promise<Pago[]> {
  const todos: Pago[] = [];
  // por tandas: Supabase entrega máximo 1000 renglones por consulta
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await admin.from("pagos").select("alumno_id, estado, periodicidad, fecha, registrado_en")
      .in("alumno_id", ids).eq("estado", "pagado").order("id").range(desde, desde + 999);
    if (error) throw error;
    todos.push(...(data as Pago[]));
    if (data.length < 1000) return todos;
  }
}
async function traerAlumno(id: string): Promise<Alumno | null> {
  const { data, error } = await admin.from("alumnos").select(COLUMNAS_ALUMNO).eq("id", id).maybeSingle();
  if (error) throw error;
  return data as Alumno | null;
}
const claveAlAzar = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function filaDe(alumnoId: string): Promise<Fila | null> {
  const { data, error } = await admin.from("wallet_pases").select("*").eq("alumno_id", alumnoId).maybeSingle();
  if (error) throw error;
  return data as Fila | null;
}
async function filaOCrear(alumnoId: string): Promise<Fila> {
  const ya = await filaDe(alumnoId);
  if (ya) return ya;
  // si dos personas la abren a la vez, gana la primera y las dos leen esa
  const { error } = await admin.from("wallet_pases").upsert(
    { alumno_id: alumnoId, auth_token: claveAlAzar(), qr_token: claveAlAzar(), actualizado_en: new Date().toISOString() },
    { onConflict: "alumno_id", ignoreDuplicates: true });
  if (error) throw error;
  return (await filaDe(alumnoId))!;
}
async function fotoFirmada(alumno: Alumno): Promise<string | null> {
  if (!alumno.foto_path) return null;
  const { data } = await admin.storage.from(BUCKET).createSignedUrl(alumno.foto_path, 3600);
  return data?.signedUrl || null;
}

function igual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
// firma del enlace de descarga: Safari no trae la sesión de la app, así que
// el enlace lleva su propio permiso, solo para ese alumno y por 5 minutos
async function firmaEnlace(fila: Fila, exp: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", utf8(fila.auth_token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const f = await crypto.subtle.sign("HMAC", k, utf8(`${fila.alumno_id}|${exp}`));
  return [...new Uint8Array(f)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function qrTrazo(texto: string) {
  const qr = qrcode(0, "M");
  qr.addData(texto);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  return { lado: n, d };
}

/* ---------------- aviso a los teléfonos ---------------- */
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function jwtApns(): Promise<string | null> {
  const p8 = pem("APNS_KEY_P8"), kid = Deno.env.get("APNS_KEY_ID"), equipo = Deno.env.get("APNS_TEAM_ID");
  if (!p8 || !kid || !equipo) return null;
  const der = bytes(atob(p8.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const texto = `${b64url(JSON.stringify({ alg: "ES256", kid }))}.${b64url(JSON.stringify({ iss: equipo, iat: Math.floor(Date.now() / 1000) }))}`;
  const firma = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(texto));
  return `${texto}.${b64url(binario(new Uint8Array(firma)))}`;
}

type Resultado = "ok" | "muerto" | "fallo";
// Apple documenta el certificado del pase para estos avisos; si el servidor
// no puede usarlo, se intenta con la llave de notificaciones de la app.
async function crearAvisador(): Promise<(token: string) => Promise<Resultado>> {
  const { tipo } = certificado();
  // deno-lint-ignore no-explicit-any
  let cliente: any = null;
  // deno-lint-ignore no-explicit-any
  try { cliente = (Deno as any).createHttpClient({ cert: WALLET_CERT, key: WALLET_KEY, http2: true }); }
  catch (err) { console.warn("wallet-pase: sin certificado de cliente:", err instanceof Error ? err.message : err); }
  const jwt = await jwtApns().catch(() => null);

  const mandar = async (token: string, conCert: boolean): Promise<Resultado> => {
    const res = await fetch(APNS + token, {
      method: "POST", body: "{}",
      headers: { "apns-topic": tipo, "apns-push-type": "background", "apns-priority": "5", ...(conCert ? {} : { authorization: `bearer ${jwt}` }) },
      ...(conCert ? { client: cliente } : {}),
    } as RequestInit);
    const motivo = res.ok ? "" : (await res.json().catch(() => ({}))).reason;
    if (res.ok) return "ok";
    console.warn(`wallet-pase: APNs rechazó (${conCert ? "certificado" : "llave"}):`, res.status, motivo);
    return res.status === 410 || motivo === "BadDeviceToken" || motivo === "Unregistered" ? "muerto" : "fallo";
  };
  return async (token) => {
    let r: Resultado = "fallo";
    if (cliente) r = await mandar(token, true).catch((err) => { console.warn("wallet-pase: APNs con certificado:", err?.message || err); return "fallo" as const; });
    if (r === "fallo" && jwt) r = await mandar(token, false).catch(() => "fallo" as const);
    return r;
  };
}

// Compara cada pase guardado con lo que diría hoy y avisa de los que
// cambiaron. Cubre pagos, fechas corregidas, vencimientos y bajas sin que
// las otras funciones tengan que saber que existe Wallet.
async function revisar() {
  const filas: Fila[] = [];
  for (let desde = 0; ; desde += 200) {
    const { data, error } = await admin.from("wallet_pases").select("*, wallet_registros!inner(dispositivo)")
      .order("alumno_id").range(desde, desde + 199);
    if (error) throw error;
    filas.push(...(data as Fila[]));
    if (data.length < 200) break;
  }
  const r = { revisados: filas.length, cambiados: 0, avisados: 0, fallidos: 0 };
  let avisar: ((t: string) => Promise<Resultado>) | null = null;
  for (let i = 0; i < filas.length; i += 100) {
    const tanda = filas.slice(i, i + 100), ids = tanda.map((f) => f.alumno_id);
    const [{ data: alumnos, error }, pagos] = await Promise.all([
      admin.from("alumnos").select(COLUMNAS_ALUMNO).in("id", ids), pagosDe(ids)]);
    if (error) throw error;
    for (const fila of tanda) {
      const alumno = (alumnos as Alumno[]).find((a) => a.id === fila.alumno_id);
      const c = alumno && credencialDe(alumno, pagos, hoyMx());
      if (!alumno || !c) continue;
      const huella = await huellaDe(alumno, pasePara(alumno, c, fila));
      if (huella === fila.huella) continue;
      r.cambiados++;
      // primero se marca y luego se avisa: el teléfono pregunta enseguida
      const { error: e1 } = await admin.from("wallet_pases").update({ huella, actualizado_en: new Date().toISOString() }).eq("alumno_id", alumno.id);
      if (e1) throw e1;
      const { data: tels, error: e2 } = await admin.from("wallet_registros").select("dispositivo, push_token").eq("alumno_id", alumno.id);
      if (e2) throw e2;
      avisar ||= await crearAvisador();
      const res = await Promise.all((tels || []).map(async (t) => ({ t, res: await avisar!(t.push_token) })));
      for (const { t, res: x } of res) {
        if (x === "ok") r.avisados++;
        else if (x === "muerto") await admin.from("wallet_registros").delete().eq("dispositivo", t.dispositivo).eq("alumno_id", alumno.id);
        else r.fallidos++;
      }
      // algo no salió: sin huella, la próxima vuelta lo intenta otra vez
      if (res.some((x) => x.res === "fallo")) await admin.from("wallet_pases").update({ huella: null }).eq("alumno_id", alumno.id);
    }
  }
  return r;
}

/* ---------------- respuestas ---------------- */
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const responder = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const vacio = (status: number) => new Response(null, { status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function responderPase(alumno: Alumno, fila: Fila): Promise<Response> {
  const c = credencialDe(alumno, await pagosDe([alumno.id]), hoyMx());
  if (!c) return vacio(404);
  const archivo = await armarPkpass(alumno, pasePara(alumno, c, fila), c.estado === "vigente");
  return new Response(archivo as unknown as BodyInit, { headers: {
    "Content-Type": "application/vnd.apple.pkpass",
    "Content-Disposition": 'attachment; filename="millan-academy.pkpass"',
    "Last-Modified": new Date(fila.actualizado_en).toUTCString(),
    "Cache-Control": "no-store",
  } });
}

// rutas que define Apple: las llama el iPhone, no la app
async function servicioApple(req: Request, partes: string[], url: URL): Promise<Response> {
  const [recurso, ...resto] = partes;
  if (recurso === "log" && req.method === "POST") {
    console.warn("wallet-pase: reporte de iOS:", (await req.text()).slice(0, 2000));
    return vacio(200);
  }
  const { tipo } = certificado();
  const autorizada = async (serie: string): Promise<Fila | null> => {
    if (!UUID.test(serie || "")) return null;
    const fila = await filaDe(serie);
    const clave = (req.headers.get("Authorization") || "").replace(/^ApplePass\s+/i, "");
    return fila && igual(clave, fila.auth_token) ? fila : null;
  };

  if (recurso === "devices" && resto[1] === "registrations" && resto[2] === tipo) {
    const dispositivo = resto[0], serie = resto[3];
    if (!serie && req.method === "GET") {
      const { data, error } = await admin.from("wallet_registros").select("alumno_id, wallet_pases(actualizado_en)").eq("dispositivo", dispositivo);
      if (error) throw error;
      const desde = Number(url.searchParams.get("passesUpdatedSince")) || 0;
      // deno-lint-ignore no-explicit-any
      const nuevos = (data as any[]).map((x) => ({ id: x.alumno_id, t: new Date(x.wallet_pases.actualizado_en).getTime() })).filter((x) => x.t > desde);
      if (!nuevos.length) return vacio(204);
      return responder({ serialNumbers: nuevos.map((x) => x.id), lastUpdated: String(Math.max(...nuevos.map((x) => x.t))) });
    }
    const fila = await autorizada(serie);
    if (!fila) return vacio(401);
    if (req.method === "POST") {
      const { pushToken } = await req.json().catch(() => ({}));
      if (!/^[0-9a-f]{16,200}$/i.test(pushToken || "") || dispositivo.length > 200) return vacio(400);
      const { data: ya } = await admin.from("wallet_registros").select("dispositivo").eq("dispositivo", dispositivo).eq("alumno_id", serie).maybeSingle();
      const { error } = await admin.from("wallet_registros").upsert(
        { dispositivo, alumno_id: serie, push_token: pushToken }, { onConflict: "dispositivo,alumno_id" });
      if (error) throw error;
      return vacio(ya ? 200 : 201);
    }
    if (req.method === "DELETE") {
      const { error } = await admin.from("wallet_registros").delete().eq("dispositivo", dispositivo).eq("alumno_id", serie);
      if (error) throw error;
      return vacio(200);
    }
  }
  if (recurso === "passes" && resto[0] === tipo && req.method === "GET") {
    const fila = await autorizada(resto[1]);
    if (!fila) return vacio(401);
    const alumno = await traerAlumno(fila.alumno_id);
    return alumno ? responderPase(alumno, fila) : vacio(404);
  }
  return vacio(404);
}

// lo que pide la app, con la sesión de quien está adentro
async function accionApp(req: Request): Promise<Response> {
  const cuerpo = await req.json().catch(() => ({}));

  if (cuerpo.accion === "revisar") {
    if (!CRON_SECRET || !igual(req.headers.get("x-cron-secret") || "", CRON_SECRET)) return responder({ success: false, message: "No autorizado" }, 401);
    if (!walletListo()) return responder({ success: true, pendiente: "faltan los certificados" });
    return responder({ success: true, ...await revisar() });
  }

  const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } } = await admin.auth.getUser(bearer);
  if (!user) return responder({ success: false, message: "Necesitas iniciar sesión" }, 401);
  const { data: perfil } = await admin.from("perfiles").select("rol").eq("id", user.id).maybeSingle();
  const esStaff = perfil?.rol === "dueño" || perfil?.rol === "profe";

  if (cuerpo.accion === "escanear") {
    if (!esStaff) return responder({ success: false, message: "Solo el personal de la academia puede revisar un pase." }, 403);
    if (!/^[0-9a-f]{40}$/.test(cuerpo.qr || "")) return responder({ success: false, message: "Ese código no es de un pase de la academia." }, 404);
    const { data: fila, error } = await admin.from("wallet_pases").select("alumno_id").eq("qr_token", cuerpo.qr).maybeSingle();
    if (error) throw error;
    const alumno = fila && await traerAlumno(fila.alumno_id);
    if (!alumno) return responder({ success: false, message: "Ese código no es de un pase de la academia." }, 404);
    const c = credencialDe(alumno, await pagosDe([alumno.id]), hoyMx());
    return responder({ success: true, alumnoId: alumno.id, nombre: alumno.nombre, credencial: c, foto: await fotoFirmada(alumno) });
  }

  const alumnoId = String(cuerpo.alumnoId || "");
  if (!UUID.test(alumnoId)) return responder({ success: false, message: "Falta el alumno" }, 400);
  if (!esStaff) {
    const { data: vinculo } = await admin.from("alumno_usuarios").select("alumno_id").eq("alumno_id", alumnoId).eq("user_id", user.id).maybeSingle();
    if (!vinculo) return responder({ success: false, message: "Ese alumno no está ligado a tu cuenta" }, 403);
  }
  const alumno = await traerAlumno(alumnoId);
  if (!alumno) return responder({ success: false, message: "No encontramos a ese alumno" }, 404);

  if (cuerpo.accion === "guardar-foto") {
    const datos = String(cuerpo.png || "");
    if (datos.length > 700_000) return responder({ success: false, message: "La foto pesa demasiado" }, 413);
    let foto: Uint8Array;
    try { foto = bytes(atob(datos)); } catch { return responder({ success: false, message: "No se pudo leer la foto" }, 400); }
    if (foto[0] !== 0x89 || foto[1] !== 0x50 || foto[2] !== 0x4E || foto[3] !== 0x47) return responder({ success: false, message: "No se pudo leer la foto" }, 400);
    const ruta = `${alumnoId}/${Date.now()}.png`;
    const { error } = await admin.storage.from(BUCKET).upload(ruta, foto, { contentType: "image/png" });
    if (error) throw error;
    const { error: e2 } = await admin.from("alumnos").update({ foto_path: ruta }).eq("id", alumnoId);
    if (e2) throw e2;
    if (alumno.foto_path) await admin.storage.from(BUCKET).remove([alumno.foto_path]);
    alumno.foto_path = ruta;
  } else if (cuerpo.accion === "borrar-foto") {
    if (alumno.foto_path) {
      const { error } = await admin.storage.from(BUCKET).remove([alumno.foto_path]);
      if (error) throw error;
      const { error: e2 } = await admin.from("alumnos").update({ foto_path: null }).eq("id", alumnoId);
      if (e2) throw e2;
      alumno.foto_path = null;
    }
  } else if (cuerpo.accion !== "credencial" && cuerpo.accion !== "enlace") {
    return responder({ success: false, message: "Acción desconocida" }, 400);
  }

  const c = credencialDe(alumno, await pagosDe([alumnoId]), hoyMx());
  if (!c) return responder({ success: true, credencial: null, foto: await fotoFirmada(alumno), wallet: false });
  const fila = await filaOCrear(alumnoId);
  if (cuerpo.accion === "enlace") {
    if (!walletListo()) return responder({ success: false, message: "Apple Wallet todavía no está listo." }, 503);
    if (c.estado === "baja") return responder({ success: false, message: "Este alumno está dado de baja." }, 409);
    const exp = String(Date.now() + 5 * 60_000);
    return responder({ success: true, url: `${BASE}/descargar?alumno=${alumnoId}&exp=${exp}&firma=${await firmaEnlace(fila, exp)}` });
  }
  return responder({
    success: true, credencial: c, foto: await fotoFirmada(alumno),
    qr: qrTrazo(enlaceQr(fila.qr_token)), wallet: walletListo() && c.estado !== "baja",
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    const partes = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const ruta = partes.slice(partes.indexOf("wallet-pase") + 1);
    if (ruta[0] === "v1") return await servicioApple(req, ruta.slice(1), url);
    if (ruta[0] === "descargar" && req.method === "GET") {
      const id = url.searchParams.get("alumno") || "", exp = url.searchParams.get("exp") || "";
      const fila = UUID.test(id) ? await filaDe(id) : null;
      if (!fila || !(Number(exp) > Date.now()) || !igual(url.searchParams.get("firma") || "", await firmaEnlace(fila, exp))) {
        return new Response("Este enlace ya no sirve. Vuelve a la app y toca otra vez Agregar a Apple Wallet.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const alumno = await traerAlumno(id);
      return alumno ? await responderPase(alumno, fila) : vacio(404);
    }
    if (!ruta.length && req.method === "POST") return await accionApp(req);
    return vacio(404);
  } catch (err) {
    const message = err instanceof Error ? err.message
      : (() => { try { return JSON.stringify(err); } catch { return String(err); } })();
    console.error("wallet-pase:", message);
    return responder({ success: false, message: "No se pudo completar. Intenta de nuevo." }, 500);
  }
});
