import { randomUUID } from 'node:crypto';
import type { ProviderKind } from '../shared/contracts';
import type { CliBinaryProbe, CliToolProbe } from '../shared/ipc';
import {
  CLI_PROVIDERS,
  isCliProvider,
  isRecord,
  isSafeCliOptionValue,
  resolveBinaryPath,
  runCommandQuiet,
  type CliApprovalRequest,
  type ProviderAdapter,
  type ProviderMessage,
  type ProviderToolCallItem,
  type ProviderToolDef,
  type ProviderTurnEvent,
  type ProviderTurnInput,
  type RealProviderAdapterConfig,
} from './cli-types';
import { createCodexCliAdapter } from './cli-codex';
import { createAgyCliAdapter } from './cli-agy';
import { createClaudeCliAdapter } from './cli-claude';
import { createOpenCodeCliAdapter, isValidOpenCodeModel } from './cli-opencode';

export { CLI_PROVIDERS, isCliProvider, isSafeCliOptionValue };
export type {
  CliApprovalRequest,
  ProviderAdapter,
  ProviderMessage,
  ProviderToolCallItem,
  ProviderToolDef,
  ProviderTurnEvent,
  ProviderTurnInput,
  RealProviderAdapterConfig,
};

export class ProviderConfigError extends Error {
  readonly provider: ProviderKind;

  constructor(provider: ProviderKind, message?: string) {
    super(
      message ??
        `Missing API key for ${provider}. Configure it in Settings → Providers.`,
    );
    this.name = 'ProviderConfigError';
    this.provider = provider;
  }
}

export function getDefaultProviderBaseUrl(provider: ProviderKind): string | undefined {
  switch (provider) {
    case 'anthropic':
      return 'https://api.anthropic.com';
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com';
    case 'openai-compatible':
      return 'http://127.0.0.1:11434/v1';
    default:
      return undefined;
  }
}

/**
 * Parses a provider baseUrl into its strict origin (`scheme://host[:port]`).
 * Returns null for invalid URLs, non-http(s) schemes, or URLs with embedded credentials.
 */
export function parseTrustedBaseUrlOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Resolves the trusted origin bound to a provider's saved credential.
 */
export function getBoundProviderOrigin(
  provider: ProviderKind,
  savedBaseUrl?: string,
): string | null {
  const effective = savedBaseUrl?.trim() || getDefaultProviderBaseUrl(provider);
  return parseTrustedBaseUrlOrigin(effective);
}

/**
 * Returns true ONLY when `candidateBaseUrl` resolves to the exact same origin
 * (`scheme://host[:port]`) as the trusted baseUrl bound to a stored credential.
 */
export function isBaseUrlOriginBound(
  provider: ProviderKind,
  candidateBaseUrl: string | undefined,
  savedBaseUrl?: string,
): boolean {
  const boundOrigin = getBoundProviderOrigin(provider, savedBaseUrl);
  if (!boundOrigin) return false;
  const effectiveCandidate = candidateBaseUrl?.trim() || getDefaultProviderBaseUrl(provider);
  const candidateOrigin = parseTrustedBaseUrlOrigin(effectiveCandidate);
  return candidateOrigin !== null && candidateOrigin === boundOrigin;
}

export function resolveProviderTestInput(
  saved: { apiKey?: string; baseUrl?: string; defaultModel?: string },
  input: { provider: ProviderKind; apiKey?: string; baseUrl?: string; model?: string },
):
  | { ok: true; resolved: { provider: ProviderKind; apiKey?: string; baseUrl?: string; model?: string } }
  | { ok: false; error: string } {
  if (isCliProvider(input.provider)) {
    return {
      ok: true,
      resolved: {
        provider: input.provider,
        model: input.model?.trim() || saved.defaultModel,
      },
    };
  }
  const explicitKey = input.apiKey?.trim();
  const requestedBaseUrl = input.baseUrl?.trim();
  if (requestedBaseUrl && !parseTrustedBaseUrlOrigin(requestedBaseUrl)) {
    return {
      ok: false,
      error: 'Invalid baseUrl: must be a valid http(s) URL without embedded credentials.',
    };
  }
  const originMatchesSaved =
    !requestedBaseUrl ||
    isBaseUrlOriginBound(input.provider, requestedBaseUrl, saved.baseUrl);
  if (!explicitKey && saved.apiKey && !originMatchesSaved) {
    return {
      ok: false,
      error:
        'Refused to test a different baseUrl origin using a stored API key. Provide an API key explicitly for this endpoint.',
    };
  }
  return {
    ok: true,
    resolved: {
      provider: input.provider,
      apiKey: explicitKey || (originMatchesSaved ? saved.apiKey : undefined),
      baseUrl: requestedBaseUrl || saved.baseUrl,
      model: input.model?.trim() || saved.defaultModel,
    },
  };
}

// ============================================================================
// Shared Helpers
// ============================================================================

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { _raw: trimmed };
  }
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  const trimmed = secret.trim();
  const baseValues: string[] = [];
  if (secret.length >= 4) baseValues.push(secret);
  if (trimmed.length >= 4 && trimmed !== secret) baseValues.push(trimmed);
  if (baseValues.length === 0) return text;

  const variants = new Set<string>();
  for (const val of baseValues) {
    variants.add(val);
    const encoded = encodeURIComponent(val);
    if (encoded && encoded !== val) {
      variants.add(encoded);
    }
  }

  let sanitized = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    sanitized = sanitized.split(variant).join('[REDACTED]');
  }
  return sanitized;
}

