'use strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash } from 'node:crypto';

const MAX_TOOL_RESULT_LENGTH = 48000;

class McpClientManager {
  constructor(secretManager) {
    this._secrets = secretManager;
    this._servers = new Map();
    this._syncQueue = Promise.resolve();
    this._disposed = false;
  }

  sync(serverConfigs, { reconnect = false } = {}) {
    if (this._disposed) return Promise.reject(new Error('MCP client manager has been disposed.'));
    const operation = this._syncQueue
      .catch(() => {})
      .then(() => this._sync(serverConfigs, reconnect));
    this._syncQueue = operation;
    return operation;
  }

  async _sync(serverConfigs, reconnect) {
    const configured = Array.isArray(serverConfigs) ? serverConfigs : [];
    const enabled = new Map(
      configured
        .filter((server) => server.enabled !== false && typeof server.id === 'string')
        .map((server) => [server.id, server])
    );

    for (const [serverId, current] of this._servers) {
      const desired = enabled.get(serverId);
      if (!desired || reconnect || current.status === 'error' ||
          current.status === 'disconnected' || configFingerprint(desired) !== current.fingerprint) {
        await this._closeServer(current);
        this._servers.delete(serverId);
      }
    }

    for (const [serverId, config] of enabled) {
      if (this._servers.has(serverId)) continue;
      const entry = {
        config,
        fingerprint: configFingerprint(config),
        status: 'connecting',
        error: '',
        client: null,
        transport: null,
        tools: []
      };
      this._servers.set(serverId, entry);
      try {
        await this._connectServer(entry);
      } catch (error) {
        entry.status = 'error';
        entry.error = error.message || 'MCP server connection failed.';
        await this._closeServer(entry);
      }
    }
    return this.getServerStatus(configured);
  }

  async _connectServer(entry) {
    const { config } = entry;
    let transport;
    if (config.transport === 'stdio') {
      const envText = await this._secrets.getApiKey(config.secretKeyId);
      let env = {};
      if (envText) {
        try {
          env = JSON.parse(envText);
        } catch (error) {
          throw new Error(`MCP server "${config.name}" has invalid stored environment variables: ${error.message}`);
        }
      }
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: { ...process.env, ...env },
        cwd: config.cwd || undefined,
        stderr: 'ignore'
      });
    } else if (config.transport === 'streamable-http') {
      const token = await this._secrets.getApiKey(config.secretKeyId);
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers }
      });
    } else {
      throw new Error(`Unsupported MCP transport "${config.transport}".`);
    }

    const client = new Client(
      { name: 'codepilot-ai', version: '1.2.1' },
      { capabilities: {} }
    );
    entry.transport = transport;
    entry.client = client;
    transport.onerror = (error) => {
      entry.error = error.message || 'MCP transport error.';
      entry.status = 'error';
    };
    transport.onclose = () => {
      if (entry.status === 'connected') entry.status = 'disconnected';
    };

    try {
      await client.connect(transport);
      entry.tools = await this._listTools(client);
      entry.status = 'connected';
      entry.error = '';
    } catch (error) {
      await this._closeServer(entry);
      throw error;
    }
  }

  async _listTools(client) {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      if (!Array.isArray(result.tools)) throw new Error('MCP server returned an invalid tool list.');
      tools.push(...result.tools);
      if (tools.length > 512) throw new Error('MCP server exposes more than the supported limit of 512 tools.');
      if (!result.nextCursor) return tools;
      cursor = result.nextCursor;
    }
    throw new Error('MCP server tool list exceeded the 20-page limit.');
  }

  getToolDefinitions() {
    const definitions = [];
    for (const entry of this._servers.values()) {
      if (entry.status !== 'connected') continue;
      for (const tool of entry.tools) {
        const name = mcpToolName(entry.config.id, tool.name);
        definitions.push({
          type: 'function',
          function: {
            name,
            description: `[MCP: ${entry.config.name}] ${tool.description || tool.name}`.slice(0, 1000),
            parameters: tool.inputSchema
          }
        });
      }
    }
    return definitions;
  }

  getTool(name) {
    for (const entry of this._servers.values()) {
      if (entry.status !== 'connected') continue;
      const tool = entry.tools.find(
        (candidate) => mcpToolName(entry.config.id, candidate.name) === name
      );
      if (tool) {
        return {
          entry,
          client: entry.client,
          name: tool.name,
          displayName: `${entry.config.name}: ${tool.name}`
        };
      }
    }
    return null;
  }

  async callTool(name, args, approvedTool) {
    const tool = this.getTool(name);
    if (!tool || (approvedTool && tool.entry !== approvedTool.entry)) {
      throw new Error(`MCP tool "${name}" changed or disconnected before it could run.`);
    }
    const result = await tool.client.callTool({ name: tool.name, arguments: args });
    const output = formatToolResult(result);
    return output.length > MAX_TOOL_RESULT_LENGTH
      ? `${output.slice(0, MAX_TOOL_RESULT_LENGTH)}\n[Tool output truncated at ${MAX_TOOL_RESULT_LENGTH} characters.]`
      : output;
  }

  getServerStatus(serverConfigs = []) {
    const configured = new Map(
      serverConfigs.filter((server) => typeof server.id === 'string').map((server) => [server.id, server])
    );
    return [...configured.values()].map((server) => {
      const state = this._servers.get(server.id);
      return {
        id: server.id,
        name: server.name,
        transport: server.transport,
        enabled: server.enabled !== false,
        status: server.enabled === false ? 'disabled' : state?.status || 'not connected',
        error: state?.error || '',
        toolCount: state?.tools.length || 0,
        hasSecret: Boolean(server.hasSecret)
      };
    });
  }

  async _closeServer(entry) {
    try {
      if (entry.client) await entry.client.close();
      else if (entry.transport) await entry.transport.close();
    } catch (error) {
      entry.error = entry.error || `Could not close MCP connection: ${error.message}`;
    }
    entry.client = null;
    entry.transport = null;
    entry.tools = [];
  }

  async dispose() {
    this._disposed = true;
    await this._syncQueue.catch(() => {});
    await Promise.all([...this._servers.values()].map((entry) => this._closeServer(entry)));
    this._servers.clear();
  }
}

function configFingerprint(config) {
  return JSON.stringify({
    name: config.name,
    transport: config.transport,
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    url: config.url,
    secretKeyId: config.secretKeyId
  });
}

function mcpToolName(serverId, toolName) {
  const safeServerId = String(serverId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 12);
  const safeToolName = String(toolName).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 31);
  const hash = createHash('sha256').update(`${serverId}\0${toolName}`).digest('hex').slice(0, 12);
  return `mcp_${safeServerId}_${safeToolName}_${hash}`;
}

function formatToolResult(result) {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const content = blocks.map((block) => {
    if (block.type === 'text') return block.text;
    if (block.type === 'resource') return block.resource?.text || '[Embedded resource returned]';
    if (block.type === 'image') return '[Image content returned by MCP tool]';
    return `[${block.type || 'unknown'} content returned by MCP tool]`;
  }).filter(Boolean).join('\n');
  const output = content || '[MCP tool returned no text content]';
  return result.isError ? `MCP tool reported an error:\n${output}` : output;
}

export { McpClientManager, formatToolResult, mcpToolName };
