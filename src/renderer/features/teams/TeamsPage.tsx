import React, { Fragment, useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Edit3,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  Shield,
  Terminal,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  API_ROUTES,
  type SaveAgentRequest,
  type SaveTeamRequest,
} from '../../../shared/api-contract';
import {
  isCliProvider,
  type AgentCapabilities,
  type AgentConfig,
  type EffortLevel,
  type ProviderKind,
  type Team,
} from '../../../shared/contracts';
import type {
  CliBinaryProbe,
  ProviderModelOption,
  ProviderModelsResult,
} from '../../../shared/ipc';
import { useCrewStore } from '../../lib/store';

const MAX_TEAM_AGENTS = 32;

const PROVIDER_LABELS: Record<
  ProviderKind,
  { label: string; isCli: boolean; binary?: string; modelPlaceholder: string }
> = {
  'codex-cli': {
    label: 'Codex CLI',
    isCli: true,
    binary: 'codex',
    modelPlaceholder: 'Default CLI model (optional, e.g. gpt-5-codex)',
  },
  'agy-cli': {
    label: 'Antigravity CLI (agy)',
    isCli: true,
    binary: 'agy',
    modelPlaceholder: 'Default CLI model (optional, e.g. gemini-4-hydrogen-high)',
  },
  'claude-cli': {
    label: 'Claude Code CLI',
    isCli: true,
    binary: 'claude',
    modelPlaceholder: 'Default CLI model (optional, e.g. claude-sonnet-4-6)',
  },
  'opencode-cli': {
    label: 'OpenCode CLI',
    isCli: true,
    binary: 'opencode',
    modelPlaceholder: 'Default CLI model (optional, provider/model e.g. google/gemini-2.5-pro)',
  },
  anthropic: {
    label: 'Anthropic',
    isCli: false,
    modelPlaceholder: 'e.g. claude-sonnet-4-20250514',
  },
  openai: {
    label: 'OpenAI',
    isCli: false,
    modelPlaceholder: 'e.g. gpt-4.1',
  },
  gemini: {
    label: 'Google Gemini',
    isCli: false,
    modelPlaceholder: 'e.g. gemini-2.5-pro',
  },
  'openai-compatible': {
    label: 'OpenAI-Compatible',
    isCli: false,
    modelPlaceholder: 'e.g. llama3.2, qwen2.5-coder, deepseek-r1',
  },
};

const LOCAL_CLI_PRIORITY: ReadonlyArray<{
  provider: ProviderKind;
  probeKey: 'codex' | 'agy' | 'claude' | 'opencode';
}> = [
  { provider: 'codex-cli', probeKey: 'codex' },
  { provider: 'agy-cli', probeKey: 'agy' },
  { provider: 'claude-cli', probeKey: 'claude' },
  { provider: 'opencode-cli', probeKey: 'opencode' },
];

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

function getProviderApprovalNote(provider: ProviderKind): string {
  if (provider === 'codex-cli') {
    return "Codex CLI bridges file-edit and command approvals through Crew's ProposalCard (runs in a read-only sandbox outside Auto approval rooms).";
  }
  if (isCliProvider(provider)) {
    return 'Runs in strict read-only plan mode whenever the room requires approvals (Owner / Majority / Unanimous) or Plan Mode is active; direct edits and commands only execute in rooms with Auto approval policy (and matching agent capabilities).';
  }
  return "Proposes file edits and shell commands through Crew's ProposalCard according to room approval policy and Plan Mode.";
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

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
};

