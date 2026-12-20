// Locked shared contract for Crew's provider & T3 Code–style local CLI agent adapters.
// Workers 1–4 import from here; providers.ts re-exports these types for HostRuntime/AgentRunner.

import { execFile, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_PROVIDERS,
  isCliProvider,
  type AgentCapabilities,
  type ApprovalPolicy,
  type EffortLevel,
  type ProviderKind,
  type TokenUsage,
} from '../shared/contracts';

export { CLI_PROVIDERS, isCliProvider };

export interface ProviderToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ProviderToolCallItem {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type ProviderMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ProviderToolCallItem[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
    };

export interface CliApprovalRequest {
  kind: 'edit' | 'command';
  itemId?: string;
  label: string;
  detail: string;
  command?: string;
  cwd?: string;
  relativePath?: string;
  targetPaths?: string[];
  diff?: string;
}

export interface ProviderTurnInput {
  systemPrompt: string;
  messages: ProviderMessage[];
  tools: ProviderToolDef[];
  maxTokens?: number;
  temperature?: number;
  /** Resumed native CLI conversation/thread ID for this (roomId, agentId) */
  cliSessionId?: string;
  /** Room plan-only flag (enforces read-only/plan sandbox in CLI adapters) */
  planOnly?: boolean;
  /** Room approval policy ('owner' | 'majority' | 'unanimous' | 'auto') */
  approvalPolicy?: ApprovalPolicy;
  /** Agent capabilities (controls read-only vs edit/command permission mode) */
  capabilities?: AgentCapabilities;
  /** Interactive approval bridge for JSON-RPC CLI servers (e.g. codex app-server) */
  requestApproval?: (req: CliApprovalRequest) => Promise<'accept' | 'decline'>;
}

export type ProviderTurnEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'cli_tool_activity';
      callId: string;
      toolName: string;
      label: string;
      detail?: string;
      status: 'running' | 'done' | 'error';
    }
  | { type: 'session_id'; sessionId: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; stopReason?: string }
  | { type: 'error'; message: string; code?: string; retryable?: boolean };

export interface ProviderAdapter {
  readonly provider: ProviderKind;
  readonly model: string;
  /** True when backed by a local CLI agent's native harness (T3 Code BYOS style) */
  readonly nativeHarness?: boolean;
  runTurn(input: ProviderTurnInput, signal: AbortSignal): AsyncIterable<ProviderTurnEvent>;
  /** Optional live mid-turn steering for persistent CLI sessions (e.g. codex app-server).
   * When `signal` is supplied, steering MUST only apply to the active turn bound to that signal. */
  steerActiveTurn?(text: string, signal?: AbortSignal): Promise<boolean>;
  /** Optional teardown for persistent child processes when room host stops */
  dispose?(): Promise<void> | void;
}

export interface RealProviderAdapterConfig {
  provider: ProviderKind;
  apiKey?: string;
  baseUrl?: string;
  model: string;
  effort?: EffortLevel;
  cwd?: string;
  /** Optional binary override strictly for unit/integration tests */
  binaryPath?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_CLI_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh']);

/**
 * Returns true when a value is safe to pass as a CLI option argument or positional
 * identifier (e.g. model name, session/conversation ID): non-empty, bounded length,
 * no leading `-` (prevents option injection), and no ASCII control chars or whitespace.
 */
export function isSafeCliOptionValue(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (value.startsWith('-')) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function sanitizeCliOptionValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return isSafeCliOptionValue(trimmed) ? trimmed : undefined;
}

export function sanitizeCliEffort(effort: string | undefined): EffortLevel | undefined {
  const trimmed = effort?.trim();
  if (!trimmed) return undefined;
  return VALID_CLI_EFFORTS.has(trimmed as EffortLevel) ? (trimmed as EffortLevel) : undefined;
}

export function buildEnrichedEnv(): NodeJS.ProcessEnv {
  const home = os.homedir();
  const extraPaths = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.antigravity', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.nvm', 'current', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
  ];
  const currentPath = process.env.PATH ?? '';
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  for (const extra of extraPaths) {
    if (!parts.includes(extra)) {
      parts.push(extra);
    }
  }
  return {
    ...process.env,
    PATH: parts.join(path.delimiter),
  };
}

export function runCommandQuiet(
  command: string,
  args: string[],
  timeoutMs = 5_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        env: buildEnrichedEnv(),
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as NodeJS.ErrnoException).code === 'number'
            ? Number((err as NodeJS.ErrnoException).code)
            : null;
          resolve({
            ok: false,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? err.message ?? ''),
            code,
          });
          return;
        }
        resolve({
          ok: true,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: 0,
        });
      },
    );
  });
}

export async function resolveBinaryPath(binary: string): Promise<string | undefined> {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = await runCommandQuiet(lookupCmd, [binary], 3_000);
  if (!res.ok) return undefined;
  const first = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first || undefined;
}

