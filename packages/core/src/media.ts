import type {
  SpiegelDeps,
  Principal,
  Settings,
  MediaApi,
  MediaMimeType,
  MediaAssetView,
  MediaAttachmentInput,
  PrivacyTerms,
  RedactResult,
  RetainResult,
  VisionAnalysisResult,
} from "./types";
import { sql, raw, stmt, read, write, check } from "./driver";
import { now, store } from "./store";
import {
  visible,
  columns,
  safeTerms,
  scrub,
  unconfirmedBy,
  type Row,
} from "./policy";
import { detectInstructionInjection } from "./poisoning";
import { settings, reserve, timed } from "./settings";
import { normTag } from "./text";
const MAX_BYTES = 5242880;
const MIMES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];
/** The raster format named by the leading bytes. SVG, HTML and every other format return null. */
export function detectImageMime(b: Uint8Array): MediaMimeType | null {
  const at = (o: number, s: number[]) => s.every((x, i) => b[o + i] === x);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    at(0, [0x47, 0x49, 0x46, 0x38]) &&
    [0x37, 0x39].includes(b[4]) &&
    b[5] === 0x61
  )
    return "image/gif";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50]))
    return "image/webp";
  return null;
}
const THUMB_BYTES = 32768;
const native = Uint8Array as unknown as {
  fromBase64?: (s: string) => Uint8Array;
};
// Native codecs: a JavaScript loop over a 5 MB image would take most of a Free plan request.
const unbase64 = (s: string) =>
  native.fromBase64
    ? native.fromBase64(s)
    : globalThis.Buffer
      ? new Uint8Array(Buffer.from(s, "base64"))
      : Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const base64 = (b: Uint8Array) =>
  (b as { toBase64?: () => string }).toBase64?.() ??
  (globalThis.Buffer
    ? Buffer.from(b.buffer, b.byteOffset, b.length).toString("base64")
    : btoa(Array.from(b, (c) => String.fromCharCode(c)).join("")));
