#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCrewServer, type CrewServerHandle } from './server';

export interface StandaloneServerConfig {
  host: string;
  port: number;
  dataDir: string;
  publicUrl?: string;
  allowedOrigins: string[];
  serverToken?: string;
  help: boolean;
}

export interface LanAddress {
  name: string;
  address: string;
}

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 4789;

export function formatUsage(): string {
  return [
    'Crew Standalone Multi-User Backend Server',
    '',
    'Usage:',
    '  node dist/service/standalone.mjs [options]',
    '',
    'Options:',
    '  --host <addr>               Bind address (env: CREW_HOST, default: 0.0.0.0)',
    '  --port <0..65535>           Listen port (env: CREW_PORT, default: 4789)',
    '  --data-dir <path>           SQLite data directory (env: CREW_DATA_DIR, default: ~/.crew-server)',
    '  --public-url <url>          Public HTTPS/HTTP URL shown to teammates (env: CREW_PUBLIC_URL)',
    '  --allowed-origins <list>    Comma-separated extra CORS origins, or * (env: CREW_ALLOWED_ORIGINS)',
    '  --server-token <secret>     Optional join token required for new account signup (env: CREW_SERVER_TOKEN)',
    '  -h, --help                  Show this help message and exit',
    '',
    'Examples:',
    '  node dist/service/standalone.mjs --host 0.0.0.0 --port 4789',
    '  node dist/service/standalone.mjs --port 4789 --public-url https://crew.example.com',
    '  CREW_PORT=4789 CREW_DATA_DIR=/var/lib/crew CREW_SERVER_TOKEN=<secret> node dist/service/standalone.mjs',
  ].join('\n');
}

function expandHomeDir(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parsePort(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid port from ${source}: "${raw}". Expected an integer between 0 and 65535.`
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(
      `Invalid port from ${source}: "${raw}". Expected an integer between 0 and 65535.`
    );
  }
  return parsed;
}

function parsePublicUrl(raw: string, source: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid public URL from ${source}: value cannot be empty.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid public URL from ${source}: "${raw}". Expected a full http:// or https:// URL.`
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid public URL from ${source}: "${raw}". Protocol must be http:// or https://.`
    );
  }
  return trimmed.replace(/\/+$/, '');
}

function parseAllowedOrigins(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseStandaloneArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): StandaloneServerConfig {
  let host = env.CREW_HOST?.trim() || DEFAULT_HOST;
  let port =
    env.CREW_PORT !== undefined && env.CREW_PORT.trim() !== ''
      ? parsePort(env.CREW_PORT, 'CREW_PORT')
      : DEFAULT_PORT;
  let dataDir = env.CREW_DATA_DIR?.trim()
    ? path.resolve(expandHomeDir(env.CREW_DATA_DIR.trim()))
    : path.join(os.homedir(), '.crew-server');
  let publicUrl =
    env.CREW_PUBLIC_URL !== undefined && env.CREW_PUBLIC_URL.trim() !== ''
      ? parsePublicUrl(env.CREW_PUBLIC_URL, 'CREW_PUBLIC_URL')
      : undefined;
  let allowedOrigins = env.CREW_ALLOWED_ORIGINS
    ? parseAllowedOrigins(env.CREW_ALLOWED_ORIGINS)
    : [];
  let serverToken =
    env.CREW_SERVER_TOKEN !== undefined && env.CREW_SERVER_TOKEN.trim() !== ''
      ? env.CREW_SERVER_TOKEN.trim()
      : undefined;
  let cliAllowedOriginsSeen = false;
  let help = false;

  const readOptionValue = (
    flag: string,
    inlineValue: string | undefined,
    index: number
  ): { value: string; nextIndex: number } => {
    if (inlineValue !== undefined) {
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined) {
      throw new Error(`Missing value for ${flag}. Run with --help for usage.`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (flag === '--host') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!trimmed) {
        throw new Error('Invalid --host value: host cannot be empty.');
      }
      host = trimmed;
      continue;
    }

    if (flag === '--port') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      port = parsePort(value, '--port');
      continue;
    }

    if (flag === '--data-dir') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!trimmed) {
        throw new Error('Invalid --data-dir value: path cannot be empty.');
      }
      dataDir = path.resolve(expandHomeDir(trimmed));
      continue;
    }

    if (flag === '--public-url') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      publicUrl = parsePublicUrl(value, '--public-url');
      continue;
    }

    if (flag === '--allowed-origins') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      const parsed = parseAllowedOrigins(value);
      if (!cliAllowedOriginsSeen) {
        allowedOrigins = parsed;
        cliAllowedOriginsSeen = true;
      } else {
        allowedOrigins = [...allowedOrigins, ...parsed];
      }
      continue;
    }

    if (flag === '--server-token') {
      const { value, nextIndex } = readOptionValue(flag, inlineValue, i);
      i = nextIndex;
      const trimmed = value.trim();
      if (!trimmed) {
        throw new Error(
          'Invalid --server-token value: server token cannot be empty.'
        );
      }
      serverToken = trimmed;
      continue;
    }

    throw new Error(`Unknown option: ${token}. Run with --help for usage.`);
  }

  return {
    host,
    port,
    dataDir,
    publicUrl,
    allowedOrigins,
    serverToken,
    help,
  };
}

