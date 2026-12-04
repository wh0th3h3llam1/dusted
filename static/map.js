/* Erasure map: every copy Dusted found, arranged by lineage depth, with what happened to it.
   Copies that get deleted turn to dust (canvas particles) and leave a ghost outline. Driven only by backend state. */
(function () {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NW = 150, NH = 46, CW = 174, GAP = 10, TOP = 34, PADX = 4, ZONE = 22;
  const COLS = ['Source records', 'Derived memory', 'Search & cache', 'No lineage', 'Model provider'];
  const VENDOR = { vendor_files: 1, vendor_logs: 1 };
  const short = r => /tagged source/.test(r) ? 'source' : /mixed/.test(r) ? 'mixed: rebuild' : /lineage/.test(r) ? 'lineage'
    : /alias/.test(r) ? 'alias scan' : /fingerprint/.test(r) ? 'fingerprint scan' : /semantic|paraphrase/.test(r) ? 'semantic scan'
    : /residue/.test(r) ? 'missed' : /context/.test(r) ? 'other customer' : 'found';
  const prev = new WeakMap();
  const STORE = { raw_tickets: 'ticket', summaries: 'summary', vectors: 'vector', profiles: 'profile', cache: 'cache', llm_logs: 'prompt log',
    graph: 'graph', ticket_notes: 'note', agent_memory: 'memory', vendor_files: 'hosted file', vendor_logs: 'provider log', kb: 'help' };
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function look(n) {
    if (n.context) return { fill: '#F8F9FB', stroke: '#CBD5E1', dash: '4 4', label: 'Kept · other customer', color: '#64748B', op: 1 };
    if (n.status === 'vendor_hold') return { fill: '#FEF3E2', stroke: '#B45309', dash: '', label: 'Held · provider attests', color: '#B45309', op: 1 };
    if (n.status === 'deleted') return { fill: 'transparent', stroke: '#94A3B8', dash: '3 4', label: VENDOR[n.store] ? 'Deleted · API 404' : 'Deleted', color: '#94A3B8', op: .7 };
    if (n.status === 'rebuilt') return { fill: '#E7F5EC', stroke: '#15803D', dash: '', label: 'Rebuilt without them', color: '#15803D', op: 1 };
    if (n.missed_in_run) return { fill: '#FDECEC', stroke: '#DC2626', dash: '', label: `Missed in run ${n.missed_in_run}`, color: '#DC2626', op: 1 };
    return { fill: '#FFFFFF', stroke: '#2563EB', dash: '', label: `Found · ${short(n.found_by)}`, color: '#1D4ED8', op: 1 };
  }

  function layout(g) {
    const cols = [[], [], [], [], []];
    g.nodes.forEach(n => {
      const c = VENDOR[n.store] ? 4 : (!n.linked && !n.context) ? 3 : Math.min(2, n.depth);
      cols[c].push(n);
    });
    const order = { raw_tickets: 0, summaries: 1, profiles: 2, llm_logs: 3, graph: 4, vectors: 5, cache: 6, ticket_notes: 7, agent_memory: 8, vendor_files: 9, vendor_logs: 10 };
    cols.forEach(c => c.sort((a, b) => (a.context - b.context) || (order[a.store] - order[b.store]) || a.id.localeCompare(b.id)));
    const pos = {};
    const X = ci => PADX + ci * CW + (ci === 4 ? ZONE : 0);
    cols.forEach((c, ci) => c.forEach((n, i) => { pos[n.id] = { x: X(ci), y: TOP + i * (NH + GAP) }; }));
    const h = TOP + Math.max(...cols.map(c => c.length), 1) * (NH + GAP) + 6;
    const last = cols[4].length ? 4 : 3;
    return { pos, h, w: PADX * 2 + X(last) - PADX + NW, cols, X, vendor: cols[4].length > 0 };
  }

  function dust(canvas, rect, color) {
    if (reduce) return;
    const ctx = canvas.getContext('2d');
    const dpr = devicePixelRatio || 1;
    const parts = [];
    for (let i = 0; i < 170; i++) {
      parts.push({ x: rect.x + Math.random() * rect.w, y: rect.y + Math.random() * rect.h,
        vx: .3 + Math.random() * 1.6, vy: -.7 + Math.random() * .9, r: .6 + Math.random() * 1.6, life: 1, d: .008 + Math.random() * .018 });
    }
    canvas._parts = (canvas._parts || []).concat(parts.map(p => ({ ...p, color })));
    if (canvas._raf) return;
    const tick = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas._parts = canvas._parts.filter(p => p.life > 0);
      for (const p of canvas._parts) {
        p.x += p.vx; p.y += p.vy; p.vy -= .01; p.life -= p.d;
        ctx.globalAlpha = Math.max(0, p.life) * .8; ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      }
      canvas._raf = canvas._parts.length ? requestAnimationFrame(tick) : null;
      if (!canvas._raf) ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    canvas._raf = requestAnimationFrame(tick);
  }

  function erasure(el, g) {
    const { pos, h, w, cols, X, vendor } = layout(g);
    const old = prev.get(el) || {};
    const edges = g.edges.filter(e => pos[e.parent] && pos[e.child]).map(e => {
      const a = pos[e.parent], b = pos[e.child];
      const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2, mx = (x1 + x2) / 2;
      const dead = [e.parent, e.child].some(id => (g.nodes.find(n => n.id === id) || {}).status === 'deleted');
      return `<path class="edge ${dead ? 'dead' : ''}" d="M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}"/>`;
    }).join('');
    const heads = COLS.map((t, i) => cols[i].length ? `<text class="colhead" x="${X(i)}" y="16">${t}</text>` : '').join('');
    const zone = vendor ? `<rect class="zone" x="${X(4) - 12}" y="2" width="${NW + 20}" height="${h - 4}" rx="12"/>
      <line class="zline" x1="${X(4) - ZONE + 4}" y1="6" x2="${X(4) - ZONE + 4}" y2="${h - 6}"/>` : '';
    const nodes = g.nodes.map(n => {
      const p = pos[n.id], s = look(n);
      return `<g class="node" data-id="${esc(n.id)}" transform="translate(${p.x},${p.y})" style="opacity:${s.op}">
        <rect class="b" width="${NW}" height="${NH}" rx="10" fill="${s.fill}" stroke="${s.stroke}" stroke-width="1.5" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''}/>
        <text class="nid" x="12" y="20" fill="${n.status === 'deleted' ? '#94A3B8' : '#0F172A'}" ${n.status === 'deleted' ? 'text-decoration="line-through"' : ''}>${esc(n.id)}</text>
        <text class="st" x="12" y="37" fill="${s.color}">${esc(s.label)}</text>
        <text class="st" x="${NW - 10}" y="20" text-anchor="end" fill="#64748B">${esc(STORE[n.store] || n.store || '')}</text></g>`;
    }).join('');
    const svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Erasure map">${zone}${heads}${edges}${nodes}</svg>`;
    let wrap = el.querySelector('.mapwrap');
    if (!wrap) { el.innerHTML = `<div class="mapwrap">${svg}<canvas></canvas></div>`; wrap = el.querySelector('.mapwrap'); }
    else wrap.querySelector('svg').outerHTML = svg;  // keep the canvas so running dust isn't cut off
    const canvas = wrap.querySelector('canvas'), dpr = devicePixelRatio || 1;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr; canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    }
    const now = {};
    g.nodes.forEach(n => {
      now[n.id] = n.status;
      if (n.status === 'deleted' && old[n.id] && old[n.id] !== 'deleted') {
        const p = pos[n.id];
        dust(canvas, { x: p.x, y: p.y, w: NW, h: NH }, '#475569');
      }
    });
    prev.set(el, now);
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

  function impact(el, g) {
    const people = g.people || [], cells = g.cells || [], stores = g.stores || [];
    const byKey = {};
    cells.forEach(c => { byKey[c.subject + '|' + c.store] = c; });
    const max = Math.max(1, ...Object.values(g.by_place || {}));
    const places = Object.entries(g.by_place || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) =>
      `<div class="place"><span>${esc(k)}</span><b class="num">${v} ${v === 1 ? 'person' : 'people'}</b><div class="bar"><i style="width:${v / max * 100}%"></i></div></div>`).join('');
    const rows = people.map(p => `<tr class="${p.artifacts ? '' : 'gone'}"><td class="who"><b>${esc(p.name)}</b><span>${esc(p.home)} · ${esc(p.tenant)}${p.artifacts ? '' : ' · already erased'}</span></td>
      ${stores.map(s => { const c = byKey[p.id + '|' + s]; return `<td>${c ? `<span class="cell ${c.status}" title="${esc(c.artifact_id)}">${c.status === 'redacted' ? '✓' : c.hits}</span>` : '<span class="cell none">·</span>'}</td>`; }).join('')}</tr>`).join('');
    el.innerHTML = `<div class="grid2" style="grid-template-columns:240px 1fr"><div><p class="faint" style="margin:0 0 10px;font-size:12.5px">Where the people live</p><div class="places">${places || '<span class="faint">No one matched</span>'}</div></div>
      <div style="overflow-x:auto"><table class="matrix"><thead><tr><th>Person</th>${stores.map(s => `<th>${esc(s.replace('_', ' '))}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }

  window.DustMap = { erasure, impact };
})();
