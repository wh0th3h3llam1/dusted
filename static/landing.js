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
  ['story', 'how', 'proof', 'compare', 'faq'].forEach((id) => $('#' + id) && nio.observe($('#' + id)));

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

/* ---------- competitor landscape + 3D memory globe ---------- */
(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s) => document.querySelector(s);

  /* landscape: hover or tap a category to compare it with Dusted */
  const CATS = {
    dusted: { tag: 'Dusted', title: 'Erases a person from AI memory, then proves it', names: '',
      body: 'Finds every derived copy in summaries, embeddings, caches and logs, erases it with approval, and questions the agent to prove it can no longer recall them.',
      rel: 'Works alongside every category on this chart.' },
    vault: { tag: 'Prevent', title: 'PII vaults and redaction', names: 'For example Skyflow, Protecto, Private AI, Presidio',
      body: 'Mask or tokenise personal data before it reaches a prompt, a log or a model. Less gets copied, but copies already made stay where they are.',
      rel: 'Pairs with Dusted: less to erase later.' },
    ops: { tag: 'Track', title: 'Privacy request platforms', names: 'For example OneTrust, Transcend, BigID, DataGrail',
      body: 'Take in deletion requests, find records across databases and SaaS apps, and track each request to closure. Reaching derived copies inside agent memory is not their focus.',
      rel: 'Pairs with Dusted: they approve and route the request, Dusted handles the AI side.' },
    mem: { tag: 'Store', title: 'Agent memory layers', names: 'For example Mem0, Zep, Letta',
      body: 'Store and retrieve what agents remember, with delete by memory item. Tracing what was derived from a memory and testing what the agent still recalls is left to you.',
      rel: 'Pairs with Dusted: Dusted can run on top of a memory layer.' },
    unl: { tag: 'Unlearn', title: 'Model unlearning', names: 'For example Hirundo, and research such as AfterDeleteBench',
      body: 'Removes data or behaviour from a trained model\'s weights and measures it with benchmarks. Copies in memory, retrieval indexes and logs are a separate problem.',
      rel: 'Pairs with Dusted: weights on one side, memory on the other.' },
  };
  const card = $('#landCard'), bubs = [...document.querySelectorAll('.bub')];
  let curK = 'dusted', swapT = 0;
  function show(k) {
    if (k === curK || !CATS[k]) return;
    curK = k; const c = CATS[k];
    bubs.forEach((b) => b.classList.toggle('cur', b.dataset.k === k));
    card.classList.add('swap'); clearTimeout(swapT);
    swapT = setTimeout(() => {
      $('#lcTag').textContent = c.tag; $('#lcTitle').textContent = c.title; $('#lcBody').textContent = c.body;
      $('#lcNames').textContent = c.names; $('#lcRel').textContent = c.rel;
      card.classList.remove('swap');
    }, reduce ? 0 : 180);
  }
  bubs.forEach((b) => {
    b.setAttribute('aria-label', CATS[b.dataset.k].title);
    b.addEventListener('mouseenter', () => show(b.dataset.k));
    b.addEventListener('focus', () => show(b.dataset.k));
    b.addEventListener('click', () => show(b.dataset.k));
  });
  $('#plot').addEventListener('mouseleave', () => show('dusted'));
  bubs.find((b) => b.dataset.k === 'dusted').classList.add('cur');

  /* globe: a point cloud of memory rows; one person's copies light up, link, and turn to dust */
  const cv = $('#globe'), box = cv.parentElement, ctx = cv.getContext('2d');
  const cap = $('#globeCap'), txt = $('#globeTxt');
  const small = innerWidth < 700, N = small ? 560 : 1100, K = 11;
  const pts = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), th = golden * i, j = .9 + Math.random() * .1;
    pts.push({ x: Math.cos(th) * r * j, y: y * j, z: Math.sin(th) * r * j, gone: 0 });
  }
  let W = 0, H = 0, dpr = 1;
  const fit = () => { dpr = Math.min(2, devicePixelRatio || 1); W = box.clientWidth; H = box.clientHeight; cv.width = W * dpr; cv.height = H * dpr; };
  fit(); addEventListener('resize', fit);

  let ay = 0, ax = -.35, vy = .0045, drag = null, targets = [], dust = [], cycleT0 = 0, phase = '', erased = 0;
  const LOOP = 9800;
  function pick() {
    pts.forEach((p) => (p.gone = 0));
    const set = new Set();
    while (set.size < K) set.add((Math.random() * N) | 0);
    targets = [...set]; erased = 0; dust = [];
  }
  pick();
  function setCap(p, s) {
    if (phase === p + s) return; phase = p + s;
    cap.dataset.p = p; txt.textContent = s;
  }
  const rot = (p) => {
    const cy = Math.cos(ay), sy = Math.sin(ay), cx = Math.cos(ax), sx = Math.sin(ax);
    const x1 = p.x * cy + p.z * sy, z1 = -p.x * sy + p.z * cy;
    const y2 = p.y * cx - z1 * sx, z2 = p.y * sx + z1 * cx;
    return [x1, y2, z2];
  };
  const proj = ([x, y, z]) => { const R = Math.min(W, H) * .38, s = 3 / (3 - z); return [W / 2 + x * R * s, H / 2 + y * R * s, s, z]; };

  function frame(now) {
    const t = (now - cycleT0) % LOOP;
    if (now - cycleT0 >= LOOP) { cycleT0 = now - t; pick(); }
    if (!drag) ay += vy;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const P = reduce ? 'found' : t < 2400 ? 'search' : t < 4600 ? 'found' : t < 7400 ? 'erase' : 'done';
    const band = P === 'search' ? -1.1 + (t / 2400) * 2.2 : 9;
    if (P === 'erase') {
      const want = Math.min(K, Math.floor((t - 4600) / ((7400 - 4600 - 300) / K)) + 1);
      while (erased < want) {
        const p = pts[targets[erased]]; p.gone = 1;
        for (let k = 0; k < 26; k++) dust.push({ x: p.x, y: p.y, z: p.z, vx: (Math.random() - .5) * .018, vy: -Math.random() * .016, vz: (Math.random() - .5) * .018, life: 1, d: .008 + Math.random() * .01, c: Math.random() < .5 ? '#F87171' : '#FCD34D' });
        erased++;
      }
    }
    if (P === 'search') setCap('search', 'Searching 1,008,947 memory rows');
    else if (P === 'found') setCap('found', `Found ${K} copies of one person in 2 ms`);
    else if (P === 'erase') setCap('erase', `Erasing copy ${Math.max(1, erased)} of ${K}`);
    else setCap('done', 'Verified: 0 copies left, everyone else untouched');

    const isT = new Set(targets);
    const proj2 = pts.map((p, i) => ({ i, q: proj(rot(p)) }));
    proj2.sort((a, b) => a.q[3] - b.q[3]);
    for (const { i, q } of proj2) {
      if (isT.has(i) && P !== 'search') continue;
      const [x, y, s, z] = q, depth = (z + 1) / 2;
      const near = Math.abs(pts[i].y - band) < .09;
      ctx.globalAlpha = .12 + depth * .55 + (near ? .3 : 0);
      ctx.fillStyle = near ? '#FCD34D' : P === 'done' ? '#BBF7D0' : '#E5E7EB';
      ctx.beginPath(); ctx.arc(x, y, (.6 + depth * 1.1) * s * (near ? 1.4 : 1), 0, 7); ctx.fill();
    }
    if (P === 'found' || P === 'erase') {
      const src = proj(rot(pts[targets[0]]));
      const k = P === 'found' ? Math.min(1, (t - 2400) / 900) : 1;
      ctx.lineWidth = 1;
      targets.forEach((ti, n) => {
        if (n === 0 || pts[ti].gone) return;
        const q = proj(rot(pts[ti]));
        ctx.globalAlpha = .5; ctx.strokeStyle = '#F87171';
        ctx.beginPath(); ctx.moveTo(src[0], src[1]); ctx.lineTo(src[0] + (q[0] - src[0]) * k, src[1] + (q[1] - src[1]) * k); ctx.stroke();
      });
      targets.forEach((ti, n) => {
        if (pts[ti].gone) return;
        const [x, y, s] = proj(rot(pts[ti])), pulse = 1 + .25 * Math.sin(now / 180 + n);
        ctx.globalAlpha = .25; ctx.fillStyle = '#F87171'; ctx.beginPath(); ctx.arc(x, y, 9 * s * pulse, 0, 7); ctx.fill();
        ctx.globalAlpha = 1; ctx.fillStyle = n === 0 ? '#FCA5A5' : '#F87171'; ctx.beginPath(); ctx.arc(x, y, 3.6 * s, 0, 7); ctx.fill();
      });
    }
    dust = dust.filter((d) => d.life > 0);
    for (const d of dust) {
      d.x += d.vx; d.y += d.vy; d.z += d.vz; d.vy -= .0004; d.life -= d.d;
      const [x, y, s] = proj(rot(d));
      ctx.globalAlpha = Math.max(0, d.life); ctx.fillStyle = d.c; ctx.beginPath(); ctx.arc(x, y, 1.3 * s, 0, 7); ctx.fill();
    }
    if (P === 'done') {
      const k = Math.min(1, (t - 7400) / 1400), R = Math.min(W, H) * .38;
      ctx.globalAlpha = (1 - k) * .7; ctx.strokeStyle = '#4ADE80'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(W / 2, H / 2, R * (1 + k * .25), 0, 7); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  let live = false, raf = 0, to = 0;
  function loop() {
    let done = false;
    const step = () => { if (done) return; done = true; cancelAnimationFrame(raf); clearTimeout(to); if (!live) return; frame(performance.now()); loop(); };
    raf = requestAnimationFrame(step); to = setTimeout(step, 50);
  }
  if (reduce) { cycleT0 = performance.now() - 3000; frame(performance.now()); }
  else {
    new IntersectionObserver(([e]) => {
      const was = live; live = e.isIntersecting && !document.hidden;
      if (live && !was) { if (!cycleT0) cycleT0 = performance.now(); loop(); }
    }, { threshold: .15 }).observe(box);
    document.addEventListener('visibilitychange', () => { if (document.hidden) live = false; else { const r = box.getBoundingClientRect(); if (r.bottom > 0 && r.top < innerHeight && !live) { live = true; loop(); } } });
  }
  box.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, ay, ax }; box.setPointerCapture(e.pointerId); });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    ay = drag.ay + (e.clientX - drag.x) * .008; ax = Math.max(-1.2, Math.min(1.2, drag.ax + (e.clientY - drag.y) * .006));
    if (reduce) frame(performance.now());
  });
  const end = () => { drag = null; };
  box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
})();
