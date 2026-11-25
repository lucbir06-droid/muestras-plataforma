/* =========================================================
   Millán Academy — planes y precios
   =========================================================

   Precios reales dados por Millán (MXN). Cada plan puede tener un
   "linkPago": el link de pago fijo que se crea gratis desde el panel
   de Mercado Pago (Actividad → Cobrar → Link de pago), uno por plan.

   Mientras "linkPago" esté vacío, el botón "Elegir plan" manda al
   formulario de inscripción del panel en vez de cobrar — así nadie
   se queda esperando un botón roto mientras se conectan los links.

   Cómo crear un link de pago (5 min, sin programar):
   1. Entrar a Mercado Pago → Tu negocio → Cobrar → Link de pago.
   2. Poner el nombre del plan y el precio exacto (usar el "precio real",
      no el tachado).
   3. Copiar el link y pegarlo aquí abajo, en el plan que corresponda. */

export const PLANES = [
  {
    id: "polanco",
    nombre: "Polanco",
    moneda: "MXN",
    duraciones: [
      { id: "mensual", label: "Mensual", tachado: 4149, real: 3349, linkPago: "https://mpago.li/2kk9Fca" },
      { id: "6meses", label: "6 meses", tachado: 24894, real: 20745, linkPago: "https://mpago.li/2qMmYjv" },
      { id: "anual", label: "Anual", tachado: 40188, real: 30141, linkPago: "https://mpago.li/1T7Gi9T" },
    ],
  },
  {
    id: "ambas",
    nombre: "Metepec + Polanco",
    detalle: "Incluye las dos sedes",
    moneda: "MXN",
    destacado: true,
    duraciones: [
      { id: "mensual", label: "Mensual", tachado: 5149, real: 4300, linkPago: "https://mpago.li/1SGexnx" },
      { id: "6meses", label: "6 meses", tachado: 30894, real: 25745, linkPago: "https://mpago.li/2G3pYD5" },
      { id: "anual", label: "Anual", tachado: 51600, real: 38700, linkPago: "https://mpago.li/215YZfL" },
    ],
  },
  {
    id: "metepec",
    nombre: "Metepec",
    moneda: "MXN",
    duraciones: [
      { id: "mensual", label: "Mensual", tachado: 3349, real: 2799, linkPago: "https://mpago.li/15W5hWm" },
      { id: "6meses", label: "6 meses", tachado: 20094, real: 13995, linkPago: "https://mpago.li/2BEDfGF" },
      { id: "anual", label: "Anual", tachado: 40188, real: 27990, linkPago: "https://mpago.li/1YKNBXR" },
    ],
  },
];

// Extras, aparte de la mensualidad de la sede: Hábitos Premium y Coach IA.
// $449 MXN al mes cada uno, $649 los dos juntos. Se pagan con Mercado Pago
// desde la app (crear-pago-mp, ligado al alumno) y webhook-mp los prende
// solos por un mes. Quien ya tiene uno puede sumar el otro por la
// diferencia ($200) y le queda con la misma fecha de vencimiento.
// Los precios se repiten en supabase/functions/crear-pago-mp: si cambian
// aquí, hay que cambiarlos allá también.
export const EXTRAS = {
  habitos: { nombre: "Hábitos Premium", precio: 449 },
  coach: { nombre: "Coach IA", precio: 449 },
  ambos: { nombre: "Hábitos Premium + Coach IA", precio: 649 },
  "sumar-coach": { nombre: "Sumar Coach IA", precio: 200 },
  "sumar-habitos": { nombre: "Sumar Hábitos Premium", precio: 200 },
};

export function fmtMXN(n) {
  return "$" + n.toLocaleString("es-MX") + " MXN";
}

export function encontrarDuracion(planId, duracionId) {
  const plan = PLANES.find((p) => p.id === planId);
  const dur = plan?.duraciones.find((d) => d.id === duracionId);
  return plan && dur ? { plan, dur } : null;
}
