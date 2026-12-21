"""Fit the reranker constants on development logits. With --folds, fit on one half of the questions and check the other."""

import json, os, math, sys
from pathlib import Path

args = [a for a in sys.argv[1:] if not a.startswith("--")]
tag = args[0] if args else "full"
folds = "--folds" in sys.argv
source = json.loads((Path(os.environ["B"]) / f"results/spiegel-{tag}.json").read_text())
assert source["protocol"]["split"] == "dev"
MODEL = "BAAI/bge-reranker-base"
# Same rule as calibrationKey() in packages/core/src/settings.ts.
KEY = MODEL.split("/")[-1]
# The memory benchmarks only: recall-eval sessions are whole transcripts with a different label density.
sets = ("precision", "structured", "locomo-dev", "long-dev")
# Questions are split by position, so all pairs of one question stay in the same half.
questions = [(i % 2, q) for k in sets for i, q in enumerate(source["rows"][k])]
# Chosen on the development split (benchmarks/TUNING.md); not derived from the pairs.
MARGIN, BAND, NEAR = 6, 2, -6


def fit(pairs):
    pairs = sorted(pairs)
    right = 0
    accept = None
    for i, (l, t) in enumerate(reversed(pairs), 1):
        right += int(t)
        if (i == len(pairs) or pairs[-i - 1][0] < l) and right / i >= 0.9:
            accept = l
    positive = [l for l, t in pairs if t]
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
    return dict(accept=accept, floor=floor, shift=round(-b / a, 3), temp=round(1 / a, 3))


def check(c, pairs):
    """How the constants fitted elsewhere behave on these pairs."""
    above = [t for l, t in pairs if l >= c["accept"]]
    positive = [l for l, t in pairs if t]
    p = lambda l: 1 / (1 + math.exp(-(l - c["shift"]) / c["temp"]))
    return dict(
        accept_precision=round(sum(above) / max(len(above), 1), 4),
        accepted=len(above),
        positives_below_floor=round(sum(l < c["floor"] for l in positive) / len(positive), 4),
        log_loss=round(
            sum(-math.log(p(l) if t else 1 - p(l)) for l, t in pairs) / len(pairs), 4
        ),
    )


def pairs_of(fold=None):
    return [(l, t) for f, q in questions if fold is None or f == fold for l, t in q["logits"]]


if folds:
    for train in (0, 1):
        c = fit(pairs_of(train))
        print(
            json.dumps(
                dict(
                    fit_on=train,
                    constants=c,
                    own=check(c, pairs_of(train)),
                    other=check(c, pairs_of(1 - train)),
                )
            )
        )
    sys.exit()
pairs = pairs_of()
c = fit(pairs)
near_p = 1 / (1 + math.exp(-(NEAR - c["shift"]) / c["temp"]))
print("near", NEAR, "is a calibrated probability of", round(near_p, 3), file=sys.stderr)
out = dict(
    model=MODEL,
    kind="reranker",
    listK=50,
    logit=dict(
        accept=c["accept"],
        floor=c["floor"],
        margin=MARGIN,
        band=BAND,
        near=NEAR,
        shift=c["shift"],
        temp=c["temp"],
    ),
    source="dev",
    commit=source["protocol"]["commit"],
    config=source["protocol"]["config"],
    pairs=len(pairs),
)
Path(f"benchmarks/calibration/{KEY}.json").write_text(json.dumps(out, indent=2) + "\n")
print(json.dumps(out["logit"]))
