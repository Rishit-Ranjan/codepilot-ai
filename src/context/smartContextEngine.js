'use strict';

import { readFile } from 'fs/promises';
import { join } from 'path';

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

  return {
    tokenBudget,
    reservedOutputTokens,
    maxFilesPerBatch: Number(options.maxFilesPerBatch) > 0 ? Number(options.maxFilesPerBatch) : 5,
    maxIterations: Number(options.maxIterations) > 0 ? Number(options.maxIterations) : 4,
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
      maxIterations
    });

    if (!this._indexer || !query || !query.trim()) {
      return { state, contextText: '', summary: this.getSummary(state) };
    }

    // Rank candidates using the existing BM25 + embedding adaptive search.
    const hits = typeof this._indexer.searchCodebaseAdaptive === 'function'
      ? await this._indexer.searchCodebaseAdaptive(query, {
        topK: maxCandidates,
        embedModel,
        signal
      })
      : this._indexer.searchCodebase(query, maxCandidates);

    state.pendingFiles = Array.isArray(hits) ? [...hits] : [];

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

    const contextText = await this.buildFinalContext(state, workspaceRoot);
    return {
      state,
      contextText,
      summary: this.getSummary(state)
    };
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
    let usedTokens = 0;
    const budget = getAvailableSnippetBudget(state, 400);

    for (const finding of state.relevantFindings) {
      let snippet = '';
      if (workspaceRoot) {
        try {
          const absPath = join(workspaceRoot, finding.file);
          const raw = await readFile(absPath, 'utf8');
          const lines = raw.split(/\r?\n/);
          const start = Math.max(0, (finding.startLine || 1) - 1);
          const end = Math.min(lines.length, finding.endLine || lines.length);
          snippet = lines.slice(start, end).join('\n');
        } catch {
          snippet = '';
        }
      }

      const header = `### ${finding.file}:${finding.startLine}-${finding.endLine}${finding.summary ? ` — ${finding.summary}` : ''}`;
      const block = snippet ? `${header}\n\`\`\`\n${snippet}\n\`\`\`` : header;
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
