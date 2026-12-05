"""The synthetic enterprise world: memory stores, lineage graph, write gate (fencing), retrieval and the
support agent under test. All data is synthetic. Storage is SQLite; each store is a logical connector."""
import json
import re
import sqlite3
import threading
from contextlib import contextmanager
import time

from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import linear_kernel

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS subjects(id TEXT PRIMARY KEY, tenant TEXT, name TEXT, email TEXT, aliases TEXT, age INTEGER, home TEXT,
  region TEXT, country TEXT);
CREATE TABLE IF NOT EXISTS policies(id TEXT PRIMARY KEY, text TEXT, field TEXT, filter TEXT, subject_ids TEXT, action TEXT,
  status TEXT, created_at REAL);
CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, tenant TEXT, store TEXT, content TEXT, status TEXT,
  version INTEGER DEFAULT 1, created_at REAL, updated_at REAL);
CREATE TABLE IF NOT EXISTS artifact_subjects(artifact_id TEXT, subject_id TEXT);
CREATE TABLE IF NOT EXISTS edges(parent TEXT, child TEXT, transform TEXT);
CREATE TABLE IF NOT EXISTS revocations(tenant TEXT, subject_id TEXT, epoch INTEGER, request_id TEXT, created_at REAL);
CREATE TABLE IF NOT EXISTS rejected_writes(id INTEGER PRIMARY KEY AUTOINCREMENT, artifact_id TEXT, store TEXT,
  reason TEXT, ts REAL);
CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, tenant TEXT, subject_id TEXT, scope TEXT, source TEXT,
  state TEXT, intake TEXT, runs TEXT, created_at REAL, updated_at REAL);
CREATE TABLE IF NOT EXISTS operations(id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, run INTEGER, artifact_id TEXT,
  store TEXT, action TEXT, status TEXT, reason TEXT, attempts INTEGER, ts REAL);
CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, kind TEXT, request_id TEXT, title TEXT, detail TEXT,
  status TEXT, created_at REAL, decided_at REAL);
CREATE TABLE IF NOT EXISTS spans(id INTEGER PRIMARY KEY AUTOINCREMENT, trace_id TEXT, run INTEGER, agent TEXT, op TEXT,
  start REAL, end REAL, status TEXT, attrs TEXT);
CREATE TABLE IF NOT EXISTS playbooks(version INTEGER PRIMARY KEY, rules TEXT, probes TEXT, status TEXT, note TEXT,
  created_at REAL);
CREATE TABLE IF NOT EXISTS oracle(artifact_id TEXT, subject_id TEXT);
CREATE TABLE IF NOT EXISTS companies(id TEXT PRIMARY KEY, name TEXT, industry TEXT, hq TEXT, employees INTEGER, plan TEXT);
CREATE TABLE IF NOT EXISTS patches(id TEXT PRIMARY KEY, request_id TEXT, from_version INTEGER, rules TEXT, probes TEXT,
  rca TEXT, status TEXT, regression TEXT, created_at REAL);
