import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PREFERENCES,
  type AppPreferences,
  type ProviderKind,
} from '../shared/contracts';
import type { ProviderSecretMeta } from '../shared/ipc';
import {
  getBoundProviderOrigin,
  isCliProvider,
  isSafeCliOptionValue,
  parseTrustedBaseUrlOrigin,
} from '../host/providers';

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredSecretRecord {
  provider: ProviderKind;
  encryptedKeyBase64?: string;
  plainKeyFallback?: string;
  hint?: string;
  baseUrl?: string;
  defaultModel?: string;
  updatedAt: number;
}

interface SecretsFilePayload {
  version: 1;
  records: Partial<Record<ProviderKind, StoredSecretRecord>>;
}

const ALL_PROVIDERS: ProviderKind[] = [
  'anthropic',
  'openai',
  'gemini',
  'openai-compatible',
  'codex-cli',
  'agy-cli',
  'claude-cli',
  'opencode-cli',
];

const MAX_KEYS = 40;

function isValidProvider(provider: unknown): provider is ProviderKind {
  return typeof provider === 'string' && ALL_PROVIDERS.includes(provider as ProviderKind);
}

function getOwnRecord(
  records: Partial<Record<ProviderKind, StoredSecretRecord>>,
  provider: ProviderKind,
): StoredSecretRecord | undefined {
  return Object.prototype.hasOwnProperty.call(records, provider)
    ? records[provider]
    : undefined;
}

function makeKeyHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 4) {
    return `••••${trimmed.slice(-2)}`;
  }
  return '••••';
}

