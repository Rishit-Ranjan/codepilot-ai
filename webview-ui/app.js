(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  let appState = null;
  let activeSettingsTab = 'models';
  let mcpTestRequestId = null;
  let attachedContext = [];
  let attachedSkills = [];
  let attachedImages = [];
  let attachedVideos = [];
  let isProcessingVideo = false;
  const pendingChatMessages = [];
  const mediaPreviewsByClientMessageId = new Map();
  let isStreaming = false;
  let pendingChatQueueCount = 0;
  let streamingMsgId = null;
  let streamingSessionId = null;
  let streamingModelTitle = '';
  let streamingText = '';
  let activeSearchProvider = null;
  let contextSearchRequestId = 0;
  let selectedContextMenuIndex = -1;
  let toastTimeout = null;
  let inlineMentionActive = false;
  let inlineMentionStart = -1;
  let editingMessage = null;
  let draftBeforeEdit = '';
  let dictationRecognition = null;
  let dictationBaseText = '';
  let dictationFinalText = '';

  // Cache for live-fetched model lists in the picker (keyed by provider slug)
  // { [provider]: { ts: Date.now(), models: [{id, label}] } }
  const pickerModelsCache = {};
  let pickerModelsFetchId = 0;
  const PICKER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

  const PROVIDER_DEFAULTS = {
    openai: { base: 'https://api.openai.com/v1', needsKey: true },
    anthropic: { base: 'https://api.anthropic.com/v1', needsKey: true },
    gemini: { base: 'https://generativelanguage.googleapis.com/v1beta', needsKey: true },
    openrouter: { base: 'https://openrouter.ai/api/v1', needsKey: true },
    voyage: { base: 'https://api.voyageai.com/v1', needsKey: true },
    cohere: { base: 'https://api.cohere.com/v2', needsKey: true },
    jina: { base: 'https://api.jina.ai/v1', needsKey: true },
    ollama: { base: 'http://localhost:11434/v1', needsKey: false },
    lmstudio: { base: 'http://localhost:1234/v1', needsKey: false },
    huggingface: { base: 'https://router.huggingface.co/v1', needsKey: true },
    custom: { base: 'https://api.openai.com/v1', needsKey: true }
  };
  const PROVIDER_TITLES = {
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
    custom: 'Custom OpenAI-Compatible'
  };

  // DOM refs
  const tabChat = document.getElementById('tab-chat');
  const tabCli = document.getElementById('tab-cli');
  const viewChat = document.getElementById('view-chat');
  const viewCli = document.getElementById('view-cli');
  const viewSettings = document.getElementById('view-settings');
  const settingsSidebar = viewSettings.querySelector('.cp-sidebar');
  const settingsSidebarToggle = document.getElementById('btn-settings-sidebar-toggle');
  const toastEl = document.getElementById('toast');
  const toastMessageEl = document.getElementById('toast-message');
  const toastCloseBtn = document.getElementById('toast-close');
  const historyDrawer = document.getElementById('history-drawer');
  const historyTitle = document.getElementById('history-title');
  const historyNote = document.getElementById('history-note');
  const btnHistory = document.getElementById('btn-history');
  const historyList = document.getElementById('history-list');
  const chatInput = document.getElementById('chat-input');
  const btnSend = document.getElementById('btn-send');
  const btnCancelEdit = document.getElementById('btn-cancel-edit');
  const btnDictate = document.getElementById('btn-dictate');
  const contextChipsEl = document.getElementById('context-chips');
  const emptyStateEl = document.getElementById('empty-state');
  const btnLastSession = document.getElementById('btn-last-session');
  const chatMessagesEl = document.getElementById('chat-messages');
  const settingsContentEl = document.getElementById('settings-content');
  const cliProvider = document.getElementById('cli-provider');
  const cliPermissionMode = document.getElementById('cli-permission-mode');
  const cliMessagesEl = document.getElementById('cli-messages');
  const cliInput = document.getElementById('cli-input');
  const cliStatus = document.getElementById('cli-status');
  const cliSendButton = document.getElementById('btn-cli-send');
  const cliStopButton = document.getElementById('btn-cli-stop');
  const cliNewButton = document.getElementById('btn-cli-new');
  let lastMainView = 'chat';
  const cliIds = ['claude', 'gemini', 'antigravity'];
  const cliLabels = {
    claude: 'Claude Code',
    gemini: 'Gemini CLI',
    antigravity: 'Antigravity CLI'
  };
  const savedCliState = vscode.getState()?.cliState || {};
  const cliState = {
    selected: cliIds.includes(savedCliState.selected) ? savedCliState.selected : 'claude',
    permissionModes: savedCliState.permissionModes && typeof savedCliState.permissionModes === 'object'
      ? savedCliState.permissionModes
      : {},
    historyMigrated: savedCliState.historyMigrated === true,
    legacySessions: savedCliState.legacySessions ||
      (savedCliState.historyMigrated ? null : savedCliState.sessions) ||
      null
  };
  let cliSessionsState = {};
  const cliRunning = Object.create(null);
  const cliRunIds = Object.create(null);
  const cliRunSessionIds = Object.create(null);

  // Popovers
  const menuMode = document.getElementById('menu-mode-picker');
  const menuModel = document.getElementById('menu-model-picker');
  const menuSkills = document.getElementById('menu-skills-picker');
  const btnModePicker = document.getElementById('btn-mode-picker');
  const btnModelPicker = document.getElementById('btn-model-picker');
  const btnSkillsPicker = document.getElementById('btn-skills-picker');
  const menuContext = document.getElementById('menu-context');
  const contextMenuHeader = document.getElementById('context-menu-header');
  const contextSearchInput = document.getElementById('context-search-input');
  const contextMenuList = document.getElementById('context-menu-list');

  // Modals
  const modalModel = document.getElementById('modal-model');
  const formModel = document.getElementById('form-model');
  const modalDoc = document.getElementById('modal-doc');
  const formDoc = document.getElementById('form-doc');

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function closeAllPopovers() {
    menuMode.classList.add('hidden');
    menuModel.classList.add('hidden');
    menuSkills.classList.add('hidden');
    menuContext.classList.add('hidden');
    activeSearchProvider = null;
    selectedContextMenuIndex = -1;
    contextSearchRequestId++;
    contextMenuHeader.classList.add('hidden');
  }

  toastCloseBtn.addEventListener('click', () => {
    if (toastTimeout) {
      clearTimeout(toastTimeout);
      toastTimeout = null;
    }
    toastEl.classList.add('hidden');
  });

  function showToast(message, persistent = false) {
    if (toastTimeout) {
      clearTimeout(toastTimeout);
      toastTimeout = null;
    }
    toastMessageEl.textContent = message;
    toastEl.classList.remove('hidden');
    if (!persistent) {
      toastTimeout = setTimeout(() => {
        toastEl.classList.add('hidden');
        toastTimeout = null;
      }, 5000);
    }
  }

  function showErrorToast(message) {
    let text = String(message || 'Model request failed.').trim();
    if (/^fetch failed$|econnrefused|failed to fetch/i.test(text)) {
      text = 'Could not reach the model provider. If using a local server (LM Studio / Ollama), make sure it is running and check the API Base URL in Models settings.';
    }
    showToast(text, text.startsWith('Ollama is unavailable.') || text.startsWith('Could not reach the model provider.'));
  }

  function getCliProviderState(cliId = cliState.selected) {
    return cliSessionsState[cliId] || { activeSession: null, sessions: [] };
  }

  function getCliConversation(cliId = cliState.selected) {
    return getCliProviderState(cliId).activeSession;
  }

  function saveCliState() {
    vscode.setState({ ...vscode.getState(), cliState });
  }

  function renderCliHistory() {
    const sessions = getCliProviderState().sessions || [];
    historyTitle.textContent = `${cliLabels[cliState.selected]} History`;
    historyNote.textContent = "Deleting removes the saved entry from CodePilot only; the CLI's own history is unchanged.";
    historyNote.classList.remove('hidden');
    historyList.innerHTML = sessions.length
      ? sessions.map((session) => `
        <div class="cp-card-row" style="padding:4px 6px;">
          <button class="cp-menu-item ${session.id === getCliConversation()?.id ? 'active' : ''}" data-cli-switch-session="${escapeHtml(session.id)}">
            <span>${escapeHtml(session.title)}</span>
            <span class="cp-muted">${session.messageCount} msgs · ${cliLabels[cliState.selected]}</span>
          </button>
          <button class="cp-icon-btn" data-cli-delete-session="${escapeHtml(session.id)}" title="Delete CLI session" aria-label="Delete CLI session">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2.5 4.5h11"/>
              <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5"/>
              <path d="M4 4.5l.7 8.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.5"/>
              <path d="M6.75 7.25v4M9.25 7.25v4"/>
            </svg>
          </button>
        </div>
      `).join('')
      : '<p class="cp-muted" style="padding:8px">No saved CLI sessions yet.</p>';

    historyList.querySelectorAll('button[data-cli-switch-session]').forEach((button) => {
      button.addEventListener('click', () => {
        vscode.postMessage({
          type: 'cliSwitchSession',
          cliId: cliState.selected,
          sessionId: button.dataset.cliSwitchSession
        });
        historyDrawer.classList.add('hidden');
      });
    });
    historyList.querySelectorAll('button[data-cli-delete-session]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        vscode.postMessage({
          type: 'cliDeleteSession',
          cliId: cliState.selected,
          sessionId: button.dataset.cliDeleteSession
        });
      });
    });
  }

  function updateCliSessions(state, historyMigrated = false) {
    cliSessionsState = state && typeof state === 'object' ? state : {};
    for (const cliId of cliIds) {
      const session = cliSessionsState[cliId]?.activeSession;
      if (session?.permissionMode) cliState.permissionModes[cliId] = session.permissionMode;
    }
    if (historyMigrated) {
      cliState.historyMigrated = true;
      cliState.legacySessions = null;
    }
    saveCliState();
  }

  function renderCliConversation() {
    const conversation = getCliConversation();
    const cliId = cliState.selected;
    cliProvider.value = cliState.selected;
    cliPermissionMode.value = conversation?.permissionMode ||
      (['readOnly', 'allowEdits'].includes(cliState.permissionModes[cliId])
        ? cliState.permissionModes[cliId]
        : 'readOnly');
    cliMessagesEl.replaceChildren();
    for (const message of conversation?.messages || []) {
      const item = document.createElement('article');
      item.className = `cp-cli-message cp-cli-message-${message.role}`;
      const label = document.createElement('strong');
      label.textContent = message.role === 'user' ? 'You' : 'CLI';
      const content = document.createElement('pre');
      content.textContent = message.text;
      item.append(label, content);
      cliMessagesEl.appendChild(item);
    }
    const busy = Boolean(cliRunning[cliId] || conversation?.busy);
    cliStatus.textContent = cliRunning[cliId]
      ? 'CLI is running...'
      : conversation?.status || 'Start a new CLI chat or send a prompt to begin.';
    cliSendButton.disabled = busy;
    cliInput.disabled = busy;
    cliStopButton.classList.toggle('hidden', !busy);
    cliNewButton.disabled = busy;
    cliPermissionMode.disabled = busy;
    if (viewCli.classList.contains('active')) {
      cliMessagesEl.scrollTop = cliMessagesEl.scrollHeight;
    }
  }

  function handleCliEvent(msg) {
    if (msg.correlationId && cliRunIds[msg.cliId] !== msg.correlationId) return;
    const conversation = getCliConversation(msg.cliId);
    switch (msg.eventType) {
      case 'start':
        cliRunning[msg.cliId] = true;
        cliRunSessionIds[msg.cliId] = msg.sessionId;
        break;
      case 'session':
        break;
      case 'text': {
        if (conversation?.id === msg.sessionId) {
          let response = conversation.messages[conversation.messages.length - 1];
          if (!response || response.role !== 'assistant') {
            response = { role: 'assistant', text: '' };
            conversation.messages.push(response);
          }
          if (response.text.length < 100000) {
            response.text += String(msg.text || '').slice(0, 100000 - response.text.length);
          }
        }
        break;
      }
      case 'activity':
        if (conversation?.id === msg.sessionId) conversation.status = String(msg.text || 'CLI activity');
        break;
      case 'end':
        delete cliRunning[msg.cliId];
        delete cliRunIds[msg.cliId];
        delete cliRunSessionIds[msg.cliId];
        break;
      case 'error':
        delete cliRunning[msg.cliId];
        delete cliRunIds[msg.cliId];
        delete cliRunSessionIds[msg.cliId];
        break;
      default:
        return;
    }
    if (msg.cliId === cliState.selected) renderCliConversation();
  }

  cliProvider.addEventListener('change', () => {
    cliState.selected = cliProvider.value;
    saveCliState();
    renderCliConversation();
    if (!historyDrawer.classList.contains('hidden')) renderCliHistory();
  });
  cliPermissionMode.addEventListener('change', () => {
    const permissionMode = ['readOnly', 'allowEdits'].includes(cliPermissionMode.value)
      ? cliPermissionMode.value
      : 'readOnly';
    const conversation = getCliConversation();
    cliState.permissionModes[cliState.selected] = permissionMode;
    saveCliState();
    if (conversation) {
      vscode.postMessage({
        type: 'cliSetPermissionMode',
        cliId: cliState.selected,
        sessionId: conversation.id,
        permissionMode
      });
    }
    renderCliConversation();
  });
  document.getElementById('cli-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const conversation = getCliConversation();
    const prompt = cliInput.value.trim();
    const cliId = cliState.selected;
    if (!prompt || cliRunning[cliId]) return;
    const correlationId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    cliRunIds[cliId] = correlationId;
    cliRunning[cliId] = true;
    cliInput.value = '';
    renderCliConversation();
    vscode.postMessage({
      type: 'cliSendMessage',
      cliId,
      prompt,
      sessionId: conversation?.id || '',
      permissionMode: cliPermissionMode.value,
      correlationId
    });
  });
  cliInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      document.getElementById('cli-form').requestSubmit();
    }
  });
  cliStopButton.addEventListener('click', () => {
    vscode.postMessage({
      type: 'cliStop',
      cliId: cliState.selected,
      sessionId: cliRunSessionIds[cliState.selected] || getCliConversation()?.id
    });
  });
  cliNewButton.addEventListener('click', () => {
    if (cliRunning[cliState.selected]) return;
    vscode.postMessage({
      type: 'cliNewSession',
      cliId: cliState.selected,
      permissionMode: cliPermissionMode.value
    });
  });

  function switchMainView(view) {
    if (view === 'settings') {
      historyDrawer.classList.add('hidden');
      if (viewChat.classList.contains('active')) lastMainView = 'chat';
      if (viewCli.classList.contains('active')) lastMainView = 'cli';
      tabChat.classList.remove('active');
      tabCli.classList.remove('active');
      tabChat.setAttribute('aria-selected', 'false');
      tabCli.setAttribute('aria-selected', 'false');
      viewChat.classList.remove('active');
      viewCli.classList.remove('active');
      viewSettings.classList.add('active');
      renderSettingsTab();
    } else if (view === 'cli') {
      tabChat.classList.remove('active');
      tabCli.classList.add('active');
      tabChat.setAttribute('aria-selected', 'false');
      tabCli.setAttribute('aria-selected', 'true');
      viewChat.classList.remove('active');
      viewCli.classList.add('active');
      viewSettings.classList.remove('active');
      historyDrawer.classList.add('hidden');
      document.getElementById('btn-new-session').classList.add('hidden');
      document.getElementById('btn-history').classList.remove('hidden');
      btnHistory.title = 'CLI Session History';
      btnHistory.setAttribute('aria-label', 'CLI Session History');
      lastMainView = 'cli';
      renderCliConversation();
    } else {
      tabChat.classList.add('active');
      tabCli.classList.remove('active');
      tabChat.setAttribute('aria-selected', 'true');
      tabCli.setAttribute('aria-selected', 'false');
      viewSettings.classList.remove('active');
      viewCli.classList.remove('active');
      viewChat.classList.add('active');
      historyDrawer.classList.add('hidden');
      document.getElementById('btn-new-session').classList.remove('hidden');
      document.getElementById('btn-history').classList.remove('hidden');
      btnHistory.title = 'Chat History';
      btnHistory.setAttribute('aria-label', 'Chat History');
      historyNote.classList.add('hidden');
      lastMainView = 'chat';
    }
  }

  // Topbar events
  tabChat.addEventListener('click', () => switchMainView('chat'));
  tabCli.addEventListener('click', () => switchMainView('cli'));
  document.getElementById('btn-open-settings').addEventListener('click', () => {
    activeSettingsTab = 'settings';
    switchMainView('settings');
  });
  document.getElementById('btn-settings-back').addEventListener('click', () => switchMainView(lastMainView));
  let sidebarPreference = vscode.getState()?.settingsSidebarCollapsed;
  let sidebarWidthPreference = vscode.getState()?.settingsSidebarWidth;
  const narrowSidebarQuery = window.matchMedia('(max-width: 420px)');
  const settingsSidebarResizer = document.getElementById('settings-sidebar-resizer');

  function setSettingsSidebarCollapsed(collapsed, remember = false) {
    settingsSidebar.classList.toggle('collapsed', collapsed);
    settingsSidebarToggle.setAttribute('aria-expanded', String(!collapsed));
    settingsSidebarToggle.setAttribute('aria-label', collapsed ? 'Expand navigation' : 'Collapse navigation');
    settingsSidebarToggle.title = collapsed ? 'Expand navigation' : 'Collapse navigation';
    settingsSidebarToggle.dataset.tooltip = collapsed ? 'Expand navigation' : 'Collapse navigation';
    settingsSidebarToggle.querySelector('.cp-nav-icon-text').innerHTML = collapsed ? '&rsaquo;' : '&lsaquo;';
    settingsSidebarToggle.querySelector('.cp-nav-label').textContent = collapsed ? 'Expand' : 'Collapse';
    if (remember) {
      sidebarPreference = collapsed;
      vscode.setState({ ...vscode.getState(), settingsSidebarCollapsed: collapsed });
    }
  }

  function applySidebarBreakpoint() {
    if (narrowSidebarQuery.matches) {
      setSettingsSidebarCollapsed(true);
    } else if (typeof sidebarPreference === 'boolean') {
      setSettingsSidebarCollapsed(sidebarPreference);
    } else {
      setSettingsSidebarCollapsed(false);
    }
  }

  settingsSidebarToggle.addEventListener('click', () => {
    setSettingsSidebarCollapsed(!settingsSidebar.classList.contains('collapsed'), true);
  });

  const MIN_SIDEBAR_WIDTH = 142;
  const MAX_SIDEBAR_WIDTH = 220;
  const savedSidebarWidth = Number(sidebarWidthPreference);
  if (Number.isFinite(savedSidebarWidth)) {
    settingsSidebar.style.setProperty('--sidebar-width', `${Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, savedSidebarWidth))}px`);
  }
  updateResizerAria(getSidebarWidth());

  function getSidebarWidth() {
    const saved = parseFloat(settingsSidebar.style.getPropertyValue('--sidebar-width'));
    return Number.isFinite(saved) ? saved : 142;
  }

  function updateResizerAria(width) {
    settingsSidebarResizer.setAttribute('aria-valuenow', String(Math.round(width)));
  }

  settingsSidebarResizer.addEventListener('pointerdown', (event) => {
    if (settingsSidebar.classList.contains('collapsed')) {
      setSettingsSidebarCollapsed(false, true);
    }

    event.preventDefault();
    settingsSidebarResizer.setPointerCapture(event.pointerId);
    settingsSidebarResizer.classList.add('dragging');
    settingsSidebar.classList.add('resizing');

    const startX = event.clientX;
    const startWidth = getSidebarWidth();

    const resize = (moveEvent) => {
      const nextWidth = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(MIN_SIDEBAR_WIDTH, startWidth + moveEvent.clientX - startX)
      );
      settingsSidebar.style.setProperty('--sidebar-width', `${Math.round(nextWidth)}px`);
      settingsSidebar.style.width = `${Math.round(nextWidth)}px`;
      updateResizerAria(nextWidth);
    };

    const finish = (upEvent) => {
      settingsSidebarResizer.removeEventListener('pointermove', resize);
      settingsSidebarResizer.removeEventListener('pointerup', finish);
      settingsSidebarResizer.removeEventListener('pointercancel', finish);
      settingsSidebarResizer.classList.remove('dragging');
      settingsSidebar.classList.remove('resizing');
      if (settingsSidebarResizer.hasPointerCapture(upEvent.pointerId)) {
        settingsSidebarResizer.releasePointerCapture(upEvent.pointerId);
      }

      const finalWidth = getSidebarWidth();
      sidebarWidthPreference = finalWidth;
      updateResizerAria(finalWidth);
      vscode.setState({ ...vscode.getState(), settingsSidebarCollapsed: false, settingsSidebarWidth: finalWidth });
      settingsSidebar.style.width = '';
    };

    settingsSidebarResizer.addEventListener('pointermove', resize);
    settingsSidebarResizer.addEventListener('pointerup', finish);
    settingsSidebarResizer.addEventListener('pointercancel', finish);
  });

  settingsSidebarResizer.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    if (settingsSidebar.classList.contains('collapsed')) {
      setSettingsSidebarCollapsed(false, true);
    }
    const direction = event.key === 'ArrowRight' ? 8 : -8;
    const nextWidth = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, getSidebarWidth() + direction));
    settingsSidebar.style.setProperty('--sidebar-width', `${nextWidth}px`);
    sidebarWidthPreference = nextWidth;
    updateResizerAria(nextWidth);
    vscode.setState({ ...vscode.getState(), settingsSidebarCollapsed: false, settingsSidebarWidth: nextWidth });
  });

  narrowSidebarQuery.addEventListener('change', applySidebarBreakpoint);
  applySidebarBreakpoint();

  document.getElementById('btn-new-session').addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession' });
    switchMainView('chat');
  });

  btnHistory.addEventListener('click', () => {
    if (viewCli.classList.contains('active')) {
      renderCliHistory();
    } else {
      historyTitle.textContent = 'Session History';
      historyNote.classList.add('hidden');
    }
    historyDrawer.classList.toggle('hidden');
  });
  document.getElementById('btn-close-history').addEventListener('click', () => {
    historyDrawer.classList.add('hidden');
  });

  document.querySelectorAll('.cp-mini-btn[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSettingsTab = btn.dataset.nav;
      switchMainView('settings');
    });
  });

  document.querySelectorAll('.cp-nav-item[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSettingsTab = btn.dataset.tab;
      document.querySelectorAll('.cp-nav-item[data-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderSettingsTab();
    });
  });

  // Dropdown toggles
  btnModePicker.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = menuMode.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) menuMode.classList.remove('hidden');
  });

  btnModelPicker.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = menuModel.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) {
      menuModel.classList.remove('hidden');
      const searchEl = document.getElementById('model-picker-search');
      if (searchEl) {
        searchEl.value = '';
        renderModelPickerList();
        setTimeout(() => searchEl.focus(), 0);
      }
    }
  });

  const modelPickerSearchEl = document.getElementById('model-picker-search');
  if (modelPickerSearchEl) {
    modelPickerSearchEl.addEventListener('input', () => {
      renderModelPickerList();
    });
    modelPickerSearchEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (modelPickerSearchEl.value) {
          modelPickerSearchEl.value = '';
          renderModelPickerList();
        } else {
          closeAllPopovers();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const firstBtn = document.querySelector('#model-picker-list button[data-pick-model]');
        if (firstBtn) firstBtn.click();
      }
    });
  }

  btnSkillsPicker.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = menuSkills.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) menuSkills.classList.remove('hidden');
  });

  document.getElementById('btn-skills-settings').addEventListener('click', () => {
    closeAllPopovers();
    activeSettingsTab = 'skills';
    switchMainView('settings');
  });

  document.getElementById('btn-models-gear').addEventListener('click', () => {
    closeAllPopovers();
    activeSettingsTab = 'models';
    switchMainView('settings');
  });

  document.getElementById('btn-add-chat-model').addEventListener('click', () => {
    closeAllPopovers();
    openModelModal(null);
  });

  document.querySelectorAll('#menu-mode-picker .cp-menu-item[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      vscode.postMessage({ type: 'setMode', mode: btn.dataset.mode });
      closeAllPopovers();
    });
  });

  document.addEventListener('click', (e) => {
    if (!menuMode.contains(e.target) && !btnModePicker.contains(e.target)) {
      menuMode.classList.add('hidden');
    }
    if (!menuModel.contains(e.target) && !btnModelPicker.contains(e.target)) {
      menuModel.classList.add('hidden');
    }
    if (!menuSkills.contains(e.target) && !btnSkillsPicker.contains(e.target)) {
      menuSkills.classList.add('hidden');
    }
    if (!menuContext.contains(e.target) && !document.getElementById('btn-at-context').contains(e.target)) {
      closeContextMenu();
    }
    if (!e.target.closest('.cp-dropdown-wrap') && !e.target.closest('.cp-input-wrap') && !e.target.closest('#btn-at-context')) {
      closeAllPopovers();
    }
    if (
      !historyDrawer.classList.contains('hidden') &&
      !historyDrawer.contains(e.target) &&
      !btnHistory.contains(e.target)
    ) {
      historyDrawer.classList.add('hidden');
    }
  });

  const SLASH_COMMANDS = [
    { name: 'chat', description: 'Switch to Chat mode (read-only Q&A)', action: () => vscode.postMessage({ type: 'setMode', mode: 'chat' }) },
    { name: 'plan', description: 'Switch to Plan mode (step-by-step plan)', action: () => vscode.postMessage({ type: 'setMode', mode: 'plan' }) },
    { name: 'agent', description: 'Switch to Agent mode (uses tools & edits files)', action: () => vscode.postMessage({ type: 'setMode', mode: 'agent' }) },
    { name: 'new', description: 'Start a new chat session', action: () => document.getElementById('btn-new-session').click() },
    { name: 'history', description: 'Open chat history', action: () => btnHistory.click() },
    { name: 'file', description: 'Attach the active file', action: () => addAttachment({ provider: 'current_file', label: 'Current File' }) },
    { name: 'codebase', description: 'Attach @Codebase context', action: () => addAttachment({ provider: 'codebase', label: 'Codebase' }) },
    { name: 'models', description: 'Open Models settings', action: () => { activeSettingsTab = 'models'; switchMainView('settings'); } },
    { name: 'rules', description: 'Open Rules settings', action: () => { activeSettingsTab = 'rules'; switchMainView('settings'); } },
    { name: 'skills', description: 'Open Skills settings', action: () => { activeSettingsTab = 'skills'; switchMainView('settings'); } },
    { name: 'tools', description: 'Open Built-in Tools settings', action: () => { activeSettingsTab = 'tools'; switchMainView('settings'); } },
    { name: 'mcp', description: 'Open MCP Servers settings', action: () => { activeSettingsTab = 'mcp'; switchMainView('settings'); } },
    { name: 'indexing', description: 'Open Indexing settings', action: () => { activeSettingsTab = 'indexing'; switchMainView('settings'); } },
    { name: 'settings', description: 'Open General Settings', action: () => { activeSettingsTab = 'settings'; switchMainView('settings'); } }
  ];

  function getSlashCommandMatch(inputEl) {
    const caret = inputEl.selectionStart ?? inputEl.value.length;
    const beforeCaret = inputEl.value.slice(0, caret);
    const match = beforeCaret.match(/^\/([^\s/]*)$/);
    if (!match) return null;
    return {
      query: match[1].toLowerCase(),
      start: 0,
      end: caret
    };
  }

  function openSlashCommandMenu(query) {
    inlineMentionActive = true;
    inlineMentionStart = 0;
    activeSearchProvider = null;
    contextSearchRequestId++;
    contextMenuHeader.classList.add('hidden');
    contextMenuList.innerHTML = '';

    const filtered = SLASH_COMMANDS.filter((cmd) =>
      !query || cmd.name.includes(query) || cmd.description.toLowerCase().includes(query)
    );

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cp-muted';
      empty.style.padding = '8px';
      empty.textContent = 'No matching commands.';
      contextMenuList.appendChild(empty);
    } else {
      filtered.forEach((cmd) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cp-menu-item';
        btn.innerHTML = `<span><strong>/${escapeHtml(cmd.name)}</strong></span><span class="cp-muted">${escapeHtml(cmd.description)}</span>`;
        btn.addEventListener('click', () => {
          chatInput.value = '';
          resizeChatInput();
          closeInlineMentionMenu();
          cmd.action();
          chatInput.focus();
        });
        contextMenuList.appendChild(btn);
      });
    }

    menuContext.classList.remove('hidden');
    setContextMenuSelection(0, false);
  }

  function getInlineMentionMatch(inputEl) {
    const caret = inputEl.selectionStart ?? inputEl.value.length;
    const beforeCaret = inputEl.value.slice(0, caret);
    const match = beforeCaret.match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) return null;
    const fullMatch = match[0];
    const atIndex = beforeCaret.length - match[1].length - 1;
    return {
      query: match[1],
      start: atIndex,
      end: caret,
      hasLeadingSpace: /^\s/.test(fullMatch)
    };
  }

  // Inline mentions menu
  function openInlineMentionMenu(query, start) {
    inlineMentionActive = true;
    inlineMentionStart = start;
    activeSearchProvider = null;
    contextSearchRequestId++;
    contextMenuHeader.classList.add('hidden');
    renderContextProvidersRoot(query);
    menuContext.classList.remove('hidden');
  }

  function closeInlineMentionMenu() {
    inlineMentionActive = false;
    inlineMentionStart = -1;
    closeContextMenu();
  }

  // @ Context Menu
  function openContextMenu() {
    activeSearchProvider = null;
    contextSearchRequestId++;
    contextMenuHeader.classList.add('hidden');
    renderContextProvidersRoot('');
    menuContext.classList.remove('hidden');
    setContextMenuSelection(0, false);
  }

  function closeContextMenu() {
    inlineMentionActive = false;
    inlineMentionStart = -1;
    activeSearchProvider = null;
    selectedContextMenuIndex = -1;
    contextSearchRequestId++;
    contextMenuHeader.classList.add('hidden');
    menuContext.classList.add('hidden');
  }

  function searchContextProvider(providerId, query) {
    const requestId = ++contextSearchRequestId;
    selectedContextMenuIndex = -1;
    contextMenuList.innerHTML = '<div class="cp-muted" style="padding:8px;">Searching...</div>';
    vscode.postMessage({ type: 'searchContextProvider', providerId, query, requestId });
  }

  function getContextMenuItems() {
    return Array.from(
      contextMenuList.querySelectorAll(
        'button.cp-menu-item[data-provider], button.cp-menu-item[data-pick-item]'
      )
    );
  }

  function setContextMenuSelection(index, focusItem = false) {
    const items = getContextMenuItems();
    selectedContextMenuIndex = index >= 0 && index < items.length ? index : -1;
    items.forEach((item, itemIndex) => {
      item.classList.toggle('active', itemIndex === selectedContextMenuIndex);
    });

    if (selectedContextMenuIndex >= 0) {
      const selectedItem = items[selectedContextMenuIndex];
      selectedItem.scrollIntoView({ block: 'nearest' });
      if (focusItem) selectedItem.focus();
    }
  }

  function moveContextMenuSelection(direction, focusItem = false) {
    const items = getContextMenuItems();
    if (items.length === 0) return false;

    let nextIndex;
    if (selectedContextMenuIndex < 0) {
      nextIndex = direction > 0 ? 0 : items.length - 1;
    } else {
      nextIndex = (selectedContextMenuIndex + direction + items.length) % items.length;
    }
    setContextMenuSelection(nextIndex, focusItem);
    return true;
  }

  function activateContextMenuSelection() {
    const items = getContextMenuItems();
    if (items.length === 0) return false;
    const selectedItem = items[selectedContextMenuIndex] || items[0];
    selectedItem.click();
    return true;
  }

  function clearContextTrigger() {
    const caret = chatInput.selectionStart ?? chatInput.value.length;
    if (inlineMentionStart >= 0 && inlineMentionStart < caret) {
      const before = chatInput.value.slice(0, inlineMentionStart);
      const after = chatInput.value.slice(caret);
      chatInput.value = before + after;
      chatInput.setSelectionRange(before.length, before.length);
    } 
    else if (chatInput.value.endsWith('@')) {
      chatInput.value = chatInput.value.slice(0, -1);
      chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
    }
    inlineMentionActive = false;
    inlineMentionStart = -1;
    chatInput.focus();
}

  document.getElementById('btn-at-context').addEventListener('click', (e) => {
    e.stopPropagation();
    const attachMenu = document.getElementById('menu-attachment-picker');
    const attachBtn = document.getElementById('btn-attachment-picker');
    if (attachMenu && !attachMenu.classList.contains('hidden')) {
      attachMenu.classList.add('hidden');
      if (attachBtn) attachBtn.setAttribute('aria-expanded', 'false');
    }
    if (menuContext.classList.contains('hidden')) {
      openContextMenu();
    } else {
      closeContextMenu();
    }
  });

  document.getElementById('btn-context-back').addEventListener('click', (e) => {
    e.stopPropagation();
    openContextMenu();
  });

  contextSearchInput.addEventListener('input', () => {
    if (activeSearchProvider) {
      searchContextProvider(activeSearchProvider, contextSearchInput.value);
    }
  });
  menuContext.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeContextMenu();
      chatInput.focus();
      return;
    }

    const isSearchInput = event.target === contextSearchInput;
    const isMenuItem = contextMenuList.contains(event.target);
    if (!isSearchInput && !isMenuItem) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveContextMenuSelection(
        event.key === 'ArrowDown' ? 1 : -1,
        isMenuItem
      );
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      activateContextMenuSelection();
    }
  });

  function renderContextProvidersRoot(filterQuery = '') {
    selectedContextMenuIndex = -1;
    const q = String(filterQuery || '').trim().toLowerCase();
    const allProviders = appState?.contextProviders || [];
    const providers = allProviders.filter((p) => {
      if (!q) return true;
      return (
        String(p.label || '').toLowerCase().includes(q) ||
        String(p.id || '').toLowerCase().includes(q)
      );
    });

    contextMenuList.innerHTML = providers.length
      ? providers
          .map(
            (p) => `
      <button class="cp-menu-item" data-provider="${escapeHtml(p.id)}" data-searchable="${p.searchable}">
        <span>${escapeHtml(p.label)}</span>
        <span class="cp-muted">${p.searchable ? 'Search &rarr;' : ''}</span>
      </button>
    `
          )
          .join('')
      : '<div class="cp-muted" style="padding:8px;">No matching context providers.</div>';

    contextMenuList.querySelectorAll('.cp-menu-item').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = btn.dataset.provider;
        const searchable = btn.dataset.searchable === 'true';
        if (searchable) {
          clearContextTrigger();
          activeSearchProvider = pid;
          contextMenuHeader.classList.remove('hidden');
          contextSearchInput.value = '';
          contextSearchInput.focus();
          menuContext.classList.remove('hidden');
          searchContextProvider(pid, '');
        } else {
          const prov = allProviders.find((x) => x.id === pid);
          clearContextTrigger();
          addAttachment({ provider: pid, label: prov ? prov.label : pid });
          closeContextMenu();
        }
      });
    });
  }

  function addAttachment(att) {
    const key = `${att.provider}:${att.itemId || ''}`;
    if (!attachedContext.some((a) => `${a.provider}:${a.itemId || ''}` === key)) {
      attachedContext.push(att);
      renderContextChips();
    }
  }

  function renderContextChips() {
    if (
      attachedContext.length === 0 &&
      attachedSkills.length === 0 &&
      attachedImages.length === 0 &&
      attachedVideos.length === 0
    ) {
      contextChipsEl.classList.add('hidden');
      contextChipsEl.innerHTML = '';
      return;
    }
    contextChipsEl.classList.remove('hidden');
    const contextItems = attachedContext
      .map(
        (a, idx) => `
      <span class="cp-chip">
        @${escapeHtml(a.label)}
        <button data-rm-chip="${idx}" title="Remove">&times;</button>
      </span>
    `
      )
      .join('');
    const skillItems = attachedSkills
      .map(
        (skill, idx) => `
      <span class="cp-chip">
        &#9889; ${escapeHtml(skill.name)}
        <button data-rm-skill="${idx}" title="Remove Skill">&times;</button>
      </span>
    `
      )
      .join('');
    const imageItems = attachedImages
      .map(
        (image, idx) => `
      <span class="cp-image-chip">
        <button class="cp-image-thumb-button" data-view-attached-image="${idx}" title="View ${escapeHtml(image.name)}" aria-label="View ${escapeHtml(image.name)}">
          <img class="cp-image-thumb" src="${image.previewUrl}" alt="${escapeHtml(image.name)}" />
        </button>
        <span class="cp-image-name">${escapeHtml(image.name)}</span>
        <button data-rm-image="${idx}" title="Remove image" aria-label="Remove ${escapeHtml(image.name)}">&times;</button>
      </span>
    `
      )
      .join('');
    const videoItems = attachedVideos
      .map((video, idx) => `
        <span class="cp-image-chip">
          <button class="cp-video-thumb-button" data-view-attached-video="${idx}" title="Preview ${escapeHtml(video.name)}" aria-label="Preview ${escapeHtml(video.name)}">
            <span aria-hidden="true">&#127909;</span>
          </button>
          <span class="cp-image-name">${escapeHtml(video.name)}</span>
          <span class="cp-muted">${formatVideoDuration(video.duration)}</span>
          <button data-rm-video="${idx}" title="Remove video" aria-label="Remove ${escapeHtml(video.name)}">&times;</button>
        </span>
      `)
      .join('');
    contextChipsEl.innerHTML = contextItems + skillItems + imageItems + videoItems;

    contextChipsEl.querySelectorAll('button[data-rm-chip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        attachedContext.splice(Number(btn.dataset.rmChip), 1);
        renderContextChips();
      });
    });
    contextChipsEl.querySelectorAll('button[data-rm-skill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        attachedSkills.splice(Number(btn.dataset.rmSkill), 1);
        renderContextChips();
      });
    });
    contextChipsEl.querySelectorAll('button[data-rm-image]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [removed] = attachedImages.splice(Number(btn.dataset.rmImage), 1);
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        renderContextChips();
      });
    });
    contextChipsEl.querySelectorAll('button[data-view-attached-image]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openImageViewer(attachedImages[Number(btn.dataset.viewAttachedImage)]);
      });
    });
    contextChipsEl.querySelectorAll('button[data-rm-video]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [removed] = attachedVideos.splice(Number(btn.dataset.rmVideo), 1);
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        renderContextChips();
      });
    });
    contextChipsEl.querySelectorAll('button[data-view-attached-video]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openVideoViewer(attachedVideos[Number(btn.dataset.viewAttachedVideo)]);
      });
    });
  }

  const imageFileInput = document.getElementById('image-file-input');
  const MAX_IMAGE_COUNT = 4;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
  const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
  const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
  const MAX_VIDEO_DURATION_SECONDS = 120;
  const MAX_VIDEO_FRAME_COUNT = 4;
  const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const ALLOWED_VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);

  function formatVideoDuration(seconds) {
    const safeSeconds = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    return `${Math.floor(safeSeconds / 60)}:${String(safeSeconds % 60).padStart(2, '0')}`;
  }

  function getBase64ByteLength(data) {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    return Math.floor(data.length * 3 / 4) - padding;
  }

  function readImageFile(file, fallbackName = 'pasted-image') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => {
        const dataUrl = String(reader.result || '');
        const separator = dataUrl.indexOf(',');
        if (separator < 0) {
          reject(new Error(`Could not read "${file.name}" as an image.`));
          return;
        }
        resolve({
          name: file.name || fallbackName,
          mimeType: file.type,
          data: dataUrl.slice(separator + 1),
          size: file.size,
          previewUrl: URL.createObjectURL(file)
        });
      }, { once: true });
      reader.addEventListener('error', () => reject(new Error(`Could not read "${file.name}".`)), { once: true });
      reader.readAsDataURL(file);
    });
  }

  async function addImageFiles(files, fallbackNamePrefix = 'image') {
    if (attachedImages.length + files.length > MAX_IMAGE_COUNT) {
      showToast(`Attach up to ${MAX_IMAGE_COUNT} images per message.`);
      return;
    }

    let totalBytes = attachedImages.reduce((total, image) => total + image.size, 0) +
      attachedVideos.reduce((total, video) => total + video.frames.reduce(
        (frameTotal, frame) => frameTotal + getBase64ByteLength(frame.data),
        0
      ), 0);
    for (const file of files) {
      if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
        showToast(`"${file.name || fallbackNamePrefix}" is not a supported image. Use PNG, JPEG, WebP, or GIF.`);
        return;
      }
      if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
        showToast(`"${file.name || fallbackNamePrefix}" is empty or larger than 4 MB.`);
        return;
      }
      totalBytes += file.size;
      if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
        showToast('Images must total 8 MB or less per message.');
        return;
      }
    }

    const newImages = [];
    for (const [index, file] of files.entries()) {
      try {
        newImages.push(await readImageFile(file, `${fallbackNamePrefix}-${index + 1}`));
      } catch (error) {
        for (const image of newImages) {
          if (image.previewUrl) URL.revokeObjectURL(image.previewUrl);
        }
        showToast(error.message || 'Could not read the selected image.');
        return;
      }
    }
    attachedImages.push(...newImages);
    renderContextChips();
  }

  function waitForMediaEvent(video, successEvent) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out while reading the video.')), 10000);
      const cleanup = () => {
        clearTimeout(timeout);
        video.removeEventListener(successEvent, onSuccess);
        video.removeEventListener('error', onError);
      };
      const onSuccess = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('This video could not be decoded. Try an MP4 or WebM file.'));
      };
      video.addEventListener(successEvent, onSuccess, { once: true });
      video.addEventListener('error', onError, { once: true });
    });
  }

  function seekVideo(video, time) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out while sampling video frames.')), 10000);
      const cleanup = () => {
        clearTimeout(timeout);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
      };
      const onSeeked = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('This video could not be decoded. Try an MP4 or WebM file.'));
      };
      video.addEventListener('seeked', onSeeked, { once: true });
      video.addEventListener('error', onError, { once: true });
      video.currentTime = time;
    });
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not extract a frame from the video.'));
      }, 'image/jpeg', 0.72);
    });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => {
        const dataUrl = String(reader.result || '');
        const separator = dataUrl.indexOf(',');
        if (separator < 0) reject(new Error('Could not encode a sampled video frame.'));
        else resolve(dataUrl.slice(separator + 1));
      }, { once: true });
      reader.addEventListener('error', () => reject(new Error('Could not encode a sampled video frame.')), { once: true });
      reader.readAsDataURL(blob);
    });
  }

  async function sampleVideoFrames(file) {
    const previewUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'metadata';
    video.src = previewUrl;
    try {
      await waitForMediaEvent(video, 'loadedmetadata');
      if (!Number.isFinite(video.duration) || video.duration <= 0 || video.duration > MAX_VIDEO_DURATION_SECONDS) {
        throw new Error('Videos must be 2 minutes or shorter.');
      }
      if (!video.videoWidth || !video.videoHeight) {
        throw new Error('This video has no readable video frames.');
      }

      const frameCount = Math.min(MAX_VIDEO_FRAME_COUNT, Math.max(1, Math.ceil(video.duration / 15)));
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not prepare video frames for analysis.');

      const frames = [];
      for (let index = 0; index < frameCount; index += 1) {
        const time = video.duration * (index + 0.5) / frameCount;
        await seekVideo(video, time);
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await canvasToBlob(canvas);
        frames.push({
          name: `${file.name} frame ${index + 1} at ${formatVideoDuration(time)}`,
          mimeType: 'image/jpeg',
          data: await blobToBase64(blob),
          isVideoFrame: true,
          videoTimestamp: time
        });
      }

      return {
        name: file.name,
        previewUrl,
        duration: video.duration,
        frameCount,
        frames
      };
    } catch (error) {
      URL.revokeObjectURL(previewUrl);
      throw error;
    } finally {
      video.removeAttribute('src');
      video.load();
    }
  }

  document.getElementById('btn-attach-video').addEventListener('click', () => {
    document.getElementById('video-file-input').click();
  });
  document.getElementById('video-file-input').addEventListener('change', async (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (isProcessingVideo) {
      showToast('A video is already being processed.');
      return;
    }
    if (attachedVideos.length > 0) {
      showToast('Attach one video per message.');
      return;
    }
    if (!ALLOWED_VIDEO_TYPES.has(file.type)) {
      showToast('Use a browser-compatible MP4 or WebM video.');
      return;
    }
    if (file.size === 0 || file.size > MAX_VIDEO_BYTES) {
      showToast('Videos must be 20 MB or smaller.');
      return;
    }
    isProcessingVideo = true;
    showToast('Preparing video frames...', true);
    try {
      const video = await sampleVideoFrames(file);
      if (attachedImages.length + video.frames.length > 8) {
        URL.revokeObjectURL(video.previewUrl);
        showToast('This video leaves room for up to 4 regular images.');
        return;
      }
      const frameSizes = video.frames.map((frame) => getBase64ByteLength(frame.data));
      if (frameSizes.some((size) => size > MAX_IMAGE_BYTES)) {
        URL.revokeObjectURL(video.previewUrl);
        showToast('A sampled video frame exceeded the 4 MB image limit.');
        return;
      }
      const frameBytes = frameSizes.reduce((total, size) => total + size, 0);
      const imageBytes = attachedImages.reduce((total, image) => total + image.size, 0);
      if (frameBytes + imageBytes > MAX_TOTAL_IMAGE_BYTES) {
        URL.revokeObjectURL(video.previewUrl);
        showToast('The sampled video frames and images must total 8 MB or less.');
        return;
      }
      attachedVideos.push(video);
      renderContextChips();
      showToast(`Video ready: ${video.frameCount} frames sampled. Audio is not included.`);
    } catch (error) {
      showToast(error.message || 'Could not process this video.');
    } finally {
      isProcessingVideo = false;
      if (toastMessageEl.textContent === 'Preparing video frames...') {
        toastEl.classList.add('hidden');
      }
    }
  });

  document.getElementById('btn-attach-image').addEventListener('click', () => imageFileInput.click());
  imageFileInput.addEventListener('change', async () => {
    const files = Array.from(imageFileInput.files || []);
    imageFileInput.value = '';
    if (!files.length) return;
    await addImageFiles(files);
  });
  chatInput.addEventListener('paste', (event) => {
    const items = Array.from(event.clipboardData?.items || []);
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (!imageFiles.length) return;

    event.preventDefault();
    const clipboardText = event.clipboardData?.getData('text/plain') || '';
    if (clipboardText) {
      chatInput.setRangeText(
        clipboardText,
        chatInput.selectionStart,
        chatInput.selectionEnd,
        'end'
      );
      chatInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    void addImageFiles(imageFiles, 'pasted-image');
  });

  // Send logic
  function updateEditComposer() {
    if (editingMessage) {
      btnSend.innerHTML = '&#8629; Resend';
      btnSend.title = 'Resend the edited prompt and replace its following conversation';
      btnCancelEdit.classList.remove('hidden');
    } else {
      btnSend.innerHTML = '&#8629; Enter';
      btnSend.title = 'Send or queue message (Enter)';
      btnCancelEdit.classList.add('hidden');
    }
  }

  function beginMessageEdit(message, sessionId) {
    if (editingMessage) {
      showToast('Cancel the current edit before editing another prompt.');
      return;
    }
    if (dictationRecognition) {
      showToast('Stop voice dictation before editing a prompt.');
      return;
    }
    if (isStreaming || pendingChatQueueCount > 0) {
      showToast('Wait for active or queued messages to finish before editing a prompt.');
      return;
    }
    draftBeforeEdit = chatInput.value;
    editingMessage = {
      id: message.id,
      sessionId,
      mode: message.mode,
      skillIds: Array.isArray(message.skillIds) ? [...message.skillIds] : [],
      attachments: Array.isArray(message.attachments) ? message.attachments.map((attachment) => ({ ...attachment })) : []
    };
    chatInput.value = message.content || '';
    resizeChatInput();
    updateEditComposer();
    chatInput.focus();
    chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
    showToast('Resending this edit replaces the reply and removes later messages in this chat.');
  }

  function cancelMessageEdit(restoreDraft = true) {
    if (!editingMessage) return;
    editingMessage = null;
    if (restoreDraft) chatInput.value = draftBeforeEdit;
    draftBeforeEdit = '';
    updateEditComposer();
    chatInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function sendCurrentMessage(includeActiveFile = false) {
    if (dictationRecognition) {
      showToast('Stop voice dictation before sending the prompt.');
      return;
    }
    if (isProcessingVideo) {
      showToast('Wait for video processing to finish before sending.');
      return;
    }
    const edit = editingMessage;
    if (edit && edit.sessionId !== appState?.activeSession?.id) {
      showErrorToast('Switch back to the chat containing this prompt before resending it.');
      return;
    }
    const text = chatInput.value.trim();
    const attachments = [...attachedContext];
    if (edit?.attachments?.length && attachments.length === 0) attachments.push(...edit.attachments);
    if (includeActiveFile && !attachments.some((a) => a.provider === 'current_file')) {
      attachments.push({ provider: 'current_file', label: 'Current File' });
    }
    if (!text && attachments.length === 0 && attachedSkills.length === 0 && attachedImages.length === 0 && attachedVideos.length === 0) return;

    const clientMessageId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const imagePreviews = attachedImages.map(({ name, previewUrl }) => ({ name, previewUrl }));
    const videoPreviews = attachedVideos.map(({ name, previewUrl, duration, frameCount }) => ({
      name, previewUrl, duration, frameCount
    }));
    const sessionId = edit?.sessionId || appState?.activeSession?.id;
    const skillIds = [...new Set([
      ...(edit?.skillIds || []),
      ...attachedSkills.map((skill) => skill.id)
    ])];
    const mode = edit?.mode || appState?.mode || 'chat';
    mediaPreviewsByClientMessageId.set(clientMessageId, { images: imagePreviews, videos: videoPreviews });
    pendingChatMessages.push({
      clientMessageId,
      sessionId,
      role: 'user',
      content: text,
      attachments: [
        ...attachments.map((attachment) => ({ provider: attachment.provider, label: attachment.label })),
        ...imagePreviews.map((image) => ({ provider: 'image', label: image.name })),
        ...videoPreviews.map((video) => ({ provider: 'video', label: video.name }))
      ],
      images: imagePreviews,
      videos: videoPreviews,
      skillIds,
      mode,
      ...(edit ? { editedMessageId: edit.id } : {}),
      queueState: 'queued'
    });
    chatInput.value = '';
    resizeChatInput();
    attachedContext = [];
    const imageAttachments = [
      ...attachedImages.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
      ...attachedVideos.flatMap((video) => video.frames)
    ];
    const videoAttachments = attachedVideos.map(({ name, duration, frameCount }) => ({
      name, duration, frameCount
    }));
    attachedImages = [];
    attachedVideos = [];
    attachedSkills = [];
    editingMessage = null;
    draftBeforeEdit = '';
    updateEditComposer();
    renderContextChips();
    closeAllPopovers();
    renderMessages();
    vscode.postMessage({
      type: edit ? 'editAndResend' : 'sendMessage',
      clientMessageId,
      ...(edit ? { messageId: edit.id } : {}),
      text,
      attachments,
      imageAttachments,
      videoAttachments,
      skillIds,
      sessionId,
      mode
    });
  }

  const imageViewer = document.getElementById('modal-image-viewer');
  const imageViewerImage = document.getElementById('image-viewer-image');
  const imageViewerVideo = document.getElementById('image-viewer-video');
  const imageViewerTitle = document.getElementById('image-viewer-title');

  function openImageViewer(image) {
    if (!image?.previewUrl) return;
    imageViewerVideo.pause();
    imageViewerVideo.classList.add('hidden');
    imageViewerVideo.removeAttribute('src');
    imageViewerImage.classList.remove('hidden');
    imageViewerImage.src = image.previewUrl;
    imageViewerImage.alt = image.name || 'Attached image';
    imageViewerTitle.textContent = image.name || 'Image preview';
    imageViewer.classList.remove('hidden');
  }

  function openVideoViewer(video) {
    if (!video?.previewUrl) return;
    imageViewerImage.removeAttribute('src');
    imageViewerImage.classList.add('hidden');
    imageViewerVideo.src = video.previewUrl;
    imageViewerVideo.classList.remove('hidden');
    imageViewerTitle.textContent = `${video.name} · ${formatVideoDuration(video.duration)}`;
    imageViewer.classList.remove('hidden');
  }

  function closeImageViewer() {
    imageViewer.classList.add('hidden');
    imageViewerImage.removeAttribute('src');
    imageViewerImage.alt = '';
    imageViewerVideo.pause();
    imageViewerVideo.removeAttribute('src');
    imageViewerVideo.classList.add('hidden');
  }

  document.getElementById('btn-close-image-viewer').addEventListener('click', closeImageViewer);
  imageViewer.addEventListener('click', (event) => {
    if (event.target === imageViewer) closeImageViewer();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !imageViewer.classList.contains('hidden')) closeImageViewer();
  });

  function setDictationButtonActive(active) {
    btnDictate.classList.toggle('is-recording', active);
    btnDictate.setAttribute('aria-pressed', String(active));
    btnDictate.setAttribute('aria-label', active ? 'Stop voice dictation' : 'Start voice dictation');
    btnDictate.title = active
      ? 'Stop voice dictation'
      : 'Dictate prompt; browser speech recognition may use an online service';
  }

  async function startVoiceDictation() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      showErrorToast(
        'Voice dictation is not supported in this VS Code build. On Windows, press Win+H to dictate into the prompt.'
      );
      return;
    }

    // Avoid invoking the browser prompt repeatedly when VS Code has already
    // stored a denied decision for this webview origin.
    try {
      const permission = await navigator.permissions?.query({ name: 'microphone' });
      if (permission?.state === 'denied') {
        showErrorToast(
          'Microphone permission is blocked for the VS Code window. Enable microphone access in Windows Settings > Privacy & security > Microphone, then reload this VS Code window. You can also use Win+H as a fallback.'
        );
        setDictationButtonActive(false);
        return;
      }
    } catch (_) {
      // Permissions API is not available in every VS Code webview; recognition
      // will still provide its own permission result below.
    }

    const recognition = new SpeechRecognition();
    dictationRecognition = recognition;
    dictationBaseText = chatInput.value.trimEnd();
    dictationFinalText = '';
    recognition.lang = navigator.language || 'en-US';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let interimText = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const transcript = event.results[index][0]?.transcript?.trim() || '';
        if (event.results[index].isFinal) {
          dictationFinalText = `${dictationFinalText} ${transcript}`.trim();
        } else {
          interimText = `${interimText} ${transcript}`.trim();
        }
      }
      chatInput.value = [dictationBaseText, dictationFinalText, interimText]
        .filter(Boolean)
        .join(' ');
      chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
      chatInput.dispatchEvent(new Event('input', { bubbles: true }));
    };
    recognition.onerror = (event) => {
      if (event.error === 'aborted') return;
      const errorMessage = event.error === 'not-allowed' || event.error === 'service-not-allowed'
        ? 'Microphone access is blocked for the VS Code window. Enable microphone access in Windows Settings > Privacy & security > Microphone, reload VS Code, and try again. Win+H is available as a fallback.'
        : event.error === 'audio-capture'
          ? 'No microphone was found. Connect a microphone and try again.'
          : event.error === 'network'
            ? 'The speech recognition service could not be reached.'
            : event.error === 'no-speech'
              ? 'No speech was detected.'
              : `Voice dictation failed (${event.error || 'unknown error'}).`;
      showErrorToast(errorMessage);
    };
    recognition.onend = () => {
      if (dictationRecognition === recognition) dictationRecognition = null;
      setDictationButtonActive(false);
    };

    try {
      recognition.start();
      setDictationButtonActive(true);
      chatInput.focus();
    } catch (error) {
      dictationRecognition = null;
      setDictationButtonActive(false);
      showErrorToast(`Could not start voice dictation: ${error.message}`);
    }
  }

  btnDictate.addEventListener('click', () => {
    if (dictationRecognition) {
      try {
        dictationRecognition.stop();
      } catch (error) {
        showErrorToast(`Could not stop voice dictation: ${error.message}`);
      }
      return;
    }
    startVoiceDictation().catch((error) => {
      setDictationButtonActive(false);
      showErrorToast(`Could not start voice dictation: ${error.message || 'permission check failed'}`);
    });
  });
  btnCancelEdit.addEventListener('click', () => cancelMessageEdit());
  btnSend.addEventListener('click', () => sendCurrentMessage(false));
  document.getElementById('btn-send-active-file').addEventListener('click', () => {
    addAttachment({ provider: 'current_file', label: 'Current File' });
  });
  document.getElementById('btn-attachment-picker').addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = document.getElementById('menu-attachment-picker');
    const isHidden = menu.classList.toggle('hidden');
    menu.style.left = '';
    menu.style.bottom = '';
    event.currentTarget.setAttribute('aria-expanded', String(!isHidden));
  });
  document.getElementById('btn-stop').addEventListener('click', (event) => {
    event.preventDefault();
    const stopButton = document.getElementById('btn-stop');
    if (stopButton.disabled) return;
    stopButton.disabled = true;
    stopButton.textContent = 'Stopping…';
    vscode.postMessage({ type: 'stopGeneration' });
  });

  btnLastSession.addEventListener('click', () => {
    vscode.postMessage({ type: 'restoreLastSession' });
  });

  chatInput.addEventListener('input', () => {
    resizeChatInput();
    const slash = getSlashCommandMatch(chatInput);
    if (slash) {
      openSlashCommandMenu(slash.query);
      return;
    }
    const mention = getInlineMentionMatch(chatInput);
    if (mention) {
      openInlineMentionMenu(mention.query, mention.start);
    } else if (inlineMentionActive) {
      closeInlineMentionMenu();
    } else if (!activeSearchProvider && !menuContext.classList.contains('hidden')) {
      closeContextMenu();
    }
  });

  function resizeChatInput() {
    if (!chatInput) return;
    chatInput.style.height = '0px';
    const maxHeight = 168;
    const nextHeight = Math.min(chatInput.scrollHeight, maxHeight);
    chatInput.style.height = `${Math.max(42, nextHeight)}px`;
    chatInput.classList.toggle('is-overflowing', chatInput.scrollHeight > maxHeight);
  }

  resizeChatInput();

  chatInput.addEventListener('keydown', (e) => {
    const inlineMenuOpen = !menuContext.classList.contains('hidden') && !activeSearchProvider;

    if (inlineMenuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      if (moveContextMenuSelection(e.key === 'ArrowDown' ? 1 : -1)) {
        e.preventDefault();
        return;
      }
    }

    if (inlineMenuOpen && (e.key === 'Enter' || e.key === 'Tab')) {
      if (activateContextMenuSelection()) {
        e.preventDefault();
        return;
      }
    }

    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendCurrentMessage(true);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendCurrentMessage(false);
    } else if (e.key === 'Escape') {
      closeAllPopovers();
    }
  });

  // Markdown + code block renderer
  function highlightCode(code, language) {
    const lang = String(language || '').toLowerCase();
    if (!lang || ['code', 'text', 'plaintext', 'txt'].includes(lang)) return escapeHtml(code);

    const tokenPattern =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(?:as|async|await|break|case|catch|class|const|continue|def|default|else|export|extends|finally|for|from|function|if|import|in|interface|let|new|of|package|private|public|return|static|struct|switch|throw|try|type|var|while|yield|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|CREATE|TABLE|AND|OR|NOT)\b|\b(?:true|false|null|undefined|none|none|nullptr|self|this)\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b|[A-Za-z_$][\w$]*(?=\s*\()/gi;
    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = tokenPattern.exec(code)) !== null) {
      result += escapeHtml(code.slice(lastIndex, match.index));
      const token = match[0];
      let tokenClass = 'function';
      if (match[1]) tokenClass = 'comment';
      else if (match[2]) tokenClass = 'string';
      else if (/^(true|false|null|undefined|none|nullptr)$/i.test(token)) tokenClass = 'literal';
      else if (/^\d/.test(token)) tokenClass = 'number';
      else if (/^(SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|CREATE|TABLE|AND|OR|NOT)$/i.test(token)) tokenClass = 'keyword';
      else if (/^(as|async|await|break|case|catch|class|const|continue|def|default|else|export|extends|finally|for|from|function|if|import|in|interface|let|new|of|package|private|public|return|static|struct|switch|throw|try|type|var|while|yield)$/i.test(token)) tokenClass = 'keyword';
      result += `<span class="cp-token-${tokenClass}">${escapeHtml(token)}</span>`;
      lastIndex = tokenPattern.lastIndex;
    }

    return result + escapeHtml(code.slice(lastIndex));
  }

  function renderMarkdown(text) {
    const parts = [];
    const regex = /```([\w-]*)\n([\s\S]*?)```/g;
    let lastIndex = 0;
    let match;
    let blockIdx = 0;

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parts.push(formatInlineText(text.slice(lastIndex, match.index)));
      }
      const lang = escapeHtml(match[1] || 'code');
      const rawLanguage = String(match[1] || '').toLowerCase();
      const isShell = ['bash', 'sh', 'shell', 'zsh', 'fish', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat'].includes(rawLanguage);
      const rawCode = match[2];
      const encoded = encodeURIComponent(rawCode);
      parts.push(`
        <div class="cp-code-block${isShell ? ' cp-shell-block' : ''}" data-block-idx="${blockIdx++}">
          <div class="cp-code-header">
            <span>${isShell ? '⌘ ' : ''}${lang}</span>
            <div class="cp-code-actions">
              <button class="cp-mini-btn" data-copy-code="${encoded}">Copy</button>
              <button class="cp-mini-btn" data-edit-code="${encoded}">Edit</button>
              <button class="cp-mini-btn" data-apply-code="${encoded}">Apply</button>
            </div>
          </div>
          <pre><code>${highlightCode(rawCode, match[1])}</code></pre>
        </div>
      `);
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < text.length) {
      parts.push(formatInlineText(text.slice(lastIndex)));
    }
    return parts.join('');
  }

  function formatInlineText(str) {
    const formatLine = (line) => escapeHtml(line)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    const lines = String(str || '').split('\n');
    const output = [];
    for (let index = 0; index < lines.length;) {
      if (isMarkdownTable(lines, index)) {
        const header = splitTableRow(lines[index]);
        const rows = [];
        index += 2;
        while (index < lines.length && lines[index].trim().startsWith('|')) {
          rows.push(splitTableRow(lines[index]));
          index += 1;
        }
        output.push(`<div class="cp-table-wrap"><table class="cp-markdown-table"><thead><tr>${header.map((cell) => `<th>${formatLine(cell.trim())}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${header.map((_, cellIndex) => `<td>${formatLine((row[cellIndex] || '').trim())}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      const line = lines[index];
      if (!line.trim() && index > 0 && !lines[index - 1].trim()) {
        index += 1;
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.+)$/);
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        output.push('<hr class="cp-md-hr" style="border:0;border-top:1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));margin:10px 0;"/>');
      } else if (heading) {
        const level = heading[1].length;
        output.push(`<div class="cp-heading cp-heading-${level}">${formatLine(heading[2])}</div>`);
      } else {
        output.push(formatLine(line) + (index < lines.length - 1 ? '<br/>' : ''));
      }
      index += 1;
    }
    return output.join('');
  }

  function splitTableRow(line) {
    return String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  }

  function isMarkdownTable(lines, index) {
    if (index + 1 >= lines.length || !lines[index].includes('|')) return false;
    const divider = splitTableRow(lines[index + 1]);
    return divider.length > 1 && divider.every((cell) => {
      const normalized = cell.trim();
      return normalized.length >= 2 && /^:?-+:?$/.test(normalized);
    });
  }

  function bindCodeButtons(container) {
    container.querySelectorAll('button[data-copy-code]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'copyCodeBlock', code: decodeURIComponent(btn.dataset.copyCode) });
      });
    });
    container.querySelectorAll('button[data-apply-code]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'applyCodeBlock', code: decodeURIComponent(btn.dataset.applyCode) });
      });
    });
    container.querySelectorAll('button[data-edit-code]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'editCodeBlock', code: decodeURIComponent(btn.dataset.editCode) });
      });
    });
  }

  function renderMessages() {
    const activeSession = appState?.activeSession;
    const messages = activeSession?.messages || [];
    const pendingMessages = pendingChatMessages.filter(
      (message) => !message.sessionId || message.sessionId === activeSession?.id
    );
    const mediaPreviewsForView = new Map();
    let imagePreviewIndex = 0;
    const hasActiveStream = Boolean(
      isStreaming && streamingMsgId && activeSession?.id === streamingSessionId
    );
    if (messages.length === 0 && pendingMessages.length === 0 && !hasActiveStream) {
      emptyStateEl.classList.remove('hidden');
      chatMessagesEl.innerHTML = '';
      if (appState?.lastSessionSummary) {
        btnLastSession.classList.remove('hidden');
      } else {
        btnLastSession.classList.add('hidden');
      }
      return;
    }

    emptyStateEl.classList.add('hidden');
    const renderMessage = (m) => {
        const badge = m.role === 'user' ? `You (${escapeHtml(m.mode || 'chat')})` : escapeHtml(m.modelTitle || 'CodePilot Coder');
        const canEdit = m.role === 'user' &&
          !m.isPending &&
          !hasActiveStream &&
          pendingMessages.length === 0 &&
          pendingChatQueueCount === 0;
        const skillNames = (m.skillIds || [])
          .map((skillId) => appState?.config?.profile?.skills?.find((skill) => skill.id === skillId)?.name)
          .filter(Boolean);
        const chips = (m.attachments || [])
          .map((a) => `<span class="cp-badge">${a.provider === 'image' ? '&#128247;' : '@'} ${escapeHtml(a.label)}</span>`)
          .concat(skillNames.map((name) => `<span class="cp-badge">&#9889; ${escapeHtml(name)}</span>`))
          .join(' ');
        const status = m.isPending
          ? (m.queueState === 'sending' ? 'Sending' : 'Queued')
          : m.interrupted ? 'Stopped' : m.incomplete ? 'Incomplete' : '';
        const mediaPreviews = m.isPending
          ? { images: m.images, videos: m.videos }
          : mediaPreviewsByClientMessageId.get(m.clientMessageId) || { images: [], videos: [] };
        const imagePreviews = mediaPreviews.images || [];
        const imageMarkup = imagePreviews.length
          ? `<div class="cp-message-images">${imagePreviews.map((image) => {
              const previewId = String(imagePreviewIndex++);
              mediaPreviewsForView.set(previewId, { type: 'image', media: image });
              return `<button class="cp-message-image-button" data-view-message-image="${previewId}" title="View ${escapeHtml(image.name)}" aria-label="View ${escapeHtml(image.name)}"><img class="cp-message-image" src="${escapeHtml(image.previewUrl)}" alt="${escapeHtml(image.name)}" /></button>`;
            }).join('')}</div>`
          : '';
        const videoPreviews = mediaPreviews.videos || [];
        const videoMarkup = videoPreviews.length
          ? `<div class="cp-message-images">${videoPreviews.map((video) => {
              const previewId = String(imagePreviewIndex++);
              mediaPreviewsForView.set(previewId, { type: 'video', media: video });
              return `<button class="cp-message-video-button" data-view-message-image="${previewId}" title="Play ${escapeHtml(video.name)}" aria-label="Play ${escapeHtml(video.name)}"><span class="cp-video-play" aria-hidden="true">&#9654;</span><span class="cp-video-card-text"><strong>${escapeHtml(video.name)}</strong><span>${formatVideoDuration(video.duration)} · ${video.frameCount} sampled frames</span></span></button>`;
            }).join('')}</div>`
          : '';
        const canRegenerate = m.role === 'assistant' && !m.isPending && !hasActiveStream;
        const canRevertCheckpoint =
          m.role === 'assistant' &&
          !m.isPending &&
          !hasActiveStream &&
          m.checkpoint &&
          m.checkpoint.fileCount > 0 &&
          !m.checkpoint.reverted;
        const checkpointTitle = m.checkpoint
          ? `Revert ${m.checkpoint.fileCount} file${m.checkpoint.fileCount === 1 ? '' : 's'} changed in this turn: ${(m.checkpoint.files || []).join(', ')}`
          : '';
        const actionButtons = m.isPending ? '' : `
          <div class="cp-msg-actions" role="group" aria-label="Message actions">
            ${canRevertCheckpoint ? `<button class="cp-msg-action-btn" data-revert-checkpoint="${escapeHtml(m.id)}" title="${escapeHtml(checkpointTitle)}" aria-label="Revert file changes from this turn">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7h7a3.5 3.5 0 1 1 0 7H7"/>
                <path d="M6 4L3 7l3 3"/>
              </svg>
            </button>` : ''}
            ${canRegenerate ? `<button class="cp-msg-action-btn" data-regen-msg="${escapeHtml(m.id)}" title="Regenerate response" aria-label="Regenerate response">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/>
                <path d="M13.5 3v3.5H10"/>
              </svg>
            </button>
            <button class="cp-msg-action-btn" data-continue-msg="${escapeHtml(m.id)}" title="Continue response" aria-label="Continue response">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 8h10"/>
                <path d="M9.5 4.5L13 8l-3.5 3.5"/>
              </svg>
            </button>` : ''}
            ${canEdit ? `<button class="cp-msg-action-btn" data-edit-msg="${escapeHtml(m.id)}" title="Edit and resend prompt" aria-label="Edit and resend prompt">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M9.5 3.5l3 3M2.5 13.5l3.2-.7 7.8-7.8a1.4 1.4 0 0 0-2-2l-7.8 7.8z"/>
              </svg>
            </button>` : ''}
            <button class="cp-msg-action-btn" data-copy-msg="${escapeHtml(m.id)}" title="Copy message" aria-label="Copy message">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <rect x="5" y="5" width="8" height="8" rx="1.5"/>
                <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/>
              </svg>
            </button>
            <button class="cp-msg-action-btn" data-share-msg="${escapeHtml(m.id)}" title="Share / copy message" aria-label="Share or copy message">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="3.5" r="1.8"/>
                <circle cx="4" cy="8" r="1.8"/>
                <circle cx="12" cy="12.5" r="1.8"/>
                <path d="M5.6 7.1l4.8-2.7M5.6 8.9l4.8 2.7"/>
              </svg>
            </button>
            <button class="cp-msg-action-btn cp-msg-action-danger" data-del-msg="${escapeHtml(m.id)}" title="Delete message" aria-label="Delete message">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2.5 4.5h11"/>
                <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5"/>
                <path d="M4 4.5l.7 8.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.5"/>
              </svg>
            </button>
          </div>
        `;
        return `
          <div class="cp-msg-wrap ${m.role}">
            <div class="cp-msg ${m.role}" data-msg-id="${escapeHtml(m.id || m.clientMessageId || '')}">
              <div class="cp-msg-meta">
                <strong>${badge}</strong>
                <span style="display:inline-flex;align-items:center;gap:6px;">
                  <span>${m.checkpoint?.reverted ? '<span class="cp-queued-label">Reverted</span> ' : ''}${status ? `<span class="cp-queued-label">${escapeHtml(status)}</span> ` : ''}${chips}</span>
                </span>
              </div>
              <div class="cp-msg-body">${renderMarkdown(m.content || '')}${imageMarkup}${videoMarkup}</div>
            </div>
            ${actionButtons}
          </div>
        `;
      };
    const renderedMessages = messages.map(renderMessage).join('');
    const renderedPendingMessages = pendingMessages
      .map((message) => renderMessage({ ...message, isPending: true }))
      .join('');
    const streamingMessage = hasActiveStream
      ? `
        <div class="cp-msg assistant" data-msg-id="${escapeHtml(streamingMsgId)}">
          <div class="cp-msg-meta"><strong>${escapeHtml(streamingModelTitle || 'CodePilot Coder')}</strong><span>Streaming...</span></div>
          <div class="cp-msg-body">${renderMarkdown(streamingText)}</div>
        </div>
      `
      : '';
    chatMessagesEl.innerHTML = renderedMessages + streamingMessage + renderedPendingMessages;

    bindCodeButtons(chatMessagesEl);
    chatMessagesEl.querySelectorAll('button[data-view-message-image]').forEach((button) => {
      button.addEventListener('click', () => {
        const selected = mediaPreviewsForView.get(button.dataset.viewMessageImage);
        if (selected?.type === 'video') openVideoViewer(selected.media);
        else openImageViewer(selected?.media);
      });
    });
    chatMessagesEl.querySelectorAll('button[data-edit-msg]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        const message = activeSession?.messages?.find((item) => item.id === btn.dataset.editMsg);
        if (message) beginMessageEdit(message, activeSession.id);
      });
    });
    chatMessagesEl.querySelectorAll('button[data-del-msg]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeSession?.id) return;
        vscode.postMessage({
          type: 'deleteMessage',
          sessionId: activeSession.id,
          messageId: btn.dataset.delMsg
        });
      });
    });
    chatMessagesEl.querySelectorAll('button[data-copy-msg], button[data-share-msg]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const messageId = btn.dataset.copyMsg || btn.dataset.shareMsg;
        const message = activeSession?.messages?.find((item) => item.id === messageId);
        const text = String(message?.content || '').trim();
        if (!text) return;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
          } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          showToast('Message copied to clipboard.');
        } catch {
          showErrorToast('Could not copy message.');
        }
      });
    });
    chatMessagesEl.querySelectorAll('button[data-revert-checkpoint]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeSession?.id) return;
        vscode.postMessage({
          type: 'revertCheckpoint',
          sessionId: activeSession.id,
          messageId: btn.dataset.revertCheckpoint
        });
      });
    });
    chatMessagesEl.querySelectorAll('button[data-regen-msg]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeSession?.id) return;
        vscode.postMessage({
          type: 'regenerateMessage',
          sessionId: activeSession.id,
          messageId: btn.dataset.regenMsg
        });
      });
    });
    chatMessagesEl.querySelectorAll('button[data-continue-msg]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeSession?.id) return;
        vscode.postMessage({
          type: 'continueMessage',
          sessionId: activeSession.id,
          messageId: btn.dataset.continueMsg
        });
      });
    });
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function upsertActiveSessionMessage(sessionId, message) {
    const activeSession = appState?.activeSession;
    if (!activeSession || activeSession.id !== sessionId || !message) return false;
    if (!Array.isArray(activeSession.messages)) activeSession.messages = [];
    const existingIndex = activeSession.messages.findIndex((item) => item.id === message.id);
    if (existingIndex === -1) {
      activeSession.messages.push(message);
    } else {
      activeSession.messages[existingIndex] = message;
    }
    return true;
  }

  // Models Section grouping
  const PROVIDER_SECTIONS = [
    { key: 'gemini', title: 'Gemini' },
    { key: 'openai', title: 'ChatGPT (OpenAI)' },
    { key: 'anthropic', title: 'Claude (Anthropic)' },
    { key: 'openrouter', title: 'OpenRouter' },
    { key: 'huggingface', title: 'Hugging Face' },
    { key: 'ollama', title: 'Ollama (Local)' },
    { key: 'lmstudio', title: 'LM Studio (Local)' },
    { key: 'custom', title: 'Custom' }
  ];

  const DEFAULT_MODELS_BY_PROVIDER = {
    gemini: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-2.5-pro', 'gemini-2.5-flash-lite'],
    openai: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o3-mini'],
    anthropic: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5']
  };

  /**
   * For each configured provider, fire a background catalog request so the
   * picker can stay in sync with models currently available at the endpoint.
   * fire a background listPickerModels request if the cache is missing or stale.
   * Responses come back as 'pickerModelsListed' and trigger renderTopControls().
   */
  function fetchPickerModels(provKey) {
    const cached = pickerModelsCache[provKey];
    if (cached && (Date.now() - cached.ts) < PICKER_CACHE_TTL_MS) return;
    const reqId = ++pickerModelsFetchId;
    pickerModelsCache[provKey] = { ts: 0, models: null, reqId }; // mark in-flight
    vscode.postMessage({ type: 'listPickerModels', requestId: reqId, provider: provKey });
  }

  function getGroupedModelEntries(chatModels) {
    const groups = new Map();

    for (const sec of PROVIDER_SECTIONS) {
      groups.set(sec.key, { label: sec.title, items: [] });
    }

    for (const m of chatModels) {
      const provKey = String(m.provider || 'custom').toLowerCase();
      if (!groups.has(provKey)) {
        groups.set(provKey, {
          label: m.provider || 'Other',
          items: []
        });
      }

      // Try live-fetched models first, fall back to hardcoded defaults.
      // Always show the full list for providers that have known defaults or live results —
      // the saved slug (m.model) only marks the currently-active item, it doesn't limit the list.
      const liveEntry = pickerModelsCache[provKey];
      const liveModels = liveEntry?.models; // null = in-flight, array = done

      // Trigger background fetch for cloud providers that have an API key stored
      if ((m.hasApiKey || ['ollama', 'lmstudio'].includes(provKey)) &&
        ['gemini', 'openai', 'anthropic', 'openrouter', 'ollama', 'lmstudio', 'huggingface', 'custom'].includes(provKey)) {
        fetchPickerModels(provKey);
      }

      const availableSlugs = Array.isArray(liveModels) && liveModels.length > 0
        ? liveModels.map((lm) => lm.id)
        : (DEFAULT_MODELS_BY_PROVIDER[provKey] || []);
      const slugList = [...availableSlugs];
      if (m.model && !slugList.includes(m.model)) {
        slugList.push(m.model);
      }

      if (slugList.length > 0) {
        for (const slug of slugList) {
          const liveLabel = Array.isArray(liveModels)
            ? (liveModels.find((lm) => lm.id === slug)?.label || slug)
            : slug;
          groups.get(provKey).items.push({
            id: m.id,
            modelSlug: slug,
            title: liveLabel,
            subtitle: liveEntry?.models === null ? `${m.title || provKey} · loading…` : (m.title || provKey),
            isActive: m.id === appState?.config?.profile?.roles?.chat &&
              (m.model === slug || (!m.model && slug === slugList[0])),
            needsKey: Boolean(m.requiresApiKey && !m.hasApiKey),
            autodetected: Array.isArray(liveModels) && liveModels.length > 0
          });
        }
      } else {
        // No known defaults for this provider — show the single configured model as-is
        const displayTitle =
          m.model && m.title && m.title.toLowerCase() !== m.model.toLowerCase()
            ? `${m.title} (${m.model})`
            : (m.model || m.title);
        groups.get(provKey).items.push({
          id: m.id,
          modelSlug: m.model || '',
          title: displayTitle,
          subtitle: m.requiresApiKey && !m.hasApiKey ? 'Key needed' : provKey,
          isActive: m.id === appState?.config?.profile?.roles?.chat,
          needsKey: Boolean(m.requiresApiKey && !m.hasApiKey),
          autodetected: Array.isArray(liveModels) && liveModels.length > 0
        });
      }
    }

    return Array.from(groups.values()).filter((g) => g.items.length > 0);
  }

  function renderModelPickerList() {
    if (!appState?.config?.profile) return;
    const chatModels = appState.config.profile.models.filter((m) => m.roles.includes('chat'));
    const modelListEl = document.getElementById('model-picker-list');
    const normalizeSearchText = (value) => String(value ?? '').toLowerCase();
    const query = normalizeSearchText(document.getElementById('model-picker-search')?.value).trim();
    const groupedModels = getGroupedModelEntries(chatModels)
      .map((group) => {
        if (!query || normalizeSearchText(group.label).includes(query)) return group;
        const filteredItems = group.items.filter(
          (item) =>
            normalizeSearchText(item.title).includes(query) ||
            normalizeSearchText(item.modelSlug).includes(query) ||
            normalizeSearchText(item.subtitle).includes(query)
        );
        return { ...group, items: filteredItems };
      })
      .filter((group) => group.items.length > 0);

    modelListEl.innerHTML = groupedModels.length
      ? groupedModels
          .map(
            (group) => `
      <div class="cp-popover-section">
        <div class="cp-popover-section-title">${escapeHtml(group.label)}</div>
        ${group.items
          .map(
            (item) => `
          <button
            class="cp-menu-item ${item.isActive ? 'active' : ''}"
            data-pick-model="${escapeHtml(item.id)}"
            data-pick-slug="${escapeHtml(item.modelSlug)}"
          >
            <span class="cp-model-item-name">${escapeHtml(item.title)}</span>
            <span class="cp-muted cp-model-item-meta">${escapeHtml(item.subtitle)}${item.autodetected ? ' (autodetected)' : ''}</span>
          </button>
        `
          )
          .join('')}
      </div>
    `
          )
          .join('')
      : '<div class="cp-menu-item cp-muted" style="cursor:default">No matching models</div>';

    modelListEl.querySelectorAll('button[data-pick-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({
          type: 'setRoleModel',
          role: 'chat',
          modelId: btn.dataset.pickModel,
          modelSlug: btn.dataset.pickSlug || undefined
        });
        closeAllPopovers();
      });
    });
  }

  function renderTopControls() {
    if (!appState) return;
    const { mode, config, sessions } = appState;
    const profile = config.profile;

    const modeControls = {
      chat: {
        icon: '<svg class="cp-mode-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5h11v8h-6l-3 3v-3h-2z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M5 6h6M5 8h4" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        label: 'Chat'
      },
      plan: {
        icon: '<svg class="cp-mode-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h7l2 2v11h-9z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M10.5 1.5v3h3M5.5 7h5M5.5 9.5h5M5.5 12h3" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        label: 'Plan'
      },
      agent: {
        icon: '<svg class="cp-mode-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.25 3.25L12.5 6l-3.25 1.25L8 10.5l-1.25-3.25L3.5 6l3.25-1.25zM12.5 10l.65 1.85L15 12.5l-1.85.65L12.5 15l-.65-1.85L10 12.5l1.85-.65z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
        label: 'Agent'
      }
    };
    const selectedMode = modeControls[mode] || modeControls.chat;
    document.getElementById('label-mode').innerHTML =
      `<span aria-hidden="true">${selectedMode.icon}</span> ${selectedMode.label}`;

    // Active chat model
    const activeChatModel =
      profile.models.find((m) => m.id === profile.roles.chat) ||
      profile.models.find((m) => m.roles.includes('chat')) ||
      profile.models[0];
    const activeSlug = activeChatModel?.model || '';
    const liveModels = pickerModelsCache[activeChatModel?.provider]?.models;
    const liveModel = Array.isArray(liveModels)
      ? liveModels.find((model) => model.id === activeSlug) || (!activeSlug ? liveModels[0] : null)
      : null;
    // Autodetect stores the provider's model ID separately from the user's
    // display title. Prefer the detected model label/ID so the top bar names
    // the model that is actually in use.
    const modelLabelEl = document.getElementById('label-model');
    const modelPickerEl = document.getElementById('btn-model-picker');
    const modelLabel = liveModel?.label || liveModel?.id || activeSlug || activeChatModel?.title || 'Select Model';
    modelLabelEl.textContent = modelLabel;
    modelPickerEl.title = modelLabel === 'Select Model'
      ? 'Select Model (Ctrl+\')'
      : `Selected model: ${modelLabel} (Ctrl+')`;
    modelPickerEl.setAttribute('aria-label', modelPickerEl.title);
    requestAnimationFrame(() => {
      if (modelLabel !== 'Select Model' && modelLabelEl.scrollWidth > modelLabelEl.clientWidth) {
        modelPickerEl.title = modelLabel;
      }
    });

    // Model picker list (grouped by provider sections)
    renderModelPickerList();

    // Skill picker
    const skills = (profile.skills || []).filter((skill) => skill.enabled);
    const skillListEl = document.getElementById('skill-picker-list');
    skillListEl.innerHTML = skills.length
      ? skills
          .map(
            (skill) => `
          <button class="cp-menu-item ${attachedSkills.some((selected) => selected.id === skill.id) ? 'active' : ''}" data-pick-skill="${escapeHtml(skill.id)}">
            <span>
              ${escapeHtml(skill.name)}
              ${skill.description ? `<span class="cp-muted" style="display:block">${escapeHtml(skill.description)}</span>` : ''}
            </span>
          </button>
        `
          )
          .join('')
      : '<div class="cp-muted" style="padding:8px">No enabled skills. Open Manage Skills to create one.</div>';
    skillListEl.querySelectorAll('button[data-pick-skill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const skill = skills.find((candidate) => candidate.id === btn.dataset.pickSkill);
        if (!skill) return;
        if (!attachedSkills.some((selected) => selected.id === skill.id)) {
          attachedSkills.push(skill);
          renderContextChips();
        }
        closeAllPopovers();
      });
    });

    // History list
    historyTitle.textContent = 'Session History';
    historyList.innerHTML =
      sessions.length === 0
        ? '<p class="cp-muted" style="padding:8px">No saved sessions yet.</p>'
        : sessions
            .map(
              (s) => `
            <div class="cp-card-row" style="padding:4px 6px;">
              <button class="cp-menu-item" data-switch-session="${escapeHtml(s.id)}">
                <span>${escapeHtml(s.title)}</span>
                <span class="cp-muted">${s.messageCount} msgs</span>
              </button>
              <button class="cp-icon-btn" data-del-session="${escapeHtml(s.id)}" title="Delete session" aria-label="Delete session">
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M2.5 4.5h11"/>
                  <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5"/>
                  <path d="M4 4.5l.7 8.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.5"/>
                  <path d="M6.75 7.25v4M9.25 7.25v4"/>
                </svg>
              </button>
            </div>
          `
            )
            .join('');

    historyList.querySelectorAll('button[data-switch-session]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'switchSession', sessionId: btn.dataset.switchSession });
        historyDrawer.classList.add('hidden');
        switchMainView('chat');
      });
    });
    historyList.querySelectorAll('button[data-del-session]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'deleteSession', sessionId: btn.dataset.delSession });
      });
    });
  }

  // Settings Tabs Renderer
  function renderSettingsTab() {
    if (!appState) return;
    const profile = appState.config.profile;
    const indexStatus = appState.indexStatus;

    document.querySelectorAll('.cp-nav-item[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === activeSettingsTab);
    });

    if (activeSettingsTab === 'models') {
      const renderRoleSelect = (role, label, shortcut, desc) => {
        const candidates = profile.models.filter((m) => m.roles.includes(role));
        const current = profile.roles[role] || '';
        const supportsTest = true;
        return `
          <div class="cp-card">
            <div class="cp-card-row">
              <div>
                <strong>${label}</strong> ${shortcut ? `<kbd>${shortcut}</kbd>` : ''}
                <div class="cp-muted">${desc}</div>
              </div>
              <button class="cp-icon-btn" data-add-role="${role}" title="Add ${label} Model">+</button>
            </div>
            <div class="cp-model-select-row">
              <select class="cp-select" data-role-select="${role}">
                <option value="">-- Setup ${label} model --</option>
                ${candidates
                  .map(
                    (m) => `<option value="${escapeHtml(m.id)}" ${m.id === current ? 'selected' : ''}>${escapeHtml(m.title)} (${escapeHtml(m.provider)})</option>`
                  )
                  .join('')}
              </select>
              ${
                supportsTest
                  ? `<button class="cp-ghost-btn" data-test-model-role="${role}">Test Model</button>`
                  : ''
              }
            </div>
            ${supportsTest ? `<div class="cp-model-test-result cp-muted" data-model-test-result="${role}" aria-live="polite"></div>` : ''}
          </div>
        `;
      };

      settingsContentEl.innerHTML = `
        <div class="cp-card-row" style="margin-bottom:10px;">
          <h2 class="cp-section-title" style="margin:0;">Models</h2>
          <button id="btn-new-model" class="cp-primary-btn">+ Add Model</button>
        </div>
        <div class="cp-card cp-muted">
          Chat, Plan, and Agent use the Chat model. Inline edits use the Edit model, falling back to Chat if Edit is unassigned. Assign a general-purpose instruct model to Chat and a code-focused model to Edit for separate routing.
        </div>
        ${renderRoleSelect('chat', 'Chat', 'Ctrl + L', 'Used in Chat, Plan, and Agent mode')}
        ${renderRoleSelect('autocomplete', 'Autocomplete', '', 'Used in inline code completions as you type')}
        ${renderRoleSelect('edit', 'Edit', 'Ctrl + I', 'Used to transform a selected section of code')}
        <details class="cp-card" open>
          <summary style="cursor:pointer; font-weight:600;">Additional model roles (Apply, Embed, Rerank)</summary>
          <div style="margin-top:10px;">
            ${renderRoleSelect('apply', 'Apply', '', 'Used to apply generated codeblocks to files')}
            ${renderRoleSelect('embed', 'Embed', '', 'Used to generate and query embeddings for @codebase and @docs')}
            ${renderRoleSelect('rerank', 'Rerank', '', 'Used to rerank retrieved context chunks')}
          </div>
        </details>
      `;

      document.getElementById('btn-new-model').addEventListener('click', () => openModelModal(null));
      settingsContentEl.querySelectorAll('select[data-role-select]').forEach((sel) => {
        sel.addEventListener('change', () => {
          vscode.postMessage({ type: 'setRoleModel', role: sel.dataset.roleSelect, modelId: sel.value });
        });
      });
      settingsContentEl.querySelectorAll('button[data-test-model-role]').forEach((btn) => {
        btn.addEventListener('click', () => {
          btn.disabled = true;
          btn.textContent = 'Testing...';
          const result = settingsContentEl.querySelector(
            `[data-model-test-result="${btn.dataset.testModelRole}"]`
          );
          if (result) {
            result.className = 'cp-model-test-result cp-muted';
            result.textContent = 'Sending a test request without chat history...';
          }
          const role = btn.dataset.testModelRole;
          const select = settingsContentEl.querySelector(`select[data-role-select="${role}"]`);
          vscode.postMessage({ type: 'testModel', role, modelId: select ? select.value : '' });
        });
      });
      settingsContentEl.querySelectorAll('button[data-add-role]').forEach((btn) => {
        btn.addEventListener('click', () => openModelModal(null, btn.dataset.addRole));
      });
      settingsContentEl.querySelectorAll('button[data-edit-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const m = profile.models.find((x) => x.id === btn.dataset.editModel);
          if (m) openModelModal(m);
        });
      });
      settingsContentEl.querySelectorAll('button[data-del-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'deleteModel', modelId: btn.dataset.delModel });
        });
      });
    } else if (activeSettingsTab === 'configured-models') {
      settingsContentEl.innerHTML = `
        <div class="cp-card-row" style="margin-bottom:10px;">
          <h2 class="cp-section-title" style="margin:0;">Configured Models</h2>
          <button id="btn-new-configured-model" class="cp-primary-btn">+ Add Model</button>
        </div>
        <p class="cp-muted">Manage provider connections and API keys. Assign these models to roles from the Models section.</p>
        ${profile.models
          .map(
            (m) => `
          <div class="cp-card cp-card-row">
            <div style="flex:1; min-width:0;">
              <strong>${escapeHtml(m.title)}</strong>
              <div class="cp-muted">${escapeHtml(m.provider)} &middot; ${escapeHtml(m.model)}</div>
              <div class="cp-muted">${
                m.requiresApiKey
                  ? m.hasApiKey
                    ? `Key: ${escapeHtml(m.maskedApiKey)} <span class="cp-badge-secure">Encrypted</span>`
                    : '<span style="color:var(--danger)">API Key not set</span>'
                  : 'Local / No API key required'
              }</div>
            </div>
            <div style="display:flex; gap:6px; flex-shrink:0;">
              <button class="cp-ghost-btn" data-edit-configured-model="${escapeHtml(m.id)}">Edit</button>
              <button class="cp-ghost-btn" data-del-configured-model="${escapeHtml(m.id)}">Delete</button>
            </div>
          </div>
        `
          )
          .join('')}
      `;

      document.getElementById('btn-new-configured-model').addEventListener('click', () => openModelModal(null));
      settingsContentEl.querySelectorAll('button[data-edit-configured-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const model = profile.models.find((candidate) => candidate.id === btn.dataset.editConfiguredModel);
          if (model) openModelModal(model);
        });
      });
      settingsContentEl.querySelectorAll('button[data-del-configured-model]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'deleteModel', modelId: btn.dataset.delConfiguredModel });
        });
      });
    } else if (activeSettingsTab === 'mcp') {
      const servers = profile.mcpServers || [];
      const statuses = new Map((appState.mcpServers || []).map((server) => [server.id, server]));
      settingsContentEl.innerHTML = `
        <div class="cp-card-row" style="margin-bottom:10px;">
          <div>
            <h2 class="cp-section-title" style="margin:0;">MCP Servers</h2>
            <div class="cp-muted">Connect external Model Context Protocol tools. Every MCP tool call requires your approval.</div>
          </div>
          <div style="display:flex; gap:6px;">
            <button id="btn-refresh-mcp" class="cp-ghost-btn">Reconnect</button>
            <button id="btn-add-mcp" class="cp-primary-btn">+ Add Server</button>
          </div>
        </div>
        <div class="cp-card cp-muted">
          Only add servers you trust. stdio servers launch a local process using the command and arguments you configure.
          Credentials and environment values are stored in VS Code SecretStorage and are not sent to the chat model.
        </div>
        <form id="form-mcp" class="cp-card cp-form">
          <h3 id="mcp-form-title" style="margin:0;">Add MCP server</h3>
          <input id="field-mcp-id" type="hidden" />
          <input id="field-mcp-name" class="cp-input" type="text" maxlength="80" placeholder="Server name" required />
          <select id="field-mcp-transport" class="cp-select">
            <option value="stdio">Local process (stdio)</option>
            <option value="streamable-http">Remote (Streamable HTTP)</option>
          </select>
          <div id="mcp-stdio-fields" class="cp-form">
            <input id="field-mcp-command" class="cp-input" type="text" maxlength="500" placeholder="Command (e.g. node)" required />
            <input id="field-mcp-args" class="cp-input" type="text" placeholder='Arguments as a JSON array, e.g. ["-y", "package-name"]' />
            <input id="field-mcp-cwd" class="cp-input" type="text" placeholder="Working directory (optional)" />
            <textarea id="field-mcp-env" class="cp-input" rows="3" placeholder='Environment variables as JSON, e.g. {"API_TOKEN":"..."}'></textarea>
            <div class="cp-muted">Put secrets in environment variables, not in the command, arguments, or URL.</div>
          </div>
          <div id="mcp-http-fields" class="cp-form hidden">
            <input id="field-mcp-url" class="cp-input" type="url" placeholder="https://example.com/mcp" required />
            <input id="field-mcp-token" class="cp-input" type="password" autocomplete="new-password" placeholder="Optional bearer token (blank keeps existing)" />
            <div class="cp-muted">Use the token field for credentials; query-string credentials are rejected.</div>
          </div>
          <label class="cp-card-row">
            <span>Enable this server</span>
            <input id="field-mcp-enabled" type="checkbox" checked />
          </label>
          <div id="mcp-test-result" class="cp-model-test-result cp-muted" role="status" aria-live="polite"></div>
          <div class="cp-card-row">
            <button id="btn-cancel-mcp" type="button" class="cp-ghost-btn hidden">Cancel edit</button>
            <div style="display:flex; gap:6px; margin-left:auto;">
              <button id="btn-test-mcp" type="button" class="cp-ghost-btn">Test Connection</button>
              <button id="btn-connect-mcp" type="submit" class="cp-primary-btn">Connect &amp; Save</button>
            </div>
          </div>
        </form>
        ${servers.length === 0
          ? '<div class="cp-card cp-muted">No MCP servers configured. Add one above to expose its tools in Agent mode.</div>'
          : servers.map((server) => {
            const status = statuses.get(server.id) || {};
            const safeId = escapeHtml(server.id);
            return `
              <div class="cp-card">
                <div class="cp-card-row">
                  <div style="flex:1; min-width:0;">
                    <strong>${escapeHtml(server.name)}</strong>
                    <div class="cp-muted">${server.transport === 'stdio'
                      ? `stdio: ${escapeHtml(server.command)} ${(server.args || []).map(escapeHtml).join(' ')}`
                      : `Streamable HTTP: ${escapeHtml(server.url)}`}</div>
                    <div class="cp-muted">
                      Status: ${escapeHtml(status.status || (server.enabled ? 'connecting' : 'disabled'))}
                      ${status.toolCount ? ` &middot; ${status.toolCount} tools` : ''}
                      ${server.hasSecret ? ' &middot; Secret stored' : ''}
                    </div>
                    ${status.error ? `<div style="color:var(--danger); white-space:pre-wrap;">${escapeHtml(status.error)}</div>` : ''}
                  </div>
                  <div style="display:flex; gap:6px; flex-shrink:0;">
                    <button class="cp-ghost-btn" data-edit-mcp="${safeId}">Edit</button>
                    <button class="cp-ghost-btn" data-delete-mcp="${safeId}">Remove</button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
      `;

      const mcpForm = document.getElementById('form-mcp');
      const transportSelect = document.getElementById('field-mcp-transport');
      const stdioFields = document.getElementById('mcp-stdio-fields');
      const httpFields = document.getElementById('mcp-http-fields');
      const mcpTestResult = document.getElementById('mcp-test-result');
      const mcpEnabled = document.getElementById('field-mcp-enabled');
      const connectMcpButton = document.getElementById('btn-connect-mcp');
      const getMcpFormData = () => {
        const transport = transportSelect.value;
        const argsText = document.getElementById('field-mcp-args').value.trim();
        let args = [];
        if (transport === 'stdio' && argsText) {
          try {
            args = JSON.parse(argsText);
          } catch (_) {
            throw new Error('MCP arguments must be a valid JSON array of strings.');
          }
          if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
            throw new Error('MCP arguments must be a JSON array containing only strings.');
          }
        }
        return {
          server: {
            id: document.getElementById('field-mcp-id').value || undefined,
            name: document.getElementById('field-mcp-name').value.trim(),
            transport,
            enabled: mcpEnabled.checked,
            ...(transport === 'stdio'
              ? {
                command: document.getElementById('field-mcp-command').value.trim(),
                args,
                cwd: document.getElementById('field-mcp-cwd').value.trim()
              }
              : { url: document.getElementById('field-mcp-url').value.trim() })
          },
          credentials: transport === 'stdio'
            ? document.getElementById('field-mcp-env').value.trim()
            : document.getElementById('field-mcp-token').value.trim()
        };
      };
      const updateTransportFields = () => {
        const isStdio = transportSelect.value === 'stdio';
        stdioFields.classList.toggle('hidden', !isStdio);
        httpFields.classList.toggle('hidden', isStdio);
        document.getElementById('field-mcp-command').required = isStdio;
        document.getElementById('field-mcp-url').required = !isStdio;
      };
      const resetMcpForm = () => {
        mcpForm.reset();
        mcpTestRequestId = null;
        mcpTestResult.textContent = '';
        mcpTestResult.className = 'cp-model-test-result cp-muted';
        document.getElementById('field-mcp-id').value = '';
        document.getElementById('mcp-form-title').textContent = 'Add MCP server';
        document.getElementById('btn-cancel-mcp').classList.add('hidden');
        document.getElementById('btn-test-mcp').disabled = false;
        document.getElementById('btn-test-mcp').textContent = 'Test Connection';
        connectMcpButton.disabled = false;
        connectMcpButton.textContent = 'Connect & Save';
        updateTransportFields();
      };
      transportSelect.addEventListener('change', updateTransportFields);
      mcpEnabled.addEventListener('change', () => {
        connectMcpButton.textContent = mcpEnabled.checked ? 'Connect & Save' : 'Save Disabled';
      });
      updateTransportFields();

      document.getElementById('btn-add-mcp').addEventListener('click', () => {
        resetMcpForm();
        document.getElementById('field-mcp-name').focus();
      });
      document.getElementById('btn-cancel-mcp').addEventListener('click', resetMcpForm);
      document.getElementById('btn-refresh-mcp').addEventListener('click', () => {
        vscode.postMessage({ type: 'refreshMcpServers' });
      });
      document.getElementById('btn-test-mcp').addEventListener('click', () => {
        if (!mcpForm.reportValidity()) return;
        let data;
        try {
          data = getMcpFormData();
        } catch (error) {
          mcpTestResult.className = 'cp-model-test-result cp-model-test-error';
          mcpTestResult.textContent = error.message;
          return;
        }
        mcpTestRequestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const testButton = document.getElementById('btn-test-mcp');
        testButton.disabled = true;
        testButton.textContent = 'Testing...';
        mcpTestResult.className = 'cp-model-test-result cp-muted';
        mcpTestResult.textContent = 'Testing the current configuration without saving it...';
        vscode.postMessage({
          type: 'testMcpConnection',
          requestId: mcpTestRequestId,
          ...data
        });
      });
      mcpForm.addEventListener('submit', (event) => {
        event.preventDefault();
        let data;
        try {
          data = getMcpFormData();
        } catch (error) {
          mcpTestResult.className = 'cp-model-test-result cp-model-test-error';
          mcpTestResult.textContent = error.message;
          return;
        }
        const connectButton = document.getElementById('btn-connect-mcp');
        connectButton.disabled = true;
        connectButton.textContent = 'Connecting...';
        vscode.postMessage({ type: 'saveMcpServer', ...data });
        resetMcpForm();
      });
      settingsContentEl.querySelectorAll('button[data-edit-mcp]').forEach((button) => {
        button.addEventListener('click', () => {
          const server = servers.find((candidate) => candidate.id === button.dataset.editMcp);
          if (!server) return;
          resetMcpForm();
          document.getElementById('field-mcp-id').value = server.id;
          document.getElementById('field-mcp-name').value = server.name;
          transportSelect.value = server.transport;
          document.getElementById('field-mcp-command').value = server.command || '';
          document.getElementById('field-mcp-args').value = JSON.stringify(server.args || []);
          document.getElementById('field-mcp-cwd').value = server.cwd || '';
          document.getElementById('field-mcp-url').value = server.url || '';
          document.getElementById('field-mcp-enabled').checked = server.enabled !== false;
          document.getElementById('mcp-form-title').textContent = `Edit ${server.name}`;
          document.getElementById('btn-cancel-mcp').classList.remove('hidden');
          updateTransportFields();
        });
      });
      settingsContentEl.querySelectorAll('button[data-delete-mcp]').forEach((button) => {
        button.addEventListener('click', () => {
          const server = servers.find((candidate) => candidate.id === button.dataset.deleteMcp);
          if (server && window.confirm(`Remove MCP server "${server.name}"?`)) {
            vscode.postMessage({ type: 'deleteMcpServer', serverId: server.id });
          }
        });
      });
    } else if (activeSettingsTab === 'tools') {
      const enabledCount = profile.tools.filter((t) => t.permission !== 'excluded').length;
      settingsContentEl.innerHTML = `
        <div class="cp-card-row" style="margin-bottom:12px;">
          <div>
            <h2 class="cp-section-title" style="margin:0;">Built-in Tools <span class="cp-badge">${enabledCount}/${profile.tools.length}</span></h2>
          </div>
          <label class="cp-switch" title="Enable or disable all built-in tools">
            <input id="toggle-tools-master" type="checkbox" ${profile.toolsEnabled ? 'checked' : ''} />
            <span class="cp-slider"></span>
          </label>
        </div>
        ${profile.tools
          .map(
            (t) => `
          <div class="cp-card cp-card-row">
            <div style="flex:1;">
              <strong>${escapeHtml(t.name)}</strong>
              <div class="cp-muted">${escapeHtml(t.description)}</div>
            </div>
            <select class="cp-select" style="width:125px;" data-tool-perm="${escapeHtml(t.name)}">
              <option value="automatic" ${t.permission === 'automatic' ? 'selected' : ''}>Automatic</option>
              <option value="ask_first" ${t.permission === 'ask_first' ? 'selected' : ''}>Ask First</option>
              <option value="excluded" ${t.permission === 'excluded' ? 'selected' : ''}>Excluded</option>
            </select>
          </div>
        `
          )
          .join('')}
      `;

      document.getElementById('toggle-tools-master').addEventListener('change', (e) => {
        vscode.postMessage({ type: 'setToolsMasterEnabled', enabled: e.target.checked });
      });
      settingsContentEl.querySelectorAll('select[data-tool-perm]').forEach((sel) => {
        sel.addEventListener('change', () => {
          vscode.postMessage({ type: 'setToolPermission', toolName: sel.dataset.toolPerm, permission: sel.value });
        });
      });
    } else if (activeSettingsTab === 'indexing') {
      const docs = profile.indexing.docs || [];
      settingsContentEl.innerHTML = `
        <h2 class="cp-section-title">Indexing</h2>
        <div class="cp-card">
          <div class="cp-card-row">
            <div>
              <strong>Enable indexing</strong>
              <div class="cp-muted">Allows local indexing of your codebase for @codebase search and context understanding.</div>
            </div>
            <label class="cp-switch">
              <input id="toggle-indexing" type="checkbox" ${profile.indexing.enabled ? 'checked' : ''} />
              <span class="cp-slider"></span>
            </label>
          </div>
          <div class="cp-muted" style="margin-top:8px;">
            Note: Indexing runs locally using BM25 + optional embeddings without sending API keys anywhere.
          </div>
        </div>

        <h3 style="font-size:13px; margin:14px 0 8px;">@codebase index</h3>
        <div class="cp-card">
          <div class="cp-card-row">
            <span id="idx-status-msg">${escapeHtml(indexStatus.message)} (${indexStatus.fileCount} files, ${indexStatus.chunkCount} chunks)</span>
            <span>${indexStatus.state === 'complete' ? '&#10003;' : ''}</span>
          </div>
          <div class="cp-progress-track">
            <div id="idx-progress-bar" class="cp-progress-fill" style="width:${indexStatus.progress || 0}%"></div>
          </div>
          <button id="btn-reindex" class="cp-link-btn">Click to re-index</button>
        </div>

        <div class="cp-card-row" style="margin:14px 0 8px;">
          <h3 style="font-size:13px; margin:0;">Documentation</h3>
          <button id="btn-add-doc" class="cp-icon-btn" title="Add documentation source">+</button>
        </div>
        ${
          docs.length === 0
            ? `<div class="cp-card cp-muted">No documentation sources configured. Click the + button to add your first docs.</div>`
            : docs
                .map(
                  (d) => `
                <div class="cp-card cp-card-row">
                  <div>
                    <strong>${escapeHtml(d.title)}</strong>
                    <div class="cp-muted">${escapeHtml(d.url)} (${d.chunkCount || 0} chunks)</div>
                  </div>
                  <button class="cp-ghost-btn" data-del-doc="${escapeHtml(d.id)}">Remove</button>
                </div>
              `
                )
                .join('')
        }
      `;

      document.getElementById('toggle-indexing').addEventListener('change', (e) => {
        vscode.postMessage({ type: 'toggleIndexing', enabled: e.target.checked });
      });
      document.getElementById('btn-reindex').addEventListener('click', () => {
        vscode.postMessage({ type: 'reindexCodebase' });
      });
      document.getElementById('btn-add-doc').addEventListener('click', () => {
        formDoc.reset();
        modalDoc.classList.remove('hidden');
      });
      settingsContentEl.querySelectorAll('button[data-del-doc]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'removeDocSource', docId: btn.dataset.delDoc });
        });
      });
    } else if (activeSettingsTab === 'rules') {
      settingsContentEl.innerHTML = `
        <h2 class="cp-section-title">Rules</h2>
        <div class="cp-card">
          <form id="form-rule" class="cp-form">
            <input id="field-rule-name" class="cp-input" type="text" placeholder="Rule title (e.g., TypeScript Strictness)" required />
            <textarea id="field-rule-content" class="cp-input" rows="3" placeholder="Instruction injected into system prompt..." required></textarea>
            <button type="submit" class="cp-primary-btn" style="align-self:flex-end;">+ Add Rule</button>
          </form>
        </div>
        ${profile.rules
          .map(
            (r) => `
          <div class="cp-card">
            <div class="cp-card-row">
              <strong>${escapeHtml(r.name)}</strong>
              <div style="display:flex; gap:8px; align-items:center;">
                <label class="cp-switch">
                  <input type="checkbox" data-toggle-rule="${escapeHtml(r.id)}" ${r.enabled ? 'checked' : ''} />
                  <span class="cp-slider"></span>
                </label>
                <button class="cp-icon-btn" data-del-rule="${escapeHtml(r.id)}">&times;</button>
              </div>
            </div>
            <div class="cp-muted" style="margin-top:6px;">${escapeHtml(r.content)}</div>
          </div>
        `
          )
          .join('')}
      `;

      document.getElementById('form-rule').addEventListener('submit', (e) => {
        e.preventDefault();
        vscode.postMessage({
          type: 'saveRule',
          rule: {
            name: document.getElementById('field-rule-name').value,
            content: document.getElementById('field-rule-content').value,
            enabled: true
          }
        });
      });
      settingsContentEl.querySelectorAll('input[data-toggle-rule]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const rule = profile.rules.find((r) => r.id === cb.dataset.toggleRule);
          if (rule) {
            vscode.postMessage({ type: 'saveRule', rule: { ...rule, enabled: cb.checked } });
          }
        });
      });
      settingsContentEl.querySelectorAll('button[data-del-rule]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'deleteRule', ruleId: btn.dataset.delRule });
        });
      });
    } else if (activeSettingsTab === 'skills') {
      const skills = Array.isArray(profile.skills) ? profile.skills : [];
      settingsContentEl.innerHTML = `
        <h2 class="cp-section-title">Skills</h2>
        <p class="cp-muted">Skills are reusable task instructions. Select one in chat or let an enabled skill activate automatically when its trigger phrases match your request.</p>
        <div class="cp-card">
          <form id="form-skill" class="cp-form">
            <input id="field-skill-id" type="hidden" />
            <input id="field-skill-name" class="cp-input" type="text" placeholder="Skill name (e.g., Code Review)" required />
            <input id="field-skill-description" class="cp-input" type="text" placeholder="Short description" />
            <input id="field-skill-trigger" class="cp-input" type="text" placeholder="Trigger phrases (comma-separated: review, inspect code)" />
            <textarea id="field-skill-instructions" class="cp-input" rows="5" placeholder="Instructions for the model when this skill is active..." required></textarea>
            <button type="submit" class="cp-primary-btn" style="align-self:flex-end;">+ Add Skill</button>
          </form>
        </div>
        ${skills
          .map(
            (skill) => `
          <div class="cp-card">
            <div class="cp-card-row">
              <div>
                <strong>&#9889; ${escapeHtml(skill.name)}</strong>
                ${skill.description ? `<div class="cp-muted">${escapeHtml(skill.description)}</div>` : ''}
              </div>
              <div style="display:flex; gap:8px; align-items:center;">
                <label class="cp-switch" title="Enable Skill">
                  <input type="checkbox" data-toggle-skill="${escapeHtml(skill.id)}" ${skill.enabled ? 'checked' : ''} />
                  <span class="cp-slider"></span>
                </label>
                <button class="cp-ghost-btn" data-edit-skill="${escapeHtml(skill.id)}">Edit</button>
                <button class="cp-icon-btn" data-del-skill="${escapeHtml(skill.id)}" title="Delete Skill">&times;</button>
              </div>
            </div>
            ${skill.trigger ? `<div class="cp-muted" style="margin-top:6px;">Triggers: ${escapeHtml(skill.trigger)}</div>` : ''}
            <div class="cp-muted" style="margin-top:6px; white-space:pre-wrap;">${escapeHtml(skill.instructions)}</div>
          </div>
        `
          )
          .join('')}
      `;

      document.getElementById('form-skill').addEventListener('submit', (e) => {
        e.preventDefault();
        const skillId = document.getElementById('field-skill-id').value;
        const existingSkill = skillId
          ? skills.find((candidate) => candidate.id === skillId)
          : null;
        vscode.postMessage({
          type: 'saveSkill',
          skill: {
            id: skillId || undefined,
            name: document.getElementById('field-skill-name').value,
            description: document.getElementById('field-skill-description').value,
            trigger: document.getElementById('field-skill-trigger').value,
            instructions: document.getElementById('field-skill-instructions').value,
            enabled: existingSkill ? existingSkill.enabled !== false : true
          }
        });
      });
      settingsContentEl.querySelectorAll('input[data-toggle-skill]').forEach((checkbox) => {
        checkbox.addEventListener('change', () => {
          const skill = skills.find((candidate) => candidate.id === checkbox.dataset.toggleSkill);
          if (skill) {
            vscode.postMessage({
              type: 'saveSkill',
              skill: { ...skill, enabled: checkbox.checked }
            });
          }
        });
      });
      settingsContentEl.querySelectorAll('button[data-del-skill]').forEach((button) => {
        button.addEventListener('click', () => {
          vscode.postMessage({ type: 'deleteSkill', skillId: button.dataset.delSkill });
        });
      });
      settingsContentEl.querySelectorAll('button[data-edit-skill]').forEach((button) => {
        button.addEventListener('click', () => {
          const skill = skills.find((candidate) => candidate.id === button.dataset.editSkill);
          if (!skill) return;
          document.getElementById('field-skill-id').value = skill.id;
          document.getElementById('field-skill-name').value = skill.name;
          document.getElementById('field-skill-description').value = skill.description || '';
          document.getElementById('field-skill-trigger').value = skill.trigger || '';
          document.getElementById('field-skill-instructions').value = skill.instructions || '';
          document.getElementById('field-skill-name').focus();
        });
      });
    } else if (activeSettingsTab === 'settings') {
      const s = profile.settings;
      const profiles = appState.config.profiles || [];
      settingsContentEl.innerHTML = `
        <h2 class="cp-section-title">General Settings</h2>
        <h3 style="font-size:13px; margin:14px 0 8px;">Configuration Profiles</h3>
        ${profiles
          .map((configProfile) => `
            <div class="cp-card cp-card-row">
              <div>
                <strong>${escapeHtml(configProfile.name)}</strong>
                ${configProfile.isActive ? '<span class="cp-badge" style="margin-left:6px;">Active</span>' : ''}
                <div class="cp-muted">${configProfile.modelCount} configured models</div>
              </div>
              <div style="display:flex; gap:6px;">
                ${configProfile.isActive ? '' : `<button class="cp-ghost-btn" data-use-config-profile="${escapeHtml(configProfile.id)}">Use</button>`}
                ${profiles.length > 1 ? `<button class="cp-ghost-btn" data-delete-config-profile="${escapeHtml(configProfile.id)}">Delete</button>` : ''}
              </div>
            </div>
          `)
          .join('')}
        <div class="cp-card cp-card-row">
          <div>
            <strong>Inline Autocomplete</strong>
            <div class="cp-muted">Show ghost-text suggestions while typing when an Autocomplete model is set.</div>
          </div>
          <label class="cp-switch">
            <input id="set-ac-enabled" type="checkbox" ${s.autocompleteEnabled ? 'checked' : ''} />
            <span class="cp-slider"></span>
          </label>
        </div>
        <div class="cp-card cp-card-row">
          <div>
            <strong>Stream Responses</strong>
            <div class="cp-muted">Display tokens live as they arrive from the model.</div>
          </div>
          <label class="cp-switch">
            <input id="set-stream" type="checkbox" ${s.streamResponses ? 'checked' : ''} />
            <span class="cp-slider"></span>
          </label>
        </div>
        <div class="cp-card">
          <strong>Security Guarantee</strong>
          <p class="cp-muted">All API keys are stored exclusively in VS Code's encrypted <code>SecretStorage</code> and are never written to plain-text JSON files.</p>
        </div>
      `;

      const saveSettings = () => {
        vscode.postMessage({
          type: 'updateGeneralSettings',
          settings: {
            autocompleteEnabled: document.getElementById('set-ac-enabled').checked,
            streamResponses: document.getElementById('set-stream').checked
          }
        });
      };
      document.getElementById('set-ac-enabled').addEventListener('change', saveSettings);
      document.getElementById('set-stream').addEventListener('change', saveSettings);
      settingsContentEl.querySelectorAll('button[data-use-config-profile]').forEach((button) => {
        button.addEventListener('click', () => {
          vscode.postMessage({
            type: 'setActiveProfile',
            profileId: button.dataset.useConfigProfile
          });
        });
      });
      settingsContentEl.querySelectorAll('button[data-delete-config-profile]').forEach((button) => {
        button.addEventListener('click', () => {
          vscode.postMessage({
            type: 'deleteProfile',
            profileId: button.dataset.deleteConfigProfile
          });
        });
      });
    } else if (activeSettingsTab === 'help') {
      settingsContentEl.innerHTML = `
        <h2 class="cp-section-title">Help & Shortcuts</h2>
        <div class="cp-card">
          <p><kbd>Ctrl+L</kbd> &mdash; Focus CodePilot Coder & attach selected code</p>
          <p><kbd>Ctrl+I</kbd> &mdash; Inline Edit selected code</p>
          <p><kbd>Ctrl+.</kbd> &mdash; Cycle Mode (Chat / Plan / Agent)</p>
          <p><kbd>Ctrl+'</kbd> &mdash; Toggle Chat Model</p>
          <p><kbd>Ctrl+Enter</kbd> &mdash; Send message with Active File context</p>
          <p><kbd>@</kbd> &mdash; Attach Files, Code, Git Diff, Problems, @codebase, or @docs</p>
        </div>
      `;
    }
  }

  // Model Modal
  let modelCatalogRequestId = 0;
  let modelCandidateTestRequestId = 0;
  let modelModalProvider = 'openai';
  let modelModalExisting = null;
  let modelModalDefaultRole = 'chat';
  const modelCatalogSelect = document.getElementById('model-catalog-select');
  const modelCatalogStatus = document.getElementById('model-catalog-status');
  const loadModelsButton = document.getElementById('btn-load-models');
  const testModelIdButton = document.getElementById('btn-test-model-id');
  const modelIdTestStatus = document.getElementById('model-id-test-status');

  function invalidateModelCatalog() {
    modelCatalogRequestId++;
    modelCatalogSelect.innerHTML = '';
    modelCatalogSelect.classList.add('hidden');
    document.getElementById('field-model-slug').classList.remove('hidden');
    loadModelsButton.disabled = false;
    loadModelsButton.textContent = 'Load Models';
    invalidateModelIdTest();
  }

  function invalidateModelIdTest() {
    modelCandidateTestRequestId++;
    testModelIdButton.disabled = false;
    testModelIdButton.textContent = 'Test Model ID';
    modelIdTestStatus.className = 'cp-model-test-result cp-muted';
    modelIdTestStatus.textContent = '';
  }

  function updateModelCatalogHint(provider) {
    if (provider === 'lmstudio') {
      modelCatalogStatus.textContent =
        'Start the LM Studio local server and load a model first. The default API URL is http://localhost:1234/v1; model IDs come from the running server.';
    } else if (provider === 'huggingface') {
      modelCatalogStatus.textContent =
        'Use a Hugging Face token with Inference Providers permission. Model IDs may include a provider suffix, for example organization/model:provider.';
    } else {
      modelCatalogStatus.textContent =
        'Optional — leave blank and click Save Model to auto-load all available models for this provider, or load/enter a specific model ID.';
    }
  }

  function formatModelCatalogError(error, provider) {
    const message = String(error || 'Unknown error').trim();
    const status = message.match(/model list request failed \((\d{3})\)/i)?.[1];
    if (status === '404') {
      return "The provider's model catalog endpoint returned 404. This doesn't mean the model ID is invalid. Check the API Base URL, enter the ID manually, then use Test Model ID.";
    }
    if (/fetch failed|econnrefused|network|failed to fetch/i.test(message)) {
      if (provider === 'lmstudio' || provider === 'ollama') {
        return `Could not reach the local ${provider === 'lmstudio' ? 'LM Studio' : 'Ollama'} server. Make sure it is running and check the API Base URL. You can still enter a model ID manually.`;
      }
      return 'Could not reach the provider API. Check your internet connection and API Base URL. You can still enter a model ID manually.';
    }
    const punctuated = /[.!?]$/.test(message) ? message : `${message}.`;
    return `${punctuated} You can still enter a model ID manually.`;
  }

  function updateModelIdPlaceholder(provider) {
    const slugInput = document.getElementById('field-model-slug');
    if (provider === 'voyage') {
      slugInput.placeholder = 'e.g., rerank-2.5 or rerank-2';
    } else if (provider === 'cohere') {
      slugInput.placeholder = 'e.g., rerank-v3.5';
    } else if (provider === 'jina') {
      slugInput.placeholder = 'e.g., jina-reranker-v3';
    } else if (provider === 'anthropic') {
      slugInput.placeholder = 'Auto-select a Claude model or enter its model ID';
    } else if (provider === 'lmstudio') {
      slugInput.placeholder = 'Enter a model ID shown in LM Studio';
    } else if (provider === 'huggingface') {
      slugInput.placeholder = 'e.g., organization/model:provider';
    } else {
      slugInput.placeholder = 'Enter a model ID';
    }
  }

  function updateModelOptionFields(provider) {
    const temperatureInput = document.getElementById('field-model-temperature');
    temperatureInput.max = provider === 'anthropic' ? '1' : '2';
    document.getElementById('field-penalty-options').classList.toggle('hidden', provider === 'anthropic');
    document.getElementById('field-ollama-options').classList.toggle('hidden', provider !== 'ollama');
  }

  function openModelModal(existing, defaultRole = 'chat') {
    document.getElementById('modal-model-title').textContent = existing ? 'Edit Model' : 'Add Model';
    document.getElementById('field-model-id').value = existing?.id || '';
    const provider = existing?.provider || 'openai';
    modelModalProvider = provider;
    modelModalExisting = existing;
    modelModalDefaultRole = defaultRole;
    modelAutodetectEnabled = Boolean(existing?.autodetect);
    invalidateModelCatalog();
    updateModelCatalogHint(provider);
    updateModelIdPlaceholder(provider);
    document.getElementById('field-model-title').value = existing?.title || '';
    document.getElementById('field-model-provider').value = provider;
    document.getElementById('field-model-slug').value = existing?.model || '';
    document.getElementById('field-model-base').value =
      existing?.apiBase || PROVIDER_DEFAULTS[provider]?.base || PROVIDER_DEFAULTS.openai.base;
    document.getElementById('field-model-apikey').value = '';
    document.getElementById('field-model-apikey').placeholder = existing?.hasApiKey
      ? 'Leave blank to keep existing key'
      : provider === 'huggingface'
        ? 'Hugging Face token (Inference Providers permission)'
        : 'Optional for this provider';
    invalidateModelIdTest();
    const generation = existing?.completionOptions || {};
    document.getElementById('field-model-temperature').value = generation.temperature ?? '';
    document.getElementById('field-model-max-tokens').value = generation.maxTokens ?? '';
    document.getElementById('field-model-top-p').value = generation.topP ?? '';
    document.getElementById('field-model-frequency-penalty').value = generation.frequencyPenalty ?? '';
    document.getElementById('field-model-presence-penalty').value = generation.presencePenalty ?? '';
    document.getElementById('field-model-context-length').value = generation.contextLength ?? '';
    document.getElementById('field-model-top-k').value = generation.topK ?? '';
    document.getElementById('field-model-repeat-penalty').value = generation.repeatPenalty ?? '';
    updateModelOptionFields(provider);
    document.getElementById('secret-status-hint').textContent = existing?.hasApiKey
      ? `Current key stored securely (${existing.maskedApiKey}). Leave blank to keep it.`
      : provider === 'lmstudio' || provider === 'ollama'
        ? 'This local provider does not require an API key.'
        : provider === 'huggingface'
          ? 'Use a Hugging Face token with Inference Providers permission. It is stored privately in VS Code SecretStorage.'
          : 'Stored privately in OS keychain (SecretStorage) — never saved in plain text.';

    const roles = existing?.roles || [defaultRole];
    formModel.querySelectorAll('input[name="role"]').forEach((cb) => {
      cb.checked = roles.includes(cb.value);
    });
    modalModel.classList.remove('hidden');
  }

  document.getElementById('field-model-provider').addEventListener('change', (e) => {
    const provider = e.target.value;
    if (provider !== modelModalProvider) {
      document.getElementById('field-model-slug').value = '';
      document.getElementById('field-model-apikey').value = '';
      document.getElementById('field-model-apikey').placeholder =
        provider === 'huggingface'
          ? 'Hugging Face token (Inference Providers permission)'
          : 'Optional for this provider';
      invalidateModelCatalog();
      if (modelModalExisting && provider !== modelModalExisting.provider) {
        document.getElementById('secret-status-hint').textContent =
          PROVIDER_DEFAULTS[provider]?.needsKey === false
            ? 'This local provider does not require an API key.'
            : provider === 'huggingface'
              ? 'Use a Hugging Face token with Inference Providers permission. The token is stored securely.'
              : 'Provider changed. Enter an API key for the new provider; the previous provider key will not be reused.';
      } else {
        document.getElementById('secret-status-hint').textContent = modelModalExisting?.hasApiKey
          ? `Current key stored securely (${modelModalExisting.maskedApiKey}). Leave blank to keep it.`
          : 'Stored privately in OS keychain (SecretStorage) — never saved in plain text.';
      }
    }
    modelModalProvider = provider;
    invalidateModelIdTest();
    updateModelCatalogHint(provider);
    updateModelIdPlaceholder(provider);
    const def = PROVIDER_DEFAULTS[provider];
    if (def) {
      document.getElementById('field-model-base').value = def.base;
    }
    updateModelOptionFields(provider);
  });

  let modelAutodetectEnabled = false;
  modelCatalogSelect.addEventListener('change', () => {
    const slugInput = document.getElementById('field-model-slug');
    if (modelCatalogSelect.value === '__autodetect__') {
      modelAutodetectEnabled = true;
      slugInput.value = '';
      slugInput.classList.add('hidden');
      modelCatalogStatus.textContent = 'Autodetect enabled. The model picker will show all models currently available from this provider.';
    } else if (modelCatalogSelect.value === '__manual__') {
      modelAutodetectEnabled = false;
      slugInput.classList.remove('hidden');
      slugInput.focus();
      modelCatalogStatus.textContent = 'Enter a specific model ID manually.';
    } else if (modelCatalogSelect.value) {
      const selectedModel = modelCatalogSelect.value;
      slugInput.value = selectedModel;
      slugInput.classList.add('hidden');
      if (modelAutodetectEnabled) {
        modelCatalogSelect.value = '__autodetect__';
        modelCatalogStatus.textContent = `Autodetect enabled (default: ${selectedModel}). The model picker will still show all available models.`;
      }
    }
    invalidateModelIdTest();
  });
  document.getElementById('field-model-slug').addEventListener('input', () => {
    invalidateModelIdTest();
    if (modelCatalogSelect.value !== document.getElementById('field-model-slug').value) {
      modelCatalogSelect.value = '';
    }
  });

  [
    'field-model-apikey',
    'field-model-base'
  ].forEach((id) => {
    document.getElementById(id).addEventListener('input', invalidateModelIdTest);
  });
  formModel.querySelectorAll('input[name="role"]').forEach((checkbox) => {
    checkbox.addEventListener('change', invalidateModelIdTest);
  });

  loadModelsButton.addEventListener('click', () => {
    const provider = document.getElementById('field-model-provider').value;
    const apiKey = document.getElementById('field-model-apikey').value;
    const existingId = document.getElementById('field-model-id').value;
    const hasStoredKey = modelModalExisting?.id === existingId &&
      modelModalExisting.provider === provider &&
      modelModalExisting.hasApiKey;
    if (PROVIDER_DEFAULTS[provider]?.needsKey !== false && !apiKey.trim() && !hasStoredKey) {
      modelCatalogStatus.textContent = 'Enter an API key for this provider before loading its model catalog.';
      document.getElementById('field-model-apikey').focus();
      return;
    }

    const requestId = ++modelCatalogRequestId;
    loadModelsButton.disabled = true;
    loadModelsButton.textContent = 'Loading...';
    modelCatalogStatus.textContent = 'Loading available models...';
    vscode.postMessage({
      type: 'listModels',
      requestId,
      provider,
      apiBase: document.getElementById('field-model-base').value.trim(),
      apiKey,
      modelId: existingId,
      role: Array.from(formModel.querySelectorAll('input[name="role"]:checked'))[0]?.value || modelModalDefaultRole
    });
  });

  testModelIdButton.addEventListener('click', () => {
    const provider = document.getElementById('field-model-provider').value;
    const modelId = document.getElementById('field-model-slug').value.trim();
    const apiKey = document.getElementById('field-model-apikey').value.trim();
    const existingId = document.getElementById('field-model-id').value;
    const hasStoredKey = modelModalExisting?.id === existingId &&
      modelModalExisting.provider === provider &&
      modelModalExisting.hasApiKey;
    if (!modelId) {
      modelIdTestStatus.className = 'cp-model-test-result cp-model-test-error';
      modelIdTestStatus.textContent = 'Enter a Model ID before testing it.';
      document.getElementById('field-model-slug').focus();
      return;
    }
    if (PROVIDER_DEFAULTS[provider]?.needsKey !== false && !apiKey && !hasStoredKey) {
      modelIdTestStatus.className = 'cp-model-test-result cp-model-test-error';
      modelIdTestStatus.textContent = 'Enter an API key for this provider before testing the model ID.';
      document.getElementById('field-model-apikey').focus();
      return;
    }

    const selectedRoles = Array.from(
      formModel.querySelectorAll('input[name="role"]:checked'),
      (checkbox) => checkbox.value
    );
    const role = selectedRoles.includes(modelModalDefaultRole)
      ? modelModalDefaultRole
      : selectedRoles[0] || 'chat';
    const requestId = ++modelCandidateTestRequestId;
    testModelIdButton.disabled = true;
    testModelIdButton.textContent = 'Testing...';
    modelIdTestStatus.className = 'cp-model-test-result cp-muted';
    modelIdTestStatus.textContent = `Sending a test request to ${provider} for "${modelId}"...`;
    vscode.postMessage({
      type: 'testModelCandidate',
      requestId,
      provider,
      modelId,
      role,
      apiBase: document.getElementById('field-model-base').value.trim(),
      apiKey,
      existingModelId: existingId
    });
  });

  document.getElementById('btn-toggle-key-vis').addEventListener('click', (e) => {
    const input = document.getElementById('field-model-apikey');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    e.target.textContent = isPwd ? 'Hide' : 'Show';
    if (isPwd && !input.value && modelModalExisting?.id && modelModalExisting?.hasApiKey) {
      vscode.postMessage({ type: 'revealApiKey', modelId: modelModalExisting.id });
    }
  });

  const closeModelModal = () => {
    invalidateModelCatalog();
    modalModel.classList.add('hidden');
  };
  document.getElementById('btn-close-model-modal').addEventListener('click', closeModelModal);
  document.getElementById('btn-cancel-model').addEventListener('click', closeModelModal);

  formModel.addEventListener('submit', (e) => {
    e.preventDefault();
    const provider = document.getElementById('field-model-provider').value;
    const roles = Array.from(formModel.querySelectorAll('input[name="role"]:checked')).map((c) => c.value);
    const readOptionalNumber = (id) => {
      const value = document.getElementById(id).value.trim();
      return value === '' ? undefined : Number(value);
    };
    const providerSelectEl = document.getElementById('field-model-provider');
    const providerLabel = providerSelectEl?.options[providerSelectEl.selectedIndex]?.text || provider;
    const rawTitle = document.getElementById('field-model-title').value.trim();
    const model = {
      id: document.getElementById('field-model-id').value || undefined,
      title: rawTitle || providerLabel,
      provider,
      model: document.getElementById('field-model-slug').value.trim(),
      apiBase: document.getElementById('field-model-base').value.trim(),
      autodetect: modelAutodetectEnabled,
      requiresApiKey: PROVIDER_DEFAULTS[provider]?.needsKey !== false,
      roles: roles.length > 0 ? roles : ['chat'],
      completionOptions: {
        temperature: readOptionalNumber('field-model-temperature'),
        maxTokens: readOptionalNumber('field-model-max-tokens'),
        topP: readOptionalNumber('field-model-top-p'),
        frequencyPenalty: readOptionalNumber('field-model-frequency-penalty'),
        presencePenalty: readOptionalNumber('field-model-presence-penalty'),
        contextLength: readOptionalNumber('field-model-context-length'),
        topK: provider === 'ollama' ? readOptionalNumber('field-model-top-k') : undefined,
        repeatPenalty: provider === 'ollama' ? readOptionalNumber('field-model-repeat-penalty') : undefined
      }
    };
    const apiKey = document.getElementById('field-model-apikey').value;
    delete pickerModelsCache[provider.toLowerCase()];
    vscode.postMessage({ type: 'saveModel', model, apiKey });
    closeModelModal();
  });

  // Provider Connection Modal refs
  const modalProvider = document.getElementById('modal-provider');
  const formProvider = document.getElementById('form-provider');
  const providerSelect = document.getElementById('field-provider-provider');
  const providerBaseInput = document.getElementById('field-provider-base');
  const providerApiKeyInput = document.getElementById('field-provider-apikey');
  const providerLoadBtn = document.getElementById('btn-provider-load-models');
  const providerCatalogStatus = document.getElementById('provider-catalog-status');
  const providerCatalogPreview = document.getElementById('provider-catalog-preview');

  let providerCatalogRequestId = 0;
  let loadedProviderModels = [];

  function openProviderModal(existing = null) {
    document.getElementById('modal-provider-title').textContent =
      existing ? 'Edit Provider Connection' : 'Connect Provider';
    document.getElementById('field-provider-connection-id').value = existing?.id || '';
    const provider = existing?.provider || 'anthropic';
    document.getElementById('field-provider-title').value =
      existing?.title || PROVIDER_TITLES[provider] || provider;
    providerSelect.value = provider;
    providerBaseInput.value =
      existing?.apiBase || PROVIDER_DEFAULTS[provider]?.base || '';
    providerApiKeyInput.value = '';
    loadedProviderModels = existing?.models || [];
    renderProviderModelPreview(loadedProviderModels);
    providerCatalogStatus.textContent = existing?.hasApiKey
      ? `Connected (${existing.maskedApiKey}). Paste a new key to update, or reload models.`
      : PROVIDER_DEFAULTS[provider]?.needsKey === false
        ? 'Start the local server and load a model before loading its available model IDs.'
        : provider === 'huggingface'
          ? 'Enter a Hugging Face token with Inference Providers permission to load models.'
          : 'Paste your API key to automatically load all models available on your account.';
    providerApiKeyInput.placeholder = provider === 'huggingface'
      ? 'Hugging Face token (Inference Providers permission)'
      : 'Leave blank to keep existing key';
    modalProvider.classList.remove('hidden');
  }

  function renderProviderModelPreview(models) {
    if (!models || models.length === 0) {
      providerCatalogPreview.classList.add('hidden');
      providerCatalogPreview.innerHTML = '';
      return;
    }
    providerCatalogPreview.classList.remove('hidden');
    providerCatalogPreview.innerHTML = models
      .map((m) => `<span class="cp-badge" style="margin:2px;">${escapeHtml(m.label || m.id)}</span>`)
      .join('');
  }

  function triggerProviderModelFetch() {
    const provider = providerSelect.value;
    const apiKey = providerApiKeyInput.value.trim();
    const existingId = document.getElementById('field-provider-connection-id').value;
    if (PROVIDER_DEFAULTS[provider]?.needsKey !== false && !apiKey && !existingId) {
      return;
    }

    const requestId = ++providerCatalogRequestId;
    providerLoadBtn.disabled = true;
    providerLoadBtn.textContent = 'Loading...';
    providerCatalogStatus.textContent = PROVIDER_DEFAULTS[provider]?.needsKey === false
      ? 'Loading models from the local server...'
      : 'Fetching available models from your account...';

    vscode.postMessage({
      type: 'listProviderModels',
      requestId,
      provider,
      apiBase: providerBaseInput.value.trim(),
      apiKey,
      connectionId: existingId
    });
  }

  // Auto-fetch models as soon as user pastes or finishes entering API key
  let keyDebounce = null;
  providerApiKeyInput.addEventListener('input', () => {
    clearTimeout(keyDebounce);
    keyDebounce = setTimeout(triggerProviderModelFetch, 500);
  });

  providerSelect.addEventListener('change', () => {
    const provider = providerSelect.value;
    providerBaseInput.value = PROVIDER_DEFAULTS[provider]?.base || '';
    providerApiKeyInput.placeholder = provider === 'huggingface'
      ? 'Hugging Face token (Inference Providers permission)'
      : 'Leave blank to keep existing key';
    const titleInput = document.getElementById('field-provider-title');
    const currentTitle = titleInput.value.trim().toLowerCase();
    const isDefaultTitle = !currentTitle ||
      Object.keys(PROVIDER_TITLES).some((key) => key.toLowerCase() === currentTitle) ||
      Object.values(PROVIDER_TITLES).some((title) => title.toLowerCase() === currentTitle);
    if (isDefaultTitle) {
      titleInput.value = PROVIDER_TITLES[provider] || provider;
    }
    loadedProviderModels = [];
    renderProviderModelPreview([]);
    providerCatalogStatus.textContent = PROVIDER_DEFAULTS[provider]?.needsKey === false
      ? 'Start the local server and load a model before loading its available model IDs.'
      : provider === 'huggingface'
        ? 'Enter a Hugging Face token with Inference Providers permission to load models.'
        : 'Paste your API key to automatically load all models available on your account.';
    triggerProviderModelFetch();
  });

  providerLoadBtn.addEventListener('click', triggerProviderModelFetch);

  document.getElementById('btn-provider-toggle-key').addEventListener('click', (e) => {
    const isPwd = providerApiKeyInput.type === 'password';
    providerApiKeyInput.type = isPwd ? 'text' : 'password';
    e.target.textContent = isPwd ? 'Hide' : 'Show';
  });

  const closeProviderModal = () => modalProvider.classList.add('hidden');
  document.getElementById('btn-close-provider-modal').addEventListener('click', closeProviderModal);
  document.getElementById('btn-provider-cancel').addEventListener('click', closeProviderModal);

  formProvider.addEventListener('submit', (e) => {
    e.preventDefault();
    const provider = providerSelect.value;
    vscode.postMessage({
      type: 'saveProviderConnection',
      connection: {
        id: document.getElementById('field-provider-connection-id').value || undefined,
        title: document.getElementById('field-provider-title').value.trim(),
        provider,
        apiBase: providerBaseInput.value.trim(),
        models: loadedProviderModels
      },
      apiKey: providerApiKeyInput.value.trim()
    });
    closeProviderModal();
  });

  // Doc Modal
  document.getElementById('btn-close-doc-modal').addEventListener('click', () => modalDoc.classList.add('hidden'));
  document.getElementById('btn-cancel-doc').addEventListener('click', () => modalDoc.classList.add('hidden'));
  formDoc.addEventListener('submit', (e) => {
    e.preventDefault();
    vscode.postMessage({
      type: 'addDocSource',
      title: document.getElementById('field-doc-title').value,
      url: document.getElementById('field-doc-url').value
    });
    modalDoc.classList.add('hidden');
  });

  // Extension Host Messages
  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'cliEvent':
        handleCliEvent(msg);
        if (msg.eventType === 'error') showErrorToast(msg.message);
        break;

      case 'cliStateUpdate':
        updateCliSessions(msg.cliSessions, msg.cliHistoryMigrated);
        renderCliConversation();
        if (!historyDrawer.classList.contains('hidden') && viewCli.classList.contains('active')) {
          renderCliHistory();
        }
        break;

      case 'stateUpdate':
        appState = msg.state;
        if (
          editingMessage &&
          (appState?.activeSession?.id !== editingMessage.sessionId ||
            !appState.activeSession.messages?.some((message) => message.id === editingMessage.id))
        ) {
          cancelMessageEdit(false);
        }
        if (msg.state.cliSessions) {
          updateCliSessions(msg.state.cliSessions, msg.state.cliHistoryMigrated);
        }
        renderTopControls();
        renderMessages();
        if (viewCli.classList.contains('active')) {
          renderCliConversation();
          if (!historyDrawer.classList.contains('hidden')) renderCliHistory();
        }
        if (viewSettings.classList.contains('active')) renderSettingsTab();
        break;

      case 'modelTestResult': {
        const result = Array.from(settingsContentEl.querySelectorAll('[data-model-test-result]'))
          .find((el) => el.dataset.modelTestResult === msg.role);
        const button = Array.from(settingsContentEl.querySelectorAll('button[data-test-model-role]'))
          .find((el) => el.dataset.testModelRole === msg.role);
        if (button) {
          button.disabled = false;
          button.textContent = 'Test Model';
        }
        if (result) {
          const status = !msg.success
            ? 'error'
            : msg.matched
              ? 'success'
              : 'warning';
          result.className = `cp-model-test-result cp-model-test-${status}`;
          result.textContent = !msg.success
            ? `Test failed: ${msg.error || 'The model request failed.'}`
            : `${msg.modelTitle || 'Model'} responded${msg.matched ? ' and followed the test prompt.' : ', but did not follow the test prompt.'}${msg.response ? `\nResponse: ${msg.response}` : ''}`;
        }
        break;
      }

      case 'mcpConnectionTestResult': {
        if (msg.requestId !== mcpTestRequestId) break;
        mcpTestRequestId = null;
        const testButton = document.getElementById('btn-test-mcp');
        if (testButton) {
          testButton.disabled = false;
          testButton.textContent = 'Test Connection';
        }
        const result = document.getElementById('mcp-test-result');
        if (result) {
          result.className = `cp-model-test-result cp-model-test-${msg.success ? 'success' : 'error'}`;
          result.textContent = msg.message || (msg.success ? 'Connection successful.' : 'Connection test failed.');
        }
        break;
      }

      case 'mcpConnectResult':
        if (msg.success) showToast(msg.message || 'MCP server connected.');
        else showErrorToast(msg.message || 'MCP server was saved but could not connect.');
        break;

      case 'modelsListed': {
        if (
          msg.requestId !== modelCatalogRequestId ||
          modalModel.classList.contains('hidden') ||
          msg.provider !== document.getElementById('field-model-provider').value
        ) {
          break;
        }
        loadModelsButton.disabled = false;
        loadModelsButton.textContent = 'Load Models';
        if (msg.error) {
          modelCatalogStatus.textContent = formatModelCatalogError(msg.error, msg.provider);
          break;
        }

        const models = Array.isArray(msg.models) ? msg.models : [];
        modelCatalogSelect.innerHTML = '<option value="__autodetect__">Autodetect (all models)</option>' +
          models
            .map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.label || model.id)}</option>`)
            .join('') +
          '<option value="__manual__">Custom / Enter manually…</option>';
        const modelInput = document.getElementById('field-model-slug');
        if (models.length === 0) {
          modelCatalogSelect.classList.add('hidden');
          modelInput.classList.remove('hidden');
          modelCatalogStatus.textContent = 'No models were returned. Enter a model ID manually.';
        } else {
          modelCatalogSelect.classList.remove('hidden');
          const currentSlug = modelInput.value.trim();
          const hasMatchingModel = models.some((m) => m.id === currentSlug);
          if (msg.provider === 'anthropic' && !currentSlug) {
            modelInput.value = models[0].id;
            modelCatalogSelect.value = models[0].id;
            modelInput.classList.add('hidden');
            modelCatalogStatus.textContent =
              `Auto-selected newest active Claude model: ${models[0].label || models[0].id}.`;
          } else if (modelAutodetectEnabled || !currentSlug) {
            modelCatalogSelect.value = '__autodetect__';
            modelInput.classList.add('hidden');
            modelCatalogStatus.textContent = currentSlug
              ? `${models.length} model${models.length === 1 ? '' : 's'} loaded. Autodetect enabled (default: ${currentSlug}).`
              : `${models.length} model${models.length === 1 ? '' : 's'} loaded. Autodetect shows all available models, or choose a specific model.`;
          } else if (hasMatchingModel) {
            modelCatalogSelect.value = currentSlug;
            modelInput.classList.add('hidden');
            modelCatalogStatus.textContent =
              `${models.length} model${models.length === 1 ? '' : 's'} loaded. Choose Autodetect to show all models, or pick a specific model.`;
          } else {
            modelCatalogSelect.value = '__manual__';
            modelInput.classList.remove('hidden');
            modelCatalogStatus.textContent =
              `${models.length} model${models.length === 1 ? '' : 's'} loaded. Using custom model ID.`;
          }
        }
        break;
      }

      case 'modelCandidateTestResult': {
        if (
          msg.requestId !== modelCandidateTestRequestId ||
          modalModel.classList.contains('hidden')
        ) {
          break;
        }
        testModelIdButton.disabled = false;
        testModelIdButton.textContent = 'Test Model ID';
        modelIdTestStatus.className = `cp-model-test-result ${
          msg.success ? 'cp-model-test-success' : msg.retryable ? 'cp-model-test-warning' : 'cp-model-test-error'
        }`;
        modelIdTestStatus.textContent = msg.success
          ? `${msg.provider} accepted model "${msg.modelId}". ${msg.message || 'Test request succeeded.'}`
          : `${msg.retryable ? 'Temporary provider issue: ' : 'Model test failed: '}${msg.error || 'The provider rejected the test request.'}${
              Array.isArray(msg.supportedModels) && msg.supportedModels.length
                ? `\nTry one of these supported model IDs: ${msg.supportedModels.join(', ')}`
                : ''
            }`;
        break;
      }

      case 'apiKeyRevealed': {
        if (modalModel.classList.contains('hidden') || modelModalExisting?.id !== msg.modelId) break;
        const input = document.getElementById('field-model-apikey');
        if (input && !input.value && msg.apiKey) {
          input.value = msg.apiKey;
        }
        break;
      }

      case 'pickerModelsListed': {
        const prov = msg.provider;
        if (!prov) break;
        if (msg.error || !Array.isArray(msg.models)) {
          // On error, apply a 30s cooldown so offline providers don't re-fire on every render
          if (pickerModelsCache[prov] && pickerModelsCache[prov].models === null) {
            pickerModelsCache[prov] = {
              ts: Math.max(0, Date.now() - (PICKER_CACHE_TTL_MS - 30_000)),
              models: []
            };
          }
          break;
        }
        pickerModelsCache[prov] = { ts: Date.now(), models: msg.models };
        // Re-render top controls so the picker list reflects live models
        renderTopControls();
        break;
      }

      case 'providerModelsListed': {
        if (msg.requestId !== providerCatalogRequestId) break;
        providerLoadBtn.disabled = false;
        providerLoadBtn.textContent = 'Load Models';
        if (msg.error) {
          providerCatalogStatus.textContent = `Error: ${msg.error}`;
          break;
        }
        loadedProviderModels = Array.isArray(msg.models) ? msg.models : [];
        renderProviderModelPreview(loadedProviderModels);
        providerCatalogStatus.textContent = loadedProviderModels.length
          ? `${loadedProviderModels.length} models unlocked! Save to add all of them to your model dropdown.`
          : 'Connected, but no models were returned.';
        break;
      }

      case 'sessionMessageAdded': {
        const clientMessageId = msg.message?.clientMessageId;
        if (clientMessageId) {
          const pendingIndex = pendingChatMessages.findIndex(
            (message) => message.clientMessageId === clientMessageId
          );
          if (pendingIndex !== -1) pendingChatMessages.splice(pendingIndex, 1);
        }
        if (upsertActiveSessionMessage(msg.sessionId, msg.message)) renderMessages();
        break;
      }

      case 'chatQueueUpdate': {
        pendingChatQueueCount = Number.isInteger(msg.queuedCount) ? msg.queuedCount : 0;
        const queuedMessageIds = new Set(msg.queuedMessageIds || []);
        for (const message of pendingChatMessages) {
          if (message.clientMessageId === msg.activeMessageId) {
            message.queueState = 'sending';
          } else if (queuedMessageIds.has(message.clientMessageId)) {
            message.queueState = 'queued';
          }
        }
        const queueStatus = document.getElementById('chat-queue-status');
        queueStatus.classList.toggle('hidden', pendingChatQueueCount === 0);
        queueStatus.textContent = pendingChatQueueCount === 1
          ? '1 queued — runs next'
          : `${pendingChatQueueCount} queued — run in order`;
        renderMessages();
        break;
      }

      case 'streamStart': {
        isStreaming = true;
        streamingMsgId = msg.messageId;
        streamingSessionId = msg.sessionId;
        streamingModelTitle = msg.modelTitle || 'CodePilot Coder';
        streamingText = '';
        const stopButton = document.getElementById('btn-stop');
        stopButton.classList.remove('hidden');
        stopButton.disabled = false;
        stopButton.textContent = '■ Stop';
        renderMessages();
        break;
      }

      case 'streamChunk': {
        if (msg.messageId === streamingMsgId) {
          streamingText += msg.chunk;
          if (appState?.activeSession?.id === streamingSessionId) {
            const el = chatMessagesEl.querySelector(`[data-msg-id="${streamingMsgId}"] .cp-msg-body`);
            if (el) {
              el.innerHTML = renderMarkdown(streamingText);
              bindCodeButtons(el);
              chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
            }
          }
        }
        break;
      }

      case 'streamEnd': {
        const endedMessageId = msg.messageId || msg.message?.id;
        const sessionId = msg.sessionId ||
          (endedMessageId === streamingMsgId ? streamingSessionId : null);
        const isCurrentStream = endedMessageId === streamingMsgId;
        if (isCurrentStream) {
          isStreaming = false;
          streamingMsgId = null;
          streamingSessionId = null;
          streamingModelTitle = '';
          streamingText = '';
          const stopButton = document.getElementById('btn-stop');
          stopButton.classList.add('hidden');
          stopButton.disabled = false;
          stopButton.textContent = '■ Stop';
        }
        const updatedActiveSession = msg.message && upsertActiveSessionMessage(sessionId, msg.message);
        if (isCurrentStream || updatedActiveSession) renderMessages();
        if (msg.aborted) showToast('Generation stopped.');
        if (msg.warning) showToast(msg.warning);
        if (msg.error) showErrorToast(msg.error);
        break;
      }

      case 'checkpointReverted': {
        if (msg.success) {
          const count = msg.restoredCount || 0;
          showToast(`Reverted ${count} file${count === 1 ? '' : 's'} from this turn.`);
          if (msg.warning) showToast(msg.warning);
        } else {
          showErrorToast(msg.error || 'Could not revert checkpoint.');
        }
        break;
      }

      case 'assistantError': {
        const failedMessageId = msg.messageId || streamingMsgId;
        if (failedMessageId && failedMessageId === streamingMsgId) {
          isStreaming = false;
          streamingMsgId = null;
          streamingSessionId = null;
          streamingModelTitle = '';
          streamingText = '';
          const stopButton = document.getElementById('btn-stop');
          stopButton.classList.add('hidden');
          stopButton.disabled = false;
          stopButton.textContent = '■ Stop';
          renderMessages();
        } else if (failedMessageId && appState?.activeSession?.id === msg.sessionId) {
          chatMessagesEl.querySelector(`[data-msg-id="${failedMessageId}"]`)?.remove();
        }
        showErrorToast(msg.error);
        break;
      }

      case 'toolApprovalRequest': {
        const container = chatMessagesEl.querySelector(`[data-msg-id="${msg.messageId}"]`);
        if (container) {
          const card = document.createElement('div');
          card.className = 'cp-approval-card';
          card.dataset.approvalId = msg.approvalId;
          card.innerHTML = `
            <div><strong>Tool Permission Required:</strong> <code>${escapeHtml(msg.toolName)}</code></div>
            <pre class="cp-muted" style="margin:6px 0; overflow-x:auto;">${escapeHtml(JSON.stringify(msg.arguments, null, 2))}</pre>
            <div class="cp-approval-actions">
              <button class="cp-primary-btn" data-approve="true">Allow</button>
              <button class="cp-danger-btn" data-approve="false">Deny</button>
            </div>
          `;
          card.querySelectorAll('button').forEach((btn) => {
            btn.addEventListener('click', () => {
              const approved = btn.dataset.approve === 'true';
              vscode.postMessage({ type: 'toolApprovalResponse', approvalId: msg.approvalId, approved });
              card.innerHTML = `<span class="cp-muted">${approved ? 'Allowed' : 'Denied'} <code>${escapeHtml(msg.toolName)}</code></span>`;
            });
          });
          container.appendChild(card);
          chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
        }
        break;
      }

      case 'toolApprovalCancelled': {
        const card = Array.from(chatMessagesEl.querySelectorAll('.cp-approval-card'))
          .find((item) => item.dataset.approvalId === msg.approvalId);
        if (card) card.innerHTML = '<span class="cp-muted">Cancelled</span>';
        break;
      }

      case 'toolResultNotice': {
        const container = chatMessagesEl.querySelector(`[data-msg-id="${msg.messageId}"]`);
        if (container) {
          let strip = container.querySelector('.cp-tool-activity-strip');
          if (!strip) {
            strip = document.createElement('div');
            strip.className = 'cp-tool-activity-strip';
            strip.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px 0;';
            const meta = container.querySelector('.cp-msg-meta');
            if (meta?.nextSibling) container.insertBefore(strip, meta.nextSibling);
            else container.appendChild(strip);
          }
          const badge = document.createElement('span');
          badge.style.cssText =
            'font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));background:var(--vscode-editor-inactiveSelectionBackground, rgba(128,128,128,0.12));opacity:0.9;';
          badge.textContent = `${msg.approved ? '✓' : '✕'} ${msg.toolName}`;
          badge.title = `Tool ${msg.toolName}: ${msg.approved ? 'executed' : 'denied'}`;
          strip.appendChild(badge);
        }
        break;
      }

      case 'contextProviderResults': {
        if (
          menuContext.classList.contains('hidden') ||
          msg.requestId !== contextSearchRequestId ||
          msg.providerId !== activeSearchProvider
        ) {
          break;
        }
        const items = msg.items || [];
        selectedContextMenuIndex = -1;
        contextMenuList.innerHTML =
          msg.error
            ? `<div class="cp-muted" style="padding:8px;">${escapeHtml(msg.error)}</div>`
            : items.length === 0
              ? '<div class="cp-muted" style="padding:8px;">No matching items found.</div>'
            : items
                .map(
                  (it) => `
                <button class="cp-menu-item" data-pick-item="${escapeHtml(it.id)}" data-pick-label="${escapeHtml(it.label)}">
                  <span>${escapeHtml(it.label)}</span>
                  <span class="cp-muted">${escapeHtml(it.description || '')}</span>
                </button>
              `
                )
                .join('');

        contextMenuList.querySelectorAll('button[data-pick-item]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            clearContextTrigger();
            addAttachment({
              provider: msg.providerId,
              itemId: btn.dataset.pickItem,
              label: btn.dataset.pickLabel
            });
            closeContextMenu();
          });
        });
        break;
      }

      case 'indexProgress': {
        if (appState) appState.indexStatus = msg.status;
        const bar = document.getElementById('idx-progress-bar');
        const label = document.getElementById('idx-status-msg');
        if (bar) bar.style.width = `${msg.status.progress || 0}%`;
        if (label) {
          label.textContent = `${msg.status.message} (${msg.status.fileCount} files, ${msg.status.chunkCount} chunks)`;
        }
        break;
      }

      case 'navigateSettings':
        activeSettingsTab = msg.tab || 'models';
        switchMainView('settings');
        break;

      case 'prefillSelection': {
        switchMainView('chat');
        const sel = msg.selection;
        if (sel) {
          addAttachment({ provider: 'current_file', label: `${sel.fileName.split(/[\\/]/).pop()}:${sel.lineRange}` });
          chatInput.focus();
        }
        break;
      }

      case 'errorToast':
        if (msg.clientMessageId) {
          const pendingIndex = pendingChatMessages.findIndex(
            (message) => message.clientMessageId === msg.clientMessageId
          );
          if (pendingIndex !== -1) {
            const failedMessage = pendingChatMessages[pendingIndex];
            pendingChatMessages.splice(pendingIndex, 1);
            if (failedMessage.editedMessageId) {
              chatInput.value = failedMessage.content || '';
              const originalStillExists = appState?.activeSession?.id === failedMessage.sessionId &&
                appState.activeSession.messages?.some((message) => message.id === failedMessage.editedMessageId);
              editingMessage = originalStillExists
                ? {
                    id: failedMessage.editedMessageId,
                    sessionId: failedMessage.sessionId,
                    mode: failedMessage.mode,
                    skillIds: failedMessage.skillIds || []
                  }
                : null;
              updateEditComposer();
              chatInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            const previews = mediaPreviewsByClientMessageId.get(msg.clientMessageId) || { images: [], videos: [] };
            for (const preview of [...previews.images, ...previews.videos]) {
              if (preview.previewUrl) URL.revokeObjectURL(preview.previewUrl);
            }
            mediaPreviewsByClientMessageId.delete(msg.clientMessageId);
            renderMessages();
          }
        }
        showErrorToast(msg.message);
        break;
    }
  });

  // Notify host ready
  vscode.postMessage({ type: 'ready', legacyCliSessions: cliState.legacySessions });
})();
