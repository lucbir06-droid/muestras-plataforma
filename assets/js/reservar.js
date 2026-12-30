/* =========================================================
   Millán Academy — reservar clase de prueba desde la página
   =========================================================
   No pide cuenta: guarda la solicitud con pedir_clase_prueba (schema.sql) y
   después manda a crear la cuenta, que se liga sola con el token guardado en
   este navegador (ligarReserva en app.js). */
(function () {
  // la misma llave pública de supabase-client.js: no es un secreto
  var URL_RPC = "https://nqwfbvrqdmovbgravmxk.supabase.co/rest/v1/rpc/pedir_clase_prueba";
  var LLAVE = "sb_publishable_K8IXANBcmjHligyTEKF6AA_kadlcq6O";
  var form = document.getElementById("reservarForm"), aviso = document.getElementById("reservarAviso"), barra = document.getElementById("barraContacto");
  if (!form) return;
  var campo = function (n) { return form.elements[n]; };

  function decir(texto, donde) {
    aviso.textContent = texto; aviso.hidden = !texto;
    if (donde) { donde.setAttribute("aria-invalid", "true"); donde.focus(); }
  }
  function revisar() {
    var edad = Number(campo("edad").value), correo = campo("correo").value.trim();
    if (campo("nombre").value.trim().length < 2) return ["Escribe el nombre del jugador.", campo("nombre")];
    if (!(edad >= 4 && edad <= 23) || edad % 1) return ["Escribe su edad: de 4 a 23 años.", campo("edad")];
    var d = campo("telefono").value.replace(/\D/g, "").length;
    if (d < 10 || d > 15) return ["Escribe tu teléfono con 10 dígitos.", campo("telefono")];
    if (correo && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo)) return ["Revisa el correo: parece incompleto.", campo("correo")];
    return null;
  }
  form.addEventListener("input", function (e) { e.target.removeAttribute("aria-invalid"); });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    decir("");
    form.querySelectorAll("[aria-invalid]").forEach(function (x) { x.removeAttribute("aria-invalid"); });
    var mal = revisar();
    if (mal) return decir(mal[0], mal[1]);
    if (campo("sitio").value) return; // casilla invisible: solo la llenan los robots
    var boton = form.querySelector("button[type=submit]");
    var datos = {
      p_nombre: campo("nombre").value.trim(), p_edad: Number(campo("edad").value), p_telefono: campo("telefono").value.trim(),
      p_correo: campo("correo").value.trim(), p_sede: campo("sede").value, p_mensaje: campo("mensaje").value.trim(),
    };
    boton.disabled = true; boton.textContent = "Reservando…";
    fetch(URL_RPC, { method: "POST", headers: { "Content-Type": "application/json", apikey: LLAVE }, body: JSON.stringify(datos) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (r) {
        // P0001 = mensaje escrito por nosotros en pedir_clase_prueba
        if (!r.ok) throw new Error(r.j && r.j.code === "P0001" ? r.j.message + "." : "");
        try {
          localStorage.setItem("ma_reserva", JSON.stringify({ token: r.j, nombre: datos.p_nombre, telefono: datos.p_telefono, correo: datos.p_correo, cuando: Date.now() }));
        } catch (err) { /* sin almacenamiento: la solicitud ya quedó guardada igual */ }
        // con sesión iniciada va a su panel; sin sesión, a crear su cuenta
        var conSesion = !!document.querySelector('[data-auth="in"]:not([hidden])');
        listo(datos, conSesion ? "app/#/" : "app/#/registro", conSesion);
      })
      .catch(function (err) {
        boton.disabled = false; boton.textContent = "Reservar clase";
        decir(err.message && err.name === "Error" ? err.message : "No se pudo enviar. Intenta de nuevo o llámanos al +52 722 240 4771.");
      });
  });

  function listo(datos, destino, conSesion) {
    form.innerHTML = '<div class="reservar-listo" role="status" tabindex="-1"><h3>Clase pedida</h3><p></p><a class="btn btn-primary"></a></div>';
    var caja = form.firstChild;
    caja.querySelector("p").textContent = "Recibimos los datos de " + datos.p_nombre + " para " + datos.p_sede + ". Te contactamos al " + datos.p_telefono + " para acordar día y hora."
      + (conSesion ? "" : " Ahora te llevamos a crear tu cuenta.");
    var a = caja.querySelector("a"); a.href = destino; a.textContent = conSesion ? "Ir a mi panel" : "Crear mi cuenta";
    caja.focus();
    setTimeout(function () { location.href = destino; }, 3500);
  }

  // cualquier botón de reservar deja puesta su sede y el cursor en el nombre
  document.addEventListener("click", function (e) {
    var a = e.target.closest('a[href="#reservar"]');
    if (!a) return;
    if (a.dataset.reservar && campo("sede")) campo("sede").value = a.dataset.reservar;
    if (campo("nombre")) setTimeout(function () { campo("nombre").focus({ preventScroll: true }); }, 650);
  });

  // la barra de abajo se esconde mientras el formulario está a la vista
  if (barra && "IntersectionObserver" in window) {
    new IntersectionObserver(function (x) { barra.classList.toggle("fuera", x[0].isIntersecting); }).observe(form);
  }
})();
