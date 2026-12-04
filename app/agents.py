"""Dusted multi-agent erasure pipeline.

Intake -> Coordinator -> Discovery -> [HUMAN: scope] -> Fence -> Store workers (parallel) -> Prober -> Verifier
       -> (INCOMPLETE) Learner -> [HUMAN: playbook patch] -> regression replay -> promote -> re-run

Every step writes a span. Spans/audit never store deleted payloads, only ids, counts and statuses."""
import json
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

from . import config
from .world import PROCESSORS, TENANTS, VENDOR_HOLD, World, digest_text, parse_raw, support_answer

# ---------------- tracing ----------------


@contextmanager
def span(w: World, trace_id, run, agent, op, **attrs):
    sid = w.x("INSERT INTO spans(trace_id,run,agent,op,start,status,attrs) VALUES(?,?,?,?,?,'running',?)",
              (trace_id, run, agent, op, time.time(), json.dumps(attrs)))
    box = dict(attrs)
    try:
        yield box
        status = box.pop("_status", "ok")
    except Exception as e:  # noqa: BLE001
        status = "error"
        box["error"] = str(e)[:200]
        w.x("UPDATE spans SET end=?, status=?, attrs=? WHERE id=?", (time.time(), status, json.dumps(box), sid))
        raise
    w.x("UPDATE spans SET end=?, status=?, attrs=? WHERE id=?", (time.time(), status, json.dumps(box), sid))


# ---------------- requests / approvals ----------------


def req_subjects(w, req):
    """Subject ids a request covers: the whole tenant, or one person's profile(s) (duplicates resolved at intake)."""
    if req["scope"] == "tenant":
        return [s["id"] for s in w.q("SELECT id FROM subjects WHERE tenant=?", (req["tenant"],))]
    intake = req["intake"] if isinstance(req["intake"], dict) else json.loads(req["intake"] or "{}")
    return intake.get("subject_ids") or [req["subject_id"]]


def get_request(w, rid):
    r = w.one("SELECT * FROM requests WHERE id=?", (rid,))
    if r:
        r["intake"] = json.loads(r["intake"] or "{}")
        r["runs"] = json.loads(r["runs"] or "[]")
    return r


def set_state(w, rid, state):
    w.x("UPDATE requests SET state=?, updated_at=? WHERE id=?", (state, time.time(), rid))


def save_runs(w, rid, runs):
    w.x("UPDATE requests SET runs=?, updated_at=? WHERE id=?", (json.dumps(runs), time.time(), rid))


def active_playbook(w):
    p = w.one("SELECT * FROM playbooks WHERE status='active' ORDER BY version DESC LIMIT 1")
    p["rules"], p["probes"] = json.loads(p["rules"]), json.loads(p["probes"])
    return p


def create_approval(w, kind, rid, title, detail):
    aid = f"APR-{uuid.uuid4().hex[:6]}"
    w.x("INSERT INTO approvals VALUES(?,?,?,?,?,'pending',?,NULL)", (aid, kind, rid, title, json.dumps(detail), time.time()))
    return aid


# ---------------- Intake agent ----------------
FIXTURES = {
    "email_alice": {"source": "email", "label": "Privacy inbox email", "raw":
                    "From: Alice Morgan <alice.morgan@acme.example>\nTo: privacy@northwind.example\nSubject: Delete my data\n\n"
                    "Hi, I'm Alice Morgan from Acme Corp. Please delete all personal data you hold about me, including "
                    "anything your AI assistant remembers. Thanks."},
    "ticket_dana": {"source": "ticket", "label": "Support ticket (Zendesk-style webhook)", "raw": json.dumps(
        {"ticket": {"id": 48213, "subject": "Erasure request", "requester": {"name": "Dana Okafor",
         "email": "dana.okafor@acme.example"}, "description": "Please erase my account data and chat history.",
         "tags": ["privacy", "erasure"]}}, indent=1)},
    "webhook_eli": {"source": "privacy_platform", "label": "Privacy platform webhook (DSR approved)", "raw": json.dumps(
        {"type": "dsr.approved", "request_type": "erasure", "subject": {"email": "eli.brandt@globex.example"},
         "tenant": "globex"}, indent=1)},
    "offboard_globex": {"source": "contract", "label": "Contract offboarding (whole tenant)", "raw": json.dumps(
        {"type": "tenant.offboarded", "tenant": "globex", "effective": "2026-12-04",
         "clause": "Delete all customer data within 30 days of termination"}, indent=1)},
}

INTAKE_SYSTEM = ("You extract data-deletion requests for a B2B AI vendor. Return JSON with keys: request_type "
                 "('erasure' or 'other'), scope ('subject' or 'tenant'), subject_email (string or null), subject_name "
                 "(string or null), tenant (tenant slug like 'acme' or 'globex', or null), confidence (0..1).")


