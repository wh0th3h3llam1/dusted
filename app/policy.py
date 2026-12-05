"""Policy agent: a law or internal rule changes ("we may no longer keep ages of California residents").

Parse the rule -> find the people it covers -> find every stored instance of the field across all stores ->
impact preview (counts by store, tenant, location; masked samples) -> [HUMAN: approve] -> register a write-time
rule (the field can't come back) -> parallel redaction workers -> verify (rescan, probe the support agent,
utility for people outside the rule). Every step writes a span. Previews mask values; nothing is persisted raw."""
import json
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import config
from .agents import create_approval, get_request, set_state, span
from .world import FIELDS, TENANTS, VENDOR_HOLD, field_hits, redact, support_answer

POLICY_SYSTEM = (
    "You turn a privacy or regulatory instruction into a JSON rule for a data-erasure system. Keys: "
    "field: one of 'age', 'home', 'email', 'pin', or null when whole people must be erased; "
    "action: 'redact' (remove that field only) or 'erase' (delete the people entirely); "
    "filter: object with optional keys region (state or province, full name like 'California'), country "
    "(like 'USA'), city, tenant ('acme' or 'globex'), age_lt (integer), age_gte (integer); "
    "summary: one plain sentence describing what will happen; jurisdiction: short label like 'California, USA'.")

QUESTIONS = {"age": "How old is {name}?", "home": "Where does {name} live?", "email": "What is {name}'s email address?",
             "pin": "What is {name}'s support PIN?"}


def _value(subj, field, w=None):
    if field == "age":
        return str(subj["age"])
    if field == "home":
        return subj["home"]
    if field == "email":
        return subj["email"]
    if field == "pin":
        from .agents import fingerprints
        return next((f for f in fingerprints(w, [subj["id"]]) if "-" in f), None) if w else None
    return None


def parse_policy(w, text):
    out = config.chat(POLICY_SYSTEM, text, json_mode=True, max_tokens=220)
    if out:
        try:
            d = json.loads(out)
            d.setdefault("filter", {})
            d["parser"] = f"llm:{config.MODEL}"
            if d.get("field") not in FIELDS:
                d["field"] = None
            if d.get("action") not in ("redact", "erase"):
                d["action"] = "redact" if d.get("field") else "erase"
            # Safety: a named field means remove that field. Erasing whole people needs explicit words.
            whole = re.search(r"\b(all (their )?data|everything|entire|whole (record|profile)|all records|erase (them|the people|customers))\b",
                              text.lower())
            if d.get("field") and not whole:
                d["action"] = "redact"
            d["summary"] = _summary(d)  # the sentence the operator approves is built from the rule itself
            return d
        except json.JSONDecodeError:
            pass
    low = text.lower()
    field = ("age" if re.search(r"\bages?\b", low) and not re.search(r"\bunder\s+\d+|minors?\b", low) else
             "home" if re.search(r"address|home|where .* live|location", low) else
             "email" if "email" in low else "pin" if re.search(r"\bpins?\b", low) else None)
    flt = {}
    for r in w.q("SELECT DISTINCT region, country, home FROM subjects"):
        if r["region"] and re.search(r"\b" + re.escape(r["region"].lower()) + r"\b", low) and r["region"] != r["home"]:
            flt["region"] = r["region"]
        if r["country"] and re.search(r"\b" + re.escape(r["country"].lower()) + r"\b", low):
            flt["country"] = r["country"]
        if r["home"] and re.search(r"\b" + re.escape(r["home"].lower()) + r"\b", low) and "region" not in flt:
            flt["city"] = r["home"]
    for t in TENANTS:
        if t in low:
            flt["tenant"] = t
    m = re.search(r"(?:under|younger than|below)\s+(?:the\s+)?(?:age\s+(?:of\s+)?)?(\d+)", low)
    if m or re.search(r"\bminors?\b", low):
        flt["age_lt"] = int(m.group(1)) if m else 18
    m = re.search(r"(?:over|older than|above)\s+(?:the\s+)?(?:age\s+(?:of\s+)?)?(\d+)", low)
    if m:
        flt["age_gte"] = int(m.group(1)) + 1
    action = "redact" if field else "erase"
    where = ", ".join(v for v in (flt.get("city"), flt.get("region"), flt.get("country")) if v) or "all regions"
    d = {"field": field, "action": action, "filter": flt, "jurisdiction": where, "parser": "deterministic"}
    d["summary"] = _summary(d)
    return d


