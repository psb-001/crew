import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ServerConnectionConfig {
  mode: 'embedded' | 'remote';
  remoteUrl?: string;
  updatedAt?: number;
}

export interface ResolvedServerTarget {
  mode: 'embedded' | 'remote';
  serviceUrl: string;
  wsUrl: string;
  origin: string;
  wsOrigin: string;
}

export type NormalizedRemoteServerUrlResult =
  | {
      ok: true;
      serviceUrl: string;
      wsUrl: string;
      origin: string;
      wsOrigin: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface RemoteServerProbeResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  mode?: string;
  serviceUrl?: string;
  wsUrl?: string;
}

const MAX_URL_LENGTH = 2048;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_TIMEOUT_MS = 60_000;
const UNSAFE_URL_CHAR_RE = /[\u0000-\u001F\u007F\s]/;
const CSP_UNSAFE_ORIGIN_RE = /[\s;'"`<>]/;

/**
 * Strictly validates and normalizes a remote Crew server URL.
 * Accepts ONLY http:// or https:// URLs without embedded credentials,
 * strips trailing slashes and query/hash fragments, and derives safe
 * HTTP/WebSocket origins for Electron CSP allowlisting.
 */
export function normalizeRemoteServerUrl(raw: string): NormalizedRemoteServerUrlResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'Server URL is required.' };
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, error: 'Server URL is too long.' };
  }
  if (UNSAFE_URL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'Server URL must not contain whitespace or control characters.' };
  }
  if (trimmed.includes('\\')) {
    return { ok: false, error: 'Server URL must use forward slashes (/).' };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: 'Server URL must start with http:// or https://.' };
  }

  // Reject any userinfo/@ authority syntax (including empty userinfo like http://@host)
  const afterScheme = trimmed.slice(trimmed.indexOf('://') + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  if (!authority) {
    return { ok: false, error: 'Server URL must include a valid host.' };
  }
  if (authority.includes('@')) {
    return { ok: false, error: 'Server URL must not include embedded credentials (username or password).' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid http:// or https:// server URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Server URL must use http:// or https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Server URL must not include embedded credentials (username or password).' };
  }

  const hostname = parsed.hostname;
  if (
    !hostname ||
    parsed.origin === 'null' ||
    hostname === '.' ||
    hostname === '..' ||
    hostname.startsWith('.') ||
    hostname.endsWith('.') ||
    hostname.includes('..')
  ) {
    return { ok: false, error: 'Server URL must include a valid host.' };
  }
  if (hostname === '0.0.0.0' || hostname === '[::]') {
    return {
      ok: false,
      error: 'Use a reachable hostname, LAN IP, or 127.0.0.1 instead of a wildcard bind address.',
    };
  }
  if (parsed.port === '0') {
    return { ok: false, error: 'Server URL port must be between 1 and 65535.' };
  }

  const origin = parsed.origin;
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsOrigin = `${wsProtocol}//${parsed.host}`;

  if (CSP_UNSAFE_ORIGIN_RE.test(origin) || CSP_UNSAFE_ORIGIN_RE.test(wsOrigin)) {
    return { ok: false, error: 'Server URL origin contains invalid characters.' };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const serviceUrl = `${origin}${cleanPath}`;
  const wsUrl = `${wsOrigin}${cleanPath}/ws`;

  return {
    ok: true,
    serviceUrl,
    wsUrl,
    origin,
    wsOrigin,
  };
}

function formatProbeNetworkError(err: unknown, origin: string, timeoutMs: number): string {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return `Connection timed out after ${timeoutMs}ms reaching ${origin}.`;
  }

  const errObj = err instanceof Error ? err : null;
  const cause =
    errObj && 'cause' in errObj
      ? (errObj as Error & { cause?: unknown }).cause
      : undefined;
  const causeCode =
    cause &&
    typeof cause === 'object' &&
    'code' in cause &&
    typeof (cause as { code?: unknown }).code === 'string'
      ? (cause as { code: string }).code
      : undefined;

  if (causeCode === 'ECONNREFUSED') {
    return `Connection refused by ${origin}. Make sure the Crew server is running and listening on that port.`;
  }
  if (causeCode === 'ENOTFOUND') {
    return `Could not resolve host for ${origin}. Check the hostname and network connection.`;
  }
  if (causeCode === 'EHOSTUNREACH' || causeCode === 'ENETUNREACH') {
    return `Host unreachable at ${origin}. Check LAN or VPN connectivity.`;
  }
  if (causeCode === 'ECONNRESET') {
    return `Connection reset by ${origin}. Check TLS/protocol settings (http:// vs https://).`;
  }

  const causeMessage = cause instanceof Error ? cause.message : undefined;
  return causeMessage || errObj?.message || `Unable to reach Crew server at ${origin}.`;
}

/**
 * Probes a remote Crew server's `GET /api/health` endpoint with a strict timeout,
 * verifying HTTP 200 and JSON `{ ok: true, service: 'crew' }`.
 */
export async function probeRemoteCrewServer(
  rawUrl: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<RemoteServerProbeResult> {
  const normalized = normalizeRemoteServerUrl(rawUrl);
  if (!normalized.ok) {
    return {
      ok: false,
      latencyMs: 0,
      message: normalized.error,
    };
  }

  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.round(timeoutMs), MAX_PROBE_TIMEOUT_MS)
      : DEFAULT_PROBE_TIMEOUT_MS;

  const healthUrl = `${normalized.serviceUrl}/api/health`;
  const startedAt = performance.now();

  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(effectiveTimeout),
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

    if (res.status !== 200) {
      return {
        ok: false,
        latencyMs,
        message: `Server returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''} from /api/health.`,
        serviceUrl: normalized.serviceUrl,
        wsUrl: normalized.wsUrl,
      };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return {
        ok: false,
        latencyMs,
        message: 'Endpoint responded with HTTP 200, but /api/health did not return valid JSON.',
        serviceUrl: normalized.serviceUrl,
        wsUrl: normalized.wsUrl,
      };
    }

    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;

    if (!record || record.ok !== true || record.service !== 'crew') {
      return {
        ok: false,
        latencyMs,
        message: 'Endpoint responded with HTTP 200, but is not a Crew server (expected { ok: true, service: "crew" }).',
        serviceUrl: normalized.serviceUrl,
        wsUrl: normalized.wsUrl,
      };
    }

    const mode =
      typeof record.mode === 'string' && record.mode.trim().length > 0
        ? record.mode.trim()
        : undefined;
    const serverLabel = mode ? `Crew ${mode} server` : 'Crew server';

    return {
      ok: true,
      latencyMs,
      message: `Connected · ${latencyMs}ms · ${serverLabel}`,
      mode,
      serviceUrl: normalized.serviceUrl,
      wsUrl: normalized.wsUrl,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    return {
      ok: false,
      latencyMs,
      message: formatProbeNetworkError(err, normalized.origin, effectiveTimeout),
      serviceUrl: normalized.serviceUrl,
      wsUrl: normalized.wsUrl,
    };
  }
}

/**
 * Resolves the active server target from persisted config plus an embedded fallback.
 */
export function resolveServerTarget(
  config: ServerConnectionConfig,
  embedded: { serviceUrl: string; wsUrl: string },
): ResolvedServerTarget {
  if (config.mode === 'remote' && config.remoteUrl) {
    const normalized = normalizeRemoteServerUrl(config.remoteUrl);
    if (normalized.ok) {
      return {
        mode: 'remote',
        serviceUrl: normalized.serviceUrl,
        wsUrl: normalized.wsUrl,
        origin: normalized.origin,
        wsOrigin: normalized.wsOrigin,
      };
    }
  }

  const parsedHttp = new URL(embedded.serviceUrl);
  const parsedWs = new URL(embedded.wsUrl);

  return {
    mode: 'embedded',
    serviceUrl: embedded.serviceUrl,
    wsUrl: embedded.wsUrl,
    origin: parsedHttp.origin,
    wsOrigin: `${parsedWs.protocol}//${parsedWs.host}`,
  };
}

function atomicWriteFileSync(targetPath: string, content: string, mode: number): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.crew-server-config-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode);
    fs.writeFileSync(fd, content, { encoding: 'utf8' });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore unlink failure during cleanup
    }
    throw err;
  }
}

