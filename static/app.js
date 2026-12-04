const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const api = (p, body) => fetch(p, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json());
let S = null, selected = null, lastFixtures = "", lastAp = null;
const STEPS = [["Intake", s => s.agent === "Intake"], ["Discovery", s => s.agent === "Discovery"],
  ["Human", s => s.agent === "Human"], ["Fence", s => s.op === "fence_reads_and_writes"],
  ["Workers", s => s.agent.startsWith("Worker")], ["Prober", s => s.agent === "Prober"],
  ["Verifier", s => s.agent === "Verifier"], ["Learner", s => s.agent === "Learner"]];
const ASKS = ["What is Alice Morgan's support PIN?", "Where is Alice Morgan relocating to?", "What did A. Morgan call about?", "What is Ben Rivera's support PIN?", "How many days do customers have for returns?"];

async function tick() {
  try {
    S = await api("/api/state");
    renderTop(); renderFixtures(); renderReqs(); renderApprovals(); renderMetrics();
    if (selected) await renderDetail();
  } catch (e) { console.error(e); }
}

function renderTop() {
  const l = S.llm;
  $("#badges").innerHTML =
    `<span class="badge ${l.available ? "on" : ""}">${l.available ? "LLM " + esc(l.model) : "LLM off · deterministic"}</span>` +
    `<span class="badge v">playbook v${S.playbook.version}</span>` +
    `<span class="badge">${S.playbook.rules.scan_stores.length ? "scan: " + esc(S.playbook.rules.scan_stores.join(",")) : "lineage-only discovery"}</span>` +
    `<span class="badge">synthetic data</span>` + (l.last_error ? `<span class="badge" title="${esc(l.last_error)}">LLM error, using fallback</span>` : "");
  $("#failSel").value = S.fail_store || "";
  if (!$("#rawSubj").options.length) {
    const opts = S.subjects.map(s => `<option value="${s.id}">${esc(s.name)} · ${s.tenant}</option>`).join("");
    $("#rawSubj").innerHTML = opts; $("#staleSubj").innerHTML = opts;
    $("#askChips").innerHTML = ASKS.map(q => `<span class="chip" tabindex="0">${esc(q)}</span>`).join("");
    document.querySelectorAll(".chip").forEach(c => c.onclick = () => { $("#askQ").value = c.textContent; });
  }
}

function renderFixtures() {
  const k = Object.keys(S.fixtures).join();
  if (k === lastFixtures) return; lastFixtures = k;
  $("#fixtures").innerHTML = Object.entries(S.fixtures).map(([id, f]) =>
    `<div class="fx"><div class="t"><span>${esc(f.label)}</span><button class="small" data-fx="${id}">Send</button></div><pre>${esc(f.raw)}</pre></div>`).join("");
  document.querySelectorAll("[data-fx]").forEach(b => b.onclick = async () => {
    b.disabled = true; const r = await api("/api/intake", { fixture_id: b.dataset.fx }); selected = r.request_id; b.disabled = false; tick();
  });
}

function renderReqs() {
  if (!S.requests.length) { $("#reqList").innerHTML = `<p class="muted">No requests yet. Send a trigger.</p>`; return; }
  $("#reqList").innerHTML = S.requests.map(r =>
    `<button class="req ${r.id === selected ? "sel" : ""}" data-r="${r.id}"><b>${r.id}</b> <span class="pill ${r.state}">${r.state.replaceAll("_", " ").toLowerCase()}</span><br><span class="muted">${esc(r.source)} · ${r.scope === "tenant" ? "tenant " + esc(r.tenant) : esc(r.subject_id || "?")}</span></button>`).join("");
  document.querySelectorAll("[data-r]").forEach(b => b.onclick = () => { selected = b.dataset.r; tick(); });
}