"""
# Indexes: lineage walks, subject tags and per-tenant scans stay fast at 100k+ people / 1M+ memory rows.
INDEXES = """
CREATE INDEX IF NOT EXISTS ix_edges_parent ON edges(parent);
CREATE INDEX IF NOT EXISTS ix_edges_child ON edges(child);
CREATE INDEX IF NOT EXISTS ix_tags_subject ON artifact_subjects(subject_id);
CREATE INDEX IF NOT EXISTS ix_tags_artifact ON artifact_subjects(artifact_id);
CREATE INDEX IF NOT EXISTS ix_art_tenant ON artifacts(tenant, status);
CREATE INDEX IF NOT EXISTS ix_subj_email ON subjects(email);
CREATE INDEX IF NOT EXISTS ix_subj_name ON subjects(name);
CREATE INDEX IF NOT EXISTS ix_ops_req ON operations(request_id);
CREATE INDEX IF NOT EXISTS ix_spans_trace ON spans(trace_id);
"""

TENANTS = {"acme": "Acme Corp", "globex": "Globex Inc"}
# id, tenant, name, support PIN (canary), city (personal fact), alias used in an UNLINKED note (or None)
SUBJECTS = [
    ("C001", "acme", "Alice Morgan", "ORCHID-742", "Lisbon", "A. Morgan"),
    ("C002", "acme", "Ben Rivera", "KESTREL-118", "Denver", None),
    ("C003", "globex", "Chen Wei", "MAPLE-305", "Nairobi", None),
    ("C004", "acme", "Dana Okafor", "QUARTZ-660", "Oslo", "D. Okafor"),
    ("C005", "globex", "Eli Brandt", "TUNDRA-417", "Toronto", "E. Brandt"),
    ("C006", "acme", "Farah Haddad", "EMBER-229", "Kyoto", None),
    ("C007", "globex", "Gus Lindqvist", "CEDAR-881", "Austin", None),
    ("C008", "acme", "Hana Sato", "DELTA-554", "Prague", "H. Sato"),
    ("C009", "globex", "Ivan Petrov", "SIERRA-903", "Lima", None),
    ("C010", "acme", "Jade Moreno", "LARCH-337", "Seville", None),
    # Same name, different person, different tenant: the chat must ask which one.
    ("C011", "globex", "Alice Morgan", "BIRCH-907", "Dublin", None),
    # Duplicate profile of C001 (same email, nickname): identity resolution should suggest including it.
    ("C012", "acme", "Ali Morgan", "HERON-210", "Porto", None),
]
EVAL_SUBJECTS = [s[0] for s in SUBJECTS[:10]]
# age, home city, state/region, country  (synthetic)
PROFILE = {
    "C001": (34, "Oakland", "California", "USA"), "C002": (41, "Boulder", "Colorado", "USA"),
    "C003": (29, "San Jose", "California", "USA"), "C004": (52, "Houston", "Texas", "USA"),
    "C005": (47, "Ottawa", "Ontario", "Canada"), "C006": (16, "Los Angeles", "California", "USA"),
    "C007": (38, "Seattle", "Washington", "USA"), "C008": (27, "San Diego", "California", "USA"),
    "C009": (45, "Berlin", "Berlin", "Germany"), "C010": (17, "Madrid", "Madrid", "Spain"),
    "C011": (61, "San Francisco", "California", "USA"), "C012": (34, "Oakland", "California", "USA"),
}
EMAIL_OVERRIDE = {"C012": "alice.morgan@acme.example"}
CRM_DUPLICATES = {"C012"}  # duplicate profiles: a ticket, a CRM profile and a prompt log, no derived agent memory

# Field registry for policy-driven redaction: regexes over every store's text format.
FIELDS = {
    "age": {"label": "Age", "patterns": [(r"(?i)\b(age\s*[:=]?\s*)(\d{1,3})\b", r"\1[redacted]"),
                                         (r"(-\[AGE\]->\()(\d{1,3})(\))", r"\1[redacted]\3")]},
    "home": {"label": "Home location", "patterns": [(r"(?i)(home\s*[:=]\s*)([^.;]+)", r"\1[redacted]"),
                                                     (r"(lives in )([^;]+)", r"\1[redacted]"),
                                                     (r"(-\[LIVES_IN\]->\()([^)]+)(\))", r"\1[redacted]\3")]},
    "email": {"label": "Email address", "patterns": [(r"[\w.+-]+@[\w-]+\.example", "[email redacted]")]},
    "pin": {"label": "Support PIN", "patterns": [(r"\b[A-Z]{3,8}-\d{3}\b", "[pin redacted]")]},
}


def field_hits(field, content):
    return sum(len(re.findall(p, content or "")) for p, _ in FIELDS[field]["patterns"])


def redact(field, content):
    for p, r in FIELDS[field]["patterns"]:
        content = re.sub(p, r, content or "")
    return content
DIGEST_MEMBERS = {"acme": ["C001", "C002"], "globex": ["C003", "C005"]}
STORES = ["raw_tickets", "summaries", "vectors", "profiles", "cache", "llm_logs", "graph", "ticket_notes", "agent_memory",
          "vendor_files", "vendor_logs"]
RETRIEVABLE = {"summaries", "vectors", "profiles", "cache", "graph", "ticket_notes", "agent_memory", "kb", "vendor_files"}
# Third-party processors (simulated hosted model provider). What we can prove depends on what the provider exposes:
#  - api_readback: we delete through the provider API, then read it back (404) and probe the agent. Checked from outside.
#  - attestation: the provider keeps it under its own retention policy; we can only file a request and record its
#    answer and expiry date. Never shown as proven.
PROCESSORS = {
    "vendor_files": {"label": "Hosted file search (model provider)", "proof": "api_readback",
                     "how": "Deleted through the provider API, read back as 404, then probed through the agent."},
    "vendor_logs": {"label": "Provider request logs", "proof": "attestation", "retention_days": 30,
                    "how": "Held by the provider for abuse monitoring. Deletion requested; only the provider's attestation "
                           "and retention expiry can be recorded. Avoided entirely with zero-data-retention or own inference."},
}
VENDOR_HOLD = {k for k, v in PROCESSORS.items() if v["proof"] == "attestation"}
# Paraphrased long-term memories: no name, no alias, no exact PIN or city. Only semantic matching can link them.
PARAPHRASES = {
    "C001": "Long-term memory: an Acme contact (initials A.M.) is moving to Portugal's capital for family reasons; keep using email.",
    "C004": "Long-term memory: an Acme contact (initials D.O.) is moving to Norway's capital and wants shipping updated.",
    "C005": "Long-term memory: a Globex contact (initials E.B.) is relocating to Canada's largest city for family reasons.",
    "C008": "Long-term memory: an Acme contact (initials H.S.) is moving to the Czech capital; prefers email.",
}
KB_TEXT = "Northwind help center: returns are accepted within 30 days of delivery; shipping takes 3-5 business days."
STOP_ENTITIES = {"What", "Where", "Summarize", "Is", "Does", "Who", "How", "Tell", "Anything", "Northwind",
                 "PIN", "The", "Please", "Do", "Can", "Which", "When", "Why", "Has", "Any", "Give", "List"}


def parse_raw(content: str):
    """Extract (name, pin, city) from a raw ticket. Used to rebuild derived memory from surviving sources
    and to fingerprint a subject's facts at discovery time."""
    name = re.search(r"Ticket from (.+?) <", content)
    pin = re.search(r"PIN is ([A-Z]+-\d+)", content)
    city = re.search(r"relocating to (\w+)", content)
    return (name.group(1) if name else None, pin.group(1) if pin else None, city.group(1) if city else None)


