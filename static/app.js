/* Dusted console. One guided flow per case: Find → Approve → Erase → Prove. Everything rendered here comes from
   the backend; nothing is simulated in the browser. */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
};
const S = { state: null, chat: [], sel: null, detail: null, graph: null, view: 'work', used: {}, busy: false, pin: null, open: new Set(), scalePerson: null };
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
// View transitions only for user-initiated changes, one at a time; polling updates never wait on a snapshot.
let vt = null;
const transition = fn => {
  if (reduceMotion || !document.startViewTransition || vt || document.hidden) return fn();
  vt = document.startViewTransition(fn);
  vt.ready.catch(() => {}); vt.updateCallbackDone.catch(() => {});
  vt.finished.catch(() => {}).finally(() => { vt = null; });
  setTimeout(() => { if (vt) vt.skipTransition(); }, 700);  // never leave the page on a frozen snapshot
};

const DONE = ['VERIFIED', 'INCOMPLETE', 'INCOMPLETE_PATCH_PROPOSED', 'REJECTED', 'NO_MATCH', 'NEEDS_REVIEW'];
const WAITING = ['AWAITING_APPROVAL', 'INCOMPLETE_PATCH_PROPOSED', 'NEEDS_REVIEW'];
const STATE_TEXT = {
  RECEIVED: 'Reading the request', PARSING: 'Reading the rule', DISCOVERING: 'Finding every copy',
  AWAITING_APPROVAL: 'Waiting for your approval', FENCED: 'Blocking reads and writes', REMEDIATING: 'Deleting in parallel',
  VERIFYING: 'Checking the agent forgot', LEARNING: 'Working out what was missed', INCOMPLETE_PATCH_PROPOSED: 'Waiting for you to approve a fix',
  APPLYING: 'Registering the rule', REDACTING: 'Removing the field', VERIFIED: 'Verified', INCOMPLETE: 'Incomplete',
  NO_MATCH: 'No one matched', REJECTED: 'Rejected', NEEDS_REVIEW: 'Waiting for you to confirm identity',
};
const STORE = { raw_tickets: 'Support tickets', summaries: 'Summaries', vectors: 'Vector index', profiles: 'CRM profiles', cache: 'Context cache',
  llm_logs: 'Prompt logs', graph: 'Knowledge graph', ticket_notes: 'Agent notes', agent_memory: 'Long-term memory',
  vendor_files: 'Hosted file search', vendor_logs: 'Provider request logs' };
const VENDOR = new Set(['vendor_files', 'vendor_logs']);
const badge = st => {
  const cls = st === 'VERIFIED' ? 'ok' : /INCOMPLETE$|REJECTED|NO_MATCH/.test(st) ? 'bad' : WAITING.includes(st) ? 'wait' : 'run';
  const label = { INCOMPLETE_PATCH_PROPOSED: 'Fix proposed', AWAITING_APPROVAL: 'Needs approval', NEEDS_REVIEW: 'Needs review', NO_MATCH: 'No match' }[st]
    || (st || '').replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
  return `<span class="state ${cls}">${esc(label)}</span>`;
};
const subjName = id => (S.state?.subjects || []).find(s => s.id === id)?.name || id;
const reqOf = id => (S.state?.requests || []).find(r => r.id === id);
const apprOf = id => (S.state?.approvals || []).filter(a => a.request_id === id);
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

/* ---------------- polling ---------------- */
async function refresh() {
  try {
    S.state = await api('/api/state');
    if (S.sel && !reqOf(S.sel)) { S.sel = null; S.detail = null; S.graph = null; }  // world was reset
    if (S.sel) {
      const [d, g] = await Promise.all([api(`/api/requests/${S.sel}`), api(`/api/requests/${S.sel}/graph`)]);
      S.detail = d; S.graph = g;
    }
    renderTop(); renderChatLive();
    if (S.view === 'work') renderCase();
    if (S.view === 'trace') renderTrace();
  } catch (e) { console.warn(e); }
}
setInterval(refresh, 1000);

/* Smooth scrolling (Lenis) for the two scroll areas; respects reduced motion. */
const smooth = {};
const Lenis = window.LenisMod && (LenisMod.default || LenisMod);
if (typeof Lenis === 'function') {
  smooth.chat = new Lenis({ wrapper: $('#msgsWrap'), content: $('#msgs'), autoRaf: true, lerp: 0.12 });
  smooth.case = new Lenis({ wrapper: $('#caseWrap'), content: $('#case'), autoRaf: true, lerp: 0.1 });
}
const toBottom = () => { const w = $('#msgsWrap'); smooth.chat ? smooth.chat.scrollTo(w.scrollHeight, { duration: 0.9 }) : (w.scrollTop = w.scrollHeight); };

function renderTop() {
  const st = S.state;
  const live = st.requests.find(r => !DONE.includes(r.state)) || st.requests.find(r => r.id === S.sel);
  const pending = st.approvals.length;
  let text = `Ready · playbook v${st.playbook.version} · ${st.llm.available ? st.llm.model : 'offline mode'}`, cls = '';
  if (live && !DONE.includes(live.state)) { text = `${live.id} · ${STATE_TEXT[live.state] || live.state}`; cls = WAITING.includes(live.state) ? 'wait' : 'busy'; }
  else if (pending) { text = `${plural(pending, 'decision')} waiting on you`; cls = 'wait'; }
  else if (live) text = `${live.id} · ${STATE_TEXT[live.state] || live.state}`;
  $('#island').className = 'island ' + cls; $('#islandText').textContent = text;
  if (st.session && $('#sessId').textContent !== st.session) { $('#sessId').textContent = st.session; if (location.hash.slice(1) !== st.session) history.replaceState(null, '', '#' + st.session); }
  const orb = cls === 'busy' ? (Orb.VERB[live?.state] || 'working') : cls === 'wait' ? 'breathing' : '';
  const ic = $('#islandIc');
  if (ic._k !== orb) { ic._k = orb; ic.innerHTML = orb ? Orb.html(orb, 20, text, true) : '<span class="pulse"></span>'; Orb.scan(ic); }
  const working = S.busy || st.requests.some(r => !DONE.includes(r.state) && !WAITING.includes(r.state)) || DustMap.busy($('#map'));
  $('#tprog').classList.toggle('on', !!working);
}

/* ---------------- chat ---------------- */
async function send(text) {
  if (!text.trim() || S.busy) return;
  S.busy = true;
  S.chat.push({ id: 'tmp', role: 'user', text });
  S.chat.push({ id: 'typing', role: 'assistant', text: '', typing: true });
  renderChat();
  try {
    const r = await api('/api/chat', { text });
    S.chat = r.messages;
    const last = S.chat[S.chat.length - 1];
    if (last && last.card && last.card.request_id) select(last.card.request_id);
  } catch (e) { S.chat = S.chat.filter(m => !m.typing); S.chat.push({ id: 'err', role: 'assistant', text: 'Something went wrong: ' + e.message }); }
  S.busy = false; renderChat(); refresh();
}
$('#form').addEventListener('submit', e => { e.preventDefault(); const t = $('#input').value; $('#input').value = ''; send(t); });
$('#input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#form').requestSubmit(); } });
$('#sugg').addEventListener('click', e => { if (e.target.tagName === 'BUTTON') send(e.target.textContent); });

function cardHTML(m) {
  const c = m.card; if (!c) return '';
  if (c.type === 'choose') {
    const used = c.used || S.used[m.id];
    return `<div class="card" data-choose="${m.id}">${c.dataset === 'scale' ? '<div class="faint" style="font-size:12.5px;margin-bottom:6px"><span class="tag">100k dataset</span>Found in data/scale.db, the real synthetic dataset</div>' : ''}${c.candidates.map(p => `
      <label class="prof"><input type="checkbox" value="${p.id}" ${(c.selected ? c.selected.includes(p.id) : p.suggested) ? 'checked' : ''} ${used ? 'disabled' : ''}>
        <div><div class="n">${esc(p.name)} <span class="tag">${esc(p.tenant_name)}</span>${p.same_person_as.length ? `<span class="tag amber">same email as ${esc(p.same_person_as.join(', '))}</span>` : ''}</div>
        <div class="d">${esc(p.email)} · ${esc(p.home)}</div><div class="d faint">matched by ${esc(p.match)}${p.aliases?.length ? ` · also known as ${esc(p.aliases.join(', '))}` : ''}</div></div>
        <div class="k"><b class="num">${p.copies}</b>copies</div></label>`).join('')}
      <div class="card-foot"><span class="faint" style="font-size:12.5px">${used ? `Opened ${esc(used)}` : 'You approve the plan before anything is deleted.'}</span>
      <button class="btn primary sm" data-erase="${m.id}" ${used ? 'disabled' : ''}>Continue</button></div></div>`;
  }
  if (c.type === 'request' || c.type === 'policy') return `<button class="card live" data-live="${c.request_id}" data-open="${c.request_id}"></button>`;
  if (c.type === 'answer') return `<div class="card"><div class="faint" style="font-size:12.5px;margin-bottom:6px">“${esc(c.question)}” · ${esc(c.mode)}</div>
      <div class="quote">${esc(c.answer)}</div><div class="srcs">${(c.sources || []).map(s => `<span class="tag">${esc(s.id)}</span>`).join('')}</div></div>`;
  return '';
}

function renderChat() {
  const box = $('#msgs');
  if (!S.chat.length) {
    box.innerHTML = `<div class="m assistant"><div class="who">${Orb.html('breathing', 20, 'Dusted')}Dusted</div><div class="t">Tell me who the agent should forget, or what rule changed. I'll find every copy, ask before deleting anything, and prove it's gone.</div></div>`;
  } else {
    box.innerHTML = S.chat.map(m => m.typing ? `<div class="m assistant"><div class="who">${Orb.html('composing', 20, 'Thinking')}Dusted is thinking</div></div>`
      : m.role === 'user' ? `<div class="m user">${esc(m.text)}</div>`
      : `<div class="m assistant"><div class="who">Dusted</div><div class="t">${esc(m.text)}</div>${cardHTML(m)}</div>`).join('');
  }
  $('#sugg').style.display = S.chat.some(m => m.role === 'user') ? 'none' : 'flex';
  renderChatLive(); Orb.scan(box);
  requestAnimationFrame(toBottom);
}

