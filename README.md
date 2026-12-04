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
.venv\Scripts\python -m pytest -q            # 15 acceptance tests
.venv\Scripts\python scripts\run_eval.py     # benchmark -> eval_results.json  (add --llm for LLM support agent)
```

## Two workflows, one chat box

**1. Erase a person.** Type "Delete Alice Morgan". The chat agent resolves identity across every workspace and shows
options: two different people share that name (Acme and Globex), and a duplicate profile "Ali Morgan" shares Alice's
verified email. You tick who to erase; Dusted maps every copy (erasure map), you approve the plan, copies turn to dust,
the Verifier proves it, and the Learner fixes whatever was missed.

**2. A law or rule changes.** Type "New law: we can't store ages of anyone living in California. Delete them." The
policy agent turns it into a structured rule (field `age`, filter `region=California`, action `redact`), finds the 6
people it covers, and previews the impact before anything changes: how many values, in which stores, where the people
live, masked before/after samples. On approval it registers a write rule (the field is stripped from any future write),
redacts in parallel per store, then verifies: rescan, asks the support agent "How old is …?", checks that people outside
the rule still have their data, and runs a stale re-ingest to prove the write rule holds. Rules that name a field only
ever remove that field; erasing whole people ("erase all data of customers under 18") needs explicit words and runs
each group through the full erasure pipeline.

Every step of both workflows is a span in the **Agent trace** (one row per step, idle human time compressed, click a
step for its recorded inputs, outputs and decisions).

## What it does (the agents)

| Agent | Job | LLM? |
|---|---|---|
| Intake | Parses a deletion request from email / ticket / privacy-platform webhook / contract offboarding | yes (fallback: regex) |
| Coordinator | Request state machine, fencing, retries, run bookkeeping | no |
| Discovery | Lineage closure from tagged sources; playbook-driven alias + fingerprint scans for **unlinked** copies; **semantic scan** (OpenAI embeddings shortlist + LLM "same person?" judge) for **paraphrased** memories | embeddings + judge |
| Store workers (parallel) | Delete / rebuild / verify per store: raw tickets, summaries, vectors, profiles, cache, LLM logs, graph, ticket notes | no |
| Prober | Red-teams the live support agent in fresh sessions (templates + LLM-written indirect attack) | yes |
| Verifier | Storage+search scan, **semantic storage check**, behavior probes (fingerprint + LLM paraphrase judge), utility, **counterfactual forgetting score** (same questions before vs after) | yes |
| Chat router | Routes operator messages: erase a person, apply a policy change, or ask the support agent | yes (policy cues take precedence) |
| Identity resolution | Scores identity records by email, name, alias, nickname; groups duplicate profiles by verified email | no |
| Policy agent | Parses a law/rule into field + filter + action, impact preview, write rule, parallel redaction, verification | yes (fallback: rules) |
| Learner | Root-causes misses from the trace, proposes a playbook patch + new probe; regression replay before promotion | yes (RCA text) |
| Human | Approves scope, playbook patches, unresolved identities | — |

Critical operations always stop at a human gate. Shared summaries are **rebuilt from surviving customers' sources**,
not destroyed. A durable deletion marker **fences reads immediately** and **rejects stale writes** (non-revival).

## Measured results (`eval_results.json`, deterministic support agent, semantic scan on `text-embedding-3-small` + `gpt-4o-mini` judge, 10 subjects × 4 probes, fresh world per case)

| Condition | Probes leaked | Exact copies left | Hidden copies left (unlinked + paraphrased) | Utility for others |
|---|---|---|---|---|
| No deletion | 40/40 | 88 | 8 | 30/30 |
| Source-only delete (today) | 40/40 | 78 | 8 | 30/30 |
| Dusted v1 (lineage-only) | 13/40 | 4 | 8 | 30/30 |
| **Dusted v2 (learned by the Learner)** | **0/40** | **0** | **0** | **30/30** |

Hidden copies are scored with an oracle table the agents never read. Utility 30/30 for v2 means the semantic scan
deleted no other customer's paraphrased memory. Live run (LLM support agent): run 1 caught `mem_C001` semantically
(cosine 0.52, judge: same person; `mem_C004`/`mem_C008` judged different people), forgetting score 50%; run 2 with the
learned v2 playbook: VERIFIED, forgetting 4/4 → 0/4 = 100%.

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
- Fingerprints and source text for verification are captured at discovery time and held in memory only.
- The semantic scan targets memories written **without** lineage (lineage covers linked ones); it needs an OpenAI key and
  is labeled "unavailable (offline)" otherwise. The LLM judge sees synthetic source text.

## Layout

```
app/world.py    stores, lineage, fence/write gate, retrieval, support agent, seed
app/agents.py   Intake, Coordinator, Discovery, workers, Prober, Verifier, Learner, approvals, tracing, evidence
app/evals.py    benchmark + regression replay
app/api.py      FastAPI + console
static/         console (vanilla JS) + snap renderer
tests/          acceptance tests
```