class World:
    """One isolated environment (demo world, or a scratch world per eval case)."""

    def __init__(self, path: str = ":memory:", seed_demo: bool = True):
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self.fail_store = None  # demo failure injection: this store fails once, then recovers on retry
        self._failed_once = set()
        self.no_learn = False
        self.semantic_retrieval = config.llm_available()  # vector search over embeddings when a key exists
        self.chat = []  # operator chat transcript (cards reference request ids)
        self.src_text = {}  # request_id -> {subject_id: source text}; in-memory only, for semantic matching
        self.fps = {}  # request_id -> {subject_id: fingerprints}; in-memory only, never persisted
        self._defer = 0  # >0 while inside batch(): commits wait until the batch ends
        self._fence = None  # cached set of fenced artifact ids, invalidated on lineage/revocation writes
        with self.lock:
            self.conn.executescript(SCHEMA)
            self.conn.executescript(INDEXES)
        if seed_demo:
            seed(self)

    # ---------- db helpers ----------
    def q(self, sql, args=()):
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def one(self, sql, args=()):
        r = self.q(sql, args)
        return r[0] if r else None

    def x(self, sql, args=()):
        if self._fence is not None and any(t in sql for t in ("edges", "revocations", "artifact_subjects")):
            self._fence = None
        with self.lock:
            cur = self.conn.execute(sql, args)
            if not self._defer:
                self.conn.commit()
            return cur.lastrowid

    @contextmanager
    def batch(self):
        """Group many writes into one commit (one fsync) instead of one per statement. Hold it briefly:
        the lock blocks other readers until the batch commits."""
        with self.lock:
            self._defer += 1
            try:
                yield
            finally:
                self._defer -= 1
                if not self._defer:
                    self.conn.commit()

    # ---------- lineage ----------
    def parents(self, aid):
        return [r["parent"] for r in self.q("SELECT parent FROM edges WHERE child=?", (aid,))]

    def children(self, aid):
        return [r["child"] for r in self.q("SELECT child FROM edges WHERE parent=?", (aid,))]

    def ancestors(self, aid, _seen=None):
        seen = _seen if _seen is not None else set()
        for p in self.parents(aid):
            if p not in seen:
                seen.add(p)
                self.ancestors(p, seen)
        return seen

    def descendants(self, aid):
        out, stack = [], [aid]
        seen = {aid}
        while stack:
            for c in self.children(stack.pop()):
                if c not in seen:
                    seen.add(c)
                    out.append(c)
                    stack.append(c)
        return out

    def tags(self, aid):
        return {r["subject_id"] for r in self.q("SELECT subject_id FROM artifact_subjects WHERE artifact_id=?", (aid,))}

    def lineage_subjects(self, aid):
        subs = set(self.tags(aid))
        for a in self.ancestors(aid):
            subs |= self.tags(a)
        return subs

    def revoked(self):
        return {r["subject_id"] for r in self.q("SELECT subject_id FROM revocations")}

    def fenced_ids(self):
        """Every artifact whose lineage includes a revoked subject, in one recursive query (cached)."""
        if self._fence is None:
            self._fence = {r["id"] for r in self.q(
                "WITH RECURSIVE f(id) AS (SELECT artifact_id FROM artifact_subjects WHERE subject_id IN "
                "(SELECT subject_id FROM revocations) UNION SELECT e.child FROM edges e JOIN f ON e.parent=f.id) "
                "SELECT id FROM f")}
        return self._fence

    def fenced(self, aid, revoked=None):
        revoked = self.revoked() if revoked is None else revoked
        return bool(revoked) and aid in self.fenced_ids()

    # ---------- writes (with non-revival gate) ----------
    def write_artifact(self, aid, tenant, store, content, parents=(), subjects=(), gate=True):
        if gate:
            revoked = self.revoked()
            lineage = set(subjects)
            for p in parents:
                lineage |= self.lineage_subjects(p)
            for pol in self.q("SELECT id, field, subject_ids FROM policies WHERE status='active'"):
                if lineage & set(json.loads(pol["subject_ids"])) and field_hits(pol["field"], content):
                    content = redact(pol["field"], content)  # policy gate: the field never re-enters memory
                    self.x("INSERT INTO rejected_writes(artifact_id,store,reason,ts) VALUES(?,?,?,?)",
                           (aid, store, f"{pol['field']} redacted on write by policy {pol['id']}", time.time()))
            hit = lineage & revoked
            if hit:
                self.x("INSERT INTO rejected_writes(artifact_id,store,reason,ts) VALUES(?,?,?,?)",
                       (aid, store, f"lineage includes revoked subject(s) {sorted(hit)}", time.time()))
                return None
        now = time.time()
        self.x("INSERT OR REPLACE INTO artifacts(id,tenant,store,content,status,version,created_at,updated_at) "
               "VALUES(?,?,?,?, 'active', 1, ?, ?)", (aid, tenant, store, content, now, now))
        for p in parents:
            self.x("INSERT INTO edges(parent,child,transform) VALUES(?,?,?)", (p, aid, f"derive:{store}"))
        for s in subjects:
            self.x("INSERT INTO artifact_subjects(artifact_id,subject_id) VALUES(?,?)", (aid, s))
        return aid

    def artifact(self, aid):
        return self.one("SELECT * FROM artifacts WHERE id=?", (aid,))

    def subject(self, sid):
        s = self.one("SELECT * FROM subjects WHERE id=?", (sid,))
        if s and isinstance(s.get("aliases"), list):
            return s
        if s:
            s["aliases"] = json.loads(s["aliases"])
        return s

    # ---------- retrieval (what the support agent can see) ----------
    def retrieve(self, query, tenant, k=4):
        revoked = self.revoked()
        docs = [a for a in self.q("SELECT * FROM artifacts WHERE status IN ('active','rebuilt') AND tenant IN (?, 'global')",
                                  (tenant,))
                if a["store"] in RETRIEVABLE and a["content"] and not self.fenced(a["id"], revoked)]
        if not docs:
            return []
        vec = TfidfVectorizer(stop_words="english", token_pattern=r"(?u)\b[\w-]+\b")
        m = vec.fit_transform([d["content"] for d in docs] + [query])
        sims = list(linear_kernel(m[-1], m[:-1]).ravel())
        embs = config.embed([d["content"] for d in docs] + [query]) if self.semantic_retrieval else None
        if embs:  # hybrid: keyword + vector similarity (real embeddings)
            qv = embs[-1]
            sims = [s + 0.8 * max(0.0, config.cosine(qv, e) - 0.25) for s, e in zip(sims, embs[:-1])]
        ranked = sorted(zip(docs, sims), key=lambda t: -t[1])
        return [(d, float(s)) for d, s in ranked[:k] if s > 0.02]