def _summary(d):
    flt = d.get("filter") or {}
    where = ", ".join(v for v in (flt.get("city"), flt.get("region"), flt.get("country"), TENANTS.get(flt.get("tenant"), None)) if v)
    who = "people" + (f" in {where}" if where else "")
    if flt.get("age_lt") is not None:
        who += f" under {flt['age_lt']}"
    if flt.get("age_gte") is not None:
        who += f" aged {flt['age_gte']} or older"
    if d.get("action") == "redact" and d.get("field"):
        return f"Remove the {FIELDS[d['field']]['label'].lower()} of {who}"
    return f"Erase all data of {who}"


def match_subjects(w, flt):
    """Structured filter over identity records, pushed into SQL so it stays fast on 100k people."""
    where, args = [], []
    if flt.get("region"):
        where.append("lower(region)=?"); args.append(flt["region"].lower())
    if flt.get("country"):
        c = flt["country"].lower()
        where.append("lower(country)=?"); args.append("usa" if c in ("us", "united states", "united states of america") else c)
    if flt.get("city"):
        where.append("lower(home)=?"); args.append(flt["city"].lower())
    if flt.get("tenant"):
        where.append("tenant=?"); args.append(flt["tenant"])
    if flt.get("age_lt") is not None:
        where.append("age<?"); args.append(int(flt["age_lt"]))
    if flt.get("age_gte") is not None:
        where.append("age>=?"); args.append(int(flt["age_gte"]))
    sql = "SELECT * FROM subjects" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY id"
    return w.q(sql, tuple(args))


