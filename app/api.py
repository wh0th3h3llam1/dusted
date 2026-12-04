"""Dusted HTTP API + console. Run: .venv/Scripts/python -m uvicorn app.api:app --port 8790"""
import json
import threading
import time

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import agents, chat, config, evals, policy
from .world import World, support_answer

app = FastAPI(title="Dusted")
STATE = {"w": World(), "eval": None, "eval_running": False}
try:
    STATE["eval"] = json.loads((config.ROOT / "eval_results.json").read_text())
except Exception:  # noqa: BLE001
    pass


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
