"""Run one block on a fresh, disposable, local Hindsight 1.4.1 test server.

Start a server with the providers in PROTOCOL.md before use. This script
creates the test banks and leaves them in place for ingestion checks.
"""

import argparse
import json
import re
import sys
from collections import defaultdict
from http.client import HTTPConnection
from pathlib import Path
from time import perf_counter


def request(port, method, path, body=None):
    client = HTTPConnection("127.0.0.1", port, timeout=900)
    try:
        payload = json.dumps(body).encode() if body is not None else None
        client.request(
            method,
            "/v1/default/banks" + path,
            payload,
            {"Content-Type": "application/json"},
        )
        response = client.getresponse()
        if not 200 <= response.status < 300:
            raise RuntimeError(f"{method} {path}: {response.status}")
        return json.loads(response.read())
    finally:
        client.close()


def rows(prefix, suffix):
    with Path(f"{prefix}.{suffix}.jsonl").open(encoding="utf-8") as stream:
        yield from map(json.loads, stream)


def prepare(prefix, port):
    banks = defaultdict(dict)
    for doc in rows(prefix, "corpus"):
        bank, key = doc["scope"], doc["id"]
        if not re.fullmatch(r"bank-[0-9]+", bank) or key in banks[bank]:
            raise ValueError("Invalid bank or duplicate document")
        text = (
            doc["text"]
            if "text" in doc
            else "\n".join(f"{t['role']}: {t['text']}" for t in doc["turns"])
        )
        banks[bank][key] = {
            "document_id": key,
            "metadata": {"rid": key},
            "timestamp": doc.get("at", "2025-12-31T23:59:59+00:00"),
            "content": text,
        }
    if not banks or request(port, "GET", "")["total"] != 0:
        raise ValueError("Supply a nonempty corpus and a fresh test server")
    for bank in sorted(banks):
        path = f"/{bank}"
        request(port, "PUT", path, {})
        docs = list(banks[bank].values())
        for start in range(0, len(docs), 50):
            batch = docs[start : start + 50]
            result = request(
                port, "POST", path + "/memories", {"items": batch, "async": False}
            )
            if (
                not result["success"]
                or result["async"]
                or result["items_count"] != len(batch)
            ):
                raise RuntimeError(f"Incomplete retain in {bank}")
        stats = request(port, "GET", path + "/stats")
        if stats["total_documents"] != len(docs) or stats["total_nodes"] < len(docs):
            raise RuntimeError(f"Incomplete bank {bank}")
        print(bank, stats["total_documents"], stats["total_nodes"], file=sys.stderr)
    return banks


def trial(prefix, block, port):
    banks = prepare(prefix, port)
    for query in rows(prefix, block):
        bank = query["scope"]
        if bank not in banks:
            raise ValueError("Unknown bank")
        start = perf_counter()
        result = request(
            port,
            "POST",
            f"/{bank}/memories/recall",
            {
                "query": query["q"],
                "query_timestamp": query.get("at", "2026-01-01T00:00:00+00:00"),
                "max_tokens": 5300,
                "budget": "mid",
            },
        )
        elapsed = (perf_counter() - start) * 1000
        hits = [
            {"doc": hit["document_id"], "text": hit["text"]}
            for hit in result["results"]
        ]
        if any(hit["doc"] not in banks[bank] for hit in hits):
            raise RuntimeError(f"Out-of-bank result for {query['id']}")
        print(
            json.dumps(
                {"id": query["id"], "hits": hits, "elapsed": elapsed},
                ensure_ascii=False,
            ),
            flush=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prefix", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument(
        "block",
        nargs="?",
        default="questions",
        choices=["questions", "balanced", "remaining_pairs", "remaining_singles"],
    )
    args = parser.parse_args()
    trial(args.prefix, args.block, args.port)
