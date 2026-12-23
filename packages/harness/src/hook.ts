#!/usr/bin/env node
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  EVENT_BUDGETS,
  type HarnessCache,
  type HarnessDirective,
  type HarnessEnvelope,
  type HarnessState,
} from "./protocol";
import { initialState, step } from "./step";
import * as claudeCode from "./adapters/claude-code";
import * as codex from "./adapters/codex";
import * as opencode from "./adapters/opencode";
import * as hermes from "./adapters/hermes";

type AdapterName = "claude-code" | "codex" | "opencode" | "hermes";

const ADAPTERS: Record<
  AdapterName,
  {
    toEnvelope: (raw: never, nowMs: number) => HarnessEnvelope;
    fromDirective: (d: HarnessDirective) => Record<string, unknown>;
  }
> = {
  "claude-code": claudeCode,
  codex,
  opencode,
  hermes,
};

async function readStdin(maxBytes = 262144): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Error("stdin_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadState(path: string | undefined): Promise<HarnessState> {
  if (!path) return initialState();
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as HarnessState;
    return parsed?.version === 1 ? parsed : initialState();
  } catch {
    return initialState();
  }
}

async function saveState(
  path: string | undefined,
  state: HarnessState,
): Promise<void> {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state), { mode: 0o600 });
  await chmod(path, 0o600);
}

async function fetchJson(
  url: string,
  token: string,
  init: { method: "GET" | "POST"; body?: unknown },
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(10, timeoutMs)),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function run() {
  const { values: v } = parseArgs({
    args: process.argv.slice(2),
    options: {
      health: { type: "boolean" },
      version: { type: "boolean" },
      adapter: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      state: { type: "string" },
      "deadline-ms": { type: "string" },
    },
  });

  if (v.version) {
    process.stdout.write("0.1.0\n");
    return;
  }
  if (v.health) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        version: "0.1.0",
        node: process.version,
        adapters: Object.keys(ADAPTERS),
      }) + "\n",
    );
    return;
  }

  const adapterName = (v.adapter ?? "claude-code") as AdapterName;
  const adapter = Object.hasOwn(ADAPTERS, adapterName)
    ? ADAPTERS[adapterName]
    : ADAPTERS["claude-code"];

  const rawText = await readStdin();
  const raw = rawText.trim()
    ? (JSON.parse(rawText) as Record<string, unknown>)
    : {};
  const nowMs = Date.now();
  const envelope = adapter.toEnvelope(raw as never, nowMs);
  const budget = EVENT_BUDGETS[envelope.kind];
  const overrideMs =
    v["deadline-ms"] !== undefined ? Number(v["deadline-ms"]) : undefined;
  const serverDeadlineMs =
    overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0
      ? Math.min(overrideMs, budget.serverDeadlineMs || overrideMs)
      : budget.serverDeadlineMs;

  const baseUrl = v.url ?? process.env.SPIEGEL_URL;
  const token = v.token ?? process.env.SPIEGEL_TOKEN;
  const state = await loadState(v.state);
  const cache: HarnessCache = {};

  if (!budget.localOnly && baseUrl && token) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    if (
      envelope.kind === "session_start" ||
      envelope.kind === "compact" ||
      envelope.kind === "subagent_start"
    ) {
      const data = await fetchJson(
        `${cleanBase}/api/brief`,
        token,
        { method: "POST", body: {} },
        serverDeadlineMs,
      );
      if (data && typeof data.text === "string") {
        cache.brief = { text: data.text, atMs: nowMs };
      } else {
        cache.unavailable = true;
      }
    } else if (envelope.kind === "prompt" && envelope.prompt) {
      const data = await fetchJson(
        `${cleanBase}/api/recall`,
        token,
        {
          method: "POST",
          body: {
            query: envelope.prompt.slice(0, 1024),
            // Past half the time the models are left out, so a slow reranker costs order and not the whole recall.
            deadlineMs: Math.round(serverDeadlineMs / 2),
          },
        },
        serverDeadlineMs,
      );
      if (data && Array.isArray(data.memories)) {
        const text = data.memories
          .map((m) =>
            typeof m === "object" && m && "body" in m
              ? String((m as { body: unknown }).body)
              : "",
          )
          .filter(Boolean)
          .join("\n");
        // What the user asked for once and for all holds whether or not a memory matched.
        const standing = (Array.isArray(data.standing) ? data.standing : [])
          .map((x) =>
            typeof x === "object" && x && "text" in x
              ? "- " + String((x as { text: unknown }).text)
              : "",
          )
          .filter(Boolean)
          .join("\n");
        // Values stated differently over time, where the server keeps them.
        const history = (Array.isArray(data.history) ? data.history : [])
          .flatMap((x) => {
            const h = x as {
              state?: unknown;
              statements?: { text?: unknown; said_at?: unknown }[];
            };
            return Array.isArray(h?.statements)
              ? [
                  `- ${
                    h.state === "conflict"
                      ? "contradictory, and nothing said which one holds"
                      : "changed"
                  }: ` +
                    h.statements
                      .map(
                        (s) =>
                          `(${new Date(Number(s.said_at) || 0).toISOString().slice(0, 10)}) ${String(s.text)}`,
                      )
                      .join(" -> "),
                ]
              : [];
          })
          .join("\n");
        // What was brought up and when, for a question about an order or a whole.
        const timeline = (Array.isArray(data.timeline) ? data.timeline : [])
          .map((x) => {
            const s = x as {
              text?: unknown;
              said_at?: unknown;
              reply?: unknown;
            };
            return `- (${new Date(Number(s.said_at) || 0).toISOString().slice(0, 10)}) ${String(s.text)}${s.reply ? " => " + String(s.reply) : ""}`;
          })
          .join("\n");
        cache.recall = {
          turnId: envelope.turnId ?? `t_${nowMs}`,
          recallId: `rc_${nowMs}`,
          text:
            (standing
              ? "The user's standing wishes, newest first. Apply those that fit; what the user says now wins:\n" +
                standing +
                "\n\n"
              : "") +
            (history
              ? "Said differently over time, oldest first:\n" + history + "\n\n"
              : "") +
            (timeline
              ? "Brought up, oldest first:\n" + timeline + "\n\n"
              : "") +
            (text || "(no matching memories)"),
        };
      } else {
        cache.unavailable = true;
      }
    } else if (envelope.kind === "pre_irreversible") {
      const data = await fetchJson(
        `${cleanBase}/api/brief`,
        token,
        { method: "POST", body: {} },
        serverDeadlineMs,
      );
      if (data && typeof data.text === "string") {
        cache.changedRules = state.changedRules;
      } else {
        cache.unavailable = true;
      }
    }
  } else if (!budget.localOnly) {
    cache.unavailable = true;
  }

  const out = step(state, envelope, cache);
  await saveState(v.state, out.state);
  process.stdout.write(
    JSON.stringify(adapter.fromDirective(out.directive)) + "\n",
  );
}

run().catch(() => {
  process.stdout.write(
    JSON.stringify({
      decision: "allow",
      delivery: "unverified",
      unverified: true,
      reason: "hook_error",
    }) + "\n",
  );
  process.exitCode = 0;
});
