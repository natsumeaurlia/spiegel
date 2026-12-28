# Japanese articles with two sources

This is a local retrieval experiment using [llm-jp-longbench-JEMHop](https://huggingface.co/datasets/llm-jp/llm-jp-longbench-JEMHop/tree/d4f1ca4759b537904cdb803ce7df9f772c40a461) and the [JEMHopQA training derivations](https://huggingface.co/datasets/tokyotech-llm/JEMHopQA/tree/92d1f54bfe0fcf3c092e06d12ae52929a2548efe). The upstream task gives the reader both articles. Here the reader must retrieve them among distractors. This is a new split of public training data. A model may have seen the articles, questions or both. Do not redistribute the inputs or generated excerpts with the code.

## Decisions before opening the test split

- Use SHA-256 of the ASCII prefix `blind-article-v1/` followed by the question ID, interpreted as a big-endian integer, modulo 5. Remainder 0 gives 192 development questions. Keep all articles from those questions out of the other 867. Order each partition by the separate `article-order-v1/` hash. Greedily exclude repeated articles after NFC and whitespace normalization. Use the first 60 eligible development pairs and 240 eligible test pairs. Report skipped and unused counts.
- Each bank has 20 questions and 40 documents. Index only the original article texts in digest order, under local identifiers. Never index questions, labels, derivations or fields extracted from the answer file. Recreate every bank from scratch per system using the same clock, scope and configuration.
- Primary comparison uses lexical search, paragraph retention and the changes in this commit against `92b8f93` with automatic splitting. Also run `f172ad4` with paragraph retention to separate passage selection from splitting. The change prefers structured summaries only within a document and evidence tier, without an active reranker.
- The primary measure is the fraction of **all 240 questions** with both source IDs in the leading prefix of up to eight complete results, including context, under 2,000 cl100k_base text tokens. Stop on the first overflow. Report admitted evidence separately and repeat at 5,300 tokens for diagnosis. Interpret the procedure as an improvement only if the paired 95% interval is above zero. Use the same interval for a five-point noninferiority check on source coverage. Resample whole banks 10,000 times with seed 1203. Twelve banks give limited precision.
- A secondary check asks whether each returned article actually shows at least one annotated value from its own derivation. Require the same question wording after NFKC, case folding and whitespace removal, two derivation steps and a literal value match on each complete source page. Use the same normalization on excerpts and prevent partial decimal digit matches. Report exclusions before interpreting the results. This diagnostic can count coincidental strings and miss paraphrases. It scores neither the reasoning nor the final answer.
- The additional model comparison, when run, uses the local providers and settings documented in [DOCUMENTS.md](DOCUMENTS.md), with independent Hindsight and Spiegel indexes, identical dates and identical scoring. Distinguish it from the primary lexical comparison. Only score completed runs with every ID and no retrieval errors or fallback. Retry failed infrastructure runs unchanged, and disclose retries.

## Reproduce

Use Python with `pyarrow` and `tiktoken`. The preparation and scoring programs verify the SHA-256 digests of the two files. Copy the same driver into each checkout. In separate checkouts write the outputs to different paths, using `PARAGRAPHS=0` on the old checkout and `PARAGRAPHS=1` on the other two.

```sh
tools=benchmarks/continuity
python "$tools/articles.py" "$csv" test "$prefix"
PARAGRAPHS=1 bun "$tools/dialogues.ts" "$prefix" > "$prefix.new.jsonl"
python "$tools/score_dialogues.py" "$prefix.corpus.jsonl" "$prefix.questions.jsonl" \
    "$prefix.old.jsonl" "$prefix.paragraph.jsonl" "$prefix.new.jsonl"
python "$tools/score_article_values.py" "$csv" "$parquet" test "$prefix" \
    "$prefix.old.jsonl" "$prefix.paragraph.jsonl" "$prefix.new.jsonl"
```
