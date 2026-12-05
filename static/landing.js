/* Dusted landing: Lenis smooth scroll, reveal on view, a looping one-glance story strip, a scroll-driven pinned
   walkthrough with dust, and a word-by-word tagline. Every scroll effect is driven from Lenis's rAF scroll event
   (or a rAF-throttled fallback), never an unthrottled scroll listener. */
(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));

  /* ---------- smooth scroll ---------- */
  const L = window.LenisMod && (LenisMod.default || LenisMod);
  const lenis = typeof L === 'function' && !reduce ? new L({ autoRaf: true, lerp: 0.09, smoothWheel: true }) : null;
  const go = (target) => {
    const el = typeof target === 'string' ? $(target) : target;
    if (!el) return;
    if (lenis) lenis.scrollTo(el, { offset: el.id === 'top' ? -200 : -24, duration: 1.4 });
    else el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' });
  };
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const id = a.getAttribute('href');
    if (id.length < 2 || !$(id)) return;
    e.preventDefault(); closeSheet(); go(id);
    history.replaceState(null, '', id === '#top' ? location.pathname : id);
  });

  /* ---------- mobile sheet ---------- */
  const burger = $('#burger'), sheet = $('#sheet');
  function closeSheet() {
    if (!sheet.classList.contains('open')) return;
    sheet.classList.remove('open'); sheet.setAttribute('aria-hidden', 'true');
    burger.setAttribute('aria-expanded', 'false'); burger.setAttribute('aria-label', 'Open menu');
    lenis && lenis.start();
  }
  burger.addEventListener('click', () => {
    if (sheet.classList.contains('open')) return closeSheet();
    sheet.classList.add('open'); sheet.setAttribute('aria-hidden', 'false');
    burger.setAttribute('aria-expanded', 'true'); burger.setAttribute('aria-label', 'Close menu');
    lenis && lenis.stop();
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

  /* ---------- dust ---------- */
  const cv = $('#dust'), ctx = cv.getContext('2d');
  let parts = [], ticking = false, last = 0;
  const fit = () => { const d = Math.min(2, devicePixelRatio || 1); cv.width = innerWidth * d; cv.height = innerHeight * d; ctx.setTransform(d, 0, 0, d, 0, 0); };
  fit(); addEventListener('resize', fit);
  const PALETTE = ['#E5484D', '#F08A8D', '#92400E', '#D97706', '#6B7280', '#0B0F19'];
  function burst(el, n = 46) {
    if (reduce || !el) return;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) return;
    const now = performance.now();
    for (let i = 0; i < n; i++) {
      parts.push({ x: r.left + Math.random() * r.width, y: r.top + Math.random() * r.height, vx: .4 + Math.random() * 1.6, vy: -.9 + Math.random() * .9,
        r: .6 + Math.random() * 1.8, born: now, ttl: 900 + Math.random() * 900, c: PALETTE[(Math.random() * PALETTE.length) | 0] });
    }
    if (!ticking) { ticking = true; last = now; frame(); }
  }
  function frame() {
    let done = false;
    const step = () => {
      if (done) return; done = true; cancelAnimationFrame(raf); clearTimeout(to);
      const t = performance.now(), dt = clamp((t - last) / 16.7, .25, 4); last = t;
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      parts = parts.filter(p => t - p.born < p.ttl);
      for (const p of parts) {
        p.x += p.vx * dt; p.y += p.vy * dt; p.vy -= .02 * dt; p.vx *= Math.pow(.99, dt);
        ctx.globalAlpha = (1 - (t - p.born) / p.ttl) * .9; ctx.fillStyle = p.c;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (parts.length) frame(); else { ticking = false; ctx.clearRect(0, 0, innerWidth, innerHeight); }
    };
    const raf = requestAnimationFrame(step), to = setTimeout(step, 60);
  }

  /* ---------- reveal, counters, chat, nav ---------- */
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    const el = e.target; io.unobserve(el);
    if (el.classList.contains('reveal')) el.classList.add('in');
    $$('[data-count]', el).forEach(count);
    if (el.id === 'chat') playChat(el);
  }), { threshold: .18, rootMargin: '0px 0px -6% 0px' });
  $$('.reveal').forEach((el) => io.observe(el));

  function count(el) {
    const to = Number(el.dataset.count), fmt = (v) => Math.round(v).toLocaleString('en-US');
    if (reduce || to === 0) { el.textContent = fmt(to); return; }
    const t0 = performance.now(), D = 1400;
    const tick = () => {
      const k = clamp((performance.now() - t0) / D), e = 1 - Math.pow(1 - k, 4);
      el.textContent = fmt(to * e);
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function playChat(el) {
    el.classList.add('go');
    setTimeout(() => el.classList.add('done'), reduce ? 0 : 2300);
  }
  const navLinks = $$('[data-nav]');
  const nio = new IntersectionObserver((es) => es.forEach((e) => {
    const href = '#' + e.target.id;
    if (!e.isIntersecting) { navLinks.forEach((a) => a.getAttribute('href') === href && a.classList.remove('cur')); return; }
    navLinks.forEach((a) => a.classList.toggle('cur', a.getAttribute('href') === href));
  }), { rootMargin: '-45% 0px -50% 0px' });
  ['story', 'how', 'proof', 'faq'].forEach((id) => $('#' + id) && nio.observe($('#' + id)));

  /* ---------- one glance strip: loops Request -> Copies -> Erase -> Proof ---------- */
  const strip = $('#strip');
  const erChips = $$('.f3 .chips span');
  let stepI = 0, timer = 0, seen = false;
  function setStep(i) {
    stepI = i; strip.dataset.step = i;
    if (i === 2) erChips.forEach((c, k) => setTimeout(() => { if (stepI !== 2) return; c.classList.add('gone'); burst(c, 22); }, 220 + k * 170));
    if (i === 1) erChips.forEach((c) => c.classList.remove('gone'));
  }
  erChips.forEach((c) => c.classList.add('gone')); // at rest the strip reads as the finished story
  const loop = () => { setStep((stepI + 1) % 4); timer = setTimeout(loop, stepI === 2 ? 2600 : 2200); };
  if (!reduce) {
    new IntersectionObserver(([e]) => {
      seen = e.isIntersecting; clearTimeout(timer);
      if (seen) timer = setTimeout(loop, 1600);
    }, { threshold: .35 }).observe(strip);
    document.addEventListener('visibilitychange', () => { clearTimeout(timer); if (!document.hidden && seen) timer = setTimeout(loop, 1200); });
  } else { strip.dataset.step = 3; }

  /* ---------- pinned walkthrough ---------- */
  const how = $('#how'), stage = $('#stage'), nodesEl = $('#nodes'), wires = $('#wires');
  const COPIES = ['ticket', 'summary', 'embedding', 'vector cache', 'prompt log', 'graph', 'profile', 'digest', 'note', 'memory', 'provider file', 'provider log'];
  const nodes = COPIES.map((label, i) => {
    const a = -Math.PI / 2 + (i / COPIES.length) * Math.PI * 2, x = 50 + 36 * Math.cos(a), y = 50 + 34 * Math.sin(a);
    const n = document.createElement('span'); n.className = 'node'; n.textContent = label;
    n.style.setProperty('--x', x + '%'); n.style.setProperty('--y', y + '%'); nodesEl.appendChild(n);
    const l = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    l.setAttribute('x1', 0); l.setAttribute('y1', 0); l.setAttribute('x2', (x - 50) * 4); l.setAttribute('y2', (y - 50) * 4);
    wires.appendChild(l);
    return { n, l };
  });
  const lis = $$('.steps li'), bar = $('#howBar'), cap = $('#stageCap'), approve = $('.approve'), checks = $$('.checks li');
  const CAPS = ['Finding copies', 'Waiting for approval', 'Erasing, copy by copy', 'Proving it'];
  let lastGone = 0, lastS = -1;
  function drawHow() {
    const r = how.getBoundingClientRect(), span = r.height - innerHeight;
    const p = clamp(-r.top / span);
    bar.style.transform = `scaleX(${p})`;
    const s = p < .24 ? 0 : p < .42 ? 1 : p < .78 ? 2 : 3;
    if (s !== lastS) {
      lastS = s; stage.dataset.s = s;
      lis.forEach((li, i) => { li.classList.toggle('on', i === s); li.classList.toggle('done', i < s); });
      cap.textContent = CAPS[s];
    }
    const found = s === 0 ? Math.floor(clamp(p / .2) * COPIES.length) : COPIES.length;
    const gone = s < 2 ? 0 : s === 2 ? Math.floor(clamp((p - .44) / .3) * COPIES.length) : COPIES.length;
    nodes.forEach(({ n, l }, i) => {
      n.classList.toggle('on', i < found);
      n.classList.toggle('hot', s === 2 && i === gone);
      const g = i < gone;
      if (g && !n.classList.contains('gone') && i >= lastGone) burst(n, 40);
      n.classList.toggle('gone', g);
      l.classList.toggle('on', i < found && !g); l.classList.toggle('off', i >= found || g);
    });
    lastGone = gone;
    approve.classList.toggle('pressed', s === 1 && p > .35);
    const ok = s < 3 ? 0 : Math.ceil(clamp((p - .8) / .14) * checks.length);
    checks.forEach((c, i) => c.classList.toggle('on', i < ok));
  }

  /* ---------- tagline, word by word ---------- */
  const wordsEl = $('#words');
  wordsEl.innerHTML = wordsEl.textContent.trim().split(/\s+/).map((w) => `<span${/^(prove|deleted)\.?$/i.test(w) ? ' class="hl"' : ''}>${w}</span> `).join('');
  const words = $$('span', wordsEl);
  function drawWords() {
    if (reduce) { words.forEach((w) => w.classList.add('on')); return; }
    const r = wordsEl.getBoundingClientRect();
    const k = clamp((innerHeight * .82 - r.top) / (r.height + innerHeight * .32));
    const n = Math.round(k * words.length);
    words.forEach((w, i) => w.classList.toggle('on', i < n));
  }

  const draw = () => { drawHow(); drawWords(); };
  if (lenis) lenis.on('scroll', draw);
  else { let q = false; addEventListener('scroll', () => { if (q) return; q = true; requestAnimationFrame(() => { q = false; draw(); }); }, { passive: true }); }
  addEventListener('resize', draw);
  draw();
})();
