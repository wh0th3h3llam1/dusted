"""Chat agent: the operator types what they want; Dusted routes it.

  "Delete Alice Morgan"                         -> identity resolution -> options (same name, duplicate profiles)
                                                   -> operator picks -> erasure pipeline (with its own approvals)
  "Law update: remove ages of people in CA"     -> policy agent -> impact preview -> approve -> redact -> verify
  "What does the agent know about Alice?"       -> asks the live support agent (shows what it would leak)
"""
import json
import re
import threading
import time
import uuid

from . import agents, config, policy
from .world import TENANTS, support_answer

ROUTER_SYSTEM = (
    "You route operator messages for Dusted, a console that makes AI agents forget personal data. Return JSON with "
    "keys: intent: 'erase' (delete or forget specific named people or an email address), 'policy' (a law, regulation, "
    "contract or internal rule changed and data matching a condition must be removed, e.g. 'delete all ages of people "
    "living in California', 'we can't store minors' data in Spain'), 'ask' (a question about what the support agent "
    "knows about someone), or 'help'; person: the name or email to erase (string or null); question: for 'ask'.")


def _msg(w, role, text, card=None):
    m = {"id": uuid.uuid4().hex[:8], "role": role, "text": text, "card": card, "ts": time.time()}
    w.chat.append(m)
    return m


POLICY_CUES = (r"\b(law|laws|regulation|regulations|statute|compliance|policy|legal|gdpr|ccpa|cpra)\b|"
               r"\ball (ages|emails|email addresses|addresses|pins|data|records)\b|\b(living|residents?|located|based) in\b|"
               r"\bminors?\b|\bunder \d+\b|\bnew rule\b")


def route(text):
    if re.search(POLICY_CUES, text.lower()):  # condition-based removal is never a single-person erase
        return {"intent": "policy", "router": "rules (policy cues)"}
    out = config.chat(ROUTER_SYSTEM, text, json_mode=True, max_tokens=120)
    if out:
        try:
            d = json.loads(out)
            if d.get("intent") in ("erase", "policy", "ask", "help"):
                d["router"] = f"llm:{config.MODEL}"
                return d
        except json.JSONDecodeError:
            pass
    low = text.lower()
    m = re.search(r"(?:delete|forget|erase|remove|purge|wipe)\s+(?:all\s+(?:data\s+)?(?:about|for|of)\s+|everything\s+(?:about|on)\s+|"
                  r"data\s+(?:about|for|of)\s+)?(.+?)[.?!]*$", text, re.I)
    if m:
        return {"intent": "erase", "person": m.group(1).strip(" '\""), "router": "deterministic"}
    if "?" in text or low.startswith(("what", "who", "where", "how", "does", "do ")):
        return {"intent": "ask", "question": text, "router": "deterministic"}
    return {"intent": "help", "router": "deterministic"}


def _mask_email(e):
    user, dom = e.split("@", 1)
    return f"{user[:2]}{'•' * max(2, len(user) - 2)}@{dom}"


