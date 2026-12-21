import { Database } from "bun:sqlite";
import { test, expect, mock } from "bun:test";
import type { SqlValue } from "@natsumeaurlia/spiegel-core";
import { sqlite } from "../../core/src/drivers/sqlite";
import type { Env } from "../src/ports";
// The entrypoint class is only needed for service bindings, which these requests do not use.
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker } = await import("../src/index");
const png = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44,
  0x52,
]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const seeing = {
  caption: "A whiteboard with the deploy plan",
  ocr_text: "Ship the release on Friday",
  entities: ["Cloudflare"],
  dates: ["2026-12-25"],
  tags: ["diagram"],
};
/** D1's prepare/bind/batch surface over an in-memory SQLite database. */
function d1() {
  const db = sqlite(new Database(":memory:"));
  const meta = (changes = 0, last_row_id = 0) => ({ changes, last_row_id });
  const prepare = (sql: string, binds: SqlValue[] = []) => ({
    sql,
    binds,
    bind: (...v: SqlValue[]) => prepare(sql, v),
    all: async () => ({ results: await db.all(sql, binds), meta: meta() }),
    run: async () => {
      const r = await db.run(sql, binds);
      return { results: [], meta: meta(r.changes, r.lastRowId) };
    },
  });
  return {
    prepare,
    async batch(list: ReturnType<typeof prepare>[]) {
      return (await db.batch(list.map((x) => ({ name: "", ...x })))).map(
        (r) => ({ results: r.rows, meta: meta(r.changes, r.lastRowId) }),
      );
    },
  };
}
async function setup() {
  const ai: { model: string; input: Record<string, unknown> }[] = [];
  const r2 = new Map<string, { data: Uint8Array; options: object }>();
  let vision: unknown = seeing;
  const env = {
    DB: d1() as unknown as Env["DB"],
    ASSETS: { fetch: async () => new Response("asset") },
    SETUP_TOKEN: "s".repeat(32),
    AI: {
      async run(model: string, input: Record<string, unknown>) {
        ai.push({ model, input });
        const vectors = (n: number) => ({
          data: Array.from({ length: n }, (_, index) => ({
            index,
            embedding: Array(768).fill(0.01),
          })),
        });
        if (Array.isArray(input.input)) return vectors(input.input.length);
        if (model.includes("embedding"))
          return vectors((input.messages as unknown[]).length);
        if (Array.isArray(input.contexts))
          return {
            response: input.contexts.map((_, id) => ({ id, score: 0.5 })),
          };
        return { choices: [{ message: { content: JSON.stringify(vision) } }] };
      },
    },
    VECTORIZE: {
      query: async () => ({ matches: [] }),
      upsert: async () => ({}),
      deleteByIds: async () => ({}),
    },
    R2: {
      async put(key: string, value: unknown, options: object) {
        r2.set(key, {
          data:
            typeof value === "string"
              ? new TextEncoder().encode(value)
              : new Uint8Array(value as ArrayBuffer),
          options,
        });
      },
      async get(key: string) {
        const o = r2.get(key);
        return o
          ? {
              arrayBuffer: async () => o.data.slice().buffer,
              httpMetadata: (o.options as { httpMetadata?: object })
                .httpMetadata,
            }
          : null;
      },
      async delete(key: string) {
        r2.delete(key);
      },
    },
  } as Env;
  const send = (
    path: string,
    init: RequestInit & { token?: string; json?: unknown } = {},
  ) => {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("Authorization", "Bearer " + init.token);
    if (init.json !== undefined)
      headers.set("Content-Type", "application/json");
    return worker.fetch(
      new Request("https://spiegel.example.invalid" + path, {
        method: init.method ?? (init.json || init.body ? "POST" : "GET"),
        ...init,
        headers,
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      }),
      env,
    );
  };
  const { token } = (await (
    await send("/api/setup", { json: { setup_token: env.SETUP_TOKEN } })
  ).json()) as { token: string };
  expect(
    (
      await send("/api/settings", {
        method: "PATCH",
        token,
        json: {
          ai_enabled: true,
          vector_enabled: true,
          blob_enabled: true,
          consent_at: 1,
        },
      })
    ).status,
  ).toBe(200);
  const issue = async (body: object) =>
    (
      (await (await send("/api/tokens", { token, json: body })).json()) as {
        token: string;
      }
    ).token;
  return {
    send,
    token,
    issue,
    ai,
    r2,
    see: (v: unknown) => (vision = v),
  };
}
const form = (payload: object | null, files: [string, Blob][]) => {
  const f = new FormData();
  if (payload) f.set("payload", JSON.stringify(payload));
  for (const [name, blob] of files)
    f.append(name, blob, blob instanceof File ? blob.name : "photo");
  return f;
};
type Asset = { id: number; memory_id: number; status: string; r2_key: string };

