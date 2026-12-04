"""Run the measured benchmark: intact vs raw-only vs Dusted v1 vs Dusted v2 (learned). Writes eval_results.json."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.evals import run_eval  # noqa: E402

if __name__ == "__main__":
    out = run_eval(use_llm="--llm" in sys.argv)
    print(json.dumps({"mode": out["mode"], "wall_seconds": out["wall_seconds"], "conditions": out["conditions"]}, indent=2))
