# Dusted: agent handoff

_Written 2026-12-04. The last commit is `5cb6d1d` on `main`, pushed to https://github.com/wh0th3h3llam1/dusted. The working tree was clean when this file was written; this file is the only uncommitted change._

## 1. The event and the product

- **Hackathon:** "Making Agents Reliable in the Enterprise" (super{set}), December 4, 2026. **Submissions are due at 4:50 PM PT.**
- **Product:** Dusted. Tagline: _"Deleted isn't gone. Dusted is."_
- **What it does:** a multi-agent system that makes AI agents with memory forget people. It does four things:
  1. Finds every copy of a person's data: tickets, summaries, embeddings, caches, prompt logs, graph memory, and copies held by a model provider.
  2. Asks a human to approve before deleting anything.
  3. Erases the copies, and rebuilds shared artifacts without that person's data.
  4. Proves the erasure: it rescans storage, asks the agent fresh questions, and checks that everyone else's data is still served. It also learns from anything it missed: it proposes a playbook fix, a human approves it, and it replays the case.
- **Demo company:** Northwind, an AI support assistant. Customer workspaces are Acme and Globex.

## 2. Standing rules from the user (follow these)

1. **Don't ask the user questions. Build everything yourself.**
2. **Use the user's design skills for every UI change:** taste-skill, impeccable, emilkowalski, ui-ux-pro-max, shadcn, elayadesign, lenis. References: smoothui.dev, cult-ui.com, github.com/Jakubantalik/thinking-orbs. This is saved in memory (`ui-changes-use-provided-skills.md`).
3. **No generic AI look:** no purple or neon. Keep the light theme and the existing palette (slate plus brand accents). Respect `prefers-reduced-motion`.
4. **API keys:** they live in `D:\Code\Hackathons\dusted\.env` (`OPENAI_API_KEY`, `TELEM_API_KEY`). Never print their values and never commit `.env`. It is already in `.gitignore`.
5. **Git:** commit and push to `main` after each round of work. End commit messages with the `Co-Authored-By` line.

## 3. Stack and how to run it

- **Backend:** Python 3.13 venv at `.venv`, FastAPI and uvicorn on **port 8790**. `.claude/launch.json` has the "dusted" config, so start it with `preview_start {name:"dusted"}`.
- **Database:**
  - The live demo uses in-memory SQLite.
  - The scale test uses a SQLite file, `data/scale.db`, with WAL and indexes. `data/` is gitignored.
- **AI model:** OpenAI `gpt-4o-mini`. Every LLM call has a deterministic fallback, so everything runs offline too.
- **Frontend:** vanilla JS with no build step, in `static/`. Vendored libraries are in `static/vendor/`: `orbs.js` (thinking-orbs, MIT), `lenis.js` and `lenis.css` (Lenis 1.3.27, MIT).
- **Tests:** `.venv/Scripts/python -m pytest -q`. **17 tests pass.**
- **Scale benchmark:** `python -m app.scale --people 100000 --companies 500 --sample 30` writes `scale_results.json`, which the `/api/scale` endpoint serves.
- **Demo reset:** `POST /api/demo/reset`. The Reset button in the header does the same. `/api/reset` does not exist.

## 4. Files

| File | What it holds |
|---|---|
| `app/world.py` | Schema (stores, artifacts, edges, tags, subjects, companies, ops, spans) and indexes. Seeds the demo. `STORES`, `RETRIEVABLE`, `PROCESSORS` (vendor_files: api_readback; vendor_logs: attestation with 30-day retention), `VENDOR_HOLD`. Fencing uses a recursive CTE, cached and invalidated on writes. |
| `app/agents.py` | The agent pipeline: coordinator, discovery, remediation (`apply_op`), verifier, prober, learner. `third_party_proof()` gives each provider copy a level: checked, attested or open. `mentions()` matching: facts that contain a digit always count; common facts such as a city count only next to the person's name or alias. |
| `app/policy.py` | Policy rules, for example "can't store ages of anyone in California". Redacts matching values across stores and returns `third_party` proof levels. |
| `app/chat.py` | Parses chat messages and resolves people. `resolve` filters in SQL first, by email or by 3-letter name prefix, so lookups take under 1 ms at 100k people. |
| `app/evals.py` | Benchmark metrics, including `provider_held`. |
| `app/api.py` | FastAPI routes: chat, requests, decide/approve, graph, `/api/scale`, `/api/demo/reset`. |
| `app/scale.py` | Generates 100k synthetic people and 500 companies, then times find and delete with the v2 playbook. |
| `tests/test_core.py` | 17 tests, covering third-party proof levels and a scale test where people share a city. |
| `static/index.html` | Header with Workspace/Benchmark tabs, a status island and Reset. A `#tprog` progress bar. Chat (`#msgsWrap > #msgs`) and the case panel (`#caseWrap > #case`). Scripts load in this order: lenis, orbs, `orb.js`, `map.js`, `app.js`. |
| `static/orb.js` | `Orb.html(state,size,label,dark)`, `Orb.scan(root)`, and `Orb.VERB`, which maps each agent state to an orb. One shared requestAnimationFrame loop draws them all. |
| `static/map.js` | `DustMap.erasure` (the "Every copy" map) and `DustMap.impact` (the policy table). Both replay deletions through a queue: `schedule` / `pump`. Copies go one at a time at 520 ms each, with a 1500 ms clip-path sweep and canvas dust. Policy cells go at 170 ms each. Dust particles age by elapsed time and use requestAnimationFrame with a 60 ms timer as backup, so a throttled pane can't freeze them. |
| `static/app.js` | All UI logic: polling, the guided case flow, decide buttons, sentences that describe what the agents did, `playback()` (the case stays on the Erase step until the replay ends), Lenis instances (`smooth.chat`, `smooth.case`), view transitions on user actions only, and `scaleHTML`. |
| `static/style.css` | v3 styles (rail, stage, decide, activity, proof levels, map card, scale panel) and a v4 motion block (tprog, orbs, mapstat, targeted/dissolve/ghost nodes, cell fill, reduced-motion overrides). |
| `README.md` | Guided flow, third-party proof-level table and positioning, benchmark table, the "At scale: 100,000 people" timings and database section, limitations. |