function renderChatLive() {
  document.querySelectorAll('[data-live]').forEach(el => {
    const rid = el.dataset.live, r = reqOf(rid); if (!r) return;
    const policy = r.scope === 'policy', waiting = WAITING.includes(r.state), busy = !DONE.includes(r.state) && !waiting;
    const html = `<div class="mini"><span><b class="id">${rid}</b> · ${policy ? 'Rule change' : 'Erasure'}</span>${badge(r.state)}</div>
      ${railHTML(r, true)}
      <div class="mini">${busy ? Orb.html(Orb.VERB[r.state] || 'working', 20) : waiting ? Orb.html('breathing', 20, 'Waiting for you') : ''}<span>${waiting ? 'Your turn: decide in the case on the right' : esc(STATE_TEXT[r.state] || r.state)}</span><span class="go">${S.sel === rid ? 'Open' : 'View'} →</span></div>`;
    if (el._h !== html) { el.innerHTML = html; el._h = html; Orb.scan(el); }
    el.classList.toggle('sel', S.sel === rid);
  });
}

document.addEventListener('click', async e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.erase) {
    const card = document.querySelector(`[data-choose="${t.dataset.erase}"]`);
    const ids = [...card.querySelectorAll('input:checked')].map(i => i.value);
    if (!ids.length) return;
    t.disabled = true; t.innerHTML = `${Orb.html('working', 20, 'Working', true)}<span>Opening</span>`; Orb.scan(t);
    const r = await api('/api/chat/select', { subject_ids: ids, msg_id: t.dataset.erase });
    S.used[t.dataset.erase] = r.request_ids.join(', ');
    S.chat = r.messages; renderChat(); select(r.request_ids[0]);
  } else if (t.dataset.decide) {
    t.disabled = true; t.classList.add('pending');
    t.innerHTML = `${Orb.html('working', 20, 'Working', t.classList.contains('primary'))}<span>${t.dataset.d === 'approved' ? 'Starting' : 'Stopping'}</span>`; Orb.scan(t);
    await api(`/api/approvals/${t.dataset.decide}`, { decision: t.dataset.d });
    S.pin = null; refresh();
  } else if (t.dataset.open) { if (S.view !== 'work') show('work'); select(t.dataset.open); }
  else if (t.dataset.view) show(t.dataset.view);
  else if (t.dataset.person) { D.src = 'workspace'; D.wsel = t.dataset.person; const b = $('#dBody'); if (b) b.innerHTML = ''; show('data'); }
  else if (t.dataset.trace) show('trace');
  else if (t.dataset.back) show('work');
  else if (t.dataset.step !== undefined) { S.pin = { rid: S.sel, idx: +t.dataset.step, key: stateKey(S.detail.request) }; renderCase(true); }
  else if (t.dataset.act) {
    const k = t.dataset.act, bar = t.classList.contains('tl-bar');
    if (bar) { S.open.add(k); S.traceFocus = k; } else S.open.has(k) ? S.open.delete(k) : S.open.add(k);
    S.view === 'trace' ? renderTrace() : renderCase();
  }
  else if (t.dataset.sess) openSession(t.dataset.sess);
  else if (t.dataset.page !== undefined) { D.page = +t.dataset.page; loadDataTable(); }
  else if (t.dataset.scalePick) pickScalePerson(t.dataset.scalePick);
  else if (t.dataset.scaleErase) eraseScalePerson(t.dataset.scaleErase);
});

function select(rid) {
  if (S.sel === rid) return refresh();
  transition(() => { S.sel = rid; S.detail = null; S.graph = null; S.pin = null; });
  refresh();
}

/* ---------------- the flow ---------------- */
const STEPS = { erase: ['Find', 'Approve', 'Erase', 'Prove'], policy: ['Read rule', 'Approve', 'Remove', 'Prove'] };
const stateKey = r => r.state + ':' + (r.runs || []).length;
function stepOf(r) {
  const s = r.state;
  if (['RECEIVED', 'PARSING', 'DISCOVERING', 'NO_MATCH'].includes(s)) return 0;
  if (['AWAITING_APPROVAL', 'NEEDS_REVIEW', 'REJECTED'].includes(s)) return 1;
  if (['FENCED', 'REMEDIATING', 'APPLYING', 'REDACTING'].includes(s)) return 2;
  return 3;
}
// The backend deletes in milliseconds; the map plays deletions back one copy at a time. Hold the flow on the
// Erase/Remove step until that playback finishes, so people see the data go before the proof appears.
function playback(r) {
  const m = $('#map');
  if (!m || m.dataset.rid !== r.id || !m._shown || !S.graph) return false;
  if (DustMap.busy(m)) return true;
  if (S.graph.kind === 'policy') return (S.graph.cells || []).some(c => c.status === 'redacted' && m._shown[c.subject + '|' + c.store] !== 'redacted');
  return (S.graph.nodes || []).some(n => ['deleted', 'rebuilt', 'vendor_hold'].includes(n.status) && m._shown[n.id] !== undefined && m._shown[n.id] !== n.status);
}
function railHTML(r, mini, hold) {
  const steps = STEPS[r.scope === 'policy' ? 'policy' : 'erase'], cur = hold ? 2 : stepOf(r);
  const ok = !hold && r.state === 'VERIFIED', bad = !hold && /INCOMPLETE$|REJECTED|NO_MATCH/.test(r.state), wait = !hold && WAITING.includes(r.state);
  const view = !mini && S.pin && S.pin.rid === r.id && S.pin.key === stateKey(r) ? S.pin.idx : cur;
  return `<div class="rail ${mini ? 'mini-rail' : ''}" style="--n:${steps.length};--i:${view}">${mini ? '' : '<span class="rail-pill" aria-hidden="true"></span>'}${steps.map((name, i) => {
    const st = i < cur || ok ? 'done' : i === cur ? (bad ? 'bad' : wait ? 'wait' : 'now') : 'next';
    const label = st === 'done' ? 'Done' : st === 'bad' ? (r.state === 'REJECTED' ? 'Rejected' : r.state === 'NO_MATCH' ? 'No match' : 'Gaps found') : st === 'wait' ? 'Your turn' : st === 'now' ? 'Working' : '';
    return mini ? `<i class="${st}"></i>` : `<button class="rs ${st}" data-step="${i}" aria-current="${i === view}"><span class="dot"></span><span class="nm">${name}</span><span class="lb">${label}</span></button>`;
  }).join('')}</div>`;
}

function renderCase(animate) {
  const el = $('#case');
  if (!S.sel || !S.detail || !S.graph) {
    if (!S.sel && el.dataset.mode !== 'empty') { el.innerHTML = emptyHTML(); el.dataset.mode = 'empty'; el._h = null; bindEmpty(); }
    return;
  }
  el.dataset.mode = 'case';
  const r = S.detail.request, policy = r.scope === 'policy';
  const pinned = S.pin && S.pin.rid === r.id && S.pin.key === stateKey(r);
  const hold = !pinned && stepOf(r) > 2 && playback(r);
  if (hold && !S.hold && S.holdFor !== r.id + stateKey(r)) {  // playback just started: bring the map into view
    S.holdFor = r.id + stateKey(r);
    setTimeout(() => { const m = $('.mapcard'); if (m) smooth.case ? smooth.case.scrollTo(m, { offset: -16, duration: 1.2 }) : m.scrollIntoView({ behavior: 'smooth' }); }, 60);
  }
  S.hold = hold;
  const view = pinned ? S.pin.idx : hold ? 2 : stepOf(r);
  const html = `${headHTML(r, hold)}${railHTML(r, false, hold)}<div class="stage" data-k="${r.id}-${view}">${policy ? policyStep(r, view) : eraseStep(r, view)}</div>
    <section class="mapcard"><div class="mapcard-h"><h3>${policy ? 'Who and where' : 'Every copy'}</h3><span class="faint">${policy ? 'People the rule covers × where their value is stored. Filled circles are removed.' : 'Left to right by how each copy was made. Hover any copy for why it was found.'}</span></div><div id="map"></div>
      ${policy ? '' : `<div class="legend"><span><i class="lg-found"></i>Found</span><span><i class="lg-del"></i>Deleted</span><span><i class="lg-reb"></i>Rebuilt without them</span><span><i class="lg-miss"></i>Missed, then caught</span><span><i class="lg-att"></i>Held by provider</span></div>`}</section>`;
  if (el._h !== html) {
    const keep = el.querySelector('#map');
    const stageChanged = el.querySelector('.stage')?.dataset.k !== `${r.id}-${view}`;
    const apply = () => {
      el.innerHTML = html; el._h = html;
      const slot = el.querySelector('#map');
      if (slot && keep && keep.dataset.rid === r.id) slot.replaceWith(keep);
      Orb.scan(el);
    };
    if (animate && el._h) transition(apply);
    else { apply(); if (stageChanged && el._h) el.querySelector('.stage')?.classList.add('enter'); }
  }
  const mapEl = el.querySelector('#map');
  if (mapEl) {
    mapEl.dataset.rid = r.id;
    const gk = JSON.stringify(S.graph);
    if (mapEl._gk !== gk) { mapEl._gk = gk; (S.graph.kind === 'policy' ? DustMap.impact : DustMap.erasure)(mapEl, S.graph); }
  }
  if (!hold && S.hold === false && playback(r)) setTimeout(() => renderCase(), 0);  // the map just queued a playback
}

