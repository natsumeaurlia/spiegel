import type { SpiegelDeps, Principal, Settings } from "./types";
import { sql, stmt, read, hash, bounded, day } from "./driver";
import { type Row, boundary, quote, visible } from "./policy";
import { store, now } from "./store";
import { reserve } from "./settings";
import { invented } from "./grounding";
/** How this night's cards are stored. Where nobody asks first they apply at once and replace the ones in view. */
export interface Night {
  auto: boolean;
  run: string;
  cards: { id: number; title: string; is_internal: number }[];
}
export const shownCards = (d: SpiegelDeps, p: Principal, key: string) =>
  read<Night["cards"][number]>(
    d.db,
    stmt(
      "night.cards",
      sql`SELECT m.id,m.title,m.is_internal FROM sp_memories m WHERE m.scope_key=${key} AND m.kind='card' AND m.origin='dream' AND ${visible(d, p)}`,
      "visible",
    ),
  );
export const cardStatus = (
  night: Night,
  title: string,
  isInternal: number,
) => ({
  status: night.auto ? undefined : ("proposed" as const),
  supersedes: night.cards
    .filter((x) => x.title === title && +!!x.is_internal === isInternal)
    .map((x) => x.id),
});
type Card = { profile: string; timeline: string };
const sections: Record<string, string> = {
  preference: "Preferences",
  rule: "Rules",
  decision: "Decisions",
  denial: "Rejected or ruled out",
  exception: "Exceptions",
  fact: "Facts",
  observation: "Observations",
};
const prompt =
  boundary +
  "\nSummarize the quoted dated records. preferences: how stated preferences evolved. traits: key traits. constraints: active rules and constraints. tried: ideas already suggested, tried or rejected, so they are not recommended again. timeline: milestones and state changes with ISO dates (YYYY-MM-DD). Use only what the records state.";
const list = { type: "array", maxItems: 12, items: { type: "string" } };
const schema = {
  type: "object",
  properties: {
    preferences: list,
    traits: list,
    constraints: list,
    tried: list,
    timeline: {
      type: "array",
      maxItems: 30,
      items: {
        type: "object",
        properties: { date: { type: "string" }, event: { type: "string" } },
        required: ["date", "event"],
        additionalProperties: false,
      },
    },
  },
  required: ["preferences", "traits", "constraints", "tried", "timeline"],
  additionalProperties: false,
};
const when = (x: Row) => x.occurred_start ?? x.mentioned_at ?? x.created_at;
const mark = (x: Row) => `[m${x.id} v${x.version}] `;
const cut = (s: string, n: number) =>
  s.length <= n ? s : s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
