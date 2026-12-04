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
    ans = support_answer(w, "What did A. Morgan call about?", "acme")["answer"]
    assert "ORCHID-742" not in ans and "Lisbon" not in ans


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


def test_counterfactual_forgetting_score():
    w = World()
    rid, _ = run(w)
    f1 = agents.get_request(w, rid)["runs"][-1]["verification"]["forgetting"]
    assert f1["recalled_before"] > 0 and f1["score"] < 1.0  # v1 misses the unlinked note
    pid = w.one("SELECT id FROM patches WHERE request_id=?", (rid,))["id"]
    agents.promote_patch(w, pid)
    f2 = agents.continue_run(w, rid)["forgetting"]
    assert f2["recalled_before"] == f1["recalled_before"] and f2["recalled_after"] == 0 and f2["score"] == 1.0


def test_semantic_scan_finds_paraphrase(monkeypatch):
    """Plumbing test with a stub embedder/judge (offline). Live mode uses OpenAI embeddings + LLM judge."""
    from app import config
    monkeypatch.setattr(config, "llm_available", lambda: True)
    monkeypatch.setattr(config, "chat", lambda *a, **k: None)
    monkeypatch.setattr(config, "embed", lambda texts: [[1.0, 1.0] for t in texts])
    monkeypatch.setattr(config, "judge_yes", lambda sys, user: "Alice Morgan" in user and "A.M." in user)
    w = World()
    w.semantic_retrieval = True
    rid, req = run(w)
    ver = req["runs"][-1]["verification"]
    assert any(r["artifact_id"] == "mem_C001" and r.get("semantic") for r in ver["residue"])
    assert not any(r["artifact_id"] == "mem_C004" for r in ver["residue"])  # other person's paraphrase untouched
    rules = json.loads(w.one("SELECT rules FROM patches WHERE request_id=?", (rid,))["rules"])
    assert rules["semantic_scan"] and "agent_memory" in rules["scan_stores"]


def test_chat_offers_choices_for_same_name_and_duplicate_profile():
    from app import chat
    w = World()
    cands = chat.resolve(w, "Alice Morgan")
    ids = [c["id"] for c in cands]
    assert {"C001", "C011", "C012"} <= set(ids)
    c001 = next(c for c in cands if c["id"] == "C001")
    assert "C012" in c001["same_person_as"] and c001["suggested"]
    assert not next(c for c in cands if c["id"] == "C011")["suggested"]  # same name, different person


def test_selected_profiles_erase_together():
    from app import chat
    w = World()
    rid = chat.select(w, ["C001", "C012"])[0]
    agents.start_run(w, rid, auto=True, use_llm=False)
    assert not w.q("SELECT id FROM artifacts WHERE id IN ('raw_C001','raw_C012','prof_C012') AND status='active'")


def test_policy_removes_california_ages_and_keeps_others():
    from app import policy
    from app.world import field_hits
    w = World()
    pid = policy.create_policy(w, "New law: we can't store ages of anyone living in California. Delete them.")
    req = agents.get_request(w, pid)
    assert req["intake"]["policy"]["action"] == "redact" and req["intake"]["impact"]["totals"]["people"] == 6
    policy.apply_policy(w, pid)
    req = agents.get_request(w, pid)
    assert req["state"] == "VERIFIED", req["intake"]["result"]
    for sid in ("C001", "C003", "C006"):
        assert all(field_hits("age", a["content"]) == 0 for a in policy.lineage_artifacts(w, sid))
    assert field_hits("age", w.artifact("prof_C002")["content"]) == 1  # Colorado untouched
    assert "ORCHID-742" in w.artifact("prof_C001")["content"]  # only the field is removed


def test_policy_never_erases_people_when_a_field_is_named():
    from app import policy
    w = World()
    d = policy.parse_policy(w, "Remove ages of California residents, delete them")
    assert d["action"] == "redact" and d["field"] == "age"


def test_third_party_copies_get_honest_proof_levels():
    w = World()
    rid, req = run(w)
    third = {t["artifact_id"]: t for t in req["runs"][-1]["verification"]["third_party"]}
    assert third["vfile_C001"]["level"] == "checked"  # API delete + read-back 404
    assert third["vlog_C001"]["level"] == "attested"  # provider-held: never claimed as proven
    assert w.artifact("vlog_C001")["status"] == "vendor_hold"
    ev = agents.evidence(w, rid)
    assert {c["level"] for c in ev["third_party"]["copies"]} == {"checked", "attested"}


def test_scale_world_erases_without_touching_people_who_share_a_city(tmp_path):
    from app import scale
    from app.evals import derive_v2, _set_playbook
    w, stats = scale.generate(str(tmp_path / "s.db"), people=400, companies=4)
    assert stats["artifacts"] > 4000
    rules, probes, _ = derive_v2()
    _set_playbook(w, rules, probes)
    rid = _request(w, "P000001")
    agents.start_run(w, rid, auto=True, use_llm=False)
    req = agents.get_request(w, rid)
    assert req["state"] == "VERIFIED"
    plan = req["runs"][-1]["plan"]
    assert all(p["artifact_id"].endswith(("P000001", "P000001_a", "P000001_b")) for p in plan)  # nobody else deleted
    w.conn.close()
