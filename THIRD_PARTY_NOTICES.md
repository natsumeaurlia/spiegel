# Third-Party Notices

## second-brain-cloudflare (MIT License)

Spiegel's retrieval ranking, weighted reciprocal rank fusion, time decay, query
intent detection, rerank routing/blending, temporal period parsing, one-hop
neighborhood expansion, and nightly consolidation conditions follow formulas and
designs from [second-brain-cloudflare](https://github.com/rahilp/second-brain-cloudflare).

```text
MIT License

Copyright (c) 2026 Rahil Pirani

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Academic References

Spiegel incorporates algorithmic concepts described in the following open research papers:

- **TEMPR / Hindsight**: Latimer et al., "Hindsight is 20/20: Building Agent Memory that Retains, Recalls, and Reflects" (2025/2026). Four-way parallel retrieval (semantic, lexical, entity graph, temporal), fact-preservation before rerank, and retain/recall/reflect lifecycle.
- **HippoRAG 2**: Gutierrez et al., "From RAG to Memory: Non-Parametric Continual Learning for Large Language Models" (arXiv:2502.14802, 2025). Dual-node passage/phrase graph and Personalized PageRank associative retrieval.
- **PrecisionMemBench / Tenure**: "Structured Belief State and the First Precision-Aware Evaluation of LLM Memory Retrieval" (arXiv:2605.11325, 2026). Analyzer-asymmetric lexical indexing, differential canonical/alias boosting, strict scope isolation, and precision-aware retrieval evaluation.
- **Hybrid Fusion**: Bruch et al., "An Analysis of Fusion Functions for Hybrid Retrieval" (arXiv:2210.11934, 2022). Score-aware convex combination blended with Reciprocal Rank Fusion.
- **Zep / Graphiti**: Rasmussen et al., "Zep: A Temporal Knowledge Graph Architecture for Agent Memory" (arXiv:2501.13956, 2025). Bi-temporal validity modeling (event time and ingestion/assertion time) and supersession tracking.
- **Observational Memory**: Mastra Observational Memory (2026). Three-date temporal anchoring and prompt-cache-stable context prefix ordering.
- **SimpleMem**: Liu et al., "SimpleMem: Efficient Lifelong Memory for LLM Agents" (arXiv:2601.02553, 2026). Lossless semantic compression and query-complexity-aware retrieval planning.
- **EverMemOS**: Hu et al., "EverMemOS: A Self-Organizing Memory Operating System" (arXiv:2601.02163, 2026). Episodic trace formation and scene-level consolidation.
- **TiMem**: "TiMem: Temporal-Hierarchical Memory Consolidation for Long-Horizon Conversational Agents" (arXiv:2601.02845, 2026). Temporal-hierarchical memory consolidation.