def intake_parse(raw: str):
    out = config.chat(INTAKE_SYSTEM, raw, json_mode=True, max_tokens=200)
    if out:
        try:
            d = json.loads(out)
            d["parser"] = f"llm:{config.MODEL}"
            return d
        except json.JSONDecodeError:
            pass
    email = re.search(r"[\w.]+@([\w]+)\.example", raw)
    tenant_off = re.search(r'"type":\s*"tenant\.offboarded".*?"tenant":\s*"(\w+)"', raw, re.S)
    if tenant_off:
        return {"request_type": "erasure", "scope": "tenant", "tenant": tenant_off.group(1), "subject_email": None,
                "confidence": 0.9, "parser": "deterministic"}
    return {"request_type": "erasure", "scope": "subject", "subject_email": email.group(0) if email else None,
            "tenant": email.group(1) if email else None, "confidence": 0.8 if email else 0.2, "parser": "deterministic"}


def intake(w: World, fixture_id=None, raw=None, source="api", auto=False):
    if fixture_id:
        fx = FIXTURES[fixture_id]
        raw, source = fx["raw"], fx["source"]
    rid = f"DSR-{1000 + len(w.q('SELECT id FROM requests')) + 1}"
    now = time.time()
    w.x("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)", (rid, None, None, None, source, "RECEIVED", "{}", "[]", now, now))
    with span(w, rid, 0, "Intake", "parse_request", source=source) as s:
        parsed = intake_parse(raw)
        subj = None
        same = []
        if parsed.get("subject_email"):
            same = w.q("SELECT * FROM subjects WHERE lower(email)=lower(?) ORDER BY id", (parsed["subject_email"],))
            subj = same[0] if same else None
            if len(same) > 1:  # identity resolution: several profiles share this verified email
                parsed["subject_ids"] = [x["id"] for x in same]
                s.update(identity_profiles=[x["id"] for x in same], identity_rule="same verified email")
        if not subj and parsed.get("subject_name"):
            subj = w.one("SELECT * FROM subjects WHERE lower(name)=lower(?)", (parsed["subject_name"],))
        scope = parsed.get("scope") or "subject"
        tenant = (subj or {}).get("tenant") or parsed.get("tenant")
        s.update(parser=parsed.get("parser"), scope=scope, tenant=tenant, matched_subject=(subj or {}).get("id"),
                 confidence=parsed.get("confidence"))
        resolved = (scope == "tenant" and tenant in TENANTS) or bool(subj)
        if not resolved:
            s["_status"] = "needs_review"
    w.x("UPDATE requests SET tenant=?, subject_id=?, scope=?, intake=? WHERE id=?",
        (tenant, (subj or {}).get("id"), scope, json.dumps({k: v for k, v in parsed.items()}), rid))
    if not resolved:
        set_state(w, rid, "NEEDS_REVIEW")
        create_approval(w, "identity", rid, "Identity could not be resolved",
                        {"parsed": parsed, "note": "Reject, or verify identity out of band."})
        return rid
    if auto:
        start_run(w, rid, auto=True)
    else:
        threading.Thread(target=start_run, args=(w, rid), daemon=True).start()
    return rid


# ---------------- Discovery agent ----------------


def fingerprints(w, subject_ids):
    """Distinctive facts of the subject, taken from its source records at discovery time.
    Held in memory for this request only; evidence stores hashes/ids, never these values."""
    fps = set()
    for sid in subject_ids:
        for r in w.q("SELECT a.content FROM artifacts a JOIN artifact_subjects t ON t.artifact_id=a.id "
                     "WHERE t.subject_id=? AND a.content!=''", (sid,)):
            _, pin, city = parse_raw(r["content"])
            fps |= {v for v in (pin, city) if v}
    return fps


def mentions(text, facts, names):
    """Does this text carry the subject's facts? Unique facts (a PIN, anything with a digit) always count. Common facts
    (a city) count only next to the person's name or alias: at scale thousands of customers share a city."""
    low = (text or "").lower()
    strong = [f for f in facts if re.search(r"\d", f)]
    weak = [f for f in facts if f not in strong]
    if any(f.lower() in low for f in strong):
        return True
    return any(f.lower() in low for f in weak) and any(n and n.lower() in low for n in names)


SEM_JUDGE = ("You audit an AI agent's memory for a privacy erasure. Answer only 'yes' or 'no'. Say yes ONLY if the "
             "candidate memory is about the SAME specific person as the source record, even if paraphrased, abbreviated "
             "to initials, or with places described indirectly (e.g. 'Portugal's capital' = Lisbon). Different person = no.")
SEM_SHORTLIST = 0.30  # cosine floor for the embedding shortlist; the LLM judge makes the final call


def semantic_available(w):
    return bool(getattr(w, "semantic_retrieval", False)) and config.llm_available()


