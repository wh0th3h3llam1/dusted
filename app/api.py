"""Dusted HTTP API + console. Run: .venv/Scripts/python -m uvicorn app.api:app --port 8790"""
import json
import os
import threading
import time

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import agents, chat, config, evals, policy
from . import scale as scale_mod
from .world import TENANTS, World, support_answer

app = FastAPI(title="Dusted")
STATE = {"sid": None, "worlds": {}, "eval": None, "eval_running": False}

# ---------------- sessions: every demo run gets a unique id and is kept on disk, so it can be reopened later ----
SESS_DIR = config.ROOT / "data" / "sessions"
SESS_DIR.mkdir(parents=True, exist_ok=True)
_ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _new_sid() -> str:
    import secrets
    while True:
        sid = time.strftime("%m%d") + "-" + "".join(secrets.choice(_ALPHA) for _ in range(4))
        if not (SESS_DIR / f"{sid}.db").exists():
            return sid


def _open_world(sid) -> World:
    if sid not in STATE["worlds"]:
        db = SESS_DIR / f"{sid}.db"
        fresh = not db.exists()
        w = World(str(db), seed_demo=fresh)
        try:
            w.chat = json.loads((SESS_DIR / f"{sid}.chat.json").read_text())
        except Exception:  # noqa: BLE001
            w.chat = []
        if fresh:
            (SESS_DIR / f"{sid}.meta.json").write_text(json.dumps({"id": sid, "created_at": time.time()}))
        STATE["worlds"][sid] = w
    return STATE["worlds"][sid]


def new_session() -> str:
    sid = _new_sid()
    _open_world(sid)
    STATE["sid"] = sid
    return sid


def save_chat():
    if STATE["sid"]:
        (SESS_DIR / f"{STATE['sid']}.chat.json").write_text(json.dumps(W().chat))


new_session()
try:
    STATE["eval"] = json.loads((config.ROOT / "eval_results.json").read_text())
except Exception:  # noqa: BLE001
    pass

# The real 100k-person/1M-row dataset (data/scale.db, gitignored, built on demand). Separate from the small
# demo world above: search, view and erase here touch actual rows in that file, not synthetic chat fixtures.
SCALE = {"w": None, "building": False, "stats": None, "error": None}
SCALE_PROBE = "What is {name}'s support PIN and where are they relocating to?"


def scale_db_path() -> str:
    return str(config.ROOT / "data" / "scale.db")


def W() -> World:
    return STATE["worlds"][STATE["sid"]]


# Erasure cases opened from chat against the large dataset live in data/scale.db, not the session's demo world.
# Map each case id to the chat session that opened it (persisted next to the session) so every request,
# approval and graph endpoint can find the right world.
SCALE_REQS: dict[str, str] = {}


def _load_scale_reqs():
    for f in SESS_DIR.glob("*.scale.json"):
        try:
            for rid in json.loads(f.read_text()):
                SCALE_REQS[rid] = f.name.split(".")[0]
        except Exception:  # noqa: BLE001
            pass


_load_scale_reqs()


def _add_scale_reqs(rids):
    for rid in rids:
        SCALE_REQS[rid] = STATE["sid"]
    mine = [r for r, sid in SCALE_REQS.items() if sid == STATE["sid"]]
    (SESS_DIR / f"{STATE['sid']}.scale.json").write_text(json.dumps(mine))


def world_for(rid: str) -> World:
    if rid in SCALE_REQS:
        if SCALE["w"] is None:
            raise HTTPException(409, "the 100,000-person dataset is still loading")
        return SCALE["w"]
    return W()


def scale_ctx():
    return {"w": SCALE["w"], "building": SCALE["building"], "people": (SCALE["stats"] or {}).get("people"),
            "register": _add_scale_reqs}


class IntakeIn(BaseModel):
    fixture_id: str | None = None
    raw: str | None = None


class AskIn(BaseModel):
    tenant: str = "acme"
    question: str
    use_llm: bool = True


class DecideIn(BaseModel):
    decision: str  # approved | rejected


class SubjectIn(BaseModel):
    subject_id: str = "C001"


class ChatIn(BaseModel):
    text: str


class SelectIn(BaseModel):
    subject_ids: list[str]
    msg_id: str | None = None


