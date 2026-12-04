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
STATE = {"w": World(), "eval": None, "eval_running": False}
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
    return STATE["w"]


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
    spans = w.q("SELECT status FROM spans")
    done = [r for r in reqs if r["state"] in ("VERIFIED",)]
    return {
        "llm": {"available": config.llm_available(), "model": config.MODEL, "last_error": config.LAST_ERROR["msg"]},
        "telem": "TELEM_API_KEY present but no documented integration found; not used",
        "playbook": {"version": pb["version"], "rules": pb["rules"], "probes": pb["probes"], "note": pb["note"]},
        "playbooks": w.q("SELECT version, status, note FROM playbooks ORDER BY version"),
        "requests": reqs, "approvals": approvals,
        "fixtures": {k: {"label": v["label"], "source": v["source"], "raw": v["raw"]} for k, v in agents.FIXTURES.items()},
        "subjects": w.q("SELECT id, tenant, name FROM subjects"),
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
    w = W()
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
    return {"request": r, "spans": spans, "operations": ops, "patches": patches, "artifacts": arts,
            "approvals": w.q("SELECT id, kind, title, status FROM approvals WHERE request_id=?", (rid,))}


@app.get("/api/requests/{rid}/evidence")
def evidence(rid: str):
    return JSONResponse(agents.evidence(W(), rid), headers={"Content-Disposition": f"attachment; filename={rid}-evidence.json"})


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
    return agents.decide(W(), aid, body.decision)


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
    STATE["w"] = World()
    return {"ok": True}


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
                stats = {"people": w.one("SELECT COUNT(*) c FROM subjects")["c"],
                         "companies": w.one("SELECT COUNT(*) c FROM companies")["c"],
                         "artifacts": w.one("SELECT COUNT(*) c FROM artifacts")["c"],
                         "load_seconds": round(time.time() - t0, 2),
                         "db_mb": round(os.path.getsize(path) / 1e6, 1)}
            else:
                w, stats = scale_mod.generate(path, people=100_000, companies=500)
            rules, probes, _ = evals.derive_v2()
            evals._set_playbook(w, rules, probes)
            SCALE["w"] = w
            SCALE["stats"] = stats
        except Exception as e:  # noqa: BLE001
            SCALE["error"] = str(e)
        finally:
            SCALE["building"] = False

    threading.Thread(target=go, daemon=True).start()
    return {"building": True}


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
    chat.handle(W(), body.text.strip()[:600])
    return {"messages": W().chat}


@app.post("/api/chat/select")
def chat_select(body: SelectIn):
    if not body.subject_ids:
        raise HTTPException(400, "choose at least one profile")
    return {"request_ids": chat.select(W(), body.subject_ids, body.msg_id), "messages": W().chat}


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
    w = W()
    r = agents.get_request(w, rid)
    if not r:
        raise HTTPException(404)
    ops = {o["artifact_id"]: o for o in w.q("SELECT * FROM operations WHERE request_id=? ORDER BY id", (rid,))}
    if r["scope"] == "policy":
        imp = r["intake"].get("impact", {})
        people = imp.get("people", [])
        cells = []
        for row in imp.get("rows", []):
            o = ops.get(row["artifact_id"])
            a = w.artifact(row["artifact_id"]) or {}
            done = (o and o["status"] == "done") or a.get("status") in ("deleted", "rebuilt")  # erase runs record ops on child DSRs
            cells.append({**row, "status": ("redacted" if done else "failed" if o else "pending")})
        return {"kind": "policy", "people": people, "cells": cells, "stores": sorted({c["store"] for c in cells}),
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
def index():
    return FileResponse(str(config.ROOT / "static" / "index.html"))