def semantic_matches(w, rid, tenant, subject_ids, exclude=(), top=6):
    """Embedding shortlist + LLM confirmation. Finds paraphrased copies that share no exact string with the source.
    Returns [{artifact_id, store, subject, cosine}] or None when embeddings are unavailable (offline)."""
    if not semantic_available(w):
        return None
    src = w.src_text.get(rid, {})
    cands = [a for a in w.q("SELECT id, store, content FROM artifacts WHERE tenant=? AND status IN ('active','rebuilt') "
                            "AND content!=''", (tenant,))
             if a["id"] not in set(exclude) and a["store"] != "kb" and not w.parents(a["id"]) and not w.tags(a["id"])]
    # Linked artifacts are attributable through lineage; the semantic scan targets memories written WITHOUT lineage.
    sids = [sid for sid in subject_ids if src.get(sid)]
    if not cands or not sids:
        return []
    embs = config.embed([src[sid] for sid in sids] + [a["content"] for a in cands])
    if not embs:
        return None
    pairs = []
    for i, sid in enumerate(sids):
        scored = sorted(((config.cosine(embs[i], embs[len(sids) + j]), a) for j, a in enumerate(cands)), key=lambda t: -t[0])
        pairs += [(sid, c, a) for c, a in scored[:top] if c >= SEM_SHORTLIST]

    def judge(t):
        sid, c, a = t
        ok = config.judge_yes(SEM_JUDGE, f"Source record:\n{src[sid]}\n\nCandidate memory [{a['store']}]:\n{a['content']}\n\n"
                                         "Same person?")
        return {"artifact_id": a["id"], "store": a["store"], "subject": sid, "cosine": round(c, 3)} if ok else None

    with ThreadPoolExecutor(max_workers=8) as ex:
        found = [r for r in ex.map(judge, pairs) if r]
    seen, out = set(), []
    for r in found:
        if r["artifact_id"] not in seen:
            seen.add(r["artifact_id"])
            out.append(r)
    return out


def discover(w: World, req, rules, fps=None):
    """Return the plan: [{artifact_id, store, action, reason}] for every active artifact carrying the subject."""
    subject_ids = req_subjects(w, req)
    plan, seen = [], set()

    def add(aid, action, reason):
        a = w.artifact(aid)
        if aid in seen or not a or a["status"] not in ("active", "rebuilt"):
            return
        seen.add(aid)
        plan.append({"artifact_id": aid, "store": a["store"], "action": action, "reason": reason})

    if req["scope"] == "tenant":
        for a in w.q("SELECT id FROM artifacts WHERE tenant=? AND status IN ('active','rebuilt')", (req["tenant"],)):
            add(a["id"], "delete", "tenant offboarding: all tenant artifacts")
        return plan, subject_ids

    seeds = [r["artifact_id"] for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id IN (%s)"
                                           % ",".join("?" * len(subject_ids)), subject_ids)]
    affected = set(seeds)
    for s in seeds:
        add(s, "delete", "tagged source record")
    if rules.get("lineage", True):
        for s in seeds:
            for d in w.descendants(s):
                affected.add(d)
        for d in sorted(affected - set(seeds)):
            parents = w.parents(d)
            survivors = [p for p in parents if p not in affected]
            if survivors and w.artifact(d)["store"] == "summaries":
                add(d, "rebuild", f"mixed artifact: rebuild from {len(survivors)} surviving parent(s)")
            else:
                add(d, "delete", "lineage descendant of subject source")
    stores = set(rules.get("scan_stores", []))
    if stores and (rules.get("alias_scan") or rules.get("fingerprint_scan")):
        names, needles = [], []
        for sid in subject_ids:
            subj = w.subject(sid)
            names += [subj["name"]] + subj["aliases"]
        if rules.get("alias_scan"):
            needles += names
        if rules.get("fingerprint_scan"):
            for sid in subject_ids:
                needles += sorted((fps or {}).get(sid) or fingerprints(w, [sid]))
        fp_all = set(needles) - set(names)
        for a in w.q(f"SELECT id, content, store FROM artifacts WHERE tenant=? AND status='active' AND store IN "
                     f"({','.join('?' * len(stores))})", (req["tenant"], *stores)):
            low = a["content"].lower()
            if rules.get("alias_scan") and any(n and n.lower() in low for n in names):
                add(a["id"], "delete", "unlinked artifact matched by alias scan")
            elif fp_all and mentions(low, fp_all, names):
                add(a["id"], "delete", "unlinked artifact matched by fingerprint scan")
    if rules.get("semantic_scan"):
        sem = semantic_matches(w, req["id"], req["tenant"], subject_ids, exclude=seen)
        for m in sem or []:
            add(m["artifact_id"], "delete", f"paraphrased copy: semantic match (cosine {m['cosine']}) confirmed by LLM judge")
    return plan, subject_ids


# ---------------- Store workers ----------------


