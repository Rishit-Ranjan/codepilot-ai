# Adaptive codebase retrieval implementation plan

## Scope

Complete the existing `@codebase` retrieval path without changing the public attachment API:

1. Add async query-embedding support with BM25 fallback.
2. Build lightweight dependency/related-function expansion from indexed source text and include adjacent chunks.
3. Add configurable token-budget selection for retrieved context, with safe defaults and deterministic truncation.
4. Preserve optional reranking and model generation behavior.

## Files

- `src/indexing/codebaseIndexer.js`: retain chunk metadata needed for expansion, expose async semantic search and related-chunk expansion.
- `src/context/contextProviders.js`: call embedding search, expand results, and assemble codebase context under a token budget.
- `src/core/configManager.js`: add indexing retrieval settings and validation/defaults.
- `test/runTests.js`: cover embedding query flow, expansion, filtering, and token-budget behavior.

## Design

Use the configured Embed role when available; generate one query vector and pass it to the existing BM25/cosine scorer. If embedding fails or is unavailable, use BM25. Expand each selected hit by matching symbols/imports/requires against indexed chunks and by adding neighboring chunks from the same file, while deduplicating and retaining relevance ordering. Assemble only complete chunks that fit the configured approximate token budget, then truncate a single oversized chunk as a final fallback. Keep reranking before expansion and use the configured Rerank role when available.

## Verification

Run the existing Node test suite, including new unit-level assertions for the indexer and context provider. Confirm the default path still works without an embedding model and that configured budgets prevent oversized `@codebase` prompt blocks.