async function readHttpErrorMessage(res: Response, secretToRedact?: string): Promise<string> {
  let detail = `${res.status} ${res.statusText}`;
  try {
    const raw = await res.text();
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as {
          error?: { message?: string; type?: string; status?: string } | string;
          message?: string;
        };
        if (typeof parsed.error === 'string') {
          detail = parsed.error;
        } else if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
          detail = parsed.error.message;
        } else if (parsed.message) {
          detail = parsed.message;
        } else {
          detail = raw.slice(0, 400);
        }
      } catch {
        detail = raw.slice(0, 400);
      }
    }
  } catch {
    // Keep status text fallback
  }
  return redactSecret(detail, secretToRedact);
}

interface SseEvent {
  event?: string;
  data: string;
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return null;
    }
    const evt: SseEvent = {
      event: eventName,
      data: dataLines.join('\n'),
    };
    eventName = undefined;
    dataLines = [];
    return evt;
  };

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line === '') {
          const evt = flushEvent();
          if (evt) yield evt;
        } else if (line.startsWith(':')) {
          // SSE comment / keepalive
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }

        newlineIdx = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      const trailingLines = buffer.split(/\r?\n/);
      for (const line of trailingLines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
      }
    }

    const finalEvt = flushEvent();
    if (finalEvt && !signal.aborted) {
      yield finalEvt;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed
    }
  }
}

// ============================================================================
// 1. Anthropic Messages API Adapter
// ============================================================================

function toAnthropicMessages(
  messages: ProviderMessage[],
): Array<{ role: 'user' | 'assistant'; content: unknown }> {
  const out: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  const pushBlock = (role: 'user' | 'assistant', block: Record<string, unknown>) => {
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(block);
    } else {
      out.push({ role, content: [block] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      pushBlock('user', { type: 'text', text: msg.content || ' ' });
    } else if (msg.role === 'tool') {
      pushBlock('user', {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: msg.content,
        ...(msg.isError ? { is_error: true } : {}),
      });
    } else if (msg.role === 'assistant') {
      if (msg.content) {
        pushBlock('assistant', { type: 'text', text: msg.content });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          pushBlock('assistant', {
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.input,
          });
        }
      } else if (!msg.content) {
        pushBlock('assistant', { type: 'text', text: ' ' });
      }
    }
  }

  if (out.length === 0 || out[0].role !== 'user') {
    out.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  }

  return out;
}

function createAnthropicAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) {
    throw new ProviderConfigError(
      'anthropic',
      'Missing API key for anthropic. Configure it in Settings → Providers.',
    );
  }
  const model = config.model.trim() || 'claude-sonnet-4-5';
  const rawBase = stripTrailingSlash(config.baseUrl?.trim() || 'https://api.anthropic.com');
  const endpoint = rawBase.endsWith('/v1/messages')
    ? rawBase
    : rawBase.endsWith('/v1')
      ? `${rawBase}/messages`
      : `${rawBase}/v1/messages`;

  return {
    provider: 'anthropic',
    model,
    async *runTurn(input, signal) {
      const payload: Record<string, unknown> = {
        model,
        max_tokens: input.maxTokens ?? 4096,
        stream: true,
        system: input.systemPrompt,
        messages: toAnthropicMessages(input.messages),
      };

      if (input.temperature !== undefined) {
        payload.temperature = input.temperature;
      }

      if (input.tools.length > 0) {
        payload.tools = input.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }));
      }

      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'error', message: `Anthropic request failed: ${redactSecret(msg, apiKey)}`, retryable: true };
        return;
      }

      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        yield {
          type: 'error',
          message: `Anthropic API error (${res.status}): ${detail}`,
          code: String(res.status),
          retryable: res.status === 429 || res.status >= 500,
        };
        return;
      }

      if (!res.body) {
        yield { type: 'error', message: 'Anthropic API returned an empty response body.' };
        return;
      }

      let inputTokens = 0;
      let outputTokens = 0;
      let stopReason: string | undefined;
      let sawDone = false;

      const activeToolBlocks = new Map<
        number,
        { id: string; name: string; jsonParts: string[]; fallbackInput?: Record<string, unknown> }
      >();

      try {
        for await (const sse of parseSseStream(res.body, signal)) {
          if (signal.aborted) return;
          if (!sse.data || sse.data === '[DONE]') continue;

          let parsed: Record<string, unknown>;
          try {
            const raw = JSON.parse(sse.data) as unknown;
            if (!isRecord(raw)) continue;
            parsed = raw;
          } catch {
            continue;
          }

          const evtType = typeof parsed.type === 'string' ? parsed.type : sse.event;

          if (evtType === 'message_start' && isRecord(parsed.message)) {
            const usage = isRecord(parsed.message.usage) ? parsed.message.usage : null;
            if (usage) {
              inputTokens =
                (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) +
                (typeof usage.cache_creation_input_tokens === 'number'
                  ? usage.cache_creation_input_tokens
                  : 0) +
                (typeof usage.cache_read_input_tokens === 'number'
                  ? usage.cache_read_input_tokens
                  : 0);
              outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
            }
          } else if (evtType === 'content_block_start' && isRecord(parsed.content_block)) {
            const idx = typeof parsed.index === 'number' ? parsed.index : 0;
            const block = parsed.content_block;
            if (block.type === 'tool_use') {
              activeToolBlocks.set(idx, {
                id: typeof block.id === 'string' ? block.id : randomUUID(),
                name: typeof block.name === 'string' ? block.name : '',
                jsonParts: [],
                fallbackInput: isRecord(block.input) ? block.input : undefined,
              });
            }
          } else if (evtType === 'content_block_delta' && isRecord(parsed.delta)) {
            const idx = typeof parsed.index === 'number' ? parsed.index : 0;
            const delta = parsed.delta;
            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              yield { type: 'text_delta', text: delta.text };
            } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              yield { type: 'thinking', text: delta.thinking };
            } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
              const active = activeToolBlocks.get(idx);
              if (active) {
                active.jsonParts.push(delta.partial_json);
              }
            }
          } else if (evtType === 'content_block_stop') {
            const idx = typeof parsed.index === 'number' ? parsed.index : 0;
            const active = activeToolBlocks.get(idx);
            if (active) {
              activeToolBlocks.delete(idx);
              const joined = active.jsonParts.join('');
              const inputObj = joined.trim()
                ? safeJsonParseObject(joined)
                : (active.fallbackInput ?? {});
              yield {
                type: 'tool_call',
                id: active.id,
                name: active.name,
                input: inputObj,
              };
            }
          } else if (evtType === 'message_delta') {
            if (isRecord(parsed.delta) && typeof parsed.delta.stop_reason === 'string') {
              stopReason = parsed.delta.stop_reason;
            }
            if (isRecord(parsed.usage)) {
              if (typeof parsed.usage.output_tokens === 'number') {
                outputTokens = parsed.usage.output_tokens;
              }
              if (typeof parsed.usage.input_tokens === 'number' && inputTokens === 0) {
                inputTokens = parsed.usage.input_tokens;
              }
              yield {
                type: 'usage',
                usage: { inputTokens, outputTokens },
              };
            }
          } else if (evtType === 'message_stop') {
            sawDone = true;
            yield { type: 'done', stopReason };
          } else if (evtType === 'error') {
            const errObj = isRecord(parsed.error) ? parsed.error : null;
            const errMsg =
              (errObj && typeof errObj.message === 'string' ? errObj.message : null) ??
              'Anthropic stream returned an error';
            yield {
              type: 'error',
              message: redactSecret(errMsg, apiKey),
              code: errObj && typeof errObj.type === 'string' ? errObj.type : undefined,
            };
            return;
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'error', message: `Anthropic stream error: ${redactSecret(msg, apiKey)}` };
        return;
      }

      if (!signal.aborted && !sawDone) {
        // Flush any unfinished tool blocks if stream closed early
        for (const active of activeToolBlocks.values()) {
          const joined = active.jsonParts.join('');
          yield {
            type: 'tool_call',
            id: active.id,
            name: active.name,
            input: joined.trim() ? safeJsonParseObject(joined) : (active.fallbackInput ?? {}),
          };
        }
        yield { type: 'done', stopReason };
      }
    },
  };
}

