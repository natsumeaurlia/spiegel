"""Development partitions only. Scores and references never cross the bridge."""

import argparse, collections, hashlib, json, math, os, pickle, platform, sqlite3, statistics, subprocess, sys, time
from pathlib import Path
from api import Document, PrecisionMemBenchDataset
from engine import Engine
from memory_bench.dataset.knowledge import recall_at_k, ndcg_at_k, ranked_documents

B = Path(os.environ["B"])
cache = B / "db_cache/spiegel"
cache.mkdir(exist_ok=True)
protocol = json.loads((B / "splits.json").read_text())
index = json.loads((B / "corpus/index.json").read_text())
dev = {
    int(i): ds for ds, i, *_ in index if ds in {"precision", "locomo-dev", "long-dev"}
}
allowed = {(B / f"corpus/{i}.pkl").resolve() for i in dev}


def guard(event, args):
    if event == "open" and isinstance(args[0], (str, bytes)):
        path = Path(os.fsdecode(args[0]))
        if path.suffix == ".pkl" and path.resolve() not in allowed:
            raise PermissionError(
                "only explicitly indexed development partitions are allowed"
            )


sys.addaudithook(guard)


def partition(i):
    if i not in dev:
        raise PermissionError("unknown development partition")
    with (B / f"corpus/{i}.pkl").open("rb") as f:
        corpus, qs, docs = pickle.load(f)
    for q in qs:
        if dev[i] == "long-dev":
            assert q.id in protocol["long_dev"]
        if dev[i] == "locomo-dev":
            assert q.user_id in protocol["locomo_dev"]
        if dev[i] != "precision":
            assert q.meta["query_timestamp"]
    return corpus, qs, docs


class Overlay(Engine):
    def __init__(self):
        self.models, self.stats, self.device = {}, collections.Counter(), None
        self.db = sqlite3.connect(cache / "inference.sqlite", uri=True, timeout=90)
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS local(model text,hash blob,data blob,primary key(model,hash)) WITHOUT ROWID"
        )
        self.db.execute(
            "ATTACH DATABASE ? AS warm",
            ("file:" + str(B / "emb_cache/cache.sqlite") + "?mode=ro&immutable=1",),
        )
        self.db.execute(
            "CREATE TEMP VIEW cache AS SELECT * FROM warm.cache UNION ALL SELECT * FROM local"
        )
        self.db.execute(
            "CREATE TEMP TRIGGER save INSTEAD OF INSERT ON cache BEGIN INSERT OR IGNORE INTO local VALUES(new.model,new.hash,new.data); END"
        )


def sha(value):
    return hashlib.sha256(value).hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def summarize(rows):
    keys = [
        "correct",
        "active",
        "precision",
        "recall",
        "r5",
        "r10",
        "r5_mem",
        "r10_mem",
        "mrr",
        "ndcg5",
        "ndcg10",
        "found8",
        "found8_mem",
        "ms",
        "rt",
        "degraded",
        "empty_error",
    ]
    vals = {k: [r[k] for r in rows if r.get(k) is not None] for k in keys}
    return dict(
        n=len(rows),
        leaks=sum(r["leaks"] for r in rows),
        p95=sorted(vals["ms"])[int(0.95 * len(rows))],
        **{k: round(statistics.mean(v), 6) for k, v in vals.items() if v},
        **{k + "_count": sum(vals[k]) for k in ("correct", "active") if vals[k]},
        # recall-eval scores 8 hits within a 5,300-token reply; this is the median text actually returned.
        **(
            {"reply_chars_p50": statistics.median(v)}
            if (v := [r["reply_chars"] for r in rows if r.get("reply_chars") is not None])
            else {}
        ),
    )


