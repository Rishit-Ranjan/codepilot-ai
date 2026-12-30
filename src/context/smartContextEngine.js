'use strict';

import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';

const IMPORT_EXTS = ['', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '/index.js', '/index.ts'];

/**
 * Extract lightweight structural intelligence (imports, exports, functions/classes)
 * from a source file without external AST dependencies.
 * @param {string} content
 * @returns {{ imports: string[], exports: string[], symbols: string[] }}
 */
export function extractFileIntelligence(content) {
  const text = String(content || '');
  const imports = new Set();
  const exports = new Set();
  const symbols = new Set();

  // JS/TS ESM imports & re-exports
  for (const m of text.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    if (m[1]) imports.add(m[1]);
  }
  // CommonJS require()
  for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (m[1]) imports.add(m[1]);
  }
  // Python relative imports
  for (const m of text.matchAll(/^\s*from\s+(\.+[\w.]*)\s+import\s+/gm)) {
    if (m[1]) imports.add(m[1]);
  }

  // Exported declarations
  for (const m of text.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    if (m[1]) exports.add(m[1]);
  }

  // Top-level / named functions and classes (JS/TS/Python)
  for (const m of text.matchAll(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) {
    if (m[1]) symbols.add(m[1]);
  }
  for (const m of text.matchAll(/^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)\b/gm)) {
    if (m[1]) symbols.add(m[1]);
  }
  for (const m of text.matchAll(/^\s*def\s+([A-Za-z_][\w]*)\s*\(/gm)) {
    if (m[1]) symbols.add(m[1]);
  }

  return {
    imports: [...imports].slice(0, 12),
    exports: [...exports].slice(0, 12),
    symbols: [...symbols].slice(0, 16)
  };
}

/**
 * Safely resolve a relative import specifier to a workspace-relative file path.
 * @param {string} fromRelPath
 * @param {string} specifier
 * @param {string} workspaceRoot
 * @returns {string | null}
 */
function resolveLocalImport(fromRelPath, specifier, workspaceRoot) {
  if (!workspaceRoot || !specifier || !specifier.startsWith('.')) return null;
  const normalizedRoot = resolve(workspaceRoot);
  const fromDir = dirname(resolve(normalizedRoot, fromRelPath));
  const baseTarget = resolve(fromDir, specifier);
  for (const ext of IMPORT_EXTS) {
    const candidate = `${baseTarget}${ext}`;
    if (!candidate.startsWith(normalizedRoot)) continue;
    if (existsSync(candidate)) {
      return relative(normalizedRoot, candidate).replace(/\\/g, '/');
    }
  }
  return null;
}

/**
 * Rough token estimate (~4 characters per token for code/prose).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/**
 * Create a fresh Smart Context state object tracking working memory,
 * token budget, and eviction sets for a single task.
 * @param {Object} [options]
 * @param {number} [options.tokenBudget=8192]
 * @param {number} [options.reservedOutputTokens=1500]
 * @param {number} [options.maxFilesPerBatch=5]
 * @param {number} [options.maxIterations=4]
 */
export function createContextState(options = {}) {
  const tokenBudget = Number(options.tokenBudget) > 0 ? Number(options.tokenBudget) : 8192;
  const reservedOutputTokens = Number(options.reservedOutputTokens) >= 0
    ? Number(options.reservedOutputTokens)
    : Math.min(1500, Math.floor(tokenBudget * 0.25));

  const rawMaxDepth = Number(options.maxDepth);
  return {
    tokenBudget,
    reservedOutputTokens,
    maxFilesPerBatch: Number(options.maxFilesPerBatch) > 0 ? Number(options.maxFilesPerBatch) : 5,
    maxIterations: Number(options.maxIterations) > 0 ? Number(options.maxIterations) : 4,
    maxDepth: Number.isInteger(rawMaxDepth) && rawMaxDepth >= 0 ? rawMaxDepth : Infinity,
    activeFiles: [],
    relevantFindings: [],
    investigatedFiles: new Set(),
    discardedFiles: new Set(),
    pendingFiles: [],
    iterations: 0
  };
}

/**
 * Calculate how many tokens remain for active file snippets.
 * @param {ReturnType<typeof createContextState>} state
 * @param {number} [systemOverhead=600]
 * @returns {number}
 */
