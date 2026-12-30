/* =========================================================
   Millán Academy — cliente de Supabase
   =========================================================

   La "publishable key" está pensada para vivir en el navegador —
   no es un secreto (es el reemplazo moderno de la vieja "anon key").
   Lo que protege los datos son las políticas de RLS definidas en
   supabase/schema.sql, no esta clave.

   El SDK (window.supabase) se carga como <script> normal en
   app/index.html, antes de este módulo. */

const SUPABASE_URL = "https://nqwfbvrqdmovbgravmxk.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_K8IXANBcmjHligyTEKF6AA_kadlcq6O";

// "Candado" de la sesión, en memoria y por pestaña.
//
// Por default el SDK usa navigator.locks (un candado del navegador,
// compartido entre pestañas) cada vez que lee o renueva la sesión. En los
// teléfonos ese candado se puede quedar trabado para siempre cuando el
// navegador manda la pestaña al fondo y la despierta (iPhone sobre todo):
// la app se queda esperándolo, nunca termina de cargar y no deja entrar ni
// cerrar sesión, hasta que se cierra del todo el navegador.
//
// Este hace lo mismo que necesita el SDK (que dos operaciones de sesión no
// corran a la vez) pero solo dentro de esta pestaña y con un límite de
// tiempo: si una operación se cuelga, la siguiente no la espera para siempre.
let colaSesion = Promise.resolve();
function candadoSesion(_nombre, _espera, fn) {
  const anterior = colaSesion;
  const turno = (async () => {
    await Promise.race([anterior, new Promise((ok) => setTimeout(ok, 8000))]);
    return await fn();
  })();
  colaSesion = turno.catch(() => {});
  return turno;
}

// Reintentos cuando falla la red.
//
// Con mala señal el teléfono a veces corta una petición a medio camino
// (Safari lo reporta como "Load failed"). Sin esto, ese corte dejaba la app
// a medias: no dejaba iniciar sesión, o cargaba el panel sin la lista de
// alumnos. Ahora se intenta hasta 3 veces antes de darse por vencido.
//
// Solo se reintenta lo que es seguro repetir: las lecturas (GET) y el
// inicio/renovación de sesión. Guardar algo (un pago, un mensaje, una foto)
// NO se repite solo: si el primer intento sí había llegado, quedaría doble.
async function fetchConReintento(url, opciones = {}) {
  const metodo = (opciones.method || "GET").toUpperCase();
  const seguro = metodo === "GET" || metodo === "HEAD" || String(url).includes("/auth/v1/token");
  const esperas = seguro ? [600, 1600] : [];
  for (let intento = 0; ; intento++) {
    try {
      return await fetch(url, opciones);
    } catch (err) {
      // AbortError = lo canceló la propia app; cualquier otro TypeError = red
      if (err?.name === "AbortError") throw err;
      if (intento >= esperas.length) {
        const ruta = String(url).replace(SUPABASE_URL, "").split("?")[0];
        window.maAnotar?.("sin conexión al servidor", `${metodo} ${ruta} · ${intento + 1} intento(s) · ${err?.message || err}`);
        throw err;
      }
      await new Promise((ok) => setTimeout(ok, esperas[intento]));
    }
  }
}

// El enlace de "olvidé mi contraseña" llega como #access_token=…&type=recovery
// (o #error=… si ya venció o ya se usó). Se anota antes de crear el cliente
// porque el SDK toma la sesión de ahí y borra el hash en cuanto arranca.
const hashInicial = new URLSearchParams(location.hash.slice(1));
export const enlaceCorreo = hashInicial.get("type") === "recovery" && hashInicial.has("access_token") ? "recuperar"
  : hashInicial.has("error_code") || hashInicial.has("error_description") ? "vencido" : null;

export const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { lock: candadoSesion },
  global: { fetch: fetchConReintento },
});

export { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY };
