import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  AtSign,
  Bot,
  Check,
  ChevronDown,
  Cpu,
  Gauge,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { API_ROUTES, type SaveAgentRequest } from '../../../shared/api-contract';
import {
  isCliProvider,
  type AgentConfig,
  type EffortLevel,
  type ID,
  type ProviderKind,
  type Room,
  type RoomMember,
  type Team,
  type TeamSelectionRef,
} from '../../../shared/contracts';
import type {
  CliBinaryProbe,
  CliToolProbe,
  ModelSourceKind,
  ProviderModelOption,
} from '../../../shared/ipc';

type LocalCliProviderKind = 'agy-cli' | 'opencode-cli' | 'codex-cli' | 'claude-cli';
type CliProbeKey = 'agy' | 'opencode' | 'codex' | 'claude';

interface LocalCliDefinition {
  provider: LocalCliProviderKind;
  probeKey: CliProbeKey;
  binary: string;
  loginCommand: string;
  defaultName: string;
  defaultHandle: string;
  defaultDescription: string;
  shortLabel: string;
  modelPlaceholder: string;
}

const DEFAULT_CLI_INSTRUCTIONS =
  'Be concise, inspect files before changing them, and verify edits carefully.';

const LOCAL_CLI_DEFINITIONS: readonly LocalCliDefinition[] = [
  {
    provider: 'agy-cli',
    probeKey: 'agy',
    binary: 'agy',
    loginCommand: 'agy login',
    defaultName: 'Antigravity (agy)',
    defaultHandle: 'agy',
    defaultDescription: 'Local Antigravity CLI agent (BYOS)',
    shortLabel: 'agy',
    modelPlaceholder: 'gemini-4-hydrogen-high',
  },
  {
    provider: 'opencode-cli',
    probeKey: 'opencode',
    binary: 'opencode',
    loginCommand: 'opencode auth login',
    defaultName: 'OpenCode',
    defaultHandle: 'opencode',
    defaultDescription: 'Local OpenCode CLI agent (BYOS)',
    shortLabel: 'opencode',
    modelPlaceholder: 'google/gemini-2.5-pro',
  },
  {
    provider: 'codex-cli',
    probeKey: 'codex',
    binary: 'codex',
    loginCommand: 'codex login',
    defaultName: 'Codex CLI',
    defaultHandle: 'codex',
    defaultDescription: 'Local Codex CLI agent (BYOS)',
    shortLabel: 'codex',
    modelPlaceholder: 'gpt-5-codex',
  },
  {
    provider: 'claude-cli',
    probeKey: 'claude',
    binary: 'claude',
    loginCommand: 'claude login',
    defaultName: 'Claude Code',
    defaultHandle: 'claude',
    defaultDescription: 'Local Claude Code CLI agent (BYOS)',
    shortLabel: 'claude',
    modelPlaceholder: 'claude-sonnet-4-6',
  },
] as const;

const PROVIDER_SHORT_LABELS: Record<ProviderKind, string> = {
  'agy-cli': 'Antigravity CLI',
  'opencode-cli': 'OpenCode CLI',
  'codex-cli': 'Codex CLI',
  'claude-cli': 'Claude Code',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  'openai-compatible': 'OpenAI-Compat',
};

const PROVIDER_MODEL_TITLES: Record<ProviderKind, string> = {
  'claude-cli': 'Claude Code Models',
  'opencode-cli': 'OpenCode Models',
  'agy-cli': 'Antigravity Models',
  'codex-cli': 'Codex Models',
  anthropic: 'Anthropic Models',
  openai: 'OpenAI Models',
  gemini: 'Gemini Models',
  'openai-compatible': 'OpenAI-Compatible Models',
};

const MODEL_SOURCE_BADGE: Record<ModelSourceKind, { label: string; className: string }> = {
  'cli-live': { label: 'Live CLI', className: 'badge badge-emerald' },
  'cli-catalog': { label: 'CLI Catalog', className: 'badge badge-muted' },
  'api-live': { label: 'Live API', className: 'badge badge-emerald' },
  'api-catalog': { label: 'Catalog', className: 'badge badge-muted' },
};

const MODEL_PLACEHOLDERS: Record<ProviderKind, string> = {
  'agy-cli': 'gemini-4-neon',
  'opencode-cli': 'google/gemini-2.5-pro',
  'codex-cli': 'gpt-5.3-codex',
  'claude-cli': 'claude-sonnet-4-6',
  anthropic: 'claude-sonnet-4-20250514',
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-pro',
  'openai-compatible': 'qwen2.5-coder:14b',
};

const EFFORT_OPTIONS: readonly {
  value: EffortLevel;
  shortLabel: string;
  label: string;
  description: string;
}[] = [
  { value: 'low', shortLabel: 'Low', label: 'Low', description: 'Fast, concise reasoning' },
  { value: 'medium', shortLabel: 'Med', label: 'Medium', description: 'Balanced speed & depth' },
  { value: 'high', shortLabel: 'High', label: 'High', description: 'Deep reasoning (default)' },
  { value: 'xhigh', shortLabel: 'XHigh', label: 'Extra High', description: 'Maximum reasoning depth' },
] as const;

const EFFORT_SHORT_MAP: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
};