// ============================================================================
// 2. OpenAI & OpenAI-Compatible Chat Completions API Adapter
// ============================================================================

function toOpenAiMessages(
  systemPrompt: string,
  messages: ProviderMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt });
  }
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content || (msg.toolCalls && msg.toolCalls.length > 0 ? null : ''),
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.input ?? {}),
          },
        }));
      }
      out.push(entry);
    } else if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        name: msg.toolName,
        content: msg.content,
      });
    }
  }
  return out;
}

function createOpenAiAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const isOfficial = config.provider === 'openai';
  const apiKey = config.apiKey?.trim();
  if (isOfficial && !apiKey) {
    throw new ProviderConfigError(
      'openai',
      'Missing API key for openai. Configure it in Settings → Providers.',
    );
  }

  const defaultBase = isOfficial ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434/v1';
  const rawBase = stripTrailingSlash(config.baseUrl?.trim() || defaultBase);
  const endpoint = rawBase.endsWith('/chat/completions')
    ? rawBase
    : `${rawBase}/chat/completions`;
  const model = config.model.trim() || (isOfficial ? 'gpt-4o' : '');

  if (!model) {
    throw new ProviderConfigError(
      config.provider,
      `Missing model name for ${config.provider}. Configure a model in agent or provider settings.`,
    );
  }

  return {
    provider: config.provider,
    model,
    async *runTurn(input, signal) {
      const makeBody = (includeStreamOptions: boolean): Record<string, unknown> => {
        const body: Record<string, unknown> = {
          model,
          stream: true,
          messages: toOpenAiMessages(input.systemPrompt, input.messages),
        };
        if (includeStreamOptions) {
          body.stream_options = { include_usage: true };
        }
        if (input.maxTokens !== undefined) {
          body.max_tokens = input.maxTokens;
        }
        if (input.temperature !== undefined) {
          body.temperature = input.temperature;
        }
        if (input.tools.length > 0) {
          body.tools = input.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }));
        }
        return body;
      };

      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(makeBody(true)),
          signal,
        });
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield {
          type: 'error',
          message: `${config.provider} request failed (${endpoint}): ${redactSecret(msg, apiKey)}`,
          retryable: true,
        };
        return;
      }

      // Some older OpenAI-compatible servers reject stream_options with 400; retry once without it.
      if (!isOfficial && res.status === 400) {
        const errText = await readHttpErrorMessage(res, apiKey);
        if (/stream_options|include_usage/i.test(errText)) {
          try {
            res = await fetch(endpoint, {
              method: 'POST',
              headers,
              body: JSON.stringify(makeBody(false)),
              signal,
            });
          } catch (err) {
            if (signal.aborted) return;
            const msg = err instanceof Error ? err.message : String(err);
            yield {
              type: 'error',
              message: `${config.provider} request failed: ${redactSecret(msg, apiKey)}`,
              retryable: true,
            };
            return;
          }
        } else {
          yield {
            type: 'error',
            message: `${config.provider} API error (400): ${errText}`,
            code: '400',
          };
          return;
        }
      }

      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        yield {
          type: 'error',
          message: `${config.provider} API error (${res.status}): ${detail}`,
          code: String(res.status),
          retryable: res.status === 429 || res.status >= 500,
        };
        return;
      }

      const contentType = res.headers.get('content-type') ?? '';
      // Fallback for non-streaming JSON responses from some OpenAI-compatible gateways.
      if (contentType.includes('application/json')) {
        try {
          const json = (await res.json()) as Record<string, unknown>;
          const choices = Array.isArray(json.choices) ? json.choices : [];
          const first = isRecord(choices[0]) ? choices[0] : null;
          const message = first && isRecord(first.message) ? first.message : null;
          if (message) {
            if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
              yield { type: 'thinking', text: message.reasoning_content };
            }
            if (typeof message.content === 'string' && message.content) {
              yield { type: 'text_delta', text: message.content };
            }
            if (Array.isArray(message.tool_calls)) {
              for (const tc of message.tool_calls) {
                if (!isRecord(tc) || !isRecord(tc.function)) continue;
                yield {
                  type: 'tool_call',
                  id: typeof tc.id === 'string' ? tc.id : randomUUID(),
                  name: typeof tc.function.name === 'string' ? tc.function.name : '',
                  input:
                    typeof tc.function.arguments === 'string'
                      ? safeJsonParseObject(tc.function.arguments)
                      : isRecord(tc.function.arguments)
                        ? tc.function.arguments
                        : {},
                };
              }
            }
          }
          if (isRecord(json.usage)) {
            yield {
              type: 'usage',
              usage: {
                inputTokens: typeof json.usage.prompt_tokens === 'number' ? json.usage.prompt_tokens : 0,
                outputTokens:
                  typeof json.usage.completion_tokens === 'number' ? json.usage.completion_tokens : 0,
              },
            };
          }
          yield {
            type: 'done',
            stopReason:
              first && typeof first.finish_reason === 'string' ? first.finish_reason : undefined,
          };
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          yield {
            type: 'error',
            message: `${config.provider} response parse error: ${redactSecret(msg, apiKey)}`,
          };
          return;
        }
      }

      if (!res.body) {
        yield { type: 'error', message: `${config.provider} API returned an empty response body.` };
        return;
      }

      const pendingTools = new Map<number, { id: string; name: string; argParts: string[] }>();
      let stopReason: string | undefined;

      const flushPendingTools = function* (): Generator<ProviderTurnEvent> {
        const sorted = [...pendingTools.entries()].sort((a, b) => a[0] - b[0]);
        pendingTools.clear();
        for (const [, tc] of sorted) {
          if (!tc.name) continue;
          yield {
            type: 'tool_call',
            id: tc.id || randomUUID(),
            name: tc.name,
            input: safeJsonParseObject(tc.argParts.join('')),
          };
        }
      };

      try {
        for await (const sse of parseSseStream(res.body, signal)) {
          if (signal.aborted) return;
          const rawData = sse.data.trim();
          if (!rawData) continue;
          if (rawData === '[DONE]') {
            yield* flushPendingTools();
            yield { type: 'done', stopReason };
            return;
          }

          let chunk: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(rawData);
            if (!isRecord(parsed)) continue;
            chunk = parsed;
          } catch {
            continue;
          }

          if (isRecord(chunk.error)) {
            const errMsg =
              typeof chunk.error.message === 'string'
                ? chunk.error.message
                : 'Provider stream returned an error';
            yield { type: 'error', message: redactSecret(errMsg, apiKey) };
            return;
          }

          if (isRecord(chunk.usage)) {
            yield {
              type: 'usage',
              usage: {
                inputTokens:
                  typeof chunk.usage.prompt_tokens === 'number' ? chunk.usage.prompt_tokens : 0,
                outputTokens:
                  typeof chunk.usage.completion_tokens === 'number'
                    ? chunk.usage.completion_tokens
                    : 0,
              },
            };
          }

          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          const choice = isRecord(choices[0]) ? choices[0] : null;
          if (!choice) continue;

          if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
            stopReason = choice.finish_reason;
          }

          const delta = isRecord(choice.delta) ? choice.delta : null;
          if (!delta) continue;

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            yield { type: 'thinking', text: delta.reasoning_content };
          } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
            yield { type: 'thinking', text: delta.reasoning };
          }

          if (typeof delta.content === 'string' && delta.content) {
            yield { type: 'text_delta', text: delta.content };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tcDelta of delta.tool_calls) {
              if (!isRecord(tcDelta)) continue;
              const idx = typeof tcDelta.index === 'number' ? tcDelta.index : 0;
              let acc = pendingTools.get(idx);
              if (!acc) {
                acc = { id: randomUUID(), name: '', argParts: [] };
                pendingTools.set(idx, acc);
              }
              if (typeof tcDelta.id === 'string' && tcDelta.id) {
                acc.id = tcDelta.id;
              }
              if (isRecord(tcDelta.function)) {
                if (typeof tcDelta.function.name === 'string' && tcDelta.function.name) {
                  acc.name += tcDelta.function.name;
                }
                if (typeof tcDelta.function.arguments === 'string') {
                  acc.argParts.push(tcDelta.function.arguments);
                }
              }
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield {
          type: 'error',
          message: `${config.provider} stream error: ${redactSecret(msg, apiKey)}`,
        };
        return;
      }

      if (!signal.aborted) {
        yield* flushPendingTools();
        yield { type: 'done', stopReason };
      }
    },
  };
}