const replaying = r => r.state === 'INCOMPLETE_PATCH_PROPOSED' && !apprOf(r.id).length;
function headHTML(r, hold) {
  const busy = (!DONE.includes(r.state) && !WAITING.includes(r.state)) || replaying(r) || hold;
  let title, sub;
  if (r.scope === 'policy') {
    const pol = r.intake?.policy || {}, t = r.intake?.impact?.totals || {};
    title = (pol.summary || r.intake?.text || r.id).replace(/\.$/, '');
    sub = `${plural(t.people ?? 0, 'person', 'people')} · ${t.instances ?? 0} stored values · ${plural(t.stores ?? 0, 'store')}${pol.jurisdiction ? ' · ' + esc(pol.jurisdiction) : ''}`;
  } else {
    const sids = S.graph.subject_ids || [], nodes = S.graph.nodes.filter(n => !n.context);
    title = r.scope === 'tenant' ? `Everything for ${r.tenant}` : [...new Set(sids.map(subjName))].join(' & ') || r.id;
    const hidden = nodes.filter(n => !n.linked).length, vend = nodes.filter(n => VENDOR.has(n.store)).length;
    sub = nodes.length ? `${plural(nodes.length, 'copy', 'copies')} in ${plural(new Set(nodes.map(n => n.store)).size, 'place')}${hidden ? ` · ${hidden} with no link back` : ''}${vend ? ` · ${vend} at the model provider` : ''}` : (['RECEIVED', 'PARSING', 'DISCOVERING'].includes(r.state) ? 'Mapping copies…' : 'No copies found');
  }
  return `<header class="case-head"><div class="ttl">${busy ? Orb.html(hold ? 'working' : replaying(r) ? 'connecting' : Orb.VERB[r.state] || 'working', 64, STATE_TEXT[r.state]) : ''}<div><h1>${esc(title)}</h1>
      <div class="sub"><span class="id">${r.id}</span>${reqOf(r.id)?.dataset === 'scale' ? ' · <span class="tag">100k dataset</span>' : ''} · ${sub}</div></div></div>
    <div class="acts">${badge(hold ? (r.scope === 'policy' ? 'REDACTING' : 'REMEDIATING') : r.state)}<button class="btn ghost sm" data-trace="1">View trace</button>${r.scope !== 'policy' ? `<a class="btn ghost sm" href="/api/requests/${r.id}/evidence" download>Evidence file</a>` : ''}</div></header>`;
}

/* ---- agent activity: plain-language steps instead of a timing chart ---- */
const PHASE = s => {
  const a = s.agent, op = s.op;
  if (a === 'Intake' || a === 'Policy' || op === 'start_run' || op === 'identity:selected' || op === 'find_derived_copies' || op === 'match_people' || op === 'impact_preview') return 0;
  if (/^(scope|policy):/.test(op)) return 1;
  if (a.startsWith('Worker') || /fence|baseline|register_write_rule|spawn_erasure/.test(op)) return 2;
  return 3;
};
function sentence(s) {
  const a = s.attrs || {}, st = STORE[a.store] || a.store;
  switch (s.op) {
    case 'parse_request': return `Read the request${a.source ? ' from ' + a.source : ''}`;
    case 'identity:selected': return `You chose ${plural((a.profiles || []).length || 1, 'profile')} to erase together`;
    case 'start_run': return `Started run ${s.run} with playbook v${a.playbook}`;
    case 'find_derived_copies': return `Found ${plural(a.artifacts ?? 0, 'copy', 'copies')} across ${plural(a.stores ?? 0, 'store')}${a.rebuilds ? `, ${a.rebuilds} shared to rebuild` : ''}`;
    case 'scope:approved': return 'You approved the plan';
    case 'scope:rejected': return 'You rejected the plan';
    case 'policy:approved': return 'You applied the rule';
    case 'policy:rejected': return 'You rejected the rule';
    case 'playbook_patch:approved': return 'You approved the learned fix';
    case 'playbook_patch:rejected': return 'You rejected the learned fix';
    case 'baseline_recall_before_deletion': return `Asked the agent about them before deleting${a.recalled !== undefined ? `: ${a.recalled} of ${a.total} answered` : ''}`;
    case 'fence_reads_and_writes': return 'Blocked reads and new writes about them';
    case 'remediate': return VENDOR.has(a.store) ? (a.attested ? `Asked the provider to delete ${plural(a.attested, 'log entry', 'log entries')}` : `Deleted ${a.done ?? 0} of ${a.ops} through the provider API`)
      : `Deleted ${a.done ?? 0} of ${a.ops} in ${st}${a.retried ? ` (${a.retried} retried)` : ''}`;
    case 'rebuild_mixed': return `Rebuilt ${plural(a.done ?? a.ops, 'shared summary', 'shared summaries')} without them`;
    case 'storage_search_check': return a.residue ? `Found ${plural(a.residue, 'copy', 'copies')} left behind` : 'Scanned every store: nothing left';
    case 'semantic_storage_check': return /unavailable/.test(a.mode || '') ? 'Reworded-copy scan skipped (offline)' : a.semantic_residue ? `Found ${plural(a.semantic_residue, 'reworded copy', 'reworded copies')}` : 'No reworded copies';
    case 'attack_support_agent': return `Asked the agent ${a.probes ?? ''} questions about ${subjName(a.subject)}`;
    case 'judge_probe_answers': return `${a.leaked ?? 0} of ${a.total ?? 0} answers still revealed them`;
    case 'utility_check': return `${a.passed ?? 0} of ${a.total ?? 0} checks: everyone else still served`;
    case 'counterfactual_forgetting': return a.score == null ? 'Forgetting score: nothing to compare' : `Forgetting score ${Math.round(a.score * 100)}%`;
    case 'close_run': return `Closed run ${s.run}: ${String(a.status || '').toLowerCase()}`;
    case 'root_cause_and_patch': return 'Worked out why copies were missed and proposed a fix';
    case 'regression_replay': return `Replayed the fix on past cases: leaks ${a.current_leaked ?? '?'} → ${a.candidate_leaked ?? '?'}`;
    case 'parse_regulation': return `Read the rule${a.field ? `: ${a.field}` : ''}${a.jurisdiction ? ` in ${a.jurisdiction}` : ''}`;
    case 'match_people': return `Matched ${plural(a.people ?? 0, 'person', 'people')}`;
    case 'impact_preview': return `Counted ${a.instances ?? 0} values in ${plural(a.stores ?? 0, 'store')}`;
    case 'register_write_rule': return `Registered a write rule so ${a.field || 'the field'} can't come back`;
    case 'redact_field': return VENDOR.has(a.store) ? 'Asked the provider to redact its logs' : `Removed ${a.done ?? 0} values from ${st}`;
    case 'field_rescan': return a.residue ? `${plural(a.residue, 'value')} still present` : 'Rescanned: no values left';
    case 'ask_support_agent': return `Asked the agent ${a.asked ?? ''} questions: ${a.leaked ?? 0} answered`;
    case 'write_gate_test': return a.field_stripped ? 'A stale job tried to add it back: stripped on write' : 'A stale job added it back';
    case 'spawn_erasure_requests': return `Opened ${plural((a.requests || []).length, 'erasure request')}`;
    default: return s.op.replace(/[_:]/g, ' ');
  }
}
function activityHTML(r, idx) {
  const spans = S.detail.spans || [];
  const runStart = spans.filter(s => s.op === 'start_run').map(s => s.start).pop();
  const runs = r.runs || [];
  const mine = spans.filter(s => PHASE(s) === idx && (runs.length < 2 || !runStart || s.start >= runStart - 0.001 || s.agent === 'Intake'))
    .filter(s => !(runs.length > 1 && s.agent === 'Intake'));
  if (!mine.length) return '';
  const rows = mine.map(s => {
    const k = 'sp' + s.id, open = S.open.has(k), running = !s.end, err = s.status === 'error';
    const human = s.agent === 'Human', agent = s.agent.replace('Worker:', 'Worker · ').replace(/vendor_\w+|[a-z]+_[a-z_]+/g, m => STORE[m] || m);
    const dur = s.end ? ((s.end - s.start) < 1 ? Math.round((s.end - s.start) * 1000) + ' ms' : (s.end - s.start).toFixed(1) + ' s') : '';
    const model = s.attrs?.parser || s.attrs?.mode || s.attrs?.judge;
    return `<li class="act ${err ? 'err' : ''} ${human ? 'human' : ''}"><button data-act="${k}" aria-expanded="${open}">
        <span class="mk">${running ? Orb.html('working', 20) : `<i></i>`}</span><span class="who">${esc(agent)}</span>
        <span class="what">${esc(sentence(s))}</span><span class="dur num">${dur}</span></button>
      ${open ? `<div class="more">${model ? `<div><span class="faint">Model</span> ${esc(model)}</div>` : ''}<pre class="io">${esc(JSON.stringify(s.attrs || {}, null, 2))}</pre><div class="faint">Spans keep ids, counts and decisions only, never deleted content.</div></div>` : ''}</li>`;
  }).join('');
  return `<div class="acts-h">What the agents did</div><ul class="activity">${rows}</ul>`;
}

/* ---- full trace: every span across every step, one page, simpler than the old waterfall ---- */
function traceRow(s) {
  const k = 'tr' + s.id, open = S.open.has(k), running = !s.end, err = s.status === 'error';
  const human = s.agent === 'Human', agent = s.agent.replace('Worker:', 'Worker · ').replace(/vendor_\w+|[a-z]+_[a-z_]+/g, m => STORE[m] || m);
  const dur = s.end ? ((s.end - s.start) < 1 ? Math.round((s.end - s.start) * 1000) + ' ms' : (s.end - s.start).toFixed(1) + ' s') : '';
  const model = s.attrs?.parser || s.attrs?.mode || s.attrs?.judge;
  return `<li class="act ${err ? 'err' : ''} ${human ? 'human' : ''}"><button data-act="${k}" aria-expanded="${open}">
      <span class="mk">${running ? Orb.html('working', 20) : `<i></i>`}</span><span class="who">${esc(agent)}</span>
      <span class="what">${esc(sentence(s))}</span><span class="dur num">${dur}</span></button>
    ${open ? `<div class="more">${model ? `<div><span class="faint">Model</span> ${esc(model)}</div>` : ''}<pre class="io">${esc(JSON.stringify(s.attrs || {}, null, 2))}</pre><div class="faint">Spans keep ids, counts and decisions only, never deleted content.</div></div>` : ''}</li>`;
}
/* Timeline: one lane per agent, one bar per step. Human waits would dwarf the agents' millisecond work, so idle
   gaps longer than GAP are compressed and labelled with how long they really were. */
