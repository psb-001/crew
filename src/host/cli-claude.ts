// Claude Code CLI (`claude --print --verbose --output-format stream-json`) adapter.
// Implements T3 Code–style native local CLI streaming with structured tool activity,
// thinking/text delta deduplication, session resumption, and strict permission modes.

import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  buildEnrichedEnv,
  CLI_SPAWN_DETACHED,
  formatCliPrompt,
  formatCliResumePrompt,
  isRecord,
  isSafeCliOptionValue,
  sanitizeCliOptionValue,
  terminateChildProcessAndWait,
  type ProviderAdapter,
  type ProviderTurnEvent,
  type ProviderTurnInput,
  type RealProviderAdapterConfig,
} from './cli-types';

const MAX_APPEND_SYSTEM_PROMPT_CHARS = 24_000;
const MAX_TOOL_INPUT_DETAIL_CHARS = 200;
const MAX_TOOL_RESULT_DETAIL_CHARS = 240;
const MAX_STDERR_BUFFER_CHARS = 16_384;

const CLAUDE_ENOENT_MESSAGE =
  "claude CLI not found on PATH. Install Claude Code (npm i -g @anthropic-ai/claude-code) and run 'claude login'.";

export interface ClaudeStreamParserState {
  seenStreamedText: boolean;
  seenStreamedThinking: boolean;
  activeToolNames: Map<string, string>;
}

export function createClaudeStreamParserState(): ClaudeStreamParserState {
  return {
    seenStreamedText: false,
    seenStreamedThinking: false,
    activeToolNames: new Map<string, string>(),
  };
}

