// Native OpenCode CLI NDJSON adapter (`opencode run --standalone --format json --thinking`).
// Strictly implements the locked cli-types.ts contract with real process spawning,
// session resumption, security-gated OPENCODE_CONFIG_CONTENT permissions, and structured event parsing.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

const MAX_DETAIL_CHARS = 180;
const MAX_STDERR_CHARS = 16_384;
const OPENCODE_MODEL_RE =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)+$/;
const ENOENT_HELP_MESSAGE =
  "opencode CLI not found on PATH. Install OpenCode (brew install opencode / opencode.ai) and sign in with 'opencode auth login'.";

/**
 * OpenCode CLI `--model` requires `provider/model` (including multi-segment IDs such as
 * `openrouter/anthropic/claude-sonnet-4`) with safe alphanumeric-led segments, and must pass
 * CLI option safety checks.
 */
export function isValidOpenCodeModel(model: string): boolean {
  return isSafeCliOptionValue(model) && OPENCODE_MODEL_RE.test(model);
}

function normalizeInlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, Math.max(0, maxChars));
  return `${value.slice(0, maxChars - 1)}…`;
}

function safeCompactJson(value: unknown, maxChars: number): string {
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized === '{}' || serialized === '[]') return '';
    return truncateText(serialized, maxChars);
  } catch {
    return '';
  }
}

function toTokenCount(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function extractToolInputDetail(input: unknown): string {
  if (typeof input === 'string') {
    const normalized = normalizeInlineText(input);
    return normalized ? truncateText(normalized, MAX_DETAIL_CHARS) : '';
  }
  if (!isRecord(input)) {
    return '';
  }

  const preferredKeys = [
    'path',
    'filePath',
    'file_path',
    'command',
    'cmd',
    'pattern',
    'query',
    'url',
  ] as const;

  for (const key of preferredKeys) {
    const candidate = input[key];
    if (typeof candidate === 'string') {
      const normalized = normalizeInlineText(candidate);
      if (normalized) {
        return truncateText(normalized, MAX_DETAIL_CHARS);
      }
    }
  }

  return safeCompactJson(input, MAX_DETAIL_CHARS);
}

function extractToolErrorDetail(errorValue: unknown): string {
  if (typeof errorValue === 'string') {
    const normalized = normalizeInlineText(errorValue);
    return normalized ? truncateText(normalized, MAX_DETAIL_CHARS) : '';
  }
  if (isRecord(errorValue)) {
    if (typeof errorValue.message === 'string') {
      const normalized = normalizeInlineText(errorValue.message);
      if (normalized) return truncateText(normalized, MAX_DETAIL_CHARS);
    }
    if (isRecord(errorValue.data) && typeof errorValue.data.message === 'string') {
      const normalized = normalizeInlineText(errorValue.data.message);
      if (normalized) return truncateText(normalized, MAX_DETAIL_CHARS);
    }
    return safeCompactJson(errorValue, MAX_DETAIL_CHARS);
  }
  return '';
}

function extractToolOutputDetail(outputValue: unknown): string {
  if (typeof outputValue === 'string') {
    const normalized = normalizeInlineText(outputValue);
    return normalized ? truncateText(normalized, MAX_DETAIL_CHARS) : '';
  }
  if (outputValue !== undefined && outputValue !== null) {
    return safeCompactJson(outputValue, MAX_DETAIL_CHARS);
  }
  return '';
}

function buildToolActivityDetail(state: Record<string, unknown> | undefined): string | undefined {
  if (!state) return undefined;

  const inputDetail = extractToolInputDetail(state.input);
  const errorDetail = extractToolErrorDetail(state.error);
  const outputDetail = errorDetail ? '' : extractToolOutputDetail(state.output);
  const outcomeDetail = errorDetail || outputDetail;

  if (inputDetail && outcomeDetail) {
    const separator = ' — ';
    if (inputDetail.length + separator.length + outcomeDetail.length <= MAX_DETAIL_CHARS) {
      return `${inputDetail}${separator}${outcomeDetail}`;
    }
    const maxInputChars = errorDetail ? 80 : 100;
    const trimmedInput = truncateText(inputDetail, maxInputChars);
    const remaining = MAX_DETAIL_CHARS - trimmedInput.length - separator.length;
    const trimmedOutcome = truncateText(outcomeDetail, Math.max(20, remaining));
    return `${trimmedInput}${separator}${trimmedOutcome}`;
  }

  const single = inputDetail || outcomeDetail;
  return single || undefined;
}

function extractOpenCodeErrorMessage(
  parsed: Record<string, unknown>,
  part: Record<string, unknown> | undefined,
): string {
  if (isRecord(parsed.error)) {
    if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim();
    }
    if (
      isRecord(parsed.error.data) &&
      typeof parsed.error.data.message === 'string' &&
      parsed.error.data.message.trim()
    ) {
      return parsed.error.data.message.trim();
    }
    if (typeof parsed.error.name === 'string' && parsed.error.name.trim()) {
      if (typeof parsed.error.data === 'string' && parsed.error.data.trim()) {
        return `${parsed.error.name.trim()}: ${parsed.error.data.trim()}`;
      }
      return parsed.error.name.trim();
    }
    const jsonFallback = safeCompactJson(parsed.error, 400);
    if (jsonFallback) return jsonFallback;
  }

  if (typeof parsed.error === 'string' && parsed.error.trim()) {
    return parsed.error.trim();
  }

  if (typeof parsed.message === 'string' && parsed.message.trim()) {
    return parsed.message.trim();
  }

  if (part) {
    if (typeof part.error === 'string' && part.error.trim()) {
      return part.error.trim();
    }
    if (isRecord(part.error) && typeof part.error.message === 'string' && part.error.message.trim()) {
      return part.error.message.trim();
    }
    if (typeof part.message === 'string' && part.message.trim()) {
      return part.message.trim();
    }
  }

  return 'OpenCode returned an error';
}

