"""Shared search banks with a frozen, query-only development split."""

import hashlib
import json
import mmap
import os
import re
from collections import defaultdict
from pathlib import Path
from memory_bench.dataset import knowledge_data as kd
from memory_bench.dataset.knowledge import RecallEvalDataset
from memory_bench.utils import chunk_text

HOME = Path(os.environ["B"]) / "knowledge/recall_eval"
MANIFEST = Path(__file__).with_name("splits-recall.json")


def local(repo, revision, file):
    return (
        HOME
        / ("datasets--" + repo.replace("/", "--"))
        / "snapshots"
        / (revision or kd.RECALL_EVAL_REVISION)
        / file
    )


def questions(name, create=False):
    path = local(kd.RECALL_EVAL_REPO, None, kd.RECALL_EVAL_SETS[name][0])
    # Read only the ID header to assign an offset. Never deserialize a held-out record.
    with path.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as buf:
        header = re.compile(rb'\s*\{\s*"id"\s*:\s*"([^"]+)"')
        offset, records = 0, {}
        while offset < len(buf):
            hit = header.match(buf, offset, offset + 512)
            if not hit:
                raise ValueError("missing ID prefix")
            end = buf.find(b"\n", hit.end())
            if end < 0:
                end = len(buf)
            digest = hashlib.sha256(hit[1]).hexdigest()
            assert digest not in records
            records[digest] = (offset, end)
            offset = end + 1
        chosen = sorted(records)[: len(records) * 3 // 10]
        if create:
            return chosen
        assert chosen == json.loads(MANIFEST.read_text())[name]
        return [json.loads(buf[a:b]) for key in chosen for a, b in [records[key]]]


def data(name):
    import pyarrow.parquet as pq

    rows = questions(name)
    # The bank holds only sessions a development question cites, so no held-out document is loaded, even as noise.
    cited = {g["session_id"] for q in rows for g in q["gold"]}
    refs = local(kd.RECALL_EVAL_REPO, None, kd.RECALL_EVAL_SETS[name][1])
    groups = defaultdict(set)
    for line in refs.read_text().splitlines():
        item = json.loads(line)
        if item["session_id"] in cited:
            groups[local(item["repo"], item["revision"], item["path"])].add(
                item["session_id"]
            )
    offsets, items, corpus = {}, [], []
    for path, ids in groups.items():
        table = pq.read_table(
            path,
            columns=["session_id", "messages"],
            filters=[("session_id", "in", sorted(ids))],
        )
        for row in table.to_pylist():
            key = row["session_id"]
            text, offsets[key] = kd.recall_eval_session(
                [json.loads(x) for x in row["messages"]]
            )
            items.append(kd.TextItem(key, text, key + ".md"))
            corpus.append((key, None, None, chunk_text(text)))
    spans = {
        q["id"]: tuple(
            (g["session_id"], *offsets[g["session_id"]][g["message"]])
            for g in q["gold"]
            if g["message"] in offsets[g["session_id"]]
        )
        for q in rows
    }
    queries = [
        kd.RankedQuery(
            q["id"],
            q["question"],
            q.get("kind") or "chat",
            dict.fromkeys((t[0] for t in spans[q["id"]]), 1),
        )
        for q in rows
    ]
    dataset = RecallEvalDataset()
    dataset._suites = {
        name: kd.RankedSuite(name, tuple(items), tuple(queries), spans=spans)
    }
    return sorted(corpus), dataset.load_queries(name), [], dataset


if __name__ == "__main__":
    MANIFEST.write_text(
        json.dumps(
            {k: questions(k, True) for k in ["funes-memory", "swe-chat-zh"]}, indent=2
        )
        + "\n"
    )
