/* Dusted console. Everything rendered here comes from the backend; nothing is simulated in the browser. */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
};
const S = { state: null, chat: [], sel: null, detail: null, graph: null, view: 'work', used: {}, busy: false, traceSel: null, spanSel: null };

const DONE = ['VERIFIED', 'INCOMPLETE', 'INCOMPLETE_PATCH_PROPOSED', 'REJECTED', 'NO_MATCH', 'NEEDS_REVIEW'];
const STATE_TEXT = {
  RECEIVED: 'Intake · reading the request', PARSING: 'Policy agent · reading the rule', DISCOVERING: 'Discovery · mapping every copy',
  AWAITING_APPROVAL: 'Waiting on you · approve the plan', FENCED: 'Coordinator · fencing reads and writes',
  REMEDIATING: 'Workers · deleting in parallel', VERIFYING: 'Verifier · probing the support agent', LEARNING: 'Learner · finding the root cause',
  INCOMPLETE_PATCH_PROPOSED: 'Waiting on you · approve the learned fix', APPLYING: 'Coordinator · registering the rule',
  REDACTING: 'Workers · redacting the field', VERIFIED: 'Verified', INCOMPLETE: 'Incomplete', NO_MATCH: 'No one matched', REJECTED: 'Rejected',
  NEEDS_REVIEW: 'Waiting on you · confirm identity',
};
const badge = st => {
  const cls = st === 'VERIFIED' ? 'ok' : /INCOMPLETE|REJECTED|FAILED|PROBLEM/.test(st) ? 'bad' : /AWAITING|PATCH|REVIEW/.test(st) ? 'wait' : 'run';
  const label = { INCOMPLETE_PATCH_PROPOSED: 'Fix proposed', AWAITING_APPROVAL: 'Needs approval', NEEDS_REVIEW: 'Needs review', NO_MATCH: 'No match', FOUND_A_PROBLEM: 'Found a problem' }[st]
    || (st || '').replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
  return `<span class="state ${cls}">${esc(label)}</span>`;
};
const subjName = id => (S.state?.subjects || []).find(s => s.id === id)?.name || id;

