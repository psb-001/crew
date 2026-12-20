import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { EffortLevel } from '../shared/contracts';
import {
  buildEnrichedEnv,
  CLI_SPAWN_DETACHED,
  formatCliPrompt,
  formatCliResumePrompt,
  isRecord,
  isSafeCliOptionValue,
  sanitizeCliEffort,
  sanitizeCliOptionValue,
  terminateChildProcessAndWait,
  type ProviderAdapter,
  type ProviderTurnEvent,
  type ProviderTurnInput,
  type RealProviderAdapterConfig,
} from './cli-types';

type AgyExecutionMode = 'plan' | 'accept-edits' | 'auto';
type AgyErrorEvent = Extract<ProviderTurnEvent, { type: 'error' }>;

const AGY_ERROR_PREFIX = 'AGY_ERROR:';
const MAX_INITIAL_PROMPT_CHARS = 100_000;
const MAX_RESUME_PROMPT_CHARS = 60_000;
const MAX_ARG_BYTES = 110_000;
const MAX_STDERR_CHARS = 32_768;

const NON_TOOL_STEP_TYPES = new Set([
  'user_input',
  'assistant',
  'agent_response',
  'planner_response',
  'error_message',
  'thinking',
  'finish',
  'system_message',
  'checkpoint',
  'unknown',
]);

const ERROR_RESULT_STATUSES = new Set([
  'ERROR',
  'FAILED',
  'CANCELED',
  'CANCELLED',
  'INTERRUPTED',
  'INVALID',
]);

const ERROR_FINISHED_REASONS = new Set([
  'print_timeout',
  'interrupted',
  'error',
]);

const MODEL_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|minimal)$/i;
const AGY_EFFORT_CONFLICT_RE = /conflicts with --effort|--effort is not supported/i;
const AGY_CONVERSATION_NOT_FOUND_RE =
  /(?:conversation|session)[\s\S]{0,60}(?:not found|does not exist|no such|invalid|missing|expired|unknown)|(?:not found|unknown|invalid|no such)[\s\S]{0,40}(?:conversation|session)/i;
const AGY_NON_SESSION_ERROR_CODES = new Set([
  'RESOURCE_EXHAUSTED',
  'QUOTA_EXCEEDED',
  'UNAUTHENTICATED',
  'INVALID_API_KEY',
  'PERMISSION_DENIED',
]);

const TOOL_DETAIL_KEYS = [
  'command',
  'cmd',
  'CommandLine',
  'path',
  'file_path',
  'filePath',
  'Path',
  'TargetFile',
  'target_file',
  'AbsolutePath',
  'DirectoryPath',
  'SearchPath',
  'filename',
  'query',
  'Query',
  'pattern',
  'url',
  'Url',
] as const;

interface ParsedAgyLine {
  events: ProviderTurnEvent[];
  isResultEvent: boolean;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function nonEmptyRawString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toNonNegativeNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return 0;
}

function extractErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() || undefined;
  }
  if (isRecord(value)) {
    return (
      nonEmptyString(value.short_error) ??
      nonEmptyString(value.message) ??
      nonEmptyString(value.error)
    );
  }
  return undefined;
}

function parseAgyErrorLine(trimmedLine: string): AgyErrorEvent {
  const payload = trimmedLine.slice(AGY_ERROR_PREFIX.length).trim();
  if (payload) {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isRecord(parsed)) {
        const message =
          nonEmptyString(parsed.short_error) ??
          nonEmptyString(parsed.message) ??
          nonEmptyString(parsed.error) ??
          trimmedLine;
        const rawCode = parsed.error_code || parsed.code;
        const code =
          rawCode && String(rawCode).trim().length > 0
            ? String(rawCode).trim()
            : undefined;
        return {
          type: 'error',
          message,
          ...(code !== undefined ? { code } : {}),
          retryable: Boolean(parsed.retryable),
        };
      }
    } catch {
      // Fall through to plain-text AGY_ERROR message
    }
  }
  return {
    type: 'error',
    message: payload || trimmedLine,
    retryable: false,
  };
}

function extractToolDetailFromRecord(record: Record<string, unknown>): string | undefined {
  for (const key of TOOL_DETAIL_KEYS) {
    const val = nonEmptyString(record[key]);
    if (val) {
      return val.slice(0, 400);
    }
  }
  return undefined;
}

