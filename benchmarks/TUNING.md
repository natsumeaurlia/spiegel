# Tuning log

Every change below was measured on the development split only (`benchmarks/amb/run.sh --split dev`). Held-out documents and questions were not loaded. Metrics:

- PMB text and PMB structured: exact-set correct count out of 77 (PrecisionMemBench, text-only and structured requests).
- LoCoMo and LME: R@5, R@10 and MRR over distinct parent documents among twenty chunks (LoCoMo-dev, LongMemEval-dev).
- funes and swe-zh: found@8 on the recall-eval development questions.
- Scale: PMB text-only with development noise documents added; `empty` is the share of empty-gold questions that returned anything.

## Starting point

| Run      | PMB text | PMB struct | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    | funes | swe-zh |
| -------- | -------- | ---------- | --------------------- | --------------------- | ----- | ------ |
| verified | 36       | 52         | 0.811 / 0.873 / 0.754 | 0.966 / 0.981 / 0.936 | 0.528 | 0.567  |

Scale ladder (correct, empty): 35: 0.468, 0.56; 50: 0.403, 0.60; 100: 0.195, 0.76; 200: 0.130, 0.80; 350: 0.156, 0.80; 3500: 0.104, 0.80; 25008: 0.104, 0.80.

Diagnosis before any change:

- Privacy holds hid relevant chunks from every index. Long digit runs in photo URLs, dates, epochs, hashes and limits counted as `unremoved_number`.
- Every identifier mentioned in a body (including JSON keys and speaker names) became a `name:` tag, so the identity rule admitted nearly any chunk and the tag leg added ties.
- `lifecycleOf` marked a memory historical when it merely mentioned that an earlier tool had been replaced.
- A hard time window that matched nothing returned no candidates.
- Fuzzy tag matching accepted edits on words shorter than four characters and kept several unrelated candidates.
- Leg queries were capped at 50 rows and a 175-character match expression, so `gate.listK` and longer queries had no effect.

## Sweeps rejected before code changes

Measured on the verified code with the gate off, to see the ranking ceiling. None was adopted.

| Change                      | LoCoMo R10 | Note                         |
| --------------------------- | ---------- | ---------------------------- |
| gate off (reference)        | 0.892      | multi-hop 0.640              |
| rerank off                  | 0.875      |                              |
| fusion beta 0               | 0.895      | MRR 0.730                    |
| rerank weight 1.0           | 0.892      |                              |
| perSource 2                 | 0.894      |                              |
| graph T 0                   | 0.892      | no change                    |
| dedupe by source            | 0.892      | no change                    |
| rerank max 60, tokens 30000 | 0.891      | slower                       |
| excerpt 1000 chars          | 0.887      | R5 0.827, multi-hop lower    |
| listK 100, rerank max 60    | 0.892      | no effect: limits hard-coded |

## Iteration 1: index-side fixes

Hypothesis: indexing what the text states (and only that) removes tie noise and exposes held evidence.

Changes: narrowed the `unremoved_number` rule to keep account-like numbers held while releasing dates, epochs, hashes, integer limits and digits inside long identifiers (photo URL paths drop their numeric path); names come from heading and field lines (`Canonical:`, `Aliases:`, `Also known as:`, `AKA:`, inline `(also: ...)`) instead of every identifier; incidental identifiers become names only when the caller asks for a name label; `lifecycleOf` switches only on explicit status wording; fuzzy words need four characters and an unclear fuzzy tie keeps only a clear trigram leader; a hard time window that leaves nothing retries as a ranking hint; leg queries use `gate.listK`.

| Run | PMB text | PMB struct | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    | funes | swe-zh |
| --- | -------- | ---------- | --------------------- | --------------------- | ----- | ------ |
| i1  | 30       | 53         | 0.827 / 0.861 / 0.788 | 0.966 / 0.981 / 0.938 | 0.458 | 0.700  |

Held chunks after the change: LoCoMo 0 of 415 (was 11), LME 54 of 24558 (was 77), funes 1907 of 26285 (was 2569), swe-zh 1544 of 66937 (was 3056). The remaining swe-zh holds are 1542 `unremoved_number` and 2 `sensitive_category`.

Decision: accepted for the index changes. MRR and swe-zh improve. PMB text loses six questions (four alias questions, one relation question and one negation question): the gold memory is still found, but extra dense, joint or graph candidates are now admitted. Not attributed: the removed incidental `name:` tags may have kept those candidates out, and the change also made more records visible (dense list 26 to 28). funes falls and is investigated separately.

## Iteration 2: reranker verification of admitted candidates

Hypothesis: the cross-encoder separates the right memory from loosely related ones better than the dense z-score on small corpora. Reject a candidate whose logit trails the best logit by more than a margin, require a logit for candidates the reranker did not read, and give weak rules (dense, joint, graph) an absolute logit floor.

