"""Exercise the built, disposable Worker from handoff.mjs with the Python MCP SDK."""

import asyncio
import json
import sys
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client


@asynccontextmanager
async def connect(url, token, count):
    headers = {"Authorization": "Bearer " + token}
    async with (
        streamablehttp_client(url, headers=headers, timeout=10) as (rx, tx, _),
        ClientSession(rx, tx) as client,
    ):
        init = await client.initialize()
        names = {tool.name for tool in (await client.list_tools()).tools}
        assert len(names) == count, sorted(names)
        print("MCP", init.protocolVersion, urlsplit(url).path, count, "tools")
        yield client, names


async def call(client, tool, **args):
    result = await client.call_tool(tool, args)
    assert not result.isError, tool
    assert result.structuredContent is not None, tool
    return result.structuredContent


async def main():
    local = json.load(sys.stdin)
    origin = local["origin"]
    if urlsplit(origin).hostname != "127.0.0.1":
        raise ValueError("Expected a loopback test worker")
    query = "海浜計画の週次定例は何曜日ですか？"
    async with connect(origin + "/mcp/space/", local["memory"], 26) as (bank, names):
        assert "list_banks" not in names
        result = await call(bank, "recall", query=query, budget="low", max_tokens=800)
        assert "木曜日" in result["results"][0]["text"]
        assert all("火曜日" not in hit["text"] for hit in result["results"])
        model = (await call(bank, "list_mental_models"))["items"][0]
        live = await call(bank, "get_mental_model", mental_model_id=model["id"])
        assert "木曜日" in live["content"]
        current = await call(bank, "refresh_mental_model", mental_model_id=model["id"])
        assert current["refreshed"] and current["content"] == live["content"]
        updated = await call(
            bank,
            "update_mental_model",
            mental_model_id=model["id"],
            max_tokens=800,
            trigger={"mode": "full"},
        )
        assert updated["status"] == "pending_review"
        assert updated["replaces"] == model["id"]
        assert updated["id"] != model["id"]
        patch = await call(
            bank,
            "update_page_node",
            node_id=model["id"],
            name="定例の確認",
        )
        assert patch["status"] == "pending_review"
        assert patch["replaces"] == model["id"]
        assert (await call(bank, "get_page", page_id=model["id"]))["name"] == model[
            "name"
        ]
        proposed = await call(
            bank,
            "create_mental_model",
            name="備品一覧",
            source_query="製図室の備品",
            tags=["備品"],
            max_tokens=800,
        )
        assert proposed["status"] == "pending_review"
        assert proposed["mental_model_id"] not in {
            item["id"] for item in (await call(bank, "list_mental_models"))["items"]
        }
        await call(
            bank,
            "sync_retain",
            content="製図室の備品は青い定規です。",
            document_id="equipment",
            tags=["備品"],
            strategy="exact",
        )
        docs = await call(bank, "list_documents", q="equipment")
        assert any(doc["id"] == "equipment" for doc in docs["items"])
        answer = await call(
            bank, "reflect", query="製図室の備品", include_based_on=True
        )
        assert "青い定規" in answer["text"]
        combined = await call(bank, "reflect", query=query + "製図室の備品は何ですか？")
        assert len(combined["parts"]) == 2 and all(p["ids"] for p in combined["parts"])
        assert "青い定規" in combined["text"] and "木曜日" in combined["text"]
    async with connect(origin + "/mcp/", local["memory"], 35) as (banks, names):
        assert {"list_banks", "list_knowledge_banks", "get_bank_stats"} <= names
        stats = await call(banks, "get_bank_stats", bank_id="space")
        assert stats["total_nodes"] >= 2
        assert sum(stats["nodes_by_fact_type"].values()) == stats["total_nodes"]
        result = await call(
            banks,
            "recall",
            query="製図室の備品",
            bank_id="space",
            tags=["備品"],
            tags_match="all_strict",
            budget="low",
        )
        assert "定規" in result["results"][0]["text"]
        changed = await call(
            banks,
            "update_memory",
            bank_id="space",
            memory_id=result["results"][0]["id"],
            text="製図室の備品は赤い定規に変更。",
        )
        assert changed["status"] == "completed"
        tagged = await call(
            banks,
            "update_document",
            bank_id="space",
            document_id="equipment",
            add_tags=["貸出"],
        )
        assert tagged["replaces"] == changed["memory_id"]
        latest = await call(
            banks, "get_memory", bank_id="space", memory_id=tagged["memory_id"]
        )
        assert "赤い定規" in latest["text"] and set(latest["tags"]) == {"備品", "貸出"}
    async with connect(origin + "/mcp/kb/space/", local["wiki"], 6) as (kb, names):
        assert "recall" not in names
        hits = await call(kb, "search_knowledge_bank", query="今週の予定")
        assert hits["results"][0]["document_id"] == "予定.md"
        note = await call(kb, "get_knowledge_document", document_id="予定.md")
        assert "今週の予定" in note["passages"][0]["text"]
        assert "木曜日" not in str(note)
        count = (await call(kb, "get_knowledge_bank"))["document_count"]
        assert count == 2
        pending = await call(
            kb, "ingest_knowledge_text", text="試験台を準備する。", filename="準備.md"
        )
        assert pending["status"] == "pending_review"
        assert (await call(kb, "get_knowledge_bank"))["document_count"] == count
    print("Python SDK passed with disposable memory and wiki credentials.")


if __name__ == "__main__":
    asyncio.run(main())
