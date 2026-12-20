// Live CLI & API model discovery service with curated fallbacks and TTL caching.
// Discovers real models from local CLIs (`opencode models`, `agy models`), local CLI configs
// (`~/.claude/settings.json`, `~/.codex/config.toml`), and BYOK provider APIs (`/v1/models`).

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProviderKind } from '../shared/contracts';
import type {
  ModelSourceKind,
  ProviderModelOption,
  ProviderModelsResult,
} from '../shared/ipc';
import {
  buildEnrichedEnv,
  isRecord,
  isSafeCliOptionValue,
  resolveBinaryPath,
} from './cli-types';
import {
  getDefaultProviderBaseUrl,
  parseTrustedBaseUrlOrigin,
  redactSecret,
} from './providers';

export interface ProviderSecretConfig {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

export interface ListProviderModelsOptions {
  refresh?: boolean;
  secretConfig?: ProviderSecretConfig | null;
  binaryOverride?: string;
  timeoutMs?: number;
}

const VALID_PROVIDERS = new Set<ProviderKind>([
  'anthropic',
  'openai',
  'gemini',
  'openai-compatible',
  'codex-cli',
  'agy-cli',
  'claude-cli',
  'opencode-cli',
]);

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;
const DEFAULT_CLI_TIMEOUT_MS = 8_000;
const DEFAULT_API_TIMEOUT_MS = 5_000;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_ERROR_BODY_CHARS = 4_000;

interface CacheEntry {
  expiresAt: number;
  seq: number;
  result: ProviderModelsResult;
}

const catalogCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<ProviderModelsResult>>();
let cacheEpoch = 0;
let requestSeq = 0;

export function isValidProviderKind(value: unknown): value is ProviderKind {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as ProviderKind);
}

export function clearModelCatalogCache(): void {
  cacheEpoch += 1;
  catalogCache.clear();
  inFlightRequests.clear();
}

function stripAnsi(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function sanitizeErrorMessage(raw: string, secret?: string): string {
  let msg = stripAnsi(raw);
  msg = redactSecret(msg, secret);
  msg = msg.replace(/([?&](?:key|api_key|apikey|token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  msg = msg.replace(/\b(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]');
  msg = msg.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (msg.length > 260) {
    return `${msg.slice(0, 259)}…`;
  }
  return msg || 'Unknown error';
}

function cloneResult(result: ProviderModelsResult): ProviderModelsResult {
  return {
    ...result,
    models: result.models.map((item) => ({ ...item })),
  };
}

function buildCacheKey(
  provider: ProviderKind,
  secretConfig?: ProviderSecretConfig | null,
): string {
  const baseUrl = secretConfig?.baseUrl?.trim() ?? '';
  const defaultModel = secretConfig?.defaultModel?.trim() ?? '';
  const apiKey = secretConfig?.apiKey?.trim() ?? '';
  const keyHash = apiKey
    ? crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16)
    : '';
  return `${provider}|${baseUrl}|${defaultModel}|${keyHash}`;
}

function extractErrorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
      return `${err.message}: ${cause.message}`;
    }
    return err.message;
  }
  return String(err);
}

function setCacheEntry(key: string, seq: number, result: ProviderModelsResult): void {
  if (catalogCache.size >= MAX_CACHE_ENTRIES && !catalogCache.has(key)) {
    const oldestKey = catalogCache.keys().next().value;
    if (oldestKey !== undefined) {
      catalogCache.delete(oldestKey);
    }
  }
  catalogCache.set(key, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    seq,
    result: cloneResult(result),
  });
}

function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}

function inferAgyModelGroup(id: string): string {
  const lower = id.toLowerCase();
  if (lower.startsWith('gemini-4')) return 'Gemini 4';
  if (lower.startsWith('gemini')) return 'Gemini';
  if (lower.startsWith('claude')) return 'Claude';
  return 'Antigravity';
}

function isSafeModelId(value: string): boolean {
  return isSafeCliOptionValue(value) && /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(value);
}