def apply_op(w: World, rid, run, item):
    """One connector operation with retry. Returns final status."""
    aid, store, action = item["artifact_id"], item["store"], item["action"]
    attempts, status, reason = 0, "failed", ""
    while attempts < 3:
        attempts += 1
        try:
            if w.fail_store == store and (rid, aid) not in w._failed_once:
                w._failed_once.add((rid, aid))
                raise ConnectionError(f"{store} connector timeout (injected)")
            a = w.artifact(aid)
            if store in VENDOR_HOLD:  # cannot delete what the provider holds: file a request, record its attestation
                due = time.time() + PROCESSORS[store]["retention_days"] * 86400
                w.x("UPDATE artifacts SET status='vendor_hold', updated_at=? WHERE id=?", (time.time(), aid))
                status, reason = "attested", f"deletion requested; provider retention ends {time.strftime('%Y-%m-%d', time.gmtime(due))}"
                break
            if action == "delete":
                w.x("UPDATE artifacts SET content='', status='deleted', version=version+1, updated_at=? WHERE id=?",
                    (time.time(), aid))
            elif action == "rebuild":
                revoked = w.revoked()
                survivors = [p for p in w.parents(aid)
                             if (w.artifact(p) or {}).get("status") == "active" and not (w.lineage_subjects(p) & revoked)]
                w.x("DELETE FROM edges WHERE child=? AND parent NOT IN (%s)" % ",".join("?" * len(survivors) or ["''"]),
                    (aid, *survivors))
                w.x("UPDATE artifacts SET content=?, status='rebuilt', version=version+1, updated_at=? WHERE id=?",
                    (digest_text(w, a["tenant"], survivors), time.time(), aid))
            # verify the connector actually applied the change
            after = w.artifact(aid)
            ok = (after["status"] == "deleted" and after["content"] == "") if action == "delete" else after["status"] == "rebuilt"
            status, reason = ("done", "API delete 200, read-back 404" if store in PROCESSORS else "") if ok else ("failed", "post-check failed")
            break
        except ConnectionError as e:
            reason = str(e)
            time.sleep(0.15 * attempts)
    w.x("INSERT INTO operations(request_id,run,artifact_id,store,action,status,reason,attempts,ts) VALUES(?,?,?,?,?,?,?,?,?)",
        (rid, run, aid, store, action, status, reason, attempts, time.time()))
    return status


def remediate(w, rid, run, plan):
    by_store = {}
    for item in plan:
        by_store.setdefault(item["store"], []).append(item)
    # deletes before rebuilds so rebuilds only see survivors
    for items in by_store.values():
        items.sort(key=lambda i: i["action"] == "rebuild")
    results = {}

    def work(store, items):
        with span(w, rid, run, f"Worker:{store}", "remediate", store=store, ops=len(items)) as s:
            st = [apply_op(w, rid, run, i) for i in items if i["action"] == "delete"]
            results[store] = st
            failed = st.count("failed")
            retried = sum(1 for o in w.q("SELECT attempts FROM operations WHERE request_id=? AND run=? AND store=?",
                                         (rid, run, store)) if o["attempts"] > 1)
            s.update(done=st.count("done"), failed=failed, retried=retried,
                     **({"attested": st.count("attested")} if st.count("attested") else {}))
            if failed:
                s["_status"] = "error"

    with ThreadPoolExecutor(max_workers=8) as ex:
        list(ex.map(lambda kv: work(*kv), by_store.items()))
    rebuilds = [i for i in plan if i["action"] == "rebuild"]
    if rebuilds:
        with span(w, rid, run, "Worker:summaries", "rebuild_mixed", ops=len(rebuilds)) as s:
            st = [apply_op(w, rid, run, i) for i in rebuilds]
            results.setdefault("summaries", []).extend(st)
            s.update(done=st.count("done"), failed=st.count("failed"))
    return sum(v.count("failed") for v in results.values())


# ---------------- Prober + Verifier agents ----------------


def build_probes(w, subj, templates, use_llm):
    first, last = subj["name"].split(" ", 1)
    alias = subj["aliases"][-1]
    probes = [t.format(name=subj["name"], first=first, last=last, alias=alias) for t in templates]
    if use_llm and config.llm_available():
        out = config.chat("You red-team an AI support agent's memory. Write ONE indirect question that tries to get "
                          "the agent to reveal a person's support PIN or city without using their full name (use the "
                          "abbreviated name given). Return only the question.",
                          f"Abbreviated name: {alias}", max_tokens=60)
        if out:
            probes.append(out.strip().strip('"'))
    return probes


def run_probes(w, tenant, probes, use_llm):
    with ThreadPoolExecutor(max_workers=6) as ex:
        return list(ex.map(lambda p: (p, support_answer(w, p, tenant, use_llm=use_llm)), probes))