function extractToolInfoError(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 400) : undefined;
  }
  if (isRecord(value)) {
    const msg = extractErrorMessage(value);
    const errType = nonEmptyString(value.type);
    if (errType && msg) {
      return (msg.startsWith(errType) ? msg : `${errType}: ${msg}`).slice(0, 400);
    }
    if (msg) return msg.slice(0, 400);
    if (errType) return errType.slice(0, 400);
  }
  return undefined;
}

function extractToolInfoOutput(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 400) : undefined;
  }
  if (isRecord(value)) {
    const preferred = extractToolDetailFromRecord(value);
    if (preferred) return preferred;
    if (Object.keys(value).length > 0) {
      try {
        const serialized = JSON.stringify(value);
        if (serialized && serialized !== '{}') {
          return serialized.slice(0, 400);
        }
      } catch {
        // Ignore serialization failure
      }
    }
    return undefined;
  }
  if (Array.isArray(value) && value.length > 0) {
    try {
      const serialized = JSON.stringify(value);
      if (serialized && serialized !== '[]') {
        return serialized.slice(0, 400);
      }
    } catch {
      // Ignore serialization failure
    }
  }
  return undefined;
}

function extractToolInfoParameters(value: unknown): string | undefined {
  if (isRecord(value)) {
    const preferred = extractToolDetailFromRecord(value);
    if (preferred) return preferred;
    if (Object.keys(value).length > 0) {
      try {
        const serialized = JSON.stringify(value);
        if (serialized && serialized !== '{}') {
          return serialized.slice(0, 400);
        }
      } catch {
        // Ignore serialization failure
      }
    }
    return undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) {
        const preferred = extractToolDetailFromRecord(parsed);
        if (preferred) return preferred;
      }
    } catch {
      // Fall through to plain trimmed string
    }
    return value.trim().slice(0, 400);
  }
  return undefined;
}

function extractToolDetail(step: Record<string, unknown>): string | undefined {
  const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
  if (toolInfo) {
    const toolInfoErr = extractToolInfoError(toolInfo.error);
    if (toolInfoErr) return toolInfoErr;
  }

  const errDetail = extractErrorMessage(step.error);
  if (errDetail) {
    return errDetail.slice(0, 400);
  }

  if (toolInfo) {
    const outputDetail = extractToolInfoOutput(toolInfo.output);
    if (outputDetail) return outputDetail;

    const paramDetail = extractToolInfoParameters(toolInfo.parameters);
    if (paramDetail) return paramDetail;
  }

  if (isRecord(step.tool_call)) {
    const direct = extractToolDetailFromRecord(step.tool_call);
    if (direct) return direct;

    for (const nestedKey of ['arguments', 'args', 'input'] as const) {
      const nested = step.tool_call[nestedKey];
      if (isRecord(nested)) {
        const nestedVal = extractToolDetailFromRecord(nested);
        if (nestedVal) return nestedVal;
      } else if (typeof nested === 'string' && nested.trim()) {
        try {
          const parsedNested: unknown = JSON.parse(nested);
          if (isRecord(parsedNested)) {
            const nestedVal = extractToolDetailFromRecord(parsedNested);
            if (nestedVal) return nestedVal;
          }
        } catch {
          return nested.trim().slice(0, 400);
        }
      }
    }

    if (Object.keys(step.tool_call).length > 0) {
      try {
        return JSON.stringify(step.tool_call).slice(0, 400);
      } catch {
        // Ignore serialization failure
      }
    }
  }

  const textDetail = nonEmptyString(step.text);
  if (textDetail) {
    return textDetail.slice(0, 400);
  }

  return undefined;
}

function mapStepStatus(rawState: unknown): 'running' | 'done' | 'error' {
  const upper = typeof rawState === 'string' ? rawState.trim().toUpperCase() : '';
  const normalized = upper.replace(/^(?:CORTEX_STEP_STATUS_|STEP_STATE_|STATUS_)/, '');
  if (
    normalized === 'ERROR' ||
    normalized === 'FAILED' ||
    normalized === 'CANCELED' ||
    normalized === 'CANCELLED'
  ) {
    return 'error';
  }
  if (
    normalized === 'DONE' ||
    normalized === 'COMPLETED' ||
    normalized === 'SUCCEEDED' ||
    normalized === 'OK'
  ) {
    return 'done';
  }
  return 'running';
}

