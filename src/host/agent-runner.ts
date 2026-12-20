import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { API_ROUTES } from '../shared/api-contract';
import {
  CLI_APPROVAL_TURN_MARKER,
  isCliProvider,
  type ActivityEntry,
  type AgentConfig,
  type Assignment,
  type AssignmentStatus,
  type EditProposal,
  type ID,
  type OpenRequest,
  type ProjectDecision,
  type ProposalStatus,
  type Room,
  type RoomMessage,
  type Team,
  type TokenUsage,
} from '../shared/contracts';
import type { LeaseClient } from './lease-client';
import type {
  CliApprovalRequest,
  ProviderAdapter,
  ProviderMessage,
  ProviderToolCallItem,
  ProviderToolDef,
} from './providers';

// ============================================================================
// StuckGuard (per MECHANICS.md)
// ============================================================================

export class StuckGuard {
  private lastKey: string | null = null;
  private consecutiveCount = 0;
  readonly limit: number;

  constructor(limit = 3) {
    this.limit = Math.max(1, limit);
  }

  static keyFor(toolName: string, input?: unknown): string {
    let serialized: string;
    try {
      serialized = JSON.stringify(input ?? null);
    } catch {
      serialized = String(input);
    }
    return `${toolName}:${serialized}`;
  }

  recordFailure(
    toolName: string,
    input?: unknown,
  ): { tripped: boolean; count: number; key: string } {
    const key = StuckGuard.keyFor(toolName, input);
    if (this.lastKey === key) {
      this.consecutiveCount += 1;
    } else {
      this.lastKey = key;
      this.consecutiveCount = 1;
    }
    return {
      tripped: this.consecutiveCount >= this.limit,
      count: this.consecutiveCount,
      key,
    };
  }

  recordSuccess(): void {
    this.lastKey = null;
    this.consecutiveCount = 0;
  }

  get state(): { lastKey: string | null; count: number; limit: number } {
    return {
      lastKey: this.lastKey,
      count: this.consecutiveCount,
      limit: this.limit,
    };
  }
}

// ============================================================================
// Unified Diff & Checkout-Bounded FS Helpers
// ============================================================================

