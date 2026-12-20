import json, os, math, sys
from pathlib import Path

tag = sys.argv[1] if len(sys.argv) > 1 else "full"
source = json.loads((Path(os.environ["B"]) / f"results/spiegel-{tag}.json").read_text())
assert source["protocol"]["split"] == "dev"
# The memory benchmarks only: recall-eval sessions are whole transcripts with a different label density.
sets = ("precision", "structured", "locomo-dev", "long-dev")
pairs = sorted(
    (l, t) for k in sets for q in source["rows"][k] for l, t in q["logits"]
)
right = 0
accept = None
for i, (l, t) in enumerate(reversed(pairs), 1):
    right += int(t)
    if (i == len(pairs) or pairs[-i - 1][0] < l) and right / i >= 0.9:
        accept = l
positive = [l for l, t in pairs if t]
# Chosen on the development split (benchmarks/TUNING.md, iteration 4); not derived from the pairs.
MARGIN = 6
floor = positive[math.floor(0.01 * len(positive))]
out = dict(
    model="BAAI/bge-reranker-base",
    kind="reranker",
    listK=50,
    logit=dict(accept=accept, floor=floor, margin=MARGIN),
    source="dev",
    commit=source["protocol"]["commit"],
    config=source["protocol"]["config"],
    pairs=len(pairs),
)
Path("benchmarks/calibration/bge-reranker-base.json").write_text(
    json.dumps(out, indent=2) + "\n"
)
print(json.dumps({"accept": accept, "floor": floor, "margin": MARGIN}))