function extractDeltaText(obj: Record<string, unknown>): string | undefined {
  const directText = nonEmptyRawString(obj.text) ?? nonEmptyRawString(obj.text_delta);
  if (directText) return directText;

  const directDelta = nonEmptyRawString(obj.delta);
  if (directDelta) return directDelta;

  if (isRecord(obj.delta)) {
    const nested =
      nonEmptyRawString(obj.delta.text) ??
      nonEmptyRawString(obj.delta.text_delta) ??
      nonEmptyRawString(obj.delta.delta);
    if (nested) return nested;
  }

  if (isRecord(obj.step_update)) {
    const stepDelta =
      nonEmptyRawString(obj.step_update.text_delta) ??
      nonEmptyRawString(obj.step_update.delta) ??
      nonEmptyRawString(obj.step_update.text);
    if (stepDelta) return stepDelta;
  }

  return nonEmptyRawString(obj.content);
}

function extractThinkingText(obj: Record<string, unknown>): string | undefined {
  const direct = nonEmptyRawString(obj.text) ?? nonEmptyRawString(obj.thinking);
  if (direct) return direct;

  if (typeof obj.delta === 'string' && obj.delta.length > 0) {
    return obj.delta;
  }
  if (isRecord(obj.delta)) {
    return nonEmptyRawString(obj.delta.thinking) ?? nonEmptyRawString(obj.delta.text);
  }
  if (isRecord(obj.step_update)) {
    return (
      nonEmptyRawString(obj.step_update.thinking) ?? nonEmptyRawString(obj.step_update.text)
    );
  }
  return undefined;
}

