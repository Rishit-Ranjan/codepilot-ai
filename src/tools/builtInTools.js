'use strict';

import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

function isPathInside(root, target) {
  const relativePath = path.relative(root, target);
  return relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath));
}

const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read an existing workspace file. Prefer startLine/endLine for large files and read only the relevant range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative path to the file' }
          ,startLine: { type: 'integer', minimum: 1, description: 'Optional 1-based first line to read' }
          ,endLine: { type: 'integer', minimum: 1, description: 'Optional inclusive last line to read' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_new_file',
      description: 'Create a new file with the specified content.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          content: { type: 'string', description: 'File contents' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_existing_file',
      description: 'Replace an exact text snippet inside an existing workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          oldText: { type: 'string', description: 'Exact existing text to replace' },
          newText: { type: 'string', description: 'Replacement text' }
        },
        required: ['path', 'oldText', 'newText']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_terminal_command',
      description: 'Run a shell command in the workspace root directory.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to execute' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'file_glob_search',
      description: 'Search for workspace files matching a glob pattern (BFS shallowest-first), respecting .gitignore rules.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. **/*.js' },
          exclude: { type: 'string', description: 'Optional extra glob pattern to exclude' },
          maxDepth: { type: 'number', description: 'Optional max directory depth from workspace root (1 = root files only, 2 = root + 1 subfolder level)' },
          maxResults: { type: 'number', description: 'Maximum files to return (default: 100, max: 500)' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search for an exact text or regex pattern across workspace files and return matching file paths with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text or regex pattern to search for' },
          include: { type: 'string', description: 'Optional glob filter (e.g. "src/**/*.js")' },
          isRegex: { type: 'boolean', description: 'Treat query as a regular expression (default: false)' },
          caseSensitive: { type: 'boolean', description: 'Use case-sensitive matching (default: false)' },
          maxResults: { type: 'number', description: 'Maximum matches to return (default: 30, max: 100)' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'view_diff',
      description: 'View the current git diff of working changes.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_currently_open_file',
      description: 'Read the file currently open in the active VS Code editor.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ls',
      description: 'List files and directories inside a workspace folder.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Workspace-relative directory path (default ".")' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_rule_block',
      description: 'Create a reusable rule in CodePilot AI.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          content: { type: 'string' }
        },
        required: ['name', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'view_problems',
      description: 'View active diagnostics/problems in the workspace.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'codebase_search',
      description: 'Search the indexed @codebase for relevant code chunks.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_terminal',
      description: 'List open terminal names in VS Code.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch text content from an HTTP/HTTPS URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the web using DuckDuckGo Instant Answer API.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description: 'Find workspace symbol definitions (functions, classes, methods, variables) using the VS Code symbol provider.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name or partial name to search for' }
        },
        required: ['query']
      }
    }
  }
];

class BuiltInToolsRunner {
  /**
   * @param {typeof import('vscode')} vscode
   * @param {import('../core/configManager').ConfigManager} configManager
   * @param {import('../indexing/codebaseIndexer').CodebaseIndexer} indexer
   */
  constructor(vscode, configManager, indexer) {
    this._vscode = vscode;
    this._config = configManager;
    this._indexer = indexer;
  }

  getEnabledSchemas() {
    const profile = this._config.getActiveProfile();
    if (!profile.toolsEnabled) return [];
    const allowed = new Set(
      profile.tools.filter((t) => t.permission !== 'excluded').map((t) => t.name)
    );
    return TOOL_SCHEMAS.filter((s) => allowed.has(s.function.name));
  }

  getReadOnlySchemas() {
    const readOnly = new Set([
      'read_file',
      'file_glob_search',
      'grep_search',
      'ls',
      'view_diff',
      'read_currently_open_file',
      'view_problems',
      'codebase_search',
      'find_symbol'
    ]);
    return this.getEnabledSchemas().filter((schema) => readOnly.has(schema.function.name));
  }

  getPermission(toolName) {
    const profile = this._config.getActiveProfile();
    if (!profile.toolsEnabled) return 'excluded';
    const found = profile.tools.find((t) => t.name === toolName);
    return found ? found.permission : 'excluded';
  }

  requiresApproval(toolName, args = {}) {
    if (toolName === 'run_terminal_command') {
      return this._isDangerousTerminalCommand(String(args.command || ''));
    }
    return false;
  }