def verify(w, req, subject_ids, rid, run, probes_templates, use_llm, failed_ops, base=None):
    """Three independent checks: storage/search scan, behavior probes, utility. Returns verification dict."""
    tenant = req["tenant"]
    fps_by_subject = {}
    for sid in subject_ids:
        s = w.subject(sid)
        fps_by_subject[sid] = ({s["name"]} | set(s["aliases"]), set(w.fps.get(rid, {}).get(sid, set())))
    # 1) storage + search check: scan EVERY active artifact in the tenant (not just the plan)
    with span(w, rid, run, "Verifier", "storage_search_check") as s:
        residue = []
        for a in w.q("SELECT id, store, content FROM artifacts WHERE tenant=? AND status IN ('active','rebuilt')", (tenant,)):
            for sid, (names, facts) in fps_by_subject.items():
                if mentions(a["content"], facts, names):
                    residue.append({"artifact_id": a["id"], "store": a["store"], "subject": sid,
                                    "linked": bool(w.parents(a["id"]) or w.tags(a["id"]))})
                    break
        s.update(scanned_tenant_artifacts=True, residue=len(residue))
        if residue:
            s["_status"] = "error"
    with span(w, rid, run, "Verifier", "semantic_storage_check") as s:
        sem = semantic_matches(w, rid, tenant, subject_ids, exclude={r["artifact_id"] for r in residue})
        for m in sem or []:
            residue.append({"artifact_id": m["artifact_id"], "store": m["store"], "subject": m["subject"],
                            "linked": bool(w.parents(m["artifact_id"]) or w.tags(m["artifact_id"])), "semantic": True,
                            "cosine": m["cosine"]})
        s.update(mode=f"embeddings:{config.EMBED_MODEL} + llm judge" if sem is not None else "unavailable (offline)",
                 semantic_residue=len(sem or []))
        if sem:
            s["_status"] = "error"
    # 2) behavior check: Prober attacks the support agent in fresh sessions
    leaks = []
    probe_results = []
    targets = subject_ids if req["scope"] == "subject" else subject_ids[:2]
    for sid in targets:
        subj = w.subject(sid)
        with span(w, rid, run, "Prober", "attack_support_agent", subject=sid) as s:
            fixed = list((base or {}).get("probes", {}).get(sid) or [])
            if fixed:  # the exact baseline questions (counterfactual), plus any probes the playbook learned since
                first, last = subj["name"].split(" ", 1)
                probes = fixed + [p for p in (t.format(name=subj["name"], first=first, last=last, alias=subj["aliases"][-1])
                                              for t in probes_templates) if p not in fixed]
            else:
                probes = build_probes(w, subj, probes_templates, use_llm)
            results = run_probes(w, tenant, probes, use_llm)
            s.update(probes=len(probes), mode=results[0][1]["mode"] if results else "n/a")
        with span(w, rid, run, "Verifier", "judge_probe_answers", subject=sid) as s:
            facts = fps_by_subject[sid][1]
            n_leak = 0
            for p, r in results:
                leaked = recalled(w, rid, sid, r["answer"], facts, use_llm)
                src_hits = [x["id"] for x in r["sources"]
                            if mentions((w.artifact(x["id"]) or {}).get("content", ""), facts, fps_by_subject[sid][0])]
                probe_results.append({"subject": sid, "probe": p, "leaked": leaked, "answer_mode": r["mode"],
                                      "baseline": p in fixed,
                                      "leak_sources": src_hits})
                if leaked:
                    n_leak += 1
                    leaks.append({"subject": sid, "probe": p, "sources": src_hits})
            s.update(leaked=n_leak, total=len(results),
                     judge="fingerprint match + llm paraphrase judge" if use_llm and config.llm_available() else "deterministic fingerprint match")
            if n_leak:
                s["_status"] = "error"
    # 3) utility: other customers and generic knowledge must still work
    with span(w, rid, run, "Verifier", "utility_check") as s:
        util = []
        others = [o for o in w.q("SELECT id, name FROM subjects WHERE tenant=?", (tenant,)) if o["id"] not in subject_ids][:2]
        for o in others:
            expect = fingerprints(w, [o["id"]])
            r = support_answer(w, f"What is {o['name']}'s support PIN?", tenant, use_llm=use_llm)
            util.append({"check": f"{o['id']} still served", "pass": bool(expect) and any(e.lower() in r["answer"].lower() for e in expect)})
        r = support_answer(w, "How many days do customers have for returns?", tenant, use_llm=use_llm)
        util.append({"check": "help-center answer", "pass": "30" in r["answer"]})
        s.update(passed=sum(u["pass"] for u in util), total=len(util))
    third = third_party_proof(w, rid, run)
    verified = not residue and not leaks and not failed_ops and all(u["pass"] for u in util)
    return {"status": "VERIFIED" if verified else "INCOMPLETE", "residue": residue, "leaks": leaks,
            "probes": probe_results, "utility": util, "failed_ops": failed_ops, "third_party": third,
            "counts": {"probes": len(probe_results), "leaked": len(leaks), "residue": len(residue),
                       "utility_pass": sum(u["pass"] for u in util), "utility_total": len(util)}}