Code in this run also tightened graph rescue (two rare bridges, or one with lexical overlap), accepted a lone exact identifier in a small corpus, raised the match expression cap to 512 characters and made the `body_loose` share follow `enoughShare` like the JavaScript coverage test.

| Run   | Config                                | PMB text | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    | funes | swe-zh |
| ----- | ------------------------------------- | -------- | --------------------- | --------------------- | ----- | ------ |
| m0    | margin off                            | 30       | 0.814 / 0.845 / 0.782 | 0.966 / 0.986 / 0.927 |       |        |
| i2a   | margin 6, weak floor -6               | 58       | 0.763 / 0.779 / 0.754 | 0.926 / 0.928 / 0.940 | 0.444 | 0.633  |
| i2b   | margin 4, weak floor -6               | 61       | 0.747 / 0.759 / 0.744 | 0.888 / 0.888 / 0.940 | 0.403 | 0.567  |
| m6    | margin 6                              |          | 0.798 / 0.820 / 0.778 | 0.938 / 0.943 / 0.935 |       |        |
| m8    | margin 8                              |          | 0.803 / 0.826 / 0.780 | 0.956 / 0.971 / 0.927 |       |        |
| m6c50 | margin 6, rerank max 50, tokens 24000 | 53       | 0.806 / 0.831 / 0.782 | 0.943 / 0.948 / 0.940 |       |        |

Decision: rejected as configured. PMB text gains up to 31 questions, but LoCoMo and LME lose recall. Offline replay of the m0 candidates shows why: dropping candidates the reranker did not read costs LoCoMo R10 0.035, and a margin removes secondary evidence of multi-session and multi-hop questions, whose logits are far below the best one even though they are gold.

## Iteration 3: attribute the iteration 2 code changes

Hypothesis: the LoCoMo loss with the margin off (m0) comes from one of the bundled changes. Each was reverted alone on LoCoMo and LME.

| Reverted                | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    |
| ----------------------- | --------------------- | --------------------- |
| graph rescue tightening | 0.828 / 0.861 / 0.790 | 0.966 / 0.981 / 0.926 |
| `body_loose` share      | 0.813 / 0.845 / 0.781 | 0.966 / 0.986 / 0.934 |
| 512-character match cap | 0.814 / 0.845 / 0.782 | 0.966 / 0.986 / 0.932 |

Decision: the graph rescue tightening caused the loss and was reverted. The share and cap changes are neutral on these sets and kept, because they let long queries use their terms and make the SQL prefilter agree with the coverage test.

With the rescue restored and candidates the reranker did not read left alone, a margin on every non-identity rule gave:

| Run  | Config   | PMB text | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    |
| ---- | -------- | -------- | --------------------- | --------------------- |
| i3m6 | margin 6 | 53       | 0.822 / 0.853 / 0.789 | 0.938 / 0.948 / 0.935 |
| i3m7 | margin 7 |          | 0.827 / 0.860 / 0.791 | 0.951 / 0.961 / 0.928 |
| m8   | margin 8 | 43       |                       |                       |

Offline replay by rule showed where the margin acts. On PMB it removes graph (32), joint (13) and dense (5) admissions and one lexical one. On LME it removes 54 lexical gold chunks of multi-session questions. Decision: restrict the margin to the dense, joint and graph rules.

## Iteration 4: margin for weak rules only

| Run  | Config   | PMB text | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    |
| ---- | -------- | -------- | --------------------- | --------------------- |
| i4m5 | margin 5 | 54       | 0.822 / 0.853 / 0.789 | 0.953 / 0.962 / 0.928 |
| i4m6 | margin 6 | 53       | 0.825 / 0.856 / 0.789 | 0.953 / 0.963 / 0.928 |
| i4m7 | margin 7 | 48       |                       |                       |

Rejected side experiments in this iteration:

- Weak floor -6 on top of the margin: PMB text 58, but LoCoMo R10 0.779 and LME R10 0.928, because LoCoMo gold logits sit between -8 and -10.
- Admitting ruleless candidates with a logit of at least -4 (offline replay on the m0 candidates: LoCoMo R10 +0.025): PMB text 51. At -2: PMB text 53, LoCoMo replay +0.009. Not adopted. These LoCoMo figures are offline replay only and were not measured end to end.
- `gate.rareDfMax` 30 at 3,500 documents: PMB text unchanged at 14 of 77.

Decision: margin 6 for weak rules, stored with the reranker calibration. The calibration was recomputed on the i1 run (memory benchmarks only, as before): accept 1.791, floor -10.195.

## Final development run

| Run              | PMB text | PMB struct | LoCoMo R5 / R10 / MRR | LME R5 / R10 / MRR    | funes | swe-zh |
| ---------------- | -------- | ---------- | --------------------- | --------------------- | ----- | ------ |
| verified         | 36       | 52         | 0.811 / 0.873 / 0.754 | 0.966 / 0.981 / 0.936 | 0.528 | 0.567  |
| final            | 53       | 53         | 0.825 / 0.856 / 0.789 | 0.953 / 0.963 / 0.928 | 0.458 | 0.667  |
| final, listK 100 | 53       | 53         | 0.818 / 0.842 / 0.786 | 0.960 / 0.963 / 0.933 | 0.486 | 0.667  |

