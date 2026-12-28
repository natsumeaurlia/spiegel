#!/usr/bin/env node
import { parseArgs } from "node:util";
import { text } from "node:stream/consumers";
import { stat, readFile, open } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  defaultPrivacy,
  redactText,
  redactSourceRef,
  sessionMessage,
  type RetainInput,
  type Health,
  type MediaMimeType,
  type ScopeModeView,
  type SessionMessageInput,
  type UndoResult,
} from "@natsumeaurlia/spiegel-core";
import { inspectWiki, remoteWiki } from "./wiki";
import { deploy } from "./deploy";
import { indexGit, readGitCommits } from "./git";
import {
  lintClaims,
  parseSourcesAllowlist,
  type LintClaimInput,
  type PrimarySourceDoc,
} from "./lint-claims";
import { replayGuardsOnCommits } from "@natsumeaurlia/spiegel-harness/guard";
const string = { type: "string" } as const,
  flag = { type: "boolean" } as const,
  repeat = { ...string, multiple: true } as const;
const usage =
  "spiegel retain|recall|reflect|wiki|brief|recent|undo|mode|dream|health|sync|principals|revoke|sessions|index-git|init|doctor|verify|lint-claims|deploy [--free] [--embedding bge-m3] [--url URL] [--json]\nretain FILE [--paragraphs] splits long documents at paragraph and sentence boundaries\nwiki inspect DIR [--prefix FOLDER] [--details] [--personal] checks local Markdown, skips symlinks and hidden files\nwiki import DIR --scope SCOPE [--prefix FOLDER] [--personal] previews locally until --execute\nwiki list|lint|export NEW_DIR|ask QUESTION --scope SCOPE [--synthesize]\nlint-claims --sources FILE --claims FILE [--max N] checks up to 30 claims against allowlisted primary sources (proposals only)\nindex-git --scope SCOPE [--repo PATH] [--diff] [--max-commits N] indexes commits without author/email, deduped by patch-id\ninit prints starter config and hook template (0600); doctor [--live] checks Node >=20, hook bundle, and local health\nverify [--replay N] [--repo PATH] [--guards FILE] replays declarative guard rules on git commit history\nrecent [--scope SCOPE] [--limit N] [--cursor TOKEN] lists what applied without a person\nundo c12 | m34 | s5 | RUN takes back one change, one memory, one skill version or a whole run\nmode [SCOPE auto|approve] shows or sets which scopes wait for a person\nretain --image PATH attaches up to four PNG, JPEG, WebP or GIF images of at most 5 MB.\nprincipals [list] [--cursor TOKEN | --after REF] [--limit N] | suspend REF | resume REF\nrevoke --by REF [--since TIME] [--until TIME] [--write-status approved|proposed] [--expected N] [--execute]\nRevoking a token (DELETE /api/tokens/:id) only stops future requests and leaves stored memories visible; suspending a principal hides its unconfirmed memories and clears external copies.\nsessions list | get ID [--after-seq N] | search QUERY [--session ID] [--role ROLE] [--context-turns N] | flush ID\nsessions append ID --scope SCOPE --role ROLE --id MESSAGE_ID --content TEXT [--turn-end] [--search-only] [--chunking fixed|scan]\n  a tool call: --role assistant --tool-calls JSON (an array of id, name and arguments); its result: --role tool --tool-call-id c1 --tool-name shell --tool-output TEXT (- reads stdin)\nsessions append ID --scope SCOPE --messages FILE (- reads stdin) sends a JSON array of messages, chat-completions names included\nrecall QUERY --sessions [--exclude-session ID] also returns matching session turns and tool output, as unchecked evidence\nLocal session-ID checks cover credentials, and e-mail and phone patterns when SPIEGEL_PRIVACY is strict; the server enforces the private-term dictionary with 409 PRIVACY_HOLD.\nSet the token in SPIEGEL_TOKEN or the config file; --token TOKEN also works but stays in shell history and process lists.";
