// Millán Academy — recibe el aviso de Mercado Pago cuando se paga un cobro
// creado por crear-pago-mp y registra el pago solo en el perfil del alumno.
//
// Mercado Pago llama a esta función (no un usuario), así que no trae
// sesión. Lo que la protege: del aviso solo se toma el NÚMERO de operación
// y con ese número se le pregunta directamente a Mercado Pago, con el
// Access Token de la academia, si de verdad está aprobada y por cuánto.
// Un aviso falso no puede inventar un pago.
//
// Puesta en marcha (una sola vez):
// 1. Tener el secret MP_ACCESS_TOKEN (ver crear-pago-mp).
// 2. Pegar esta función en Supabase → Edge Functions → Create function
//    "webhook-mp" → y APAGAR la opción "Verify JWT" (o "Enforce JWT
//    verification") de esta función antes de publicar: si queda prendida,
//    Supabase rechaza los avisos de Mercado Pago porque no traen sesión.
// 3. No hace falta configurar nada en Mercado Pago: cada cobro ya lleva la
//    dirección de esta función (notification_url).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// Supabase migró su sistema de llaves: la vieja SUPABASE_SERVICE_ROLE_KEY
// quedó invalidada (daba "JWT issued at future" al hablar con la base de
// datos). La nueva llega en SUPABASE_SECRET_KEYS, un JSON con la llave
// "default" adentro; si algún día vuelve a cambiar, cae de nuevo a la vieja.
const SERVICE_ROLE_KEY = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")["default"]
  || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MP_ACCESS_TOKEN = Deno.env.get("MP_ACCESS_TOKEN") || "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") || "";
const FROM = "Millán Academy <notificaciones@millanacademy.com>";
const TO_MILLAN = "millanacademymx@gmail.com";

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const PLAN_NOMBRE: Record<string, string> = { polanco: "Polanco", ambas: "Metepec + Polanco", metepec: "Metepec" };
const DUR: Record<string, { label: string; periodicidad: string }> = {
  mensual: { label: "Mensual", periodicidad: "mensual" },
  "6meses": { label: "6 meses", periodicidad: "6meses" },
  anual: { label: "Anual", periodicidad: "anual" },
};

// Extras (ver EXTRAS en crear-pago-mp): cada pago prende lo que compró por
// un mes más, contado desde su vencimiento si todavía no vencía. "sumar-*"
// (la diferencia de $200) deja el nuevo con la misma fecha que el que ya tenía.
const EXTRAS: Record<string, { nombre: string }> = {
  habitos: { nombre: "Hábitos Premium" },
  coach: { nombre: "Coach IA" },
  ambos: { nombre: "Hábitos Premium + Coach IA" },
  "sumar-coach": { nombre: "Coach IA (sumado a Hábitos Premium)" },
  "sumar-habitos": { nombre: "Hábitos Premium (sumado a Coach IA)" },
};