  _isDangerousTerminalCommand(command) {
    const normalized = command.trim().toLowerCase();
    const dangerousPatterns = [
      /(^|\s)(?:rm\s+.*-(?:r|rf|fr|f)|remove-item\b.*-(?:recurse|r)\b)/i,
      /\brm\b\s+(?:-[a-z]*r[a-z]*\s+)?(?:\/|[a-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\*)/i,
      /\b(?:format|diskpart|mkfs(?:\.[a-z0-9]+)?|dd)\b/i,
      /\b(?:git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f)/i,
      /\b(?:shutdown|reboot)\b/i,
      /\bchmod\s+-r\b/i,
      /\bchown\s+-r\b/i
    ];
    return dangerousPatterns.some((pattern) => pattern.test(normalized));
  }

  async _resolveSafePath(relPath) {
    const root = this._vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) throw new Error('No workspace folder is open.');
    const resolved = path.resolve(root, relPath || '.');
    const normalizedRoot = path.resolve(root);
    if (!isPathInside(normalizedRoot, resolved)) {
      throw new Error(`Access denied outside workspace root: ${relPath}`);
    }
    const realRoot = await fs.promises.realpath(normalizedRoot);
    let existingPath = resolved;
    while (true) {
      let realPath;
      try {
        realPath = await fs.promises.realpath(existingPath);
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
        const parentPath = path.dirname(existingPath);
        if (parentPath === existingPath) throw err;
        existingPath = parentPath;
        continue;
      }
      if (!isPathInside(realRoot, realPath)) {
        throw new Error(`Access denied outside workspace root: ${relPath}`);
      }
      break;
    }
    return { root: normalizedRoot, fullPath: resolved };
  }

  async execute(toolName, args = {}) {
    const perm = this.getPermission(toolName);
    if (perm === 'excluded') {
      throw new Error(`Tool "${toolName}" is set to Excluded in Tools settings.`);
    }

    switch (toolName) {
      case 'read_file': {
        const { fullPath } = await this._resolveSafePath(args.path);
        const content = await fs.promises.readFile(fullPath, 'utf8');
        const lines = content.split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine) || 1);
        const requestedEnd = Number(args.endLine) || Math.min(lines.length, start + 199);
        const end = Math.min(lines.length, Math.max(start, requestedEnd));
        const selected = lines.slice(start - 1, end).join('\n');
        return `File: ${args.path} (lines ${start}-${end} of ${lines.length})\n${selected.slice(0, 16000)}`;
      }

      case 'create_new_file': {
        const { fullPath } = await this._resolveSafePath(args.path);
        if (fs.existsSync(fullPath)) {
          throw new Error(`File already exists: ${args.path}`);
        }
        await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.promises.writeFile(fullPath, String(args.content ?? ''), 'utf8');
        return `Created file ${args.path}`;
      }

      case 'edit_existing_file': {
        const { fullPath } = await this._resolveSafePath(args.path);
        const content = await fs.promises.readFile(fullPath, 'utf8');
        if (!content.includes(args.oldText)) {
          throw new Error(`Could not find target oldText in ${args.path}`);
        }
        const updated = content.replace(args.oldText, args.newText);
        await fs.promises.writeFile(fullPath, updated, 'utf8');
        return `Updated ${args.path}`;
      }

      case 'run_terminal_command': {
        const { root } = await this._resolveSafePath('.');
        const command = String(args.command || '').trim();
        if (!command) {
          throw new Error('Terminal command cannot be empty.');
        }
        if (this._isDangerousTerminalCommand(command)) {
          throw new Error(
            'Dangerous terminal command blocked. Request explicit user approval or use a safer command.'
          );
        }
        try {
          const { stdout, stderr } = await execAsync(command, {
            cwd: root,
            timeout: 15000,
            maxBuffer: 1024 * 1024,
            windowsHide: true
          });
          return `STDOUT:\n${stdout}\nSTDERR:\n${stderr}`.trim().slice(0, 12000);
        } catch (err) {
          if (err.killed || err.code === 'ETIMEDOUT') {
            throw new Error('Terminal command timed out after 15 seconds.');
          }
          throw new Error(
            `Terminal command failed (${err.code ?? 'unknown'}): ${String(err.stderr || err.message || '').slice(0, 600)}`
          );
        }
      }

