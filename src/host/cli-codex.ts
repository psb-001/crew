// Codex CLI Provider Adapter — Persistent `codex app-server --stdio` (JSON-RPC 2.0 NDJSON)
// with automatic fallback to `codex exec --json` (JSONL) for older Codex CLI builds.

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
  type CliApprovalRequest,
  type ProviderAdapter,
  type ProviderTurnEvent,
  type ProviderTurnInput,
  type RealProviderAdapterConfig,
} from './cli-types';

type CodexSandboxMode = 'read-only' | 'workspace-write';
type CodexSandboxPolicy = { type: 'readOnly' } | { type: 'workspaceWrite' };
type CodexApprovalPolicy = 'on-request' | 'untrusted' | 'never';
type JsonRpcId = number | string;

interface PendingRpcRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanup?: () => void;
}

interface TrackedCommandInfo {
  command?: string;
  label: string;
  detail?: string;
}

interface TrackedFileChangeInfo {
  relativePath?: string;
  diff?: string;
  paths: string[];
  label: string;
  detail?: string;
}

interface ActiveTurnState {
  input: ProviderTurnInput;
  signal: AbortSignal;
  threadId: string | null;
  turnId: string | null;
  push: (evt: ProviderTurnEvent) => void;
  finish: () => void;
  onCancel: (fn: () => void) => () => void;
  finished: boolean;
  streamedAgentMessageIds: Set<string>;
  streamedReasoningIds: Set<string>;
  trackedCommands: Map<string, TrackedCommandInfo>;
  trackedFileChanges: Map<string, TrackedFileChangeInfo>;
  latestUsage: { inputTokens: number; outputTokens: number; contextWindow?: number } | null;
}

class JsonRpcResponseError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = 'JsonRpcResponseError';
    this.code = code;
    this.data = data;
  }
}

class AppServerStartupError extends Error {
  readonly code?: string;
  readonly binaryMissing: boolean;

  constructor(message: string, options?: { code?: string; binaryMissing?: boolean }) {
    super(message);
    this.name = 'AppServerStartupError';
    this.code = options?.code;
    this.binaryMissing = Boolean(options?.binaryMissing);
  }
}

const INIT_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 30_000;
const INTERRUPT_TIMEOUT_MS = 3_000;
const STEER_TIMEOUT_MS = 10_000;
const MAX_STDERR_CHARS = 16_384;
const MAX_DETAIL_CHARS = 2_000;
const MAX_DIFF_CHARS = 16_000;

// ============================================================================
// Security Policy & Formatting Helpers
// ============================================================================

/**
 * Maps Crew room/agent permissions to Codex sandbox & approval policy.
 * SECURITY-CRITICAL: never produces 'danger-full-access' or bypass flags, and
 * never pairs 'workspace-write' with 'on-request' when approvals are required or
 * capabilities are split.
 */
function resolveCodexPolicy(input: ProviderTurnInput): {
  sandbox: CodexSandboxMode;
  sandboxPolicy: CodexSandboxPolicy;
  approvalPolicy: CodexApprovalPolicy;
} {
  const canEdit = Boolean(input.capabilities?.proposeEdit);
  const canRun = Boolean(input.capabilities?.runCommand);

  if (input.planOnly === true || (!canEdit && !canRun)) {
    return {
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'on-request',
    };
  }

  if (input.approvalPolicy === 'auto' && canEdit && canRun) {
    return {
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite' },
      approvalPolicy: 'never',
    };
  }

  // Fail closed to read-only + untrusted whenever approvals are required or
  // capabilities are split (canEdit !== canRun) so Codex cannot silently apply
  // in-workspace patches or run shell commands without going through Crew's
  // interactive approval + capability + path containment checks.
  return {
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly' },
    approvalPolicy: 'untrusted',
  };
}

/**
 * Formats the JSON-RPC response payload for Codex approval ServerRequests.
 * Legacy v1 methods (`execCommandApproval`, `applyPatchApproval`) expect the
 * `ReviewDecision` enum (`'approved'` or `{ denied: { rejection } }`), whereas
 * v2 methods (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`)
 * expect `'accept' | 'decline'`.
 */
function buildApprovalResponse(
  method: string,
  decision: 'accept' | 'decline',
): Record<string, unknown> {
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    return decision === 'accept'
      ? { decision: 'approved' }
      : { decision: { denied: { rejection: 'Declined by Crew approval policy' } } };
  }
  return { decision: decision === 'accept' ? 'accept' : 'decline' };
}

/**
 * Non-interactive `codex exec` fallback has no interactive ServerRequest approval channel.
 * Fail closed to `read-only` unless Plan-Only is off, room approval policy is `auto`, AND
 * both `proposeEdit` and `runCommand` are enabled.
 */
function resolveCodexExecFallbackSandbox(input: ProviderTurnInput): CodexSandboxMode {
  if (
    input.planOnly !== true &&
    input.approvalPolicy === 'auto' &&
    input.capabilities?.proposeEdit === true &&
    input.capabilities?.runCommand === true
  ) {
    return 'workspace-write';
  }
  return 'read-only';
}

function truncateText(value: string, maxLen: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
}

