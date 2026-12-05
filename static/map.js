/* Erasure map: every copy Dusted found, arranged by lineage depth, with what happened to it.
   Deletions play back one copy at a time, column by column: the copy is targeted, then swept away left to right while it
   turns to dust, leaving a ghost outline. The backend finishes in milliseconds; this playback paces it so people can
   watch which copy goes and in what order. Rule redactions fill the impact matrix cell by cell, row by row.
   Driven only by backend state; reduced motion shows the end state directly. */
(function () {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NW = 150, NH = 46, CW = 174, GAP = 10, TOP = 34, PADX = 4, ZONE = 22;
  const STEP = 520;      // ms between copies
  const SWEEP = 1500;    // ms for one copy to dissolve
  const CELL = 170;      // ms between matrix cells
  const COLS = ['Source records', 'Derived memory', 'Search & cache', 'No lineage', 'Model provider'];
  const VENDOR = { vendor_files: 1, vendor_logs: 1 };
  const FINAL = { deleted: 1, rebuilt: 1, vendor_hold: 1 };
  const short = r => /tagged source/.test(r) ? 'source' : /mixed/.test(r) ? 'mixed: rebuild' : /lineage/.test(r) ? 'lineage'
    : /alias/.test(r) ? 'alias scan' : /fingerprint/.test(r) ? 'fingerprint scan' : /semantic|paraphrase/.test(r) ? 'semantic scan'
    : /residue/.test(r) ? 'missed' : /context/.test(r) ? 'other customer' : 'found';
  const STORE = { raw_tickets: 'ticket', summaries: 'summary', vectors: 'vector', profiles: 'profile', cache: 'cache', llm_logs: 'prompt log',
    graph: 'graph', ticket_notes: 'note', agent_memory: 'memory', vendor_files: 'hosted file', vendor_logs: 'provider log', kb: 'help' };
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const now = () => performance.now();

  function look(n, status) {
    if (n.context) return { fill: '#F8F9FB', stroke: '#CBD5E1', dash: '4 4', label: 'Kept · other customer', color: '#64748B', op: 1 };
    if (status === 'vendor_hold') return { fill: '#FEF3E2', stroke: '#B45309', dash: '', label: 'Held · provider attests', color: '#B45309', op: 1 };
    if (status === 'deleted') return { fill: 'transparent', stroke: '#94A3B8', dash: '3 4', label: VENDOR[n.store] ? 'Deleted · API 404' : 'Deleted', color: '#94A3B8', op: .75 };
    if (status === 'rebuilt') return { fill: '#E7F5EC', stroke: '#15803D', dash: '', label: 'Rebuilt without them', color: '#15803D', op: 1 };
    if (n.missed_in_run) return { fill: '#FDECEC', stroke: '#DC2626', dash: '', label: `Missed in run ${n.missed_in_run}`, color: '#DC2626', op: 1 };
    return { fill: '#FFFFFF', stroke: '#2563EB', dash: '', label: `Found · ${short(n.found_by)}`, color: '#1D4ED8', op: 1 };
  }

  function layout(g) {
    const cols = [[], [], [], [], []];
    g.nodes.forEach(n => cols[VENDOR[n.store] ? 4 : (!n.linked && !n.context) ? 3 : Math.min(2, n.depth)].push(n));
    const order = { raw_tickets: 0, summaries: 1, profiles: 2, llm_logs: 3, graph: 4, vectors: 5, cache: 6, ticket_notes: 7, agent_memory: 8, vendor_files: 9, vendor_logs: 10 };
    cols.forEach(c => c.sort((a, b) => (a.context - b.context) || (order[a.store] - order[b.store]) || a.id.localeCompare(b.id)));
    const pos = {};
    const X = ci => PADX + ci * CW + (ci === 4 ? ZONE : 0);
    cols.forEach((c, ci) => c.forEach((n, i) => { pos[n.id] = { x: X(ci), y: TOP + i * (NH + GAP), col: ci, row: i }; }));
    const h = TOP + Math.max(...cols.map(c => c.length), 1) * (NH + GAP) + 6;
    const last = cols[4].length ? 4 : 3;
    return { pos, h, w: PADX * 2 + X(last) - PADX + NW, cols, X, vendor: cols[4].length > 0 };
  }

  /* ---- dust: particles shed from a sweep line moving across the copy ---- */
  function sweepDust(canvas, rect, t0) {
    if (reduce) return;
    (canvas._em = canvas._em || []).push({ rect, t0 });
    run(canvas);
  }
  // Particles age by elapsed time, and each frame is requested by rAF with a timer as backup, so a throttled
  // or hidden pane can never leave a frozen smudge of dust on the map.
  function run(canvas) {
    if (canvas._raf && now() - (canvas._last || 0) < 250) return;
    const ctx = canvas.getContext('2d'), dpr = devicePixelRatio || 1;
    canvas._parts = canvas._parts || [];
    canvas._last = now();
    const next = () => {
      let done = false;
      const go = () => { if (done) return; done = true; cancelAnimationFrame(r); clearTimeout(to); tick(); };
      const r = requestAnimationFrame(go), to = setTimeout(go, 60);
      return r || 1;
    };
    const tick = () => {
      const t = now(), dt = Math.min(4, Math.max(.25, (t - canvas._last) / 16.7));
      canvas._last = t;
      canvas._em = (canvas._em || []).filter(e => t - e.t0 < SWEEP);
      for (const e of canvas._em) {
        const k = Math.max(0, (t - e.t0) / SWEEP), x = e.rect.x + e.rect.w * k;
        for (let i = 0; i < 7; i++) {
          const dark = Math.random() < .55;
          canvas._parts.push({ x: x + (Math.random() - .5) * 6, y: e.rect.y + Math.random() * e.rect.h, vx: .15 + Math.random() * .7,
            vy: -.35 + Math.random() * .3, r: .5 + Math.random() * 1.5, life: 1, d: .004 + Math.random() * .008,
            born: t, color: dark ? '#334155' : '#94A3B8' });
        }
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas._parts = canvas._parts.filter(p => p.life > 0 && t - p.born < 4000);
      for (const p of canvas._parts) {
        p.x += p.vx * dt; p.y += p.vy * dt; p.vy -= .004 * dt; p.vx *= Math.pow(.995, dt); p.life -= p.d * dt;
        ctx.globalAlpha = Math.max(0, p.life) * .85; ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      }
      if (canvas.isConnected && (canvas._parts.length || canvas._em.length)) canvas._raf = next();
      else { canvas._raf = null; canvas._parts = []; ctx.clearRect(0, 0, canvas.width, canvas.height); }
    };
    canvas._raf = next();
  }

  /* ---- playback queue shared by both views ---- */
  function schedule(el, ids) {
    const t = now();
    let at = Math.max(t, ...(el._q || []).map(x => x.at), (el._lastAt || 0)) ;
    ids.forEach(id => { at += el._gap; el._q.push({ id, at }); });
    el._lastAt = at;
  }
  function pump(el, draw) {
    clearTimeout(el._timer);
    const t = now();
    const due = el._q.filter(x => x.at <= t);
    if (due.length) {
      el._q = el._q.filter(x => x.at > t);
      due.forEach(x => { el._shown[x.id] = el._real[x.id]; el._since[x.id] = x.at; });
    }
    draw(due);
    const live = Object.values(el._since).some(s => t - s < SWEEP);
    if (el._q.length || live) el._timer = setTimeout(() => pump(el, draw), el._q.length ? Math.max(30, Math.min(...el._q.map(x => x.at)) - t) : 120);
  }

  function erasure(el, g) {
    const L = layout(g);
    el._graph = g; el._L = L; el._gap = STEP;
    const first = !el._shown;
    el._shown = el._shown || {}; el._since = el._since || {}; el._q = el._q || []; el._real = {};
    const fresh = [];
    g.nodes.forEach(n => {
      el._real[n.id] = n.status;
      const shown = el._shown[n.id];
      if (first || shown === undefined || reduce) { if (!el._q.some(x => x.id === n.id)) el._shown[n.id] = n.status; return; }
      if (shown !== n.status && !el._q.some(x => x.id === n.id)) {
        if (FINAL[n.status]) fresh.push(n); else el._shown[n.id] = n.status;
      }
    });
    fresh.sort((a, b) => (L.pos[a.id].col - L.pos[b.id].col) || (L.pos[a.id].row - L.pos[b.id].row));
    schedule(el, fresh.map(n => n.id));
    pump(el, due => drawErasure(el, due));
  }

  function drawErasure(el, due) {
    const g = el._graph, { pos, h, w, cols, X, vendor } = el._L, t = now();
    const shown = id => el._shown[id];
    const next = el._q.length ? el._q.reduce((a, b) => a.at < b.at ? a : b).id : null;
    const edges = g.edges.filter(e => pos[e.parent] && pos[e.child]).map(e => {
      const a = pos[e.parent], b = pos[e.child];
      const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2, mx = (x1 + x2) / 2;
      const dead = [e.parent, e.child].some(id => shown(id) === 'deleted');
      return `<path class="edge ${dead ? 'dead' : ''}" d="M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}"/>`;
    }).join('');
    const heads = COLS.map((tx, i) => cols[i].length ? `<text class="colhead" x="${X(i)}" y="16">${tx}</text>` : '').join('');
    const zone = vendor ? `<rect class="zone" x="${X(4) - 12}" y="2" width="${NW + 20}" height="${h - 4}" rx="12"/>
      <line class="zline" x1="${X(4) - ZONE + 4}" y1="6" x2="${X(4) - ZONE + 4}" y2="${h - 6}"/>` : '';
    const box = (n, s, extra = '', style = '') => `<g class="node ${extra}" data-id="${esc(n.id)}" transform="translate(${pos[n.id].x},${pos[n.id].y})" style="opacity:${s.op};${style}">
        <rect class="b" width="${NW}" height="${NH}" rx="10" fill="${s.fill}" stroke="${s.stroke}" stroke-width="1.5" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''}/>
        <text class="nid" x="12" y="20" fill="${s.label.startsWith('Deleted') ? '#94A3B8' : '#0F172A'}" ${s.label.startsWith('Deleted') ? 'text-decoration="line-through"' : ''}>${esc(n.id)}</text>
        <text class="st" x="12" y="37" fill="${s.color}">${esc(s.label)}</text>
        <text class="st" x="${NW - 10}" y="20" text-anchor="end" fill="#64748B">${esc(STORE[n.store] || n.store || '')}</text></g>`;
    let nodes = '', overlays = '';
    g.nodes.forEach(n => {
      const st = shown(n.id), since = el._since[n.id], age = since ? t - since : Infinity;
      if (n.id === next) { nodes += box(n, look(n, st), 'targeted'); return; }
      if (age < SWEEP && st === 'deleted') {  // ghost underneath, the live copy on top being swept away
        nodes += box(n, look(n, 'deleted'), 'ghost-in', `animation-delay:-${Math.round(age)}ms`);
        overlays += box(n, look({ ...n, missed_in_run: n.missed_in_run }, 'active'), 'dissolve', `animation-delay:-${Math.round(age)}ms`);
        return;
      }
      nodes += box(n, look(n, st), age < SWEEP ? 'pop' : '', age < SWEEP ? `animation-delay:-${Math.round(age)}ms` : '');
    });
    const svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Erasure map">${zone}${heads}${edges}${nodes}${overlays}</svg>`;
    let wrap = el.querySelector('.mapwrap');
    if (!wrap) { el.innerHTML = `<div class="mapstat" aria-live="polite"></div><div class="mapwrap">${svg}<canvas></canvas></div>`; wrap = el.querySelector('.mapwrap'); }
    else wrap.querySelector('svg').outerHTML = svg;  // keep the canvas so running dust isn't cut off
    const canvas = wrap.querySelector('canvas'), dpr = devicePixelRatio || 1;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr; canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    }
    due.forEach(x => { if (el._shown[x.id] === 'deleted') sweepDust(canvas, { x: pos[x.id].x, y: pos[x.id].y, w: NW, h: NH }, x.at); });
    // live caption: what is being removed right now
    const mine = g.nodes.filter(n => !n.context);
    const gone = mine.filter(n => FINAL[shown(n.id)]).length;
    const stat = el.querySelector('.mapstat');
    const target = next || (due[0] && due[0].id);
    stat.innerHTML = el._q.length || due.length
      ? `<span class="ms-dot"></span><b>Removing ${esc(target || '')}</b><span>${gone} of ${mine.length} copies done</span><span class="ms-bar"><i style="width:${gone / Math.max(1, mine.length) * 100}%"></i></span>`
      : gone ? `<span class="ms-ok"></span><b>${gone} of ${mine.length} copies handled</b>` : '';
    stat.classList.toggle('on', !!stat.innerHTML);
    const tip = document.getElementById('tip');
    el.querySelectorAll('.node').forEach(nd => {
      const n = g.nodes.find(x => x.id === nd.dataset.id);
      nd.addEventListener('mousemove', e => {
        tip.innerHTML = `<b>${esc(n.id)}</b>${esc(n.store)} · ${esc(n.found_by)}<br>${n.op ? `${esc(n.op)} · ${esc(n.op_status)}${n.op_reason ? ` · ${esc(n.op_reason)}` : ''}${n.attempts > 1 ? ` after ${n.attempts} attempts` : ''}` : n.context ? 'not this person: kept' : 'waiting for approval'}${n.linked ? '' : '<br>No lineage edge or tag'}`;
        tip.style.left = (e.clientX + 14) + 'px'; tip.style.top = (e.clientY + 14) + 'px'; tip.classList.add('on');
      });
      nd.addEventListener('mouseleave', () => tip.classList.remove('on'));
    });
  }

  /* ---- rule impact: matrix fills cell by cell, row by row ---- */
  function impact(el, g) {
    el._graph = g; el._gap = CELL;
    const first = !el._shown;
    el._shown = el._shown || {}; el._since = el._since || {}; el._q = el._q || []; el._real = {};
    const fresh = [];
    const order = {}; (g.people || []).forEach((p, i) => { order[p.id] = i; });
    const stores = g.stores || [];
    (g.cells || []).forEach(c => {
      const k = c.subject + '|' + c.store;
      el._real[k] = c.status;
      if (first || el._shown[k] === undefined || reduce) { el._shown[k] = c.status; return; }
      if (el._shown[k] !== c.status && !el._q.some(x => x.id === k)) {
        if (c.status === 'redacted') fresh.push(c); else el._shown[k] = c.status;
      }
    });
    fresh.sort((a, b) => (order[a.subject] - order[b.subject]) || (stores.indexOf(a.store) - stores.indexOf(b.store)));
    el._gap = fresh.length > 40 ? Math.max(16, 6000 / fresh.length) : CELL;  // big rules play in about 6 seconds
    schedule(el, fresh.map(c => c.subject + '|' + c.store));
    pump(el, () => drawImpact(el));
  }
  function drawImpact(el) {
    const g = el._graph, t = now();
    const people = g.people || [], cells = g.cells || [], stores = g.stores || [];
    const byKey = {};
    cells.forEach(c => { byKey[c.subject + '|' + c.store] = c; });
    const next = el._q.length ? el._q.reduce((a, b) => a.at < b.at ? a : b).id : null;
    const max = Math.max(1, ...Object.values(g.by_place || {}));
    const allPlaces = Object.entries(g.by_place || {}).sort((a, b) => b[1] - a[1]);
    const morePlaces = allPlaces.length - 8;
    const places = allPlaces.slice(0, 8).map(([k, v]) =>
      `<div class="place"><span>${esc(k)}</span><b class="num">${v} ${v === 1 ? 'person' : 'people'}</b><div class="bar"><i style="width:${v / max * 100}%"></i></div></div>`).join('');
    const rows = people.map(p => `<tr class="${p.artifacts ? '' : 'gone'} ${next && next.startsWith(p.id + '|') ? 'busy' : ''}"><td class="who"><button class="link who-btn" data-person="${p.id}" title="See what is still stored about ${esc(p.name)}"><b>${esc(p.name)}</b></button><span>${esc(p.home)} · ${esc(p.tenant)}${p.artifacts ? '' : ' · already erased'}</span></td>
      ${stores.map(s => {
        const k = p.id + '|' + s, c = byKey[k]; if (!c) return '<td><span class="cell none">·</span></td>';
        const st = el._shown[k], age = el._since[k] ? t - el._since[k] : Infinity;
        const cls = `${st}${k === next ? ' targeted' : ''}${age < 900 ? ' just' : ''}`;
        return `<td><span class="cell ${cls}" style="${age < 900 ? `animation-delay:-${Math.round(age)}ms` : ''}" title="${esc(c.artifact_id)}">${st === 'redacted' ? '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.5l2.5 2.5L12 5.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>' : c.hits}</span></td>`;
      }).join('')}</tr>`).join('');
    const vdone = cells.filter(c => el._shown[c.subject + '|' + c.store] === 'redacted').length;
    const total = g.progress ? g.progress.total : cells.length;
    const done = g.progress && cells.length ? Math.min(g.progress.done, Math.round(vdone / cells.length * total)) : vdone;
    const n = x => Number(x).toLocaleString('en-US');
    const more = g.more_people ? `<tr class="more"><td class="who" colspan="${stores.length + 1}"><span>…and ${n(g.more_people)} more ${g.more_people === 1 ? 'person' : 'people'}, handled the same way</span></td></tr>` : '';
    const stat = el._q.length ? `<div class="mapstat on"><span class="ms-dot"></span><b>Removing values</b><span>${n(done)} of ${n(total)} records done</span><span class="ms-bar"><i style="width:${done / Math.max(1, total) * 100}%"></i></span></div>` : '';
    el.innerHTML = `${stat}<div class="grid2" style="grid-template-columns:240px 1fr"><div><p class="faint" style="margin:0 0 10px;font-size:12.5px">Where the people live</p><div class="places">${places || '<span class="faint">No one matched</span>'}${morePlaces > 0 ? `<p class="faint" style="font-size:12.5px;margin:6px 0 0">+${morePlaces} more places</p>` : ''}</div></div>
      <div style="overflow-x:auto" data-lenis-prevent-horizontal><table class="matrix"><thead><tr><th>Person</th>${stores.map(s => `<th>${esc(STORE[s] || s)}</th>`).join('')}</tr></thead><tbody>${rows}${more}</tbody></table></div></div>`;
  }

  window.DustMap = { erasure, impact, busy: el => !!(el && el._q && el._q.length) };
})();
