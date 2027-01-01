'use strict';

import { existsSync, promises as fsPromises, readFileSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { dirname, extname, join, resolve, sep } from 'path';
import { Buffer } from 'buffer';
import { CONTEXT_PROVIDERS } from '../context/contextProviders.js';
import { SmartContextEngine } from '../context/smartContextEngine.js';
import { sanitizeMcpServer } from '../core/configManager.js';

const execFileAsync = promisify(execFile);

function shouldProvideWorkspaceTools(text) {
  const normalized = String(text || '').trim().toLowerCase();
  if (!normalized) return false;

  const hasFilePath =
    /(?:^|[\s"'`])[\w.-]+(?:[\\/][\w.-]+)+|(?:^|[\s"'`])[\w.-]+\.[a-z0-9]{1,8}\b/i.test(normalized);
  if (hasFilePath) return true;

  const hasWorkspaceReference =
    /\b(?:workspace|repo|repository|project|codebase|file|files|folder|directory|current file|git|terminal|diagnostic|problem|diff|extension)\b/.test(normalized);
  const hasWorkspaceAction =
    /\b(?:search|find|read|open|show|check|test|build|run|install|debug|edit|create|delete|refactor|rename|list|grep|fix|change|update|modify|review|inspect|analy[sz]e|locate|contain|defined|responsible)\b/.test(normalized);
  const isHowToQuestion = /^(?:how\b|what\b|why\b|when\b|where\b)/.test(normalized);
  if (isHowToQuestion) {
    const hasSpecificWorkspaceReference =
      /\b(?:my|this|current|open|active)\s+(?:workspace|repo|repository|project|codebase|file|folder|directory|extension)\b|\bthe\s+(?:workspace|repo|repository|project|codebase|current file|current project)\b/.test(normalized);
    return hasWorkspaceAction && hasSpecificWorkspaceReference;
  }
  if (hasWorkspaceReference && hasWorkspaceAction) return true;

  if (/\b(?:use|call|invoke|run)\s+(?:the\s+)?(?:mcp|workspace|read|search|edit|file|codebase)?\s*tools?\b/.test(normalized)) {
    return true;
  }
  if (/\b(?:use|call|invoke)\s+(?:the\s+)?[\w-]*_(?:search|read|file|symbol|diff)\b/.test(normalized)) {
    return true;
  }

  const isDirectEditRequest =
    /^(?:please\s+)?(?:fix|implement|add|create|edit|change|update|delete|refactor|rename)\b.*\b(?:workspace|repo|repository|project|file|code|function|class|method|test|feature|component|module|endpoint|parser|bug|error|issue)\b/.test(normalized);
  return isDirectEditRequest;
}

function getExplicitlyRequestedToolNames(text) {
  const normalized = String(text || '').toLowerCase();
  const toolNames = new Set([
    'grep_search',
    'find_symbol',
    'file_glob_search',
    'codebase_search',
    'read_file',
    'ls',
    'view_diff',
    'read_currently_open_file',
    'view_problems'
  ].filter((name) => new RegExp(`\\b${name}\\b`, 'i').test(normalized)));
  if (/\b(?:all\s+)?occurrences?\s+of\b|\bsearch\b.{0,60}\b(?:for|matches|occurrences?)\b/.test(normalized)) {
    toolNames.add('grep_search');
  }
  if (
    /\b(?:locate|find)\s+(?:the\s+)?(?:symbol|function|class|method|variable|component)\b/.test(normalized) ||
    /\blocate\s+(?:the\s+)?[a-z_$][\w$]*\b/.test(normalized) ||
    /\bfind\s+(?:the\s+)?[a-z_$][\w$]*\b/.test(normalized) &&
      !/\bfind\s+(?:all|files?|folders?|directories?|matches|occurrences?)\b/.test(normalized)
  ) {
    toolNames.add('find_symbol');
  }
  if (
    /\b(?:list|show|find)\b.{0,100}\bfiles?\b/.test(normalized) &&
    (/\.[a-z0-9]{1,6}\b/.test(normalized) || /\bmaxdepth\b/.test(normalized))
  ) {
    toolNames.add('file_glob_search');
  }
  if (/\b(?:list|show)\b.{0,60}\b(?:contents|entries)\b.{0,40}\b(?:folder|directory)\b/.test(normalized)) {
    toolNames.add('ls');
  }
  return [...toolNames];
}

const MAX_IMAGE_COUNT = 8;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function validateImageAttachments(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_IMAGE_COUNT) {
    throw new Error(`This message contains too many image attachments or sampled video frames (maximum ${MAX_IMAGE_COUNT}).`);
  }

  let totalBytes = 0;
  return input.map((image) => {
    if (!image || typeof image !== 'object' || !ALLOWED_IMAGE_TYPES.has(image.mimeType)) {
      throw new Error('Unsupported image type. Use PNG, JPEG, WebP, or GIF.');
    }
    const data = image.data;
    if (
      typeof data !== 'string' ||
      data.length === 0 ||
      data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
    ) {
      throw new Error('An attached image has invalid or oversized image data.');
    }
    const decoded = Buffer.from(data, 'base64');
    if (decoded.toString('base64') !== data) {
      throw new Error('An attached image has invalid or oversized image data.');
    }
    const size = decoded.length;
    if (size === 0 || size > MAX_IMAGE_BYTES) {
      throw new Error('Each image must be 4 MB or smaller.');
    }
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new Error('Images must total 8 MB or less per message.');
    }
    const name = typeof image.name === 'string'
      ? image.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160)
      : '';
    if (
      image.isVideoFrame === true &&
      (!Number.isFinite(image.videoTimestamp) || image.videoTimestamp < 0 || image.videoTimestamp > 120)
    ) {
      throw new Error('An attached video frame has an invalid timestamp.');
    }
    return {
      name: name || 'image',
      mimeType: image.mimeType,
      data,
      ...(image.isVideoFrame === true
        ? { isVideoFrame: true, videoTimestamp: image.videoTimestamp }
        : {})
    };
  });
}

function validateVideoAttachments(input, imageAttachments) {
  const videoFrames = imageAttachments.filter((image) => image.isVideoFrame);
  if (input === undefined) {
    if (videoFrames.length > 0) throw new Error('Video frames were received without video metadata.');
    return [];
  }
  if (!Array.isArray(input) || input.length > 1) {
    throw new Error('Attach one video per message.');
  }
  if (input.length === 0) {
    if (videoFrames.length > 0) throw new Error('Video frames were received without video metadata.');
    return [];
  }
  const video = input[0];
  if (!video || typeof video !== 'object') throw new Error('Invalid video attachment.');
  const duration = Number(video.duration);
  const frameCount = Number(video.frameCount);
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > 120 ||
    !Number.isInteger(frameCount) ||
    frameCount < 1 ||
    frameCount > 4 ||
    videoFrames.length !== frameCount
  ) {
    throw new Error('Video must be 2 minutes or shorter and include 1-4 sampled frames.');
  }
  const name = typeof video.name === 'string'
    ? video.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160)
    : '';
  return [{ name: name || 'video', duration, frameCount }];
}