PMB text-only empty error 0.48 (verified 0.56); structured empty error 0.04 (unchanged). Japanese synthetic set unchanged (nDCG@5 1.0, no leaks).

`listK` 100 with rerank max 60 and 30,000 tokens was rejected: funes gains two questions, LoCoMo R10 falls 0.015 and latency rises by about 130 ms.

Paired bootstrap (`benchmarks/amb/tuning.py`, 1,000 resamples), final against verified:

| Metric                 | Delta   | SE     |
| ---------------------- | ------- | ------ |
| PMB text correct       | +0.2208 | 0.0516 |
| PMB structured correct | +0.0130 | 0.0130 |
| LoCoMo R10             | -0.0163 | 0.0112 |
| LME R5                 | -0.0125 | 0.0075 |
| Japanese nDCG@5        | 0       | 0      |
| Empty-gold correctness | +0.0312 | 0.0212 |
| LoCoMo multi-hop R10   | -0.0530 | 0.0553 |

The mean of the six primary deltas is +0.039 (SE 0.0099), but the script's strict rule (every delta at least minus one SE, multi-hop not lower) is not met: LoCoMo R10, LME R5 and multi-hop decline. Against i1 (the index fixes alone) the final run differs only by PMB text +0.299, LoCoMo R10 -0.005, LME R5 -0.0125 and empty-gold +0.031. The multi-hop loss appears with iteration 1. Probable cause, not attributed because iteration 1 bundled several changes: incidental speaker and key names used to admit almost every LoCoMo chunk through the identity rule. Offline replay shows the ranking itself reaches LoCoMo R5 0.871, R10 0.936 and MRR 0.818 with the gate off, so the remaining LoCoMo gap is admission, not ordering.

## Scale ladder

PMB text-only with development noise (correct, empty error):

| Documents | verified    | final       |
| --------- | ----------- | ----------- |
| 35        | 0.468, 0.56 | 0.688, 0.48 |
| 50        | 0.403, 0.60 | 0.545, 0.60 |
| 100       | 0.195, 0.76 | 0.234, 0.80 |
| 200       | 0.130, 0.80 | 0.130, 0.88 |
| 350       | 0.156, 0.80 | 0.143, 0.88 |
| 3,500     | 0.104, 0.80 | 0.091, 0.88 |
| 25,008    | 0.104, 0.80 | 0.104, 0.88 |

Empty error got worse from 100 documents up (0.76 to 0.80 at 100, 0.80 to 0.88 from 200). In a diagnostic replay at 3,500 documents the i1 code already returns something for 22 of 25 empty-gold questions, the same as the final code, so the rise comes from iteration 1; which change causes it is not attributed.

The target of empty error 0.15 or less at every size looks out of reach in this text-only protocol. Five of the 25 empty-gold questions ask about another user's or another type's memory (scope or type isolation) and have a same-corpus memory with a reranker logit between -3.8 and 4.1, so without scope or type information these five look unanswerable, which would put the floor near 0.20 even without noise (an estimate from the logits, not a proof). With 3,500 documents, noise chunks reach logits of -2 to 1.6 for six more of them, all broad questions about the user's own tools or preferences. At that size 71 of 77 questions admit at least one noise chunk, 384 noise admissions in total come through the lexical rule; capping rare terms by document frequency did not change the count.

## Recall-eval

| Run             | funes found@8 | swe-zh found@8 | reply chars p50 (funes / swe-zh) |
| --------------- | ------------- | -------------- | -------------------------------- |
| verified        | 0.528         | 0.567          |                                  |
| final           | 0.458         | 0.667          | 15,154 / 10,119                  |
| final, gate off | 0.472         | 0.700          | 15,014 / 9,905                   |

Every search returns at most 8 chunks of at most 512 tokens, inside the 5,300-token budget of the scoring contract. The gate is not the limit here (gate off adds one question each); the funes loss after iteration 1 is a ranking change that was not resolved in this round.

The final configuration was measured again after the last source edits (comment wording, a renamed regular expression and the open-question pattern, which became `\bopen\s+questions?\b`). Every metric above, including the scale ladder, came out identical.

## Reranking mode

Every run above uses `--rerank on`. The margin acts only when the reranker runs, and a new deployment stores `rerank_mode` off. With `--rerank auto` the final code gives PMB text 33 of 77 (empty error 0.56), PMB structured 53, LoCoMo 0.823 / 0.857 / 0.789 and LME 0.963 / 0.973 / 0.928. With reranking off the margin is skipped, so the gate is close to iteration 1 (not measured separately). Removing `margin` from the reranker calibration also restores iteration 1 behaviour.