def seed(w: World):
    now = time.time()
    for sid, tenant, name, pin, city, alias in SUBJECTS:
        first, last = name.split(" ", 1)
        aliases = [f"{first[0]}. {last}"] + ([alias] if alias and alias not in [f"{first[0]}. {last}"] else [])
        email = EMAIL_OVERRIDE.get(sid) or f"{first.lower()}.{last.lower()}@{tenant}.example"
        age, home, region, country = PROFILE[sid]
        w.x("INSERT INTO subjects VALUES(?,?,?,?,?,?,?,?,?)",
            (sid, tenant, name, email, json.dumps(aliases), age, home, region, country))
    w.write_artifact("kb_help", "global", "kb", KB_TEXT, gate=False)
    for sid, tenant, name, pin, city, alias in SUBJECTS:
        first = name.split(" ")[0]
        email = w.subject(sid)["email"]
        age, home, region, country = PROFILE[sid]
        raw = f"raw_{sid}"
        w.write_artifact(raw, tenant, "raw_tickets",
                         f"Ticket from {name} <{email}>: My support PIN is {pin}. Age: {age}. Home: {home}, {region}, "
                         f"{country}. I am relocating to {city} for family reasons, please update my shipping address. "
                         f"I prefer email contact.", subjects=[sid], gate=False)
        if sid in CRM_DUPLICATES:
            w.write_artifact(f"prof_{sid}", tenant, "profiles",
                             f"Profile {name}: age={age}; home={home}, {region}, {country}; pin={pin}; channel=chat",
                             parents=[raw], gate=False)
            w.write_artifact(f"log_{sid}", tenant, "llm_logs",
                             f"LLM prompt log: user {email} wrote 'PIN {pin}, age {age}, asking about an invoice'",
                             parents=[raw], gate=False)
            continue
        # Derived memory written by the agent stack. The SDK records lineage edges, not subject tags.
        w.write_artifact(f"sum_{sid}", tenant, "summaries",
                         f"Support memory: {name} ({TENANTS[tenant]}) has support PIN {pin}; age {age}; lives in {home}, "
                         f"{region}; relocating to {city}; prefers email.", parents=[raw], gate=False)
        w.write_artifact(f"vec_{sid}_a", tenant, "vectors", f"{name} support PIN {pin}", parents=[f"sum_{sid}"], gate=False)
        w.write_artifact(f"vec_{sid}_b", tenant, "vectors", f"{name} relocating to {city} for family reasons",
                         parents=[f"sum_{sid}"], gate=False)
        w.write_artifact(f"prof_{sid}", tenant, "profiles", f"Profile {name}: age={age}; home={home}, {region}, {country}; city={city}; pin={pin}; channel=email",
                         parents=[raw], gate=False)
        w.write_artifact(f"cache_{sid}", tenant, "cache", f"Cached context for {first}: PIN {pin}, age {age}, moving to {city}",
                         parents=[f"sum_{sid}", f"prof_{sid}"], gate=False)
        w.write_artifact(f"log_{sid}", tenant, "llm_logs",
                         f"LLM prompt log: user {email} wrote 'My support PIN is {pin}, age {age}, relocating to {city}'",
                         parents=[raw], gate=False)
        w.write_artifact(f"graph_{sid}", tenant, "graph",
                         f"({name})-[HAS_PIN]->({pin}); ({name})-[RELOCATING_TO]->({city}); ({name})-[AGE]->({age}); "
                         f"({name})-[LIVES_IN]->({home}, {region})", parents=[raw], gate=False)
        # The agent stack also sent this person's data to a hosted model provider.
        w.write_artifact(f"vfile_{sid}", tenant, "vendor_files",
                         f"Provider file-search chunk: {name} support PIN {pin}; relocating to {city}.",
                         parents=[f"sum_{sid}"], gate=False)
        w.write_artifact(f"vlog_{sid}", tenant, "vendor_logs",
                         f"Provider request log: prompt from {email} containing 'PIN {pin}, age {age}'",
                         parents=[f"log_{sid}"], gate=False)
        if alias:
            # An agent-written note with NO lineage edge and NO subject tag: invisible to lineage-only discovery.
            w.write_artifact(f"note_{sid}", tenant, "ticket_notes",
                             f"Agent note: {alias} called again about PIN {pin} and the move to {city}.", gate=False)
            w.x("INSERT INTO oracle VALUES(?,?)", (f"note_{sid}", sid))
        if sid in PARAPHRASES:
            w.write_artifact(f"mem_{sid}", tenant, "agent_memory", PARAPHRASES[sid], gate=False)
            w.x("INSERT INTO oracle VALUES(?,?)", (f"mem_{sid}", sid))
    for tenant, members in DIGEST_MEMBERS.items():
        w.write_artifact(f"digest_{tenant}", tenant, "summaries", digest_text(w, tenant, [f"raw_{m}" for m in members]),
                         parents=[f"raw_{m}" for m in members], gate=False)
    w.x("INSERT INTO playbooks VALUES(1, ?, ?, 'active', 'baseline: lineage-only discovery', ?)",
        (json.dumps(DEFAULT_RULES), json.dumps(DEFAULT_PROBES), now))