/** The raster type named by the leading bytes, which the server checks again. */
function rasterType(b: Uint8Array): MediaMimeType | undefined {
  const head = Buffer.from(b.subarray(0, 12)).toString("latin1");
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(head)) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "image/webp";
}
async function images(paths: string[] = []) {
  if (paths.length > 4) throw Error("Attach up to four images");
  return Promise.all(
    paths.map(async (path) => {
      if ((await stat(path)).size > 5242880)
        throw Error(path + " is larger than 5 MB");
      const bytes = new Uint8Array(await readFile(path)),
        type = rasterType(bytes);
      if (!type) throw Error(path + " is not a PNG, JPEG, WebP or GIF image");
      // A Blob, not a File, so the local file name stays on this machine.
      return new Blob([bytes], { type });
    }),
  );
}
export async function main(args: string[]) {
  const {
    values: v,
    positionals: [cmd, ...rest],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: flag,
      json: flag,
      url: string,
      token: string,
      scope: string,
      kind: string,
      tag: repeat,
      name: string,
      alias: repeat,
      occurred: string,
      "source-ref": string,
      paragraphs: flag,
      limit: string,
      cursor: string,
      after: string,
      filter: string,
      focus: string,
      "reference-time": string,
      tz: string,
      rerank: string,
      fill: flag,
      frame: flag,
      exchange: flag,
      also: repeat,
      "frame-tokens": string,
      "context-tokens": string,
      explain: flag,
      topic: string,
      tokens: string,
      status: flag,
      run: flag,
      export: string,
      import: string,
      with: repeat,
      free: flag,
      embedding: string,
      "dry-run": flag,
      image: repeat,
      "max-tokens": string,
      "max-subqueries": string,
      synthesize: flag,
      "include-profile": flag,
      "after-seq": string,
      session: string,
      role: string,
      "context-turns": string,
      id: string,
      content: string,
      "turn-end": flag,
      "tool-name": string,
      "tool-call-id": string,
      "tool-calls": string,
      "tool-output": string,
      messages: string,
      sessions: flag,
      "exclude-session": string,
      "search-only": flag,
      chunking: string,
      by: string,
      since: string,
      until: string,
      expected: string,
      execute: flag,
      details: flag,
      prefix: string,
      personal: flag,
      "write-status": string,
      repo: string,
      diff: flag,
      "max-commits": string,
      replay: string,
      guards: string,
      live: flag,
      sources: string,
      claims: string,
      max: string,
    },
  });
  if (v.help || !cmd) {
    console.log(usage);
    return;
  }
  const show = (r: unknown) =>
    console.log(JSON.stringify(r, null, v.json ? undefined : 2));
  if (cmd === "wiki") {
    if (v["dry-run"] && v.execute)
      throw Error("Choose either --dry-run or --execute");
    if (rest[0] === "inspect" || (rest[0] === "import" && !v.execute))
      return show(await inspectWiki(rest[1], v));
    if (!v.scope) throw Error("wiki requires an explicit --scope");
    if (!["import", "list", "export", "lint", "ask"].includes(rest[0]))
      throw Error(usage);
    if (v["dry-run"]) throw Error("--dry-run applies to wiki import");
  }
  if (cmd === "deploy")
    return deploy(
      v.name ?? "spiegel",
      [
        ...(v.with?.flatMap((x) => x.split(",")) ?? []),
        ...(v.free ? ["free"] : []),
      ],
      !!v["dry-run"],
      show,
      v.embedding,
    );
  if (cmd === "init") {
    return show({
      config_path: join(homedir(), ".config", "spiegel", "config.json"),
      permissions: "0600",
      sample_config: {
        url: "https://spiegel.example.workers.dev",
        token: "sp_agent_REPLACE_ME",
      },
      hook_command: "node packages/harness/dist/hook.mjs --adapter claude-code",
      mcp_default_tools: [
        "spiegel_recall",
        "spiegel_reflect",
        "spiegel_get_memory",
        "spiegel_search_sessions",
        "spiegel_observe",
      ],
      mcp_full_url_suffix: "?tools=full",
      hindsight_mcp_url: "https://spiegel.example.workers.dev/mcp/space/",
      hindsight_auth: "Bearer token issued by Spiegel for this scope",
    });
  }
  if (cmd === "doctor") {
    const major = Number(process.versions.node.split(".")[0]);
    const cfgPath = join(homedir(), ".config", "spiegel", "config.json");
    let configMode: string | null = null;
    try {
      const s = await stat(cfgPath);
      configMode = "0" + (s.mode & 0o777).toString(8);
    } catch {
      configMode = null;
    }
    return show({
      node: process.version,
      node_ok: major >= 20,
      config_mode: configMode,
      live_delivery: v.live ? "unverified" : "not_requested",
      note: "Live model-delivery recording is deferred until normal agent usage captures a real hook turn.",
    });
  }
  if (cmd === "verify") {
    const repoDir = v.repo ?? process.cwd();
    const limitCommits = v.replay ? Number(v.replay) : 300;
    const commits = readGitCommits(repoDir, {
      maxCommits: limitCommits,
      diff: !!v.diff,
    });
    const guardList = v.guards
      ? JSON.parse(await readFile(v.guards, "utf8"))
      : [];
    const report = replayGuardsOnCommits(
      guardList,
      commits.map((c) => ({
        id: c.sha,
        diff: c.diff,
        violated: false,
      })),
    );
    show({ scanned_commits: commits.length, ...report });
    if (!report.eligible) process.exitCode = 1;
    return;
  }
  if (cmd === "lint-claims") {
    if (!v.sources || !v.claims) {
      throw Error("--sources FILE and --claims FILE are required");
    }
    const allowlist = parseSourcesAllowlist(await readFile(v.sources, "utf8"));
    const parsed = JSON.parse(await readFile(v.claims, "utf8")) as {
      claims: LintClaimInput[];
      documents: PrimarySourceDoc[];
    };
    const docs = new Map((parsed.documents ?? []).map((d) => [d.url, d]));
    return show(
      lintClaims(
        parsed.claims ?? [],
        docs,
        allowlist,
        v.max ? Number(v.max) : undefined,
      ),
    );
  }
  const path = join(homedir(), ".config", "spiegel", "config.json");
  let config: { url?: string; token?: string; privacy?: string } = {};
  try {
    const s = await stat(path);
    if ((s.mode & 0o777) !== 0o600)
      throw Error("Set config.json permissions to 0600");
    config = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const base = v.url ?? process.env.SPIEGEL_URL ?? config.url,
    token = v.token ?? process.env.SPIEGEL_TOKEN ?? config.token;
  if (!base || !token) throw Error("Set SPIEGEL_URL and SPIEGEL_TOKEN");
  const url = new URL(base);
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  )
    throw Error("Use HTTPS for remote connections");
  async function request(path: string, body?: unknown) {
    // A form sets its own multipart boundary.
    const form = body instanceof FormData;
    const r = await fetch(new URL("/api/" + path, url), {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        ...(form ? {} : { "Content-Type": "application/json" }),
      },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) {
      let detail = "HTTP " + r.status;
      try {
        const code = ((await r.json()) as { error?: { code?: string } }).error
          ?.code;
        if (code) detail = code;
      } catch {
        // Non-JSON error body (e.g. proxy/edge HTML or empty response).
      }
      throw Error("Request failed (" + r.status + ") " + detail);
    }
    return r;
  }
  const call = async <T = unknown>(path: string, body?: unknown) =>
    (await request(path, body)).json() as Promise<T>;
  const scope = v.scope ? [v.scope] : undefined;
  // The server applies its own rules again, so this one only decides what leaves the machine.
  const personal =
    (process.env.SPIEGEL_PRIVACY ?? config.privacy ?? "personal") ===
    "personal";
  const privacy = defaultPrivacy(undefined, { personal }),
    baseTerms = await privacy.terms();
  const osKeep =
    /^(?:shared|public|default|runner|runneradmin|ubuntu|ec2-user|node|vscode|codespace|app|root|user|username|name|you|me)$/i;
  let osUser = "";
  try {
    osUser = userInfo().username.trim();
  } catch {
    osUser = "";
  }
  const terms =
    osUser.length >= 2 && !osKeep.test(osUser)
      ? { ...baseTerms, names: [...baseTerms.names, osUser] }
      : baseTerms;
  const scrub = (x: string) => {
    const r = privacy.redact(x, terms);
    if (r.state === "held") throw Error("Local privacy hold");
    return r.text;
  };
  // Held questions carrying only sensitive categories may search D1 without external models.
  const scrubQuery = (x: string) => {
    const r = redactText(x, {
      members: terms.names,
      private: terms.privateTerms,
      personal,
    });
    if (r.state !== "held") return r.text;
    if (
      r.reasons.length > 0 &&
      r.reasons.every((k) => k === "sensitive_category") &&
      r.text.trim()
    ) {
      console.error(
        "Warning: privacy_hold (sensitive_category) - searching D1 without external models.",
      );
      return r.text;
    }
    throw Error("Local privacy hold");
  };
  if (cmd === "wiki" && v.scope) {
    if (rest[0] === "import")
      return show(await inspectWiki(rest[1], v, { scope: v.scope, call }));
    if (rest[0] === "ask")
      return show(
        await call("wiki/compile", {
          scope: v.scope,
          query: scrubQuery(rest.slice(1).join(" ")),
          synthesize: !!v.synthesize,
        }),
      );
    return show(await remoteWiki(call, v.scope, rest[0], rest[1], v.details));
  }
  function cleanRow(i: RetainInput): RetainInput {
    if (!i.scope || !(i.body.trim() || i.media?.length))
      throw Error("Body and --scope are required");
    const ref = i.source && redactSourceRef(i.source.ref, terms);
    if (ref?.state === "held") throw Error("Local privacy hold");
    const source = i.source && { ...i.source, ref: ref!.text };
    return {
      ...i,
      body: scrub(i.body),
      title: i.title ? scrub(i.title) : undefined,
      canonicalName: i.canonicalName ? scrub(i.canonicalName) : undefined,
      tags: i.tags?.map(scrub),
      aliases: i.aliases?.map(scrub),
      source,
    };
  }
  async function retain(i: RetainInput, images: Blob[] = []) {
    if (!i.scope || !(i.body.trim() || i.media?.length || images.length))
      throw Error("Body and --scope are required");
    // A source reference is an identifier, so only addresses, phone numbers and dictionary words are replaced.
    const ref = i.source && redactSourceRef(i.source.ref, terms);
    if (ref?.state === "held") throw Error("Local privacy hold");
    const source = i.source && { ...i.source, ref: ref!.text };
    const input = {
      ...i,
      body: scrub(i.body),
      title: i.title ? scrub(i.title) : undefined,
      canonicalName: i.canonicalName ? scrub(i.canonicalName) : undefined,
      tags: i.tags?.map(scrub),
      aliases: i.aliases?.map(scrub),
      source,
    };
    if (!images.length)
      return call(i.media?.length ? "retain/media" : "retain", input);
    const form = new FormData();
    form.set("payload", JSON.stringify(input));
    for (const image of images) form.append("image", image);
    return call("retain/media", form);
  }
  // A session ID becomes the source reference of what it teaches, so one that names a person never leaves the machine.
  const session = (id?: string) => {
    if (!id) throw Error("Give a session ID");
    if (id === "." || id === ".." || !/^[a-zA-Z0-9._:@-]{1,128}$/.test(id))
      throw Error("Invalid session ID");
    if (redactSourceRef("session:" + id, terms).state !== "clean")
      throw Error("Local privacy hold");
    return id;
  };
  const count = (
    k:
      | "limit"
      | "context-tokens"
      | "context-turns"
      | "max-tokens"
      | "max-subqueries",
  ) => (v[k] ? Number(v[k]) : undefined);
  /** `-` is standard input, so a long output needs no shell quoting. */
  const given = async (x?: string) => (x === "-" ? text(process.stdin) : x);
  const scrubDeep = (x: unknown): unknown =>
    typeof x === "string"
      ? scrub(x)
      : Array.isArray(x)
        ? x.map(scrubDeep)
        : x && typeof x === "object"
          ? Object.fromEntries(
              Object.entries(x).map(([k, y]) => [k, scrubDeep(y)]),
            )
          : x;
  /** Clean what was said, called and returned. IDs and names stay as written; the server refuses a private one. */
  function cleanMessage(raw: unknown) {
    const m = sessionMessage(raw) as SessionMessageInput;
    if (!m || typeof m !== "object" || !m.id || !m.role)
      throw Error("Each message needs an id and a role");
    return {
      id: m.id,
      role: m.role,
      ...(m.content !== undefined ? { content: scrub(m.content) } : {}),
      ...(m.toolCalls !== undefined
        ? {
            toolCalls: m.toolCalls.map((c) => ({
              id: c.id,
              name: c.name,
              arguments: scrubDeep(c.arguments),
            })),
          }
        : {}),
      toolCallId: m.toolCallId,
      toolName: m.toolName,
      ...(m.toolOutput !== undefined
        ? { toolOutput: scrub(m.toolOutput) }
        : {}),
      createdAt: m.createdAt,
    };
  }
  async function append(path: string) {
    let messages: unknown;
    if (v.messages !== undefined) {
      messages = JSON.parse(
        v.messages === "-"
          ? await text(process.stdin)
          : await readFile(v.messages, "utf8"),
      );
      if (!v.scope || !Array.isArray(messages) || !messages.length)
        throw Error("--scope and a JSON array of messages are required");
    } else {
      if (
        !v.scope ||
        !v.role ||
        !v.id ||
        [v.content, v["tool-output"], v["tool-calls"]].every(
          (x) => x === undefined,
        )
      )
        throw Error(
          "--scope, --role, --id and one of --content, --tool-output and --tool-calls are required",
        );
      messages = [
        {
          id: v.id,
          role: v.role,
          content: await given(v.content),
          toolCalls: v["tool-calls"] ? JSON.parse(v["tool-calls"]) : undefined,
          toolCallId: v["tool-call-id"],
          toolName: v["tool-name"],
          toolOutput: await given(v["tool-output"]),
        },
      ];
    }
    // Everything is cleaned before anything is sent, so a hold stops the whole file.
    const clean = (messages as unknown[]).map(cleanMessage);
    // One request takes 100 messages and 256 KB.
    const batches: (typeof clean)[] = [];
    let size = Infinity;
    for (const m of clean) {
      const bytes = Buffer.byteLength(JSON.stringify(m)) + 1;
      if (size + bytes > 250000 || batches.at(-1)!.length === 100) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1)!.push(m);
      size += bytes;
    }
    let last: unknown;
    for (const [i, messages] of batches.entries())
      last = await call(path, {
        scope: v.scope,
        messages,
        turnEnd: i === batches.length - 1 ? v["turn-end"] : undefined,
        session: { document: !v["search-only"], chunking: v.chunking },
      });
    return last;
  }
  async function sessions([sub, id, ...words]: string[]) {
    const path = () => "sessions/" + encodeURIComponent(session(id));
    const query = (q: Record<string, string | undefined>) => {
      const s = new URLSearchParams(
        Object.entries(q).filter((e): e is [string, string] => !!e[1]),
      ).toString();
      return s ? "?" + s : "";
    };
    switch (sub) {
      case "list":
        return call("sessions" + query({ scope: v.scope, limit: v.limit }));
      case "get":
        return call(
          path() +
            query({ scope: v.scope, afterSeq: v["after-seq"], limit: v.limit }),
        );
      case "search": {
        const text = [id, ...words].filter(Boolean).join(" ").trim();
        if (!text) throw Error("Give a search query");
        return call("sessions/search", {
          query: scrubQuery(text),
          scope,
          sessionId: v.session !== undefined ? session(v.session) : undefined,
          role: v.role,
          limit: count("limit"),
          contextTurns: count("context-turns"),
        });
      }
      case "append":
        return append(path() + "/append");
      case "flush":
        return call(path() + "/flush", { scope });
    }
    throw Error(usage);
  }
  switch (cmd) {
    case "retain": {
      // Images are read and checked before the body, so a bad file fails before stdin is consumed.
      const attached = await images(v.image);
      const body =
        rest[0] && rest[0] !== "-"
          ? await readFile(rest[0], "utf8")
          : await text(process.stdin);
      return show(
        await retain(
          {
            scope: v.scope ?? "",
            body,
            kind: v.kind as RetainInput["kind"],
            canonicalName: v.name,
            tags: v.tag,
            aliases: v.alias,
            occurred: v.occurred ? { start: v.occurred } : undefined,
            source: v["source-ref"] ? { ref: v["source-ref"] } : undefined,
            chunk: v.paragraphs ? "paragraph" : "auto",
          },
          attached,
        ),
      );
    }
    case "sessions":
      return show(await sessions(rest));
    case "recall":
      return show(
        await call("recall", {
          query: scrubQuery(rest.join(" ")),
          scope,
          limit: v.limit ? Number(v.limit) : undefined,
          filter: v.filter ? JSON.parse(v.filter) : undefined,
          focus: v.focus,
          referenceTime: v["reference-time"],
          timeZone: v.tz,
          rerank: v.rerank,
          fill: v.fill || undefined,
          frame: v.exchange ? "exchange" : v.frame || undefined,
          also: v.also?.map(scrubQuery),
          frameTokens: v["frame-tokens"]
            ? Number(v["frame-tokens"])
            : undefined,
          contextTokens: count("context-tokens"),
          sessions:
            v["exclude-session"] !== undefined
              ? { excludeSessionId: session(v["exclude-session"]) }
              : v.sessions,
          explain: v.explain,
        }),
      );
    case "reflect":
      return show(
        await call("reflect", {
          query: scrubQuery(rest.join(" ")),
          scope,
          limit: count("limit"),
          maxTokens: count("max-tokens"),
          maxSubqueries: count("max-subqueries"),
          synthesize: v.synthesize || undefined,
          includeProfile: v["include-profile"] || undefined,
          referenceTime: v["reference-time"],
          timeZone: v.tz,
          explain: v.explain,
        }),
      );
    case "brief": {
      const r = await call<{ text: string }>("brief", {
        scope,
        topic: v.topic ? scrubQuery(v.topic) : undefined,
        tokens: v.tokens ? Number(v.tokens) : undefined,
      });
      return v.json ? show(r) : console.log(r.text);
    }
    case "recent": {
      const query = Object.entries({
        changes: "1",
        scope: v.scope,
        limit: v.limit,
        cursor: v.cursor,
      }).filter((e): e is [string, string] => e[1] !== undefined);
      return show(await call("commits?" + new URLSearchParams(query)));
    }
    case "undo": {
      const [what = ""] = rest,
        [, type, id] = /^([cms])(\d+)$/.exec(what) ?? [];
      if (!what) throw Error(usage);
      const target = type
        ? {
            [{ c: "commit", m: "memory", s: "skill" }[type]!]: Number(id),
          }
        : { run: what };
      const undone = [],
        restored = [];
      let r: UndoResult;
      // One call takes back up to 200 entries of a run.
      do {
        r = await call<UndoResult>("undo", target);
        undone.push(...r.undone);
        restored.push(...r.restored);
      } while (r.more);
      return show({ undone, restored, left: r.left });
    }
    case "mode": {
      const [scope, review_mode = ""] = rest;
      const { modes } = await call<{ modes: ScopeModeView[] }>("scopes");
      if (!scope) return show(modes);
      const old = modes.find((m) => m.scope === scope);
      if (!old || !["auto", "approve"].includes(review_mode))
        throw Error(usage);
      return show(
        await call("scopes/mode", {
          scope,
          review_mode,
          expected: old.review_mode,
        }),
      );
    }
    case "dream":
      return show(await (v.run ? call("dream", {}) : call("dreaming")));
    case "health": {
      const [health, { bindings }] = await Promise.all([
        call<Health>("health"),
        call<{ bindings: Record<string, string> }>("settings"),
      ]);
      show({ health, bindings });
      if (
        health.exhausted_external_deletes ||
        (health.retrieval_error_rate ?? 0) > 0 ||
        health.write_queue_lag_seconds > 600 ||
        bindings.DB !== "ok" ||
        bindings.ASSETS !== "ok"
      )
        process.exitCode = 1;
      return;
    }
    case "principals": {
      const [sub = "list", ref] = rest;
      if (sub === "list") {
        const qs = new URLSearchParams(
          Object.entries({
            cursor: v.cursor,
            after: v.after,
            limit: v.limit,
          }).filter((e): e is [string, string] => e[1] !== undefined),
        ).toString();
        return show(await call("principals" + (qs ? "?" + qs : "")));
      }
      if ((sub === "suspend" || sub === "resume") && ref)
        return show(
          await call("principals/" + encodeURIComponent(ref) + "/" + sub, {}),
        );
      throw Error(usage);
    }
    case "index-git": {
      if (!v.scope) throw Error("--scope SCOPE is required");
      return show(
        await indexGit({
          repoDir: v.repo ?? process.cwd(),
          scope: v.scope,
          diff: !!v.diff,
          maxCommits: v["max-commits"] ? Number(v["max-commits"]) : undefined,
          call: (path, body) => call(path, body),
          scrub,
          personal,
        }),
      );
    }
    case "revoke": {
      if (!v.by) throw Error("--by REF is required");
      return show(
        await call("revoke", {
          proposed_by: v.by,
          since: v.since,
          until: v.until,
          status: v["write-status"],
          dry_run: !v.execute,
          expected: v.expected !== undefined ? Number(v.expected) : undefined,
        }),
      );
    }
    case "sync": {
      if ([v.export, v.import, v.run].filter(Boolean).length !== 1)
        throw Error("Choose --export, --import or --run");
      if (v.run) return show(await call("sync", {}));
      if (v.import) {
        const lines = (await readFile(v.import, "utf8"))
          .split("\n")
          .filter((x) => x.trim());
        const cleaned = lines.map((line) => {
          const parsed = JSON.parse(line) as RetainInput & {
            internal?: boolean;
            authority?: string;
            proposedBy?: string | null;
          };
          const row = cleanRow(parsed);
          return {
            ...row,
            ...(parsed.internal !== undefined
              ? { internal: parsed.internal }
              : {}),
            ...(parsed.authority !== undefined
              ? { authority: parsed.authority }
              : {}),
            ...(parsed.proposedBy !== undefined
              ? { proposedBy: parsed.proposedBy }
              : {}),
          };
        });
        for (let i = 0; i < cleaned.length; i += 100)
          await call("import", cleaned.slice(i, i + 100));
        return show({ imported: cleaned.length });
      }
      const file = await open(v.export!, "wx", 0o600);
      let asking = "";
      try {
        let cursor: string | null = "";
        do {
          const res = await request(
            "export?cursor=" + encodeURIComponent(cursor),
          );
          await file.writeFile(await res.text());
          cursor = res.headers.get("X-Next-Cursor");
          asking = res.headers.get("X-Approve-Scopes") ?? "";
        } while (cursor);
      } finally {
        await file.close();
      }
      // The file does not hold modes. Run `spiegel mode SCOPE approve` for these before importing it elsewhere.
      return show({
        exported: v.export,
        approve_scopes: asking
          .split(",")
          .filter(Boolean)
          .map(decodeURIComponent),
      });
    }
    default:
      throw Error(usage);
  }
}
if (import.meta.main)
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(
      e instanceof Error ? e.message : "Unable to complete command",
    );
    process.exitCode = 1;
  }