def resolve(w, query):
    """Score every identity record against the query (email, full name, alias, first/last name, nickname)."""
    q = query.strip().lower()
    toks = [t for t in re.findall(r"[a-z]+", q) if len(t) > 1]
    cands = []
    # Pre-filter in SQL (indexed email lookup, or name/alias substrings), then score in Python.
    if "@" in q:
        rows = w.q("SELECT * FROM subjects WHERE email=? ORDER BY id", (q,))
    else:
        keys = sorted({t[:3] for t in toks if len(t) >= 3}) or [q]
        cond = " OR ".join("lower(name) LIKE ? OR lower(aliases) LIKE ?" for _ in keys)
        rows = w.q(f"SELECT * FROM subjects WHERE {cond} ORDER BY id", tuple(v for k in keys for v in (f"%{k}%", f"%{k}%")))
    for s in rows:
        aliases = json.loads(s["aliases"])
        names = [s["name"].lower()] + [a.lower() for a in aliases]
        first, last = s["name"].lower().split(" ", 1)
        score, why = 0, []
        if "@" in q and q == s["email"].lower():
            score, why = 100, ["exact email"]
        elif q in names:
            score, why = 90, ["exact name" if q == names[0] else "known alias"]
        else:
            if last in toks:
                score += 45
                why.append("last name")
            if first in toks:
                score += 45
                why.append("first name")
            elif any(len(t) >= 3 and (first.startswith(t) or t.startswith(first[:3])) for t in toks):
                score += 25
                why.append("nickname")
        if score >= 45:
            cands.append((score, s, why))
    cands.sort(key=lambda t: (-t[0], t[1]["id"]))
    out = []
    for score, s, why in cands[:6]:
        same = [x["id"] for x in w.q("SELECT id FROM subjects WHERE email=? AND id!=?", (s["email"].lower(), s["id"]))]
        copies = len(policy.lineage_artifacts(w, s["id"]))
        out.append({"id": s["id"], "name": s["name"], "tenant": s["tenant"], "tenant_name": TENANTS[s["tenant"]],
                    "email": _mask_email(s["email"]), "home": f"{s['home']}, {s['region']}", "score": score,
                    "match": ", ".join(why), "copies": copies, "aliases": json.loads(s["aliases"]),
                    "same_person_as": same})
    # pull in duplicate profiles (same verified email) the query didn't name, so the operator can include them
    have = {c["id"] for c in out}
    for c in list(out):
        for d in c["same_person_as"]:
            if d not in have:
                s = w.subject(d)
                have.add(d)
                out.append({"id": d, "name": s["name"], "tenant": s["tenant"], "tenant_name": TENANTS[s["tenant"]],
                            "email": _mask_email(s["email"]), "home": f"{s['home']}, {s['region']}", "score": 0,
                            "match": f"same email as {c['id']}", "copies": len(policy.lineage_artifacts(w, d)),
                            "aliases": s["aliases"], "same_person_as": [c["id"]]})
    # suggested selection: the top match plus its duplicates
    if out:
        top = out[0]
        for c in out:
            c["suggested"] = c["id"] == top["id"] or c["id"] in top["same_person_as"]
    return out