function isPrivateLanIpv4(address: string): number {
  const parts = address.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    return 3;
  }
  const [a, b] = parts;
  // Standard RFC1918 private LAN ranges first
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 0;
  if (a === 172 && b >= 16 && b <= 31) return 0;
  // Tailscale / CGNAT range (100.64.0.0/10) next
  if (a === 100 && b >= 64 && b <= 127) return 1;
  return 2;
}

export function discoverLanAddresses(): LanAddress[] {
  const interfaces = os.networkInterfaces();
  const seen = new Set<string>();
  const results: LanAddress[] = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== 'IPv4') continue;
      if (entry.address.startsWith('169.254.')) continue;
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);
      results.push({ name, address: entry.address });
    }
  }

  results.sort(
    (a, b) => isPrivateLanIpv4(a.address) - isPrivateLanIpv4(b.address)
  );
  return results;
}

function deriveWsUrl(httpUrl: string): string {
  const clean = httpUrl.replace(/\/+$/, '');
  if (clean.startsWith('https://')) {
    return `wss://${clean.slice('https://'.length)}/ws`;
  }
  if (clean.startsWith('http://')) {
    return `ws://${clean.slice('http://'.length)}/ws`;
  }
  return `${clean}/ws`;
}

function isWildcardHost(host: string): boolean {
  const trimmed = host.trim();
  return trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '[::]';
}

function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  return (
    trimmed === '127.0.0.1' ||
    trimmed === 'localhost' ||
    trimmed === '::1' ||
    trimmed === '[::1]'
  );
}

function printStartupBanner(
  config: StandaloneServerConfig,
  handle: CrewServerHandle,
  dbPath: string
): void {
  const wildcard = isWildcardHost(config.host);
  const lanAddresses = wildcard ? discoverLanAddresses() : [];
  const localUrl = `http://127.0.0.1:${handle.port}`;
  const firstLanUrl =
    lanAddresses.length > 0
      ? `http://${lanAddresses[0].address}:${handle.port}`
      : undefined;
  const recommendedTeamUrl =
    config.publicUrl ?? firstLanUrl ?? handle.url;

  const lines: string[] = [
    '',
    '============================================================',
    '  Crew Standalone Multi-User Backend Server',
    '============================================================',
    `  Mode:          standalone`,
    `  Auth:          Per-account scrypt password${
      config.serverToken ? ' + server join token required for signup' : ''
    }`,
    `  Bind:          ${config.host}:${handle.port}`,
    `  Database:      ${dbPath}`,
    `  CORS:          localhost + Electron file://${
      config.allowedOrigins.length > 0
        ? ` + ${config.allowedOrigins.join(', ')}`
        : ''
    }`,
    '',
    '  Reachable URLs:',
  ];

  if (wildcard) {
    lines.push(`    Local:       ${localUrl}`);
    if (lanAddresses.length > 0) {
      for (const lan of lanAddresses) {
        lines.push(`    LAN:         http://${lan.address}:${handle.port}  (${lan.name})`);
      }
    } else {
      lines.push('    LAN:         (no non-loopback IPv4 interface detected)');
    }
  } else {
    lines.push(`    Bound:       ${handle.url}`);
    if (isLoopbackHost(config.host)) {
      lines.push(
        '    Note:        Loopback only — pass --host 0.0.0.0 to accept LAN connections.'
      );
    }
  }

  if (config.publicUrl) {
    lines.push(`    Public:      ${config.publicUrl}`);
    lines.push(`    Public WS:   ${deriveWsUrl(config.publicUrl)}`);
  }

  lines.push(`    Health:      ${handle.url}/api/health`);
  lines.push('');
  lines.push('  How teammates connect:');
  lines.push(
    `    1. Open Crew -> Settings -> Team Server and paste: ${recommendedTeamUrl}`
  );
  lines.push(
    `    2. Or launch Crew desktop with: CREW_SERVICE_URL=${recommendedTeamUrl}`
  );
  lines.push('');
  lines.push('  Press Ctrl+C to shut down cleanly.');
  lines.push('============================================================');
  lines.push('');

  console.log(lines.join('\n'));
}

export async function runStandaloneServer(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<CrewServerHandle | null> {
  const config = parseStandaloneArgs(argv, env);
  if (config.help) {
    console.log(formatUsage());
    return null;
  }

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(config.dataDir, 'crew.sqlite');

  const handle = await startCrewServer({
    dbPath,
    host: config.host,
    port: config.port,
    allowedOrigins:
      config.allowedOrigins.length > 0 ? config.allowedOrigins : undefined,
    mode: 'standalone',
    serverToken: config.serverToken,
  });

  printStartupBanner(config, handle, dbPath);

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[crew-server] Received ${signal}, shutting down cleanly...`);
    try {
      await handle.close();
      console.log('[crew-server] Shutdown complete.');
      process.exit(0);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[crew-server] Error during shutdown: ${message}`);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  return handle;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      fs.realpathSync(entry) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  void runStandaloneServer()
    .then((handle) => {
      if (handle === null) {
        process.exit(0);
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[crew-server] Startup failed: ${message}`);
      process.exit(1);
    });
}
