'use strict';

/**
 * Multi-provider LLM client in pure JavaScript (Node 18+ global fetch).
 * Retrieves API keys just-in-time from SecretManager; never stores or logs keys.
 */
class LLMClient {
  /**
   * @param {import('../core/secretManager').SecretManager} secretManager
   */
  constructor(secretManager) {
    this._secrets = secretManager;
    this._lastWarmUp = new Map();
  }

  /**
   * Best-effort pre-warm / keep-alive ping for local providers (Ollama, LM Studio).
   * Loads the model into VRAM before the user hits Enter. Never throws.
   * @param {Object} modelConfig
   * @returns {Promise<boolean>}
   */
  async warmUpModel(modelConfig) {
    if (!modelConfig) return false;
    const provider = String(modelConfig.provider || '').toLowerCase();
    if (provider !== 'ollama' && provider !== 'lmstudio') return false;
    if (provider === 'ollama' && !modelConfig.model) return false;

    const baseUrl = (modelConfig.apiBase || this._getDefaultBaseUrl(provider)).replace(/\/+$/, '');
    const cacheKey = `${provider}:${baseUrl}:${modelConfig.model || ''}`;
    const now = Date.now();
    const last = this._lastWarmUp.get(cacheKey) || 0;
    if (now - last < 60_000) return false;
    this._lastWarmUp.set(cacheKey, now);

    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(5000)
      : undefined;

    try {
      if (provider === 'ollama') {
        const nativeBaseUrl = baseUrl.replace(/\/v1$/i, '');
        const res = await fetch(`${nativeBaseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelConfig.model,
            messages: [],
            keep_alive: '10m',
            stream: false
          }),
          signal
        });
        return res.ok;
      }
      const res = await fetch(`${baseUrl}/models`, { method: 'GET', signal });
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  async _resolveApiKey(modelConfig, suppliedApiKey = '') {
    if (!modelConfig) throw new Error('No model configured for this role.');
    const key = typeof suppliedApiKey === 'string' && suppliedApiKey.trim()
      ? suppliedApiKey.trim()
      : await this._secrets.getApiKey(modelConfig.secretKeyId);
    if (modelConfig.requiresApiKey && (!key || !key.trim())) {
      throw new Error(
        `API key missing for "${modelConfig.title}". Open Settings → Models to add your API key securely.`
      );
    }
    return key ? key.trim() : '';
  }

  _getDefaultBaseUrl(provider) {
    switch (provider) {
      case 'openai':
        return 'https://api.openai.com/v1';
      case 'openrouter':
        return 'https://openrouter.ai/api/v1';
      case 'voyage':
        return 'https://api.voyageai.com/v1';
      case 'cohere':
        return 'https://api.cohere.com/v2';
      case 'jina':
        return 'https://api.jina.ai/v1';
      case 'ollama':
        return 'http://localhost:11434/v1';
      case 'lmstudio':
        return 'http://localhost:1234/v1';
      case 'huggingface':
        return 'https://router.huggingface.co/v1';
      case 'anthropic':
        return 'https://api.anthropic.com/v1';
      case 'gemini':
        return 'https://generativelanguage.googleapis.com/v1beta';
      default:
        return 'https://api.openai.com/v1';
    }
  }

  /**
   * Stream or complete a chat request.
   * @param {Object} opts
   * @param {Object} opts.modelConfig
   * @param {Array} opts.messages
   * @param {Array} [opts.tools] - OpenAI-style tool schemas
   * @param {number} [opts.temperature]
   * @param {number} [opts.maxTokens]
   * @param {boolean} [opts.stream]
   * @param {AbortSignal} [opts.signal]
   * @param {(chunk: string) => void} [opts.onToken]
   * @returns {Promise<{ content: string, toolCalls: Array, doneReason?: string }>}
   */
  async chat({
    modelConfig,
    messages,
    tools = [],
    temperature,
    maxTokens,
    stream = true,
    signal,
    onToken,
    apiKey: suppliedApiKey = ''
  }) {
    const apiKey = await this._resolveApiKey(modelConfig, suppliedApiKey);
    const provider = modelConfig.provider || 'openai';
    const baseUrl = (modelConfig.apiBase || this._getDefaultBaseUrl(provider)).replace(/\/+$/, '');
    const configured = modelConfig.completionOptions || {};
    const isOllama = provider === 'ollama';
    const options = {
      temperature: configured.temperature ?? temperature ?? 0.2,
      maxTokens: configured.maxTokens ?? maxTokens ?? 4096,
      topP: configured.topP ?? (isOllama ? 0.9 : undefined),
      frequencyPenalty: configured.frequencyPenalty,
      presencePenalty: configured.presencePenalty,
      contextLength: configured.contextLength ?? (isOllama ? 8192 : undefined),
      topK: configured.topK ?? (isOllama ? 40 : undefined),
      repeatPenalty: configured.repeatPenalty ?? (isOllama ? 1.15 : undefined)
    };

    if (isOllama) {
      return await this._chatOllama({
        baseUrl,
        apiKey,
        model: modelConfig.model,
        messages,
        tools,
        ...options,
        stream,
        signal,
        onToken
      });
    }

    if (provider === 'anthropic') {
      return await this._chatAnthropic({
        baseUrl,
        apiKey,
        model: modelConfig.model,
        messages,
        tools,
        ...options,
        stream,
        signal,
        onToken
      });
    }

    if (provider === 'gemini') {
      return await this._chatGemini({
        baseUrl,
        apiKey,
        model: modelConfig.model,
        messages,
        tools,
        ...options,
        signal,
        onToken
      });
    }

    return await this._chatOpenAICompatible({
      baseUrl,
      apiKey,
      provider,
      model: modelConfig.model,
      messages,
      tools,
      ...options,
      stream,
      signal,
      onToken
    });
  }

  async _chatOpenAICompatible({
    baseUrl,
    apiKey,
    provider,
    model,
    messages,
    tools,
    temperature,
    maxTokens,
    topP,
    frequencyPenalty,
    presencePenalty,
    stream,
    signal,
    onToken
  }) {
    const headers = { 'Content-Type': 'application/json' };
    const deferFreeRouterToolOutput =
      provider === 'openrouter' && model === 'openrouter/free' && Array.isArray(tools) && tools.length > 0;
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://codepilot-ai.local';
      headers['X-Title'] = 'CodePilot AI';
    }

    const body = {
      model,
      messages: messages.map((message) => ({
        ...message,
        content: toOpenAIContent(message.content)
      })),
      temperature,
      max_tokens: maxTokens,
      stream: Boolean(stream)
    };
    if (topP !== undefined) body.top_p = topP;
    if (frequencyPenalty !== undefined) body.frequency_penalty = frequencyPenalty;
    if (presencePenalty !== undefined) body.presence_penalty = presencePenalty;
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    let res;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal
      });
    } catch (err) {
      throw provider === 'ollama' ? toOllamaConnectionError(err, signal) : err;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Model request failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    if (!stream) {
      const json = await res.json();
      const choice = json.choices?.[0]?.message || {};
      let content = choice.content || '';
      const toolCalls = normalizeOpenAIToolCalls(choice.tool_calls);
      if (deferFreeRouterToolOutput && toolCalls.length === 0 && containsPlainTextToolCall(content)) {
        content = PLAIN_TEXT_TOOL_CALL_MESSAGE;
      }
      if (content && onToken) onToken(content);
      return {
        content,
        toolCalls
      };
    }

    // Parse SSE stream
    let fullContent = '';
    const toolCallAcc = new Map();
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const cancelStream = () => { reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancelStream, { once: true });

    try {
      while (true) {
        if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const parsed = JSON.parse(data);
            const delta = parsed.choices?.[0]?.delta;
            if (!delta) continue;
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              fullContent += delta.content;
              if (!deferFreeRouterToolOutput && onToken) {
                onToken(delta.content);
              }
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                const existing = toolCallAcc.get(idx) || { id: tc.id || `call_${idx}`, name: '', arguments: '' };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
                toolCallAcc.set(idx, existing);
              }
            }
          } catch (_) { /* Ignore malformed SSE keepalive chunks */ }
        }
      }
    } finally {
      signal?.removeEventListener('abort', cancelStream);
    }

    if (signal?.aborted) {
      throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
    }

    const toolCalls = Array.from(toolCallAcc.values()).map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: safeJsonParse(tc.arguments, {})
    }));

    if (deferFreeRouterToolOutput) {
      if (toolCalls.length === 0 && containsPlainTextToolCall(fullContent)) {
        fullContent = PLAIN_TEXT_TOOL_CALL_MESSAGE;
      }
      if (fullContent && onToken) onToken(fullContent);
    }

    return { content: fullContent, toolCalls };
  }

  async _chatOllama({
    baseUrl,
    apiKey,
    model,
    messages,
    tools,
    temperature,
    maxTokens,
    topP,
    frequencyPenalty,
    presencePenalty,
    contextLength,
    topK,
    repeatPenalty,
    stream,
    signal,
    onToken
  }) {
    const options = {
      temperature,
      num_predict: maxTokens,
      num_ctx: contextLength,
      top_p: topP,
      top_k: topK,
      repeat_penalty: repeatPenalty,
      repeat_last_n: 64,
      frequency_penalty: frequencyPenalty,
      presence_penalty: presencePenalty
    };
    for (const [key, value] of Object.entries(options)) {
      if (!Number.isFinite(value)) delete options[key];
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const nativeBaseUrl = baseUrl.replace(/\/v1$/i, '');
    let res;
    try {
      res = await fetch(`${nativeBaseUrl}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: normalizeOllamaMessages(messages),
          tools: tools.length > 0 ? tools : undefined,
          options,
          // Avoid unloading a local model after every request. This greatly
          // improves first-token latency for Ollama-backed chat models.
          keep_alive: '10m',
          stream: Boolean(stream)
        }),
        signal
      });
    } catch (err) {
      throw toOllamaConnectionError(err, signal);
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama request failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    if (!stream) {
      const json = await res.json();
      const message = json.message || {};
      const content = message.content || '';
      if (content && onToken) onToken(content);
      return {
        content,
        toolCalls: normalizeOpenAIToolCalls(message.tool_calls),
        doneReason: json.done_reason
      };
    }

    let fullContent = '';
    let toolCalls = [];
    let doneReason;
    let buffer = '';
    const cancelStream = () => { reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancelStream, { once: true });
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Ollama returned an invalid streaming response: ${err.message}`);
      }
      const message = event.message || {};
      if (typeof event.done_reason === 'string') doneReason = event.done_reason;
      if (typeof message.content === 'string' && message.content.length > 0) {
        fullContent += message.content;
        if (onToken) onToken(message.content);
      }
      if (Array.isArray(message.tool_calls)) {
        toolCalls = normalizeOpenAIToolCalls(message.tool_calls);
      }
    };

    try {
      while (true) {
        if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) consumeLine(line);
      }
      if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
      buffer += decoder.decode();
      if (buffer.trim()) consumeLine(buffer);
    } finally {
      signal?.removeEventListener('abort', cancelStream);
    }

    return { content: fullContent, toolCalls, doneReason };
  }

  async _chatAnthropic({
    baseUrl,
    apiKey,
    model,
    messages,
    tools,
    temperature,
    maxTokens,
    topP,
    stream,
    signal,
    onToken
  }) {
    const systemMsg = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const chatMsgs = [];
    for (const message of messages) {
      if (message.role === 'system') continue;
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        const content = [];
        if (message.content) content.push({ type: 'text', text: message.content });
        for (const toolCall of message.tool_calls) {
          content.push({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.function?.name || '',
            input: safeJsonParse(toolCall.function?.arguments, {})
          });
        }
        chatMsgs.push({ role: 'assistant', content });
      } else if (message.role === 'tool') {
        const result = {
          type: 'tool_result',
          tool_use_id: message.tool_call_id,
          content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
        };
        const previous = chatMsgs[chatMsgs.length - 1];
        if (
          previous?.role === 'user' &&
          Array.isArray(previous.content) &&
          previous.content.every((block) => block.type === 'tool_result')
        ) {
          previous.content.push(result);
        } else {
          chatMsgs.push({ role: 'user', content: [result] });
        }
      } else {
        chatMsgs.push({ role: message.role, content: toAnthropicContent(message.content) });
      }
    }

    const body = {
      model,
      max_tokens: maxTokens,
      messages: chatMsgs,
      stream: Boolean(stream)
    };
    if (topP !== undefined) body.top_p = topP;
    else body.temperature = temperature;
    if (systemMsg) body.system = systemMsg;
    if (tools && tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters
      }));
    }

    const res = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body),
      signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic request failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    if (!stream) {
      const json = await res.json();
      let content = '';
      const toolCalls = [];
      for (const block of json.content || []) {
        if (block.type === 'text') content += block.text;
        if (block.type === 'tool_use') {
          toolCalls.push({ id: block.id, name: block.name, arguments: block.input || {} });
        }
      }
      if (content && onToken) onToken(content);
      return { content, toolCalls };
    }

    let fullContent = '';
    const toolCalls = [];
    let currentTool = null;
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const cancelStream = () => { reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancelStream, { once: true });
    let buffer = '';
    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const data = trimmed.slice(5).trim();
      try {
        const evt = JSON.parse(data);
        if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
          currentTool = {
            id: evt.content_block.id,
            name: evt.content_block.name,
            rawJson: ''
          };
        } else if (evt.type === 'content_block_delta') {
          if (evt.delta?.type === 'text_delta' && evt.delta.text) {
            fullContent += evt.delta.text;
            if (onToken) onToken(evt.delta.text);
          } else if (evt.delta?.type === 'input_json_delta' && currentTool) {
            currentTool.rawJson += evt.delta.partial_json || '';
          }
        } else if (evt.type === 'content_block_stop' && currentTool) {
          toolCalls.push({
            id: currentTool.id,
            name: currentTool.name,
            arguments: safeJsonParse(currentTool.rawJson, {})
          });
          currentTool = null;
        }
      } catch (_) {
        // Ignore partial SSE lines.
      }
    };

    try {
      while (true) {
        if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) consumeLine(line);
      }
      if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
      buffer += decoder.decode();
      if (buffer.trim()) consumeLine(buffer);
    } finally {
      signal?.removeEventListener('abort', cancelStream);
    }

    return { content: fullContent, toolCalls };
  }

  async _chatGemini({
    baseUrl,
    apiKey,
    model,
    messages,
    tools,
    temperature,
    maxTokens,
    topP,
    frequencyPenalty,
    presencePenalty,
    signal,
    onToken
  }) {
    const systemMsg = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const contents = [];
    const toolNames = new Map();
    let lastWasToolResponse = false;
    for (const message of messages) {
      if (message.role === 'system') continue;
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        const parts = [];
        if (message.content) parts.push({ text: message.content });
        for (const toolCall of message.tool_calls) {
          const name = toolCall.function?.name || '';
          toolNames.set(toolCall.id, name);
          const part = {
            functionCall: {
              name,
              args: safeJsonParse(toolCall.function?.arguments, {})
            }
          };
          const thoughtSignature = toolCall.thoughtSignature || toolCall.thought_signature;
          if (thoughtSignature) part.thoughtSignature = thoughtSignature;
          parts.push(part);
        }
        contents.push({ role: 'model', parts });
        lastWasToolResponse = false;
      } else if (message.role === 'tool') {
        const name = toolNames.get(message.tool_call_id) || '';
        const part = {
          functionResponse: {
            name,
            response: {
              result: typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
            }
          }
        };
        const previous = contents[contents.length - 1];
        if (lastWasToolResponse && previous?.role === 'user') {
          previous.parts.push(part);
        } else {
          contents.push({ role: 'user', parts: [part] });
        }
        lastWasToolResponse = true;
      } else {
        contents.push({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: toGeminiParts(message.content)
        });
        lastWasToolResponse = false;
      }
    }

    const body = {
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens
      }
    };
    if (topP !== undefined) body.generationConfig.topP = topP;
    if (frequencyPenalty !== undefined) body.generationConfig.frequencyPenalty = frequencyPenalty;
    if (presencePenalty !== undefined) body.generationConfig.presencePenalty = presencePenalty;
    if (systemMsg) {
      body.systemInstruction = { parts: [{ text: systemMsg }] };
    }
    if (tools && tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.function.name,
            description: t.function.description,
            parameters: t.function.parameters
          }))
        }
      ];
    }

    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini request failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
    const json = await res.json();
    if (signal?.aborted) throw Object.assign(new Error('Generation stopped.'), { name: 'AbortError' });
    const parts = json.candidates?.[0]?.content?.parts || [];
    let content = '';
    const toolCalls = [];
    for (const part of parts) {
      if (part.text) content += part.text;
      if (part.functionCall) {
        const call = {
          id: `call_${Date.now()}_${toolCalls.length}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args || {}
        };
        const thoughtSignature = part.thoughtSignature || part.thought_signature;
        if (thoughtSignature) call.thoughtSignature = thoughtSignature;
        toolCalls.push(call);
      }
    }
    if (content && onToken) onToken(content);
    return { content, toolCalls };
  }

  async listModels(modelConfig, suppliedApiKey = '', role = 'chat') {
    if (!modelConfig) throw new Error('No provider configured for model discovery.');
    const provider = modelConfig.provider || 'openai';
    const baseUrl = (modelConfig.apiBase || this._getDefaultBaseUrl(provider)).replace(/\/+$/, '');
    const providedKey = typeof suppliedApiKey === 'string' ? suppliedApiKey.trim() : '';
    const storedApiKey = providedKey
      ? ''
      : await this._secrets.getApiKey(modelConfig.secretKeyId);
    const apiKey = providedKey || storedApiKey?.trim() || '';
    if (modelConfig.requiresApiKey && !apiKey) {
      throw new Error(`Enter an API key for ${modelConfig.title || provider} before loading models.`);
    }

    let url;
    const headers = { 'Content-Type': 'application/json' };
    if (provider === 'anthropic') {
      url = `${baseUrl}/models?limit=1000&lifecycle=active`;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (provider === 'gemini') {
      url = `${baseUrl}/models`;
      headers['x-goog-api-key'] = apiKey;
    } else if (provider === 'ollama') {
      url = `${baseUrl.replace(/\/v1$/i, '')}/api/tags`;
    } else {
      url = `${baseUrl}/models`;
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    }

    const fetchCatalog = async (catalogUrl) => {
      const response = await fetch(catalogUrl, { method: 'GET', headers });
      if (!response.ok) {
        const responseText = await response.text().catch(() => '');
        throw new Error(
          `${provider} model list request failed (${response.status}): ${responseText.slice(0, 300)}`
        );
      }
      return await response.json();
    };

    let entries;
    if (provider === 'cohere') {
      const versionedBase = baseUrl.replace(/\/v2$/i, '/v1');
      const endpoints = ['chat', 'embed', 'rerank'];
      const catalogs = await Promise.all(endpoints.map(async (endpoint) => {
        try {
          const result = await fetchCatalog(
            `${versionedBase}/models?endpoint=${endpoint}&page_size=1000`
          );
          return (result.models || []).map((model) => ({ ...model, catalogRole: endpoint }));
        } catch (error) {
          if (endpoint === role && role !== 'chat') throw error;
          return [];
        }
      }));
      entries = catalogs.flat();
    } else {
      const result = await fetchCatalog(url);
      if (provider === 'anthropic') {
        entries = result.data;
      } else if (provider === 'gemini') {
        entries = result.models;
      } else if (provider === 'ollama') {
        entries = result.models;
      } else {
        entries = result.data || result.models;
      }
    }

    if (!Array.isArray(entries)) {
      throw new Error(`${provider} returned an unsupported model list response.`);
    }

    const chatRoles = ['chat', 'autocomplete', 'edit', 'apply'];
    const modelsById = new Map();
    for (const entry of entries) {
      const id = provider === 'gemini'
        ? entry.baseModelId || String(entry.name || '').replace(/^models\//, '')
        : entry.id || entry.name;
      if (typeof id !== 'string' || !id) continue;

      let roles;
      if (provider === 'gemini') {
        const methods = entry.supportedGenerationMethods || [];
        roles = [];
        if (methods.includes('generateContent')) roles.push(...chatRoles);
        if (methods.includes('embedContent')) roles.push('embed');
      } else if (provider === 'cohere') {
        roles = entry.catalogRole === 'embed'
          ? ['embed']
          : entry.catalogRole === 'rerank'
            ? ['rerank']
            : chatRoles;
      } else if (provider === 'voyage' || provider === 'jina') {
        roles = /embed/i.test(id) ? ['embed'] : /rerank/i.test(id) ? ['rerank'] : chatRoles;
      } else if (provider === 'ollama' && /embed/i.test(id)) {
        roles = ['embed'];
      } else if (provider === 'openai' && /^(text-embedding|.*rerank)/i.test(id)) {
        roles = /^text-embedding/i.test(id) ? ['embed'] : ['rerank'];
      } else {
        roles = chatRoles;
      }

      if (roles.length === 0) continue;
      const model = modelsById.get(id) || {
        id,
        label: entry.display_name || entry.displayName || entry.name || entry.id || id,
        roles: []
      };
      model.roles = [...new Set([...model.roles, ...roles])];
      modelsById.set(id, model);
    }

    const allModels = [...modelsById.values()];
    const filtered = role ? allModels.filter((model) => model.roles.includes(role)) : allModels;
    return filtered.slice(0, 1000);
  }

  /**
   * Generate embeddings using the configured Embed model.
   * @param {Object} modelConfig
   * @param {string[]} texts
   * @returns {Promise<number[][]>}
   */
  async embedTexts(modelConfig, texts, suppliedApiKey = '') {
    if (!modelConfig || !Array.isArray(texts) || texts.length === 0) return [];
    const apiKey = await this._resolveApiKey(modelConfig, suppliedApiKey);
    const provider = modelConfig.provider || 'openai';
    const baseUrl = (modelConfig.apiBase || this._getDefaultBaseUrl(provider)).replace(/\/+$/, '');

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    let endpoint;
    let body;
    if (provider === 'cohere') {
      endpoint = /\/embed$/i.test(baseUrl) ? baseUrl : `${baseUrl}/embed`;
      body = { model: modelConfig.model, texts, input_type: 'search_document' };
    } else if (provider === 'jina') {
      endpoint = /\/embeddings$/i.test(baseUrl) ? baseUrl : `${baseUrl}/embeddings`;
      body = { model: modelConfig.model, input: texts };
    } else if (provider === 'voyage') {
      endpoint = /\/embeddings$/i.test(baseUrl) ? baseUrl : `${baseUrl}/embeddings`;
      body = { model: modelConfig.model, input: texts, input_type: 'document' };
    } else if (provider === 'ollama') {
      endpoint = `${baseUrl.replace(/\/v1$/i, '')}/api/embed`;
      body = { model: modelConfig.model, input: texts };
    } else {
      endpoint = /\/embeddings$/i.test(baseUrl) ? baseUrl : `${baseUrl}/embeddings`;
      body = { model: modelConfig.model, input: texts };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Embeddings request failed (${res.status}): ${errText.slice(0, 300)}`);
    }
    const json = await res.json();
    if (provider === 'cohere') {
      const vectors = json.embeddings?.float || json.embeddings;
      return Array.isArray(vectors) ? vectors : [];
    }
    if (provider === 'ollama') {
      return Array.isArray(json.embeddings) ? json.embeddings : [];
    }
    return (json.data || []).map((d) => d.embedding).filter(Array.isArray);
  }

  /**
   * Rerank documents using a configured Rerank model.
   * @param {Object} modelConfig
   * @param {string} query
   * @param {string[]} documents
   * @param {number} [topK]
   * @returns {Promise<Array<{ index: number, score: number, document: string }>>}
   */
  async rerankTexts(modelConfig, query, documents, topK, suppliedApiKey = '') {
    if (!modelConfig || !Array.isArray(documents) || documents.length === 0) return [];
    const apiKey = await this._resolveApiKey(modelConfig, suppliedApiKey);
    const provider = modelConfig.provider || 'custom';
    const baseUrl = (modelConfig.apiBase || this._getDefaultBaseUrl(provider)).replace(/\/+$/, '');
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    };

    const body = {
      model: modelConfig.model,
      query,
      documents
    };
    if (Number.isInteger(topK) && topK > 0) {
      body[provider === 'cohere' || provider === 'jina' ? 'top_n' : 'top_k'] = topK;
    }
    let endpoint;
    if (/\/rerank$/i.test(baseUrl)) {
      endpoint = baseUrl;
    } else if (provider === 'cohere') {
      endpoint = `${baseUrl}/rerank`;
    } else if (provider === 'jina') {
      endpoint = `${baseUrl}/rerank`;
    } else {
      endpoint = `${baseUrl}/rerank`;
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Rerank request failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    const json = await res.json();
    const rawResults = Array.isArray(json.results)
      ? json.results
      : Array.isArray(json.data)
        ? json.data
        : [];
    return rawResults
      .map((result) => ({
        index: Number(result.index),
        score: Number(result.relevance_score ?? result.score ?? 0),
        document: documents[Number(result.index)]
      }))
      .filter((result) => Number.isInteger(result.index) && result.document !== undefined)
      .sort((a, b) => b.score - a.score);
  }
}

function normalizeOpenAIToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls.map((tc, idx) => ({
    id: tc.id || `call_${idx}`,
    name: tc.function?.name || tc.name || '',
    arguments: safeJsonParse(tc.function?.arguments, {})
  }));
}

const PLAIN_TEXT_TOOL_CALL_MESSAGE =
  'The OpenRouter free model returned tool-call markup as text instead of calling the workspace tool. Choose a model with tool/function-calling support and try again.';

function containsPlainTextToolCall(content) {
  return typeof content === 'string' && /<tool_call>\s*[\s\S]{0,1000}?<arg_key>/i.test(content);
}

function toOllamaConnectionError(error, signal) {
  const causeCode = error.code || error.cause?.code;
  const connectionFailed =
    ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'ETIMEDOUT'].includes(causeCode) ||
    (error instanceof TypeError && error.message === 'fetch failed');
  if (!signal?.aborted && error.name !== 'AbortError' && connectionFailed) {
    return new Error(
      'Ollama is unavailable. Start Ollama and verify the API Base URL in Models settings.'
    );
  }
  return error;
}

function normalizeOllamaMessages(messages) {
  const toolNames = new Map();
  return messages.map((message) => {
    if (message.role === 'tool') {
      const { tool_call_id: toolCallId, ...toolMessage } = message;
      const toolName = toolNames.get(toolCallId);
      return toolName ? { ...toolMessage, tool_name: toolName } : toolMessage;
    }

    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      const toolCalls = message.tool_calls.map((toolCall) => {
        toolNames.set(toolCall.id, toolCall.function?.name || '');
        return {
          ...toolCall,
          function: {
            ...toolCall.function,
            arguments: safeJsonParse(toolCall.function?.arguments, {})
          }
        };
      });
      return { ...message, tool_calls: toolCalls };
    }

    if (Array.isArray(message.content)) {
      const text = message.content
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
      const images = message.content
        .filter((part) => part.type === 'image' && typeof part.data === 'string')
        .map((part) => part.data);
      return { ...message, content: text, ...(images.length > 0 ? { images } : {}) };
    }

    return message;
  });
}

function toOpenAIContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (part.type === 'image') {
      return {
        type: 'image_url',
        image_url: { url: `data:${part.mimeType};base64,${part.data}`, detail: 'auto' }
      };
    }
    return { type: 'text', text: typeof part.text === 'string' ? part.text : '' };
  });
}

function toAnthropicContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (part.type === 'image') {
      return {
        type: 'image',
        source: { type: 'base64', media_type: part.mimeType, data: part.data }
      };
    }
    return { type: 'text', text: typeof part.text === 'string' ? part.text : '' };
  });
}

function toGeminiParts(content) {
  if (!Array.isArray(content)) {
    return [{ text: typeof content === 'string' ? content : JSON.stringify(content) }];
  }
  return content.map((part) => part.type === 'image'
    ? { inlineData: { mimeType: part.mimeType, data: part.data } }
    : { text: typeof part.text === 'string' ? part.text : '' });
}

function safeJsonParse(str, fallback) {
  if (typeof str === 'object' && str !== null) return str;
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

export { LLMClient, safeJsonParse };
