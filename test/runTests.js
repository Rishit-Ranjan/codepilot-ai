'use strict';

import assert from 'assert';
import fs from 'fs';
import { createServer } from 'node:http';
import os from 'os';
import path from 'path';

import { SecretManager } from '../src/core/secretManager.js';
import { ConfigManager, DEFAULT_BUILTIN_TOOLS, sanitizeMcpServer } from '../src/core/configManager.js';
import { SessionManager } from '../src/core/sessionManager.js';
import { CodebaseIndexer } from '../src/indexing/codebaseIndexer.js';
import { LLMClient } from '../src/llm/llmClient.js';
import { BuiltInToolsRunner } from '../src/tools/builtInTools.js';
import { SmartContextEngine } from '../src/context/smartContextEngine.js';
import {
  SidebarProvider,
  validateImageAttachments,
  validateVideoAttachments
} from '../src/webview/sidebarProvider.js';
import { ContextProviderService } from '../src/context/contextProviders.js';
import { buildCliInput, buildCliInvocation, formatCliError, getAssistantText, getSessionId } from '../src/cli/cliManager.js';
import { CliSessionManager } from '../src/cli/cliSessionManager.js';
import { McpClientManager, formatToolResult, mcpToolName } from '../src/mcp/mcpClientManager.js';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

function createMockSecretStorage() {
  const store = new Map();
  return {
    async get(k) { return store.get(k); },
    async store(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
    _raw: store
  };
}

function createMockMemento() {
  const data = new Map();
  return {
    get(k) { return data.get(k); },
    async update(k, v) { data.set(k, v); },
    _raw: data
  };
}

async function testMcpApprovalRouting() {
  const session = { id: 'mcp-approval-session', messages: [] };
  const toolName = mcpToolName('approval-test', 'read_data');
  let callCount = 0;
  let permissionChecks = 0;
  let approvalDecision = false;
  const approvals = [];
  const provider = Object.create(SidebarProvider.prototype);
  provider._mode = 'agent';
  provider._pendingApprovals = new Map();
  provider._sessions = {
    async getActiveSession() { return session; },
    async appendMessage(_sessionId, message) { session.messages.push(message); }
  };
  provider._config = {
    getModelForRole: () => ({ title: 'Test model' }),
    getActiveProfile: () => ({
      mcpServers: [],
      rules: [],
      skills: [],
      settings: { streamResponses: true, temperature: 0.2, maxTokens: 128 }
    })
  };
  provider._vscode = { workspace: { workspaceFolders: [] } };
  provider._contextProviders = { async resolveAttachments() { return []; } };
  provider._contextProviders = { resolveAttachments: async () => [] };
  provider._tools = {
    getEnabledSchemas: () => [],
    getPermission: () => {
      permissionChecks += 1;
      return 'automatic';
    },
    async execute() {
      throw new Error('MCP tool must not be sent to built-in tools.');
    }
  };
  provider._mcp = {
    async sync() {},
    getToolDefinitions: () => [{
      type: 'function',
      function: { name: toolName, description: 'Read data', parameters: { type: 'object', properties: {} } }
    }],
    getTool: (name) => name === toolName ? { displayName: 'Trusted server: read_data' } : null,
    async callTool() {
      callCount += 1;
      return 'MCP output';
    }
  };
  provider.postMessage = () => {};
  provider.pushFullState = async () => {};
  provider._requestToolApproval = async (_messageId, toolCall) => {
    approvals.push(toolCall.name);
    return approvalDecision;
  };

  for (const decision of [false, true]) {
    approvalDecision = decision;
    let modelCalls = 0;
    provider._llm = {
      async chat(options) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: '',
            toolCalls: [{ id: `mcp-call-${decision}`, name: toolName, arguments: { key: 'value' } }]
          };
        }
        if (decision) {
          assert.ok(options.messages.some((message) => message.role === 'tool' && message.content === 'MCP output'));
        }
        options.onToken('Finished');
        return { content: 'Finished', toolCalls: [] };
      }
    };
    await provider._runChatTurn({ text: 'Use the MCP tool', attachments: [], mode: 'agent' });
  }

  assert.deepStrictEqual(approvals, ['Trusted server: read_data', 'Trusted server: read_data']);
  assert.strictEqual(permissionChecks, 0, 'MCP approval must not depend on built-in tool permissions');
  assert.strictEqual(callCount, 1, 'Denied MCP calls must not execute');

  provider._mode = 'agent';
  provider._sessionSmartContext = new Map();
  provider._saveTurnCheckpoint = () => null;
  provider.triggerReindex = async () => {};
  const lsSchema = {
    type: 'function',
    function: { name: 'ls', description: 'List workspace files', parameters: { type: 'object', properties: {} } }
  };
  provider._tools.getEnabledSchemas = () => [lsSchema];
  provider._tools.getReadOnlySchemas = () => [lsSchema];
  provider._tools.execute = async () => '[file] package.json\n[dir] src';
  let listFilesModelCalls = 0;
  provider._llm = {
    async chat() {
      listFilesModelCalls += 1;
      if (listFilesModelCalls === 1) {
        return { content: '', toolCalls: [{ id: 'list-files', name: 'ls', arguments: {} }] };
      }
      return { content: '', toolCalls: [] };
    }
  };
  await provider._runChatTurn({
    text: 'list the files you can see in this workspace',
    attachments: [{ provider: 'codebase', label: 'Codebase' }],
    mode: 'agent'
  });
  const fileListingReply = session.messages.filter((message) => message.role === 'assistant').slice(-1)[0];
  assert.match(fileListingReply.content, /\[file\] package\.json/);
  assert.match(fileListingReply.content, /\[dir\] src/);

  provider._mode = 'chat';
  const requestedSchemas = ['grep_search', 'find_symbol', 'file_glob_search', 'ls'].map((name) => ({
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties: {} } }
  }));
  provider._tools.getReadOnlySchemas = () => requestedSchemas;
  let startedToolCount = 0;
  let resolveAllToolsStarted;
  const allToolsStarted = new Promise((resolve) => {
    resolveAllToolsStarted = resolve;
  });
  provider._tools.execute = async (name) => {
    startedToolCount += 1;
    if (startedToolCount === 3) resolveAllToolsStarted();
    await allToolsStarted;
    return `${name} result`;
  };
  let chatToolRequestCount = 0;
  let schemasSentToChat;
  provider._llm = {
    async chat(options) {
      chatToolRequestCount += 1;
      if (chatToolRequestCount === 1) {
        schemasSentToChat = options.tools;
        return {
          content: '',
          toolCalls: ['grep_search', 'find_symbol', 'file_glob_search'].map((name) => ({
            id: `chat-${name}`,
            name,
            arguments: { query: name, pattern: '**/*.{js,jsx}', maxDepth: 2 }
          }))
        };
      }
      options.onToken('All three searches completed.');
      return { content: 'All three searches completed.', toolCalls: [] };
    }
  };
  await provider._runChatTurn({
    text: 'Find all occurrences of useState, locate App, and list .jsx and .js files with maxDepth: 2. Run them together and summarize what you find.',
    attachments: [],
    mode: 'chat'
  });
  assert.deepStrictEqual(
    schemasSentToChat.map((schema) => schema.function.name),
    ['grep_search', 'find_symbol', 'file_glob_search'],
    'Chat should receive only the explicitly requested tools'
  );
  assert.strictEqual(startedToolCount, 3, 'all explicitly requested read-only tools should run in parallel');
}

async function testMcpConnectionMessages() {
  const provider = Object.create(SidebarProvider.prototype);
  const postedMessages = [];
  const profile = { mcpServers: [] };
  let savedConfig;
  let syncOptions;
  let testConfig;
  let testCredentials;
  provider._indexerReady = Promise.resolve();
  provider._config = {
    getActiveProfile: () => profile,
    async saveMcpServer(server, credentials) {
      savedConfig = { server, credentials };
      profile.mcpServers = [server];
      return server;
    }
  };
  provider._mcp = {
    async sync(_servers, options) {
      syncOptions = options;
      return [{ id: 'mcp-connection-test', status: 'connected', toolCount: 2 }];
    },
    async testConnection(server, credentials) {
      testConfig = server;
      testCredentials = credentials;
      return { toolCount: 2 };
    }
  };
  provider.pushFullState = async () => {};
  provider.postMessage = (message) => postedMessages.push(message);

  await provider._handleMessage({
    type: 'saveMcpServer',
    server: {
      id: 'mcp-connection-test',
      name: 'Connection test',
      transport: 'streamable-http',
      url: 'https://example.com/mcp'
    },
    credentials: 'remote-token'
  });
  assert.strictEqual(savedConfig.credentials, 'remote-token');
  assert.deepStrictEqual(syncOptions, { reconnect: true });
  assert.strictEqual(postedMessages.at(-1).type, 'mcpConnectResult');
  assert.strictEqual(postedMessages.at(-1).success, true);

  await provider._handleMessage({
    type: 'testMcpConnection',
    requestId: 'connection-test-request',
    server: {
      id: 'mcp-connection-test',
      name: 'Connection test',
      transport: 'streamable-http',
      url: 'https://example.com/mcp'
    },
    credentials: 'temporary-token'
  });
  assert.strictEqual(testConfig.id, 'mcp-connection-test');
  assert.strictEqual(testCredentials, 'temporary-token');
  assert.strictEqual(postedMessages.at(-1).type, 'mcpConnectionTestResult');
  assert.strictEqual(postedMessages.at(-1).success, true);
  assert.strictEqual(postedMessages.at(-1).requestId, 'connection-test-request');
  assert.strictEqual(savedConfig.credentials, 'remote-token', 'Test Connection must not save credentials.');
}

