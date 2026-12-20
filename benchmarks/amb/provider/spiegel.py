"""Use one access token with rights to the benchmark's isolated scopes."""

import os, json, hashlib
from urllib.request import Request, urlopen
from memory_bench.memory.base import MemoryProvider
from memory_bench.models import Document
from memory_bench.utils import chunk_text


class SpiegelProvider(MemoryProvider):
    name = "spiegel"
    kind = "cloud"
    description = "Spiegel over the authenticated HTTP API"
    supports_filters = True

    def __init__(self, extraction_labels=None):
        self.labels = extraction_labels or []

    @staticmethod
    def scope(user):
        return "user:" + hashlib.sha256((user or "default").encode()).hexdigest()[:32]

    def request(self, method, data):
        req = Request(
            os.environ["SPIEGEL_URL"].rstrip("/") + "/api/" + method,
            data=json.dumps(data).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + os.environ["SPIEGEL_TOKEN"],
            },
        )
        with urlopen(req, timeout=60) as res:
            return json.load(res)

    def ingest(self, documents):
        for d in documents:
            for seq, body in enumerate(chunk_text(d.content)):
                if body.strip():
                    self.request(
                        "retain",
                        dict(
                            scope=self.scope(d.user_id),
                            body=body,
                            chunk="none",
                            source=dict(ref=d.id, seq=seq),
                            mentionedAt=d.timestamp,
                            tags=d.tags or [],
                            labels=self.labels,
                        ),
                    )

    def retrieve(self, query, k=10, user_id=None, query_timestamp=None, filters=None):
        r = self.request(
            "recall",
            dict(
                query=query,
                limit=min(20, k),
                scope=[self.scope(user_id)],
                referenceTime=query_timestamp,
                timeZone="UTC",
                filter=filters or {},
                dedupe="none",
            ),
        )
        return [Document(m["source_ref"], m["body"], user_id) for m in r["memories"]], r