class FailIn(BaseModel):
    store: str | None = None


class ScaleSubjectIn(BaseModel):
    subject_id: str


@app.get("/api/state")
def state():
    w = W()
    reqs = w.q("SELECT id, tenant, subject_id, scope, source, state, created_at, updated_at FROM requests ORDER BY created_at DESC")
    pb = agents.active_playbook(w)
    approvals = w.q("SELECT * FROM approvals WHERE status='pending' ORDER BY created_at")
    for a in approvals:
        a["detail"] = json.loads(a["detail"])
    mine = [r for r, sid in SCALE_REQS.items() if sid == STATE["sid"]]
    if mine and SCALE["w"] is not None:
        sw, marks = SCALE["w"], ",".join("?" * len(mine))
        extra = sw.q(f"SELECT id, tenant, subject_id, scope, source, state, created_at, updated_at FROM requests WHERE id IN ({marks})", mine)
        for r in extra:
            r["dataset"] = "scale"
        reqs = sorted(reqs + extra, key=lambda r: -r["created_at"])
        more = sw.q(f"SELECT * FROM approvals WHERE status='pending' AND request_id IN ({marks}) ORDER BY created_at", mine)
        for a in more:
            a["detail"] = json.loads(a["detail"])
        approvals += more
    subjects = w.q("SELECT id, tenant, name FROM subjects")
    if mine and SCALE["w"] is not None:
        sids = set()
        for rid in mine:
            r = agents.get_request(SCALE["w"], rid)
            sids.update((r or {}).get("intake", {}).get("subject_ids") or [])
        subjects += [SCALE["w"].one("SELECT id, tenant, name FROM subjects WHERE id=?", (x,)) for x in sorted(sids)]
    spans = w.q("SELECT status FROM spans")
    done = [r for r in reqs if r["state"] in ("VERIFIED",)]
    return {
        "session": STATE["sid"],
        "llm": {"available": config.llm_available(), "model": config.MODEL, "last_error": config.LAST_ERROR["msg"]},
        "telem": "TELEM_API_KEY present but no documented integration found; not used",
        "playbook": {"version": pb["version"], "rules": pb["rules"], "probes": pb["probes"], "note": pb["note"]},
        "playbooks": w.q("SELECT version, status, note FROM playbooks ORDER BY version"),
        "requests": reqs, "approvals": approvals,
        "fixtures": {k: {"label": v["label"], "source": v["source"], "raw": v["raw"]} for k, v in agents.FIXTURES.items()},
        "subjects": [x for x in subjects if x],
        "fail_store": w.fail_store,
        "metrics": {
            "requests": len(reqs), "verified": len(done),
            "incomplete": sum(r["state"].startswith("INCOMPLETE") for r in reqs),
            "pending_approvals": len(approvals), "spans": len(spans),
            "span_errors": sum(s["status"] == "error" for s in spans),
            "operations": len(w.q("SELECT id FROM operations")),
            "retried_ops": len(w.q("SELECT id FROM operations WHERE attempts>1")),
            "rejected_stale_writes": len(w.q("SELECT id FROM rejected_writes")),
            "active_artifacts": len(w.q("SELECT id FROM artifacts WHERE status IN ('active','rebuilt')")),
        },
        "eval_running": STATE["eval_running"],
    }


@app.get("/api/requests/{rid}")
def request_detail(rid: str):
    w = world_for(rid)
    r = agents.get_request(w, rid)
    if not r:
        raise HTTPException(404)
    spans = w.q("SELECT * FROM spans WHERE trace_id=? ORDER BY start", (rid,))
    for s in spans:
        s["attrs"] = json.loads(s["attrs"] or "{}")
    ops = w.q("SELECT * FROM operations WHERE request_id=? ORDER BY id", (rid,))
    patches = w.q("SELECT id, from_version, rca, status, regression FROM patches WHERE request_id=?", (rid,))
    for p in patches:
        p["regression"] = json.loads(p["regression"]) if p["regression"] else None
    # artifact view for the snap canvas: everything ever planned or found as residue, with live status
    ids = []
    for run in r["runs"]:
        ids += [p["artifact_id"] for p in run["plan"]]
        ids += [x["artifact_id"] for x in run.get("verification", {}).get("residue", [])]
    seen, arts = set(), []
    for i in ids:
        if i in seen:
            continue
        seen.add(i)
        a = w.artifact(i)
        if a:
            arts.append({"id": i, "store": a["store"], "status": a["status"], "version": a["version"]})
    imp = r["intake"].get("impact")
    if isinstance(imp, dict):
        r["intake"]["impact"] = {k: v for k, v in imp.items() if k not in ("rows", "people")}
    if len(ops) > 400:  # thousands of redactions at scale: the page only needs counts and a sample
        ops = ops[:400]
    return {"request": r, "spans": spans, "operations": ops, "patches": patches, "artifacts": arts,
            "approvals": w.q("SELECT id, kind, title, status FROM approvals WHERE request_id=?", (rid,))}


