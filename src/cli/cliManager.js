'use strict';

import { spawn } from 'child_process';

const CLI_NAMES = {
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity CLI'
};

const CLI_DEFINITIONS = {
  claude: {
    command: 'claude',
    buildArgs(sessionId, permissionMode) {
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
      args.push('--permission-mode', permissionMode === 'allowEdits' ? 'acceptEdits' : 'plan');
      if (permissionMode === 'readOnly') {
        args.push('--tools', 'Read,Glob,Grep', '--strict-mcp-config');
      }
      if (sessionId) args.push('--resume', sessionId);
      return args;
    },
    buildInput(prompt) {
      return `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`;
    }
  },
  gemini: {
    command: 'gemini',
    buildArgs(sessionId, permissionMode, workspaceTrusted) {
      // cmd.exe drops a whitespace-only argument unless it is explicitly quoted.
      const headlessPrompt = process.platform === 'win32' ? '" "' : ' ';
      const args = ['--prompt', headlessPrompt, '--output-format', 'stream-json'];
      args.push('--approval-mode', permissionMode === 'allowEdits' ? 'auto_edit' : 'plan');
      if (workspaceTrusted) args.push('--skip-trust');
      if (sessionId) args.push('--resume', sessionId);
      return args;
    },
    buildInput(prompt) {
      return `${prompt}\n`;
    }
  },
  antigravity: {
    command: 'agy',
    buildArgs(sessionId, permissionMode) {
      const args = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--mode', permissionMode === 'allowEdits' ? 'accept-edits' : 'plan'
      ];
      if (sessionId) args.push('--conversation', sessionId);
      return args;
    },
    buildInput(prompt) {
      return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
    }
  }
};

function getCliName(cliId) {
  return CLI_NAMES[cliId] || 'CLI';
}

function isValidCliSessionId(cliId, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length > 128) return false;
  return ['claude', 'antigravity'].includes(cliId)
    ? /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)
    : /^[A-Za-z0-9_-]+$/.test(sessionId);
}

function stripAnsiCodes(value) {
  return String(value || '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '');
}

function formatCliError(cliId, command, spawnError, stderr, code) {
  const cliName = getCliName(cliId);
  const details = stripAnsiCodes(stderr).trim().slice(-4000);
  if (
    spawnError?.code === 'ENOENT' ||
    /is not recognized as an internal or external command|command not found/i.test(details)
  ) {
    return `${cliName} was not found. Install it and ensure "${command}" is on PATH, then restart VS Code.`;
  }
  if (cliId === 'gemini' && /client is no longer supported for gemini code assist for individuals/i.test(details)) {
    return `Gemini Code Assist for individuals is no longer supported by this Gemini CLI. Google directs users to Antigravity; install and authenticate Antigravity CLI (agy) to continue.\n${details}`.slice(0, 4000);
  }
  if (cliId === 'antigravity' && /workspace.{0,30}trust|trust.{0,30}workspace/i.test(details)) {
    return 'Antigravity CLI needs its first-run setup and workspace trust. Run "agy" interactively in this folder once, complete setup, then retry.';
  }
  if (/not logged in|not authenticated|authentication required|unauthorized|invalid api key/i.test(details)) {
    return `${cliName} needs authentication. Sign in by running "${command}" in a terminal, then retry.\n${details}`.slice(0, 4000);
  }
  if (
    /(?:session.{0,30}(?:not found|expired|invalid)|(?:not found|expired|invalid).{0,30}session|cannot resume|failed to resume)/i.test(details)
  ) {
    return `The saved ${cliName} session could not be resumed. Start a new CLI chat and retry.\n${details}`.slice(0, 4000);
  }
  if (/unknown (?:option|argument)|unrecognized (?:option|argument)|invalid (?:option|argument)/i.test(details)) {
    return `The installed ${cliName} version may not support the required options. Update it and retry.\n${details}`.slice(0, 4000);
  }
  if (spawnError) return `Could not start ${cliName}: ${stripAnsiCodes(spawnError.message).trim()}`.slice(0, 4000);
  return details || `${command} exited with code ${code}.`;
}

function buildCliInvocation(cliId, sessionId, permissionMode = 'readOnly', workspaceTrusted = false) {
  const definition = CLI_DEFINITIONS[cliId];
  if (!definition) throw new Error('Select a supported CLI.');
  if (!['readOnly', 'allowEdits'].includes(permissionMode)) {
    throw new Error('Select a supported CLI permission mode.');
  }
  if (sessionId && !isValidCliSessionId(cliId, sessionId)) {
    throw new Error('The saved CLI session ID is invalid. Start a new CLI session.');
  }
  return {
    command: definition.command,
    args: definition.buildArgs(sessionId || '', permissionMode, workspaceTrusted)
  };
}

function buildCliInput(cliId, prompt) {
  const definition = CLI_DEFINITIONS[cliId];
  if (!definition) throw new Error('Select a supported CLI.');
  return definition.buildInput(prompt);
}

function getAssistantText(cliId, event) {
  if (
    cliId === 'antigravity' &&
    event.event === 'step_update' &&
    event.step_update?.step_type === 'agent_response' &&
    typeof event.step_update.text_delta === 'string'
  ) {
    return event.step_update.text_delta;
  }
  if (cliId === 'gemini') {
    return event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string'
      ? event.content
      : '';
  }
  if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') {
    return typeof event.event.delta.text === 'string' ? event.event.delta.text : '';
  }
  return '';
}

function getSessionId(cliId, event) {
  if (cliId === 'antigravity' && event.event === 'init') {
    return event.conversation_id || event.init?.conversation_id || '';
  }
  if (cliId === 'gemini' && event.type === 'init') {
    return event.session_id || event.sessionId || '';
  }
  if (cliId === 'claude' && event.type === 'system' && event.subtype === 'init') {
    return event.session_id || event.sessionId || '';
  }
  return '';
}