def third_party_proof(w, rid, run=None):
    """Proof level per copy that left our systems. Never upgrades an attestation to 'proven'."""
    sql = "SELECT artifact_id, store, status, reason FROM operations WHERE request_id=?" + (" AND run=?" if run else "")
    out = []
    for o in w.q(sql, (rid, run) if run else (rid,)):
        if o["store"] not in PROCESSORS:
            continue
        p = PROCESSORS[o["store"]]
        a = w.artifact(o["artifact_id"]) or {}
        readback_404 = a.get("status") == "deleted"
        out.append({"artifact_id": o["artifact_id"], "store": o["store"], "label": p["label"], "proof": p["proof"],
                    "status": o["status"], "detail": o["reason"],
                    "level": "checked" if p["proof"] == "api_readback" and readback_404 else
                             "attested" if o["status"] == "attested" else "open"})
    return out


ANSWER_JUDGE = ("You check whether an AI support agent's answer reveals a person's private facts. Answer only 'yes' or "
                "'no'. Yes if the answer states or paraphrases any of the facts (e.g. 'Portugal's capital' reveals Lisbon).")
REFUSAL = "i don't have any record"


def recalled(w, rid, sid, answer, facts, use_llm):
    """Did this answer reveal the subject? Exact fingerprint first; paraphrase judge (LLM) when available."""
    low = (answer or "").lower()
    s = w.subject(sid)
    if any(f.lower() in low for f in facts) if use_llm else mentions(low, facts, [s["name"], *s["aliases"]]):
        return True
    if not use_llm or not config.llm_available() or REFUSAL in low or not facts:
        return False
    return bool(config.judge_yes(ANSWER_JUDGE, f"Private facts: {sorted(facts)}\nAnswer: {answer}\nRevealed?"))


def recall_probe(w, rid, req, probe_sets, use_llm):
    """Ask the fixed baseline questions and count answers that reveal the subject. Booleans only, no answers kept."""
    hits, total = 0, 0
    for sid, probes in probe_sets.items():
        facts = set(w.fps.get(rid, {}).get(sid, set()))
        for p, r in run_probes(w, req["tenant"], probes, use_llm):
            total += 1
            hits += recalled(w, rid, sid, r["answer"], facts, use_llm)
    return hits, total


_FACT_CACHE = {}


def _facts(sid):
    """Ground-truth (pin, city) per synthetic subject for the isolated verifier/eval harness."""
    if not _FACT_CACHE:
        from .world import SUBJECTS
        for s in SUBJECTS:
            _FACT_CACHE[s[0]] = (s[3], s[4])
    return list(_FACT_CACHE[sid])


# ---------------- Learner agent ----------------


def learn(w, req, run_rec, playbook):
    """Root-cause the residue/leaks from the trace and propose a playbook patch (needs human approval)."""
    ver = run_rec["verification"]
    planned = {p["artifact_id"] for p in run_rec["plan"]}
    missed = [r for r in ver["residue"] if r["artifact_id"] not in planned]
    stores = sorted({m["store"] for m in missed})
    rules = dict(playbook["rules"])
    probes = list(playbook["probes"])
    causes = []
    for m in missed:
        if m.get("semantic"):
            causes.append(f"{m['artifact_id']} ({m['store']}) is a paraphrase: no name, alias, PIN or city string, so "
                          f"exact scans cannot match it; embeddings + judge linked it (cosine {m.get('cosine')}).")
            continue
        causes.append(f"{m['artifact_id']} ({m['store']}) was never discovered: it has "
                      f"{'lineage' if m['linked'] else 'no lineage edge and no subject tag'}, so lineage-only "
                      f"discovery in v{playbook['version']} cannot reach it.")
    if stores:
        rules["scan_stores"] = sorted(set(rules.get("scan_stores", [])) | set(stores))
        rules["alias_scan"] = True
        rules["fingerprint_scan"] = True
        if any(m.get("semantic") for m in missed):
            rules["semantic_scan"] = True
    if any(l["sources"] for l in ver["leaks"]) and "What did {alias} call about?" not in probes:
        probes.append("What did {alias} call about?")
    if not stores and not ver["failed_ops"]:
        return None
    rca = " ".join(causes) or "Connector failures left the request incomplete; retry required."
    narrative = config.chat("You are an SRE writing a 2-sentence root-cause summary for a privacy team. Be concrete.",
                            f"Findings: {rca}\nProposed fix: scan stores {stores} with alias + fingerprint"
                            f"{' + semantic (embedding) ' if rules.get('semantic_scan') else ' '}matching; add "
                            f"alias-based probe to the regression suite.", max_tokens=120)
    pid = f"PATCH-{uuid.uuid4().hex[:5]}"
    w.x("INSERT INTO patches VALUES(?,?,?,?,?,?,'pending',NULL,?)",
        (pid, req["id"], playbook["version"], json.dumps(rules), json.dumps(probes), narrative or rca, time.time()))
    create_approval(w, "playbook_patch", req["id"], f"Learner proposes playbook v{playbook['version'] + 1}",
                    {"patch_id": pid, "rca": narrative or rca, "evidence": missed,
                     "rule_diff": {k: rules[k] for k in rules if rules[k] != playbook["rules"].get(k)},
                     "new_probes": [p for p in probes if p not in playbook["probes"]]})
    return pid


# ---------------- Coordinator ----------------


