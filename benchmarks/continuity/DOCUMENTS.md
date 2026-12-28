# Source retrieval in Japanese documents

This is a separate check on naturally paired Japanese text, fixed before reading either test query file. It measures finding the right document. It cannot establish general memory quality, answer accuracy or the best system in Japanese.

## Data and decisions

Use [JMTEB](https://huggingface.co/datasets/sbintuitions/JMTEB/tree/6064d6d00e3eccca0f9673621022b409f79d1a18/data) at revision `6064d6d00e3eccca0f9673621022b409f79d1a18`. The preparation script checks SHA-256 digests. Keep all passages, queries and model outputs local. Keep both test splits closed during development and use the validation splits for smoke tests.

- For `nlp_journal_title_abs`, store the complete corpus of 637 abstracts. Retrieve by title for every test query. Use each supplied title as written. Keep the title and the label out of the store.
- For `jagovfaqs_22k`, store the complete answer collection. Use a deterministic sample of 300 test questions, the lowest SHA-256 hashes of `document-trial-1/<zero-based row>`, sorted back into file order. Do not sample the distractors. This is a secondary, larger test. Report which arms have completed it.
- Collapse only byte-identical passage texts. Remap their labels consistently and reject missing documents and ambiguous gold labels. Never truncate, translate or rewrite the question. Use a single scope, anonymous source references and the same fixed timestamp for each passage. Measure the supplied answer document even when another passage might also be relevant.
- Run independent stores from `92b8f93` with automatic splitting and `f172ad4` with the opt-in paragraph split. Use identical request options and the same driver in both checkouts. Report lexical and model-assisted retrieval separately. Use the same models, revisions, scoring scale, exact local cosine and native search as in [the dialogue protocol](PROTOCOL.md). Hindsight 1.4.1 uses one empty bank on an isolated local server, 800-character chunks, no LLM or observations, synchronous retain, mid recall, a 4,096-token input ceiling and 5,300 output tokens. Inspect stored document counts, vector coverage, outstanding operations and errors. An error or fallback invalidates the trial. Resume only missing or invalid calls.
- The primary measure is the correct document in the leading prefix of at most eight complete hits and 2,000 cl100k_base text tokens. Stop at the first overrun. Charge repeated excerpts and context in full. Also report top one, first relevant reciprocal rank, mean text tokens and the same prefix with 5,300 tokens. Count separately the hits admitted as evidence. These metrics differ from the embedding leaderboard.
- Use paired bootstrap differences, 10,000 draws with seed 1203, clustering queries by the canonical answer document. These intervals describe query uncertainty within a single fixed corpus. An improvement needs its 95% interval above zero. A lower bound above −5 percentage points is sufficient for non-inferiority on that task. Equivalence requires both limits within ±5 points. Report each corpus separately. Avoid inferring a global winner.

## Reproducing a run

Install PyArrow and tiktoken for Python. Place the matching `data/<name>-corpus/corpus.parquet` and `data/<name>-query/<split>.parquet` in a local directory as `<name>-corpus.parquet` and `<name>-<split>.parquet`. The preparer prints the expected path and URL if a file is missing or mismatched. Each prefix must be new.

```sh
python benchmarks/continuity/documents.py "$DATA" journal test "$OUT/journal"
python benchmarks/continuity/documents.py "$DATA" faq test "$OUT/faq" --sample 300
```

Copy the same `dialogues.ts` into both checkouts. For model-assisted runs, set `EMBED_PORT` and `RANK_PORT` to the local TEI-compatible services. Unset both variables for the offline lexical check. Set `HS_PORT` to a fresh loopback test instance configured as above. The Hindsight runner writes to this instance, refuses existing banks and leaves the test data there for verification.

```sh
prefix="$OUT/journal"
PARAGRAPHS=0 bun "$OLD/benchmarks/continuity/dialogues.ts" "$prefix" > "$prefix.old.jsonl"
PARAGRAPHS=1 bun "$NEW/benchmarks/continuity/dialogues.ts" "$prefix" > "$prefix.new.jsonl"
python benchmarks/continuity/run_hindsight.py "$prefix" "$HS_PORT" > "$prefix.hs.jsonl"
python benchmarks/continuity/score_documents.py "$prefix.corpus.jsonl" "$prefix.questions.jsonl" \
    "$prefix.hs.jsonl" "$prefix.old.jsonl" "$prefix.new.jsonl"
```