## 5. What has been built (all committed)

1. **Core multi-agent erasure.**
   - The pipeline is: find copies → human approval → erase or rebuild → prove.
   - Proof means a storage rescan, behavioural probes that ask the agent about the person, and utility checks that everyone else is still served.
   - Run 1 misses some copies on purpose: an unlinked note and a memory entry.
   - The learner proposes a playbook fix. Once a human approves it, the case is replayed and reaches VERIFIED.
2. **Policy rules.** Example: "New law: we can't store ages of anyone living in California. Delete them." It shows an impact table (people × stores), redacts the values, and a test proves a stale job can't add them back.
3. **Benchmark tab.** Compares intact, raw_only, dusted_v1 and dusted_v2.
   - dusted_v2 leaves 0 of 40 facts and 0 stored, keeps 30 of 30 utility checks, and 10 copies are provider-held.
   - It also shows the scale panel.
4. **Simplified UI.**
   - One guided case flow: Find → Approve → Erase → Prove (policies use Read rule → Approve → Remove → Prove).
   - All approvals happen in one place.
   - Plain-English activity sentences replaced the trace waterfall chart.
   - Smooth view transitions.
5. **Third-party data (the judge's question).**
   - Copies at a model provider get one of three honest proof levels:
     - **Proven:** systems the customer runs.
     - **Checked from outside:** the provider API returned 200 on delete and 404 on read-back.
     - **Provider's word only:** shown as `vendor_hold` / attested, with the date retention ends.
   - **Positioning:** Dusted can fully prove erasure for enterprises running local or self-hosted inference. For third-party providers it gives the strongest evidence available and is explicit about what can't be proven. This is in the README.
6. **Scale: 100,000 synthetic people and 500 companies.**
   - The data is SQLite with indexes. Each person fans out into about 10 artifacts. 8% also have an unlinked note.
   - Timings are in `scale_results.json` and the README.
   - Fixes made for scale:
     - false matches on shared cities, fixed by `mentions()`
     - the identity lookup took 1.25 s, now under 1 ms
     - a random return-days value broke a utility check, now fixed at 30 days
7. **Motion (latest round, `5cb6d1d`).**
   - Thinking orbs on every working or waiting state.
   - The top progress bar.
   - Deletion replay: copies one at a time on the map, cells row by row in the policy table.
   - Lenis smooth scrolling and thin scrollbars.
   - Dust particles can't freeze anymore.
   - A case with nothing to delete says "No copies found" instead of "Mapping copies…".

## 6. Checked in the browser

- **Erasure flow:** approving holds the case on the Erase step while copies are removed one at a time ("Removing X · n of m copies done"). Run 1 ends INCOMPLETE as designed. The dust clears afterwards (0 particles, no animation running).
- **Approving the fix:** this was checked in an earlier round, before the latest dust fix. Run 2 reaches VERIFIED with 16 of 16 copies handled.
- **Policy rule:** the cells fill one at a time ("23 of 28 records done"), then the case reaches VERIFIED.
- **Benchmark:** the scale panel renders.
- **Tests:** 17 pass.

## 7. Remaining and optional (next steps, in priority order)

1. **Submission materials, which the 4:50 PM PT deadline needs:**
   - a short demo script or video walkthrough
   - the submission write-up
   - check that the README matches the latest UI (copy-by-copy replay, orbs, smooth scrolling)
2. **Quick QA of what wasn't checked closely:**
   - Lenis smooth scrolling in both panels (mouse wheel)
   - a mobile or narrow viewport
   - the reduced-motion mode
   - after the dust fix, approve the playbook fix in run 2 and watch the replay through to VERIFIED
3. **Optional polish:**
   - a speed toggle (1×/2×) or "skip replay" on the deletion playback for long cases
   - a column-by-column option in the policy table (today it runs row by row)
4. **Known limits (already listed in the README):**
   - Erasure at third-party providers can't be fully proven; that's the reason for the proof levels.
   - The scale test uses SQLite on one machine. Postgres or a vector database at production scale isn't covered.

## 8. Demo script (suggested)

1. In the chat, type "Forget Alice Morgan from Acme". The searching orb shows. The agent finds 3 profiles: Alice (Acme), Alice (Globex) and Ali Morgan. Explain why two of them are the same person (same verified email). Tick the right ones and click **Continue**.
2. **Approve** in the case panel. Watch the copy map delete copies one by one with dust.
3. Prove step: run 1 is **incomplete**. It missed an unlinked note and a memory entry. Explain that the agents caught their own miss.
4. Approve the playbook fix. The case replays and reaches **VERIFIED**. Open the evidence file and show the proof level for each copy, including the provider copies.
5. Policy: type "New law: we can't store ages of anyone living in California. Delete them." **Apply rule**. Watch the cells clear row by row, then the "can't come back" check.
6. Open the Benchmark tab. Compare v1 and v2, then show the 100k-people scale timings and say which database it uses (SQLite).
