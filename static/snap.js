// Snap canvas: each artifact is a text label made of particles. State comes from the backend only:
// deleted -> disintegrates to dust, residue (found by Verifier) -> ember, rebuilt -> re-forms green.
(function () {
  const C = { bone: "#ece6da", ash: "#6d665e", ember: "#e2512f", ok: "#86b88c" };
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const off = document.createElement("canvas");
  const ox = off.getContext("2d", { willReadFrequently: true });
  let items = {}, order = [], key = "", raf = 0, cv, cx;

  function layout(arts) {
    const dpr = window.devicePixelRatio || 1, cssW = cv.clientWidth || 900;
    cv.width = Math.round(cssW * dpr);
    const cols = 3, w = cv.width / cols, rowH = Math.round(34 * dpr);
    cv.height = Math.max(Math.round(120 * dpr), Math.round(24 * dpr) + Math.ceil(arts.length / cols) * rowH);
    off.width = cv.width; off.height = cv.height;
    arts.forEach((a, i) => {
      const x = Math.round(14 * dpr) + (i % cols) * w, y = Math.round(30 * dpr) + Math.floor(i / cols) * rowH;
      const label = `${a.store} · ${a.id}`;
      ox.clearRect(0, 0, off.width, off.height);
      ox.font = `${Math.round(14 * dpr)}px ui-monospace, Consolas, monospace`;
      ox.fillStyle = "#000"; ox.fillText(label, x, y);
      const d = ox.getImageData(0, 0, off.width, off.height).data;
      const pts = [];
      const step = dpr > 1.2 ? 2 : 1;
      for (let py = Math.round(y - 15 * dpr); py < y + 5 * dpr; py += step) for (let px = x; px < Math.min(off.width, x + w); px += step)
        if (d[(py * off.width + px) * 4 + 3] > 100) pts.push({ x: px, y: py, ox: px, oy: py, a: 1, vx: 0, vy: 0, dl: 0, ph: Math.random() * 6 });
      items[a.id] = { pts, state: "alive", t0: 0, label, x, y };
    });
  }

  function target(a, residueIds) {
    if (residueIds.has(a.id) && a.status === "active") return "ember";
    if (a.status === "deleted") return "gone";
    if (a.status === "rebuilt") return "rebuilt";
    return "alive";
  }

  function frame(now) {
    cx.clearRect(0, 0, cv.width, cv.height);
    let moving = false;
    for (const id of order) {
      const it = items[id];
      if (!it) continue;
      const el = now - it.t0;
      if (it.state === "gone") { // ghost outline so you can see what was removed
        cx.globalAlpha = Math.min(0.22, el / 4000); cx.fillStyle = C.ash;
        cx.font = `${Math.round(14 * (window.devicePixelRatio || 1))}px ui-monospace, Consolas, monospace`;
        cx.fillText(it.label, it.x, it.y); cx.globalAlpha = 1; if (el < 4000) moving = true;
      }
      for (const p of it.pts) {
        if (it.state === "gone") {
          if (reduce) { p.a = 0; continue; }
          if (el > p.dl) { p.x += p.vx + Math.sin(p.ph + el / 170) * 0.4; p.y += p.vy; p.vy -= 0.006; p.a -= 0.012; }
          if (p.a > 0) moving = true;
        } else if (it.state === "rebuilt" && !reduce && (p.x !== p.ox || p.y !== p.oy)) {
          p.x += (p.ox - p.x) * 0.12; p.y += (p.oy - p.y) * 0.12; p.a = Math.min(1, p.a + 0.05);
          if (Math.abs(p.x - p.ox) < 0.3) { p.x = p.ox; p.y = p.oy; } moving = true;
        }
        if (p.a <= 0) continue;
        let col = C.bone, al = p.a;
        if (it.state === "ember") { col = C.ember; al = 0.55 + 0.45 * Math.abs(Math.sin(now / 260 + p.ph)); moving = true; }
        if (it.state === "rebuilt") col = C.ok;
        if (it.state === "gone") col = C.ash;
        cx.globalAlpha = Math.max(0, al); cx.fillStyle = col; cx.fillRect(p.x, p.y, 1.6 * (window.devicePixelRatio > 1.2 ? 1.4 : 1), 1.6 * (window.devicePixelRatio > 1.2 ? 1.4 : 1));
      }
    }
    cx.globalAlpha = 1;
    raf = moving ? requestAnimationFrame(frame) : 0;
  }

  window.Snap = {
    render(canvas, arts, residue) {
      cv = canvas; cx = cv.getContext("2d");
      const k = arts.map(a => a.id).join(",");
      if (k !== key) { key = k; items = {}; order = arts.map(a => a.id); layout(arts); }
      const res = new Set(residue);
      const now = performance.now();
      for (const a of arts) {
        const it = items[a.id]; if (!it) continue;
        const t = target(a, res);
        if (t !== it.state) {
          it.state = t; it.t0 = now;
          if (t === "gone") it.pts.forEach(p => { p.dl = Math.random() * 700; p.vx = 0.4 + Math.random() * 1.2; p.vy = -(0.2 + Math.random() * 0.8); });
          if (t === "rebuilt") it.pts.forEach(p => { p.x = p.ox + (Math.random() - 0.5) * 60; p.y = p.oy + (Math.random() - 0.5) * 30; p.a = 0.2; });
        }
      }
      if (!raf) raf = requestAnimationFrame(frame);
    },
  };
})();