class SidebarProvider {
  /**
   * @param {typeof import('vscode')} vscode
   * @param {import('vscode').ExtensionContext} context
   * @param {Object} services
   */
  constructor(vscode, context, services) {
    this._vscode = vscode;
    this._context = context;
    this._secrets = services.secretManager;
    this._config = services.configManager;
    this._sessions = services.sessionManager;
    this._llm = services.llmClient;
    this._indexer = services.indexer;
    this._indexerReady = services.indexerReady;
    this._smartContext = new SmartContextEngine(this._indexer);
    this._sessionSmartContext = new Map(); // sessionId -> { query, contextText, summary, timestamp }
    this._contextProviders = services.contextProviders;
    this._tools = services.toolsRunner;
    this._mcp = services.mcpClientManager;
    this._cli = services.cliManager;
    this._cliSessions = services.cliSessionManager;

    this._view = null;
    this._mode = 'chat'; // 'chat' | 'plan' | 'agent'
    this._abortController = null;
    this._activeChatTurn = null;
    this._activeChatMessageId = null;
    this._chatQueue = [];
    this._chatQueueDrainPromise = null;
    this._isEditingChatTurn = false;
    this._reindexPromise = null;
    this._reindexRoot = '';
    this._pendingApprovals = new Map();
    this._turnCheckpoints = new Map(); // assistantMsgId -> { sessionId, workspaceRoot, files: Map, reverted }
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._vscode.Uri.joinPath(this._context.extensionUri, 'webview-ui')]
    };
    webviewView.webview.html = this._getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => this._handleMessage(msg));
    this._warmUpActiveChatModel();
  }

  _warmUpActiveChatModel() {
    const chatModel = this._config?.getModelForRole?.('chat');
    if (chatModel && typeof this._llm?.warmUpModel === 'function') {
      Promise.resolve(this._llm.warmUpModel(chatModel)).catch(() => {});
    }
  }

  postMessage(payload) {
    if (this._view) {
      this._view.webview.postMessage(payload);
    }
  }

  async pushFullState() {
    const publicConfig = await this._config.getPublicState();
    const activeSession = await this._sessions.getActiveSession();
    const lastSession = this._sessions.getLastNonEmptySession();
    this.postMessage({
      type: 'stateUpdate',
      state: {
        mode: this._mode,
        config: publicConfig,
        indexStatus: this._indexer.getStatus(),
        mcpServers: this._mcp?.getServerStatus(publicConfig.profile.mcpServers || []) || [],
        activeSession,
        lastSessionSummary: lastSession
          ? { id: lastSession.id, title: lastSession.title, messageCount: lastSession.messages.length }
          : null,
        sessions: this._sessions.listSessions(),
        contextProviders: CONTEXT_PROVIDERS,
        cliSessions: await this._cliSessions.getUiState(),
        cliHistoryMigrated: true
      }
    });
  }

  async cycleMode() {
    const order = ['chat', 'plan', 'agent'];
    this._mode = order[(order.indexOf(this._mode) + 1) % order.length];
    await this.pushFullState();
    return this._mode;
  }

  async openSettings(tab = 'models') {
    this.postMessage({ type: 'navigateSettings', tab });
  }

  async sendSelectionToChat(text, fileName, lineRange) {
    this.postMessage({
      type: 'prefillSelection',
      selection: {
        text,
        fileName,
        lineRange
      }
    });
  }

  async _handleMessage(msg) {
    try {
      // Stop must be handled immediately. Waiting for index loading here can
      // otherwise make the Stop button appear broken while a turn is active.
      if (msg.type === 'stopGeneration') {
        this._abortController?.abort();
        return;
      }
      if (msg.type !== 'ready') await this._indexerReady;

      switch (msg.type) {
        case 'ready':
          await this._cliSessions.importLegacySessions(msg.legacyCliSessions);
          await this.pushFullState();
          break;

        case 'setMode':
          if (['chat', 'plan', 'agent'].includes(msg.mode)) {
            this._mode = msg.mode;
            await this.pushFullState();
          }
          break;

        case 'sendMessage':
          if (this._isEditingChatTurn) {
            throw new Error('Wait for the prompt edit to finish before sending another message.');
          }
          await this._enqueueChatTurn(msg);
          break;

        case 'editAndResend':
          await this._editAndResendMessage(msg);
          break;

        case 'cliSendMessage':
          await this._runCliMessage(msg);
          break;

        case 'cliStop':
          this._cli?.stop(msg.cliId, msg.sessionId);
          break;

        case 'cliNewSession':
          await this._cliSessions.createSession(msg.cliId, msg.permissionMode);
          await this._pushCliState();
          break;

        case 'cliSwitchSession':
          if (!await this._cliSessions.switchSession(msg.cliId, msg.sessionId)) {
            throw new Error('That CLI session could not be found.');
          }
          await this._pushCliState();
          break;

        case 'cliDeleteSession':
          if (this._cli?.isRunningSession(msg.cliId, msg.sessionId)) {
            this._cli.stop(msg.cliId, msg.sessionId);
          }
          await this._cliSessions.deleteSession(msg.cliId, msg.sessionId);
          await this._pushCliState();
          break;

        case 'cliSetPermissionMode':
          if (!await this._cliSessions.setPermissionMode(msg.cliId, msg.sessionId, msg.permissionMode)) {
            throw new Error('That CLI session could not be found.');
          }
          await this._pushCliState();
          break;

        case 'toolApprovalResponse': {
          const pending = this._pendingApprovals.get(msg.approvalId);
          if (pending) {
            this._pendingApprovals.delete(msg.approvalId);
            pending.cleanup();
            pending.resolve(Boolean(msg.approved));
          }
          break;
        }

        case 'searchContextProvider': {
          let items;
          let error;
          try {
            items = await this._contextProviders.searchProviderItems(msg.providerId, msg.query);
          } catch (err) {
            items = [];
            error = err.message || 'Context search failed.';
          }
          this.postMessage({
            type: 'contextProviderResults',
            providerId: msg.providerId,
            requestId: msg.requestId,
            items,
            error
          });
          break;
        }

        case 'newSession':
          await this._stopActiveChatTurn();
          await this._sessions.createSession();
          await this.pushFullState();
          break;

        case 'switchSession':
          if (msg.sessionId !== (await this._sessions.getActiveSession()).id) {
            await this._stopActiveChatTurn();
          }
          await this._sessions.switchSession(msg.sessionId);
          await this.pushFullState();
          break;

        case 'restoreLastSession': {
          const last = this._sessions.getLastNonEmptySession();
          if (last) {
            if (last.id !== (await this._sessions.getActiveSession()).id) {
              await this._stopActiveChatTurn();
            }
            await this._sessions.switchSession(last.id);
            await this.pushFullState();
          }
          break;
        }

        case 'deleteSession':
          if (msg.sessionId === (await this._sessions.getActiveSession()).id) {
            await this._stopActiveChatTurn();
          }
          await this._sessions.deleteSession(msg.sessionId);
          this._sessionSmartContext.delete(msg.sessionId);
          await this.pushFullState();
          break;

        case 'deleteMessage':
          await this._sessions.deleteMessage(msg.sessionId, msg.messageId);
          await this.pushFullState();
          break;

        case 'revertCheckpoint':
          await this._revertCheckpoint(msg);
          break;

        case 'regenerateMessage': {
          const session = await this._sessions.getActiveSession();
          if (!session || session.id !== msg.sessionId) break;
          const idx = session.messages.findIndex((m) => m.id === msg.messageId);
          if (idx === -1) break;
          let prevUser = null;
          for (let i = idx - 1; i >= 0; i--) {
            if (session.messages[i].role === 'user') {
              prevUser = session.messages[i];
              break;
            }
          }
          if (!prevUser) break;
          await this._sessions.deleteMessage(session.id, msg.messageId);
          await this.pushFullState();
          await this._enqueueChatTurn({
            type: 'sendMessage',
            sessionId: session.id,
            text: prevUser.content || '',
            mode: prevUser.mode || this._mode,
            attachments: prevUser.attachments || [],
            skillIds: prevUser.skillIds || []
          });
          break;
        }

        case 'continueMessage': {
          const session = await this._sessions.getActiveSession();
          if (!session || session.id !== msg.sessionId) break;
          await this._enqueueChatTurn({
            type: 'sendMessage',
            sessionId: session.id,
            text: 'Continue from where you left off without repeating earlier content.',
            mode: this._mode,
            attachments: [],
            skillIds: []
          });
          break;
        }

        case 'setRoleModel':
          await this._config.setRoleModel(msg.role, msg.modelId, msg.modelSlug);
          await this.pushFullState();
          if (msg.role === 'chat') this._warmUpActiveChatModel();
          break;

        case 'testModel':
          await this._testModel(msg.role, msg.modelId);
          break;

        case 'testModelCandidate':
          await this._testModelCandidate(msg);
          break;

        case 'revealApiKey': {
          const profile = this._config.getActiveProfile();
          const target = profile.models.find((m) => m.id === msg.modelId);
          const apiKey = target?.secretKeyId
            ? (await this._secrets.getApiKey(target.secretKeyId)) || ''
            : '';
          this.postMessage({
            type: 'apiKeyRevealed',
            modelId: msg.modelId,
            apiKey
          });
          break;
        }

        // Picker-specific model list fetch (for the top-bar model dropdown)
        case 'listPickerModels': {
          const pickerProvider = String(msg.provider || '');
          const profile = this._config.getActiveProfile();
          const pickerModel = profile.models.find(
            (m) => m.provider === pickerProvider && m.roles && m.roles.includes('chat')
          );
          if (!pickerModel) {
            this.postMessage({
              type: 'pickerModelsListed',
              requestId: msg.requestId,
              provider: pickerProvider,
              error: 'No configured model found for this provider.'
            });
            break;
          }
          try {
            const models = await this._llm.listModels(
              {
                title: pickerModel.title || pickerProvider,
                provider: pickerProvider,
                apiBase: String(pickerModel.apiBase || ''),
                requiresApiKey: !['ollama', 'lmstudio'].includes(pickerProvider),
                secretKeyId: pickerModel.secretKeyId
              },
              '',
              'chat'
            );
            this.postMessage({
              type: 'pickerModelsListed',
              requestId: msg.requestId,
              provider: pickerProvider,
              modelId: pickerModel.id,
              models
            });
          } catch (err) {
            this.postMessage({
              type: 'pickerModelsListed',
              requestId: msg.requestId,
              provider: pickerProvider,
              error: err.message || 'Unable to load models.'
            });
          }
          break;
        }

        case 'listModels':
        case 'listProviderModels': {
          const responseType = msg.type === 'listProviderModels'
            ? 'providerModelsListed'
            : 'modelsListed';
          const provider = String(msg.provider || '');
          const allowedProviders = [
            'openai', 'anthropic', 'gemini', 'openrouter', 'voyage',
            'cohere', 'jina', 'custom', 'ollama', 'lmstudio', 'huggingface'
          ];
          if (!allowedProviders.includes(provider)) {
            this.postMessage({
              type: responseType,
              requestId: msg.requestId,
              provider,
              error: 'Select a supported model provider.'
            });
            break;
          }

          const profile = this._config.getActiveProfile();
          const existingModel = profile.models.find(
            (model) => model.id === msg.modelId && model.provider === provider
          );
          const existingConnection = (profile.providerConnections || []).find(
            (connection) => connection.id === msg.connectionId && connection.provider === provider
          );
          try {
            const models = await this._llm.listModels(
              {
                title: existingConnection?.title || existingModel?.title || provider,
                provider,
                apiBase: String(msg.apiBase || existingConnection?.apiBase || ''),
                requiresApiKey: !['ollama', 'lmstudio'].includes(provider),
                secretKeyId: existingConnection?.secretKeyId || existingModel?.secretKeyId
              },
              typeof msg.apiKey === 'string' ? msg.apiKey : '',
              String(msg.role || 'chat')
            );
            this.postMessage({
              type: responseType,
              requestId: msg.requestId,
              provider,
              connectionId: msg.connectionId,
              models
            });
          } catch (err) {
            this.postMessage({
              type: responseType,
              requestId: msg.requestId,
              provider,
              connectionId: msg.connectionId,
              error: err.message || 'Unable to load models.'
            });
          }
          break;
        }

        case 'saveProviderConnection':
          await this._config.saveProviderConnection(msg.connection, msg.apiKey);
          await this.pushFullState();
          this.postMessage({
            type: 'providerConnectionSaved',
            requestId: msg.requestId,
            connectionId: msg.connection.id
          });
          break;

        case 'deleteProviderConnection':
          await this._config.deleteProviderConnection(msg.connectionId);
          await this.pushFullState();
          break;

        case 'saveModel':
          await this._config.saveModel(msg.model, msg.apiKey);
          await this.pushFullState();
          break;

        case 'deleteModel':
          await this._config.deleteModel(msg.modelId);
          await this.pushFullState();
          break;

        case 'setActiveProfile':
          await this._config.setActiveProfile(msg.profileId);
          await this._mcp?.sync(this._config.getActiveProfile().mcpServers || []);
          await this.pushFullState();
          break;

        case 'createProfile':
          await this._config.createProfile(msg.name, msg.cloneFromId);
          await this.pushFullState();
          break;

        case 'deleteProfile':
          await this._config.deleteProfile(msg.profileId);
          await this._mcp?.sync(this._config.getActiveProfile().mcpServers || []);
          await this.pushFullState();
          break;

        case 'saveRule':
          await this._config.saveRule(msg.rule);
          await this.pushFullState();
          break;

        case 'deleteRule':
          await this._config.deleteRule(msg.ruleId);
          await this.pushFullState();
          break;

        case 'saveSkill':
          await this._config.saveSkill(msg.skill);
          await this.pushFullState();
          break;

        case 'deleteSkill':
          await this._config.deleteSkill(msg.skillId);
          await this.pushFullState();
          break;

        case 'saveMcpServer': {
            const savedServer = await this._config.saveMcpServer(msg.server, msg.credentials);
            const statuses = await this._mcp.sync(
              this._config.getActiveProfile().mcpServers,
              { reconnect: true }
            );
            const status = statuses.find((server) => server.id === savedServer.id);
            await this.pushFullState();
            this.postMessage({
              type: 'mcpConnectResult',
              success: status?.status === 'connected',
              message: status?.status === 'connected'
                ? `Connected to ${savedServer.name} (${status.toolCount} tools discovered).`
                : status?.status === 'disabled'
                  ? `Saved ${savedServer.name}; it is disabled and was not connected.`
                  : `Saved ${savedServer.name}, but connection failed: ${status?.error || 'Unknown connection error.'}`
            });
            break;
        }

        case 'testMcpConnection': {
            const input = msg.server && typeof msg.server === 'object' ? msg.server : {};
            const existing = (this._config.getActiveProfile().mcpServers || []).find(
              (candidate) => candidate.id === input.id
            );
            const testId = input.id && (!existing || existing.transport === input.transport)
              ? input.id
              : `mcp-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            try {
              const server = sanitizeMcpServer({
                ...input,
                id: testId
              });
              if (!server) throw new Error('Provide a valid MCP server configuration before testing.');
              const result = await this._mcp.testConnection(server, msg.credentials);
              this.postMessage({
                type: 'mcpConnectionTestResult',
                requestId: msg.requestId,
                success: true,
                message: `Connection successful. Discovered ${result.toolCount} tool${result.toolCount === 1 ? '' : 's'}.`
              });
            } catch (error) {
              this.postMessage({
                type: 'mcpConnectionTestResult',
                requestId: msg.requestId,
                success: false,
                message: error.message || 'MCP connection test failed.'
              });
            }
            break;
        }

        case 'deleteMcpServer':
          await this._config.deleteMcpServer(msg.serverId);
          await this._mcp.sync(this._config.getActiveProfile().mcpServers);
          await this.pushFullState();
          break;

        case 'refreshMcpServers':
          await this._mcp.sync(this._config.getActiveProfile().mcpServers, { reconnect: true });
          await this.pushFullState();
          break;

        case 'setToolPermission':
          await this._config.setToolPermission(msg.toolName, msg.permission);
          await this.pushFullState();
          break;

        case 'setToolsMasterEnabled':
          await this._config.setToolsMasterEnabled(msg.enabled);
          await this.pushFullState();
          break;

        case 'toggleIndexing':
          await this._config.updateIndexingSettings({ enabled: Boolean(msg.enabled) });
          if (msg.enabled) await this.triggerReindex();
          await this.pushFullState();
          break;

        case 'reindexCodebase':
          await this.triggerReindex(true);
          break;

        case 'addDocSource': {
          const profile = this._config.getActiveProfile();
          const newDoc = {
            id: `doc-${Date.now()}`,
            title: String(msg.title || msg.url).trim(),
            url: String(msg.url || '').trim(),
            chunkCount: 0
          };
          const count = await this._indexer.indexDocumentationSource(newDoc);
          newDoc.chunkCount = count;
          const updatedDocs = [...(profile.indexing.docs || []), newDoc];
          await this._config.updateIndexingSettings({ docs: updatedDocs });
          await this.pushFullState();
          break;
        }

        case 'removeDocSource': {
          const profile = this._config.getActiveProfile();
          this._indexer.removeDocumentationSource(msg.docId);
          const updatedDocs = (profile.indexing.docs || []).filter((d) => d.id !== msg.docId);
          await this._config.updateIndexingSettings({ docs: updatedDocs });
          await this.pushFullState();
          break;
        }

        case 'updateGeneralSettings':
          await this._config.updateGeneralSettings(msg.settings);
          await this.pushFullState();
          break;

        case 'applyCodeBlock':
          await this._applyCodeToActiveEditor(msg.code);
          break;

        case 'editCodeBlock':
          await this._editCodeBlock(msg.code);
          break;

        case 'copyCodeBlock':
          await this._vscode.env.clipboard.writeText(String(msg.code || ''));
          this._vscode.window.setStatusBarMessage('CodePilot AI: Copied to clipboard', 2000);
          break;

        default:
          break;
      }
    } catch (err) {
      console.error('CodePilot message handler failed:', err);
      this.postMessage({
        type: 'errorToast',
        ...(typeof msg.clientMessageId === 'string' ? { clientMessageId: msg.clientMessageId } : {}),
        message: err.message || 'An unexpected error occurred.'
      });
    }
  }

  async _ensureGeminiWorkspaceTrusted() {
    const workspace = this._vscode.workspace;
    if (workspace.isTrusted === true) return true;
    if (typeof workspace.requestWorkspaceTrust !== 'function') {
      throw new Error('Gemini CLI requires a trusted workspace. Use VS Code Manage Workspace Trust and try again.');
    }

    const trustGranted = await workspace.requestWorkspaceTrust({ modal: true });
    if (trustGranted !== true && workspace.isTrusted !== true) {
      throw new Error('Gemini CLI was not started because workspace trust was declined. Trust this folder in VS Code and try again.');
    }
    return true;
  }

  async _runCliMessage(msg) {
    const cliId = msg.cliId;
    const prompt = typeof msg.prompt === 'string' ? msg.prompt.trim() : '';
    const workspaceRoot = this._vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    let workspaceTrusted = this._vscode.workspace.isTrusted === true;
    let session;
    let assistantMessageId;
    let responseText = '';
    let persistSessionId = Promise.resolve();

    try {
      if (!this._cli || !this._cliSessions) throw new Error('CLI integrations are unavailable.');
      if (!prompt) throw new Error('Enter a prompt first.');
      if (!workspaceRoot) throw new Error('Open a workspace folder before starting a CLI session.');
      if (cliId === 'gemini' && !workspaceTrusted) {
        workspaceTrusted = await this._ensureGeminiWorkspaceTrusted();
      }

      session = msg.sessionId
        ? this._cliSessions.getSession(msg.sessionId, cliId)
        : await this._cliSessions.getActiveSession(cliId);
      if (!session) throw new Error('That CLI session could not be found.');
      await this._cliSessions.switchSession(cliId, session.id);
      const permissionMode = ['readOnly', 'allowEdits'].includes(msg.permissionMode)
        ? msg.permissionMode
        : session.permissionMode;
      const turn = await this._cliSessions.beginTurn(cliId, session.id, prompt, permissionMode);
      assistantMessageId = turn.assistantMessageId;
      await this._pushCliState();

      const result = await this._cli.run({
        cliId,
        prompt,
        cwd: workspaceRoot,
        sessionId: this._cliSessions.getResumeId(session.id, cliId),
        sessionKey: session.id,
        permissionMode,
        workspaceTrusted,
        onEvent: (event) => {
          if (event.type === 'text') responseText += event.text;
          if (event.type === 'session') {
            persistSessionId = persistSessionId.then(() =>
              this._cliSessions.setCliSessionId(session.id, cliId, event.sessionId)
            );
          }
          this.postMessage({
            ...event,
            type: 'cliEvent',
            eventType: event.type,
            cliId,
            sessionId: session.id,
            correlationId: msg.correlationId
          });
        }
      });
      await persistSessionId;
      await this._cliSessions.finishTurn(
        session.id,
        cliId,
        assistantMessageId,
        responseText,
        result.error,
        result.stopped
      );
      await this._pushCliState();
    } catch (error) {
      if (session && assistantMessageId) {
        await this._cliSessions.finishTurn(
          session.id,
          cliId,
          assistantMessageId,
          responseText,
          error.message || 'Unable to start the CLI.'
        );
        await this._pushCliState();
      }
      this.postMessage({
        type: 'cliEvent',
        cliId,
        eventType: 'error',
        sessionId: session?.id || '',
        correlationId: msg.correlationId,
        message: error.message || 'Unable to start the CLI.'
      });
    }
  }

  async _pushCliState() {
    this.postMessage({
      type: 'cliStateUpdate',
      cliSessions: await this._cliSessions.getUiState(),
      cliHistoryMigrated: true
    });
  }

  async _testModelCandidate(msg) {
    const result = {
      type: 'modelCandidateTestResult',
      requestId: msg.requestId,
      provider: String(msg.provider || ''),
      modelId: String(msg.modelId || '').trim()
    };
    const sendResult = (success, details = {}) => {
      this.postMessage({ ...result, success, ...details });
    };
    const allowedProviders = [
      'openai', 'anthropic', 'gemini', 'openrouter', 'voyage',
      'cohere', 'jina', 'custom', 'ollama', 'lmstudio', 'huggingface'
    ];
    const allowedRoles = ['chat', 'edit', 'autocomplete', 'apply', 'embed', 'rerank'];
    if (!allowedProviders.includes(result.provider)) {
      sendResult(false, { error: 'Select a supported provider.' });
      return;
    }
    if (!result.modelId) {
      sendResult(false, { error: 'Enter a Model ID before testing it.' });
      return;
    }

    const requestedRole = String(msg.role || 'chat');
    if (!allowedRoles.includes(requestedRole)) {
      sendResult(false, { error: 'Select a supported model role to test.' });
      return;
    }
    const roleHint = /embed/i.test(result.modelId)
      ? 'embed'
      : /rerank/i.test(result.modelId)
        ? 'rerank'
        : '';
    const role = ['voyage', 'cohere', 'jina'].includes(result.provider) && roleHint
      ? roleHint
      : requestedRole;

    const profile = this._config.getActiveProfile();
    const existingModel = profile.models.find(
      (model) => model.id === msg.existingModelId && model.provider === result.provider
    );
    const modelConfig = {
      title: String(msg.modelTitle || `${result.provider} model test`),
      provider: result.provider,
      model: result.modelId,
      apiBase: String(msg.apiBase || ''),
      requiresApiKey: !['ollama', 'lmstudio'].includes(result.provider),
      secretKeyId: existingModel?.secretKeyId,
      completionOptions: {}
    };
    const suppliedApiKey = typeof msg.apiKey === 'string' ? msg.apiKey : '';

    try {
      if (role === 'embed') {
        const vectors = await this._llm.embedTexts(
          modelConfig,
          ['CodePilot model availability test'],
          suppliedApiKey
        );
        if (!vectors.length || !Array.isArray(vectors[0]) || vectors[0].length === 0) {
          throw new Error('The provider accepted the request but returned no embedding vector.');
        }
        sendResult(true, {
          message: `Embedding request succeeded (${vectors[0].length} dimensions).`
        });
        return;
      }

      if (role === 'rerank') {
        const reranked = await this._llm.rerankTexts(
          modelConfig,
          'CodePilot model availability test',
          ['A short provider model test document.'],
          1,
          suppliedApiKey
        );
        if (!reranked.length) {
          throw new Error('The provider accepted the request but returned no reranking results.');
        }
        sendResult(true, { message: 'Rerank request succeeded.' });
        return;
      }

      const response = await this._llm.chat({
        modelConfig,
        apiKey: suppliedApiKey,
        stream: false,
        temperature: 0,
        maxTokens: 16,
        messages: [
          {
            role: 'system',
            content: 'Reply with exactly: CodePilot model test passed.'
          },
          {
            role: 'user',
            content: 'Confirm that this model can respond.'
          }
        ]
      });
      if (!String(response.content || '').trim()) {
        throw new Error('The provider accepted the request but returned an empty response.');
      }
      sendResult(true, { message: 'Chat request succeeded.' });
    } catch (error) {
      const errorMessage = String(error.message || 'The model test request failed.').slice(0, 500);
      const failure = formatProviderTestFailure(errorMessage, result.provider, result.modelId);
      sendResult(false, {
        ...failure
      });
    }
  }

  async _testModel(role, modelId) {
    if (!['chat', 'edit', 'autocomplete', 'apply', 'embed', 'rerank'].includes(role)) {
      this.postMessage({
        type: 'modelTestResult',
        role,
        success: false,
        error: 'This model role cannot be tested.'
      });
      return;
    }

    const model = modelId
      ? this._config.getAvailableModels(role).find((candidate) => candidate.id === modelId)
      : this._config.getModelForRole(role);
    if (!model) {
      this.postMessage({
        type: 'modelTestResult',
        role,
        success: false,
        error: `No ${role[0].toUpperCase()}${role.slice(1)} model is assigned.`
      });
      return;
    }

    try {
      if (role === 'embed') {
        const vectors = await this._llm.embedTexts(
          model,
          ['CodePilot embedding test']
        );
        this.postMessage({
          type: 'modelTestResult',
          role,
          modelTitle: model.title,
          success: vectors.length > 0 && Array.isArray(vectors[0]) && vectors[0].length > 0,
          matched: true,
          response: vectors.length > 0
            ? `Returned an embedding vector with ${vectors[0].length} dimensions.`
            : 'The embedding endpoint returned no vectors.',
          error: vectors.length > 0 ? undefined : 'The embedding endpoint returned no vectors.'
        });
        return;
      }
      if (role === 'rerank') {
        const reranked = await this._llm.rerankTexts(
          model,
          'The authentication service validates API tokens.',
          [
            'Authentication service: API tokens are validated against the secret store.',
            'Weather service: temperatures are converted between Celsius and Fahrenheit.'
          ],
          1
        );
        const rankedCorrectly =
          reranked.length > 0 &&
          reranked[0].index === 0 &&
          Number.isFinite(reranked[0].score);
        this.postMessage({
          type: 'modelTestResult',
          role,
          modelTitle: model.title,
          success: rankedCorrectly,
          matched: rankedCorrectly,
          response: reranked.length > 0
            ? `Ranked the authentication document as index ${reranked[0].index} with score ${reranked[0].score}.`
            : 'The rerank endpoint returned no results.',
          error: rankedCorrectly
            ? undefined
            : reranked.length === 0
              ? 'The rerank endpoint returned no results.'
              : 'The rerank endpoint did not rank the clearly relevant authentication document first.'
        });
        return;
      }
      const rolePrompts = {
        chat: {
          system: 'This is a model connection check. Follow the user instruction exactly and do not add any other text.',
          user: 'Reply with exactly: CodePilot test passed.',
          match: (text) => text.toLowerCase().includes('codepilot test passed')
        },
        edit: {
          system: 'You are a code editor. Return only the transformed code without markdown fences or commentary.',
          user: 'Change the JavaScript function name from "oldName" to "newName" in: function oldName() { return 1; }',
          match: (text) => text.includes('newName') && text.includes('oldName') === false
        },
        apply: {
          system: 'You merge a code update into existing source code. Return only the complete updated code without markdown fences or commentary.',
          user: 'Add a semicolon to the final line and return the complete code: const value = 1',
          match: (text) => text.includes('const value = 1;')
        },
        autocomplete: {
          system: 'Complete code at the cursor. Return only the continuation text, without markdown fences or commentary.',
          user: 'function add(a, b) {',
          match: (text) => text.includes('return') && text.includes('a') && text.includes('b')
        }
      };
      const prompt = rolePrompts[role] || rolePrompts.chat;
      const result = await this._llm.chat({
        modelConfig: model,
        stream: false,
        temperature: 0,
        maxTokens: 48,
        messages: [
          {
            role: 'system',
            content: prompt.system
          },
          {
            role: 'user',
            content: prompt.user
          }
        ]
      });
      const response = String(result.content || '').trim();
      const matched = response.length > 0 && prompt.match(response);
      this.postMessage({
        type: 'modelTestResult',
        role,
        modelTitle: model.title,
        success: matched,
        matched,
        response: response.slice(0, 240),
        error: response
          ? (matched ? undefined : `The ${role} model responded, but did not satisfy the role-specific test.`)
          : 'The model returned an empty response.'
      });
    } catch (err) {
      this.postMessage({
        type: 'modelTestResult',
        role,
        modelTitle: model.title,
        success: false,
        error: err.message || 'The model request failed.'
      });
    }
  }

  async triggerReindex(force = false) {
    const profile = this._config.getActiveProfile();
    if (!profile.indexing.enabled) return;
    const root = this._vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    if (!force && this._indexer.isIndexedFor(root)) return;
    if (this._reindexPromise && this._reindexRoot !== root) {
      try {
        await this._reindexPromise;
      } catch (_) {
        // Continue with the newly selected workspace after the previous run stops.
      }
      return this.triggerReindex(force);
    }

    if (!this._reindexPromise) {
      this._reindexRoot = root;
      this._reindexPromise = (async () => {
        const embedModel = this._config.getModelForRole('embed');
        await this._indexer.indexWorkspace(root, {
          chunkSizeLines: profile.indexing.chunkSizeLines,
          maxFileSizeKb: profile.indexing.maxFileSizeKb,
          embedModel,
          onProgress: (status) => {
            this.postMessage({ type: 'indexProgress', status });
          }
        });
        await this.pushFullState();
      })();
    }

    const reindexPromise = this._reindexPromise;
    try {
      await reindexPromise;
    } finally {
      if (this._reindexPromise === reindexPromise) {
        this._reindexPromise = null;
        this._reindexRoot = '';
      }
    }
  }

  async _stopActiveChatTurn() {
    const activeChatTurn = this._activeChatTurn;
    if (!activeChatTurn) return;
    this._abortController?.abort();
    await activeChatTurn;
  }

  async _editAndResendMessage(msg) {
    if (this._isEditingChatTurn) {
      throw new Error('Another prompt edit is already being processed.');
    }
    if (this._activeChatTurn || this._chatQueue.length > 0) {
      throw new Error('Wait for the active or queued chat messages to finish before editing a prompt.');
    }
    this._isEditingChatTurn = true;
    try {
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const activeSession = await this._sessions.getActiveSession();
      if (!sessionId || activeSession.id !== sessionId) {
        throw new Error('Switch back to the chat containing this prompt before resending it.');
      }

      const session = this._sessions.getSession(sessionId);
      const target = session?.messages?.find((message) => message.id === msg.messageId);
      if (!target || target.role !== 'user') {
        throw new Error('The user prompt to edit could not be found.');
      }
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (
        !text &&
        !(Array.isArray(msg.attachments) && msg.attachments.length > 0) &&
        !(Array.isArray(msg.imageAttachments) && msg.imageAttachments.length > 0) &&
        !(Array.isArray(msg.videoAttachments) && msg.videoAttachments.length > 0)
      ) {
        throw new Error('Enter a prompt before resending.');
      }

      const originalMessage = await this._sessions.truncateMessagesFrom(sessionId, target.id);
      await this.pushFullState();
      this._isEditingChatTurn = false;
      await this._enqueueChatTurn({
        ...msg,
        type: 'sendMessage',
        sessionId,
        text,
        mode: ['chat', 'plan', 'agent'].includes(originalMessage.mode)
          ? originalMessage.mode
          : this._mode,
        attachments: Array.isArray(originalMessage.attachments) ? originalMessage.attachments : [],
        skillIds: [...new Set([
          ...(Array.isArray(originalMessage.skillIds) ? originalMessage.skillIds : []),
          ...(Array.isArray(msg.skillIds) ? msg.skillIds : [])
        ])]
      });
    } finally {
      this._isEditingChatTurn = false;
    }
  }

  async _enqueueChatTurn(msg) {
    const activeSession = await this._sessions.getActiveSession();
    const queuedMessage = {
      ...msg,
      sessionId: msg.sessionId || activeSession.id,
      mode: ['chat', 'plan', 'agent'].includes(msg.mode) ? msg.mode : this._mode
    };
    let resolveCompletion;
    const completion = new Promise((resolve) => {
      resolveCompletion = resolve;
    });
    this._chatQueue.push({ message: queuedMessage, resolve: resolveCompletion });
    this._postChatQueueStatus();
    this._drainChatQueue();
    await completion;
  }

  _postChatQueueStatus() {
    this.postMessage({
      type: 'chatQueueUpdate',
      queuedCount: this._chatQueue.length,
      active: Boolean(this._activeChatTurn),
      activeMessageId: this._activeChatMessageId,
      queuedMessageIds: this._chatQueue.map((job) => job.message.clientMessageId).filter(Boolean)
    });
  }

  _drainChatQueue() {
    if (this._chatQueueDrainPromise) return;
    const drainPromise = (async () => {
      while (this._chatQueue.length > 0) {
        const job = this._chatQueue.shift();
        this._activeChatMessageId = job.message.clientMessageId || null;
        const activeChatTurn = this._runChatTurn(job.message);
        this._activeChatTurn = activeChatTurn;
        this._postChatQueueStatus();
        try {
          await activeChatTurn;
        } catch (err) {
          this.postMessage({
            type: 'errorToast',
            clientMessageId: job.message.clientMessageId,
            message: err.message || 'Unable to process the queued message.'
          });
        } finally {
          if (this._activeChatTurn === activeChatTurn) this._activeChatTurn = null;
          if (this._activeChatMessageId === job.message.clientMessageId) this._activeChatMessageId = null;
          job.resolve();
          this._postChatQueueStatus();
        }
      }
    })();
    this._chatQueueDrainPromise = drainPromise;
    drainPromise.then(
      () => {
        if (this._chatQueueDrainPromise === drainPromise) this._chatQueueDrainPromise = null;
      },
      (err) => {
        if (this._chatQueueDrainPromise === drainPromise) this._chatQueueDrainPromise = null;
        this.postMessage({
          type: 'errorToast',
          message: err.message || 'The chat queue stopped unexpectedly.'
        });
      }
    );
  }

  async _runChatTurn(msg) {
    const session = msg.sessionId && this._sessions.getSession
      ? this._sessions.getSession(msg.sessionId)
      : await this._sessions.getActiveSession();
    if (!session) throw new Error('The chat session for this queued message no longer exists.');
    const mode = ['chat', 'plan', 'agent'].includes(msg.mode) ? msg.mode : this._mode;
    const userText = String(msg.text || '').trim();
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    const imageAttachments = validateImageAttachments(msg.imageAttachments);
    const videoAttachments = validateVideoAttachments(msg.videoAttachments, imageAttachments);
    const needsWorkspaceTools = shouldProvideWorkspaceTools(userText);
    if (!userText && attachments.length === 0 && imageAttachments.length === 0) return;

    const abortController = new AbortController();
    this._abortController = abortController;
    const releaseAbortController = () => {
      if (this._abortController === abortController) this._abortController = null;
    };
    const userMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: userText,
      attachments: [
        ...attachments.map((a) => ({ provider: a.provider, label: a.label })),
        ...imageAttachments
          .filter((image) => !image.isVideoFrame)
          .map((image) => ({ provider: 'image', label: image.name })),
        ...videoAttachments.map((video) => ({ provider: 'video', label: video.name }))
      ],
      ...(typeof msg.clientMessageId === 'string' ? { clientMessageId: msg.clientMessageId.slice(0, 100) } : {}),
      skillIds: Array.isArray(msg.skillIds) ? msg.skillIds : [],
      mode,
      timestamp: Date.now()
    };
    try {
      await this._sessions.appendMessage(session.id, userMessage);
    } catch (err) {
      releaseAbortController();
      throw err;
    }
    this.postMessage({ type: 'sessionMessageAdded', sessionId: session.id, message: userMessage });
    if (abortController.signal.aborted) {
      releaseAbortController();
      return;
    }

    const chatModel = this._config.getModelForRole('chat');
    if (!chatModel) {
      this.postMessage({
        type: 'assistantError',
        sessionId: session.id,
        error: 'No Chat model configured. Open Models settings to add or select a Chat model.'
      });
      releaseAbortController();
      return;
    }

    const profile = this._config.getActiveProfile();
    if (mode === 'agent' && needsWorkspaceTools) await this._mcp?.sync(profile.mcpServers || []);
    const activeRules = profile.rules.filter((r) => r.enabled);
    const requestedSkillIds = new Set(Array.isArray(msg.skillIds) ? msg.skillIds : []);
    const lowerUserText = userText.toLowerCase();
    const activeSkills = (profile.skills || []).filter((skill) => {
      if (!skill.enabled) return false;
      if (requestedSkillIds.has(skill.id)) return true;
      const triggers = String(skill.trigger || '')
        .split(',')
        .map((trigger) => trigger.trim().toLowerCase())
        .filter(Boolean);
      return triggers.some((trigger) => lowerUserText.includes(trigger));
    });
    let contextBlocks;
    try {
      if (attachments.some((attachment) => attachment.provider === 'codebase')) {
        await this.triggerReindex();
      }
      contextBlocks = await this._contextProviders.resolveAttachments(attachments, userText);
      // Run progressive Smart Context retrieval for chat, plan, and agent modes
      // when the workspace is indexed, the user provided a query, and @codebase
      // is not already explicitly attached.
      const hasCodebaseAttachment = attachments.some((attachment) => attachment.provider === 'codebase');
      const skipHeavyContext = mode === 'chat' && !needsWorkspaceTools;
      const workspaceRoot = this._vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
      if (!skipHeavyContext && !hasCodebaseAttachment && userText && workspaceRoot && this._indexer?.isIndexedFor?.(workspaceRoot)) {
        const embedModel = this._config.getModelForRole('embed') || null;
        const smartResult = await this._smartContext.explore({
          query: userText,
          workspaceRoot,
          modelConfig: chatModel,
          embedModel,
          llmClient: null, // Fast deterministic ranking by default; avoids extra latency/VRAM per turn
          maxFilesPerBatch: 5,
          maxIterations: 4,
          signal: abortController.signal
        });
        if (smartResult?.contextText) {
          this._sessionSmartContext.set(session.id, {
            query: userText,
            contextText: smartResult.contextText,
            summary: smartResult.summary,
            timestamp: Date.now()
          });
          contextBlocks.push({
            title: `Smart Context (${smartResult.summary.relevantCount} files)`,
            content: smartResult.contextText
          });
        } else if (this._sessionSmartContext.has(session.id)) {
          // Reuse the last verified bundle for follow-up turns or after switching models.
          const cached = this._sessionSmartContext.get(session.id);
          contextBlocks.push({
            title: `Smart Context handoff (${cached.summary.relevantCount} files from earlier query)`,
            content: cached.contextText
          });
        }
      }
    } catch (err) {
      releaseAbortController();
      throw err;
    }
    if (abortController.signal.aborted) {
      releaseAbortController();
      return;
    }

    const systemParts = [
      'You are CodePilot AI, a precise, privacy-conscious AI coding assistant inside VS Code.',
      'Answer directly and completely with clear, specific language. Avoid vague, incomplete, unrelated, or repetitive responses. Do not repeat phrases or produce nonsensical text; if uncertain or unable to finish, say so plainly and identify what remains.',
      'Workspace Discovery & Context Efficiency: When workspace tools are available and a request needs workspace inspection, do not read whole files by default. (1) Locate first with search/grep tools to find exact paths, symbols, and line numbers. (2) Read tightly — only the target function/class range plus directly referenced imports/types; expand only if unclear. (3) Trace callers selectively only when changing signatures, return types, or shared state. (4) Edit narrowly with minimal, targeted diffs — do not rewrite or reformat untouched code.',
      'Workspace Tool Discipline: Use workspace tools only for a specific request that needs information or changes from the user’s actual workspace. An attached context such as @codebase supplies context but does not itself require a tool call. Answer general how-to and conceptual questions directly; do not call tools merely because a prompt mentions an error, warning, or fix.',
      `Current Mode: ${mode.toUpperCase()}.`
    ];
    if (mode === 'plan') {
      systemParts.push(
        'In PLAN mode, produce a clear step-by-step architectural and implementation plan before making changes. Use read-only workspace tools only when Workspace Tool Discipline says they are needed. Do not modify files.'
      );
    } else if (mode === 'agent') {
      systemParts.push('In AGENT mode, use provided workspace tools only when Workspace Tool Discipline says they are needed.');
    } else {
      systemParts.push(
        'In CHAT mode, only tools explicitly named in the user request are available. Call only those requested tools, and do not call other workspace tools. You may run multiple explicitly requested read-only tools in parallel. Answer using the prompt and any attached @context. If other workspace files must be inspected, ask the user to attach the relevant context or switch to Agent mode. Do not modify files in CHAT mode.'
      );
    }
    if (activeRules.length > 0) {
      systemParts.push(
        'Active Workspace Rules:\n' +
          activeRules.map((r) => `- ${r.name}: ${r.content}`).join('\n')
      );
    }
    if (activeSkills.length > 0) {
      systemParts.push(
        'Active Skills — follow these task-specific instructions:\n' +
          activeSkills
            .map((skill) => `## ${skill.name}\n${skill.description ? `${skill.description}\n` : ''}${skill.instructions}`)
            .join('\n\n')
      );
    }

    const llmMessages = [{ role: 'system', content: systemParts.join('\n\n') }];
    // Local models pay the prompt-processing cost on every request. Keep the
    // recent conversational context useful without repeatedly sending a large
    // transcript back to a small model.
    for (const m of session.messages.slice(-8)) {
      if (m.role === 'user' || m.role === 'assistant') {
        const content = String(m.content || '');
        llmMessages.push({
          role: m.role,
          content: content.length > 6000 ? `${content.slice(0, 6000)}\n[older content truncated]` : content
        });
      }
    }
    if (contextBlocks.length > 0) {
      const last = llmMessages[llmMessages.length - 1];
      const ctxText = contextBlocks.map((b) => `## ${b.title}\n${b.content}`).join('\n\n');
      last.content = `${ctxText}\n\n---\nUser Request:\n${last.content}`;
    }
    if (imageAttachments.length > 0) {
      const lastUserMessage = [...llmMessages].reverse().find((message) => message.role === 'user');
      if (lastUserMessage) {
        const text = typeof lastUserMessage.content === 'string' ? lastUserMessage.content : '';
        const videoContext = videoAttachments.map((video) =>
          `Video attached: ${video.name} (${video.duration.toFixed(1)} seconds), analyzed using ${video.frameCount} sampled frames. Audio is not included.`
        );
        let frameIndex = 0;
        const imageParts = imageAttachments.flatMap((image) => {
          if (!image.isVideoFrame) {
            return [{ type: 'image', mimeType: image.mimeType, data: image.data }];
          }
          frameIndex += 1;
          const timestamp = Math.floor(image.videoTimestamp);
          const timestampLabel = `${Math.floor(timestamp / 60)}:${String(timestamp % 60).padStart(2, '0')}`;
          return [
            { type: 'text', text: `Frame ${frameIndex} of video ${videoAttachments[0]?.name || 'attachment'} at ${timestampLabel}:` },
            { type: 'image', mimeType: image.mimeType, data: image.data }
          ];
        });
        lastUserMessage.content = [
          ...(text || videoContext.length > 0
            ? [{ type: 'text', text: [text, ...videoContext].filter(Boolean).join('\n\n') }]
            : []),
          ...imageParts
        ];
      }
    }

    const displayModelTitle = chatModel.model && chatModel.model !== chatModel.title
      ? `${chatModel.title} · ${chatModel.model}`
      : chatModel.title;
    const assistantMsgId = `msg-${Date.now() + 1}-${Math.random().toString(36).slice(2, 8)}`;
    this.postMessage({
      type: 'streamStart',
      messageId: assistantMsgId,
      sessionId: session.id,
      modelTitle: displayModelTitle
    });

    let tools;
    if (mode === 'chat') {
      const requestedToolNames = new Set(getExplicitlyRequestedToolNames(userText));
      tools = requestedToolNames.size > 0
        ? this._tools.getReadOnlySchemas().filter((schema) =>
            requestedToolNames.has(schema?.function?.name || schema?.name)
          )
        : [];
    } else if (!needsWorkspaceTools) {
      tools = [];
    } else if (mode === 'agent') {
      tools = [...this._tools.getEnabledSchemas(), ...(this._mcp?.getToolDefinitions() || [])];
    } else {
      tools = this._tools.getReadOnlySchemas();
    }
    const allowedToolNames = new Set(tools.map((t) => t?.function?.name || t?.name).filter(Boolean));
    const turnSnapshots = new Map();
    const checkpointWorkspaceRoot = this._vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath || '';
    const workspaceListingResults = [];
    let accumulatedText = '';
    let outputLimitWarning = '';
    const createTokenEmitter = () => {
      let iterationHasContent = false;
      return (token) => {
        if (!token) return;
        if (
          !iterationHasContent &&
          accumulatedText.trim() &&
          !accumulatedText.endsWith('\n') &&
          !token.startsWith('\n')
        ) {
          const separator = '\n\n';
          accumulatedText += separator;
          this.postMessage({
            type: 'streamChunk',
            messageId: assistantMsgId,
            sessionId: session.id,
            chunk: separator
          });
        }
        iterationHasContent = true;
        accumulatedText += token;
        this.postMessage({
          type: 'streamChunk',
          messageId: assistantMsgId,
          sessionId: session.id,
          chunk: token
        });
      };
    };

    try {
      let iterations = 0;
      let hitStepLimit = false;
      const maxAgentSteps = mode === 'agent' ? 6 : 3;

      while (iterations < maxAgentSteps) {
        if (abortController.signal.aborted) {
          const abortError = new Error('Generation stopped.');
          abortError.name = 'AbortError';
          throw abortError;
        }
        iterations += 1;
        const result = await this._llm.chat({
          modelConfig: chatModel,
          messages: llmMessages,
          tools,
          temperature: profile.settings.temperature,
          maxTokens: profile.settings.maxTokens,
          stream: profile.settings.streamResponses,
          signal: abortController.signal,
          onToken: createTokenEmitter()
        });

        if (!result.toolCalls || result.toolCalls.length === 0) {
          if (chatModel.provider === 'ollama' && result.doneReason === 'length') {
            outputLimitWarning =
              'The response reached Ollama’s output-token limit and may be incomplete. Increase Chat max tokens in Models settings or ask for a shorter response.';
          }
          break;
        }

        if (iterations >= maxAgentSteps) {
          hitStepLimit = true;
        }

        llmMessages.push({
          role: 'assistant',
          content: result.content || '',
          tool_calls: result.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {})
          }))
        });

        const readOnlyToolNames = new Set(
          (this._tools.getReadOnlySchemas?.() || [])
            .map((t) => t?.function?.name || t?.name)
            .filter(Boolean)
        );
        const toolResults = new Array(result.toolCalls.length);
        const parallelJobs = [];
        const sequentialIndices = [];

        for (let i = 0; i < result.toolCalls.length; i++) {
          const tc = result.toolCalls[i];
          if (!allowedToolNames.has(tc.name)) {
            toolResults[i] = {
              tc,
              skipped: true,
              approved: false,
              output: `Tool "${tc.name}" is not available in ${mode.toUpperCase()} mode.`
            };
            continue;
          }
          const mcpTool = mode === 'agent' ? this._mcp?.getTool(tc.name) : null;
          let perm = mcpTool ? 'ask_first' : this._tools.getPermission(tc.name);
          if (!mcpTool && perm === 'automatic' && this._tools.requiresApproval?.(tc.name, tc.arguments)) {
            perm = 'ask_first';
          }
          const canRunParallel =
            !mcpTool && perm === 'automatic' && readOnlyToolNames.has(tc.name);
          if (canRunParallel) {
            parallelJobs.push(
              (async () => {
                let output = '';
                try {
                  output = await this._tools.execute(tc.name, tc.arguments);
                } catch (toolErr) {
                  output = `Tool error: ${toolErr.message}`;
                }
                toolResults[i] = { tc, skipped: false, approved: true, output };
              })()
            );
          } else {
            sequentialIndices.push({ index: i, mcpTool, perm });
          }
        }

        if (parallelJobs.length > 0) {
          await Promise.all(parallelJobs);
        }

        for (const { index: i, mcpTool, perm } of sequentialIndices) {
          const tc = result.toolCalls[i];
          if (abortController.signal.aborted) {
            const abortError = new Error('Generation stopped.');
            abortError.name = 'AbortError';
            throw abortError;
          }

          let approved = perm === 'automatic';
          if (perm === 'ask_first') {
            approved = await this._requestToolApproval(
              assistantMsgId,
              mcpTool ? { ...tc, name: mcpTool.displayName } : tc,
              abortController.signal
            );
          }
          if (abortController.signal.aborted) {
            const abortError = new Error('Generation stopped.');
            abortError.name = 'AbortError';
            throw abortError;
          }

          let toolOutput = '';
          if (!approved) {
            toolOutput = `User denied execution of tool "${tc.name}".`;
          } else {
            const isFileMutation =
              !mcpTool && (tc.name === 'edit_existing_file' || tc.name === 'create_new_file') && tc.arguments?.path;
            const relPath = isFileMutation ? String(tc.arguments.path) : '';
            const pendingSnapshot = isFileMutation && !turnSnapshots.has(relPath)
              ? await this._captureFileSnapshot(checkpointWorkspaceRoot, relPath)
              : null;
            try {
              toolOutput = mcpTool
                ? await this._mcp.callTool(tc.name, tc.arguments, mcpTool)
                : await this._tools.execute(tc.name, tc.arguments);
              if (pendingSnapshot) {
                turnSnapshots.set(pendingSnapshot.relPath, pendingSnapshot);
              }
              if (isFileMutation) {
                const verification = await this._verifyEditedFile(tc.arguments.path);
                if (verification) {
                  toolOutput = `${toolOutput}\n${verification}`;
                }
              }
            } catch (toolErr) {
              toolOutput = `Tool error: ${toolErr.message}`;
            }
          }
          toolResults[i] = { tc, skipped: false, approved, output: toolOutput };
        }

        if (abortController.signal.aborted) {
          const abortError = new Error('Generation stopped.');
          abortError.name = 'AbortError';
          throw abortError;
        }

        for (const entry of toolResults) {
          if (!entry) continue;
          if (!entry.skipped && ['ls', 'file_glob_search'].includes(entry.tc.name)) {
            workspaceListingResults.push({
              name: entry.tc.name,
              output: String(entry.output).slice(0, 10000)
            });
          }
          if (!entry.skipped) {
            this.postMessage({
              type: 'toolResultNotice',
              messageId: assistantMsgId,
              toolName: entry.tc.name,
              approved: entry.approved,
              preview: String(entry.output).slice(0, 240)
            });
          }
          llmMessages.push({
            role: 'tool',
            tool_call_id: entry.tc.id,
            content: String(entry.output)
          });
        }
      }

      if (
        !abortController.signal.aborted &&
        (hitStepLimit || (!accumulatedText.trim() && workspaceListingResults.length > 0))
      ) {
        await this._llm.chat({
          modelConfig: chatModel,
          messages: [
            ...llmMessages,
            {
              role: 'system',
              content: hitStepLimit
                ? 'You have reached the maximum number of tool calls for this turn. Using the tool results already gathered above, provide your complete final answer now. Do not say you will check or search for anything else.'
                : 'Your previous response contained no visible text. Using the workspace tool results already gathered above, provide the requested answer now. Do not call tools.'
            }
          ],
          tools: [],
          temperature: profile.settings.temperature,
          maxTokens: profile.settings.maxTokens,
          stream: profile.settings.streamResponses,
          signal: abortController.signal,
          onToken: createTokenEmitter()
        });
      }

      const finalContent = accumulatedText.trim()
        ? accumulatedText
        : /\b(?:list|show|display|find|what)\b[\s\S]{0,80}\bfiles?\b/i.test(userText) &&
            workspaceListingResults.length > 0
          ? `The model did not provide a summary, but the workspace tools returned:\n\n${workspaceListingResults
              .map(({ name, output }) => `### ${name}\n${output}`)
              .join('\n\n')
              .slice(0, 10000)}`
          : 'The model returned no response text. Try again or choose a different model.';
      const checkpointMeta = this._saveTurnCheckpoint(
        assistantMsgId,
        session.id,
        checkpointWorkspaceRoot,
        turnSnapshots
      );
      const finalMsg = {
        id: assistantMsgId,
        role: 'assistant',
        content: finalContent,
        modelTitle: displayModelTitle,
        timestamp: Date.now(),
        ...(checkpointMeta ? { checkpoint: checkpointMeta } : {}),
        ...(outputLimitWarning ? { incomplete: true } : {})
      };
      await this._sessions.appendMessage(session.id, finalMsg);
      this.postMessage({
        type: 'streamEnd',
        messageId: assistantMsgId,
        sessionId: session.id,
        message: finalMsg,
        ...(outputLimitWarning ? { warning: outputLimitWarning } : {})
      });
    } catch (err) {
      if (abortController.signal.aborted || err.name === 'AbortError') {
        const partialCheckpoint = this._saveTurnCheckpoint(
          assistantMsgId,
          session.id,
          checkpointWorkspaceRoot,
          turnSnapshots
        );
        const partialMessage = accumulatedText.trim() || partialCheckpoint
          ? {
              id: assistantMsgId,
              role: 'assistant',
              content: accumulatedText,
              modelTitle: chatModel.title,
              timestamp: Date.now(),
              ...(partialCheckpoint ? { checkpoint: partialCheckpoint } : {}),
              interrupted: true
            }
          : null;
        if (partialMessage) await this._sessions.appendMessage(session.id, partialMessage);
        this.postMessage({
          type: 'streamEnd',
          messageId: assistantMsgId,
          sessionId: session.id,
          message: partialMessage,
          aborted: true
        });
      } else if (accumulatedText.trim()) {
        const partialMessage = {
          id: assistantMsgId,
          role: 'assistant',
          content: accumulatedText,
          modelTitle: chatModel.title,
          timestamp: Date.now(),
          incomplete: true
        };
        await this._sessions.appendMessage(session.id, partialMessage);
        this.postMessage({
          type: 'streamEnd',
          messageId: assistantMsgId,
          sessionId: session.id,
          message: partialMessage,
          error: err.message || 'Model request failed.'
        });
      } else {
        this.postMessage({
          type: 'assistantError',
          messageId: assistantMsgId,
          sessionId: session.id,
          error: err.message || 'Model request failed.'
        });
      }
    } finally {
      releaseAbortController();
    }
  }

  async _captureFileSnapshot(workspaceRoot, relPath) {
    if (!workspaceRoot || !relPath) return null;
    const normalizedRoot = resolve(workspaceRoot);
    const fullPath = resolve(normalizedRoot, relPath);
    if (fullPath !== normalizedRoot && !fullPath.startsWith(normalizedRoot + sep)) return null;
    try {
      if (!existsSync(fullPath)) {
        return { relPath, existed: false, content: '' };
      }
      const content = await fsPromises.readFile(fullPath, 'utf8');
      return { relPath, existed: true, content };
    } catch (_) {
      return null;
    }
  }

  _saveTurnCheckpoint(assistantMsgId, sessionId, workspaceRoot, snapshots) {
    if (!workspaceRoot || !snapshots || snapshots.size === 0) return null;
    this._turnCheckpoints.set(assistantMsgId, {
      sessionId,
      workspaceRoot,
      files: new Map(snapshots),
      reverted: false
    });
    // Cap retained checkpoints to keep memory bounded.
    while (this._turnCheckpoints.size > 30) {
      const oldestKey = this._turnCheckpoints.keys().next().value;
      this._turnCheckpoints.delete(oldestKey);
    }
    return {
      fileCount: snapshots.size,
      files: Array.from(snapshots.keys()),
      reverted: false
    };
  }

  async _revertCheckpoint(msg) {
    const messageId = msg?.messageId;
    const checkpoint = messageId ? this._turnCheckpoints.get(messageId) : null;
    if (!checkpoint) {
      this.postMessage({
        type: 'checkpointReverted',
        success: false,
        messageId,
        error: 'Checkpoint is no longer available (checkpoints are kept for the current session).'
      });
      return;
    }
    if (checkpoint.reverted) {
      this.postMessage({
        type: 'checkpointReverted',
        success: false,
        messageId,
        error: 'This turn checkpoint has already been reverted.'
      });
      return;
    }

    const normalizedRoot = resolve(checkpoint.workspaceRoot);
    const restored = [];
    const errors = [];
    for (const [relPath, snap] of checkpoint.files.entries()) {
      const fullPath = resolve(normalizedRoot, relPath);
      if (fullPath !== normalizedRoot && !fullPath.startsWith(normalizedRoot + sep)) {
        errors.push(`${relPath}: outside workspace root`);
        continue;
      }
      try {
        if (snap.existed) {
          await fsPromises.mkdir(dirname(fullPath), { recursive: true });
          await fsPromises.writeFile(fullPath, snap.content, 'utf8');
        } else if (existsSync(fullPath)) {
          await fsPromises.unlink(fullPath);
        }
        restored.push(relPath);
      } catch (err) {
        errors.push(`${relPath}: ${err.message}`);
      }
    }

    if (errors.length > 0 && restored.length === 0) {
      this.postMessage({
        type: 'checkpointReverted',
        success: false,
        messageId,
        error: `Could not revert files: ${errors.join('; ')}`
      });
      return;
    }

    checkpoint.reverted = true;
    const session = this._sessions?.getSession?.(msg.sessionId || checkpoint.sessionId);
    const targetMsg = session?.messages?.find((item) => item.id === messageId);
    if (targetMsg?.checkpoint) {
      targetMsg.checkpoint.reverted = true;
      await this._sessions._save?.();
    }
    await this.pushFullState();
    this.postMessage({
      type: 'checkpointReverted',
      success: true,
      messageId,
      restoredCount: restored.length,
      files: restored,
      ...(errors.length > 0 ? { warning: `Some files failed to revert: ${errors.join('; ')}` } : {})
    });
  }

  async _verifyEditedFile(relPath) {
    const workspaceRoot = this._vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
    if (!workspaceRoot || !relPath) return '';
    const normalizedRoot = resolve(workspaceRoot);
    const fullPath = resolve(normalizedRoot, String(relPath));
    if (!fullPath.startsWith(normalizedRoot)) return '';

    const ext = extname(fullPath).toLowerCase();
    const issues = [];

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      try {
        await execFileAsync(process.execPath, ['--check', fullPath], {
          timeout: 5000,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
      } catch (err) {
        const msg = String(err?.stderr || err?.message || 'Syntax check failed').trim();
        issues.push(`Syntax error (node --check):\n${msg.slice(0, 800)}`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(readFileSync(fullPath, 'utf8'));
      } catch (err) {
        issues.push(`JSON parse error: ${String(err?.message || 'Invalid JSON').slice(0, 400)}`);
      }
    }

    // Check VS Code error diagnostics for the edited file (covers TS, Python, CSS, HTML, etc.).
    try {
      const uri = this._vscode.Uri.file(fullPath);
      const diagnostics = this._vscode.languages.getDiagnostics(uri) || [];
      const errors = diagnostics
        .filter((d) => d && d.severity === this._vscode.DiagnosticSeverity.Error)
        .slice(0, 8);
      if (errors.length > 0) {
        const formatted = errors
          .map((d) => `Line ${(d.range?.start?.line ?? 0) + 1}: ${d.message}`)
          .join('\n');
        issues.push(`VS Code diagnostics (${errors.length} error${errors.length === 1 ? '' : 's'}):\n${formatted}`);
      }
    } catch {
      // Diagnostics are best-effort.
    }

    if (issues.length === 0) {
      return `[Post-edit verification] ${relPath}: OK (no syntax or diagnostic errors detected).`;
    }
    return `[Post-edit verification] ${relPath} has issues — fix them before finishing:\n${issues.join('\n\n')}`;
  }

  _requestToolApproval(messageId, toolCall, signal) {
    return new Promise((resolve) => {
      const approvalId = `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      if (signal.aborted) {
        resolve(false);
        return;
      }

      const onAbort = () => {
        this._pendingApprovals.delete(approvalId);
        this.postMessage({ type: 'toolApprovalCancelled', approvalId });
        resolve(false);
      };
      this._pendingApprovals.set(approvalId, {
        resolve,
        cleanup: () => signal.removeEventListener('abort', onAbort)
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.postMessage({
        type: 'toolApprovalRequest',
        approvalId,
        messageId,
        toolName: toolCall.name,
        arguments: toolCall.arguments
      });
    });
  }

  async _applyCodeToActiveEditor(code) {
    const editor = this._vscode.window.activeTextEditor;
    if (!editor) {
      this._vscode.window.showWarningMessage('CodePilot AI: Open a file in the editor to apply code.');
      return;
    }

    const doc = editor.document;
    const applyModel = this._config.getModelForRole('apply');

    // If selection exists, replace selection directly; otherwise use Apply model if configured
    if (!editor.selection.isEmpty) {
      await editor.edit((editBuilder) => {
        editBuilder.replace(editor.selection, code);
      });
      this._vscode.window.setStatusBarMessage('CodePilot AI: Applied code to selection', 2500);
      return;
    }

    if (applyModel) {
      try {
        this._vscode.window.setStatusBarMessage('CodePilot AI: Applying code with Apply model...', 3000);
        const res = await this._llm.chat({
          modelConfig: applyModel,
          stream: false,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'Merge the provided code snippet cleanly into the existing file. Return ONLY the complete updated file content without markdown fences.'
            },
            {
              role: 'user',
              content: `Existing file:\n${doc.getText()}\n\nSnippet to apply:\n${code}`
            }
          ]
        });
        const cleaned = res.content.replace(/^```[\w]*\n?/m, '').replace(/```\s*$/m, '');
        if (cleaned.trim()) {
          const fullRange = new this._vscode.Range(
            doc.positionAt(0),
            doc.positionAt(doc.getText().length)
          );
          await editor.edit((eb) => eb.replace(fullRange, cleaned));
          this._vscode.window.setStatusBarMessage('CodePilot AI: Applied code to file', 2500);
          return;
        }
      } catch (_) {
        // Fall back to inserting at cursor
      }
    }

    await editor.edit((editBuilder) => {
      editBuilder.insert(editor.selection.active, code);
    });
    this._vscode.window.setStatusBarMessage('CodePilot AI: Inserted code at cursor', 2500);
  }

  async _editCodeBlock(code) {
    const editor = this._vscode.window.activeTextEditor;
    if (!editor) {
      this._vscode.window.showWarningMessage('CodePilot AI: Open a file in the editor to edit code.');
      return;
    }

    const instruction = await this._vscode.window.showInputBox({
      prompt: 'CodePilot AI: Describe how to edit this code',
      placeHolder: 'e.g., Add validation and JSDoc comments'
    });
    if (!instruction) return;

    const editModel = this._config.getModelForRole('edit') || this._config.getModelForRole('chat');
    if (!editModel) {
      this._vscode.window.showErrorMessage('CodePilot AI: No Edit or Chat model configured.');
      return;
    }

    await this._vscode.window.withProgress(
      {
        location: this._vscode.ProgressLocation.Notification,
        title: `CodePilot AI: Editing with ${editModel.title}...`,
        cancellable: true
      },
      async (_progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());

        try {
          const result = await this._llm.chat({
            modelConfig: editModel,
            stream: false,
            temperature: 0.1,
            signal: controller.signal,
            messages: [
              {
                role: 'system',
                content: 'You are an expert code editor. Apply the instruction to the provided code. Return ONLY the transformed code without markdown fences or commentary.'
              },
              {
                role: 'user',
                content: `Instruction: ${instruction}\n\nCode:\n${code}`
              }
            ]
          });

          const cleaned = result.content
            .replace(/^```[\w-]*\r?\n/, '')
            .replace(/\r?\n```\s*$/, '')
            .trim();

          if (!cleaned) return;

          await editor.edit((editBuilder) => {
            if (editor.selection.isEmpty) {
              editBuilder.insert(editor.selection.active, cleaned);
            } else {
              editBuilder.replace(editor.selection, cleaned);
            }
          });
          this._vscode.window.setStatusBarMessage('CodePilot AI: Code edited', 2500);
        } catch (error) {
          if (!controller.signal.aborted) {
            this._vscode.window.showErrorMessage(`CodePilot AI: ${error.message || 'Could not edit code.'}`);
          }
        }
      }
    );
  }

  _getHtml(webview) {
    const uiDir = join(this._context.extensionPath, 'webview-ui');
    const htmlPath = join(uiDir, 'index.html');
    const cssUri = webview.asWebviewUri(
      this._vscode.Uri.joinPath(this._context.extensionUri, 'webview-ui', 'styles.css')
    );
    const jsUri = webview.asWebviewUri(
      this._vscode.Uri.joinPath(this._context.extensionUri, 'webview-ui', 'app.js')
    );
    const settingsIconUri = webview.asWebviewUri(
      this._vscode.Uri.joinPath(this._context.extensionUri, 'webview-ui', 'assets', 'general-settings.png')
    );
    const nonce = `${Date.now()}${Math.random().toString(36).slice(2)}`;

    let html = readFileSync(htmlPath, 'utf8');
    html = html
      .replace(/\{\{cspSource\}\}/g, webview.cspSource)
      .replace(/\{\{nonce\}\}/g, nonce)
      .replace(/\{\{stylesUri\}\}/g, cssUri.toString())
      .replace(/\{\{settingsIconUri\}\}/g, settingsIconUri.toString())
      .replace(/\{\{scriptUri\}\}/g, jsUri.toString());
    return html;
  }
}

