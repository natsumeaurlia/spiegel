"""Use one access token with rights to the benchmark's isolated scopes."""

import os, json, hashlib
from datetime import date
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

    @staticmethod
    def day(ms):
        return date.fromordinal(719163 + ms // 86400000).isoformat()

    @staticmethod
    def passage(x):
        """The text as stored, with its day and speaker above and what its relative dates meant below."""
        who = x.get("speakers") or []
        head = [f"{x['when']} ({date.fromisoformat(x['when']):%a})"] if x.get("when") else []
        if len(who) == 1 and who[0] not in x["text"]:
            head.append(who[0])
        dates = [
            f'"{n["text"]}" = ' + n["from"] + (" to " + n["to"] if n.get("to") else "")
            for n in x.get("dates") or []
        ]
        return "\n".join(
            part
            for part in (
                f"[{' | '.join(head)}]" if head else "",
                x["text"].strip(),
                f"(Dates: {'; '.join(dates)})" if dates else "",
            )
            if part
        )

    def beside(self, r):
        """What a recall says apart from the passages: standing wishes, changed values, the order of topics."""
        out = []
        if r.get("standing"):
            out.append("## What the user asked for in general")
            out += [f"- ({self.day(x['said_at'])}) {x['text']}" for x in r["standing"]]
        if r.get("history"):
            out.append("## Said differently over time")
            for h in r["history"]:
                said = [f"({self.day(x['said_at'])}) {x['text']}" for x in h["statements"]]
                out.append(f"- {'contradictory' if h['state'] == 'conflict' else 'changed'}: " + " -> ".join(said))
        if r.get("timeline"):
            out.append("## Brought up, oldest first")
            out += [f"- ({self.day(x['said_at'])}) {x['text']}" for x in r["timeline"]]
        if r["passage_info"]["oldest_first"]:
            out.append("The memories below are oldest first. Where two statements differ, the later one holds.")
        return "\n".join(out)

    def retrieve(self, query, k=10, user_id=None, query_timestamp=None, filters=None):
        # The text the model reads, in tokens. 0 returns the hits as they are, without dates or speakers.
        room = int(os.environ.get("SPIEGEL_CONTEXT_TOKENS", "7000"))
        r = self.request(
            "recall",
            dict(
                query=query,
                scope=[self.scope(user_id)],
                referenceTime=query_timestamp,
                timeZone="UTC",
                filter=filters or {},
                # As the published runs (docs/benchmarks.md). Without `fill` a question with no sure hit gets no text.
                dedupe="none",
                rerank="on",
                fill=50 if room else True,
                **(dict(contextTokens=room) if room else dict(limit=min(20, k))),
            ),
        )
        if not room:
            hits = r["memories"] + r.get("context", [])
            return [Document(m["source_ref"], m["body"], user_id) for m in hits], r
        docs = [Document(x["source_ref"], self.passage(x), user_id) for x in r["passages"]]
        beside = self.beside(r)
        # Some prompts print the raw answer in place of the documents, every body twice. Without it all get the same text.
        return ([Document("spiegel", beside, user_id)] if beside and docs else []) + docs, None