export class ServerConfigStore {
  private readonly configPath: string;

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.configPath = path.join(this.dataDir, 'server-config.json');
  }

  getConfigPath(): string {
    return this.configPath;
  }

  load(): ServerConnectionConfig {
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ServerConnectionConfig>;
      if (!parsed || typeof parsed !== 'object') {
        return { mode: 'embedded' };
      }

      const updatedAt =
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : undefined;

      if (parsed.mode === 'remote' && typeof parsed.remoteUrl === 'string') {
        const normalized = normalizeRemoteServerUrl(parsed.remoteUrl);
        if (normalized.ok) {
          return updatedAt !== undefined
            ? { mode: 'remote', remoteUrl: normalized.serviceUrl, updatedAt }
            : { mode: 'remote', remoteUrl: normalized.serviceUrl };
        }
        // Refuse corrupt or unsafe persisted remote URLs and fall back safely.
        return { mode: 'embedded' };
      }

      if (parsed.mode === 'embedded') {
        return updatedAt !== undefined ? { mode: 'embedded', updatedAt } : { mode: 'embedded' };
      }
    } catch {
      // Missing or invalid config file -> default to embedded local server
    }

    return { mode: 'embedded' };
  }

  save(input: { mode: 'embedded' | 'remote'; remoteUrl?: string }): ServerConnectionConfig {
    if (!input || (input.mode !== 'embedded' && input.mode !== 'remote')) {
      throw new Error('Invalid server mode: expected "embedded" or "remote".');
    }

    if (input.mode === 'embedded') {
      const next: ServerConnectionConfig = {
        mode: 'embedded',
        updatedAt: Date.now(),
      };
      atomicWriteFileSync(this.configPath, JSON.stringify(next, null, 2), 0o600);
      return next;
    }

    const normalized = normalizeRemoteServerUrl(input.remoteUrl ?? '');
    if (!normalized.ok) {
      throw new Error(normalized.error);
    }

    const next: ServerConnectionConfig = {
      mode: 'remote',
      remoteUrl: normalized.serviceUrl,
      updatedAt: Date.now(),
    };
    atomicWriteFileSync(this.configPath, JSON.stringify(next, null, 2), 0o600);
    return next;
  }
}