// ============================================================================
// 3. Google Gemini streamGenerateContent?alt=sse Adapter
// ============================================================================

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties' || k === 'default') continue;
    if (k === 'properties' && isRecord(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function toGeminiContents(
  messages: ProviderMessage[],
): Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> {
  const out: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  const pushPart = (role: 'user' | 'model', part: Record<string, unknown>) => {
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(part);
    } else {
      out.push({ role, parts: [part] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      pushPart('user', { text: msg.content || ' ' });
    } else if (msg.role === 'assistant') {
      if (msg.content) {
        pushPart('model', { text: msg.content });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          pushPart('model', {
            functionCall: {
              name: tc.name,
              args: tc.input ?? {},
            },
          });
        }
      } else if (!msg.content) {
        pushPart('model', { text: ' ' });
      }
    } else if (msg.role === 'tool') {
      pushPart('user', {
        functionResponse: {
          name: msg.toolName,
          response: {
            result: msg.content,
            isError: Boolean(msg.isError),
          },
        },
      });
    }
  }

  if (out.length === 0) {
    out.push({ role: 'user', parts: [{ text: 'Continue.' }] });
  }

  return out;
}

function createGeminiAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) {
    throw new ProviderConfigError(
      'gemini',
      'Missing API key for gemini. Configure it in Settings → Providers.',
    );
  }

  const rawModel = config.model.trim() || 'gemini-2.5-flash';
  const normalizedModel = rawModel.replace(/^models\//, '');
  const baseUrl = stripTrailingSlash(
    config.baseUrl?.trim() || 'https://generativelanguage.googleapis.com',
  );
  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(
    normalizedModel,
  )}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

  return {
    provider: 'gemini',
    model: normalizedModel,
    async *runTurn(input, signal) {
      const payload: Record<string, unknown> = {
        contents: toGeminiContents(input.messages),
      };

      if (input.systemPrompt.trim()) {
        payload.systemInstruction = {
          parts: [{ text: input.systemPrompt }],
        };
      }

      if (input.tools.length > 0) {
        payload.tools = [
          {
            functionDeclarations: input.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: sanitizeGeminiSchema(t.inputSchema),
            })),
          },
        ];
      }

      const generationConfig: Record<string, unknown> = {};
      if (input.maxTokens !== undefined) {
        generationConfig.maxOutputTokens = input.maxTokens;
      }
      if (input.temperature !== undefined) {
        generationConfig.temperature = input.temperature;
      }
      if (Object.keys(generationConfig).length > 0) {
        payload.generationConfig = generationConfig;
      }

      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield {
          type: 'error',
          message: `Gemini request failed: ${redactSecret(msg, apiKey)}`,
          retryable: true,
        };
        return;
      }

      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        yield {
          type: 'error',
          message: `Gemini API error (${res.status}): ${detail}`,
          code: String(res.status),
          retryable: res.status === 429 || res.status >= 500,
        };
        return;
      }

      if (!res.body) {
        yield { type: 'error', message: 'Gemini API returned an empty response body.' };
        return;
      }

      let stopReason: string | undefined;

      try {
        for await (const sse of parseSseStream(res.body, signal)) {
          if (signal.aborted) return;
          const rawData = sse.data.trim();
          if (!rawData || rawData === '[DONE]') continue;

          let chunk: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(rawData);
            if (!isRecord(parsed)) continue;
            chunk = parsed;
          } catch {
            continue;
          }

          if (isRecord(chunk.error)) {
            const errMsg =
              typeof chunk.error.message === 'string'
                ? chunk.error.message
                : 'Gemini stream returned an error';
            yield { type: 'error', message: redactSecret(errMsg, apiKey) };
            return;
          }

          const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
          const candidate = isRecord(candidates[0]) ? candidates[0] : null;
          if (candidate) {
            if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
              stopReason = candidate.finishReason;
            }
            const content = isRecord(candidate.content) ? candidate.content : null;
            const parts = content && Array.isArray(content.parts) ? content.parts : [];
            for (const part of parts) {
              if (!isRecord(part)) continue;
              if (part.thought === true && typeof part.text === 'string' && part.text) {
                yield { type: 'thinking', text: part.text };
              } else if (typeof part.text === 'string' && part.text) {
                yield { type: 'text_delta', text: part.text };
              }
              if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
                yield {
                  type: 'tool_call',
                  id:
                    typeof part.functionCall.id === 'string' && part.functionCall.id
                      ? part.functionCall.id
                      : randomUUID(),
                  name: part.functionCall.name,
                  input: isRecord(part.functionCall.args) ? part.functionCall.args : {},
                };
              }
            }
          }

          if (isRecord(chunk.usageMetadata)) {
            const meta = chunk.usageMetadata;
            yield {
              type: 'usage',
              usage: {
                inputTokens:
                  typeof meta.promptTokenCount === 'number' ? meta.promptTokenCount : 0,
                outputTokens:
                  typeof meta.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : 0,
              },
            };
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'error', message: `Gemini stream error: ${redactSecret(msg, apiKey)}` };
        return;
      }

      if (!signal.aborted) {
        yield { type: 'done', stopReason };
      }
    },
  };
}