/**
 * Parses stdout of `opencode models` (one `provider/model-id` per line).
 * Strips ANSI escape sequences and skips blank lines, status lines without `/`,
 * unsafe CLI values, and duplicates.
 */
export function parseOpenCodeModelsOutput(stdout: string): ProviderModelOption[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/[\r\n]+/);
  const seen = new Set<string>();
  const models: ProviderModelOption[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!isSafeModelId(line)) continue;

    const slashIdx = line.indexOf('/');
    if (slashIdx <= 0 || slashIdx === line.length - 1) continue;

    const group = line.slice(0, slashIdx);
    const modelPart = line.slice(slashIdx + 1);
    if (!group || !modelPart || modelPart.startsWith('/')) continue;
    if (group.endsWith(':')) continue; // Reject URL schemes such as https://...

    if (seen.has(line)) continue;
    seen.add(line);

    models.push({
      id: line,
      label: line,
      provider: 'opencode-cli',
      group,
      source: 'cli-live',
    });
  }

  return models;
}

const AGY_SKIP_LINE_RE =
  /^(?:fetching|loading|error|warning|warn:|info:|agy_error:|available\s+models\b|models:|usage:|id\s{2,}(?:name|label|description)\b|model\s{2,}(?:name|label|description)\b)/i;
const AGY_DIVIDER_RE = /^[-=_─━═\s]+$/;

/**
 * Parses stdout of `agy models`.
 * Strips ANSI sequences and spinner frames, skips status/error headers, splits each valid
 * line on `\t` (or 2+ spaces) into `[id, label?]`, validates `id`, groups by model family,
 * and deduplicates by `id`.
 */
export function parseAgyModelsOutput(stdout: string): ProviderModelOption[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/[\r\n]+/);
  const seen = new Set<string>();
  const models: ProviderModelOption[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (AGY_SKIP_LINE_RE.test(line)) continue;
    if (AGY_DIVIDER_RE.test(line)) continue;

    const columns = line.includes('\t')
      ? line
          .split(/\t+/)
          .map((part) => part.trim())
          .filter(Boolean)
      : line
          .split(/\s{2,}/)
          .map((part) => part.trim())
          .filter(Boolean);

    if (columns.length === 0) continue;

    const id = columns[0];
    if (!id || !isSafeModelId(id)) continue;
    if (id.endsWith(':') || id.endsWith('...')) continue;
    if (seen.has(id)) continue;

    seen.add(id);
    const label = columns.length > 1 ? columns.slice(1).join(' ').trim() || id : id;

    models.push({
      id,
      label,
      provider: 'agy-cli',
      group: inferAgyModelGroup(id),
      source: 'cli-live',
    });
  }

  return models;
}

