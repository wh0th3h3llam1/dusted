/* Thinking orb: a dotted, depth-shaded orb that shows which verb an agent is doing.
   Geometry from thinking-orbs (MIT, Jakub Antalik), bundled in vendor/orbs.js. One shared rAF loop draws every
   <canvas data-orb="searching|working|..."> on the page; canvases removed by a re-render simply drop out. */
(function () {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const live = new Set();
  let raf = 0;

  function prep(c) {
    const size = Number(c.dataset.size || 20) >= 40 ? 64 : 20;
    const state = c.dataset.orb;
    if (c._orb && c._orb.state === state) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    c.width = c.height = Math.round(size * dpr);
    c.style.width = c.style.height = size + 'px';
    const { mode, speed, opts } = ThinkingOrbs.resolvePreset(state, size);
    c._orb = { state, size, dpr, speed, opts, draw: ThinkingOrbs.MODE_DRAWS[mode], ctx: c.getContext('2d') };
    c.setAttribute('role', 'img');
    if (!c.getAttribute('aria-label')) c.setAttribute('aria-label', 'Agent ' + state);
  }
  function paint(c, t) {
    const o = c._orb;
    o.ctx.setTransform(o.dpr, 0, 0, o.dpr, 0, 0);
    o.ctx.clearRect(0, 0, o.size, o.size);
    o.draw(o.ctx, o.size, t * o.speed, c.dataset.dark === '1', o.opts);
  }
  function loop() {
    const t = performance.now() / 1000;
    for (const c of live) { if (!c.isConnected) { live.delete(c); continue; } paint(c, t); }
    raf = live.size ? requestAnimationFrame(loop) : 0;
  }
  function scan(root) {
    if (!window.ThinkingOrbs) return;
    (root || document).querySelectorAll('canvas[data-orb]').forEach(c => {
      prep(c);
      if (reduce) { paint(c, 0.6); return; }
      live.add(c);
    });
    if (!reduce && live.size && !raf) raf = requestAnimationFrame(loop);
  }
  // Agent verb -> orb state
  const VERB = {
    RECEIVED: 'composing', PARSING: 'composing', DISCOVERING: 'searching', FENCED: 'weaving', REMEDIATING: 'working',
    APPLYING: 'weaving', REDACTING: 'working', VERIFYING: 'solving', LEARNING: 'connecting',
  };
  window.Orb = { scan, VERB, html: (state, size = 20, label = '', dark = false) => `<canvas data-orb="${state}" data-size="${size}"${dark ? ' data-dark="1"' : ''} aria-label="${label || state}"></canvas>` };
})();