const hoyMX = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
function unMesDespues(desde: string | null): string {
  const base = desde && desde >= hoyMX() ? desde : hoyMX();
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

type AlumnoExtras = { id: string; habitos_premium: boolean; habitos_vence: string | null; coach_ia: boolean; coach_ia_vence: string | null };
async function prenderExtra(a: AlumnoExtras, extraId: string) {
  // prendido a mano por el dueño (sin fecha) = no vence: un pago no le pone fecha
  const habitos = { habitos_premium: true, habitos_vence: a.habitos_premium && !a.habitos_vence ? null : unMesDespues(a.habitos_vence) };
  const coach = { coach_ia: true, coach_ia_vence: a.coach_ia && !a.coach_ia_vence ? null : unMesDespues(a.coach_ia_vence) };
  const cambios =
    extraId === "habitos" ? habitos
    : extraId === "coach" ? coach
    : extraId === "ambos" ? { ...habitos, ...coach }
    : extraId === "sumar-coach" ? { coach_ia: true, coach_ia_vence: a.habitos_vence || unMesDespues(null) }
    : extraId === "sumar-habitos" ? { habitos_premium: true, habitos_vence: a.coach_ia_vence || unMesDespues(null) }
    : null;
  if (!cambios) return;
  const { error } = await admin.from("alumnos").update(cambios).eq("id", a.id);
  if (error) throw error;
}

const ok = () => new Response("ok"); // 200 = "recibido, no me vuelvas a avisar de este"

Deno.serve(async (req) => {
  try {
    if (!MP_ACCESS_TOKEN) throw new Error("Falta el secret MP_ACCESS_TOKEN");
    const url = new URL(req.url);
    const body = await req.json().catch(() => ({}));
    // MP avisa de dos formas según la versión: en el cuerpo o en la dirección
    const tipo = body.type || body.topic || url.searchParams.get("type") || url.searchParams.get("topic");
    const id = body.data?.id || url.searchParams.get("data.id") || url.searchParams.get("id");
    if (tipo !== "payment" || !id) return ok();

    const res = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });
    if (!res.ok) throw new Error(`Mercado Pago no devolvió el pago ${id} (${res.status})`);
    const pago = await res.json();
    if (pago.status !== "approved") return ok(); // pendiente o rechazado: no se registra nada

    const [alumnoId, planId, durId] = String(pago.external_reference || "").split("|");
    const dur = DUR[durId];
    const extra = planId === "extra" ? EXTRAS[durId] : null;
    if (!alumnoId || (!dur && !extra)) return ok(); // un cobro que no salió de la app (ej. un link fijo viejo)

    const { data: alumno } = await admin.from("alumnos")
      .select("id, nombre, habitos_premium, habitos_vence, coach_ia, coach_ia_vence").eq("id", alumnoId).maybeSingle();
    if (!alumno) return ok();
    const queCompro = extra ? `${extra.nombre} · 1 mes` : `${PLAN_NOMBRE[planId] || planId} · ${dur.label}`;

    const { error } = await admin.from("pagos").insert({
      alumno_id: alumnoId,
      concepto: queCompro,
      metodo: "Mercado Pago",
      monto: pago.transaction_amount,
      moneda: pago.currency_id || "MXN",
      // un extra no mueve la fecha de pago de la mensualidad (esa sale de los
      // pagos con periodicidad), por eso va sin periodicidad
      periodicidad: extra ? null : dur.periodicidad,
      estado: "pagado",
      fecha: pago.date_approved || new Date().toISOString(),
      mp_payment_id: String(pago.id),
    });
    if (error) {
      if (error.code === "23505") return ok(); // este mismo pago ya estaba registrado
      throw error;
    }
    if (extra) await prenderExtra(alumno, durId);

    // avisos (si alguno falla, el pago ya quedó registrado igual)
    const monto = `$${Number(pago.transaction_amount).toLocaleString("es-MX")} ${pago.currency_id || "MXN"}`;
    await fetch(`${SUPABASE_URL}/functions/v1/enviar-push`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tipo: "alumno", alumnoId, ruta: "/pagos",
        titulo: "Pago recibido",
        cuerpo: `Registramos el pago de ${alumno.nombre} por ${monto}. ¡Gracias!`,
      }),
    }).catch((err) => console.warn("No se pudo mandar la notificación:", err));

    // y a los dueños, al teléfono
    await fetch(`${SUPABASE_URL}/functions/v1/enviar-push`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tipo: "duenos", ruta: "/pagos",
        titulo: `Pago recibido · ${monto}`,
        cuerpo: `${alumno.nombre} pagó con Mercado Pago (${queCompro}).`,
      }),
    }).catch((err) => console.warn("No se pudo avisar a los dueños:", err));

    if (RESEND_API_KEY) {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: FROM, to: [TO_MILLAN],
          subject: `Pago recibido — ${alumno.nombre} · ${monto}`,
          text: `${alumno.nombre} pagó ${monto} con Mercado Pago (${queCompro}).\n\n` +
            (extra
              ? `Ya quedó registrado en su perfil y el extra se activó solo por un mes.`
              : `Ya quedó registrado en su perfil y su próxima fecha de pago se actualizó sola.`) +
            `\n\nOperación de Mercado Pago: ${pago.id}`,
        }),
      }).catch((err) => console.warn("No se pudo avisar por email:", err));
    }
    return ok();
  } catch (err) {
    const message = err instanceof Error ? err.message
      : (() => { try { return JSON.stringify(err); } catch { return String(err); } })();
    console.error("webhook-mp:", message);
    // algo falló de nuestro lado: con un 500 Mercado Pago vuelve a avisar más tarde
    return new Response("error", { status: 500 });
  }
});