function formatProviderTestFailure(errorMessage, provider, modelId) {
  const response = parseProviderErrorPayload(errorMessage);
  const providerError = response.error && typeof response.error === 'object'
    ? response.error
    : response;
  const detail = [
    response.detail,
    providerError.message,
    providerError.error_description
  ].find((value) => typeof value === 'string') || '';
  const statusMatch = errorMessage.match(/\((\d{3})\)/);
  const status = statusMatch?.[1] || String(providerError.code || '');
  const providerStatus = String(providerError.status || '').toUpperCase();
  const supportedModels = parseSupportedModels(detail);
  const providerLabels = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    gemini: 'Google Gemini',
    openrouter: 'OpenRouter',
    voyage: 'Voyage AI',
    cohere: 'Cohere',
    jina: 'Jina AI',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
    huggingface: 'Hugging Face',
    custom: 'the configured provider'
  };
  const label = providerLabels[provider] || provider;
  const statusLabel = status ? ` (${status})` : '';
  const detailText = detail.replace(/\s+/g, ' ').trim();

  if (supportedModels.length || /model .+ (?:is not supported|not found|does not exist)/i.test(detailText)) {
    return {
      error: `${label} doesn't recognize the model ID "${modelId}". Choose a supported ID or check the spelling.`,
      supportedModels,
      retryable: false
    };
  }
  if (
    status === '401' || status === '403' ||
    /invalid api key|unauthorized|authentication failed|permission denied/i.test(detailText)
  ) {
    return {
      error: `${label} rejected the API key or denied access. Check the key and make sure it has permission to use this model.`,
      supportedModels: [],
      retryable: false
    };
  }
  if (
    status === '429' ||
    ['RESOURCE_EXHAUSTED', 'TOO_MANY_REQUESTS'].includes(providerStatus)
  ) {
    return {
      error: `${label} rate-limited the test or its quota is exhausted. Check your provider quota, then try again.`,
      supportedModels: [],
      retryable: true
    };
  }
  if (
    ['500', '502', '503', '504'].includes(status) ||
    ['UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED'].includes(providerStatus)
  ) {
    const reason = detailText ? ` Provider says: ${detailText}` : '';
    return {
      error: `${label} is temporarily unavailable${statusLabel}.${reason} The model ID may still be valid; try again shortly.`,
      supportedModels: [],
      retryable: true
    };
  }
  if (status === '404') {
    return {
      error: `${label} couldn't find the model or API endpoint. Check the Model ID and API Base URL.`,
      supportedModels: [],
      retryable: false
    };
  }
  if (status === '400' || status === '422') {
    return {
      error: `${label} rejected this test request. Check that the Model ID is valid for the selected role and provider.`,
      supportedModels: [],
      retryable: false
    };
  }
  if (/fetch failed|network|econnrefused|econnreset|enotfound|etimedout|timed out/i.test(errorMessage)) {
    return {
      error: `Couldn't connect to ${label}. Check your internet connection, API Base URL, or local provider service.`,
      supportedModels: [],
      retryable: true
    };
  }

  return {
    error: detailText || errorMessage.replace(/^[^:]+:\s*/, ''),
    supportedModels: [],
    retryable: false
  };
}

function parseSupportedModels(detail) {
  const listMatch = detail.match(/supported models are\s*\[([^\]]*)\]/i);
  if (!listMatch) return [];
  return Array.from(listMatch[1].matchAll(/['"]([^'"]+)['"]/g), (match) => match[1]);
}

function parseProviderErrorPayload(errorMessage) {
  const jsonStart = errorMessage.indexOf('{');
  if (jsonStart < 0) return {};
  try {
    const payload = JSON.parse(errorMessage.slice(jsonStart));
    return payload && typeof payload === 'object' ? payload : {};
  } catch {
    return {};
  }
}

export { SidebarProvider, validateImageAttachments, validateVideoAttachments };
export default { SidebarProvider };