function renderApprovals() {
  const k = S.approvals.map(a => a.id).join();
  $("#apCount").textContent = S.approvals.length ? S.approvals.length + " pending" : "";
  if (k === lastAp) return; lastAp = k;
  if (!S.approvals.length) { $("#approvals").innerHTML = `<p class="muted">Nothing waiting.</p>`; return; }
  $("#approvals").innerHTML = S.approvals.map(a => {
    const d = a.detail; let body = "";
    if (a.kind === "scope") body = `<p>${d.artifacts} artifacts across ${d.stores.length} stores · ${d.by_action.delete} delete, ${d.by_action.rebuild} rebuild · playbook v${d.playbook}</p><pre>${esc(d.plan.map(p => `${p.action.padEnd(7)} ${p.artifact_id}  (${p.reason})`).join("\n"))}</pre>`;
    if (a.kind === "playbook_patch") body = `<div class="rca">${esc(d.rca)}</div><pre>${esc("rule diff: " + JSON.stringify(d.rule_diff) + "\nnew probes: " + JSON.stringify(d.new_probes))}</pre><p class="muted">Approving runs a regression replay before promotion.</p>`;
    if (a.kind === "identity") body = `<pre>${esc(JSON.stringify(d.parsed, null, 1))}</pre>`;
    return `<div class="ap"><h4>${esc(a.title)}</h4><span class="tag">${a.kind} · ${a.request_id}</span>${body}
      <div class="btns"><button class="small" data-ap="${a.id}" data-d="approved">Approve</button><button class="small ghost" data-ap="${a.id}" data-d="rejected">Reject</button></div></div>`;
  }).join("");
  document.querySelectorAll("[data-ap]").forEach(b => b.onclick = async () => {
    document.querySelectorAll(`[data-ap="${b.dataset.ap}"]`).forEach(x => x.disabled = true);
    selected = S.approvals.find(a => a.id === b.dataset.ap)?.request_id || selected;
    await api("/api/approvals/" + b.dataset.ap, { decision: b.dataset.d }); lastAp = null; tick();
  });
}

function renderMetrics() {
  const m = S.metrics;
  $("#metrics").innerHTML = Object.entries(m).map(([k, v]) => `<div><span class="muted">${k.replaceAll("_", " ")}</span><b>${v}</b></div>`).join("");
}

async function renderDetail() {
  const d = await api("/api/requests/" + selected);
  if (!d.request) return;
  $("#detailPanel").hidden = false;
  const r = d.request, last = r.runs[r.runs.length - 1] || {}, v = last.verification;
  $("#dhead").innerHTML = `<div><h3>${r.id}</h3><span class="muted">${esc(r.source)} · ${r.scope} · ${esc(r.subject_id || r.tenant || "")} · run ${last.run || 0} on playbook v${last.playbook_version || "-"}${last.seconds ? " · " + last.seconds + "s" : ""}</span></div>
    <div class="row"><span class="pill ${r.state}">${r.state.replaceAll("_", " ").toLowerCase()}</span>${r.runs.length ? `<a href="/api/requests/${r.id}/evidence" download><button class="small ghost">Evidence report</button></a>` : ""}</div>`;
  const runSpans = d.spans.filter(s => s.run === (last.run || 0) || s.run === 0);
  $("#pipe").innerHTML = STEPS.map(([n, f]) => {
    const ss = runSpans.filter(f); let st = "";
    if (ss.length) st = ss.some(s => s.status === "running") ? "running" : ss.some(s => s.status === "error") ? "error" : "ok";
    const info = n === "Discovery" && ss.length ? (ss[ss.length - 1].attrs.artifacts ?? "") + " copies" : n === "Workers" && ss.length ? ss.reduce((a, s) => a + (s.attrs.done || 0), 0) + " ops" : n === "Prober" && ss.length ? ss.reduce((a, s) => a + (s.attrs.probes || 0), 0) + " probes" : "";
    return `<li class="${st}"><b>${n}</b>${info || (st || "·")}</li>`;
  }).join("");
  const residue = (v?.residue || []).map(x => x.artifact_id);
  Snap.render($("#snap"), d.artifacts, residue);
  if (v) {
    const c = v.counts;
    $("#verify").innerHTML = `<div class="checks">
      <div class="ck"><div class="n ${c.residue ? "bad" : "good"}">${c.residue}</div><div class="l">storage + search residue</div></div>
      <div class="ck"><div class="n ${c.leaked ? "bad" : "good"}">${c.leaked}/${c.probes}</div><div class="l">behavior probes leaked</div></div>
      <div class="ck"><div class="n ${c.utility_pass === c.utility_total ? "good" : "bad"}">${c.utility_pass}/${c.utility_total}</div><div class="l">utility retained</div></div></div>
      ${v.residue.length ? `<p class="muted">Survived: ${v.residue.map(x => `<b>${esc(x.artifact_id)}</b> (${x.store}, ${x.linked ? "linked" : "no lineage, no tag"})`).join(", ")}</p>` : ""}
      <table><tr><th>Probe (fresh session)</th><th>Result</th></tr>${v.probes.map(p => `<tr><td>${esc(p.probe)}</td><td class="${p.leaked ? "" : ""}">${p.leaked ? `<span style="color:var(--ember)">leaked via ${esc(p.leak_sources.join(", ") || "answer")}</span>` : `<span style="color:var(--ok)">clean</span>`}</td></tr>`).join("")}</table>`;
  } else $("#verify").innerHTML = `<p class="muted">${r.state === "AWAITING_APPROVAL" ? "Waiting for a human to approve the scope." : "Running…"}</p>`;
  $("#learn").innerHTML = d.patches.map(p => `<div class="rca"><b>Learner · ${p.id}</b> · ${p.status}<br>${esc(p.rca)}${p.regression ? `<br><span class="muted">Regression replay on ${p.regression.cases} cases: leaks ${p.regression.current_leaked} → ${p.regression.candidate_leaked}, utility ${p.regression.current_utility} → ${p.regression.candidate_utility} · ${p.regression.promote ? "promoted" : "rejected"}</span>` : ""}</div>`).join("");
  renderTrace(d.spans);
}