// ============================================================================
// 4. Factory, Connection Tester & CLI Probing
// ============================================================================

export function createRealProviderAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  switch (config.provider) {
    case 'anthropic':
      return createAnthropicAdapter(config);
    case 'openai':
    case 'openai-compatible':
      return createOpenAiAdapter(config);
    case 'gemini':
      return createGeminiAdapter(config);
    case 'codex-cli':
      return createCodexCliAdapter(config);
    case 'agy-cli':
      return createAgyCliAdapter(config);
    case 'claude-cli':
      return createClaudeCliAdapter(config);
    case 'opencode-cli':
      return createOpenCodeCliAdapter(config);
    default: {
      const exhaustive: never = config.provider;
      throw new ProviderConfigError(
        exhaustive,
        `Unsupported provider: ${String(config.provider)}`,
      );
    }
  }
}

type CliProviderKind = 'codex-cli' | 'agy-cli' | 'claude-cli' | 'opencode-cli';

interface CliProviderDescriptor {
  binary: string;
  protocol: NonNullable<CliBinaryProbe['protocol']>;
  protocolLabel: string;
}

const CLI_PROVIDER_DESCRIPTORS: Record<CliProviderKind, CliProviderDescriptor> = {
  'codex-cli': {
    binary: 'codex',
    protocol: 'json-rpc',
    protocolLabel: 'JSON-RPC app-server',
  },
  'agy-cli': {
    binary: 'agy',
    protocol: 'stream-json',
    protocolLabel: 'stream-json',
  },
  'claude-cli': {
    binary: 'claude',
    protocol: 'stream-json',
    protocolLabel: 'stream-json',
  },
  'opencode-cli': {
    binary: 'opencode',
    protocol: 'ndjson',
    protocolLabel: 'NDJSON',
  },
};

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