async function testMcpStreamableHttp(secretManager) {
  const toolHandlers = (server) => {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: 'remote_echo',
        description: 'Echo a string over HTTP',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
      }]
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: 'text', text: `HTTP echo: ${request.params.arguments.text}` }]
    }));
  };
  let authorizationSeen = false;
  const httpServer = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer mcp-http-test-token') {
      response.writeHead(401);
      response.end();
      return;
    }
    authorizationSeen = true;
    if (request.method !== 'POST') {
      response.writeHead(405);
      response.end();
      return;
    }
    try {
      let rawBody = '';
      for await (const chunk of request) rawBody += chunk;
      const body = JSON.parse(rawBody);
      const server = new McpServer({ name: 'http-test-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
      toolHandlers(server);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      response.writeHead(500);
      response.end(error.message);
    }
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });

  const port = httpServer.address().port;
  const secretKeyId = SecretManager.buildKeyId('mcp-http-test');
  await secretManager.setApiKey(secretKeyId, 'mcp-http-test-token');
  const manager = new McpClientManager(secretManager);
  try {
    const testResult = await manager.testConnection({
      id: 'http-test',
      name: 'HTTP test',
      transport: 'streamable-http',
      url: `http://127.0.0.1:${port}/mcp`,
      secretKeyId
    });
    assert.strictEqual(testResult.toolCount, 1);
    assert.strictEqual(manager.getToolDefinitions().length, 0, 'Testing a connection must not register it.');
    const statuses = await manager.sync([{
      id: 'http-test',
      name: 'HTTP test',
      transport: 'streamable-http',
      url: `http://127.0.0.1:${port}/mcp`,
      secretKeyId,
      enabled: true
    }]);
    assert.strictEqual(statuses[0].status, 'connected');
    const tool = manager.getToolDefinitions()[0];
    assert.strictEqual(await manager.callTool(tool.function.name, { text: 'works' }), 'HTTP echo: works');
    assert.strictEqual(authorizationSeen, true);
  } finally {
    await manager.dispose();
    await secretManager.deleteApiKey(secretKeyId);
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

async function run() {
  console.log('Running CodePilot AI verification tests...');

  const contextEngine = new SmartContextEngine({
    getStatus: () => ({}),
    searchCodebase: () => []
  });
  const contextResult = await contextEngine.explore({
    query: 'Find code in the workspace',
    workspaceRoot: ''
  });
  assert.strictEqual(contextResult.state.maxDepth, Infinity);

  // CLI integration argument and stream adaptation tests
  const claudeInvocation = buildCliInvocation('claude', '');
  assert.strictEqual(claudeInvocation.command, 'claude');
  assert.ok(claudeInvocation.args.includes('--input-format'));
  assert.ok(claudeInvocation.args.includes('stream-json'));
  assert.ok(!claudeInvocation.args.includes('--dangerously-skip-permissions'));
  assert.ok(claudeInvocation.args.includes('plan'));
  assert.ok(claudeInvocation.args.includes('Read,Glob,Grep'));
  assert.ok(claudeInvocation.args.includes('--strict-mcp-config'));
  const claudeEditArgs = buildCliInvocation('claude', '', 'allowEdits').args;
  assert.ok(claudeEditArgs.includes('acceptEdits'));
  assert.ok(!claudeEditArgs.includes('--dangerously-skip-permissions'));
  const claudeSessionId = '123e4567-e89b-12d3-a456-426614174000';
  assert.deepStrictEqual(buildCliInvocation('claude', claudeSessionId).args.slice(-2), ['--resume', claudeSessionId]);
  const geminiInvocation = buildCliInvocation('gemini', 'session_123');
  assert.strictEqual(geminiInvocation.command, 'gemini');
  assert.deepStrictEqual(
    geminiInvocation.args.slice(0, 2),
    ['--prompt', process.platform === 'win32' ? '" "' : ' ']
  );
  assert.ok(!geminiInvocation.args.includes('--skip-trust'));
  assert.ok(buildCliInvocation('gemini', '', 'readOnly', true).args.includes('--skip-trust'));
  assert.deepStrictEqual(geminiInvocation.args.slice(-2), ['--resume', 'session_123']);
  assert.ok(geminiInvocation.args.includes('plan'));
  assert.ok(buildCliInvocation('gemini', '', 'allowEdits').args.includes('auto_edit'));
  const antigravitySessionId = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a';
  const antigravityInvocation = buildCliInvocation('antigravity', antigravitySessionId);
  assert.strictEqual(antigravityInvocation.command, 'agy');
  assert.ok(antigravityInvocation.args.includes('--input-format'));
  assert.ok(antigravityInvocation.args.includes('--output-format'));
  assert.ok(antigravityInvocation.args.includes('stream-json'));
  assert.deepStrictEqual(antigravityInvocation.args.slice(-2), ['--conversation', antigravitySessionId]);
  assert.ok(antigravityInvocation.args.includes('plan'));
  assert.ok(buildCliInvocation('antigravity', '', 'allowEdits').args.includes('accept-edits'));
  assert.ok(!antigravityInvocation.args.includes('--dangerously-skip-permissions'));
  assert.throws(() => buildCliInvocation('unknown', ''));
  assert.throws(() => buildCliInvocation('claude', '', 'unrestricted'));
  assert.throws(() => buildCliInvocation('gemini', 'bad session; command'));
  assert.throws(() => buildCliInvocation('antigravity', 'bad session; command'));
  const promptWithShellSyntax = 'inspect this; do not run commands';
  assert.strictEqual(
    buildCliInput('antigravity', promptWithShellSyntax),
    `${JSON.stringify({ event: 'user', message: { content: promptWithShellSyntax } })}\n`
  );
  assert.match(
    formatCliError(
      'gemini',
      'gemini',
      null,
      'This client is no longer supported for Gemini Code Assist for individuals.',
      1
    ),
    /Antigravity CLI/
  );
  const authError = formatCliError('gemini', 'gemini', null, '\u001b[31mNot logged in\u001b[0m', 1);
  assert.match(authError, /needs authentication/);
  assert.ok(!authError.includes('\u001b'));
  assert.match(formatCliError('gemini', 'gemini', null, 'gemini is not recognized as an internal or external command', 1), /was not found/);
  assert.match(formatCliError('gemini', 'gemini', null, 'Session not found', 1), /Start a new CLI chat/);
  assert.ok(buildCliInput('claude', promptWithShellSyntax).includes(promptWithShellSyntax));
  assert.strictEqual(buildCliInput('gemini', promptWithShellSyntax), `${promptWithShellSyntax}\n`);
  assert.ok(!claudeInvocation.args.includes(promptWithShellSyntax));
  assert.strictEqual(
    getAssistantText('claude', { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Claude response' } } }),
    'Claude response'
  );
  assert.strictEqual(
    getAssistantText('gemini', { type: 'message', role: 'assistant', content: 'Gemini response' }),
    'Gemini response'
  );
  assert.strictEqual(
    getAssistantText('antigravity', {
      event: 'step_update',
      step_update: { step_type: 'agent_response', text_delta: 'Antigravity response' }
    }),
    'Antigravity response'
  );
  assert.strictEqual(getSessionId('gemini', { type: 'init', session_id: 'session_123' }), 'session_123');
  assert.strictEqual(
    getSessionId('antigravity', { event: 'init', conversation_id: antigravitySessionId }),
    antigravitySessionId
  );
  assert.strictEqual(
    getSessionId('claude', { type: 'system', subtype: 'init', session_id: claudeSessionId }),
    claudeSessionId
  );
  const trustedWorkspace = {
    isTrusted: false,
    async requestWorkspaceTrust(options) {
      assert.deepStrictEqual(options, { modal: true });
      this.isTrusted = true;
      return true;
    }
  };
  assert.strictEqual(
    await SidebarProvider.prototype._ensureGeminiWorkspaceTrusted.call({ _vscode: { workspace: trustedWorkspace } }),
    true
  );
  assert.strictEqual(trustedWorkspace.isTrusted, true);
  assert.strictEqual(
    await SidebarProvider.prototype._ensureGeminiWorkspaceTrusted.call({
      _vscode: { workspace: { isTrusted: true, requestWorkspaceTrust() { throw new Error('Already trusted.'); } } }
    }),
    true
  );
  await assert.rejects(
    SidebarProvider.prototype._ensureGeminiWorkspaceTrusted.call({
      _vscode: { workspace: { isTrusted: false, async requestWorkspaceTrust() { return false; } } }
    }),
    /workspace trust was declined/
  );
  await assert.rejects(
    SidebarProvider.prototype._ensureGeminiWorkspaceTrusted.call({
      _vscode: { workspace: { isTrusted: false } }
    }),
    /Manage Workspace Trust/
  );
  let finishIndexLoad;
  const indexLoad = new Promise((resolve) => {
    finishIndexLoad = resolve;
  });
  let indexingSettingsUpdated = false;
  const startupProvider = Object.create(SidebarProvider.prototype);
  startupProvider._indexerReady = indexLoad;
  startupProvider._config = {
    async updateIndexingSettings() {
      indexingSettingsUpdated = true;
    }
  };
  startupProvider.pushFullState = async () => {};
  const pendingStartupMessage = startupProvider._handleMessage({
    type: 'toggleIndexing',
    enabled: false
  });
  await Promise.resolve();
  assert.strictEqual(indexingSettingsUpdated, false);
  finishIndexLoad();
  await pendingStartupMessage;
  assert.strictEqual(indexingSettingsUpdated, true);

  let deniedTrustCliRuns = 0;
  let deniedTrustSessionLookups = 0;
  const deniedTrustProvider = new SidebarProvider({
    workspace: {
      workspaceFolders: [{ uri: { fsPath: 'C:\\workspace' } }],
      isTrusted: false,
      async requestWorkspaceTrust() { return false; }
    }
  }, {}, {
    cliManager: { run() { deniedTrustCliRuns += 1; } },
    cliSessionManager: { async getActiveSession() { deniedTrustSessionLookups += 1; } }
  });
  const deniedTrustMessages = [];
  deniedTrustProvider.postMessage = (message) => deniedTrustMessages.push(message);
  await deniedTrustProvider._runCliMessage({ cliId: 'gemini', prompt: 'hi', correlationId: 'trust-denied' });
  assert.strictEqual(deniedTrustCliRuns, 0);
  assert.strictEqual(deniedTrustSessionLookups, 0);
  assert.match(deniedTrustMessages[0].message, /workspace trust was declined/);

  const cliSessionStorage = createMockMemento();
  const cliSessions = new CliSessionManager(cliSessionStorage);
  const firstCliSession = await cliSessions.createSession('claude', 'readOnly');
  const { assistantMessageId } = await cliSessions.beginTurn(
    'claude',
    firstCliSession.id,
    'Suggest a safe change',
    'readOnly'
  );
  await cliSessions.setCliSessionId(firstCliSession.id, 'claude', claudeSessionId);
  await cliSessions.finishTurn(firstCliSession.id, 'claude', assistantMessageId, 'Here is a diff.');
  const secondCliSession = await cliSessions.createSession('claude', 'allowEdits');
  const antigravityHistory = await cliSessions.createSession('antigravity');
  const antigravityTurn = await cliSessions.beginTurn('antigravity', antigravityHistory.id, 'Inspect this repo.', 'readOnly');
  await cliSessions.setCliSessionId(antigravityHistory.id, 'antigravity', antigravitySessionId);
  await cliSessions.finishTurn(antigravityHistory.id, 'antigravity', antigravityTurn.assistantMessageId, 'Repository summary.');
  assert.notStrictEqual(firstCliSession.id, secondCliSession.id);
  assert.strictEqual(cliSessions.getResumeId(firstCliSession.id, 'claude'), claudeSessionId);
  assert.strictEqual(cliSessions.getResumeId(firstCliSession.id, 'gemini'), '');
  assert.strictEqual((await cliSessions.getUiState()).claude.sessions.length, 1);
  assert.strictEqual((await cliSessions.getUiState()).antigravity.sessions.length, 1);
  assert.strictEqual((await cliSessions.switchSession('claude', firstCliSession.id)).title, 'Suggest a safe change');
  assert.strictEqual(await cliSessions.deleteSession('claude', firstCliSession.id), true);
  assert.strictEqual(cliSessions.getSession(firstCliSession.id, 'claude'), null);
  const restoredCliSessions = new CliSessionManager(cliSessionStorage);
  assert.strictEqual((await restoredCliSessions.getActiveSession('claude')).id, secondCliSession.id);
  assert.strictEqual((await restoredCliSessions.getActiveSession('antigravity')).id, antigravityHistory.id);
  assert.strictEqual(restoredCliSessions.getResumeId(antigravityHistory.id, 'antigravity'), antigravitySessionId);

  // 1. SecretManager tests
  const mockSecrets = createMockSecretStorage();
  const secretMgr = new SecretManager(mockSecrets);
  const keyId = SecretManager.buildKeyId('model-openai-gpt4o');
  await secretMgr.setApiKey(keyId, 'sk-secret-test-1234567890');
  assert.strictEqual(await secretMgr.hasApiKey(keyId), true);
  assert.strictEqual(await secretMgr.getApiKey(keyId), 'sk-secret-test-1234567890');
  const masked = await secretMgr.getMaskedStatus(keyId);
  assert.ok(masked.startsWith('sk-') && masked.endsWith('7890') && !masked.includes('secret-test'));

  // 2. ConfigManager non-plaintext API key guarantee
  const globalState = createMockMemento();
  const cfgMgr = new ConfigManager(globalState, secretMgr);
  const mcpServer = await cfgMgr.saveMcpServer({
    name: 'Local test tools',
    transport: 'stdio',
    command: process.execPath,
    args: ['--version']
  }, JSON.stringify({ MCP_TEST_TOKEN: 'mcp-secret-test-value' }));
  assert.strictEqual(await secretMgr.getApiKey(mcpServer.secretKeyId), '{"MCP_TEST_TOKEN":"mcp-secret-test-value"}');
  assert.strictEqual(
    JSON.stringify(Array.from(globalState._raw.entries())).includes('mcp-secret-test-value'),
    false,
    'MCP credentials MUST NOT appear in persisted config'
  );
  const publicMcpConfig = await cfgMgr.getPublicState();
  const publicMcpServer = publicMcpConfig.profile.mcpServers.find((server) => server.id === mcpServer.id);
  assert.strictEqual(publicMcpServer.hasSecret, true);
  assert.strictEqual('secretKeyId' in publicMcpServer, false);
  assert.strictEqual(sanitizeMcpServer({
    id: 'remote',
    name: 'Remote',
    transport: 'streamable-http',
    url: 'https://user:password@example.com/mcp'
  }), null, 'MCP HTTP URLs must not contain embedded credentials');
  assert.strictEqual(sanitizeMcpServer({
    id: 'remote',
    name: 'Remote',
    transport: 'streamable-http',
    url: 'https://example.com/mcp?api_key=plain-text-secret'
  }), null, 'MCP HTTP URLs must not persist query-string credentials');
  await assert.rejects(() => cfgMgr.saveMcpServer({
    name: 'Invalid args',
    transport: 'stdio',
    command: process.execPath,
    args: [1]
  }), /valid MCP server configuration/);

  assert.ok(mcpToolName('server-a', 'my tool').startsWith('mcp_server-a_my_tool_'));
  assert.notStrictEqual(mcpToolName('server-a', 'a/b'), mcpToolName('server-a', 'a_b'));
  assert.strictEqual(
    formatToolResult({ content: [{ type: 'text', text: 'result' }], isError: true }),
    'MCP tool reported an error:\nresult'
  );

  const mcpServerScript = `
    import { Server } from '@modelcontextprotocol/sdk/server/index.js';
    import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
    import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
    const server = new Server({ name: 'test-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: 'echo',
        description: 'Echo a string',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
      }]
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: 'text', text: 'Echo: ' + request.params.arguments.text }]
    }));
    await server.connect(new StdioServerTransport());
  `;
  const mcpManager = new McpClientManager(secretMgr);
  try {
    const statuses = await mcpManager.sync([{
      id: 'test-server',
      name: 'Test server',
      transport: 'stdio',
      command: process.execPath,
      args: ['--input-type=module', '-e', mcpServerScript],
      enabled: true
    }]);
    assert.strictEqual(statuses[0].status, 'connected');
    const [echoTool] = mcpManager.getToolDefinitions();
    assert.ok(echoTool.function.name.length <= 64);
    assert.strictEqual(
      await mcpManager.callTool(echoTool.function.name, { text: 'works' }),
      'Echo: works'
    );
  } finally {
    await mcpManager.dispose();
  }
  await testMcpApprovalRouting();
  await testMcpConnectionMessages();
  await testMcpStreamableHttp(secretMgr);

  await cfgMgr.saveProviderConnection({
    id: 'provider-lmstudio-test',
    title: 'LM Studio',
    provider: 'lmstudio',
    apiBase: 'http://localhost:1234/v1',
    models: [{ id: 'local-model', label: 'Local Model', roles: ['chat'] }]
  }, '');
  const savedLocalConnection = cfgMgr.getActiveProfile().providerConnections.find(
    (connection) => connection.id === 'provider-lmstudio-test'
  );
  assert.strictEqual(savedLocalConnection.requiresApiKey, false);
  await cfgMgr.saveProviderConnection({
    id: 'provider-huggingface-test',
    title: 'Hugging Face',
    provider: 'huggingface',
    apiBase: 'https://router.huggingface.co/v1',
    models: [{ id: 'org/model:provider', label: 'Hosted Model', roles: ['chat'] }]
  }, 'hf-test-token');
  const savedHuggingFaceConnection = cfgMgr.getActiveProfile().providerConnections.find(
    (connection) => connection.id === 'provider-huggingface-test'
  );
  assert.strictEqual(savedHuggingFaceConnection.requiresApiKey, true);
  await cfgMgr.saveModel(
    {
      id: 'model-openai-gpt4o',
      title: 'GPT-4o',
      provider: 'openai',
      model: 'gpt-4o',
      apiBase: 'https://api.openai.com/v1',
      roles: ['chat', 'edit'],
      completionOptions: {
        temperature: 0.6,
        maxTokens: 1024,
        topP: 0.85,
        frequencyPenalty: 0.1,
        presencePenalty: 0.2
      },
      requiresApiKey: true
    },
    'sk-secret-test-1234567890'
  );

  const persistedJson = JSON.stringify(Array.from(globalState._raw.entries()));
  assert.strictEqual(
    persistedJson.includes('sk-secret-test-1234567890'),
    false,
    'API key MUST NEVER appear in plain text in persisted config!'
  );

  const publicState = await cfgMgr.getPublicState();
  assert.strictEqual(publicState.profile.tools.length, DEFAULT_BUILTIN_TOOLS.length);
  const gptModel = publicState.profile.models.find((m) => m.id === 'model-openai-gpt4o');
  assert.strictEqual(gptModel.hasApiKey, true);
  assert.strictEqual('apiKey' in gptModel, false);
  assert.strictEqual(gptModel.completionOptions.maxTokens, 1024);
  const providerSwitchModel = await cfgMgr.saveModel({
    id: 'model-provider-switch',
    title: 'Switchable model',
    provider: 'openai',
    model: 'gpt-test',
    roles: ['edit']
  }, 'sk-openai-switch-test');
  const switchedProviderModel = await cfgMgr.saveModel({
    ...providerSwitchModel,
    provider: 'anthropic',
    model: 'claude-test'
  }, '');
  assert.notStrictEqual(switchedProviderModel.secretKeyId, providerSwitchModel.secretKeyId);
  assert.strictEqual(await secretMgr.hasApiKey(switchedProviderModel.secretKeyId), false);
  assert.strictEqual(await secretMgr.hasApiKey(providerSwitchModel.secretKeyId), true);
  const mainProfileSummary = publicState.profiles.find((p) => p.id === 'main');
  assert.strictEqual(mainProfileSummary.modelAssignments.chat, 'Llama 3.1 8B');
  assert.ok(publicState.profile.skills.length >= 3);
  await cfgMgr.saveSkill({
    name: 'Release Notes',
    description: 'Summarize changes for release notes.',
    trigger: 'release notes, changelog',
    instructions: 'Create concise release notes grouped by feature, fix, and breaking change.',
    enabled: true
  });
  const profileWithSkill = cfgMgr.getActiveProfile();
  assert.strictEqual(profileWithSkill.skills.some((skill) => skill.name === 'Release Notes'), true);
  const createdProfile = await cfgMgr.createProfile('Test Profile', 'main');
  assert.strictEqual(createdProfile.name, 'Test Profile');
  assert.strictEqual(createdProfile.skills.some((skill) => skill.name === 'Release Notes'), true);
  await cfgMgr.deleteProfile(createdProfile.id);

  const llmClient = new LLMClient(secretMgr);
  assert.deepStrictEqual(validateImageAttachments(undefined), []);
  assert.deepStrictEqual(
    validateImageAttachments([{ name: ' screenshot.png ', mimeType: 'image/png', data: 'aGVsbG8=' }]),
    [{ name: ' screenshot.png ', mimeType: 'image/png', data: 'aGVsbG8=' }]
  );
  assert.throws(() => validateImageAttachments([{ mimeType: 'image/svg+xml', data: 'aGVsbG8=' }]), /Unsupported image type/);
  assert.throws(() => validateImageAttachments([{ mimeType: 'image/png', data: 'not-base64' }]), /invalid or oversized/);
  const validVideoFrame = validateImageAttachments([
    { name: 'clip.mp4 frame 1', mimeType: 'image/jpeg', data: 'aGVsbG8=', isVideoFrame: true, videoTimestamp: 4 }
  ]);
  assert.deepStrictEqual(
    validateVideoAttachments([{ name: 'clip.mp4', duration: 12, frameCount: 1 }], validVideoFrame),
    [{ name: 'clip.mp4', duration: 12, frameCount: 1 }]
  );
  assert.throws(
    () => validateVideoAttachments([{ name: 'clip.mp4', duration: 12, frameCount: 2 }], validVideoFrame),
    /include 1-4 sampled frames/
  );
  assert.throws(
    () => validateVideoAttachments([], validVideoFrame),
    /without video metadata/
  );
  assert.throws(
    () => validateVideoAttachments(undefined, validVideoFrame),
    /without video metadata/
  );
  assert.throws(
    () => validateImageAttachments([
      { name: 'clip.mp4 frame', mimeType: 'image/jpeg', data: 'aGVsbG8=', isVideoFrame: true }
    ]),
    /invalid timestamp/
  );
  assert.throws(
    () => validateVideoAttachments([{ name: 'clip.mp4', duration: 121, frameCount: 1 }], validVideoFrame),
    /include 1-4 sampled frames/
  );
  assert.throws(
    () => validateImageAttachments(Array(9).fill({ mimeType: 'image/png', data: 'aGVsbG8=' })),
    /maximum 8/
  );
  const oversizedImageData = Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64');
  assert.throws(
    () => validateImageAttachments([{ mimeType: 'image/png', data: oversizedImageData }]),
    /4 MB or smaller/
  );
  const maximumImageData = Buffer.alloc(4 * 1024 * 1024).toString('base64');
  assert.throws(
    () => validateImageAttachments(Array(3).fill({ mimeType: 'image/png', data: maximumImageData })),
    /total 8 MB or less/
  );
  const originalFetch = global.fetch;
  let requestUrl = '';
  let requestBody = null;
  let requestHeaders = {};
  try {
    global.fetch = async (url, request) => {
      requestUrl = url;
      requestHeaders = request.headers || {};
      requestBody = JSON.parse(request.body);
      if (requestBody.model === 'gpt-test') {
        assert.strictEqual(request.headers.Authorization, 'Bearer temporary-test-key');
      }
      const isOllamaRequest = String(url).endsWith('/api/chat');
      const isAnthropicRequest = String(url).endsWith('/messages');
      const isGeminiRequest = String(url).includes(':generateContent?');
      if (isOllamaRequest && requestBody.stream) {
        const encoder = new TextEncoder();
        const chunks = [
          encoder.encode('{"message":{"content":"Hello"},"done":false}\n{"message":{"content":" the'),
          encoder.encode('re."},"done_reason":"length","done":true}')
        ];
        let chunkIndex = 0;
        return {
          ok: true,
          body: {
            getReader() {
              return {
                async read() {
                  if (chunkIndex >= chunks.length) return { done: true };
                  return { value: chunks[chunkIndex++], done: false };
                }
              };
            }
          }
        };
      }
      return {
        ok: true,
        async json() {
          if (isOllamaRequest) return { message: { content: 'ok' }, done_reason: 'stop' };
          if (isAnthropicRequest) return { content: [{ type: 'text', text: 'ok' }] };
          if (isGeminiRequest) return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
          return { choices: [{ message: { content: 'ok' } }] };
        }
      };
    };

    await llmClient.chat({
      modelConfig: gptModel,
      messages: [{ role: 'user', content: 'Hello' }],
      temperature: 0.2,
      maxTokens: 4096,
      stream: false
    });
    assert.ok(requestUrl.endsWith('/chat/completions'));
    assert.strictEqual(requestBody.temperature, 0.6);
    assert.strictEqual(requestBody.max_tokens, 1024);
    assert.strictEqual(requestBody.top_p, 0.85);
    assert.strictEqual(requestBody.frequency_penalty, 0.1);
    assert.strictEqual(requestBody.presence_penalty, 0.2);

    await llmClient.chat({
      modelConfig: {
        title: 'LM Studio local',
        provider: 'lmstudio',
        model: 'local-model',
        requiresApiKey: false
      },
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false
    });
    assert.strictEqual(requestUrl, 'http://localhost:1234/v1/chat/completions');
    assert.strictEqual(requestHeaders.Authorization, undefined);

    await llmClient.chat({
      modelConfig: {
        title: 'Hugging Face',
        provider: 'huggingface',
        model: 'org/model:provider',
        requiresApiKey: true
      },
      apiKey: 'hf-test-token',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false
    });
    assert.strictEqual(requestUrl, 'https://router.huggingface.co/v1/chat/completions');
    assert.strictEqual(requestHeaders.Authorization, 'Bearer hf-test-token');

    await llmClient.chat({
      modelConfig: {
        title: 'Temporary provider test',
        provider: 'openai',
        model: 'gpt-test',
        apiBase: 'https://api.openai.com/v1',
        requiresApiKey: true
      },
      apiKey: 'temporary-test-key',
      messages: [{ role: 'user', content: 'Check provider model' }],
      stream: false
    });
    assert.strictEqual(requestUrl, 'https://api.openai.com/v1/chat/completions');

    const imageMessage = [{
      role: 'user',
      content: [
        { type: 'text', text: 'What is in this picture?' },
        { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }
      ]
    }];
    await llmClient.chat({
      modelConfig: {
        title: 'OpenAI vision',
        provider: 'openai',
        model: 'gpt-vision-test',
        apiBase: 'https://api.openai.com/v1',
        requiresApiKey: true
      },
      apiKey: 'temporary-test-key',
      messages: imageMessage,
      stream: false
    });
    assert.deepStrictEqual(requestBody.messages[0].content[1], {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,aGVsbG8=', detail: 'auto' }
    });

    await llmClient.chat({
      modelConfig: {
        title: 'Claude',
        provider: 'anthropic',
        model: 'claude-test',
        apiBase: 'https://api.anthropic.com/v1',
        requiresApiKey: true,
        secretKeyId: keyId,
        completionOptions: { temperature: 0.4, maxTokens: 512, topP: 0.75 }
      },
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false
    });
    assert.ok(requestUrl.endsWith('/messages'));
    assert.strictEqual(requestBody.max_tokens, 512);
    assert.strictEqual(requestBody.top_p, 0.75);
    assert.strictEqual('temperature' in requestBody, false);
    await llmClient.chat({
      modelConfig: {
        title: 'Claude vision',
        provider: 'anthropic',
        model: 'claude-vision-test',
        apiBase: 'https://api.anthropic.com/v1',
        requiresApiKey: true
      },
      apiKey: 'temporary-test-key',
      messages: imageMessage,
      stream: false
    });
    assert.deepStrictEqual(requestBody.messages[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' }
    });

    const toolSchema = [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a workspace file.',
        parameters: { type: 'object', properties: { path: { type: 'string' } } }
      }
    }];
    const openRouterFreeModel = {
      title: 'Free Models Router',
      provider: 'openrouter',
      model: 'openrouter/free',
      apiBase: 'https://openrouter.ai/api/v1',
      requiresApiKey: true
    };
    const priorOpenRouterFetch = global.fetch;
    const plainTextToolCall =
      '<tool_call>grep_search<arg_key>query</arg_key><arg_value>shell:true</arg_value></tool_call>';
    global.fetch = async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: plainTextToolCall } }] };
      }
    });
    const nonStreamingToolMarkupTokens = [];
    const nonStreamingToolMarkup = await llmClient.chat({
      modelConfig: openRouterFreeModel,
      apiKey: 'temporary-openrouter-test-key',
      messages: [{ role: 'user', content: 'Search for this' }],
      tools: toolSchema,
      stream: false,
      onToken: (token) => nonStreamingToolMarkupTokens.push(token)
    });
    assert.ok(nonStreamingToolMarkup.content.includes('tool/function-calling support'));
    assert.ok(!nonStreamingToolMarkup.content.includes('<tool_call>'));
    assert.deepStrictEqual(nonStreamingToolMarkupTokens, [nonStreamingToolMarkup.content]);

    const serializedToolCallChunks = [
      '<tool_call>grep_search<arg_key>query</arg_key>',
      '<arg_value>shell:true</arg_value></tool_call>'
    ];
    global.fetch = async () => {
      const encoder = new TextEncoder();
      const sseChunks = serializedToolCallChunks.map((content) =>
        encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      );
      sseChunks.push(encoder.encode('data: [DONE]\n\n'));
      let chunkIndex = 0;
      return {
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                if (chunkIndex >= sseChunks.length) return { done: true };
                return { value: sseChunks[chunkIndex++], done: false };
              }
            };
          }
        }
      };
    };
    const streamingToolMarkupTokens = [];
    const streamingToolMarkup = await llmClient.chat({
      modelConfig: openRouterFreeModel,
      apiKey: 'temporary-openrouter-test-key',
      messages: [{ role: 'user', content: 'Search for this' }],
      tools: toolSchema,
      onToken: (token) => streamingToolMarkupTokens.push(token)
    });
    assert.ok(streamingToolMarkup.content.includes('tool/function-calling support'));
    assert.ok(!streamingToolMarkup.content.includes('<tool_call>'));
    assert.deepStrictEqual(streamingToolMarkupTokens, [streamingToolMarkup.content]);
    global.fetch = priorOpenRouterFetch;

    const toolFollowupMessages = [
      { role: 'user', content: 'Read two files.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'anthropic-call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
          { id: 'anthropic-call-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.js"}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'anthropic-call-1', content: 'first file' },
      { role: 'tool', tool_call_id: 'anthropic-call-2', content: 'second file' }
    ];
    await llmClient.chat({
      modelConfig: {
        title: 'Claude',
        provider: 'anthropic',
        model: 'claude-test',
        apiBase: 'https://api.anthropic.com/v1',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      messages: toolFollowupMessages,
      tools: toolSchema,
      stream: false
    });
    assert.strictEqual(requestBody.messages[1].role, 'assistant');
    assert.strictEqual(requestBody.messages[1].content[0].type, 'tool_use');
    assert.deepStrictEqual(requestBody.messages[1].content[0].input, { path: 'a.js' });
    assert.strictEqual(requestBody.messages[2].role, 'user');
    assert.strictEqual(requestBody.messages[2].content.length, 2);
    assert.strictEqual(requestBody.messages[2].content[1].type, 'tool_result');

    await llmClient.chat({
      modelConfig: {
        title: 'Gemini',
        provider: 'gemini',
        model: 'gemini-test',
        apiBase: 'https://generativelanguage.googleapis.com/v1beta',
        requiresApiKey: true,
        secretKeyId: keyId,
        completionOptions: {
          maxTokens: 768,
          topP: 0.8,
          frequencyPenalty: 0.2,
          presencePenalty: 0.3
        }
      },
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false
    });
    assert.ok(String(requestUrl).includes(':generateContent?'));
    assert.strictEqual(requestBody.generationConfig.maxOutputTokens, 768);
    assert.strictEqual(requestBody.generationConfig.topP, 0.8);
    assert.strictEqual(requestBody.generationConfig.frequencyPenalty, 0.2);
    assert.strictEqual(requestBody.generationConfig.presencePenalty, 0.3);
    await llmClient.chat({
      modelConfig: {
        title: 'Gemini vision',
        provider: 'gemini',
        model: 'gemini-vision-test',
        apiBase: 'https://generativelanguage.googleapis.com/v1beta',
        requiresApiKey: true
      },
      apiKey: 'temporary-test-key',
      messages: imageMessage,
      stream: false
    });
    assert.deepStrictEqual(requestBody.contents[0].parts[1], {
      inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' }
    });

    await llmClient.chat({
      modelConfig: {
        title: 'Gemini',
        provider: 'gemini',
        model: 'gemini-test',
        apiBase: 'https://generativelanguage.googleapis.com/v1beta',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      messages: [
        { role: 'user', content: 'Read two files.' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'gemini-call-1',
              type: 'function',
              thoughtSignature: 'sig-abc-123',
              function: { name: 'read_file', arguments: '{"path":"a.js"}' }
            },
            { id: 'gemini-call-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.js"}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'gemini-call-1', content: 'first file' },
        { role: 'tool', tool_call_id: 'gemini-call-2', content: 'second file' }
      ],
      tools: toolSchema,
      stream: false
    });
    assert.strictEqual(requestBody.contents[1].role, 'model');
    assert.deepStrictEqual(requestBody.contents[1].parts[0].functionCall.args, { path: 'a.js' });
    assert.strictEqual(requestBody.contents[1].parts[0].thoughtSignature, 'sig-abc-123');
    assert.strictEqual('thoughtSignature' in requestBody.contents[1].parts[1], false);
    assert.strictEqual(requestBody.contents[2].role, 'user');
    assert.strictEqual(requestBody.contents[2].parts.length, 2);
    assert.strictEqual(requestBody.contents[2].parts[1].functionResponse.name, 'read_file');

    const prevGeminiFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: 'read_file', args: { path: 'first.js' } },
                    thoughtSignature: 'returned-sig-1'
                  },
                  {
                    functionCall: { name: 'read_file', args: { path: 'second.js' } }
                  }
                ]
              }
            }
          ]
        };
      }
    });
    const geminiToolRes = await llmClient.chat({
      modelConfig: {
        title: 'Gemini',
        provider: 'gemini',
        model: 'gemini-test',
        apiBase: 'https://generativelanguage.googleapis.com/v1beta',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      messages: [{ role: 'user', content: 'Read files' }],
      tools: toolSchema,
      stream: false
    });
    global.fetch = prevGeminiFetch;
    assert.strictEqual(geminiToolRes.toolCalls.length, 2);
    assert.strictEqual(geminiToolRes.toolCalls[0].thoughtSignature, 'returned-sig-1');
    assert.strictEqual(geminiToolRes.toolCalls[1].thoughtSignature, undefined);

    const ollamaNonStreaming = await llmClient.chat({
      modelConfig: {
        title: 'Local Qwen',
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        apiBase: 'http://localhost:11434/v1',
        requiresApiKey: false,
        completionOptions: {
          contextLength: 8192,
          topK: 40,
          repeatPenalty: 1.1
        }
      },
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"src/index.js"}' }
            }
          ]
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'file contents' }
      ],
      stream: false
    });
    assert.strictEqual(ollamaNonStreaming.doneReason, 'stop');
    assert.ok(requestUrl.endsWith('/api/chat'));
    assert.strictEqual(requestBody.options.num_ctx, 8192);
    assert.strictEqual(requestBody.options.top_k, 40);
    assert.strictEqual(requestBody.options.repeat_penalty, 1.1);
    assert.deepStrictEqual(
      requestBody.messages[0].tool_calls[0].function.arguments,
      { path: 'src/index.js' }
    );
    assert.strictEqual(requestBody.messages[1].tool_name, 'read_file');
    assert.strictEqual('tool_call_id' in requestBody.messages[1], false);
    await llmClient.chat({
      modelConfig: {
        title: 'Ollama vision',
        provider: 'ollama',
        model: 'llava-test',
        apiBase: 'http://localhost:11434/v1',
        requiresApiKey: false,
        completionOptions: { contextLength: 8192 }
      },
      messages: imageMessage,
      stream: false
    });
    assert.deepStrictEqual(requestBody.messages[0], {
      role: 'user',
      content: 'What is in this picture?',
      images: ['aGVsbG8=']
    });

    const streamedTokens = [];
    const streamed = await llmClient.chat({
      modelConfig: {
        title: 'Local Qwen',
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        apiBase: 'http://localhost:11434/v1',
        requiresApiKey: false
      },
      messages: [{ role: 'user', content: 'Hello' }],
      onToken: (token) => streamedTokens.push(token)
    });
    assert.strictEqual(streamed.content, 'Hello there.');
    assert.strictEqual(streamed.doneReason, 'length');
    assert.deepStrictEqual(streamedTokens, ['Hello', ' there.']);
    assert.strictEqual(requestBody.options.num_ctx, 8192);
    assert.strictEqual(requestBody.options.top_k, 40);
    assert.strictEqual(requestBody.options.top_p, 0.9);
    assert.strictEqual(requestBody.options.repeat_penalty, 1.15);
    assert.strictEqual(requestBody.options.repeat_last_n, 64);

    global.fetch = async () => ({
      ok: true,
      body: {
        getReader() {
          let sent = false;
          return {
            async read() {
              if (sent) return { done: true };
              sent = true;
              return {
                done: false,
                value: new TextEncoder().encode(
                  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"tail"}}'
                )
              };
            }
          };
        }
      }
    });
    const finalSseLine = await llmClient.chat({
      modelConfig: {
        title: 'Claude',
        provider: 'anthropic',
        model: 'claude-test',
        apiBase: 'https://api.anthropic.com/v1',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      messages: [{ role: 'user', content: 'Hello' }]
    });
    assert.strictEqual(finalSseLine.content, 'tail');

    const rerankFetchUrl = '';
    global.fetch = async (url, request) => {
      assert.strictEqual(String(url), 'https://api.voyageai.com/v1/rerank');
      assert.strictEqual(request.headers.Authorization, 'Bearer temporary-voyage-test-key');
      const body = JSON.parse(request.body);
      assert.strictEqual(body.model, 'rerank-2');
      assert.strictEqual(body.query, 'authentication');
      assert.strictEqual(body.top_k, 2);
      assert.deepStrictEqual(body.documents, ['first document', 'second document']);
      return {
        ok: true,
        async json() {
          return {
            results: [
              { index: 1, relevance_score: 0.91 },
              { index: 0, relevance_score: 0.42 }
            ]
          };
        }
      };
    };
    const reranked = await llmClient.rerankTexts(
      {
        title: 'Voyage Rerank',
        provider: 'voyage',
        model: 'rerank-2',
        apiBase: 'https://api.voyageai.com/v1',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      'authentication',
      ['first document', 'second document'],
      2,
      'temporary-voyage-test-key'
    );
    assert.deepStrictEqual(reranked.map((item) => item.index), [1, 0]);
    assert.strictEqual(reranked[0].document, 'second document');

    global.fetch = async (url, request) => {
      assert.strictEqual(String(url), 'https://api.cohere.com/v2/rerank');
      const body = JSON.parse(request.body);
      assert.strictEqual(body.model, 'rerank-v3.5');
      assert.strictEqual(body.top_n, 1);
      return {
        ok: true,
        async json() {
          return { results: [{ index: 0, relevance_score: 0.88 }] };
        }
      };
    };
    const cohereReranked = await llmClient.rerankTexts(
      {
        title: 'Cohere Rerank',
        provider: 'cohere',
        model: 'rerank-v3.5',
        apiBase: 'https://api.cohere.com/v2',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      'query',
      ['first document'],
      1
    );
    assert.deepStrictEqual(cohereReranked.map((item) => item.index), [0]);

    global.fetch = async (url, request) => {
      assert.strictEqual(String(url), 'https://api.cohere.com/v2/embed');
      const body = JSON.parse(request.body);
      assert.strictEqual(body.model, 'embed-v4.0');
      assert.strictEqual(body.input_type, 'search_document');
      assert.deepStrictEqual(body.texts, ['CodePilot embedding test']);
      return {
        ok: true,
        async json() {
          return { embeddings: { float: [[0.12, 0.24, 0.48]] } };
        }
      };
    };
    const cohereEmbeddings = await llmClient.embedTexts(
      {
        title: 'Cohere Embed',
        provider: 'cohere',
        model: 'embed-v4.0',
        apiBase: 'https://api.cohere.com/v2',
        requiresApiKey: true,
        secretKeyId: keyId
      },
      ['CodePilot embedding test']
    );
    assert.deepStrictEqual(cohereEmbeddings, [[0.12, 0.24, 0.48]]);
    global.fetch = originalFetch;

    const catalogFetch = global.fetch;
    global.fetch = async (url, request) => {
      assert.strictEqual(request.method, 'GET');
      if (String(url).startsWith('https://api.anthropic.com/v1/models?')) {
        assert.strictEqual(request.headers['x-api-key'], 'catalog-test-key');
        return {
          ok: true,
          async json() {
            return {
              data: [
                { id: 'claude-newest', display_name: 'Claude Newest' },
                { id: 'claude-older', display_name: 'Claude Older' }
              ]
            };
          }
        };
      }
      if (String(url) === 'https://generativelanguage.googleapis.com/v1beta/models') {
        assert.strictEqual(request.headers['x-goog-api-key'], 'catalog-test-key');
        return {
          ok: true,
          async json() {
            return {
              models: [
                { name: 'models/gemini-chat', baseModelId: 'gemini-chat', displayName: 'Gemini Chat', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-embed', baseModelId: 'gemini-embed', displayName: 'Gemini Embed', supportedGenerationMethods: ['embedContent'] }
              ]
            };
          }
        };
      }
      if (String(url) === 'https://api.cohere.com/v1/models?endpoint=rerank&page_size=1000') {
        assert.strictEqual(request.headers.Authorization, 'Bearer catalog-test-key');
        return {
          ok: true,
          async json() {
            return { models: [{ name: 'rerank-model' }] };
          }
        };
      }
      if (String(url) === 'https://api.openai.com/v1/models') {
        assert.strictEqual(request.headers.Authorization, 'Bearer catalog-test-key');
        return {
          ok: true,
          async json() {
            return { data: [{ id: 'gpt-custom', name: 'GPT Custom' }] };
          }
        };
      }
      if (String(url) === 'http://localhost:1234/v1/models') {
        assert.strictEqual(request.headers.Authorization, undefined);
        return {
          ok: true,
          async json() {
            return { data: [{ id: 'local-qwen', name: 'Local Qwen' }] };
          }
        };
      }
      if (String(url) === 'https://router.huggingface.co/v1/models') {
        assert.strictEqual(request.headers.Authorization, 'Bearer catalog-test-key');
        return {
          ok: true,
          async json() {
            return { data: [{ id: 'org/model:provider', name: 'Hosted Model' }] };
          }
        };
      }
      throw new Error(`Unexpected model catalog URL: ${url}`);
    };
    const anthropicModels = await llmClient.listModels({
      title: 'Anthropic',
      provider: 'anthropic',
      apiBase: 'https://api.anthropic.com/v1',
      requiresApiKey: true
    }, 'catalog-test-key');
    assert.deepStrictEqual(
      { id: anthropicModels[0].id, label: anthropicModels[0].label },
      { id: 'claude-newest', label: 'Claude Newest' }
    );
    const geminiModels = await llmClient.listModels({
      title: 'Gemini',
      provider: 'gemini',
      apiBase: 'https://generativelanguage.googleapis.com/v1beta',
      requiresApiKey: true
    }, 'catalog-test-key');
    assert.deepStrictEqual(
      geminiModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'gemini-chat', label: 'Gemini Chat' }]
    );
    const geminiEmbedModels = await llmClient.listModels({
      title: 'Gemini',
      provider: 'gemini',
      apiBase: 'https://generativelanguage.googleapis.com/v1beta',
      requiresApiKey: true
    }, 'catalog-test-key', 'embed');
    assert.deepStrictEqual(
      geminiEmbedModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'gemini-embed', label: 'Gemini Embed' }]
    );
    const cohereModels = await llmClient.listModels({
      title: 'Cohere',
      provider: 'cohere',
      apiBase: 'https://api.cohere.com/v2',
      requiresApiKey: true
    }, 'catalog-test-key', 'rerank');
    assert.deepStrictEqual(
      cohereModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'rerank-model', label: 'rerank-model' }]
    );
    const openAiModels = await llmClient.listModels({
      title: 'OpenAI',
      provider: 'openai',
      apiBase: 'https://api.openai.com/v1',
      requiresApiKey: true
    }, 'catalog-test-key');
    assert.deepStrictEqual(
      openAiModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'gpt-custom', label: 'GPT Custom' }]
    );
    const lmStudioModels = await llmClient.listModels({
      title: 'LM Studio',
      provider: 'lmstudio',
      requiresApiKey: false
    });
    assert.deepStrictEqual(
      lmStudioModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'local-qwen', label: 'Local Qwen' }]
    );
    const huggingFaceModels = await llmClient.listModels({
      title: 'Hugging Face',
      provider: 'huggingface',
      requiresApiKey: true
    }, 'catalog-test-key');
    assert.deepStrictEqual(
      huggingFaceModels.map(({ id, label }) => ({ id, label })),
      [{ id: 'org/model:provider', label: 'Hosted Model' }]
    );
    global.fetch = catalogFetch;

    const activeFetch = global.fetch;
    global.fetch = async () => {
      const error = new TypeError('fetch failed');
      error.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw error;
    };
    const offlineOllamaModel = {
      title: 'Local Llama',
      provider: 'ollama',
      model: 'llama3.1:8b',
      apiBase: 'http://localhost:11434/v1',
      requiresApiKey: false
    };
    await assert.rejects(
      () =>
        llmClient.chat({
          modelConfig: offlineOllamaModel,
          messages: [{ role: 'user', content: 'Hello' }]
        }),
      /Ollama is unavailable\. Start Ollama and verify the API Base URL/
    );
    await assert.rejects(
      () =>
        llmClient.chat({
          modelConfig: { ...offlineOllamaModel, completionOptions: { contextLength: 4096 } },
          messages: [{ role: 'user', content: 'Hello' }]
        }),
      /Ollama is unavailable\. Start Ollama and verify the API Base URL/
    );
    global.fetch = activeFetch;

    await assert.rejects(
      () => cfgMgr.saveModel({
        id: 'model-invalid-ollama',
        title: 'Invalid Ollama',
        provider: 'ollama',
        model: 'invalid',
        completionOptions: { contextLength: 128 }
      }),
      /Context length must be an integer between 512 and 262144/
    );
  } finally {
    global.fetch = originalFetch;
  }

  // Cycle chat model
  const cycled = await cfgMgr.cycleChatModel();
  assert.ok(cycled && cycled.id);

  // 3. CodebaseIndexer & @docs tests
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-test-'));
  const storageDir = path.join(tmpRoot, '.storage');
  fs.writeFileSync(path.join(tmpRoot, '.gitignore'), 'ignored_dir/\n', 'utf8');
  fs.mkdirSync(path.join(tmpRoot, 'ignored_dir'));
  fs.writeFileSync(path.join(tmpRoot, 'ignored_dir', 'secret.js'), 'function xyzIgnoredFn() {}', 'utf8');
  fs.mkdirSync(path.join(tmpRoot, 'src'));
  fs.writeFileSync(
    path.join(tmpRoot, 'src', 'authService.js'),
    'function verifyAuthToken(token) {\n  return Boolean(token && token.startsWith("cp_"));\n}\nmodule.exports = { verifyAuthToken };\n',
    'utf8'
  );
  const docFile = path.join(tmpRoot, 'GUIDE.md');
  fs.writeFileSync(docFile, 'CodePilot AI uses SecretStorage for encrypted API key management.', 'utf8');

  const indexer = new CodebaseIndexer(storageDir);
  const status = await indexer.indexWorkspace(tmpRoot);
  assert.strictEqual(status.state, 'complete');
  assert.ok(status.fileCount >= 1);

  const hits = indexer.searchCodebase('verifyAuthToken', 5);
  assert.ok(hits.length > 0 && hits[0].filePath.includes('authService.js'));
  const ignoredHits = indexer.searchCodebase('xyzIgnoredFn', 5);
  assert.strictEqual(ignoredHits.length, 0, '.gitignore directory should not be indexed');
  assert.strictEqual(indexer.isIndexedFor(tmpRoot), true);

  const secondWorkspace = path.join(tmpRoot, 'second-workspace');
  fs.mkdirSync(secondWorkspace);
  fs.writeFileSync(
    path.join(secondWorkspace, 'dashboard.js'),
    'function renderDashboard() { return "dashboard"; }\n',
    'utf8'
  );
  const workspaceAwareIndexer = new CodebaseIndexer(storageDir);
  await workspaceAwareIndexer.loadFromDisk(secondWorkspace);
  assert.strictEqual(workspaceAwareIndexer.getStatus().chunkCount, 0);
  assert.strictEqual(workspaceAwareIndexer.isIndexedFor(secondWorkspace), false);
  await workspaceAwareIndexer.indexWorkspace(secondWorkspace);
  assert.strictEqual(workspaceAwareIndexer.isIndexedFor(secondWorkspace), true);
  assert.strictEqual(workspaceAwareIndexer.searchCodebase('verifyAuthToken', 5).length, 0);
  assert.ok(workspaceAwareIndexer.searchCodebase('renderDashboard', 5).length > 0);

  const docChunks = await indexer.indexDocumentationSource({ id: 'doc1', title: 'Guide', url: docFile });
  assert.ok(docChunks >= 1);
  const docHits = indexer.searchDocs('SecretStorage', 3);
  assert.ok(docHits.length > 0);

  const authFile = path.join(tmpRoot, 'src', 'authService.js');
  const contextVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: tmpRoot } }],
      findFiles: async () => [{ fsPath: authFile }, { fsPath: docFile }]
    },
    commands: {
      executeCommand: async () => [{
        name: 'verifyAuthToken',
        location: {
          uri: { fsPath: authFile },
          range: { start: { line: 0 } }
        }
      }]
    },
    window: {
      activeTextEditor: null,
      activeTerminal: { name: 'PowerShell' }
    },
    languages: {
      getDiagnostics: () => [[
        { fsPath: authFile },
        [{ severity: 1, range: { start: { line: 1 } }, message: 'Test warning' }]
      ]]
    }
  };
  const contextProvider = new ContextProviderService(contextVscode, indexer, cfgMgr);
  const fileItems = await contextProvider.searchProviderItems('files', 'authService');
  assert.strictEqual(fileItems.length, 1);
  const fileContext = await contextProvider.resolveAttachments(
    [{ provider: 'files', itemId: fileItems[0].id, label: fileItems[0].label }],
    ''
  );
  assert.ok(fileContext[0].content.includes('verifyAuthToken'));
  const outsideFileContext = await contextProvider.resolveAttachments(
    [{ provider: 'files', itemId: '../outside.txt', label: 'outside.txt' }],
    ''
  );
  assert.ok(outsideFileContext[0].content.includes('no longer inside an open workspace'));

  const folderItems = await contextProvider.searchProviderItems('folder');
  assert.ok(folderItems.some((item) => item.description === 'src'));
  const folderContext = await contextProvider.resolveAttachments(
    [{ provider: 'folder', itemId: 'src', label: 'src' }],
    ''
  );
  assert.ok(folderContext[0].content.includes('authService.js'));

  const codeItems = await contextProvider.searchProviderItems('code', 'verifyAuthToken');
  const codeContext = await contextProvider.resolveAttachments(
    [{ provider: 'code', itemId: codeItems[0].id, label: codeItems[0].label }],
    ''
  );
  assert.ok(codeContext[0].content.includes('verifyAuthToken'));
  assert.ok(codeContext[0].title.includes('authService.js'));

  const noEditorContext = await contextProvider.resolveAttachments(
    [{ provider: 'current_file', label: 'Current File' }],
    ''
  );
  assert.ok(noEditorContext[0].content.includes('No active editor'));

  const diffContext = await contextProvider.resolveAttachments(
    [{ provider: 'git_diff', label: 'Git Diff' }],
    ''
  );
  assert.ok(diffContext[0].content.includes('Git') || diffContext[0].content.includes('uncommitted'));

  const problemContext = await contextProvider.resolveAttachments(
    [{ provider: 'problems', label: 'Problems' }],
    ''
  );
  assert.ok(problemContext[0].content.includes('[Warning] Test warning'));

  const terminalContext = await contextProvider.resolveAttachments(
    [{ provider: 'terminal', label: 'Terminal' }],
    ''
  );
  assert.ok(terminalContext[0].content.includes('does not expose existing terminal scrollback'));

  const ruleContext = await contextProvider.resolveAttachments(
    [{ provider: 'rules', label: 'Rules' }],
    ''
  );
  assert.ok(ruleContext[0].content.includes('Clean Code Standards'));

  const codebaseContext = await contextProvider.resolveAttachments(
    [{ provider: 'codebase', label: 'Codebase' }],
    'verifyAuthToken'
  );
  assert.ok(codebaseContext[0].content.includes('verifyAuthToken'));

  const docsContext = await contextProvider.resolveAttachments(
    [{ provider: 'docs', label: 'Docs' }],
    'SecretStorage'
  );
  assert.ok(docsContext[0].content.includes('SecretStorage'));

  // 4. BuiltInToolsRunner sandboxing & permissions
  const mockVscode = {
    workspace: { workspaceFolders: [{ uri: { fsPath: tmpRoot } }] },
    window: { terminals: [], activeTextEditor: null },
    languages: { getDiagnostics: () => [] }
  };
  const toolsRunner = new BuiltInToolsRunner(mockVscode, cfgMgr, indexer);
  const readOut = await toolsRunner.execute('read_file', { path: 'src/authService.js' });
  assert.ok(readOut.includes('verifyAuthToken'));

  await assert.rejects(
    () => toolsRunner.execute('read_file', { path: '../outside.txt' }),
    /Access denied outside workspace root/
  );
  const outsideToolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-outside-'));
  fs.writeFileSync(path.join(outsideToolDir, 'secret.txt'), 'outside workspace', 'utf8');
  const outsideToolLink = path.join(tmpRoot, 'linked-outside');
  fs.symlinkSync(outsideToolDir, outsideToolLink, 'junction');
  await assert.rejects(
    () => toolsRunner.execute('read_file', { path: path.join('linked-outside', 'secret.txt') }),
    /Access denied outside workspace root/
  );
  fs.rmSync(outsideToolLink, { recursive: true, force: true });
  fs.rmSync(outsideToolDir, { recursive: true, force: true });
  assert.strictEqual(
    toolsRunner.requiresApproval('run_terminal_command', { command: 'Remove-Item -Recurse -Force build' }),
    true
  );
  await assert.rejects(
    () => toolsRunner.execute('run_terminal_command', { command: 'Remove-Item -Recurse -Force build' }),
    /Dangerous terminal command blocked/
  );
  await assert.rejects(
    () => toolsRunner.execute('create_rule_block', { name: 'r', content: 'c' }),
    /Excluded/
  );

  const contextSearchMessages = [];
  const failedContextSearch = Object.create(SidebarProvider.prototype);
  failedContextSearch._contextProviders = {
    async searchProviderItems() {
      throw new Error('Documentation source unavailable.');
    }
  };
  failedContextSearch.postMessage = (message) => contextSearchMessages.push(message);
  await failedContextSearch._handleMessage({
    type: 'searchContextProvider',
    providerId: 'docs',
    requestId: 7,
    query: 'example'
  });
  assert.deepStrictEqual(contextSearchMessages[0], {
    type: 'contextProviderResults',
    providerId: 'docs',
    requestId: 7,
    items: [],
    error: 'Documentation source unavailable.'
  });

  const modelListMessages = [];
  let modelListConfig;
  const modelListProvider = Object.create(SidebarProvider.prototype);
  modelListProvider._config = {
    getActiveProfile: () => ({
      models: [{ id: 'existing-model', provider: 'openai', secretKeyId: 'stored-openai-key' }]
    })
  };
  modelListProvider._llm = {
    async listModels(config) {
      modelListConfig = config;
      return [{ id: 'available-model', label: 'Available Model' }];
    }
  };
  modelListProvider.postMessage = (message) => modelListMessages.push(message);
  await modelListProvider._handleMessage({
    type: 'listModels',
    requestId: 21,
    provider: 'anthropic',
    modelId: 'existing-model',
    apiBase: 'https://api.anthropic.com/v1',
    apiKey: 'new-anthropic-key'
  });
  assert.strictEqual(modelListConfig.secretKeyId, undefined);
  assert.deepStrictEqual(modelListMessages[0], {
    type: 'modelsListed',
    requestId: 21,
    provider: 'anthropic',
    models: [{ id: 'available-model', label: 'Available Model' }]
  });
  await modelListProvider._handleMessage({
    type: 'listModels',
    requestId: 22,
    provider: 'openai',
    modelId: 'existing-model',
    apiBase: 'https://api.openai.com/v1',
    apiKey: ''
  });
  assert.strictEqual(modelListConfig.secretKeyId, 'stored-openai-key');

  // 5. SessionManager tests
  const wsState = createMockMemento();
  const sessMgr = new SessionManager(wsState);
  const s1 = await sessMgr.createSession();
  assert.deepStrictEqual(sessMgr.listSessions(), []);
  assert.strictEqual(wsState._raw.has('codepilot.sessions.v1'), true);
  await sessMgr.appendMessage(s1.id, { role: 'user', content: 'Explain verifyAuthToken' });
  await sessMgr.appendMessage(s1.id, { role: 'assistant', content: 'Original explanation' });
  await sessMgr.appendMessage(s1.id, {
    id: 'editable-prompt',
    role: 'user',
    content: 'Explain the function again'
  });
  await sessMgr.appendMessage(s1.id, { role: 'assistant', content: 'Later answer' });
  const removedPrompt = await sessMgr.truncateMessagesFrom(s1.id, 'editable-prompt');
  assert.strictEqual(removedPrompt.content, 'Explain the function again');
  assert.deepStrictEqual(
    s1.messages.map((message) => message.content),
    ['Explain verifyAuthToken', 'Original explanation']
  );
  assert.deepStrictEqual(sessMgr.listSessions().map((session) => session.id), [s1.id]);
  const s2 = await sessMgr.createSession();
  assert.notStrictEqual(s1.id, s2.id);
  assert.deepStrictEqual(sessMgr.listSessions().map((session) => session.id), [s1.id]);
  await sessMgr.appendMessage(s1.id, {
    id: 'edit-turn',
    role: 'user',
    content: 'Original prompt',
    mode: 'plan',
    skillIds: ['existing-skill']
  });
  await sessMgr.appendMessage(s1.id, { id: 'edit-turn-answer', role: 'assistant', content: 'Old answer' });
  await sessMgr.switchSession(s1.id);
  const editProvider = Object.create(SidebarProvider.prototype);
  editProvider._isEditingChatTurn = false;
  editProvider._activeChatTurn = null;
  editProvider._chatQueue = [];
  editProvider._mode = 'chat';
  editProvider._sessions = sessMgr;
  editProvider.pushFullState = async () => {};
  let resentEdit;
  editProvider._enqueueChatTurn = async (message) => {
    resentEdit = message;
    await sessMgr.appendMessage(s1.id, {
      id: 'resent-edit',
      role: 'user',
      content: message.text,
      mode: message.mode,
      skillIds: message.skillIds
    });
  };
  await editProvider._editAndResendMessage({
    sessionId: s1.id,
    messageId: 'edit-turn',
    clientMessageId: 'edited-client',
    text: 'Updated prompt',
    skillIds: ['new-skill']
  });
  assert.strictEqual(resentEdit.type, 'sendMessage');
  assert.strictEqual(resentEdit.mode, 'plan');
  assert.deepStrictEqual(resentEdit.skillIds, ['existing-skill', 'new-skill']);
  assert.strictEqual(s1.messages.some((message) => message.id === 'edit-turn-answer'), false);
  assert.strictEqual(s1.messages.at(-1).content, 'Updated prompt');
  const last = sessMgr.getLastNonEmptySession();
  assert.strictEqual(last.id, s1.id);

  // 6. Chat/Edit model diagnosis stays independent of conversation history
  const modelTestMessages = [];
  let testedModel;
  const modelTester = Object.create(SidebarProvider.prototype);
  modelTester._config = {
    getActiveProfile() {
      return {
        models: [{ title: 'Coder', model: 'coder-model', id: 'coder-id', roles: ['edit'] }]
      };
    },
    getModelForRole(role) {
      return role === 'edit'
        ? { title: 'Coder', model: 'coder-model', id: 'coder-id', roles: ['edit'] }
        : null;
    }
  };
  modelTester._llm = {
    async chat(options) {
      testedModel = options.modelConfig;
      assert.strictEqual(options.stream, false);
      assert.strictEqual(options.temperature, 0);
      assert.strictEqual(options.messages.length, 2);
      const prompt = options.messages[1].content;
      if (prompt.includes('oldName')) {
        return { content: 'function newName() { return 1; }' };
      }
      return { content: 'CodePilot test passed.' };
    }
  };
  modelTester.postMessage = (message) => modelTestMessages.push(message);
  await modelTester._testModel('edit', 'coder-id');
  assert.strictEqual(testedModel.model, 'coder-model');
  assert.strictEqual(modelTestMessages[0].success, true);
  assert.strictEqual(modelTestMessages[0].matched, true);
  await modelTester._testModel('chat');
  assert.strictEqual(modelTestMessages[1].success, false);
  assert.match(modelTestMessages[1].error, /No Chat model is assigned/);
  await modelTester._testModel('chat', 'coder-id');
  assert.strictEqual(modelTestMessages[2].success, false);
  assert.match(modelTestMessages[2].error, /No Chat model is assigned/);

  let testedCandidate;
  const candidateTestMessages = [];
  const candidateTester = Object.create(SidebarProvider.prototype);
  candidateTester._config = {
    getActiveProfile() {
      return {
        models: [{ id: 'existing-voyage-model', provider: 'voyage', secretKeyId: 'stored-voyage-key' }]
      };
    }
  };
  candidateTester._llm = {
    async rerankTexts(model, _query, _documents, _topK, apiKey) {
      testedCandidate = { model, apiKey };
      return [{ index: 0, score: 0.9, document: 'test' }];
    },
    async chat() {
      throw new Error('Rerank model must not be tested as chat.');
    }
  };
  candidateTester.postMessage = (message) => candidateTestMessages.push(message);
  await candidateTester._testModelCandidate({
    requestId: 31,
    provider: 'voyage',
    modelId: 'reranker-3',
    role: 'chat',
    apiBase: 'https://api.voyageai.com/v1',
    apiKey: 'temporary-voyage-key',
    existingModelId: 'existing-voyage-model'
  });
  assert.strictEqual(testedCandidate.model.model, 'reranker-3');
  assert.strictEqual(testedCandidate.model.secretKeyId, 'stored-voyage-key');
  assert.strictEqual(testedCandidate.apiKey, 'temporary-voyage-key');
  assert.deepStrictEqual(candidateTestMessages[0], {
    type: 'modelCandidateTestResult',
    requestId: 31,
    provider: 'voyage',
    modelId: 'reranker-3',
    success: true,
    message: 'Rerank request succeeded.'
  });
  candidateTester._llm.rerankTexts = async () => {
    throw new Error(
      'Rerank request failed (400): {"detail":"Model reranker-3 is not supported. Supported models are [\'rerank-3\', \'rerank-3-lite\', \'rerank-lite-1\']."}'
    );
  };
  await candidateTester._testModelCandidate({
    requestId: 32,
    provider: 'voyage',
    modelId: 'reranker-3',
    role: 'chat',
    apiBase: 'https://api.voyageai.com/v1',
    apiKey: 'temporary-voyage-key',
    existingModelId: 'existing-voyage-model'
  });
  assert.deepStrictEqual(candidateTestMessages[1], {
    type: 'modelCandidateTestResult',
    requestId: 32,
    provider: 'voyage',
    modelId: 'reranker-3',
    success: false,
    error: "This model ID isn't supported by Voyage AI.",
    supportedModels: ['rerank-3', 'rerank-3-lite', 'rerank-lite-1']
  });
  candidateTester._llm.chat = async () => {
    throw new Error(
      'Gemini request failed (503): {"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'
    );
  };
  await candidateTester._testModelCandidate({
    requestId: 33,
    provider: 'gemini',
    modelId: 'gemini-test',
    role: 'chat',
    apiBase: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'temporary-gemini-key'
  });
  assert.deepStrictEqual(candidateTestMessages[2], {
    type: 'modelCandidateTestResult',
    requestId: 33,
    provider: 'gemini',
    modelId: 'gemini-test',
    success: false,
    error: 'Google Gemini is temporarily unavailable (503). Provider says: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later. The model ID may still be valid; try again shortly.',
    supportedModels: [],
    retryable: true
  });
  candidateTester._llm.chat = async () => {
    throw new Error('Model request failed (401): {"error":{"message":"Invalid API key","type":"authentication_error"}}');
  };
  await candidateTester._testModelCandidate({
    requestId: 34,
    provider: 'openai',
    modelId: 'gpt-test',
    role: 'chat',
    apiKey: 'temporary-openai-key'
  });
  assert.strictEqual(candidateTestMessages[3].retryable, false);
  assert.match(candidateTestMessages[3].error, /rejected the API key/i);

  candidateTester._llm.chat = async () => {
    throw new Error('Model request failed (404): {"error":{"message":"model not found"}}');
  };
  await candidateTester._testModelCandidate({
    requestId: 35,
    provider: 'openrouter',
    modelId: 'missing-model',
    role: 'chat',
    apiKey: 'temporary-openrouter-key'
  });
  assert.match(candidateTestMessages[4].error, /couldn't find the model or API endpoint/i);

  let autocompleteTestRequests = 0;
  const autocompleteTestMessages = [];
  const autocompleteModelTester = Object.create(SidebarProvider.prototype);
  autocompleteModelTester._config = {
    getAvailableModels() {
      return [];
    },
    getModelForRole(role) {
      return role === 'chat' ? { title: 'OpenRouter Chat Model' } : null;
    }
  };
  autocompleteModelTester._llm = {
    async chat() {
      autocompleteTestRequests++;
      return { content: 'return a + b;' };
    }
  };
  autocompleteModelTester.postMessage = (message) => autocompleteTestMessages.push(message);
  await autocompleteModelTester._testModel('autocomplete');
  assert.strictEqual(autocompleteTestRequests, 0);
  assert.strictEqual(autocompleteTestMessages[0].success, false);
  assert.match(autocompleteTestMessages[0].error, /No Autocomplete model is assigned/);

  modelTester._config = {
    getActiveProfile() {
      return {
        models: [{ title: 'Voyage Rerank', model: 'rerank-2', id: 'rerank-id', roles: ['rerank'] }]
      };
    },
    getModelForRole(role) {
      return role === 'rerank'
        ? { title: 'Voyage Rerank', model: 'rerank-2', id: 'rerank-id', roles: ['rerank'] }
        : null;
    }
  };
  modelTester._llm.rerankTexts = async () => [{ index: 0, score: 0.91, document: 'test' }];
  await modelTester._testModel('rerank', 'rerank-id');
  assert.strictEqual(modelTestMessages[3].success, true);

  modelTester._llm.rerankTexts = async () => [{ index: 1, score: 0.91, document: 'test' }];
  await modelTester._testModel('rerank', 'rerank-id');
  assert.strictEqual(modelTestMessages[4].success, false);
  assert.match(modelTestMessages[4].error, /did not rank the clearly relevant authentication document first/);

  modelTester._config = {
    getActiveProfile() {
      return {
        models: [{ title: 'Cohere Embed', model: 'embed-v4.0', id: 'embed-id', roles: ['embed'] }]
      };
    },
    getModelForRole(role) {
      return role === 'embed'
        ? { title: 'Cohere Embed', model: 'embed-v4.0', id: 'embed-id', roles: ['embed'] }
        : null;
    }
  };
  modelTester._llm.embedTexts = async () => [[0.12, 0.24, 0.48]];
  await modelTester._testModel('embed', 'embed-id');
  assert.strictEqual(modelTestMessages[5].success, true);

  // 7. Stopping generation aborts the request and preserves partial output
  const chatSession = { id: 'chat-session', messages: [] };
  let activeChatSession = chatSession;
  const chatMessages = [];
  let generationSignal;
  const chatProvider = Object.create(SidebarProvider.prototype);
  chatProvider._mode = 'chat';
  chatProvider._abortController = null;
  chatProvider._activeChatTurn = null;
  chatProvider._chatQueue = [];
  chatProvider._chatQueueDrainPromise = null;
  chatProvider._pendingApprovals = new Map();
  chatProvider._sessions = {
    getActiveSession: () => activeChatSession,
    async switchSession(sessionId) {
      activeChatSession = { id: sessionId, messages: [] };
      return activeChatSession;
    },
    async appendMessage(_sessionId, message) {
      chatSession.messages.push(message);
    }
  };
  chatProvider.pushFullState = async () => {};
  chatProvider._config = {
    getModelForRole: () => ({ title: 'Local Llama', provider: 'ollama' }),
    getActiveProfile: () => ({
      rules: [],
      skills: [{
        id: 'skill-debug',
        name: 'Debugging',
        description: 'Diagnose failures.',
        trigger: 'debug',
        instructions: 'Identify the root cause and provide a verified fix.',
        enabled: true
      }],
      settings: { streamResponses: true, temperature: 0.2, maxTokens: 128 }
    })
  };
  chatProvider._contextProviders = {
    async resolveAttachments(attachments) {
      return attachments.some((attachment) => attachment.provider === 'codebase')
        ? [{ title: 'Codebase context', content: 'Workspace contains src/index.js.' }]
        : [];
    }
  };
  chatProvider.triggerReindex = async () => {};
  chatProvider._tools = {
    getEnabledSchemas: () => [],
    getReadOnlySchemas: () => toolSchema
  };
  let interruptedMessageWasPersistedBeforeEvent = false;
  chatProvider.postMessage = (message) => {
    if (message.type === 'streamEnd' && message.message) {
      interruptedMessageWasPersistedBeforeEvent = chatSession.messages.some(
        (saved) => saved.id === message.message.id
      );
    }
    chatMessages.push(message);
  };
  let capturedChatOptions;
  chatProvider._llm = {
    chat(options) {
      const { signal, onToken } = options;
      capturedChatOptions = options;
      generationSignal = signal;
      onToken('Partial response');
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          },
          { once: true }
        );
      });
    }
  };

  const generation = chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'Debug this workspace response',
    attachments: [],
    clientMessageId: 'client-image-test',
    imageAttachments: [
      { name: 'pasted-image.png', mimeType: 'image/png', data: 'aGVsbG8=' },
      { name: 'clip.mp4 frame 1', mimeType: 'image/jpeg', data: 'aGVsbG8=', isVideoFrame: true, videoTimestamp: 4 }
    ],
    videoAttachments: [{ name: 'clip.mp4', duration: 12, frameCount: 1 }],
    skillIds: ['skill-debug']
  });
  for (let attempt = 0; attempt < 10 && !generationSignal; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(generationSignal, 'generation should start with an abort signal');
  assert.deepStrictEqual(capturedChatOptions.tools, []);
  assert.ok(
    capturedChatOptions.messages.some((message) =>
      String(message.content).includes('Active Skills')
    ),
    'selected skill instructions should be included in the system prompt'
  );
  const systemPrompt = capturedChatOptions.messages.find((message) => message.role === 'system').content;
  assert.match(systemPrompt, /Avoid vague, incomplete, unrelated, or repetitive responses/);
  assert.match(systemPrompt, /Do not repeat phrases or produce nonsensical text/);
  const imageTurnMessage = capturedChatOptions.messages.find((message) => message.role === 'user');
  assert.deepStrictEqual(imageTurnMessage.content[1], {
    type: 'image',
    mimeType: 'image/png',
    data: 'aGVsbG8='
  });
  assert.match(imageTurnMessage.content[0].text, /12\.0 seconds.*1 sampled frames/s);
  assert.match(imageTurnMessage.content[2].text, /Frame 1 of video clip\.mp4 at 0:04/);
  assert.deepStrictEqual(imageTurnMessage.content[3], {
    type: 'image',
    mimeType: 'image/jpeg',
    data: 'aGVsbG8='
  });
  assert.strictEqual(chatSession.messages[0].clientMessageId, 'client-image-test');
  assert.deepStrictEqual(chatSession.messages[0].attachments[0], {
    provider: 'image',
    label: 'pasted-image.png'
  });
  assert.deepStrictEqual(chatSession.messages[0].attachments[1], {
    provider: 'video',
    label: 'clip.mp4'
  });
  assert.strictEqual(JSON.stringify(chatSession.messages[0]).includes('aGVsbG8='), false);
  await chatProvider._handleMessage({ type: 'switchSession', sessionId: 'other-chat-session' });
  await generation;
  assert.strictEqual(activeChatSession.id, 'other-chat-session');
  const stoppedStream = chatMessages.find((message) => message.type === 'streamEnd');
  assert.strictEqual(
    chatMessages.find((message) => message.type === 'sessionMessageAdded').sessionId,
    chatSession.id
  );
  assert.strictEqual(
    chatMessages.find((message) => message.type === 'streamStart').sessionId,
    chatSession.id
  );
  assert.strictEqual(stoppedStream.sessionId, chatSession.id);
  assert.strictEqual(stoppedStream.aborted, true);
  assert.strictEqual(stoppedStream.message.content, 'Partial response');
  assert.strictEqual(stoppedStream.message.interrupted, true);
  assert.strictEqual(interruptedMessageWasPersistedBeforeEvent, true);
  assert.strictEqual(chatSession.messages[1].content, 'Partial response');

  chatProvider._llm.chat = async ({ onToken }) => {
    onToken('Complete response');
    return { content: 'Complete response', toolCalls: [], doneReason: 'stop' };
  };
  chatMessages.length = 0;
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'Reply briefly',
    attachments: []
  });
  const normalCompletion = chatMessages.find((message) => message.type === 'streamEnd');
  assert.strictEqual(normalCompletion.warning, undefined, 'normal stop should not warn');

  let toolsForGreeting;
  chatProvider._llm.chat = async ({ tools, onToken }) => {
    toolsForGreeting = tools;
    onToken('Hi!');
    return { content: 'Hi!', toolCalls: [] };
  };
  chatMessages.length = 0;
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'hi',
    attachments: []
  });
  assert.deepStrictEqual(toolsForGreeting, [], 'greetings should not inherit recent workspace tools');

  let toolsForHowTo;
  chatProvider._llm.chat = async ({ tools, onToken }) => {
    toolsForHowTo = tools;
    onToken('Here is how to fix the warning.');
    return { content: 'Here is how to fix the warning.', toolCalls: [] };
  };
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'How do I fix this warning?',
    attachments: []
  });
  assert.deepStrictEqual(toolsForHowTo, [], 'general how-to questions should not receive workspace tools');

  let toolsForAttachedExplanation;
  let messagesForAttachedExplanation;
  chatProvider._llm.chat = async ({ tools, messages, onToken }) => {
    toolsForAttachedExplanation = tools;
    messagesForAttachedExplanation = messages;
    onToken('I can explain the attached context directly.');
    return { content: 'I can explain the attached context directly.', toolCalls: [] };
  };
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'Explain this',
    attachments: [{ provider: 'codebase', label: 'Codebase' }]
  });
  assert.deepStrictEqual(
    toolsForAttachedExplanation,
    [],
    '@codebase context alone should not trigger workspace tool use'
  );
  assert.ok(messagesForAttachedExplanation.some((message) =>
    String(message.content).includes('Workspace contains src/index.js.')
  ));

  let toolsForContext;
  let messagesForContext;
  chatProvider._llm.chat = async ({ tools, messages, onToken }) => {
    toolsForContext = tools;
    messagesForContext = messages;
    onToken('I will use the attached context.');
    return { content: 'I will use the attached context.', toolCalls: [] };
  };
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'Search the attached codebase for authentication',
    attachments: [{ provider: 'codebase', label: 'Codebase' }]
  });
  assert.deepStrictEqual(toolsForContext, [], 'Chat mode must not provide model-callable workspace tools');
  assert.ok(messagesForContext.some((message) =>
    String(message.content).includes('Workspace contains src/index.js.')
  ));

  let toolsForAgentHowTo;
  let mcpSyncCount = 0;
  chatProvider._tools.getEnabledSchemas = () => toolSchema;
  chatProvider._mcp = {
    async sync() { mcpSyncCount += 1; },
    getToolDefinitions: () => []
  };
  chatProvider._llm.chat = async ({ tools, onToken }) => {
    toolsForAgentHowTo = tools;
    onToken('Here is a general explanation.');
    return { content: 'Here is a general explanation.', toolCalls: [] };
  };
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'How do I fix this warning?',
    attachments: [],
    mode: 'agent'
  });
  assert.deepStrictEqual(toolsForAgentHowTo, [], 'Agent mode should not receive tools for general how-to questions');
  assert.strictEqual(mcpSyncCount, 0, 'Agent mode should not connect MCP tools for general questions');

  chatProvider._llm.chat = async ({ onToken }) => {
    onToken('Partial response');
    return { content: 'Partial response', toolCalls: [], doneReason: 'length' };
  };
  chatMessages.length = 0;
  await chatProvider._handleMessage({
    type: 'sendMessage',
    text: 'Explain this fully',
    attachments: []
  });
  const tokenLimitedCompletion = chatMessages.find((message) => message.type === 'streamEnd');
  assert.strictEqual(tokenLimitedCompletion.message.content, 'Partial response');
  assert.strictEqual(tokenLimitedCompletion.message.incomplete, true);
  assert.match(tokenLimitedCompletion.warning, /output-token limit.*Increase Chat max tokens/);

  const queuedSession = { id: 'queued-chat-session', messages: [] };
  const queuedMessages = [];
  const queuedProvider = Object.create(SidebarProvider.prototype);
  queuedProvider._mode = 'chat';
  queuedProvider._abortController = null;
  queuedProvider._activeChatTurn = null;
  queuedProvider._chatQueue = [];
  queuedProvider._chatQueueDrainPromise = null;
  queuedProvider._pendingApprovals = new Map();
  queuedProvider._sessions = {
    async getActiveSession() { return queuedSession; },
    getSession(sessionId) { return sessionId === queuedSession.id ? queuedSession : null; },
    async appendMessage(_sessionId, message) { queuedSession.messages.push(message); }
  };
  queuedProvider._config = {
    getModelForRole: () => ({ title: 'Queue Test Model' }),
    getActiveProfile: () => ({
      rules: [],
      skills: [],
      settings: { streamResponses: true, temperature: 0.2, maxTokens: 128 }
    })
  };
  queuedProvider._contextProviders = { resolveAttachments: async () => [] };
  queuedProvider._tools = { getEnabledSchemas: () => [] };
  queuedProvider.postMessage = (message) => queuedMessages.push(message);
  let resolveFirstQueuedResponse;
  const queuedModelCalls = [];
  queuedProvider._llm = {
    chat(options) {
      queuedModelCalls.push(options);
      if (queuedModelCalls.length === 1) {
        return new Promise((resolve) => {
          resolveFirstQueuedResponse = () => {
            options.onToken('First response');
            resolve({ content: 'First response', toolCalls: [] });
          };
        });
      }
      options.onToken('Second response');
      return Promise.resolve({ content: 'Second response', toolCalls: [] });
    }
  };

  const firstQueuedRequest = queuedProvider._handleMessage({
    type: 'sendMessage', text: 'First queued prompt', attachments: [], skillIds: [], sessionId: queuedSession.id,
    clientMessageId: 'queued-client-1'
  });
  for (let attempt = 0; attempt < 10 && !resolveFirstQueuedResponse; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.strictEqual(queuedModelCalls.length, 1, 'the first queued prompt should start immediately');

  const secondQueuedRequest = queuedProvider._handleMessage({
    type: 'sendMessage', text: 'Second queued prompt', attachments: [], skillIds: [], sessionId: queuedSession.id,
    clientMessageId: 'queued-client-2'
  });
  for (let attempt = 0; attempt < 10 && queuedProvider._chatQueue.length === 0; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.strictEqual(queuedProvider._chatQueue.length, 1, 'a prompt sent during streaming should be queued');
  assert.strictEqual(queuedModelCalls.length, 1, 'the queued prompt must not run concurrently');
  assert.ok(
    queuedMessages.some((message) =>
      message.type === 'chatQueueUpdate' &&
      message.queuedCount === 1 &&
      message.queuedMessageIds.includes('queued-client-2')
    ),
    'the webview should be told when a prompt is queued'
  );
  resolveFirstQueuedResponse();
  await Promise.all([firstQueuedRequest, secondQueuedRequest]);
  assert.strictEqual(queuedModelCalls.length, 2, 'the queued prompt should run after the active response');
  assert.deepStrictEqual(
    queuedSession.messages.filter((message) => message.role === 'user').map((message) => message.content),
    ['First queued prompt', 'Second queued prompt']
  );
  assert.deepStrictEqual(
    queuedSession.messages.filter((message) => message.role === 'assistant').map((message) => message.content),
    ['First response', 'Second response']
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('All CodePilot AI tests passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