const CURATED_CATALOGS: Record<ProviderKind, readonly ProviderModelOption[]> = {
  'claude-cli': [
    {
      id: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'claude-opus-4-6',
      label: 'Claude Opus 4.6',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'claude-haiku-4-5',
      label: 'Claude Haiku 4.5',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'sonnet',
      label: 'Sonnet (CLI Alias)',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'opus',
      label: 'Opus (CLI Alias)',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'haiku',
      label: 'Haiku (CLI Alias)',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'claude-sonnet-4-5-20250929',
      label: 'Claude Sonnet 4.5',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
    {
      id: 'claude-opus-4-1-20250805',
      label: 'Claude Opus 4.1',
      provider: 'claude-cli',
      group: 'Claude Code',
      source: 'cli-catalog',
    },
  ],
  'codex-cli': [
    {
      id: 'gpt-5.3-codex',
      label: 'GPT-5.3 Codex',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'gpt-5.2-codex',
      label: 'GPT-5.2 Codex',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'gpt-5.1-codex',
      label: 'GPT-5.1 Codex',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'gpt-5-codex',
      label: 'GPT-5 Codex',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'gpt-5-codex-mini',
      label: 'GPT-5 Codex Mini',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'o3',
      label: 'o3',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
    {
      id: 'o4-mini',
      label: 'o4-mini',
      provider: 'codex-cli',
      group: 'Codex',
      source: 'cli-catalog',
    },
  ],
  'agy-cli': [
    {
      id: 'gemini-4-neon-xhigh',
      label: 'Gemini 4 Neon (XHigh)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-4-neon-high',
      label: 'Gemini 4 Neon (High)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-4-hydrogen-xhigh',
      label: 'Gemini 4 Hydrogen (XHigh)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-4-hydrogen-high',
      label: 'Gemini 4 Hydrogen (High)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-4-carbon-high',
      label: 'Gemini 4 Carbon (High)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-3.1-pro-high',
      label: 'Gemini 3.1 Pro (High)',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
    {
      id: 'gemini-3-flash',
      label: 'Gemini 3 Flash',
      provider: 'agy-cli',
      group: 'Antigravity',
      source: 'cli-catalog',
    },
  ],
  'opencode-cli': [
    {
      id: 'anthropic/claude-sonnet-4-6',
      label: 'anthropic/claude-sonnet-4-6',
      provider: 'opencode-cli',
      group: 'anthropic',
      source: 'cli-catalog',
      description: 'Claude Sonnet 4.6',
    },
    {
      id: 'anthropic/claude-opus-4-6',
      label: 'anthropic/claude-opus-4-6',
      provider: 'opencode-cli',
      group: 'anthropic',
      source: 'cli-catalog',
      description: 'Claude Opus 4.6',
    },
    {
      id: 'openai/gpt-5.2',
      label: 'openai/gpt-5.2',
      provider: 'opencode-cli',
      group: 'openai',
      source: 'cli-catalog',
      description: 'GPT-5.2',
    },
    {
      id: 'google/gemini-3.1-pro-preview',
      label: 'google/gemini-3.1-pro-preview',
      provider: 'opencode-cli',
      group: 'google',
      source: 'cli-catalog',
      description: 'Gemini 3.1 Pro Preview',
    },
    {
      id: 'opencode/big-pickle',
      label: 'opencode/big-pickle',
      provider: 'opencode-cli',
      group: 'opencode',
      source: 'cli-catalog',
      description: 'OpenCode Big Pickle',
    },
  ],
  anthropic: [
    {
      id: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      provider: 'anthropic',
      group: 'Anthropic',
      source: 'api-catalog',
    },
    {
      id: 'claude-opus-4-6',
      label: 'Claude Opus 4.6',
      provider: 'anthropic',
      group: 'Anthropic',
      source: 'api-catalog',
    },
    {
      id: 'claude-haiku-4-5',
      label: 'Claude Haiku 4.5',
      provider: 'anthropic',
      group: 'Anthropic',
      source: 'api-catalog',
    },
    {
      id: 'claude-sonnet-4-5-20250929',
      label: 'Claude Sonnet 4.5',
      provider: 'anthropic',
      group: 'Anthropic',
      source: 'api-catalog',
    },
    {
      id: 'claude-3-7-sonnet-20250219',
      label: 'Claude 3.7 Sonnet',
      provider: 'anthropic',
      group: 'Anthropic',
      source: 'api-catalog',
    },
  ],
  openai: [
    {
      id: 'gpt-5.2',
      label: 'GPT-5.2',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
    {
      id: 'gpt-5',
      label: 'GPT-5',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
    {
      id: 'gpt-4.1',
      label: 'GPT-4.1',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
    {
      id: 'gpt-4.1-mini',
      label: 'GPT-4.1 Mini',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
    {
      id: 'o3',
      label: 'o3',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
    {
      id: 'o4-mini',
      label: 'o4-mini',
      provider: 'openai',
      group: 'OpenAI',
      source: 'api-catalog',
    },
  ],
  gemini: [
    {
      id: 'gemini-2.5-pro',
      label: 'Gemini 2.5 Pro',
      provider: 'gemini',
      group: 'Gemini',
      source: 'api-catalog',
    },
    {
      id: 'gemini-2.5-flash',
      label: 'Gemini 2.5 Flash',
      provider: 'gemini',
      group: 'Gemini',
      source: 'api-catalog',
    },
    {
      id: 'gemini-2.0-flash',
      label: 'Gemini 2.0 Flash',
      provider: 'gemini',
      group: 'Gemini',
      source: 'api-catalog',
    },
  ],
  'openai-compatible': [],
};

export function getCuratedProviderCatalog(provider: ProviderKind): ProviderModelOption[] {
  if (!isValidProviderKind(provider)) return [];
  return CURATED_CATALOGS[provider].map((item) => ({ ...item }));
}

function defaultGroupForProvider(provider: ProviderKind, modelId: string): string {
  switch (provider) {
    case 'claude-cli':
      return 'Claude Code';
    case 'codex-cli':
      return 'Codex';
    case 'agy-cli':
      return 'Antigravity';
    case 'opencode-cli': {
      const idx = modelId.indexOf('/');
      return idx > 0 ? modelId.slice(0, idx) : 'opencode';
    }
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'gemini':
      return 'Gemini';
    case 'openai-compatible': {
      const idx = modelId.indexOf('/');
      return idx > 0 ? modelId.slice(0, idx) : 'Custom Endpoint';
    }
  }
}

/**
 * Prepends (or moves to top & updates description of) a configured model ID without duplicates.
 */
function upsertTopModel(
  models: ProviderModelOption[],
  provider: ProviderKind,
  source: ModelSourceKind,
  rawModelId: string | undefined,
  description: string,
  options?: { promoteExisting?: boolean },
): ProviderModelOption[] {
  const id = rawModelId?.trim();
  if (!id || !isSafeModelId(id)) {
    return models;
  }

  const existingIdx = models.findIndex((item) => item.id === id);
  if (existingIdx !== -1) {
    if (!options?.promoteExisting) {
      return models;
    }
    const existing = models[existingIdx];
    const updated: ProviderModelOption = {
      ...existing,
      description,
    };
    return [updated, ...models.slice(0, existingIdx), ...models.slice(existingIdx + 1)];
  }

  return [
    {
      id,
      label: id,
      provider,
      group: defaultGroupForProvider(provider, id),
      source,
      description,
    },
    ...models,
  ];
}

async function safeReadSmallTextFile(filePath: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) {
      return null;
    }
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readClaudeSettingsModel(): Promise<string | undefined> {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const raw = await safeReadSmallTextFile(settingsPath);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.model !== 'string') {
      return undefined;
    }
    const trimmed = parsed.model.trim();
    return trimmed && isSafeModelId(trimmed)
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

async function readCodexConfigModel(): Promise<string | undefined> {
  const configPath = path.join(os.homedir(), '.codex', 'config.toml');
  const raw = await safeReadSmallTextFile(configPath);
  if (!raw) return undefined;

  const doubleQuoted = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
  const singleQuoted = doubleQuoted ? null : raw.match(/^\s*model\s*=\s*'([^']+)'/m);
  const candidate = (doubleQuoted?.[1] ?? singleQuoted?.[1])?.trim();
  if (!candidate) return undefined;
  return isSafeModelId(candidate)
    ? candidate
    : undefined;
}

interface CliExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string;
  timedOut: boolean;
  errorMessage?: string;
}

function runCliModelsCommand(
  binary: string,
  args: string[],
  timeoutMs: number,
): Promise<CliExecResult> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        env: buildEnrichedEnv(),
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (err) {
          const errno = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          const code = typeof errno.code === 'string' ? errno.code : undefined;
          const timedOut = Boolean(errno.killed || errno.signal === 'SIGTERM');
          resolve({
            ok: false,
            stdout: outStr,
            stderr: errStr,
            errorCode: code,
            timedOut,
            errorMessage: err.message,
          });
          return;
        }
        resolve({
          ok: true,
          stdout: outStr,
          stderr: errStr,
          timedOut: false,
        });
      },
    );
  });
}

function describeCliFallbackError(
  binaryLabel: string,
  res: CliExecResult,
  timeoutMs: number,
): string {
  if (res.errorCode === 'ENOENT') {
    return `${binaryLabel} CLI not found on PATH; showing curated catalog.`;
  }
  if (res.timedOut) {
    return `${binaryLabel} models timed out after ${timeoutMs}ms; showing curated catalog.`;
  }
  const firstStderrLine = stripAnsi(res.stderr)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .find(Boolean);
  const detail = sanitizeErrorMessage(firstStderrLine || res.errorMessage || 'command failed');
  return `${binaryLabel} models failed (${detail}); showing curated catalog.`;
}

async function discoverLiveCliModels(
  provider: 'opencode-cli' | 'agy-cli',
  binaryName: 'opencode' | 'agy',
  parser: (stdout: string) => ProviderModelOption[],
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs, DEFAULT_CLI_TIMEOUT_MS);
  const fallbackWithDefault = (error: string): ProviderModelsResult => {
    const curated = upsertTopModel(
      getCuratedProviderCatalog(provider),
      provider,
      'cli-catalog',
      options?.secretConfig?.defaultModel,
      'Configured default model',
    );
    return {
      provider,
      models: curated,
      source: 'cli-catalog',
      fetchedAt: Date.now(),
      error,
    };
  };

  const override = options?.binaryOverride?.trim();
  const binary = override || (await resolveBinaryPath(binaryName));
  if (!binary) {
    return fallbackWithDefault(`${binaryName} CLI not found on PATH; showing curated catalog.`);
  }

  const execRes = await runCliModelsCommand(binary, ['models'], timeoutMs);
  if (!execRes.ok) {
    return fallbackWithDefault(describeCliFallbackError(binaryName, execRes, timeoutMs));
  }

  const parsed = parser(execRes.stdout);
  if (parsed.length === 0) {
    return fallbackWithDefault(
      `${binaryName} models returned no recognized models; showing curated catalog.`,
    );
  }

  return {
    provider,
    models: parsed,
    source: 'cli-live',
    fetchedAt: Date.now(),
  };
}

