/* =========================================================
   Millán Academy — globo de sedes (index.html)
   =========================================================
   Sin librerías: los continentes son puntos ya calculados (mapa de dominio
   público Natural Earth) guardados en TIERRA, un bit por punto. Solo se
   dibuja cuando algo se mueve, para no gastar batería. */
(function () {
  var panel = document.getElementById("sedesPanel"), globo = document.getElementById("globo");
  if (!panel || !globo) return;
  var TIERRA = "AAAAAAAAAAAAAAAAAAAAYAAAAAAAAAAAAAAAGQAAAAAAAAAAAAAAADgAAAAAAAAAAAAAAAADgAAAAAAAAAAAAAAAAAOAAAAAAAAAAAAMAAAAAA4AAAAAAAAAAAQEAAAAAAeAAAAAAAAAAAAAAAAAAAA/AAAAAAAAAAABgBAAAAAAD8AAAAAAAAAAADwCAAAAAAB/AAAAGAAAAADA/AAAAAAAAD/AAAAHgAAAAB9/gAAAAAAAA/4AAAB+AAAAAP/+AAAAAAAAB/wAAAD+AAAAAP//AAAAAAAAAf+AAAAfwQAAAB//4AAAAAAAAAf/AAAA/4wAAAA//4AAAAAAAAAP/4AAAP+GAAAAD/+AAAAAAAAAA//gAAB/8YAAAAD/4ABAAAAAAAD//gAAB/+cAAAAA/IAAAAAAAAAD//4AAAf/xAAAAABwAAAAAAAAAAf//gAAA/+AAAAAACAAAAAAAAAAB///AAAD/8AAAAAFACAAAAAAAAAD///AAAH/4AAAADAA8AAAAAAAAAH///AAAH/8AAAAEDA8gAAAAAAAAB//+AAAD/+AAAAGMN8AAAAAAAAAA//4AAAB//wAAADPAwAAAAAAAAAAP/8AAAAf/+AAAAj4AAAAAAAAAAAB/+AAAAP//gAAAoYAAAAAAAAAAAA/+AAAef//4AAAMGAAAAAAAAAAAA/4AAA////8ABAIAwAAAAAAAAAAEfgAAB////8AEACAAAAAAAAAAAAQAAAAP///+AAYBcAAAAAAAAAAAPAAAAB////8AHAfAAAAAAAAAAAeAAAAAf///ngDwfggAAAAAAAAB5AQAAAf///P4Hw/QAAAAAAAAAHiEAAAB///9/gfn8AAAAAAAAAB4AAAAAf//8/w///wAAAAAAAALwAAAAA///79f///wAAAAAAAB/AgAAAD//9+////8AAAAAAAA/4AAAAB///7////4AAAAAAAP/8AAAAf+Q/////8QAAAAAAf/+AAAAfwB/////hAAAAAAH//wAAAE4Df////yYAAAAAP//gAAA4Bf5///4hAAAAAH//4AAA8v/7////AAAAAA///AAAPl4Z////jAAAAB///gAAH/Pf///+AAAAA///EAAf//////4AAAAf//kAAP//////4AAAD/+/AAV//////wAAAP//4ACH/////4gBAf/HAAA3////4YAQ/8PAATv////CAf/+MEAG/////MH//CMAP/////9//7GEG3////P/+zgH3///x7eZ8Dh///AOc+AC/7AAkPgCPAADDwBGAAH4gAA=";
  var tabs = [].slice.call(panel.querySelectorAll('[role="tab"]'));
  var ficha = document.getElementById("sedeFicha");
  var campo = function (n) { return ficha.querySelector('[data-sede="' + n + '"]'); };
  var RAD = Math.PI / 180, quieto = matchMedia("(prefers-reduced-motion: reduce)");

  function vector(lat, lon) {
    var c = Math.cos(lat * RAD);
    return [c * Math.sin(lon * RAD), Math.sin(lat * RAD), c * Math.cos(lon * RAD)];
  }

  // puntos de tierra: mismas filas con las que se generó el mapa
  var puntos = [];
  (function () {
    var bytes = atob(TIERRA), n = 0, PASO = 2.2;
    for (var la = -56; la <= 80; la += PASO) {
      var k = Math.round(360 * Math.cos(la * RAD) / PASO);
      for (var i = 0; i < k; i++, n++) {
        if (bytes.charCodeAt(n >> 3) & (128 >> (n & 7))) puntos.push(vector(la, -180 + i * 360 / k));
      }
    }
  })();

  var sedes = tabs.map(function (t) {
    var lat = +t.dataset.lat, lon = +t.dataset.lon, pin = document.createElement("button");
    pin.type = "button"; pin.tabIndex = -1; // con teclado se usan los botones de arriba
    pin.appendChild(globo.querySelector("template").content.cloneNode(true));
    globo.appendChild(pin);
    return { tab: t, lat: lat, lon: lon, v: vector(lat, lon), pin: pin };
  });
  var dubai = vector(25.2, 55.27);

  var lienzo = globo.querySelector("canvas"), ctx = lienzo.getContext("2d");
  var W = 0, H = 0, R = 0, activa = 0, pedido = 0, anim = null;
  var giro = { lat: 0, lon: 0 };

  // se mira un poco al norte de la sede, para que quede el continente completo
  function meta(s) { return { lat: Math.max(8, s.lat - 6), lon: s.lon + 4 }; }

  function girar(v, m) { // a coordenadas de pantalla: x derecha, y arriba, z hacia quien mira
    var x = v[0] * m.cl - v[2] * m.sl, z = v[0] * m.sl + v[2] * m.cl;
    return [x, v[1] * m.cp - z * m.sp, v[1] * m.sp + z * m.cp];
  }

  function linea(m, a, b, alto, alfa) {
    var ang = Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    if (ang < 0.03) return;
    var pasos = 40, abierto = false, s = Math.sin(ang);
    ctx.beginPath();
    for (var i = 0; i <= pasos; i++) {
      var t = i / pasos, p = Math.sin((1 - t) * ang) / s, q = Math.sin(t * ang) / s, h = 1 + alto * ang * Math.sin(Math.PI * t);
      var v = girar([(a[0] * p + b[0] * q) * h, (a[1] * p + b[1] * q) * h, (a[2] * p + b[2] * q) * h], m);
      if (v[2] < 0) { abierto = false; continue; }
      if (abierto) ctx.lineTo(W / 2 + v[0] * R, H / 2 - v[1] * R); else ctx.moveTo(W / 2 + v[0] * R, H / 2 - v[1] * R);
      abierto = true;
    }
    ctx.strokeStyle = "rgba(167,219,152," + alfa + ")";
    ctx.stroke();
  }

  function dibujar() {
    pedido = 0;
    if (!R) return;
    var X = W / 2, Y = H / 2, g, i, v;
    var m = { cl: Math.cos(giro.lon * RAD), sl: Math.sin(giro.lon * RAD), cp: Math.cos(giro.lat * RAD), sp: Math.sin(giro.lat * RAD) };
    ctx.clearRect(0, 0, W, H);
    // resplandor
    g = ctx.createRadialGradient(X, Y, R * 0.96, X, Y, R * 1.28);
    g.addColorStop(0, "rgba(124,194,107,.55)"); g.addColorStop(0.25, "rgba(124,194,107,.2)"); g.addColorStop(1, "rgba(124,194,107,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // esfera
    g = ctx.createRadialGradient(X - R * 0.35, Y - R * 0.4, R * 0.1, X, Y, R);
    g.addColorStop(0, "#31562A"); g.addColorStop(0.6, "#1B3A17"); g.addColorStop(1, "#0C1F0A");
    ctx.beginPath(); ctx.arc(X, Y, R, 0, 7); ctx.fillStyle = g; ctx.fill();
    ctx.lineWidth = 2.5; ctx.strokeStyle = "#8FD77D"; ctx.stroke();
    // meridianos y paralelos
    ctx.lineWidth = 1;
    for (i = -60; i <= 60; i += 30) curva(m, function (t) { return vector(i, t * 360); });
    for (i = 0; i < 180; i += 30) curva(m, function (t) { return vector(t * 360, i); });
    // continentes, más tenues hacia la orilla
    var capas = [[], [], []];
    for (i = 0; i < puntos.length; i++) {
      v = girar(puntos[i], m);
      if (v[2] > 0.04) capas[v[2] > 0.6 ? 2 : v[2] > 0.3 ? 1 : 0].push(v);
    }
    var r = Math.max(1, R * 0.0078);
    capas.forEach(function (capa, n) {
      ctx.beginPath();
      capa.forEach(function (p) {
        var x = X + p[0] * R, y = Y - p[1] * R, q = r * (0.55 + 0.45 * p[2]);
        ctx.moveTo(x + q, y); ctx.arc(x, y, q, 0, 6.3);
      });
      ctx.fillStyle = "rgba(233,246,229," + [0.35, 0.65, 0.95][n] + ")"; ctx.fill();
    });
    // rutas desde la sede elegida
    ctx.lineWidth = 1.5;
    sedes.forEach(function (s, n) { if (n !== activa) linea(m, sedes[activa].v, s.v, 0.12, 0.6); });
    ctx.setLineDash([4, 5]); linea(m, sedes[activa].v, dubai, 0.12, 0.45); ctx.setLineDash([]);
    v = girar(dubai, m);
    if (v[2] > 0.02) { ctx.beginPath(); ctx.arc(X + v[0] * R, Y - v[1] * R, 7, 0, 7); ctx.fillStyle = "#0F1D0D"; ctx.fill(); ctx.strokeStyle = "#A7DB98"; ctx.stroke(); }
    // pines
    sedes.forEach(function (s, n) {
      var p = girar(s.v, m);
      s.pin.style.transform = "translate(" + (X + p[0] * R).toFixed(1) + "px," + (Y - p[1] * R).toFixed(1) + "px)";
      s.pin.style.visibility = p[2] > 0.02 ? "visible" : "hidden";
      s.pin.className = n === activa ? "activa" : "";
    });
  }
  function curva(m, f) {
    var abierto = false; ctx.beginPath();
    for (var k = 0; k <= 72; k++) {
      var v = girar(f(k / 72), m);
      if (v[2] < 0) { abierto = false; continue; }
      if (abierto) ctx.lineTo(W / 2 + v[0] * R, H / 2 - v[1] * R); else ctx.moveTo(W / 2 + v[0] * R, H / 2 - v[1] * R);
      abierto = true;
    }
    ctx.strokeStyle = "rgba(167,219,152,.13)"; ctx.stroke();
  }
  function pintar() { if (!pedido) pedido = requestAnimationFrame(dibujar); }

  function viajar(a) {
    cancelAnimationFrame(anim);
    var de = { lat: giro.lat, lon: giro.lon }, dl = ((a.lon - de.lon + 540) % 360 + 360) % 360 - 180, t0 = null;
    if (quieto.matches || !W) { giro = a; pintar(); return; }
    anim = requestAnimationFrame(function paso(t) {
      if (t0 === null) t0 = t;
      var k = Math.min(1, (t - t0) / 900), e = 1 - Math.pow(1 - k, 4);
      giro = { lat: de.lat + (a.lat - de.lat) * e, lon: de.lon + dl * e };
      dibujar();
      if (k < 1) anim = requestAnimationFrame(paso);
    });
  }

  function elegir(n, enfocar) {
    activa = n;
    var s = sedes[n], t = s.tab, nombre = t.textContent.trim(), enMexico = t.dataset.pais === "México";
    tabs.forEach(function (b, k) { b.setAttribute("aria-selected", k === n); b.tabIndex = k === n ? 0 : -1; });
    if (enfocar) t.focus({ preventScroll: true });
    ficha.setAttribute("aria-labelledby", t.id);
    campo("pais").textContent = t.dataset.pais;
    campo("nombre").textContent = nombre;
    campo("zona").textContent = t.dataset.zona;
    // solo se reserva en Polanco y Metepec; las demás se preguntan por correo
    campo("principal").textContent = enMexico ? "Reservar clase de prueba" : "Preguntar por esta sede";
    campo("principal").dataset.reservar = enMexico ? nombre : "";
    campo("principal").href = enMexico ? "#reservar"
      : "mailto:millanacademymx@gmail.com?subject=" + encodeURIComponent("Informes de la sede " + nombre);
    campo("mapa").hidden = !enMexico;
    campo("mapa").href = "https://www.google.com/maps/dir/?api=1&destination=" + s.lat + "," + s.lon;
    viajar(meta(s));
  }

  tabs.forEach(function (t, n) {
    t.addEventListener("click", function () { elegir(n); });
    t.addEventListener("keydown", function (e) {
      var d = { ArrowRight: n + 1, ArrowLeft: n - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (d === undefined) return;
      e.preventDefault(); elegir((d + tabs.length) % tabs.length, true);
    });
  });

  // girar con el dedo o el mouse; tocar un pin elige esa sede
  var agarre = null;
  globo.addEventListener("pointerdown", function (e) {
    cancelAnimationFrame(anim);
    agarre = { x: e.clientX, y: e.clientY, lat: giro.lat, lon: giro.lon, movio: false };
  });
  addEventListener("pointermove", function (e) {
    if (!agarre) return;
    var dx = e.clientX - agarre.x, dy = e.clientY - agarre.y;
    if (!agarre.movio && Math.abs(dx) + Math.abs(dy) < 6) return;
    agarre.movio = true; globo.classList.add("moviendo");
    giro = { lon: agarre.lon - dx / R / RAD, lat: Math.max(-60, Math.min(75, agarre.lat + dy / R / RAD)) };
    pintar();
  });
  var arrastro = false;
  function soltar() { arrastro = !!(agarre && agarre.movio); agarre = null; globo.classList.remove("moviendo"); }
  addEventListener("pointerup", soltar); addEventListener("pointercancel", soltar);
  sedes.forEach(function (s, n) { s.pin.addEventListener("click", function () { if (!arrastro) elegir(n); }); });

  new ResizeObserver(function () {
    var d = Math.min(2, devicePixelRatio || 1);
    W = globo.clientWidth; H = globo.clientHeight; R = Math.min(W, H) * 0.4;
    lienzo.width = W * d; lienzo.height = H * d; ctx.setTransform(d, 0, 0, d, 0, 0);
    dibujar();
  }).observe(globo);

  giro = meta(sedes[0]);
})();
