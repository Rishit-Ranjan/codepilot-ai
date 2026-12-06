'use strict';

import { isValidCliSessionId } from './cliManager.js';

const CLI_SESSIONS_KEY = 'codepilot.cliSessions.v1';
const CLI_IDS = ['claude', 'gemini', 'antigravity'];
const MAX_SESSIONS = 40;
const MAX_MESSAGES_PER_SESSION = 30;
const MAX_MESSAGE_LENGTH = 100000;
const MAX_SESSION_TEXT_LENGTH = 250000;

function createId() {
  return `cli-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizePermissionMode(mode) {
  return mode === 'allowEdits' ? 'allowEdits' : 'readOnly';
}

function limitMessages(messages) {
  const limited = messages.slice(-MAX_MESSAGES_PER_SESSION);
  let remaining = MAX_SESSION_TEXT_LENGTH;
  for (let index = limited.length - 1; index >= 0; index -= 1) {
    const text = String(limited[index].text || '');
    limited[index].text = text.slice(0, remaining);
    remaining -= limited[index].text.length;
  }
  return limited;
}

class CliSessionManager {
  constructor(workspaceState) {
    this._state = workspaceState;
    const saved = workspaceState.get(CLI_SESSIONS_KEY, {});
    this._sessions = Array.isArray(saved?.sessions)
      ? saved.sessions.filter((session) =>
        session &&
        CLI_IDS.includes(session.cliId) &&
        typeof session.id === 'string' &&
        Array.isArray(session.messages)
      ).map((session) => ({
        ...session,
        permissionMode: normalizePermissionMode(session.permissionMode),
        messages: limitMessages(session.messages.map((message) => ({
          id: typeof message.id === 'string' ? message.id : createId(),
          role: message.role === 'user' ? 'user' : 'assistant',
          text: String(message.text || '').slice(0, MAX_MESSAGE_LENGTH)
        }))),
        busy: false,
        status: session.busy ? 'Previous CLI process was interrupted.' : (session.status || 'Ready')
      }))
      : [];
    this._sessions = this._sessions.slice(0, MAX_SESSIONS);
    this._activeByCli = {};
    for (const cliId of CLI_IDS) {
      const activeId = saved?.activeByCli?.[cliId];
      this._activeByCli[cliId] = this._sessions.some(
        (session) => session.id === activeId && session.cliId === cliId
      )
        ? activeId
        : this._sessions.find((session) => session.cliId === cliId)?.id || '';
    }
    this._saveQueue = Promise.resolve();
  }

  async _save() {
    const savePromise = this._saveQueue
      .catch(() => {})
      .then(() => this._state.update(CLI_SESSIONS_KEY, {
        sessions: this._sessions.slice(0, MAX_SESSIONS).map((session) => ({
          ...session,
          messages: limitMessages(session.messages.map((message) => ({ ...message })))
        })),
        activeByCli: { ...this._activeByCli }
      }));
    this._saveQueue = savePromise;
    await savePromise;
  }

  _findSession(sessionId, cliId) {
    return this._sessions.find(
      (session) => session.id === sessionId && (!cliId || session.cliId === cliId)
    ) || null;
  }

  _publicSession(session) {
    if (!session) return null;
    const { cliSessionId, legacyKey, ...publicSession } = session;
    return {
      ...publicSession,
      messages: session.messages.map((message) => ({ ...message }))
    };
  }

  async createSession(cliId, permissionMode = 'readOnly') {
    if (!CLI_IDS.includes(cliId)) throw new Error('Select a supported CLI.');
    const now = Date.now();
    const session = {
      id: createId(),
      cliId,
      cliSessionId: '',
      title: 'New CLI Session',
      permissionMode: normalizePermissionMode(permissionMode),
      createdAt: now,
      updatedAt: now,
      messages: [],
      busy: false,
      status: 'Ready'
    };
    this._sessions.unshift(session);
    this._activeByCli[cliId] = session.id;
    this._sessions = this._sessions.slice(0, MAX_SESSIONS);
    await this._save();
    return this._publicSession(session);
  }

  getSession(sessionId, cliId) {
    return this._publicSession(this._findSession(sessionId, cliId));
  }

  getResumeId(sessionId, cliId) {
    return this._findSession(sessionId, cliId)?.cliSessionId || '';
  }

  async getActiveSession(cliId) {
    if (!CLI_IDS.includes(cliId)) throw new Error('Select a supported CLI.');
    const session = this._findSession(this._activeByCli[cliId], cliId);
    return session ? this._publicSession(session) : await this.createSession(cliId);
  }

  async switchSession(cliId, sessionId) {
    const session = this._findSession(sessionId, cliId);
    if (!session) return null;
    this._activeByCli[cliId] = session.id;
    await this._save();
    return this._publicSession(session);
  }

  async deleteSession(cliId, sessionId) {
    const session = this._findSession(sessionId, cliId);
    if (!session) return false;
    this._sessions = this._sessions.filter((item) => item.id !== session.id);
    if (this._activeByCli[cliId] === session.id) {
      this._activeByCli[cliId] = this._sessions.find((item) => item.cliId === cliId)?.id || '';
    }
    await this._save();
    return true;
  }

  async setPermissionMode(cliId, sessionId, permissionMode) {
    const session = this._findSession(sessionId, cliId);
    if (!session) return null;
    session.permissionMode = normalizePermissionMode(permissionMode);
    session.updatedAt = Date.now();
    await this._save();
    return this._publicSession(session);
  }

  async beginTurn(cliId, sessionId, prompt, permissionMode) {
    const session = this._findSession(sessionId, cliId);
    if (!session) throw new Error('The selected CLI session no longer exists.');
    if (session.busy) throw new Error('This CLI session is already running.');
    session.permissionMode = normalizePermissionMode(permissionMode);
    const userMessage = {
      id: createId(),
      role: 'user',
      text: String(prompt).slice(0, MAX_MESSAGE_LENGTH)
    };
    const assistantMessage = { id: createId(), role: 'assistant', text: '' };
    session.messages.push(userMessage, assistantMessage);
    session.messages = limitMessages(session.messages);
    session.updatedAt = Date.now();
    session.busy = true;
    session.status = 'Running';
    if (session.title === 'New CLI Session') {
      session.title = userMessage.text.trim().slice(0, 48) || 'New CLI Session';
    }
    this._activeByCli[cliId] = session.id;
    await this._save();
    return { assistantMessageId: assistantMessage.id };
  }

  async setCliSessionId(sessionId, cliId, cliSessionId) {
    const session = this._findSession(sessionId, cliId);
    if (!session || !isValidCliSessionId(cliId, cliSessionId)) return false;
    session.cliSessionId = cliSessionId;
    session.updatedAt = Date.now();
    await this._save();
    return true;
  }

  async finishTurn(sessionId, cliId, assistantMessageId, text, error = '', stopped = false) {
    const session = this._findSession(sessionId, cliId);
    if (!session) return;
    const assistant = session.messages.find((message) => message.id === assistantMessageId);
    if (assistant) {
      assistant.text = String(text || '').slice(0, MAX_MESSAGE_LENGTH);
      if (error) {
        assistant.text += `${assistant.text ? '\n\n' : ''}CLI error: ${String(error).slice(0, 4000)}`;
      } else if (stopped && !assistant.text) {
        assistant.text = 'Stopped.';
      }
    }
    session.busy = false;
    session.status = stopped ? 'Stopped' : error ? 'Failed' : 'Finished';
    session.updatedAt = Date.now();
    await this._save();
  }

  async importLegacySessions(legacySessions) {
    if (!legacySessions || typeof legacySessions !== 'object') return;
    let imported = false;
    for (const cliId of CLI_IDS) {
      const legacy = legacySessions[cliId];
      if (!legacy || typeof legacy !== 'object') continue;
      const legacyKey = `webview-v1-${cliId}`;
      if (this._sessions.some((session) => session.legacyKey === legacyKey)) continue;
      const messages = Array.isArray(legacy.messages)
        ? legacy.messages
          .filter((message) => ['user', 'assistant'].includes(message?.role))
          .slice(-MAX_MESSAGES_PER_SESSION)
          .map((message) => ({
            id: createId(),
            role: message.role,
            text: String(message.text || '').slice(0, MAX_MESSAGE_LENGTH)
          }))
        : [];
      const cliSessionId = isValidCliSessionId(cliId, legacy.sessionId) ? legacy.sessionId : '';
      if (!messages.length && !cliSessionId) continue;
      const now = Date.now();
      const latestPrompt = [...messages].reverse().find((message) => message.role === 'user')?.text || '';
      this._sessions.unshift({
        id: createId(),
        cliId,
        cliSessionId,
        legacyKey,
        title: latestPrompt.trim().slice(0, 48) || 'Imported CLI Session',
        permissionMode: normalizePermissionMode(legacy.permissionMode),
        createdAt: now,
        updatedAt: now,
        messages: limitMessages(messages),
        busy: false,
        status: 'Imported from previous CLI history'
      });
      this._activeByCli[cliId] = this._sessions[0].id;
      imported = true;
    }
    if (imported) {
      this._sessions = this._sessions.slice(0, MAX_SESSIONS);
      await this._save();
    }
  }

  async getUiState() {
    const state = {};
    for (const cliId of CLI_IDS) {
      const active = this._findSession(this._activeByCli[cliId], cliId);
      state[cliId] = {
        activeSession: this._publicSession(active),
        sessions: this._sessions
          .filter((session) => session.cliId === cliId && session.messages.length > 0)
          .map((session) => ({
            id: session.id,
            title: session.title,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            messageCount: session.messages.length,
            busy: session.busy
          }))
      };
    }
    return state;
  }
}

export { CliSessionManager };
