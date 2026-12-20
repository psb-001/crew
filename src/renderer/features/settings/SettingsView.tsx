import { Fragment, useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Globe,
  Info,
  KeyRound,
  Keyboard,
  LogOut,
  Moon,
  Palette as PaletteIcon,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sliders,
  Sun,
  Terminal,
  Trash2,
  User,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type { EffortLevel, ProviderKind } from '../../../shared/contracts';
import type {
  CliBinaryProbe,
  CliToolProbe,
  ProviderModelOption,
  ProviderModelsResult,
  ProviderSecretMeta,
} from '../../../shared/ipc';
import { CrewLogo } from '../../components/CrewLogo';
import { ServerConnectPanel } from '../../components/ServerConnectPanel';
import { useCrewStore } from '../../lib/store';

type SettingsSectionId =
  | 'account'
  | 'providers'
  | 'server'
  | 'appearance'
  | 'defaults'
  | 'shortcuts'
  | 'about';

interface SectionDef {
  id: SettingsSectionId;
  label: string;
  group: 'You' | 'Workspace' | 'This machine';
  keywords: string;
}

const SECTIONS: SectionDef[] = [
  {
    id: 'account',
    label: 'Account',
    group: 'You',
    keywords: 'account profile handle email switch sign out logout drafts',
  },
  {
    id: 'providers',
    label: 'AI Providers & CLIs',
    group: 'Workspace',
    keywords:
      'providers local cli zero api key subscription codex agy antigravity claude opencode json-rpc stream-json ndjson byok keychain anthropic openai gemini ollama compatible gh git python test connection',
  },
  {
    id: 'server',
    label: 'Team Server',
    group: 'Workspace',
    keywords:
      'server remote team lan multi-user connect standalone url host websocket embedded tailscale ngrok share',
  },
  {
    id: 'appearance',
    label: 'Appearance',
    group: 'You',
    keywords: 'appearance theme dark warm light zoom font size editor terminal word wrap reduced motion',
  },
  {
    id: 'defaults',
    label: 'Agent & Composer',
    group: 'Workspace',
    keywords:
      'agent composer defaults provider model effort reasoning send enter terminal close confirm codex agy claude opencode',
  },
  {
    id: 'shortcuts',
    label: 'Keyboard Shortcuts',
    group: 'This machine',
    keywords: 'keyboard shortcuts keybindings palette quick open sidebar terminal settings save close explorer git github tasks esc',
  },
  {
    id: 'about',
    label: 'About & System',
    group: 'This machine',
    keywords: 'about system version service url data folder finder restart check busy dirty',
  },
];

type CliProviderKind = 'codex-cli' | 'agy-cli' | 'claude-cli' | 'opencode-cli';

interface CliProviderDef {
  provider: CliProviderKind;
  probeKey: 'codex' | 'agy' | 'claude' | 'opencode';
  name: string;
  commandHint: string;
  defaultProtocolLabel: string;
  modelPlaceholder: string;
}

const CLI_PROVIDERS: CliProviderDef[] = [
  {
    provider: 'codex-cli',
    probeKey: 'codex',
    name: 'Codex CLI',
    commandHint: 'codex app-server (JSON-RPC) / codex exec --json',
    defaultProtocolLabel: 'JSON-RPC',
    modelPlaceholder: 'Default CLI model (optional, e.g. gpt-5-codex)',
  },
  {
    provider: 'agy-cli',
    probeKey: 'agy',
    name: 'Antigravity CLI (agy)',
    commandHint: 'agy --output-format stream-json',
    defaultProtocolLabel: 'stream-json',
    modelPlaceholder: 'Default CLI model (optional, e.g. gemini-4-hydrogen-high)',
  },
  {
    provider: 'claude-cli',
    probeKey: 'claude',
    name: 'Claude Code CLI',
    commandHint: 'claude --output-format stream-json',
    defaultProtocolLabel: 'stream-json',
    modelPlaceholder: 'Default CLI model (optional, e.g. claude-sonnet-4-6)',
  },
  {
    provider: 'opencode-cli',
    probeKey: 'opencode',
    name: 'OpenCode CLI',
    commandHint: 'opencode run --format json',
    defaultProtocolLabel: 'NDJSON',
    modelPlaceholder: 'Default CLI model (optional, provider/model e.g. google/gemini-2.5-pro)',
  },
];

const PROVIDER_DISPLAY_NAMES: Record<ProviderKind, string> = {
  'codex-cli': 'Codex CLI',
  'agy-cli': 'Antigravity CLI (agy)',
  'claude-cli': 'Claude Code CLI',
  'opencode-cli': 'OpenCode CLI',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  'openai-compatible': 'OpenAI-Compatible',
};

const DEFAULT_MODEL_PLACEHOLDERS: Record<ProviderKind, string> = {
  'codex-cli': 'Default CLI model (optional, e.g. gpt-5-codex)',
  'agy-cli': 'Default CLI model (optional, e.g. gemini-4-hydrogen-high)',
  'claude-cli': 'Default CLI model (optional, e.g. claude-sonnet-4-6)',
  'opencode-cli': 'Default CLI model (optional, provider/model e.g. google/gemini-2.5-pro)',
  anthropic: 'e.g. claude-sonnet-4-20250514',
  openai: 'e.g. gpt-4.1',
  gemini: 'e.g. gemini-2.5-pro',
  'openai-compatible': 'e.g. qwen2.5-coder:14b',
};

function isCliProvider(provider: ProviderKind): provider is CliProviderKind {
  return (
    provider === 'codex-cli' ||
    provider === 'agy-cli' ||
    provider === 'claude-cli' ||
    provider === 'opencode-cli'
  );
}

function isModelCompatibleWithProvider(provider: ProviderKind, model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return true;
  if (provider === 'opencode-cli') {
    const slashIdx = m.indexOf('/');
    return slashIdx > 0 && slashIdx < m.length - 1;
  }
  if (provider === 'openai-compatible') {
    return true;
  }
  if (m.includes('/')) return false;
  switch (provider) {
    case 'anthropic':
      return m.startsWith('claude');
    case 'claude-cli':
      return m.startsWith('claude') || m === 'sonnet' || m === 'opus' || m === 'haiku';
    case 'openai':
      return /^(gpt-|o[134](-|$)|chatgpt-)/.test(m);
    case 'codex-cli':
      return /^(gpt-|o[134](-|$)|codex)/.test(m);
    case 'gemini':
      return m.startsWith('gemini-') && !/-(hydrogen|neon|carbon)(?:-|$)/.test(m);
    case 'agy-cli':
      return m.startsWith('gemini-') || m.startsWith('claude-');
  }
}

function formatProtocolLabel(protocol?: CliBinaryProbe['protocol'], fallback = ''): string {
  switch (protocol) {
    case 'json-rpc':
      return 'JSON-RPC';
    case 'stream-json':
      return 'stream-json';
    case 'jsonl':
      return 'JSONL';
    case 'ndjson':
      return 'NDJSON';
    default:
      return fallback;
  }
}

const CUSTOM_MODEL_SENTINEL = '__custom__';

interface ModelOptionGroup {
  group: string | null;
  models: ProviderModelOption[];
}

function groupProviderModels(models: ProviderModelOption[]): ModelOptionGroup[] {
  const seen = new Set<string>();
  const grouped = new Map<string, ProviderModelOption[]>();
  const ungrouped: ProviderModelOption[] = [];

  for (const model of models) {
    const id = model.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const groupName = model.group?.trim();
    if (groupName) {
      const bucket = grouped.get(groupName);
      if (bucket) bucket.push(model);
      else grouped.set(groupName, [model]);
    } else {
      ungrouped.push(model);
    }
  }

  const out: ModelOptionGroup[] = [];
  if (ungrouped.length > 0) {
    out.push({ group: null, models: ungrouped });
  }
  for (const [group, items] of grouped.entries()) {
    out.push({ group, models: items });
  }
  return out;
}

function formatModelOptionText(model: ProviderModelOption): string {
  const label = model.label?.trim();
  if (!label || label.toLowerCase() === model.id.toLowerCase()) return model.id;
  if (label.toLowerCase().includes(model.id.toLowerCase())) return label;
  return `${label} (${model.id})`;
}

function renderGroupedModelOptions(models: ProviderModelOption[]): JSX.Element[] {
  const groups = groupProviderModels(models);
  const hasNamedGroups = groups.some((g) => g.group !== null);

  return groups.map((entry) => {
    const opts = entry.models.map((m) => {
      const id = m.id.trim();
      return (
        <option key={id} value={id}>
          {formatModelOptionText(m)}
        </option>
      );
    });
    if (entry.group) {
      return (
        <optgroup key={entry.group} label={entry.group}>
          {opts}
        </optgroup>
      );
    }
    if (hasNamedGroups) {
      return (
        <optgroup key="__ungrouped__" label="General">
          {opts}
        </optgroup>
      );
    }
    return <Fragment key="__ungrouped__">{opts}</Fragment>;
  });
}

function getModelBadgeInfo(
  result: ProviderModelsResult | undefined,
  loading: boolean
): {
  text: string;
  bg: string;
  border: string;
  color: string;
  title: string;
} | null {
  if (loading && !result) {
    return {
      text: 'Loading models…',
      bg: 'var(--bg-elevated)',
      border: 'var(--border)',
      color: 'var(--ink-muted)',
      title: 'Discovering available models…',
    };
  }
  if (!result) return null;

  const count = result.models.length;
  const plural = count === 1 ? 'model' : 'models';
  const fetchedSuffix = result.fetchedAt
    ? ` · updated ${new Date(result.fetchedAt).toLocaleTimeString()}`
    : '';

  if (count === 0) {
    return {
      text: result.error ? 'Models unavailable' : '0 models',
      bg: result.error ? 'var(--amber-soft)' : 'var(--bg-elevated)',
      border: result.error ? 'var(--amber-border)' : 'var(--border)',
      color: result.error ? 'var(--amber)' : 'var(--ink-muted)',
      title: result.error || `No models discovered${fetchedSuffix}`,
    };
  }

  switch (result.source) {
    case 'cli-live':
      return {
        text: `${count} live ${plural}`,
        bg: 'var(--emerald-soft)',
        border: 'var(--emerald-border)',
        color: 'var(--emerald)',
        title: `Live models discovered from local CLI${fetchedSuffix}`,
      };
    case 'api-live':
      return {
        text: `${count} live ${plural}`,
        bg: 'var(--emerald-soft)',
        border: 'var(--emerald-border)',
        color: 'var(--emerald)',
        title: `Live models fetched from provider API${fetchedSuffix}`,
      };
    case 'cli-catalog':
      return {
        text: `${count} CLI ${plural}`,
        bg: 'var(--sky-soft)',
        border: 'var(--sky-border)',
        color: 'var(--sky)',
        title: `CLI model catalog${fetchedSuffix}`,
      };
    case 'api-catalog':
      return {
        text: `${count} catalog ${plural}`,
        bg: 'var(--bg-elevated)',
        border: 'var(--border)',
        color: 'var(--ink-secondary)',
        title: `Provider model catalog${fetchedSuffix}`,
      };
  }
}

const HTTP_PROVIDERS: Array<{
  provider: ProviderKind;
  name: string;
  description: string;
  baseUrlPlaceholder: string;
  modelPlaceholder: string;
}> = [
  {
    provider: 'anthropic',
    name: 'Anthropic',
    description: 'Claude Messages API (direct HTTPS, encrypted key in OS Keychain).',
    baseUrlPlaceholder: 'https://api.anthropic.com',
    modelPlaceholder: 'claude-sonnet-4-20250514',
  },
  {
    provider: 'openai',
    name: 'OpenAI',
    description: 'OpenAI Chat Completions / Responses API.',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    modelPlaceholder: 'gpt-4.1',
  },
  {
    provider: 'gemini',
    name: 'Google Gemini',
    description: 'Gemini Developer API via Google AI Studio key.',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
    modelPlaceholder: 'gemini-2.5-pro',
  },
  {
    provider: 'openai-compatible',
    name: 'OpenAI-Compatible',
    description: 'Local Ollama, LM Studio, vLLM, or custom OpenAI-compatible gateway.',
    baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
    modelPlaceholder: 'qwen2.5-coder:14b',
  },
];

const SHORTCUT_ROWS: Array<{ keys: string; action: string; scope: string }> = [
  { keys: '⌘K', action: 'Open Command Palette (Jump to rooms, projects, commands)', scope: 'Global' },
  { keys: '⌘P', action: 'Quick Open Files by path', scope: 'In project' },
  { keys: '⌘B', action: 'Toggle Left Sidebar', scope: 'Workbench' },
  { keys: '⌘J', action: 'Toggle Interactive Terminal Drawer', scope: 'Workbench' },
  { keys: '⌘,', action: 'Open Settings', scope: 'Global' },
  { keys: '⌘S', action: 'Save Active File', scope: 'File editor' },
  { keys: '⌘W', action: 'Close Active Closable Tab', scope: 'Center tabs' },
  { keys: '⌘⇧E', action: 'Focus Explorer Sidebar', scope: 'In project' },
  { keys: '⌘⇧G', action: 'Focus Git Source Control Sidebar', scope: 'In project' },
  { keys: '⌘⇧H', action: 'Open GitHub Pull Requests & Issues', scope: 'In project' },
  { keys: '⌘⇧T', action: 'Open Project Tasks', scope: 'In project' },
  { keys: 'Esc', action: 'Close Drawer, Modal, Palette, or Back from Settings', scope: 'Context' },
];

interface ProviderDraft {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
}

interface ProviderTestState {
  loading: boolean;
  ok?: boolean;
  latencyMs?: number;
  message?: string;
}

export function SettingsView(): JSX.Element {
  const {
    bootstrap,
    serverHealth,
    session,
    knownAccounts,
    prefs,
    providers,
    providerModels,
    cliProbe: storeCliProbe,
    activeProject,
    setView,
    switchAccount,
    logout,
    updatePrefs,
    refreshProviders,
    refreshCliProbe,
    loadModelsForProvider,
    notify,
  } = useCrewStore();

  const isRemoteServer =
    bootstrap?.serverMode === 'remote' || Boolean(serverHealth?.requiresPassword);

  const [section, setSection] = useState<SettingsSectionId>('providers');
  const [searchQuery, setSearchQuery] = useState('');

  // Provider forms & tests
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
  const [dirtyModels, setDirtyModels] = useState<Set<ProviderKind>>(() => new Set());
  const [dirtyBaseUrls, setDirtyBaseUrls] = useState<Set<ProviderKind>>(() => new Set());
  const [savingProvider, setSavingProvider] = useState<ProviderKind | null>(null);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState<ProviderKind | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderTestState>>({});

  // CLI probe & discovered models
  const [cliProbe, setCliProbe] = useState<CliToolProbe | null>(storeCliProbe);
  const [probingCli, setProbingCli] = useState(false);
  const [loadingModels, setLoadingModels] = useState<Partial<Record<ProviderKind, boolean>>>({});

  // Account switching
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  // Defaults local model draft
  const [defaultModelDraft, setDefaultModelDraft] = useState(prefs.defaultModel);

  // Restart check (A15 / W24)
  const [checkingRestart, setCheckingRestart] = useState(false);
  const [restartCheckResult, setRestartCheckResult] = useState<{
    deferred: boolean;
    reasons: string[];
    checkedAt: number;
  } | null>(null);

  const handleBack = useCallback(() => {
    setView(activeProject ? 'workbench' : 'home');
  }, [activeProject, setView]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      handleBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleBack]);

  useEffect(() => {
    setDefaultModelDraft(prefs.defaultModel);
  }, [prefs.defaultModel]);

  useEffect(() => {
    if (storeCliProbe) setCliProbe(storeCliProbe);
  }, [storeCliProbe]);

  // Sync untouched provider draft fields whenever metadata updates from IPC (never contains raw API key!)
  useEffect(() => {
    setDrafts((prev) => {
      const next: Record<string, ProviderDraft> = { ...prev };
      for (const meta of providers) {
        const existing = prev[meta.provider];
        const isBaseUrlDirty = dirtyBaseUrls.has(meta.provider);
        const isModelDirty = dirtyModels.has(meta.provider);
        next[meta.provider] = {
          apiKey: existing?.apiKey ?? '',
          baseUrl: isBaseUrlDirty ? (existing?.baseUrl ?? '') : (meta.baseUrl ?? ''),
          defaultModel: isModelDirty ? (existing?.defaultModel ?? '') : (meta.defaultModel ?? ''),
        };
      }
      return next;
    });
  }, [providers, dirtyBaseUrls, dirtyModels]);

  const runCliProbe = useCallback(async () => {
    setProbingCli(true);
    try {
      const probe = await refreshCliProbe();
      if (probe) setCliProbe(probe);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'CLI probe failed.');
    } finally {
      setProbingCli(false);
    }
  }, [refreshCliProbe, notify]);

  const fetchModels = useCallback(
    async (provider: ProviderKind, refresh = false, opts?: { silent?: boolean }) => {
      setLoadingModels((prev) => ({ ...prev, [provider]: true }));
      try {
        const res = await loadModelsForProvider(provider, refresh);
        if (refresh && !opts?.silent) {
          if (!res) {
            notify('warning', `Could not refresh models for ${PROVIDER_DISPLAY_NAMES[provider]}.`);
          } else if (res.error && res.models.length === 0) {
            notify('warning', `${PROVIDER_DISPLAY_NAMES[provider]}: ${res.error}`);
          } else {
            notify(
              'success',
              `Loaded ${res.models.length} model${res.models.length === 1 ? '' : 's'} for ${PROVIDER_DISPLAY_NAMES[provider]}`
            );
          }
        }
      } finally {
        setLoadingModels((prev) => ({ ...prev, [provider]: false }));
      }
    },
    [loadModelsForProvider, notify]
  );

  useEffect(() => {
    void refreshProviders();
    if (!storeCliProbe) {
      void runCliProbe();
    }
    // Intentionally run on mount / callback identity change only so resolving storeCliProbe doesn't re-trigger
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshProviders, runCliProbe]);

  // Load real discovered models for all CLI & HTTP providers whenever the AI Providers tab opens
  useEffect(() => {
    if (section !== 'providers') return;
    const allProviders: ProviderKind[] = [
      ...CLI_PROVIDERS.map((c) => c.provider),
      ...HTTP_PROVIDERS.map((h) => h.provider),
    ];
    for (const provider of allProviders) {
      void fetchModels(provider, false, { silent: true });
    }
  }, [section, fetchModels]);

  // Load models for the selected default provider on the Agent & Composer Defaults tab
  useEffect(() => {
    if (section !== 'defaults') return;
    void fetchModels(prefs.defaultProvider, false, { silent: true });
  }, [section, prefs.defaultProvider, fetchModels]);

  const providerMetaMap = useMemo(() => {
    const map = new Map<ProviderKind, ProviderSecretMeta>();
    for (const meta of providers) map.set(meta.provider, meta);
    return map;
  }, [providers]);

  const matchingSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return SECTIONS;
    return SECTIONS.filter(
      (s) => s.label.toLowerCase().includes(q) || s.keywords.toLowerCase().includes(q)
    );
  }, [searchQuery]);

  useEffect(() => {
    if (searchQuery.trim() && matchingSections.length > 0) {
      if (!matchingSections.some((s) => s.id === section)) {
        setSection(matchingSections[0].id);
      }
    }
  }, [searchQuery, matchingSections, section]);

  const getDraft = (provider: ProviderKind): ProviderDraft => {
    const meta = providerMetaMap.get(provider);
    const existing = drafts[provider];
    return {
      apiKey: existing?.apiKey ?? '',
      baseUrl: dirtyBaseUrls.has(provider)
        ? (existing?.baseUrl ?? '')
        : (meta?.baseUrl ?? existing?.baseUrl ?? ''),
      defaultModel: dirtyModels.has(provider)
        ? (existing?.defaultModel ?? '')
        : (meta?.defaultModel ?? existing?.defaultModel ?? ''),
    };
  };

  const setProviderDraftField = (
    provider: ProviderKind,
    field: keyof ProviderDraft,
    value: string
  ) => {
    if (field === 'defaultModel') {
      setDirtyModels((prev) => {
        if (prev.has(provider)) return prev;
        const next = new Set(prev);
        next.add(provider);
        return next;
      });
    } else if (field === 'baseUrl') {
      setDirtyBaseUrls((prev) => {
        if (prev.has(provider)) return prev;
        const next = new Set(prev);
        next.add(provider);
        return next;
      });
    }
    setDrafts((prev) => {
      const meta = providerMetaMap.get(provider);
      const existing = prev[provider];
      const base: ProviderDraft = {
        apiKey: existing?.apiKey ?? '',
        baseUrl: dirtyBaseUrls.has(provider)
          ? (existing?.baseUrl ?? '')
          : (meta?.baseUrl ?? existing?.baseUrl ?? ''),
        defaultModel: dirtyModels.has(provider)
          ? (existing?.defaultModel ?? '')
          : (meta?.defaultModel ?? existing?.defaultModel ?? ''),
      };
      return {
        ...prev,
        [provider]: { ...base, [field]: value },
      };
    });
  };

  const clearProviderDirty = (provider: ProviderKind) => {
    setDirtyModels((prev) => {
      if (!prev.has(provider)) return prev;
      const next = new Set(prev);
      next.delete(provider);
      return next;
    });
    setDirtyBaseUrls((prev) => {
      if (!prev.has(provider)) return prev;
      const next = new Set(prev);
      next.delete(provider);
      return next;
    });
  };

  const handleSaveProvider = async (provider: ProviderKind) => {
    const d = getDraft(provider);
    setSavingProvider(provider);
    try {
      const saved = await window.crew.providerSaveKey({
        provider,
        apiKey: d.apiKey.trim() || undefined,
        baseUrl: d.baseUrl.trim(),
        defaultModel: d.defaultModel.trim(),
      });
      setDrafts((prev) => ({
        ...prev,
        [provider]: {
          apiKey: '',
          baseUrl: saved.baseUrl ?? d.baseUrl.trim(),
          defaultModel: saved.defaultModel ?? d.defaultModel.trim(),
        },
      }));
      await refreshProviders();
      clearProviderDirty(provider);
      notify('success', `Saved ${PROVIDER_DISPLAY_NAMES[provider]} settings securely`);
      void fetchModels(provider, true, { silent: true });
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : `Failed to save ${PROVIDER_DISPLAY_NAMES[provider]} settings.`
      );
    } finally {
      setSavingProvider(null);
    }
  };

  const handleSaveCliDefaultModel = async (provider: CliProviderKind) => {
    const d = getDraft(provider);
    setSavingProvider(provider);
    try {
      const saved = await window.crew.providerSaveKey({
        provider,
        defaultModel: d.defaultModel.trim(),
      });
      setDrafts((prev) => ({
        ...prev,
        [provider]: {
          apiKey: '',
          baseUrl: '',
          defaultModel: saved.defaultModel ?? '',
        },
      }));
      await refreshProviders();
      clearProviderDirty(provider);
      notify(
        'success',
        saved.defaultModel
          ? `Saved default model for ${PROVIDER_DISPLAY_NAMES[provider]}`
          : `Cleared default model override for ${PROVIDER_DISPLAY_NAMES[provider]}`
      );
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : `Failed to save ${PROVIDER_DISPLAY_NAMES[provider]} default model.`
      );
    } finally {
      setSavingProvider(null);
    }
  };

  const handleQuickSelectDefaultModel = async (
    provider: ProviderKind,
    selectedModel: string
  ) => {
    const trimmed = selectedModel.trim();
    setDrafts((prev) => {
      const meta = providerMetaMap.get(provider);
      const existing = prev[provider];
      return {
        ...prev,
        [provider]: {
          apiKey: existing?.apiKey ?? '',
          baseUrl: dirtyBaseUrls.has(provider)
            ? (existing?.baseUrl ?? '')
            : (meta?.baseUrl ?? existing?.baseUrl ?? ''),
          defaultModel: trimmed,
        },
      };
    });
    setSavingProvider(provider);
    try {
      const saved = await window.crew.providerSaveKey({
        provider,
        defaultModel: trimmed,
      });
      setDrafts((prev) => {
        const existing = prev[provider];
        return {
          ...prev,
          [provider]: {
            apiKey: existing?.apiKey ?? '',
            baseUrl: existing?.baseUrl ?? saved.baseUrl ?? '',
            defaultModel: saved.defaultModel ?? '',
          },
        };
      });
      await refreshProviders();
      setDirtyModels((prev) => {
        if (!prev.has(provider)) return prev;
        const next = new Set(prev);
        next.delete(provider);
        return next;
      });
      notify(
        'success',
        saved.defaultModel
          ? `Saved default model ${saved.defaultModel} for ${PROVIDER_DISPLAY_NAMES[provider]}`
          : `Cleared default model for ${PROVIDER_DISPLAY_NAMES[provider]}`
      );
    } catch (err) {
      const fallbackModel = providerMetaMap.get(provider)?.defaultModel ?? '';
      setDrafts((prev) => {
        const existing = prev[provider];
        if (!existing) return prev;
        return {
          ...prev,
          [provider]: {
            ...existing,
            defaultModel: fallbackModel,
          },
        };
      });
      notify(
        'error',
        err instanceof Error
          ? err.message
          : `Failed to save ${PROVIDER_DISPLAY_NAMES[provider]} default model.`
      );
    } finally {
      setSavingProvider(null);
    }
  };

  const handleDeleteProviderKey = async (provider: ProviderKind) => {
    setSavingProvider(provider);
    try {
      await window.crew.providerDeleteKey(provider);
      setDrafts((prev) => ({
        ...prev,
        [provider]: { apiKey: '', baseUrl: '', defaultModel: '' },
      }));
      setConfirmDeleteProvider(null);
      await refreshProviders();
      clearProviderDirty(provider);
      notify('info', `Removed saved credentials for ${PROVIDER_DISPLAY_NAMES[provider]}`);
      void fetchModels(provider, true, { silent: true });
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : `Failed to remove ${PROVIDER_DISPLAY_NAMES[provider]} key.`
      );
    } finally {
      setSavingProvider(null);
    }
  };

  const handleTestProvider = async (provider: ProviderKind) => {
    const d = getDraft(provider);
    setTestResults((prev) => ({ ...prev, [provider]: { loading: true } }));
    try {
      const res = await window.crew.providerTest(
        isCliProvider(provider)
          ? {
              provider,
              model: d.defaultModel.trim() || undefined,
            }
          : {
              provider,
              apiKey: d.apiKey.trim() || undefined,
              baseUrl: d.baseUrl.trim() || undefined,
              model: d.defaultModel.trim() || undefined,
            }
      );
      setTestResults((prev) => ({
        ...prev,
        [provider]: {
          loading: false,
          ok: res.ok,
          latencyMs: res.latencyMs,
          message: res.message,
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [provider]: {
          loading: false,
          ok: false,
          message: err instanceof Error ? err.message : 'Connection test failed.',
        },
      }));
    } finally {
      if (isCliProvider(provider)) {
        void refreshCliProbe();
      }
    }
  };

  const handleDefaultProviderChange = (nextProvider: ProviderKind) => {
    if (nextProvider === prefs.defaultProvider) return;
    const savedProviderDefault = (providerMetaMap.get(nextProvider)?.defaultModel ?? '').trim();
    const discoveredForNext = providerModels[nextProvider]?.models ?? [];
    const compatible =
      (savedProviderDefault !== '' &&
        discoveredForNext.some((m) => m.id === savedProviderDefault)) ||
      isModelCompatibleWithProvider(nextProvider, savedProviderDefault);
    const nextModel = compatible ? savedProviderDefault : '';
    setDefaultModelDraft(nextModel);
    void updatePrefs({
      defaultProvider: nextProvider,
      defaultModel: nextModel,
    });
  };

  const handleSwitchAccount = async (accountId: string) => {
    setSwitchingAccountId(accountId);
    try {
      await switchAccount(accountId);
    } finally {
      setSwitchingAccountId(null);
    }
  };

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await logout();
    } finally {
      setLoggingOut(false);
    }
  };

  const handleRestartCheck = async () => {
    setCheckingRestart(true);
    try {
      const res = await window.crew.requestRestart();
      setRestartCheckResult({
        deferred: res.deferred,
        reasons: res.reasons ?? [],
        checkedAt: Date.now(),
      });
      if (res.deferred) {
        notify('warning', `Restart deferred (${res.reasons.length} active guard${res.reasons.length === 1 ? '' : 's'})`);
      } else {
        notify('success', 'Workspace is idle and clear to restart');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Restart check failed.');
    } finally {
      setCheckingRestart(false);
    }
  };

  const sectionIcon = (id: SettingsSectionId) => {
    switch (id) {
      case 'account':
        return <User size={14} />;
      case 'providers':
        return <KeyRound size={14} />;
      case 'server':
        return <Globe size={14} />;
      case 'appearance':
        return <PaletteIcon size={14} />;
      case 'defaults':
        return <Sliders size={14} />;
      case 'shortcuts':
        return <Keyboard size={14} />;
      case 'about':
        return <Info size={14} />;
    }
  };

  const filteredShortcuts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return SHORTCUT_ROWS;
    const matched = SHORTCUT_ROWS.filter(
      (r) =>
        r.keys.toLowerCase().includes(q) ||
        r.action.toLowerCase().includes(q) ||
        r.scope.toLowerCase().includes(q)
    );
    return matched.length > 0 ? matched : SHORTCUT_ROWS;
  }, [searchQuery]);

  const zoomPercent = Math.round((prefs.zoom || 1) * 100);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        height: '100%',
        minHeight: 0,
        width: '100%',
        background: 'var(--bg-canvas)',
        color: 'var(--ink)',
        overflow: 'hidden',
      }}
    >
      {/* Sidebar + Content (outer App.tsx renders top Back/Settings header) */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        {/* Left Navigation */}
        <aside
          aria-label="Settings navigation"
          style={{
            width: 'clamp(188px, 22vw, 228px)',
            minWidth: 184,
            borderRight: '1px solid var(--border)',
            background: 'var(--bg-subtle)',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            overflowY: 'auto',
            flexShrink: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '5px 9px',
              borderRadius: 7,
              border: '1px solid var(--border)',
              background: 'var(--bg-input)',
            }}
          >
            <Search size={13} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search settings…"
              aria-label="Search settings"
              style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontSize: 12 }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear settings search"
                style={{ color: 'var(--ink-faint)', display: 'flex' }}
              >
                <X size={12} />
              </button>
            )}
          </div>

          {(['You', 'Workspace', 'This machine'] as const).map((group) => {
            const groupItems = matchingSections.filter((s) => s.group === group);
            if (groupItems.length === 0) return null;
            return (
              <div key={group} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div
                  style={{
                    padding: '4px 8px 2px',
                    fontSize: 10,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--ink-faint)',
                  }}
                >
                  {group}
                </div>
                {groupItems.map((item) => {
                  const active = section === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => setSection(item.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '7px 10px',
                        borderRadius: 7,
                        background: active ? 'var(--accent-soft)' : 'transparent',
                        border: `1px solid ${active ? 'var(--accent-border)' : 'transparent'}`,
                        color: active ? 'var(--accent)' : 'var(--ink-secondary)',
                        fontSize: 12,
                        fontWeight: active ? 600 : 500,
                        textAlign: 'left',
                      }}
                    >
                      {sectionIcon(item.id)}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}

          {matchingSections.length === 0 && (
            <div style={{ padding: 8, fontSize: 12, color: 'var(--ink-faint)' }}>
              No settings match "{searchQuery}".
            </div>
          )}
        </aside>

        {/* Right Content Pane */}
        <main style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '22px 26px 40px' }}>
          <div style={{ maxWidth: 780, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
            {/* ==============================================================
                ACCOUNT
               ============================================================== */}
            {section === 'account' && (
              <>
                <div>
                  <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>Account</h2>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                    {isRemoteServer
                      ? 'Manage your active Team Server profile or sign out cleanly.'
                      : 'Manage your active profile, switch local accounts, or sign out cleanly.'}
                  </p>
                </div>

                {session ? (
                  <div
                    style={{
                      padding: 16,
                      borderRadius: 10,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 14,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <div
                        style={{
                          width: 42,
                          height: 42,
                          borderRadius: '50%',
                          background: session.account.avatarColor || 'var(--accent-solid)',
                          color: '#fff',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 16,
                          fontWeight: 700,
                          flexShrink: 0,
                        }}
                      >
                        {(session.account.displayName || session.account.handle || '?').slice(0, 1).toUpperCase()}
                      </div>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 15, fontWeight: 650 }}>{session.account.displayName}</span>
                          <code className="mono" style={{ fontSize: 12, color: 'var(--accent)' }}>
                            @{session.account.handle}
                          </code>
                          <span
                            style={{
                              padding: '1px 7px',
                              borderRadius: 999,
                              background: 'var(--emerald-soft)',
                              color: 'var(--emerald)',
                              fontSize: 10,
                              fontWeight: 600,
                              textTransform: 'capitalize',
                            }}
                          >
                            {session.account.status}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                          {session.account.email ? `${session.account.email} · ` : ''}
                          Provider: {session.account.authProvider}
                          {session.account.githubLogin ? ` (@${session.account.githubLogin})` : ''}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={loggingOut}
                      onClick={() => void handleLogout()}
                      className="btn btn-danger btn-sm"
                    >
                      <LogOut size={13} />
                      {loggingOut ? 'Signing out…' : 'Sign out'}
                    </button>
                  </div>
                ) : (
                  <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Not signed in.</div>
                )}

                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 12,
                    color: 'var(--ink-muted)',
                    lineHeight: 1.5,
                  }}
                >
                  <ShieldCheck size={14} style={{ verticalAlign: '-2px', marginRight: 6, color: 'var(--emerald)' }} />
                  <strong>Draft isolation:</strong> Unsent room drafts and pending outbox messages are stored strictly per account and remain private when you switch accounts or sign out.
                </div>

                {/* Local Account Switcher (embedded local mode only) */}
                {isRemoteServer ? (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: 8,
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                      fontSize: 12,
                      color: 'var(--ink-muted)',
                      lineHeight: 1.5,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <Globe size={14} style={{ color: 'var(--sky)', flexShrink: 0 }} />
                    <span>
                      Connected to a Team Server. Sign out to switch accounts using your credentials.
                    </span>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      Local Accounts ({knownAccounts.length})
                    </div>
                    {knownAccounts.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                        No other local profiles found on this device.
                      </div>
                    ) : (
                      knownAccounts.map((acc) => {
                        const isCurrent = acc.id === session?.account.id;
                        return (
                          <div
                            key={acc.id}
                            style={{
                              padding: '10px 12px',
                              borderRadius: 8,
                              border: `1px solid ${isCurrent ? 'var(--accent-border)' : 'var(--border)'}`,
                              background: 'var(--bg-surface)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              <div
                                style={{
                                  width: 28,
                                  height: 28,
                                  borderRadius: '50%',
                                  background: acc.avatarColor || 'var(--bg-elevated)',
                                  color: '#fff',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: 12,
                                  fontWeight: 700,
                                }}
                              >
                                {(acc.displayName || acc.handle || '?').slice(0, 1).toUpperCase()}
                              </div>
                              <div>
                                <div style={{ fontSize: 13, fontWeight: 600 }}>
                                  {acc.displayName}{' '}
                                  <code className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                                    @{acc.handle}
                                  </code>
                                </div>
                                {acc.email && <div style={{ fontSize: 11, color: 'var(--ink-faint)' }}>{acc.email}</div>}
                              </div>
                            </div>

                            {isCurrent ? (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: 999,
                                  background: 'var(--accent-soft)',
                                  color: 'var(--accent)',
                                  fontSize: 11,
                                  fontWeight: 600,
                                }}
                              >
                                Active
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={switchingAccountId === acc.id}
                                onClick={() => void handleSwitchAccount(acc.id)}
                                className="btn btn-secondary btn-xs"
                              >
                                {switchingAccountId === acc.id ? 'Switching…' : 'Switch account'}
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </>
            )}

            {/* ==============================================================
                AI PROVIDERS — LOCAL CLI AGENTS FIRST, OPTIONAL BYOK BELOW
               ============================================================== */}
            {section === 'providers' && (() => {
              const detectedCliCount = cliProbe
                ? CLI_PROVIDERS.filter((c) => Boolean(cliProbe[c.probeKey]?.installed)).length
                : 0;

              return (
                <>
                  <div>
                    <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>
                      AI Providers & Local CLIs
                    </h2>
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                      Run local coding CLIs using your existing machine logins with zero API keys, or optionally configure direct BYOK HTTP providers below.
                    </p>
                  </div>

                  {/* Section 1: Local CLI Agents (No API Key Needed) */}
                  <section
                    aria-labelledby="settings-local-cli-heading"
                    style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <Terminal size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <h3
                            id="settings-local-cli-heading"
                            style={{ margin: 0, fontSize: 14, fontWeight: 650 }}
                          >
                            Local CLI Agents (No API Key Needed)
                          </h3>
                          <span
                            className="mono"
                            style={{
                              padding: '1px 7px',
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 600,
                              background:
                                detectedCliCount > 0 ? 'var(--emerald-soft)' : 'var(--bg-elevated)',
                              border: `1px solid ${
                                detectedCliCount > 0 ? 'var(--emerald-border)' : 'var(--border)'
                              }`,
                              color:
                                detectedCliCount > 0 ? 'var(--emerald)' : 'var(--ink-muted)',
                            }}
                          >
                            {cliProbe
                              ? `${detectedCliCount} / ${CLI_PROVIDERS.length} detected`
                              : probingCli
                                ? 'Scanning…'
                                : 'Not scanned'}
                          </span>
                        </div>
                        <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--ink-muted)' }}>
                          Spawned locally over structured JSON streams using your installed CLI subscriptions.
                        </p>
                      </div>

                      <button
                        type="button"
                        disabled={probingCli}
                        onClick={() => void runCliProbe()}
                        className="btn btn-secondary btn-xs"
                      >
                        <RefreshCw size={12} />
                        {probingCli ? 'Scanning…' : 'Re-scan CLIs'}
                      </button>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {CLI_PROVIDERS.map((cfg) => {
                        const probe = cliProbe?.[cfg.probeKey];
                        const installed = Boolean(probe?.installed);
                        const meta = providerMetaMap.get(cfg.provider);
                        const draft = getDraft(cfg.provider);
                        const testState = testResults[cfg.provider];
                        const busy = savingProvider === cfg.provider;
                        const modelsResult = providerModels[cfg.provider];
                        const discoveredModels = modelsResult?.models ?? [];
                        const isLoadingModels = Boolean(loadingModels[cfg.provider]);
                        const modelBadge = getModelBadgeInfo(modelsResult, isLoadingModels);
                        const trimmedDraftModel = draft.defaultModel.trim();
                        const selectedModelOption = discoveredModels.find(
                          (m) => m.id.trim() === trimmedDraftModel
                        );
                        const selectValue = !trimmedDraftModel
                          ? ''
                          : selectedModelOption
                            ? trimmedDraftModel
                            : CUSTOM_MODEL_SENTINEL;
                        const protocolLabel = formatProtocolLabel(
                          probe?.protocol,
                          cfg.defaultProtocolLabel
                        );
                        const probeParts = [probe?.version, probe?.path].filter(Boolean);
                        const detailNote =
                          probe?.detail &&
                          probe.detail !== probe.version &&
                          probe.detail !== probe.path
                            ? probe.detail
                            : undefined;

                        return (
                          <div
                            key={cfg.provider}
                            style={{
                              padding: '13px 16px',
                              borderRadius: 10,
                              border: `1px solid ${
                                installed ? 'var(--border)' : 'var(--border-subtle)'
                              }`,
                              background: 'var(--bg-surface)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 10,
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                justifyContent: 'space-between',
                                gap: 10,
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 7,
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  <span style={{ fontSize: 14, fontWeight: 600 }}>
                                    {cfg.name}
                                  </span>
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: 4,
                                      padding: '2px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 600,
                                      background: installed
                                        ? 'var(--emerald-soft)'
                                        : 'var(--bg-elevated)',
                                      border: `1px solid ${
                                        installed ? 'var(--emerald-border)' : 'var(--border)'
                                      }`,
                                      color: installed
                                        ? 'var(--emerald)'
                                        : 'var(--ink-muted)',
                                    }}
                                  >
                                    {installed ? (
                                      <>
                                        <CheckCircle2 size={11} />
                                        Installed
                                      </>
                                    ) : !cliProbe && probingCli ? (
                                      'Scanning…'
                                    ) : (
                                      'Not found'
                                    )}
                                  </span>
                                  {protocolLabel && (
                                    <span
                                      className="mono"
                                      style={{
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        fontSize: 10.5,
                                        fontWeight: 500,
                                        background: 'var(--sky-soft)',
                                        border: '1px solid var(--sky-border)',
                                        color: 'var(--sky)',
                                      }}
                                    >
                                      {protocolLabel}
                                    </span>
                                  )}
                                  {modelBadge && (
                                    <span
                                      className="mono"
                                      title={modelBadge.title}
                                      style={{
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        fontSize: 10.5,
                                        fontWeight: 600,
                                        background: modelBadge.bg,
                                        border: `1px solid ${modelBadge.border}`,
                                        color: modelBadge.color,
                                      }}
                                    >
                                      {modelBadge.text}
                                    </span>
                                  )}
                                  {installed && probe?.authenticated === false && (
                                    <span
                                      style={{
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        fontSize: 10.5,
                                        fontWeight: 600,
                                        background: 'var(--amber-soft)',
                                        border: '1px solid var(--amber-border)',
                                        color: 'var(--amber)',
                                      }}
                                    >
                                      Sign in required
                                    </span>
                                  )}
                                </div>

                                <div
                                  className="mono"
                                  style={{
                                    fontSize: 11,
                                    color: 'var(--ink-faint)',
                                    marginTop: 3,
                                    overflowWrap: 'anywhere',
                                  }}
                                >
                                  {cfg.commandHint}
                                </div>

                                <div
                                  className="mono"
                                  style={{
                                    fontSize: 11,
                                    color: installed ? 'var(--ink-secondary)' : 'var(--ink-muted)',
                                    marginTop: 4,
                                    overflowWrap: 'anywhere',
                                  }}
                                >
                                  {installed
                                    ? [
                                        probeParts.length > 0
                                          ? probeParts.join(' · ')
                                          : 'Detected on PATH',
                                        detailNote,
                                      ]
                                        .filter(Boolean)
                                        .join(' · ')
                                    : cliProbe
                                      ? detailNote || 'Not found on PATH'
                                      : 'Checking PATH…'}
                                </div>
                              </div>

                              <button
                                type="button"
                                disabled={testState?.loading}
                                onClick={() => void handleTestProvider(cfg.provider)}
                                className="btn btn-secondary btn-xs"
                                style={{ flexShrink: 0 }}
                              >
                                <Zap size={12} />
                                {testState?.loading ? 'Testing…' : 'Test CLI'}
                              </button>
                            </div>

                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleSaveCliDefaultModel(cfg.provider);
                              }}
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                  fontSize: 11,
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                <span>Default Model</span>
                                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}>
                                  {meta?.defaultModel
                                    ? `Saved: ${meta.defaultModel}`
                                    : 'Using CLI default'}
                                </span>
                              </div>

                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <select
                                  value={selectValue}
                                  disabled={busy}
                                  onChange={(e) => {
                                    const nextVal = e.target.value;
                                    if (nextVal === CUSTOM_MODEL_SENTINEL) return;
                                    void handleQuickSelectDefaultModel(cfg.provider, nextVal);
                                  }}
                                  aria-label={`${cfg.name} default model selector`}
                                  style={{
                                    flex: '1 1 220px',
                                    minWidth: 0,
                                    maxWidth: '100%',
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--ink)',
                                    fontSize: 12,
                                  }}
                                >
                                  <option value="">CLI Default (auto)</option>
                                  {renderGroupedModelOptions(discoveredModels)}
                                  {selectValue === CUSTOM_MODEL_SENTINEL && (
                                    <option value={CUSTOM_MODEL_SENTINEL}>
                                      Custom: {trimmedDraftModel}
                                    </option>
                                  )}
                                </select>

                                <button
                                  type="button"
                                  disabled={isLoadingModels}
                                  onClick={() => void fetchModels(cfg.provider, true)}
                                  aria-label={`Refresh models for ${cfg.name}`}
                                  title="Refresh available models"
                                  className="btn btn-secondary btn-xs"
                                  style={{ height: 30, padding: '0 9px', flexShrink: 0 }}
                                >
                                  <RefreshCw
                                    size={12}
                                    className={isLoadingModels ? 'spin' : undefined}
                                  />
                                  {isLoadingModels ? 'Refreshing…' : 'Refresh'}
                                </button>
                              </div>

                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <input
                                  value={draft.defaultModel}
                                  onChange={(e) =>
                                    setProviderDraftField(
                                      cfg.provider,
                                      'defaultModel',
                                      e.target.value
                                    )
                                  }
                                  placeholder={cfg.modelPlaceholder}
                                  aria-label={`${cfg.name} custom default model ID`}
                                  className="mono"
                                  style={{
                                    flex: '1 1 220px',
                                    minWidth: 0,
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--ink)',
                                    fontSize: 12,
                                  }}
                                />

                                <button
                                  type="submit"
                                  disabled={busy}
                                  className="btn btn-primary btn-xs"
                                  style={{ height: 30, padding: '0 10px', flexShrink: 0 }}
                                >
                                  <Save size={12} />
                                  {busy ? 'Saving…' : 'Save Default Model'}
                                </button>
                              </div>

                              {(selectedModelOption?.description || modelsResult?.error) && (
                                <div
                                  style={{
                                    fontSize: 11,
                                    color:
                                      modelsResult?.error && discoveredModels.length === 0
                                        ? 'var(--amber)'
                                        : 'var(--ink-faint)',
                                    lineHeight: 1.4,
                                  }}
                                >
                                  {selectedModelOption?.description || modelsResult?.error}
                                </div>
                              )}
                            </form>

                            {testState && !testState.loading && (
                              <div
                                role="status"
                                style={{
                                  padding: '7px 10px',
                                  borderRadius: 7,
                                  background: testState.ok
                                    ? 'var(--emerald-soft)'
                                    : 'var(--crimson-soft)',
                                  border: `1px solid ${
                                    testState.ok
                                      ? 'var(--emerald-border)'
                                      : 'var(--crimson-border)'
                                  }`,
                                  color: testState.ok ? 'var(--emerald)' : 'var(--crimson)',
                                  fontSize: 12,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                  {testState.ok ? (
                                    <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                                  ) : (
                                    <XCircle size={14} style={{ flexShrink: 0 }} />
                                  )}
                                  <span>{testState.message}</span>
                                </span>
                                {typeof testState.latencyMs === 'number' && (
                                  <code className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                                    {testState.latencyMs} ms
                                  </code>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* System Tools Probe Row */}
                    <div
                      style={{
                        borderRadius: 10,
                        border: '1px solid var(--border-subtle)',
                        background: 'var(--bg-surface)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          padding: '8px 14px',
                          borderBottom: '1px solid var(--border-subtle)',
                          background: 'var(--bg-subtle)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-secondary)' }}>
                          System Tools
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                          GitHub PRs, Git worktrees, and interactive PTY shell
                        </span>
                      </div>

                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                          gap: 1,
                          background: 'var(--border-subtle)',
                        }}
                      >
                        {[
                          {
                            name: 'GitHub CLI (gh)',
                            installed: Boolean(cliProbe?.gh.installed),
                            detail: cliProbe?.gh.authenticated
                              ? `Authenticated${cliProbe.gh.login ? ` as @${cliProbe.gh.login}` : ''}`
                              : cliProbe?.gh.installed
                                ? 'Not authenticated (run gh auth login)'
                                : cliProbe
                                  ? 'Not found on PATH'
                                  : 'Checking…',
                            path: cliProbe?.gh.path,
                          },
                          {
                            name: 'Git',
                            installed: Boolean(cliProbe?.git.installed),
                            detail: cliProbe?.git.installed
                              ? cliProbe.git.version || 'Detected'
                              : cliProbe
                                ? 'Not found on PATH'
                                : 'Checking…',
                            path: undefined as string | undefined,
                          },
                          {
                            name: 'Python 3',
                            installed: Boolean(cliProbe?.python3.installed),
                            detail: cliProbe?.python3.installed
                              ? cliProbe.python3.version || 'Detected'
                              : cliProbe
                                ? 'Not found on PATH'
                                : 'Checking…',
                            path: undefined as string | undefined,
                          },
                        ].map((tool) => (
                          <div
                            key={tool.name}
                            style={{
                              padding: '10px 14px',
                              background: 'var(--bg-surface)',
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: 8,
                              minWidth: 0,
                            }}
                          >
                            {tool.installed ? (
                              <CheckCircle2
                                size={14}
                                style={{ color: 'var(--emerald)', flexShrink: 0, marginTop: 2 }}
                              />
                            ) : (
                              <XCircle
                                size={14}
                                style={{ color: 'var(--ink-faint)', flexShrink: 0, marginTop: 2 }}
                              />
                            )}
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12.5, fontWeight: 600 }}>{tool.name}</div>
                              <div
                                className="mono"
                                style={{
                                  fontSize: 11,
                                  color: 'var(--ink-muted)',
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                {[tool.detail, tool.path].filter(Boolean).join(' · ')}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>

                  {/* Section 2: API Key Providers (Optional BYOK) */}
                  <section
                    aria-labelledby="settings-byok-heading"
                    style={{
                      marginTop: 6,
                      paddingTop: 18,
                      borderTop: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                          <KeyRound size={15} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                          <h3
                            id="settings-byok-heading"
                            style={{ margin: 0, fontSize: 14, fontWeight: 650 }}
                          >
                            API Key Providers (Optional BYOK)
                          </h3>
                        </div>
                        <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                          Bring your own API keys or local HTTP endpoints. Keys are encrypted at rest with your OS Keychain (<code className="mono">safeStorage</code>) and never sent back to the renderer in plaintext.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void refreshProviders()}
                        className="btn btn-secondary btn-xs"
                      >
                        <RefreshCw size={12} />
                        Refresh keys
                      </button>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      {HTTP_PROVIDERS.map((cfg) => {
                        const meta = providerMetaMap.get(cfg.provider);
                        const draft = getDraft(cfg.provider);
                        const testState = testResults[cfg.provider];
                        const busy = savingProvider === cfg.provider;
                        const confirmingDel = confirmDeleteProvider === cfg.provider;
                        const modelsResult = providerModels[cfg.provider];
                        const discoveredModels = modelsResult?.models ?? [];
                        const isLoadingModels = Boolean(loadingModels[cfg.provider]);
                        const modelBadge = getModelBadgeInfo(modelsResult, isLoadingModels);
                        const trimmedDraftModel = draft.defaultModel.trim();
                        const selectedModelOption = discoveredModels.find(
                          (m) => m.id.trim() === trimmedDraftModel
                        );
                        const selectValue = !trimmedDraftModel
                          ? ''
                          : selectedModelOption
                            ? trimmedDraftModel
                            : CUSTOM_MODEL_SENTINEL;

                        return (
                          <div
                            key={cfg.provider}
                            style={{
                              padding: '14px 18px',
                              borderRadius: 10,
                              border: '1px solid var(--border-subtle)',
                              background: 'var(--bg-surface)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 10,
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                justifyContent: 'space-between',
                                gap: 10,
                                flexWrap: 'wrap',
                              }}
                            >
                              <div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                  <span style={{ fontSize: 14, fontWeight: 600 }}>{cfg.name}</span>
                                  <span
                                    style={{
                                      padding: '2px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 600,
                                      background: meta?.configured
                                        ? 'var(--emerald-soft)'
                                        : 'var(--bg-elevated)',
                                      border: `1px solid ${
                                        meta?.configured ? 'var(--emerald-border)' : 'var(--border)'
                                      }`,
                                      color: meta?.configured
                                        ? 'var(--emerald)'
                                        : 'var(--ink-muted)',
                                    }}
                                  >
                                    {meta?.configured
                                      ? meta.hint
                                        ? `Configured · ${meta.hint}`
                                        : 'Configured'
                                      : 'Not configured'}
                                  </span>
                                  {modelBadge && (
                                    <span
                                      className="mono"
                                      title={modelBadge.title}
                                      style={{
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        fontSize: 10.5,
                                        fontWeight: 600,
                                        background: modelBadge.bg,
                                        border: `1px solid ${modelBadge.border}`,
                                        color: modelBadge.color,
                                      }}
                                    >
                                      {modelBadge.text}
                                    </span>
                                  )}
                                </div>
                                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                                  {cfg.description}
                                </div>
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <button
                                  type="button"
                                  disabled={testState?.loading}
                                  onClick={() => void handleTestProvider(cfg.provider)}
                                  className="btn btn-secondary btn-xs"
                                >
                                  <Zap size={12} />
                                  {testState?.loading ? 'Testing…' : 'Test Connection'}
                                </button>
                                {meta?.configured && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmDeleteProvider(confirmingDel ? null : cfg.provider)
                                    }
                                    aria-label={`Delete ${cfg.name} key`}
                                    className="btn btn-ghost btn-xs"
                                    style={{ color: 'var(--crimson)' }}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </div>
                            </div>

                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                                gap: 8,
                              }}
                            >
                              <label
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                  fontSize: 11,
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                <span>API Key (encrypted via OS Keychain)</span>
                                <input
                                  type="password"
                                  autoComplete="off"
                                  value={draft.apiKey}
                                  onChange={(e) =>
                                    setProviderDraftField(cfg.provider, 'apiKey', e.target.value)
                                  }
                                  placeholder={
                                    meta?.configured
                                      ? `Enter new key to replace (${meta.hint || 'saved'})`
                                      : 'Paste API key…'
                                  }
                                  className="mono"
                                  style={{
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--ink)',
                                    fontSize: 12,
                                  }}
                                />
                              </label>

                              <label
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                  fontSize: 11,
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                <span>Base URL (optional)</span>
                                <input
                                  value={draft.baseUrl}
                                  onChange={(e) =>
                                    setProviderDraftField(cfg.provider, 'baseUrl', e.target.value)
                                  }
                                  placeholder={cfg.baseUrlPlaceholder}
                                  className="mono"
                                  style={{
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--ink)',
                                    fontSize: 12,
                                  }}
                                />
                              </label>
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                  fontSize: 11,
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                <span>Default Model</span>
                                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}>
                                  {meta?.defaultModel
                                    ? `Saved: ${meta.defaultModel}`
                                    : 'No default saved'}
                                </span>
                              </div>

                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <select
                                  value={selectValue}
                                  disabled={busy}
                                  onChange={(e) => {
                                    const nextVal = e.target.value;
                                    if (nextVal === CUSTOM_MODEL_SENTINEL) return;
                                    void handleQuickSelectDefaultModel(cfg.provider, nextVal);
                                  }}
                                  aria-label={`${cfg.name} default model selector`}
                                  style={{
                                    flex: '1 1 220px',
                                    minWidth: 0,
                                    maxWidth: '100%',
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--ink)',
                                    fontSize: 12,
                                  }}
                                >
                                  <option value="">None (choose per agent)</option>
                                  {renderGroupedModelOptions(discoveredModels)}
                                  {selectValue === CUSTOM_MODEL_SENTINEL && (
                                    <option value={CUSTOM_MODEL_SENTINEL}>
                                      Custom: {trimmedDraftModel}
                                    </option>
                                  )}
                                </select>

                                <button
                                  type="button"
                                  disabled={isLoadingModels}
                                  onClick={() => void fetchModels(cfg.provider, true)}
                                  aria-label={`Refresh models for ${cfg.name}`}
                                  title="Refresh available models"
                                  className="btn btn-secondary btn-xs"
                                  style={{ height: 30, padding: '0 9px', flexShrink: 0 }}
                                >
                                  <RefreshCw
                                    size={12}
                                    className={isLoadingModels ? 'spin' : undefined}
                                  />
                                  {isLoadingModels ? 'Refreshing…' : 'Refresh'}
                                </button>
                              </div>

                              <input
                                value={draft.defaultModel}
                                onChange={(e) =>
                                  setProviderDraftField(
                                    cfg.provider,
                                    'defaultModel',
                                    e.target.value
                                  )
                                }
                                placeholder={`Custom model ID (${cfg.modelPlaceholder})`}
                                aria-label={`${cfg.name} custom default model ID`}
                                className="mono"
                                style={{
                                  width: '100%',
                                  padding: '6px 9px',
                                  borderRadius: 6,
                                  border: '1px solid var(--border)',
                                  background: 'var(--bg-input)',
                                  color: 'var(--ink)',
                                  fontSize: 12,
                                }}
                              />

                              {(selectedModelOption?.description || modelsResult?.error) && (
                                <div
                                  style={{
                                    fontSize: 11,
                                    color:
                                      modelsResult?.error && discoveredModels.length === 0
                                        ? 'var(--amber)'
                                        : 'var(--ink-faint)',
                                    lineHeight: 1.4,
                                  }}
                                >
                                  {selectedModelOption?.description || modelsResult?.error}
                                </div>
                              )}
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                                {meta?.updatedAt
                                  ? `Last saved ${new Date(meta.updatedAt).toLocaleString()}`
                                  : 'Not saved yet'}
                              </div>

                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSaveProvider(cfg.provider)}
                                className="btn btn-primary btn-xs"
                              >
                                <Save size={12} />
                                {busy ? 'Saving…' : 'Save settings'}
                              </button>
                            </div>

                            {testState && !testState.loading && (
                              <div
                                role="status"
                                style={{
                                  padding: '7px 10px',
                                  borderRadius: 7,
                                  background: testState.ok
                                    ? 'var(--emerald-soft)'
                                    : 'var(--crimson-soft)',
                                  border: `1px solid ${
                                    testState.ok
                                      ? 'var(--emerald-border)'
                                      : 'var(--crimson-border)'
                                  }`,
                                  color: testState.ok ? 'var(--emerald)' : 'var(--crimson)',
                                  fontSize: 12,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                }}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                  {testState.ok ? (
                                    <CheckCircle2 size={14} />
                                  ) : (
                                    <XCircle size={14} />
                                  )}
                                  <span>{testState.message}</span>
                                </span>
                                {typeof testState.latencyMs === 'number' && (
                                  <code className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                                    {testState.latencyMs} ms
                                  </code>
                                )}
                              </div>
                            )}

                            {confirmingDel && (
                              <div
                                style={{
                                  padding: '8px 10px',
                                  borderRadius: 7,
                                  background: 'var(--crimson-soft)',
                                  border: '1px solid var(--crimson-border)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  fontSize: 12,
                                }}
                              >
                                <span style={{ color: 'var(--crimson)' }}>
                                  Delete stored API key and config for {cfg.name}?
                                </span>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleDeleteProviderKey(cfg.provider)}
                                    className="btn btn-danger btn-xs"
                                  >
                                    Delete key
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteProvider(null)}
                                    className="btn btn-secondary btn-xs"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </>
              );
            })()}

            {/* ==============================================================
                APPEARANCE
               ============================================================== */}
            {section === 'appearance' && (
              <>
                <div>
                  <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>Appearance</h2>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                    Paired OKLCH Dark and Warm Light themes, zoom, typography, and motion preferences.
                  </p>
                </div>

                {/* Theme Switcher */}
                <div
                  style={{
                    padding: 15,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600 }}>Theme</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
                    {(
                      [
                        { id: 'dark', label: 'Dark', desc: 'Deep graphite neutral with rose accents', icon: Moon },
                        { id: 'light', label: 'Warm Light', desc: 'Warm paper canvas with crisp contrast', icon: Sun },
                      ] as const
                    ).map((opt) => {
                      const active = prefs.theme === opt.id;
                      const Icon = opt.icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => void updatePrefs({ theme: opt.id })}
                          style={{
                            padding: 12,
                            borderRadius: 9,
                            border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                            background: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                            textAlign: 'left',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 4,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 650, color: active ? 'var(--accent)' : 'var(--ink)' }}>
                              <Icon size={14} />
                              {opt.label}
                            </span>
                            {active && <Check size={14} style={{ color: 'var(--accent)' }} />}
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>{opt.desc}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Zoom & Font Sizes */}
                <div
                  style={{
                    padding: 15,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>App Zoom</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Scale interface between 85% and 125%</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="range"
                        min={85}
                        max={125}
                        step={5}
                        value={zoomPercent}
                        onChange={(e) => void updatePrefs({ zoom: Number(e.target.value) / 100 })}
                        aria-label="App zoom percentage"
                      />
                      <code className="mono" style={{ width: 42, textAlign: 'right', fontSize: 12 }}>
                        {zoomPercent}%
                      </code>
                      {zoomPercent !== 100 && (
                        <button
                          type="button"
                          onClick={() => void updatePrefs({ zoom: 1 })}
                          className="btn btn-secondary btn-xs"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Editor Font Size</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Code and diff viewer monospace size</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="range"
                        min={11}
                        max={20}
                        step={1}
                        value={prefs.editorFontSize}
                        onChange={(e) => void updatePrefs({ editorFontSize: Number(e.target.value) })}
                        aria-label="Editor font size"
                      />
                      <code className="mono" style={{ width: 42, textAlign: 'right', fontSize: 12 }}>
                        {prefs.editorFontSize}px
                      </code>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Terminal Font Size</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Interactive PTY shell font size</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="range"
                        min={10}
                        max={18}
                        step={1}
                        value={prefs.terminalFontSize}
                        onChange={(e) => void updatePrefs({ terminalFontSize: Number(e.target.value) })}
                        aria-label="Terminal font size"
                      />
                      <code className="mono" style={{ width: 42, textAlign: 'right', fontSize: 12 }}>
                        {prefs.terminalFontSize}px
                      </code>
                    </div>
                  </div>

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Word Wrap</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Wrap long lines inside the file editor</div>
                    </div>
                    <input
                      type="checkbox"
                      checked={prefs.wordWrap}
                      onChange={(e) => void updatePrefs({ wordWrap: e.target.checked })}
                    />
                  </label>

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Reduced Motion</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Minimize UI transitions and animations</div>
                    </div>
                    <input
                      type="checkbox"
                      checked={prefs.reducedMotion}
                      onChange={(e) => void updatePrefs({ reducedMotion: e.target.checked })}
                    />
                  </label>
                </div>
              </>
            )}

            {/* ==============================================================
                AGENT & COMPOSER DEFAULTS
               ============================================================== */}
            {section === 'defaults' && (
              <>
                <div>
                  <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>
                    Agent & Composer Defaults
                  </h2>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                    Default provider settings for new agents and keyboard send behavior in rooms.
                  </p>
                </div>

                <div
                  style={{
                    padding: 15,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                  }}
                >
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}>
                      <span style={{ fontWeight: 600 }}>Default Provider</span>
                      <select
                        value={prefs.defaultProvider}
                        onChange={(e) =>
                          handleDefaultProviderChange(e.target.value as ProviderKind)
                        }
                        style={{
                          padding: '7px 9px',
                          borderRadius: 7,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      >
                        <optgroup label="Local CLI Agents (No API Key)">
                          <option value="codex-cli">Codex CLI (No API key)</option>
                          <option value="agy-cli">Antigravity CLI · agy (No API key)</option>
                          <option value="claude-cli">Claude Code CLI (No API key)</option>
                          <option value="opencode-cli">OpenCode CLI (No API key)</option>
                        </optgroup>
                        <optgroup label="API Key Providers (BYOK)">
                          <option value="anthropic">Anthropic</option>
                          <option value="openai">OpenAI</option>
                          <option value="gemini">Google Gemini</option>
                          <option value="openai-compatible">OpenAI-Compatible</option>
                        </optgroup>
                      </select>
                    </label>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}>
                      <span style={{ fontWeight: 600 }}>Default Reasoning Effort</span>
                      <select
                        value={prefs.defaultEffort}
                        onChange={(e) =>
                          void updatePrefs({ defaultEffort: e.target.value as EffortLevel })
                        }
                        style={{
                          padding: '7px 9px',
                          borderRadius: 7,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      >
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                        <option value="xhigh">Extra High</option>
                      </select>
                    </label>
                  </div>

                  {(() => {
                    const defaultModelsResult = providerModels[prefs.defaultProvider];
                    const defaultDiscovered = defaultModelsResult?.models ?? [];
                    const isLoadingDefaultModels = Boolean(loadingModels[prefs.defaultProvider]);
                    const defaultModelBadge = getModelBadgeInfo(
                      defaultModelsResult,
                      isLoadingDefaultModels
                    );
                    const trimmedDefaultDraft = defaultModelDraft.trim();
                    const matchedDefaultModel = defaultDiscovered.find(
                      (m) => m.id.trim() === trimmedDefaultDraft
                    );
                    const defaultSelectValue = !trimmedDefaultDraft
                      ? ''
                      : matchedDefaultModel
                        ? trimmedDefaultDraft
                        : CUSTOM_MODEL_SENTINEL;
                    const defaultIsCli = isCliProvider(prefs.defaultProvider);

                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ fontWeight: 600 }}>
                            {defaultIsCli
                              ? 'Default Model Override (optional for local CLIs)'
                              : 'Default Model ID'}
                          </span>
                          {defaultModelBadge && (
                            <span
                              className="mono"
                              title={defaultModelBadge.title}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 999,
                                fontSize: 10.5,
                                fontWeight: 600,
                                background: defaultModelBadge.bg,
                                border: `1px solid ${defaultModelBadge.border}`,
                                color: defaultModelBadge.color,
                              }}
                            >
                              {defaultModelBadge.text}
                            </span>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <select
                            value={defaultSelectValue}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              if (nextVal === CUSTOM_MODEL_SENTINEL) return;
                              setDefaultModelDraft(nextVal);
                              void updatePrefs({ defaultModel: nextVal });
                            }}
                            aria-label="Default model selector"
                            style={{
                              flex: '1 1 220px',
                              minWidth: 0,
                              maxWidth: '100%',
                              padding: '7px 9px',
                              borderRadius: 7,
                              border: '1px solid var(--border)',
                              background: 'var(--bg-input)',
                              color: 'var(--ink)',
                              fontSize: 12,
                            }}
                          >
                            <option value="">
                              {defaultIsCli ? 'CLI Default (auto)' : 'None (choose per agent)'}
                            </option>
                            {renderGroupedModelOptions(defaultDiscovered)}
                            {defaultSelectValue === CUSTOM_MODEL_SENTINEL && (
                              <option value={CUSTOM_MODEL_SENTINEL}>
                                Custom: {trimmedDefaultDraft}
                              </option>
                            )}
                          </select>

                          <button
                            type="button"
                            disabled={isLoadingDefaultModels}
                            onClick={() => void fetchModels(prefs.defaultProvider, true)}
                            aria-label="Refresh default provider models"
                            className="btn btn-secondary btn-sm"
                            style={{ flexShrink: 0 }}
                          >
                            <RefreshCw
                              size={12}
                              className={isLoadingDefaultModels ? 'spin' : undefined}
                            />
                            {isLoadingDefaultModels ? 'Refreshing…' : 'Refresh'}
                          </button>
                        </div>

                        <div style={{ display: 'flex', gap: 8 }}>
                          <input
                            value={defaultModelDraft}
                            onChange={(e) => setDefaultModelDraft(e.target.value)}
                            onBlur={() => {
                              if (defaultModelDraft !== prefs.defaultModel) {
                                void updatePrefs({ defaultModel: defaultModelDraft.trim() });
                              }
                            }}
                            placeholder={DEFAULT_MODEL_PLACEHOLDERS[prefs.defaultProvider]}
                            aria-label="Custom default model ID"
                            className="mono"
                            style={{
                              flex: 1,
                              minWidth: 0,
                              padding: '7px 10px',
                              borderRadius: 7,
                              border: '1px solid var(--border)',
                              background: 'var(--bg-input)',
                            }}
                          />
                          <button
                            type="button"
                            disabled={defaultModelDraft.trim() === prefs.defaultModel}
                            onClick={() => void updatePrefs({ defaultModel: defaultModelDraft.trim() })}
                            className="btn btn-secondary btn-sm"
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    );
                  })()}

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Send on Enter</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        When enabled, Enter sends and Shift+Enter inserts a newline. When disabled, use ⌘Enter to send.
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={prefs.sendOnEnter}
                      onChange={(e) => void updatePrefs({ sendOnEnter: e.target.checked })}
                    />
                  </label>

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Confirm Terminal Close</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        Warn before killing an interactive terminal tab that has a running command.
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={prefs.confirmTerminalClose}
                      onChange={(e) => void updatePrefs({ confirmTerminalClose: e.target.checked })}
                    />
                  </label>
                </div>
              </>
            )}

            {/* ==============================================================
                KEYBOARD SHORTCUTS
               ============================================================== */}
            {section === 'shortcuts' && (
              <>
                <div>
                  <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>Keyboard Shortcuts</h2>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                    All wired desktop shortcuts across the workbench. On Windows/Linux, replace ⌘ with Ctrl.
                  </p>
                </div>

                <div
                  style={{
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    overflow: 'hidden',
                  }}
                >
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-subtle)' }}>
                        <th style={{ textAlign: 'left', padding: '9px 14px', fontWeight: 600, color: 'var(--ink-muted)' }}>
                          Shortcut
                        </th>
                        <th style={{ textAlign: 'left', padding: '9px 14px', fontWeight: 600, color: 'var(--ink-muted)' }}>
                          Action
                        </th>
                        <th style={{ textAlign: 'left', padding: '9px 14px', fontWeight: 600, color: 'var(--ink-muted)' }}>
                          Scope
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredShortcuts.map((row) => (
                        <tr key={row.keys} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <td style={{ padding: '9px 14px', whiteSpace: 'nowrap' }}>
                            <kbd
                              className="mono"
                              style={{
                                padding: '2px 7px',
                                borderRadius: 5,
                                border: '1px solid var(--border)',
                                background: 'var(--bg-elevated)',
                                fontSize: 11,
                                fontWeight: 600,
                              }}
                            >
                              {row.keys}
                            </kbd>
                          </td>
                          <td style={{ padding: '9px 14px', color: 'var(--ink)' }}>{row.action}</td>
                          <td style={{ padding: '9px 14px', color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                            {row.scope}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {/* ==============================================================
                TEAM SERVER & REMOTE CONNECTIVITY
               ============================================================== */}
            {section === 'server' && (
              <>
                <div>
                  <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 650 }}>
                    Team Server &amp; Remote Connectivity
                  </h2>
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                    Run Crew locally on this machine, or connect multiple desktop clients to a shared standalone Crew server over LAN, Tailscale, or HTTPS.
                  </p>
                </div>

                <ServerConnectPanel
                  currentServiceUrl={bootstrap?.serviceUrl || ''}
                  currentWsUrl={bootstrap?.wsUrl || ''}
                  isRemote={bootstrap?.serverMode === 'remote'}
                  onTestServer={(url) => window.crew.serverTestConnection(url)}
                  onSaveServerConfig={(input) => window.crew.serverSaveConfig(input)}
                  onRequestRestart={async () => {
                    const res = await window.crew.requestRestart();
                    if (res.deferred) {
                      const msg = `Server config saved, but restart was deferred: ${res.reasons.join('; ')}. Close active work and restart Crew to apply.`;
                      notify('warning', msg);
                      throw new Error(msg);
                    }
                  }}
                />
              </>
            )}

            {/* ==============================================================
                ABOUT & SYSTEM
               ============================================================== */}
            {section === 'about' && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <CrewLogo size={36} variant="mark" title="Crew" />
                  <div>
                    <h2 style={{ margin: '0 0 3px', fontSize: 18, fontWeight: 650 }}>About &amp; System</h2>
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                      Live runtime diagnostics, data directory, and safe restart readiness check.
                    </p>
                  </div>
                </div>

                <div
                  style={{
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-surface)',
                    overflow: 'hidden',
                  }}
                >
                  {[
                    { label: 'App Version', value: bootstrap?.appVersion || 'Unavailable' },
                    { label: 'Platform', value: bootstrap?.platform || 'Unavailable' },
                    {
                      label: 'Server Mode',
                      value:
                        bootstrap?.serverMode === 'remote'
                          ? 'Remote Team Server'
                          : 'Local Embedded Server',
                    },
                    {
                      label:
                        bootstrap?.serverMode === 'remote'
                          ? 'Remote Server URL'
                          : 'Local Service URL',
                      value: bootstrap?.serviceUrl || 'Starting…',
                    },
                    { label: 'WebSocket URL', value: bootstrap?.wsUrl || 'Starting…' },
                    { label: 'Data Directory', value: bootstrap?.dataDir || 'Unavailable' },
                  ].map((item, idx) => (
                    <div
                      key={item.label}
                      style={{
                        padding: '10px 14px',
                        borderTop: idx === 0 ? 'none' : '1px solid var(--border-subtle)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 14,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{item.label}</span>
                      <code className="mono" style={{ fontSize: 12, color: 'var(--ink)', wordBreak: 'break-all' }}>
                        {item.value}
                      </code>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    disabled={!bootstrap?.dataDir}
                    onClick={() => {
                      if (bootstrap?.dataDir) {
                        void window.crew.revealInFinder(bootstrap.dataDir);
                      }
                    }}
                    className="btn btn-secondary btn-sm"
                  >
                    <FolderOpen size={14} />
                    Reveal data folder
                  </button>

                  <button
                    type="button"
                    disabled={checkingRestart}
                    onClick={() => void handleRestartCheck()}
                    className="btn btn-secondary btn-sm"
                  >
                    <RotateCcw size={14} />
                    {checkingRestart ? 'Checking busy state…' : 'Restart check'}
                  </button>
                </div>

                {/* Restart Deferral Diagnostic (A15 / W24) */}
                {restartCheckResult && (
                  <div
                    role="status"
                    style={{
                      padding: 14,
                      borderRadius: 9,
                      border: `1px solid ${restartCheckResult.deferred ? 'var(--amber-border)' : 'var(--emerald-border)'}`,
                      background: restartCheckResult.deferred ? 'var(--amber-soft)' : 'var(--emerald-soft)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 13,
                        fontWeight: 650,
                        color: restartCheckResult.deferred ? 'var(--amber)' : 'var(--emerald)',
                      }}
                    >
                      {restartCheckResult.deferred ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
                      <span>
                        {restartCheckResult.deferred
                          ? 'Restart deferred — active work needs attention'
                          : 'Ready to restart — no dirty editors, busy terminals, or active runs'}
                      </span>
                    </div>

                    {restartCheckResult.deferred && restartCheckResult.reasons.length > 0 && (
                      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 12, color: 'var(--ink)', lineHeight: 1.55 }}>
                        {restartCheckResult.reasons.map((reason, idx) => (
                          <li key={idx}>{reason}</li>
                        ))}
                      </ul>
                    )}

                    <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      Checked at {new Date(restartCheckResult.checkedAt).toLocaleTimeString()}
                    </div>
                  </div>
                )}

                <div style={{ fontSize: 11, color: 'var(--ink-faint)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Cpu size={12} />
                  <span>Crew runs 100% locally with WAL SQLite, root-contained FS, and OS-encrypted credentials.</span>
                </div>
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