function atomicWriteFileSync(targetPath: string, content: string, mode: number): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.crew-secret-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`,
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
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export class SecretStore {
  private readonly secretsPath: string;
  private readonly prefsPath: string;

  constructor(
    private readonly dataDir: string,
    private readonly safeStorage?: SafeStorageAdapter,
  ) {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.secretsPath = path.join(this.dataDir, 'secrets.json');
    this.prefsPath = path.join(this.dataDir, 'preferences.json');
  }

  private canEncrypt(): boolean {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  private readSecretsPayload(): SecretsFilePayload {
    try {
      const raw = fs.readFileSync(this.secretsPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SecretsFilePayload>;
      if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
        const cleanRecords: Partial<Record<ProviderKind, StoredSecretRecord>> = {};
        for (const provider of ALL_PROVIDERS) {
          if (Object.prototype.hasOwnProperty.call(parsed.records, provider)) {
            const rec = parsed.records[provider];
            if (rec && typeof rec === 'object') {
              cleanRecords[provider] = rec;
            }
          }
        }
        return { version: 1, records: cleanRecords };
      }
    } catch {
      // Missing or invalid file -> start clean
    }
    return { version: 1, records: {} };
  }

  private writeSecretsPayload(payload: SecretsFilePayload): void {
    atomicWriteFileSync(this.secretsPath, JSON.stringify(payload, null, 2), 0o600);
  }

  private toMeta(provider: ProviderKind, record?: StoredSecretRecord): ProviderSecretMeta {
    if (isCliProvider(provider)) {
      return {
        provider,
        configured: Boolean(record?.defaultModel),
        hint: undefined,
        baseUrl: undefined,
        defaultModel: record?.defaultModel,
        updatedAt: record?.updatedAt,
      };
    }

    const hasKey = Boolean(record?.encryptedKeyBase64 || record?.plainKeyFallback);
    const configured =
      provider === 'openai-compatible'
        ? hasKey || Boolean(record?.baseUrl)
        : hasKey;

    return {
      provider,
      configured,
      hint: record?.hint,
      baseUrl: record?.baseUrl,
      defaultModel: record?.defaultModel,
      updatedAt: record?.updatedAt,
    };
  }

  listMeta(): ProviderSecretMeta[] {
    const payload = this.readSecretsPayload();
    return ALL_PROVIDERS.map((provider) =>
      this.toMeta(provider, getOwnRecord(payload.records, provider)),
    );
  }

  saveKey(input: {
    provider: ProviderKind;
    apiKey?: string;
    baseUrl?: string;
    defaultModel?: string;
  }): ProviderSecretMeta {
    if (!isValidProvider(input?.provider)) {
      throw new Error(`Invalid provider: ${String(input?.provider ?? '')}`);
    }

    const payload = this.readSecretsPayload();
    const existingKeysCount = Object.keys(payload.records).length;
    const existing = getOwnRecord(payload.records, input.provider);

    if (!existing && existingKeysCount >= MAX_KEYS) {
      throw new Error(`Maximum provider key limit (${MAX_KEYS}) reached`);
    }

    // CLI providers authenticate via their own local CLI binary and only store defaultModel.
    if (isCliProvider(input.provider)) {
      let nextDefaultModel = existing?.defaultModel;
      if (input.defaultModel !== undefined) {
        const trimmedModel = input.defaultModel.trim();
        if (trimmedModel && !isSafeCliOptionValue(trimmedModel)) {
          throw new Error(
            'Invalid CLI default model: must not start with "-" or contain whitespace or control characters.',
          );
        }
        nextDefaultModel = trimmedModel || undefined;
      }

      const next: StoredSecretRecord = {
        provider: input.provider,
        defaultModel: nextDefaultModel,
        updatedAt: Date.now(),
      };
      payload.records[input.provider] = next;
      this.writeSecretsPayload(payload);
      return this.toMeta(input.provider, next);
    }

    const hasExistingKey = Boolean(existing?.encryptedKeyBase64 || existing?.plainKeyFallback);
    const hasNewKey = Boolean(input.apiKey !== undefined && input.apiKey.trim().length > 0);
    const nextBaseUrl =
      input.baseUrl !== undefined ? input.baseUrl.trim() || undefined : existing?.baseUrl;

    if (nextBaseUrl && !parseTrustedBaseUrlOrigin(nextBaseUrl)) {
      throw new Error('Invalid baseUrl: must be a valid http(s) URL without embedded credentials.');
    }

    if (input.baseUrl !== undefined && hasExistingKey && !hasNewKey) {
      const prevOrigin = getBoundProviderOrigin(input.provider, existing?.baseUrl);
      const nextOrigin = getBoundProviderOrigin(input.provider, nextBaseUrl);
      const unchangedEmpty = !existing?.baseUrl && !nextBaseUrl;
      if (!unchangedEmpty && (!nextOrigin || prevOrigin !== nextOrigin)) {
        throw new Error(
          'Cannot change baseUrl to a different origin without providing a new API key (or deleting the stored key first).',
        );
      }
    }

    const next: StoredSecretRecord = {
      provider: input.provider,
      encryptedKeyBase64: existing?.encryptedKeyBase64,
      plainKeyFallback: existing?.plainKeyFallback,
      hint: existing?.hint,
      baseUrl: existing?.baseUrl,
      defaultModel: existing?.defaultModel,
      updatedAt: Date.now(),
    };

    if (hasNewKey) {
      const trimmedKey = input.apiKey!.trim();
      if (this.canEncrypt()) {
        const encrypted = this.safeStorage!.encryptString(trimmedKey);
        next.encryptedKeyBase64 = encrypted.toString('base64');
        delete next.plainKeyFallback;
      } else {
        next.plainKeyFallback = trimmedKey;
        delete next.encryptedKeyBase64;
      }
      next.hint = makeKeyHint(trimmedKey);
    }

    if (input.baseUrl !== undefined) {
      next.baseUrl = nextBaseUrl;
    }

    if (input.defaultModel !== undefined) {
      const trimmedModel = input.defaultModel.trim();
      next.defaultModel = trimmedModel || undefined;
    }

    payload.records[input.provider] = next;
    this.writeSecretsPayload(payload);
    return this.toMeta(input.provider, next);
  }

  deleteKey(provider: ProviderKind): { ok: boolean } {
    if (!isValidProvider(provider)) {
      throw new Error(`Invalid provider: ${String(provider ?? '')}`);
    }
    const payload = this.readSecretsPayload();
    if (getOwnRecord(payload.records, provider)) {
      delete payload.records[provider];
      this.writeSecretsPayload(payload);
    }
    return { ok: true };
  }

  // Main/host internal ONLY — never expose raw secrets over IPC
  getSecretKey(provider: ProviderKind): string | undefined {
    if (!isValidProvider(provider)) return undefined;
    if (isCliProvider(provider)) return undefined;
    const payload = this.readSecretsPayload();
    const record = getOwnRecord(payload.records, provider);
    if (!record) return undefined;

    if (record.encryptedKeyBase64) {
      if (!this.canEncrypt()) return undefined;
      try {
        return this.safeStorage!.decryptString(Buffer.from(record.encryptedKeyBase64, 'base64'));
      } catch {
        return undefined;
      }
    }

    return record.plainKeyFallback;
  }

  getProviderConfig(provider: ProviderKind): {
    apiKey?: string;
    baseUrl?: string;
    defaultModel?: string;
  } {
    if (!isValidProvider(provider)) return {};
    const payload = this.readSecretsPayload();
    const record = getOwnRecord(payload.records, provider);
    if (isCliProvider(provider)) {
      return {
        apiKey: undefined,
        baseUrl: undefined,
        defaultModel: record?.defaultModel,
      };
    }
    return {
      apiKey: this.getSecretKey(provider),
      baseUrl: record?.baseUrl,
      defaultModel: record?.defaultModel,
    };
  }

  loadPrefs(): AppPreferences {
    try {
      const raw = fs.readFileSync(this.prefsPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppPreferences>;
      return this.sanitizePrefs({ ...DEFAULT_PREFERENCES, ...parsed });
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  }

  savePrefs(patch: Partial<AppPreferences>): AppPreferences {
    const current = this.loadPrefs();
    const merged = this.sanitizePrefs({ ...current, ...patch });
    atomicWriteFileSync(this.prefsPath, JSON.stringify(merged, null, 2), 0o600);
    return merged;
  }

  private sanitizePrefs(prefs: AppPreferences): AppPreferences {
    const clamp = (val: unknown, fallback: number, min: number, max: number) => {
      const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
      return Math.min(max, Math.max(min, n));
    };

    return {
      theme: prefs.theme === 'light' ? 'light' : 'dark',
      zoom: clamp(prefs.zoom, DEFAULT_PREFERENCES.zoom, 0.7, 1.5),
      editorFontSize: clamp(prefs.editorFontSize, DEFAULT_PREFERENCES.editorFontSize, 10, 26),
      terminalFontSize: clamp(prefs.terminalFontSize, DEFAULT_PREFERENCES.terminalFontSize, 10, 24),
      wordWrap: Boolean(prefs.wordWrap),
      reducedMotion: Boolean(prefs.reducedMotion),
      sendOnEnter: typeof prefs.sendOnEnter === 'boolean' ? prefs.sendOnEnter : DEFAULT_PREFERENCES.sendOnEnter,
      confirmTerminalClose:
        typeof prefs.confirmTerminalClose === 'boolean'
          ? prefs.confirmTerminalClose
          : DEFAULT_PREFERENCES.confirmTerminalClose,
      sidebarWidth: clamp(prefs.sidebarWidth, DEFAULT_PREFERENCES.sidebarWidth, 180, 480),
      dockWidth: clamp(prefs.dockWidth, DEFAULT_PREFERENCES.dockWidth, 260, 640),
      terminalHeight: clamp(prefs.terminalHeight, DEFAULT_PREFERENCES.terminalHeight, 120, 520),
      defaultProvider: ALL_PROVIDERS.includes(prefs.defaultProvider)
        ? prefs.defaultProvider
        : DEFAULT_PREFERENCES.defaultProvider,
      defaultModel: typeof prefs.defaultModel === 'string' ? prefs.defaultModel : DEFAULT_PREFERENCES.defaultModel,
      defaultEffort: ['low', 'medium', 'high', 'xhigh'].includes(prefs.defaultEffort)
        ? prefs.defaultEffort
        : DEFAULT_PREFERENCES.defaultEffort,
    };
  }
}