function truncateText(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 1))}…`;
}

function summarizeToolInput(input: unknown): string | undefined {
  if (typeof input === 'string') {
    return input.trim() ? truncateText(input, MAX_TOOL_INPUT_DETAIL_CHARS) : undefined;
  }
  if (!isRecord(input)) return undefined;

  const preferredKeys = [
    'file_path',
    'command',
    'pattern',
    'path',
    'notebook_path',
    'url',
    'query',
    'description',
  ] as const;

  for (const key of preferredKeys) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      return truncateText(val, MAX_TOOL_INPUT_DETAIL_CHARS);
    }
  }

  if (Object.keys(input).length === 0) return undefined;

  try {
    const serialized = JSON.stringify(input);
    if (serialized && serialized !== '{}') {
      return truncateText(serialized, MAX_TOOL_INPUT_DETAIL_CHARS);
    }
  } catch {
    // Ignore non-serializable input
  }
  return undefined;
}

function extractToolResultDetail(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.trim() ? truncateText(content, MAX_TOOL_RESULT_DETAIL_CHARS) : undefined;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string' && item.trim()) {
        parts.push(item.trim());
      } else if (isRecord(item)) {
        if (typeof item.text === 'string' && item.text.trim()) {
          parts.push(item.text.trim());
        } else if (typeof item.content === 'string' && item.content.trim()) {
          parts.push(item.content.trim());
        }
      }
    }
    const joined = parts.join(' ');
    return joined.trim() ? truncateText(joined, MAX_TOOL_RESULT_DETAIL_CHARS) : undefined;
  }
  if (isRecord(content)) {
    if (typeof content.text === 'string' && content.text.trim()) {
      return truncateText(content.text, MAX_TOOL_RESULT_DETAIL_CHARS);
    }
    try {
      const serialized = JSON.stringify(content);
      if (serialized && serialized !== '{}') {
        return truncateText(serialized, MAX_TOOL_RESULT_DETAIL_CHARS);
      }
    } catch {
      // Ignore non-serializable content
    }
  }
  return undefined;
}

function extractErrorMessage(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.result === 'string' && parsed.result.trim()) {
    return parsed.result.trim();
  }
  if (typeof parsed.error === 'string' && parsed.error.trim()) {
    return parsed.error.trim();
  }
  if (isRecord(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
    return parsed.error.message.trim();
  }
  if (typeof parsed.message === 'string' && parsed.message.trim()) {
    return parsed.message.trim();
  }
  if (Array.isArray(parsed.errors)) {
    const msgs = parsed.errors
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
    if (msgs.length > 0) {
      return msgs.join('; ');
    }
  }
  return undefined;
}

function resolveClaudePermissionMode(input: ProviderTurnInput): 'plan' | 'acceptEdits' {
  // Non-interactive `claude --print` has no interactive Crew approval bridge.
  // Fail closed to read-only `plan` mode whenever Plan-Only is active, room approval
  // policy is not `auto`, or `proposeEdit` is disabled.
  if (
    input.planOnly !== true &&
    input.approvalPolicy === 'auto' &&
    input.capabilities?.proposeEdit === true
  ) {
    return 'acceptEdits';
  }
  return 'plan';
}

export function parseClaudeStreamLine(
  line: string,
  state: ClaudeStreamParserState,
): ProviderTurnEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isRecord(raw)) return [];

  const events: ProviderTurnEvent[] = [];
  const type = typeof raw.type === 'string' ? raw.type : '';

  if (type === 'system') {
    if (typeof raw.session_id === 'string' && raw.session_id.trim()) {
      events.push({ type: 'session_id', sessionId: raw.session_id.trim() });
    }
    return events;
  }

  if (type === 'stream_event') {
    const event = isRecord(raw.event) ? raw.event : null;
    if (!event) return events;

    const eventType = typeof event.type === 'string' ? event.type : '';

    if (eventType === 'content_block_start') {
      const block = isRecord(event.content_block) ? event.content_block : null;
      if (block && block.type === 'tool_use') {
        const callId =
          typeof block.id === 'string' && block.id
            ? block.id
            : `tool_${state.activeToolNames.size + 1}`;
        const toolName =
          typeof block.name === 'string' && block.name ? block.name : 'tool';
        state.activeToolNames.set(callId, toolName);
        events.push({
          type: 'cli_tool_activity',
          callId,
          toolName,
          label: `Using ${toolName}`,
          status: 'running',
        });
      }
      return events;
    }

    if (eventType === 'content_block_delta') {
      const delta = isRecord(event.delta) ? event.delta : null;
      if (!delta) return events;

      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        state.seenStreamedText = true;
        events.push({ type: 'text_delta', text: delta.text });
      } else if (
        delta.type === 'thinking_delta' &&
        typeof delta.thinking === 'string' &&
        delta.thinking
      ) {
        state.seenStreamedThinking = true;
        events.push({ type: 'thinking', text: delta.thinking });
      }
      return events;
    }

    return events;
  }

  if (type === 'assistant') {
    const message = isRecord(raw.message) ? raw.message : null;
    const content = message && Array.isArray(message.content) ? message.content : [];

    for (const block of content) {
      if (!isRecord(block)) continue;

      if (
        block.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking
      ) {
        if (!state.seenStreamedThinking) {
          events.push({ type: 'thinking', text: block.thinking });
        }
      } else if (
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text
      ) {
        if (!state.seenStreamedText) {
          events.push({ type: 'text_delta', text: block.text });
        }
      } else if (block.type === 'tool_use') {
        const callId =
          typeof block.id === 'string' && block.id
            ? block.id
            : `tool_${state.activeToolNames.size + 1}`;
        const toolName =
          typeof block.name === 'string' && block.name ? block.name : 'tool';
        state.activeToolNames.set(callId, toolName);
        const detail = summarizeToolInput(block.input);
        events.push({
          type: 'cli_tool_activity',
          callId,
          toolName,
          label: toolName,
          ...(detail ? { detail } : {}),
          status: 'running',
        });
      }
    }

    // Reset per-message streaming flags so subsequent multi-step assistant turns stream cleanly.
    state.seenStreamedText = false;
    state.seenStreamedThinking = false;
    return events;
  }

  if (type === 'user') {
    const message = isRecord(raw.message) ? raw.message : null;
    const content = message && Array.isArray(message.content) ? message.content : [];

    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;

      const callId =
        typeof block.tool_use_id === 'string' && block.tool_use_id
          ? block.tool_use_id
          : 'tool_result';
      const toolName = state.activeToolNames.get(callId) || 'tool';
      const detail = extractToolResultDetail(block.content);
      events.push({
        type: 'cli_tool_activity',
        callId,
        toolName,
        label: toolName,
        ...(detail ? { detail } : {}),
        status: block.is_error === true ? 'error' : 'done',
      });
    }
    return events;
  }

  if (type === 'result') {
    if (typeof raw.session_id === 'string' && raw.session_id.trim()) {
      events.push({ type: 'session_id', sessionId: raw.session_id.trim() });
    }

    if (isRecord(raw.usage)) {
      const usage = raw.usage;
      const inputTokens =
        (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) +
        (typeof usage.cache_read_input_tokens === 'number'
          ? usage.cache_read_input_tokens
          : 0);
      const outputTokens =
        typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
      events.push({
        type: 'usage',
        usage: { inputTokens, outputTokens },
      });
    }

    const subtype = typeof raw.subtype === 'string' ? raw.subtype : '';
    const isErrorResult =
      raw.is_error === true ||
      subtype === 'error_during_execution' ||
      subtype === 'error_max_turns' ||
      subtype.startsWith('error_');

    if (isErrorResult) {
      events.push({
        type: 'error',
        message: extractErrorMessage(raw) || 'Claude CLI returned an error',
      });
    } else {
      events.push({
        type: 'done',
        stopReason: subtype || 'end_turn',
      });
    }
    return events;
  }

  if (type === 'error') {
    events.push({
      type: 'error',
      message: extractErrorMessage(raw) || 'Claude CLI returned an error',
    });
    return events;
  }

  return events;
}

function makeClaudeDisposedError(): Extract<ProviderTurnEvent, { type: 'error' }> {
  return {
    type: 'error',
    message: 'Claude CLI adapter disposed',
    code: 'adapter_disposed',
    retryable: false,
  };
}

export function createClaudeCliAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const binary = config.binaryPath?.trim() || 'claude';
  const rawModel = config.model.trim();
  const modelValid = !rawModel || isSafeCliOptionValue(rawModel);
  const model = modelValid ? rawModel : '';
  const cwd = config.cwd || process.cwd();
  const activeChildren = new Set<ChildProcess>();
  const disposeListeners = new Set<() => void>();
  let disposed = false;
  let turnQueueTail: Promise<void> = Promise.resolve();

  const acquireTurnLock = async (
    signal: AbortSignal,
  ): Promise<
    | { acquired: true; release: () => void }
    | { acquired: false; reason: 'aborted' | 'disposed' }
  > => {
    if (disposed) return { acquired: false, reason: 'disposed' };
    if (signal.aborted) return { acquired: false, reason: 'aborted' };

    let release!: () => void;
    const myTurnDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prevTurn = turnQueueTail;
    turnQueueTail = prevTurn.then(() => myTurnDone);

    const outcome = await new Promise<'ready' | 'aborted' | 'disposed'>((resolve) => {
      let settled = false;
      const finishWait = (res: 'ready' | 'aborted' | 'disposed') => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        disposeListeners.delete(onDispose);
        resolve(res);
      };
      const onAbort = () => finishWait('aborted');
      const onDispose = () => finishWait('disposed');

      if (disposed) {
        finishWait('disposed');
        return;
      }
      if (signal.aborted) {
        finishWait('aborted');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      disposeListeners.add(onDispose);
      void prevTurn.then(() => finishWait('ready'));
    });

    if (outcome !== 'ready') {
      release();
      return { acquired: false, reason: outcome };
    }
    if (disposed) {
      release();
      return { acquired: false, reason: 'disposed' };
    }
    if (signal.aborted) {
      release();
      return { acquired: false, reason: 'aborted' };
    }
    return { acquired: true, release };
  };

  return {
    provider: 'claude-cli',
    model: model || 'claude',
    nativeHarness: true,
    async *runTurn(input, signal) {
      if (disposed) {
        yield makeClaudeDisposedError();
        return;
      }
      if (signal.aborted) return;

      if (!modelValid) {
        yield {
          type: 'error',
          message: `Invalid Claude model name "${rawModel}": must not start with '-' or contain whitespace/control characters.`,
        };
        return;
      }

      const lock = await acquireTurnLock(signal);
      if (!lock.acquired) {
        if (lock.reason === 'disposed') {
          yield makeClaudeDisposedError();
        }
        return;
      }

      const turnExitState: { promise: Promise<void> | null } = { promise: null };

      try {
        if (disposed) {
          yield makeClaudeDisposedError();
          return;
        }
        if (signal.aborted) return;

        const permMode = resolveClaudePermissionMode(input);
        const resumeSessionId = sanitizeCliOptionValue(input.cliSessionId);
        const trimmedSystemPrompt = input.systemPrompt.trim();

        const args: string[] = [
          '--print',
          '--verbose',
          '--output-format',
          'stream-json',
          '--include-partial-messages',
          '--permission-mode',
          permMode,
        ];

        if (model) {
          args.push('--model', model);
        }
        if (resumeSessionId) {
          args.push('--resume', resumeSessionId);
        } else if (trimmedSystemPrompt) {
          args.push(
            `--append-system-prompt=${trimmedSystemPrompt.slice(0, MAX_APPEND_SYSTEM_PROMPT_CHARS)}`,
          );
        }

        const promptText = resumeSessionId
          ? formatCliResumePrompt(input)
          : formatCliPrompt({ ...input, systemPrompt: '' });

        let child: ChildProcess;
        try {
          child = spawn(binary, args, {
            cwd,
            env: buildEnrichedEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: CLI_SPAWN_DETACHED,
          });
        } catch (err) {
          const errno = err as NodeJS.ErrnoException;
          const message =
            errno?.code === 'ENOENT'
              ? CLAUDE_ENOENT_MESSAGE
              : `Failed to spawn ${binary} CLI: ${errno?.message ?? String(err)}`;
          yield {
            type: 'error',
            message,
            ...(errno?.code ? { code: errno.code } : {}),
          };
          return;
        }
        activeChildren.add(child);

        const parserState = createClaudeStreamParserState();
        const decoder = new StringDecoder('utf8');
        const queue: ProviderTurnEvent[] = [];
        let notify: (() => void) | null = null;
        let ended = false;
        let settled = false;
        let turnDisposed = false;
        let sawError = false;
        let emittedDone = false;
        let pendingStopReason: string | undefined;
        let stdoutBuf = '';
        let stderrBuf = '';

        const wake = () => {
          if (notify) {
            const fn = notify;
            notify = null;
            fn();
          }
        };

        const push = (evt: ProviderTurnEvent) => {
          if (evt.type === 'error') {
            sawError = true;
          } else if (evt.type === 'done') {
            emittedDone = true;
          }
          queue.push(evt);
          wake();
        };

        const finish = () => {
          ended = true;
          wake();
        };

        const ensureChildTerminating = () => {
          if (
            child.pid !== undefined &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            turnExitState.promise = terminateChildProcessAndWait(child, 1_500);
          }
        };

        const processLine = (line: string) => {
          const parsedEvents = parseClaudeStreamLine(line, parserState);
          for (const evt of parsedEvents) {
            if (evt.type === 'done') {
              // Defer emitting `done` until clean process `close` so AgentRunner
              // breaking on `done` never SIGTERMs a healthy `claude` process before
              // it finishes flushing session state to disk.
              pendingStopReason = evt.stopReason ?? pendingStopReason ?? 'end_turn';
              continue;
            }
            push(evt);
          }
        };

        const flushTrailingStdout = () => {
          const remaining = stdoutBuf + decoder.end();
          stdoutBuf = '';
          if (!remaining.trim()) return;
          for (const line of remaining.split(/\r?\n/)) {
            processLine(line);
          }
        };

        const onAbort = () => {
          ensureChildTerminating();
          finish();
        };

        const onDispose = () => {
          if (turnDisposed) return;
          turnDisposed = true;
          settled = true;
          if (!sawError && !emittedDone) {
            push(makeClaudeDisposedError());
          }
          finish();
        };

        signal.addEventListener('abort', onAbort, { once: true });
        disposeListeners.add(onDispose);

        child.once('exit', () => {
          activeChildren.delete(child);
        });

        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (signal.aborted || turnDisposed) return;
          stdoutBuf += typeof chunk === 'string' ? chunk : decoder.write(chunk);

          let newlineIdx = stdoutBuf.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = stdoutBuf.slice(0, newlineIdx);
            stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
            processLine(line);
            newlineIdx = stdoutBuf.indexOf('\n');
          }
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
          if (signal.aborted || turnDisposed) return;
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (stderrBuf.length < MAX_STDERR_BUFFER_CHARS) {
            stderrBuf += text.slice(0, MAX_STDERR_BUFFER_CHARS - stderrBuf.length);
          }
        });

        child.on('error', (err: NodeJS.ErrnoException) => {
          activeChildren.delete(child);
          if (signal.aborted || turnDisposed || settled) {
            finish();
            return;
          }
          settled = true;
          if (!sawError) {
            const message =
              err.code === 'ENOENT'
                ? CLAUDE_ENOENT_MESSAGE
                : `Failed to spawn ${binary} CLI: ${err.message}`;
            push({ type: 'error', message, code: err.code });
          }
          finish();
        });

        child.on('close', (code, termSignal) => {
          activeChildren.delete(child);
          if (signal.aborted || turnDisposed || settled) {
            finish();
            return;
          }
          settled = true;
          flushTrailingStdout();
          if (!sawError && !emittedDone) {
            if (code === 0) {
              push({ type: 'done', stopReason: pendingStopReason ?? 'end_turn' });
            } else {
              const detail = stderrBuf.trim().slice(-800);
              const message = detail
                ? `claude CLI exited with code ${code ?? termSignal}: ${detail}`
                : `claude CLI exited abnormally (code=${code ?? 'null'}, signal=${termSignal ?? 'none'})`;
              push({
                type: 'error',
                message,
                code: code !== null ? String(code) : undefined,
              });
            }
          }
          finish();
        });

        child.stdin?.on('error', () => {
          // Child may exit before consuming all of stdin (e.g. ENOENT or immediate exit).
        });
        try {
          if (child.stdin) {
            if (promptText) {
              child.stdin.write(promptText, 'utf8');
            }
            child.stdin.end();
          }
        } catch {
          // Handled by child 'error' / 'close' events.
        }

        try {
          while (true) {
            if (queue.length > 0) {
              const next = queue.shift()!;
              if (
                signal.aborted &&
                !(next.type === 'error' && next.code === 'adapter_disposed')
              ) {
                break;
              }
              yield next;
              continue;
            }
            if (ended || signal.aborted) break;
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
          disposeListeners.delete(onDispose);
          ensureChildTerminating();
        }
      } finally {
        if (turnExitState.promise) {
          void turnExitState.promise.finally(() => lock.release());
        } else {
          lock.release();
        }
      }
    },

    async dispose() {
      disposed = true;
      for (const listener of Array.from(disposeListeners)) {
        listener();
      }
      await Promise.all(
        Array.from(activeChildren).map((child) =>
          terminateChildProcessAndWait(child, 1_500),
        ),
      );
    },
  };
}