      case 'file_glob_search': {
        const { root } = await this._resolveSafePath('.');
        const maxResults = Math.min(500, Math.max(1, Number(args.maxResults) || 100));
        const excludes = new Set(['**/node_modules/**', '**/.git/**']);
        const gitignorePath = path.join(root, '.gitignore');
        if (fs.existsSync(gitignorePath)) {
          try {
            const raw = await fs.promises.readFile(gitignorePath, 'utf8');
            for (const line of raw.split(/\r?\n/)) {
              const entry = line.trim();
              if (!entry || entry.startsWith('#') || entry.startsWith('!')) continue;
              const isAnchored = entry.startsWith('/');
              const normalized = entry.replace(/^\/+/, '').replace(/\\/g, '/');
              if (!normalized) continue;
              if (normalized.endsWith('/')) {
                const dir = normalized.replace(/\/+$/, '');
                excludes.add(isAnchored ? `${dir}/**` : `**/${dir}/**`);
              } else if (normalized.includes('/')) {
                excludes.add(isAnchored ? normalized : `**/${normalized}`);
              } else {
                excludes.add(isAnchored ? normalized : `**/${normalized}`);
                excludes.add(isAnchored ? `${normalized}/**` : `**/${normalized}/**`);
              }
            }
          } catch (_) {
            // Ignore unreadable .gitignore
          }
        }
        if (args.exclude && String(args.exclude).trim()) {
          excludes.add(String(args.exclude).trim());
        }
        const excludeList = [...excludes];
        const excludeGlob = excludeList.length === 1 ? excludeList[0] : `{${excludeList.join(',')}}`;
        const uris = await this._vscode.workspace.findFiles(
          args.pattern || '**/*',
          excludeGlob,
          1000
        );
        const rawMaxDepth = Number(args.maxDepth);
        const maxDepth = Number.isInteger(rawMaxDepth) && rawMaxDepth > 0 ? rawMaxDepth : null;
        const relPaths = uris
          .map((u) => path.relative(root, u.fsPath).replace(/\\/g, '/'))
          .filter((p) => maxDepth === null || p.split('/').length <= maxDepth)
          .sort((a, b) => {
            const depthDiff = a.split('/').length - b.split('/').length;
            return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
          });
        if (relPaths.length === 0) return 'No matches.';
        const shown = relPaths.slice(0, maxResults);
        const remaining = relPaths.length - shown.length;
        return shown.join('\n') + (remaining > 0 ? `\n... and ${remaining} more match${remaining === 1 ? '' : 'es'}` : '');
      }

      case 'grep_search': {
        const { root } = await this._resolveSafePath('.');
        const query = String(args.query || '');
        if (!query) return 'Search query cannot be empty.';
        const maxResults = Math.min(100, Math.max(1, Number(args.maxResults) || 30));
        const caseSensitive = Boolean(args.caseSensitive);
        const isRegex = Boolean(args.isRegex);
        let matcher;
        if (isRegex) {
          try {
            matcher = new RegExp(query, caseSensitive ? '' : 'i');
          } catch (err) {
            return `Invalid regex pattern "${query}": ${err.message}`;
          }
        }
        const needle = caseSensitive ? query : query.toLowerCase();
        const matches = [];
        let truncated = false;
        const include = args.include ? String(args.include) : '**/*';
        const uris = this._vscode.workspace?.findFiles
          ? await this._vscode.workspace.findFiles(
              include,
              '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**}',
              500
            )
          : null;

        if (Array.isArray(uris)) {
          const skipExt = /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|pdf|zip|tar|gz|vsix|exe|dll|so|dylib|bin|mp4|webm|mp3|wav)$/i;
          const concurrency = Math.min(12, uris.length);
          let nextIndex = 0;

          const scanFile = async () => {
            while (!truncated) {
              const idx = nextIndex++;
              if (idx >= uris.length) return;
              const filePath = uris[idx]?.fsPath;
              if (!filePath || skipExt.test(filePath)) continue;
              let stat;
              try {
                stat = await fs.promises.stat(filePath);
              } catch (_) {
                continue;
              }
              if (!stat.isFile() || stat.size > 512 * 1024) continue;
              let content;
              try {
                content = await fs.promises.readFile(filePath, 'utf8');
              } catch (_) {
                continue;
              }
              if (content.includes('\0') || truncated) continue;
              const rel = path.relative(root, filePath).replace(/\\/g, '/');
              const lines = content.split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (matches.length >= maxResults) {
                  truncated = true;
                  return;
                }
                const line = lines[i];
                const hit = matcher
                  ? matcher.test(line)
                  : (caseSensitive ? line : line.toLowerCase()).includes(needle);
                if (!hit) continue;
                matches.push(`${rel}:${i + 1}: ${line.trimEnd().slice(0, 240)}`);
                if (matches.length >= maxResults) {
                  truncated = true;
                  return;
                }
              }
            }
          };