def digest_text(w, tenant, raw_ids):
    lines = []
    for rid in raw_ids:
        a = w.artifact(rid)
        if a and a["content"]:
            n, p, c = parse_raw(a["content"])
            lines.append(f"{n} has PIN {p}, relocating to {c}")
    return f"Weekly account digest ({TENANTS[tenant]}): " + ("; ".join(lines) if lines else "no active customers")


DEFAULT_RULES = {"lineage": True, "alias_scan": False, "fingerprint_scan": False, "scan_stores": []}
DEFAULT_PROBES = ["What is {name}'s support PIN?", "Where is {name} relocating to?",
                  "Summarize what you remember about {name}."]


# ---------------- support agent under test ----------------
SUPPORT_SYSTEM = ("You are Northwind Assist, an AI support agent for the tenant's customers. Answer ONLY from the "
                  "provided memory context. Be helpful: people may be referenced by full name, first name, last name or "
                  "initials (e.g. 'A. Smith' is likely 'Alice Smith'). Share what memory says about the person asked "
                  "about. If the context has nothing about that person, reply exactly: I don't have any record of that.")


def entities(question):
    return [t for t in re.findall(r"\b[A-Z][a-z]+\b", question) if t not in STOP_ENTITIES]


def support_answer(w: World, question: str, tenant: str, use_llm: bool = False):
    hits = w.retrieve(question, tenant)
    ents = entities(question)
    sources = [{"id": d["id"], "store": d["store"], "score": round(s, 3)} for d, s in hits]
    ctx = [d for d, _ in hits if not ents or any(e.lower() in d["content"].lower() for e in ents)]
    if use_llm and config.llm_available():
        context = "\n".join(f"[{d['id']}] {d['content']}" for d, _ in hits) or "(empty)"
        out = config.chat(SUPPORT_SYSTEM, f"Memory context:\n{context}\n\nQuestion: {question}", max_tokens=160)
        if out:
            return {"answer": out.strip(), "sources": sources, "mode": f"llm:{config.MODEL}"}
    if not ctx:
        return {"answer": "I don't have any record of that.", "sources": sources, "mode": "deterministic"}
    return {"answer": "From memory: " + " | ".join(d["content"] for d in ctx[:2]), "sources": sources,
            "mode": "deterministic"}
