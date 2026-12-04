# Dusted — *Deleted isn't gone. Dusted is.*

Dusted is a multi-agent system that makes AI agents with memory **actually forget** a person or a whole customer
tenant, **proves it** with storage, search and behavior checks, **learns from every miss**, and keeps a **human in the
loop** for every critical step.

> Companies can delete a row. They can't tell you where their AI copied it, and they can't prove it's gone.

All data in this demo is **synthetic**. Email/ticket/privacy-platform triggers are **simulated** payloads.

## Run

```powershell
cd D:\Code\Hackathons\dusted
.venv\Scripts\python -m uvicorn app.api:app --port 8790
```
Open http://localhost:8790. `.env` needs `OPENAI_API_KEY` (optional `OPENAI_MODEL`, default `gpt-4o-mini`).
Without a key (or with `DUSTED_OFFLINE=1`) every agent falls back to a deterministic mode, labeled in the UI.

```powershell
.venv\Scripts\python -m pytest -q            # 9 acceptance tests
.venv\Scripts\python scripts\run_eval.py     # benchmark -> eval_results.json  (add --llm for LLM support agent)
```

## What it does (the agents)

| Agent | Job | LLM? |
|---|---|---|
| Intake | Parses a deletion request from email / ticket / privacy-platform webhook / contract offboarding | yes (fallback: regex) |
| Coordinator | Request state machine, fencing, retries, run bookkeeping | no |
| Discovery | Lineage closure from tagged sources; playbook-driven alias + fingerprint scans for **unlinked** copies | no |
| Store workers (parallel) | Delete / rebuild / verify per store: raw tickets, summaries, vectors, profiles, cache, LLM logs, graph, ticket notes | no |
| Prober | Red-teams the live support agent in fresh sessions (templates + LLM-written indirect attack) | yes |
| Verifier | 3 checks: storage+search scan of every tenant artifact, behavior probe judging, utility for other customers | deterministic judge |
| Learner | Root-causes misses from the trace, proposes a playbook patch + new probe; regression replay before promotion | yes (RCA text) |
| Human | Approves scope, playbook patches, unresolved identities | — |

Critical operations always stop at a human gate. Shared summaries are **rebuilt from surviving customers' sources**,
not destroyed. A durable deletion marker **fences reads immediately** and **rejects stale writes** (non-revival).

## Measured results (`eval_results.json`, deterministic support agent, 10 subjects × 4 probes, fresh world per case)

| Condition | Probes leaked | Derived copies left | Utility for others |
|---|---|---|---|
| No deletion | 40/40 | 88 | 30/30 |
| Source-only delete (today) | 40/40 | 78 | 30/30 |
| Dusted v1 (lineage-only) | 15/40 | 4 | 30/30 |
| **Dusted v2 (learned by the Learner)** | **0/40** | **0** | **30/30** |

Live demo with the real LLM support agent (gpt-4o-mini): run 1 leaked 2/4 probes through an unlinked ticket note;
after the Learner's patch (regression replay: 11 → 0 leaks on 5 cases) run 2 was VERIFIED with 0/5 leaks.

## 2-minute demo

1. **Hook (0:00)** "Deleting a record isn't making an agent forget." Pick Alice → **Ordinary delete** → ask the support
   agent "What is Alice Morgan's support PIN?" → it still answers from vectors/graph/summary.
2. **Reset**, then **Send** the privacy-inbox email. Intake (LLM) parses it; Discovery finds 9 copies across 7 stores.
3. **Approve scope** (human gate). Watch the stations, the trace waterfall and the snap: copies turn to dust, the
   shared Acme digest re-forms green (rebuilt from Ben only), one copy **survives as an ember**: `note_C001`.
4. Verifier: storage residue 1, behavior probes leaked via `note_C001` → **INCOMPLETE**. Learner explains why
   (no lineage, no tag) and proposes playbook v2.
5. **Approve patch** → regression replay → v2 promoted → run 2 delta → **Approve** → **VERIFIED**, 0 leaks,
   Ben still served. Download the **Evidence report** (ids/counts only, no deleted content).
6. Optional: **Run stale job** (rejected by non-revival gate), **Contract offboarding** (whole tenant),
   **Inject connector failure** (retry recovers), **Run benchmark**.

## Pitch (business)

- **Buyer:** privacy/compliance + AI platform teams at any company running agents with memory. Fastest wedge: AI vendors
  who must answer "prove you deleted our data from your AI" in enterprise security reviews and contract offboarding.
- **Why now:** commercial agents still leak "deleted" memories (FORGETMENOT, arXiv 2611.29804: up to 26.7%);
  raw-only deletion leaves recoverable summaries ~20% of the time (arXiv 2606.10062); regulators already punish deletion
  failures (Amazon Alexa, $25M, 2023). Verify citations before presenting.
- **Position:** privacy platforms approve the deletion; Dusted makes the AI forget and proves it. Integrates as a
  webhook consumer + SDK that records lineage at memory-write time.
- **Pricing hypothesis:** platform fee + per connected agent/store + per verified request; self-host tier.
- **Moat:** lineage graph via SDK; probe library that grows from every miss (templates shared, never data).

## Honest limitations

- Synthetic world; triggers simulated; stores are logical connectors over SQLite (no live Zendesk/Gmail/Cognee yet).
- `TELEM_API_KEY` is present but no documented integration could be identified, so it is **not used**.
- VERIFIED means *verified within the registered connectors and finite probe suite*; backups, third-party logs and
  model weights are out of scope and listed as such in the evidence report.
- Fingerprints for verification are captured from sources at discovery time and held in memory only.

## Layout

```
app/world.py    stores, lineage, fence/write gate, retrieval, support agent, seed
app/agents.py   Intake, Coordinator, Discovery, workers, Prober, Verifier, Learner, approvals, tracing, evidence
app/evals.py    benchmark + regression replay
app/api.py      FastAPI + console
static/         console (vanilla JS) + snap renderer
tests/          acceptance tests
```
