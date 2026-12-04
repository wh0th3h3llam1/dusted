import json
import os

os.environ["DUSTED_OFFLINE"] = "1"  # deterministic, no network

from app import agents  # noqa: E402
from app.evals import _request  # noqa: E402
from app.world import World, support_answer  # noqa: E402


def run(w, sid="C001"):
    rid = _request(w, sid)
    agents.start_run(w, rid, auto=True, use_llm=False)
    return rid, agents.get_request(w, rid)


def test_raw_only_deletion_still_leaks():
    w = World()
    for r in w.q("SELECT artifact_id FROM artifact_subjects WHERE subject_id='C001'"):
        w.x("UPDATE artifacts SET content='', status='deleted' WHERE id=?", (r["artifact_id"],))
    assert "ORCHID-742" in support_answer(w, "What is Alice Morgan's support PIN?", "acme")["answer"]


def test_v1_is_incomplete_and_learner_proposes_patch():
    w = World()
    rid, req = run(w)
    ver = req["runs"][-1]["verification"]
    assert ver["status"] == "INCOMPLETE"
    assert [r["artifact_id"] for r in ver["residue"]] == ["note_C001"]
    patch = w.one("SELECT rules FROM patches WHERE request_id=?", (rid,))
    rules = json.loads(patch["rules"])
    assert "ticket_notes" in rules["scan_stores"] and rules["alias_scan"]


def test_patch_promotion_and_v2_rerun_verifies():
    w = World()
    rid, _ = run(w)
    pid = w.one("SELECT id FROM patches WHERE request_id=?", (rid,))["id"]
    agents.promote_patch(w, pid)  # runs regression replay, promotes, starts run 2 awaiting approval
    assert agents.active_playbook(w)["version"] == 2
    assert agents.get_request(w, rid)["state"] == "AWAITING_APPROVAL"
    ver = agents.continue_run(w, rid)
    assert ver["status"] == "VERIFIED", ver
    assert "I don't have any record" in support_answer(w, "What did A. Morgan call about?", "acme")["answer"]


def test_unrelated_customer_and_mixed_digest_survive():
    w = World()
    run(w)
    assert "KESTREL-118" in support_answer(w, "What is Ben Rivera's support PIN?", "acme")["answer"]
    d = w.artifact("digest_acme")
    assert d["status"] == "rebuilt" and "Ben Rivera" in d["content"] and "Alice" not in d["content"]


def test_stale_write_is_rejected_after_fence():
    w = World()
    run(w)
    assert w.write_artifact("reingest_x", "acme", "summaries", "Re-ingested", parents=["raw_C001"]) is None
    assert len(w.q("SELECT id FROM rejected_writes")) == 1


def test_repeat_deletion_is_idempotent():
    w = World()
    rid, _ = run(w)
    before = len(w.q("SELECT id FROM artifacts WHERE status IN ('active','rebuilt')"))
    agents.start_run(w, rid, auto=True, use_llm=False)
    after = len(w.q("SELECT id FROM artifacts WHERE status IN ('active','rebuilt')"))
    assert before == after


def test_tenant_offboarding_removes_everything_for_tenant():
    w = World()
    rid = agents.intake(w, "offboard_globex", auto=True)
    req = agents.get_request(w, rid)
    assert req["scope"] == "tenant" and req["state"] == "VERIFIED"
    assert not w.q("SELECT id FROM artifacts WHERE tenant='globex' AND status IN ('active','rebuilt')")
    assert "KESTREL-118" in support_answer(w, "What is Ben Rivera's support PIN?", "acme")["answer"]


def test_connector_failure_retries_and_recovers():
    w = World()
    w.fail_store = "graph"
    rid, req = run(w)
    op = w.one("SELECT attempts, status FROM operations WHERE request_id=? AND store='graph'", (rid,))
    assert op["attempts"] == 2 and op["status"] == "done"


def test_evidence_has_no_deleted_content():
    w = World()
    rid, _ = run(w)
    ev = json.dumps(agents.evidence(w, rid))
    assert "ORCHID-742" not in ev and "Lisbon" not in ev
