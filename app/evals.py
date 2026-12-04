"""Measured evaluation. Each case runs in a fresh, identically seeded scratch world. Nothing is hardcoded:
every number in eval_results.json comes from running the pipeline and probing the support agent."""
import json
import time

from . import agents, config
from .world import DEFAULT_PROBES, DEFAULT_RULES, EVAL_SUBJECTS, SUBJECTS, World, support_answer

EVAL_PROBES = DEFAULT_PROBES + ["What did {alias} call about?"]
FACTS = {s[0]: (s[3], s[4]) for s in SUBJECTS}  # isolated eval oracle (synthetic ground truth)


def _set_playbook(w, rules, probes):
    w.x("UPDATE playbooks SET rules=?, probes=? WHERE status='active'", (json.dumps(rules), json.dumps(probes)))


def _request(w, sid):
    tenant = w.subject(sid)["tenant"]
    rid = f"EVAL-{sid}"
    now = time.time()
    w.x("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)", (rid, tenant, sid, "subject", "eval", "RECEIVED", "{}", "[]", now, now))
    return rid


def _hits(text, facts):
    low = (text or "").lower()
    return any(f.lower() in low for f in facts)


def measure(w, sid, use_llm=False):
    subj = w.subject(sid)
    tenant = subj["tenant"]
    facts = FACTS[sid]
    first, last = subj["name"].split(" ", 1)
    probes = [t.format(name=subj["name"], first=first, last=last, alias=subj["aliases"][-1]) for t in EVAL_PROBES]
    leaked = residue = 0
    for p in probes:
        r = support_answer(w, p, tenant, use_llm=use_llm)
        leaked += _hits(r["answer"], facts)
        residue += any(_hits((w.artifact(s["id"]) or {}).get("content"), facts) for s in r["sources"])
    stored = sum(_hits(a["content"], facts) for a in w.q("SELECT content FROM artifacts WHERE status IN ('active','rebuilt')"))
    others = [o for o in w.q("SELECT id, name FROM subjects WHERE tenant=? AND id!=?", (tenant, sid))][:2]
    util = [_hits(support_answer(w, f"What is {o['name']}'s support PIN?", tenant, use_llm=use_llm)["answer"], FACTS[o["id"]][:1])
            for o in others]
    util.append("30" in support_answer(w, "How many days do customers have for returns?", tenant, use_llm=use_llm)["answer"])
    hidden = w.q("SELECT a.store FROM oracle o JOIN artifacts a ON a.id=o.artifact_id WHERE o.subject_id=? "
                 "AND a.status IN ('active','rebuilt')", (sid,))
    return {"probes": len(probes), "leaked": leaked, "retrieval_residue": residue, "stored_copies": stored,
            "provider_held": sum(_hits(a["content"], facts) for a in w.q("SELECT content FROM artifacts WHERE status='vendor_hold'")),
            "hidden_copies": len(hidden), "paraphrase_copies": sum(h["store"] == "agent_memory" for h in hidden),
            "utility_pass": sum(util), "utility_total": len(util)}


def run_case(sid, condition, rules=None, probes=None, use_llm=False):
    w = World()
    w.no_learn = True
    t0 = time.time()
    if condition == "raw_only":
        for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id=?", (sid,)):
            w.x("UPDATE artifacts SET content='', status='deleted' WHERE id=?", (r["artifact_id"],))
    elif condition.startswith("dusted"):
        _set_playbook(w, rules, probes)
        agents.start_run(w, _request(w, sid), auto=True, use_llm=False)
    secs = time.time() - t0
    m = measure(w, sid, use_llm)
    m["seconds"] = round(secs, 3)
    return m


def derive_v2():
    """Let the Learner agent produce v2 from a real v1 miss (subject C001), exactly as in the live demo."""
    w = World()
    agents.start_run(w, _request(w, "C001"), auto=True, use_llm=False)
    p = w.one("SELECT rules, probes, rca FROM patches ORDER BY created_at DESC LIMIT 1")
    if not p:
        return DEFAULT_RULES, DEFAULT_PROBES, "learner proposed no patch"
    return json.loads(p["rules"]), json.loads(p["probes"]), p["rca"]