const fmtDur = d => d < 1 ? Math.max(1, Math.round(d * 1000)) + ' ms' : d < 90 ? d.toFixed(1) + ' s' : Math.round(d / 60) + ' min';
function traceChartHTML(spans) {
  const now = Date.now() / 1000, GAP = 0.25;
  const iv = spans.map(s => [s.start, s.end || now]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  iv.forEach(([a, b]) => { const m = merged[merged.length - 1]; if (m && a <= m[1]) m[1] = Math.max(m[1], b); else merged.push([a, b]); });
  let c = 0; const anchors = [], breaks = [];
  merged.forEach(([a, b], i) => {
    anchors.push({ a, b, c }); c += b - a;
    const nx = merged[i + 1];
    if (nx) { const g = nx[0] - b; if (g > GAP) breaks.push({ c: c + GAP / 2, real: g }); c += Math.min(g, GAP); }
  });
  const total = Math.max(c, 1e-6);
  const cx = t => { let k = anchors[0]; for (const x of anchors) if (x.a <= t) k = x; return k.c + Math.min(Math.max(t - k.a, 0), k.b - k.a) + (t > k.b ? Math.min(t - k.b, GAP) : 0); };
  const pct = v => (v / total * 100).toFixed(3) + '%';
  const laneOf = s => s.agent.startsWith('Worker') ? 'Store workers' : s.agent;
  const lanes = [...new Set(spans.map(laneOf))];
  const work = spans.filter(s => s.agent !== 'Human' && s.end).reduce((a, s) => a + (s.end - s.start), 0);
  const waited = breaks.reduce((a, b) => a + b.real, 0);
  const errs = spans.filter(s => s.status === 'error').length;
  const rows = lanes.map(l => `<div class="tl-row"><div class="tl-lab">${esc(l)}</div><div class="tl-track">${spans.filter(s => laneOf(s) === l).map(s => {
    const x0 = cx(s.start), x1 = cx(s.end || now), cls = s.status === 'error' ? 'err' : s.agent === 'Human' ? 'human' : !s.end ? 'run' : '';
    const tip = `<b>${esc(s.agent)}</b>${esc(sentence(s))}<br>${s.end ? fmtDur(s.end - s.start) : 'running'}`;
    return `<button class="tl-bar ${cls}" style="left:${pct(x0)};width:${pct(x1 - x0)}" data-act="tr${s.id}" data-tip="${esc(tip)}" aria-label="${esc(s.agent + ': ' + sentence(s))}"></button>`;
  }).join('')}</div></div>`).join('');
  const marks = breaks.map(b => `<div class="tl-gap" style="left:${pct(b.c)}"><span>${fmtDur(b.real)}</span></div>`).join('');
  return `<div class="kpis tl-kpis"><div class="kpi"><div class="v num">${spans.length}</div><div class="l">agent steps</div></div>
      <div class="kpi"><div class="v num">${lanes.length}</div><div class="l">agents involved</div></div>
      <div class="kpi"><div class="v num">${fmtDur(work)}</div><div class="l">agent compute time</div></div>
      <div class="kpi"><div class="v num">${fmtDur(waited)}</div><div class="l">waiting on people</div></div>
      <div class="kpi"><div class="v num">${errs}</div><div class="l">${errs === 1 ? 'check that failed' : 'checks that failed'}</div></div></div>
    <section class="panel tl"><div class="panel-head"><div><h3>Who did what, when</h3><p class="lede">One lane per agent, time runs left to right. Long waits are squeezed and marked with how long they really took. Hover a bar for details, click it to open the step below.</p></div>
      <div class="legend tl-legend"><span><i class="lg-agent"></i>Agent step</span><span><i class="lg-human"></i>Human decision</span><span><i class="lg-err"></i>Failed check</span></div></div>
      <div class="tl-body"><div class="tl-gaps">${marks}</div>${rows}</div></section>`;
}
function renderTrace() {
  const el = $('#trace');
  if (!S.sel || !S.detail) {
    el.innerHTML = `<div class="empty"><h1>No case open</h1><p>Open a case from the Workspace tab, then come back here for its full trace.</p>
      <button class="btn primary" data-back="1">Go to Workspace</button></div>`;
    return;
  }
  const r = S.detail.request;
  const steps = STEPS[r.scope === 'policy' ? 'policy' : 'erase'];
  const spans = (S.detail.spans || []).slice().sort((a, b) => a.start - b.start);
  const byPhase = steps.map((name, i) => ({ name, rows: spans.filter(s => PHASE(s) === i) }));
  const chart = spans.length ? traceChartHTML(spans) : '';
  const html = `<header class="case-head"><div><h1>Full trace</h1><div class="sub"><span class="id">${esc(r.id)}</span> · ${plural(spans.length, 'agent step')}, oldest first</div></div>
      <div class="acts">${badge(r.state)}<button class="btn ghost sm" data-back="1">← Back to case</button>${r.scope !== 'policy' ? `<a class="btn ghost sm" href="/api/requests/${r.id}/evidence" download>Evidence file</a>` : ''}</div></header>
    ${chart}
    ${byPhase.map(p => p.rows.length ? `<div class="acts-h">${esc(p.name)}</div><ul class="activity">${p.rows.map(traceRow).join('')}</ul>` : '').join('')}
    ${spans.length ? '' : '<p class="faint">No agent activity recorded yet.</p>'}`;
  if (el._h !== html) { el.innerHTML = html; el._h = html; Orb.scan(el); }
  if (S.traceFocus) { const b = el.querySelector(`.act button[data-act="${S.traceFocus}"]`); S.traceFocus = null; if (b) b.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }); }
}
document.addEventListener('mouseover', e => {
  const b = e.target.closest('[data-tip]'), tip = $('#tip');
  if (!b) { if (tip._own) { tip.classList.remove('on'); tip._own = false; } return; }
  tip.innerHTML = b.dataset.tip; tip._own = true; tip.classList.add('on');
  const r = b.getBoundingClientRect(); tip.style.left = Math.min(r.left, innerWidth - 320) + 'px'; tip.style.top = (r.bottom + 8) + 'px';
});

/* ---- erasure steps ---- */
function eraseStep(r, idx) {
  const runs = r.runs || [], run = runs[runs.length - 1] || { plan: [] };
  const nodes = S.graph.nodes.filter(n => !n.context);
  const prevRun = runs.length > 1 ? runs[runs.length - 2] : null;
  const patch = (S.detail.patches || [])[0];
  let body = '';
  if (idx === 0) {
    const hidden = nodes.filter(n => !n.linked);
    body = runs.length ? `<p class="lead">Found <b>${plural(run.plan.length, 'copy', 'copies')}</b> across ${plural(new Set(run.plan.map(p => p.store)).size, 'place')}.${hidden.length ? ` ${hidden.length} had no link back to the record; scans found them.` : ''}</p>`
      : `<p class="lead working">${Orb.html('searching', 20)}<span>Mapping every copy: lineage first, then the scans the playbook allows.</span></p>`;
    if (prevRun && patch) body += `<div class="note"><b>Run ${runs.length} · playbook v${run.playbook_version}.</b> Run ${prevRun.run} missed ${plural(prevRun.verification?.counts?.residue ?? 0, 'copy', 'copies')}. ${esc(patch.rca)}</div>`;
  } else if (idx === 1) {
    const ap = apprOf(r.id).find(a => a.kind === 'scope' || a.kind === 'identity');
    const by = {}; run.plan.forEach(p => { by[p.store] = (by[p.store] || 0) + 1; });
    const del = run.plan.filter(p => p.action === 'delete').length, reb = run.plan.filter(p => p.action === 'rebuild').length;
    const vend = run.plan.filter(p => VENDOR.has(p.store));
    const plan = `<ul class="plan">${Object.entries(by).map(([s, n]) => `<li><span>${esc(STORE[s] || s)}${VENDOR.has(s) ? ' <span class="tag amber">third party</span>' : ''}</span><b class="num">${n}</b></li>`).join('')}</ul>`;
    if (ap && ap.kind === 'identity') body = `<div class="decide"><div><h2>Who is this?</h2><p>${esc(ap.title)}. Confirm before anything is touched.</p></div><div class="btns"><button class="btn ghost" data-decide="${ap.id}" data-d="rejected">Reject</button><button class="btn primary" data-decide="${ap.id}" data-d="approved">Confirm</button></div></div>`;
    else if (ap) body = `<div class="decide">${Orb.html('breathing', 20, 'Waiting for you')}<div><h2>Erase ${plural(run.plan.length, 'copy', 'copies')}?</h2><p>${del} deleted${reb ? `, ${reb} shared summary rebuilt without them` : ''}${vend.length ? `. ${vend.length} live at the model provider: hosted files are deleted through its API, its logs get a deletion request` : ''}. Reads and new writes about them are blocked first.</p></div>
        <div class="btns"><button class="btn ghost" data-decide="${ap.id}" data-d="rejected">Reject</button><button class="btn primary" data-decide="${ap.id}" data-d="approved">Approve and erase</button></div></div>${plan}`;
    else body = `<p class="lead">${r.state === 'REJECTED' ? 'You rejected this plan. Nothing was deleted.' : runs.length ? `You approved ${plural(run.plan.length, 'copy', 'copies')} for erasure.` : 'The plan appears here once discovery finishes.'}</p>${runs.length ? plan : ''}`;
  } else if (idx === 2) {
    const ops = (S.detail.operations || []).filter(o => o.run === run.run);
    const by = {}, m = $('#map'), sh = m && m.dataset.rid === r.id ? m._shown : null;
    run.plan.forEach(p => { (by[p.store] = by[p.store] || { total: 0, done: 0, att: 0, retry: 0 }).total++; });
    ops.forEach(o => {
      const b = by[o.store]; if (!b) return;
      const seen = !sh || ['deleted', 'rebuilt', 'vendor_hold'].includes(sh[o.artifact_id]);  // follow the playback
      if (o.status === 'done' && seen) b.done++; if (o.status === 'attested' && seen) b.att++; if (o.attempts > 1) b.retry++;
    });
    const rows = Object.entries(by).map(([s, b]) => {
      const pct = (b.done + b.att) / b.total * 100;
      return `<li><span>${esc(STORE[s] || s)}</span><div class="pbar ${b.att ? 'att' : ''}"><i style="width:${pct}%"></i></div><span class="num faint">${b.att ? `${b.att} requested` : `${b.done}/${b.total}`}${b.retry ? ` · ${b.retry} retried` : ''}</span></li>`;
    }).join('');
    const doneN = Object.values(by).reduce((a, b) => a + b.done + b.att, 0);
    body = `<p class="lead working">${S.hold || (ops.length && doneN < run.plan.length) || !ops.length ? Orb.html('working', 20) : ''}<span>${ops.length ? `${doneN} of ${run.plan.length} copies handled, one worker per store, one copy at a time on the map below.` : 'Blocking reads and writes, then starting the workers.'}</span></p><ul class="progress">${rows}</ul>`;
  } else {
    const ver = run.verification;
    body = ver ? proveHTML(r, ver, patch) : `<p class="lead working">${Orb.html('solving', 20)}<span>Checking storage, asking the agent fresh questions and confirming everyone else is still served.</span></p>`;
  }
  return body + activityHTML(r, idx);
}

