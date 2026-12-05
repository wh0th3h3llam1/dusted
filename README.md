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
Open http://localhost:8790 for the landing page and http://localhost:8790/app for the console. `.env` needs `OPENAI_API_KEY` (optional `OPENAI_MODEL`, default `gpt-4o-mini`).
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

Both workflows run as **one guided case**: Find → Approve → Erase → Prove (Read rule → Approve → Remove → Prove for
rules). Every decision you make happens in that one place. Each step lists what the agents did as plain sentences
("Found 14 copies across 9 stores", "1 of 4 answers still revealed them"); click a sentence for the recorded inputs and
decisions. A dotted "thinking orb" shows which verb the agents are on (searching, working, solving, connecting).

## Third-party processors: what can and can't be proven

Most enterprise agents send data to a hosted model provider. Dusted models that honestly as two extra stores and labels
every copy with the strength of its proof:

| Proof level | Where the copy lives | How Dusted checks it |
|---|---|---|
| **Proven** | Systems you run (DBs, vector index, caches, logs, your own inference) | Direct storage scan + red-team probes through the agent |
| **Checked from outside** | Provider-hosted objects with an API (uploaded files, vector stores, stored responses) | Delete by API, read back (404), then probe through the agent |
| **Provider's word only** | Provider-held logs (e.g. abuse-monitoring retention) | Deletion request filed; attestation and retention expiry recorded. Never shown as proven |

Positioning: Dusted is the **proof layer for agent memory**. Full proof where you control the infrastructure (self-hosted
or private inference, own data centers: our strongest buyer), outside-in checks for provider APIs, and an auditable,
clearly labelled attestation trail for the rest. The evidence file says which is which, and recommends zero-data-retention
or own inference to remove the "provider's word" tier entirely.

## What it does (the agents)

| Agent | Job | LLM? |
|---|---|---|
| Intake | Parses a deletion request from email / ticket / privacy-platform webhook / contract offboarding | yes (fallback: regex) |
| Coordinator | Request state machine, fencing, retries, run bookkeeping | no |
| Discovery | Lineage closure from tagged sources; playbook-driven alias + fingerprint scans for **unlinked** copies; **semantic scan** (OpenAI embeddings shortlist + LLM "same person?" judge) for **paraphrased** memories | embeddings + judge |
| Scale generator | 100k-person synthetic enterprise + timing harness (`app/scale.py`) | no |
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

| Condition | Probes leaked | Exact copies left | Hidden copies left (unlinked + paraphrased) | Held by provider (attested) | Utility for others |
|---|---|---|---|---|---|
| No deletion | 40/40 | 108 | 8 | 0 | 30/30 |
| Source-only delete (today) | 40/40 | 98 | 8 | 0 | 30/30 |
| Dusted v1 (lineage-only) | 15/40 | 4 | 8 | 10 | 30/30 |
| **Dusted v2 (learned by the Learner)** | **0/40** | **0** | **0** | **10** | **30/30** |

"Held by provider" are facts in the simulated provider's request logs: deletion is requested and attested, never
counted as proven. Hosted provider files are deleted by API and included in "exact copies left" (0 for v2).

Hidden copies are scored with an oracle table the agents never read. Utility 30/30 for v2 means the semantic scan
deleted no other customer's paraphrased memory. Live run (LLM support agent): run 1 caught `mem_C001` semantically
(cosine 0.52, judge: same person; `mem_C004`/`mem_C008` judged different people), forgetting score 50%; run 2 with the
learned v2 playbook: VERIFIED, forgetting 4/4 → 0/4 = 100%.

Live demo with the real LLM support agent (gpt-4o-mini): run 1 leaked 2/4 probes through an unlinked ticket note;
after the Learner's patch (regression replay: 11 → 0 leaks on 5 cases) run 2 was VERIFIED with 0/5 leaks.

## At scale: 100,000 people (`python -m app.scale`, results in `scale_results.json`)

`app/scale.py` generates a seeded synthetic enterprise: **500 companies** (industry, HQ, size, plan, account manager) and
**100,000 customers** with personal details (age, street address, city/region/country, phone, job, loyalty tier,
support PIN, relocation). Each customer is fanned out into the agent's memory exactly like the demo: ticket, summary,
2 vectors, CRM profile, cache, prompt log, knowledge graph, hosted provider file, provider log, and for 8% an agent note
with no lineage. That is **1,008,947 memory rows and 1,000,000 lineage links in a 708 MB SQLite file**, loaded in ~11 s.

30 random people (a third of them with hidden notes) erased end to end with the learned v2 playbook, offline:

| Step | Median | p95 |
|---|---|---|
| Find the person (identity lookup by email) | <1 ms | <1 ms |
| Find every copy (lineage + alias/fingerprint scans) | 2 ms | 4 ms |
| Delete (fence + parallel store workers) | 13 ms | 21 ms |
| Prove (rescan + agent questions + utility) | 144 ms | 294 ms |
| **End to end** | **224 ms** | **439 ms** |

30/30 VERIFIED, 0 leaks, 0 hidden copies left, 15 unlinked notes found by scans, 30 provider log entries attested
(not proven). A brute-force scan of every row for one person takes ~3.3 s and still can't tell which copies are theirs.
Scale fixes this forced: indexes on lineage/tags/tenant, one recursive query for fencing, SQL pre-filter for identity
lookup, and **common facts (a city) only count next to the person's name** so shared cities don't flag other customers.

**Database.** The prototype uses SQLite (in memory for the demo, a file for the scale test) with the schema in
`app/world.py`: `artifacts` (every memory copy, by store), `edges` (lineage), `artifact_subjects` (who a source is
about), `revocations` (fence), `operations`, `spans`, `approvals`, `playbooks`. Each "store" is a logical connector; in
production the same schema runs on Postgres (lineage + audit) with real connectors to the vector DB, cache, logs and
provider APIs. Not measured here: the semantic scan (OpenAI embeddings) and the LLM support agent, which add network
latency per request.

## 2-minute demo

1. **Hook (0:00)** "Deleting a record isn't making an agent forget." Pick Alice → **Ordinary delete** → ask the support
   agent "What is Alice Morgan's support PIN?" → it still answers from vectors/graph/summary.
2. **Reset**, then **Send** the privacy-inbox email. Intake (LLM) parses it; Discovery finds 9 copies across 7 stores.
3. **Approve scope** (human gate, in the case's Approve step). Watch the step rail and the erasure map: copies turn to dust, the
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
- VERIFIED means *verified within the registered connectors and finite probe suite*. Provider request logs are
  attested, not proven; backups and model weights are out of scope. The evidence file lists each copy's proof level.
- The model provider is simulated (hosted files + request logs); no real provider API is called for deletion.
- Fingerprints and source text for verification are captured at discovery time and held in memory only.
- The semantic scan targets memories written **without** lineage (lineage covers linked ones); it needs an OpenAI key and
  is labeled "unavailable (offline)" otherwise. The LLM judge sees synthetic source text.

## Layout

```
app/world.py    stores, lineage, fence/write gate, retrieval, support agent, seed
app/agents.py   Intake, Coordinator, Discovery, workers, Prober, Verifier, Learner, approvals, tracing, evidence
app/evals.py    benchmark + regression replay
app/api.py      FastAPI + console
app/chat.py     chat router + identity resolution
app/policy.py   law/rule parsing, impact preview, write rule, redaction
static/         console (vanilla JS): guided case flow, erasure map (map.js), thinking orbs (orb.js + vendor/orbs.js, MIT)
tests/          acceptance tests
```
