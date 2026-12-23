/** One candidate as the reranker left it, with what the judge made of it. */
export interface Place {
  id: number;
  /** The document or conversation it comes from. */
  source: string;
  score: number;
  /** The gate let it into the answer. */
  admitted: boolean;
  /** Without a place in the answer nobody gets to see it, not even as context. */
  hidden?: boolean;
  /** The judge's probability that it helps. */
  chance: number;
}
/**
 * The order after the judge has read the leading candidates. Retrieval knows best which document a question is about, and
 * the judge which passage answers it, so a passage counts with the best score of its document and its own probability.
 *
 * The gate's decision stands: every document keeps the number of places it was given, and the judge only chooses which
 * of its passages take them. The scores are the ones that were there, handed out in the new order.
 */
export function settle(
  line: Place[],
  weight: number,
): Map<number, { score: number; admitted: boolean }> {
  const shown = line.filter((x) => x.admitted || !x.hidden),
    scores = shown.map((x) => x.score).sort((a, b) => b - a),
    top = scores[0] || 1,
    best = new Map<string, number>(),
    places = new Map<string, number>();
  for (const x of shown) {
    best.set(x.source, Math.max(best.get(x.source) ?? 0, x.score));
    if (x.admitted) places.set(x.source, (places.get(x.source) ?? 0) + 1);
  }
  const worth = new Map(
      line.map((x) => [
        x,
        (1 - weight) * ((best.get(x.source) ?? 0) / top) + weight * x.chance,
      ]),
    ),
    order = line.toSorted((a, b) => worth.get(b)! - worth.get(a)!),
    admitted = new Set(
      order.filter((x) => {
        const left = places.get(x.source) ?? 0;
        if (left) places.set(x.source, left - 1);
        return left > 0;
      }),
    ),
    settled = new Map(
      line.map((x) => [x.id, { score: x.score, admitted: admitted.has(x) }]),
    );
  // A passage nobody will see takes no score from one that is shown.
  let last = Infinity;
  for (const [i, x] of [
    ...order.filter((x) => admitted.has(x)),
    ...order.filter((x) => !admitted.has(x) && !x.hidden),
  ].entries()) {
    // Two places can have the same score, and equal scores would lose the order.
    last = Math.min(scores[i] ?? scores.at(-1)!, last - 1e-9);
    settled.get(x.id)!.score = last;
  }
  return settled;
}