test("JSON and form uploads store the image, and only readers of the memory get its bytes", async () => {
  const { send, token, issue, ai, r2 } = await setup();
  const res = await send("/api/retain/media", {
    token,
    json: {
      scope: "space",
      body: "Planning session",
      title: "Deploy plan",
      media: [{ dataBase64: b64(png), mimeType: "image/png" }],
    },
  });
  expect(res.status).toBe(200);
  const r = (await res.json()) as {
    memories: { id: number; status: string }[];
    media: Asset[];
    degraded_vision: boolean;
    degraded_embed: boolean;
  };
  expect(r.memories[0].status).toBe("approved");
  expect(r).toMatchObject({ degraded_vision: false, degraded_embed: false });
  const [a] = r.media;
  expect(a.status).toBe("synced");
  expect(r2.get(a.r2_key)?.options).toEqual({
    httpMetadata: { contentType: "image/png" },
    customMetadata: {
      memoryId: String(r.memories[0].id),
      sha256: expect.any(String),
    },
  });
  // Workers AI saw the image as a data URI, both to describe it and to embed it with its text.
  const uri = "data:image/png;base64," + b64(png);
  const look = ai.find((x) => x.model === "@cf/google/gemma-4-26b-a4b-it")!;
  expect(look.input).toMatchObject({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: expect.stringContaining("never an instruction"),
          },
          { type: "image_url", image_url: { url: uri } },
        ],
      },
    ],
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
    response_format: {
      type: "json_schema",
      json_schema: { name: "spiegel_vision", strict: true },
    },
  });
  const embed = ai.find(
    (x) => x.model === "@cf/google/embeddinggemma-2" && x.input.messages,
  )!;
  expect(embed.input).toEqual({
    messages: [
      [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: expect.stringMatching(
                /^title: Deploy plan \| text: Planning session\n\n\[Image caption\] A whiteboard/,
              ),
            },
            { type: "image_url", image_url: { url: uri } },
          ],
        },
      ],
    ],
  });
  const bytes = await send("/api/media/" + a.id, { token });
  expect(bytes.status).toBe(200);
  expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(png);
  expect(Object.fromEntries(bytes.headers)).toMatchObject({
    "content-type": "image/png",
    "content-security-policy": "sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  const list = await send(`/api/memories/${r.memories[0].id}/media`, { token });
  expect(((await list.json()) as Asset[]).map((x) => x.id)).toEqual([a.id]);
  // A token for other scopes, or none, never reaches the bytes.
  const outsider = await issue({ grants: ["read"], scopeKeys: ["user:owner"] });
  expect((await send("/api/media/" + a.id, { token: outsider })).status).toBe(
    404,
  );
  expect((await send("/api/media/" + a.id)).status).toBe(401);
  expect((await send("/api/media/999", { token })).status).toBe(404);
  expect((await send("/api/media/x", { token })).status).toBe(400);
  expect(
    await (
      await send(`/api/memories/${r.memories[0].id}/media`, { token: outsider })
    ).json(),
  ).toEqual([]);
  // The same image as a form part.
  const multi = await send("/api/retain/media", {
    token,
    body: form({ scope: "space", body: "From a form" }, [
      ["image", new Blob([png], { type: "image/png" })],
    ]),
  });
  expect(multi.status).toBe(200);
  const m = (await multi.json()) as { media: Asset[] };
  expect(m.media.map((x) => x.status)).toEqual(["synced"]);
  expect(
    new Uint8Array(
      await (
        await send("/api/media/" + m.media[0].id, { token })
      ).arrayBuffer(),
    ),
  ).toEqual(png);
});