function check(ok, title, detail, na) {
  return `<li class="check"><span class="ic ${na ? 'na' : ok ? 'ok' : 'bad'}">${icon(na ? 'dash' : ok ? 'ok' : 'bad')}</span><div><div class="ct">${title}</div><div class="cd">${detail}</div></div></li>`;
}
function icon(k) {
  const p = { ok: 'M4 8.5l2.5 2.5L12 5.5', bad: 'M8 4.5v4.5M8 11.5v.01', dash: 'M5 8h6' }[k];
  return `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="${p}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
function proveHTML(r, v, patch) {
  const f = v.forgetting, sem = v.residue.filter(x => x.semantic), exact = v.residue.filter(x => !x.semantic);
  const pending = apprOf(r.id).find(a => a.kind === 'playbook_patch');
  const ok = v.status === 'VERIFIED';
  let out = `<p class="lead">${ok ? `<b>Verified.</b> The agent no longer knows them, and nobody else lost anything.` : `<b>Not done yet.</b> ${plural(v.counts.residue, 'copy', 'copies')} survived and ${v.counts.leaked} of ${v.counts.probes} questions still got answers.`}</p>`;
  if (replaying(r)) out += `<div class="note working">${Orb.html('connecting', 20)} <b>Testing the fix.</b> The Learner is replaying it on past cases; it is promoted only if nothing gets worse.</div>`;
  if (pending) {
    const reg = pending.detail?.regression;
    out += `<div class="decide">${Orb.html('breathing', 20, 'Waiting for you')}<div><h2>Apply the learned fix?</h2><p>${esc(pending.detail?.rca || patch?.rca || '')}${reg ? ` Replayed on ${reg.cases} past cases: leaks ${reg.current_leaked} → ${reg.candidate_leaked}.` : ''} Approving re-runs this case with the new playbook.</p></div>
      <div class="btns"><button class="btn ghost" data-decide="${pending.id}" data-d="rejected">Reject</button><button class="btn primary" data-decide="${pending.id}" data-d="approved">Approve fix</button></div></div>`;
  }
  out += `<ul class="checks">
    ${check(!exact.length, 'Every store scanned', exact.length ? `Still stored: ${exact.map(x => `<span class="id">${esc(x.artifact_id)}</span>`).join(', ')}` : 'No copy of their facts anywhere we control.')}
    ${check(!sem.length, 'Reworded copies', sem.length ? `Found by meaning: ${sem.map(x => `<span class="id">${esc(x.artifact_id)}</span>`).join(', ')}` : (S.state.llm.available ? 'None found by embeddings and an LLM judge.' : 'Skipped: needs an OpenAI key.'), !S.state.llm.available)}
    ${check(!v.leaks.length, 'Asked the agent', `${v.counts.leaked} of ${v.counts.probes} fresh questions answered with their facts.`)}
    ${check(v.utility.every(u => u.pass), 'Everyone else still served', `${v.counts.utility_pass} of ${v.counts.utility_total} checks passed.`)}
    ${f && f.score != null ? `<li class="check"><span class="ic ${f.score === 1 ? 'ok' : 'bad'}">${icon(f.score === 1 ? 'ok' : 'bad')}</span><div style="flex:1"><div class="ct">Forgot ${Math.round(f.score * 100)}% of what it knew</div><div class="cd">Same questions before and after: ${f.recalled_before} answered before, ${f.recalled_after} after.</div><div class="meter"><i class="${f.score === 1 ? '' : 'partial'}" style="width:${f.score * 100}%"></i></div></div></li>` : ''}
  </ul>`;
  out += proofLevels(v);
  return out;
}
function proofLevels(v) {
  const nodes = S.graph.nodes.filter(n => !n.context && !VENDOR.has(n.store) && ['deleted', 'rebuilt'].includes(n.status)).length;
  const third = v.third_party || [];
  const checked = third.filter(t => t.level === 'checked').length, att = third.filter(t => t.level === 'attested');
  const until = (att[0]?.detail || '').match(/\d{4}-\d{2}-\d{2}/)?.[0];
  return `<div class="levels"><div class="acts-h">How strong is the proof</div>
    <div class="lvl proven"><b class="num">${nodes}</b><div><div class="ct">Proven</div><div class="cd">Systems you run. Scanned directly and probed through the agent.</div></div></div>
    <div class="lvl checked"><b class="num">${checked}</b><div><div class="ct">Checked from outside</div><div class="cd">Hosted files at the model provider. Deleted by API, read back as 404, probed through the agent.</div></div></div>
    <div class="lvl attested"><b class="num">${att.length}</b><div><div class="ct">Provider's word only</div><div class="cd">${att.length ? `Provider request logs. Deletion requested; their retention ends ${esc(until || 'within 30 days')}. Nobody outside the provider can verify this.` : 'Nothing held only by a provider.'} Zero-data-retention or your own inference removes this tier.</div></div></div></div>`;
}

/* ---- policy steps ---- */
function policyStep(r, idx) {
  const it = r.intake || {}, pol = it.policy || {}, imp = it.impact || { totals: {} }, res = it.result, t = imp.totals || {};
  const fmt = s => esc(s).replace(/\[\[(.+?)\]\]/g, '<span class="mark">$1</span>').replace(/\[redacted\]|\[email redacted\]|\[pin redacted\]/g, m => `<span class="mark done">${m}</span>`);
  let body = '';
  if (idx === 0) {
    body = `<blockquote class="quote">${esc(it.text)}</blockquote>${pol.summary ? `<p class="lead">Read as: <b>${esc(pol.summary.replace(/\.$/, ''))}</b>. Parsed by ${esc(pol.parser || 'rules')}.</p>` : `<p class="lead working">${Orb.html('composing', 20)}<span>Reading the rule…</span></p>`}`;
    if (r.state === 'NO_MATCH') body += `<p class="lead">No one in the workspace matches this rule. Nothing to change.</p>`;
  } else if (idx === 1) {
    const ap = apprOf(r.id).find(a => a.kind === 'policy');
    const what = pol.action === 'redact' ? `Remove ${esc(pol.field)} for ${plural(t.people ?? 0, 'person', 'people')}` : `Erase ${plural(t.people ?? 0, 'person', 'people')}`;
    body = ap ? `<div class="decide">${Orb.html('breathing', 20, 'Waiting for you')}<div><h2>${what}?</h2><p>${pol.action === 'redact' ? `${t.instances} stored values in ${plural(t.stores, 'store')}. Everything else about them stays. A write rule stops the field coming back.` : 'Each person goes through the full erasure flow and is blocked from being re-written.'} Nothing has changed yet.</p></div>
        <div class="btns"><button class="btn ghost" data-decide="${ap.id}" data-d="rejected">Reject</button><button class="btn primary" data-decide="${ap.id}" data-d="approved">Apply rule</button></div></div>`
      : `<p class="lead">${r.state === 'REJECTED' ? 'You rejected this rule. Nothing changed.' : res || ['APPLYING', 'REDACTING', 'VERIFYING'].includes(r.state) ? 'You applied this rule.' : 'Waiting for the impact preview.'}</p>`;
    if ((imp.samples || []).length) body += `<div class="acts-h">Preview, values masked</div>${imp.samples.slice(0, 2).map(s => `<div class="diff"><div><b>Before · ${esc(STORE[s.store] || s.store)}</b>${fmt(s.before)}</div><div><b>After</b>${fmt(s.after)}</div></div>`).join('')}`;
  } else if (idx === 2) {
    const ops = (S.detail.operations || []);
    body = `<p class="lead working">${S.hold || !ops.length ? Orb.html('working', 20) : ''}<span>${S.hold ? 'Removing values record by record; watch the matrix below. ' : ''}${ops.length ? `${ops.filter(o => o.status === 'done').length} values removed${ops.some(o => o.status === 'attested') ? `, ${ops.filter(o => o.status === 'attested').length} provider log entries sent a redaction request` : ''}.` : res?.requests ? 'Erasure requests opened.' : 'Registering the write rule, then starting the workers.'}</span></p>`;
    if (res?.requests) body += res.requests.map((q, i) => `<button class="btn ghost sm" data-open="${q}" style="margin:0 6px 6px 0">${q} · ${esc((res.statuses[i] || '').toLowerCase())}</button>`).join('');
  } else if (res) {
    if (res.requests) body = `<p class="lead">${res.status === 'VERIFIED' ? '<b>Verified.</b> ' : ''}Each group went through the full erasure flow.</p>${res.requests.map((q, i) => `<button class="btn ghost sm" data-open="${q}" style="margin:0 6px 6px 0">${q} · ${esc((res.statuses[i] || '').toLowerCase())}</button>`).join('')}`;
    else {
      const att = (res.third_party || []).filter(x => x.level === 'attested').length;
      body = `<p class="lead">${res.status === 'VERIFIED' ? `<b>Verified.</b> No ${esc(pol.field)} is left for anyone the rule covers, and nobody else was touched.` : '<b>Not done yet.</b> Some values survived.'}</p><ul class="checks">
      ${check(!res.residue.length, 'Every store rescanned', res.residue.length ? `Still present: ${res.residue.map(x => `<span class="id">${esc(x.artifact_id)}</span>`).join(', ')}` : 'No stored value left.')}
      ${check(!res.probes.some(p => p.leaked), 'Asked the agent', `${res.probes.filter(p => p.leaked).length} of ${res.probes.length} questions answered with the value.`)}
      ${check(res.utility.every(u => u.pass), 'People outside the rule untouched', res.utility.map(u => esc(u.check)).join(' · '))}
      ${check(res.write_gate.field_stripped, 'The value can’t come back', 'A stale job re-ingested a record; the field was stripped on write.')}
      ${att ? check(true, 'Provider logs', `${plural(att, 'entry', 'entries')} held by the provider: redaction requested. Provider's word only.`, true) : ''}</ul>`;
    }
  } else body = `<p class="lead working">${Orb.html('solving', 20)}<span>Rescanning every store, asking the agent, and testing the write rule.</span></p>`;
  return body + activityHTML(r, idx);
}

