/* La red del arco: una malla de hilos que cede con el puntero y vibra con cada
   atajada. Solo trabaja mientras se mueve y está en pantalla; quieta no gasta nada. */
(function () {
  var quieto = matchMedia("(prefers-reduced-motion: reduce)").matches;
  var lienzo = document.getElementById("red"), ctx = lienzo.getContext("2d"), caja = lienzo.parentNode;
  var W, H, col, fil, n, ox, oy, x, y, vx, vy, cuadro = 0, visible = true, raton = null;

  function armar() {
    W = caja.clientWidth; H = caja.clientHeight;
    var dpr = Math.min(devicePixelRatio || 1, 2), paso = W < 500 ? 25 : 36;
    lienzo.width = W * dpr; lienzo.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    col = Math.round(W / paso) + 1; fil = Math.round(H / paso) + 1; n = col * fil;
    ox = new Float32Array(n); oy = new Float32Array(n);
    vx = new Float32Array(n); vy = new Float32Array(n);
    for (var j = 0; j < fil; j++) for (var i = 0; i < col; i++) {
      var k = j * col + i, u = i / (col - 1), v = j / (fil - 1);
      ox[k] = u * W;
      oy[k] = v * H + Math.sin(u * Math.PI) * 16 * Math.sin(v * Math.PI); // la red cuelga un poco
    }
    x = ox.slice(); y = oy.slice(); pintar();
  }
  function pintar() {
    ctx.clearRect(0, 0, W, H); ctx.beginPath();
    var i, j, k;
    for (j = 0; j < fil; j++) for (i = 0; i < col; i++) { k = j * col + i; i ? ctx.lineTo(x[k], y[k]) : ctx.moveTo(x[k], y[k]); }
    for (i = 0; i < col; i++) for (j = 0; j < fil; j++) { k = j * col + i; j ? ctx.lineTo(x[k], y[k]) : ctx.moveTo(x[k], y[k]); }
    ctx.strokeStyle = "rgba(244,246,242,.5)"; ctx.lineWidth = 1.4; ctx.stroke();
  }
  function paso() {
    cuadro = 0; var energia = 0;
    for (var j = 1; j < fil - 1; j++) for (var i = 1; i < col - 1; i++) {
      var k = j * col + i;
      var fx = (ox[k] - x[k]) * .035, fy = (oy[k] - y[k]) * .035;
      // tensión con los cuatro nudos vecinos: por aquí viaja la onda
      fx += ((x[k-1]-ox[k-1]) + (x[k+1]-ox[k+1]) + (x[k-col]-ox[k-col]) + (x[k+col]-ox[k+col]) - 4*(x[k]-ox[k])) * .12;
      fy += ((y[k-1]-oy[k-1]) + (y[k+1]-oy[k+1]) + (y[k-col]-oy[k-col]) + (y[k+col]-oy[k+col]) - 4*(y[k]-oy[k])) * .12;
      if (raton) {
        var dx = x[k] - raton.x, dy = y[k] - raton.y, d = Math.sqrt(dx*dx + dy*dy) + .01;
        if (d < 130) { var f = (1 - d / 130) * 1.5; fx += dx / d * f; fy += dy / d * f; }
      }
      vx[k] = (vx[k] + fx) * .9; vy[k] = (vy[k] + fy) * .9;
      energia += Math.abs(vx[k]) + Math.abs(vy[k]);
    }
    for (var q = 0; q < n; q++) { x[q] += vx[q]; y[q] += vy[q]; }
    pintar();
    if (visible && energia > n * .004) mover();
  }
  function mover() { if (!cuadro && !quieto) cuadro = requestAnimationFrame(paso); }
  function golpe(px, py, fuerza) {
    for (var j = 1; j < fil - 1; j++) for (var i = 1; i < col - 1; i++) { // las orillas van amarradas al poste
      var k = j * col + i, dx = ox[k] - px, dy = oy[k] - py, d = Math.sqrt(dx*dx + dy*dy) + .01, f = Math.exp(-d / 90) * fuerza;
      vx[k] += dx / d * f; vy[k] += dy / d * f;
    }
    mover();
  }
  caja.parentNode.parentNode.addEventListener("pointermove", function (e) {
    if (e.pointerType === "touch") return;
    var r = caja.getBoundingClientRect(); raton = { x: e.clientX - r.left, y: e.clientY - r.top }; mover();
  });
  caja.parentNode.parentNode.addEventListener("pointerleave", function () { raton = null; mover(); });
  new IntersectionObserver(function (es) { visible = es[0].isIntersecting; if (visible) mover(); }).observe(caja);
  var ancho = 0;
  new ResizeObserver(function () { if (caja.clientWidth !== ancho || Math.abs(caja.clientHeight - H) > 90) { ancho = caja.clientWidth; armar(); } }).observe(caja);
  armar(); ancho = W;

  /* El tiro: llega desde afuera, el guante lo para, cae y rueda a su lugar. Siempre ataja. */
  var balon = document.getElementById("balon"), portero = document.getElementById("portero"), volando = false;
  function tirar() {
    if (quieto || volando || !balon.animate) return;
    volando = true;
    var b = balon.getBoundingClientRect(), p = portero.getBoundingClientRect(), a = caja.getBoundingClientRect();
    var gx = p.left + p.width * .945 - (b.left + b.width / 2), gy = p.top + p.height * .455 - (b.top + b.height / 2);
    var t = function (x, y, s, r) { return "translate(" + x + "px," + y + "px) scale(" + s + ") rotate(" + r + "deg)"; };
    var anim = balon.animate([
      { transform: t(innerWidth * .12, innerHeight * .5, 3.4, -420), offset: 0, easing: "cubic-bezier(.3,.1,.6,1)" },
      { transform: t(gx, gy, 1, 0), offset: .3, easing: "linear" },
      { transform: t(gx - 5, gy + 2, .97, 4), offset: .36, easing: "cubic-bezier(.45,0,.9,.6)" },
      { transform: t(gx * .45, 0, 1, 90), offset: .64, easing: "cubic-bezier(.2,.6,.5,1)" },
      { transform: t(gx * .25, gy * .16, 1, 150), offset: .76, easing: "cubic-bezier(.5,0,.8,.5)" },
      { transform: t(gx * .1, 0, 1, 230), offset: .88, easing: "cubic-bezier(.2,.7,.3,1)" },
      { transform: t(0, 0, 1, 360), offset: 1 }
    ], { duration: 1700 });
    setTimeout(function () {
      golpe(b.left + b.width / 2 + gx - a.left, b.top + b.height / 2 + gy - a.top, W < 500 ? 7 : 12);
      portero.classList.remove("ataja"); void portero.offsetWidth; portero.classList.add("ataja");
    }, 1700 * .3);
    anim.onfinish = anim.oncancel = function () { volando = false; };
  }
  balon.addEventListener("click", tirar);
  addEventListener("load", function () { setTimeout(tirar, 750); });
})();