function truncateBlock(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, Math.max(0, maxLen - 16))}\n…[truncated]`;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function toRelativePath(rawPath: string, cwd: string): string {
  if (!rawPath) return rawPath;
  if (!path.isAbsolute(rawPath)) return rawPath;
  const rel = path.relative(cwd, rawPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return rawPath;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === 'string') {
      parts.push(entry);
    } else if (isRecord(entry) && typeof entry.text === 'string') {
      parts.push(entry.text);
    }
  }
  return parts.join('');
}

function joinStringArray(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0).join('\n');
}

function formatCommandValue(command: unknown): string {
  if (typeof command === 'string') return command.trim();
  if (Array.isArray(command)) {
    return command
      .filter((part): part is string => typeof part === 'string')
      .join(' ')
      .trim();
  }
  return '';
}

function safeJsonPreview(value: unknown, maxLen = 400): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? truncateBlock(trimmed, maxLen) : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized === '{}' || serialized === '[]') return undefined;
    return truncateBlock(serialized, maxLen);
  } catch {
    return undefined;
  }
}

function extractMovePaths(record: Record<string, unknown>): string[] {
  const candidates: Array<string | undefined> = [
    nonEmptyString(record.move_path),
    nonEmptyString(record.movePath),
  ];
  if (isRecord(record.kind)) {
    candidates.push(
      nonEmptyString(record.kind.move_path),
      nonEmptyString(record.kind.movePath),
    );
  }
  const result: string[] = [];
  for (const candidate of candidates) {
    if (candidate && !result.includes(candidate)) {
      result.push(candidate);
    }
  }
  return result;
}

function extractFileChangesSummary(
  changesRaw: unknown,
  cwd?: string,
): { paths: string[]; relativePath?: string; diff?: string; label: string; detail?: string } {
  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const diffParts: string[] = [];

  const addPath = (rawPath: string | undefined): string | undefined => {
    if (!rawPath) return undefined;
    const displayPath = cwd ? toRelativePath(rawPath, cwd) : rawPath;
    if (displayPath && !seenPaths.has(displayPath)) {
      seenPaths.add(displayPath);
      paths.push(displayPath);
    }
    return displayPath;
  };

  if (Array.isArray(changesRaw)) {
    for (const entry of changesRaw) {
      if (!isRecord(entry)) continue;
      const rawPath = nonEmptyString(entry.path);
      const displayPath = addPath(rawPath);
      const movePaths = extractMovePaths(entry);
      for (const movePath of movePaths) {
        addPath(movePath);
      }
      const entryDiff = nonEmptyString(entry.diff) ?? nonEmptyString(entry.unified_diff);
      if (entryDiff) {
        diffParts.push(displayPath ? `--- ${displayPath}\n${entryDiff}` : entryDiff);
      } else if (displayPath && movePaths.length > 0) {
        const displayMoves = movePaths.map((mp) => (cwd ? toRelativePath(mp, cwd) : mp));
        diffParts.push(`[move] ${displayPath} -> ${displayMoves.join(', ')}`);
      }
    }
  } else if (isRecord(changesRaw)) {
    for (const [rawPath, change] of Object.entries(changesRaw)) {
      const displayPath = addPath(nonEmptyString(rawPath));
      if (!isRecord(change)) continue;
      const movePaths = extractMovePaths(change);
      for (const movePath of movePaths) {
        addPath(movePath);
      }
      const unifiedDiff = nonEmptyString(change.unified_diff) ?? nonEmptyString(change.diff);
      const content = nonEmptyString(change.content);
      const changeType =
        nonEmptyString(change.type) ??
        (isRecord(change.kind) ? nonEmptyString(change.kind.type) : undefined);
      if (unifiedDiff) {
        diffParts.push(displayPath ? `--- ${displayPath}\n${unifiedDiff}` : unifiedDiff);
      } else if (content) {
        const prefix = changeType ? `[${changeType}] ` : '';
        diffParts.push(`${prefix}${displayPath ?? ''}\n${content}`);
      } else if (displayPath && movePaths.length > 0) {
        const displayMoves = movePaths.map((mp) => (cwd ? toRelativePath(mp, cwd) : mp));
        diffParts.push(`[move] ${displayPath} -> ${displayMoves.join(', ')}`);
      }
    }
  }

  let label = 'Edit files';
  if (paths.length === 1) {
    label = `Edit: ${truncateText(paths[0], 80)}`;
  } else if (paths.length > 1) {
    const preview = paths.slice(0, 3).join(', ');
    const suffix = paths.length > 3 ? ` (+${paths.length - 3} more)` : '';
    label = `Edit ${paths.length} files: ${truncateText(preview + suffix, 80)}`;
  }

  const diff = diffParts.length > 0 ? truncateBlock(diffParts.join('\n\n'), MAX_DIFF_CHARS) : undefined;
  const detail =
    paths.length > 0
      ? truncateBlock(paths.join('\n'), MAX_DETAIL_CHARS)
      : diff
        ? truncateBlock(diff, MAX_DETAIL_CHARS)
        : undefined;

  return {
    paths,
    relativePath: paths[0],
    diff,
    label,
    detail,
  };
}

function isToolItemType(itemType: string): boolean {
  switch (itemType) {
    case 'commandExecution':
    case 'command_execution':
    case 'fileChange':
    case 'file_change':
    case 'mcpToolCall':
    case 'mcp_tool_call':
    case 'webSearch':
    case 'web_search':
    case 'dynamicToolCall':
    case 'dynamic_tool_call':
    case 'collabAgentToolCall':
    case 'collab_agent_tool_call':
    case 'imageView':
    case 'image_view':
    case 'imageGeneration':
    case 'image_generation':
    case 'functionCallOutput':
    case 'function_call_output':
      return true;
    default:
      return false;
  }
}

function buildToolActivityInfo(
  item: Record<string, unknown>,
  cwd?: string,
): { callId: string; toolName: string; label: string; detail?: string } {
  const itemType = typeof item.type === 'string' ? item.type : 'tool';
  const callId = nonEmptyString(item.id) ?? nonEmptyString(item.callId) ?? nonEmptyString(item.call_id) ?? itemType;

  switch (itemType) {
    case 'commandExecution':
    case 'command_execution': {
      const cmd = formatCommandValue(item.command);
      const label = cmd ? `Run: ${truncateText(cmd, 80)}` : 'Run command';
      const output =
        nonEmptyString(item.aggregatedOutput) ?? nonEmptyString(item.aggregated_output);
      const exitCode =
        typeof item.exitCode === 'number'
          ? item.exitCode
          : typeof item.exit_code === 'number'
            ? item.exit_code
            : undefined;
      const detailParts: string[] = [];
      if (cmd) detailParts.push(cmd);
      if (exitCode !== undefined) detailParts.push(`exit ${exitCode}`);
      if (output) detailParts.push(truncateBlock(output, 800));
      return {
        callId,
        toolName: itemType,
        label,
        detail: detailParts.length > 0 ? truncateBlock(detailParts.join('\n'), MAX_DETAIL_CHARS) : undefined,
      };
    }
    case 'fileChange':
    case 'file_change': {
      const summary = extractFileChangesSummary(item.changes ?? item.fileChanges, cwd);
      return {
        callId,
        toolName: itemType,
        label: summary.label,
        detail: summary.detail,
      };
    }
    case 'mcpToolCall':
    case 'mcp_tool_call': {
      const server = nonEmptyString(item.server);
      const tool = nonEmptyString(item.tool);
      const label =
        server && tool
          ? `MCP: ${server}.${tool}`
          : tool
            ? `MCP: ${tool}`
            : server
              ? `MCP: ${server}`
              : 'MCP tool call';
      const errObj = isRecord(item.error) ? nonEmptyString(item.error.message) : nonEmptyString(item.error);
      const detail = errObj ?? safeJsonPreview(item.arguments);
      return { callId, toolName: itemType, label, detail };
    }
    case 'webSearch':
    case 'web_search': {
      const query = nonEmptyString(item.query);
      const label = query ? `Search: ${truncateText(query, 80)}` : 'Web search';
      return { callId, toolName: itemType, label, detail: query };
    }
    case 'dynamicToolCall':
    case 'dynamic_tool_call':
    case 'collabAgentToolCall':
    case 'collab_agent_tool_call': {
      const tool = nonEmptyString(item.tool) ?? itemType;
      const label = `Tool: ${truncateText(tool, 80)}`;
      const detail = safeJsonPreview(item.arguments ?? item.prompt);
      return { callId, toolName: itemType, label, detail };
    }
    case 'imageView':
    case 'image_view': {
      const imgPath = nonEmptyString(item.path);
      const displayPath = imgPath && cwd ? toRelativePath(imgPath, cwd) : imgPath;
      return {
        callId,
        toolName: itemType,
        label: displayPath ? `View image: ${truncateText(displayPath, 70)}` : 'View image',
        detail: displayPath,
      };
    }
    default: {
      const name = nonEmptyString(item.name) ?? nonEmptyString(item.tool) ?? itemType;
      return {
        callId,
        toolName: itemType,
        label: `Tool: ${truncateText(name, 80)}`,
        detail: safeJsonPreview(item.arguments ?? item.output),
      };
    }
  }
}

function resolveCompletedToolStatus(item: Record<string, unknown>): 'done' | 'error' {
  const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  if (
    rawStatus === 'failed' ||
    rawStatus === 'declined' ||
    rawStatus === 'error' ||
    rawStatus === 'interrupted'
  ) {
    return 'error';
  }
  if (item.success === false) {
    return 'error';
  }
  if (item.error !== undefined && item.error !== null && item.error !== false) {
    return 'error';
  }
  const exitCode =
    typeof item.exitCode === 'number'
      ? item.exitCode
      : typeof item.exit_code === 'number'
        ? item.exit_code
        : null;
  if (exitCode !== null && exitCode !== 0) {
    return 'error';
  }
  return 'done';
}

function extractTokenUsage(
  raw: unknown,
): { inputTokens: number; outputTokens: number; contextWindow?: number } | null {
  if (!isRecord(raw)) return null;

  const container = isRecord(raw.tokenUsage)
    ? raw.tokenUsage
    : isRecord(raw.token_usage)
      ? raw.token_usage
      : isRecord(raw.usage)
        ? raw.usage
        : raw;

  const contextWindowRaw =
    typeof container.modelContextWindow === 'number'
      ? container.modelContextWindow
      : typeof container.model_context_window === 'number'
        ? container.model_context_window
        : typeof container.contextWindow === 'number'
          ? container.contextWindow
          : undefined;
  const contextWindow =
    typeof contextWindowRaw === 'number' && contextWindowRaw > 0 ? contextWindowRaw : undefined;

  const readBreakdown = (obj: unknown): { inputTokens: number; outputTokens: number } | null => {
    if (!isRecord(obj)) return null;
    const inputRaw =
      typeof obj.inputTokens === 'number'
        ? obj.inputTokens
        : typeof obj.input_tokens === 'number'
          ? obj.input_tokens
          : undefined;
    const outputRaw =
      typeof obj.outputTokens === 'number'
        ? obj.outputTokens
        : typeof obj.output_tokens === 'number'
          ? obj.output_tokens
          : undefined;
    if (inputRaw === undefined && outputRaw === undefined) return null;
    return {
      inputTokens: Math.max(0, inputRaw ?? 0),
      outputTokens: Math.max(0, outputRaw ?? 0),
    };
  };

  const lastUsage = readBreakdown(container.last);
  const totalUsage = readBreakdown(container.total);
  const directUsage = readBreakdown(container);

  const chosen =
    lastUsage && (lastUsage.inputTokens > 0 || lastUsage.outputTokens > 0)
      ? lastUsage
      : totalUsage ?? lastUsage ?? directUsage;

  if (!chosen) return null;
  if (chosen.inputTokens === 0 && chosen.outputTokens === 0 && contextWindow === undefined) {
    return null;
  }

  return {
    inputTokens: chosen.inputTokens,
    outputTokens: chosen.outputTokens,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  if (!isRecord(payload)) return fallback;
  if (isRecord(payload.error)) {
    const msg = nonEmptyString(payload.error.message);
    const details = nonEmptyString(payload.error.additionalDetails);
    if (msg && details && !msg.includes(details)) {
      return `${msg} (${details})`;
    }
    if (msg) return msg;
    if (details) return details;
  }
  const direct = nonEmptyString(payload.message) ?? nonEmptyString(payload.error);
  return direct ?? fallback;
}

function extractThreadIdFromResult(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  if (isRecord(result.thread)) {
    const nested = nonEmptyString(result.thread.id);
    if (nested) return nested;
  }
  return nonEmptyString(result.threadId) ?? nonEmptyString(result.thread_id);
}

function extractTurnIdFromResult(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  if (isRecord(result.turn)) {
    const nested = nonEmptyString(result.turn.id);
    if (nested) return nested;
  }
  return nonEmptyString(result.turnId) ?? nonEmptyString(result.turn_id);
}

// ============================================================================
// 1. Exported JSONL Parser (`codex exec --json`)
// ============================================================================

export function parseCodexJsonlLine(line: string): ProviderTurnEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!isRecord(parsed)) return [];
  const eventType = typeof parsed.type === 'string' ? parsed.type : '';
  if (!eventType) return [];

  switch (eventType) {
    case 'thread.started': {
      const sessionId =
        nonEmptyString(parsed.thread_id) ??
        nonEmptyString(parsed.threadId) ??
        (isRecord(parsed.thread) ? nonEmptyString(parsed.thread.id) : undefined);
      return sessionId ? [{ type: 'session_id', sessionId }] : [];
    }

    case 'item.started': {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (!item) return [];
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (!isToolItemType(itemType)) return [];
      const info = buildToolActivityInfo(item);
      return [
        {
          type: 'cli_tool_activity',
          callId: info.callId,
          toolName: info.toolName,
          label: info.label,
          ...(info.detail !== undefined ? { detail: info.detail } : {}),
          status: 'running',
        },
      ];
    }

    case 'item.completed': {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (!item) return [];
      const itemType = typeof item.type === 'string' ? item.type : '';

      if (itemType === 'agent_message' || itemType === 'agentMessage') {
        const text =
          typeof item.text === 'string' ? item.text : extractTextFromContent(item.content);
        return text ? [{ type: 'text_delta', text }] : [];
      }

      if (itemType === 'reasoning') {
        const text =
          typeof item.text === 'string'
            ? item.text
            : joinStringArray(item.summary) || joinStringArray(item.content);
        return text ? [{ type: 'thinking', text }] : [];
      }

      if (isToolItemType(itemType)) {
        const info = buildToolActivityInfo(item);
        return [
          {
            type: 'cli_tool_activity',
            callId: info.callId,
            toolName: info.toolName,
            label: info.label,
            ...(info.detail !== undefined ? { detail: info.detail } : {}),
            status: resolveCompletedToolStatus(item),
          },
        ];
      }

      return [];
    }

    case 'turn.completed': {
      const events: ProviderTurnEvent[] = [];
      const usage = extractTokenUsage(parsed);
      if (usage) {
        events.push({ type: 'usage', usage });
      }
      const stopReason = nonEmptyString(parsed.status) ?? 'completed';
      events.push({ type: 'done', stopReason });
      return events;
    }

    case 'turn.failed':
    case 'error': {
      const message = extractErrorMessage(parsed, 'Codex execution failed');
      return [{ type: 'error', message }];
    }

    default:
      return [];
  }
}

// ============================================================================
// 2. Exported Codex CLI Adapter (App-Server Primary + Exec JSONL Fallback)
// ============================================================================

export function createCodexCliAdapter(config: RealProviderAdapterConfig): ProviderAdapter {
  const binary = config.binaryPath?.trim() || 'codex';
  const rawModel = config.model.trim();
  const modelValid = !rawModel || isSafeCliOptionValue(rawModel);
  const model = modelValid ? rawModel : '';
  const effort = sanitizeCliEffort(config.effort);
  const cwd = path.resolve(config.cwd || process.cwd());

  // Persistent `codex app-server --stdio` state
  let serverChild: ChildProcess | null = null;
  let teardownPromise: Promise<void> | null = null;
  let serverInitialized = false;
  let appServerUnavailable = false;
  let disposed = false;
  let nextRpcId = 1;
  let activeThreadId: string | null = null;
  let activeTurn: ActiveTurnState | null = null;
  let turnQueueTail: Promise<void> = Promise.resolve();
  let stdoutBuffer = '';
  let stdoutDecoder = new StringDecoder('utf8');
  let stderrTail = '';
  const activeFallbackChildren = new Set<ChildProcess>();
  const fallbackDisposeHooks = new Set<() => void>();
  const disposeCancelCallbacks = new Set<() => void>();
  const pendingRequests = new Map<number, PendingRpcRequest>();
  const interruptedTurnIds = new Set<string>();

  function isServerAlive(): boolean {
    return Boolean(
      serverChild &&
        serverChild.exitCode === null &&
        !serverChild.killed &&
        serverChild.stdin &&
        !serverChild.stdin.destroyed &&
        serverChild.stdin.writable,
    );
  }

  function appendStderr(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (!text) return;
    stderrTail += text;
    if (stderrTail.length > MAX_STDERR_CHARS) {
      stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
    }
  }

  function rejectAllPending(err: Error): void {
    for (const [id, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pendingRequests.delete(id);
      pending.reject(err);
    }
  }

  function writeJsonLine(payload: Record<string, unknown>): boolean {
    if (!isServerAlive() || !serverChild?.stdin) return false;
    try {
      serverChild.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function sendRpcResponse(id: JsonRpcId, result: Record<string, unknown>): void {
    writeJsonLine({ jsonrpc: '2.0', id, result });
  }

  function sendRpcErrorResponse(id: JsonRpcId, code: number, message: string): void {
    writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function sendNotification(method: string, params: Record<string, unknown>): boolean {
    return writeJsonLine({ jsonrpc: '2.0', method, params });
  }

  function sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`Codex app-server request '${method}' aborted`));
    }
    if (!isServerAlive()) {
      return Promise.reject(new Error(`Codex app-server is not running (cannot call ${method})`));
    }
    const id = nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal && onSignalAbort) {
          signal.removeEventListener('abort', onSignalAbort);
        }
      };

      const onSignalAbort = signal
        ? () => {
            const pending = pendingRequests.get(id);
            if (!pending) return;
            clearTimeout(pending.timer);
            pendingRequests.delete(id);
            cleanupAbort();
            pending.reject(new Error(`Codex app-server request '${method}' aborted`));
          }
        : undefined;

      if (signal && onSignalAbort) {
        signal.addEventListener('abort', onSignalAbort, { once: true });
      }

      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        cleanupAbort();
        reject(new Error(`Codex app-server request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      pendingRequests.set(id, { method, resolve, reject, timer, cleanup: cleanupAbort });

      const written = writeJsonLine({ jsonrpc: '2.0', id, method, params });
      if (!written) {
        clearTimeout(timer);
        cleanupAbort();
        pendingRequests.delete(id);
        reject(new Error(`Failed to write '${method}' request to Codex app-server stdin`));
      }
    });
  }

  async function teardownAppServer(reason: string): Promise<void> {
    const prevTeardown = teardownPromise;
    const child = serverChild;
    serverChild = null;
    serverInitialized = false;
    activeThreadId = null;
    stdoutBuffer = '';
    stdoutDecoder = new StringDecoder('utf8');
    interruptedTurnIds.clear();
    rejectAllPending(new Error(reason));

    if (!child) {
      if (prevTeardown) {
        await prevTeardown;
      }
      return;
    }

    const currentTeardown = Promise.all([
      prevTeardown ?? Promise.resolve(),
      terminateChildProcessAndWait(child, 1_500),
    ]).then(() => undefined);

    const tracked = currentTeardown.finally(() => {
      if (teardownPromise === tracked) {
        teardownPromise = null;
      }
    });
    teardownPromise = tracked;
    await tracked;
  }

  // --------------------------------------------------------------------------
  // Interactive ServerRequest Approval Bridge
  // --------------------------------------------------------------------------

  async function awaitApprovalWithAbort(
    requestApproval: (req: CliApprovalRequest) => Promise<'accept' | 'decline'>,
    req: CliApprovalRequest,
    turn: ActiveTurnState,
  ): Promise<'accept' | 'decline'> {
    const { signal } = turn;
    if (signal.aborted || turn.finished || disposed) return 'decline';
    return new Promise<'accept' | 'decline'>((resolve) => {
      let settled = false;
      let unsubTurnCancel: (() => void) | null = null;
      const onCancel = () => finish('decline');

      const finish = (decision: 'accept' | 'decline') => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onCancel);
        unsubTurnCancel?.();
        unsubTurnCancel = null;
        disposeCancelCallbacks.delete(onCancel);
        resolve(decision);
      };

      signal.addEventListener('abort', onCancel, { once: true });
      disposeCancelCallbacks.add(onCancel);
      unsubTurnCancel = turn.onCancel(onCancel);

      if (settled) return;

      Promise.resolve()
        .then(() => requestApproval(req))
        .then(
          (decision) =>
            finish(
              decision === 'accept' && !signal.aborted && !turn.finished && !disposed
                ? 'accept'
                : 'decline',
            ),
          () => finish('decline'),
        );
    });
  }

  async function handleServerRequest(
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const turn = activeTurn;
    const reqThreadId =
      nonEmptyString(params.threadId) ??
      nonEmptyString(params.thread_id) ??
      (isRecord(params.thread) ? nonEmptyString(params.thread.id) : undefined);
    const reqTurnId =
      nonEmptyString(params.turnId) ??
      nonEmptyString(params.turn_id) ??
      (isRecord(params.turn) ? nonEmptyString(params.turn.id) : undefined);

    const isStaleOrMismatchedRequest = (t: ActiveTurnState | null): boolean => {
      if (reqTurnId && interruptedTurnIds.has(reqTurnId)) return true;
      if (!t || !t.turnId) return true;
      if (reqTurnId && reqTurnId !== t.turnId) return true;
      if (reqThreadId && t.threadId && reqThreadId !== t.threadId) return true;
      return false;
    };

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      if (
        isStaleOrMismatchedRequest(turn) ||
        !turn ||
        turn.finished ||
        turn.signal.aborted ||
        disposed ||
        turn.input.planOnly === true ||
        !turn.input.capabilities?.runCommand ||
        typeof turn.input.requestApproval !== 'function'
      ) {
        sendRpcResponse(id, buildApprovalResponse(method, 'decline'));
        return;
      }

      const itemId = nonEmptyString(params.itemId) ?? nonEmptyString(params.callId);
      const tracked = itemId ? turn.trackedCommands.get(itemId) : undefined;
      const command = formatCommandValue(params.command) || tracked?.command || '';
      const reqCwd = nonEmptyString(params.cwd);
      const reason = nonEmptyString(params.reason);
      const label = command
        ? `Run command: ${truncateText(command, 80)}`
        : tracked?.label ?? 'Approve command execution';
      const detailParts = [
        command,
        reqCwd ? `cwd: ${reqCwd}` : '',
        reason ?? '',
      ].filter(Boolean);
      const detail =
        detailParts.length > 0
          ? truncateBlock(detailParts.join('\n'), MAX_DETAIL_CHARS)
          : 'Codex requested approval to run a command.';

      const decision = await awaitApprovalWithAbort(
        turn.input.requestApproval,
        {
          kind: 'command',
          ...(itemId ? { itemId } : {}),
          label,
          detail,
          ...(command ? { command } : {}),
          ...(reqCwd ? { cwd: reqCwd } : {}),
        },
        turn,
      );
      const finalDecision: 'accept' | 'decline' =
        decision === 'accept' &&
        !isStaleOrMismatchedRequest(turn) &&
        activeTurn === turn &&
        !turn.finished &&
        !turn.signal.aborted &&
        !disposed
          ? 'accept'
          : 'decline';
      sendRpcResponse(id, buildApprovalResponse(method, finalDecision));
      return;
    }

    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      if (
        isStaleOrMismatchedRequest(turn) ||
        !turn ||
        turn.finished ||
        turn.signal.aborted ||
        disposed ||
        turn.input.planOnly === true ||
        !turn.input.capabilities?.proposeEdit ||
        typeof turn.input.requestApproval !== 'function'
      ) {
        sendRpcResponse(id, buildApprovalResponse(method, 'decline'));
        return;
      }

      const itemId = nonEmptyString(params.itemId) ?? nonEmptyString(params.callId);
      const tracked = itemId ? turn.trackedFileChanges.get(itemId) : undefined;
      const changesSummary = extractFileChangesSummary(params.changes, cwd);
      const fileChangesSummary = extractFileChangesSummary(params.fileChanges, cwd);
      const paramPaths = [...new Set([...changesSummary.paths, ...fileChangesSummary.paths])];
      const paramRelativePath = changesSummary.relativePath ?? fileChangesSummary.relativePath;
      const paramDiff = changesSummary.diff ?? fileChangesSummary.diff;
      const topLevelMovePaths = extractMovePaths(params).map((p) => toRelativePath(p, cwd));

      const explicitPath =
        nonEmptyString(params.relativePath) ?? nonEmptyString(params.path);
      const relativePath =
        (explicitPath ? toRelativePath(explicitPath, cwd) : undefined) ??
        paramRelativePath ??
        tracked?.relativePath;
      const diff =
        nonEmptyString(params.diff) ??
        paramDiff ??
        tracked?.diff;
      const reason = nonEmptyString(params.reason);
      const grantRoot = nonEmptyString(params.grantRoot);

      const label = relativePath
        ? `Edit file: ${truncateText(relativePath, 80)}`
        : grantRoot
          ? `Edit files under ${truncateText(toRelativePath(grantRoot, cwd), 70)}`
          : tracked?.label ?? 'Approve file changes';

      const detailParts = [
        reason ?? '',
        grantRoot ? `root: ${toRelativePath(grantRoot, cwd)}` : '',
        relativePath ? `file: ${relativePath}` : '',
        !relativePath && tracked?.detail ? tracked.detail : '',
      ].filter(Boolean);
      const detail =
        detailParts.length > 0
          ? truncateBlock(detailParts.join('\n'), MAX_DETAIL_CHARS)
          : 'Codex requested approval to modify files.';

      const targetPathSet = new Set<string>();
      if (explicitPath) targetPathSet.add(explicitPath);
      if (grantRoot) targetPathSet.add(grantRoot);
      for (const p of topLevelMovePaths) targetPathSet.add(p);
      for (const p of paramPaths) targetPathSet.add(p);
      if (tracked) {
        for (const p of tracked.paths) targetPathSet.add(p);
      }
      const targetPaths = [...targetPathSet];

      const decision = await awaitApprovalWithAbort(
        turn.input.requestApproval,
        {
          kind: 'edit',
          ...(itemId ? { itemId } : {}),
          label,
          detail,
          ...(relativePath ? { relativePath } : {}),
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          ...(diff ? { diff } : {}),
        },
        turn,
      );
      const finalDecision: 'accept' | 'decline' =
        decision === 'accept' &&
        !isStaleOrMismatchedRequest(turn) &&
        activeTurn === turn &&
        !turn.finished &&
        !turn.signal.aborted &&
        !disposed
          ? 'accept'
          : 'decline';
      sendRpcResponse(id, buildApprovalResponse(method, finalDecision));
      return;
    }

    // Fail closed and unblock the server for any unsupported/unknown ServerRequest.
    sendRpcErrorResponse(id, -32601, `Unsupported server request method: ${method}`);
  }

  // --------------------------------------------------------------------------
  // ServerNotification Handling
  // --------------------------------------------------------------------------

  function handleServerNotification(method: string, params: Record<string, unknown>): void {
    const notifTurnId =
      nonEmptyString(params.turnId) ??
      nonEmptyString(params.turn_id) ??
      (isRecord(params.turn) ? nonEmptyString(params.turn.id) : undefined);

    // Clean up interrupted turn tracking even if the adapter is idle (no activeTurn).
    if (notifTurnId && interruptedTurnIds.has(notifTurnId)) {
      if (method === 'turn/completed') {
        interruptedTurnIds.delete(notifTurnId);
      }
      return;
    }

    const turn = activeTurn;
    if (!turn || turn.finished) return;

    // Filter out notifications belonging to another thread or turn.
    const notifThreadId =
      nonEmptyString(params.threadId) ??
      nonEmptyString(params.thread_id) ??
      (isRecord(params.thread) ? nonEmptyString(params.thread.id) : undefined);
    if (turn.threadId && notifThreadId && notifThreadId !== turn.threadId) {
      return;
    }
    if (turn.turnId && notifTurnId && notifTurnId !== turn.turnId) {
      return;
    }

    // Guard notifications lacking turnId (e.g., thread/tokenUsage/updated, error):
    // ignore them while the active turn has not started (turnId === null) or if
    // threadId does not match the active turn's thread.
    if (!notifTurnId) {
      if (!turn.turnId) {
        return;
      }
      if (notifThreadId && (!turn.threadId || notifThreadId !== turn.threadId)) {
        return;
      }
    }

    switch (method) {
      case 'turn/started': {
        if (!turn.turnId && notifTurnId) {
          turn.turnId = notifTurnId;
        }
        break;
      }

      case 'item/agentMessage/delta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta.length > 0) {
          const itemId = nonEmptyString(params.itemId);
          if (itemId) turn.streamedAgentMessageIds.add(itemId);
          turn.push({ type: 'text_delta', text: delta });
        }
        break;
      }

      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta.length > 0) {
          const itemId = nonEmptyString(params.itemId);
          if (itemId) turn.streamedReasoningIds.add(itemId);
          turn.push({ type: 'thinking', text: delta });
        }
        break;
      }

      case 'item/fileChange/patchUpdated': {
        const itemId = nonEmptyString(params.itemId);
        if (itemId) {
          const summary = extractFileChangesSummary(params.changes ?? params.fileChanges, cwd);
          turn.trackedFileChanges.set(itemId, summary);
        }
        break;
      }

      case 'item/started': {
        const item = isRecord(params.item) ? params.item : null;
        if (!item) break;
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (!isToolItemType(itemType)) break;

        const info = buildToolActivityInfo(item, cwd);
        if (itemType === 'commandExecution' || itemType === 'command_execution') {
          turn.trackedCommands.set(info.callId, {
            command: formatCommandValue(item.command) || undefined,
            label: info.label,
            detail: info.detail,
          });
        } else if (itemType === 'fileChange' || itemType === 'file_change') {
          turn.trackedFileChanges.set(
            info.callId,
            extractFileChangesSummary(item.changes ?? item.fileChanges, cwd),
          );
        }

        turn.push({
          type: 'cli_tool_activity',
          callId: info.callId,
          toolName: info.toolName,
          label: info.label,
          ...(info.detail !== undefined ? { detail: info.detail } : {}),
          status: 'running',
        });
        break;
      }

      case 'item/completed': {
        const item = isRecord(params.item) ? params.item : null;
        if (!item) break;
        const itemType = typeof item.type === 'string' ? item.type : '';
        const itemId = nonEmptyString(item.id);

        if (itemType === 'agentMessage' || itemType === 'agent_message') {
          if (!itemId || !turn.streamedAgentMessageIds.has(itemId)) {
            const text =
              typeof item.text === 'string' ? item.text : extractTextFromContent(item.content);
            if (text) {
              if (itemId) turn.streamedAgentMessageIds.add(itemId);
              turn.push({ type: 'text_delta', text });
            }
          }
          break;
        }

        if (itemType === 'reasoning') {
          if (!itemId || !turn.streamedReasoningIds.has(itemId)) {
            const text =
              typeof item.text === 'string'
                ? item.text
                : joinStringArray(item.summary) || joinStringArray(item.content);
            if (text) {
              if (itemId) turn.streamedReasoningIds.add(itemId);
              turn.push({ type: 'thinking', text });
            }
          }
          break;
        }

        if (isToolItemType(itemType)) {
          const info = buildToolActivityInfo(item, cwd);
          turn.push({
            type: 'cli_tool_activity',
            callId: info.callId,
            toolName: info.toolName,
            label: info.label,
            ...(info.detail !== undefined ? { detail: info.detail } : {}),
            status: resolveCompletedToolStatus(item),
          });
        }
        break;
      }

      case 'thread/tokenUsage/updated': {
        const usage = extractTokenUsage(params);
        if (usage) {
          // Codex emits cumulative/progressive updates during a turn; record latest and emit once at turn completion.
          turn.latestUsage = usage;
        }
        break;
      }

      case 'turn/completed': {
        const turnObj = isRecord(params.turn) ? params.turn : null;
        // Fallback: if agentMessage items are included on turn completion without prior deltas/item.completed
        if (turnObj && Array.isArray(turnObj.items)) {
          for (const rawItem of turnObj.items) {
            if (!isRecord(rawItem)) continue;
            if (rawItem.type !== 'agentMessage' && rawItem.type !== 'agent_message') continue;
            const itemId = nonEmptyString(rawItem.id);
            if (itemId && turn.streamedAgentMessageIds.has(itemId)) continue;
            const text =
              typeof rawItem.text === 'string'
                ? rawItem.text
                : extractTextFromContent(rawItem.content);
            if (text) {
              if (itemId) turn.streamedAgentMessageIds.add(itemId);
              turn.push({ type: 'text_delta', text });
            }
          }
        }

        if (turn.latestUsage) {
          turn.push({ type: 'usage', usage: turn.latestUsage });
          turn.latestUsage = null;
        }

        const turnStatus = turnObj ? nonEmptyString(turnObj.status) : undefined;
        turn.turnId = null;
        if (turnStatus === 'failed') {
          const message = extractErrorMessage(turnObj, 'Codex turn failed');
          turn.push({ type: 'error', message });
        } else {
          turn.push({ type: 'done', stopReason: turnStatus ?? 'completed' });
        }
        turn.finish();
        break;
      }

      case 'error': {
        // Codex sets willRetry: true for transient errors that the server is automatically retrying.
        if (params.willRetry === true) {
          break;
        }
        const erroredTurnId = turn.turnId ?? notifTurnId;
        if (erroredTurnId) {
          interruptedTurnIds.add(erroredTurnId);
        }
        const message = extractErrorMessage(params, 'Codex app-server error');
        turn.turnId = null;
        turn.push({ type: 'error', message, retryable: false });
        turn.finish();
        break;
      }

      default:
        break;
    }
  }

  // --------------------------------------------------------------------------
  // NDJSON Message Dispatch
  // --------------------------------------------------------------------------

  function handleRpcLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;

    const hasId =
      (typeof msg.id === 'number' || typeof msg.id === 'string') && msg.id !== '';
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    // 1. ServerRequest (server -> client request expecting a JSON-RPC response)
    if (hasId && method) {
      const reqId = msg.id as JsonRpcId;
      const params = isRecord(msg.params) ? msg.params : {};
      void handleServerRequest(reqId, method, params).catch(() => {
        sendRpcErrorResponse(reqId, -32603, 'Internal client error handling approval request');
      });
      return;
    }

    // 2. Response to one of our outgoing requests
    if (hasId && !method) {
      const numericId =
        typeof msg.id === 'number'
          ? msg.id
          : typeof msg.id === 'string' && /^\d+$/.test(msg.id)
            ? Number(msg.id)
            : NaN;
      if (Number.isNaN(numericId)) return;
      const pending = pendingRequests.get(numericId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pendingRequests.delete(numericId);

      if (msg.error !== undefined && msg.error !== null) {
        const errObj = isRecord(msg.error) ? msg.error : null;
        const errMessage =
          (errObj && nonEmptyString(errObj.message)) ||
          (typeof msg.error === 'string' ? msg.error : `RPC '${pending.method}' failed`);
        const errCode = errObj && typeof errObj.code === 'number' ? errObj.code : undefined;
        pending.reject(new JsonRpcResponseError(errMessage, errCode, errObj?.data));
      } else {
        // Capture turnId immediately if turn/start response and notifications arrive in the same chunk
        if (pending.method === 'turn/start' && activeTurn && !activeTurn.finished && !activeTurn.turnId) {
          const earlyTurnId = extractTurnIdFromResult(msg.result);
          if (earlyTurnId) {
            activeTurn.turnId = earlyTurnId;
          }
        }
        pending.resolve(msg.result);
      }
      return;
    }

    // 3. ServerNotification (no id, has method)
    if (method) {
      const params = isRecord(msg.params) ? msg.params : {};
      handleServerNotification(method, params);
    }
  }

  function processStdoutData(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    if (!text) return;
    stdoutBuffer += text;
    let nlIndex: number;
    while ((nlIndex = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, nlIndex);
      stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
      handleRpcLine(line);
    }
  }

  // --------------------------------------------------------------------------
  // Spawn & Initialize Persistent `codex app-server --stdio`
  // --------------------------------------------------------------------------

  async function ensureAppServer(signal: AbortSignal): Promise<void> {
    if (disposed) {
      throw new Error('Codex adapter has been disposed');
    }
    if (signal.aborted) return;
    if (serverInitialized && isServerAlive()) return;

    await teardownAppServer('Restarting Codex app-server');
    if (disposed) {
      throw new Error('Codex adapter has been disposed');
    }
    if (signal.aborted) return;

    interruptedTurnIds.clear();
    stderrTail = '';
    stdoutBuffer = '';
    stdoutDecoder = new StringDecoder('utf8');

    const child = spawn(binary, ['app-server', '--stdio'], {
      cwd,
      env: buildEnrichedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: CLI_SPAWN_DETACHED,
    });
    serverChild = child;

    const spawnState: { error: NodeJS.ErrnoException | null } = { error: null };

    child.stdin?.on('error', () => {
      // Handled by child close/error events.
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (serverChild !== child) return;
      processStdoutData(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (serverChild !== child) return;
      appendStderr(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (serverChild !== child) return;
      spawnState.error = err;
      const missing = err.code === 'ENOENT';
      const message = missing
        ? `${binary} CLI not found on PATH. Install ${binary} or choose another provider.`
        : `Failed to spawn ${binary} app-server: ${err.message}`;
      const wrapped = new AppServerStartupError(message, {
        code: err.code,
        binaryMissing: missing,
      });
      serverInitialized = false;
      serverChild = null;
      activeThreadId = null;
      interruptedTurnIds.clear();
      rejectAllPending(wrapped);

      if (activeTurn && !activeTurn.finished) {
        activeTurn.turnId = null;
        if (!activeTurn.signal.aborted && !disposed) {
          activeTurn.push({ type: 'error', message, code: err.code });
        }
        activeTurn.finish();
      }
    });

    child.on('close', (code, termSignal) => {
      if (serverChild !== child) return;

      // Flush any trailing line before reporting close
      const trailing = stdoutBuffer + stdoutDecoder.end();
      stdoutBuffer = '';
      if (trailing.trim()) {
        handleRpcLine(trailing);
      }

      const detail = stderrTail.trim().slice(-600);
      const reason = detail
        ? `${binary} app-server exited (code=${code ?? 'null'}, signal=${termSignal ?? 'none'}): ${detail}`
        : `${binary} app-server exited (code=${code ?? 'null'}, signal=${termSignal ?? 'none'})`;

      serverChild = null;
      serverInitialized = false;
      activeThreadId = null;
      interruptedTurnIds.clear();
      const recordedErr = spawnState.error;
      rejectAllPending(
        recordedErr
          ? new AppServerStartupError(reason, {
              code: recordedErr.code,
              binaryMissing: recordedErr.code === 'ENOENT',
            })
          : new AppServerStartupError(reason, {
              code: code !== null ? String(code) : undefined,
            }),
      );

      if (activeTurn && !activeTurn.finished) {
        activeTurn.turnId = null;
        if (!activeTurn.signal.aborted && !disposed) {
          activeTurn.push({
            type: 'error',
            message: reason,
            code: code !== null ? String(code) : undefined,
          });
        }
        activeTurn.finish();
      }
    });

    // Perform JSON-RPC handshake (`initialize` request -> `initialized` notification)
    if (signal.aborted || disposed) {
      await teardownAppServer('Aborted before Codex app-server initialization');
      if (disposed) {
        throw new Error('Codex adapter has been disposed');
      }
      return;
    }

    const onAbortDuringInit = () => {
      void teardownAppServer('Aborted during Codex app-server initialization');
    };
    signal.addEventListener('abort', onAbortDuringInit, { once: true });

    try {
      await sendRequest(
        'initialize',
        {
          clientInfo: {
            name: 'crew',
            title: 'Crew Workspace',
            version: '0.1.0',
          },
          capabilities: {
            experimentalApi: false,
          },
        },
        INIT_TIMEOUT_MS,
        signal,
      );

      if (signal.aborted || disposed) {
        await teardownAppServer('Initialization canceled');
        if (disposed) {
          throw new Error('Codex adapter has been disposed');
        }
        return;
      }

      if (serverChild !== child) {
        await teardownAppServer('Codex app-server exited during initialization');
        const recordedErr = spawnState.error;
        throw new AppServerStartupError(
          'Codex app-server exited or was replaced during initialization',
          {
            binaryMissing: recordedErr?.code === 'ENOENT',
            code: recordedErr?.code,
          },
        );
      }

      const sentInitialized = sendNotification('initialized', {});
      if (!sentInitialized) {
        throw new AppServerStartupError('Failed to send initialized notification to Codex app-server');
      }
      serverInitialized = true;
    } catch (err) {
      if (signal.aborted || disposed) {
        await teardownAppServer('Aborted during initialization');
        if (disposed) {
          throw new Error('Codex adapter has been disposed');
        }
        return;
      }
      await teardownAppServer('Codex app-server initialization failed');
      if (err instanceof AppServerStartupError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const recordedErr = spawnState.error;
      throw new AppServerStartupError(message, {
        binaryMissing: recordedErr?.code === 'ENOENT',
        code: recordedErr?.code,
      });
    } finally {
      signal.removeEventListener('abort', onAbortDuringInit);
    }
  }

  // --------------------------------------------------------------------------
  // Fallback Runner: `codex exec --json` / `codex exec resume --json`
  // --------------------------------------------------------------------------

  async function* runExecJsonlFallback(
    input: ProviderTurnInput,
    signal: AbortSignal,
  ): AsyncIterable<ProviderTurnEvent> {
    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    const sandbox = resolveCodexExecFallbackSandbox(input);
    const downgradedToReadOnly =
      sandbox === 'read-only' &&
      input.planOnly !== true &&
      Boolean(input.capabilities?.proposeEdit || input.capabilities?.runCommand);
    if (downgradedToReadOnly) {
      yield {
        type: 'cli_tool_activity',
        callId: 'codex-exec-fallback-policy',
        toolName: 'sandbox',
        label: 'Codex exec fallback running read-only',
        detail:
          'Interactive approvals require codex app-server; downgraded to read-only sandbox for this turn.',
        status: 'done',
      };
    }

    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    const resumeSessionId = sanitizeCliOptionValue(input.cliSessionId);

    const args: string[] = resumeSessionId
      ? [
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
          ...(model ? ['-m', model] : []),
          ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
          '-c',
          `sandbox_mode=${sandbox}`,
          '--',
          resumeSessionId,
          '-',
        ]
      : [
          'exec',
          '--json',
          '--sandbox',
          sandbox,
          '--skip-git-repo-check',
          '--color',
          'never',
          ...(model ? ['-m', model] : []),
          ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
          `--cd=${cwd}`,
          '-',
        ];

    const promptText = resumeSessionId
      ? formatCliResumePrompt(input)
      : formatCliPrompt(input);

    const child = spawn(binary, args, {
      cwd,
      env: buildEnrichedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: CLI_SPAWN_DETACHED,
    });
    activeFallbackChildren.add(child);
    const removeFallbackChild = () => {
      activeFallbackChildren.delete(child);
    };
    child.once('exit', removeFallbackChild);
    child.once('close', removeFallbackChild);

    const queue: ProviderTurnEvent[] = [];
    let notify: (() => void) | null = null;
    let ended = false;
    let sawTerminalEvent = false;
    let pendingDoneStopReason: string | null = null;
    let lineBuffer = '';
    const lineDecoder = new StringDecoder('utf8');
    let execStderr = '';

    const push = (evt: ProviderTurnEvent) => {
      if (evt.type === 'done' || evt.type === 'error') {
        sawTerminalEvent = true;
      }
      queue.push(evt);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const finish = () => {
      ended = true;
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const onAbort = () => {
      void terminateChildProcessAndWait(child, 1_500);
      finish();
    };

    const onDispose = () => {
      if (!ended && !sawTerminalEvent && !signal.aborted) {
        push({
          type: 'error',
          message: 'Codex CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        });
      }
      finish();
    };

    fallbackDisposeHooks.add(onDispose);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const emitParsedLine = (rawLine: string) => {
      const events = parseCodexJsonlLine(rawLine);
      for (const evt of events) {
        if (evt.type === 'done') {
          // Defer emitting 'done' until process close with exit code 0 so consumers
          // breaking on 'done' do not SIGTERM a healthy codex exec before it flushes
          // session state. Usage events from turn.completed are still emitted immediately.
          pendingDoneStopReason = evt.stopReason ?? 'completed';
          continue;
        }
        push(evt);
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (signal.aborted || disposed) return;
      const text = typeof chunk === 'string' ? chunk : lineDecoder.write(chunk);
      if (!text) return;
      lineBuffer += text;
      let nlIndex: number;
      while ((nlIndex = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, nlIndex);
        lineBuffer = lineBuffer.slice(nlIndex + 1);
        emitParsedLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (execStderr.length < MAX_STDERR_CHARS) {
        execStderr += text;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (child.exitCode !== null || child.signalCode !== null || typeof child.pid !== 'number') {
        removeFallbackChild();
      }
      if (signal.aborted) {
        finish();
        return;
      }
      if (disposed) {
        onDispose();
        return;
      }
      const message =
        err.code === 'ENOENT'
          ? `${binary} CLI not found on PATH. Install ${binary} or choose another provider.`
          : `Failed to spawn ${binary} CLI: ${err.message}`;
      push({ type: 'error', message, code: err.code });
      finish();
    });

    child.on('close', (code, termSignal) => {
      removeFallbackChild();
      const trailing = lineBuffer + lineDecoder.end();
      lineBuffer = '';
      if (!signal.aborted && !disposed && trailing.trim()) {
        emitParsedLine(trailing);
      }

      if (signal.aborted) {
        finish();
        return;
      }

      if (disposed) {
        onDispose();
        return;
      }

      if (!sawTerminalEvent) {
        if (code === 0) {
          push({ type: 'done', stopReason: pendingDoneStopReason ?? 'completed' });
        } else {
          const detail = execStderr.trim().slice(-600);
          const reason = detail
            ? `${binary} exec exited with code ${code ?? termSignal}: ${detail}`
            : `${binary} exec exited abnormally (code=${code ?? 'null'}, signal=${termSignal ?? 'none'})`;
          push({
            type: 'error',
            message: reason,
            code: code !== null ? String(code) : undefined,
          });
        }
      }
      finish();
    });

    try {
      child.stdin?.on('error', () => {
        // Child may exit before reading full stdin.
      });
      child.stdin?.end(promptText);
    } catch {
      // Handled by close/error handlers.
    }

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (ended || signal.aborted || disposed) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      fallbackDisposeHooks.delete(onDispose);
      if (child.exitCode === null && child.signalCode === null) {
        await terminateChildProcessAndWait(child, 1_500);
      }
      // Keep child tracked in `activeFallbackChildren` until actual process `exit`/`close`
      // so `dispose()` always awaits full process-tree termination.
    }
  }

  // --------------------------------------------------------------------------
  // Primary Turn Runner (`codex app-server --stdio`)
  // --------------------------------------------------------------------------

  async function* runTurn(
    input: ProviderTurnInput,
    signal: AbortSignal,
  ): AsyncIterable<ProviderTurnEvent> {
    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    if (!modelValid) {
      yield {
        type: 'error',
        message: `Invalid Codex model name "${rawModel}": must not start with '-' or contain whitespace/control characters.`,
      };
      return;
    }

    // Serialize concurrent turns on the same persistent adapter so `activeTurn` is never clobbered.
    const previousTurn = turnQueueTail;
    let releaseTurnLock!: () => void;
    const myTurnLock = new Promise<void>((resolve) => {
      releaseTurnLock = resolve;
    });
    turnQueueTail = previousTurn.then(() => myTurnLock);

    let acquired = false;
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('Aborted while waiting for Codex turn slot'));
          return;
        }
        if (disposed) {
          resolve();
          return;
        }
        const onAbort = () => {
          disposeCancelCallbacks.delete(onDisposeWait);
          reject(new Error('Aborted while waiting for Codex turn slot'));
        };
        const onDisposeWait = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        disposeCancelCallbacks.add(onDisposeWait);
        previousTurn.then(
          () => {
            signal.removeEventListener('abort', onAbort);
            disposeCancelCallbacks.delete(onDisposeWait);
            resolve();
          },
          () => {
            signal.removeEventListener('abort', onAbort);
            disposeCancelCallbacks.delete(onDisposeWait);
            resolve();
          },
        );
      });
      acquired = true;
    } catch {
      releaseTurnLock();
      return;
    }

    try {
      if (signal.aborted) return;
      if (disposed) {
        yield {
          type: 'error',
          message: 'Codex CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        };
        return;
      }
      yield* runTurnExclusive(input, signal);
    } finally {
      if (acquired) {
        releaseTurnLock();
      }
    }
  }

  async function* runTurnExclusive(
    input: ProviderTurnInput,
    signal: AbortSignal,
  ): AsyncIterable<ProviderTurnEvent> {
    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    // 1. Ensure persistent app-server is running, or fall back to `codex exec --json`.
    if (appServerUnavailable) {
      yield* runExecJsonlFallback(input, signal);
      return;
    }

    try {
      await ensureAppServer(signal);
    } catch (err) {
      if (signal.aborted) return;
      if (disposed) {
        yield {
          type: 'error',
          message: 'Codex CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        };
        return;
      }
      if (err instanceof AppServerStartupError && err.binaryMissing) {
        yield {
          type: 'error',
          message: err.message,
          code: err.code ?? 'ENOENT',
        };
        return;
      }
      // Binary exists but app-server failed to start/initialize -> fall back cleanly to `codex exec --json`.
      appServerUnavailable = true;
      yield* runExecJsonlFallback(input, signal);
      return;
    }

    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    // 2. Thread management (`thread/resume` vs `thread/start`) with strict sandbox & approval mapping.
    const { sandbox, sandboxPolicy, approvalPolicy } = resolveCodexPolicy(input);
    const requestedSessionId = sanitizeCliOptionValue(input.cliSessionId);
    let threadId: string | undefined;
    let resumedExistingThread = false;
    let sentDeveloperInstructions = false;

    const startFreshThread = async (): Promise<string> => {
      const startParams: Record<string, unknown> = {
        cwd,
        sandbox,
        approvalPolicy,
      };
      if (model) startParams.model = model;
      if (input.systemPrompt.trim()) {
        startParams.developerInstructions = input.systemPrompt.trim();
        sentDeveloperInstructions = true;
      }
      const startRes = await sendRequest('thread/start', startParams, RPC_TIMEOUT_MS, signal);
      const createdId = extractThreadIdFromResult(startRes);
      if (!createdId) {
        throw new Error('Codex app-server thread/start response did not include a thread ID');
      }
      return createdId;
    };

    try {
      if (requestedSessionId) {
        const resumeParams: Record<string, unknown> = {
          threadId: requestedSessionId,
          cwd,
          sandbox,
          approvalPolicy,
        };
        if (model) resumeParams.model = model;
        try {
          const resumeRes = await sendRequest('thread/resume', resumeParams, RPC_TIMEOUT_MS, signal);
          threadId = extractThreadIdFromResult(resumeRes) ?? requestedSessionId;
          resumedExistingThread = true;
        } catch (resumeErr) {
          if (signal.aborted || disposed) {
            throw resumeErr;
          }
          if (resumeErr instanceof JsonRpcResponseError && isServerAlive()) {
            // If this thread is already live in memory (e.g. before first rollout flush), keep it;
            // otherwise (stale/deleted persisted session ID), gracefully start a fresh thread.
            if (activeThreadId && activeThreadId === requestedSessionId) {
              threadId = activeThreadId;
              resumedExistingThread = true;
            } else {
              threadId = await startFreshThread();
              resumedExistingThread = false;
            }
          } else {
            throw resumeErr;
          }
        }
      } else {
        threadId = await startFreshThread();
        resumedExistingThread = false;
      }
    } catch (err) {
      if (signal.aborted) {
        await teardownAppServer('Aborted during Codex thread setup').catch(() => undefined);
        return;
      }
      if (disposed) {
        yield {
          type: 'error',
          message: 'Codex CLI adapter disposed',
          code: 'adapter_disposed',
          retryable: false,
        };
        return;
      }
      if (!(err instanceof JsonRpcResponseError) || !isServerAlive()) {
        await teardownAppServer('Codex app-server torn down after thread setup failure').catch(
          () => undefined,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      yield { type: 'error', message };
      return;
    }

    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }
    if (!threadId) return;

    activeThreadId = threadId;
    yield { type: 'session_id', sessionId: threadId };

    if (signal.aborted) return;
    if (disposed) {
      yield {
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      };
      return;
    }

    // 3. Turn execution (`turn/start`) with live event queue & abort/interrupt handling.
    const queue: ProviderTurnEvent[] = [];
    let notify: (() => void) | null = null;
    const cancelCallbacks = new Set<() => void>();

    const fireCancelCallbacks = () => {
      for (const cb of [...cancelCallbacks]) {
        cancelCallbacks.delete(cb);
        try {
          cb();
        } catch {
          // Ignore cancel callback errors
        }
      }
    };

    const turnState: ActiveTurnState = {
      input,
      signal,
      threadId,
      turnId: null,
      finished: false,
      streamedAgentMessageIds: new Set(),
      streamedReasoningIds: new Set(),
      trackedCommands: new Map(),
      trackedFileChanges: new Map(),
      latestUsage: null,
      push(evt: ProviderTurnEvent) {
        queue.push(evt);
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      },
      finish() {
        turnState.finished = true;
        fireCancelCallbacks();
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      },
      onCancel(fn: () => void) {
        if (turnState.finished || disposed || signal.aborted) {
          fn();
          return () => undefined;
        }
        cancelCallbacks.add(fn);
        return () => {
          cancelCallbacks.delete(fn);
        };
      },
    };

    // Install activeTurn BEFORE sending `turn/start` so immediate notifications in the same chunk are captured.
    activeTurn = turnState;

    let interruptPromise: Promise<void> | null = null;

    const sendInterruptBestEffort = (): Promise<void> | null => {
      if (interruptPromise) return interruptPromise;
      const currentThreadId = turnState.threadId ?? activeThreadId;
      const currentTurnId = turnState.turnId;
      if (currentThreadId && currentTurnId && isServerAlive()) {
        interruptedTurnIds.add(currentTurnId);
        interruptPromise = sendRequest(
          'turn/interrupt',
          { threadId: currentThreadId, turnId: currentTurnId },
          INTERRUPT_TIMEOUT_MS,
        ).then(
          () => undefined,
          async () => {
            // If turn/interrupt fails or times out, tear down app-server before releasing
            // turnQueueTail so a stuck old turn cannot leak into the next queued turn.
            await teardownAppServer('Codex app-server turn/interrupt failed or timed out').catch(
              () => undefined,
            );
          },
        );
      } else if (!turnState.finished) {
        // Turn was aborted before a turnId was established (or server died): tear down cleanly so no orphan work runs.
        interruptPromise = teardownAppServer('Codex app-server terminated on abort').catch(
          () => undefined,
        );
      }
      return interruptPromise;
    };

    const onAbort = () => {
      void sendInterruptBestEffort();
      turnState.turnId = null;
      turnState.finish();
    };

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      if (!signal.aborted && !disposed && !turnState.finished) {
        const promptText = resumedExistingThread
          ? formatCliResumePrompt(input)
          : sentDeveloperInstructions
            ? formatCliPrompt({ ...input, systemPrompt: '' })
            : formatCliPrompt(input);

        const turnStartParams: Record<string, unknown> = {
          threadId,
          input: [{ type: 'text', text: promptText }],
          cwd,
          approvalPolicy,
          sandboxPolicy,
        };
        if (model) turnStartParams.model = model;
        if (effort) turnStartParams.effort = effort;

        try {
          const turnRes = await sendRequest('turn/start', turnStartParams, RPC_TIMEOUT_MS, signal);
          if (!turnState.finished && !signal.aborted && !disposed) {
            const startedTurnId = extractTurnIdFromResult(turnRes);
            if (startedTurnId && !turnState.turnId) {
              turnState.turnId = startedTurnId;
            }
          }
        } catch (err) {
          if (!signal.aborted && !disposed && !turnState.finished) {
            const message = err instanceof Error ? err.message : String(err);
            turnState.push({ type: 'error', message });
            turnState.finish();
          }
          // Tear down app-server before releasing turnQueueTail so a failed or timed-out
          // turn/start cannot leave a stuck turn running into the next queued turn.
          if (!interruptPromise) {
            interruptPromise = teardownAppServer(
              'Codex app-server torn down after turn/start failure or timeout',
            ).catch(() => undefined);
          }
        }
      }

      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (turnState.finished || signal.aborted || disposed) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!turnState.finished) {
        // Consumer broke out of iteration early while turn is still active.
        void sendInterruptBestEffort();
        turnState.turnId = null;
        turnState.finish();
      }
      if (activeTurn === turnState) {
        activeTurn = null;
      }
      if (interruptPromise) {
        // Wait (bounded by INTERRUPT_TIMEOUT_MS / teardownAppServer) before releasing turnQueueTail
        // so the next queued turn does not race with an in-flight turn/interrupt or stuck turn.
        await interruptPromise;
      }
    }
  }

  // --------------------------------------------------------------------------
  // Live Mid-Turn Steering & Teardown
  // --------------------------------------------------------------------------

  async function steerActiveTurn(text: string, signal?: AbortSignal): Promise<boolean> {
    if (!text.trim() || disposed || !isServerAlive()) return false;
    const turn = activeTurn;
    if (!turn || turn.finished || turn.signal.aborted) return false;
    if (signal && (signal.aborted || turn.signal !== signal)) return false;

    const threadId = turn.threadId ?? activeThreadId;
    const turnId = turn.turnId;
    if (!threadId || !turnId) return false;

    const steerSignal = signal ?? turn.signal;
    try {
      await sendRequest(
        'turn/steer',
        {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: 'text', text }],
        },
        STEER_TIMEOUT_MS,
        steerSignal,
      );
      return true;
    } catch {
      return false;
    }
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const turn = activeTurn;
    activeTurn = null;
    if (turn && !turn.finished) {
      turn.turnId = null;
      turn.push({
        type: 'error',
        message: 'Codex CLI adapter disposed',
        code: 'adapter_disposed',
        retryable: false,
      });
      turn.finish();
    }
    for (const cancel of [...disposeCancelCallbacks]) {
      disposeCancelCallbacks.delete(cancel);
      try {
        cancel();
      } catch {
        // Ignore cancel listener errors
      }
    }
    for (const onFallbackDispose of [...fallbackDisposeHooks]) {
      fallbackDisposeHooks.delete(onFallbackDispose);
      try {
        onFallbackDispose();
      } catch {
        // Ignore fallback dispose errors
      }
    }
    interruptedTurnIds.clear();

    await Promise.all([
      teardownAppServer('Codex CLI adapter disposed'),
      ...Array.from(activeFallbackChildren).map((child) =>
        terminateChildProcessAndWait(child, 1_500),
      ),
    ]);
  }

  return {
    provider: config.provider,
    model: model || 'codex',
    nativeHarness: true,
    runTurn,
    steerActiveTurn,
    dispose,
  };
}