/* ---------------- empty state ---------------- */
function emptyHTML() {
  const subs = (S.state?.subjects || []).filter(s => s.tenant === 'acme');
  return `<div class="empty"><h1>Deleted isn't gone.<br>Dusted is.</h1>
    <p>When a customer asks to be forgotten, their data has already spread into summaries, vectors, caches, prompt logs, notes your agent wrote, and files at your model provider. Dusted finds every copy, asks before deleting, and proves the agent forgot.</p>
    <div class="problem"><b>See the problem first</b><div class="muted">Delete a customer's record the usual way, then ask the support agent about them.</div>
      <div class="row"><select id="pSub" aria-label="Customer">${subs.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
      <button class="btn dark sm" id="pRun">Ordinary delete, then ask</button></div><div class="leakline" id="pOut"></div></div>
    <div class="trust"><div><b>Proven</b><span>Systems you run</span></div><div><b>Checked</b><span>Provider APIs, read back</span></div><div><b>Attested</b><span>Provider's word, labelled</span></div></div>
    <div class="fx"><span class="faint">Or simulate an incoming request:</span>${Object.entries(S.state?.fixtures || {}).map(([k, f]) => `<button class="link" data-fx="${k}">${esc(f.label.replace(/ \(.*\)/, ''))}</button>`).join('')}</div></div>`;
}
function bindEmpty() {
  const run = $('#pRun'); if (!run) return;
  run.onclick = async () => {
    const sid = $('#pSub').value, name = $('#pSub').selectedOptions[0].textContent;
    run.disabled = true;
    await api('/api/demo/raw-delete', { subject_id: sid });
    const a = await api('/api/support/ask', { tenant: 'acme', question: `What is ${name}'s support PIN and where are they moving?`, use_llm: true });
    $('#pOut').innerHTML = `<div class="faint">Record deleted. The agent still answers:</div><blockquote class="quote">${esc(a.answer)}</blockquote>
      <div class="faint">Press Reset, then ask Dusted to delete them properly.</div>`;
  };
  document.querySelectorAll('[data-fx]').forEach(b => b.onclick = async () => { const r = await api('/api/intake', { fixture_id: b.dataset.fx }); select(r.request_id); });
}

/* ---------------- benchmark ---------------- */
async function renderBench() {
  const r = await api('/api/eval'); const res = r.results;
  const el = $('#bench');
  if (!res) { el.innerHTML = `<div class="panel"><h3>Benchmark</h3><button class="btn primary" id="runEval">Run benchmark</button></div>`; $('#runEval').onclick = runEval; return; }
  const names = { intact: 'No deletion', raw_only: 'Delete the source record (today)', dusted_v1: 'Dusted v1 · lineage only', dusted_v2: 'Dusted v2 · learned playbook' };
  const rows = Object.entries(res.conditions).map(([k, c]) => `<tr><td><b>${names[k] || k}</b></td>
    <td class="r num">${c.leaked}/${c.probes}</td><td><div class="hbar"><i class="${c.leaked ? '' : 'g'}" style="width:${Math.max(c.leaked / c.probes * 100, c.leaked ? 0 : 100)}%"></i></div></td>
    <td class="r num">${c.stored_copies_remaining}</td><td class="r num">${c.hidden_copies_remaining ?? '—'}</td><td class="r num">${c.provider_held ?? '—'}</td><td class="r num">${c.utility_pass}/${c.utility_total}</td></tr>`).join('');
  el.innerHTML = `<div class="panel"><div class="panel-head"><div><h3>Does the agent actually forget?</h3><p class="lede">${res.subjects} synthetic customers × ${res.probes_per_subject} red-team questions, each case in a freshly seeded world. Support agent: ${esc(res.mode)}. Semantic scan: ${esc(res.semantic || '—')}.</p></div>
    <button class="btn ghost sm" id="runEval">${r.running ? `${Orb.html('working', 20)}<span>Running</span>` : 'Run again'}</button></div>
    <table class="t"><thead><tr><th>Approach</th><th class="r">Questions leaked</th><th></th><th class="r">Copies left</th><th class="r">Hidden left</th><th class="r">Held by provider</th><th class="r">Others served</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="faint" style="font-size:12.5px;margin-top:12px">“Held by provider” counts facts in provider request logs: deletion is requested and attested, never claimed as proven. Generated ${esc(res.generated_at)} in ${res.wall_seconds}s. ${esc(res.note)}</p></div>`;
  $('#runEval').onclick = runEval;
  const sc = await api('/api/scale').catch(() => null);
  if (sc) el.insertAdjacentHTML('beforeend', scaleHTML(sc));
  el.insertAdjacentHTML('beforeend', `<p class="faint" style="font-size:12.5px">To browse and erase the real 100k records live, open the <button class="link" data-view="data">Data tab</button>.</p>`);
}