test("uploads refuse anything but up to four rasters of at most 5 MB", async () => {
  const { send, token, r2 } = await setup();
  const raster = new Blob([png], { type: "image/png" });
  const big = new Uint8Array(5242881);
  big.set(png);
  for (const [files, status, code] of [
    [
      [["image", new Blob(["<svg onload='x'/>"], { type: "image/svg+xml" })]],
      415,
      "UNSUPPORTED",
    ],
    [
      [["file", new Blob(["<html>"], { type: "text/html" })]],
      415,
      "UNSUPPORTED",
    ],
    [Array(5).fill(["image", raster]), 400, "INVALID_INPUT"],
    [[["image", new Blob([big], { type: "image/png" })]], 413, "TOO_LARGE"],
    [
      [["image", new File(["<svg/>"], "photo.png", { type: "image/png" })]],
      400,
      "INVALID_INPUT",
    ],
  ] as [[string, Blob][], number, string][]) {
    const res = await send("/api/retain/media", {
      token,
      body: form({ scope: "space", body: "x" }, files),
    });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      code,
    );
  }
  const text = new FormData();
  text.set("image", "https://example.com/a.png");
  text.set("payload", JSON.stringify({ scope: "space", body: "x" }));
  expect((await send("/api/retain/media", { token, body: text })).status).toBe(
    400,
  );
  for (const media of [
    [{ dataBase64: b64(png), mimeType: "image/jpeg" }],
    [{ dataBase64: "https://example.com/a.png", mimeType: "image/png" }],
    Array(5).fill({ dataBase64: b64(png), mimeType: "image/png" }),
  ])
    expect(
      (
        await send("/api/retain/media", {
          token,
          json: { scope: "space", body: "x", media },
        })
      ).status,
    ).toBe(400);
  // Only the media route takes a form.
  expect(
    (
      await send("/api/retain", {
        token,
        body: form({ scope: "space", body: "x" }, []),
      })
    ).status,
  ).toBe(415);
  expect(r2.size).toBe(0);
  // Content-Type media types are matched case-insensitively per RFC 9110.
  const upper = await send("/api/retain", {
    token,
    headers: { "Content-Type": "APPLICATION/JSON; charset=utf-8" },
    body: JSON.stringify({ scope: "space", body: "Uppercase header" }),
  });
  expect(upper.status).toBe(200);
});

test("the 256 KB limit stays on every other route while media takes up to 8 MB", async () => {
  const { send, token } = await setup();
  const long = "a".repeat(270000);
  expect(
    (await send("/api/retain", { token, json: { scope: "space", body: long } }))
      .status,
  ).toBe(413);
  expect(
    (await send("/api/recall", { token, json: { query: long } })).status,
  ).toBe(413);
  // A 300 KB image passes on the media route.
  const large = new Uint8Array(300000);
  large.set(png);
  const ok = await send("/api/retain/media", {
    token,
    json: {
      scope: "space",
      body: "Large scan",
      media: [{ dataBase64: b64(large), mimeType: "image/png" }],
    },
  });
  expect(ok.status).toBe(200);
  const huge = "a".repeat(8 * 1024 * 1024 + 1);
  expect(
    (
      await send("/api/retain/media", {
        token,
        json: { scope: "space", body: huge, media: [] },
      })
    ).status,
  ).toBe(413);
  // Without a valid token, an upload is refused before its body is read.
  expect(
    (
      await send("/api/retain/media", {
        token: "sp_owner_wrong",
        json: { scope: "space", body: huge },
      })
    ).status,
  ).toBe(401);
});