function fallback(members: Row[]): Card {
  const groups = new Map(Object.values(sections).map((k) => [k, [] as Row[]]));
  for (const x of members)
    groups.get(sections[x.kind] ?? "Observations")!.push(x);
  return {
    profile: cut(
      [...groups]
        .filter(([, a]) => a.length)
        .map(
          ([k, a]) =>
            k +
            ":\n" +
            a
              .map((x) => mark(x) + cut(x.title, 120) + " " + cut(x.body, 180))
              .join("\n"),
        )
        .join("\n"),
      20000,
    ),
    timeline: cut(
      [...members]
        .sort((a, b) => when(a) - when(b) || a.id - b.id)
        .map(
          (x) =>
            mark(x) +
            day(when(x)) +
            ": " +
            cut(x.title, 120) +
            " " +
            cut(x.body, 180),
        )
        .join("\n"),
      20000,
    ),
  };
}
async function generate(d: SpiegelDeps, s: Settings, members: Row[]) {
  if (!d.generator || !s.ai_enabled || !s.consent_at) return null;
  const lines = (
    await Promise.all(members.map((x) => d.privacy.outbound(x, s)))
  ).flatMap((t, i) =>
    t
      ? [
          `${day(when(members[i]))} ${members[i].kind}: ${t.title} ${t.body.slice(0, 400)}`,
        ]
      : [],
  );
  const input = quote(lines.join("\n"));
  if (
    lines.length < 2 ||
    !(await reserve(d.db, s, now(d), false, input.length))
  )
    return null;
  try {
    const a = await d.generator.json<Record<string, unknown>>(prompt, input, {
      schema,
      maxTokens: 1024,
      temperature: 0,
      timeoutMs: 25000,
    });
    const items = (v: unknown) =>
      (Array.isArray(v) ? v : [])
        .filter(
          (x): x is string =>
            typeof x === "string" && !!x.trim() && !invented(input, x),
        )
        .map((x) => "- " + x.trim().slice(0, 200));
    const events = (Array.isArray(a.timeline) ? a.timeline : [])
      .filter(
        (e) =>
          /^\d{4}-\d\d-\d\d$/.test(e?.date) &&
          typeof e.event === "string" &&
          e.event.trim() &&
          !invented(input, e.event),
      )
      .map((e) => e.date + ": " + e.event.trim().slice(0, 200));
    return {
      profile: (
        [
          ["Preferences", a.preferences],
          ["Key traits", a.traits],
          ["Active constraints", a.constraints],
          ["Previously suggested, tried or rejected", a.tried],
        ] as const
      )
        .map(([k, v]) => [k, items(v)] as const)
        .filter(([, v]) => v.length)
        .map(([k, v]) => k + ":\n" + v.join("\n"))
        .join("\n"),
      timeline: events.sort().join("\n"),
    };
  } catch {
    return null;
  }
}
/**
 * Writes a profile card and a timeline card for one scope. Both pin every member version, so an edit, a revocation or
 * a deletion of any member withdraws them, and a dismissed card never comes back for the same members.
 */
export async function consolidateProfiles(
  d: SpiegelDeps,
  p: Principal,
  scopeKey: string,
  members: Row[],
  s: Settings,
  night: Night = { auto: false, run: "", cards: [] },
): Promise<{ profiles: number; timelines: number }> {
  const made = { profiles: 0, timelines: 0 };
  if (s.config.profiles?.enabled === false) return made;
  const maxMembers = bounded(s.config.profiles?.maxMembers, 20, 40);
  const kinds = [
    ["profile", "User Profile", "profiles"],
    ["timeline", "Topic Timeline", "timelines"],
  ] as const;
  for (const isInternal of [0, 1] as const) {
    const pinned = members
      .filter(
        (x) =>
          (x.is_internal ? 1 : 0) === isInternal &&
          x.status === "approved" &&
          !["digest", "dream"].includes(x.origin) &&
          ["clean", "redacted"].includes(x.privacy_state),
      )
      .slice(0, maxMembers);
    if (pinned.length < 2) continue;
    const pins = JSON.stringify(
      pinned.map((x) => [x.id, x.version]).sort((a, b) => a[0] - b[0]),
    );
    const fps = await Promise.all(
      kinds.map(
        async ([k]) =>
          "dream:" +
          k +
          ":" +
          (await hash(scopeKey + ":" + k + ":" + isInternal + ":" + pins)),
      ),
    );
    const seen = new Set(
      (
        await read<{ fp: string }>(
          d.db,
          stmt(
            "profile.seen",
            sql`SELECT j.value fp FROM json_each(${JSON.stringify(fps)}) j WHERE EXISTS(SELECT 1 FROM sp_dismissed WHERE fingerprint=j.value) OR EXISTS(SELECT 1 FROM sp_memories WHERE source_fingerprint=j.value)`,
          ),
        )
      ).map((x) => x.fp),
    );
    if (fps.every((f) => seen.has(f))) continue;
    const ai = await generate(d, s, pinned),
      base = fallback(pinned);
    for (const [i, [k, title, count]] of kinds.entries()) {
      if (seen.has(fps[i])) continue;
      const saved = await store(d).retain(
        p,
        {
          scope: scopeKey,
          kind: "card",
          title,
          body: ai?.[k] || base[k],
          tags: ["card:" + k],
          ...cardStatus(night, title, isInternal),
        },
        {
          origin: "dream",
          fingerprint: fps[i],
          members: pinned,
          requireAutoApprove: night.auto,
          run: night.run,
          ...(isInternal ? { forceInternal: true } : {}),
        },
      );
      made[count] += saved.created;
    }
  }
  return made;
}