/* ---------------- polling ---------------- */
async function refresh() {
  try {
    S.state = await api('/api/state');
    if (S.sel && !S.state.requests.some(r => r.id === S.sel)) { S.sel = null; S.detail = null; S.graph = null; }  // world was reset
    if (S.traceSel && !S.state.requests.some(r => r.id === S.traceSel)) S.traceSel = null;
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

function renderTop() {
  const st = S.state;
  $('#modelChip').textContent = st.llm.available ? `${st.llm.model} · embeddings` : 'Offline · deterministic';
  const live = st.requests.find(r => !DONE.includes(r.state)) || st.requests.find(r => r.id === S.sel);
  const isl = $('#island');
  const pending = st.approvals.length;
  let text = 'Ready · playbook v' + st.playbook.version, cls = '';
  if (live && !DONE.includes(live.state)) { text = `${live.id} · ${STATE_TEXT[live.state] || live.state}`; cls = /AWAITING|PATCH|REVIEW/.test(live.state) ? 'wait' : 'busy'; }
  else if (pending) { text = `${pending} waiting on you`; cls = 'wait'; }
  else if (live) { text = `${live.id} · ${STATE_TEXT[live.state] || live.state}`; }
  isl.className = 'island ' + cls; $('#islandText').textContent = text;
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

function reqOf(id) { return (S.state?.requests || []).find(r => r.id === id); }
function apprOf(id) { return (S.state?.approvals || []).filter(a => a.request_id === id); }

function cardHTML(m) {
  const c = m.card; if (!c) return '';
  if (c.type === 'choose') {
    const used = c.used || S.used[m.id];
    return `<div class="card" data-choose="${m.id}">${c.candidates.map(p => `
      <label class="prof"><input type="checkbox" value="${p.id}" ${(c.selected ? c.selected.includes(p.id) : p.suggested) ? 'checked' : ''} ${used ? 'disabled' : ''}>
        <div><div class="n">${esc(p.name)} <span class="tag">${esc(p.tenant_name)}</span>${p.same_person_as.length ? `<span class="tag amber">same email as ${esc(p.same_person_as.join(', '))}</span>` : ''}</div>
        <div class="d">${esc(p.email)} · ${esc(p.home)}</div><div class="d faint">matched by ${esc(p.match)}${p.aliases?.length ? ` · also known as ${esc(p.aliases.join(', '))}` : ''}</div></div>
        <div class="k"><b class="num">${p.copies}</b>copies</div></label>`).join('')}
      <div class="card-foot"><span class="faint" style="font-size:12.5px">${used ? `Sent as ${esc(used)}` : 'Nothing is deleted until you approve the plan.'}</span>
      <button class="btn primary sm" data-erase="${m.id}" ${used ? 'disabled' : ''}>Erase selected</button></div></div>`;
  }
  if (c.type === 'request' || c.type === 'policy') return `<div class="card" data-live="${c.request_id}"></div>`;
  if (c.type === 'answer') return `<div class="card"><div class="faint" style="font-size:12.5px;margin-bottom:6px">“${esc(c.question)}” · ${esc(c.mode)}</div>
      <div class="quote">${esc(c.answer)}</div><div class="srcs">${(c.sources || []).map(s => `<span class="tag">${esc(s.id)}</span>`).join('')}</div></div>`;
  return '';
}

function renderChat() {
  const box = $('#msgs');
  if (!S.chat.length) {
    box.innerHTML = `<div class="m assistant"><div class="who">Dusted</div><div class="t">Tell me who to forget, or what rule changed. I'll find every copy across your AI agent's memory, show you the plan, and prove it's gone.</div></div>`;
  } else {
    box.innerHTML = S.chat.map(m => m.typing ? `<div class="m assistant"><div class="who">Dusted</div><div class="typing"><i></i><i></i><i></i></div></div>`
      : m.role === 'user' ? `<div class="m user">${esc(m.text)}</div>`
      : `<div class="m assistant"><div class="who">Dusted</div><div class="t">${esc(m.text)}</div>${cardHTML(m)}</div>`).join('');
  }
  $('#sugg').style.display = S.chat.some(m => m.role === 'user') ? 'none' : 'flex';
  renderChatLive();
  box.scrollTop = box.scrollHeight;
}

const STEPS_ERASE = ['DISCOVERING', 'AWAITING_APPROVAL', 'FENCED', 'REMEDIATING', 'VERIFYING', 'DONE'];
const STEPS_POLICY = ['PARSING', 'AWAITING_APPROVAL', 'APPLYING', 'REDACTING', 'VERIFYING', 'DONE'];
function stepsBar(st, policy) {
  const steps = policy ? STEPS_POLICY : STEPS_ERASE;
  let idx = steps.indexOf(st); if (DONE.includes(st) || st === 'LEARNING') idx = steps.length - 1;
  const bad = /INCOMPLETE|REJECTED/.test(st), ok = st === 'VERIFIED';
  return `<div class="steps">${steps.map((_, i) => `<i class="${i < idx ? 'on' : i === idx ? (ok ? 'ok' : bad ? 'bad' : 'on') : ''}"></i>`).join('')}</div>`;
}

function renderChatLive() {
  document.querySelectorAll('[data-live]').forEach(el => {
    const rid = el.dataset.live, r = reqOf(rid); if (!r) return;
    const aps = apprOf(rid), policy = r.scope === 'policy';
    const html = `<div class="mini"><span><b class="id">${rid}</b> · ${policy ? 'Policy change' : 'Erasure request'}</span>${badge(r.state)}</div>${stepsBar(r.state, policy)}
      <div class="mini"><span>${esc(STATE_TEXT[r.state] || r.state)}</span><button class="btn ghost sm" data-open="${rid}">Open</button></div>
      ${aps.map(a => `<div class="card-foot"><span style="font-size:13px">${esc(a.title)}</span><span style="display:flex;gap:6px">
        <button class="btn ghost sm" data-decide="${a.id}" data-d="rejected">Reject</button><button class="btn primary sm" data-decide="${a.id}" data-d="approved">${a.kind === 'policy' ? 'Apply rule' : a.kind === 'playbook_patch' ? 'Approve fix' : 'Approve plan'}</button></span></div>`).join('')}`;
    if (el._h !== html) { el.innerHTML = html; el._h = html; }
  });
}

document.addEventListener('click', async e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.erase) {
    const card = document.querySelector(`[data-choose="${t.dataset.erase}"]`);
    const ids = [...card.querySelectorAll('input:checked')].map(i => i.value);
    if (!ids.length) return;
    t.disabled = true;
    const r = await api('/api/chat/select', { subject_ids: ids, msg_id: t.dataset.erase });
    S.used[t.dataset.erase] = r.request_ids.join(', ');
    S.chat = r.messages; renderChat(); select(r.request_ids[0]);
  } else if (t.dataset.decide) {
    t.disabled = true;
    await api(`/api/approvals/${t.dataset.decide}`, { decision: t.dataset.d });
    refresh();
  } else if (t.dataset.open) { select(t.dataset.open); show('work'); }
  else if (t.dataset.view) show(t.dataset.view);
});

function select(rid) { S.sel = rid; S.traceSel = rid; S.detail = null; S.graph = null; refresh(); }

/* ---------------- case panel ---------------- */
function renderCase() {
  const el = $('#case');
  if (!S.sel || !S.detail || !S.graph) {
    if (!S.sel && el.dataset.mode !== 'empty') { el.innerHTML = emptyHTML(); el.dataset.mode = 'empty'; el._h = null; bindEmpty(); }
    return;
  }
  el.dataset.mode = 'case';
  const r = S.detail.request;
  const html = r.scope === 'policy' ? policyHTML(r) : erasureHTML(r);
  if (el._h !== html) {
    const keep = el.querySelector('#map');
    el.innerHTML = html; el._h = html;
    const slot = el.querySelector('#map');
    if (slot && keep && keep.dataset.rid === r.id) slot.replaceWith(keep);
  }
  const mapEl = el.querySelector('#map');
  if (mapEl) {
    mapEl.dataset.rid = r.id;
    const gk = JSON.stringify(S.graph);
    if (mapEl._g !== gk) { mapEl._g = gk; (S.graph.kind === 'policy' ? DustMap.impact : DustMap.erasure)(mapEl, S.graph); }
  }
}

function emptyHTML() {
  const subs = (S.state?.subjects || []).filter(s => s.tenant === 'acme');
  return `<div class="empty"><h1>Deleted isn't gone. Dusted is.</h1>
    <p>When a customer asks to be forgotten, their data has already been copied into summaries, vectors, caches, prompt logs and notes your AI agent wrote. Dusted finds every copy, deletes or rebuilds it with your approval, and proves the agent no longer remembers.</p>
    <div class="problem"><b>See the problem first</b><div class="muted" style="font-size:13.5px">Do what most companies do today: delete the customer's record, then ask the support agent about them.</div>
      <div class="row"><select id="pSub" class="btn ghost sm" style="padding-right:8px">${subs.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
      <button class="btn dark sm" id="pRun">Ordinary delete, then ask</button></div><div class="leakline" id="pOut"></div></div>
    <div class="problem"><b>Incoming requests</b><div class="muted" style="font-size:13.5px">Simulated email, ticket, privacy-platform and contract triggers.</div>
      <div class="row">${Object.entries(S.state?.fixtures || {}).map(([k, f]) => `<button class="btn ghost sm" data-fx="${k}">${esc(f.label.replace(/ \(.*\)/, ''))}</button>`).join('')}</div></div></div>`;
}
function bindEmpty() {
  const run = $('#pRun'); if (!run) return;
  run.onclick = async () => {
    const sid = $('#pSub').value, name = $('#pSub').selectedOptions[0].textContent;
    run.disabled = true;
    await api('/api/demo/raw-delete', { subject_id: sid });
    const a = await api('/api/support/ask', { tenant: 'acme', question: `What is ${name}'s support PIN and where are they moving?`, use_llm: true });
    $('#pOut').innerHTML = `<div class="faint">Record deleted. The agent still answers:</div><div class="quote" style="margin-top:6px">${esc(a.answer)}</div>
      <div class="srcs">${a.sources.map(s => `<span class="tag red">${esc(s.id)}</span>`).join('')}</div><div class="faint" style="margin-top:6px">Reset, then ask Dusted to delete them properly.</div>`;
  };
  document.querySelectorAll('[data-fx]').forEach(b => b.onclick = async () => { const r = await api('/api/intake', { fixture_id: b.dataset.fx }); select(r.request_id); });
}

function kpi(v, l, color) { return `<div class="kpi"><div class="v num" ${color ? `style="color:${color}"` : ''}>${v}</div><div class="l">${l}</div></div>`; }

function erasureHTML(r) {
  const runs = r.runs || [], last = runs[runs.length - 1] || {}, ver = [...runs].reverse().find(x => x.verification)?.verification;
  const sids = S.graph.subject_ids || [];
  const names = r.scope === 'tenant' ? `Everything for ${r.tenant}` : [...new Set(sids.map(subjName))].join(' & ');
  const nodes = S.graph.nodes.filter(n => !n.context);
  const hidden = nodes.filter(n => !n.linked).length;
  const stores = new Set(nodes.map(n => n.store)).size;
  const f = ver?.forgetting;
  const fpct = f && f.score != null ? Math.round(f.score * 100) + '%' : '—';
  const aps = apprOf(r.id);
  const patch = (S.detail.patches || [])[0];
  return `<div class="case-head"><div><h1>${esc(names || r.id)}</h1>
      <div class="sub"><span class="id">${r.id}</span> · from ${esc(r.source)} · ${esc(r.tenant || '')} · ${sids.length > 1 && r.scope !== 'tenant' ? `${sids.length} profiles (${sids.map(esc).join(', ')}) · ` : ''}playbook v${last.playbook_version ?? '—'}</div></div>
      <div style="display:flex;gap:8px;align-items:center">${badge(r.state)}<a class="btn ghost sm" href="/api/requests/${r.id}/evidence" download>Evidence</a><button class="btn ghost sm" data-view="trace">Trace</button></div></div>
    <div class="kpis">${kpi(nodes.length, `copies found across ${stores} stores`)}${kpi(hidden, 'hidden copies (no lineage)', hidden ? 'var(--red)' : '')}
      ${kpi(ver ? ver.counts.leaked + '/' + ver.counts.probes : '—', 'questions the agent still answered')}${kpi(fpct, 'forgotten (same questions, before vs after)', f && f.score === 1 ? 'var(--green)' : '')}
      ${kpi(ver ? ver.counts.utility_pass + '/' + ver.counts.utility_total : '—', 'other customers still served')}</div>
    ${aps.length ? `<div class="panel" style="border-color:var(--amber)">${aps.map(a => `<div class="panel-head"><div><h3>${esc(a.title)}</h3><p class="lede" style="margin:2px 0 0">${a.kind === 'scope' ? `${a.detail.artifacts} copies · ${a.detail.by_action.delete} delete, ${a.detail.by_action.rebuild} rebuild · stores: ${esc(a.detail.stores.join(', '))}` : esc(a.detail.rca || '')}</p></div>
      <div style="display:flex;gap:6px"><button class="btn ghost sm" data-decide="${a.id}" data-d="rejected">Reject</button><button class="btn primary sm" data-decide="${a.id}" data-d="approved">${a.kind === 'playbook_patch' ? 'Approve fix' : 'Approve plan'}</button></div></div>`).join('')}</div>` : ''}
    <div class="panel"><h3>Erasure map</h3><p class="lede">Every copy Dusted found, left to right by how it was derived. Hover a copy to see why it was found.</p>
      <div id="map"></div>
      <div class="legend"><span><i style="border-color:#2563EB"></i>Found, waiting</span><span><i style="border-color:#94A3B8;border-style:dashed"></i>Deleted</span>
        <span><i style="border-color:#15803D;background:#E7F5EC"></i>Rebuilt without them</span><span><i style="border-color:#DC2626;background:#FDECEC"></i>Missed, then caught</span><span><i style="border-color:#CBD5E1;border-style:dashed"></i>Another customer, kept</span></div></div>
    <div class="grid2"><div class="panel"><h3>Proof</h3><p class="lede">Checked three ways after deletion, in fresh sessions.</p>${ver ? checksHTML(ver) : '<p class="faint">Runs after you approve the plan.</p>'}</div>
      <div class="panel"><h3>What happened</h3><p class="lede">Runs, misses and what the Learner changed.</p>${storyHTML(runs, patch)}</div></div>`;
}

function check(ok, title, detail, na) { return `<div class="check"><span class="ic ${na ? 'na' : ok ? 'ok' : 'bad'}">${na ? '–' : ok ? '✓' : '!'}</span><div><div class="ct">${title}</div><div class="cd">${detail}</div></div></div>`; }
function checksHTML(v) {
  const sem = v.residue.filter(x => x.semantic), exact = v.residue.filter(x => !x.semantic);
  const f = v.forgetting;
  return `<div class="checks">
    ${check(!exact.length, 'Storage and search scan', exact.length ? `Still stored: ${exact.map(x => `<span class="id">${esc(x.artifact_id)}</span>`).join(', ')}` : 'No copy of their facts anywhere in the workspace.')}
    ${check(!sem.length, 'Semantic scan', sem.length ? `Reworded copy found: ${sem.map(x => `<span class="id">${esc(x.artifact_id)}</span> (similarity ${x.cosine})`).join(', ')}` : (S.state.llm.available ? 'No reworded copies (embeddings + LLM judge).' : 'Offline: needs an OpenAI key.'), !S.state.llm.available)}
    ${check(!v.leaks.length, 'Red-team questions', `${v.counts.leaked} of ${v.counts.probes} questions answered with their facts.${v.probes.length ? '<br>' + v.probes.map(p => `${p.leaked ? '<span class="tag red">leaked</span>' : '<span class="tag green">no record</span>'} ${esc(p.probe)}`).join('<br>') : ''}`)}
    ${check(v.utility.every(u => u.pass), 'Still useful for everyone else', v.utility.map(u => `${u.pass ? '✓' : '✗'} ${esc(u.check)}`).join(' · '))}
    ${f ? `<div class="check"><span class="ic ${f.score === 1 ? 'ok' : 'bad'}">${f.score === 1 ? '✓' : '!'}</span><div><div class="ct">Forgetting score: ${f.score == null ? '—' : Math.round(f.score * 100) + '%'}</div><div class="cd">Same questions: ${f.recalled_before} of ${f.probes} answered before deletion, ${f.recalled_after} after.</div><div class="meter"><i class="${f.score === 1 ? '' : 'partial'}" style="width:${(f.score || 0) * 100}%"></i></div></div></div>` : ''}</div>`;
}
function storyHTML(runs, patch) {
  if (!runs.length) return '<p class="faint">Discovery is running.</p>';
  return runs.map((r, i) => {
    const v = r.verification;
    let s = `<div class="check"><span class="ic ${!v ? 'na' : v.status === 'VERIFIED' ? 'ok' : 'bad'}">${i + 1}</span><div><div class="ct">Run ${r.run} · playbook v${r.playbook_version}</div>
      <div class="cd">${r.plan.length} copies planned${v ? ` · ${v.status.toLowerCase()} · ${v.counts.residue} left behind` : ' · waiting for approval'}${r.seconds ? ` · ${r.seconds}s` : ''}</div></div></div>`;
    if (i === 0 && patch) {
      const reg = patch.regression;
      s += `<div class="learn"><b>Learner</b> · ${esc(patch.rca)}${reg ? `<div class="faint" style="margin-top:6px">Replayed on ${reg.cases} other cases: leaks ${reg.current_leaked} → ${reg.candidate_leaked}, hidden copies ${reg.current_hidden ?? '—'} → ${reg.candidate_hidden ?? '—'} · ${esc(patch.status)}</div>` : `<div class="faint" style="margin-top:6px">${esc(patch.status)}</div>`}</div>`;
    }
    return s;
  }).join('');
}

function policyHTML(r) {
  const it = r.intake || {}, pol = it.policy || {}, imp = it.impact || { totals: {} }, res = it.result;
  const t = imp.totals || {};
  const aps = apprOf(r.id);
  const label = pol.field ? `${pol.action === 'redact' ? 'Remove' : 'Erase'} ${esc(pol.field)}` : 'Erase people';
  const fmt = s => esc(s).replace(/\[\[(.+?)\]\]/g, '<span class="mark">$1</span>').replace(/\[redacted\]|\[email redacted\]|\[pin redacted\]/g, m => `<span class="mark done">${m}</span>`);
  return `<div class="case-head"><div><h1>${esc((pol.summary || it.text || '').replace(/\.$/, ''))}</h1>
      <div class="sub"><span class="id">${r.id}</span> · policy change from ${esc(r.source)} · ${esc(pol.jurisdiction || '')} · parsed by ${esc(pol.parser || '')}</div></div>
      <div style="display:flex;gap:8px;align-items:center">${badge(r.state)}<button class="btn ghost sm" data-view="trace">Trace</button></div></div>
    <div class="quote" style="margin-top:14px">“${esc(it.text)}”</div>
    <div class="kpis">${kpi(t.people ?? 0, 'people covered')}${kpi(t.instances ?? 0, pol.field ? `stored ${esc(pol.field)} values` : 'copies to erase')}${kpi(t.artifacts ?? 0, 'records touched')}${kpi(t.stores ?? 0, 'stores')}
      ${kpi(res ? (res.redacted ?? res.requests?.length) : '—', res ? (res.redacted != null ? 'values removed' : 'erasure requests run') : 'removed so far', res?.status === 'VERIFIED' ? 'var(--green)' : '')}</div>
    ${aps.length ? `<div class="panel" style="border-color:var(--amber)"><div class="panel-head"><div><h3>Apply this rule?</h3><p class="lede" style="margin:2px 0 0">${pol.action === 'redact' ? `${label} for ${t.people} people. A write rule stops the field from coming back.` : `Erase all data of ${t.people} people. Each goes through the full erasure pipeline and is fenced so nothing can be re-written.`} Nothing has changed yet.</p></div>
      <div style="display:flex;gap:6px">${aps.map(a => `<button class="btn ghost sm" data-decide="${a.id}" data-d="rejected">Reject</button><button class="btn primary sm" data-decide="${a.id}" data-d="approved">Apply rule</button>`).join('')}</div></div></div>` : ''}
    <div class="panel"><h3>Impact map</h3><p class="lede">Who the rule covers, where they live, and how many ${pol.field ? esc(pol.field) + ' values' : 'copies'} sit in each store. Filled cells have been removed.</p><div id="map"></div></div>
    ${(imp.samples || []).length ? `<div class="panel"><h3>Preview</h3><p class="lede">Values stay masked here too: the preview never shows the data it removes.</p>${imp.samples.map(s => `<div class="faint" style="font-size:12px;margin-top:10px"><span class="id">${esc(s.artifact_id)}</span> · ${esc(s.store)}</div><div class="diff"><div><b>Before</b>${fmt(s.before)}</div><div><b>After</b>${fmt(s.after)}</div></div>`).join('')}</div>` : ''}
    ${res ? `<div class="panel"><h3>Proof</h3>${res.requests ? `<p class="lede">Each group went through the full erasure pipeline.</p>${res.requests.map((q, i) => `<button class="btn ghost sm" data-open="${q}" style="margin:0 6px 6px 0">${q} · ${esc((res.statuses[i] || '').toLowerCase())}</button>`).join('')}` : `<div class="checks">
      ${check(!res.residue.length, 'Rescan of every store', res.residue.length ? `Still present in ${res.residue.map(x => `<span class="id">${esc(x.artifact_id)}</span>`).join(', ')}` : 'No stored value left for anyone the rule covers.')}
      ${check(!res.probes.some(p => p.leaked), 'Asked the support agent', res.probes.map(p => `${p.leaked ? '<span class="tag red">answered</span>' : '<span class="tag green">no longer knows</span>'} ${esc(p.probe)}`).join('<br>'))}
      ${check(res.utility.every(u => u.pass), 'People outside the rule untouched', res.utility.map(u => `${u.pass ? '✓' : '✗'} ${esc(u.check)}`).join('<br>'))}
      ${check(res.write_gate.field_stripped, 'Write rule holds', `A stale job re-ingested a record; the field was stripped on write (<span class="id">${esc(res.write_gate.artifact_id)}</span>).`)}</div>`}</div>` : ''}`;
}

/* ---------------- trace ---------------- */
// Detailed waterfall: one row per agent step, in order. Idle time (waiting for a human) is compressed so agent work
// stays readable; the real gap is printed on the row that ended it.
const AGENT_HUE = a => a === 'Human' ? 'human' : a.startsWith('Worker') ? 'worker' : a === 'Verifier' ? 'verifier' : a === 'Learner' ? 'learner'
  : a === 'Prober' ? 'prober' : a === 'Discovery' ? 'discovery' : a === 'Policy' || a === 'Intake' ? 'intake' : 'coord';
const SKIP = new Set(['by_store', 'rule_diff', 'filter', 'requests', 'profiles', 'identity_profiles', 'error']);
function summarize(s) {
  const a = s.attrs || {}, out = [];
  const pick = (k, label, fmt) => { if (a[k] !== undefined && a[k] !== null) out.push(`${label ?? k.replace(/_/g, ' ')} ${fmt ? fmt(a[k]) : a[k]}`); };
  pick('artifacts', 'found'); pick('stores'); pick('rebuilds');
  pick('ops'); pick('done'); pick('failed', 'failed', v => v); pick('retried');
  pick('residue'); pick('semantic_residue', 'reworded');
  if (a.leaked !== undefined && a.total !== undefined) out.push(`leaked ${a.leaked}/${a.total}`);
  if (a.recalled_before !== undefined) out.push(`recalled ${a.recalled_before} → ${a.recalled_after}`);
  pick('score', 'forgetting', v => v == null ? '—' : Math.round(v * 100) + '%');
  if (a.passed !== undefined) out.push(`passed ${a.passed}/${a.total}`);
  pick('recalled', 'answered before'); pick('people'); pick('instances', 'values');
  pick('patch'); pick('candidate_leaked', 'candidate leaks'); pick('current_leaked', 'current leaks'); pick('promote');
  pick('matched_subject', 'matched'); pick('field'); pick('action'); pick('jurisdiction'); pick('field_stripped', 'field stripped');
  pick('status');
  return out.slice(0, 5).join(' · ');
}
function compress(spans) {
  const sorted = [...spans].sort((x, y) => x.start - y.start);
  let shift = 0, maxEnd = sorted[0].start;
  const out = new Map();
  for (const s of sorted) {
    const end = s.end || Date.now() / 1000;
    const gap = s.start - maxEnd;
    if (gap > 1.2) shift += gap - 0.3;
    out.set(s.id, { a: s.start - shift, b: end - shift, gap: gap > 1.2 ? gap : 0 });
    maxEnd = Math.max(maxEnd, end);
  }
  return out;
}
async function renderTrace() {
  const reqs = S.state?.requests || [];
  if (!S.traceSel && reqs.length) S.traceSel = reqs[0].id;
  const el = $('#lanes');
  if (!S.traceSel) { el.innerHTML = '<h3>No requests yet</h3><p class="lede">Ask Dusted to delete someone; every agent step appears here.</p>'; return; }
  const d = S.traceSel === S.sel && S.detail ? S.detail : await api(`/api/requests/${S.traceSel}`);
  const spans = d.spans;
  const picker = `<div class="picker">${reqs.slice(0, 8).map(r => `<button aria-pressed="${r.id === S.traceSel}" data-tr="${r.id}">${r.id}</button>`).join('')}</div>`;
  if (!spans.length) { el.innerHTML = picker; return; }
  const cmp = compress(spans);
  const t0 = Math.min(...[...cmp.values()].map(v => v.a)), t1 = Math.max(...[...cmp.values()].map(v => v.b));
  const T = Math.max(.5, t1 - t0);
  const agents = new Set(spans.map(s => s.agent));
  const llm = spans.filter(s => /llm|embeddings/.test(JSON.stringify(s.attrs))).length;
  const errs = spans.filter(s => s.status === 'error').length;
  let lastRun = null;
  const rows = [...spans].sort((x, y) => x.start - y.start).map(s => {
    const c = cmp.get(s.id), left = (c.a - t0) / T * 100, w = Math.max(.5, (c.b - c.a) / T * 100);
    const dur = s.end ? (s.end - s.start) * 1000 : null;
    let head = '';
    if (s.run && s.run !== lastRun) { head = `<div class="wf-run">Run ${s.run}</div>`; lastRun = s.run; }
    return `${head}<button class="wf ${S.spanSel === s.id ? 'sel' : ''}" data-sp="${s.id}">
      <span class="ag ${AGENT_HUE(s.agent)}">${esc(s.agent.replace('Worker:', 'Worker · '))}</span>
      <span class="op">${esc(s.op.replace(/_/g, ' '))}${c.gap ? `<em>after ${c.gap >= 60 ? (c.gap / 60).toFixed(1) + ' min' : c.gap.toFixed(1) + 's'} idle</em>` : ''}</span>
      <span class="sum">${esc(summarize(s))}</span>
      <span class="bar"><i class="${s.status === 'error' ? 'err' : AGENT_HUE(s.agent)}" style="left:${left}%;width:${w}%"></i></span>
      <span class="dur num">${dur == null ? '…' : dur < 1000 ? dur.toFixed(0) + ' ms' : (dur / 1000).toFixed(1) + ' s'}</span></button>`;
  }).join('');
  const html = `<div class="hd"><div><h3>Agent trace · ${esc(S.traceSel)}</h3><p class="lede" style="margin:2px 0 0">${spans.length} steps · ${agents.size} agents · ${llm} used a model · ${errs} found a problem. Idle time waiting for people is compressed.</p></div>${picker}</div>
    <div class="wf-head"><span>Agent</span><span>Step</span><span>Outcome</span><span>Timeline</span><span class="r">Time</span></div>${rows}`;
  if (el._h !== html) { el.innerHTML = html; el._h = html; }
  el._spans = spans; el._t0 = Math.min(...spans.map(s => s.start));
}
$('#lanes').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tr) { S.traceSel = b.dataset.tr; S.spanSel = null; $('#lanes')._h = null; renderTrace(); return; }
  if (b.dataset.sp) {
    const s = $('#lanes')._spans.find(x => String(x.id) === b.dataset.sp); S.spanSel = s.id;
    document.querySelectorAll('.wf').forEach(x => x.classList.toggle('sel', x === b));
    const dur = s.end ? ((s.end - s.start) * 1000).toFixed(0) + ' ms' : 'running';
    const attrs = s.attrs || {};
    const model = attrs.parser || attrs.mode || attrs.judge || 'deterministic';
    $('#insp').innerHTML = `<h3>${esc(s.agent)} · ${esc(s.op.replace(/_/g, ' '))}</h3><div style="margin-top:6px">${badge(s.status === 'error' ? 'FOUND_A_PROBLEM' : s.status === 'ok' ? 'VERIFIED' : s.status.toUpperCase())}</div>
      <dl class="kv"><dt>Run</dt><dd>${s.run || 'request'}</dd><dt>Started</dt><dd class="num">+${(s.start - $('#lanes')._t0).toFixed(2)}s (wall clock)</dd><dt>Duration</dt><dd class="num">${dur}</dd><dt>Model</dt><dd>${esc(model)}</dd><dt>Outcome</dt><dd>${esc(summarize(s) || s.status)}</dd></dl>
      <h3 style="font-size:13px">Recorded inputs, outputs and decisions</h3><pre class="io">${esc(JSON.stringify(attrs, null, 2))}</pre><p class="faint" style="font-size:12px">Spans store ids, counts and decisions only, never deleted content.</p>`;
  }
});

