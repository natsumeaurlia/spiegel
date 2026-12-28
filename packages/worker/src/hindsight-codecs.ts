import { z } from "zod";
import { tags, tagMatch, type tools, type factType } from "./hindsight-tools";
import {
  check,
  readerTokens,
  type TagExpression,
  type TagFilter,
  type MemoryKind,
  type MemoryView,
} from "@natsumeaurlia/spiegel-core";
// Preserve ordinary key:value tags. Escape bare labels and the escape namespace itself.
export const encode = (s: string) =>
  /^[a-z0-9_]+:.+/u.test(s) && !s.startsWith("hstag:") ? s : "hstag:" + s;
export const decode = (s: string) => s.replace(/^hstag:/, "");
const kinds: Record<z.infer<typeof factType>, MemoryKind[]> = {
  experience: ["handoff"],
  observation: ["card", "digest"],
  world: [
    "decision",
    "fact",
    "observation",
    "rule",
    "denial",
    "exception",
    "preference",
  ],
};
export const typeOf = (m: Pick<MemoryView, "kind">) =>
  kinds.experience.includes(m.kind)
    ? "experience"
    : kinds.observation.includes(m.kind)
      ? "observation"
      : "world";
function expression(
  raw: unknown,
  label: (s: string) => string,
  depth = 1,
): TagExpression {
  check(depth <= 4);
  const leaf = z
    .strictObject({ tags, match: tagMatch.optional() })
    .safeParse(raw);
  if (leaf.success) return { ...leaf.data, tags: leaf.data.tags.map(label) };
  const group = z.record(z.string(), z.unknown()).parse(raw);
  const op = Object.keys(group)[0];
  check(Object.keys(group).length === 1);
  if (op === "not") return { not: expression(group.not, label, depth + 1) };
  check(op === "and" || op === "or");
  const children = z
    .array(z.unknown())
    .min(1)
    .max(10)
    .parse(group[op])
    .map((x) => expression(x, label, depth + 1));
  return op === "and" ? { and: children } : { or: children };
}
export function filter(
  a: Pick<
    z.infer<typeof tools.recall>,
    "types" | "tags" | "tags_match" | "tag_groups"
  >,
  label: (s: string) => string = encode,
): TagFilter | undefined {
  check(!a.tag_groups || !a.tags);
  const where: TagExpression | undefined = a.tag_groups
    ? { and: a.tag_groups.map((g) => expression(g, label)) }
    : a.tags
      ? { tags: a.tags.map(label), match: a.tags_match }
      : undefined;
  if (!where && !a.types) return;
  return { where, kinds: a.types?.flatMap((t) => kinds[t]) };
}
export const clip = (text: string, max: number) => {
  if (readerTokens(text) <= max) return text;
  let left = 0,
    right = text.length;
  while (left < right) {
    const mid = Math.ceil((left + right) / 2);
    if (readerTokens(text.slice(0, mid)) > max) right = mid - 1;
    else left = mid;
  }
  return text.slice(0, left).replace(/[\uD800-\uDBFF]$/, "");
};
export function matchesLabel(tag: string, pattern: string = "*") {
  const terms = pattern.split("*");
  let pos = 0;
  for (const [i, part] of terms.entries()) {
    const j = tag.indexOf(part, pos);
    if (j < 0 || (!i && j !== 0)) return false;
    pos = j + part.length;
  }
  return tag.endsWith(terms.at(-1) ?? "");
}