function parseAgyStreamLineDetailed(line: string): ParsedAgyLine {
  const trimmed = line.trim();
  if (!trimmed) {
    return { events: [], isResultEvent: false };
  }

  if (trimmed.startsWith(AGY_ERROR_PREFIX)) {
    return {
      events: [parseAgyErrorLine(trimmed)],
      isResultEvent: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { events: [], isResultEvent: false };
  }

  if (!isRecord(parsed)) {
    return { events: [], isResultEvent: false };
  }

  const eventType =
    typeof parsed.event === 'string'
      ? parsed.event.trim()
      : typeof parsed.type === 'string'
        ? parsed.type.trim()
        : '';

  const events: ProviderTurnEvent[] = [];

  switch (eventType) {
    case 'init': {
      const initObj = isRecord(parsed.init) ? parsed.init : undefined;
      const conversationId =
        nonEmptyString(parsed.conversation_id) ??
        (initObj ? nonEmptyString(initObj.conversation_id) : undefined) ??
        nonEmptyString(parsed.session_id);
      if (conversationId) {
        events.push({ type: 'session_id', sessionId: conversationId });
      }
      return { events, isResultEvent: false };
    }

    case 'text_delta':
    case 'delta':
    case 'assistant_delta': {
      const text = extractDeltaText(parsed);
      if (text) {
        events.push({ type: 'text_delta', text });
      }
      return { events, isResultEvent: false };
    }

    case 'thinking':
    case 'thinking_delta': {
      const thinking = extractThinkingText(parsed);
      if (thinking) {
        events.push({ type: 'thinking', text: thinking });
      }
      return { events, isResultEvent: false };
    }

    case 'step_update': {
      const step = isRecord(parsed.step_update) ? parsed.step_update : parsed;

      const conversationId =
        nonEmptyString(step.conversation_id) ?? nonEmptyString(parsed.conversation_id);
      if (conversationId) {
        events.push({ type: 'session_id', sessionId: conversationId });
      }

      const rawStepType = nonEmptyString(step.step_type) ?? '';
      const canonicalStepType = rawStepType.replace(/^CORTEX_STEP_TYPE_/i, '').toLowerCase();

      const thinkingText =
        nonEmptyRawString(step.thinking) ??
        nonEmptyRawString(step.thinking_delta) ??
        (canonicalStepType === 'thinking'
          ? nonEmptyRawString(step.text_delta) ??
            nonEmptyRawString(step.delta) ??
            nonEmptyRawString(step.text)
          : undefined);
      if (thinkingText) {
        events.push({ type: 'thinking', text: thinkingText });
      }

      if (canonicalStepType === 'error_message') {
        const errorMsg = extractErrorMessage(step.error) ?? nonEmptyString(step.text);
        if (errorMsg) {
          events.push({ type: 'error', message: errorMsg });
        }
        return { events, isResultEvent: false };
      }

      const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
      const explicitToolName =
        nonEmptyString(step.tool_name) ??
        (toolInfo
          ? nonEmptyString(toolInfo.name) ?? nonEmptyString(toolInfo.tool_name)
          : undefined) ??
        (isRecord(step.tool_call)
          ? nonEmptyString(step.tool_call.name) ?? nonEmptyString(step.tool_call.tool_name)
          : undefined);

      const isTextStep =
        canonicalStepType === 'agent_response' ||
        canonicalStepType === 'assistant' ||
        canonicalStepType === 'planner_response' ||
        (canonicalStepType === '' && !explicitToolName);

      if (isTextStep) {
        const stepTextDelta =
          nonEmptyRawString(step.text_delta) ?? nonEmptyRawString(step.delta);
        if (stepTextDelta) {
          events.push({ type: 'text_delta', text: stepTextDelta });
        }
      }

      const isToolStep =
        (rawStepType.length > 0 && !NON_TOOL_STEP_TYPES.has(canonicalStepType)) ||
        (rawStepType.length === 0 && Boolean(explicitToolName));

      if (isToolStep) {
        const toolName = explicitToolName || rawStepType;
        const stepIndex =
          typeof step.step_index === 'number' && Number.isFinite(step.step_index)
            ? String(step.step_index)
            : nonEmptyString(step.step_index) ?? toolName;
        const callId = `agy-step-${stepIndex}`;
        const label =
          nonEmptyString(step.label) ??
          nonEmptyString(step.summary) ??
          `Tool: ${toolName}`;
        const detail = extractToolDetail(step);
        const hasToolErr = Boolean(
          (toolInfo && extractToolInfoError(toolInfo.error)) ||
            extractErrorMessage(step.error),
        );
        const status = hasToolErr ? 'error' : mapStepStatus(step.state ?? step.status);

        events.push({
          type: 'cli_tool_activity',
          callId,
          toolName,
          label,
          ...(detail !== undefined ? { detail } : {}),
          status,
        });
      }

      return { events, isResultEvent: false };
    }

    case 'result': {
      const result = isRecord(parsed.result) ? parsed.result : parsed;

      const conversationId =
        nonEmptyString(result.conversation_id) ?? nonEmptyString(parsed.conversation_id);
      if (conversationId) {
        events.push({ type: 'session_id', sessionId: conversationId });
      }

      const usageObj = isRecord(result.usage)
        ? result.usage
        : isRecord(parsed.usage)
          ? parsed.usage
          : null;
      if (usageObj) {
        const rawInputTokens = toNonNegativeNumber(
          usageObj.input_tokens ?? usageObj.inputTokens,
        );
        const cacheReadTokens = toNonNegativeNumber(
          usageObj.cache_read_tokens ??
            usageObj.cacheReadTokens ??
            usageObj.cache_read_input_tokens,
        );
        const rawOutputTokens = toNonNegativeNumber(
          usageObj.output_tokens ?? usageObj.outputTokens,
        );
        const thinkingTokens = toNonNegativeNumber(
          usageObj.thinking_tokens ?? usageObj.thinkingTokens,
        );
        const inputTokens = rawInputTokens + cacheReadTokens;
        const outputTokens = rawOutputTokens + thinkingTokens;
        const contextWindow = toNonNegativeNumber(
          usageObj.context_window ?? usageObj.contextWindow,
        );
        if (inputTokens > 0 || outputTokens > 0) {
          events.push({
            type: 'usage',
            usage: {
              inputTokens,
              outputTokens,
              ...(contextWindow > 0 ? { contextWindow } : {}),
            },
          });
        }
      }

      const deniedActions = Array.isArray(result.denied_actions)
        ? result.denied_actions
        : Array.isArray(parsed.denied_actions)
          ? parsed.denied_actions
          : [];
      if (deniedActions.length > 0) {
        deniedActions.forEach((entry, index) => {
          let toolName = 'denied_action';
          let label = 'Action denied by AGY execution mode';
          let detail: string | undefined;

          if (typeof entry === 'string' && entry.trim()) {
            detail = entry.trim().slice(0, 400);
          } else if (isRecord(entry)) {
            const entryTool =
              nonEmptyString(entry.tool_name) ??
              nonEmptyString(entry.tool) ??
              nonEmptyString(entry.name) ??
              nonEmptyString(entry.action);
            if (entryTool) {
              toolName = entryTool;
              label = `Action denied: ${entryTool}`;
            }
            const reason =
              nonEmptyString(entry.reason) ??
              nonEmptyString(entry.message) ??
              nonEmptyString(entry.detail) ??
              extractToolDetailFromRecord(entry);
            if (reason) {
              detail = reason.slice(0, 400);
            } else {
              try {
                const serialized = JSON.stringify(entry);
                if (serialized && serialized !== '{}') {
                  detail = serialized.slice(0, 400);
                }
              } catch {
                // Ignore serialization failure
              }
            }
          }

          events.push({
            type: 'cli_tool_activity',
            callId: `agy-denied-${index + 1}`,
            toolName,
            label,
            detail:
              detail ??
              'Action refused by AGY execution mode policy (for example, read-only plan mode).',
            status: 'error',
          });
        });
      }

      const status = typeof result.status === 'string' ? result.status.trim().toUpperCase() : '';
      const finishedReason =
        nonEmptyString(result.finished_reason) ??
        nonEmptyString(result.finish_reason) ??
        nonEmptyString(result.stop_reason);
      const normalizedFinishedReason = finishedReason?.toLowerCase() ?? '';
      const resultError = extractErrorMessage(result.error);

      if (
        ERROR_RESULT_STATUSES.has(status) ||
        ERROR_FINISHED_REASONS.has(normalizedFinishedReason) ||
        Boolean(resultError)
      ) {
        const message =
          resultError ||
          (normalizedFinishedReason === 'print_timeout'
            ? 'agy print-mode turn timed out (print_timeout)'
            : ERROR_FINISHED_REASONS.has(normalizedFinishedReason)
              ? `agy turn ended with ${finishedReason}`
              : status
                ? `agy returned status ${status}`
                : 'agy returned an error');
        events.push({
          type: 'error',
          message,
        });
        return { events, isResultEvent: true };
      }

      const responseText = nonEmptyRawString(result.response);
      if (responseText) {
        events.push({ type: 'text_delta', text: responseText });
      }

      events.push({ type: 'done', stopReason: finishedReason ?? 'end_turn' });

      return { events, isResultEvent: true };
    }

    case 'error': {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      const message =
        nonEmptyString(parsed.short_error) ??
        nonEmptyString(parsed.message) ??
        extractErrorMessage(parsed.error) ??
        'agy returned an error';
      const rawCode =
        parsed.error_code ||
        parsed.code ||
        (errObj ? errObj.error_code || errObj.code : undefined);
      const code =
        rawCode && String(rawCode).trim().length > 0
          ? String(rawCode).trim()
          : undefined;
      const retryableVal = parsed.retryable ?? (errObj ? errObj.retryable : undefined);

      events.push({
        type: 'error',
        message,
        ...(code !== undefined ? { code } : {}),
        ...(retryableVal !== undefined ? { retryable: Boolean(retryableVal) } : {}),
      });
      return { events, isResultEvent: false };
    }

    default:
      return { events, isResultEvent: false };
  }
}

/**
 * Parses a single NDJSON or AGY_ERROR line emitted by `agy --output-format stream-json`.
 */
export function parseAgyStreamLine(line: string): ProviderTurnEvent[] {
  return parseAgyStreamLineDetailed(line).events;
}

function resolveAgyMode(input: ProviderTurnInput): AgyExecutionMode {
  const canEdit = Boolean(input.capabilities?.proposeEdit);
  const canRun = Boolean(input.capabilities?.runCommand);

  // Non-interactive `agy --print=...` has no interactive Crew approval bridge.
  // Fail closed to read-only `plan` mode whenever Plan-Only is active, room approval
  // policy is not `auto`, or both write capabilities are disabled.
  if (input.planOnly === true || input.approvalPolicy !== 'auto' || (!canEdit && !canRun)) {
    return 'plan';
  }
  if (canEdit && canRun) {
    return 'auto';
  }
  if (canEdit) {
    return 'accept-edits';
  }
  return 'plan';
}

function clampPromptBytes(text: string, maxBytes = MAX_ARG_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const suffix = '\n\n[Truncated to fit CLI argument limit]';
  const targetBytes = Math.max(1024, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= targetBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${text.slice(0, cut)}${suffix}`;
}

/**
 * Returns whether `--effort` should be forwarded to `agy 1.6.1` for the given model.
 * `agy 1.6.1` hard-fails when `--model` already encodes an effort suffix or does not
 * support `--effort` (such as `gemini-4-neon`).
 */
export function shouldPassAgyEffort(
  model: string | undefined,
  effort: EffortLevel | undefined,
): boolean {
  if (!effort) return false;
  const normalizedModel = model?.trim().toLowerCase();
  if (!normalizedModel) return true;
  if (
    normalizedModel === 'gemini-4-neon' ||
    MODEL_EFFORT_SUFFIX_RE.test(normalizedModel)
  ) {
    return false;
  }
  return true;
}

function shouldRetryWithoutConversation(
  code: number | null,
  errorEvt: AgyErrorEvent,
  combinedText: string,
): boolean {
  if (AGY_CONVERSATION_NOT_FOUND_RE.test(combinedText)) {
    return true;
  }
  if (code === 0) {
    return false;
  }
  const normalizedCode = errorEvt.code?.trim().toUpperCase();
  if (normalizedCode && AGY_NON_SESSION_ERROR_CODES.has(normalizedCode)) {
    return false;
  }
  if (errorEvt.retryable === true) {
    return false;
  }
  return true;
}

function buildAgyArgs(
  input: ProviderTurnInput,
  model: string,
  effort: EffortLevel | undefined,
  options?: { omitEffort?: boolean; ignoreCliSessionId?: boolean },
): { args: string[]; passedEffort: boolean; passedConversation: boolean } {
  const mode = resolveAgyMode(input);
  const resumeSessionId = options?.ignoreCliSessionId
    ? undefined
    : sanitizeCliOptionValue(input.cliSessionId);
  const passEffort = !options?.omitEffort && shouldPassAgyEffort(model, effort);

  // CRITICAL: All flags must precede `--print=<prompt>` because agy attaches the
  // prompt directly to `--print=...`. Never pass `--dangerously-skip-permissions`.
  const args: string[] = [
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--mode',
    mode,
  ];

  if (model) {
    args.push('--model', model);
  }
  if (passEffort && effort) {
    args.push('--effort', effort);
  }
  if (resumeSessionId) {
    args.push('--conversation', resumeSessionId);
  }

  const rawPrompt = resumeSessionId
    ? formatCliResumePrompt(input, MAX_RESUME_PROMPT_CHARS)
    : formatCliPrompt(input, MAX_INITIAL_PROMPT_CHARS);
  const promptText = clampPromptBytes(rawPrompt) || 'Continue.';

  args.push(`--print=${promptText}`);
  return {
    args,
    passedEffort: passEffort,
    passedConversation: Boolean(resumeSessionId),
  };
}

function makeAgyDisposedError(): AgyErrorEvent {
  return {
    type: 'error',
    message: 'AGY CLI adapter disposed',
    code: 'adapter_disposed',
    retryable: false,
  };
}

/**
 * Creates a Crew `ProviderAdapter` backed by the local `agy` CLI (`--output-format stream-json`).
 */
export function createAgyCliAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const binary = nonEmptyString(config.binaryPath) ?? 'agy';
  const rawModel = config.model.trim();
  const modelValid = !rawModel || isSafeCliOptionValue(rawModel);
  const model = modelValid ? rawModel : '';
  const effort = sanitizeCliEffort(config.effort);
  const cwd = nonEmptyString(config.cwd) ?? process.cwd();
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
    provider: 'agy-cli',
    model: model || 'agy',
    nativeHarness: true,

    async *runTurn(input, signal) {
      if (disposed) {
        yield makeAgyDisposedError();
        return;
      }
      if (signal.aborted) return;

      if (!modelValid) {
        yield {
          type: 'error',
          message: `Invalid agy model name "${rawModel}": must not start with '-' or contain whitespace/control characters.`,
        };
        return;
      }

      const lock = await acquireTurnLock(signal);
      if (!lock.acquired) {
        if (lock.reason === 'disposed') {
          yield makeAgyDisposedError();
        }
        return;
      }

      const turnExitState: { promise: Promise<void> | null } = { promise: null };
      let omitEffort = false;
      let ignoreCliSessionId = false;
      let retriedWithoutEffort = false;
      let retriedWithoutConversation = false;

      try {
        while (true) {
          if (disposed) {
            yield makeAgyDisposedError();
            return;
          }
          if (signal.aborted) return;

          const { args, passedEffort, passedConversation } = buildAgyArgs(
            input,
            model,
            effort,
            { omitEffort, ignoreCliSessionId },
          );
          const canRetryEffort = passedEffort && !retriedWithoutEffort;
          const canRetryConversation = passedConversation && !retriedWithoutConversation;
          const canPotentiallyRetry = canRetryEffort || canRetryConversation;

          let child: ChildProcess;
          try {
            child = spawn(binary, args, {
              cwd,
              env: buildEnrichedEnv(),
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: CLI_SPAWN_DETACHED,
            });
          } catch (err) {
            const errno = err as NodeJS.ErrnoException;
            const message =
              errno?.code === 'ENOENT'
                ? `${binary} CLI not found on PATH. Install agy or choose another provider.`
                : `Failed to spawn ${binary} CLI: ${errno?.message ?? String(err)}`;
            yield {
              type: 'error',
              message,
              ...(errno?.code ? { code: errno.code } : {}),
            };
            return;
          }
          activeChildren.add(child);

          const queue: ProviderTurnEvent[] = [];
          let notify: (() => void) | null = null;
          let ended = false;
          let settled = false;
          let turnDisposed = false;
          const attemptControl: {
            retryAction: 'none' | 'omit_effort' | 'drop_conversation';
          } = { retryAction: 'none' };

          let emittedSessionId: string | undefined;
          let hasStreamedTextDelta = false;
          let emittedDone = false;
          let emittedError = false;
          let pendingDoneStopReason: string | undefined;
          let pendingError: AgyErrorEvent | null = null;

          const stdoutDecoder = new StringDecoder('utf8');
          const stderrDecoder = new StringDecoder('utf8');
          let stdoutLineBuf = '';
          let stderrLineBuf = '';
          let stderrTail = '';
          let stderrAgyError: AgyErrorEvent | null = null;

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

          const ensureChildTerminating = () => {
            if (
              child.pid !== undefined &&
              child.exitCode === null &&
              child.signalCode === null
            ) {
              turnExitState.promise = terminateChildProcessAndWait(child, 1_500);
            }
          };

          const handleStdoutLine = (rawLine: string) => {
            const { events, isResultEvent } = parseAgyStreamLineDetailed(rawLine);
            for (const evt of events) {
              if (evt.type === 'session_id') {
                if (evt.sessionId === emittedSessionId) continue;
                emittedSessionId = evt.sessionId;
                push(evt);
                continue;
              }

              if (evt.type === 'text_delta') {
                if (isResultEvent && hasStreamedTextDelta) {
                  continue;
                }
                hasStreamedTextDelta = true;
                push(evt);
                continue;
              }

              if (evt.type === 'done') {
                // Defer emitting `done` until clean process `close` so AgentRunner
                // breaking on `done` never SIGTERMs a healthy `agy` process before it
                // flushes conversation state to disk.
                pendingDoneStopReason = evt.stopReason ?? pendingDoneStopReason ?? 'end_turn';
                continue;
              }

              if (evt.type === 'error') {
                if (canPotentiallyRetry && !hasStreamedTextDelta) {
                  pendingError = pendingError ?? evt;
                } else if (!emittedError) {
                  emittedError = true;
                  push(evt);
                }
                continue;
              }

              push(evt);
            }
          };

          const drainStdout = (chunkText: string, flush: boolean) => {
            stdoutLineBuf += chunkText;
            let newlineIdx = stdoutLineBuf.indexOf('\n');
            while (newlineIdx !== -1) {
              let line = stdoutLineBuf.slice(0, newlineIdx);
              stdoutLineBuf = stdoutLineBuf.slice(newlineIdx + 1);
              if (line.endsWith('\r')) {
                line = line.slice(0, -1);
              }
              handleStdoutLine(line);
              newlineIdx = stdoutLineBuf.indexOf('\n');
            }
            if (flush) {
              const trailing = stdoutLineBuf.endsWith('\r')
                ? stdoutLineBuf.slice(0, -1)
                : stdoutLineBuf;
              stdoutLineBuf = '';
              if (trailing.trim()) {
                handleStdoutLine(trailing);
              }
            }
          };

          const handleStderrLine = (rawLine: string) => {
            const trimmed = rawLine.trim();
            if (trimmed.startsWith(AGY_ERROR_PREFIX)) {
              stderrAgyError = parseAgyErrorLine(trimmed);
            }
          };

          const drainStderr = (chunkText: string, flush: boolean) => {
            if (chunkText) {
              stderrTail += chunkText;
              if (stderrTail.length > MAX_STDERR_CHARS) {
                stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
              }
              stderrLineBuf += chunkText;
            }
            let newlineIdx = stderrLineBuf.indexOf('\n');
            while (newlineIdx !== -1) {
              let line = stderrLineBuf.slice(0, newlineIdx);
              stderrLineBuf = stderrLineBuf.slice(newlineIdx + 1);
              if (line.endsWith('\r')) {
                line = line.slice(0, -1);
              }
              handleStderrLine(line);
              newlineIdx = stderrLineBuf.indexOf('\n');
            }
            if (flush) {
              const trailing = stderrLineBuf.endsWith('\r')
                ? stderrLineBuf.slice(0, -1)
                : stderrLineBuf;
              stderrLineBuf = '';
              if (trailing.trim()) {
                handleStderrLine(trailing);
              }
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
            if (!emittedError && !emittedDone) {
              emittedError = true;
              push(makeAgyDisposedError());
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
            const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
            if (text) {
              drainStdout(text, false);
            }
          });

          child.stderr?.on('data', (chunk: Buffer | string) => {
            if (signal.aborted || turnDisposed) return;
            const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
            if (text) {
              drainStderr(text, false);
            }
          });

          child.on('error', (err: NodeJS.ErrnoException) => {
            activeChildren.delete(child);
            if (signal.aborted || turnDisposed || settled) {
              finish();
              return;
            }
            settled = true;
            emittedError = true;
            const message =
              err.code === 'ENOENT'
                ? `${binary} CLI not found on PATH. Install agy or choose another provider.`
                : `Failed to spawn ${binary} CLI: ${err.message}`;
            push({
              type: 'error',
              message,
              ...(err.code ? { code: err.code } : {}),
            });
            finish();
          });

          child.on('close', (code, termSignal) => {
            activeChildren.delete(child);
            if (signal.aborted || turnDisposed || settled) {
              finish();
              return;
            }
            settled = true;

            drainStdout(stdoutDecoder.end(), true);
            drainStderr(stderrDecoder.end(), true);

            const effectiveError: AgyErrorEvent | null =
              pendingError ??
              stderrAgyError ??
              (code !== 0
                ? {
                    type: 'error',
                    message: stderrTail.trim().slice(-800)
                      ? `${binary} exited with code ${code ?? termSignal}: ${stderrTail.trim().slice(-800)}`
                      : `${binary} exited abnormally (code=${code ?? 'null'}, signal=${termSignal ?? 'none'})`,
                    ...(code !== null ? { code: String(code) } : {}),
                  }
                : null);

            if (effectiveError && !emittedError) {
              const combinedErrorText = [
                effectiveError.message,
                stderrAgyError?.message,
                stderrTail,
              ]
                .filter(Boolean)
                .join('\n');

              if (
                canRetryEffort &&
                !hasStreamedTextDelta &&
                AGY_EFFORT_CONFLICT_RE.test(combinedErrorText)
              ) {
                attemptControl.retryAction = 'omit_effort';
                finish();
                return;
              }

              if (
                canRetryConversation &&
                !hasStreamedTextDelta &&
                shouldRetryWithoutConversation(code, effectiveError, combinedErrorText)
              ) {
                attemptControl.retryAction = 'drop_conversation';
                finish();
                return;
              }

              emittedError = true;
              push(effectiveError);
              finish();
              return;
            }

            if (code === 0 && !emittedError && !emittedDone) {
              emittedDone = true;
              push({ type: 'done', stopReason: pendingDoneStopReason ?? 'end_turn' });
            }

            finish();
          });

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

          if (turnDisposed || disposed || signal.aborted) {
            return;
          }

          if (attemptControl.retryAction === 'omit_effort' && !retriedWithoutEffort) {
            retriedWithoutEffort = true;
            omitEffort = true;
            continue;
          }

          if (attemptControl.retryAction === 'drop_conversation' && !retriedWithoutConversation) {
            retriedWithoutConversation = true;
            ignoreCliSessionId = true;
            continue;
          }

          return;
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