const OPENCODE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)+$/;
const UNSAFE_SHELL_CHAR_RE = /[;&|`$<>\\'"!*?[\]{}()]/;

function isSafeCliOptionValue(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (value.startsWith('-')) return false;
  if (UNSAFE_SHELL_CHAR_RE.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function validateModelOverride(provider: ProviderKind, rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    if (isCliProvider(provider)) return null;
    return `Enter a model ID (e.g. ${MODEL_PLACEHOLDERS[provider]}).`;
  }
  if (!isSafeCliOptionValue(trimmed)) {
    return 'Model ID cannot start with "-", contain whitespace/shell characters, or exceed 256 characters.';
  }
  if (provider === 'opencode-cli' && !OPENCODE_MODEL_RE.test(trimmed)) {
    return 'OpenCode models must use provider/model format (e.g. google/gemini-4-neon or anthropic/claude-sonnet-4-6).';
  }
  return null;
}

function allocateUniqueHandle(baseHandle: string, existingAgents: readonly AgentConfig[]): string {
  const taken = new Set(existingAgents.map((a) => a.handle.trim().toLowerCase()));
  const normalized = baseHandle.trim().toLowerCase();
  if (!taken.has(normalized)) return normalized;
  let suffix = 2;
  while (taken.has(`${normalized}-${suffix}`)) {
    suffix += 1;
  }
  return `${normalized}-${suffix}`;
}

function getCliProbeEntry(
  cliProbe: CliToolProbe | null,
  provider: ProviderKind,
): CliBinaryProbe | null {
  if (!cliProbe) return null;
  switch (provider) {
    case 'agy-cli':
      return cliProbe.agy;
    case 'opencode-cli':
      return cliProbe.opencode;
    case 'codex-cli':
      return cliProbe.codex;
    case 'claude-cli':
      return cliProbe.claude;
    default:
      return null;
  }
}

export interface ComposerAgentPickerProps {
  room: Room;
  members: readonly RoomMember[];
  agents: readonly AgentConfig[];
  teams: readonly Team[];
  pinnedAgentId: ID | null;
  selectedTeams: readonly TeamSelectionRef[];
  canWrite: boolean;
  canInvite: boolean;
  onSelectPinnedAgent: (agentId: ID | null, resolvedAgent?: AgentConfig) => void;
  onAgentUpdated?: (agent: AgentConfig) => void;
  onRoomMembersSynced?: (roomId: ID, members: RoomMember[], membershipVersion: number) => void;
  onSelectTeam: (team: Team) => void;
}

export function ComposerAgentPicker({
  room,
  members,
  agents,
  teams,
  pinnedAgentId,
  selectedTeams,
  canWrite,
  canInvite,
  onSelectPinnedAgent,
  onAgentUpdated,
  onRoomMembersSynced,
  onSelectTeam,
}: ComposerAgentPickerProps): JSX.Element {
  const {
    activeProject,
    cliProbe,
    providers,
    providerModels,
    prefs,
    apiFetch,
    refreshProjectData,
    refreshCliProbe,
    loadModelsForProvider,
    notify,
  } = useCrewStore();

  const [activePopover, setActivePopover] = useState<'agent' | 'model' | 'effort' | null>(null);
  const agentMenuOpen = activePopover === 'agent';
  const modelMenuOpen = activePopover === 'model';
  const effortMenuOpen = activePopover === 'effort';

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [probingCli, setProbingCli] = useState(false);

  // Model selector state
  const [modelSearch, setModelSearch] = useState('');
  const [customModelInput, setCustomModelInput] = useState('');
  const [savingModel, setSavingModel] = useState(false);
  const [customModelError, setCustomModelError] = useState<string | null>(null);
  const [loadingModelsProvider, setLoadingModelsProvider] = useState<ProviderKind | null>(null);

  // Inline Effort update state
  const [savingEffort, setSavingEffort] = useState(false);
  const savingAgentPatch = savingModel || savingEffort;

  // Dynamic horizontal & vertical bounds clamping so upward popovers never overflow narrow viewports (e.g. 940x560)
  const [popoverShiftX, setPopoverShiftX] = useState(0);
  const [popoverMaxW, setPopoverMaxW] = useState<number | null>(null);
  const [popoverMaxH, setPopoverMaxH] = useState<number | null>(null);

  const agentWrapperRef = useRef<HTMLDivElement | null>(null);
  const agentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelWrapperRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelSearchInputRef = useRef<HTMLInputElement | null>(null);
  const effortWrapperRef = useRef<HTMLDivElement | null>(null);
  const effortTriggerRef = useRef<HTMLButtonElement | null>(null);
  const activePopoverElRef = useRef<HTMLDivElement | null>(null);
  const autoLoadedProvidersRef = useRef<Set<ProviderKind>>(new Set());
  const modelsFetchSeqRef = useRef(0);
  const currentRoomIdRef = useRef<ID>(room.id);
  currentRoomIdRef.current = room.id;

  const projectId = activeProject?.id ?? room.projectId;

  const memberAgentIds = useMemo(
    () => new Set(members.filter((m) => m.participantKind === 'agent').map((m) => m.participantId)),
    [members],
  );

  const selectedTeamIds = useMemo(
    () => new Set(selectedTeams.map((t) => t.teamId)),
    [selectedTeams],
  );

  const providerMetaByKind = useMemo(() => {
    const map = new Map<ProviderKind, (typeof providers)[number]>();
    for (const meta of providers) {
      map.set(meta.provider, meta);
    }
    return map;
  }, [providers]);

  const activeAgents = useMemo(() => {
    const list = agents.filter((a) => a.active);
    return list.sort((a, b) => {
      const aIn = memberAgentIds.has(a.id) ? 0 : 1;
      const bIn = memberAgentIds.has(b.id) ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
      return a.name.localeCompare(b.name);
    });
  }, [agents, memberAgentIds]);

  const activeTeams = useMemo(() => teams.filter((t) => !t.archivedAt), [teams]);

  const pinnedAgent = useMemo(
    () => (pinnedAgentId ? agents.find((a) => a.id === pinnedAgentId && a.active) ?? null : null),
    [agents, pinnedAgentId],
  );

  const pinnedInRoom = Boolean(pinnedAgent && memberAgentIds.has(pinnedAgent.id));
  const pinnedProvider = pinnedAgent?.provider ?? null;
  const modelsResult = pinnedProvider ? providerModels?.[pinnedProvider] ?? null : null;
  const loadingModels = pinnedProvider !== null && loadingModelsProvider === pinnedProvider;

  const fetchProviderModels = useCallback(
    async (provider: ProviderKind, refresh = false) => {
      const seq = ++modelsFetchSeqRef.current;
      setLoadingModelsProvider(provider);
      try {
        const res = await loadModelsForProvider(provider, refresh);
        if (!res && refresh) {
          notify('error', 'Could not refresh models. Check your connection or CLI installation.');
        }
      } catch (err) {
        if (refresh) {
          notify(
            'error',
            `Could not refresh models: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        if (modelsFetchSeqRef.current === seq) {
          setLoadingModelsProvider(null);
        }
      }
    },
    [loadModelsForProvider, notify],
  );

  // Auto-load models whenever the pinned agent's provider changes
  useEffect(() => {
    if (!pinnedProvider) return;
    if (providerModels?.[pinnedProvider]) return;
    if (autoLoadedProvidersRef.current.has(pinnedProvider)) return;
    autoLoadedProvidersRef.current.add(pinnedProvider);
    void fetchProviderModels(pinnedProvider, false);
  }, [pinnedProvider, providerModels, fetchProviderModels]);

  // Sync custom model input to currently pinned agent
  useEffect(() => {
    setCustomModelInput(pinnedAgent?.model ?? '');
    setCustomModelError(null);
  }, [pinnedAgent?.id, pinnedAgent?.model]);

  // Close model/effort popover if pinned agent clears
  useEffect(() => {
    if (!pinnedAgent && (activePopover === 'model' || activePopover === 'effort')) {
      setActivePopover(null);
    }
  }, [pinnedAgent, activePopover]);

  // On model popover open: reset search, focus filter input, and fetch if not yet loaded
  useEffect(() => {
    if (!modelMenuOpen) return;
    setModelSearch('');
    setCustomModelInput(pinnedAgent?.model ?? '');
    setCustomModelError(null);
    const raf = requestAnimationFrame(() => {
      modelSearchInputRef.current?.focus();
    });
    if (pinnedProvider && !providerModels?.[pinnedProvider] && !loadingModels) {
      void fetchProviderModels(pinnedProvider, false);
    }
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelMenuOpen, pinnedProvider]);

  // Close menus on room switch
  useEffect(() => {
    setActivePopover(null);
  }, [room.id]);

  // Keep active upward popover cleanly inside the composer deck & viewport (940x560 safe)
  useLayoutEffect(() => {
    if (!activePopover) {
      setPopoverShiftX(0);
      setPopoverMaxW(null);
      setPopoverMaxH(null);
      return;
    }

    const updateBounds = () => {
      const pop = activePopoverElRef.current;
      const wrapper =
        activePopover === 'agent'
          ? agentWrapperRef.current
          : activePopover === 'model'
            ? modelWrapperRef.current
            : effortWrapperRef.current;
      if (!pop || !wrapper) return;

      const deck = wrapper.closest('[data-crew-composer-deck="true"]');
      const deckRect = deck ? deck.getBoundingClientRect() : null;
      const wrapperRect = wrapper.getBoundingClientRect();

      const minLeft = Math.max(12, deckRect ? deckRect.left : 12);
      const maxRight = Math.min(
        window.innerWidth - 12,
        deckRect ? deckRect.right : window.innerWidth - 12,
      );
      const availableWidth = Math.max(220, Math.floor(maxRight - minLeft));
      const availableHeight = Math.max(180, Math.floor(wrapperRect.top - 96));

      setPopoverMaxW(availableWidth);
      setPopoverMaxH(availableHeight);

      const desiredWidth = Math.min(pop.offsetWidth || 340, availableWidth);
      const naturalLeft = wrapperRect.left;
      const naturalRight = naturalLeft + desiredWidth;

      let shift = 0;
      if (naturalRight > maxRight) {
        shift = Math.round(maxRight - naturalRight);
      }
      if (naturalLeft + shift < minLeft) {
        shift = Math.round(minLeft - naturalLeft);
      }
      setPopoverShiftX(shift);
    };

    updateBounds();
    window.addEventListener('resize', updateBounds);
    return () => {
      window.removeEventListener('resize', updateBounds);
    };
  }, [activePopover, pinnedAgent?.id]);

  // Click-outside & Escape handlers for single active popover
  useEffect(() => {
    if (!activePopover) return;

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      const activeWrapper =
        activePopover === 'agent'
          ? agentWrapperRef.current
          : activePopover === 'model'
            ? modelWrapperRef.current
            : effortWrapperRef.current;
      if (activeWrapper && target && !activeWrapper.contains(target)) {
        setActivePopover(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const closing = activePopover;
      setActivePopover(null);
      if (closing === 'agent') {
        agentTriggerRef.current?.focus();
      } else if (closing === 'model') {
        modelTriggerRef.current?.focus();
      } else if (closing === 'effort') {
        effortTriggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [activePopover]);

  const getAgentModelTag = useCallback(
    (agent: AgentConfig): string => {
      const explicit = agent.model.trim();
      if (explicit) return explicit;
      const savedDefault = providerMetaByKind.get(agent.provider)?.defaultModel?.trim();
      if (savedDefault) return savedDefault;
      if (isCliProvider(agent.provider)) return 'CLI default';
      return 'default';
    },
    [providerMetaByKind],
  );

  const pinnedStatusDotClass = useMemo(() => {
    if (!pinnedAgent) return '';
    if (isCliProvider(pinnedAgent.provider)) {
      const probe = getCliProbeEntry(cliProbe, pinnedAgent.provider);
      if (probe && !probe.installed) return 'status-dot is-crimson';
      if (probe && probe.authenticated === false) return 'status-dot is-amber';
    }
    if (!pinnedInRoom) {
      return room.kind === 'dm' ? 'status-dot is-crimson' : 'status-dot is-amber';
    }
    return 'status-dot is-emerald';
  }, [pinnedAgent, cliProbe, pinnedInRoom, room.kind]);

  const inviteAgentIfNeeded = useCallback(
    async (agentId: ID): Promise<boolean> => {
      if (memberAgentIds.has(agentId)) return true;
      if (!canInvite || room.kind === 'dm') return false;
      const res = await apiFetch<{ members: RoomMember[]; membershipVersion: number }>(
        API_ROUTES.roomMembers(room.id),
        {
          method: 'POST',
          body: JSON.stringify({
            participantId: agentId,
            participantKind: 'agent',
            role: 'agent',
          }),
        },
      );
      if (Array.isArray(res.members) && typeof res.membershipVersion === 'number') {
        onRoomMembersSynced?.(room.id, res.members, res.membershipVersion);
      }
      return true;
    },
    [memberAgentIds, canInvite, room.kind, room.id, apiFetch, onRoomMembersSynced],
  );

  const handleRefreshCliProbe = async () => {
    if (probingCli) return;
    setProbingCli(true);
    try {
      await refreshCliProbe();
    } catch (err) {
      notify('error', `CLI probe failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbingCli(false);
    }
  };

  const handleSelectLocalCli = async (cli: LocalCliDefinition) => {
    if (busyKey) return;
    const probe = cliProbe?.[cli.probeKey];

    if (!probe?.installed) {
      notify(
        'warning',
        `${cli.defaultName} (${cli.binary}) is not installed on PATH.`,
      );
      return;
    }

    if (probe.authenticated === false) {
      notify(
        'warning',
        `${cli.defaultName} needs login: run "${cli.loginCommand}" in the Terminal drawer${probe.detail ? ` (${probe.detail})` : ''}, then click Refresh.`,
      );
      return;
    }

    const existing =
      agents.find((a) => a.active && a.provider === cli.provider && memberAgentIds.has(a.id)) ??
      agents.find((a) => a.active && a.provider === cli.provider);

    if (existing) {
      const alreadyInRoom = memberAgentIds.has(existing.id);
      if (alreadyInRoom) {
        onSelectPinnedAgent(existing.id, existing);
        setActivePopover(null);
        return;
      }

      if (room.kind === 'dm') {
        notify(
          'warning',
          `Fixed DMs cannot invite outside agents. Open a session or channel to chat with ${existing.name}.`,
        );
        return;
      }

      if (!canInvite) {
        notify('warning', `You do not have permission to invite ${existing.name} into this room.`);
        return;
      }

      const targetRoomId = room.id;
      setBusyKey(`cli:${cli.provider}`);
      try {
        const invited = await inviteAgentIfNeeded(existing.id);
        if (!invited) {
          notify('warning', `You do not have permission to invite ${existing.name} into this room.`);
          return;
        }
        await refreshProjectData();
        if (currentRoomIdRef.current === targetRoomId) {
          onSelectPinnedAgent(existing.id, existing);
          setActivePopover(null);
        }
      } catch (err) {
        notify(
          'error',
          `Could not add ${existing.name} to room: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setBusyKey(null);
      }
      return;
    }

    // No project agent exists yet for this local CLI -> create real project agent & invite to room
    if (room.kind === 'dm') {
      notify(
        'warning',
        `Fixed DMs cannot add new agents. Open a session or channel to chat with ${cli.defaultName}.`,
      );
      return;
    }
    if (!canWrite) {
      notify('warning', 'You have read-only access and cannot create agents in this project.');
      return;
    }
    if (!canInvite) {
      notify('warning', `You do not have permission to invite ${cli.defaultName} into this room.`);
      return;
    }
    if (!projectId) {
      notify('error', 'No active project available to create an agent.');
      return;
    }

    const targetRoomId = room.id;
    setBusyKey(`cli:${cli.provider}`);
    try {
      const uniqueHandle = allocateUniqueHandle(cli.defaultHandle, agents);
      const createPayload: SaveAgentRequest = {
        name: cli.defaultName,
        handle: uniqueHandle,
        description: cli.defaultDescription,
        instructions: DEFAULT_CLI_INSTRUCTIONS,
        provider: cli.provider,
        model: '',
        effort: prefs.defaultEffort || 'high',
        capabilities: {
          read: true,
          proposeEdit: true,
          runCommand: true,
          askQuestion: true,
        },
        active: true,
      };

      const createdRes = await apiFetch<{ agent: AgentConfig }>(
        API_ROUTES.projectAgents(projectId),
        {
          method: 'POST',
          body: JSON.stringify(createPayload),
        },
      );
      const createdAgent = createdRes.agent;

      let inviteWarning: string | null = null;
      try {
        const memberRes = await apiFetch<{ members: RoomMember[]; membershipVersion: number }>(
          API_ROUTES.roomMembers(targetRoomId),
          {
            method: 'POST',
            body: JSON.stringify({
              participantId: createdAgent.id,
              participantKind: 'agent',
              role: 'agent',
            }),
          },
        );
        if (
          Array.isArray(memberRes.members) &&
          typeof memberRes.membershipVersion === 'number'
        ) {
          onRoomMembersSynced?.(targetRoomId, memberRes.members, memberRes.membershipVersion);
        }
      } catch (invErr) {
        inviteWarning = invErr instanceof Error ? invErr.message : String(invErr);
      }

      await refreshProjectData();

      if (inviteWarning) {
        notify('error', `Created ${createdAgent.name}, but room invite failed: ${inviteWarning}`);
        return;
      }

      if (currentRoomIdRef.current === targetRoomId) {
        onSelectPinnedAgent(createdAgent.id, createdAgent);
        setActivePopover(null);
      }

      notify('success', `${createdAgent.name} is ready in this room.`);
    } catch (err) {
      notify(
        'error',
        `Could not enable ${cli.defaultName}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleSelectExistingAgent = async (agent: AgentConfig) => {
    if (busyKey) return;
    const inRoom = memberAgentIds.has(agent.id);

    if (inRoom) {
      onSelectPinnedAgent(agent.id, agent);
      setActivePopover(null);
      return;
    }

    if (room.kind === 'dm') {
      notify(
        'warning',
        `Fixed DMs cannot invite outside agents (${agent.name} is not a member of this DM).`,
      );
      return;
    }

    if (!canInvite) {
      notify('warning', `You do not have permission to invite ${agent.name} into this room.`);
      return;
    }

    const targetRoomId = room.id;
    setBusyKey(`agent:${agent.id}`);
    try {
      const invited = await inviteAgentIfNeeded(agent.id);
      if (!invited) {
        notify('warning', `You do not have permission to invite ${agent.name} into this room.`);
        return;
      }
      await refreshProjectData();
      if (currentRoomIdRef.current === targetRoomId) {
        onSelectPinnedAgent(agent.id, agent);
        setActivePopover(null);
      }
    } catch (err) {
      notify(
        'error',
        `Could not invite ${agent.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleSelectTeamOption = (team: Team) => {
    onSelectTeam(team);
    setActivePopover(null);
  };

  const handleManualRouting = () => {
    onSelectPinnedAgent(null);
    setActivePopover(null);
  };

  const persistAgentPatch = useCallback(
    async (agent: AgentConfig, patch: Partial<Pick<AgentConfig, 'model' | 'effort'>>): Promise<AgentConfig> => {
      const payload: SaveAgentRequest = {
        name: agent.name,
        handle: agent.handle,
        description: agent.description,
        instructions: agent.instructions,
        provider: agent.provider,
        model: patch.model !== undefined ? patch.model : agent.model,
        baseUrl: isCliProvider(agent.provider) ? undefined : agent.baseUrl,
        effort: patch.effort !== undefined ? patch.effort : agent.effort,
        capabilities: agent.capabilities,
        active: agent.active,
      };
      const res = await apiFetch<{ agent: AgentConfig }>(API_ROUTES.agentById(agent.id), {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      onAgentUpdated?.(res.agent);
      await refreshProjectData();
      return res.agent;
    },
    [apiFetch, onAgentUpdated, refreshProjectData],
  );

  const handleSelectModelOption = async (nextModel: string) => {
    if (!pinnedAgent || savingAgentPatch || !canWrite) return;
    const trimmed = nextModel.trim();
    if (trimmed === pinnedAgent.model.trim()) {
      setActivePopover(null);
      return;
    }

    setCustomModelError(null);
    setSavingModel(true);
    try {
      const updated = await persistAgentPatch(pinnedAgent, { model: trimmed });
      setCustomModelInput(updated.model);
      setActivePopover(null);
      notify(
        'success',
        updated.model ? `Model set to ${updated.model}` : 'Model set to CLI default',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update model.';
      setCustomModelError(msg);
      notify('error', msg);
    } finally {
      setSavingModel(false);
    }
  };

  const handleSaveCustomModel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinnedAgent || savingAgentPatch || !canWrite) return;

    const trimmed = customModelInput.trim();
    const validationErr = validateModelOverride(pinnedAgent.provider, trimmed);
    if (validationErr) {
      setCustomModelError(validationErr);
      notify('warning', validationErr);
      return;
    }

    if (trimmed === pinnedAgent.model.trim()) {
      setActivePopover(null);
      return;
    }

    setCustomModelError(null);
    setSavingModel(true);
    try {
      const updated = await persistAgentPatch(pinnedAgent, { model: trimmed });
      setCustomModelInput(updated.model);
      setActivePopover(null);
      notify(
        'success',
        updated.model ? `Model set to ${updated.model}` : 'Model set to CLI default',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update model.';
      setCustomModelError(msg);
      notify('error', msg);
    } finally {
      setSavingModel(false);
    }
  };

  const handleSelectEffort = async (nextEffort: EffortLevel) => {
    if (!pinnedAgent || savingAgentPatch || !canWrite) return;
    setActivePopover(null);
    if (pinnedAgent.effort === nextEffort) return;

    setSavingEffort(true);
    try {
      const updated = await persistAgentPatch(pinnedAgent, { effort: nextEffort });
      notify('success', `${updated.name} effort set to ${EFFORT_SHORT_MAP[updated.effort]}`);
    } catch (err) {
      notify(
        'error',
        `Could not update effort: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSavingEffort(false);
    }
  };

  const groupedModels = useMemo(() => {
    const rawModels = modelsResult?.models ?? [];
    const seen = new Set<string>();
    const deduped: ProviderModelOption[] = [];
    for (const m of rawModels) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      deduped.push(m);
    }

    const q = modelSearch.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const filtered =
      tokens.length === 0
        ? deduped
        : deduped.filter((m) => {
            const haystack = [m.id, m.label, m.group ?? '', m.description ?? '']
              .join(' ')
              .toLowerCase();
            return tokens.every((tok) => haystack.includes(tok));
          });

    const groups: Array<{ name: string; items: ProviderModelOption[] }> = [];
    const byGroup = new Map<string, ProviderModelOption[]>();
    for (const model of filtered) {
      const groupName = model.group?.trim() || '';
      let bucket = byGroup.get(groupName);
      if (!bucket) {
        bucket = [];
        byGroup.set(groupName, bucket);
        groups.push({ name: groupName, items: bucket });
      }
      bucket.push(model);
    }

    const showCliDefaultOption =
      tokens.length === 0 ||
      tokens.every((tok) => 'cli default auto configured'.includes(tok));

    return { filtered, groups, showCliDefaultOption };
  }, [modelsResult, modelSearch]);

  const isBusy = busyKey !== null;
  const pinnedModelTag = pinnedAgent ? getAgentModelTag(pinnedAgent) : '';
  const pinnedExplicitModel = pinnedAgent?.model?.trim() ?? '';
  const savedProviderDefault = pinnedAgent
    ? providerMetaByKind.get(pinnedAgent.provider)?.defaultModel?.trim() ?? ''
    : '';
  const modelSourceMeta = modelsResult?.source ? MODEL_SOURCE_BADGE[modelsResult.source] : null;

  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        flexWrap: 'wrap',
        maxWidth: '100%',
      }}
    >
      {/* Primary Agent / CLI Selector Pill */}
      <div
        ref={agentWrapperRef}
        style={{ position: 'relative', display: 'inline-flex', maxWidth: '100%' }}
      >
        <button
          ref={agentTriggerRef}
          type="button"
          data-crew-agent-picker="true"
          disabled={!canWrite}
          aria-haspopup="menu"
          aria-expanded={agentMenuOpen}
          aria-label={
            pinnedAgent
              ? `Active agent: ${pinnedAgent.name} (${pinnedModelTag}). Click to switch agent or CLI.`
              : 'Select agent or local CLI'
          }
          title={
            pinnedAgent
              ? `${pinnedAgent.name} · ${PROVIDER_SHORT_LABELS[pinnedAgent.provider]} · ${pinnedModelTag}`
              : 'Select an AI agent or local CLI to answer in this room'
          }
          onClick={() => {
            setActivePopover((cur) => (cur === 'agent' ? null : 'agent'));
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            padding: '0 9px',
            borderRadius: 'var(--radius-full)',
            border: pinnedAgent
              ? `1px solid ${agentMenuOpen ? 'var(--accent-border)' : 'var(--border)'}`
              : `1px dashed ${agentMenuOpen ? 'var(--accent-border)' : 'var(--border-strong)'}`,
            background: agentMenuOpen
              ? 'var(--accent-soft)'
              : pinnedAgent
                ? 'var(--bg-surface)'
                : 'transparent',
            color: pinnedAgent
              ? 'var(--ink)'
              : agentMenuOpen
                ? 'var(--accent)'
                : 'var(--ink-muted)',
            fontSize: 12,
            fontWeight: 500,
            maxWidth: 248,
            minWidth: 0,
            transition:
              'border-color var(--t-fast) var(--ease-out), background var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
          }}
        >
          {isBusy ? (
            <Loader2 size={12} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
          ) : pinnedAgent ? (
            <>
              <span className={pinnedStatusDotClass} />
              {isCliProvider(pinnedAgent.provider) ? (
                <Terminal
                  size={12}
                  style={{
                    color: agentMenuOpen ? 'var(--accent)' : 'var(--ink-secondary)',
                    flexShrink: 0,
                  }}
                />
              ) : (
                <Bot size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              )}
            </>
          ) : (
            <Bot
              size={12}
              style={{
                color: agentMenuOpen ? 'var(--accent)' : 'var(--ink-muted)',
                flexShrink: 0,
              }}
            />
          )}

          <span className="truncate" style={{ maxWidth: pinnedAgent ? 128 : 96 }}>
            {pinnedAgent ? pinnedAgent.name : 'Select agent'}
          </span>

          {pinnedAgent && !pinnedInRoom && (
            <span
              className="mono truncate"
              style={{
                fontSize: 10.5,
                color: room.kind === 'dm' ? 'var(--crimson)' : 'var(--amber)',
                maxWidth: 68,
                paddingLeft: 4,
                borderLeft: '1px solid var(--border-subtle)',
              }}
            >
              {room.kind === 'dm' ? 'DM excl.' : 'Outside'}
            </span>
          )}

          <ChevronDown
            size={11}
            style={{
              color: agentMenuOpen ? 'var(--accent)' : 'var(--ink-faint)',
              flexShrink: 0,
              transform: agentMenuOpen ? 'rotate(180deg)' : 'none',
              transition:
                'transform var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
            }}
          />
        </button>

        {/* Upward Agent / Local CLI Popover */}
        {agentMenuOpen && (
          <div
            ref={activePopoverElRef}
            role="menu"
            aria-label="Switch agent, local CLI, or team"
            style={{
              position: 'absolute',
              left: popoverShiftX,
              bottom: 'calc(100% + 6px)',
              minWidth: popoverMaxW ? Math.min(280, popoverMaxW) : 280,
              width: popoverMaxW ? Math.min(332, popoverMaxW) : 332,
              maxWidth: popoverMaxW ? Math.min(360, popoverMaxW) : 'calc(100vw - 36px)',
              maxHeight: popoverMaxH ? Math.min(360, popoverMaxH) : 360,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-md)',
              zIndex: 80,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              animation: 'crew-pop-in var(--t-fast) var(--ease-out)',
            }}
          >
            {/* Header */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '6px 10px',
                borderBottom: '1px solid var(--border-subtle)',
                flexShrink: 0,
              }}
            >
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-secondary)' }}>
                Switch Agent / Local CLI
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => void handleRefreshCliProbe()}
                disabled={probingCli}
                title="Re-scan installed local CLIs"
                aria-label="Re-scan installed local CLIs"
                style={{ height: 20, padding: '0 5px', fontSize: 10.5 }}
              >
                <RefreshCw size={11} className={probingCli ? 'spin' : undefined} />
                Probe
              </button>
            </div>

            {/* Scrollable Groups */}
            <div
              style={{
                overflowY: 'auto',
                flex: 1,
                minHeight: 0,
                padding: 5,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
              }}
            >
              {/* Group 1: Local CLIs (No API Key Needed) */}
              <div
                className="section-label"
                style={{ padding: '4px 7px 3px' }}
              >
                Local CLIs (No API Key Needed)
              </div>
              {LOCAL_CLI_DEFINITIONS.map((cli) => {
                const probe = cliProbe?.[cli.probeKey];
                const scanning = cliProbe === null;
                const installed = Boolean(probe?.installed);
                const needsLogin = installed && probe?.authenticated === false;
                const ready = installed && probe?.authenticated !== false;
                const savedDefaultModel = providerMetaByKind.get(cli.provider)?.defaultModel?.trim();
                const isThisBusy = busyKey === `cli:${cli.provider}`;
                const isPinnedCli = Boolean(pinnedAgent && pinnedAgent.provider === cli.provider);
                const cliInRoom = agents.some(
                  (a) => a.active && a.provider === cli.provider && memberAgentIds.has(a.id),
                );
                const cliInviteBlocked = !cliInRoom && room.kind !== 'dm' && !canInvite;

                const statusLabel = scanning
                  ? 'Checking…'
                  : ready
                    ? 'Ready'
                    : needsLogin
                      ? 'Login needed'
                      : 'Not installed';
                const dotClass = scanning
                  ? 'status-dot'
                  : ready
                    ? 'status-dot is-emerald'
                    : needsLogin
                      ? 'status-dot is-amber'
                      : 'status-dot';

                const subtitleParts: string[] = [];
                if (ready) {
                  if (savedDefaultModel) subtitleParts.push(savedDefaultModel);
                  else subtitleParts.push('CLI default model');
                  if (probe?.version) subtitleParts.push(probe.version);
                } else if (needsLogin) {
                  subtitleParts.push(
                    probe?.detail ? probe.detail : `Run "${cli.loginCommand}" in terminal`,
                  );
                } else if (scanning) {
                  subtitleParts.push(`Checking PATH for ${cli.binary}…`);
                } else {
                  subtitleParts.push(`"${cli.binary}" not found on PATH`);
                }

                return (
                  <button
                    key={cli.provider}
                    type="button"
                    role="menuitem"
                    disabled={
                      !installed ||
                      (busyKey !== null && !isThisBusy) ||
                      (!canWrite && !agents.some((a) => a.active && a.provider === cli.provider))
                    }
                    onClick={() => void handleSelectLocalCli(cli)}
                    className="dropdown-item"
                    title={
                      cliInviteBlocked
                        ? `You do not have permission to invite ${cli.defaultName} into this room`
                        : undefined
                    }
                    style={{
                      padding: '6px 8px',
                      background: isPinnedCli ? 'var(--accent-soft)' : undefined,
                      opacity: !installed && !scanning ? 0.55 : needsLogin ? 0.85 : cliInviteBlocked ? 0.78 : 1,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 22,
                          height: 22,
                          borderRadius: 'var(--radius-sm)',
                          background: 'var(--bg-surface)',
                          border: `1px solid ${isPinnedCli ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                          color: isPinnedCli
                            ? 'var(--accent)'
                            : ready
                              ? 'var(--ink-secondary)'
                              : 'var(--ink-faint)',
                          flexShrink: 0,
                        }}
                      >
                        {isThisBusy ? (
                          <Loader2 size={12} className="spin" style={{ color: 'var(--accent)' }} />
                        ) : (
                          <Terminal size={12} />
                        )}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 500 }}>
                          <span className="truncate">{cli.defaultName}</span>
                          {isPinnedCli && (
                            <Check size={11} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          )}
                        </div>
                        <div
                          className="truncate mono"
                          style={{ fontSize: 10.5, color: needsLogin ? 'var(--amber)' : 'var(--ink-muted)' }}
                        >
                          {subtitleParts.join(' · ')}
                        </div>
                      </div>
                    </div>

                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: 10.5,
                        fontWeight: 500,
                        color: ready
                          ? 'var(--emerald)'
                          : needsLogin
                            ? 'var(--amber)'
                            : 'var(--ink-faint)',
                        flexShrink: 0,
                      }}
                    >
                      <span className={dotClass} />
                      {statusLabel}
                    </span>
                  </button>
                );
              })}

              {/* Group 2: Room & Project Agents */}
              {activeAgents.length > 0 && (
                <>
                  <div className="dropdown-divider" />
                  <div className="section-label" style={{ padding: '4px 7px 3px' }}>
                    Room &amp; Project Agents
                  </div>
                  {activeAgents.map((agent) => {
                    const inRoom = memberAgentIds.has(agent.id);
                    const isSelected = agent.id === pinnedAgentId;
                    const isThisBusy = busyKey === `agent:${agent.id}`;
                    const modelLabel = getAgentModelTag(agent);
                    const dmBlocked = !inRoom && room.kind === 'dm';
                    const inviteBlocked = !inRoom && !dmBlocked && !canInvite;

                    return (
                      <button
                        key={agent.id}
                        type="button"
                        role="menuitem"
                        disabled={(busyKey !== null && !isThisBusy) || dmBlocked}
                        onClick={() => void handleSelectExistingAgent(agent)}
                        className="dropdown-item"
                        style={{
                          padding: '6px 8px',
                          background: isSelected ? 'var(--accent-soft)' : undefined,
                          opacity: inviteBlocked ? 0.72 : undefined,
                        }}
                        title={
                          dmBlocked
                            ? 'Fixed DMs cannot invite outside agents'
                            : inviteBlocked
                              ? `You do not have permission to invite ${agent.name} into this room`
                              : `${agent.name} (@${agent.handle}) · ${PROVIDER_SHORT_LABELS[agent.provider]} · ${modelLabel}`
                        }
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: 22,
                              height: 22,
                              borderRadius: 'var(--radius-sm)',
                              background: 'var(--bg-surface)',
                              border: `1px solid ${isSelected ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                              color:
                                isSelected || !isCliProvider(agent.provider)
                                  ? 'var(--accent)'
                                  : 'var(--ink-secondary)',
                              flexShrink: 0,
                            }}
                          >
                            {isThisBusy ? (
                              <Loader2 size={12} className="spin" style={{ color: 'var(--accent)' }} />
                            ) : isCliProvider(agent.provider) ? (
                              <Terminal size={12} />
                            ) : (
                              <Bot size={12} />
                            )}
                          </span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 500 }}>
                              <span className="truncate">{agent.name}</span>
                              <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', flexShrink: 0 }}>
                                @{agent.handle}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                              <span
                                style={{
                                  fontSize: 10.5,
                                  color: 'var(--ink-muted)',
                                  flexShrink: 0,
                                }}
                              >
                                {PROVIDER_SHORT_LABELS[agent.provider]}
                              </span>
                              <span style={{ fontSize: 10, color: 'var(--ink-faint)' }}>·</span>
                              <span
                                className="mono truncate"
                                style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}
                              >
                                {modelLabel}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                          <span
                            className={
                              inRoom
                                ? 'badge badge-emerald'
                                : dmBlocked
                                  ? 'badge badge-crimson'
                                  : 'badge badge-muted'
                            }
                            style={{ height: 18, fontSize: 10, padding: '0 6px' }}
                          >
                            {inRoom ? 'In room' : dmBlocked ? 'DM excl.' : 'Project'}
                          </span>
                          {isSelected && (
                            <Check size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </>
              )}

              {/* Group 3: Teams (Multi-Agent) */}
              {activeTeams.length > 0 && (
                <>
                  <div className="dropdown-divider" />
                  <div className="section-label" style={{ padding: '4px 7px 3px' }}>
                    Teams (Multi-Agent)
                  </div>
                  {activeTeams.map((team) => {
                    const isAdded = selectedTeamIds.has(team.id);
                    const count = team.memberAgentIds.length;
                    return (
                      <button
                        key={team.id}
                        type="button"
                        role="menuitem"
                        disabled={!canWrite}
                        onClick={() => handleSelectTeamOption(team)}
                        className="dropdown-item"
                        style={{
                          padding: '6px 8px',
                          background: isAdded ? 'var(--accent-soft)' : undefined,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: 22,
                              height: 22,
                              borderRadius: 'var(--radius-sm)',
                              background: 'var(--bg-surface)',
                              border: `1px solid ${isAdded ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                              color: 'var(--accent)',
                              flexShrink: 0,
                            }}
                          >
                            <Users size={12} />
                          </span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="truncate" style={{ fontSize: 12, fontWeight: 500 }}>
                              {team.name}
                            </div>
                            <div style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                              {count} {count === 1 ? 'agent' : 'agents'} · r{team.revision}
                            </div>
                          </div>
                        </div>
                        <span
                          className={isAdded ? 'badge badge-accent' : 'badge badge-muted'}
                          style={{ height: 18, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                        >
                          {isAdded ? 'Selected' : 'Add team'}
                        </span>
                      </button>
                    );
                  })}
                </>
              )}

              {/* Group 4: @mention only (Manual routing) */}
              <div className="dropdown-divider" />
              <button
                type="button"
                role="menuitem"
                onClick={handleManualRouting}
                className="dropdown-item"
                style={{
                  padding: '6px 8px',
                  background: pinnedAgentId === null ? 'var(--accent-soft)' : undefined,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 22,
                      height: 22,
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-surface)',
                      border: `1px solid ${pinnedAgentId === null ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                      color: pinnedAgentId === null ? 'var(--accent)' : 'var(--ink-muted)',
                      flexShrink: 0,
                    }}
                  >
                    <AtSign size={12} />
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 12, fontWeight: 500 }}>
                      @mention only (Manual routing)
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                      Chat with teammates; only @mentioned agents reply
                    </div>
                  </div>
                </div>
                {pinnedAgentId === null && (
                  <Check size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                )}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* First-Class Inline Model Selector Pill (between Agent and Effort for ALL providers) */}
      {pinnedAgent && (
        <div
          ref={modelWrapperRef}
          style={{ position: 'relative', display: 'inline-flex', maxWidth: '100%', minWidth: 0 }}
        >
          <button
            ref={modelTriggerRef}
            type="button"
            data-testid="composer-model-pill"
            data-crew-model-picker="true"
            disabled={!canWrite || savingAgentPatch}
            aria-haspopup="dialog"
            aria-expanded={modelMenuOpen}
            aria-label="Select model"
            title={
              pinnedExplicitModel
                ? pinnedExplicitModel
                : savedProviderDefault
                  ? `Default model (${savedProviderDefault})`
                  : 'Default model'
            }
            onClick={() => {
              setActivePopover((cur) => (cur === 'model' ? null : 'model'));
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 26,
              padding: '0 9px',
              borderRadius: 'var(--radius-full)',
              border: `1px solid ${modelMenuOpen ? 'var(--accent-border)' : 'var(--border)'}`,
              background: modelMenuOpen ? 'var(--accent-soft)' : 'var(--bg-surface)',
              color: modelMenuOpen
                ? 'var(--accent)'
                : pinnedExplicitModel
                  ? 'var(--ink)'
                  : 'var(--ink-secondary)',
              fontSize: 11.5,
              fontWeight: 500,
              maxWidth: '100%',
              minWidth: 0,
              whiteSpace: 'nowrap',
              transition:
                'border-color var(--t-fast) var(--ease-out), background var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
            }}
          >
            {savingModel ? (
              <Loader2 size={11} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
            ) : (
              <Cpu
                size={11}
                style={{
                  color: modelMenuOpen ? 'var(--accent)' : 'var(--ink-muted)',
                  flexShrink: 0,
                }}
              />
            )}
            <span
              className={pinnedExplicitModel ? 'mono truncate' : 'truncate'}
              style={{
                maxWidth: 170,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {pinnedExplicitModel || 'Default model'}
            </span>
            <ChevronDown
              size={10}
              style={{
                color: modelMenuOpen ? 'var(--accent)' : 'var(--ink-faint)',
                flexShrink: 0,
                transform: modelMenuOpen ? 'rotate(180deg)' : 'none',
                transition:
                  'transform var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
              }}
            />
          </button>

          {modelMenuOpen && (
            <div
              ref={activePopoverElRef}
              role="dialog"
              data-testid="composer-model-popover"
              aria-label={PROVIDER_MODEL_TITLES[pinnedAgent.provider] ?? 'Select model'}
              style={{
                position: 'absolute',
                left: popoverShiftX,
                bottom: 'calc(100% + 6px)',
                minWidth: popoverMaxW ? Math.min(310, popoverMaxW) : 310,
                width: popoverMaxW ? Math.min(348, popoverMaxW) : 348,
                maxWidth: popoverMaxW ? Math.min(380, popoverMaxW) : 380,
                maxHeight: popoverMaxH ? Math.min(390, popoverMaxH) : 390,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                boxShadow: 'var(--shadow-md)',
                zIndex: 80,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                animation: 'crew-pop-in var(--t-fast) var(--ease-out)',
              }}
            >
              {/* Popover Header: Provider Title + Source Badge + Refresh */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '6px 10px',
                  borderBottom: '1px solid var(--border-subtle)',
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <span
                    className="truncate"
                    style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-secondary)' }}
                  >
                    {PROVIDER_MODEL_TITLES[pinnedAgent.provider] ?? 'Models'}
                  </span>
                  {modelSourceMeta && (
                    <span
                      className={modelSourceMeta.className}
                      style={{ height: 17, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                    >
                      {modelSourceMeta.label}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  data-testid="composer-model-refresh"
                  className="btn btn-ghost btn-xs"
                  onClick={() => void fetchProviderModels(pinnedAgent.provider, true)}
                  disabled={loadingModels}
                  title="Refresh available models"
                  aria-label="Refresh available models"
                  style={{ height: 20, padding: '0 6px', fontSize: 10.5, flexShrink: 0 }}
                >
                  <RefreshCw size={11} className={loadingModels ? 'spin' : undefined} />
                  {loadingModels ? 'Loading' : 'Refresh'}
                </button>
              </div>

              {/* Search Filter Row */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 10px',
                  borderBottom: '1px solid var(--border-subtle)',
                  background: 'var(--bg-subtle)',
                  flexShrink: 0,
                }}
              >
                <Search size={12} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
                <input
                  ref={modelSearchInputRef}
                  type="text"
                  data-testid="composer-model-search"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder="Filter models…"
                  aria-label="Filter models"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    fontSize: 12,
                    color: 'var(--ink)',
                  }}
                />
                {modelSearch && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon btn-xs"
                    onClick={() => {
                      setModelSearch('');
                      modelSearchInputRef.current?.focus();
                    }}
                    aria-label="Clear model filter"
                    style={{ width: 18, height: 18 }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              {/* Subtle Honest Fallback Note */}
              {modelsResult?.error && (
                <div
                  data-testid="composer-model-fallback-note"
                  title={modelsResult.error}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 6,
                    padding: '5px 10px',
                    borderBottom: '1px solid var(--border-subtle)',
                    background: 'var(--bg-subtle)',
                    color: 'var(--ink-muted)',
                    fontSize: 10.5,
                    lineHeight: 1.35,
                    flexShrink: 0,
                  }}
                >
                  <Info
                    size={11}
                    style={{ color: 'var(--ink-faint)', flexShrink: 0, marginTop: 1 }}
                  />
                  <span
                    style={{
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                  >
                    {modelsResult.models.length > 0 &&
                    (modelsResult.source === 'cli-catalog' ||
                      modelsResult.source === 'api-catalog')
                      ? `Catalog fallback — ${modelsResult.error}`
                      : modelsResult.error}
                  </span>
                </div>
              )}

              {/* Scrollable Model List */}
              <div
                role="listbox"
                aria-label="Available models"
                style={{
                  flex: '1 1 auto',
                  minHeight: 0,
                  maxHeight: 240,
                  overflowY: 'auto',
                  padding: 5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                {/* CLI Default (auto) top option for local CLI providers */}
                {isCliProvider(pinnedAgent.provider) && groupedModels.showCliDefaultOption && (
                  <>
                    <button
                      type="button"
                      role="option"
                      aria-selected={pinnedExplicitModel === ''}
                      data-testid="composer-model-option-default"
                      disabled={!canWrite || savingAgentPatch}
                      onClick={() => void handleSelectModelOption('')}
                      className="dropdown-item"
                      style={{
                        padding: '6px 8px',
                        background:
                          pinnedExplicitModel === '' ? 'var(--accent-soft)' : undefined,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)' }}>
                          CLI Default (auto)
                        </div>
                        <div
                          className="truncate"
                          style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}
                        >
                          {savedProviderDefault
                            ? `Configured default (${savedProviderDefault})`
                            : 'Let the CLI pick its configured default model'}
                        </div>
                      </div>
                      {pinnedExplicitModel === '' && (
                        <Check size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                      )}
                    </button>
                    {groupedModels.groups.length > 0 && <div className="dropdown-divider" />}
                  </>
                )}

                {/* Initial Loading State */}
                {loadingModels && !modelsResult ? (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 7,
                      padding: '18px 10px',
                      fontSize: 12,
                      color: 'var(--ink-muted)',
                    }}
                  >
                    <Loader2 size={13} className="spin" style={{ color: 'var(--accent)' }} />
                    <span>Loading models…</span>
                  </div>
                ) : groupedModels.groups.length === 0 ? (
                  !(isCliProvider(pinnedAgent.provider) && groupedModels.showCliDefaultOption) && (
                    <div
                      style={{
                        padding: '14px 10px',
                        textAlign: 'center',
                        fontSize: 11.5,
                        color: 'var(--ink-muted)',
                        lineHeight: 1.45,
                      }}
                    >
                      {modelSearch.trim()
                        ? `No models match “${modelSearch.trim()}”. Use a custom model ID below.`
                        : 'No models returned. Click Refresh or enter a custom model ID below.'}
                    </div>
                  )
                ) : (
                  groupedModels.groups.map((group, groupIdx) => (
                    <div
                      key={group.name || `ungrouped-${groupIdx}`}
                      style={{ display: 'flex', flexDirection: 'column', gap: 1 }}
                    >
                      {group.name && (
                        <div
                          className="section-label"
                          style={{ padding: groupIdx === 0 ? '3px 7px 3px' : '6px 7px 3px' }}
                        >
                          {group.name}
                        </div>
                      )}
                      {group.items.map((model) => {
                        const isSelected = pinnedExplicitModel === model.id;
                        const displayLabel = model.label?.trim() || model.id;
                        const showIdSublabel = displayLabel !== model.id;
                        return (
                          <button
                            key={model.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            data-testid={`composer-model-option-${model.id}`}
                            disabled={!canWrite || savingAgentPatch}
                            onClick={() => void handleSelectModelOption(model.id)}
                            className="dropdown-item"
                            title={
                              model.description
                                ? `${model.id} — ${model.description}`
                                : model.id
                            }
                            style={{
                              padding: '6px 8px',
                              background: isSelected ? 'var(--accent-soft)' : undefined,
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div
                                className="truncate"
                                style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)' }}
                              >
                                {displayLabel}
                              </div>
                              {showIdSublabel && (
                                <div
                                  className="mono truncate"
                                  style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}
                                >
                                  {model.id}
                                </div>
                              )}
                              {model.description && (
                                <div
                                  className="truncate"
                                  style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}
                                >
                                  {model.description}
                                </div>
                              )}
                            </div>
                            {isSelected && (
                              <Check
                                size={12}
                                style={{ color: 'var(--accent)', flexShrink: 0 }}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>

              {/* Custom Model ID Footer */}
              <form
                onSubmit={(e) => void handleSaveCustomModel(e)}
                style={{
                  borderTop: '1px solid var(--border-subtle)',
                  background: 'var(--bg-subtle)',
                  padding: '7px 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: 'var(--ink-muted)',
                  }}
                >
                  Custom model ID
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="text"
                    data-testid="composer-model-custom-input"
                    className="input input-sm mono"
                    value={customModelInput}
                    disabled={!canWrite || savingAgentPatch}
                    onChange={(e) => {
                      setCustomModelInput(e.target.value);
                      if (customModelError) setCustomModelError(null);
                    }}
                    placeholder={MODEL_PLACEHOLDERS[pinnedAgent.provider]}
                    aria-label="Custom model ID"
                    style={{ height: 26, fontSize: 11.5, flex: 1, minWidth: 0 }}
                  />
                  <button
                    type="submit"
                    data-testid="composer-model-custom-save"
                    className="btn btn-secondary btn-xs"
                    disabled={
                      !canWrite ||
                      savingAgentPatch ||
                      customModelInput.trim() === pinnedExplicitModel
                    }
                    style={{ height: 26, padding: '0 9px', flexShrink: 0 }}
                  >
                    {savingModel ? <Loader2 size={11} className="spin" /> : 'Set'}
                  </button>
                </div>

                {customModelError && (
                  <div
                    role="alert"
                    style={{ fontSize: 10.5, color: 'var(--amber)', lineHeight: 1.35 }}
                  >
                    {customModelError}
                  </div>
                )}
              </form>
            </div>
          )}
        </div>
      )}

      {/* Inline Effort Selector Pill (shown whenever an agent is pinned) */}
      {pinnedAgent && (
        <div
          ref={effortWrapperRef}
          style={{ position: 'relative', display: 'inline-flex' }}
        >
          <button
            ref={effortTriggerRef}
            type="button"
            data-crew-effort-picker="true"
            disabled={!canWrite || savingAgentPatch}
            aria-haspopup="menu"
            aria-expanded={effortMenuOpen}
            aria-label={`Reasoning effort: ${EFFORT_SHORT_MAP[pinnedAgent.effort]}. Click to change.`}
            title={`Reasoning effort for ${pinnedAgent.name}: ${EFFORT_SHORT_MAP[pinnedAgent.effort]}`}
            onClick={() => {
              setActivePopover((cur) => (cur === 'effort' ? null : 'effort'));
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 26,
              padding: '0 8px',
              borderRadius: 'var(--radius-full)',
              border: `1px solid ${effortMenuOpen ? 'var(--accent-border)' : 'var(--border)'}`,
              background: effortMenuOpen ? 'var(--accent-soft)' : 'var(--bg-surface)',
              color: effortMenuOpen ? 'var(--accent)' : 'var(--ink-secondary)',
              fontSize: 11.5,
              fontWeight: 500,
              whiteSpace: 'nowrap',
              transition:
                'border-color var(--t-fast) var(--ease-out), background var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
            }}
          >
            {savingEffort ? (
              <Loader2 size={11} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
            ) : (
              <Gauge
                size={11}
                style={{
                  color: effortMenuOpen ? 'var(--accent)' : 'var(--ink-muted)',
                  flexShrink: 0,
                }}
              />
            )}
            <span>{EFFORT_SHORT_MAP[pinnedAgent.effort]}</span>
            <ChevronDown
              size={10}
              style={{
                color: effortMenuOpen ? 'var(--accent)' : 'var(--ink-faint)',
                flexShrink: 0,
                transform: effortMenuOpen ? 'rotate(180deg)' : 'none',
                transition:
                  'transform var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out)',
              }}
            />
          </button>

          {effortMenuOpen && (
            <div
              ref={activePopoverElRef}
              role="menu"
              aria-label={`Select reasoning effort for ${pinnedAgent.name}`}
              style={{
                position: 'absolute',
                left: popoverShiftX,
                bottom: 'calc(100% + 6px)',
                minWidth: 196,
                maxWidth: popoverMaxW ? Math.min(240, popoverMaxW) : 240,
                padding: 4,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                boxShadow: 'var(--shadow-md)',
                zIndex: 46,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                animation: 'crew-pop-in var(--t-fast) var(--ease-out)',
              }}
            >
              <div className="section-label" style={{ padding: '4px 8px 3px' }}>
                Reasoning Effort
              </div>
              {EFFORT_OPTIONS.map((opt) => {
                const isSelected = pinnedAgent.effort === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    disabled={!canWrite || savingAgentPatch}
                    onClick={() => void handleSelectEffort(opt.value)}
                    className="dropdown-item"
                    style={{
                      padding: '6px 8px',
                      background: isSelected ? 'var(--accent-soft)' : undefined,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)' }}>
                        {opt.label}
                      </div>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                        {opt.description}
                      </div>
                    </div>
                    {isSelected && (
                      <Check size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