async function readSafeHttpError(res: Response, secret?: string): Promise<string> {
  let detail = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  try {
    const raw = (await res.text()).slice(0, MAX_ERROR_BODY_CHARS).trim();
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          if (typeof parsed.error === 'string' && parsed.error.trim()) {
            detail = parsed.error.trim();
          } else if (isRecord(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
            detail = parsed.error.message.trim();
          } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
            detail = parsed.message.trim();
          }
        }
      } catch {
        detail = raw.slice(0, 200);
      }
    }
  } catch {
    // Keep HTTP status fallback
  }
  return sanitizeErrorMessage(detail, secret);
}

function rankOpenAiModelId(id: string): number {
  const lower = id.toLowerCase();
  if (lower.startsWith('gpt-5')) return 0;
  if (/^o[34](?:-|$)/.test(lower)) return 1;
  if (lower.startsWith('gpt-4.1') || lower.startsWith('gpt-4o')) return 2;
  if (/^o[12](?:-|$)/.test(lower)) return 3;
  if (lower.startsWith('gpt-4') || lower.startsWith('chatgpt-')) return 4;
  if (lower.startsWith('gpt-3.5')) return 5;
  return 6;
}

function sortOpenAiModels(
  provider: 'openai' | 'openai-compatible',
  models: ProviderModelOption[],
): ProviderModelOption[] {
  return [...models].sort((a, b) => {
    if (provider === 'openai') {
      const rankDiff = rankOpenAiModelId(a.id) - rankOpenAiModelId(b.id);
      if (rankDiff !== 0) return rankDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function rankGeminiModelId(id: string): number {
  const lower = id.toLowerCase();
  if (lower.startsWith('gemini-4')) return 0;
  if (lower.startsWith('gemini-3')) return 1;
  if (lower.startsWith('gemini-2.5')) return 2;
  if (lower.startsWith('gemini-2.0') || lower.startsWith('gemini-2')) return 3;
  if (lower.startsWith('gemini-1.5')) return 4;
  if (lower.startsWith('gemini-')) return 5;
  return 6;
}

async function discoverOpenAiLikeModels(
  provider: 'openai' | 'openai-compatible',
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  const secretConfig = options?.secretConfig;
  const apiKey = secretConfig?.apiKey?.trim() || undefined;
  const configuredBaseUrl = secretConfig?.baseUrl?.trim() || undefined;
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs, DEFAULT_API_TIMEOUT_MS);

  const fallback = (error?: string): ProviderModelsResult => {
    const models = upsertTopModel(
      getCuratedProviderCatalog(provider),
      provider,
      'api-catalog',
      secretConfig?.defaultModel,
      'Configured default model',
    );
    return {
      provider,
      models,
      source: 'api-catalog',
      fetchedAt: Date.now(),
      ...(error ? { error } : {}),
    };
  };

  const isConfigured =
    provider === 'openai-compatible'
      ? Boolean(apiKey || configuredBaseUrl)
      : Boolean(apiKey);
  if (!isConfigured) {
    return fallback();
  }

  if (configuredBaseUrl && !parseTrustedBaseUrlOrigin(configuredBaseUrl)) {
    return fallback('Invalid baseUrl: must be a valid http(s) URL without embedded credentials.');
  }

  const defaultBase =
    getDefaultProviderBaseUrl(provider) ||
    (provider === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434/v1');
  const normalizedBase = stripTrailingSlash(configuredBaseUrl || defaultBase).replace(
    /\/chat\/completions$/i,
    '',
  );
  const endpoint = normalizedBase.endsWith('/models')
    ? normalizedBase
    : `${normalizedBase}/models`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await readSafeHttpError(res, apiKey);
      return fallback(`${provider} models request failed (${res.status}): ${detail}`);
    }

    const body: unknown = await res.json();
    const rawList =
      isRecord(body) && Array.isArray(body.data)
        ? body.data
        : Array.isArray(body)
          ? body
          : [];

    const seen = new Set<string>();
    const parsed: ProviderModelOption[] = [];

    for (const item of rawList) {
      if (!isRecord(item) || typeof item.id !== 'string') continue;
      const id = item.id.trim();
      if (!id || !isSafeModelId(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);

      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
      const slashIdx = id.indexOf('/');
      const group =
        slashIdx > 0
          ? id.slice(0, slashIdx)
          : provider === 'openai'
            ? 'OpenAI'
            : 'Custom Endpoint';

      parsed.push({
        id,
        label: name,
        provider,
        group,
        source: 'api-live',
      });
    }

    if (parsed.length === 0) {
      return fallback(`${provider} endpoint returned no models; showing curated catalog.`);
    }

    return {
      provider,
      models: sortOpenAiModels(provider, parsed),
      source: 'api-live',
      fetchedAt: Date.now(),
    };
  } catch (err) {
    return fallback(
      `Failed to fetch ${provider} models: ${sanitizeErrorMessage(extractErrorText(err), apiKey)}`,
    );
  }
}

async function discoverAnthropicModels(
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  const secretConfig = options?.secretConfig;
  const apiKey = secretConfig?.apiKey?.trim() || undefined;
  const configuredBaseUrl = secretConfig?.baseUrl?.trim() || undefined;
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs, DEFAULT_API_TIMEOUT_MS);

  const fallback = (error?: string): ProviderModelsResult => {
    const models = upsertTopModel(
      getCuratedProviderCatalog('anthropic'),
      'anthropic',
      'api-catalog',
      secretConfig?.defaultModel,
      'Configured default model',
    );
    return {
      provider: 'anthropic',
      models,
      source: 'api-catalog',
      fetchedAt: Date.now(),
      ...(error ? { error } : {}),
    };
  };

  if (!apiKey) {
    return fallback();
  }

  if (configuredBaseUrl && !parseTrustedBaseUrlOrigin(configuredBaseUrl)) {
    return fallback('Invalid baseUrl: must be a valid http(s) URL without embedded credentials.');
  }

  const rawBase = stripTrailingSlash(
    configuredBaseUrl || getDefaultProviderBaseUrl('anthropic') || 'https://api.anthropic.com',
  ).replace(/\/messages$/i, '');
  const endpoint = rawBase.endsWith('/v1/models')
    ? rawBase
    : rawBase.endsWith('/v1')
      ? `${rawBase}/models`
      : `${rawBase}/v1/models`;

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await readSafeHttpError(res, apiKey);
      return fallback(`Anthropic models request failed (${res.status}): ${detail}`);
    }

    const body: unknown = await res.json();
    const rawList = isRecord(body) && Array.isArray(body.data) ? body.data : [];
    const seen = new Set<string>();
    const parsed: ProviderModelOption[] = [];

    for (const item of rawList) {
      if (!isRecord(item) || typeof item.id !== 'string') continue;
      const id = item.id.trim();
      if (!id || !isSafeModelId(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);

      const displayName =
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name.trim()
          : id;

      parsed.push({
        id,
        label: displayName,
        provider: 'anthropic',
        group: 'Anthropic',
        source: 'api-live',
      });
    }

    if (parsed.length === 0) {
      return fallback('Anthropic returned no models; showing curated catalog.');
    }

    return {
      provider: 'anthropic',
      models: parsed,
      source: 'api-live',
      fetchedAt: Date.now(),
    };
  } catch (err) {
    return fallback(
      `Failed to fetch Anthropic models: ${sanitizeErrorMessage(extractErrorText(err), apiKey)}`,
    );
  }
}

async function discoverGeminiModels(
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  const secretConfig = options?.secretConfig;
  const apiKey = secretConfig?.apiKey?.trim() || undefined;
  const configuredBaseUrl = secretConfig?.baseUrl?.trim() || undefined;
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs, DEFAULT_API_TIMEOUT_MS);

  const fallback = (error?: string): ProviderModelsResult => {
    const models = upsertTopModel(
      getCuratedProviderCatalog('gemini'),
      'gemini',
      'api-catalog',
      secretConfig?.defaultModel,
      'Configured default model',
    );
    return {
      provider: 'gemini',
      models,
      source: 'api-catalog',
      fetchedAt: Date.now(),
      ...(error ? { error } : {}),
    };
  };

  if (!apiKey) {
    return fallback();
  }

  if (configuredBaseUrl && !parseTrustedBaseUrlOrigin(configuredBaseUrl)) {
    return fallback('Invalid baseUrl: must be a valid http(s) URL without embedded credentials.');
  }

  const rawBase = stripTrailingSlash(
    configuredBaseUrl ||
      getDefaultProviderBaseUrl('gemini') ||
      'https://generativelanguage.googleapis.com',
  );
  const modelsPath = rawBase.endsWith('/v1beta') ? `${rawBase}/models` : `${rawBase}/v1beta/models`;
  const endpoint = `${modelsPath}?key=${encodeURIComponent(apiKey)}`;

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await readSafeHttpError(res, apiKey);
      return fallback(`Gemini models request failed (${res.status}): ${detail}`);
    }

    const body: unknown = await res.json();
    const rawList = isRecord(body) && Array.isArray(body.models) ? body.models : [];
    const seen = new Set<string>();
    const parsed: ProviderModelOption[] = [];

    for (const item of rawList) {
      if (!isRecord(item) || typeof item.name !== 'string') continue;

      const methods = Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods
        : [];
      if (!methods.includes('generateContent')) continue;

      const id = item.name.replace(/^models\//, '').trim();
      if (!id || !isSafeModelId(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);

      const label =
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : id;
      const description =
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim().slice(0, 160)
          : undefined;

      parsed.push({
        id,
        label,
        provider: 'gemini',
        group: 'Gemini',
        source: 'api-live',
        ...(description ? { description } : {}),
      });
    }

    if (parsed.length === 0) {
      return fallback('Gemini returned no generateContent models; showing curated catalog.');
    }

    parsed.sort((a, b) => {
      const rankDiff = rankGeminiModelId(a.id) - rankGeminiModelId(b.id);
      if (rankDiff !== 0) return rankDiff;
      return a.id.localeCompare(b.id);
    });

    return {
      provider: 'gemini',
      models: parsed,
      source: 'api-live',
      fetchedAt: Date.now(),
    };
  } catch (err) {
    return fallback(
      `Failed to fetch Gemini models: ${sanitizeErrorMessage(extractErrorText(err), apiKey)}`,
    );
  }
}