function getAvailableSnippetBudget(state, systemOverhead = 600) {
  const findingsText = state.relevantFindings
    .map((f) => `- ${f.file}:${f.startLine}-${f.endLine} ${f.summary || ''}`)
    .join('\n');
  const used = systemOverhead + state.reservedOutputTokens + estimateTokens(findingsText);
  return Math.max(512, state.tokenBudget - used);
}

/**
 * Select the next batch of unvisited candidates that fit within both
 * maxFilesPerBatch and the remaining token budget.
 * @param {ReturnType<typeof createContextState>} state
 * @returns {Array<Object>}
 */
function takeNextBatch(state) {
  const budget = getAvailableSnippetBudget(state);
  const batch = [];
  let usedTokens = 0;

  while (state.pendingFiles.length > 0 && batch.length < state.maxFilesPerBatch) {
    const candidate = state.pendingFiles.shift();
    if (!candidate || !candidate.filePath || state.investigatedFiles.has(candidate.filePath)) {
      continue;
    }
    const depth = Number.isFinite(candidate.depth) ? candidate.depth : 0;
    if (depth > state.maxDepth) {
      continue;
    }
    const cost = estimateTokens(candidate.content || '') + 32;
    if (batch.length > 0 && usedTokens + cost > budget) {
      // Put back so the next iteration can evaluate it after eviction.
      state.pendingFiles.unshift(candidate);
      break;
    }
    batch.push(candidate);
    usedTokens += cost;
    state.investigatedFiles.add(candidate.filePath);
  }

  return batch;
}

/**
 * Parse a JSON evaluation response from the exploration model.
 * Falls back safely if the model wraps JSON in markdown fences or prose.
 * @param {string} raw
 * @returns {{ relevant: Array<{ file: string, summary?: string }>, needMore?: boolean } | null}
 */
function parseEvaluationJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || !Array.isArray(parsed.relevant)) return null;
    return {
      relevant: parsed.relevant
        .filter((item) => item && typeof item.file === 'string' && item.file.trim())
        .map((item) => ({
          file: item.file.trim(),
          summary: typeof item.summary === 'string' ? item.summary.trim() : ''
        })),
      needMore: typeof parsed.needMore === 'boolean' ? parsed.needMore : undefined
    };
  } catch {
    return null;
  }
}

/**
 * CodePilot Smart Context Engine.
 *
 * Progressively retrieves relevant workspace files within the active model's
 * token budget, keeps compact findings across iterations, discards irrelevant
 * files, and reloads fresh file contents before sending context to the coding model.
 */
export class SmartContextEngine {
  /**
   * @param {import('../indexing/codebaseIndexer').CodebaseIndexer} indexer
   */
  constructor(indexer) {
    this._indexer = indexer;
    this._cache = new Map(); // cacheKey -> { state, contextText, summary }
    this._maxCacheEntries = 20;
  }

  _getCacheKey(query, workspaceRoot) {
    const normalizedQuery = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const version = this._indexer?.getStatus?.()?.lastIndexedAt || 0;
    return `${workspaceRoot || ''}::${version}::${normalizedQuery}`;
  }