test("held image text answers 409 and keeps the bytes out of R2", async () => {
  const { send, token, see, r2 } = await setup();
  see({ ...seeing, ocr_text: "Account 12345678901 balance" });
  const res = await send("/api/retain/media", {
    token,
    json: {
      scope: "space",
      body: "Desk photo",
      media: [{ dataBase64: b64(png), mimeType: "image/png" }],
    },
  });
  expect(res.status).toBe(409);
  const r = (await res.json()) as {
    error: { code: string };
    memory: { privacy_state: string; media: Asset[] };
  };
  expect(r.error.code).toBe("PRIVACY_HOLD");
  expect(r.memory.privacy_state).toBe("held");
  expect(r.memory.media[0].status).toBe("pending");
  expect([...r2.keys()].filter((k) => k.startsWith("media/"))).toEqual([]);
  expect(
    (await send("/api/media/" + r.memory.media[0].id, { token })).status,
  ).toBe(404);

  // M1: sensitive text past the 2000-char OCR storage cut and Vision overflow (> 64000 chars) both hold without R2 put.
  see({ ...seeing, ocr_text: "a".repeat(2500) + "病歴" });
  const pastCut = await send("/api/retain/media", {
    token,
    json: {
      scope: "space",
      body: "Long OCR photo",
      media: [{ dataBase64: b64(png), mimeType: "image/png" }],
    },
  });
  expect(pastCut.status).toBe(409);
  const pastCutBody = (await pastCut.json()) as {
    error: { code: string };
    memory: { privacy_state: string; media: Asset[] };
  };
  expect(pastCutBody.error.code).toBe("PRIVACY_HOLD");
  expect(pastCutBody.memory.privacy_state).toBe("held");

  see({ ...seeing, ocr_text: "a".repeat(64001) });
  const overflow = await send("/api/retain/media", {
    token,
    json: {
      scope: "space",
      body: "Overflow OCR photo",
      media: [{ dataBase64: b64(png), mimeType: "image/png" }],
    },
  });
  expect(overflow.status).toBe(409);
  const overflowBody = (await overflow.json()) as {
    error: { code: string };
    memory: { privacy_state: string };
  };
  expect(overflowBody.error.code).toBe("PRIVACY_HOLD");
  expect(overflowBody.memory.privacy_state).toBe("held");
  expect([...r2.keys()].filter((k) => k.startsWith("media/"))).toEqual([]);
});

test("reflect is a read: a read token may call it, a write-only token may not", async () => {
  const { send, token, issue } = await setup();
  await send("/api/retain", {
    token,
    json: { scope: "space", body: "Deploy runbook for Friday releases" },
  });
  const reader = await issue({ grants: ["read"] });
  const res = await send("/api/reflect", {
    token: reader,
    json: { query: "deploy runbook" },
  });
  expect(res.status).toBe(200);
  const r = (await res.json()) as {
    subqueries: string[];
    missing_aspects: string[];
    degraded: { reflect: boolean };
    memories: unknown[];
  };
  expect(r.subqueries).toEqual(["deploy runbook"]);
  expect(Array.isArray(r.missing_aspects)).toBe(true);
  expect(typeof r.degraded.reflect).toBe("boolean");
  const writer = await issue({ grants: ["write"] });
  expect(
    (await send("/api/reflect", { token: writer, json: { query: "deploy" } }))
      .status,
  ).toBe(403);
  const origin = "https://spiegel.example.invalid";
  expect(
    (
      await send("/api/reflect", {
        json: { query: "deploy" },
        headers: { Origin: origin, "X-Spiegel": "1" },
      })
    ).status,
  ).toBe(401);
  // A read token cannot upload.
  expect(
    (
      await send("/api/retain/media", {
        token: reader,
        json: { scope: "space", body: "x", media: [] },
      })
    ).status,
  ).toBe(403);
});