async function resolveProviderModelsUncached(
  provider: ProviderKind,
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  switch (provider) {
    case 'opencode-cli':
      return discoverLiveCliModels('opencode-cli', 'opencode', parseOpenCodeModelsOutput, options);

    case 'agy-cli':
      return discoverLiveCliModels('agy-cli', 'agy', parseAgyModelsOutput, options);

    case 'claude-cli': {
      let models = getCuratedProviderCatalog('claude-cli');
      const localModel = await readClaudeSettingsModel();
      if (localModel) {
        models = upsertTopModel(
          models,
          'claude-cli',
          'cli-catalog',
          localModel,
          'Configured in ~/.claude/settings.json',
          { promoteExisting: true },
        );
      }
      models = upsertTopModel(
        models,
        'claude-cli',
        'cli-catalog',
        options?.secretConfig?.defaultModel,
        'Configured default model',
      );
      return {
        provider: 'claude-cli',
        models,
        source: 'cli-catalog',
        fetchedAt: Date.now(),
      };
    }

    case 'codex-cli': {
      let models = getCuratedProviderCatalog('codex-cli');
      const localModel = await readCodexConfigModel();
      if (localModel) {
        models = upsertTopModel(
          models,
          'codex-cli',
          'cli-catalog',
          localModel,
          'Configured in ~/.codex/config.toml',
          { promoteExisting: true },
        );
      }
      models = upsertTopModel(
        models,
        'codex-cli',
        'cli-catalog',
        options?.secretConfig?.defaultModel,
        'Configured default model',
      );
      return {
        provider: 'codex-cli',
        models,
        source: 'cli-catalog',
        fetchedAt: Date.now(),
      };
    }

    case 'openai':
    case 'openai-compatible':
      return discoverOpenAiLikeModels(provider, options);

    case 'anthropic':
      return discoverAnthropicModels(options);

    case 'gemini':
      return discoverGeminiModels(options);
  }
}

