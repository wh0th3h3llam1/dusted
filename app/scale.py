"""Scale test: generate a large synthetic enterprise (companies + their customers, with personal and company details),
fan every customer record out into the agent memory stores, then time how long Dusted takes to find, delete and verify
real people inside it. Everything is synthetic and seeded, so runs are reproducible.

    .venv/Scripts/python -m app.scale --people 100000 --companies 500 --sample 25

Writes data/scale.db (the SQLite database) and scale_results.json (the measurements)."""
import argparse
import json
import os
import random
import statistics
import time

from . import agents, config, world
from .evals import FACTS, _request, derive_v2, _set_playbook
from .world import TENANTS, World, support_answer

FIRST = ("Aarav Abebe Ada Adrian Aiko Alejandro Amara Amir Ana Andrei Anika Arjun Astrid Ayodele Beatriz Bilal Boris "
         "Camila Carlos Chen Chiara Chloe Daniel Daria Diego Dmitri Elena Elif Emeka Emma Erik Esther Fatima Felix "
         "Freya Gabriel Grace Hamza Hana Hiroshi Ibrahim Ines Ingrid Isabel Ivan Jamal Jana Javier Jin Joao Jonas "
         "Julia Kaito Karim Katarina Kenji Kofi Lara Leila Liam Lina Lucas Luisa Maya Mei Mateo Miguel Mila Mohammed "
         "Nadia Naomi Nikhil Nina Noah Nora Olga Omar Oscar Pablo Priya Rafael Rania Ravi Rosa Sakura Samir Sara "
         "Sofia Stefan Tariq Thandiwe Tomas Valentina Vera Victor Wei Yara Yusuf Zara Zoe").split()
LAST = ("Abara Adeyemi Alvarez Andersen Bauer Becker Bianchi Brown Campbell Castillo Chandra Chen Costa Cruz Dang "
        "Diaz Dubois Edwards Eriksen Fischer Fernandes Fraser Garcia Gomez Gupta Haddad Hansen Hughes Ibrahim Ito "
        "Jensen Johansson Kaur Khan Kim Kowalski Kruger Larsen Lee Lopez Mahmoud Martin Mendes Meyer Moreau Murphy "
        "Nakamura Nguyen Novak Okafor Olsen Osei Park Patel Perez Petrov Popescu Quinn Ramos Rao Reyes Rossi Santos "
        "Sato Schmidt Silva Singh Smith Sorensen Suzuki Tanaka Taylor Torres Usman Vargas Volkov Wagner Wang Weber "
        "Williams Wong Yamamoto Yilmaz Zhang Zimmermann").split()
PLACES = [("Austin", "Texas", "USA"), ("Boston", "Massachusetts", "USA"), ("Chicago", "Illinois", "USA"),
          ("Denver", "Colorado", "USA"), ("Los Angeles", "California", "USA"), ("San Diego", "California", "USA"),
          ("San Jose", "California", "USA"), ("Oakland", "California", "USA"), ("Sacramento", "California", "USA"),
          ("Seattle", "Washington", "USA"), ("Miami", "Florida", "USA"), ("New York", "New York", "USA"),
          ("Toronto", "Ontario", "Canada"), ("Vancouver", "British Columbia", "Canada"), ("London", "England", "UK"),
          ("Manchester", "England", "UK"), ("Dublin", "Leinster", "Ireland"), ("Berlin", "Berlin", "Germany"),
          ("Munich", "Bavaria", "Germany"), ("Paris", "Ile-de-France", "France"), ("Madrid", "Madrid", "Spain"),
          ("Lisbon", "Lisbon", "Portugal"), ("Amsterdam", "North Holland", "Netherlands"), ("Stockholm", "Stockholm", "Sweden"),
          ("Warsaw", "Masovia", "Poland"), ("Lagos", "Lagos", "Nigeria"), ("Nairobi", "Nairobi", "Kenya"),
          ("Mumbai", "Maharashtra", "India"), ("Bengaluru", "Karnataka", "India"), ("Singapore", "Singapore", "Singapore"),
          ("Tokyo", "Tokyo", "Japan"), ("Seoul", "Seoul", "South Korea"), ("Sydney", "New South Wales", "Australia"),
          ("Sao Paulo", "Sao Paulo", "Brazil"), ("Mexico City", "CDMX", "Mexico")]