async function detectCodexAuthStatus(
  binPath: string,
): Promise<{ authenticated?: boolean; detail?: string }> {
  const status = await runCommandQuiet(binPath, ['login', 'status'], 4_000);
  const combined = stripAnsi(`${status.stdout}\n${status.stderr}`).trim();
  const firstLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  // Gracefully omit `authenticated` when an older/custom binary doesn't support `login status`.
  if (
    !status.ok &&
    /unrecognized subcommand|unknown command|unknown subcommand|unexpected argument|usage:/i.test(
      combined,
    )
  ) {
    return {};
  }

  if (status.ok) {
    if (/\bnot\s+logged\s+in\b/i.test(combined)) {
      return { authenticated: false, detail: firstLine };
    }
    return { authenticated: true, detail: firstLine };
  }

  if (/\bnot\s+logged\s+in\b|unauthenticated|login required/i.test(combined)) {
    return { authenticated: false, detail: firstLine };
  }

  return firstLine ? { detail: firstLine } : {};
}

async function detectAgyAuthStatus(
  binPath: string,
): Promise<{ authenticated?: boolean; detail?: string }> {
  const status = await runCommandQuiet(binPath, ['login', '--status'], 4_000);
  const combined = stripAnsi(`${status.stdout}\n${status.stderr}`).trim();
  const firstLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  // Gracefully omit `authenticated` when an older/custom binary doesn't support `login --status`.
  if (
    !status.ok &&
    /unrecognized (?:subcommand|flag|option)|unknown (?:command|subcommand|flag|option)|unexpected argument|usage:/i.test(
      combined,
    )
  ) {
    return {};
  }

  if (status.ok && !/\bnot\s+(?:signed|logged)\s+in\b/i.test(combined)) {
    return { authenticated: true, detail: firstLine };
  }

  return { authenticated: false, detail: firstLine };
}

async function detectOpenCodeAuthStatus(
  binPath: string,
): Promise<{ authenticated?: boolean; detail?: string }> {
  const status = await runCommandQuiet(binPath, ['auth', 'list'], 4_000);
  const cleanStdout = stripAnsi(status.stdout).trim();
  const cleanStderr = stripAnsi(status.stderr).trim();
  const combined = `${cleanStdout}\n${cleanStderr}`.trim();
  const firstCombinedLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  // Gracefully omit `authenticated` when an older/custom binary doesn't support `auth list`.
  if (
    !status.ok &&
    /unrecognized (?:subcommand|flag|option)|unknown (?:command|subcommand|flag|option)|unexpected argument|usage:/i.test(
      combined,
    )
  ) {
    return {};
  }

  if (!status.ok) {
    return { authenticated: false, detail: firstCombinedLine };
  }

  if (!cleanStdout) {
    return { authenticated: false };
  }

  const firstStdoutLine = cleanStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  if (
    /\bno\s+credentials\b|\b0\s+credentials\b|\bno\s+authenticated\b|\bnot\s+(?:logged|signed)\s+in\b|\bno\s+providers?\s+configured\b/i.test(
      cleanStdout,
    )
  ) {
    return { authenticated: false, detail: firstStdoutLine };
  }

  const credentialLines = cleanStdout
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[┌│└├┤┬┴┼─●•*\-\s]+/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => {
      if (!line) return false;
      if (
        /^credentials\b/i.test(line) &&
        !/\b(?:api|key|oauth|token|env|environment)\b/i.test(line)
      ) {
        return false;
      }
      if (/^\d+\s+credentials?$/i.test(line)) return false;
      if (/^(?:none|\(none\))$/i.test(line)) return false;
      return true;
    });

  if (credentialLines.length === 0) {
    return { authenticated: false, detail: firstStdoutLine };
  }

  const detail =
    credentialLines.length === 1
      ? credentialLines[0]
      : `${credentialLines.length} providers configured (${credentialLines[0]})`;
  return { authenticated: true, detail };
}