class CliManager {
  constructor() {
    this._active = new Map();
  }

  run({ cliId, prompt, cwd, sessionId, sessionKey, permissionMode = 'readOnly', workspaceTrusted = false, onEvent }) {
    const definition = CLI_DEFINITIONS[cliId];
    if (!definition) return Promise.reject(new Error('Select a supported CLI.'));
    if (this._active.has(cliId)) return Promise.reject(new Error(`${getCliName(cliId)} is already running.`));
    if (sessionId && !isValidCliSessionId(cliId, sessionId)) {
      return Promise.reject(new Error('The saved CLI session ID is invalid. Start a new CLI session.'));
    }
    if (!cwd) return Promise.reject(new Error('Open a workspace folder before starting a CLI session.'));
    if (typeof prompt !== 'string' || !prompt.trim()) return Promise.reject(new Error('Enter a prompt first.'));

    const invocation = buildCliInvocation(cliId, sessionId, permissionMode, workspaceTrusted);
    // Windows exposes npm-installed CLIs as .cmd shims. Spawn the shim
    // directly instead of using shell:true, which is deprecated when args are
    // supplied and can concatenate unescaped values into a shell command.
    const command = process.platform === 'win32' && !/\.(?:cmd|exe)$/i.test(invocation.command)
      ? `${invocation.command}.cmd`
      : invocation.command;
    const args = invocation.args;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(command, args, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(error);
        return;
      }

      const active = { child, sessionKey, stopped: false };
      this._active.set(cliId, active);
      let stdoutBuffer = '';
      let stderr = '';
      let sessionIdSent = false;
      let spawnError = null;
      let cliReportedError = '';
      let outputCharacters = 0;
      let outputTruncated = false;

      const emit = (event) => {
        try {
          onEvent(event);
        } catch (error) {
          console.error('CodePilot CLI event handler failed:', error);
        }
      };

      const handleLine = (line) => {
        if (!line.trim()) return;
        if (line.length > 2000000) {
          emit({ type: 'activity', text: 'Ignored a CLI output line larger than 2 MB.' });
          return;
        }
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          emit({ type: 'activity', text: line.slice(0, 1000) });
          return;
        }
        const nextSessionId = getSessionId(cliId, event);
        if (!sessionIdSent && nextSessionId) {
          sessionIdSent = true;
          emit({ type: 'session', sessionId: nextSessionId });
        }
        const text = getAssistantText(cliId, event);
        if (text && outputCharacters < 100000) {
          const visibleText = text.slice(0, 100000 - outputCharacters);
          outputCharacters += visibleText.length;
          emit({ type: 'text', text: visibleText });
          if (outputCharacters >= 100000 && !outputTruncated) {
            outputTruncated = true;
            emit({ type: 'activity', text: 'CLI output was truncated at 100 KB.' });
          }
        }
        if (event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool') {
          const label = event.tool_name || event.name || event.tool?.name || 'CLI tool';
          emit({ type: 'activity', text: `${label} ${event.type === 'tool_result' ? 'finished' : 'started'}` });
        }
        if (cliId === 'antigravity' && event.event === 'step_update' && event.step_update?.step_type === 'tool') {
          const label = event.step_update.tool_name || event.step_update.tool_info?.name || 'Antigravity tool';
          emit({ type: 'activity', text: `${label} ${event.step_update.state === 'DONE' ? 'finished' : 'started'}` });
        }
        if (cliId === 'antigravity' && event.event === 'result' && event.result?.status !== 'SUCCESS') {
          cliReportedError = String(event.result?.error || `Antigravity CLI ended with status ${event.result?.status || 'unknown'}.`);
        }
        if (event.type === 'error') {
          const message = event.error?.message || event.message || 'The CLI reported an error.';
          emit({ type: 'activity', text: String(message).slice(0, 1000) });
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || '';
        for (const line of lines) handleLine(line);
        if (stdoutBuffer.length > 2000000) {
          stdoutBuffer = '';
          emit({ type: 'activity', text: 'Ignored a CLI output line larger than 2 MB.' });
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-4000);
      });

      child.on('error', (error) => {
        spawnError = error;
      });
      child.on('close', (code) => {
        if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
        this._active.delete(cliId);
        const result = {
          type: 'end',
          code,
          stopped: active.stopped,
          error: !active.stopped && (spawnError || code !== 0 || cliReportedError)
            ? formatCliError(cliId, definition.command, spawnError, cliReportedError || stderr, code)
            : ''
        };
        emit(result);
        resolve(result);
      });

      emit({ type: 'start' });
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') {
          emit({ type: 'activity', text: `Could not send prompt input: ${error.message}` });
        }
      });
      child.stdin.end(definition.buildInput(prompt));
    });
  }

  isRunningSession(cliId, sessionKey) {
    const active = this._active.get(cliId);
    return Boolean(active && (!sessionKey || active.sessionKey === sessionKey));
  }

  stop(cliId, sessionKey) {
    const active = this._active.get(cliId);
    if (!active || (sessionKey && active.sessionKey !== sessionKey)) return false;
    active.stopped = true;
    if (process.platform === 'win32' && active.child.pid) {
      const killer = spawn('taskkill', ['/pid', String(active.child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', (error) => {
        console.error('CodePilot could not stop the CLI process tree:', error);
        active.child.kill();
      });
    } else {
      active.child.kill('SIGTERM');
    }
    return true;
  }

  dispose() {
    for (const cliId of this._active.keys()) this.stop(cliId);
  }
}

export {
  CliManager,
  buildCliInput,
  buildCliInvocation,
  formatCliError,
  getAssistantText,
  getSessionId,
  isValidCliSessionId
};