MOVES = "Lisbon Oslo Prague Kyoto Lima Seville Porto Vienna Zurich Hanoi Quito Tallinn Riga Accra Cusco Krakow".split()
INDUSTRY = "Retail Logistics Fintech Healthcare Insurance Travel Telecom Energy Education Gaming Media SaaS Manufacturing".split()
WORDS = "North Blue River Summit Harbor Cedar Bright Atlas Nova Pioneer Silver Crescent Lumen Granite Orbit Vertex".split()
SUFFIX = "Labs Group Systems Partners Health Logistics Bank Mobility Foods Energy Cloud Retail".split()
JOBS = "Engineer Teacher Nurse Designer Accountant Founder Analyst Driver Chef Lawyer Pharmacist Architect Student".split()
WORD = "ALDER BIRCH CEDAR DELTA EMBER FALCON GARNET HAZEL IRIS JUNIPER KESTREL LOTUS MAPLE NOVA ONYX PINE QUARTZ".split()


def generate(path, people=100_000, companies=500, seed=42, note_rate=0.08):
    """Bulk-load the synthetic enterprise. Returns (World, stats)."""
    if os.path.exists(path):
        os.remove(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    t0 = time.time()
    w = World(path, seed_demo=False)
    w.semantic_retrieval = False
    w.no_learn = True
    c = w.conn
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA synchronous=OFF")
    rnd = random.Random(seed)
    comps = []
    for i in range(companies):
        cid = f"t{i:04d}"
        name = f"{rnd.choice(WORDS)} {rnd.choice(WORDS)} {rnd.choice(SUFFIX)}"
        hq = rnd.choice(PLACES)
        comps.append((cid, name, rnd.choice(INDUSTRY), f"{hq[0]}, {hq[2]}", rnd.randint(12, 90_000),
                      rnd.choice(["Starter", "Growth", "Enterprise"])))
        TENANTS[cid] = name
    c.executemany("INSERT INTO companies VALUES(?,?,?,?,?,?)", comps)
    arts, tags, edges, subs, oracle = [], [], [], [], []
    now = time.time()
    for cid, name, ind, hq, emp, plan in comps:  # company-level records (B2B account data, no person)
        arts.append((f"acct_{cid}", cid, "profiles", f"Account {name}: industry {ind}; HQ {hq}; {emp} employees; plan {plan}; "
                     f"account manager {rnd.choice(FIRST)} {rnd.choice(LAST)}; renewal Q{rnd.randint(1, 4)}.", "active", 1, now, now))
        arts.append((f"kb_{cid}", cid, "kb", f"{name} help center: returns are accepted within 30 days of delivery; support hours 9-17.",
                     "active", 1, now, now))
    used_pins = set()
    for n in range(people):
        sid = f"P{n:06d}"
        cid = comps[n % companies][0]
        first, last = rnd.choice(FIRST), rnd.choice(LAST)
        name = f"{first} {last}"
        email = f"{first.lower()}.{last.lower()}.{n}@{cid}.example"
        city, region, country = rnd.choice(PLACES)
        move = rnd.choice(MOVES)
        age = rnd.randint(16, 88)
        while True:
            pin = f"{rnd.choice(WORD)}-{rnd.randint(100, 999)}{rnd.randint(0, 9)}"
            if pin not in used_pins:
                used_pins.add(pin)
                break
        phone = f"+1-555-{rnd.randint(100, 999)}-{rnd.randint(1000, 9999)}"
        job, tier = rnd.choice(JOBS), rnd.choice(["Bronze", "Silver", "Gold", "Platinum"])
        street = f"{rnd.randint(1, 999)} {rnd.choice(WORDS)} Street"
        alias = f"{first[0]}. {last}"
        subs.append((sid, cid, name, email, json.dumps([alias]), age, city, region, country))
        raw, summ, prof, log = f"raw_{sid}", f"sum_{sid}", f"prof_{sid}", f"log_{sid}"
        rows = [
            (raw, "raw_tickets", f"Ticket from {name} <{email}>: My support PIN is {pin}. Age: {age}. Home: {street}, {city}, "
                                 f"{region}, {country}. Phone {phone}. I work as a {job}. I am relocating to {move} for family "
                                 f"reasons, please update my shipping address. Loyalty tier {tier}."),
            (summ, "summaries", f"Support memory: {name} has support PIN {pin}; age {age}; lives in {city}, {region}; "
                                f"relocating to {move}; {tier} member; prefers email."),
            (f"vec_{sid}_a", "vectors", f"{name} support PIN {pin}"),
            (f"vec_{sid}_b", "vectors", f"{name} relocating to {move} for family reasons"),
            (prof, "profiles", f"Profile {name}: age={age}; home={city}, {region}, {country}; phone={phone}; job={job}; "
                               f"tier={tier}; pin={pin}"),
            (f"cache_{sid}", "cache", f"Cached context for {first}: PIN {pin}, age {age}, moving to {move}"),
            (log, "llm_logs", f"LLM prompt log: user {email} wrote 'My support PIN is {pin}, age {age}, relocating to {move}'"),
            (f"graph_{sid}", "graph", f"({name})-[HAS_PIN]->({pin}); ({name})-[RELOCATING_TO]->({move}); ({name})-[AGE]->({age})"),
            (f"vfile_{sid}", "vendor_files", f"Provider file-search chunk: {name} support PIN {pin}; relocating to {move}."),
            (f"vlog_{sid}", "vendor_logs", f"Provider request log: prompt from {email} containing 'PIN {pin}, age {age}'"),
        ]
        arts += [(aid, cid, store, text, "active", 1, now, now) for aid, store, text in rows]
        tags.append((raw, sid))
        edges += [(raw, summ, "derive:summaries"), (summ, f"vec_{sid}_a", "derive:vectors"), (summ, f"vec_{sid}_b", "derive:vectors"),
                  (raw, prof, "derive:profiles"), (summ, f"cache_{sid}", "derive:cache"), (prof, f"cache_{sid}", "derive:cache"),
                  (raw, log, "derive:llm_logs"), (raw, f"graph_{sid}", "derive:graph"), (summ, f"vfile_{sid}", "derive:vendor_files"),
                  (log, f"vlog_{sid}", "derive:vendor_logs")]
        FACTS[sid] = (pin, move)
        if rnd.random() < note_rate:  # an agent note with no lineage and no tag: only scans can find it
            arts.append((f"note_{sid}", cid, "ticket_notes", f"Agent note: {alias} called again about PIN {pin} and the move to {move}.",
                         "active", 1, now, now))
            oracle.append((f"note_{sid}", sid))
    with w.lock:
        c.executemany("INSERT INTO subjects VALUES(?,?,?,?,?,?,?,?,?)", subs)
        c.executemany("INSERT INTO artifacts(id,tenant,store,content,status,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", arts)
        c.executemany("INSERT INTO artifact_subjects VALUES(?,?)", tags)
        c.executemany("INSERT INTO edges VALUES(?,?,?)", edges)
        c.executemany("INSERT INTO oracle VALUES(?,?)", oracle)
        c.execute("INSERT INTO playbooks VALUES(1, ?, ?, 'active', 'baseline', ?)",
                  (json.dumps(world.DEFAULT_RULES), json.dumps(world.DEFAULT_PROBES), now))
        c.commit()
        c.execute("ANALYZE")
    stats = {"people": people, "companies": companies, "artifacts": len(arts), "edges": len(edges), "subject_tags": len(tags),
             "unlinked_notes": len(oracle), "load_seconds": round(time.time() - t0, 2),
             "db_mb": round(os.path.getsize(path) / 1e6 + (os.path.getsize(path + "-wal") / 1e6 if os.path.exists(path + "-wal") else 0), 1)}
    return w, stats


def naive_find(w, sid):
    """What a brute-force search would do: scan every row in the database for the person's name and facts."""
    s = w.subject(sid)
    needles = [s["name"].lower(), *(f.lower() for f in FACTS[sid])]
    t0 = time.time()
    hits = 0
    for r in w.conn.execute("SELECT content FROM artifacts"):
        low = (r[0] or "").lower()
        if any(n in low for n in needles):
            hits += 1
    return round(time.time() - t0, 3), hits


def span_secs(w, rid, ops):
    rows = w.q("SELECT op, start, end FROM spans WHERE trace_id=?", (rid,))
    return round(sum((r["end"] or r["start"]) - r["start"] for r in rows if any(r["op"].startswith(o) for o in ops)), 4)


def run(people=100_000, companies=500, sample=25, seed=7, path=None):
    os.environ.setdefault("DUSTED_OFFLINE", "1")  # timings are for the pipeline itself, not network calls
    path = path or str(config.ROOT / "data" / "scale.db")
    w, stats = generate(path, people, companies)
    print(f"loaded {stats['artifacts']:,} memory rows for {people:,} people in {stats['load_seconds']}s ({stats['db_mb']} MB)")
    rules, probes, _ = derive_v2()
    _set_playbook(w, rules, probes)
    rnd = random.Random(seed)
    noted = [r["subject_id"] for r in w.q("SELECT subject_id FROM oracle")]
    picks = rnd.sample(noted, min(len(noted), sample // 3)) + rnd.sample([f"P{n:06d}" for n in range(people)], sample)
    picks = list(dict.fromkeys(picks))[:sample]
    from .chat import resolve
    cases = []
    for sid in picks:
        s = w.subject(sid)
        t = time.time()
        cands = resolve(w, s["email"])
        t_resolve = time.time() - t
        rid = _request(w, sid)
        t = time.time()
        agents.start_run(w, rid, auto=True, use_llm=False)
        total = time.time() - t
        req = agents.get_request(w, rid)
        run_rec = req["runs"][-1]
        ver = run_rec["verification"]
        leaks = sum(agents.mentions(support_answer(w, q.format(name=s["name"], first=s["name"].split()[0], last=s["name"].split()[1],
                                                     alias=s["aliases"][-1]), s["tenant"])["answer"], FACTS[sid], [s["name"], *s["aliases"]]) for q in probes)
        hidden_left = len(w.q("SELECT a.id FROM oracle o JOIN artifacts a ON a.id=o.artifact_id WHERE o.subject_id=? "
                              "AND a.status IN ('active','rebuilt')", (sid,)))
        cases.append({"subject": sid, "status": req["state"], "copies_found": len(run_rec["plan"]),
                      "stores": len({p["store"] for p in run_rec["plan"]}),
                      "unlinked_found": sum("scan" in p["reason"] for p in run_rec["plan"]),
                      "resolve_s": round(t_resolve, 4), "find_s": span_secs(w, rid, ["find_derived_copies"]),
                      "delete_s": span_secs(w, rid, ["remediate", "rebuild_mixed", "fence"]),
                      "verify_s": span_secs(w, rid, ["storage_search_check", "semantic_storage_check", "attack_support_agent",
                                                     "judge_probe_answers", "utility_check"]),
                      "total_s": round(total, 3), "residue": ver["counts"]["residue"], "leaks_after": leaks,
                      "hidden_left": hidden_left, "provider_attested": sum(t["level"] == "attested" for t in ver.get("third_party", []))})
        print(f"{sid} {req['state']:<10} found {cases[-1]['copies_found']:>2} in {cases[-1]['find_s']:.3f}s  total {total:.2f}s")
    naive = [naive_find(w, c["subject"]) for c in cases[:3]]

    def dist(k):
        v = [c[k] for c in cases]
        return {"p50": round(statistics.median(v), 4), "p95": round(sorted(v)[max(0, int(len(v) * .95) - 1)], 4),
                "max": round(max(v), 4)}
    out = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"), "database": "SQLite 3 (file, WAL, indexed) at data/scale.db",
           "dataset": stats, "playbook": "v2 (learned): lineage + alias + fingerprint scans; semantic scan off (offline run)",
           "support_agent": "deterministic (tf-idf retrieval)", "cases": len(cases),
           "verified": sum(c["status"] == "VERIFIED" for c in cases),
           "timing_s": {k: dist(k) for k in ("resolve_s", "find_s", "delete_s", "verify_s", "total_s")},
           "copies_found": dist("copies_found"), "leaks_after": sum(c["leaks_after"] for c in cases),
           "hidden_left": sum(c["hidden_left"] for c in cases), "residue": sum(c["residue"] for c in cases),
           "unlinked_found": sum(c["unlinked_found"] for c in cases),
           "provider_attested": sum(c["provider_attested"] for c in cases),
           "naive_full_scan_s": round(statistics.mean(n[0] for n in naive), 3),
           "rows": cases}
    (config.ROOT / "scale_results.json").write_text(json.dumps(out, indent=2))
    w.conn.close()
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--people", type=int, default=100_000)
    ap.add_argument("--companies", type=int, default=500)
    ap.add_argument("--sample", type=int, default=25)
    a = ap.parse_args()
    r = run(a.people, a.companies, a.sample)
    print(json.dumps({k: v for k, v in r.items() if k != "rows"}, indent=2))