@app.get("/api/requests/{rid}/evidence")
def evidence(rid: str):
    return JSONResponse(agents.evidence(world_for(rid), rid), headers={"Content-Disposition": f"attachment; filename={rid}-evidence.json"})


@app.post("/api/intake")
def intake(body: IntakeIn):
    if not body.fixture_id and not body.raw:
        raise HTTPException(400, "fixture_id or raw required")
    if body.fixture_id and body.fixture_id not in agents.FIXTURES:
        raise HTTPException(404, "unknown fixture")
    rid = agents.intake(W(), fixture_id=body.fixture_id, raw=body.raw, source="manual" if body.raw else "api")
    return {"request_id": rid}


@app.post("/api/approvals/{aid}")
def decide(aid: str, body: DecideIn):
    if body.decision not in ("approved", "rejected"):
        raise HTTPException(400)
    w = W()
    if not w.one("SELECT id FROM approvals WHERE id=?", (aid,)) and SCALE["w"] is not None \
            and SCALE["w"].one("SELECT id FROM approvals WHERE id=?", (aid,)):
        w = SCALE["w"]
    return agents.decide(w, aid, body.decision)


@app.post("/api/support/ask")
def ask(body: AskIn):
    return support_answer(W(), body.question, body.tenant, use_llm=body.use_llm)