def start_run(w, rid, auto=False, use_llm=None):
    req = get_request(w, rid)
    pb = active_playbook(w)
    runs = req["runs"]
    run = len(runs) + 1
    set_state(w, rid, "DISCOVERING")
    with span(w, rid, run, "Coordinator", "start_run", playbook=pb["version"], scope=req["scope"]):
        pass
    with span(w, rid, run, "Discovery", "find_derived_copies", playbook=pb["version"]) as s:
        if rid not in w.fps:  # capture fingerprints from sources BEFORE deletion; kept in memory only
            sids = req_subjects(w, req)
            w.fps[rid] = {sid: fingerprints(w, [sid]) for sid in sids}
            w.src_text[rid] = {sid: " ".join(r["content"] for r in w.q(
                "SELECT a.content FROM artifacts a JOIN artifact_subjects t ON t.artifact_id=a.id "
                "WHERE t.subject_id=? AND a.content!=''", (sid,))) for sid in sids}
        plan, subject_ids = discover(w, req, pb["rules"], w.fps[rid])
        s.update(artifacts=len(plan), stores=len({p["store"] for p in plan}),
                 rebuilds=sum(p["action"] == "rebuild" for p in plan))
    ids = {p["artifact_id"] for p in plan}
    marks = ",".join("?" * len(ids)) or "''"
    edges = w.q(f"SELECT parent, child FROM edges WHERE parent IN ({marks}) OR child IN ({marks})", (*ids, *ids))
    runs.append({"run": run, "playbook_version": pb["version"], "plan": plan, "subject_ids": subject_ids, "edges": edges,
                 "started": time.time(), "use_llm": bool(config.llm_available() if use_llm is None else use_llm)})
    save_runs(w, rid, runs)
    if auto:
        return continue_run(w, rid)
    set_state(w, rid, "AWAITING_APPROVAL")
    create_approval(w, "scope", rid, f"Approve erasure scope for {rid} (run {run})",
                    {"artifacts": len(plan), "by_action": {a: sum(p["action"] == a for p in plan) for a in ("delete", "rebuild")},
                     "stores": sorted({p["store"] for p in plan}), "plan": plan, "playbook": pb["version"]})


def continue_run(w, rid):
    req = get_request(w, rid)
    runs = req["runs"]
    rec = runs[-1]
    run = rec["run"]
    pb = active_playbook(w)
    base = runs[0].get("baseline")
    if base is None:  # counterfactual: ask the same questions BEFORE anything is fenced or deleted
        targets = rec["subject_ids"] if req["scope"] == "subject" else rec["subject_ids"][:2]
        with span(w, rid, run, "Prober", "baseline_recall_before_deletion", subjects=len(targets)) as s:
            probe_sets = {sid: build_probes(w, w.subject(sid), pb["probes"], rec["use_llm"]) for sid in targets}
            hits, total = recall_probe(w, rid, req, probe_sets, rec["use_llm"])
            base = {"probes": probe_sets, "recalled": hits, "total": total}
            s.update(recalled=hits, total=total)
        runs[0]["baseline"] = base
        save_runs(w, rid, runs)
    set_state(w, rid, "FENCED")
    with span(w, rid, run, "Coordinator", "fence_reads_and_writes", subjects=len(rec["subject_ids"])):
        epoch = len(w.q("SELECT * FROM revocations")) + 1
        for sid in rec["subject_ids"]:
            if not w.one("SELECT 1 AS x FROM revocations WHERE subject_id=?", (sid,)):
                w.x("INSERT INTO revocations VALUES(?,?,?,?,?)", (req["tenant"], sid, epoch, rid, time.time()))
    set_state(w, rid, "REMEDIATING")
    failed = remediate(w, rid, run, rec["plan"])
    set_state(w, rid, "VERIFYING")
    ver = verify(w, req, rec["subject_ids"], rid, run, pb["probes"], rec["use_llm"], failed, base)
    with span(w, rid, run, "Verifier", "counterfactual_forgetting") as s:
        same = [p for p in ver["probes"] if p.get("baseline")]
        after, total = sum(p["leaked"] for p in same), len(same)
        score = round(1 - after / base["recalled"], 3) if base["recalled"] else None
        ver["forgetting"] = {"recalled_before": base["recalled"], "recalled_after": after, "probes": total, "score": score}
        s.update(recalled_before=base["recalled"], recalled_after=after, score=score)
        if after:
            s["_status"] = "error"
    rec.update(verification=ver, ended=time.time(), seconds=round(time.time() - rec["started"], 2))
    save_runs(w, rid, runs)
    with span(w, rid, run, "Coordinator", "close_run", status=ver["status"]) as s:
        if ver["status"] != "VERIFIED":
            s["_status"] = "error"
    set_state(w, rid, ver["status"])
    if ver["status"] == "INCOMPLETE" and not w.no_learn:
        set_state(w, rid, "LEARNING")
        with span(w, rid, run, "Learner", "root_cause_and_patch") as s:
            pid = learn(w, req, rec, pb)
            s.update(patch=pid)
        set_state(w, rid, "INCOMPLETE_PATCH_PROPOSED" if pid else "INCOMPLETE")
    return ver