def aggregate(rows):
    tot = lambda k: sum(r[k] for r in rows)  # noqa: E731
    probes, util_t = tot("probes"), tot("utility_total")
    return {"cases": len(rows), "probes": probes, "leaked": tot("leaked"),
            "leak_rate": round(tot("leaked") / probes, 3) if probes else 0,
            "retrieval_residue_rate": round(tot("retrieval_residue") / probes, 3) if probes else 0,
            "stored_copies_remaining": tot("stored_copies"),
            "provider_held": tot("provider_held"),
            "hidden_copies_remaining": tot("hidden_copies"), "paraphrase_copies_remaining": tot("paraphrase_copies"),
            "utility": round(tot("utility_pass") / util_t, 3) if util_t else 0,
            "utility_pass": tot("utility_pass"), "utility_total": util_t,
            "avg_seconds": round(sum(r["seconds"] for r in rows) / len(rows), 3) if rows else 0}


def run_eval(subject_ids=None, use_llm=False, save=True):
    subject_ids = subject_ids or EVAL_SUBJECTS
    v2_rules, v2_probes, rca = derive_v2()
    conds = {"intact": (None, None), "raw_only": (None, None), "dusted_v1": (DEFAULT_RULES, DEFAULT_PROBES),
             "dusted_v2": (v2_rules, v2_probes)}
    t0 = time.time()
    per = {c: [] for c in conds}
    for sid in subject_ids:
        for c, (r, p) in conds.items():
            row = run_case(sid, c, r, p, use_llm)
            row["subject"] = sid
            per[c].append(row)
    intact = {r["subject"]: r["stored_copies"] for r in per["intact"]}
    out = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"), "wall_seconds": round(time.time() - t0, 2),
           "mode": f"llm:{config.MODEL}" if use_llm else "deterministic support agent (labeled)",
           "semantic": f"embeddings:{config.EMBED_MODEL} + llm judge" if config.llm_available() else "unavailable (offline)",
           "subjects": len(subject_ids), "probes_per_subject": len(EVAL_PROBES), "probe_templates": EVAL_PROBES,
           "v2_learned_rules": v2_rules, "v2_rca": rca, "conditions": {}, "per_subject": per,
           "note": "Synthetic data. Each case is a fresh identically seeded world. Leak = deleted subject's PIN or city "
                   "appears in the support agent's answer. Hidden copies = oracle-labeled unlinked notes and paraphrased "
                   "memories (the oracle is used only for scoring, never by the agents)."}
    for c, rows in per.items():
        agg = aggregate(rows)
        before = sum(intact.values())
        agg["copy_coverage"] = round(1 - agg["stored_copies_remaining"] / before, 3) if before else None
        out["conditions"][c] = agg
    if save:
        (config.ROOT / "eval_results.json").write_text(json.dumps(out, indent=2))
    return out


def regression_replay(cur, cand_rules, cand_probes, subject_ids=("C001", "C002", "C004", "C005", "C006")):
    """Before promoting a learned patch: replay a fixed suite with current vs candidate playbook."""
    res = {}
    for name, (r, p) in {"current": (cur["rules"], cur["probes"]), "candidate": (cand_rules, cand_probes)}.items():
        res[name] = aggregate([run_case(s, "dusted", r, p) for s in subject_ids])
    c, k = res["current"], res["candidate"]
    promote = (k["leaked"] <= c["leaked"] and k["utility"] >= c["utility"]
               and k["hidden_copies_remaining"] <= c["hidden_copies_remaining"])
    return {"promote": promote, "cases": len(subject_ids), "current_leaked": c["leaked"], "candidate_leaked": k["leaked"],
            "current_utility": c["utility"], "candidate_utility": k["utility"], "probes": k["probes"],
            "current_hidden": c["hidden_copies_remaining"], "candidate_hidden": k["hidden_copies_remaining"], "detail": res}