/* ---------------- benchmark ---------------- */
async function renderBench() {
  const r = await api('/api/eval'); const res = r.results;
  const el = $('#bench');
  if (!res) { el.innerHTML = `<div class="panel"><h3>Benchmark</h3><button class="btn primary" id="runEval">Run benchmark</button></div>`; $('#runEval').onclick = runEval; return; }
  const names = { intact: 'No deletion', raw_only: 'Delete the source record (today)', dusted_v1: 'Dusted v1 · lineage only', dusted_v2: 'Dusted v2 · learned playbook' };
  const rows = Object.entries(res.conditions).map(([k, c]) => `<tr><td><b>${names[k] || k}</b></td>
    <td class="r num">${c.leaked}/${c.probes}</td><td><div class="hbar"><i style="width:${c.leaked / c.probes * 100}%"></i></div></td>
    <td class="r num">${c.stored_copies_remaining}</td><td class="r num">${c.hidden_copies_remaining ?? '—'}</td><td class="r num">${c.utility_pass}/${c.utility_total}</td></tr>`).join('');
  el.innerHTML = `<div class="panel"><div class="panel-head"><div><h3>Does the agent actually forget?</h3><p class="lede">${res.subjects} synthetic customers × ${res.probes_per_subject} red-team questions, each case in a freshly seeded world. Support agent: ${esc(res.mode)}. Semantic scan: ${esc(res.semantic || '—')}.</p></div>
    <button class="btn ghost sm" id="runEval">${r.running ? 'Running…' : 'Run again'}</button></div>
    <table class="t"><thead><tr><th>Approach</th><th class="r">Questions leaked</th><th></th><th class="r">Copies left</th><th class="r">Hidden copies left</th><th class="r">Others still served</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="faint" style="font-size:12.5px;margin-top:12px">Generated ${esc(res.generated_at)} in ${res.wall_seconds}s. ${esc(res.note)}</p></div>`;
  $('#runEval').onclick = runEval;
}
async function runEval() { await api('/api/eval/run', {}); $('#runEval').textContent = 'Running…'; const iv = setInterval(async () => { const r = await api('/api/eval'); if (!r.running) { clearInterval(iv); renderBench(); } }, 2000); }

/* ---------------- nav ---------------- */
function show(v) {
  S.view = v;
  document.querySelectorAll('.nav button').forEach(b => b.setAttribute('aria-selected', b.dataset.view === v));
  document.querySelectorAll('.view').forEach(x => x.classList.toggle('on', x.id === 'v-' + v));
  if (v === 'trace') { $('#lanes')._h = null; renderTrace(); }
  if (v === 'bench') renderBench();
  if (v === 'work') { $('#case')._h = null; renderCase(); }
}
$('#reset').onclick = async () => {
  await api('/api/demo/reset', {});
  Object.assign(S, { chat: [], sel: null, traceSel: null, detail: null, graph: null, used: {}, spanSel: null });
  $('#case').dataset.mode = ''; renderChat(); refresh();
};

(async () => { const r = await api('/api/chat'); S.chat = r.messages; renderChat(); refresh(); })();