function mapToolStatus(rawStatus: unknown): 'running' | 'done' | 'error' {
  if (typeof rawStatus !== 'string') return 'running';
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'error' || normalized === 'failed') return 'error';
  return 'running';
}

/**
 * Parses a single NDJSON line emitted by `opencode run --format json --thinking`
 * into zero or more normalized `ProviderTurnEvent` items.
 */
export function parseOpenCodeStreamLine(line: string): ProviderTurnEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!isRecord(parsed)) return [];

  const events: ProviderTurnEvent[] = [];
  const part = isRecord(parsed.part) ? parsed.part : undefined;

  const sessionId =
    (typeof parsed.sessionID === 'string' && parsed.sessionID.trim()) ||
    (part && typeof part.sessionID === 'string' && part.sessionID.trim()) ||
    (typeof parsed.sessionId === 'string' && parsed.sessionId.trim()) ||
    (part && typeof part.sessionId === 'string' && part.sessionId.trim()) ||
    '';

  if (sessionId) {
    events.push({ type: 'session_id', sessionId });
  }

  const eventType = typeof parsed.type === 'string' ? parsed.type : '';

  switch (eventType) {
    case 'reasoning': {
      const text =
        part && typeof part.text === 'string'
          ? part.text
          : typeof parsed.text === 'string'
            ? parsed.text
            : '';
      if (text) {
        events.push({ type: 'thinking', text });
      }
      break;
    }

    case 'tool_use': {
      const toolName = String(
        (part && typeof part.tool === 'string' && part.tool.trim()) ||
          (part && typeof part.title === 'string' && part.title.trim()) ||
          'tool',
      );
      const callId = String(
        (part && typeof part.id === 'string' && part.id.trim()) ||
          (part && typeof part.partID === 'string' && part.partID.trim()) ||
          (part && typeof part.callID === 'string' && part.callID.trim()) ||
          randomUUID(),
      );
      const state = part && isRecord(part.state) ? part.state : undefined;
      const status = mapToolStatus(state?.status);
      const label = String(
        (state && typeof state.title === 'string' && state.title.trim()) || toolName,
      );
      const detail = buildToolActivityDetail(state);

      events.push({
        type: 'cli_tool_activity',
        callId,
        toolName,
        label,
        ...(detail ? { detail } : {}),
        status,
      });
      break;
    }

    case 'text': {
      const text =
        part && typeof part.text === 'string'
          ? part.text
          : typeof parsed.text === 'string'
            ? parsed.text
            : '';
      if (text) {
        events.push({ type: 'text_delta', text });
      }
      break;
    }

    case 'step_finish': {
      if (part && isRecord(part.tokens)) {
        const tokens = part.tokens;
        const cache = isRecord(tokens.cache) ? tokens.cache : undefined;
        const inputTokens = toTokenCount(tokens.input) + toTokenCount(cache?.read);
        const outputTokens = toTokenCount(tokens.output) + toTokenCount(tokens.reasoning);
        events.push({
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
          },
        });
      }

      const reason = part && typeof part.reason === 'string' ? part.reason.trim() : '';
      const normalizedReason = reason.toLowerCase();
      if (reason && normalizedReason !== 'tool-calls' && normalizedReason !== 'tool_calls') {
        events.push({ type: 'done', stopReason: reason });
      }
      break;
    }

    case 'error': {
      events.push({
        type: 'error',
        message: extractOpenCodeErrorMessage(parsed, part),
      });
      break;
    }

    default:
      break;
  }

  return events;
}

interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: 'deny';
}

function resolveOpenCodeInvocation(
  model: string,
  input: ProviderTurnInput,
): { args: string[]; env: NodeJS.ProcessEnv } {
  // Always pass `--standalone` so `opencode run` starts a private server that honors
  // per-process `OPENCODE_CONFIG_CONTENT` instead of attaching to a shared background service.
  const args: string[] = ['run', '--standalone', '--format', 'json', '--thinking'];
  const env = buildEnrichedEnv();

  if (model) {
    args.push('--model', model);
  }

  const cliSessionId = sanitizeCliOptionValue(input.cliSessionId);
  if (cliSessionId) {
    args.push('--session', cliSessionId);
  }

  // SECURITY-CRITICAL: Non-interactive `opencode run` has no Crew approval bridge.
  // Enforce read-only Plan mode + explicit OPENCODE_CONFIG_CONTENT permission denials whenever
  // Plan-Only is active, room approval policy is not `auto`, or write capabilities are restricted.
  // Always deny `external_directory` so OpenCode stays confined to the workspace checkout.
  const canEdit = input.capabilities?.proposeEdit === true;
  const canRun = input.capabilities?.runCommand === true;
  const isReadOnly =
    input.planOnly === true || (!canEdit && !canRun) || input.approvalPolicy !== 'auto';

  const permissions: OpenCodePermissionRule[] = [];

  if (isReadOnly) {
    args.push('--agent', 'plan');
    permissions.push(
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
    );
  } else if (canEdit && !canRun) {
    args.push('--auto');
    permissions.push(
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
    );
  } else if (!canEdit && canRun) {
    args.push('--auto');
    permissions.push(
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
    );
  } else {
    args.push('--auto');
    permissions.push({ action: 'external_directory', resource: '*', effect: 'deny' });
  }

  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permissions });

  return { args, env };
}

/**
 * Creates a Crew `ProviderAdapter` backed by the local `opencode` CLI in NDJSON mode.
 */
