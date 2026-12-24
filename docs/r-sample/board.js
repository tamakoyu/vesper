{
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const surface = $(".surface"), print = $(".print"), rulerEl = $(".ruler");
  const [base, live] = $$("canvas", surface), g = base.getContext("2d"), lg = live.getContext("2d");
  const palette = $(".palette"), selMenu = $(".selmenu");
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const COLORS = ["yellow", "black", "red", "blue", "any", "green"];
  const WIDTHS = { pen: [1.4, 2, 2.8, 4, 6], fine: [1, 1.6, 2.4, 3.6, 5], mark: [10, 16, 22, 30, 40] };
  const TOOL_NAMES = { pen: "钢笔", fine: "细线笔", mark: "荧光笔", eraser: "橡皮", lasso: "套索", ruler: "尺子" };

  const S = {
    tool: "pen", lastPen: "pen", shape: null,
    color: { pen: css("--ink-black"), fine: css("--ink-blue"), mark: css("--ink-yellow") },
    width: { pen: 2, fine: 1.6, mark: 22 },
    opacity: 0.4, eraser: 14, whole: false, ruler: null,
  };
  const pages = $$("template[data-q]").map(() => ({ ink: [], past: [], future: [], view: null, choice: "" }));
  let at = 0, page = pages[0];
  let vw = 0, vh = 0, view = { x: 0, y: 0, z: 1 }, selection = [], drawing = null, back = null, frame = 0, anim = 0;

  /* ── 画 ── */
  const boxOf = (st) => {
    if (st.box) return st.box;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const [x, y] of st.pts) { l = Math.min(l, x); t = Math.min(t, y); r = Math.max(r, x); b = Math.max(b, y); }
    return (st.box = [l, t, r, b]);
  };
  const widthAt = (st, p) => (st.t === "pen" ? st.w * (0.45 + p * 1.1) : st.w);
  function drawStroke(c, st) {
    const { pts } = st;
    c.strokeStyle = c.fillStyle = st.c;
    c.lineCap = c.lineJoin = "round";
    c.globalAlpha = st.t === "mark" ? st.o : 1;
    if (pts.length === 1) {
      c.beginPath(); c.arc(pts[0][0], pts[0][1], widthAt(st, pts[0][2]) / 2, 0, 7); c.fill();
    } else if (st.t !== "pen" || st.sharp) {
      c.lineWidth = st.w; c.beginPath(); c.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i++) {
        if (st.sharp) c.lineTo(pts[i][0], pts[i][1]);
        else c.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
      }
      c.lineTo(pts.at(-1)[0], pts.at(-1)[1]); c.stroke();
    } else {
      let [px, py, pp] = pts[0];
      for (let i = 1; i < pts.length; i++) {
        const [x, y, p] = pts[i], n = pts[i + 1];
        const ex = n ? (x + n[0]) / 2 : x, ey = n ? (y + n[1]) / 2 : y;
        pp += (p - pp) * 0.4;
        c.lineWidth = widthAt(st, pp); c.beginPath(); c.moveTo(px, py); c.quadraticCurveTo(x, y, ex, ey); c.stroke();
        px = ex; py = ey;
      }
    }
    c.globalAlpha = 1;
  }
  const setT = (c) => {
    const d = base.width / vw;
    c.resetTransform(); c.clearRect(0, 0, base.width, base.height);
    c.setTransform(d * view.z, 0, 0, d * view.z, d * view.x, d * view.y);
  };
  function paint(full = true) {
    if (!vw) return;
    if (full) {
      const ink = drawing?.ink ?? page.ink;
      const l = -view.x / view.z, t = -view.y / view.z, r = l + vw / view.z, b = t + vh / view.z;
      setT(g);
      for (const marks of [true, false]) for (const st of ink) {
        if ((st.t === "mark") !== marks) continue;
        const [x0, y0, x1, y1] = boxOf(st);
        if (x1 + st.w > l && x0 - st.w < r && y1 + st.w > t && y0 - st.w < b) drawStroke(g, st);
      }
      print.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
      let step = 24 * view.z;
      while (step < 14) step *= 2;
      if (surface.dataset.grid === "line") step *= 1.5;
      surface.style.backgroundSize = `${step}px ${step}px`;
      surface.style.backgroundPosition = `${view.x - step / 2}px ${view.y - step / 2}px`;
      $("#zoom").textContent = `${Math.round(view.z * 100)}%`;
      const bottom = view.y + print.offsetHeight * view.z, right = view.x + 720 * view.z;
      const lost = bottom < 100 || view.y > vh - 60 || right < 160 || view.x > vw - 60;
      $("#look").hidden = !lost && !back;
      $("#look").textContent = back && !lost ? "回到刚才" : "看题";
      placeSelMenu();
    }
    setT(lg);
    const px = 1 / view.z;
    if (drawing?.st) for (const s of [drawing.st].flat()) drawStroke(lg, s);
    if (drawing?.loop) { lg.strokeStyle = css("--ink2"); lg.lineWidth = 1.5 * px; lg.setLineDash([6 * px, 5 * px]); lg.beginPath(); drawing.loop.forEach(([x, y]) => lg.lineTo(x, y)); lg.stroke(); lg.setLineDash([]); }
    if (drawing?.erase) { lg.strokeStyle = css("--ink2"); lg.lineWidth = 1.2 * px; lg.beginPath(); lg.arc(...drawing.erase, S.eraser * px, 0, 7); lg.stroke(); }
    if (selection.length) { const [l, t, r, b] = selBox(); lg.strokeStyle = css("--ink2"); lg.lineWidth = 1.2 * px; lg.setLineDash([5 * px, 4 * px]); lg.strokeRect(l, t, r - l, b - t); lg.setLineDash([]); }
  }
  let needFull = false;
  const redraw = (full = true) => { needFull ||= full; frame ||= requestAnimationFrame(() => { frame = 0; const f = needFull; needFull = false; paint(f); }); };

  /* ── 视图：没有边界 ── */
  const toWorld = (x, y) => [(x - view.x) / view.z, (y - view.y) / view.z];
  function zoomAt(z, x, y, from = view, tx = x, ty = y) {
    z = Math.min(5, Math.max(0.1, z));
    view = { z, x: tx - ((x - from.x) / from.z) * z, y: ty - ((y - from.y) / from.z) * z };
    redraw();
  }
  const home = () => {
    const room = palette.dataset.hide === "true" ? 24 : 156, left = palette.dataset.side === "right" ? 28 : room;
    return { z: Math.min(1, (vw - room - 24) / 720), x: left, y: 84 };
  };
  function fly(to) {
    cancelAnimationFrame(anim);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { view = to; return redraw(); }
    const from = view, t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 280), e = 1 - (1 - k) ** 3;
      view = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, z: from.z + (to.z - from.z) * e };
      redraw(); if (k < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  function glide(vx, vy) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let last = performance.now();
    const step = (t) => {
      const dt = Math.min(32, t - last); last = t;
      view = { ...view, x: view.x + vx * dt, y: view.y + vy * dt };
      const f = 0.994 ** dt; vx *= f; vy *= f; redraw();
      if (Math.hypot(vx, vy) > 0.02) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }

  /* ── 笔迹 ── */
  let saveTimer;
  function commit(next, before = page.ink) {
    page.past.push(before); page.future = []; page.ink = next; sync(); redraw();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  }
  const save = () => { try { localStorage.setItem("r-sample", JSON.stringify(pages.map((p) => ({ ink: p.ink.map(({ box, ...s }) => s), choice: p.choice })))); } catch {} };
  function travel(from, to) {
    if (!from.length) return;
    to.push(page.ink); page.ink = from.pop(); selection = []; sync(); redraw(); save();
  }
  const dist = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax, dy = by - ay, k = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - ax - k * dx, py - ay - k * dy);
  };
  function erase(ink, a, b) {
    const r = S.eraser / view.z, out = [];
    let hit = false;
    for (const st of ink) {
      const [l, t, rr, bb] = boxOf(st);
      if (Math.max(a[0], b[0]) + r < l || Math.min(a[0], b[0]) - r > rr || Math.max(a[1], b[1]) + r < t || Math.min(a[1], b[1]) - r > bb) { out.push(st); continue; }
      const gone = st.pts.map(([x, y]) => dist(x, y, ...a, ...b) < r + st.w / 2);
      if (!gone.includes(true)) { out.push(st); continue; }
      hit = true;
      if (S.whole) continue;
      let run = [];
      const flush = () => { if (run.length > 1) out.push({ ...st, pts: run, box: null }); run = []; };
      st.pts.forEach((p, i) => (gone[i] ? flush() : run.push(p)));
      flush();
    }
    return hit ? out : ink;
  }
  const dense = (pts) => {
    const out = [[...pts[0], 0.5]];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1], [bx, by] = pts[i], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 4));
      for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n, 0.5]);
    }
    return out;
  };
  function shapeStrokes(kind, [ax, ay], [bx, by]) {
    const head = (x, y, a, s = 12) => [[x - s * Math.cos(a - 0.45), y - s * Math.sin(a - 0.45)], [x, y], [x - s * Math.cos(a + 0.45), y - s * Math.sin(a + 0.45)]];
    const cx = (ax + bx) / 2, cy = (ay + by) / 2, a = Math.atan2(by - ay, bx - ax);
    const l = Math.min(ax, bx), r = Math.max(ax, bx), t = Math.min(ay, by), b = Math.max(ay, by);
    const lines = {
      line: () => [[[ax, ay], [bx, by]]],
      arrow: () => [[[ax, ay], [bx, by]], head(bx, by, a)],
      rect: () => [[[l, t], [r, t], [r, b], [l, b], [l, t]]],
      oval: () => [Array.from({ length: 61 }, (_, i) => [cx + ((r - l) / 2) * Math.cos((i * Math.PI) / 30), cy + ((b - t) / 2) * Math.sin((i * Math.PI) / 30)])],
      tri: () => [[[cx, t], [r, b], [l, b], [cx, t]]],
      axes: () => [[[l, cy], [r, cy]], head(r, cy, 0, 10), [[cx, b], [cx, t]], head(cx, t, -Math.PI / 2, 10)],
    }[kind]();
    const src = S.lastPen === "mark" ? "pen" : S.lastPen;
    return lines.map((pts) => ({ t: "fine", sharp: true, c: S.color[src], w: S.width[src], pts: dense(pts) }));
  }

  /* ── 套索 ── */
  const selBox = () => selection.reduce(([l, t, r, b], s) => { const q = boxOf(s); return [Math.min(l, q[0] - 8), Math.min(t, q[1] - 8), Math.max(r, q[2] + 8), Math.max(b, q[3] + 8)]; }, [Infinity, Infinity, -Infinity, -Infinity]);
  const inside = (x, y, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const shift = (s, dx, dy) => ({ ...s, box: null, pts: s.pts.map(([x, y, p]) => [x + dx, y + dy, p]) });
  function placeSelMenu() {
    selMenu.hidden = !selection.length || !!drawing;
    if (selMenu.hidden) return;
    const [l, t, r] = selBox();
    selMenu.style.left = `${Math.max(90, Math.min(vw - 90, ((l + r) / 2) * view.z + view.x))}px`;
    selMenu.style.top = `${Math.max(120, t * view.z + view.y - 10)}px`;
  }

  /* ── 尺子（固定在屏幕上，手指拖动，双指旋转） ── */
  const rulerLocal = (x, y) => { const c = Math.cos(S.ruler.a), s = Math.sin(S.ruler.a), dx = x - S.ruler.x, dy = y - S.ruler.y; return [dx * c + dy * s, -dx * s + dy * c]; };
  const onRuler = (x, y, pad = 0) => { if (!S.ruler) return false; const [u, v] = rulerLocal(x, y); return Math.abs(u) < 500 && Math.abs(v) < 38 + pad; };
  const snap = (x, y, side) => { const [u] = rulerLocal(x, y), v = side * 39, c = Math.cos(S.ruler.a), s = Math.sin(S.ruler.a); return [S.ruler.x + u * c - v * s, S.ruler.y + u * s + v * c]; };
  function placeRuler() {
    rulerEl.hidden = !S.ruler; if (!S.ruler) return;
    rulerEl.style.transform = `translate(${S.ruler.x}px, ${S.ruler.y}px) rotate(${S.ruler.a}rad)`;
    const deg = (((Math.round((-S.ruler.a * 180) / Math.PI) % 180) + 180) % 180);
    $("b", rulerEl).textContent = `${deg}°`;
  }
  const turn = (a) => { const q = Math.PI / 4, n = Math.round(a / q) * q; return Math.abs(a - n) < 0.035 ? n : a; };

  /* ── 输入：笔写字，手指移动画布 ── */
  const touches = new Map(); let pinch = null, trail = [], onRule = false, ruleAngle = 0;
  const pairOf = () => { const [a, b] = touches.values(); return b && { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), a: Math.atan2(b.y - a.y, b.x - a.x) }; };
  function point(e) {
    let x = e.clientX, y = e.clientY;
    if (drawing.side) [x, y] = snap(x, y, drawing.side);
    return [...toWorld(x, y), e.pointerType === "mouse" ? 0.5 : e.pressure];
  }
  surface.addEventListener("pointerdown", (e) => {
    cancelAnimationFrame(anim); closePops();
    const x = e.clientX, y = e.clientY;
    if (e.pointerType === "touch" || (e.pointerType === "mouse" && onRuler(x, y, -14))) {
      if (drawing || touches.size === 2) return;
      surface.setPointerCapture(e.pointerId);
      touches.set(e.pointerId, { x, y });
      if (touches.size === 1) { onRule = onRuler(x, y); trail = []; }
      const p = pairOf(); pinch = p && { ...p, view }; if (S.ruler) ruleAngle = S.ruler.a;
      return;
    }
    if (drawing || e.button !== 0) return;
    e.preventDefault(); surface.setPointerCapture(e.pointerId); touches.clear(); pinch = null;
    if (e.pointerType === "pen") document.body.dataset.pen = "true";
    const tool = S.shape ? "shape" : S.tool, w = toWorld(x, y);
    drawing = { id: e.pointerId, tool, before: page.ink, ink: page.ink, t: performance.now(), x, y, far: 0, selBefore: selection };
    if (tool === "lasso") {
      const q = selection.length && selBox();
      if (q && w[0] > q[0] && w[0] < q[2] && w[1] > q[1] && w[1] < q[3]) { drawing.move = w; drawing.picked = selection; }
      else { selection = []; drawing.loop = [w]; }
      return redraw();
    }
    selection = [];
    if (tool === "eraser") { drawing.erase = w; drawing.ink = erase(drawing.ink, w, w); return redraw(); }
    if (S.ruler && onRuler(x, y, 26)) drawing.side = rulerLocal(x, y)[1] < 0 ? -1 : 1;
    if (tool === "shape") { drawing.from = w; return; }
    drawing.st = { t: tool, c: S.color[tool], w: S.width[tool], ...(tool === "mark" ? { o: S.opacity } : {}), pts: [point(e)] };
    redraw(false);
  });
  surface.addEventListener("pointermove", (e) => {
    if (drawing?.id === e.pointerId) {
      drawing.far = Math.max(drawing.far, Math.hypot(e.clientX - drawing.x, e.clientY - drawing.y));
      const list = e.getCoalescedEvents?.() ?? [];
      for (const ev of list.length ? list : [e]) {
        const w = toWorld(ev.clientX, ev.clientY);
        if (drawing.st && drawing.tool !== "shape") {
          const p = point(ev), q = drawing.st.pts.at(-1);
          if (Math.hypot(p[0] - q[0], p[1] - q[1]) * view.z > 0.7) { drawing.st.pts.push(p.map((v) => Math.round(v * 100) / 100)); drawing.st.box = null; }
        } else if (drawing.erase) { drawing.ink = erase(drawing.ink, drawing.erase, w); drawing.erase = w; }
        else if (drawing.loop) drawing.loop.push(w);
        else if (drawing.move) {
          selection = drawing.picked.map((s) => shift(s, w[0] - drawing.move[0], w[1] - drawing.move[1]));
          drawing.ink = [...drawing.before.filter((s) => !drawing.picked.includes(s)), ...selection];
        } else if (drawing.from) drawing.st = shapeStrokes(S.shape, drawing.from, w);
      }
      return redraw(!drawing.st && !drawing.loop);
    }
    const was = touches.get(e.pointerId);
    if (!was || drawing) return;
    const now = { x: e.clientX, y: e.clientY }; touches.set(e.pointerId, now);
    const p = pairOf();
    if (onRule && S.ruler) {
      if (pinch && p) { S.ruler.a = turn(ruleAngle + p.a - pinch.a); }
      S.ruler.x += (now.x - was.x) / touches.size; S.ruler.y += (now.y - was.y) / touches.size; return placeRuler();
    }
    if (pinch && p) return zoomAt((pinch.view.z * p.d) / pinch.d, pinch.x, pinch.y, pinch.view, p.x, p.y);
    view = { ...view, x: view.x + now.x - was.x, y: view.y + now.y - was.y };
    trail.push({ ...now, t: performance.now() }); if (trail.length > 6) trail.shift();
    redraw();
  });
  function finish(e) {
    if (touches.delete(e.pointerId)) {
      if (pinch) { pinch = null; trail = []; }
      else if (!onRule && e.type === "pointerup" && trail.length > 2) {
        const a = trail[0], b = trail.at(-1), dt = b.t - a.t;
        if (dt && performance.now() - b.t < 50 && Math.hypot(b.x - a.x, b.y - a.y) > 8) glide((b.x - a.x) / dt, (b.y - a.y) / dt);
      }
      return;
    }
    if (drawing?.id !== e.pointerId) return;
    const d = drawing; drawing = null; delete document.body.dataset.pen;
    if (d.loop) {
      if (d.loop.length > 4) selection = page.ink.filter((s) => s.pts.filter(([x, y]) => inside(x, y, d.loop)).length > s.pts.length * 0.6);
      return redraw();
    }
    if (d.tool === "shape") {
      const w = d.from; if (!d.st || d.far < 10) d.st = shapeStrokes(S.shape, [w[0] - 90, w[1] - 60], [w[0] + 90, w[1] + 60]);
      S.shape = null; back = null; return commit([...page.ink, ...d.st]);
    }
    if (d.st) { back = null; return commit([...page.ink, d.st]); }
    if (d.ink !== d.before) return commit(d.ink, d.before);
    redraw();
  }
  for (const t of ["pointerup", "pointercancel", "lostpointercapture"]) surface.addEventListener(t, finish);
  surface.addEventListener("wheel", (e) => {
    e.preventDefault(); cancelAnimationFrame(anim);
    if (onRuler(e.clientX, e.clientY)) { S.ruler.a = turn(S.ruler.a + e.deltaY * 0.003); return placeRuler(); }
    if (e.ctrlKey) return zoomAt(view.z * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
    view = { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY }; redraw();
  }, { passive: false });
  for (const t of ["touchstart", "gesturestart", "gesturechange"]) document.addEventListener(t, (e) => { if (!e.target.closest?.("button, input")) e.preventDefault(); }, { passive: false });
  for (const t of ["contextmenu", "selectstart", "dragstart"]) document.addEventListener(t, (e) => e.preventDefault());

  /* ── 界面 ── */
  const isPen = (t) => t in WIDTHS;
  function pick(tool) { S.tool = tool; S.shape = null; if (isPen(tool)) S.lastPen = tool; if (tool !== "lasso") selection = []; sync(); redraw(); }
  let toastTimer;
  function toast(text) { const t = $(".toast"); t.textContent = text; t.dataset.on = "true"; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.dataset.on = "false"), 1600); }
  function sync() {
    for (const b of $$(".tools button")) {
      const k = b.dataset.tool;
      b.setAttribute("aria-pressed", k === "ruler" ? !!S.ruler : k === S.tool && !S.shape);
      if (S.color[k]) b.style.setProperty("--c", S.color[k]);
    }
    const cur = S.color[S.lastPen]; let known = false;
    for (const b of $$(".sw [data-color]")) { const on = css(`--ink-${b.dataset.color}`) === cur; known ||= on; b.setAttribute("aria-pressed", on); }
    const any = $(".sw .any"); any.dataset.on = !known; any.setAttribute("aria-pressed", !known); any.style.setProperty("--c", cur);
    for (const b of $$("[data-act=undo]")) b.disabled = !page.past.length;
    for (const b of $$("[data-act=redo]")) b.disabled = !page.future.length;
    $("#pen").setAttribute("aria-pressed", palette.dataset.hide !== "true");
    $("#shape").setAttribute("aria-pressed", !!S.shape);
    for (const b of $$(".letters button")) b.setAttribute("aria-pressed", page.choice === b.textContent);
    $("#num").textContent = `${at + 1} / ${pages.length}`;
    $("[data-act=prev]").disabled = !at; $("[data-act=next]").disabled = at === pages.length - 1;
    $("#send").disabled = !(at ? page.ink.length : page.choice);
    placeRuler();
  }
  const pops = $$(".pop");
  let popFor = null;
  function closePops() { for (const p of pops) p.hidden = true; popFor = null; }
  function openPop(id, anchor, where) {
    if (popFor === anchor) return closePops();
    closePops(); const p = $(id); p.hidden = false; popFor = anchor;
    const a = anchor.getBoundingClientRect(), r = p.getBoundingClientRect();
    let x = a.left + a.width / 2 - r.width / 2, y = a.bottom + 10;
    if (where === "side") { x = palette.dataset.side === "right" ? a.left - r.width - 10 : a.right + 10; y = a.top + a.height / 2 - r.height / 2; }
    if (where === "up") y = a.top - r.height - 10;
    p.style.left = `${Math.max(12, Math.min(vw - r.width - 12, x))}px`; p.style.top = `${Math.max(12, Math.min(vh - r.height - 12, y))}px`;
  }
  function toolOptions(tool, anchor) {
    const p = $("#opts");
    if (tool === "eraser") p.innerHTML = `<div class="row">${[["小", 8], ["中", 14], ["大", 26]].map(([l, r]) => `<button data-er="${r}" aria-pressed="${!S.whole && S.eraser === r}">${l}</button>`).join("")}<button data-er="all" aria-pressed="${S.whole}">整笔擦</button></div>`;
    else p.innerHTML = `<div class="row" style="color:${S.color[tool]}">${WIDTHS[tool].map((w, i) => `<button data-w="${w}" aria-label="粗细 ${i + 1}" aria-pressed="${S.width[tool] === w}"><span class="dotw" style="width:${5 + i * 4}px;height:${5 + i * 4}px"></span></button>`).join("")}</div>${tool === "mark" ? `<div class="row">${[20, 40, 60, 80].map((o) => `<button data-o="${o / 100}" aria-pressed="${S.opacity === o / 100}">${o}%</button>`).join("")}</div>` : ""}`;
    openPop("#opts", anchor, "side");
  }
  $("#opts").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return; const { er, w, o } = b.dataset;
    if (er) { S.whole = er === "all"; if (!S.whole) S.eraser = +er; }
    if (w) S.width[S.tool] = +w; if (o) S.opacity = +o; closePops();
  });
  for (const b of $$(".tools button")) b.addEventListener("click", () => {
    const k = b.dataset.tool;
    if (k === "ruler") { S.ruler = S.ruler ? null : { x: vw / 2 + 40, y: vh / 2, a: 0 }; return sync(); }
    if (S.tool === k && !S.shape && k !== "lasso") return toolOptions(k, b);
    closePops(); pick(k);
  });
  function setColor(c) {
    if (selection.length) { const next = selection.map((s) => ({ ...s, c })); const ink = page.ink.map((s) => { const i = selection.indexOf(s); return i < 0 ? s : next[i]; }); selection = next; commit(ink); }
    if (!isPen(S.tool) && !selection.length) S.tool = S.lastPen;
    S.color[S.lastPen] = c; sync();
  }
  for (const b of $$(".sw [data-color]")) b.addEventListener("click", () => setColor(css(`--ink-${b.dataset.color}`)));
  $(".sw input").addEventListener("input", (e) => setColor(e.target.value));
  $("#pen").addEventListener("click", () => { palette.dataset.hide = palette.dataset.hide !== "true"; closePops(); sync(); });
  $("#shape").addEventListener("click", (e) => openPop("#shapes", e.currentTarget));
  for (const b of $$("#shapes button")) b.addEventListener("click", () => { S.shape = b.dataset.shape; selection = []; closePops(); sync(); redraw(); });
  function go(i, first) { cancelAnimationFrame(anim); if (!first) page.view = view; at = i; page = pages[i]; selection = []; back = null; print.replaceChildren($$("template[data-q]")[i].content.cloneNode(true)); view = page.view ?? home(); $(".letters").hidden = i !== 0; sync(); redraw(); }
  const acts = { undo: () => travel(page.past, page.future), redo: () => travel(page.future, page.past), prev: () => go(at - 1), next: () => go(at + 1), exit: () => toast("样板里不退出"), dunno: () => toast("样板里不提交"), send: () => toast("样板里不提交") };
  for (const b of $$("[data-act]")) b.addEventListener("click", () => { closePops(); acts[b.dataset.act](); });
  for (const b of $$(".letters button")) b.addEventListener("click", () => { page.choice = page.choice === b.textContent ? "" : b.textContent; sync(); save(); });
  $("#zoom").addEventListener("click", () => fly({ z: 1, x: vw / 2 - (vw / 2 - view.x) / view.z, y: vh / 2 - (vh / 2 - view.y) / view.z }));
  $("#look").addEventListener("click", (e) => { if (e.currentTarget.textContent === "回到刚才") { const to = back; back = null; fly(to); } else { back = view; fly(home()); } });
  $("#dup").addEventListener("click", () => { const copy = selection.map((s) => shift(s, 24, 24)); selection = copy; commit([...page.ink, ...copy]); });
  $("#del").addEventListener("click", () => { const gone = selection; selection = []; commit(page.ink.filter((s) => !gone.includes(s))); });
  $("#gear").addEventListener("click", (e) => openPop("#set", e.currentTarget, "up"));
  $("#set").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return; const { k, v } = b.dataset;
    if (k === "clear") { if (page.ink.length) commit([]); return closePops(); }
    if (k === "theme") document.documentElement.dataset.theme = v;
    if (k === "grid") surface.dataset.grid = v;
    if (k === "side") dock(v);
    for (const o of $$(`[data-k="${k}"]`, e.currentTarget)) o.setAttribute("aria-pressed", o === b);
    redraw();
  });
  function dock(side) { palette.dataset.side = side; for (const o of $$('[data-k="side"]')) o.setAttribute("aria-pressed", o.dataset.v === side); }
  const grip = $(".grip"); let grab = null;
  grip.addEventListener("pointerdown", (e) => { grab = e.clientX; grip.setPointerCapture(e.pointerId); closePops(); palette.style.transition = "none"; });
  grip.addEventListener("pointermove", (e) => { if (grab !== null) palette.style.translate = `${e.clientX - grab}px 0`; });
  for (const t of ["pointerup", "pointercancel"]) grip.addEventListener(t, (e) => { if (grab === null) return; if (t === "pointerup" && Math.abs(e.clientX - grab) > 60) dock(e.clientX > vw / 2 ? "right" : "left"); grab = null; palette.style.translate = ""; palette.style.transition = ""; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePops(); if (e.key === "z" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); acts[e.shiftKey ? "redo" : "undo"](); } });

  function resize() {
    const first = !vw, h = first || home(), still = !first && view.x === h.x && view.y === h.y && view.z === h.z; vw = surface.clientWidth; vh = surface.clientHeight; const d = devicePixelRatio || 1;
    base.width = live.width = Math.round(vw * d); base.height = live.height = Math.round(vh * d);
    if (first && vw) go(0, true); else { if (S.ruler) { S.ruler.x = Math.min(vw, S.ruler.x); S.ruler.y = Math.min(vh, S.ruler.y); placeRuler(); } if (still) view = home(); paint(); }
  }
  try { JSON.parse(localStorage.getItem("r-sample") ?? "[]").forEach((p, i) => pages[i] && Object.assign(pages[i], { ink: p.ink, choice: p.choice })); } catch {}
  const ro = new ResizeObserver(resize); ro.observe(surface);
}