/**
 * Formats the initial prompt for a new CLI session (includes system instructions + conversation).
 */
export function formatCliPrompt(input: ProviderTurnInput, maxChars = 120_000): string {
  const sections: string[] = [];
  if (input.systemPrompt.trim()) {
    sections.push(`# System Instructions\n${input.systemPrompt.trim()}`);
  }
  const transcriptLines: string[] = [];
  for (const msg of input.messages) {
    if (msg.role === 'user') {
      transcriptLines.push(`User:\n${msg.content}`);
    } else if (msg.role === 'assistant') {
      transcriptLines.push(`Assistant:\n${msg.content}`);
    } else if (msg.role === 'tool') {
      transcriptLines.push(`Tool (${msg.toolName}):\n${msg.content}`);
    }
  }
  if (transcriptLines.length > 0) {
    sections.push(`# Conversation\n${transcriptLines.join('\n\n')}`);
  }
  const full = sections.join('\n\n---\n\n');
  if (full.length <= maxChars) return full;
  return `${full.slice(0, maxChars - 64)}\n\n[Truncated to fit CLI prompt limit]`;
}

/**
 * Formats a compact follow-up prompt when resuming an existing native CLI session by ID.
 * Avoids re-sending full conversation history that the CLI already holds in its thread state.
 */
export function formatCliResumePrompt(input: ProviderTurnInput, maxChars = 60_000): string {
  // Find the latest user message (or fall back to the last non-empty message)
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const msg = input.messages[i];
    if (msg.role === 'user' && msg.content.trim()) {
      const text = msg.content.trim();
      return text.length <= maxChars ? text : `${text.slice(0, maxChars - 48)}\n[Truncated]`;
    }
  }
  return formatCliPrompt(input, maxChars);
}

/**
 * On POSIX, spawn CLI subprocesses in their own process group so signals can cleanly
 * terminate grandchild processes spawned by CLI tools.
 */
export const CLI_SPAWN_DETACHED = process.platform !== 'win32';

/**
 * Send a signal to a spawned CLI child process and (on POSIX detached spawns) its entire
 * process group so grandchildren do not survive as orphans.
 */
export function killChildProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  processGroup = CLI_SPAWN_DETACHED,
): void {
  const pid = child.pid;
  if (processGroup && process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal);
    } catch {
      // Ignore ESRCH / EPERM race and fall back to direct child signal below.
    }
  }
  if (process.platform === 'win32' && signal === 'SIGKILL' && typeof pid === 'number' && pid > 0) {
    try {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => undefined);
    } catch {
      // Fall through to direct child.kill below.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Ignore kill race
    }
  }
}

/**
 * Safely terminates a spawned CLI child process (and its process group when detached)
 * with SIGTERM followed by SIGKILL fallback.
 */
export function terminateChildProcess(
  child: ChildProcess,
  graceMs = 1_500,
  options?: { processGroup?: boolean; unref?: boolean },
): NodeJS.Timeout | null {
  if (child.exitCode !== null || child.signalCode !== null) return null;
  const processGroup = options?.processGroup ?? CLI_SPAWN_DETACHED;
  killChildProcessTree(child, 'SIGTERM', processGroup);
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      killChildProcessTree(child, 'SIGKILL', processGroup);
    }
  }, graceMs);
  if (options?.unref !== false) {
    timer.unref?.();
  }
  return timer;
}

const pendingChildTerminations = new WeakMap<ChildProcess, Promise<void>>();

/**
 * Terminates a spawned CLI child process (and its process group) and awaits exit
 * (escalating SIGTERM -> SIGKILL after `graceMs`, bounded by `graceMs + 750ms`).
 * Deduplicates concurrent calls for the same child and keeps timers ref'd until resolved
 * so SIGKILL escalation is never cut short on host shutdown.
 */
export function terminateChildProcessAndWait(
  child: ChildProcess,
  graceMs = 1_500,
  options?: { processGroup?: boolean },
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const existing = pendingChildTerminations.get(child);
  if (existing) return existing;

  const processGroup = options?.processGroup ?? CLI_SPAWN_DETACHED;
  const promise = new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let safetyTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      child.off('exit', cleanup);
      child.off('close', cleanup);
      child.off('error', cleanup);
      pendingChildTerminations.delete(child);
      resolve();
    };

    child.once('exit', cleanup);
    child.once('close', cleanup);
    child.once('error', cleanup);

    killChildProcessTree(child, 'SIGTERM', processGroup);

    killTimer = setTimeout(() => {
      killTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        killChildProcessTree(child, 'SIGKILL', processGroup);
      } else {
        cleanup();
      }
    }, graceMs);

    safetyTimer = setTimeout(() => {
      safetyTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        killChildProcessTree(child, 'SIGKILL', processGroup);
      }
      cleanup();
    }, graceMs + 750);
  });

  pendingChildTerminations.set(child, promise);
  return promise;
}
