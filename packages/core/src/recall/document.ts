import { fold } from "../text";

type Passage = {
  score: number;
  rule: string | null;
  m: {
    body: string;
    source_seq: number | null;
  };
};

function hasFields(text: string) {
  // A row of empty placeholders is not a useful summary. Three different
  // labels with values distinguish a record from most headings and prose.
  const labels = new Set<string>();
  for (const [, label] of text.matchAll(
    /(?:^|[\n|])[ \t]{0,8}([\p{L}\p{N}_・][\p{L}\p{N}_・ \t]{0,23})[:=：][ \t]{0,8}[^\s|\n}]/gu,
  )) {
    labels.add(fold(label.trim()));
    if (labels.size >= 3) return true;
  }
  return false;
}

/** Among competitive passages of one document, prefer a structured opening
 * that names the subject. Never add a hit or change its evidence tier. The
 * caller isolates writers, versions, authority and scope and excludes chats. */
export function preferSummary<T extends Passage>(
  text: string,
  hits: T[],
  documentKey: (hit: T) => string | undefined,
) {
  const subjects = text
    .normalize("NFKC")
    .match(/[\p{Script=Han}ァ-ヶーA-Za-z0-9]{2,}/gu)
    ?.filter(
      (s) =>
        /[\p{Script=Han}ァ-ヶ]/u.test(s) || (s.length >= 3 && /[A-Z]/u.test(s)),
    )
    .map(fold);
  if (!subjects?.length) return;
  const first = new Map<string, number>();
  for (const [i, hit] of hits.entries()) {
    if (hit.m.source_seq == null) continue;
    const key = documentKey(hit);
    if (!key) continue;
    const j = first.get(key);
    if (j === undefined) {
      first.set(key, i);
      continue;
    }
    if (hit.m.source_seq !== 0) continue;
    const top = hits[j]!;
    if (
      top.m.source_seq === 0 ||
      top.rule === "R1" ||
      !!top.rule !== !!hit.rule ||
      hit.score < top.score * 0.6 ||
      !hasFields(hit.m.body)
    )
      continue;
    const body = fold(hit.m.body);
    if (subjects.some((name) => body.includes(name))) {
      hits[j] = hit;
      hits[i] = top;
    }
  }
}