function slugifyHandle(input: string): string {
  return input
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

interface AgentFormState {
  id: string | null;
  name: string;
  handle: string;
  handleTouched: boolean;
  description: string;
  instructions: string;
  provider: ProviderKind;
  model: string;
  baseUrl: string;
  effort: EffortLevel;
  capabilities: AgentCapabilities;
  active: boolean;
}

interface TeamFormState {
  id: string | null;
  baseRevision: number | null;
  baseMemberAgentIds: string[];
  baseName: string;
  baseInstructions: string;
  name: string;
  instructions: string;
  memberAgentIds: string[];
  conflictServer: Team | null;
}

function emptyAgentForm(defaultProvider: ProviderKind, defaultModel: string, defaultEffort: EffortLevel): AgentFormState {
  return {
    id: null,
    name: '',
    handle: '',
    handleTouched: false,
    description: '',
    instructions: '',
    provider: defaultProvider,
    model: defaultModel,
    baseUrl: '',
    effort: defaultEffort,
    capabilities: {
      read: true,
      proposeEdit: true,
      runCommand: false,
      askQuestion: true,
    },
    active: true,
  };
}

export function TeamsPage(): JSX.Element {
  const {
    activeProject,
    agents: storeAgents,
    teams: storeTeams,
    providers,
    providerModels,
    cliProbe,
    prefs,
    apiFetch,
    refreshProjectData,
    refreshProviders,
    loadModelsForProvider,
    setView,
    notify,
  } = useCrewStore();

  const projectId = activeProject?.id;

  const [tab, setTab] = useState<'agents' | 'teams'>('agents');
  const [agents, setAgents] = useState<AgentConfig[]>(storeAgents);
  const [teams, setTeams] = useState<Team[]>(storeTeams);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Agent modal
  const [agentForm, setAgentForm] = useState<AgentFormState | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [agentFormError, setAgentFormError] = useState<string | null>(null);
  const [confirmDeleteAgentId, setConfirmDeleteAgentId] = useState<string | null>(null);
  const [loadingModels, setLoadingModels] = useState<Partial<Record<ProviderKind, boolean>>>({});

  // Team modal / editor (W13 & W19)
  const [teamForm, setTeamForm] = useState<TeamFormState | null>(null);
  const [teamMemberSearch, setTeamMemberSearch] = useState('');
  const [savingTeam, setSavingTeam] = useState(false);
  const [teamFormError, setTeamFormError] = useState<string | null>(null);
  const [confirmDeleteTeamId, setConfirmDeleteTeamId] = useState<string | null>(null);

  useEffect(() => {
    setAgents(storeAgents);
  }, [storeAgents]);

  useEffect(() => {
    setTeams(storeTeams);
  }, [storeTeams]);

  const loadData = useCallback(async (): Promise<{ agents: AgentConfig[]; teams: Team[] }> => {
    if (!projectId) {
      setAgents([]);
      setTeams([]);
      return { agents: [], teams: [] };
    }
    setLoading(true);
    setError(null);
    try {
      const [aRes, tRes] = await Promise.all([
        apiFetch<{ agents: AgentConfig[] }>(API_ROUTES.projectAgents(projectId)),
        apiFetch<{ teams: Team[] }>(API_ROUTES.projectTeams(projectId)),
      ]);
      const nextAgents = aRes.agents ?? [];
      const nextTeams = tRes.teams ?? [];
      setAgents(nextAgents);
      setTeams(nextTeams);
      return { agents: nextAgents, teams: nextTeams };
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load agents and teams.');
      return { agents, teams };
    } finally {
      setLoading(false);
    }
  }, [projectId, apiFetch]);

  const fetchFormModels = useCallback(
    async (provider: ProviderKind, refresh = false) => {
      setLoadingModels((prev) => ({ ...prev, [provider]: true }));
      try {
        const res = await loadModelsForProvider(provider, refresh);
        if (refresh) {
          if (!res) {
            notify('warning', `Could not refresh models for ${PROVIDER_LABELS[provider].label}.`);
          } else if (res.error && res.models.length === 0) {
            notify('warning', `${PROVIDER_LABELS[provider].label}: ${res.error}`);
          } else {
            notify(
              'success',
              `Loaded ${res.models.length} model${res.models.length === 1 ? '' : 's'} for ${PROVIDER_LABELS[provider].label}`
            );
          }
        }
      } finally {
        setLoadingModels((prev) => ({ ...prev, [provider]: false }));
      }
    },
    [loadModelsForProvider, notify]
  );

  const formProvider = agentForm?.provider ?? null;

  useEffect(() => {
    if (!formProvider) return;
    void fetchFormModels(formProvider, false);
  }, [formProvider, fetchFormModels]);

  useEffect(() => {
    void loadData();
    void refreshProviders();
  }, [loadData, refreshProviders]);

  useEffect(() => {
    if (!agentForm && !teamForm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAgentForm(null);
        setTeamForm(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [agentForm, teamForm]);

  const providerMetaMap = useMemo(() => {
    const map = new Map<ProviderKind, (typeof providers)[number]>();
    for (const pr of providers) map.set(pr.provider, pr);
    return map;
  }, [providers]);

  const getProviderReadiness = useCallback(
    (
      kind: ProviderKind
    ): { ready: boolean; detail: string; version?: string; isCli: boolean; scanning?: boolean } => {
      const cliProbes: Partial<Record<ProviderKind, { probe?: CliBinaryProbe; binary: string }>> = {
        'codex-cli': { probe: cliProbe?.codex, binary: 'codex' },
        'agy-cli': { probe: cliProbe?.agy, binary: 'agy' },
        'claude-cli': { probe: cliProbe?.claude, binary: 'claude' },
        'opencode-cli': { probe: cliProbe?.opencode, binary: 'opencode' },
      };
      const cliEntry = cliProbes[kind];
      if (cliEntry) {
        if (!cliProbe) {
          return {
            ready: false,
            isCli: true,
            scanning: true,
            detail: `Checking PATH for ${cliEntry.binary} CLI…`,
          };
        }
        const probe = cliEntry.probe;
        if (probe?.installed) {
          const versionPrefix = probe.version ? `${probe.version} · ` : '';
          if (probe.authenticated === false) {
            return {
              ready: false,
              isCli: true,
              version: probe.version,
              detail: `${versionPrefix}Installed — sign in via terminal (${probe.detail || 'login required'})`,
            };
          }
          return {
            ready: true,
            isCli: true,
            version: probe.version,
            detail: `${versionPrefix}Ready · Local CLI (no API key)`,
          };
        }
        return {
          ready: false,
          isCli: true,
          detail: `${cliEntry.binary} CLI not found on PATH`,
        };
      }

      const meta = providerMetaMap.get(kind);
      if (kind === 'openai-compatible') {
        if (meta?.configured || meta?.baseUrl) {
          return {
            ready: true,
            isCli: false,
            detail: meta.baseUrl ? `Endpoint ${meta.baseUrl}` : 'Configured',
          };
        }
        return {
          ready: false,
          isCli: false,
          detail: 'No API key or base URL configured in Settings → Providers yet.',
        };
      }
      if (meta?.configured) {
        return {
          ready: true,
          isCli: false,
          detail: meta.hint ? `Key saved (${meta.hint})` : 'Key saved',
        };
      }
      return {
        ready: false,
        isCli: false,
        detail: `No API key configured for ${PROVIDER_LABELS[kind].label}.`,
      };
    },
    [cliProbe, providerMetaMap]
  );

  const agentById = useMemo(() => {
    const map = new Map<string, AgentConfig>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const getAgentModelDisplay = useCallback(
    (agent: AgentConfig): { label: string; isExplicit: boolean } => {
      const explicit = agent.model.trim();
      if (explicit) {
        return { label: explicit, isExplicit: true };
      }
      if (isCliProvider(agent.provider)) {
        const savedDefault = providerMetaMap.get(agent.provider)?.defaultModel?.trim();
        if (savedDefault) {
          return { label: savedDefault, isExplicit: true };
        }
        return { label: 'CLI default', isExplicit: false };
      }
      return { label: 'Default model', isExplicit: false };
    },
    [providerMetaMap]
  );

  const filteredAgents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.handle.toLowerCase().includes(q) ||
        a.model.toLowerCase().includes(q) ||
        getAgentModelDisplay(a).label.toLowerCase().includes(q) ||
        a.provider.toLowerCase().includes(q) ||
        (PROVIDER_LABELS[a.provider]?.label.toLowerCase().includes(q) ?? false) ||
        a.description.toLowerCase().includes(q)
    );
  }, [agents, searchQuery, getAgentModelDisplay]);

  const activeTeams = useMemo(() => teams.filter((t) => !t.archivedAt), [teams]);

  const filteredTeams = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeTeams;
    return activeTeams.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.instructions.toLowerCase().includes(q) ||
        t.memberAgentIds.some((id) => agentById.get(id)?.name.toLowerCase().includes(q))
    );
  }, [activeTeams, searchQuery, agentById]);

  // --- Agent CRUD ---
  const openCreateAgent = () => {
    const hasConfiguredByok = providers.some(
      (p) =>
        !isCliProvider(p.provider) &&
        (p.configured || (p.provider === 'openai-compatible' && Boolean(p.baseUrl?.trim())))
    );
    const firstReadyCli = LOCAL_CLI_PRIORITY.find(({ probeKey }) => {
      const probe = cliProbe?.[probeKey];
      return Boolean(probe?.installed && probe.authenticated !== false);
    })?.provider;

    let initialProvider = prefs.defaultProvider;
    if (!isCliProvider(initialProvider) && !hasConfiguredByok && firstReadyCli) {
      initialProvider = firstReadyCli;
    }

    const provMeta = providerMetaMap.get(initialProvider);
    const savedDefault = (provMeta?.defaultModel ?? '').trim();
    const candidateModel =
      initialProvider === prefs.defaultProvider
        ? (prefs.defaultModel || savedDefault).trim()
        : savedDefault;
    const discoveredForInitial = providerModels[initialProvider]?.models ?? [];
    const initialModel =
      (candidateModel !== '' && discoveredForInitial.some((m) => m.id === candidateModel)) ||
      isModelCompatibleWithProvider(initialProvider, candidateModel)
        ? candidateModel
        : '';

    setAgentFormError(null);
    setAgentForm(emptyAgentForm(initialProvider, initialModel, prefs.defaultEffort));
  };

  const openEditAgent = (agent: AgentConfig) => {
    setAgentFormError(null);
    setAgentForm({
      id: agent.id,
      name: agent.name,
      handle: agent.handle,
      handleTouched: true,
      description: agent.description,
      instructions: agent.instructions,
      provider: agent.provider,
      model: agent.model,
      baseUrl: agent.baseUrl || '',
      effort: agent.effort,
      capabilities: { ...agent.capabilities },
      active: agent.active,
    });
  };

  const handleSaveAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !agentForm || savingAgent) return;

    const cleanName = agentForm.name.trim();
    const cleanHandle = slugifyHandle(agentForm.handle || cleanName);
    const cleanModel = agentForm.model.trim();
    const isCliProvider = PROVIDER_LABELS[agentForm.provider].isCli;
    if (!cleanName) {
      setAgentFormError('Agent name is required.');
      return;
    }
    if (!cleanHandle) {
      setAgentFormError('A valid handle (letters, numbers, hyphen, underscore) is required.');
      return;
    }
    if (!isCliProvider && !cleanModel) {
      setAgentFormError('Enter a real model ID (e.g. claude-sonnet-4-20250514, gpt-4.1, gemini-2.5-pro).');
      return;
    }

    setSavingAgent(true);
    setAgentFormError(null);
    try {
      const payload: SaveAgentRequest = {
        name: cleanName,
        handle: cleanHandle,
        description: agentForm.description.trim(),
        instructions: agentForm.instructions.trim(),
        provider: agentForm.provider,
        model: cleanModel,
        baseUrl: isCliProvider ? undefined : agentForm.baseUrl.trim() || undefined,
        effort: agentForm.effort,
        capabilities: agentForm.capabilities,
        active: agentForm.active,
      };

      if (agentForm.id) {
        const res = await apiFetch<{ agent: AgentConfig }>(API_ROUTES.agentById(agentForm.id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setAgents((prev) => prev.map((a) => (a.id === res.agent.id ? res.agent : a)));
        notify('success', `Agent "${res.agent.name}" updated`);
      } else {
        const res = await apiFetch<{ agent: AgentConfig }>(API_ROUTES.projectAgents(projectId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setAgents((prev) => [...prev, res.agent]);
        notify('success', `Agent "@${res.agent.handle}" created`);
      }

      setAgentForm(null);
      await refreshProjectData();
    } catch (err) {
      setAgentFormError(err instanceof Error ? err.message : 'Failed to save agent.');
    } finally {
      setSavingAgent(false);
    }
  };

  const handleToggleAgentActive = async (agent: AgentConfig) => {
    try {
      const payload: SaveAgentRequest = {
        name: agent.name,
        handle: agent.handle,
        description: agent.description,
        instructions: agent.instructions,
        provider: agent.provider,
        model: agent.model,
        baseUrl: agent.baseUrl,
        effort: agent.effort,
        capabilities: agent.capabilities,
        active: !agent.active,
      };
      const res = await apiFetch<{ agent: AgentConfig }>(API_ROUTES.agentById(agent.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setAgents((prev) => prev.map((a) => (a.id === res.agent.id ? res.agent : a)));
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to toggle agent status.');
    }
  };

  const handleDeleteAgent = async (agentId: string) => {
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.agentById(agentId), { method: 'DELETE' });
      setAgents((prev) => prev.filter((a) => a.id !== agentId));
      setConfirmDeleteAgentId(null);
      notify('info', 'Agent deleted');
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to delete agent.');
    }
  };

  // --- Team CRUD (W13 & W19) ---
  const openCreateTeam = () => {
    setTeamFormError(null);
    setTeamMemberSearch('');
    setTeamForm({
      id: null,
      baseRevision: null,
      baseMemberAgentIds: [],
      baseName: '',
      baseInstructions: '',
      name: '',
      instructions: '',
      memberAgentIds: [],
      conflictServer: null,
    });
  };

  const openEditTeam = (team: Team) => {
    setTeamFormError(null);
    setTeamMemberSearch('');
    setTeamForm({
      id: team.id,
      baseRevision: team.revision,
      baseMemberAgentIds: [...team.memberAgentIds],
      baseName: team.name,
      baseInstructions: team.instructions,
      name: team.name,
      instructions: team.instructions,
      memberAgentIds: [...team.memberAgentIds],
      conflictServer: null,
    });
  };

  const toggleTeamMember = (agentId: string) => {
    setTeamForm((prev) => {
      if (!prev) return null;
      const exists = prev.memberAgentIds.includes(agentId);
      if (exists) {
        return { ...prev, memberAgentIds: prev.memberAgentIds.filter((id) => id !== agentId) };
      }
      return { ...prev, memberAgentIds: [...prev.memberAgentIds, agentId] };
    });
  };

  const handleSaveTeam = async (overrideExpectedRevision?: number) => {
    if (!projectId || !teamForm || savingTeam) return;

    const cleanName = teamForm.name.trim();
    if (!cleanName) {
      setTeamFormError('Team name is required.');
      return;
    }
    if (teamForm.memberAgentIds.length === 0) {
      setTeamFormError('Select at least one agent for this team.');
      return;
    }
    if (teamForm.memberAgentIds.length > MAX_TEAM_AGENTS) {
      setTeamFormError(
        `A saved team cannot exceed ${MAX_TEAM_AGENTS} agents (currently ${teamForm.memberAgentIds.length}).`
      );
      return;
    }

    setSavingTeam(true);
    setTeamFormError(null);
    try {
      const payload: SaveTeamRequest = {
        name: cleanName,
        instructions: teamForm.instructions.trim(),
        memberAgentIds: teamForm.memberAgentIds,
        expectedRevision:
          teamForm.id !== null
            ? overrideExpectedRevision ?? teamForm.baseRevision ?? undefined
            : undefined,
      };

      if (teamForm.id) {
        const res = await apiFetch<{ team: Team }>(API_ROUTES.teamById(teamForm.id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setTeams((prev) => prev.map((t) => (t.id === res.team.id ? res.team : t)));
        setTeamForm(null);
        notify('success', `Saved team "${res.team.name}" (rev ${res.team.revision})`);
      } else {
        const res = await apiFetch<{ team: Team }>(API_ROUTES.projectTeams(projectId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setTeams((prev) => [...prev, res.team]);
        setTeamForm(null);
        notify('success', `Created team "${res.team.name}" (rev ${res.team.revision})`);
      }

      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save team.';
      const isRevisionConflict =
        teamForm.id !== null &&
        (/team_revision_conflict|\b409\b|conflict|revision/i.test(msg));

      if (isRevisionConflict && teamForm.id) {
        const fresh = await loadData();
        const serverTeam = fresh.teams.find((t) => t.id === teamForm.id);
        if (serverTeam) {
          setTeamForm((prev) => (prev ? { ...prev, conflictServer: serverTeam } : null));
          notify('warning', `Team conflict: "${serverTeam.name}" is now at rev ${serverTeam.revision}`);
        } else {
          setTeamFormError('This team was deleted or archived elsewhere. Reloaded team list.');
          setTeamForm(null);
        }
      } else {
        setTeamFormError(msg);
      }
    } finally {
      setSavingTeam(false);
    }
  };

  const handleDeleteTeam = async (teamId: string) => {
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.teamById(teamId), { method: 'DELETE' });
      setTeams((prev) => prev.filter((t) => t.id !== teamId));
      setConfirmDeleteTeamId(null);
      notify('info', 'Saved team deleted');
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to delete team.');
    }
  };

  const duplicateTeamName = useMemo(() => {
    if (!teamForm) return false;
    const norm = teamForm.name.trim().toLowerCase();
    if (!norm) return false;
    return activeTeams.some((t) => t.id !== teamForm.id && t.name.trim().toLowerCase() === norm);
  }, [teamForm, activeTeams]);

  const overAgentLimit = Boolean(teamForm && teamForm.memberAgentIds.length > MAX_TEAM_AGENTS);

  if (!projectId) {
    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--ink-muted)',
          background: 'var(--bg-canvas)',
        }}
      >
        Open a project to configure AI agents and saved teams.
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg-canvas)',
        color: 'var(--ink)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <header
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-surface)',
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
          flexShrink: 0,
        }}
      >
        {/* Tab Switcher */}
        <div
          role="tablist"
          aria-label="Agents and Teams views"
          style={{
            display: 'inline-flex',
            padding: 2,
            borderRadius: 8,
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'agents'}
            onClick={() => setTab('agents')}
            style={{
              padding: '5px 12px',
              borderRadius: 6,
              background: tab === 'agents' ? 'var(--bg-elevated)' : 'transparent',
              color: tab === 'agents' ? 'var(--ink)' : 'var(--ink-muted)',
              fontSize: 12,
              fontWeight: tab === 'agents' ? 600 : 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Bot size={14} />
            AI Agents
            <span style={{ fontSize: 11, opacity: 0.75 }}>{agents.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'teams'}
            onClick={() => setTab('teams')}
            style={{
              padding: '5px 12px',
              borderRadius: 6,
              background: tab === 'teams' ? 'var(--bg-elevated)' : 'transparent',
              color: tab === 'teams' ? 'var(--ink)' : 'var(--ink-muted)',
              fontSize: 12,
              fontWeight: tab === 'teams' ? 600 : 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Users size={14} />
            Saved Teams
            <span style={{ fontSize: 11, opacity: 0.75 }}>{activeTeams.length}</span>
          </button>
        </div>

        {/* Search */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 9px',
            borderRadius: 7,
            border: '1px solid var(--border)',
            background: 'var(--bg-input)',
            minWidth: 180,
            flex: '0 1 250px',
            marginLeft: 'auto',
          }}
        >
          <Search size={13} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={tab === 'agents' ? 'Search agents…' : 'Search teams…'}
            aria-label="Search agents or teams"
            style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontSize: 12 }}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              style={{ color: 'var(--ink-faint)', display: 'flex' }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            void loadData();
            void refreshProviders();
          }}
          disabled={loading}
          className="btn btn-secondary btn-sm"
        >
          <RefreshCw size={12} />
          Refresh
        </button>

        {tab === 'agents' ? (
          <button type="button" onClick={openCreateAgent} className="btn btn-primary btn-sm">
            <Plus size={14} />
            New Agent
          </button>
        ) : (
          <button type="button" onClick={openCreateTeam} className="btn btn-primary btn-sm">
            <Plus size={14} />
            New Team
          </button>
        )}
      </header>

      {error && (
        <div
          role="alert"
          style={{
            margin: '12px 16px 0',
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--crimson-soft)',
            border: '1px solid var(--crimson-border)',
            color: 'var(--crimson)',
            fontSize: 12,
          }}
        >
          {error}
        </div>
      )}

      {/* Main Content */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
        <div style={{ maxWidth: 920, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {tab === 'agents' ? (
            agents.length === 0 && !loading ? (
              <div
                style={{
                  padding: 40,
                  textAlign: 'center',
                  borderRadius: 10,
                  border: '1px dashed var(--border)',
                  background: 'var(--bg-surface)',
                  color: 'var(--ink-muted)',
                }}
              >
                <Bot size={28} style={{ color: 'var(--ink-faint)', marginBottom: 10 }} />
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', marginBottom: 6 }}>
                  No AI agents configured in this project
                </div>
                <div style={{ fontSize: 12, maxWidth: 440, margin: '0 auto 14px', lineHeight: 1.5 }}>
                  Create an agent powered by a local CLI (Codex, Antigravity, Claude Code, OpenCode — no API key needed) or a BYOK API provider, then address it with <code className="mono">@handle</code> in any room.
                </div>
                <button type="button" onClick={openCreateAgent} className="btn btn-primary btn-sm">
                  <Plus size={14} />
                  Create first agent
                </button>
              </div>
            ) : filteredAgents.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-faint)', fontSize: 12 }}>
                No agents match "{searchQuery}".
              </div>
            ) : (
              filteredAgents.map((agent) => {
                const readiness = getProviderReadiness(agent.provider);
                const confirmingDelete = confirmDeleteAgentId === agent.id;
                return (
                  <article
                    key={agent.id}
                    style={{
                      padding: 15,
                      borderRadius: 10,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                      opacity: agent.active ? 1 : 0.68,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 14, fontWeight: 650 }}>{agent.name}</span>
                          <code className="mono" style={{ fontSize: 12, color: 'var(--accent)' }}>
                            @{agent.handle}
                          </code>
                          <span
                            style={{
                              padding: '2px 7px',
                              borderRadius: 999,
                              background: 'var(--sky-soft)',
                              border: '1px solid var(--sky-border)',
                              color: 'var(--sky)',
                              fontSize: 11,
                              fontWeight: 600,
                            }}
                          >
                            {PROVIDER_LABELS[agent.provider]?.label ?? agent.provider}
                          </span>
                          {(() => {
                            const modelDisplay = getAgentModelDisplay(agent);
                            return (
                              <code
                                className="mono"
                                style={{
                                  padding: '2px 7px',
                                  borderRadius: 999,
                                  background: 'var(--bg-elevated)',
                                  border: '1px solid var(--border-subtle)',
                                  fontSize: 11,
                                  color: modelDisplay.isExplicit
                                    ? 'var(--ink-secondary)'
                                    : 'var(--ink-muted)',
                                }}
                              >
                                {modelDisplay.label}
                              </code>
                            );
                          })()}
                          <span
                            style={{
                              padding: '2px 7px',
                              borderRadius: 999,
                              background: 'var(--bg-elevated)',
                              color: 'var(--ink-muted)',
                              fontSize: 11,
                            }}
                          >
                            {EFFORT_LABELS[agent.effort]}
                          </span>
                          <span style={{ fontSize: 10, color: 'var(--ink-faint)' }} className="mono">
                            v{agent.version}
                          </span>
                        </div>
                        {readiness.isCli && readiness.ready && (
                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              fontSize: 11,
                              color: 'var(--emerald)',
                            }}
                          >
                            <CheckCircle2 size={12} style={{ flexShrink: 0 }} />
                            <span>{readiness.detail}</span>
                          </div>
                        )}
                        {agent.description && (
                          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{agent.description}</div>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 11,
                            color: agent.active ? 'var(--emerald)' : 'var(--ink-faint)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={agent.active}
                            onChange={() => void handleToggleAgentActive(agent)}
                          />
                          {agent.active ? 'Active' : 'Paused'}
                        </label>
                        <button
                          type="button"
                          onClick={() => openEditAgent(agent)}
                          className="btn btn-secondary btn-xs"
                        >
                          <Edit3 size={12} />
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteAgentId(confirmingDelete ? null : agent.id)}
                          aria-label={`Delete agent ${agent.name}`}
                          className="btn btn-ghost btn-xs"
                          style={{ color: 'var(--crimson)' }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {/* Capabilities */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {(
                        [
                          ['read', 'Read files'],
                          ['proposeEdit', 'Propose edits'],
                          ['runCommand', 'Propose commands'],
                          ['askQuestion', 'Ask questions'],
                        ] as const
                      ).map(([capKey, label]) => {
                        const on = agent.capabilities[capKey];
                        return (
                          <span
                            key={capKey}
                            style={{
                              padding: '2px 8px',
                              borderRadius: 999,
                              fontSize: 11,
                              background: on ? 'var(--emerald-soft)' : 'var(--bg-canvas)',
                              border: `1px solid ${on ? 'var(--emerald-border)' : 'var(--border-subtle)'}`,
                              color: on ? 'var(--emerald)' : 'var(--ink-faint)',
                            }}
                          >
                            {on ? '✓ ' : '✕ '}
                            {label}
                          </span>
                        );
                      })}
                    </div>

                    {!readiness.ready && !readiness.scanning && (
                      <div
                        style={{
                          padding: '8px 10px',
                          borderRadius: 7,
                          background: 'var(--amber-soft)',
                          border: '1px solid var(--amber-border)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          flexWrap: 'wrap',
                          fontSize: 12,
                          color: 'var(--amber)',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <AlertTriangle size={14} />
                          {readiness.detail}
                        </span>
                        <button
                          type="button"
                          onClick={() => setView('settings')}
                          style={{
                            padding: '3px 9px',
                            borderRadius: 6,
                            border: '1px solid var(--amber-border)',
                            background: 'var(--bg-surface)',
                            color: 'var(--ink)',
                            fontSize: 11,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <Settings size={11} />
                          Settings → Providers
                        </button>
                      </div>
                    )}

                    {confirmingDelete && (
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
                          Delete agent <strong>@{agent.handle}</strong>?
                        </span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => void handleDeleteAgent(agent.id)}
                            className="btn btn-danger btn-xs"
                          >
                            Confirm delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteAgentId(null)}
                            className="btn btn-secondary btn-xs"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })
            )
          ) : (
            /* Saved Teams Tab (W13) */
            activeTeams.length === 0 && !loading ? (
              <div
                style={{
                  padding: 40,
                  textAlign: 'center',
                  borderRadius: 10,
                  border: '1px dashed var(--border)',
                  background: 'var(--bg-surface)',
                  color: 'var(--ink-muted)',
                }}
              >
                <Users size={28} style={{ color: 'var(--ink-faint)', marginBottom: 10 }} />
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', marginBottom: 6 }}>
                  No saved agent teams yet
                </div>
                <div style={{ fontSize: 12, maxWidth: 440, margin: '0 auto 14px', lineHeight: 1.5 }}>
                  Group up to 32 project agents into a versioned team so you can summon the whole roster in any eligible room with a single <code className="mono">@Team</code> mention.
                </div>
                <button type="button" onClick={openCreateTeam} className="btn btn-primary btn-sm">
                  <Plus size={14} />
                  Create first team
                </button>
              </div>
            ) : filteredTeams.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-faint)', fontSize: 12 }}>
                No saved teams match "{searchQuery}".
              </div>
            ) : (
              filteredTeams.map((team) => {
                const confirmingDelete = confirmDeleteTeamId === team.id;
                return (
                  <article
                    key={team.id}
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
                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 15, fontWeight: 650 }}>{team.name}</span>
                          <span
                            className="mono"
                            style={{
                              padding: '2px 7px',
                              borderRadius: 999,
                              background: 'var(--accent-soft)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                              fontSize: 11,
                              fontWeight: 600,
                            }}
                          >
                            rev {team.revision}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                            {team.memberAgentIds.length} / {MAX_TEAM_AGENTS} agents
                          </span>
                        </div>
                        {team.instructions && (
                          <div style={{ fontSize: 12, color: 'var(--ink-muted)', whiteSpace: 'pre-wrap' }}>
                            {team.instructions}
                          </div>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button
                          type="button"
                          onClick={() => openEditTeam(team)}
                          className="btn btn-secondary btn-xs"
                        >
                          <Edit3 size={12} />
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteTeamId(confirmingDelete ? null : team.id)}
                          aria-label={`Delete team ${team.name}`}
                          className="btn btn-ghost btn-xs"
                          style={{ color: 'var(--crimson)' }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {team.memberAgentIds.map((agentId) => {
                        const ag = agentById.get(agentId);
                        return (
                          <span
                            key={agentId}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              padding: '3px 9px',
                              borderRadius: 999,
                              background: ag ? 'var(--bg-elevated)' : 'var(--amber-soft)',
                              border: `1px solid ${ag ? 'var(--border)' : 'var(--amber-border)'}`,
                              color: ag ? 'var(--ink)' : 'var(--amber)',
                              fontSize: 11,
                            }}
                          >
                            <Bot size={11} />
                            {ag ? (
                              <>
                                <span>{ag.name}</span>
                                <code className="mono" style={{ color: 'var(--ink-muted)', fontSize: 10 }}>
                                  @{ag.handle}
                                </code>
                                {!ag.active && <span style={{ color: 'var(--amber)' }}>(paused)</span>}
                              </>
                            ) : (
                              <span>Unavailable agent ({agentId.slice(0, 6)})</span>
                            )}
                          </span>
                        );
                      })}
                    </div>

                    {confirmingDelete && (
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
                          Delete saved team <strong>{team.name}</strong>? Historical message recipients remain unchanged.
                        </span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTeam(team.id)}
                            className="btn btn-danger btn-xs"
                          >
                            Confirm delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteTeamId(null)}
                            className="btn btn-secondary btn-xs"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })
            )
          )}
        </div>
      </div>

      {/* Create / Edit Agent Modal */}
      {agentForm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="agent-modal-title"
          onClick={() => setAgentForm(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--bg-overlay)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 60,
          }}
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveAgent(e)}
            style={{
              width: '100%',
              maxWidth: 560,
              maxHeight: 'calc(100vh - 32px)',
              overflowY: 'auto',
              borderRadius: 12,
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              padding: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 13,
              boxShadow: 'var(--shadow-lg)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span
                id="agent-modal-title"
                style={{ fontSize: 15, fontWeight: 650, display: 'inline-flex', alignItems: 'center', gap: 8 }}
              >
                <Bot size={16} style={{ color: 'var(--accent)' }} />
                {agentForm.id ? 'Edit AI Agent' : 'New AI Agent'}
              </span>
              <button
                type="button"
                onClick={() => setAgentForm(null)}
                aria-label="Close agent dialog"
                style={{ color: 'var(--ink-muted)', padding: 4 }}
              >
                <X size={16} />
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>Name</span>
                <input
                  required
                  autoFocus
                  value={agentForm.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    setAgentForm((prev) =>
                      prev
                        ? {
                            ...prev,
                            name,
                            handle: prev.handleTouched ? prev.handle : slugifyHandle(name),
                          }
                        : null
                    );
                  }}
                  placeholder="e.g. Reviewer"
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-input)',
                  }}
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>Handle (@mention)</span>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-input)',
                    padding: '0 10px',
                  }}
                >
                  <span style={{ color: 'var(--ink-faint)' }}>@</span>
                  <input
                    required
                    value={agentForm.handle}
                    onChange={(e) =>
                      setAgentForm((prev) =>
                        prev ? { ...prev, handle: slugifyHandle(e.target.value), handleTouched: true } : null
                      )
                    }
                    placeholder="reviewer"
                    className="mono"
                    style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', padding: '7px 4px' }}
                  />
                </div>
              </label>
            </div>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ fontWeight: 600 }}>Description</span>
              <input
                value={agentForm.description}
                onChange={(e) => setAgentForm((prev) => (prev ? { ...prev, description: e.target.value } : null))}
                placeholder="Short summary of this agent's role"
                style={{
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-input)',
                }}
              />
            </label>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>Provider</span>
                <select
                  value={agentForm.provider}
                  onChange={(e) => {
                    const provider = e.target.value as ProviderKind;
                    const nextIsCli = isCliProvider(provider);
                    const nextSavedDefault = (providerMetaMap.get(provider)?.defaultModel ?? '').trim();
                    const discoveredForNext = providerModels[provider]?.models ?? [];
                    const nextDefaultModel =
                      (nextSavedDefault !== '' &&
                        discoveredForNext.some((m) => m.id === nextSavedDefault)) ||
                      isModelCompatibleWithProvider(provider, nextSavedDefault)
                        ? nextSavedDefault
                        : '';
                    setAgentForm((prev) => {
                      if (!prev || prev.provider === provider) return prev;
                      return {
                        ...prev,
                        provider,
                        baseUrl: nextIsCli ? '' : prev.baseUrl,
                        model: nextDefaultModel,
                      };
                    });
                  }}
                  style={{
                    padding: '7px 9px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-input)',
                  }}
                >
                  <optgroup label="Local CLI Agents (No API Key)">
                    <option value="codex-cli">Codex CLI</option>
                    <option value="agy-cli">Antigravity CLI (agy)</option>
                    <option value="claude-cli">Claude Code CLI</option>
                    <option value="opencode-cli">OpenCode CLI</option>
                  </optgroup>
                  <optgroup label="API Key Providers (BYOK)">
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                    <option value="gemini">Google Gemini</option>
                    <option value="openai-compatible">OpenAI-Compatible (Ollama / Proxy)</option>
                  </optgroup>
                </select>
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>Reasoning Effort</span>
                <select
                  value={agentForm.effort}
                  onChange={(e) =>
                    setAgentForm((prev) => (prev ? { ...prev, effort: e.target.value as EffortLevel } : null))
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
              const readiness = getProviderReadiness(agentForm.provider);
              const providerInfo = PROVIDER_LABELS[agentForm.provider];
              if (providerInfo.isCli) {
                const pillBg = readiness.ready
                  ? 'var(--emerald-soft)'
                  : readiness.scanning
                    ? 'var(--bg-elevated)'
                    : 'var(--amber-soft)';
                const pillBorder = readiness.ready
                  ? 'var(--emerald-border)'
                  : readiness.scanning
                    ? 'var(--border)'
                    : 'var(--amber-border)';
                const pillColor = readiness.ready
                  ? 'var(--emerald)'
                  : readiness.scanning
                    ? 'var(--ink-muted)'
                    : 'var(--amber)';

                return (
                  <div
                    role="status"
                    style={{
                      padding: '8px 11px',
                      borderRadius: 8,
                      background: pillBg,
                      border: `1px solid ${pillBorder}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      fontSize: 11.5,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        color: pillColor,
                        fontWeight: 600,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {readiness.ready ? (
                          <CheckCircle2 size={13} style={{ flexShrink: 0 }} />
                        ) : readiness.scanning ? (
                          <Terminal size={13} style={{ flexShrink: 0 }} />
                        ) : (
                          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                        )}
                        <span>
                          {readiness.ready
                            ? `Detected locally${readiness.version ? ` (${readiness.version})` : ''} · Ready · Local CLI (no API key)`
                            : readiness.detail}
                        </span>
                      </span>
                      {!readiness.ready && !readiness.scanning && (
                        <button
                          type="button"
                          onClick={() => {
                            setAgentForm(null);
                            setView('settings');
                          }}
                          style={{
                            padding: '3px 8px',
                            borderRadius: 5,
                            border: '1px solid var(--amber-border)',
                            background: 'var(--bg-surface)',
                            color: 'var(--ink)',
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          Check in Settings →
                        </button>
                      )}
                    </div>
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'flex-start',
                        gap: 5,
                        color: 'var(--ink-muted)',
                        fontSize: 11,
                        lineHeight: 1.45,
                      }}
                    >
                      <Terminal size={11} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>
                        Uses your local CLI login — no API key required. {getProviderApprovalNote(agentForm.provider)}
                      </span>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  role="status"
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    background: readiness.ready ? 'var(--emerald-soft)' : 'var(--amber-soft)',
                    border: `1px solid ${readiness.ready ? 'var(--emerald-border)' : 'var(--amber-border)'}`,
                    color: readiness.ready ? 'var(--emerald)' : 'var(--amber)',
                    fontSize: 11,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span>{readiness.detail}</span>
                  {!readiness.ready && (
                    <button
                      type="button"
                      onClick={() => {
                        setAgentForm(null);
                        setView('settings');
                      }}
                      style={{
                        padding: '3px 8px',
                        borderRadius: 5,
                        border: '1px solid var(--amber-border)',
                        background: 'var(--bg-surface)',
                        color: 'var(--ink)',
                        fontSize: 11,
                        fontWeight: 600,
                      }}
                    >
                      Configure in Settings →
                    </button>
                  )}
                </div>
              );
            })()}

            {(() => {
              const isCli = PROVIDER_LABELS[agentForm.provider].isCli;
              const modelsResult = providerModels[agentForm.provider];
              const discoveredModels = modelsResult?.models ?? [];
              const isLoadingModels = Boolean(loadingModels[agentForm.provider]);
              const modelBadge = getModelBadgeInfo(modelsResult, isLoadingModels);
              const trimmedModel = agentForm.model.trim();
              const matchedModel = discoveredModels.find((m) => m.id.trim() === trimmedModel);
              const selectValue = !trimmedModel
                ? ''
                : matchedModel
                  ? trimmedModel
                  : CUSTOM_MODEL_SENTINEL;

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
                      {isCli ? 'Model (optional)' : 'Model ID'}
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

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <select
                      value={selectValue}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        if (nextVal === CUSTOM_MODEL_SENTINEL) return;
                        setAgentForm((prev) => (prev ? { ...prev, model: nextVal } : null));
                      }}
                      aria-label="Select model"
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
                        {isCli ? 'CLI Default (auto)' : 'Select a discovered model…'}
                      </option>
                      {renderGroupedModelOptions(discoveredModels)}
                      {selectValue === CUSTOM_MODEL_SENTINEL && (
                        <option value={CUSTOM_MODEL_SENTINEL}>
                          Custom: {trimmedModel}
                        </option>
                      )}
                    </select>

                    <button
                      type="button"
                      disabled={isLoadingModels}
                      onClick={() => void fetchFormModels(agentForm.provider, true)}
                      aria-label="Refresh models"
                      title="Refresh discovered models"
                      className="btn btn-secondary btn-xs"
                      style={{ height: 32, padding: '0 10px', flexShrink: 0 }}
                    >
                      <RefreshCw
                        size={12}
                        className={isLoadingModels ? 'spin' : undefined}
                      />
                      {isLoadingModels ? 'Refreshing…' : 'Refresh'}
                    </button>
                  </div>

                  <input
                    required={!isCli}
                    value={agentForm.model}
                    onChange={(e) =>
                      setAgentForm((prev) => (prev ? { ...prev, model: e.target.value } : null))
                    }
                    placeholder={PROVIDER_LABELS[agentForm.provider].modelPlaceholder}
                    aria-label={isCli ? 'Custom model ID (optional)' : 'Custom model ID'}
                    className="mono"
                    style={{
                      width: '100%',
                      padding: '7px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-input)',
                      color: 'var(--ink)',
                      fontSize: 12,
                    }}
                  />

                  {(matchedModel?.description || modelsResult?.error) && (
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
                      {matchedModel?.description || modelsResult?.error}
                    </div>
                  )}
                </div>
              );
            })()}

            {!PROVIDER_LABELS[agentForm.provider].isCli && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>Custom Base URL (optional)</span>
                <input
                  value={agentForm.baseUrl}
                  onChange={(e) => setAgentForm((prev) => (prev ? { ...prev, baseUrl: e.target.value } : null))}
                  placeholder="e.g. http://127.0.0.1:11434/v1"
                  className="mono"
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-input)',
                  }}
                />
              </label>
            )}

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ fontWeight: 600 }}>System Instructions</span>
              <textarea
                rows={4}
                value={agentForm.instructions}
                onChange={(e) => setAgentForm((prev) => (prev ? { ...prev, instructions: e.target.value } : null))}
                placeholder="Tell this agent how to inspect code, propose changes, and collaborate…"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-input)',
                  resize: 'vertical',
                }}
              />
            </label>

            {/* Explicit Capability Checkboxes */}
            <fieldset
              style={{
                margin: 0,
                padding: 12,
                borderRadius: 8,
                border: '1px solid var(--border)',
                background: 'var(--bg-canvas)',
              }}
            >
              <legend style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-muted)', padding: '0 6px' }}>
                <Shield size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                Capabilities &amp; Approval Behavior
              </legend>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, fontSize: 12 }}>
                {(
                  [
                    ['read', 'Read files'],
                    ['proposeEdit', 'Propose edits'],
                    ['runCommand', 'Propose commands'],
                    ['askQuestion', 'Ask questions'],
                  ] as const
                ).map(([capKey, label]) => (
                  <label key={capKey} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={agentForm.capabilities[capKey]}
                      onChange={(e) =>
                        setAgentForm((prev) =>
                          prev
                            ? {
                                ...prev,
                                capabilities: { ...prev.capabilities, [capKey]: e.target.checked },
                              }
                            : null
                        )
                      }
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
              <p
                style={{
                  margin: '9px 0 0',
                  paddingTop: 8,
                  borderTop: '1px solid var(--border-subtle)',
                  fontSize: 11,
                  color: 'var(--ink-muted)',
                  lineHeight: 1.45,
                }}
              >
                {getProviderApprovalNote(agentForm.provider)}
              </p>
            </fieldset>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={agentForm.active}
                onChange={(e) => setAgentForm((prev) => (prev ? { ...prev, active: e.target.checked } : null))}
              />
              <span>Agent is active and eligible for mentions</span>
            </label>

            {agentFormError && (
              <div
                role="alert"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  background: 'var(--crimson-soft)',
                  border: '1px solid var(--crimson-border)',
                  color: 'var(--crimson)',
                  fontSize: 12,
                }}
              >
                {agentFormError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" onClick={() => setAgentForm(null)} className="btn btn-secondary btn-sm">
                Cancel
              </button>
              <button type="submit" disabled={savingAgent} className="btn btn-primary btn-sm">
                <Save size={13} />
                {savingAgent ? 'Saving…' : agentForm.id ? 'Save Agent' : 'Create Agent'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create / Edit Saved Team Modal (W13 & W19) */}
      {teamForm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="team-modal-title"
          onClick={() => setTeamForm(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--bg-overlay)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 60,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: 600,
              maxHeight: 'calc(100vh - 32px)',
              overflowY: 'auto',
              borderRadius: 12,
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              padding: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 13,
              boxShadow: 'var(--shadow-lg)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span
                id="team-modal-title"
                style={{ fontSize: 15, fontWeight: 650, display: 'inline-flex', alignItems: 'center', gap: 8 }}
              >
                <Users size={16} style={{ color: 'var(--accent)' }} />
                {teamForm.id ? `Edit Team (rev ${teamForm.baseRevision})` : 'New Saved Team'}
              </span>
              <button
                type="button"
                onClick={() => setTeamForm(null)}
                aria-label="Close team dialog"
                style={{ color: 'var(--ink-muted)', padding: 4 }}
              >
                <X size={16} />
              </button>
            </div>

            {/* W19 Conflict Banner (409 team_revision_conflict) */}
            {teamForm.conflictServer && (() => {
              const prevSet = new Set(teamForm.baseMemberAgentIds);
              const currSet = new Set(teamForm.conflictServer.memberAgentIds);
              const removedIds = teamForm.baseMemberAgentIds.filter((id) => !currSet.has(id));
              const addedIds = teamForm.conflictServer.memberAgentIds.filter((id) => !prevSet.has(id));

              return (
                <div
                  role="alert"
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    background: 'var(--amber-soft)',
                    border: '1px solid var(--amber-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--amber)', fontWeight: 650, fontSize: 12 }}>
                    <AlertTriangle size={15} />
                    <span>
                      Team revision conflict (409): this team was updated to rev {teamForm.conflictServer.revision} while you were editing rev {teamForm.baseRevision}.
                    </span>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10, fontSize: 12 }}>
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 7,
                        background: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ fontSize: 11, fontWeight: 650, color: 'var(--ink-muted)' }}>
                        Previous roster (rev {teamForm.baseRevision})
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                        {teamForm.baseMemberAgentIds.map((id) => {
                          const removed = removedIds.includes(id);
                          const ag = agentById.get(id);
                          return (
                            <span
                              key={id}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 999,
                                fontSize: 11,
                                background: removed ? 'var(--crimson-soft)' : 'var(--bg-elevated)',
                                color: removed ? 'var(--crimson)' : 'var(--ink)',
                                textDecoration: removed ? 'line-through' : 'none',
                              }}
                            >
                              {ag ? ag.name : id.slice(0, 6)}
                              {removed ? ' (removed)' : ''}
                            </span>
                          );
                        })}
                      </div>
                    </div>

                    <div
                      style={{
                        padding: 10,
                        borderRadius: 7,
                        background: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ fontSize: 11, fontWeight: 650, color: 'var(--sky)' }}>
                        Current server roster (rev {teamForm.conflictServer.revision})
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                        {teamForm.conflictServer.memberAgentIds.map((id) => {
                          const added = addedIds.includes(id);
                          const ag = agentById.get(id);
                          return (
                            <span
                              key={id}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 999,
                                fontSize: 11,
                                background: added ? 'var(--emerald-soft)' : 'var(--bg-elevated)',
                                color: added ? 'var(--emerald)' : 'var(--ink)',
                              }}
                            >
                              {ag ? ag.name : id.slice(0, 6)}
                              {added ? ' (added)' : ''}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => {
                        const srv = teamForm.conflictServer!;
                        setTeamForm({
                          id: srv.id,
                          baseRevision: srv.revision,
                          baseMemberAgentIds: [...srv.memberAgentIds],
                          baseName: srv.name,
                          baseInstructions: srv.instructions,
                          name: srv.name,
                          instructions: srv.instructions,
                          memberAgentIds: [...srv.memberAgentIds],
                          conflictServer: null,
                        });
                      }}
                      className="btn btn-secondary btn-xs"
                    >
                      Reload latest (rev {teamForm.conflictServer.revision})
                    </button>
                    <button
                      type="button"
                      disabled={savingTeam || overAgentLimit}
                      onClick={() => void handleSaveTeam(teamForm.conflictServer!.revision)}
                      className="btn btn-primary btn-xs"
                    >
                      Save my draft over rev {teamForm.conflictServer.revision}
                    </button>
                  </div>
                </div>
              );
            })()}

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ fontWeight: 600 }}>Team Name</span>
              <input
                autoFocus
                value={teamForm.name}
                onChange={(e) => setTeamForm((prev) => (prev ? { ...prev, name: e.target.value } : null))}
                placeholder="e.g. Review, Frontend, Release"
                style={{
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-input)',
                }}
              />
              {duplicateTeamName && (
                <span style={{ fontSize: 11, color: 'var(--amber)' }}>
                  Another active team already uses this name.
                </span>
              )}
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ fontWeight: 600 }}>Shared Team Instructions</span>
              <textarea
                rows={3}
                value={teamForm.instructions}
                onChange={(e) => setTeamForm((prev) => (prev ? { ...prev, instructions: e.target.value } : null))}
                placeholder="Shared guidance delivered when addressing this team…"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-input)',
                  resize: 'vertical',
                }}
              />
            </label>

            {/* Member Selection */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>Member Agents</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: overAgentLimit ? 'var(--crimson)' : 'var(--ink-muted)',
                    fontWeight: overAgentLimit ? 700 : 500,
                  }}
                >
                  {teamForm.memberAgentIds.length} / {MAX_TEAM_AGENTS} max
                </span>
              </div>

              {overAgentLimit && (
                <div
                  role="alert"
                  style={{
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: 'var(--crimson-soft)',
                    border: '1px solid var(--crimson-border)',
                    color: 'var(--crimson)',
                    fontSize: 12,
                  }}
                >
                  A saved team can contain at most {MAX_TEAM_AGENTS} agents. Remove{' '}
                  {teamForm.memberAgentIds.length - MAX_TEAM_AGENTS} agent(s) to continue.
                </div>
              )}

              {/* Selected chips */}
              {teamForm.memberAgentIds.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {teamForm.memberAgentIds.map((id) => {
                    const ag = agentById.get(id);
                    return (
                      <span
                        key={id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          padding: '3px 8px',
                          borderRadius: 999,
                          background: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          color: 'var(--accent)',
                          fontSize: 11,
                          fontWeight: 500,
                        }}
                      >
                        <span>{ag ? `${ag.name} (@${ag.handle})` : id.slice(0, 8)}</span>
                        <button
                          type="button"
                          onClick={() => toggleTeamMember(id)}
                          aria-label={`Remove ${ag?.name || id}`}
                          style={{ color: 'inherit', display: 'flex' }}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {agents.length === 0 ? (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    border: '1px dashed var(--border)',
                    background: 'var(--bg-canvas)',
                    fontSize: 12,
                    color: 'var(--ink-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span>Create at least one AI agent before building a team.</span>
                  <button
                    type="button"
                    onClick={() => {
                      setTeamForm(null);
                      setTab('agents');
                      openCreateAgent();
                    }}
                    className="btn btn-secondary btn-xs"
                  >
                    + New Agent
                  </button>
                </div>
              ) : (
                <>
                  <input
                    value={teamMemberSearch}
                    onChange={(e) => setTeamMemberSearch(e.target.value)}
                    placeholder="Filter project agents…"
                    aria-label="Filter agents to add to team"
                    style={{
                      padding: '6px 9px',
                      borderRadius: 6,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-input)',
                      fontSize: 12,
                    }}
                  />
                  <div
                    style={{
                      maxHeight: 190,
                      overflowY: 'auto',
                      borderRadius: 8,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-canvas)',
                      padding: 6,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    {agents
                      .filter((a) => {
                        const q = teamMemberSearch.trim().toLowerCase();
                        if (!q) return true;
                        return a.name.toLowerCase().includes(q) || a.handle.toLowerCase().includes(q);
                      })
                      .map((agent) => {
                        const selected = teamForm.memberAgentIds.includes(agent.id);
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            onClick={() => toggleTeamMember(agent.id)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              padding: '6px 9px',
                              borderRadius: 6,
                              background: selected ? 'var(--accent-soft)' : 'transparent',
                              border: `1px solid ${selected ? 'var(--accent-border)' : 'transparent'}`,
                              textAlign: 'left',
                              fontSize: 12,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                              <span
                                style={{
                                  width: 16,
                                  height: 16,
                                  borderRadius: 4,
                                  border: `1px solid ${selected ? 'var(--accent)' : 'var(--border-strong)'}`,
                                  background: selected ? 'var(--accent-solid)' : 'transparent',
                                  color: '#fff',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                              >
                                {selected && <Check size={11} />}
                              </span>
                              <span style={{ fontWeight: 600 }}>{agent.name}</span>
                              <code className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                                @{agent.handle}
                              </code>
                            </div>
                            <code className="mono" style={{ fontSize: 10, color: 'var(--ink-faint)' }}>
                              {getAgentModelDisplay(agent).label}
                            </code>
                          </button>
                        );
                      })}
                  </div>
                </>
              )}
            </div>

            {teamFormError && (
              <div
                role="alert"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  background: 'var(--crimson-soft)',
                  border: '1px solid var(--crimson-border)',
                  color: 'var(--crimson)',
                  fontSize: 12,
                }}
              >
                {teamFormError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" onClick={() => setTeamForm(null)} className="btn btn-secondary btn-sm">
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  savingTeam ||
                  !teamForm.name.trim() ||
                  teamForm.memberAgentIds.length === 0 ||
                  overAgentLimit
                }
                onClick={() => void handleSaveTeam()}
                className="btn btn-primary btn-sm"
              >
                <Save size={13} />
                {savingTeam ? 'Saving…' : teamForm.id ? 'Save Team' : 'Create Team'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