def handle(w, text, scale=None):
    """scale: optional {"w": World | None, "building": bool, "people": int} for the large synthetic dataset.
    The demo workspace is searched first; when nobody there matches, the same lookup runs on the large dataset."""
    _msg(w, "user", text)
    r = route(text)
    intent = r["intent"]
    if intent == "erase":
        query = (r.get("person") or text).strip()
        cands, where = resolve(w, query), ""
        if not cands and scale and scale.get("w") is not None:
            cands = resolve(scale["w"], query)
            for c in cands:
                c["dataset"] = "scale"
            where = f" in the {scale.get('people') or 100_000:,}-person dataset"
        if not cands:
            if scale and scale.get("building"):
                return _msg(w, "assistant", f"No one matches “{query}” in this workspace, and the 100,000-person dataset is "
                                            "still loading. Try again in a few seconds.")
            return _msg(w, "assistant", f"I couldn't find anyone matching “{query}”, in this workspace or the "
                                        "100,000-person dataset. Try a full name or an email address.")
        groups = len({c["tenant"] for c in cands})
        dup = any(c["same_person_as"] for c in cands)
        bits = [f"I found {len(cands)} profile{'s' if len(cands) > 1 else ''} matching “{query}”{where}"]
        if groups > 1:
            bits.append(f"across {groups} customer workspaces")
        text_out = " ".join(bits) + "."
        if dup:
            text_out += " Some share the same verified email, so they're probably one person with two profiles."
        text_out += " Choose who to erase. Nothing is deleted until you approve the plan."
        return _msg(w, "assistant", text_out, {"type": "choose", "query": query, "candidates": cands, "router": r.get("router"),
                                               "dataset": "scale" if where else "demo"})
    if intent == "policy":
        pid = policy.create_policy(w, text, source="chat")
        req = agents.get_request(w, pid)
        imp = req["intake"].get("impact", {})
        pol = req["intake"].get("policy", {})
        if req["state"] == "NO_MATCH" and scale and scale.get("w") is not None:
            # nobody in this workspace: run the same rule against the 100k-person dataset (parsed once, reused)
            sw = scale["w"]
            spid = policy.create_policy(sw, text, source="chat", prefix="POL-S", pol=pol)
            scale["register"]([spid])
            sreq = agents.get_request(sw, spid)
            if sreq["state"] != "NO_MATCH":
                t = sreq["intake"]["impact"]["totals"]
                return _msg(w, "assistant",
                            f"I read this as: {pol.get('summary', '').rstrip('.')}. No one in this workspace matches, but in the "
                            f"{scale.get('people') or 100_000:,}-person dataset {t['people']:,} people do: {t['instances']:,} stored "
                            f"values in {t['artifacts']:,} records across {t['stores']} stores. Here is the impact before anything changes.",
                            {"type": "policy", "request_id": spid, "router": r.get("router"), "dataset": "scale"})
        if req["state"] == "NO_MATCH":
            return _msg(w, "assistant", f"I read this as: {pol.get('summary', '').rstrip('.')}. No one in this workspace or the 100,000-person dataset matches, so nothing would change.",
                        {"type": "policy", "request_id": pid})
        t = imp["totals"]
        gone = sum(1 for p in imp["people"] if not p["artifacts"])
        return _msg(w, "assistant",
                    f"I read this as: {pol.get('summary', '').rstrip('.')}. {t['people']} people match"
                    f"{f' ({gone} already erased)' if gone else ''}: {t['instances']} stored values in {t['artifacts']} "
                    f"records across {t['stores']} stores. Here is the impact before anything changes.",
                    {"type": "policy", "request_id": pid, "router": r.get("router")})
    if intent == "ask":
        q = r.get("question") or text
        tenant = "acme"
        for s in w.q("SELECT name, tenant FROM subjects"):
            if s["name"].split(" ")[0].lower() in q.lower() or s["name"].split(" ")[-1].lower() in q.lower():
                tenant = s["tenant"]
                break
        a = support_answer(w, q, tenant, use_llm=config.llm_available())
        return _msg(w, "assistant", "Here's what the customer support agent answers right now:",
                    {"type": "answer", "question": q, "tenant": tenant, "answer": a["answer"], "sources": a["sources"],
                     "mode": a["mode"]})
    return _msg(w, "assistant", "I can erase a person (“Delete Alice Morgan”), apply a law or policy change "
                                "(“New rule: delete all ages of people living in California”), or show what the support "
                                "agent remembers (“What does the agent know about Dana Okafor?”).")


def select(w, subject_ids, msg_id=None, chat_w=None, prefix="DSR-"):
    """Operator picked identities: one erasure request per workspace, each goes through the full pipeline.
    w is the world the people live in; chat_w (default w) is where the conversation is recorded."""
    chat_w = chat_w or w
    groups = {}
    for sid in subject_ids:
        s = w.subject(sid)
        if s:
            groups.setdefault(s["tenant"], []).append(sid)
    rids = []
    for tenant, members in groups.items():
        rid = f"{prefix}{1000 + len(w.q('SELECT id FROM requests WHERE id LIKE ?', (prefix + '%',))) + 1}"
        now = time.time()
        w.x("INSERT INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)",
            (rid, tenant, members[0], "subject", "chat", "RECEIVED",
             json.dumps({"subject_ids": members, "parser": "operator selection in chat"}), "[]", now, now))
        with agents.span(w, rid, 0, "Human", "identity:selected", profiles=members):
            pass
        threading.Thread(target=agents.start_run, args=(w, rid), daemon=True).start()
        rids.append(rid)
    for m in chat_w.chat:
        if msg_id and m["id"] == msg_id and m.get("card"):
            m["card"]["used"] = ", ".join(rids)
            m["card"]["selected"] = list(subject_ids)
    names = ", ".join(w.subject(s)["name"] + f" ({s})" for s in subject_ids if w.subject(s))
    for rid in rids:
        _msg(chat_w, "assistant", f"Started {rid}. Discovery is mapping every copy of {names}. Approve the plan when it's ready.",
             {"type": "request", "request_id": rid})
    return rids