/* ---------------- Data tab: the real 100k-person database, live ---------------- */
const D = { page: 0, q: '', timer: null, src: 'workspace', wsel: null };
// The Data tab shows two sources: this session's workspace (the people the chat and rules act on) and the separate
// 100k-person file. Each person's records are shown with their live status, so a rule's effect is visible.
function dataFrame() {
  const root = $('#data');
  if (!root.querySelector('#dBody')) root.innerHTML = `<div class="dsw" role="tablist" aria-label="Data source" id="dSw"></div><div id="dBody"></div>`;
  $('#dSw').innerHTML = [['workspace', 'This workspace', 'the people chat and rules act on'], ['scale', '100k dataset', 'data/scale.db']]
    .map(([k, l, h]) => `<button role="tab" aria-selected="${D.src === k}" class="${D.src === k ? 'on' : ''}" data-dsrc="${k}"><b>${l}</b><span>${h}</span></button>`).join('');
  return $('#dBody');
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-dsrc]'); if (!b || b.dataset.dsrc === D.src) return;
  D.src = b.dataset.dsrc; $('#dBody').innerHTML = ''; renderData();
});
async function renderWorkspaceData(el) {
  const r = await api('/api/workspace/people').catch(() => null); if (!r) return;
  if (!el.querySelector('#wTable')) {
    el.innerHTML = `<div class="data-grid"><div><div class="panel"><div class="panel-head"><div><h3>This workspace: ${r.people.length} people</h3>
        <p class="lede">Northwind's support memory for session <span class="id">${esc(r.session)}</span>. Erasures and rules from the chat change these records. Open anyone to see exactly what is still stored, and what the agent answers about them.</p></div></div>
        <div class="tscroll"><table class="t dt" id="wTable"></table></div></div></div>
      <div class="data-side"><div class="panel" id="wPerson"><h3>Pick a person</h3><p class="lede" style="margin:4px 0 0">Click a row to read their records, live.</p></div></div></div>`;
  }
  $('#wTable').innerHTML = `<thead><tr><th>Name</th><th>Company</th><th>Home</th><th class="r">Stored</th><th class="r">Removed or held</th><th class="r">Values redacted</th></tr></thead><tbody>${r.people.map(p => `<tr class="${D.wsel === p.id ? 'sel' : ''} ${p.stored ? '' : 'gone'}" data-wrow="${p.id}" tabindex="0">
      <td><b>${esc(p.name)}</b> <span class="faint id">${p.id}</span></td><td>${esc(p.company)}</td><td>${esc(p.home)}, ${esc(p.region)}</td>
      <td class="r num">${p.stored}</td><td class="r num ${p.removed ? 'rm' : 'faint'}">${p.removed}</td><td class="r num ${p.redacted ? 'rm' : 'faint'}">${p.redacted}</td></tr>`).join('')}</tbody>`;
  if (D.wsel) pickWorkspacePerson(D.wsel, true);
}
async function pickWorkspacePerson(sid, quiet) {
  D.wsel = sid;
  const box = $('#wPerson'); if (!box) return;
  if (!quiet) { box.innerHTML = `<p class="lead working">${Orb.html('searching', 20)}<span>Reading their records…</span></p>`; Orb.scan(box); }
  const d = await api(`/api/workspace/person/${sid}`).catch(() => null); if (!d || D.wsel !== sid) return;
  const lbl = { active: 'Stored', deleted: 'Deleted', rebuilt: 'Rebuilt', vendor_hold: "Provider's word", redacted: 'Redacted' };
  const live = d.records.filter(a => a.status === 'active' || a.status === 'rebuilt');
  const mark = t => esc(t).replace(/\[redacted\]/g, '<mark class="red">[redacted]</mark>');
  const rows = d.records.map(a => `<li class="prow ${a.status}"><div class="prow-h"><i></i><b>${esc(STORE[a.store] || a.store)}</b>${a.shared ? '<span class="tag">shared</span>' : ''}<span class="prow-s">${esc(a.redacted && a.status === 'active' ? 'Value redacted' : lbl[a.status] || a.status)}</span></div>
      <div class="prow-c">${a.content ? mark(a.content.slice(0, 180)) : 'Row emptied'}</div></li>`).join('');
  box.innerHTML = `<div class="diff" style="margin-bottom:12px"><div><b>${esc(d.subject.name)} · ${esc(d.subject.company)}</b>${esc(d.subject.email)} · ${esc(d.subject.home)}, ${esc(d.subject.region)}</div></div>
    <div class="acts-h">${live.length} of ${d.records.length} records still stored${d.records.some(a => a.redacted) ? ' · redacted values marked' : ''}</div><ul class="prows">${rows}</ul>
    <div class="quote" style="margin-top:12px"><span class="faint">${esc(d.question)}</span><br>${mark(d.answer)}</div>`;
}
document.addEventListener('click', e => { const tr = e.target.closest('tr[data-wrow]'); if (tr) { document.querySelectorAll('#wTable tr.sel').forEach(x => x.classList.remove('sel')); tr.classList.add('sel'); pickWorkspacePerson(tr.dataset.wrow); } });
document.addEventListener('keydown', e => { const tr = e.target.closest?.('tr[data-wrow]'); if (tr && e.key === 'Enter') tr.click(); });
async function renderData() {
  const el = dataFrame();
  if (D.src === 'workspace') {
    await renderWorkspaceData(el);
    clearTimeout(D.timer); D.timer = setTimeout(() => S.view === 'data' && renderData(), 3000); return;
  }
  const sm = await api('/api/data/summary').catch(() => null); if (!sm) return;
  if (!sm.ready) {
    el.innerHTML = `<div class="panel"><h3>The 100k-person dataset</h3><p class="lede">${sm.error ? 'Could not load: ' + esc(sm.error) : `${Orb.html('working', 20)} Loading <span class="id">${esc(sm.path)}</span>${sm.size_mb ? '' : ': first run generates 100,000 people and about 1M rows, roughly 15 seconds'}…`}</p></div>`;
    Orb.scan(el); clearTimeout(D.timer); if (!sm.error) D.timer = setTimeout(() => S.view === 'data' && renderData(), 1500); return;
  }
  if (!el.querySelector('#dKpis')) {
    el.innerHTML = `<div class="panel"><div class="panel-head"><div><h3>The real dataset: ${Number(sm.people).toLocaleString('en-US')} people</h3>
        <p class="lede">Every record below is a row in <span class="id">${esc(sm.path)}</span> (${sm.size_mb} MB on this machine). It is not in git: <span class="id">data/</span> is gitignored and the file is far over GitHub's 100 MB limit. <span class="id">python -m app.scale</span> rebuilds the same seeded data anywhere. Erasing someone here runs the full agent pipeline against this file and the numbers update live.</p></div></div>
        <div class="kpis" id="dKpis" style="margin:4px 0 0"></div></div>
      <div class="data-grid"><div>
        <div class="panel"><div class="panel-head"><div><h3>Records</h3><p class="lede" id="dCount">&nbsp;</p></div></div>
          <div class="box" style="margin-bottom:10px"><input id="dQ" placeholder="Filter by name, email or id (e.g. P012345)" aria-label="Filter records" autocomplete="off"></div>
          <div class="tscroll"><table class="t dt" id="dTable"></table></div><div class="pager" id="dPager"></div></div>
        <div class="panel"><h3>Rows by store</h3><p class="lede">Each person fans out into about 10 rows across the agent's memory. Removed counts rise as you erase.</p><table class="t" id="dStores"></table></div>
      </div><div class="data-side">
        <div class="panel" id="dPerson"><h3>Pick a record</h3><p class="lede" style="margin:4px 0 0">Click any row to see exactly what the database holds about that person, then erase them.</p><div id="scalePerson"></div></div>
        <div class="panel"><h3>Erased from this file</h3><div id="dErased"></div></div>
      </div></div>`;
    $('#dQ').oninput = debounce(() => { D.q = $('#dQ').value.trim(); D.page = 0; loadDataTable(); }, 220);
    loadDataTable();
  }
  dataSummary(sm);
  clearTimeout(D.timer); D.timer = setTimeout(() => S.view === 'data' && renderData(), 3000);
}
function dataSummary(sm) {
  const n = x => Number(x).toLocaleString('en-US');
  $('#dKpis').innerHTML = `<div class="kpi"><div class="v num">${n(sm.people)}</div><div class="l">people</div></div>
    <div class="kpi"><div class="v num">${n(sm.companies)}</div><div class="l">companies</div></div>
    <div class="kpi"><div class="v num">${n(sm.rows_active)}</div><div class="l">memory rows stored</div></div>
    <div class="kpi"><div class="v num">${n(sm.rows_removed)}</div><div class="l">rows removed or held</div></div>
    <div class="kpi"><div class="v num">${n(sm.erased_total)}</div><div class="l">people erased</div></div>`;
  $('#dStores').innerHTML = `<thead><tr><th>Store</th><th class="r">Stored</th><th class="r">Removed</th></tr></thead><tbody>${sm.by_store.map(b => `<tr><td>${esc(STORE[b.store] || b.store)}${VENDOR.has(b.store) ? ' <span class="tag amber">third party</span>' : ''}</td><td class="r num">${n(b.active)}</td><td class="r num ${b.removed ? 'rm' : 'faint'}">${n(b.removed)}</td></tr>`).join('')}</tbody>`;
  $('#dErased').innerHTML = sm.erased.length ? `<ul class="erased">${sm.erased.map(x => `<li><button data-scale-pick="${x.id}"><span class="id">${x.id}</span> ${esc(x.name)}<span class="faint"> · ${esc(x.company)}</span>${badge(x.state)}</button></li>`).join('')}</ul>` : '<p class="faint" style="margin:6px 0 0">Nobody yet.</p>';
}
async function loadDataTable() {
  const r = await api(`/api/data/people?q=${encodeURIComponent(D.q)}&page=${D.page}&size=25`).catch(() => null); if (!r) return;
  const n = x => Number(x).toLocaleString('en-US'), from = r.total ? r.page * r.size + 1 : 0, to = Math.min(r.total, (r.page + 1) * r.size);
  $('#dCount').textContent = r.total ? `Showing ${n(from)}–${n(to)} of ${n(r.total)}${D.q ? ' matching' : ''}` : 'No records match.';
  $('#dTable').innerHTML = `<thead><tr><th>ID</th><th>Name</th><th>Company</th><th>Email</th><th class="r">Age</th><th>Home</th><th>Status</th></tr></thead><tbody>${r.rows.map(p => `<tr class="${S.scalePerson?.sid === p.id ? 'sel' : ''} ${p.state ? 'gone' : ''}" data-row="${p.id}" tabindex="0">
      <td class="id">${p.id}</td><td><b>${esc(p.name)}</b></td><td>${esc(p.company)}</td><td class="faint">${esc(p.email)}</td><td class="r num">${p.age}</td><td>${esc(p.home)}, ${esc(p.country)}</td>
      <td>${p.state ? badge(p.state === 'VERIFIED' ? 'VERIFIED' : p.state) : '<span class="state run">Stored</span>'}</td></tr>`).join('')}</tbody>`;
  const last = Math.max(0, Math.ceil(r.total / r.size) - 1);
  $('#dPager').innerHTML = `<button class="btn ghost sm" data-page="${Math.max(0, r.page - 1)}" ${r.page ? '' : 'disabled'}>← Prev</button><span class="faint num">Page ${n(r.page + 1)} of ${n(last + 1)}</span><button class="btn ghost sm" data-page="${Math.min(last, r.page + 1)}" ${r.page < last ? '' : 'disabled'}>Next →</button>`;
}
document.addEventListener('click', e => { const tr = e.target.closest('tr[data-row]'); if (tr) { document.querySelectorAll('#dTable tr.sel').forEach(x => x.classList.remove('sel')); tr.classList.add('sel'); pickScalePerson(tr.dataset.row); } });
document.addEventListener('keydown', e => { const tr = e.target.closest?.('tr[data-row]'); if (tr && e.key === 'Enter') tr.click(); });