def send(value):
    proc.stdin.write(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    proc.stdin.flush()


def dispatch(data):
    if len(data["documents"]) > 5000:
        payload = cache / ("request-" + str(proc.pid) + ".json")
        payload.write_text(json.dumps(data, ensure_ascii=False))
        send(dict(payload=str(payload)))
    else:
        send(data)
    while line := proc.stdout.readline():
        op, x = json.loads(line)
        if op == "done":
            return x
        if op not in ("embed", "rank"):
            raise ValueError(op)
        send(model.handle(op, x))
    raise RuntimeError("bridge exited")


def run(corpus, qs, docs, scorer=None, structured=False, top=20, fields=False):
    users = {
        u: str(i)
        for i, u in enumerate(
            dict.fromkeys([x[1] for x in corpus] + [q.user_id for q in qs])
        )
    }

    def scope(u):
        return "user:" + users[u]

    names = (
        {b["_id"]: b for b in scorer._beliefs}
        if structured and fields and scorer
        else {}
    )
    ranking = scorer is None or top == 8

    documents = [
        dict(
            scope=scope(uid),
            body=body,
            mentionedAt=stamp,
            source=dict(ref=str(di), seq=ci),
            chunk="none",
            confirmPrivacy=True,
            **(
                dict(tags=docs[di].tags or [], labels=scorer.extraction_labels())
                if structured and di < len(docs)
                else {}
            ),
            **(
                dict(
                    canonicalName=(names[docs[di].id].get("canonical_name") or "").replace("_", " "),
                    aliases=list(names[docs[di].id].get("aliases") or []),
                )
                if structured and fields and di < len(docs) and docs[di].id in names
                else {}
            ),
        )
        for di, (_, uid, stamp, chunks) in enumerate(corpus)
        for ci, body in enumerate(chunks)
        if body.strip()
    ]
    key = sha((signature + json.dumps(documents, ensure_ascii=False)).encode())
    path = cache / (key + ".sqlite")
    if args.fresh_db and path.exists():
        path.unlink()
    queries, positions = [], []
    for i, q in enumerate(qs):
        query = dict(
            scope=[scope(q.user_id)],
            query=q.query,
            referenceTime=q.meta.get("query_timestamp"),
            timeZone="UTC",
            limit=min(top, q.meta.get("retrieval_limit") or top),
            dedupe="none",
            rerank=args.rerank,
            explain=True,
            **(dict(fill=True) if ranking else {}),
            **(dict(frame=True) if args.frame and top == 8 else {}),
        )
        filters = [None]
        if structured:
            f = scorer.retrieval_filter(q)
            leaves = [
                dict(l, tags=l["tags"][j : j + 64])
                for l in f["narrow_any"]
                for j in range(0, len(l["tags"]), 64)
            ]
            filters = [
                dict(f, narrow_any=leaves[j : j + 4]) for j in range(0, len(leaves), 4)
            ]
        for f in filters:
            queries.append(dict(query, filter=f) if f else query)
            positions.append(i)
    result = dispatch(
        dict(
            path="" if args.cold else str(path),
            documents=documents,
            queries=queries,
            port=args.port,
            dense=not args.lexical,
            config=config,
            windows=args.windows,
        )
    )
    grouped = collections.defaultdict(list)
    for i, r in zip(positions, result, strict=True):
        grouped[i].append(r)
    for i, q in enumerate(qs):
        group = grouped[i]
        frame_map = {}
        for r in group:
            for di, ci, fr in r.get("frames") or []:
                if di is not None:
                    frame_map[(int(di), ci)] = fr
        if len(group) == 1:
            seen_mem = set()
            mem_pairs = []
            for di, ci, _ in group[0]["hits"]:
                p = (int(di), ci)
                if p not in seen_mem:
                    seen_mem.add(p)
                    mem_pairs.append(p)
            mem_pairs = mem_pairs[:top]
            seen_ctx = set(seen_mem)
            ctx_pairs = []
            for di, ci, _ in group[0].get("context") or []:
                p = (int(di), ci)
                if p not in seen_ctx:
                    seen_ctx.add(p)
                    ctx_pairs.append(p)
        else:
            mem_order, ctx_order = {}, {}
            for r in group:
                for di, ci, score in r["hits"]:
                    mem_order[(int(di), ci)] = max(mem_order.get((int(di), ci), 0), score)
                for di, ci, score in r.get("context") or []:
                    ctx_order[(int(di), ci)] = max(ctx_order.get((int(di), ci), 0), score)
            mem_pairs = sorted(mem_order, key=mem_order.get, reverse=True)[:top]
            ctx_pairs = [
                p
                for p in sorted(ctx_order, key=ctx_order.get, reverse=True)
                if p not in mem_order
            ]
        pairs = (mem_pairs + ctx_pairs)[:top] if ranking else mem_pairs

        def mk_doc(di, ci):
            text = corpus[di][3][ci]
            if args.frame and top == 8 and (di, ci) in frame_map:
                fr = frame_map[(di, ci)]
                text = "\n".join(
                    p for p in [fr.get("before"), text, fr.get("after")] if p
                )
            return Document(corpus[di][0], text, corpus[di][1])

        hits = [mk_doc(di, ci) for di, ci in pairs]
        mem_hits = [mk_doc(di, ci) for di, ci in mem_pairs]
        row = dict(
            category=q.meta.get("category") or q.meta.get("question_type") or "general",
            leaks=sum(x["leaks"] for x in group),
            ms=sum(x["ms"] for x in group),
            rt=sum(x["rt"] for x in group),
            degraded=any(x["degraded"] for x in group),
            reason=group[0]["reason"],
            gate=group[0]["gate"],
            pairs=sum(len(x["logits"]) for x in group),
            logits=[
                (logit, corpus[int(di)][0] in q.gold_ids)
                for x in group
                for di, logit in x["logits"]
                if di is not None
            ],
        )
        if scorer and top == 8:
            scorer.score_retrieval(q, mem_hits)
            row["found8_mem"] = q.meta["metrics"]["found@8"]
            scorer.score_retrieval(q, hits)
            row["found8"] = q.meta["metrics"]["found@8"]
            row["reply_chars"] = q.meta.get("reply_chars")
        elif scorer:
            correct, _ = scorer.score_retrieval(q, mem_hits)
            row.update(
                correct=int(correct),
                active=int(q.meta["active_pass"]),
                precision=q.meta["retrieval_precision"],
                recall=q.meta["retrieval_recall"],
            )
            if args.scale and any(di >= len(docs) for di, ci in mem_pairs):
                row.update(correct=0, active=0)
            if not q.gold_ids:
                row["empty_error"] = int(bool(mem_hits))
        else:
            gold = dict.fromkeys(q.gold_ids, 1)
            ids = ranked_documents(hits)
            mem_ids = ranked_documents(mem_hits)
            row.update(
                r5=recall_at_k(ids, gold, 5),
                r10=recall_at_k(ids, gold, 10),
                r5_mem=recall_at_k(mem_ids, gold, 5),
                r10_mem=recall_at_k(mem_ids, gold, 10),
                mrr=next((1 / j for j, id in enumerate(ids, 1) if id in gold), 0),
                ndcg5=ndcg_at_k(ids, gold, 5),
                ndcg10=ndcg_at_k(ids, gold, 10),
            )
        yield row


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--split", required=True, choices=["dev"])
    a.add_argument("--tag", required=True)
    for opt in ["port", "lexical", "cold", "fresh-db", "scale", "synthetic", "guard", "frame"]:
        a.add_argument("--" + opt, action="store_true")
    a.add_argument("--rerank", choices=["off", "on", "auto"], default="off")
    a.add_argument("--windows", type=int, default=1)
    a.add_argument("--config", default="{}")
    a.add_argument("--only", default="")
    a.add_argument("--recall-eval", default="skip", choices=["skip", "full", "auto"])
    args = a.parse_args()
    assert args.tag.replace("-", "").isalnum()
    if any(
        x.split(" ")[1:2] == ["benchmarks/amb/spiegel_bridge.ts"]
        or x.endswith("/spiegel_bridge.ts")
        for x in subprocess.check_output(
            ["ps", "-Ao", "command="], text=True
        ).splitlines()
    ):
        raise RuntimeError("another evaluation is active")
    if args.guard:
        from knowledge import questions

        query = [(q.id, q.query) for i in dev for q in partition(i)[1]]
        query.extend(
            (q["id"], q["question"])
            for name in ("funes-memory", "swe-chat-zh")
            for q in questions(name)
        )
        snippets = sorted({q[i : i + 12] for _, q in query for i in range(len(q) - 11)})
        (cache / "guard.json").write_text(
            json.dumps({"fragments": snippets, "ids": [str(k) for k, _ in query]})
        )
        print(len(query), len(snippets))
        sys.exit()
    model = Overlay()
    files = Path("packages/core/src")
    migrations = Path("packages/core/migrations")
    signature = sha(
        b"".join(
            p.read_bytes()
            for p in sorted(files.rglob("*.ts")) + sorted(migrations.glob("*.sql"))
        )
    )
    config = json.loads(
        subprocess.check_output(
            [
                "bun",
                "-e",
                "import {defaults} from './packages/core/src/settings.ts';console.log(JSON.stringify(defaults))",
            ]
        )
    )
    for k, v in json.loads(args.config).items():
        target = config
        for part in k.split(".")[:-1]:
            target = target[part]
        target[k.split(".")[-1]] = v
    if args.port:
        config["fusion"]["beta"] = 0
    proc = subprocess.Popen(
        ["bun", "benchmarks/amb/spiegel_bridge.ts"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    results = collections.defaultdict(list)
    started = time.monotonic()
    out = B / ("results/spiegel-" + args.tag + ".json")
    metadata = dict(
        split="dev",
        seed=protocol["seed"],
        commit=git("rev-parse", "HEAD"),
        amb=git("-C", str(B / "amb"), "rev-parse", "HEAD"),
        code=sha(b"".join(p.read_bytes() for p in sorted(files.rglob("*.ts")))),
        signature=signature,
        config=sha(json.dumps(config, sort_keys=True).encode()),
        options=vars(args),
        sqlite=sqlite3.sqlite_version,
        machine=platform.machine(),
        mrr="first correct distinct parent among twenty chunks",
        chunk="cl100k_base 512 nonoverlapping",
    )

    def save():
        table = {
            k: dict(
                **summarize(v),
                categories={
                    c: summarize([x for x in v if x["category"] == c])
                    for c in sorted(set(x["category"] for x in v))
                },
            )
            for k, v in results.items()
            if v
        }
        out.write_text(
            json.dumps(
                dict(
                    protocol=metadata,
                    summary=table,
                    rows=results,
                    stats=model.handle("stats", []),
                    elapsed=time.monotonic() - started,
                )
            )
        )
        print(
            {
                k: {
                    a: b
                    for a, b in v.items()
                    if a not in ["categories", "ms", "rt", "p95"]
                }
                for k, v in table.items()
            },
            flush=True,
        )

    try:
        if args.scale:
            import random, re

            rng = random.Random(protocol["seed"])
            target = next(i for i in dev if dev[i] == "precision")
            c, qs, docs = partition(target)
            pool = [
                (stamp, text)
                for i in dev
                if i != target
                for _, _, stamp, chunks in partition(i)[0]
                for text in chunks
                if text.strip()
            ]
            rng.shuffle(pool)
            n = sum(len(x[3]) for x in c)
            steps = [n, 50, 100, 200, 10 * n, 100 * n, n + len(pool)]
            if args.synthetic:
                sentences = [
                    [v for v in re.split(r"(?<=[.!?])\s+", t) if v.strip()]
                    for _, t in pool
                ]
                while n + len(pool) < 100000:
                    pool.append(
                        (
                            None,
                            " ".join(
                                rng.choice(x)
                                for x in rng.sample(sentences, rng.randint(3, 5))
                            ),
                        )
                    )
                steps = [100000]
            for size in steps:
                extra = [
                    ("noise-" + str(j), c[0][1], stamp, [t])
                    for j, (stamp, t) in enumerate(pool[: size - n])
                ]
                scorer = PrecisionMemBenchDataset()
                results[str(size)].extend(run(list(c) + extra, qs, docs, scorer))
                results[f"{size} structured"].extend(
                    run(list(c) + extra, qs, docs, scorer, True)
                )
                save()
        for i, ds in dev.items():
            if args.scale:
                continue
            if args.only and ds not in args.only.split(","):
                continue
            c, qs, docs = partition(i)
            scorer = PrecisionMemBenchDataset() if ds == "precision" else None
            results[ds].extend(run(c, qs, docs, scorer))
            if scorer:
                results["structured"].extend(run(c, qs, docs, scorer, True))
                results["structured_fields"].extend(
                    run(c, qs, docs, scorer, True, fields=True)
                )
            if i < 6 or len(results[ds]) % 20 == 0:
                save()
        if args.recall_eval != "skip":
            from knowledge import data

            for name in ("funes-memory", "swe-chat-zh"):
                if args.only and name not in args.only.split(","):
                    continue
                c, qs, docs, scorer = data(name)
                print(name, len(c), len(qs), sum(len(t[3]) for t in c), flush=True)
                results[name].extend(run(c, qs, docs, scorer, top=8))
                save()
        save()
    finally:
        proc.stdin.close()
        proc.wait()