/**
 * Discovers available models for the given provider using live CLI or API endpoints
 * where available, falling back to curated catalogs. Uses a 60-second TTL cache and
 * in-flight promise deduplication for normal requests.
 */
export async function listProviderModels(
  provider: ProviderKind,
  options?: ListProviderModelsOptions,
): Promise<ProviderModelsResult> {
  if (!isValidProviderKind(provider)) {
    return {
      provider: (typeof provider === 'string' ? provider : 'unknown') as ProviderKind,
      models: [],
      source: 'api-catalog',
      fetchedAt: Date.now(),
      error: 'Unsupported provider',
    };
  }

  const hasBinaryOverride = Boolean(options?.binaryOverride?.trim());
  const bypassCache = Boolean(options?.refresh) || hasBinaryOverride;

  if (hasBinaryOverride) {
    return resolveProviderModelsUncached(provider, options);
  }

  const cacheKey = buildCacheKey(provider, options?.secretConfig);
  const now = Date.now();

  if (!bypassCache) {
    const cached = catalogCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cloneResult(cached.result);
    }

    const pending = inFlightRequests.get(cacheKey);
    if (pending) {
      return pending.then((res) => cloneResult(res));
    }
  }

  const epochAtStart = cacheEpoch;
  const seq = ++requestSeq;
  const fetchPromise = resolveProviderModelsUncached(provider, options).then((result) => {
    if (cacheEpoch === epochAtStart) {
      const existing = catalogCache.get(cacheKey);
      if (!existing || existing.seq < seq) {
        setCacheEntry(cacheKey, seq, result);
      }
    }
    return result;
  });

  if (!bypassCache) {
    inFlightRequests.set(cacheKey, fetchPromise);
    void fetchPromise.finally(() => {
      if (inFlightRequests.get(cacheKey) === fetchPromise) {
        inFlightRequests.delete(cacheKey);
      }
    });
  }

  const result = await fetchPromise;
  return cloneResult(result);
}