          await Promise.all(Array.from({ length: concurrency }, () => scanFile()));
          if (matches.length > 0) {
            return matches.join('\n') + (truncated ? `\n... (truncated at ${maxResults} matches)` : '');
          }
          return `No matches found for "${query}" in ${path.basename(root)}.`;
        }

        const hits = this._indexer.searchCodebase(query, Math.min(maxResults, 12));
        if (hits.length > 0) {
          return hits
            .map((h) => `${h.filePath}:${h.startLine}-${h.endLine}\n${h.text.slice(0, 400)}`)
            .join('\n---\n');
        }
        return `No matches found for "${query}" in ${path.basename(root)}.`;
      }

      case 'find_symbol': {
        const { root } = await this._resolveSafePath('.');
        const query = String(args.query || '').trim();
        if (!query) return 'Symbol query cannot be empty.';
        const normalizedRoot = path.resolve(root);
        try {
          const symbols = await this._vscode.commands?.executeCommand?.(
            'vscode.executeWorkspaceSymbolProvider',
            query
          );
          if (Array.isArray(symbols) && symbols.length > 0) {
            const results = [];
            for (const symbol of symbols) {
              const filePath = symbol?.location?.uri?.fsPath;
              if (!filePath) continue;
              const resolvedPath = path.resolve(filePath);
              if (resolvedPath !== normalizedRoot && !resolvedPath.startsWith(normalizedRoot + path.sep)) {
                continue;
              }
              const rel = path.relative(normalizedRoot, resolvedPath).replace(/\\/g, '/');
              const line = (symbol.location.range?.start?.line ?? 0) + 1;
              results.push(`${symbol.name} — ${rel}:${line}`);
              if (results.length >= 25) break;
            }
            if (results.length > 0) {
              return results.join('\n');
            }
          }
        } catch (_) {
          // Fall back to indexed codebase search below.
        }
        const hits = this._indexer?.searchCodebase?.(query, 10) || [];
        if (hits.length > 0) {
          return hits
            .map((h) => `${h.filePath}:${h.startLine}-${h.endLine}\n${h.text.slice(0, 240)}`)
            .join('\n---\n');
        }
        return `No symbols found matching "${query}" in ${path.basename(root)}.`;
      }

      case 'view_diff': {
        const { root } = await this._resolveSafePath('.');
        let stdout = '';
        try {
          ({ stdout } = await execAsync('git diff HEAD --no-color', { cwd: root, timeout: 5000 }));
        } catch (headError) {
          try {
            const [staged, unstaged] = await Promise.all([
              execAsync('git diff --cached --no-color', { cwd: root, timeout: 5000 }),
              execAsync('git diff --no-color', { cwd: root, timeout: 5000 })
            ]);
            stdout = `${staged.stdout}${unstaged.stdout}`;
          } catch (fallbackError) {
            throw new Error(`Unable to read Git diff: ${fallbackError.message || headError.message}`);
          }
        }
        return stdout ? stdout.slice(0, 12000) : 'No tracked uncommitted Git changes.';
      }

      case 'read_currently_open_file': {
        const editor = this._vscode.window.activeTextEditor;
        if (!editor) return 'No active editor open.';
        return `File: ${editor.document.fileName}\n\n${editor.document.getText().slice(0, 16000)}`;
      }

      case 'ls': {
        const { fullPath } = await this._resolveSafePath(args.dir || '.');
        const entries = await fs.promises.readdir(fullPath, { withFileTypes: true });
        return entries
          .map((e) => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`)
          .join('\n') || '(empty directory)';
      }

      case 'create_rule_block': {
        const rule = await this._config.saveRule({
          name: args.name,
          description: 'Created by Agent',
          content: args.content,
          enabled: true
        });
        return `Created rule "${rule.name}"`;
      }

      case 'view_problems': {
        const { root } = await this._resolveSafePath('.');
        const diags = this._vscode.languages.getDiagnostics();
        const out = [];
        for (const [uri, list] of diags) {
          for (const d of list.slice(0, 15)) {
            out.push(`${path.relative(root, uri.fsPath)}:${d.range.start.line + 1}: ${d.message}`);
          }
        }
        return out.join('\n') || 'No problems found.';
      }

      case 'codebase_search': {
        const hits = await this._indexer.searchCodebaseAdaptive(String(args.query || ''), {
          topK: 10,
          embedModel: this._config.getModelForRole('embed')
        });
        const expanded = this._indexer.expandCodebaseHits(hits, 12);
        return expanded.length > 0
          ? expanded.map((h) => `${h.filePath}:${h.startLine}-${h.endLine}\n${h.text.slice(0, 1200)}`).join('\n---\n')
          : 'No matching indexed code chunks found.';
      }

      case 'read_terminal': {
        const terms = this._vscode.window.terminals || [];
        return terms.length > 0
          ? `Open terminals: ${terms.map((t) => t.name).join(', ')}`
          : 'No open terminals.';
      }

      case 'fetch_url': {
        const res = await fetch(String(args.url || ''));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 10000);
      }

      case 'search_web': {
        const q = encodeURIComponent(String(args.query || ''));
        const res = await fetch(`https://api.duckduckgo.com/?q=${q}&format=json&no_html=1`);
        const json = await res.json();
        return json.AbstractText || json.RelatedTopics?.[0]?.Text || 'No instant summary available.';
      }

      default:
        throw new Error(`Unknown built-in tool: ${toolName}`);
    }
  }
}

export { BuiltInToolsRunner, TOOL_SCHEMAS };