export async function testProviderConnection(input: {
  provider: ProviderKind;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}): Promise<{ ok: boolean; latencyMs?: number; message: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Connection check timed out')), 12_000);

  try {
    if (isCliProvider(input.provider)) {
      const requestedModel = input.model?.trim();
      if (requestedModel && !isSafeCliOptionValue(requestedModel)) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `Invalid CLI model override "${requestedModel}": must not start with '-' or contain whitespace or control characters.`,
        };
      }
      if (input.provider === 'opencode-cli' && requestedModel && !isValidOpenCodeModel(requestedModel)) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `Invalid OpenCode model "${requestedModel}": expected "provider/model" format (e.g. google/gemini-2.5-pro).`,
        };
      }
      const descriptor = CLI_PROVIDER_DESCRIPTORS[input.provider as CliProviderKind];
      const binPath = await resolveBinaryPath(descriptor.binary);
      if (!binPath) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `${descriptor.binary} CLI not found on PATH (${descriptor.protocolLabel}). Install ${descriptor.binary} to enable ${input.provider}.`,
        };
      }
      const ver = await runCommandQuiet(binPath, ['--version'], 5_000);
      const versionLine = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0]?.trim();
      if (!ver.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `${descriptor.binary} CLI found at ${binPath} but --version failed: ${versionLine || 'unknown error'}`,
        };
      }

      if (input.provider === 'codex-cli') {
        const auth = await detectCodexAuthStatus(binPath);
        const latencyMs = Date.now() - started;
        const versionText = versionLine || 'installed';
        if (auth.authenticated === false) {
          const hasEnvKey = Boolean(
            process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim(),
          );
          if (hasEnvKey) {
            return {
              ok: true,
              latencyMs,
              message: `${descriptor.binary} CLI ready via API key env · ${versionText} · ${binPath} · ${descriptor.protocolLabel}`,
            };
          }
          const detailText = auth.detail?.trim() ?? '';
          const codexHint = detailText
            ? /codex\s+login/i.test(detailText)
              ? detailText
              : `${detailText}; run \`codex login\``
            : 'run `codex login`';
          return {
            ok: false,
            latencyMs,
            message: `${descriptor.binary} CLI installed (${versionText} at ${binPath}, ${descriptor.protocolLabel}) but not authenticated (${codexHint}).`,
          };
        }
        const authSuffix = auth.detail ? ` · ${auth.detail}` : '';
        return {
          ok: true,
          latencyMs,
          message: `${descriptor.binary} CLI ready · ${versionText} · ${binPath} · ${descriptor.protocolLabel}${authSuffix}`,
        };
      }

      if (input.provider === 'agy-cli') {
        const auth = await detectAgyAuthStatus(binPath);
        const latencyMs = Date.now() - started;
        const versionText = versionLine || 'installed';
        if (auth.authenticated === false) {
          const authHint = auth.detail
            ? /agy\s+login/i.test(auth.detail)
              ? auth.detail
              : `${auth.detail}; run \`agy login\``
            : 'run `agy login`';
          return {
            ok: false,
            latencyMs,
            message: `${descriptor.binary} CLI installed (${versionText} at ${binPath}, ${descriptor.protocolLabel}) but not authenticated (${authHint}).`,
          };
        }
        const authSuffix = auth.detail ? ` · ${auth.detail}` : '';
        return {
          ok: true,
          latencyMs,
          message: `${descriptor.binary} CLI ready · ${versionText} · ${binPath} · ${descriptor.protocolLabel}${authSuffix}`,
        };
      }

      if (input.provider === 'opencode-cli') {
        const auth = await detectOpenCodeAuthStatus(binPath);
        const latencyMs = Date.now() - started;
        const versionText = versionLine || 'installed';
        if (auth.authenticated === false) {
          const authHint = auth.detail
            ? /opencode\s+auth\s+login/i.test(auth.detail)
              ? auth.detail
              : `${auth.detail}; run \`opencode auth login\``
            : 'run `opencode auth login`';
          return {
            ok: false,
            latencyMs,
            message: `${descriptor.binary} CLI installed (${versionText} at ${binPath}, ${descriptor.protocolLabel}) but not authenticated (${authHint}).`,
          };
        }
        const authSuffix = auth.detail ? ` · ${auth.detail}` : '';
        return {
          ok: true,
          latencyMs,
          message: `${descriptor.binary} CLI ready · ${versionText} · ${binPath} · ${descriptor.protocolLabel}${authSuffix}`,
        };
      }

      const latencyMs = Date.now() - started;
      const versionText = versionLine || 'installed';
      return {
        ok: true,
        latencyMs,
        message: `${descriptor.binary} CLI ready · ${versionText} · ${binPath} · ${descriptor.protocolLabel}`,
      };
    }

    const apiKey = input.apiKey?.trim();
    if (
      (input.provider === 'anthropic' || input.provider === 'openai' || input.provider === 'gemini') &&
      !apiKey
    ) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: `Missing API key for ${input.provider}. Configure it in Settings → Providers.`,
      };
    }

    if (input.provider === 'anthropic') {
      const rawBase = stripTrailingSlash(input.baseUrl?.trim() || 'https://api.anthropic.com');
      const url = rawBase.endsWith('/v1') ? `${rawBase}/models` : `${rawBase}/v1/models`;
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey!,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        return { ok: false, latencyMs, message: `Anthropic error (${res.status}): ${detail}` };
      }
      let countInfo = '';
      try {
        const body = (await res.json()) as { data?: unknown[] };
        if (Array.isArray(body.data)) {
          countInfo = ` (${body.data.length} models available)`;
        }
      } catch {
        // Ignore parse failures on OK response
      }
      return { ok: true, latencyMs, message: `Connected to Anthropic${countInfo}` };
    }

    if (input.provider === 'openai' || input.provider === 'openai-compatible') {
      const defaultBase =
        input.provider === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434/v1';
      const rawBase = stripTrailingSlash(input.baseUrl?.trim() || defaultBase).replace(
        /\/chat\/completions$/,
        '',
      );
      const url = `${rawBase}/models`;
      const headers: Record<string, string> = {};
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        return {
          ok: false,
          latencyMs,
          message: `${input.provider} error (${res.status}): ${detail}`,
        };
      }
      let countInfo = '';
      try {
        const body = (await res.json()) as { data?: unknown[] };
        if (Array.isArray(body.data)) {
          countInfo = ` (${body.data.length} models available)`;
        }
      } catch {
        // Ignore
      }
      return { ok: true, latencyMs, message: `Connected to ${rawBase}${countInfo}` };
    }

    if (input.provider === 'gemini') {
      const baseUrl = stripTrailingSlash(
        input.baseUrl?.trim() || 'https://generativelanguage.googleapis.com',
      );
      const url = `${baseUrl}/v1beta/models?pageSize=5&key=${encodeURIComponent(apiKey!)}`;
      const res = await fetch(url, { method: 'GET', signal: controller.signal });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res, apiKey);
        return { ok: false, latencyMs, message: `Gemini error (${res.status}): ${detail}` };
      }
      let countInfo = '';
      try {
        const body = (await res.json()) as { models?: unknown[] };
        if (Array.isArray(body.models)) {
          countInfo = ` (${body.models.length}+ models reachable)`;
        }
      } catch {
        // Ignore
      }
      return { ok: true, latencyMs, message: `Connected to Gemini${countInfo}` };
    }

    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: `Unsupported provider: ${String(input.provider)}`,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs,
      message: `Connection failed: ${redactSecret(rawMsg, input.apiKey)}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function parseGhAuthOutput(output: string): { authenticated: boolean; login?: string } {
  const lines = output.split(/\r?\n/);
  let currentLogin: string | undefined;
  let firstLogin: string | undefined;

  for (const line of lines) {
    const loginMatch = line.match(/Logged in to [^\s]+ account ([^\s(]+)/i);
    if (loginMatch) {
      currentLogin = loginMatch[1];
      if (!firstLogin) firstLogin = currentLogin;
      continue;
    }
    if (/Active account:\s*true/i.test(line) && currentLogin) {
      return { authenticated: true, login: currentLogin };
    }
  }

  if (firstLogin) {
    return { authenticated: true, login: firstLogin };
  }
  return { authenticated: false };
}

export async function probeInstalledClis(): Promise<CliToolProbe> {
  const probeSimple = async (
    binary: string,
  ): Promise<{ installed: boolean; path?: string; version?: string }> => {
    try {
      const binPath = await resolveBinaryPath(binary);
      if (!binPath) return { installed: false };
      const ver = await runCommandQuiet(binPath, ['--version'], 4_000);
      const line = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0]?.trim();
      return {
        installed: true,
        path: binPath,
        version: line || undefined,
      };
    } catch {
      return { installed: false };
    }
  };

  const probeAgentCli = async (
    binary: string,
    protocol: NonNullable<CliBinaryProbe['protocol']>,
    detectAuth?: (binPath: string) => Promise<{ authenticated?: boolean; detail?: string }>,
  ): Promise<CliBinaryProbe> => {
    const base = await probeSimple(binary);
    if (!base.installed || !base.path) {
      return { installed: false, protocol };
    }
    const result: CliBinaryProbe = {
      installed: true,
      path: base.path,
      version: base.version,
      protocol,
    };
    if (detectAuth) {
      try {
        const auth = await detectAuth(base.path);
        if (auth.authenticated !== undefined) {
          result.authenticated = auth.authenticated;
        }
        if (auth.detail) {
          result.detail = auth.detail;
        }
      } catch {
        // Gracefully omit authenticated if probe fails
      }
    }
    return result;
  };

  const probeGh = async (): Promise<CliToolProbe['gh']> => {
    try {
      const binPath = await resolveBinaryPath('gh');
      if (!binPath) {
        return { installed: false, authenticated: false };
      }
      const auth = await runCommandQuiet(binPath, ['auth', 'status'], 5_000);
      const combined = `${auth.stdout}\n${auth.stderr}`;
      const parsed = parseGhAuthOutput(combined);
      return {
        installed: true,
        authenticated: auth.ok && parsed.authenticated,
        login: parsed.login,
        path: binPath,
      };
    } catch {
      return { installed: false, authenticated: false };
    }
  };

  const [codex, agy, claude, opencode, gh, git, python3] = await Promise.all([
    probeAgentCli('codex', 'json-rpc', detectCodexAuthStatus),
    probeAgentCli('agy', 'stream-json', detectAgyAuthStatus),
    probeAgentCli('claude', 'stream-json'),
    probeAgentCli('opencode', 'ndjson', detectOpenCodeAuthStatus),
    probeGh(),
    probeSimple('git'),
    probeSimple('python3'),
  ]);

  return {
    codex,
    agy,
    claude,
    opencode,
    gh,
    git: { installed: git.installed, version: git.version },
    python3: { installed: python3.installed, version: python3.version },
  };
}