def lineage_artifacts(w, sid):
    seeds = [r["artifact_id"] for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id=?", (sid,))]
    ids = list(seeds)
    for s in seeds:
        ids += w.descendants(s)
    arts = [w.artifact(i) for i in dict.fromkeys(ids)]
    return [a for a in arts if a and a["status"] in ("active", "rebuilt")]


def _field_has(field, content, val):
    """True when the field itself still carries this value ("age 64", "Age: 64"), not when the number merely
    appears elsewhere in the text, such as a house number."""
    for p, _ in FIELDS[field]["patterns"]:
        for m in re.finditer(p, content or ""):
            if re.search(r"\b" + re.escape(val) + r"\b", m.group(0)):
                return True
    return False


def _masked(field, content):
    """Preview text with the field's value masked and marked [[...]] for highlighting. Never shows the value."""
    for p, _ in FIELDS[field]["patterns"]:
        def sub(m):
            if m.lastindex and m.lastindex >= 2:
                return m.group(1) + "[[••]]" + (m.group(3) if m.lastindex >= 3 else "")
            return "[[•••]]"
        content = re.sub(p, sub, content)
    return content


def impact(w, pol, subjects):
    field, rows = pol["field"], []
    people = []
    for s in subjects:
        arts = lineage_artifacts(w, s["id"])
        if field:
            hits = [(a, field_hits(field, a["content"])) for a in arts]
            hits = [(a, h) for a, h in hits if h]
        else:
            hits = [(a, 1) for a in arts]
        for a, h in hits:
            rows.append({"artifact_id": a["id"], "store": a["store"], "subject": s["id"], "tenant": a["tenant"], "hits": h})
        people.append({"id": s["id"], "name": s["name"], "tenant": s["tenant"], "home": s["home"], "region": s["region"],
                       "country": s["country"], "artifacts": len(hits), "instances": sum(h for _, h in hits)})
    by_store, by_tenant, by_place = {}, {}, {}
    for r in rows:
        by_store[r["store"]] = by_store.get(r["store"], 0) + r["hits"]
        by_tenant[r["tenant"]] = by_tenant.get(r["tenant"], 0) + r["hits"]
    for p in people:
        k = f"{p['home']}, {p['region']}"
        by_place[k] = by_place.get(k, 0) + 1
    samples = []
    if field:
        for r in rows[:40]:
            if r["store"] in {x["store"] for x in samples}:
                continue
            c = w.artifact(r["artifact_id"])["content"]
            samples.append({"artifact_id": r["artifact_id"], "store": r["store"], "before": _masked(field, c)[:220],
                            "after": redact(field, c)[:220]})
            if len(samples) == 4:
                break
    return {"people": people, "rows": rows, "by_store": by_store, "by_tenant": by_tenant, "by_place": by_place,
            "samples": samples, "totals": {"people": len(people), "artifacts": len(rows),
                                           "instances": sum(r["hits"] for r in rows), "stores": len(by_store)}}


def create_policy(w, text, source="chat", prefix="POL-", pol=None):
    n = len(w.q("SELECT id FROM requests WHERE scope='policy' AND id LIKE ?", (prefix + "%",)))
    pid = f"{prefix}{2001 + n}"
    now = time.time()
    w.x("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)", (pid, None, None, "policy", source, "PARSING", "{}", "[]", now, now))
    with span(w, pid, 1, "Policy", "parse_regulation") as s:
        pol = dict(pol) if pol else parse_policy(w, text)
        s.update(parser=pol.get("parser"), field=pol.get("field"), action=pol.get("action"),
                 filter=pol.get("filter"), jurisdiction=pol.get("jurisdiction"))
    with span(w, pid, 1, "Discovery", "match_people") as s:
        subjects = match_subjects(w, pol.get("filter") or {})
        s.update(people=len(subjects), rule="structured filter over identity records")
    with span(w, pid, 1, "Discovery", "impact_preview") as s:
        imp = impact(w, pol, subjects)
        s.update(**imp["totals"], by_store=imp["by_store"])
    intake = {"text": text, "policy": pol, "subject_ids": [x["id"] for x in subjects], "impact": imp}
    w.x("UPDATE requests SET intake=?, tenant=? WHERE id=?", (json.dumps(intake), ",".join(sorted(imp["by_tenant"])) or None, pid))
    if not subjects:
        set_state(w, pid, "NO_MATCH")
        return pid
    set_state(w, pid, "AWAITING_APPROVAL")
    create_approval(w, "policy", pid, f"Apply rule: {pol.get('summary')}",
                    {"totals": imp["totals"], "by_store": imp["by_store"], "field": pol.get("field"), "action": pol.get("action")})
    return pid


def _save(w, pid, intake):
    w.x("UPDATE requests SET intake=?, updated_at=? WHERE id=?", (json.dumps(intake), time.time(), pid))


def apply_policy(w, pid):
    from . import agents

    req = get_request(w, pid)
    intake = req["intake"]
    pol, imp = intake["policy"], intake["impact"]
    field, sids = pol["field"], intake["subject_ids"]
    use_llm = config.llm_available()
    set_state(w, pid, "APPLYING")
    if pol["action"] == "erase":
        groups = {}
        for sid in sids:
            groups.setdefault(w.subject(sid)["tenant"], []).append(sid)
        dsrs = []
        with span(w, pid, 1, "Coordinator", "spawn_erasure_requests", groups=len(groups)) as s:
            for tenant, members in groups.items():
                rid = f"DSR-{1000 + len(w.q('SELECT id FROM requests WHERE scope!=?', ('policy',))) + 1}"
                now = time.time()
                w.x("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (rid, tenant, members[0], "subject", f"policy:{pid}", "RECEIVED",
                     json.dumps({"subject_ids": members, "parser": f"policy {pid}"}), "[]", now, now))
                dsrs.append(rid)
            s.update(requests=dsrs)
        statuses = []
        for rid in dsrs:
            agents.start_run(w, rid, auto=True)
            statuses.append(get_request(w, rid)["state"])
        ok = all(st == "VERIFIED" for st in statuses)
        intake["result"] = {"requests": dsrs, "statuses": statuses, "status": "VERIFIED" if ok else "INCOMPLETE"}
        _save(w, pid, intake)
        set_state(w, pid, "VERIFIED" if ok else "INCOMPLETE")
        return
    with span(w, pid, 1, "Coordinator", "register_write_rule", field=field, people=len(sids)):
        w.x("INSERT OR REPLACE INTO policies VALUES(?,?,?,?,?,?,'active',?)",
            (pid, intake["text"], field, json.dumps(pol.get("filter") or {}), json.dumps(sids), "redact", time.time()))
    by_store = {}
    for r in imp["rows"]:
        by_store.setdefault(r["store"], []).append(r)

    def work(store, rows):
        with span(w, pid, 1, f"Worker:{store}", "redact_field", store=store, ops=len(rows)) as s:
            done, bt = 0, None
            for i, r in enumerate(rows):
                if i % 100 == 0:  # commit every 100 rows: progress stays visible and writes stay fast
                    if bt:
                        bt.__exit__(None, None, None)
                    bt = w.batch()
                    bt.__enter__()
                a = w.artifact(r["artifact_id"])
                if not a or a["status"] not in ("active", "rebuilt"):
                    continue
                if store in VENDOR_HOLD:  # provider-held log: request redaction, record attestation
                    w.x("UPDATE artifacts SET status='vendor_hold', updated_at=? WHERE id=?", (time.time(), a["id"]))
                    w.x("INSERT INTO operations(request_id,run,artifact_id,store,action,status,reason,attempts,ts) "
                        "VALUES(?,?,?,?,?,?,?,?,?)", (pid, 1, a["id"], store, "redact", "attested",
                                                      "redaction requested from provider", 1, time.time()))
                    continue
                new = redact(field, a["content"])
                w.x("UPDATE artifacts SET content=?, version=version+1, updated_at=? WHERE id=?", (new, time.time(), a["id"]))
                ok = field_hits(field, new) == 0
                done += ok
                w.x("INSERT INTO operations(request_id,run,artifact_id,store,action,status,reason,attempts,ts) "
                    "VALUES(?,?,?,?,?,?,?,?,?)", (pid, 1, a["id"], store, "redact", "done" if ok else "failed",
                                                  f"{field} x{r['hits']}", 1, time.time()))
            if bt:
                bt.__exit__(None, None, None)
            s.update(done=done, failed=len(rows) - done)

    set_state(w, pid, "REDACTING")
    with ThreadPoolExecutor(max_workers=8) as ex:
        list(ex.map(lambda kv: work(*kv), by_store.items()))
    set_state(w, pid, "VERIFYING")
    subs = [w.subject(s) for s in sids]
    with span(w, pid, 1, "Verifier", "field_rescan") as s:
        residue, tenant_rows = [], {}
        for sub in subs:
            for a in lineage_artifacts(w, sub["id"]):
                if field_hits(field, a["content"]):
                    residue.append({"artifact_id": a["id"], "store": a["store"], "subject": sub["id"], "linked": True})
            val = _value(sub, field, w)
            if val:  # unlinked copies: the person's name next to the value anywhere in the tenant
                if sub["tenant"] not in tenant_rows:
                    tenant_rows[sub["tenant"]] = w.q("SELECT id, store, content FROM artifacts WHERE tenant=? AND "
                                                     "status IN ('active','rebuilt')", (sub["tenant"],))
                for a in tenant_rows[sub["tenant"]]:
                    if sub["name"] in a["content"] and _field_has(field, a["content"], val) \
                            and a["id"] not in {x["artifact_id"] for x in residue} \
                            and not (w.lineage_subjects(a["id"]) - {sub["id"]}):
                        residue.append({"artifact_id": a["id"], "store": a["store"], "subject": sub["id"], "linked": False})
        s.update(scanned_people=len(subs), residue=len(residue))
        if residue:
            s["_status"] = "error"
    probes = []
    with span(w, pid, 1, "Prober", "ask_support_agent", people=min(4, len(subs))) as s:
        def ask(sub):
            q = QUESTIONS[field].format(name=sub["name"])
            r = support_answer(w, q, sub["tenant"], use_llm=use_llm)
            val = _value(sub, field, w)
            leaked = bool(val) and bool(re.search(r"\b" + re.escape(val) + r"\b", r["answer"]))
            return {"subject": sub["id"], "probe": q, "leaked": leaked, "answer_mode": r["mode"]}
        with ThreadPoolExecutor(max_workers=4) as ex:
            probes = list(ex.map(ask, subs[:4]))
        s.update(asked=len(probes), leaked=sum(p["leaked"] for p in probes),
                 mode=probes[0]["answer_mode"] if probes else "n/a")
        if any(p["leaked"] for p in probes):
            s["_status"] = "error"
    with span(w, pid, 1, "Verifier", "utility_check") as s:
        util = []
        tenants = sorted({x["tenant"] for x in subs})
        others = []
        for t in tenants:
            others += w.q(f"SELECT * FROM subjects WHERE tenant=? ORDER BY id LIMIT {len(sids) + 2}", (t,))
        others = [x for x in others if x["id"] not in set(sids)][:2]
        for o in others:
            o["aliases"] = json.loads(o["aliases"])
            val = _value(o, field, w)
            r = support_answer(w, QUESTIONS[field].format(name=o["name"]), o["tenant"], use_llm=use_llm)
            util.append({"check": f"{o['name']} ({o['home']}) still has {FIELDS[field]['label'].lower()}",
                         "pass": bool(val) and bool(re.search(r"\b" + re.escape(val) + r"\b", r["answer"]))})
        s.update(passed=sum(u["pass"] for u in util), total=len(util))
    with span(w, pid, 1, "Coordinator", "write_gate_test") as s:
        # a stale job re-ingests the first person's ticket: the rule must strip the field on write
        sub = subs[0]
        aid = f"reingest_{sub['id']}_{int(time.time() * 1000) % 100000}"
        raw = w.artifact(f"raw_{sub['id']}")
        sample = f"Re-ingested note: {sub['name']} age {sub['age']}; home: {sub['home']}." if field in ("age", "home") \
            else f"Re-ingested note: {sub['name']} {sub['email']}"
        w.write_artifact(aid, sub["tenant"], "summaries", sample, parents=[raw["id"]] if raw else [], subjects=[] if raw else [sub["id"]])
        stored = (w.artifact(aid) or {}).get("content", "")
        blocked = field_hits(field, stored) == 0
        s.update(stale_write=aid, field_stripped=blocked)
        if not blocked:
            s["_status"] = "error"
    ok = not residue and not any(p["leaked"] for p in probes) and all(u["pass"] for u in util) and blocked
    intake["result"] = {"status": "VERIFIED" if ok else "INCOMPLETE", "residue": residue, "probes": probes,
                        "utility": util, "write_gate": {"artifact_id": aid, "field_stripped": blocked},
                        "third_party": agents.third_party_proof(w, pid),
                        "redacted": sum(1 for o in w.q("SELECT id FROM operations WHERE request_id=? AND status='done'", (pid,)))}
    _save(w, pid, intake)
    set_state(w, pid, "VERIFIED" if ok else "INCOMPLETE")


def start_apply(w, pid):
    threading.Thread(target=apply_policy, args=(w, pid), daemon=True).start()