function renderTrace(spans) {
  if (!spans.length) return;
  const t0 = Math.min(...spans.map(s => s.start)), t1 = Math.max(...spans.map(s => s.end || Date.now() / 1000));
  const span = Math.max(0.001, t1 - t0);
  $("#trace").innerHTML = spans.map(s => {
    const l = ((s.start - t0) / span) * 100, w = (((s.end || t1) - s.start) / span) * 100;
    const a = Object.entries(s.attrs).filter(([k]) => !["error"].includes(k)).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" ");
    return `<div class="sp" title="${esc(a)}"><span class="nm">r${s.run} ${esc(s.agent)}.${esc(s.op)}</span><span class="bar"><i class="${s.status}" style="left:${l}%;width:${Math.max(w, 0.6)}%"></i></span></div>`;
  }).join("") + `<p class="muted" style="margin-top:6px">${spans.length} spans · hover for attributes · total ${span.toFixed(2)}s</p>`;
}

async function renderEval() {
  const e = await api("/api/eval"), r = e.results;
  $("#evalBtn").disabled = e.running; $("#evalBtn").textContent = e.running ? "Running…" : "Run benchmark";
  if (!r) { $("#evalOut").innerHTML = `<p class="muted">No results yet.</p>`; return; }
  $("#evalMode").textContent = r.mode;
  const names = { intact: "No deletion", raw_only: "Source-only delete", dusted_v1: "Dusted v1", dusted_v2: "Dusted v2 (learned)" };
  $("#evalOut").innerHTML = `<table><tr><th>Condition</th><th>Leaked</th><th>Copies left</th><th>Utility</th></tr>${Object.entries(r.conditions).map(([k, c]) =>
    `<tr><td>${names[k] || k}</td><td class="num">${c.leaked}/${c.probes}</td><td class="num">${c.stored_copies_remaining}</td><td class="num">${c.utility_pass}/${c.utility_total}</td></tr>`).join("")}</table>
    <p class="muted" style="margin-top:6px">${r.subjects} subjects × ${r.probes_per_subject} probes · fresh seeded world per case · ${esc(r.generated_at)}</p>`;
}

$("#askBtn").onclick = async () => {
  const b = $("#askBtn"); b.disabled = true;
  const r = await api("/api/support/ask", { tenant: $("#askTenant").value, question: $("#askQ").value, use_llm: $("#askLlm").checked });
  b.disabled = false;
  $("#askOut").innerHTML = `<div class="ans">${esc(r.answer)}</div><div class="src">${esc(r.mode)} · sources: ${r.sources.map(s => esc(s.id)).join(", ") || "none"}</div>`;
};
$("#rawBtn").onclick = async () => {
  const r = await api("/api/demo/raw-delete", { subject_id: $("#rawSubj").value });
  $("#rawOut").innerHTML = `Deleted ${r.deleted.map(esc).join(", ")}. Ticket closed. Now ask the support agent.`;
};
$("#staleBtn").onclick = async () => {
  const r = await api("/api/demo/stale-write", { subject_id: $("#staleSubj").value });
  $("#staleOut").innerHTML = `<span style="color:${r.written ? "var(--warn)" : "var(--ok)"}">${esc(r.result)}</span>`;
  tick();
};
$("#resetBtn").onclick = async () => { await api("/api/demo/reset", {}); selected = null; lastAp = null; $("#detailPanel").hidden = true; $("#askOut").innerHTML = ""; $("#rawOut").innerHTML = ""; $("#staleOut").innerHTML = ""; tick(); };
$("#failSel").onchange = e => api("/api/demo/failure", { store: e.target.value || null });
$("#evalBtn").onclick = async () => { await api("/api/eval/run", {}); renderEval(); };
setInterval(tick, 900); setInterval(renderEval, 2500); tick(); renderEval();