export function createOpenCodeCliAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const binary = config.binaryPath?.trim() || 'opencode';
  const rawModel = config.model.trim();
  const modelSafe = !rawModel || isSafeCliOptionValue(rawModel);
  const modelValid = !rawModel || isValidOpenCodeModel(rawModel);
  const model = modelValid ? rawModel : '';
  const cwd = config.cwd || process.cwd();

  let disposed = false;
  let turnQueueTail: Promise<void> = Promise.resolve();
  const activeChildren = new Set<ChildProcess>();
  const activeTurns = new Set<{ failDisposed: () => void }>();
  const disposeWaiters = new Set<() => void>();

  async function* runTurnExclusive(
    input: ProviderTurnInput,
    signal: AbortSignal,
  ): AsyncIterable<ProviderTurnEvent> {
    if (disposed) {
      yield {
        type: 'error',
        message: 'OpenCode CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }
    if (signal.aborted) return;

    const { args, env } = resolveOpenCodeInvocation(model, input);
    const cliSessionId = sanitizeCliOptionValue(input.cliSessionId);
    const promptText = cliSessionId
      ? formatCliResumePrompt(input)
      : formatCliPrompt(input);

    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: CLI_SPAWN_DETACHED,
      });
    } catch (err) {
      const errno = err as NodeJS.ErrnoException;
      const message =
        errno?.code === 'ENOENT'
          ? ENOENT_HELP_MESSAGE
          : `Failed to spawn opencode CLI: ${errno?.message ?? String(err)}`;
      yield { type: 'error', message, code: errno?.code };
      return;
    }

    activeChildren.add(child);

    const queue: ProviderTurnEvent[] = [];
    const emittedSessionIds = new Set<string>();
    const stdoutDecoder = new TextDecoder('utf-8');
    const stderrDecoder = new TextDecoder('utf-8');

    let notify: (() => void) | null = null;
    let ended = false;
    let settled = false;
    let sawError = false;
    let emittedDone = false;
    let lastStopReason: string | undefined;
    let stdoutBuffer = '';
    let stderrBuf = '';

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const push = (evt: ProviderTurnEvent) => {
      queue.push(evt);
      wake();
    };

    const finish = () => {
      ended = true;
      wake();
    };

    const turnHandle = {
      failDisposed: () => {
        if (settled || signal.aborted) return;
        settled = true;
        sawError = true;
        push({
          type: 'error',
          message: 'OpenCode CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        });
        finish();
      },
    };
    activeTurns.add(turnHandle);

    child.once('exit', () => {
      activeChildren.delete(child);
    });

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      const parsedEvents = parseOpenCodeStreamLine(trimmed);
      for (const evt of parsedEvents) {
        if (evt.type === 'session_id') {
          if (emittedSessionIds.has(evt.sessionId)) continue;
          emittedSessionIds.add(evt.sessionId);
          push(evt);
          continue;
        }

        if (evt.type === 'done') {
          // Defer emitting `done` until clean process exit so multi-step turns
          // and session flushes are never truncated prematurely.
          lastStopReason = evt.stopReason ?? lastStopReason;
          continue;
        }

        if (evt.type === 'error') {
          sawError = true;
          push(evt);
          continue;
        }

        push(evt);
      }
    };

    const flushStdoutBuffer = () => {
      stdoutBuffer += stdoutDecoder.decode();
      if (!stdoutBuffer) return;
      const trailingLines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = '';
      for (const line of trailingLines) {
        processLine(line);
      }
    };

    const onAbort = () => {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        void terminateChildProcessAndWait(child, 1_500);
      }
      finish();
    };

    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (signal.aborted || disposed || settled) return;
      const text =
        typeof chunk === 'string'
          ? chunk
          : stdoutDecoder.decode(chunk, { stream: true });
      if (!text) return;

      stdoutBuffer += text;
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        let line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }
        processLine(line);
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text =
        typeof chunk === 'string'
          ? chunk
          : stderrDecoder.decode(chunk, { stream: true });
      if (!text) return;
      stderrBuf += text;
      if (stderrBuf.length > MAX_STDERR_CHARS) {
        stderrBuf = stderrBuf.slice(-MAX_STDERR_CHARS);
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      activeChildren.delete(child);
      if (signal.aborted || settled) {
        finish();
        return;
      }
      settled = true;
      sawError = true;
      const message =
        err.code === 'ENOENT'
          ? ENOENT_HELP_MESSAGE
          : `Failed to spawn opencode CLI: ${err.message}`;
      push({ type: 'error', message, code: err.code });
      finish();
    });

    child.on('close', (code, termSignal) => {
      activeChildren.delete(child);
      if (signal.aborted || settled) {
        finish();
        return;
      }
      settled = true;

      flushStdoutBuffer();
      const trailingStderr = stderrDecoder.decode();
      if (trailingStderr) {
        stderrBuf += trailingStderr;
        if (stderrBuf.length > MAX_STDERR_CHARS) {
          stderrBuf = stderrBuf.slice(-MAX_STDERR_CHARS);
        }
      }

      if (code === 0) {
        if (!sawError && !emittedDone) {
          emittedDone = true;
          push({ type: 'done', stopReason: lastStopReason ?? 'end_turn' });
        }
      } else if (!sawError) {
        const detail = stderrBuf.trim().slice(-600);
        const message = detail
          ? `opencode exited with code ${code ?? termSignal}: ${detail}`
          : `opencode exited abnormally (code=${code ?? 'null'}, signal=${termSignal ?? 'none'})`;
        sawError = true;
        push({
          type: 'error',
          message,
          code: code !== null ? String(code) : undefined,
        });
      }

      finish();
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Child may exit before consuming all stdin (e.g. ENOENT or immediate error).
      });
      try {
        child.stdin.end(promptText, 'utf8');
      } catch {
        // Handled via child error/close events.
      }
    }

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (ended || signal.aborted) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      activeTurns.delete(turnHandle);
      signal.removeEventListener('abort', onAbort);
      if (
        child.exitCode === null &&
        child.signalCode === null &&
        child.pid !== undefined
      ) {
        await terminateChildProcessAndWait(child, 1_500);
      }
    }
  }

  return {
    provider: 'opencode-cli',
    model: model || 'opencode',
    nativeHarness: true,

    async *runTurn(input, signal) {
      if (disposed) {
        yield {
          type: 'error',
          message: 'OpenCode CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        };
        return;
      }
      if (signal.aborted) return;

      if (!modelValid) {
        yield {
          type: 'error',
          message: !modelSafe
            ? `Invalid OpenCode model "${rawModel}": must not start with '-' or contain whitespace/control characters. Expected "provider/model" format (e.g. google/gemini-2.5-pro).`
            : `Invalid OpenCode model "${rawModel}". Expected "provider/model" format (e.g. google/gemini-2.5-pro).`,
        };
        return;
      }

      // Serialize concurrent turns on the same adapter so parallel assignments never race
      // on the same OpenCode `--session` state on disk.
      const previousTurn = turnQueueTail;
      let releaseTurnLock!: () => void;
      const myTurnLock = new Promise<void>((resolve) => {
        releaseTurnLock = resolve;
      });
      turnQueueTail = previousTurn.then(() => myTurnLock);

      let acquired = false;
      let waitOutcome: 'acquired' | 'aborted' | 'disposed' = 'acquired';
      try {
        waitOutcome = await new Promise<'acquired' | 'aborted' | 'disposed'>((resolve) => {
          if (disposed) {
            resolve('disposed');
            return;
          }
          if (signal.aborted) {
            resolve('aborted');
            return;
          }
          let done = false;
          const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
            disposeWaiters.delete(onDispose);
          };
          const settle = (outcome: 'acquired' | 'aborted' | 'disposed') => {
            if (done) return;
            done = true;
            cleanup();
            resolve(outcome);
          };
          const onAbort = () => settle('aborted');
          const onDispose = () => settle('disposed');
          signal.addEventListener('abort', onAbort, { once: true });
          disposeWaiters.add(onDispose);
          previousTurn.then(
            () => settle(disposed ? 'disposed' : signal.aborted ? 'aborted' : 'acquired'),
            () => settle(disposed ? 'disposed' : signal.aborted ? 'aborted' : 'acquired'),
          );
        });
        acquired = waitOutcome === 'acquired';
      } finally {
        if (!acquired) {
          releaseTurnLock();
        }
      }

      if (waitOutcome === 'disposed' || disposed) {
        if (acquired) {
          releaseTurnLock();
        }
        yield {
          type: 'error',
          message: 'OpenCode CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        };
        return;
      }

      if (waitOutcome === 'aborted' || signal.aborted) {
        if (acquired) {
          releaseTurnLock();
        }
        return;
      }

      try {
        yield* runTurnExclusive(input, signal);
      } finally {
        releaseTurnLock();
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      for (const wakeWaiter of Array.from(disposeWaiters)) {
        wakeWaiter();
      }
      disposeWaiters.clear();
      for (const turn of Array.from(activeTurns)) {
        turn.failDisposed();
      }
      await Promise.all(
        Array.from(activeChildren).map((child) => terminateChildProcessAndWait(child, 1_500)),
      );
    },
  };
}
