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
# Chosen on the development split (benchmarks/TUNING.md); not derived from the pairs.
MARGIN, BAND, NEAR = 6, 2, -6
floor = positive[math.floor(0.01 * len(positive))]


def loss(a, b):
    return sum(math.log1p(math.exp(-(a * l + b) if t else a * l + b)) for l, t in pairs)


# Platt scaling: P(relevant | logit) = sigmoid(a * logit + b), fitted by damped Newton steps.
a, b = 0.3, -1.0
for _ in range(100):
    g = [0.0, 0.0]
    h = [0.0, 0.0, 0.0]
    for l, t in pairs:
        p = 1 / (1 + math.exp(-(a * l + b)))
        w = p * (1 - p)
        g = [g[0] + (p - t) * l, g[1] + p - t]
        h = [h[0] + w * l * l, h[1] + w * l, h[2] + w]
    det = h[0] * h[2] - h[1] ** 2
    da, db = (h[2] * g[0] - h[1] * g[1]) / det, (h[0] * g[1] - h[1] * g[0]) / det
    step, before = 1.0, loss(a, b)
    while loss(a - step * da, b - step * db) > before and step > 1e-4:
        step /= 2
    a, b = a - step * da, b - step * db
    if abs(step * da) + abs(step * db) < 1e-9:
        break
shift, temp = round(-b / a, 3), round(1 / a, 3)
out = dict(
    model="BAAI/bge-reranker-base",
    kind="reranker",
    listK=50,
    logit=dict(
        accept=accept, floor=floor, margin=MARGIN, band=BAND, near=NEAR, shift=shift, temp=temp
    ),
    source="dev",
    commit=source["protocol"]["commit"],
    config=source["protocol"]["config"],
    pairs=len(pairs),
)
Path("benchmarks/calibration/bge-reranker-base.json").write_text(
    json.dumps(out, indent=2) + "\n"
)
print(json.dumps(out["logit"]))