export function computeUnifiedDiff(
  relativePath: string,
  oldContent: string,
  newContent: string,
  contextLines = 3,
): string {
  const normPath = relativePath.replace(/^\/+/, '');
  if (oldContent === newContent) {
    return `--- a/${normPath}\n+++ b/${normPath}\n`;
  }

  const oldLines = oldContent === '' ? [] : oldContent.replace(/\r\n/g, '\n').split('\n');
  const newLines = newContent === '' ? [] : newContent.replace(/\r\n/g, '\n').split('\n');

  type DiffOp = { kind: ' ' | '-' | '+'; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];

  // Use LCS for reasonably sized files; fall back to single-hunk diff for very large files.
  if (oldLines.length * newLines.length <= 2_500_000) {
    const n = oldLines.length;
    const m = newLines.length;
    const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      for (let j = m - 1; j >= 0; j--) {
        if (oldLines[i] === newLines[j]) {
          row[j] = nextRow[j + 1] + 1;
        } else {
          row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (oldLines[i] === newLines[j]) {
        ops.push({ kind: ' ', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: '-', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
        i++;
      } else {
        ops.push({ kind: '+', line: newLines[j], oldLine: i + 1, newLine: j + 1 });
        j++;
      }
    }
    while (i < n) {
      ops.push({ kind: '-', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
      i++;
    }
    while (j < m) {
      ops.push({ kind: '+', line: newLines[j], oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < oldLines.length; i++) {
      ops.push({ kind: '-', line: oldLines[i], oldLine: i + 1, newLine: 1 });
    }
    for (let j = 0; j < newLines.length; j++) {
      ops.push({ kind: '+', line: newLines[j], oldLine: oldLines.length + 1, newLine: j + 1 });
    }
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== ' ') changedIndices.push(idx);
  }

  const headerOld = oldLines.length === 0 ? '/dev/null' : `a/${normPath}`;
  const headerNew = newLines.length === 0 ? '/dev/null' : `b/${normPath}`;
  const out: string[] = [`--- ${headerOld}`, `+++ ${headerNew}`];

  if (changedIndices.length === 0) {
    return out.join('\n') + '\n';
  }

  // Group into hunks with context
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldCount = slice.filter((o) => o.kind !== '+').length;
    const newCount = slice.filter((o) => o.kind !== '-').length;
    const firstOld = slice.find((o) => o.kind !== '+')?.oldLine ?? (oldLines.length === 0 ? 0 : slice[0].oldLine);
    const firstNew = slice.find((o) => o.kind !== '-')?.newLine ?? (newLines.length === 0 ? 0 : slice[0].newLine);
    const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
    const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.kind}${op.line}`);
    }
  }

  return out.join('\n') + '\n';
}

function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isWithinRoot(canonicalRoot: string, candidate: string): boolean {
  return candidate === canonicalRoot || candidate.startsWith(canonicalRoot + path.sep);
}

function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((seg) => seg === '..');
}

function hasUnsafeTailSegments(segments: readonly string[]): boolean {
  return segments.some(
    (seg) =>
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('\0') ||
      seg.includes('/') ||
      seg.includes('\\'),
  );
}

const COMMAND_TOOL_NAMES = new Set([
  'commandexecution',
  'command',
  'shell',
  'shellcommand',
  'localshell',
  'bash',
  'sh',
  'zsh',
  'execcommand',
  'executecommand',
  'runcommand',
  'terminal',
]);

const FILE_EDIT_TOOL_NAMES = new Set([
  'filechange',
  'applypatch',
  'patch',
  'edit',
  'editfile',
  'multiedit',
  'write',
  'writefile',
  'writetofile',
  'createfile',
  'notebookedit',
  'replacefilecontent',
  'strreplace',
]);

function doesToolNameMatchProposalKind(
  toolName: string | undefined,
  kind: 'file_edit' | 'command',
): boolean {
  const normalized = (toolName ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  return kind === 'command'
    ? COMMAND_TOOL_NAMES.has(normalized)
    : FILE_EDIT_TOOL_NAMES.has(normalized);
}

async function resolveCheckoutPath(
  checkoutRoot: string,
  relativePath = '.',
  options?: { allowMissingLeaf?: boolean },
): Promise<{ canonicalRoot: string; absolutePath: string; relativePath: string }> {
  const canonicalRoot = await fs.realpath(checkoutRoot);
  const raw = relativePath.trim() || '.';

  if (raw.includes('\0')) {
    throw new Error('Invalid path: null bytes are not allowed.');
  }
  if (path.isAbsolute(raw)) {
    throw new Error(`Absolute paths are not allowed ("${raw}"). Use a checkout-relative path.`);
  }

  const normalized = path.normalize(raw);
  const candidate = path.resolve(canonicalRoot, normalized);
  if (!isWithinRoot(canonicalRoot, candidate)) {
    throw new Error(`Path "${raw}" escapes granted checkout root.`);
  }

  // Pass the unnormalized path under canonicalRoot to fs.realpath so the OS resolves any
  // intermediate symlink BEFORE evaluating ".." segments.
  const unnormalizedCandidate = raw === '.' ? canonicalRoot : `${canonicalRoot}${path.sep}${raw}`;
  try {
    const realTarget = await fs.realpath(unnormalizedCandidate);
    if (!isWithinRoot(canonicalRoot, realTarget)) {
      throw new Error(`Path "${raw}" resolves via symlink outside granted checkout root.`);
    }
    const rel = path.relative(canonicalRoot, realTarget).split(path.sep).join('/');
    return {
      canonicalRoot,
      absolutePath: realTarget,
      relativePath: rel || '.',
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && options?.allowMissingLeaf) {
      // Never allow ".." traversal when target does not exist (prevents symlink/../missing bypass).
      if (hasParentTraversalSegment(raw)) {
        throw new Error(`Path "${raw}" contains parent traversal segments on a missing target.`);
      }

      const relFromRoot = path.relative(canonicalRoot, candidate);
      if (path.isAbsolute(relFromRoot) || relFromRoot.startsWith('..')) {
        throw new Error(`Path "${raw}" escapes granted checkout root.`);
      }

      const segments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];
      if (hasUnsafeTailSegments(segments)) {
        throw new Error(`Path "${raw}" contains unsafe path segments.`);
      }

      // Walk segment-by-segment from canonicalRoot downward using fs.lstat() so ANY existing
      // symlink segment (including dangling symlinks pointing outside checkout) fails closed.
      let existingAncestor = canonicalRoot;
      let missingStartIdx = segments.length;

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const nextPath = path.join(existingAncestor, seg);
        try {
          const st = await fs.lstat(nextPath);
          if (st.isSymbolicLink()) {
            throw new Error(
              `Path "${raw}" traverses symbolic link "${seg}" with an unresolvable or missing target.`,
            );
          }
          if (i < segments.length - 1 && !st.isDirectory()) {
            throw new Error(`Intermediate path component "${seg}" in "${raw}" is not a directory.`);
          }
          existingAncestor = nextPath;
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException).code === 'ENOENT') {
            missingStartIdx = i;
            break;
          }
          throw lstatErr;
        }
      }

      const realAncestor = await fs.realpath(existingAncestor);
      if (!isWithinRoot(canonicalRoot, realAncestor)) {
        throw new Error(`Ancestor of "${raw}" resolves outside granted checkout root.`);
      }

      const remainingTail = segments.slice(missingStartIdx);
      if (hasUnsafeTailSegments(remainingTail)) {
        throw new Error(`Path "${raw}" escapes granted checkout root.`);
      }

      const finalAbs =
        remainingTail.length > 0 ? path.join(realAncestor, ...remainingTail) : realAncestor;
      if (!isWithinRoot(canonicalRoot, finalAbs)) {
        throw new Error(`Path "${raw}" escapes granted checkout root.`);
      }
      const rel = path.relative(canonicalRoot, finalAbs).split(path.sep).join('/');
      return {
        canonicalRoot,
        absolutePath: finalAbs,
        relativePath: rel || '.',
      };
    }
    throw err;
  }
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

async function listFilesInCheckout(
  checkoutRoot: string,
  subpath?: string,
  maxEntries = 400,
  maxDepth = 6,
): Promise<{ root: string; entries: string[]; truncated: boolean }> {
  const resolved = await resolveCheckoutPath(checkoutRoot, subpath || '.');
  const stat = await fs.stat(resolved.absolutePath);
  if (!stat.isDirectory()) {
    return {
      root: resolved.relativePath,
      entries: [resolved.relativePath],
      truncated: false,
    };
  }

  const entries: string[] = [];
  let truncated = false;

  const walk = async (dirAbs: string, depth: number): Promise<void> => {
    if (depth > maxDepth || truncated) return;
    let dirEntries;
    try {
      dirEntries = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name) && depth > 0) {
        continue;
      }
      if (entry.isDirectory() && entry.name === '.git') {
        continue;
      }

      const childAbs = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realChild = await fs.realpath(childAbs);
          if (!isWithinRoot(resolved.canonicalRoot, realChild)) {
            continue;
          }
        } catch {
          continue;
        }
      }

      const rel = path.relative(resolved.canonicalRoot, childAbs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push(`${rel}/`);
        if (!IGNORED_DIRS.has(entry.name)) {
          await walk(childAbs, depth + 1);
        }
      } else {
        entries.push(rel);
      }
    }
  };

  await walk(resolved.absolutePath, 0);
  return { root: resolved.relativePath, entries, truncated };
}

async function readFileInCheckout(
  checkoutRoot: string,
  relativePath: string,
  maxBytes = 200 * 1024,
): Promise<{
  relativePath: string;
  sha256: string;
  size: number;
  isBinary: boolean;
  truncated: boolean;
  content: string;
}> {
  const resolved = await resolveCheckoutPath(checkoutRoot, relativePath);
  const stat = await fs.stat(resolved.absolutePath);
  if (!stat.isFile()) {
    throw new Error(`"${relativePath}" is not a regular file.`);
  }
  const buf = await fs.readFile(resolved.absolutePath);
  const hash = sha256Buffer(buf);
  const probeLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  if (isBinary) {
    return {
      relativePath: resolved.relativePath,
      sha256: hash,
      size: buf.length,
      isBinary: true,
      truncated: false,
      content: `[Binary file: ${buf.length} bytes, sha256=${hash}]`,
    };
  }
  const truncated = buf.length > maxBytes;
  const content = (truncated ? buf.subarray(0, maxBytes) : buf).toString('utf8');
  return {
    relativePath: resolved.relativePath,
    sha256: hash,
    size: buf.length,
    isBinary: false,
    truncated,
    content,
  };
}

async function searchFilesInCheckout(
  checkoutRoot: string,
  query: string,
  options?: { subpath?: string; caseSensitive?: boolean; maxMatches?: number },
): Promise<{
  query: string;
  matches: Array<{ relativePath: string; line: number; text: string }>;
  filesScanned: number;
  truncated: boolean;
}> {
  const needle = options?.caseSensitive ? query : query.toLowerCase();
  if (!needle) {
    throw new Error('search_files requires a non-empty query string.');
  }

  const maxMatches = Math.min(200, Math.max(1, options?.maxMatches ?? 80));
  const resolved = await resolveCheckoutPath(checkoutRoot, options?.subpath || '.');
  const matches: Array<{ relativePath: string; line: number; text: string }> = [];
  let filesScanned = 0;
  let truncated = false;
  const maxFiles = 2000;
  const maxFileSize = 1024 * 1024;

  const scanFile = async (absPath: string) => {
    if (truncated || filesScanned >= maxFiles) {
      truncated = true;
      return;
    }
    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > maxFileSize) return;
    let buf: Buffer;
    try {
      buf = await fs.readFile(absPath);
    } catch {
      return;
    }
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return; // skip binary
    }
    filesScanned += 1;

    const rel = path.relative(resolved.canonicalRoot, absPath).split(path.sep).join('/');
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const hay = options?.caseSensitive ? lineText : lineText.toLowerCase();
      if (hay.includes(needle)) {
        matches.push({
          relativePath: rel,
          line: i + 1,
          text: lineText.slice(0, 300),
        });
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
      }
    }
  };

  const walk = async (dirAbs: string, depth: number): Promise<void> => {
    if (truncated || depth > 10) return;
    let entries;
    try {
      entries = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const childAbs = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realChild = await fs.realpath(childAbs);
          if (!isWithinRoot(resolved.canonicalRoot, realChild)) continue;
        } catch {
          continue;
        }
      }
      if (entry.isDirectory()) {
        await walk(childAbs, depth + 1);
      } else if (entry.isFile()) {
        await scanFile(childAbs);
      }
    }
  };

  const stat = await fs.stat(resolved.absolutePath);
  if (stat.isFile()) {
    await scanFile(resolved.absolutePath);
  } else {
    await walk(resolved.absolutePath, 0);
  }

  return { query, matches, filesScanned, truncated };
}

function runGitInCheckout(
  checkoutRoot: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: checkoutRoot,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_LITERAL_PATHSPECS: '1',
          LC_ALL: 'C',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`git ${args[0] ?? ''} failed: ${(stderr || err.message).trim()}`));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

async function assertGitRootContainedInCheckout(canonicalRoot: string): Promise<void> {
  const topOut = await runGitInCheckout(canonicalRoot, ['rev-parse', '--show-toplevel']);
  const realTop = await fs.realpath(topOut.stdout.trim());
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  if (realTop !== canonicalRoot && !realTop.startsWith(prefix)) {
    throw new Error(
      'Access denied: Git repository root is outside the authorized checkout directory.',
    );
  }
}

// ============================================================================
// Tool Definitions
// ============================================================================

function buildToolsForRunner(agent: AgentConfig, planOnly: boolean): ProviderToolDef[] {
  const tools: ProviderToolDef[] = [];

  if (agent.capabilities.read) {
    tools.push(
      {
        name: 'list_files',
        description: 'List files and directories inside the granted workspace checkout.',
        inputSchema: {
          type: 'object',
          properties: {
            subpath: {
              type: 'string',
              description: 'Optional checkout-relative directory path to list (defaults to ".").',
            },
          },
        },
      },
      {
        name: 'read_file',
        description: 'Read a file inside the granted workspace checkout and return its content and SHA-256 hash.',
        inputSchema: {
          type: 'object',
          properties: {
            relativePath: {
              type: 'string',
              description: 'Checkout-relative path to the file to read.',
            },
          },
          required: ['relativePath'],
        },
      },
      {
        name: 'search_files',
        description: 'Search for literal text across files in the granted workspace checkout.',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Text to search for.',
            },
            subpath: {
              type: 'string',
              description: 'Optional checkout-relative directory or file to scope search.',
            },
            caseSensitive: {
              type: 'boolean',
              description: 'Whether matching is case-sensitive (default false).',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'git_status',
        description: 'Inspect git branch and working tree status in the workspace checkout.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'git_diff',
        description: 'Inspect uncommitted git diff in the workspace checkout, optionally scoped to one file.',
        inputSchema: {
          type: 'object',
          properties: {
            relativePath: {
              type: 'string',
              description: 'Optional checkout-relative file path to diff.',
            },
          },
        },
      },
    );
  }

  if (agent.capabilities.askQuestion) {
    tools.push({
      name: 'ask_question',
      description:
        'Ask the user an explicit blocking question and wait until they submit an explicit Answer. Use when a critical decision or ambiguity must be resolved before continuing.',
      inputSchema: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'Clear, concise question for the user.',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional suggested choices for the user.',
          },
        },
        required: ['question'],
      },
    });
  }

  if (!planOnly && agent.capabilities.proposeEdit) {
    tools.push({
      name: 'propose_edit',
      description:
        'Propose a file edit for explicit human approval. Never writes directly to disk; computes a unified diff and waits for approval/application.',
      inputSchema: {
        type: 'object',
        properties: {
          relativePath: {
            type: 'string',
            description: 'Checkout-relative path of the file to create or update.',
          },
          newContent: {
            type: 'string',
            description: 'Complete new contents of the file.',
          },
          reason: {
            type: 'string',
            description: 'Short explanation of why this edit is needed.',
          },
        },
        required: ['relativePath', 'newContent', 'reason'],
      },
    });
  }

  if (!planOnly && agent.capabilities.runCommand) {
    tools.push({
      name: 'propose_command',
      description:
        'Propose a shell command to run in the workspace checkout for explicit human approval.',
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Command string to propose for execution.',
          },
          reason: {
            type: 'string',
            description: 'Why running this command is needed.',
          },
        },
        required: ['command', 'reason'],
      },
    });
  }

  return tools;
}

// ============================================================================
// AgentRunner
// ============================================================================

export interface ProposalOutcome {
  proposalId: ID;
  status: ProposalStatus;
  operationId?: ID;
  rejectionReason?: string;
  commandOutput?: string;
  commandExitCode?: number | null;
  diskConflictContent?: string;
}

export interface AgentRunnerOptions {
  serviceUrl: string;
  authToken: string;
  leaseClient: LeaseClient;
  room: Room;
  checkoutPath: string;
  assignment: Assignment;
  triggerMessage: RoomMessage;
  agent: AgentConfig;
  adapter: ProviderAdapter;
  cliSessionId?: string;
  getCliSessionId?: () => string | undefined;
  onCliSessionId?: (sessionId: string) => void;
  onCliSessionInvalidated?: (failedSessionId?: string) => void;
  recentMessages?: RoomMessage[];
  accessSinceSequence?: number;
  teams?: Team[];
  decisions?: ProjectDecision[];
  maxSteps?: number;
  proposalApprovedSettleMs?: number;
  proposalCommandSettleMs?: number;
  onFinished?: (assignmentId: ID, finalStatus: AssignmentStatus) => void;
}

interface PendingCliProposalCloseout {
  proposalId: ID;
  operationId: ID;
  hostGeneration: number;
  kind: 'file_edit' | 'command';
  itemId?: string;
}

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  settleTimer?: NodeJS.Timeout;
  proposalKind?: 'file_edit' | 'command';
  immediateOnApprove?: boolean;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export class AgentRunner {
  readonly assignmentId: ID;
  readonly attemptId: ID;
  readonly agentId: ID;
  readonly roomId: ID;

  private readonly serviceUrl: string;
  private readonly authToken: string;
  private readonly leaseClient: LeaseClient;
  private room: Room;
  private readonly checkoutPath: string;
  private readonly assignment: Assignment;
  private readonly triggerMessage: RoomMessage;
  private readonly agent: AgentConfig;
  private readonly adapter: ProviderAdapter;
  private cliSessionId?: string;
  private readonly getCliSessionId?: () => string | undefined;
  private readonly onCliSessionId?: (sessionId: string) => void;
  private readonly onCliSessionInvalidated?: (failedSessionId?: string) => void;
  private readonly recentMessages: RoomMessage[];
  private readonly accessSinceSequence: number;
  private readonly teams: Team[];
  private readonly decisions: ProjectDecision[];
  private readonly maxSteps: number;
  private readonly proposalApprovedSettleMs: number;
  private readonly proposalCommandSettleMs: number;
  private readonly onFinished?: (assignmentId: ID, finalStatus: AssignmentStatus) => void;

  private readonly abortController = new AbortController();
  private readonly stuckGuard = new StuckGuard(3);
  private readonly steeringQueue: string[] = [];
  private readonly pendingLiveSteers = new Set<Promise<void>>();
  private readonly pendingQuestions = new Map<ID, PendingWaiter<string>>();
  private readonly pendingProposals = new Map<ID, PendingWaiter<ProposalOutcome>>();
  private readonly activeCliProposals: PendingCliProposalCloseout[] = [];

  private status: AssignmentStatus;
  private roomRevision = 0;
  private stopping = false;
  private finalizing = false;
  private terminated = false;
  private leaseLost = false;
  private runPromise: Promise<AssignmentStatus> | null = null;
  private streamBuffer = '';
  private streamFlushTimer: NodeJS.Timeout | null = null;
  private streamFlushChain: Promise<void> = Promise.resolve();
  private thinkingBuffer = '';
  private thinkingActivityId: string | null = null;
  private thinkingFlushTimer: NodeJS.Timeout | null = null;
  private thinkingFlushChain: Promise<void> = Promise.resolve();
  private thinkingDirty = false;
  private thinkingHasPosted = false;
  private thinkingSegmentIndex = 0;
  private totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  constructor(options: AgentRunnerOptions) {
    this.serviceUrl = stripTrailingSlash(options.serviceUrl);
    this.authToken = options.authToken;
    this.leaseClient = options.leaseClient;
    this.room = options.room;
    this.checkoutPath = options.checkoutPath;
    this.assignment = options.assignment;
    this.triggerMessage = options.triggerMessage;
    this.agent = options.agent;
    this.adapter = options.adapter;
    this.cliSessionId = options.cliSessionId;
    this.getCliSessionId = options.getCliSessionId;
    this.onCliSessionId = options.onCliSessionId;
    this.onCliSessionInvalidated = options.onCliSessionInvalidated;
    this.recentMessages = options.recentMessages ?? [];
    this.accessSinceSequence = Math.max(0, options.accessSinceSequence ?? 0);
    this.teams = options.teams ?? [];
    this.decisions = options.decisions ?? [];
    this.maxSteps = Math.max(1, options.maxSteps ?? 20);
    this.proposalApprovedSettleMs = Math.max(50, options.proposalApprovedSettleMs ?? 15_000);
    this.proposalCommandSettleMs = Math.max(50, options.proposalCommandSettleMs ?? 70_000);
    this.onFinished = options.onFinished;

    this.assignmentId = options.assignment.id;
    this.attemptId = options.assignment.attemptId;
    this.agentId = options.agent.id;
    this.roomId = options.room.id;
    this.status = options.assignment.status;
  }

  get currentStatus(): AssignmentStatus {
    return this.status;
  }

  get isActive(): boolean {
    return !this.terminated;
  }

  get isNativeCliRunner(): boolean {
    return Boolean(this.adapter.nativeHarness) || isCliProvider(this.agent.provider);
  }

  updateRoom(room: Room): void {
    if (room.id === this.roomId) {
      this.room = room;
      this.roomRevision += 1;
    }
  }

  start(): Promise<AssignmentStatus> {
    if (!this.runPromise) {
      this.runPromise = this.execute().finally(() => {
        this.clearStreamTimer();
        this.clearThinkingTimer();
        this.terminated = true;
        this.onFinished?.(this.assignmentId, this.status);
      });
    }
    return this.runPromise;
  }

  async stop(attemptId: ID): Promise<boolean> {
    if (attemptId !== this.attemptId) {
      return false;
    }
    if (this.terminated || this.stopping) {
      return false;
    }
    this.stopping = true;
    this.status = 'stopping';
    this.clearStreamTimer();
    this.clearThinkingTimer();
    this.streamBuffer = '';
    if (!this.thinkingHasPosted) {
      this.thinkingBuffer = '';
      this.thinkingActivityId = null;
      this.thinkingDirty = false;
    }

    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'stopping',
      lastStep: 'Stopping by user request',
    });

    this.abortController.abort(new Error('Stopped by user'));
    this.rejectAllPending(new Error('Stopped by user'));

    if (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    }
    return true;
  }

  abortForLeaseLoss(reason: string): void {
    this.leaseLost = true;
    if (this.terminated) return;
    this.stopping = true;
    this.clearStreamTimer();
    this.clearThinkingTimer();
    this.streamBuffer = '';
    this.thinkingBuffer = '';
    this.thinkingActivityId = null;
    this.thinkingDirty = false;
    this.thinkingHasPosted = false;
    this.abortController.abort(new Error(reason));
    this.rejectAllPending(new Error(reason));
  }

  async abortForRevocation(reason: string): Promise<void> {
    if (this.terminated || this.stopping) return;
    this.stopping = true;
    this.status = 'stopping';
    this.clearStreamTimer();
    this.clearThinkingTimer();
    this.streamBuffer = '';
    if (!this.thinkingHasPosted) {
      this.thinkingBuffer = '';
      this.thinkingActivityId = null;
      this.thinkingDirty = false;
    }
    this.abortController.abort(new Error(reason));
    this.rejectAllPending(new Error(reason));
    if (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    }
  }

  steer(text: string): { ok: boolean; error?: string } {
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: 'Steering instruction cannot be empty.' };
    }
    if (this.terminated || this.finalizing || this.isInterrupted()) {
      return { ok: false, error: 'Assignment is already finalizing' };
    }

    if (typeof this.adapter.steerActiveTurn === 'function') {
      const liveSteerPromise = Promise.resolve()
        .then(() => this.adapter.steerActiveTurn!(trimmed, this.abortController.signal))
        .then((steeredLive) => {
          if (steeredLive) {
            void this.postActivity({
              id: randomUUID(),
              kind: 'notice',
              label: 'Live mid-turn steer sent',
              detail: trimmed.slice(0, 240),
              status: 'done',
              timestamp: Date.now(),
            });
            return;
          }
          if (!this.terminated && !this.finalizing && !this.isInterrupted()) {
            this.steeringQueue.push(trimmed);
            void this.postActivity({
              id: randomUUID(),
              kind: 'notice',
              label: 'Steering instruction queued',
              detail: trimmed.slice(0, 240),
              status: 'done',
              timestamp: Date.now(),
            });
          }
        })
        .catch(() => {
          if (!this.terminated && !this.finalizing && !this.isInterrupted()) {
            this.steeringQueue.push(trimmed);
            void this.postActivity({
              id: randomUUID(),
              kind: 'notice',
              label: 'Steering instruction queued',
              detail: trimmed.slice(0, 240),
              status: 'done',
              timestamp: Date.now(),
            });
          }
        })
        .finally(() => {
          this.pendingLiveSteers.delete(liveSteerPromise);
        });
      this.pendingLiveSteers.add(liveSteerPromise);
      return { ok: true };
    }

    this.steeringQueue.push(trimmed);
    void this.postActivity({
      id: randomUUID(),
      kind: 'notice',
      label: 'Steering instruction queued',
      detail: trimmed.slice(0, 240),
      status: 'done',
      timestamp: Date.now(),
    });
    return { ok: true };
  }

  resolveQuestion(requestId: ID, answerText: string): boolean {
    const waiter = this.pendingQuestions.get(requestId);
    if (!waiter) return false;
    this.pendingQuestions.delete(requestId);
    if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
    waiter.resolve(answerText);
    return true;
  }

  resolveProposal(proposalId: ID, outcome: ProposalOutcome): boolean {
    const waiter = this.pendingProposals.get(proposalId);
    if (!waiter) return false;

    // Terminal statuses resolve immediately.
    if (
      outcome.status === 'rejected' ||
      outcome.status === 'applied' ||
      outcome.status === 'stale' ||
      outcome.status === 'failed'
    ) {
      this.pendingProposals.delete(proposalId);
      if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
      waiter.resolve(outcome);
      return true;
    }

    // For 'approved', wake immediately for interactive CLI server approvals (the CLI itself executes
    // the approved edit/command); for normal HTTP-adapter proposals, wait for Desktop applyProposal
    // to report 'applied'/'stale'/'failed' using a timeout exceeding WriteExecutor's execution budget
    // (60s for commands, 15s for file edits), while still bounding the wait if no separate /result arrives.
    if (outcome.status === 'approved') {
      if (waiter.immediateOnApprove) {
        this.pendingProposals.delete(proposalId);
        if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
        void this.postActivity({
          id: randomUUID(),
          kind: 'notice',
          label: 'CLI action approved',
          detail: proposalId,
          status: 'done',
          timestamp: Date.now(),
        });
        waiter.resolve(outcome);
        return true;
      }

      void this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: 'Proposal approved — awaiting apply',
        detail: proposalId,
        status: 'running',
        timestamp: Date.now(),
      });
      if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
      const settleMs =
        waiter.proposalKind === 'command'
          ? this.proposalCommandSettleMs
          : this.proposalApprovedSettleMs;
      waiter.settleTimer = setTimeout(() => {
        const current = this.pendingProposals.get(proposalId);
        if (current) {
          this.pendingProposals.delete(proposalId);
          current.resolve(outcome);
        }
      }, settleMs);
      waiter.settleTimer.unref?.();
      return true;
    }

    return true;
  }

  // ============================================================================
  // Main Multi-Step Turn Execution Loop
  // ============================================================================

  private async execute(): Promise<AssignmentStatus> {
    if (!this.leaseClient.active) {
      this.leaseLost = true;
      this.status = 'stopped';
      return this.status;
    }

    this.status = 'running';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'running',
      lastStep: `Starting turn with ${this.agent.provider}/${this.adapter.model}`,
    });

    let builtRoomRevision = this.roomRevision;
    let tools = buildToolsForRunner(this.agent, this.room.planOnly);
    let systemPrompt = this.buildSystemPrompt();
    const messages: ProviderMessage[] = this.buildInitialMessages();
    let finalAssistantText = '';
    let activeTurnCliSessionId: string | undefined;
    let inAdapterRunTurn = false;

    try {
      for (let step = 0; step < this.maxSteps; step++) {
        this.throwIfInterrupted();

        // Rebuild tools & systemPrompt whenever the room settings changed via updateRoom().
        if (this.roomRevision !== builtRoomRevision) {
          builtRoomRevision = this.roomRevision;
          tools = buildToolsForRunner(this.agent, this.room.planOnly);
          systemPrompt = this.buildSystemPrompt();
        }

        // Drain any pending steering instructions before invoking the model
        this.drainSteeringInto(messages);

        const stepLabel =
          step === 0
            ? `Thinking (${this.adapter.model})`
            : `Step ${step + 1} (${this.adapter.model})`;
        await this.safePatchAssignment({
          attemptId: this.attemptId,
          status: 'running',
          lastStep: stepLabel,
        });

        // Re-check room revision after awaiting status patch before starting the turn.
        if (this.roomRevision !== builtRoomRevision) {
          builtRoomRevision = this.roomRevision;
          tools = buildToolsForRunner(this.agent, this.room.planOnly);
          systemPrompt = this.buildSystemPrompt();
        }

        let stepText = '';
        const stepToolCalls: ProviderToolCallItem[] = [];
        let providerError: string | null = null;
        const turnCliSessionId = this.getCliSessionId
          ? this.getCliSessionId()?.trim() || undefined
          : this.cliSessionId?.trim() || undefined;
        this.cliSessionId = turnCliSessionId;
        activeTurnCliSessionId = turnCliSessionId;
        inAdapterRunTurn = true;

        for await (const evt of this.adapter.runTurn(
          {
            systemPrompt,
            messages,
            tools,
            cliSessionId: turnCliSessionId,
            planOnly: this.room.planOnly,
            approvalPolicy: this.room.approvalPolicy,
            capabilities: this.agent.capabilities,
            requestApproval: (req) => this.handleCliApprovalRequest(req),
          },
          this.abortController.signal,
        )) {
          // Strictly suppress late chunks once stopped, aborted, or lease lost
          if (this.isInterrupted()) {
            break;
          }

          if (evt.type === 'thinking') {
            if (evt.text) {
              this.enqueueThinkingDelta(evt.text, step);
            }
          } else if (evt.type === 'text_delta') {
            if (this.thinkingActivityId) {
              await this.flushThinkingBuffer(true);
            }
            if (evt.text) {
              stepText += evt.text;
              this.enqueueStreamDelta(evt.text);
            }
          } else if (evt.type === 'tool_call') {
            if (this.thinkingActivityId) {
              await this.flushThinkingBuffer(true);
            }
            stepToolCalls.push({
              id: evt.id || randomUUID(),
              name: evt.name,
              input: evt.input ?? {},
            });
          } else if (evt.type === 'session_id') {
            const trimmedSessionId = evt.sessionId.trim();
            if (trimmedSessionId) {
              this.cliSessionId = trimmedSessionId;
              try {
                this.onCliSessionId?.(trimmedSessionId);
              } catch {
                // Ignore observer errors
              }
            }
          } else if (evt.type === 'cli_tool_activity') {
            if (this.thinkingActivityId) {
              await this.flushThinkingBuffer(true);
            }
            const activityId = evt.callId ? `${this.attemptId}:cli:${evt.callId}` : randomUUID();
            await this.postActivity({
              id: activityId,
              kind: evt.status === 'running' ? 'tool_call' : 'tool_result',
              label: evt.label || `CLI: ${evt.toolName}`,
              detail: evt.detail?.slice(0, 400),
              status: evt.status,
              timestamp: Date.now(),
            });
            if (evt.status === 'done' || evt.status === 'error') {
              await this.closeoutCliProposalForActivity(
                evt.callId,
                evt.toolName,
                evt.status === 'error' ? 'failed' : 'applied',
                evt.detail,
              );
            }
          } else if (evt.type === 'usage') {
            this.totalUsage = {
              inputTokens: this.totalUsage.inputTokens + (evt.usage.inputTokens || 0),
              outputTokens: this.totalUsage.outputTokens + (evt.usage.outputTokens || 0),
              contextWindow: evt.usage.contextWindow ?? this.totalUsage.contextWindow,
            };
          } else if (evt.type === 'error') {
            if (this.thinkingActivityId) {
              await this.flushThinkingBuffer(true);
            }
            providerError = evt.message;
            break;
          } else if (evt.type === 'done') {
            if (this.thinkingActivityId) {
              await this.flushThinkingBuffer(true);
            }
            break;
          }
        }
        inAdapterRunTurn = false;

        await this.flushThinkingBuffer(true);
        await this.flushStreamBuffer();
        this.throwIfInterrupted();

        if (providerError) {
          await this.closeoutRemainingCliProposals('failed', providerError);
          if (this.adapter.nativeHarness && (turnCliSessionId || this.cliSessionId)) {
            const failedSessionId = this.cliSessionId || turnCliSessionId;
            this.cliSessionId = undefined;
            try {
              this.onCliSessionInvalidated?.(failedSessionId);
            } catch {
              // Ignore observer errors
            }
          }
          await this.postActivity({
            id: randomUUID(),
            kind: 'error',
            label: 'Provider error',
            detail: providerError,
            status: 'error',
            timestamp: Date.now(),
          });
          this.status = 'failed';
          await this.safePatchAssignment({
            attemptId: this.attemptId,
            status: 'failed',
            lastStep: 'Provider error',
            error: providerError,
            usage: this.totalUsage,
          });
          return this.status;
        }

        await this.closeoutRemainingCliProposals('applied');

        if (stepToolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: stepText,
            toolCalls: stepToolCalls,
          });

          for (const tc of stepToolCalls) {
            this.throwIfInterrupted();

            const result = await this.executeToolCall(tc, step);
            this.throwIfInterrupted();

            if (result.ok) {
              this.stuckGuard.recordSuccess();
            } else {
              const check = this.stuckGuard.recordFailure(tc.name, tc.input);
              if (check.tripped) {
                const notice =
                  `Halted by StuckGuard: tool "${tc.name}" failed ${check.count} consecutive times with identical inputs (${result.content}). ` +
                  `Please review the workspace state or provide updated instructions.`;
                await this.postActivity({
                  id: randomUUID(),
                  kind: 'notice',
                  label: `StuckGuard halted after ${check.count} identical failures`,
                  detail: notice,
                  status: 'error',
                  timestamp: Date.now(),
                });
                this.finalizing = true;
                await this.postAgentMessage(notice, 'final');
                this.status = 'blocked';
                await this.safePatchAssignment({
                  attemptId: this.attemptId,
                  status: 'blocked',
                  lastStep: 'Halted by StuckGuard',
                  error: notice,
                  usage: this.totalUsage,
                });
                return this.status;
              }
            }

            messages.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: result.content,
              isError: !result.ok,
            });
          }

          continue;
        }

        // No tool calls on this step
        if (stepText.trim()) {
          finalAssistantText = stepText;
          messages.push({ role: 'assistant', content: stepText });
        }

        // Wait for any in-flight live steer fallback before deciding whether to finish;
        // loop while steers keep arriving and race against abortController.signal so stop() never stalls.
        while (this.pendingLiveSteers.size > 0 && !this.isInterrupted()) {
          await this.waitForPendingLiveSteersOrAbort();
        }
        this.throwIfInterrupted();

        // If the user steered while this final text was streaming, run another step incorporating the steer!
        if (this.steeringQueue.length > 0) {
          continue;
        }

        this.finalizing = true;
        break;
      }

      this.finalizing = true;
      this.throwIfInterrupted();

      const finalBody =
        finalAssistantText.trim() ||
        'Completed inspection without additional output.';

      await this.postAgentMessage(finalBody, 'final');

      this.status = 'completed';
      await this.safePatchAssignment({
        attemptId: this.attemptId,
        status: 'completed',
        lastStep: 'Completed',
        usage: this.totalUsage,
      });
      return this.status;
    } catch (err) {
      if (this.leaseLost || !this.leaseClient.active) {
        // Ownership lost: never publish further writes to the service!
        this.status = 'stopped';
        return this.status;
      }

      if (this.stopping || this.abortController.signal.aborted) {
        await this.flushThinkingBuffer(true).catch(() => undefined);
        await this.closeoutRemainingCliProposals('failed', 'Assignment stopped before CLI action completed');
        this.status = 'stopped';
        await this.safePatchAssignment({
          attemptId: this.attemptId,
          status: 'stopped',
          lastStep: 'Stopped',
          usage: this.totalUsage,
        });
        return this.status;
      }

      const message = err instanceof Error ? err.message : String(err);
      await this.flushThinkingBuffer(true).catch(() => undefined);
      if (
        this.adapter.nativeHarness &&
        inAdapterRunTurn &&
        (activeTurnCliSessionId || this.cliSessionId)
      ) {
        const failedSessionId = this.cliSessionId || activeTurnCliSessionId;
        this.cliSessionId = undefined;
        try {
          this.onCliSessionInvalidated?.(failedSessionId);
        } catch {
          // Ignore observer errors
        }
      }
      await this.closeoutRemainingCliProposals('failed', message);
      await this.postActivity({
        id: randomUUID(),
        kind: 'error',
        label: 'Execution error',
        detail: message,
        status: 'error',
        timestamp: Date.now(),
      });
      this.status = 'failed';
      await this.safePatchAssignment({
        attemptId: this.attemptId,
        status: 'failed',
        lastStep: 'Failed',
        error: message,
        usage: this.totalUsage,
      });
      return this.status;
    }
  }

  // ============================================================================
  // Tool Dispatch
  // ============================================================================

  private async executeToolCall(
    tc: ProviderToolCallItem,
    stepIndex: number,
  ): Promise<{ ok: boolean; content: string }> {
    const input = tc.input ?? {};
    const activityId = randomUUID();

    await this.postActivity({
      id: activityId,
      kind: 'tool_call',
      label: `Tool: ${tc.name}`,
      detail: JSON.stringify(input).slice(0, 400),
      status: 'running',
      timestamp: Date.now(),
    });

    try {
      let resultObj: unknown;

      switch (tc.name) {
        case 'list_files': {
          if (!this.agent.capabilities.read) {
            throw new Error('This agent does not have read capability.');
          }
          const subpath = typeof input.subpath === 'string' ? input.subpath : undefined;
          resultObj = await listFilesInCheckout(this.checkoutPath, subpath);
          break;
        }

        case 'read_file': {
          if (!this.agent.capabilities.read) {
            throw new Error('This agent does not have read capability.');
          }
          const relativePath = typeof input.relativePath === 'string' ? input.relativePath : '';
          if (!relativePath.trim()) {
            throw new Error('read_file requires a non-empty relativePath.');
          }
          resultObj = await readFileInCheckout(this.checkoutPath, relativePath);
          break;
        }

        case 'search_files': {
          if (!this.agent.capabilities.read) {
            throw new Error('This agent does not have read capability.');
          }
          const query = typeof input.query === 'string' ? input.query : '';
          const subpath = typeof input.subpath === 'string' ? input.subpath : undefined;
          const caseSensitive = typeof input.caseSensitive === 'boolean' ? input.caseSensitive : false;
          resultObj = await searchFilesInCheckout(this.checkoutPath, query, {
            subpath,
            caseSensitive,
          });
          break;
        }

        case 'git_status': {
          if (!this.agent.capabilities.read) {
            throw new Error('This agent does not have read capability.');
          }
          const canonicalRoot = await fs.realpath(this.checkoutPath);
          await assertGitRootContainedInCheckout(canonicalRoot);
          const out = await runGitInCheckout(canonicalRoot, ['status', '--porcelain=v1', '-b', '--', '.']);
          resultObj = { status: out.stdout };
          break;
        }

        case 'git_diff': {
          if (!this.agent.capabilities.read) {
            throw new Error('This agent does not have read capability.');
          }
          const canonicalRoot = await fs.realpath(this.checkoutPath);
          await assertGitRootContainedInCheckout(canonicalRoot);
          const args = ['diff'];
          if (typeof input.relativePath === 'string' && input.relativePath.trim()) {
            const rawRel = input.relativePath.trim();
            if (rawRel.startsWith(':')) {
              throw new Error(`Invalid relative path: ${rawRel}`);
            }
            const resolved = await resolveCheckoutPath(this.checkoutPath, rawRel, {
              allowMissingLeaf: true,
            });
            args.push('--', resolved.relativePath);
          } else {
            args.push('--', '.');
          }
          const out = await runGitInCheckout(canonicalRoot, args);
          const maxDiff = 64 * 1024;
          const truncated = out.stdout.length > maxDiff;
          resultObj = {
            diff: truncated ? out.stdout.slice(0, maxDiff) : out.stdout,
            truncated,
          };
          break;
        }

        case 'propose_edit': {
          if (this.room.planOnly) {
            throw new Error('Room is in plan-only mode; file edits cannot be proposed.');
          }
          if (!this.agent.capabilities.proposeEdit) {
            throw new Error('This agent does not have proposeEdit capability.');
          }
          const relativePath = typeof input.relativePath === 'string' ? input.relativePath : '';
          const newContent = typeof input.newContent === 'string' ? input.newContent : null;
          const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
          if (!relativePath.trim() || newContent === null || !reason) {
            throw new Error('propose_edit requires relativePath, newContent, and reason.');
          }
          resultObj = await this.handleProposeEdit(relativePath, newContent, reason, stepIndex);
          break;
        }

        case 'propose_command': {
          if (this.room.planOnly) {
            throw new Error('Room is in plan-only mode; shell commands cannot be proposed.');
          }
          if (!this.agent.capabilities.runCommand) {
            throw new Error('This agent does not have runCommand capability.');
          }
          const command = typeof input.command === 'string' ? input.command.trim() : '';
          const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
          if (!command || !reason) {
            throw new Error('propose_command requires command and reason.');
          }
          resultObj = await this.handleProposeCommand(command, reason, stepIndex);
          break;
        }

        case 'ask_question': {
          if (!this.agent.capabilities.askQuestion) {
            throw new Error('This agent does not have askQuestion capability.');
          }
          const question = typeof input.question === 'string' ? input.question.trim() : '';
          if (!question) {
            throw new Error('ask_question requires a non-empty question.');
          }
          const options = Array.isArray(input.options)
            ? input.options.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            : undefined;
          resultObj = await this.handleAskQuestion(question, options);
          break;
        }

        default:
          throw new Error(`Unknown or disallowed tool: "${tc.name}".`);
      }

      const serialized =
        typeof resultObj === 'string' ? resultObj : JSON.stringify(resultObj, null, 2);

      await this.postActivity({
        id: randomUUID(),
        kind: 'tool_result',
        label: `Completed: ${tc.name}`,
        detail: serialized.slice(0, 400),
        status: 'done',
        timestamp: Date.now(),
      });

      return { ok: true, content: serialized };
    } catch (err) {
      if (this.isInterrupted()) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.postActivity({
        id: randomUUID(),
        kind: 'tool_result',
        label: `Failed: ${tc.name}`,
        detail: message.slice(0, 400),
        status: 'error',
        timestamp: Date.now(),
      });
      return { ok: false, content: JSON.stringify({ error: message }) };
    }
  }

  private async handleProposeEdit(
    relativePath: string,
    newContent: string,
    reason: string,
    stepIndex: number,
  ): Promise<Record<string, unknown>> {
    const generation = this.leaseClient.assertActive();
    const resolved = await resolveCheckoutPath(this.checkoutPath, relativePath, {
      allowMissingLeaf: true,
    });

    let oldContent = '';
    let baseHash = sha256Buffer('');
    try {
      const existingBuf = await fs.readFile(resolved.absolutePath);
      oldContent = existingBuf.toString('utf8');
      baseHash = sha256Buffer(existingBuf);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    const diff = computeUnifiedDiff(resolved.relativePath, oldContent, newContent);

    const created = await this.servicePost<{ proposal: EditProposal }>(
      API_ROUTES.roomProposals(this.roomId),
      {
        assignmentId: this.assignmentId,
        attemptId: this.attemptId,
        agentId: this.agentId,
        agentName: this.agent.name,
        turnId: `${this.attemptId}:step-${stepIndex}`,
        hostGeneration: generation,
        kind: 'file_edit',
        relativePath: resolved.relativePath,
        branch: this.room.branch,
        checkoutPath: resolved.canonicalRoot,
        baseHash,
        oldContent,
        newContent,
        diff,
        reason,
      },
    );

    const proposal = created.proposal;
    this.status = 'waiting';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'waiting',
      lastStep: `Waiting for approval on ${resolved.relativePath}`,
    });

    const outcome = await this.waitForProposal(proposal.id, 'file_edit');
    this.throwIfInterrupted();

    this.status = 'running';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'running',
      lastStep: `Edit proposal ${outcome.status}: ${resolved.relativePath}`,
    });

    return {
      proposalId: proposal.id,
      relativePath: resolved.relativePath,
      status: outcome.status,
      ...(outcome.rejectionReason ? { rejectionReason: outcome.rejectionReason } : {}),
      ...(outcome.diskConflictContent
        ? {
            conflict: true,
            note: 'The file changed on disk before approval was applied. Re-read the file before proposing a new edit.',
          }
        : {}),
    };
  }

  private async handleProposeCommand(
    command: string,
    reason: string,
    stepIndex: number,
  ): Promise<Record<string, unknown>> {
    const generation = this.leaseClient.assertActive();
    const canonicalRoot = await fs.realpath(this.checkoutPath);

    const created = await this.servicePost<{ proposal: EditProposal }>(
      API_ROUTES.roomProposals(this.roomId),
      {
        assignmentId: this.assignmentId,
        attemptId: this.attemptId,
        agentId: this.agentId,
        agentName: this.agent.name,
        turnId: `${this.attemptId}:step-${stepIndex}`,
        hostGeneration: generation,
        kind: 'command',
        command,
        cwd: canonicalRoot,
        branch: this.room.branch,
        checkoutPath: canonicalRoot,
        reason,
      },
    );

    const proposal = created.proposal;
    this.status = 'waiting';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'waiting',
      lastStep: `Waiting for approval to run: ${command.slice(0, 80)}`,
    });

    const outcome = await this.waitForProposal(proposal.id, 'command');
    this.throwIfInterrupted();

    this.status = 'running';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'running',
      lastStep: `Command proposal ${outcome.status}`,
    });

    return {
      proposalId: proposal.id,
      command,
      status: outcome.status,
      ...(outcome.rejectionReason ? { rejectionReason: outcome.rejectionReason } : {}),
      ...(outcome.commandOutput !== undefined ? { output: outcome.commandOutput } : {}),
      ...(outcome.commandExitCode !== undefined ? { exitCode: outcome.commandExitCode } : {}),
    };
  }

  private async handleAskQuestion(
    question: string,
    options?: string[],
  ): Promise<Record<string, unknown>> {
    this.leaseClient.assertActive();

    const created = await this.servicePost<{ request: OpenRequest }>(
      API_ROUTES.roomQuestions(this.roomId),
      {
        assignmentId: this.assignmentId,
        attemptId: this.attemptId,
        messageId: this.triggerMessage.id,
        requesterAgentId: this.agentId,
        requesterName: this.agent.name,
        question,
        ...(options && options.length > 0 ? { options } : {}),
      },
    );

    const req = created.request;
    this.status = 'waiting';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'waiting',
      lastStep: `Waiting for answer: ${question.slice(0, 100)}`,
    });

    const answerText = await this.waitForQuestion(req.id);
    this.throwIfInterrupted();

    this.status = 'running';
    await this.safePatchAssignment({
      attemptId: this.attemptId,
      status: 'running',
      lastStep: 'Resumed after answer received',
    });

    return {
      requestId: req.id,
      question,
      answer: answerText,
    };
  }

  private async handleCliApprovalRequest(
    req: CliApprovalRequest,
  ): Promise<'accept' | 'decline'> {
    // Fail closed on Plan-Only mode, interruption/lease loss, or missing capability.
    if (this.room.planOnly) {
      await this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: 'Declined CLI action (Plan-Only mode)',
        detail: (req.label || req.detail || '').slice(0, 400),
        status: 'error',
        timestamp: Date.now(),
      });
      return 'decline';
    }

    if (this.isInterrupted()) {
      return 'decline';
    }

    if (req.kind === 'edit' && !this.agent.capabilities.proposeEdit) {
      await this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: 'Declined CLI edit (proposeEdit capability disabled)',
        detail: (req.relativePath || req.label || '').slice(0, 400),
        status: 'error',
        timestamp: Date.now(),
      });
      return 'decline';
    }

    if (req.kind === 'command' && !this.agent.capabilities.runCommand) {
      await this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: 'Declined CLI command (runCommand capability disabled)',
        detail: (req.command || req.label || '').slice(0, 400),
        status: 'error',
        timestamp: Date.now(),
      });
      return 'decline';
    }

    // Fail closed on empty CLI command requests (never auto-accept or forward an empty command).
    const trimmedCommand = req.kind === 'command' ? req.command?.trim() ?? '' : '';
    if (req.kind === 'command' && !trimmedCommand) {
      await this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: 'Declined CLI command with empty command string',
        detail: (req.label || req.detail || 'CLI command approval omitted command text.').slice(0, 400),
        status: 'error',
        timestamp: Date.now(),
      });
      return 'decline';
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = await fs.realpath(this.checkoutPath);
    } catch {
      return 'decline';
    }
    const resolvedCheckoutRoot = path.resolve(this.checkoutPath);

    const verifyPathWithinCheckout = async (
      rawPath: string,
      options?: { allowMissingLeaf?: boolean },
    ): Promise<string | null> => {
      const allowMissingLeaf = options?.allowMissingLeaf ?? true;
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.includes('\0')) return null;

      // Pass unnormalized path to fs.realpath so the OS resolves symlinks before any ".." segments.
      const rawFull = path.isAbsolute(trimmed)
        ? trimmed
        : trimmed === '.'
          ? canonicalRoot
          : `${canonicalRoot}${path.sep}${trimmed}`;

      try {
        const realTarget = await fs.realpath(rawFull);
        if (!isWithinRoot(canonicalRoot, realTarget)) {
          return null;
        }
        const rel = path.relative(canonicalRoot, realTarget).split(path.sep).join('/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          return null;
        }
        return rel || '.';
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissingLeaf) {
          return null;
        }
      }

      // Target does not resolve via realpath (ENOENT) and allowMissingLeaf is enabled.
      // Never allow ".." traversal when walking missing paths.
      if (hasParentTraversalSegment(trimmed)) {
        return null;
      }

      if (path.isAbsolute(trimmed)) {
        let probe = path.resolve(trimmed);
        const trailing: string[] = [];
        let resolvedAbs: string | null = null;

        while (true) {
          try {
            const st = await fs.lstat(probe);
            // Fail closed on ANY symlink along the walked path (including dangling symlinks!),
            // except when probe is the checkout root path alias itself (verified below against canonicalRoot).
            if (st.isSymbolicLink() && probe !== resolvedCheckoutRoot) {
              return null;
            }
            const realAncestor = await fs.realpath(probe);
            if (!isWithinRoot(canonicalRoot, realAncestor)) {
              return null;
            }
            const tail = trailing.slice().reverse();
            if (hasUnsafeTailSegments(tail)) {
              return null;
            }
            const finalAbs = tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
            if (!isWithinRoot(canonicalRoot, finalAbs)) {
              return null;
            }
            resolvedAbs = finalAbs;
            break;
          } catch (lstatErr) {
            if ((lstatErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              return null;
            }
            const parent = path.dirname(probe);
            if (parent === probe) {
              return null;
            }
            trailing.push(path.basename(probe));
            probe = parent;
          }
        }

        if (!resolvedAbs || !isWithinRoot(canonicalRoot, resolvedAbs)) {
          return null;
        }
        const relFromRoot = path.relative(canonicalRoot, resolvedAbs).split(path.sep).join('/');
        if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
          return null;
        }
        try {
          const resolved = await resolveCheckoutPath(this.checkoutPath, relFromRoot || '.', {
            allowMissingLeaf: true,
          });
          return resolved.relativePath;
        } catch {
          return null;
        }
      }

      try {
        const resolved = await resolveCheckoutPath(this.checkoutPath, trimmed, {
          allowMissingLeaf: true,
        });
        return resolved.relativePath;
      } catch {
        return null;
      }
    };

    let resolvedCommandCwd = canonicalRoot;
    if (req.kind === 'command' && req.cwd?.trim()) {
      const verifiedCwd = await verifyPathWithinCheckout(req.cwd, { allowMissingLeaf: false });
      if (verifiedCwd === null) {
        await this.postActivity({
          id: randomUUID(),
          kind: 'notice',
          label: 'Declined CLI command outside checkout root',
          detail: req.cwd.slice(0, 400),
          status: 'error',
          timestamp: Date.now(),
        });
        return 'decline';
      }
      const candidateCwd =
        verifiedCwd === '.' ? canonicalRoot : path.join(canonicalRoot, verifiedCwd);
      let isDirectory = false;
      try {
        isDirectory = (await fs.stat(candidateCwd)).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        await this.postActivity({
          id: randomUUID(),
          kind: 'notice',
          label: 'Declined CLI command with non-directory working directory',
          detail: req.cwd.slice(0, 400),
          status: 'error',
          timestamp: Date.now(),
        });
        return 'decline';
      }
      resolvedCommandCwd = candidateCwd;
    }

    let resolvedRelativePath: string | undefined;
    if (req.kind === 'edit') {
      const pathsToCheck = new Set<string>();
      if (req.relativePath?.trim()) pathsToCheck.add(req.relativePath.trim());
      if (Array.isArray(req.targetPaths)) {
        for (const p of req.targetPaths) {
          if (typeof p === 'string' && p.trim()) pathsToCheck.add(p.trim());
        }
      }
      if (pathsToCheck.size === 0) {
        await this.postActivity({
          id: randomUUID(),
          kind: 'notice',
          label: 'Declined CLI edit with unspecified target path',
          detail: (
            req.label ||
            req.detail ||
            'CLI edit approval omitted target file paths required for checkout containment verification.'
          ).slice(0, 400),
          status: 'error',
          timestamp: Date.now(),
        });
        return 'decline';
      }
      for (const candidatePath of pathsToCheck) {
        const verified = await verifyPathWithinCheckout(candidatePath, { allowMissingLeaf: true });
        if (verified === null) {
          await this.postActivity({
            id: randomUUID(),
            kind: 'notice',
            label: 'Declined CLI edit outside checkout root',
            detail: candidatePath.slice(0, 400),
            status: 'error',
            timestamp: Date.now(),
          });
          return 'decline';
        }
        if (!resolvedRelativePath && verified !== '.') {
          resolvedRelativePath = verified;
        }
      }
    }

    if (this.room.planOnly || this.isInterrupted()) {
      return 'decline';
    }

    if (this.room.approvalPolicy === 'auto') {
      await this.postActivity({
        id: randomUUID(),
        kind: 'notice',
        label: `Auto-approved CLI ${req.kind}: ${(req.label || trimmedCommand || resolvedRelativePath || 'action').slice(0, 120)}`,
        detail: (req.detail || trimmedCommand || resolvedRelativePath || '').slice(0, 400),
        status: 'done',
        timestamp: Date.now(),
      });
      return 'accept';
    }

    try {
      const generation = this.leaseClient.assertActive();
      const proposalKind: 'file_edit' | 'command' =
        req.kind === 'edit' ? 'file_edit' : 'command';
      const reason =
        req.detail?.trim() ||
        req.label?.trim() ||
        `CLI requested approval for ${req.kind}`;

      const payload: Record<string, unknown> = {
        assignmentId: this.assignmentId,
        attemptId: this.attemptId,
        agentId: this.agentId,
        agentName: this.agent.name,
        turnId: `${this.attemptId}${CLI_APPROVAL_TURN_MARKER}${randomUUID().slice(0, 8)}`,
        hostGeneration: generation,
        kind: proposalKind,
        branch: this.room.branch,
        checkoutPath: canonicalRoot,
        reason,
      };

      if (proposalKind === 'file_edit') {
        if (resolvedRelativePath) payload.relativePath = resolvedRelativePath;
        if (req.diff) payload.diff = req.diff;
      } else {
        payload.command = trimmedCommand;
        payload.cwd = resolvedCommandCwd;
      }

      const created = await this.servicePost<{ proposal: EditProposal }>(
        API_ROUTES.roomProposals(this.roomId),
        payload,
      );

      const proposal = created.proposal;
      // Register waiter before patching status to eliminate race with fast approval events.
      const outcomePromise = this.waitForProposal(proposal.id, proposalKind, {
        immediateOnApprove: true,
      });
      // Attach immediate no-op catch handler so rejectAllPending firing while safePatchAssignment
      // is in flight never triggers an unhandledRejection crash.
      outcomePromise.catch(() => undefined);

      this.status = 'waiting';
      await this.safePatchAssignment({
        attemptId: this.attemptId,
        status: 'waiting',
        lastStep: `Waiting for approval: ${(req.label || trimmedCommand || resolvedRelativePath || req.kind).slice(0, 100)}`,
      });

      const outcome = await outcomePromise;
      const approvedOperationId =
        outcome.status === 'approved' &&
        typeof outcome.operationId === 'string' &&
        outcome.operationId.length > 0
          ? outcome.operationId
          : undefined;

      if (this.isInterrupted() || this.room.planOnly) {
        if (approvedOperationId) {
          await this.reportCliProposalCloseout(
            {
              proposalId: proposal.id,
              operationId: approvedOperationId,
              hostGeneration: generation,
              kind: proposalKind,
              itemId: req.itemId,
            },
            'failed',
            'Interrupted or switched to Plan-Only before CLI execution',
          );
        }
        if (!this.isInterrupted()) {
          this.status = 'running';
          await this.safePatchAssignment({
            attemptId: this.attemptId,
            status: 'running',
            lastStep: `CLI ${req.kind} declined (Plan-Only mode)`,
          });
        }
        return 'decline';
      }

      // Strictly require status === 'approved' with a non-empty operationId; NEVER accept 'applied'.
      const decision: 'accept' | 'decline' = approvedOperationId ? 'accept' : 'decline';

      this.status = 'running';
      await this.safePatchAssignment({
        attemptId: this.attemptId,
        status: 'running',
        lastStep: `CLI ${req.kind} ${decision === 'accept' ? 'approved' : outcome.status}`,
      });

      if (decision === 'accept' && (this.isInterrupted() || this.room.planOnly)) {
        if (approvedOperationId) {
          await this.reportCliProposalCloseout(
            {
              proposalId: proposal.id,
              operationId: approvedOperationId,
              hostGeneration: generation,
              kind: proposalKind,
              itemId: req.itemId,
            },
            'failed',
            'Interrupted or switched to Plan-Only before CLI execution',
          );
        }
        return 'decline';
      }

      if (decision === 'accept' && approvedOperationId) {
        this.activeCliProposals.push({
          proposalId: proposal.id,
          operationId: approvedOperationId,
          hostGeneration: generation,
          kind: proposalKind,
          itemId: req.itemId,
        });
      }

      return decision;
    } catch {
      return 'decline';
    }
  }

  private waitForQuestion(requestId: ID): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.isInterrupted()) {
        reject(new Error('Assignment interrupted while waiting for question answer.'));
        return;
      }
      this.pendingQuestions.set(requestId, { resolve, reject });
    });
  }

  private waitForProposal(
    proposalId: ID,
    proposalKind: 'file_edit' | 'command',
    options?: { immediateOnApprove?: boolean },
  ): Promise<ProposalOutcome> {
    return new Promise<ProposalOutcome>((resolve, reject) => {
      if (this.isInterrupted()) {
        reject(new Error('Assignment interrupted while waiting for proposal decision.'));
        return;
      }
      this.pendingProposals.set(proposalId, {
        resolve,
        reject,
        proposalKind,
        immediateOnApprove: options?.immediateOnApprove,
      });
    });
  }

  private rejectAllPending(err: Error): void {
    for (const waiter of this.pendingQuestions.values()) {
      if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
      waiter.reject(err);
    }
    this.pendingQuestions.clear();

    for (const waiter of this.pendingProposals.values()) {
      if (waiter.settleTimer) clearTimeout(waiter.settleTimer);
      waiter.reject(err);
    }
    this.pendingProposals.clear();
  }

  // ============================================================================
  // Prompt & Context Assembly
  // ============================================================================

  private buildSystemPrompt(): string {
    const parts: string[] = [
      `You are ${this.agent.name} (@${this.agent.handle}), an AI teammate in Crew.`,
    ];

    if (this.agent.description.trim()) {
      parts.push(`Role: ${this.agent.description.trim()}`);
    }
    if (this.agent.instructions.trim()) {
      parts.push(`Agent instructions:\n${this.agent.instructions.trim()}`);
    }

    // Include instructions from any selected teams that include this agent
    const selectedTeamIds = new Set(
      (this.triggerMessage.teamSelections ?? []).map((t) => t.teamId),
    );
    const matchingTeams = this.teams.filter(
      (team) =>
        !team.archivedAt &&
        team.memberAgentIds.includes(this.agentId) &&
        (selectedTeamIds.size === 0 || selectedTeamIds.has(team.id)),
    );
    for (const team of matchingTeams) {
      if (team.instructions.trim()) {
        parts.push(`Team "${team.name}" instructions:\n${team.instructions.trim()}`);
      }
    }

    parts.push(
      `Workspace context:\n` +
        `- Room: ${this.room.name} (${this.room.kind})\n` +
        `- Branch: ${this.room.branch ?? 'workspace default'}\n` +
        `- Checkout path: ${this.checkoutPath}\n` +
        `- Mode: ${this.room.planOnly ? 'PLAN-ONLY (read-only)' : 'Standard (explicit proposal approval required for edits/commands)'}`,
    );

    if (this.room.planOnly) {
      parts.push(
        `IMPORTANT — PLAN-ONLY MODE:\n` +
          `This room is in Plan-Only mode. You MUST NOT mutate files or propose edits/commands. ` +
          `Use read-only tools to inspect the codebase and produce a crisp, concrete numbered plan (1., 2., 3., ...) that the team can review and implement in a dedicated session.`,
      );
    } else if (this.adapter.nativeHarness) {
      const approvalNote =
        this.room.approvalPolicy === 'auto'
          ? 'This room uses auto-approval within your configured capabilities.'
          : 'This room requires explicit human approval for file edits and shell commands; if your local CLI runs without an interactive approval bridge, operate read-only and describe proposed changes clearly.';
      parts.push(
        `Workspace rules:\n` +
          `- Inspect files before editing or recommending changes. Never guess file contents.\n` +
          `- Never claim a file edit or shell command succeeded unless the tool actually completed without error.\n` +
          `- ${approvalNote}\n` +
          `- If a crucial product or technical choice is ambiguous, ask a concise clarifying question in your reply before making assumptions.`,
      );
    } else {
      parts.push(
        `Workspace rules:\n` +
          `- Inspect files before proposing changes. Never guess file contents.\n` +
          `- Never claim an edit was applied unless propose_edit returned status "applied".\n` +
          `- If a crucial product or technical choice is ambiguous, call ask_question and wait for an explicit Answer.`,
      );
    }

    const activeDecisions = this.decisions
      .filter((d) => !d.deleted && d.reviewerStatus === 'published')
      .slice(-10);
    if (activeDecisions.length > 0) {
      const formatted = activeDecisions
        .map((d) => `- ${d.title}: ${d.body.slice(0, 300)}`)
        .join('\n');
      parts.push(`Published project decisions:\n${formatted}`);
    }

    return parts.join('\n\n');
  }

  private buildInitialMessages(): ProviderMessage[] {
    const out: ProviderMessage[] = [];

    // Include bounded recent room history prior to triggerMessage, strictly respecting
    // the agent's access_since_sequence context history boundary (B13).
    const prior = this.recentMessages
      .filter(
        (m) =>
          m.id !== this.triggerMessage.id &&
          m.sequence < this.triggerMessage.sequence &&
          m.sequence > this.accessSinceSequence,
      )
      .sort((a, b) => a.sequence - b.sequence)
      .slice(-24);

    for (const m of prior) {
      const text = this.formatMessageText(m);
      if (!text.trim()) continue;
      if (m.authorKind === 'agent' && m.authorId === this.agentId) {
        out.push({ role: 'assistant', content: text });
      } else {
        out.push({ role: 'user', content: `[${m.authorName}]: ${text}` });
      }
    }

    out.push({
      role: 'user',
      content: `[${this.triggerMessage.authorName}]: ${this.formatMessageText(this.triggerMessage)}`,
    });

    return out;
  }

  private formatMessageText(msg: RoomMessage): string {
    let text = msg.text;
    if (msg.attachments && msg.attachments.length > 0) {
      const attLines = msg.attachments.map((a) => {
        const loc = a.relativePath ? ` (${a.relativePath})` : '';
        const snippet = a.contentSnippet ? `\n${a.contentSnippet.slice(0, 1000)}` : '';
        return `[Attachment: ${a.name}${loc}]${snippet}`;
      });
      text = `${text}\n\n${attLines.join('\n')}`;
    }
    return text;
  }

  private drainSteeringInto(messages: ProviderMessage[]): void {
    while (this.steeringQueue.length > 0) {
      const next = this.steeringQueue.shift()!;
      messages.push({
        role: 'user',
        content: `[User steering instruction]: ${next}`,
      });
    }
  }

  // ============================================================================
  // Service HTTP Helpers & Stream Buffering
  // ============================================================================

  private isInterrupted(): boolean {
    return (
      this.terminated ||
      this.stopping ||
      this.leaseLost ||
      this.abortController.signal.aborted ||
      !this.leaseClient.active
    );
  }

  private canPublish(): boolean {
    return !this.terminated && !this.leaseLost && this.leaseClient.active;
  }

  private throwIfInterrupted(): void {
    if (this.leaseLost || !this.leaseClient.active) {
      throw new Error('Host lease lost');
    }
    if (this.stopping || this.abortController.signal.aborted) {
      throw new Error('Assignment stopped');
    }
  }

  private enqueueStreamDelta(delta: string): void {
    if (this.isInterrupted()) return;
    this.streamBuffer += delta;
    if (this.streamBuffer.length >= 48) {
      void this.flushStreamBuffer();
      return;
    }
    if (!this.streamFlushTimer) {
      this.streamFlushTimer = setTimeout(() => {
        this.streamFlushTimer = null;
        void this.flushStreamBuffer();
      }, 60);
      this.streamFlushTimer.unref?.();
    }
  }

  private clearStreamTimer(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
  }

  private waitForPendingLiveSteersOrAbort(): Promise<void> {
    const pending = [...this.pendingLiveSteers];
    if (pending.length === 0 || this.isInterrupted()) {
      return Promise.resolve();
    }
    const signal = this.abortController.signal;
    if (signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      void Promise.allSettled(pending).then(finish);
    });
  }

  private flushStreamBuffer(): Promise<void> {
    this.clearStreamTimer();
    const delta = this.streamBuffer;
    this.streamBuffer = '';
    if (this.isInterrupted()) {
      return Promise.resolve();
    }
    if (!delta) {
      return this.streamFlushChain;
    }
    const next = this.streamFlushChain.then(async () => {
      if (this.isInterrupted()) return;
      try {
        await this.servicePost(API_ROUTES.assignmentStream(this.assignmentId), {
          attemptId: this.attemptId,
          delta,
        });
      } catch {
        // Non-fatal streaming transport glitch; final message is still authoritative.
      }
    });
    this.streamFlushChain = next;
    return next;
  }

  private enqueueThinkingDelta(delta: string, step: number): void {
    if (this.isInterrupted() || !delta) return;
    const MAX_THINKING_CHARS = 2_000;
    if (!this.thinkingActivityId) {
      this.thinkingSegmentIndex += 1;
      this.thinkingActivityId = `${this.attemptId}:thinking:${step}:${this.thinkingSegmentIndex}`;
      this.thinkingBuffer = '';
      this.thinkingDirty = false;
      this.thinkingHasPosted = false;
    }
    if (this.thinkingBuffer.length < MAX_THINKING_CHARS) {
      const remaining = MAX_THINKING_CHARS - this.thinkingBuffer.length;
      this.thinkingBuffer += delta.slice(0, remaining);
      this.thinkingDirty = true;
    }
    if (!this.thinkingDirty) return;
    if (!this.thinkingFlushTimer) {
      this.thinkingFlushTimer = setTimeout(() => {
        this.thinkingFlushTimer = null;
        void this.flushThinkingBuffer(false);
      }, 240);
      this.thinkingFlushTimer.unref?.();
    }
  }

  private clearThinkingTimer(): void {
    if (this.thinkingFlushTimer) {
      clearTimeout(this.thinkingFlushTimer);
      this.thinkingFlushTimer = null;
    }
  }

  private flushThinkingBuffer(markDone: boolean): Promise<void> {
    this.clearThinkingTimer();
    const activityId = this.thinkingActivityId;
    if (!activityId) {
      return markDone ? this.thinkingFlushChain : Promise.resolve();
    }
    const detail = this.thinkingBuffer.trim();
    const wasDirty = this.thinkingDirty;
    if (markDone) {
      this.thinkingActivityId = null;
      this.thinkingBuffer = '';
      this.thinkingDirty = false;
      this.thinkingHasPosted = false;
    } else {
      this.thinkingDirty = false;
    }
    if (!detail || (!wasDirty && !markDone)) {
      return markDone ? this.thinkingFlushChain : Promise.resolve();
    }
    if (!markDone) {
      this.thinkingHasPosted = true;
    }
    const snapshotDetail = detail.slice(0, 2_000);
    const status: 'running' | 'done' = markDone ? 'done' : 'running';
    const timestamp = Date.now();
    const next = this.thinkingFlushChain.then(async () => {
      if (!this.canPublish()) return;
      if (!markDone && this.isInterrupted()) return;
      await this.postActivity({
        id: activityId,
        kind: 'thinking',
        label: 'Reasoning',
        detail: snapshotDetail,
        status,
        timestamp,
      });
    });
    this.thinkingFlushChain = next;
    return next;
  }

  private async reportCliProposalCloseout(
    entry: PendingCliProposalCloseout,
    status: 'applied' | 'failed',
    detail?: string,
  ): Promise<void> {
    if (!this.leaseClient.active) return;
    try {
      const body: Record<string, unknown> = {
        operationId: entry.operationId,
        hostGeneration: this.leaseClient.generation,
        status,
      };
      if (entry.kind === 'command') {
        if (detail) body.commandOutput = detail.slice(0, 4_000);
        body.commandExitCode = status === 'applied' ? 0 : 1;
      } else if (status === 'failed' && detail) {
        body.commandOutput = detail.slice(0, 4_000);
      }
      await this.servicePost(API_ROUTES.proposalResult(entry.proposalId), body);
    } catch {
      // Non-fatal if proposal was already finalized or lease lost.
    }
  }

  private async closeoutCliProposalForActivity(
    callId: string | undefined,
    toolName: string | undefined,
    status: 'applied' | 'failed',
    detail?: string,
  ): Promise<void> {
    if (this.activeCliProposals.length === 0) return;
    let matchIdx = -1;
    if (callId) {
      matchIdx = this.activeCliProposals.findIndex((p) => p.itemId === callId);
    }
    if (matchIdx === -1) {
      matchIdx = this.activeCliProposals.findIndex(
        (p) => !p.itemId && doesToolNameMatchProposalKind(toolName, p.kind),
      );
    }
    if (matchIdx === -1) return;
    const [entry] = this.activeCliProposals.splice(matchIdx, 1);
    await this.reportCliProposalCloseout(entry, status, detail);
  }

  private async closeoutRemainingCliProposals(
    status: 'applied' | 'failed',
    detail?: string,
  ): Promise<void> {
    if (this.activeCliProposals.length === 0) return;
    const remaining = this.activeCliProposals.splice(0, this.activeCliProposals.length);
    for (const entry of remaining) {
      await this.reportCliProposalCloseout(entry, status, detail);
    }
  }

  private async postActivity(entry: ActivityEntry): Promise<void> {
    if (!this.canPublish()) return;
    try {
      await this.servicePost(API_ROUTES.assignmentActivity(this.assignmentId), {
        ...entry,
        attemptId: this.attemptId,
      });
    } catch {
      // Activity logging failure should not abort an active turn unless lease was lost.
    }
  }

  private async postAgentMessage(text: string, purpose: 'final' | 'discussion'): Promise<void> {
    this.leaseClient.assertActive();
    await this.servicePost(API_ROUTES.roomAgentMessage(this.roomId), {
      assignmentId: this.assignmentId,
      attemptId: this.attemptId,
      agentId: this.agentId,
      agentName: this.agent.name,
      text,
      purpose,
      parentMessageId: this.triggerMessage.id,
    });
  }

  private async safePatchAssignment(patch: {
    attemptId: ID;
    status: AssignmentStatus;
    lastStep?: string;
    error?: string;
    usage?: TokenUsage;
  }): Promise<void> {
    if (!this.canPublish()) return;
    try {
      await this.serviceRequest(API_ROUTES.assignmentUpdate(this.assignmentId), 'PATCH', patch);
    } catch {
      // Best-effort status reporting during shutdown/errors.
    }
  }

  private servicePost<T = unknown>(route: string, body: unknown): Promise<T> {
    return this.serviceRequest<T>(route, 'POST', body);
  }

  private async serviceRequest<T = unknown>(
    route: string,
    method: 'POST' | 'PATCH' | 'GET',
    body?: unknown,
  ): Promise<T> {
    if (!this.leaseClient.active) {
      this.leaseLost = true;
      throw new Error('Host lease is no longer active');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Service request timed out')), 15_000);
    try {
      const res = await fetch(`${this.serviceUrl}${route}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.authToken}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (res.status === 409) {
        const detail = await res.text().catch(() => '');
        if (/lease|generation|revoked/i.test(detail)) {
          this.leaseClient.markLost(`Service rejected write with 409: ${detail.slice(0, 200)}`);
          this.leaseLost = true;
        }
        throw new Error(`Service rejected ${method} ${route} (409): ${detail.slice(0, 240)}`);
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => res.statusText);
        throw new Error(`Service ${method} ${route} failed (${res.status}): ${detail.slice(0, 240)}`);
      }

      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