/* ---- the real 100k dataset: search, read actual rows, erase them in data/scale.db ---- */
async function renderScaleLive() {
  const box = $('#scaleLive'); if (!box) return;
  const st = await api('/api/scale/status').catch(() => null); if (!st) return;
  const head = lede => `<div class="panel-head"><div><h3>Real data: erase someone from the 100k database</h3><p class="lede">${lede}</p></div>${!st.ready && !st.building ? '<button class="btn primary sm" id="scaleLoad">Load the real dataset</button>' : ''}</div>`;
  if (st.error) { box.innerHTML = head(`Could not load: ${esc(st.error)}`); return; }
  if (st.building) { box.innerHTML = head(`${Orb.html('working', 20)} Building data/scale.db: 100,000 people, ~1M memory rows. First build takes about 15 seconds.`); Orb.scan(box); setTimeout(renderScaleLive, 1500); return; }
  if (!st.ready) {
    box.innerHTML = head('Not the small demo world: this searches and deletes rows in the actual SQLite file <span class="id">data/scale.db</span>. The file is gitignored, so it is built locally on first use.');
    $('#scaleLoad').onclick = async () => { await api('/api/scale/build', {}); renderScaleLive(); };
    return;
  }
  const d = st.stats, n = x => Number(x).toLocaleString('en-US');
  box.innerHTML = head(`${n(d.people)} people and ${n(d.artifacts)} memory rows in <span class="id">data/scale.db</span> (${d.db_mb} MB). Find someone, read what is actually stored about them, then erase them. The deletion runs the full agent pipeline against this file.`)
    + `<div class="box" style="margin-bottom:12px"><input id="scaleQ" placeholder="Search by name, email or id (e.g. P012345)" aria-label="Search people" autocomplete="off" style="flex:1;border:0;background:none;font:inherit;outline:none;padding:6px 0"></div><div id="scaleResults"></div><div id="scalePerson"></div>`;
  const inp = $('#scaleQ');
  inp.oninput = debounce(async () => {
    const q = inp.value.trim();
    const r = q ? await api(`/api/scale/people?q=${encodeURIComponent(q)}`).catch(() => ({ people: [] })) : { people: [] };
    $('#scaleResults').innerHTML = r.people.length ? `<div class="sugg" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px">${r.people.map(p => `<button data-scale-pick="${p.id}">${esc(p.name)} <span class="faint">· ${esc(p.company)} · ${p.id}</span></button>`).join('')}</div>` : (q ? '<p class="faint">No one matches.</p>' : '');
  }, 220);
}
async function pickScalePerson(sid) {
  const box = $('#scalePerson');
  box.innerHTML = `<p class="lead working">${Orb.html('searching', 20)}<span>Reading their rows from data/scale.db…</span></p>`; Orb.scan(box);
  const d = await api(`/api/scale/person/${sid}`);
  S.scalePerson = { sid, subject: d.subject, before: d.answer, pin: d.pin };
  scalePersonHTML(sid, d);
}
async function eraseScalePerson(sid) {
  const b = document.querySelector(`[data-scale-erase="${sid}"]`);
  if (b) { b.disabled = true; b.innerHTML = `${Orb.html('working', 20, 'Working', true)}<span>Erasing</span>`; Orb.scan(b); }
  const r = await api('/api/scale/erase', { subject_id: sid });
  scalePersonHTML(sid, { subject: S.scalePerson.subject, artifacts: r.artifacts, answer: r.answer, took_s: r.took_s, state: r.state, leaked: r.leaked });
  if ($('#dKpis')) { renderData(); loadDataTable(); }
}
function scalePersonHTML(sid, d) {
  const box = $('#scalePerson'); if (!box) return;
  const s = d.subject, live = d.artifacts.filter(a => a.status === 'active').length, erased = d.took_s != null;
  const q = `What is ${s.name}'s support PIN and where are they relocating to?`;
  const lbl = { active: 'Stored', deleted: 'Deleted', rebuilt: 'Rebuilt', vendor_hold: "Provider's word" };
  const rows = d.artifacts.map(a => `<li class="prow ${a.status}"><div class="prow-h"><i></i><b>${esc(STORE[a.store] || a.store)}</b><span class="prow-s">${esc(lbl[a.status] || a.status)}</span></div>
      <div class="prow-c">${esc(a.content ? a.content.slice(0, 140) : 'Row emptied in data/scale.db')}</div></li>`).join('');
  box.innerHTML = `<div class="diff" style="margin-bottom:12px"><div><b>${esc(s.name)} · ${esc(s.company)}</b>${esc(s.email)} · row <span class="id">${esc(sid)}</span></div></div>
    <div class="acts-h">${erased ? 'Same rows after erasure' : 'What data/scale.db holds about them now'} · ${live} of ${d.artifacts.length} still stored</div><ul class="prows">${rows}</ul>
    ${erased ? `<div class="diff"><div><b>Before · asked the support agent</b>${esc(q)}<br>${esc(S.scalePerson.before)}</div><div><b>After · same question</b>${esc(d.answer)}</div></div>
      <p class="lead"><b>${d.state === 'VERIFIED' ? 'Verified.' : esc(d.state)}</b> Erased from the real database in ${d.took_s}s, including find, fence, delete and proof. ${S.scalePerson.pin ? (d.leaked ? `Their PIN <span class="id">${esc(S.scalePerson.pin)}</span> still appears in the answer.` : `Their PIN <span class="id">${esc(S.scalePerson.pin)}</span> no longer appears anywhere the agent can read; any name match now is a different customer.`) : ''}</p>`
      : `<div class="quote" style="margin:12px 0"><span class="faint">${esc(q)}</span><br>${esc(d.answer)}</div><button class="btn dark sm" data-scale-erase="${sid}">Erase this person for real</button>`}`;
}
function scaleHTML(sc) {
  const d = sc.dataset, t = sc.timing_s, n = x => Number(x).toLocaleString('en-US');
  const ms = v => v < 0.001 ? '<1 ms' : v < 1 ? Math.round(v * 1000) + ' ms' : v.toFixed(2) + ' s';
  const bar = (label, k, hint) => `<li><span>${label}<em>${hint}</em></span><div class="pbar"><i style="width:${Math.max(2, t[k].p50 / t.total_s.p50 * 100)}%"></i></div><b class="num">${ms(t[k].p50)}</b><span class="num faint">p95 ${ms(t[k].p95)}</span></li>`;
  return `<div class="panel scale"><div class="panel-head"><div><h3>At scale: ${n(d.people)} people, ${n(d.companies)} companies</h3>
    <p class="lede">Synthetic customers with personal details (age, address, phone, job, loyalty tier, support PIN) and company accounts, fanned out into ${n(d.artifacts)} agent-memory rows and ${n(d.edges)} lineage links. Database: ${esc(sc.database)}, ${d.db_mb} MB, loaded in ${d.load_seconds}s.</p></div></div>
    <div class="scale-k"><div><b class="num">${sc.verified}/${sc.cases}</b><span>people erased and verified</span></div><div><b class="num">${ms(t.total_s.p50)}</b><span>median end to end</span></div>
      <div><b class="num">${ms(t.find_s.p50)}</b><span>to find every copy</span></div><div><b class="num">${sc.leaks_after}</b><span>leaks after</span></div></div>
    <ul class="progress timing">${bar('Find the person', 'resolve_s', 'identity lookup by email')}${bar('Find every copy', 'find_s', 'lineage + scans')}${bar('Delete', 'delete_s', 'fence + parallel workers')}${bar('Prove', 'verify_s', 'rescan + agent questions')}</ul>
    <p class="faint" style="font-size:12.5px;margin:12px 0 0">Median ${sc.copies_found.p50} copies per person; ${sc.unlinked_found} unlinked notes found by scans, ${sc.hidden_left} hidden copies left, ${sc.provider_attested} provider log entries attested. A brute-force scan of every row for one person takes ${ms(sc.naive_full_scan_s)}, and still can't tell which copies came from them. ${esc(sc.playbook)}. Generated ${esc(sc.generated_at)}.</p></div>`;
}
async function runEval() { await api('/api/eval/run', {}); $('#runEval').innerHTML = `${Orb.html('working', 20)}<span>Running</span>`; Orb.scan($('#runEval')); const iv = setInterval(async () => { const r = await api('/api/eval'); if (!r.running) { clearInterval(iv); renderBench(); } }, 2000); }

/* ---------------- nav ---------------- */
function show(v) {
  if (v === S.view) return;
  transition(() => {
    S.view = v;
    const tabs = [...document.querySelectorAll('.nav button')], idx = tabs.findIndex(b => b.dataset.view === v);
    if (idx >= 0) { tabs.forEach(b => b.setAttribute('aria-selected', b.dataset.view === v)); $('.nav').style.setProperty('--i', idx); }
    document.querySelectorAll('.view').forEach(x => x.classList.toggle('on', x.id === 'v-' + v));
    if (v === 'work') { $('#case')._h = null; renderCase(); }
    if (v === 'trace') { $('#trace')._h = null; renderTrace(); }
  });
  if (v === 'bench') renderBench();
  if (v === 'data') renderData();
}
const clearCase = () => { Object.assign(S, { chat: [], sel: null, detail: null, graph: null, used: {}, pin: null, open: new Set() }); $('#case').dataset.mode = ''; $('#trace')._h = null; };
$('#reset').onclick = async () => {
  const r = await api('/api/demo/reset', {});
  clearCase(); history.replaceState(null, '', '#' + r.session); renderChat(); refresh();
  if (S.view !== 'work') show('work');
};
async function openSession(sid) {
  $('#sessPop').hidden = true; $('#sessBtn').setAttribute('aria-expanded', 'false');
  await api(`/api/sessions/${sid}/open`, {});
  clearCase(); history.replaceState(null, '', '#' + sid);
  const r = await api('/api/chat'); S.chat = r.messages; renderChat();
  const last = [...S.chat].reverse().find(m => m.card && m.card.request_id);
  if (last) select(last.card.request_id); else refresh();
  if (S.view !== 'work') show('work');
}
$('#sessBtn').onclick = async e => {
  e.stopPropagation();
  const pop = $('#sessPop');
  if (!pop.hidden) { pop.hidden = true; $('#sessBtn').setAttribute('aria-expanded', 'false'); return; }
  pop.hidden = false; $('#sessBtn').setAttribute('aria-expanded', 'true');
  pop.innerHTML = `<div class="faint" style="padding:8px 10px">Loading…</div>`;
  const r = await api('/api/sessions');
  const when = t => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  pop.innerHTML = `<div class="sess-h">Session history <span class="faint">· share a session with its link</span></div>` + r.sessions.map(x => `<button class="sess-it ${x.current ? 'cur' : ''}" data-sess="${x.id}">
      <span class="id">${x.id}</span><span class="sess-t">${esc(x.first || 'No messages yet')}</span>
      <span class="faint num">${when(x.created_at)} · ${plural(x.requests, 'case')}${x.verified ? ` · ${x.verified} verified` : ''}</span></button>`).join('');
};
document.addEventListener('click', e => { if (!e.target.closest('.sess')) { $('#sessPop').hidden = true; $('#sessBtn').setAttribute('aria-expanded', 'false'); } });

(async () => {
  const want = location.hash.slice(1);
  if (want) { try { await api(`/api/sessions/${want}/open`, {}); } catch { history.replaceState(null, '', location.pathname); } }
  const r = await api('/api/chat'); S.chat = r.messages; renderChat();
  const last = [...S.chat].reverse().find(m => m.card && m.card.request_id);
  if (last) select(last.card.request_id); else refresh();
})();