  /**
   * Progressively explore the indexed workspace for a user query.
   *
   * @param {Object} opts
   * @param {string} opts.query
   * @param {string} opts.workspaceRoot
   * @param {Object} [opts.modelConfig] - Exploration model config (uses its completionOptions.contextLength)
   * @param {Object} [opts.embedModel] - Optional embedding model config for hybrid search
   * @param {import('../llm/llmClient').LLMClient} [opts.llmClient] - Optional LLM client for model-guided evaluation
   * @param {number} [opts.maxCandidates=24]
   * @param {number} [opts.maxFilesPerBatch=5]
   * @param {number} [opts.maxIterations=4]
   * @param {AbortSignal} [opts.signal]
   * @returns {Promise<{ state: ReturnType<typeof createContextState>, contextText: string, summary: Object }>}
   */
  async explore({
    query,
    workspaceRoot,
    modelConfig = null,
    embedModel = null,
    llmClient = null,
    maxCandidates = 24,
    maxFilesPerBatch = 5,
    maxIterations = 4,
    signal
  }) {
    const tokenBudget = Number(modelConfig?.completionOptions?.contextLength) > 0
      ? Number(modelConfig.completionOptions.contextLength)
      : 8192;

    const state = createContextState({
      tokenBudget,
      maxFilesPerBatch,
      maxIterations,
      maxDepth: options.maxDepth
    });

    if (!this._indexer || !query || !query.trim()) {
      return { state, contextText: '', summary: this.getSummary(state) };
    }

    const cacheKey = this._getCacheKey(query, workspaceRoot);
    if (!llmClient && this._cache.has(cacheKey)) {
      return this._cache.get(cacheKey);
    }

    // Rank candidates using the existing BM25 + embedding adaptive search.
    const hits = typeof this._indexer.searchCodebaseAdaptive === 'function'
      ? await this._indexer.searchCodebaseAdaptive(query, {
        topK: maxCandidates,
        embedModel,
        signal
      })
      : this._indexer.searchCodebase(query, maxCandidates);

    // BFS queue: seed initial candidates at depth 0.
    state.pendingFiles = Array.isArray(hits)
      ? hits.map((hit) => ({ ...hit, depth: Number.isFinite(hit.depth) ? hit.depth : 0 }))
      : [];

    while (state.pendingFiles.length > 0 && state.iterations < state.maxIterations) {
      if (signal?.aborted) break;
      const batch = takeNextBatch(state);
      if (batch.length === 0) break;

      state.iterations++;
      state.activeFiles = batch;

      let evaluation = null;
      if (llmClient && modelConfig) {
        evaluation = await this._evaluateBatchWithModel({
          query,
          batch,
          state,
          llmClient,
          modelConfig,
          signal
        });
      }

      if (evaluation) {
        const relevantPaths = new Set(evaluation.relevant.map((r) => r.file));
        for (const item of batch) {
          const match = evaluation.relevant.find(
            (r) => r.file === item.filePath || item.filePath.endsWith(r.file) || r.file.endsWith(item.filePath)
          );
          if (match || relevantPaths.has(item.filePath)) {
            state.relevantFindings.push({
              file: item.filePath,
              startLine: item.startLine || 1,
              endLine: item.endLine || 1,
              symbols: Array.isArray(item.symbols) ? item.symbols : [],
              score: item.score || 0,
              summary: match?.summary || ''
            });
          } else {
            state.discardedFiles.add(item.filePath);
          }
        }
        // Evict raw batch contents before next iteration.
        state.activeFiles = [];
        if (evaluation.needMore === false && state.relevantFindings.length > 0) {
          break;
        }
      } else {
        // Deterministic fallback: keep high-scoring hits and discard the rest.
        const threshold = batch[0]?.score ? batch[0].score * 0.45 : 0;
        for (const item of batch) {
          if ((item.score || 0) >= threshold && state.relevantFindings.length < maxFilesPerBatch) {
            state.relevantFindings.push({
              file: item.filePath,
              startLine: item.startLine || 1,
              endLine: item.endLine || 1,
              symbols: Array.isArray(item.symbols) ? item.symbols : [],
              score: item.score || 0,
              summary: ''
            });
          } else {
            state.discardedFiles.add(item.filePath);
          }
        }
        state.activeFiles = [];
        if (state.relevantFindings.length >= maxFilesPerBatch) {
          break;
        }
      }
    }

    // Phase 3: Follow direct local imports from the top relevant findings
    // so the model sees how the selected files are wired together.
    if (workspaceRoot && state.relevantFindings.length > 0) {
      const existing = new Set(state.relevantFindings.map((f) => f.file.replace(/\\/g, '/')));
      const followLimit = 3;
      let added = 0;

      for (const finding of [...state.relevantFindings]) {
        if (added >= followLimit || signal?.aborted) break;
        try {
          const absPath = join(workspaceRoot, finding.file);
          const raw = await readFile(absPath, 'utf8');
          const intel = extractFileIntelligence(raw);
          finding.intel = intel;

          for (const spec of intel.imports) {
            if (added >= followLimit) break;
            const resolved = resolveLocalImport(finding.file, spec, workspaceRoot);
            if (!resolved || existing.has(resolved)) continue;
            existing.add(resolved);
            state.relevantFindings.push({
              file: resolved,
              startLine: 1,
              endLine: 45,
              symbols: [],
              score: (finding.score || 0) * 0.5,
              summary: `Imported by ${finding.file}`
            });
            added += 1;
          }
        } catch {
          // Skip unreadable files gracefully.
        }
      }
    }

    const contextText = await this.buildFinalContext(state, workspaceRoot);
    const result = {
      state,
      contextText,
      summary: this.getSummary(state)
    };
    if (!llmClient && contextText) {
      if (this._cache.size >= this._maxCacheEntries) {
        const oldestKey = this._cache.keys().next().value;
        this._cache.delete(oldestKey);
      }
      this._cache.set(cacheKey, result);
    }
    return result;
  }

