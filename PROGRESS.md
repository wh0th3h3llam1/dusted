# PROGRESS — 2026-12-04

## Status
| Area | State | Evidence |
|---|---|---|
| Intake agent (LLM + fallback) | VERIFIED | email parsed by gpt-4o-mini in browser run |
| Discovery v1/v2, lineage, rebuild of mixed digest | VERIFIED | tests: v1 incomplete, v2 verified, digest rebuilt without Alice |
| Fence + non-revival gate | VERIFIED | test_stale_write_is_rejected_after_fence |
| Parallel store workers + retry on injected failure | VERIFIED | test_connector_failure_retries_and_recovers |
| Prober + Verifier (3 checks) | VERIFIED | browser: run1 2/4 leaked via note_C001; run2 0/5 |
| Learner + human patch approval + regression replay | VERIFIED | browser: 11 → 0 leaks on replay, v2 promoted |
| Tenant offboarding | VERIFIED | test_tenant_offboarding_removes_everything_for_tenant |
| Evidence report without deleted content | VERIFIED | test_evidence_has_no_deleted_content |
| Benchmark | VERIFIED | eval_results.json (deterministic mode) |
| Console UI + snap | PASS (browser QA, no console errors) | screenshots during build |
| Real email/ticket connectors | MOCKED (simulated payloads) | labeled in UI |
| Cognee / Superlinked / Bright Data | NOT BUILT (roadmap) | — |
| TELEM_API_KEY | NOT USED — no documented integration found | — |

## RESUME HERE
1. `.venv\Scripts\python -m uvicorn app.api:app --port 8790`, rehearse README demo twice.
2. Optional: `scripts\run_eval.py --llm` for LLM-mode numbers (slower, costs tokens).
3. Optional next: Cognee connector, real Gmail/Zendesk intake, 3D Effigy scene.