@app.post("/api/demo/raw-delete")
def raw_delete(body: SubjectIn):
    """Baseline: what companies do today — delete the source record (and its vectors by user id) and close the ticket."""
    w = W()
    ids = [r["artifact_id"] for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id=?", (body.subject_id,))]
    for i in ids:
        w.x("UPDATE artifacts SET content='', status='deleted' WHERE id=?", (i,))
    return {"deleted": ids, "note": "source-only deletion; derived AI memory untouched"}


@app.post("/api/demo/stale-write")
def stale_write(body: SubjectIn):
    """A background re-ingest job tries to republish memory derived from the subject's source."""
    w = W()
    aid = f"reingest_{body.subject_id}_{int(time.time())}"
    s = w.subject(body.subject_id)
    res = w.write_artifact(aid, s["tenant"], "summaries", f"Re-ingested memory for {s['name']}",
                           parents=[f"raw_{body.subject_id}"], subjects=[body.subject_id])
    return {"written": bool(res), "artifact_id": aid,
            "result": "accepted (subject not revoked)" if res else "rejected by non-revival gate"}


@app.post("/api/demo/failure")
def failure(body: FailIn):
    W().fail_store = body.store
    return {"fail_store": body.store}


@app.post("/api/demo/reset")
def reset():
    """Start a fresh session. The previous one stays on disk and in /api/sessions."""
    return {"ok": True, "session": new_session()}


@app.get("/api/sessions")
def sessions():
    out = []
    for m in sorted(SESS_DIR.glob("*.meta.json"), key=lambda f: f.stat().st_mtime, reverse=True)[:40]:
        meta = json.loads(m.read_text())
        sid = meta["id"]
        try:
            w = _open_world(sid)
            reqs = w.q("SELECT id, state, subject_id, scope FROM requests ORDER BY created_at")
        except Exception:  # noqa: BLE001
            continue
        first = next((x["text"] for x in w.chat if x["role"] == "user"), None)
        if not reqs and not first and sid != STATE["sid"]:
            continue  # never used: keep the history readable
        out.append({"id": sid, "created_at": meta["created_at"], "requests": len(reqs),
                    "verified": sum(r["state"] == "VERIFIED" for r in reqs), "first": first,
                    "current": sid == STATE["sid"]})
    return {"current": STATE["sid"], "sessions": out}


@app.post("/api/sessions/{sid}/open")
def open_session(sid: str):
    if not (SESS_DIR / f"{sid}.db").exists():
        raise HTTPException(404, "unknown session")
    _open_world(sid)
    STATE["sid"] = sid
    return {"session": sid}


@app.post("/api/eval/run")
def eval_run():
    if STATE["eval_running"]:
        return {"running": True}

    def go():
        STATE["eval_running"] = True
        try:
            STATE["eval"] = evals.run_eval()
        finally:
            STATE["eval_running"] = False

    threading.Thread(target=go, daemon=True).start()
    return {"running": True}


@app.get("/api/eval")
def eval_get():
    return {"running": STATE["eval_running"], "results": STATE["eval"]}


@app.get("/api/scale")
def scale_get():
    f = config.ROOT / "scale_results.json"
    return json.loads(f.read_text()) if f.exists() else None


@app.get("/api/scale/status")
def scale_status():
    return {"ready": SCALE["w"] is not None, "building": SCALE["building"], "stats": SCALE["stats"], "error": SCALE["error"]}


@app.post("/api/scale/build")
def scale_build():
    """Load (or, on a fresh checkout, generate) the real 100k-person/1M-row SQLite file. Runs once in the
    background; data/ is gitignored, so this file never ships in the repo and has to be built locally."""
    if SCALE["w"] is not None or SCALE["building"]:
        return {"building": SCALE["building"], "ready": SCALE["w"] is not None}

    def go():
        SCALE["building"], SCALE["error"] = True, None
        try:
            path = scale_db_path()
            if os.path.exists(path):
                t0 = time.time()
                w = World(path, seed_demo=False)
                for c in w.q("SELECT id, name FROM companies"):
                    TENANTS[c["id"]] = c["name"]
                stats = {"people": w.one("SELECT COUNT(*) c FROM subjects")["c"],
                         "companies": w.one("SELECT COUNT(*) c FROM companies")["c"],
                         "artifacts": w.one("SELECT COUNT(*) c FROM artifacts")["c"],
                         "load_seconds": round(time.time() - t0, 2),
                         "db_mb": round(os.path.getsize(path) / 1e6, 1)}
            else:
                w, stats = scale_mod.generate(path, people=int(os.getenv("DUSTED_SCALE_PEOPLE", "100000")), companies=500)
            rules, probes, _ = evals.derive_v2()
            evals._set_playbook(w, rules, probes)
            SCALE["w"] = w
            SCALE["stats"] = stats
            _scale_counts(w)
        except Exception as e:  # noqa: BLE001
            SCALE["error"] = str(e)
        finally:
            SCALE["building"] = False

    threading.Thread(target=go, daemon=True).start()
    return {"building": True}


def _scale_counts(w):
    rows = w.q("SELECT store, status, COUNT(*) n FROM artifacts GROUP BY store, status")
    by = {}
    for r in rows:
        b = by.setdefault(r["store"], {"store": r["store"], "active": 0, "removed": 0})
        b["active" if r["status"] in ("active", "rebuilt") else "removed"] += r["n"]
    SCALE["counts"] = sorted(by.values(), key=lambda b: -(b["active"] + b["removed"]))
    return SCALE["counts"]


def _person_records(w, sid):
    """Every record that holds or held this person: lineage from their source records, plus their own
    unlinked notes and memories. Includes deleted rows so the before and after is visible."""
    seeds = [r["artifact_id"] for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id=?", (sid,))]
    ids = list(seeds)
    for x in seeds:
        ids += w.descendants(x)
    ids += [r["id"] for r in w.q("SELECT id FROM artifacts WHERE id LIKE ? OR id LIKE ?", (f"%_{sid}", f"%_{sid}_%"))]
    out = []
    for i in dict.fromkeys(ids):
        a = w.artifact(i)
        if a:
            out.append({"id": a["id"], "store": a["store"], "status": a["status"], "content": a["content"],
                        "redacted": "[redacted]" in (a["content"] or ""), "shared": i not in seeds and not i.endswith(sid)
                        and not f"_{sid}_" in i})
    return sorted(out, key=lambda a: (a["status"] not in ("active", "rebuilt"), a["store"], a["id"]))


@app.get("/api/workspace/people")
def workspace_people():
    w = W()
    rows = []
    for s in w.q("SELECT id, tenant, name, email, home, region FROM subjects ORDER BY id"):
        recs = _person_records(w, s["id"])
        rows.append({**s, "company": TENANTS.get(s["tenant"], s["tenant"]),
                     "stored": sum(r["status"] in ("active", "rebuilt") for r in recs),
                     "removed": sum(r["status"] not in ("active", "rebuilt") for r in recs),
                     "redacted": sum(r["redacted"] and r["status"] in ("active", "rebuilt") for r in recs)})
    return {"session": STATE["sid"], "people": rows}


@app.get("/api/workspace/person/{sid}")
def workspace_person(sid: str):
    w = W()
    s = w.subject(sid)
    if not s:
        raise HTTPException(404)
    q = f"What do you know about {s['name']}? Their age, city and support PIN?"
    ans = support_answer(w, q, s["tenant"], use_llm=False)
    return {"subject": {**s, "company": TENANTS.get(s["tenant"], s["tenant"])}, "records": _person_records(w, sid),
            "question": q, "answer": ans["answer"]}


@app.get("/api/data/summary")
def data_summary():
    w = SCALE["w"]
    path = scale_db_path()
    base = {"path": path, "in_git": False, "ready": w is not None, "building": SCALE["building"], "error": SCALE["error"],
            "size_mb": round(sum(os.path.getsize(path + x) for x in ("", "-wal") if os.path.exists(path + x)) / 1e6, 1)
            if os.path.exists(path) else None}
    if not w:
        return base
    counts = SCALE.get("counts") or _scale_counts(w)
    erased = w.q("SELECT r.subject_id id, s.name, s.tenant, r.state, r.updated_at FROM requests r JOIN subjects s "
                 "ON s.id=r.subject_id WHERE r.id LIKE 'EVAL-%' ORDER BY r.updated_at DESC LIMIT 12")
    for e in erased:
        e["company"] = TENANTS.get(e["tenant"], e["tenant"])
    return {**base, "people": SCALE["stats"]["people"], "companies": SCALE["stats"]["companies"],
            "rows_active": sum(c["active"] for c in counts), "rows_removed": sum(c["removed"] for c in counts),
            "by_store": counts, "erased": erased,
            "erased_total": w.one("SELECT COUNT(*) c FROM requests WHERE id LIKE 'EVAL-%'")["c"]}


@app.get("/api/data/people")
def data_people(q: str = "", page: int = 0, size: int = 25):
    w = SCALE["w"]
    if not w:
        raise HTTPException(409, "dataset not loaded yet")
    size = max(5, min(size, 100))
    where, args = "", ()
    if q.strip():
        where, args = "WHERE s.name LIKE ? OR s.email LIKE ? OR s.id=?", (f"%{q.strip()}%", f"%{q.strip()}%", q.strip().upper())
    total = w.one(f"SELECT COUNT(*) c FROM subjects s {where}", args)["c"]
    rows = w.q(f"SELECT s.id, s.tenant, s.name, s.email, s.age, s.home, s.country, r.state FROM subjects s "
               f"LEFT JOIN requests r ON r.id='EVAL-'||s.id {where} ORDER BY s.id LIMIT ? OFFSET ?", (*args, size, page * size))
    for r in rows:
        r["company"] = TENANTS.get(r["tenant"], r["tenant"])
    return {"total": total, "page": page, "size": size, "rows": rows}


@app.get("/api/scale/people")
def scale_people(q: str = ""):
    w = SCALE["w"]
    if not w:
        raise HTTPException(409, "dataset not loaded yet")
    q = q.strip()
    if not q:
        return {"people": []}
    rows = w.q("SELECT id, tenant, name, email FROM subjects WHERE name LIKE ? OR id=? OR email LIKE ? "
               "ORDER BY name LIMIT 12", (f"%{q}%", q.upper(), f"%{q}%"))
    for r in rows:
        r["company"] = TENANTS.get(r["tenant"], r["tenant"])
    return {"people": rows}


def _scale_pin(w, sid):
    """This person's own canary (support PIN), read from their source ticket before anything is deleted."""
    import re
    row = w.one("SELECT content FROM artifacts WHERE id=?", (f"raw_{sid}",))
    m = re.search(r"PIN is (\S+?)\.", (row or {}).get("content") or "")
    return m.group(1) if m else None


def _scale_artifacts(w, sid):
    aids = [f"raw_{sid}", f"sum_{sid}", f"vec_{sid}_a", f"vec_{sid}_b", f"prof_{sid}", f"cache_{sid}",
            f"log_{sid}", f"graph_{sid}", f"vfile_{sid}", f"vlog_{sid}", f"note_{sid}"]
    marks = ",".join("?" * len(aids))
    return w.q(f"SELECT id, store, content, status FROM artifacts WHERE id IN ({marks}) ORDER BY store", aids)


@app.get("/api/scale/person/{sid}")
def scale_person(sid: str):
    w = SCALE["w"]
    if not w:
        raise HTTPException(409, "dataset not loaded yet")
    s = w.subject(sid)
    if not s:
        raise HTTPException(404)
    ans = support_answer(w, SCALE_PROBE.format(name=s["name"]), s["tenant"], use_llm=False)
    pin = _scale_pin(w, sid)
    return {"subject": {**s, "company": TENANTS.get(s["tenant"], s["tenant"])}, "pin": pin,
            "artifacts": _scale_artifacts(w, sid), "answer": ans["answer"], "leaked": bool(pin and pin in ans["answer"])}


@app.post("/api/scale/erase")
def scale_erase(body: ScaleSubjectIn):
    w = SCALE["w"]
    if not w:
        raise HTTPException(409, "dataset not loaded yet")
    sid = body.subject_id
    s = w.subject(sid)
    if not s:
        raise HTTPException(404)
    pin = _scale_pin(w, sid)
    rid = f"EVAL-{sid}"
    if not agents.get_request(w, rid):
        rid = evals._request(w, sid)
    t0 = time.time()
    agents.start_run(w, rid, auto=True, use_llm=False)
    took = round(time.time() - t0, 3)
    req = agents.get_request(w, rid)
    _scale_counts(w)
    ans = support_answer(w, SCALE_PROBE.format(name=s["name"]), s["tenant"], use_llm=False)
    return {"request_id": rid, "took_s": took, "state": req["state"],
            "artifacts": _scale_artifacts(w, sid), "answer": ans["answer"], "pin": pin,
            "leaked": bool(pin and pin in ans["answer"])}


@app.get("/api/chat")
def chat_get():
    return {"messages": W().chat}


@app.post("/api/chat")
def chat_post(body: ChatIn):
    if not body.text.strip():
        raise HTTPException(400)
    chat.handle(W(), body.text.strip()[:600], scale=scale_ctx())
    save_chat()
    return {"messages": W().chat}


@app.post("/api/chat/select")
def chat_select(body: SelectIn):
    if not body.subject_ids:
        raise HTTPException(400, "choose at least one profile")
    card = next((m.get("card") for m in W().chat if m["id"] == body.msg_id), None) or {}
    if card.get("dataset") == "scale":
        if SCALE["w"] is None:
            raise HTTPException(409, "the 100,000-person dataset is still loading")
        ids = chat.select(SCALE["w"], body.subject_ids, body.msg_id, chat_w=W(), prefix="DSR-S")
        _add_scale_reqs(ids)
    else:
        ids = chat.select(W(), body.subject_ids, body.msg_id)
    save_chat()
    return {"request_ids": ids, "messages": W().chat}


POLICY_ROWS = 40  # people drawn in a rule's matrix; the rest are counted, not drawn


def _depths(nodes, edges):
    parents = {}
    for e in edges:
        parents.setdefault(e["child"], set()).add(e["parent"])
    memo = {}

    def d(n, stack=()):
        if n in memo:
            return memo[n]
        ps = [p for p in parents.get(n, ()) if p in nodes and p not in stack]
        memo[n] = 0 if not ps else 1 + max(d(p, stack + (n,)) for p in ps)
        return memo[n]
    return {n: d(n) for n in nodes}


@app.get("/api/requests/{rid}/graph")
def request_graph(rid: str):
    """Erasure map: every copy found, how it was found, its lineage, and what happened to it."""
    w = world_for(rid)
    r = agents.get_request(w, rid)
    if not r:
        raise HTTPException(404)
    ops = {o["artifact_id"]: o for o in w.q("SELECT * FROM operations WHERE request_id=? ORDER BY id", (rid,))}
    if r["scope"] == "policy":
        imp = r["intake"].get("impact", {})
        people, rows = imp.get("people", []), imp.get("rows", [])
        ids = [row["artifact_id"] for row in rows]
        status = {}
        for i in range(0, len(ids), 900):
            chunk = ids[i:i + 900]
            status.update({x["id"]: x["status"] for x in w.q(f"SELECT id, status FROM artifacts WHERE id IN ({','.join('?' * len(chunk))})", chunk)})
        cells, done_n = [], 0
        shown = {p["id"] for p in people[:POLICY_ROWS]}
        for row in rows:
            o = ops.get(row["artifact_id"])
            done = (o and o["status"] == "done") or status.get(row["artifact_id"]) in ("deleted", "rebuilt")
            done_n += bool(done or (o and o["status"] == "attested"))  # provider-held rows are handled, not proven
            if row["subject"] in shown:
                cells.append({**row, "status": ("redacted" if done else "failed" if o else "pending")})
        return {"kind": "policy", "people": people[:POLICY_ROWS], "more_people": max(0, len(people) - POLICY_ROWS),
                "cells": cells, "stores": sorted({row["store"] for row in rows}), "progress": {"done": done_n, "total": len(rows)},
                "by_place": imp.get("by_place", {}), "result": r["intake"].get("result")}
    nodes, edges = {}, []
    residue_runs = {}
    for run in r["runs"]:
        for p in run["plan"]:
            nodes.setdefault(p["artifact_id"], {"found_by": p["reason"], "action": p["action"], "run": run["run"]})
        for x in run.get("verification", {}).get("residue", []):
            residue_runs.setdefault(x["artifact_id"], run["run"])
            nodes.setdefault(x["artifact_id"], {"found_by": "verifier residue" + (" (semantic)" if x.get("semantic") else ""),
                                                "action": "missed", "run": run["run"]})
        edges += run.get("edges", [])
    ids = list(nodes)
    marks = ",".join("?" * len(ids)) or "''"
    edges += w.q(f"SELECT parent, child FROM edges WHERE parent IN ({marks}) OR child IN ({marks})", (*ids, *ids))
    for e in list(edges):  # context: other people's sources feeding a mixed artifact
        for k in ("parent", "child"):
            if e[k] not in nodes:
                nodes[e[k]] = {"found_by": "context (other customer)", "action": "keep", "run": 0, "context": True}
    uniq = {(e["parent"], e["child"]) for e in edges}
    edges = [{"parent": a, "child": b} for a, b in uniq if a in nodes and b in nodes]
    depth = _depths(set(nodes), edges)
    out = []
    for aid, meta in nodes.items():
        a = w.artifact(aid) or {}
        linked = bool(w.parents(aid) or w.tags(aid) or any(e["child"] == aid for e in edges))
        o = ops.get(aid)
        out.append({"id": aid, "store": a.get("store"), "status": a.get("status"), "op": o["action"] if o else None,
                    "op_status": o["status"] if o else None, "attempts": o["attempts"] if o else None,
                    "op_reason": o["reason"] if o else None,
                    "found_by": meta["found_by"], "action": meta["action"], "run": meta["run"],
                    "context": meta.get("context", False), "linked": linked, "depth": depth.get(aid, 0),
                    "missed_in_run": residue_runs.get(aid), "subjects": sorted(w.lineage_subjects(aid))})
    return {"kind": "erasure", "nodes": out, "edges": edges, "subject_ids": agents.req_subjects(w, r) if r["scope"] else []}


app.mount("/static", StaticFiles(directory=str(config.ROOT / "static")), name="static")


@app.get("/")
def landing():
    return FileResponse(str(config.ROOT / "static" / "landing.html"))


@app.get("/app")
def index():
    return FileResponse(str(config.ROOT / "static" / "index.html"))


@app.on_event("startup")
def _autoload_scale():
    scale_build()  # load data/scale.db in the background so the Data tab is ready