  /**
   * Ask the exploration model to judge which files in the current batch
   * are relevant to the task and whether more files should be inspected.
   */
  async _evaluateBatchWithModel({ query, batch, state, llmClient, modelConfig, signal }) {
    const snippets = batch.map((item) => {
      const header = `FILE: ${item.filePath} (lines ${item.startLine || 1}-${item.endLine || 1})`;
      return `${header}\n\`\`\`\n${String(item.content || '').slice(0, 3000)}\n\`\`\``;
    }).join('\n\n');

    const priorFindings = state.relevantFindings.length > 0
      ? state.relevantFindings.map((f) => `- ${f.file}: ${f.summary || 'relevant'}`).join('\n')
      : 'None yet.';

    const messages = [
      {
        role: 'system',
        content: [
          'You are a fast code exploration assistant.',
          'Inspect the candidate file snippets and identify ONLY the files needed to answer or edit for the user request.',
          'Respond with STRICT JSON only: {"relevant":[{"file":"path","summary":"short reason"}],"needMore":true|false}.'
        ].join(' ')
      },
      {
        role: 'user',
        content: `Task: ${query}\n\nPrior findings:\n${priorFindings}\n\nCandidate files:\n${snippets}`
      }
    ];

    try {
      const result = await llmClient.chat({
        modelConfig,
        messages,
        stream: false,
        temperature: 0,
        maxTokens: 400,
        signal
      });
      return parseEvaluationJson(result?.content || '');
    } catch {
      return null;
    }
  }

  /**
   * Reload fresh original snippets from disk for all verified relevant findings,
   * formatted as a compact context block for the coding model.
   *
   * @param {ReturnType<typeof createContextState>} state
   * @param {string} workspaceRoot
   * @returns {Promise<string>}
   */
  async buildFinalContext(state, workspaceRoot) {
    if (!state.relevantFindings.length) return '';

    const sections = [];
    const seenRanges = new Set();
    let usedTokens = 0;
    const budget = getAvailableSnippetBudget(state, 400);

    for (const finding of state.relevantFindings) {
      const rangeKey = `${finding.file}:${finding.startLine || 1}-${finding.endLine || 1}`;
      if (seenRanges.has(rangeKey)) continue;
      seenRanges.add(rangeKey);
      let snippet = '';
      let intel = finding.intel || null;
      if (workspaceRoot) {
        try {
          const absPath = join(workspaceRoot, finding.file);
          const raw = await readFile(absPath, 'utf8');
          if (!intel) intel = extractFileIntelligence(raw);
          const lines = raw.split(/\r?\n/);
          const start = Math.max(0, (finding.startLine || 1) - 1);
          const end = Math.min(lines.length, finding.endLine || lines.length);
          snippet = lines.slice(start, end).join('\n');
        } catch {
          snippet = '';
        }
      }

      const metaParts = [];
      if (intel?.exports?.length) metaParts.push(`Exports: ${intel.exports.join(', ')}`);
      if (intel?.symbols?.length) metaParts.push(`Symbols: ${intel.symbols.join(', ')}`);
      const localImports = (intel?.imports || []).filter((s) => s.startsWith('.'));
      if (localImports.length) metaParts.push(`Imports: ${localImports.join(', ')}`);
      const metaLine = metaParts.length ? `${metaParts.join(' | ')}\n` : '';

      const header = `### ${finding.file}:${finding.startLine}-${finding.endLine}${finding.summary ? ` — ${finding.summary}` : ''}`;
      const block = snippet ? `${header}\n${metaLine}\`\`\`\n${snippet}\n\`\`\`` : `${header}${metaLine ? `\n${metaLine}` : ''}`;
      const cost = estimateTokens(block);
      if (sections.length > 0 && usedTokens + cost > budget) {
        break;
      }
      sections.push(block);
      usedTokens += cost;
    }

    return sections.join('\n\n');
  }

  /**
   * Return compact telemetry for logging or UI display.
   * @param {ReturnType<typeof createContextState>} state
   */
  getSummary(state) {
    return {
      iterations: state.iterations,
      tokenBudget: state.tokenBudget,
      inspectedCount: state.investigatedFiles.size,
      relevantCount: state.relevantFindings.length,
      discardedCount: state.discardedFiles.size,
      remainingCandidates: state.pendingFiles.length
    };
  }
}