/** Inline base64 only: a URL is never fetched. A data URI must name a raster type, and `mime` when given. */
function inline(data: unknown, max: number, mime?: string) {
  check(typeof data === "string");
  const head = /^data:([a-z/]+);base64,/.exec(data);
  check(
    !data.startsWith("data:") ||
      (head && MIMES.includes(head[1]) && (!mime || head[1] === mime)),
  );
  const body = head ? data.slice(head[0].length) : data;
  check(
    body.length <= Math.ceil(max / 3) * 4 &&
      body.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(body),
  );
  return body;
}
type RawImage = { bytes: Uint8Array; data?: string; mime: MediaMimeType };
function thumbnail(m: MediaAttachmentInput): RawImage | null {
  const rawB64 =
    m.thumbnailBytes === undefined && m.thumbnailBase64 !== undefined
      ? inline(m.thumbnailBase64, THUMB_BYTES)
      : undefined;
  const bytes =
    m.thumbnailBytes ?? (rawB64 === undefined ? null : unbase64(rawB64));
  if (!bytes) return null;
  const mime = bytes instanceof Uint8Array ? detectImageMime(bytes) : null;
  check(mime && bytes.length <= THUMB_BYTES);
  return { bytes, data: rawB64, mime };
}
type Image = Awaited<ReturnType<typeof decode>>;
async function decode(m: MediaAttachmentInput) {
  check(m && typeof m === "object" && MIMES.includes(m.mimeType));
  check(m.bytes === undefined || m.bytes instanceof Uint8Array);
  const rawB64 =
    m.bytes === undefined
      ? inline(m.dataBase64, MAX_BYTES, m.mimeType)
      : undefined;
  const bytes = m.bytes ?? unbase64(rawB64!);
  check(
    bytes.length > 0 &&
      bytes.length <= MAX_BYTES &&
      detectImageMime(bytes) === m.mimeType,
  );
  const size = (n?: number) => {
    check(n === undefined || (Number.isSafeInteger(n) && n > 0 && n <= 1e5));
    return n ?? null;
  };
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return {
    bytes,
    data: rawB64,
    thumb: thumbnail(m),
    mime: m.mimeType,
    sha256: Array.from(new Uint8Array(digest), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join(""),
    size: [size(m.width), size(m.height), size(m.pageNumber)],
  };
}
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const uri = (x: RawImage) =>
  "data:" + x.mime + ";base64," + (x.data ??= base64(x.bytes));
const MAX_VISION_INSPECT = 64000;
const MAX_VISION_ITEMS = 256;
const SCRUB_LIMIT = 20000;
const SCRUB_WINDOW = 18000;
const SCRUB_STEP = 16000;
const clip = (s: string, n: number) =>
  s
    .trim()
    .slice(0, n)
    .replace(/[\uD800-\uDBFF]$/, "");
type RawVision =
  | { kind: "ok"; raw: VisionAnalysisResult }
  | { kind: "overflow" }
  | { kind: "unavailable" };
function scrubFull(
  policy: SpiegelDeps["privacy"],
  terms: PrivacyTerms | null,
  text: string,
): {
  held: boolean;
  state: "clean" | "redacted" | "held";
  first: RedactResult;
} {
  if (text.length > MAX_VISION_INSPECT)
    return {
      held: true,
      state: "held",
      first: { text: "", state: "held", findings: [] },
    };
  const first = scrub(policy, terms, text);
  if (first.state === "held" || text.length <= SCRUB_LIMIT)
    return { held: first.state === "held", state: first.state, first };
  let state: "clean" | "redacted" | "held" = first.state;
  for (let off = SCRUB_STEP; off < text.length; off += SCRUB_STEP) {
    const r = scrub(policy, terms, text.slice(off, off + SCRUB_WINDOW));
    if (r.state === "held") return { held: true, state: "held", first };
    if (r.state === "redacted") state = "redacted";
  }
  return { held: false, state, first };
}
async function look(
  d: SpiegelDeps,
  s: Settings,
  x: RawImage,
): Promise<RawVision> {
  if (!d.vision || !(await reserve(d.db, s, now(d), false, 1500)))
    return { kind: "unavailable" };
  try {
    const r = await timed(
      d.vision.analyzeImage({ dataUri: uri(x), mimeType: x.mime }),
      25000,
    );
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const arr = (v: unknown) =>
      Array.isArray(v)
        ? v.filter((w): w is string => typeof w === "string")
        : [];
    const caption = str(r?.caption);
    const ocr_text = str(r?.ocr_text);
    const entities = arr(r?.entities);
    const dates = arr(r?.dates);
    const tags = arr(r?.tags);
    if (
      entities.length > MAX_VISION_ITEMS ||
      dates.length > MAX_VISION_ITEMS ||
      tags.length > MAX_VISION_ITEMS ||
      [caption, ocr_text, ...entities, ...dates, ...tags].some(
        (v) => v.length > MAX_VISION_INSPECT,
      )
    )
      return { kind: "overflow" };
    return {
      kind: "ok",
      raw: { caption, ocr_text, entities, dates, tags },
    };
  } catch (err) {
    if (err instanceof Error && err.message === "VISION_OVERFLOW")
      return { kind: "overflow" };
    return { kind: "unavailable" };
  }
}
function inspectVision(
  d: SpiegelDeps,
  terms: PrivacyTerms | null,
  v: RawVision,
) {
  if (v.kind === "unavailable")
    return {
      available: false,
      held: false,
      injected: false,
      caption: "",
      ocr: "",
      body: [] as string[],
      tags: [] as string[],
    };
  if (v.kind === "overflow")
    return {
      available: true,
      held: true,
      injected: false,
      caption: "",
      ocr: "",
      body: [] as string[],
      tags: [] as string[],
    };
  const a = v.raw;
  const allRaw = [a.caption, a.ocr_text, ...a.entities, ...a.dates, ...a.tags];
  const injected = allRaw.some(detectInstructionInjection);
  let held = false;
  const tags: string[] = [];
  for (const w of a.dates) if (scrubFull(d.privacy, terms, w).held) held = true;
  for (const [key, list] of [
    ["entity", a.entities],
    ["image", a.tags],
  ] as const) {
    let kept = 0;
    for (const rawWord of list) {
      const checkWord = scrubFull(d.privacy, terms, rawWord);
      if (checkWord.held) held = true;
      const word = clip(rawWord, 64);
      if (!word) continue;
      if (kept >= 16) continue;
      kept++;
      if (
        checkWord.state === "clean" &&
        !detectInstructionInjection(rawWord) &&
        normTag(word)
      )
        tags.push(key + ":" + word);
    }
  }
  // Inspect full un-truncated caption and OCR before clipping to storage caps.
  const keepText = (rawText: string, maxLen: number): [string, string] => {
    const full = scrubFull(d.privacy, terms, rawText);
    if (full.held) {
      held = true;
      return ["", ""];
    }
    const trimmed = rawText.trim();
    if (trimmed.length <= maxLen) {
      // The asset keeps the scrubbed text. The body takes the original, which retain() scrubs and marks again.
      return [full.first.text.trim(), trimmed];
    }
    // Past the storage cap, slice scrubbed text when redacted so a partial token cannot leak across the cut.
    const clipped =
      full.state === "redacted"
        ? clip(full.first.text, maxLen)
        : clip(trimmed, maxLen);
    const recheck = scrub(d.privacy, terms, clipped);
    if (recheck.state === "held") {
      held = true;
      return ["", ""];
    }
    return [recheck.text.trim(), clipped];
  };
  const [caption, ocr] = [keepText(a.caption, 500), keepText(a.ocr_text, 2000)];
  return {
    available: true,
    held,
    injected,
    caption: caption[0],
    ocr: ocr[0],
    body: [caption[1], ocr[1]],
    tags,
  };
}
/** Delete-before-write: the copy is removed later unless the commit that follows releases it. */
const stage = (target: string, ref: string, part: string, time: number) =>
  stmt(
    "media.stage",
    sql`INSERT INTO sp_external_deletes(target,ref,part,run_after) VALUES(${target},${ref},${part},${time + 300000}) ON CONFLICT(target,ref) DO UPDATE SET run_after=excluded.run_after,state='pending',attempts=0`,
  );
const cancel = (target: string, ref: string) =>
  stmt(
    "media.cancel",
    sql`UPDATE sp_external_deletes SET run_after=0 WHERE target=${target} AND ref=${ref}`,
  );
const consented = (s: Settings, flag?: "blob" | "vector") =>
  sql`EXISTS(SELECT 1 FROM sp_settings WHERE id=1 AND enabled=1 AND consent_generation=${s.consent_generation} AND consent_at IS NOT NULL AND ${flag === "blob" ? sql`blob_enabled=1` : flag ? sql`vector_enabled=1` : sql`1`})`;
type Pin = {
  id: number;
  version: number;
  scope_generation: number;
  scope_key: string;
};
const pinned = (pin: Pin, alias = "m") =>
  sql`${raw(alias)}.id=${pin.id} AND ${raw(alias)}.version=${pin.version} AND ${raw(alias)}.scope_generation=${pin.scope_generation} AND ${raw(alias)}.scope_key=${pin.scope_key} AND ${raw(alias)}.status='approved' AND ${raw(alias)}.privacy_state IN ('clean','redacted') AND NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref IN (${raw(alias)}.owner_ref,${unconfirmedBy(alias)}) AND u.state='suspended')`;
async function live(
  d: SpiegelDeps,
  s: Settings,
  pin: Pin,
  flag: "blob" | "vector",
  assetId?: number,
) {
  const [ok] = await read<{ n: number }>(
    d.db,
    stmt(
      assetId ? "media.recheck_blob" : "media.recheck_vector",
      sql`SELECT 1 n FROM sp_memories m WHERE ${pinned(pin, "m")} AND ${consented(s, flag)}${
        assetId
          ? sql` AND EXISTS(SELECT 1 FROM sp_media_assets a WHERE a.id=${assetId} AND a.memory_id=m.id AND a.status='pending' AND a.scope_key=m.scope_key)`
          : sql` AND m.vector_id IS NULL`
      } LIMIT 1`,
    ),
  );
  return !!ok;
}
async function upload(
  d: SpiegelDeps,
  s: Settings,
  pin: Pin,
  a: MediaAssetView,
  x: Image,
): Promise<{ status: "pending" | "synced"; stale: boolean }> {
  if (!(await live(d, s, pin, "blob", a.id)))
    return { status: "pending", stale: true };
  await write(d.db, stage("blob", a.r2_key, a.scope, now(d)));
  try {
    await timed(
      d.blobs!.putBytes!(a.r2_key, x.bytes, x.mime, {
        memoryId: String(a.memory_id),
        sha256: a.sha256,
      }),
      8000,
    );
    const [done] = await d.db.batch([
      stmt(
        "media.commit",
        sql`UPDATE sp_media_assets AS a SET status='synced' WHERE a.id=${a.id} AND a.memory_id=${pin.id} AND a.status='pending' AND a.scope_key=${pin.scope_key} AND EXISTS(SELECT 1 FROM sp_memories m WHERE ${pinned(pin, "m")}) AND ${consented(s, "blob")}`,
      ),
      stmt(
        "media.release",
        sql`DELETE FROM sp_external_deletes WHERE target='blob' AND ref=${a.r2_key} AND EXISTS(SELECT 1 FROM sp_media_assets WHERE id=${a.id} AND status='synced')`,
      ),
    ]);
    check(done.changes, "STALE_COPY");
    return { status: "synced", stale: false };
  } catch (err) {
    await write(d.db, cancel("blob", a.r2_key));
    return {
      status: "pending",
      stale: err instanceof Error && err.message === "STALE_COPY",
    };
  }
}
/** The image and the outbound text share the vector ID the queue would give the text, so the queue keeps it. */
async function embed(
  d: SpiegelDeps,
  s: Settings,
  pin: Pin,
  m: Row,
  x: Image,
): Promise<"ok" | "stale" | "failed"> {
  const id = `sp-m${pin.id}-v${pin.version}-g${pin.scope_generation}`,
    part = d.scope.partitionOf(pin.scope_key);
  let staged = false;
  try {
    if (!(await live(d, s, pin, "vector"))) return "stale";
    const target = await d.privacy.outbound(m, s);
    check(target && !m.owner_suspended && m.vector_id !== id);
    check(await reserve(d.db, s, now(d), false, target.body.length + 1000));
    const [values] = await timed(
      d.embedder!.embedMultimodal!([
        {
          title: target.title,
          text: target.body,
          imageDataUri: uri(x),
          mimeType: x.mime,
        },
      ]),
      15000,
    );
    check(values?.length === d.embedder!.dims);
    if (!(await live(d, s, pin, "vector"))) return "stale";
    await write(d.db, stage("vector", id, part, now(d)));
    staged = true;
    await timed(d.vectors!.upsert([{ id, values, partition: part }]), 6000);
    const [done] = await d.db.batch([
      stmt(
        "media.vector",
        sql`UPDATE sp_memories SET vector_id=${id},sync_state='synced' WHERE id=${pin.id} AND version=${pin.version} AND scope_generation=${pin.scope_generation} AND scope_key=${pin.scope_key} AND status='approved' AND privacy_state IN ('clean','redacted') AND NOT EXISTS(SELECT 1 FROM sp_principals WHERE ref IN (sp_memories.owner_ref,iif(sp_memories.authority='observed',sp_memories.proposed_by,NULL)) AND state='suspended') AND ${consented(s, "vector")}`,
      ),
      release(id, pin.id),
    ]);
    check(done.changes, "STALE_COPY");
    return "ok";
  } catch (err) {
    if (staged) await d.db.batch([release(id, pin.id), cancel("vector", id)]);
    return err instanceof Error && err.message === "STALE_COPY"
      ? "stale"
      : "failed";
  }
}
const release = (id: string, memory: number) =>
  stmt(
    "media.unstage",
    sql`DELETE FROM sp_external_deletes WHERE target='vector' AND ref=${id} AND EXISTS(SELECT 1 FROM sp_memories WHERE id=${memory} AND vector_id=${id})`,
  );
type AssetRow = Omit<MediaAssetView, "scope"> & { scope_key: string };
const view = ({ scope_key, ...a }: AssetRow): MediaAssetView => ({
  ...a,
  scope: scope_key,
});
export function media(d: SpiegelDeps): MediaApi {
  async function list(p: Principal, memoryId: number) {
    check(Number.isSafeInteger(memoryId));
    const s = store(d);
    if (!(await s.row(p, memoryId)) && !(await s.row(p, memoryId, "manage")))
      return [];
    return (
      await read<AssetRow>(
        d.db,
        stmt(
          "media.list",
          sql`SELECT a.* FROM sp_media_assets a WHERE a.memory_id=${memoryId} AND a.status<>'deleted' ORDER BY a.id LIMIT 100`,
        ),
      )
    ).map(view);
  }
  async function getAsset(p: Principal, assetId: number) {
    check(Number.isSafeInteger(assetId) && assetId > 0);
    const [a] = await read<AssetRow>(
      d.db,
      stmt(
        "media.asset",
        sql`SELECT a.* FROM sp_media_assets a CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE a.id=${assetId} AND a.status='synced' AND a.mime_type IN ('image/png','image/jpeg','image/webp','image/gif') AND m.scope_key=a.scope_key AND ${visible(d, p)} LIMIT 1`,
        "visible",
      ),
    );
    return a ? view(a) : null;
  }
  return {
    list,
    getAsset,
    async getBytes(p, assetId) {
      check(Number.isSafeInteger(assetId) && assetId > 0);
      const s = await settings(d);
      if (!s.enabled || !s.consent_at) return null;
      const a = await getAsset(p, assetId),
        o = a && (await d.blobs?.getBytes?.(a.r2_key));
      if (
        a &&
        o &&
        o.data.length === a.byte_size &&
        detectImageMime(o.data) === a.mime_type
      ) {
        const [ok] = await read<{ n: number }>(
          d.db,
          stmt(
            "media.verify_r2",
            sql`SELECT 1 n FROM sp_media_assets a CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE a.id=${assetId} AND a.status='synced' AND a.mime_type=${a.mime_type} AND a.byte_size=${a.byte_size} AND m.scope_key=a.scope_key AND ${visible(d, p)} AND ${consented(s)} LIMIT 1`,
            "visible",
          ),
        );
        return ok ? { data: o.data, mimeType: a.mime_type } : null;
      }
      // Without the R2 copy the stored thumbnail stands in, behind the same visibility rule.
      const [t] = await read<{
        mime_type: MediaMimeType;
        data: ArrayLike<number>;
      }>(
        d.db,
        stmt(
          "media.thumb",
          sql`SELECT t.mime_type,t.data FROM sp_media_thumbs t CROSS JOIN sp_media_assets a ON a.id=t.asset_id CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE t.asset_id=${assetId} AND a.status<>'deleted' AND m.scope_key=a.scope_key AND ${visible(d, p)} AND ${consented(s)} LIMIT 1`,
          "visible",
        ),
      );
      const data = t && new Uint8Array(t.data);
      if (!data || detectImageMime(data) !== t.mime_type) return null;
      const [ok] = await read<{ n: number }>(
        d.db,
        stmt(
          "media.verify_thumb",
          sql`SELECT 1 n FROM sp_media_thumbs t CROSS JOIN sp_media_assets a ON a.id=t.asset_id CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE t.asset_id=${assetId} AND a.status<>'deleted' AND m.scope_key=a.scope_key AND ${visible(d, p)} AND ${consented(s)} LIMIT 1`,
          "visible",
        ),
      );
      return ok ? { data, mimeType: t.mime_type } : null;
    },
    async retainWithMedia(p, input) {
      check(
        input &&
          typeof input.scope === "string" &&
          typeof input.body === "string" &&
          input.body.length <= 20000 &&
          (input.tags === undefined || Array.isArray(input.tags)) &&
          Array.isArray(input.media) &&
          input.media.length >= 1 &&
          input.media.length <= 4,
      );
      const decision = await d.scope.writable(p, input.scope, input);
      check(decision.allowed, "FORBIDDEN");
      const scopeKey = decision.forceScope ?? input.scope;
      check(
        typeof scopeKey === "string" &&
          scopeKey.length > 0 &&
          scopeKey.length <= 64 &&
          !scopeKey.startsWith("!"),
        "FORBIDDEN",
      );
      const [suspended] = await read<{ n: number }>(
        d.db,
        stmt(
          "media.principal",
          sql`SELECT 1 n FROM sp_principals WHERE ref=${p.ref} AND state='suspended' LIMIT 1`,
        ),
      );
      check(!suspended, "FORBIDDEN");
      // Every image is checked before anything is written or sent.
      const images = await Promise.all(input.media.map(decode));
      const s = await settings(d),
        terms = await safeTerms(d.privacy);
      const seen: RawVision[] = [];
      for (const x of images) seen.push(await look(d, s, x));
      // Inspect full un-truncated body before slicing it to make room for Vision text.
      const bodyCheck = scrubFull(d.privacy, terms, input.body);
      let held = bodyCheck.held,
        injected = detectInstructionInjection(input.body);
      const tags: string[] = [];
      const inspected = seen.map((v) => inspectVision(d, terms, v));
      for (const item of inspected) {
        if (item.held) held = true;
        if (item.injected) injected = true;
        tags.push(...item.tags);
      }
      // Inspect client-supplied thumbnails when Vision is active so untrusted thumbnails cannot bypass PII/injection checks.
      if (d.vision && s.enabled && s.ai_enabled && s.consent_at) {
        for (const [i, x] of images.entries()) {
          if (!x.thumb) continue;
          const tv = sameBytes(x.thumb.bytes, x.bytes)
            ? inspected[i]
            : inspectVision(d, terms, await look(d, s, x.thumb));
          if (!tv.available) {
            x.thumb = null;
            continue;
          }
          if (tv.injected) injected = true;
          if (tv.held) held = true;
          if (tv.injected || tv.held) x.thumb = null;
        }
      }
      const sections = inspected.flatMap(({ body: [caption, ocr] }) => [
        ...(caption ? ["[Image caption] " + caption] : []),
        ...(ocr ? ["[Image OCR] " + ocr] : []),
      ]);
      // Reserve space inside the 20,000-char body cap so Vision caption/OCR sections are never truncated out of sp_memories.body.
      const extra = sections
        .join("\n\n")
        .slice(0, 20000)
        .replace(/[\uD800-\uDBFF]$/, "");
      const maxLead = extra ? Math.max(0, 20000 - extra.length - 2) : 20000;
      const bodySource =
        bodyCheck.state === "redacted" && input.body.length > maxLead
          ? bodyCheck.first.text
          : input.body;
      const lead = input.body.trim()
        ? bodySource.slice(0, maxLead).replace(/[\uD800-\uDBFF]$/, "")
        : "";
      const body =
        [lead, extra].filter((x) => x.trim()).join("\n\n") ||
        "[Image attachment]";
      const given = input.tags ?? [];
      const { media: _media, ...rest } = input;
      const part = encodeURIComponent(d.scope.partitionOf(scopeKey));
      const time = now(d);
      const rows = images.map((x, i) => [
        x.mime,
        x.sha256,
        x.bytes.length,
        `media/${part}/${x.sha256}-`,
        `-${i}`,
        ...x.size,
        inspected[i].caption,
        inspected[i].ocr,
      ]);
      const r = await store(d).retain(
        p,
        {
          ...rest,
          body,
          tags: [
            ...given,
            ...[...new Set(tags)].slice(0, Math.max(0, 64 - given.length)),
          ],
          chunk: "none",
          ...(injected || (held && !input.confirmPrivacy)
            ? { status: "proposed" as const }
            : {}),
        },
        {
          forceHeld: held,
          extraStatements: (fresh) => [
            stmt(
              "media.insert",
              sql`INSERT INTO sp_media_assets(memory_id,scope_key,mime_type,sha256,byte_size,r2_key,width,height,page_number,caption,ocr_text,created_at) SELECT m.id,m.scope_key,j.value->>0,j.value->>1,j.value->>2,(j.value->>3)||m.id||(j.value->>4),j.value->>5,j.value->>6,j.value->>7,j.value->>8,j.value->>9,${time} FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(rows)}) j WHERE ${fresh} ORDER BY j.key`,
              "write",
            ),
          ],
        },
      );
      const first = r.memories[0];
      const result = {
        ...r,
        degraded_vision: seen.some((a) => a.kind === "unavailable"),
        degraded_embed: false,
        privacy_state: held ? ("held" as const) : r.privacy_state,
        injection_review: r.injection_review || injected,
      };
      const [m] = await read<Row>(
        d.db,
        stmt(
          "media.memory",
          sql`SELECT ${columns} FROM sp_memories m WHERE m.id=${first.id} LIMIT 1`,
        ),
      );
      check(m, "CONFLICT");
      // A replayed write reports the stored memory with the images it kept.
      if (!r.created)
        return {
          ...result,
          privacy_state: m.privacy_state as RetainResult["privacy_state"],
          media: await list(p, m.id),
        };
      result.memories = [{ ...first, status: m.status }];
      const assets = (
        await read<AssetRow>(
          d.db,
          stmt(
            "media.created",
            sql`SELECT a.* FROM sp_media_assets a WHERE a.memory_id=${m.id} AND a.status<>'deleted' ORDER BY a.id LIMIT 100`,
          ),
        )
      ).map(view);
      const pin: Pin = {
        id: first.id,
        version: first.version,
        scope_generation: 0,
        scope_key: first.scope,
      };
      const open =
        m.version === pin.version &&
        m.scope_generation === pin.scope_generation &&
        m.scope_key === pin.scope_key &&
        m.status === "approved" &&
        m.privacy_state !== "held" &&
        s.enabled &&
        !!s.consent_at;
      let stale = false;
      if (open && s.blob_enabled && d.blobs?.putBytes)
        for (const [i, a] of assets.entries()) {
          const up = await upload(d, s, pin, a, images[i]);
          a.status = up.status;
          if (up.stale) {
            stale = true;
            break;
          }
        }
      if (open && !stale)
        await d.db.batch(
          assets.flatMap((a, i) => {
            const t = images[i].thumb;
            return t
              ? [
                  stmt(
                    "media.thumbnail",
                    sql`INSERT OR IGNORE INTO sp_media_thumbs(asset_id,mime_type,data) SELECT a.id,${t.mime},${t.bytes} FROM sp_media_assets a CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE a.id=${a.id} AND a.memory_id=${pin.id} AND a.status<>'deleted' AND a.scope_key=${pin.scope_key} AND ${pinned(pin, "m")} AND ${consented(s)}`,
                    "write",
                  ),
                ]
              : [];
          }),
        );
      if (
        open &&
        !stale &&
        s.ai_enabled &&
        s.vector_enabled &&
        d.embedder &&
        d.vectors
      ) {
        if (!d.embedder.embedMultimodal) result.degraded_embed = true;
        else {
          const emb = await embed(d, s, pin, m, images[0]);
          if (emb === "failed") result.degraded_embed = true;
        }
      }
      return { ...result, media: assets };
    },
  };
}
