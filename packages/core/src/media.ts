import type {
  SpiegelDeps,
  Principal,
  Settings,
  MediaApi,
  MediaMimeType,
  MediaAssetView,
  MediaAttachmentInput,
  RetainResult,
  VisionAnalysisResult,
} from "./types";
import { sql, stmt, read, write, check } from "./driver";
import { now, store } from "./store";
import { visible, columns, safeTerms, scrub, type Row } from "./policy";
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
async function look(d: SpiegelDeps, s: Settings, x: RawImage) {
  try {
    if (!d.vision || !(await reserve(d.db, s, now(d), false, 1500)))
      return null;
    const r = await timed(
      d.vision.analyzeImage({ dataUri: uri(x), mimeType: x.mime }),
      25000,
    );
    const text = (v: unknown, n: number) =>
      typeof v === "string" ? v.trim().slice(0, n) : "";
    const words = (v: unknown) =>
      (Array.isArray(v) ? v : [])
        .map((w) => text(w, 64))
        .filter(Boolean)
        .slice(0, 16);
    return {
      caption: text(r.caption, 500),
      ocr_text: text(r.ocr_text, 2000),
      entities: words(r.entities),
      dates: [],
      tags: words(r.tags),
    } satisfies VisionAnalysisResult;
  } catch {
    return null;
  }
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
  sql`EXISTS(SELECT 1 FROM sp_settings WHERE enabled=1 AND consent_generation=${s.consent_generation} AND consent_at IS NOT NULL AND ${flag === "blob" ? sql`blob_enabled=1` : flag ? sql`vector_enabled=1` : sql`1`})`;
async function upload(
  d: SpiegelDeps,
  s: Settings,
  a: MediaAssetView,
  x: Image,
) {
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
        sql`UPDATE sp_media_assets AS a SET status='synced' WHERE a.id=${a.id} AND a.status='pending' AND a.scope_key=${a.scope} AND EXISTS(SELECT 1 FROM sp_memories m WHERE m.id=a.memory_id AND m.status='approved' AND m.privacy_state IN ('clean','redacted') AND m.scope_key=${a.scope} AND NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref=m.owner_ref AND u.state='suspended')) AND ${consented(s, "blob")}`,
      ),
      stmt(
        "media.release",
        sql`DELETE FROM sp_external_deletes WHERE target='blob' AND ref=${a.r2_key} AND EXISTS(SELECT 1 FROM sp_media_assets WHERE id=${a.id} AND status='synced')`,
      ),
    ]);
    check(done.changes, "STALE_COPY");
    return "synced" as const;
  } catch {
    await write(d.db, cancel("blob", a.r2_key));
    return "pending" as const;
  }
}
/** The image and the outbound text share the vector ID the queue would give the text, so the queue keeps it. */
async function embed(d: SpiegelDeps, s: Settings, m: Row, x: Image) {
  const id = `sp-m${m.id}-v${m.version}-g${m.scope_generation}`,
    part = d.scope.partitionOf(m.scope_key);
  let staged = false;
  try {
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
    await write(d.db, stage("vector", id, part, now(d)));
    staged = true;
    await timed(d.vectors!.upsert([{ id, values, partition: part }]), 6000);
    const [done] = await d.db.batch([
      stmt(
        "media.vector",
        sql`UPDATE sp_memories SET vector_id=${id},sync_state='synced' WHERE id=${m.id} AND version=${m.version} AND scope_generation=${m.scope_generation} AND status='approved' AND privacy_state IN ('clean','redacted') AND NOT EXISTS(SELECT 1 FROM sp_principals WHERE ref=sp_memories.owner_ref AND state='suspended') AND ${consented(s, "vector")}`,
      ),
      release(id, m.id),
    ]);
    check(done.changes, "STALE_COPY");
    return true;
  } catch {
    if (staged) await d.db.batch([release(id, m.id), cancel("vector", id)]);
    return false;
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
      const s = await settings(d);
      if (!s.enabled || !s.consent_at) return null;
      const a = await getAsset(p, assetId),
        o = a && (await d.blobs?.getBytes?.(a.r2_key));
      if (
        a &&
        o &&
        o.data.length === a.byte_size &&
        detectImageMime(o.data) === a.mime_type
      )
        return { data: o.data, mimeType: a.mime_type };
      // Without the R2 copy the stored thumbnail stands in, behind the same visibility rule.
      const [t] = await read<{
        mime_type: MediaMimeType;
        data: ArrayLike<number>;
      }>(
        d.db,
        stmt(
          "media.thumb",
          sql`SELECT t.mime_type,t.data FROM sp_media_thumbs t CROSS JOIN sp_media_assets a ON a.id=t.asset_id CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE t.asset_id=${assetId} AND a.status<>'deleted' AND m.scope_key=a.scope_key AND ${visible(d, p)} LIMIT 1`,
          "visible",
        ),
      );
      const data = t && new Uint8Array(t.data);
      return data && detectImageMime(data) === t.mime_type
        ? { data, mimeType: t.mime_type }
        : null;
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
      check(
        (await d.scope.writable(p, input.scope, input)).allowed,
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
      const seen: (VisionAnalysisResult | null)[] = [];
      for (const x of images) seen.push(await look(d, s, x));
      let held = false,
        injected = false;
      const tags: string[] = [];
      const notes = seen.map((a) => {
        if (!a) return { caption: "", ocr: "", body: [] as string[] };
        const words = [...a.entities, ...a.tags];
        injected ||= [a.caption, a.ocr_text, ...words].some(
          detectInstructionInjection,
        );
        const safe = (text: string) => {
          const r = scrub(d.privacy, terms, text);
          held ||= r.state === "held";
          return r;
        };
        for (const [key, list] of [
          ["entity", a.entities],
          ["image", a.tags],
        ] as const)
          for (const w of list)
            if (
              safe(w).state === "clean" &&
              !detectInstructionInjection(w) &&
              normTag(w)
            )
              tags.push(key + ":" + w);
        // The asset keeps the scrubbed text. The body takes the original, which retain() scrubs and marks again.
        const [caption, ocr] = [a.caption, a.ocr_text].map((text) => {
          const r = safe(text);
          return r.state === "held" ? ["", ""] : [r.text, text];
        });
        return { caption: caption[0], ocr: ocr[0], body: [caption[1], ocr[1]] };
      });
      // Inspect client-supplied thumbnails when Vision is active so untrusted thumbnails cannot bypass PII/injection checks.
      if (d.vision && s.enabled && s.ai_enabled && s.consent_at) {
        for (const [i, x] of images.entries()) {
          if (!x.thumb) continue;
          const ta = sameBytes(x.thumb.bytes, x.bytes)
            ? seen[i]
            : await look(d, s, x.thumb);
          if (!ta) {
            x.thumb = null;
            continue;
          }
          const thumbText = [
            ta.caption,
            ta.ocr_text,
            ...ta.entities,
            ...ta.tags,
          ];
          const thumbInjected = thumbText.some(detectInstructionInjection);
          const thumbHeld = thumbText.some(
            (w) => scrub(d.privacy, terms, w).state === "held",
          );
          if (thumbInjected) injected = true;
          if (thumbHeld) held = true;
          if (thumbInjected || thumbHeld) x.thumb = null;
        }
      }
      const sections = notes.flatMap(({ body: [caption, ocr] }) => [
        ...(caption ? ["[Image caption] " + caption] : []),
        ...(ocr ? ["[Image OCR] " + ocr] : []),
      ]);
      // Reserve space inside the 20,000-char body cap so Vision caption/OCR sections are never truncated out of sp_memories.body.
      const extra = sections
        .join("\n\n")
        .slice(0, 20000)
        .replace(/[\uD800-\uDBFF]$/, "");
      const lead = input.body.trim()
        ? extra
          ? input.body
              .slice(0, Math.max(0, 20000 - extra.length - 2))
              .replace(/[\uD800-\uDBFF]$/, "")
          : input.body.slice(0, 20000).replace(/[\uD800-\uDBFF]$/, "")
        : "";
      const body =
        [lead, extra].filter((x) => x.trim()).join("\n\n") ||
        "[Image attachment]";
      const given = input.tags ?? [];
      const { media: _media, ...rest } = input;
      const r = await store(d).retain(p, {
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
      });
      const first = r.memories[0];
      const result = {
        ...r,
        degraded_vision: seen.some((a) => !a),
        degraded_embed: false,
        privacy_state: held ? ("held" as const) : r.privacy_state,
        injection_review: r.injection_review || injected,
      };
      if (r.created && held && r.privacy_state !== "held")
        await write(
          d.db,
          stmt(
            "media.hold",
            sql`UPDATE sp_memories SET privacy_state='held',status=iif(status='approved' AND ${+!input.confirmPrivacy},'proposed',status) WHERE id=${first.id} AND version=${first.version}`,
            "write",
          ),
        );
      const time = now(d);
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
      const part = encodeURIComponent(d.scope.partitionOf(m.scope_key));
      const rows = images.map((x, i) => [
        x.mime,
        x.sha256,
        x.bytes.length,
        `media/${part}/${x.sha256}-${m.id}-${i}`,
        ...x.size,
        notes[i].caption,
        notes[i].ocr,
      ]);
      const assets = (
        await read<AssetRow>(
          d.db,
          stmt(
            "media.insert",
            sql`INSERT INTO sp_media_assets(memory_id,scope_key,mime_type,sha256,byte_size,r2_key,width,height,page_number,caption,ocr_text,created_at) SELECT m.id,m.scope_key,j.value->>0,j.value->>1,j.value->>2,j.value->>3,j.value->>4,j.value->>5,j.value->>6,j.value->>7,j.value->>8,${time} FROM sp_memories m CROSS JOIN json_each(${JSON.stringify(rows)}) j WHERE m.id=${m.id} ORDER BY j.key RETURNING *`,
            "write",
          ),
        )
      )
        .map(view)
        .sort((a, b) => a.id - b.id);
      const open =
        m.status === "approved" &&
        m.privacy_state !== "held" &&
        s.enabled &&
        !!s.consent_at;
      if (open && s.blob_enabled && d.blobs?.putBytes)
        for (const [i, a] of assets.entries())
          a.status = await upload(d, s, a, images[i]);
      if (open)
        await d.db.batch(
          assets.flatMap((a, i) => {
            const t = images[i].thumb;
            return t
              ? [
                  stmt(
                    "media.thumbnail",
                    sql`INSERT OR IGNORE INTO sp_media_thumbs(asset_id,mime_type,data) SELECT a.id,${t.mime},${t.bytes} FROM sp_media_assets a CROSS JOIN sp_memories m ON m.id=a.memory_id WHERE a.id=${a.id} AND m.scope_key=a.scope_key AND m.status='approved' AND m.privacy_state IN ('clean','redacted') AND NOT EXISTS(SELECT 1 FROM sp_principals u WHERE u.ref=m.owner_ref AND u.state='suspended') AND ${consented(s)}`,
                    "write",
                  ),
                ]
              : [];
          }),
        );
      if (open && s.ai_enabled && s.vector_enabled && d.embedder && d.vectors)
        result.degraded_embed = !(
          !!d.embedder.embedMultimodal && (await embed(d, s, m, images[0]))
        );
      return { ...result, media: assets };
    },
  };
}