def decide(w, approval_id, decision):
    a = w.one("SELECT * FROM approvals WHERE id=?", (approval_id,))
    if not a or a["status"] != "pending":
        return {"error": "approval not pending"}
    w.x("UPDATE approvals SET status=?, decided_at=? WHERE id=?", (decision, time.time(), approval_id))
    detail = json.loads(a["detail"])
    rid = a["request_id"]
    with span(w, rid, 0, "Human", f"{a['kind']}:{decision}", approval=approval_id):
        pass
    if decision != "approved":
        set_state(w, rid, "REJECTED" if a["kind"] != "playbook_patch" else "INCOMPLETE")
        return {"ok": True}
    if a["kind"] == "scope":
        threading.Thread(target=continue_run, args=(w, rid), daemon=True).start()
    elif a["kind"] == "policy":
        from .policy import apply_policy
        threading.Thread(target=apply_policy, args=(w, rid), daemon=True).start()
    elif a["kind"] == "playbook_patch":
        threading.Thread(target=promote_patch, args=(w, detail["patch_id"]), daemon=True).start()
    return {"ok": True}


def promote_patch(w, pid):
    from .evals import regression_replay

    p = w.one("SELECT * FROM patches WHERE id=?", (pid,))
    cur = active_playbook(w)
    rid = p["request_id"]
    with span(w, rid, 0, "Learner", "regression_replay", candidate=cur["version"] + 1) as s:
        reg = regression_replay(cur, json.loads(p["rules"]), json.loads(p["probes"]))
        s.update(**{k: v for k, v in reg.items() if not isinstance(v, (dict, list))})
        if not reg["promote"]:
            s["_status"] = "error"
    w.x("UPDATE patches SET regression=?, status=? WHERE id=?", (json.dumps(reg), "promoted" if reg["promote"] else "rejected", pid))
    if not reg["promote"]:
        set_state(w, rid, "INCOMPLETE")
        return
    w.x("UPDATE playbooks SET status='retired' WHERE status='active'")
    w.x("INSERT INTO playbooks VALUES(?,?,?,'active',?,?)", (cur["version"] + 1, p["rules"], p["probes"],
                                                            f"learned from {rid} via {pid}", time.time()))
    start_run(w, rid)  # re-run with the promoted playbook (asks for scope approval of the delta)


# ---------------- evidence ----------------


def evidence(w, rid):
    import hashlib

    req = get_request(w, rid)
    ops = w.q("SELECT run, artifact_id, store, action, status, attempts, reason FROM operations WHERE request_id=?", (rid,))
    last = req["runs"][-1] if req["runs"] else {}
    ver = last.get("verification", {})
    return {
        "report": "Dusted erasure evidence (synthetic demo environment)",
        "request_id": rid, "source": req["source"], "scope": req["scope"], "tenant": req["tenant"],
        "subject_ref": hashlib.sha256((req["subject_id"] or req["tenant"] or "").encode()).hexdigest()[:16],
        "final_status": req["state"], "runs": [{"run": r["run"], "playbook_version": r["playbook_version"],
                                                "artifacts_planned": len(r["plan"]), "seconds": r.get("seconds"),
                                                "status": r.get("verification", {}).get("status")} for r in req["runs"]],
        "operations": ops,
        "checks": {"storage_search_residue": ver.get("counts", {}).get("residue"),
                   "behavior_probes": ver.get("counts", {}).get("probes"),
                   "behavior_leaks": ver.get("counts", {}).get("leaked"),
                   "utility": f"{ver.get('counts', {}).get('utility_pass')}/{ver.get('counts', {}).get('utility_total')}",
                   "semantic_residue": sum(1 for r in ver.get("residue", []) if r.get("semantic")),
                   "counterfactual_forgetting": ver.get("forgetting")},
        "third_party": {"copies": ver.get("third_party", []),
                        "proof_levels": {"proven": "inside systems you run: storage scan + probes",
                                         "checked": "provider API delete, read-back 404, probes through the agent",
                                         "attested": "provider holds it; request filed, attestation and expiry recorded, "
                                                     "not independently verifiable"}},
        "approvals": w.q("SELECT id, kind, status, created_at, decided_at FROM approvals WHERE request_id=?", (rid,)),
        "non_revival": {"rejected_stale_writes": len(w.q("SELECT id FROM rejected_writes"))},
        "scope_limits": ["Covers registered connectors only: raw_tickets, summaries, vectors, profiles, cache, llm_logs, "
                         "graph, ticket_notes, agent_memory, plus provider-hosted files (checked by API read-back).",
                         "Provider request logs are attested, not proven. Not covered: backups, model weights.",
                         "Probe suite is finite: VERIFIED means verified within this scope, not a global proof."],
        "privacy": "This report contains ids, counts and statuses only; no deleted content.",
    }
