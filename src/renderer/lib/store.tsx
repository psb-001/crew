import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_PREFERENCES,
  isCliManagedProposal,
  type Account,
  type AgentConfig,
  type AppPreferences,
  type ConnectorConfig,
  type EditProposal,
  type HostLease,
  type ID,
  type Invitation,
  type OpenRequest,
  type OutboxEntry,
  type Project,
  type ProjectDecision,
  type ProjectRule,
  type ProviderKind,
  type Room,
  type RoomDraft,
  type RoomEvent,
  type RoomMessage,
  type RoomSnapshot,
  type SendMessageInput,
  type SendMessageResult,
  type TaskItem,
  type Team,
} from '../../shared/contracts';
import {
  applyRoomEventToSnapshot,
  upsertAssignment,
  upsertMessage,
} from '../../shared/reducers';
import {
  API_ROUTES,
  type ClientWsFrame,
  type ProposalResultRequest,
  type ServerWsFrame,
} from '../../shared/api-contract';
import type {
  BootstrapInfo,
  CliToolProbe,
  FileTreeNode,
  GitStatusResult,
  HostRoomStatus,
  ProviderModelsResult,
  ProviderSecretMeta,
  TerminalSessionInfo,
} from '../../shared/ipc';
import type {
  ConnectionState,
  CrewStoreValue,
  OpenTab,
  RailSection,
  ServerHealthInfo,
  ToastNotice,
} from './store-types';

const THEME_STORAGE_KEY = 'crew:theme';
const FATAL_WS_CLOSE_CODES = new Set([4001, 4002, 4003, 4409]);

function tokenStorageKey(serviceUrl: string): string {
  return `crew:authToken:${serviceUrl}`;
}

function makeId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function outboxStorageKey(accountId: ID): string {
  return `crew:outbox:${accountId}`;
}

function draftStorageKey(accountId: ID, roomId: ID): string {
  return `crew:draft:${accountId}:${roomId}`;
}

function readStoredToken(serviceUrl: string): string | null {
  if (!serviceUrl) return null;
  const key = tokenStorageKey(serviceUrl);
  try {
    return sessionStorage.getItem(key) || localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredToken(serviceUrl: string, token: string | null): void {
  if (!serviceUrl) return;
  const key = tokenStorageKey(serviceUrl);
  try {
    if (token) {
      sessionStorage.setItem(key, token);
      localStorage.setItem(key, token);
    } else {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function loadLocalOutbox(accountId: ID): OutboxEntry[] {
  try {
    const raw = localStorage.getItem(outboxStorageKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
  } catch {
    return [];
  }
}

function saveLocalOutbox(accountId: ID, entries: OutboxEntry[]): void {
  try {
    localStorage.setItem(outboxStorageKey(accountId), JSON.stringify(entries));
  } catch {
    // Ignore storage errors
  }
}

function loadLocalDraft(accountId: ID, roomId: ID): RoomDraft | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(accountId, roomId));
    if (!raw) return null;
    return JSON.parse(raw) as RoomDraft;
  } catch {
    return null;
  }
}

function saveLocalDraft(accountId: ID, roomId: ID, draft: RoomDraft | null): void {
  try {
    const key = draftStorageKey(accountId, roomId);
    if (!draft || (!draft.text.trim() && draft.attachments.length === 0 && !draft.replyToMessageId)) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(draft));
    }
  } catch {
    // Ignore storage errors
  }
}

function upsertById<T extends { id: ID }>(list: T[], item: T): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export { applyRoomEventToSnapshot };

const SPECIAL_TAB_TITLES: Record<'github' | 'tasks' | 'decisions' | 'teams' | 'rules', string> = {
  github: 'GitHub',
  tasks: 'Tasks',
  decisions: 'Decisions',
  teams: 'Teams & Agents',
  rules: 'Rules',
};

const CrewStoreContext = createContext<CrewStoreValue | null>(null);

export const CrewStoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Bootstrap & Auth
  const [bootstrap, setBootstrap] = useState<BootstrapInfo | null>(null);
  const [serverHealth, setServerHealth] = useState<ServerHealthInfo | null>(null);
  const [session, setSessionState] = useState<{ token: string; account: Account } | null>(null);
  const [knownAccounts, setKnownAccounts] = useState<Account[]>([]);
  const [prefs, setPrefsState] = useState<AppPreferences>(DEFAULT_PREFERENCES);
  const [cliProbe, setCliProbe] = useState<CliToolProbe | null>(null);
  const [providers, setProviders] = useState<ProviderSecretMeta[]>([]);
  const [providerModels, setProviderModels] = useState<
    Partial<Record<ProviderKind, ProviderModelsResult>>
  >({});

  // Projects / Rooms / Real-time Snapshot
  const [projects, setProjects] = useState<Project[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<ID | null>(null);
  const [roomSnapshot, setRoomSnapshot] = useState<RoomSnapshot | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [hostStatus, setHostStatus] = useState<HostRoomStatus | null>(null);

  // Project Auxiliary Collections
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [decisions, setDecisions] = useState<ProjectDecision[]>([]);
  const [rules, setRules] = useState<ProjectRule[]>([]);
  const [connectors, setConnectors] = useState<ConnectorConfig[]>([]);

  // Local Workbench State
  const [fileTree, setFileTree] = useState<FileTreeNode[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [terminals, setTerminals] = useState<TerminalSessionInfo[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<ID | null>(null);

  // Layout & Navigation
  const [view, setViewState] = useState<'auth' | 'home' | 'workbench' | 'settings'>('auth');
  const [railSection, setRailSectionState] = useState<RailSection>('explorer');
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [dockOpen, setDockOpen] = useState<boolean>(false);
  const [dockTab, setDockTab] = useState<'context' | 'runs' | 'files'>('context');
  const [terminalOpen, setTerminalOpen] = useState<boolean>(false);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [commandPaletteMode, setCommandPaletteMode] = useState<null | 'commands' | 'files'>(null);
  const [peopleDrawerOpen, setPeopleDrawerOpen] = useState<boolean>(false);
  const [activeThreadRequestId, setActiveThreadRequestId] = useState<ID | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState<boolean>(false);

  // Outbox, Drafts, Toasts, Dirty Files
  const [outbox, setOutbox] = useState<OutboxEntry[]>([]);
  const [draft, setDraft] = useState<RoomDraft | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [dirtyFiles, setDirtyFiles] = useState<Record<string, boolean>>({});

  // Refs for stable async callbacks & stale guards
  const bootstrapRef = useRef<BootstrapInfo | null>(null);
  bootstrapRef.current = bootstrap;
  const serverHealthRef = useRef<ServerHealthInfo | null>(null);
  serverHealthRef.current = serverHealth;
  const sessionRef = useRef<{ token: string; account: Account } | null>(null);
  sessionRef.current = session;
  const activeProjectRef = useRef<Project | null>(null);
  activeProjectRef.current = activeProject;
  const activeRoomIdRef = useRef<ID | null>(null);
  activeRoomIdRef.current = activeRoomId;
  const roomSnapshotRef = useRef<RoomSnapshot | null>(null);
  roomSnapshotRef.current = roomSnapshot;
  const roomsRef = useRef<Room[]>([]);
  roomsRef.current = rooms;
  const hostStatusRef = useRef<HostRoomStatus | null>(null);
  hostStatusRef.current = hostStatus;
  const viewRef = useRef(view);
  viewRef.current = view;
  const prevViewRef = useRef<'home' | 'workbench'>('home');
  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const outboxRef = useRef<OutboxEntry[]>(outbox);
  outboxRef.current = outbox;
  const draftTimerRef = useRef<number | null>(null);
  const fsRefreshTimerRef = useRef<number | null>(null);
  const wsGenRef = useRef<number>(0);
  const wsRef = useRef<WebSocket | null>(null);
  const lastSeqRef = useRef<number>(0);
  const providerModelsRef = useRef<Partial<Record<ProviderKind, ProviderModelsResult>>>({});
  providerModelsRef.current = providerModels;
  const modelsInFlightRef = useRef<
    Partial<Record<ProviderKind, Promise<ProviderModelsResult | null>>>
  >({});
  const modelsReqSeqRef = useRef<Partial<Record<ProviderKind, number>>>({});

  // Derived active checkout path (active room worktree takes precedence over project rootPath)
  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) ?? roomSnapshot?.room ?? null,
    [rooms, activeRoomId, roomSnapshot],
  );

  const activeCheckoutPath = useMemo(() => {
    if (activeRoom?.worktreePath) return activeRoom.worktreePath;
    if (activeProject?.rootPath) return activeProject.rootPath;
    return null;
  }, [activeRoom, activeProject]);

  const activeCheckoutPathRef = useRef<string | null>(null);
  activeCheckoutPathRef.current = activeCheckoutPath;

  // ============================================================================
  // Notifications
  // ============================================================================
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notify = useCallback((kind: ToastNotice['kind'], message: string) => {
    const id = makeId('toast');
    setToasts((prev) => [...prev.slice(-4), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, kind === 'error' ? 6000 : 3800);
  }, []);

  // ============================================================================
  // Authenticated HTTP Helper
  // ============================================================================
  const apiFetch = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const boot = bootstrapRef.current;
      if (!boot?.serviceUrl) {
        throw new Error('Crew service is not ready yet.');
      }
      const url = path.startsWith('http') ? path : `${boot.serviceUrl}${path}`;
      const headers = new Headers(init?.headers ?? {});
      const tok = sessionRef.current?.token;
      if (tok && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${tok}`);
      }
      if (init?.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }

      const res = await fetch(url, { ...init, headers });
      const text = await res.text();
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { message: text };
        }
      }

      if (res.status === 401 && !path.startsWith('/api/auth/')) {
        // Session expired — clear token scoped to this server, keep local drafts intact, return cleanly to auth
        writeStoredToken(boot.serviceUrl, null);
        sessionRef.current = null;
        setSessionState(null);
        if (boot.serverMode === 'remote' || Boolean(serverHealthRef.current?.requiresPassword)) {
          setKnownAccounts([]);
        }
        setConnectionState('disconnected');
        setViewState('auth');
        notify('warning', 'Your session expired. Sign in again — local drafts are preserved.');
        throw new Error('Session expired');
      }

      if (!res.ok) {
        const errObj = data as { error?: string; message?: string } | null;
        throw new Error(errObj?.error || errObj?.message || `Request failed (${res.status})`);
      }

      return data as T;
    },
    [notify],
  );

  // ============================================================================
  // Apply Preferences to DOM
  // ============================================================================
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = prefs.theme;
    root.dataset.reducedMotion = String(Boolean(prefs.reducedMotion));
    root.style.setProperty('--sidebar-w', `${Math.max(190, Math.min(440, prefs.sidebarWidth))}px`);
    root.style.setProperty('--dock-w', `${Math.max(320, Math.min(520, prefs.dockWidth))}px`);
    root.style.setProperty('--terminal-h', `${Math.max(110, Math.min(520, prefs.terminalHeight))}px`);
    root.style.setProperty('--editor-font-size', `${prefs.editorFontSize}px`);
    root.style.setProperty('--terminal-font-size', `${prefs.terminalFontSize}px`);
    if (typeof window !== 'undefined' && Boolean(window.crew)) {
      root.style.zoom = '';
    } else {
      const clampedZoom = Math.max(0.8, Math.min(1.4, prefs.zoom || 1));
      root.style.zoom = String(clampedZoom);
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, prefs.theme);
    } catch {
      // Ignore storage error
    }
  }, [prefs]);

  const updatePrefs = useCallback(async (patch: Partial<AppPreferences>) => {
    setPrefsState((prev) => ({ ...prev, ...patch }));
    if (window.crew?.setPrefs) {
      try {
        const updated = await window.crew.setPrefs(patch);
        setPrefsState(updated);
      } catch {
        // Keep optimistic local pref
      }
    }
  }, []);

  const loadModelsForProvider = useCallback(
    async (provider: ProviderKind, refresh = false): Promise<ProviderModelsResult | null> => {
      if (!refresh) {
        const cached = providerModelsRef.current[provider];
        if (cached && Date.now() - cached.fetchedAt < 60_000) {
          return cached;
        }
        const inFlight = modelsInFlightRef.current[provider];
        if (inFlight) {
          return inFlight;
        }
      }

      if (!window.crew?.listModels) return null;

      const reqSeq = (modelsReqSeqRef.current[provider] ?? 0) + 1;
      modelsReqSeqRef.current[provider] = reqSeq;

      const requestPromise = (async (): Promise<ProviderModelsResult | null> => {
        try {
          const result = await window.crew.listModels(provider, { refresh });
          if (!result) return null;
          if (modelsReqSeqRef.current[provider] === reqSeq) {
            providerModelsRef.current = {
              ...providerModelsRef.current,
              [provider]: result,
            };
            setProviderModels((prev) => ({
              ...prev,
              [provider]: result,
            }));
          }
          return result;
        } catch {
          return null;
        } finally {
          if (modelsReqSeqRef.current[provider] === reqSeq) {
            delete modelsInFlightRef.current[provider];
          }
        }
      })();

      modelsInFlightRef.current[provider] = requestPromise;
      return requestPromise;
    },
    [],
  );

  const warmPrefetchCliModels = useCallback(
    (probe: CliToolProbe | null | undefined) => {
      if (!probe) return;
      const installedClis: ProviderKind[] = [];
      if (probe.claude?.installed) installedClis.push('claude-cli');
      if (probe.opencode?.installed) installedClis.push('opencode-cli');
      if (probe.agy?.installed) installedClis.push('agy-cli');
      if (probe.codex?.installed) installedClis.push('codex-cli');
      for (const provider of installedClis) {
        void loadModelsForProvider(provider);
      }
    },
    [loadModelsForProvider],
  );

  const refreshCliProbe = useCallback(async (): Promise<CliToolProbe | null> => {
    if (!window.crew?.cliProbe) return null;
    const probe = await window.crew.cliProbe();
    setCliProbe(probe);
    warmPrefetchCliModels(probe);
    return probe;
  }, [warmPrefetchCliModels]);

  const refreshProviders = useCallback(async () => {
    if (!window.crew) return;
    try {
      const [provList, probe] = await Promise.all([
        window.crew.providerList(),
        window.crew.cliProbe(),
      ]);
      setProviders(provList);
      setCliProbe(probe);
      warmPrefetchCliModels(probe);
    } catch {
      // Ignore transient IPC error
    }
  }, [warmPrefetchCliModels]);

  // ============================================================================
  // Home & Project Data Refresh
  // ============================================================================
  const refreshHome = useCallback(async () => {
    if (!sessionRef.current) return;
    const isRemoteMode =
      bootstrapRef.current?.serverMode === 'remote' ||
      Boolean(serverHealthRef.current?.requiresPassword);
    try {
      const [projRes, invRes, accRes] = await Promise.all([
        apiFetch<{ projects: Project[] }>(API_ROUTES.projects),
        apiFetch<{ invitations: Invitation[] }>(API_ROUTES.invitations),
        isRemoteMode
          ? Promise.resolve(null)
          : apiFetch<{ accounts: Account[] }>(API_ROUTES.authAccounts).catch(() => null),
      ]);
      setProjects(projRes.projects ?? []);
      setInvitations(invRes.invitations ?? []);
      if (!isRemoteMode && accRes?.accounts) {
        setKnownAccounts(accRes.accounts);
      }
    } catch (err) {
      if ((err as Error).message !== 'Session expired') {
        notify('error', `Could not load workspace data: ${(err as Error).message}`);
      }
    }
  }, [apiFetch, notify]);

  const refreshFilesAndGit = useCallback(async () => {
    const cp = activeCheckoutPathRef.current;
    if (!cp || !window.crew) return;
    try {
      const [tree, git] = await Promise.all([
        window.crew.readTree(cp, 3).catch(() => [] as FileTreeNode[]),
        window.crew.gitStatus(cp).catch(() => null),
      ]);
      if (activeCheckoutPathRef.current === cp) {
        setFileTree(tree);
        setGitStatus(git);
      }
    } catch {
      // Ignore transient FS errors
    }
  }, []);

  const refreshTerminals = useCallback(async () => {
    if (!window.crew?.terminalList) return;
    try {
      const list = await window.crew.terminalList();
      setTerminals(list);
      setActiveTerminalId((curr) => {
        if (curr && list.some((t) => t.terminalId === curr && t.alive)) return curr;
        const firstAlive = list.find((t) => t.alive) ?? list[0];
        return firstAlive ? firstAlive.terminalId : null;
      });
    } catch {
      // Ignore
    }
  }, []);

  const refreshProjectData = useCallback(async () => {
    const proj = activeProjectRef.current;
    if (!proj || !sessionRef.current) return;
    try {
      const [projDetail, tasksRes, decisionsRes, rulesRes, connectorsRes] = await Promise.all([
        apiFetch<{
          project: Project;
          rooms: Room[];
          agents: AgentConfig[];
          teams: Team[];
        }>(API_ROUTES.projectById(proj.id)),
        apiFetch<{ tasks: TaskItem[] }>(API_ROUTES.projectTasks(proj.id)).catch(() => ({
          tasks: [],
        })),
        apiFetch<{ decisions: ProjectDecision[] }>(API_ROUTES.projectDecisions(proj.id)).catch(
          () => ({ decisions: [] }),
        ),
        apiFetch<{ rules: ProjectRule[] }>(API_ROUTES.projectRules(proj.id)).catch(() => ({
          rules: [],
        })),
        apiFetch<{ connectors: ConnectorConfig[] }>(
          API_ROUTES.projectConnectors(proj.id),
        ).catch(() => ({ connectors: [] })),
      ]);
      if (activeProjectRef.current?.id !== proj.id) return;
      setActiveProject(projDetail.project);
      setRooms(projDetail.rooms ?? []);
      setAgents(projDetail.agents ?? []);
      setTeams(projDetail.teams ?? []);
      setTasks(tasksRes.tasks ?? []);
      setDecisions(decisionsRes.decisions ?? []);
      setRules(rulesRes.rules ?? []);
      setConnectors(connectorsRes.connectors ?? []);
    } catch (err) {
      if ((err as Error).message !== 'Session expired') {
        notify('error', `Failed to refresh project: ${(err as Error).message}`);
      }
    }
  }, [apiFetch, notify]);

  // ============================================================================
  // Auth Actions
  // ============================================================================
  const setSession = useCallback(
    (token: string, account: Account) => {
      const serviceUrl = bootstrapRef.current?.serviceUrl;
      if (serviceUrl) {
        writeStoredToken(serviceUrl, token);
      }
      sessionRef.current = { token, account };
      setSessionState({ token, account });
      const isRemoteMode =
        bootstrapRef.current?.serverMode === 'remote' ||
        Boolean(serverHealthRef.current?.requiresPassword);
      setKnownAccounts((prev) => (isRemoteMode ? [account] : upsertById(prev, account)));
      setOutbox(loadLocalOutbox(account.id));
      setToasts((prev) => prev.filter((t) => !/sign in|session expired/i.test(t.message)));
      setViewState('home');
      void refreshHome();
      void refreshProviders();
    },
    [refreshHome, refreshProviders],
  );

  const switchAccount = useCallback(
    async (accountId: ID) => {
      try {
        const res = await apiFetch<{ session: { token: string; account: Account } }>(
          API_ROUTES.authSwitch,
          {
            method: 'POST',
            body: JSON.stringify({ accountId }),
          },
        );
        // Reset active room/project when switching identity
        setActiveProject(null);
        setActiveRoomId(null);
        setRoomSnapshot(null);
        hostStatusRef.current = null;
        setHostStatus(null);
        setRooms([]);
        setTabs([]);
        setActiveTabId('');
        setSession(res.session.token, res.session.account);
        notify('success', `Switched to ${res.session.account.displayName}`);
      } catch (err) {
        notify('error', `Could not switch account: ${(err as Error).message}`);
      }
    },
    [apiFetch, notify, setSession],
  );

  const logout = useCallback(async () => {
    try {
      if (sessionRef.current) {
        await apiFetch(API_ROUTES.authLogout, { method: 'POST' }).catch(() => null);
      }
    } finally {
      const serviceUrl = bootstrapRef.current?.serviceUrl;
      if (serviceUrl) {
        writeStoredToken(serviceUrl, null);
      }
      sessionRef.current = null;
      setSessionState(null);
      if (
        bootstrapRef.current?.serverMode === 'remote' ||
        Boolean(serverHealthRef.current?.requiresPassword)
      ) {
        setKnownAccounts([]);
      }
      setActiveProject(null);
      setActiveRoomId(null);
      setRoomSnapshot(null);
      setRooms([]);
      setTabs([]);
      setActiveTabId('');
      hostStatusRef.current = null;
      setHostStatus(null);
      setConnectionState('disconnected');
      setViewState('auth');
    }
  }, [apiFetch]);

  // ============================================================================
  // Initial Mount Bootstrap
  // ============================================================================
  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const [bootInfo, loadedPrefs, provs] = await Promise.all([
          window.crew.getBootstrap(),
          window.crew.getPrefs().catch(() => DEFAULT_PREFERENCES),
          window.crew.providerList().catch(() => [] as ProviderSecretMeta[]),
        ]);
        if (cancelled) return;
        bootstrapRef.current = bootInfo;
        setPrefsState({ ...DEFAULT_PREFERENCES, ...loadedPrefs });
        setProviders(provs);

        // Fetch server health (best-effort) to detect standalone password/token requirements
        let health: ServerHealthInfo | null = null;
        try {
          const healthRes = await fetch(`${bootInfo.serviceUrl}${API_ROUTES.health}`);
          if (healthRes.ok) {
            const parsed = (await healthRes.json()) as {
              mode?: unknown;
              requiresPassword?: unknown;
              requiresServerToken?: unknown;
            };
            health = {
              mode: typeof parsed.mode === 'string' ? parsed.mode : undefined,
              requiresPassword: Boolean(parsed.requiresPassword),
              requiresServerToken: Boolean(parsed.requiresServerToken),
            };
          }
        } catch {
          // Service may still be starting or unreachable
        }
        if (cancelled) return;
        serverHealthRef.current = health;
        setServerHealth(health);

        const isRemoteMode =
          bootInfo.serverMode === 'remote' || Boolean(health?.requiresPassword);

        // Probe local CLIs (git, gh, codex, agy, claude, opencode, python3) in background so startup is instant
        void window.crew
          .cliProbe()
          .then((probe) => {
            if (!cancelled) {
              setCliProbe(probe);
              warmPrefetchCliModels(probe);
            }
          })
          .catch(() => null);

        // Fetch local known accounts on this machine only in embedded local mode
        if (isRemoteMode) {
          setKnownAccounts([]);
        } else {
          try {
            const accRes = await fetch(`${bootInfo.serviceUrl}${API_ROUTES.authAccounts}`);
            if (accRes.ok) {
              const parsed = (await accRes.json()) as { accounts?: Account[] };
              if (!cancelled && Array.isArray(parsed.accounts)) {
                setKnownAccounts(parsed.accounts);
              }
            }
          } catch {
            // Service may still be starting
          }
        }

        // Validate saved session token scoped to this serviceUrl before revealing UI
        const savedToken = readStoredToken(bootInfo.serviceUrl);
        if (savedToken) {
          try {
            const meRes = await fetch(`${bootInfo.serviceUrl}${API_ROUTES.authMe}`, {
              headers: { Authorization: `Bearer ${savedToken}` },
            });
            if (meRes.ok) {
              const parsed = (await meRes.json()) as { account: Account; accounts?: Account[] };
              if (!cancelled && parsed.account) {
                sessionRef.current = { token: savedToken, account: parsed.account };
                setSessionState({ token: savedToken, account: parsed.account });
                if (isRemoteMode) {
                  setKnownAccounts([parsed.account]);
                } else if (Array.isArray(parsed.accounts)) {
                  setKnownAccounts(parsed.accounts);
                }
                setOutbox(loadLocalOutbox(parsed.account.id));
                setViewState('home');
                setBootstrap(bootInfo);
                // Load projects and invitations
                const [projRes, invRes] = await Promise.all([
                  fetch(`${bootInfo.serviceUrl}${API_ROUTES.projects}`, {
                    headers: { Authorization: `Bearer ${savedToken}` },
                  }).then((r) => (r.ok ? r.json() : { projects: [] })),
                  fetch(`${bootInfo.serviceUrl}${API_ROUTES.invitations}`, {
                    headers: { Authorization: `Bearer ${savedToken}` },
                  }).then((r) => (r.ok ? r.json() : { invitations: [] })),
                ]);
                if (!cancelled) {
                  setProjects((projRes as { projects?: Project[] }).projects ?? []);
                  setInvitations((invRes as { invitations?: Invitation[] }).invitations ?? []);
                }
                return;
              }
            }
          } catch {
            // Fall through to auth screen while keeping drafts
          }
          // Saved token invalid/expired
          writeStoredToken(bootInfo.serviceUrl, null);
          if (!cancelled) {
            setViewState('auth');
            setBootstrap(bootInfo);
            notify('info', 'Please sign in to resume. Your local drafts were kept safe.');
          }
        } else if (!cancelled) {
          setViewState('auth');
          setBootstrap(bootInfo);
        }
      } catch (err) {
        if (!cancelled) {
          notify('error', `Bootstrap failed: ${(err as Error).message}`);
        }
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [notify, warmPrefetchCliModels]);

  // ============================================================================
  // Navigation & Tabs
  // ============================================================================
  const setView = useCallback((nextView: 'auth' | 'home' | 'workbench' | 'settings') => {
    setViewState((curr) => {
      if (curr === 'home' || curr === 'workbench') {
        prevViewRef.current = curr;
      }
      return nextView;
    });
  }, []);

  const openSpecialTab = useCallback(
    (kind: 'github' | 'tasks' | 'decisions' | 'teams' | 'rules') => {
      const id = `special:${kind}`;
      setTabs((prev) => {
        if (prev.some((t) => t.id === id)) return prev;
        return [
          ...prev,
          {
            id,
            kind,
            title: SPECIAL_TAB_TITLES[kind],
            closable: true,
          },
        ];
      });
      setActiveTabId(id);
      setRailSectionState(kind);
    },
    [],
  );

  const setRailSection = useCallback(
    (section: RailSection) => {
      setRailSectionState(section);
      if (section === 'explorer' || section === 'git') {
        setSidebarOpen(true);
      } else {
        openSpecialTab(section);
      }
    },
    [openSpecialTab],
  );

  const openFileTab = useCallback((relativePath: string, checkoutPath?: string) => {
    const cp = checkoutPath || activeCheckoutPathRef.current || '';
    const id = `file:${cp}:${relativePath}`;
    const baseName = relativePath.split('/').pop() || relativePath;
    setTabs((prev) => {
      if (prev.some((t) => t.id === id)) return prev;
      return [
        ...prev,
        {
          id,
          kind: 'file',
          title: baseName,
          relativePath,
          checkoutPath: cp,
          dirty: false,
          closable: true,
        },
      ];
    });
    setActiveTabId(id);
  }, []);

  const openDiffTab = useCallback(
    (
      relativePath: string,
      options?: { staged?: boolean; commit?: string; checkoutPath?: string },
    ) => {
      const cp = options?.checkoutPath || activeCheckoutPathRef.current || '';
      const staged = Boolean(options?.staged);
      const commit = options?.commit;
      const id = `diff:${cp}:${relativePath}:${staged ? 'staged' : 'unstaged'}:${commit ?? ''}`;
      const baseName = relativePath.split('/').pop() || relativePath;
      const suffix = commit ? ` (${commit.slice(0, 7)})` : staged ? ' (Staged)' : ' (Diff)';
      setTabs((prev) => {
        if (prev.some((t) => t.id === id)) return prev;
        return [
          ...prev,
          {
            id,
            kind: 'diff',
            title: `${baseName}${suffix}`,
            relativePath,
            checkoutPath: cp,
            diffStaged: staged,
            diffCommit: commit,
            closable: true,
          },
        ];
      });
      setActiveTabId(id);
    },
    [],
  );

  const activateTab = useCallback((tabId: string) => {
    setActiveTabId(tabId);
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (target) {
      if (
        target.kind === 'github' ||
        target.kind === 'tasks' ||
        target.kind === 'decisions' ||
        target.kind === 'teams' ||
        target.kind === 'rules'
      ) {
        setRailSectionState(target.kind);
      }
    }
  }, []);

  const closeTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx === -1) return prev;
      if (!prev[idx].closable) return prev;
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabIdRef.current === tabId) {
        const fallback = next[Math.max(0, idx - 1)] ?? next[0];
        setActiveTabId(fallback ? fallback.id : '');
      }
      return next;
    });
  }, []);

  const markFileDirty = useCallback((relativePath: string, dirty: boolean) => {
    setDirtyFiles((prev) => {
      const next = { ...prev };
      if (dirty) next[relativePath] = true;
      else delete next[relativePath];
      return next;
    });
    setTabs((prev) =>
      prev.map((t) =>
        t.kind === 'file' && t.relativePath === relativePath ? { ...t, dirty } : t,
      ),
    );
  }, []);

  // ============================================================================
  // Host Management
  // ============================================================================
  const startHostForRoomInternal = useCallback(
    async (roomId: ID, projectId: ID, checkoutPath: string, silent = false) => {
      const tok = sessionRef.current?.token;
      if (!tok || !window.crew?.hostStartForRoom) return;
      try {
        await window.crew.grantProjectRoot(projectId, checkoutPath).catch(() => null);
        const status = await window.crew.hostStartForRoom({
          roomId,
          projectId,
          checkoutPath,
          authToken: tok,
        });
        if (activeRoomIdRef.current === roomId) {
          setHostStatus(status);
        }
        if (!silent) {
          if (status.running) {
            notify('success', `Host active (Gen #${status.generation ?? 1})`);
          } else if (status.lastError) {
            notify('error', `Host error: ${status.lastError}`);
          }
        }
      } catch (err) {
        if (!silent) {
          notify('error', `Could not start room host: ${(err as Error).message}`);
        }
      }
    },
    [notify],
  );

  const startHostForActiveRoom = useCallback(async () => {
    const roomId = activeRoomIdRef.current;
    const proj = activeProjectRef.current;
    const cp = activeCheckoutPathRef.current;
    if (!roomId || !proj || !cp) {
      notify('warning', 'Select an active project room first.');
      return;
    }
    await startHostForRoomInternal(roomId, proj.id, cp, false);
  }, [notify, startHostForRoomInternal]);

  // ============================================================================
  // Select Room & Open Project
  // ============================================================================
  const ensureConversationTab = useCallback((room: Room) => {
    const convTabId = `conv:${room.id}`;
    setTabs((prev) => {
      const nonConv = prev.filter((t) => t.kind !== 'conversation');
      const convTab: OpenTab = {
        id: convTabId,
        kind: 'conversation',
        title: room.kind === 'channel' ? `# ${room.name}` : room.name,
        roomId: room.id,
        closable: false,
      };
      return [convTab, ...nonConv];
    });
    setActiveTabId(convTabId);
  }, []);

  const selectRoom = useCallback(
    async (roomId: ID) => {
      const targetRoom = roomsRef.current.find((r) => r.id === roomId);
      setActiveRoomId(roomId);
      setActiveThreadRequestId(null);
      hostStatusRef.current = null;
      setHostStatus(null);
      lastSeqRef.current = 0;

      if (targetRoom) {
        ensureConversationTab(targetRoom);
      }

      // Load local draft immediately and reconcile with server draft
      const accountId = sessionRef.current?.account.id;
      const localDraft = accountId ? loadLocalDraft(accountId, roomId) : null;
      setDraft(localDraft);

      // Fetch snapshot and server draft in parallel
      try {
        const [snapRes, draftRes] = await Promise.all([
          apiFetch<{ snapshot: RoomSnapshot }>(API_ROUTES.roomById(roomId)),
          apiFetch<{ draft: RoomDraft | null }>(API_ROUTES.roomDraft(roomId)).catch(() => ({
            draft: null,
          })),
        ]);
        if (activeRoomIdRef.current !== roomId) return;

        const snap = snapRes.snapshot;
        setRoomSnapshot(snap);
        lastSeqRef.current = snap.lastSequence;
        ensureConversationTab(snap.room);
        setAgents(snap.agents ?? []);
        setTeams(snap.teams ?? []);

        const serverDraft = draftRes.draft;
        if (serverDraft && (!localDraft || serverDraft.updatedAt > localDraft.updatedAt)) {
          setDraft(serverDraft);
          if (accountId) saveLocalDraft(accountId, roomId, serverDraft);
        }

        // Check / start host for room checkout
        const proj = activeProjectRef.current ?? snap.project;
        const cp = snap.room.worktreePath || proj.rootPath;
        if (cp && window.crew?.hostStatus) {
          const hs = await window.crew.hostStatus(roomId).catch(() => null);
          if (activeRoomIdRef.current !== roomId) return;
          if (hs) setHostStatus(hs);
          if (!hs?.running && proj.setupState !== 'error') {
            void startHostForRoomInternal(roomId, proj.id, cp, true);
          }
        }
      } catch (err) {
        if (activeRoomIdRef.current === roomId && (err as Error).message !== 'Session expired') {
          notify('error', `Could not open room: ${(err as Error).message}`);
        }
      }
    },
    [apiFetch, ensureConversationTab, notify, startHostForRoomInternal],
  );

  const openProject = useCallback(
    async (projectId: ID) => {
      try {
        const [detail, tasksRes, decisionsRes, rulesRes, connectorsRes] = await Promise.all([
          apiFetch<{
            project: Project;
            rooms: Room[];
            agents: AgentConfig[];
            teams: Team[];
          }>(API_ROUTES.projectById(projectId)),
          apiFetch<{ tasks: TaskItem[] }>(API_ROUTES.projectTasks(projectId)).catch(() => ({
            tasks: [],
          })),
          apiFetch<{ decisions: ProjectDecision[] }>(
            API_ROUTES.projectDecisions(projectId),
          ).catch(() => ({ decisions: [] })),
          apiFetch<{ rules: ProjectRule[] }>(API_ROUTES.projectRules(projectId)).catch(() => ({
            rules: [],
          })),
          apiFetch<{ connectors: ConnectorConfig[] }>(
            API_ROUTES.projectConnectors(projectId),
          ).catch(() => ({ connectors: [] })),
        ]);

        const proj = detail.project;
        const projRooms = detail.rooms ?? [];

        // Grant project root on desktop IPC bridge before opening
        const primaryRoot = proj.rootPath;
        if (primaryRoot && window.crew?.grantProjectRoot) {
          await window.crew.grantProjectRoot(proj.id, primaryRoot).catch(() => null);
        }

        activeProjectRef.current = proj;
        roomsRef.current = projRooms;
        setActiveProject(proj);
        setRooms(projRooms);
        setAgents(detail.agents ?? []);
        setTeams(detail.teams ?? []);
        setTasks(tasksRes.tasks ?? []);
        setDecisions(decisionsRes.decisions ?? []);
        setRules(rulesRes.rules ?? []);
        setConnectors(connectorsRes.connectors ?? []);
        setTabs([]);
        setActiveTabId('');
        setDirtyFiles({});
        setRailSectionState('explorer');
        setViewState('workbench');
        prevViewRef.current = 'workbench';

        const mainRoom =
          projRooms.find((r) => r.isMain && !r.archived) ??
          projRooms.find((r) => !r.archived) ??
          projRooms[0];
        if (mainRoom) {
          await selectRoom(mainRoom.id);
        } else {
          setActiveRoomId(null);
          setRoomSnapshot(null);
          hostStatusRef.current = null;
          setHostStatus(null);
        }
        void refreshTerminals();
      } catch (err) {
        if ((err as Error).message !== 'Session expired') {
          notify('error', `Could not open project: ${(err as Error).message}`);
        }
      }
    },
    [apiFetch, notify, refreshTerminals, selectRoom],
  );

  // ============================================================================
  // Real WebSocket Connection with Generation Guard, Backoff & Gap Replay
  // ============================================================================
  useEffect(() => {
    const token = session?.token;
    const wsBase = bootstrap?.wsUrl;
    const roomId = activeRoomId;
    const active = view === 'workbench' || view === 'settings';

    if (!token || !wsBase || !roomId || !active) {
      wsGenRef.current += 1;
      if (wsRef.current) {
        try {
          wsRef.current.close(1000, 'room_inactive');
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      setConnectionState('disconnected');
      return;
    }

    const myGen = ++wsGenRef.current;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let heartbeatTimer: number | null = null;
    let fatalClosed = false;

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const sendFrame = (frame: ClientWsFrame) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify(frame));
        } catch {
          // Ignore send errors on closing socket
        }
      }
    };

    const reconcileHostStatusFromLease = (
      rawLease: (Omit<Partial<HostLease>, 'status'> & { status?: string }) | null | undefined,
      allowNullReset: boolean,
    ) => {
      if (rawLease === undefined) return;
      if (rawLease === null) {
        if (!allowNullReset) return;
        setHostStatus((prev) =>
          prev && prev.roomId === roomId
            ? { ...prev, running: false, activeAssignments: 0 }
            : prev,
        );
        return;
      }

      const status = rawLease.status;
      const leaseGen = typeof rawLease.generation === 'number' ? rawLease.generation : undefined;
      const leaseHostId = typeof rawLease.hostId === 'string' ? rawLease.hostId : undefined;

      if (status === 'released' || status === 'revoked' || status === 'expired') {
        setHostStatus((prev) => {
          if (
            prev &&
            prev.roomId === roomId &&
            typeof prev.generation === 'number' &&
            leaseGen !== undefined &&
            leaseGen < prev.generation
          ) {
            return prev;
          }
          return {
            roomId,
            running: false,
            hostId: leaseHostId ?? (prev?.roomId === roomId ? prev.hostId : undefined),
            generation: leaseGen ?? (prev?.roomId === roomId ? prev.generation : undefined),
            checkoutPath:
              prev?.roomId === roomId
                ? prev.checkoutPath
                : activeCheckoutPathRef.current ?? undefined,
            activeAssignments: 0,
            lastError:
              status === 'revoked'
                ? 'Host lease revoked'
                : status === 'expired'
                  ? 'Host lease expired'
                  : undefined,
          };
        });
      } else if (status === 'active') {
        setHostStatus((prev) => {
          if (
            prev &&
            prev.roomId === roomId &&
            typeof prev.generation === 'number' &&
            leaseGen !== undefined &&
            leaseGen < prev.generation
          ) {
            return prev;
          }
          return {
            roomId,
            running: true,
            hostId: leaseHostId ?? (prev?.roomId === roomId ? prev.hostId : undefined),
            generation: leaseGen ?? (prev?.roomId === roomId ? prev.generation : undefined),
            checkoutPath:
              prev?.roomId === roomId
                ? prev.checkoutPath
                : activeCheckoutPathRef.current ?? undefined,
            activeAssignments: prev?.roomId === roomId ? prev.activeAssignments : 0,
            lastError: undefined,
          };
        });
      }
    };

    const handleSideEffects = (ev: RoomEvent) => {
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (ev.kind === 'message.accepted') {
        const msg = (p.message ?? (p.id ? p : null)) as RoomMessage | null;
        if (msg?.clientMessageId) {
          const accountId = sessionRef.current?.account.id;
          setOutbox((prev) => {
            const next = prev.filter((e) => e.clientMessageId !== msg.clientMessageId);
            if (accountId && next.length !== prev.length) {
              saveLocalOutbox(accountId, next);
            }
            return next;
          });
        }
      } else if (ev.kind === 'proposal.applied') {
        void refreshFilesAndGit();
      } else if (ev.kind === 'lease.updated') {
        const rawLease =
          ev.payload === null
            ? null
            : 'lease' in p
              ? (p.lease as (Omit<Partial<HostLease>, 'status'> & { status?: string }) | null)
              : typeof p.hostId === 'string' ||
                  typeof p.status === 'string' ||
                  typeof p.generation === 'number'
                ? (p as Omit<Partial<HostLease>, 'status'> & { status?: string })
                : undefined;
        reconcileHostStatusFromLease(rawLease, true);
      } else if (ev.kind === 'team.updated') {
        if (Array.isArray(p.teams)) {
          setTeams(p.teams as Team[]);
        } else if (p.deleted === true || typeof p.deletedTeamId === 'string') {
          const deletedId =
            typeof p.deletedTeamId === 'string'
              ? p.deletedTeamId
              : typeof p.teamId === 'string'
                ? p.teamId
                : p.team && typeof p.team === 'object'
                  ? (p.team as Team).id
                  : undefined;
          if (deletedId) {
            setTeams((prev) => prev.filter((t) => t.id !== deletedId));
          }
        } else if (p.team && typeof p.team === 'object') {
          setTeams((prev) => upsertById(prev, p.team as Team));
        }
      } else if (ev.kind === 'agent.updated') {
        if (Array.isArray(p.agents)) {
          setAgents(p.agents as AgentConfig[]);
        } else if (p.deleted === true || typeof p.deletedAgentId === 'string') {
          const deletedId =
            typeof p.deletedAgentId === 'string'
              ? p.deletedAgentId
              : typeof p.agentId === 'string'
                ? p.agentId
                : p.agent && typeof p.agent === 'object'
                  ? (p.agent as AgentConfig).id
                  : undefined;
          if (deletedId) {
            setAgents((prev) => prev.filter((a) => a.id !== deletedId));
          }
        } else if (p.agent && typeof p.agent === 'object') {
          setAgents((prev) => upsertById(prev, p.agent as AgentConfig));
        }
      } else if (ev.kind === 'decision.updated') {
        if (Array.isArray(p.decisions)) {
          setDecisions(p.decisions as ProjectDecision[]);
        } else if (p.deleted === true || typeof p.deletedDecisionId === 'string') {
          const deletedId =
            typeof p.deletedDecisionId === 'string'
              ? p.deletedDecisionId
              : typeof p.decisionId === 'string'
                ? p.decisionId
                : p.decision && typeof p.decision === 'object'
                  ? (p.decision as ProjectDecision).id
                  : undefined;
          if (deletedId) {
            setDecisions((prev) => prev.filter((d) => d.id !== deletedId));
          }
        } else if (p.decision && typeof p.decision === 'object') {
          const dec = p.decision as ProjectDecision;
          setDecisions((prev) =>
            dec.deleted ? prev.filter((d) => d.id !== dec.id) : upsertById(prev, dec),
          );
        }
      } else if (ev.kind === 'room.updated') {
        const room = (p.room ?? (p.id ? p : null)) as Room | null;
        if (room) {
          setRooms((prev) => upsertById(prev, room));
        }
      }
    };

    const applyReplayedEvents = (events: RoomEvent[] | undefined, lastSequence?: number) => {
      const sorted = [...(events ?? [])]
        .filter((ev) => ev.roomId === roomId)
        .sort((a, b) => a.sequence - b.sequence);
      const prevSeq = Math.max(
        lastSeqRef.current,
        roomSnapshotRef.current?.room.id === roomId ? roomSnapshotRef.current.lastSequence : 0,
      );
      const freshEvents = sorted.filter((ev) => ev.sequence > prevSeq);
      const maxEventSeq = sorted.length > 0 ? sorted[sorted.length - 1].sequence : 0;

      // Pure snapshot transition first; run event side effects strictly after setRoomSnapshot.
      setRoomSnapshot((prev) => {
        if (!prev || prev.room.id !== roomId) return prev;
        let updated = prev;
        for (const ev of sorted) {
          updated = applyRoomEventToSnapshot(updated, ev);
        }
        return updated;
      });

      lastSeqRef.current = Math.max(lastSeqRef.current, lastSequence ?? 0, maxEventSeq);

      for (const ev of freshEvents) {
        handleSideEffects(ev);
      }
      setConnectionState('admitted');
    };

    const requestHttpReplayFallback = async (since: number) => {
      try {
        const res = await apiFetch<{ events: RoomEvent[]; lastSequence: number }>(
          API_ROUTES.roomEvents(roomId, since),
        );
        if (myGen !== wsGenRef.current) return;
        applyReplayedEvents(res.events, res.lastSequence);
      } catch {
        // WS reconnect will recover full snapshot
      }
    };

    const connect = (isReconnect: boolean) => {
      if (myGen !== wsGenRef.current || fatalClosed) return;
      clearTimers();

      if (wsRef.current) {
        try {
          wsRef.current.close(1000, 'replacing');
        } catch {
          // ignore
        }
        wsRef.current = null;
      }

      setConnectionState(isReconnect ? 'reconnecting' : 'joining');

      const params = new URLSearchParams({
        token,
        roomId,
      });
      if (isReconnect && lastSeqRef.current > 0) {
        params.set('since', String(lastSeqRef.current));
      }
      const wsUrl = `${wsBase}${wsBase.includes('?') ? '&' : '?'}${params.toString()}`;
      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        if (myGen !== wsGenRef.current) {
          socket.close(1000, 'stale');
          return;
        }
        reconnectAttempt = 0;
        sendFrame({ type: 'presence', status: document.hidden ? 'away' : 'online' });
        heartbeatTimer = window.setInterval(() => {
          if (myGen === wsGenRef.current) {
            sendFrame({ type: 'ping' });
          }
        }, 25000);
      };

      socket.onmessage = (msgEvent) => {
        if (myGen !== wsGenRef.current) return;
        let frame: ServerWsFrame;
        try {
          frame = JSON.parse(String(msgEvent.data)) as ServerWsFrame;
        } catch {
          return;
        }

        if (frame.type === 'room_state') {
          if (frame.snapshot.room.id !== roomId) return;
          setRoomSnapshot(frame.snapshot);
          lastSeqRef.current = frame.snapshot.lastSequence;
          setAgents(frame.snapshot.agents ?? []);
          setTeams(frame.snapshot.teams ?? []);
          reconcileHostStatusFromLease(frame.snapshot.hostLease, false);
          setConnectionState('admitted');
          return;
        }

        if (frame.type === 'room_event') {
          const ev = frame.event;
          if (ev.roomId !== roomId) return;
          const currentSnap = roomSnapshotRef.current;
          if (!currentSnap || currentSnap.room.id !== roomId) {
            // Wait for room_state or request replay
            return;
          }
          // Ephemeral presence updates carry sequence: 0 and bypass sequence/gap checks
          if (ev.kind === 'presence.updated' && ev.sequence === 0) {
            setRoomSnapshot((prev) => {
              if (!prev || prev.room.id !== roomId) return prev;
              return applyRoomEventToSnapshot(prev, ev);
            });
            return;
          }
          const knownSeq = Math.max(currentSnap.lastSequence, lastSeqRef.current);
          if (ev.sequence <= knownSeq) {
            return;
          }
          if (ev.sequence > knownSeq + 1) {
            setConnectionState('replaying');
            sendFrame({ type: 'request_replay', since: knownSeq });
            void requestHttpReplayFallback(knownSeq);
            return;
          }
          lastSeqRef.current = Math.max(lastSeqRef.current, ev.sequence);
          setRoomSnapshot((prev) => {
            if (!prev || prev.room.id !== roomId) return prev;
            return applyRoomEventToSnapshot(prev, ev);
          });
          handleSideEffects(ev);
          return;
        }

        if (frame.type === 'replay_events') {
          applyReplayedEvents(frame.events, frame.lastSequence);
          return;
        }

        if (frame.type === 'revoked') {
          fatalClosed = true;
          clearTimers();
          setConnectionState('disconnected');
          setRoomSnapshot(null);
          setActiveRoomId(null);
          setTabs((prev) => prev.filter((t) => t.roomId !== frame.roomId));
          notify('error', `Access to this room was revoked: ${frame.reason || 'Access removed'}`);
          setViewState('home');
          void refreshHome();
          return;
        }

        if (frame.type === 'error') {
          notify('error', frame.message || `Realtime error (${frame.code})`);
        }
      };

      socket.onerror = () => {
        // Handled cleanly in onclose
      };

      socket.onclose = (ev) => {
        if (myGen !== wsGenRef.current) return;
        clearTimers();
        if (wsRef.current === socket) {
          wsRef.current = null;
        }

        if (fatalClosed || ev.code === 1000) {
          setConnectionState('disconnected');
          return;
        }

        if (FATAL_WS_CLOSE_CODES.has(ev.code)) {
          fatalClosed = true;
          setConnectionState('disconnected');
          if (ev.code === 4001) {
            const serviceUrl = bootstrapRef.current?.serviceUrl;
            if (serviceUrl) {
              writeStoredToken(serviceUrl, null);
            }
            sessionRef.current = null;
            setSessionState(null);
            if (
              bootstrapRef.current?.serverMode === 'remote' ||
              Boolean(serverHealthRef.current?.requiresPassword)
            ) {
              setKnownAccounts([]);
            }
            setViewState('auth');
            notify('warning', 'Session unauthorized. Please sign in again.');
          } else if (ev.code === 4003) {
            setRoomSnapshot(null);
            setActiveRoomId(null);
            notify('error', ev.reason || 'You no longer have access to this room.');
            setViewState('home');
          } else {
            notify('warning', ev.reason || `Disconnected from room (code ${ev.code}).`);
          }
          return;
        }

        // Exponential backoff 2s..60s with 0.8..1.2 jitter
        setConnectionState('reconnecting');
        const baseDelay = Math.min(60000, 2000 * Math.pow(2, reconnectAttempt));
        const jitter = 0.8 + Math.random() * 0.4;
        const delayMs = Math.min(60000, Math.round(baseDelay * jitter));
        reconnectAttempt += 1;
        reconnectTimer = window.setTimeout(() => {
          connect(true);
        }, delayMs);
      };
    };

    connect(false);

    const onVisibilityChange = () => {
      if (myGen !== wsGenRef.current) return;
      sendFrame({ type: 'presence', status: document.hidden ? 'away' : 'online' });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearTimers();
      if (wsRef.current) {
        try {
          wsRef.current.close(1000, 'cleanup');
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
    };
  }, [session?.token, bootstrap?.wsUrl, activeRoomId, view, apiFetch, notify, refreshFilesAndGit, refreshHome]);

  // ============================================================================
  // File System Watcher & Checkout Path Sync
  // ============================================================================
  useEffect(() => {
    const cp = activeCheckoutPath;
    const proj = activeProject;
    if (!cp || !proj || !window.crew) {
      setFileTree([]);
      setGitStatus(null);
      return;
    }

    let disposed = false;
    async function attachCheckout() {
      if (!cp || !proj) return;
      await window.crew.grantProjectRoot(proj.id, cp).catch(() => null);
      if (disposed) return;
      await window.crew.watchProject(cp).catch(() => null);
      if (disposed) return;
      await refreshFilesAndGit();
    }
    void attachCheckout();

    return () => {
      disposed = true;
      window.crew.unwatchProject(cp).catch(() => null);
    };
  }, [activeCheckoutPath, activeProject, refreshFilesAndGit]);

  useEffect(() => {
    if (!window.crew?.onFsChanged) return;
    const unsub = window.crew.onFsChanged((evt) => {
      if (!activeCheckoutPathRef.current) return;
      if (evt.rootPath !== activeCheckoutPathRef.current) return;
      if (fsRefreshTimerRef.current !== null) {
        window.clearTimeout(fsRefreshTimerRef.current);
      }
      fsRefreshTimerRef.current = window.setTimeout(() => {
        fsRefreshTimerRef.current = null;
        void refreshFilesAndGit();
      }, 280);
    });
    return () => {
      unsub();
      if (fsRefreshTimerRef.current !== null) {
        window.clearTimeout(fsRefreshTimerRef.current);
        fsRefreshTimerRef.current = null;
      }
    };
  }, [refreshFilesAndGit]);

  useEffect(() => {
    if (!window.crew?.onTerminalExit) return;
    const unsub = window.crew.onTerminalExit(() => {
      void refreshTerminals();
    });
    return unsub;
  }, [refreshTerminals]);

  // Sync busy state to Electron main process for safe quit / restart guards
  useEffect(() => {
    if (!window.crew?.setBusyState) return;
    const dirtyList = Object.keys(dirtyFiles).filter((k) => dirtyFiles[k]);
    const busyTerms = terminals.filter((t) => t.alive && t.busy).length;
    const runningAgents = (roomSnapshot?.assignments ?? []).filter(
      (a) =>
        a.status === 'running' ||
        a.status === 'queued' ||
        a.status === 'waiting' ||
        a.status === 'stopping',
    ).length;
    void window.crew
      .setBusyState({
        dirtyFiles: dirtyList,
        busyTerminals: busyTerms,
        runningAgents,
      })
      .catch(() => null);
  }, [dirtyFiles, terminals, roomSnapshot?.assignments]);

  // ============================================================================
  // Outbox Messaging & Draft Persistence
  // ============================================================================
  const dispatchOutboxEntry = useCallback(
    async (entry: OutboxEntry) => {
      const accountId = sessionRef.current?.account.id;
      if (!accountId) return;

      // Mark pending
      setOutbox((prev) => {
        const next = prev.map((e) =>
          e.clientMessageId === entry.clientMessageId
            ? { ...e, status: 'pending' as const, error: undefined, updatedAt: Date.now() }
            : e,
        );
        saveLocalOutbox(accountId, next);
        return next;
      });

      try {
        const res = await apiFetch<SendMessageResult>(API_ROUTES.roomMessages(entry.roomId), {
          method: 'POST',
          body: JSON.stringify(entry.input),
        });

        // Optimistically reconcile snapshot in case WS event is slightly behind
        setRoomSnapshot((prev) => {
          if (!prev || prev.room.id !== entry.roomId) return prev;
          let assignments = prev.assignments;
          for (const a of res.assignments ?? []) {
            assignments = upsertAssignment(assignments, a);
          }
          return {
            ...prev,
            messages: upsertMessage(prev.messages, res.message),
            assignments,
            lastSequence: Math.max(prev.lastSequence, res.message.sequence),
            membershipVersion: res.membershipVersion ?? prev.membershipVersion,
          };
        });

        // Reconcile outbox: remove accepted entry now that canonical server message is recorded
        setOutbox((prev) => {
          const next = prev.filter((e) => e.clientMessageId !== entry.clientMessageId);
          saveLocalOutbox(accountId, next);
          return next;
        });
      } catch (err) {
        const message = (err as Error).message || 'Failed to send message';
        setOutbox((prev) => {
          const next = prev.map((e) =>
            e.clientMessageId === entry.clientMessageId
              ? {
                  ...e,
                  status: 'failed' as const,
                  attempts: e.attempts + 1,
                  error: message,
                  updatedAt: Date.now(),
                }
              : e,
          );
          saveLocalOutbox(accountId, next);
          return next;
        });
        notify('error', `Message not delivered: ${message}`);
      }
    },
    [apiFetch, notify],
  );

  const sendMessage = useCallback(
    async (input: Omit<SendMessageInput, 'roomId'>) => {
      const roomId = activeRoomIdRef.current;
      const accountId = sessionRef.current?.account.id;
      if (!roomId || !accountId) {
        notify('warning', 'Open a room before sending a message.');
        return;
      }

      const clientMessageId = input.clientMessageId || makeId('msg');
      const fullInput: SendMessageInput = {
        ...input,
        clientMessageId,
        roomId,
      };
      const now = Date.now();
      const entry: OutboxEntry = {
        clientMessageId,
        accountId,
        roomId,
        input: fullInput,
        status: 'persisted',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };

      // Persist locally BEFORE sending over network
      setOutbox((prev) => {
        const next = [...prev.filter((e) => e.clientMessageId !== clientMessageId), entry];
        saveLocalOutbox(accountId, next);
        return next;
      });

      // Clear local & remote draft
      setDraft(null);
      saveLocalDraft(accountId, roomId, null);
      void apiFetch(API_ROUTES.roomDraft(roomId), {
        method: 'PUT',
        body: JSON.stringify({
          text: '',
          selectedAgentIds: [],
          selectedTeams: [],
          attachments: [],
        }),
      }).catch(() => null);

      await dispatchOutboxEntry(entry);
    },
    [apiFetch, dispatchOutboxEntry, notify],
  );

  const retryOutboxEntry = useCallback(
    async (clientMessageId: ID) => {
      const existing = outboxRef.current.find((e) => e.clientMessageId === clientMessageId);
      if (!existing) return;
      await dispatchOutboxEntry(existing);
    },
    [dispatchOutboxEntry],
  );

  const saveDraft = useCallback(
    async (partial: Partial<RoomDraft>) => {
      const roomId = activeRoomIdRef.current;
      const accountId = sessionRef.current?.account.id;
      if (!roomId || !accountId) return;

      setDraft((prev) => {
        const next: RoomDraft = {
          accountId,
          roomId,
          text: partial.text ?? prev?.text ?? '',
          selectedAgentIds: partial.selectedAgentIds ?? prev?.selectedAgentIds ?? [],
          selectedTeams: partial.selectedTeams ?? prev?.selectedTeams ?? [],
          replyToMessageId:
            'replyToMessageId' in partial ? partial.replyToMessageId : prev?.replyToMessageId,
          attachments: partial.attachments ?? prev?.attachments ?? [],
          updatedAt: Date.now(),
        };
        saveLocalDraft(accountId, roomId, next);

        if (draftTimerRef.current !== null) {
          window.clearTimeout(draftTimerRef.current);
        }
        draftTimerRef.current = window.setTimeout(() => {
          draftTimerRef.current = null;
          void apiFetch(API_ROUTES.roomDraft(roomId), {
            method: 'PUT',
            body: JSON.stringify(next),
          }).catch(() => null);
        }, 350);

        return next;
      });
    },
    [apiFetch],
  );

  // ============================================================================
  // Questions, Proposals, Assignments, Plan Handoff & Sessions
  // ============================================================================
  const answerQuestion = useCallback(
    async (requestId: ID, answerText: string) => {
      const trimmed = answerText.trim();
      if (!trimmed) return;
      try {
        const res = await apiFetch<{
          request: OpenRequest;
          message: RoomMessage;
          alreadyResolved: boolean;
        }>(API_ROUTES.questionAnswer(requestId), {
          method: 'POST',
          body: JSON.stringify({
            clientMessageId: makeId('ans'),
            answerText: trimmed,
          }),
        });

        setRoomSnapshot((prev) => {
          if (!prev || prev.room.id !== res.request.roomId) return prev;
          return {
            ...prev,
            openRequests: upsertById(prev.openRequests, res.request),
            messages: res.message ? upsertMessage(prev.messages, res.message) : prev.messages,
          };
        });
        notify(
          res.alreadyResolved ? 'info' : 'success',
          res.alreadyResolved ? 'Question was already resolved.' : 'Answer sent.',
        );
      } catch (err) {
        notify('error', `Could not submit answer: ${(err as Error).message}`);
      }
    },
    [apiFetch, notify],
  );

  const approveProposal = useCallback(
    async (proposal: EditProposal) => {
      const proj = activeProjectRef.current;
      const checkoutPath = proposal.checkoutPath || activeCheckoutPathRef.current;
      if (!proj || !checkoutPath) {
        notify('error', 'No active local checkout for this proposal.');
        return;
      }

      try {
        // 1. Record decision on service & obtain fenced operationId
        const decided = await apiFetch<{ proposal: EditProposal; operationId?: ID }>(
          API_ROUTES.proposalDecide(proposal.id),
          {
            method: 'POST',
            body: JSON.stringify({ decision: 'approve' }),
          },
        );

        const updatedProposal = decided.proposal ?? proposal;
        const operationId = decided.operationId || updatedProposal.operationId || makeId('op');
        const currentHostGeneration =
          roomSnapshotRef.current?.hostLease?.generation ??
          hostStatusRef.current?.generation ??
          updatedProposal.hostGeneration;

        setRoomSnapshot((prev) => {
          if (!prev || prev.room.id !== updatedProposal.roomId) return prev;
          return { ...prev, proposals: upsertById(prev.proposals, updatedProposal) };
        });

        // CLI-managed interactive approvals (e.g. codex app-server) are executed directly
        // by the local CLI process once approved on the service — never double-execute in Desktop WriteExecutor.
        // File tree & git status refresh when AgentRunner posts the final proposal result (`proposal.applied`).
        if (isCliManagedProposal(updatedProposal)) {
          notify(
            'success',
            updatedProposal.kind === 'command'
              ? 'Approved — local CLI agent is executing the command.'
              : 'Approved — local CLI agent is applying the file edit.',
          );
          return;
        }

        // 2. Execute real fenced atomic write/command via Electron IPC
        await window.crew.grantProjectRoot(proj.id, checkoutPath).catch(() => null);
        const applyRes = await window.crew.applyProposal({
          projectRoot: proj.rootPath,
          checkoutPath,
          proposal: updatedProposal,
          currentHostGeneration,
          operationId,
          authToken: sessionRef.current?.token,
        });

        const mappedStatus: ProposalResultRequest['status'] =
          applyRes.status === 'applied'
            ? 'applied'
            : applyRes.status === 'stale_base' || applyRes.status === 'stale_generation'
              ? 'stale'
              : 'failed';

        // 3. Report real result back to service
        const resultBody: ProposalResultRequest = {
          operationId: applyRes.operationId || operationId,
          hostGeneration: currentHostGeneration,
          status: mappedStatus,
          expectedResultHash: applyRes.expectedResultHash,
          actualResultHash: applyRes.actualResultHash,
          diskConflictContent: applyRes.diskConflictContent,
          commandOutput:
            applyRes.commandOutput && applyRes.commandOutput.length > 0
              ? applyRes.commandOutput
              : mappedStatus === 'failed'
                ? applyRes.error
                : applyRes.commandOutput,
          commandExitCode: applyRes.commandExitCode,
        };

        const finalRes = await apiFetch<{ proposal: EditProposal }>(
          API_ROUTES.proposalResult(proposal.id),
          {
            method: 'POST',
            body: JSON.stringify(resultBody),
          },
        );

        setRoomSnapshot((prev) => {
          if (!prev || prev.room.id !== finalRes.proposal.roomId) return prev;
          return { ...prev, proposals: upsertById(prev.proposals, finalRes.proposal) };
        });

        if (applyRes.status === 'applied') {
          notify(
            'success',
            proposal.kind === 'command'
              ? `Command finished (exit ${applyRes.commandExitCode ?? 0})`
              : `Applied changes to ${proposal.relativePath ?? 'file'}`,
          );
        } else if (applyRes.status === 'stale_base' || applyRes.status === 'stale_generation') {
          notify(
            'warning',
            applyRes.error || 'Proposal is stale because the file or host lease changed.',
          );
        } else {
          notify('error', applyRes.error || 'Proposal failed to apply.');
        }

        // 4. Refresh local file tree & git status
        await refreshFilesAndGit();
      } catch (err) {
        notify('error', `Approval failed: ${(err as Error).message}`);
      }
    },
    [apiFetch, notify, refreshFilesAndGit],
  );

  const rejectProposal = useCallback(
    async (proposal: EditProposal, reason: string) => {
      try {
        const res = await apiFetch<{ proposal: EditProposal }>(
          API_ROUTES.proposalDecide(proposal.id),
          {
            method: 'POST',
            body: JSON.stringify({ decision: 'reject', rejectionReason: reason }),
          },
        );
        setRoomSnapshot((prev) => {
          if (!prev || prev.room.id !== res.proposal.roomId) return prev;
          return { ...prev, proposals: upsertById(prev.proposals, res.proposal) };
        });
        notify('info', 'Proposal rejected.');
      } catch (err) {
        notify('error', `Could not reject proposal: ${(err as Error).message}`);
      }
    },
    [apiFetch, notify],
  );

  const stopAssignment = useCallback(
    async (assignmentId: ID, attemptId: ID) => {
      const roomId = activeRoomIdRef.current;
      if (!roomId || !window.crew?.hostStopAssignment) return;
      try {
        const res = await window.crew.hostStopAssignment(roomId, assignmentId, attemptId);
        if (!res.ok) {
          notify('warning', res.error || 'Could not stop agent run.');
        } else {
          notify('info', 'Stop signal sent to agent.');
        }
      } catch (err) {
        notify('error', `Stop failed: ${(err as Error).message}`);
      }
    },
    [notify],
  );

  const steerAssignment = useCallback(
    async (assignmentId: ID, text: string) => {
      const roomId = activeRoomIdRef.current;
      if (!roomId || !text.trim() || !window.crew?.hostSteerAssignment) return;
      try {
        const res = await window.crew.hostSteerAssignment(roomId, assignmentId, text.trim());
        if (!res.ok) {
          notify('warning', res.error || 'Could not steer agent run.');
        } else {
          notify('success', 'Guidance sent to active run.');
        }
      } catch (err) {
        notify('error', `Steer failed: ${(err as Error).message}`);
      }
    },
    [notify],
  );

  const createBranchSession = useCallback(
    async (name: string, branchName: string, baseBranch?: string): Promise<Room | null> => {
      const proj = activeProjectRef.current;
      if (!proj) return null;
      const repoRoot = proj.rootPath;
      const cleanName = name.trim();
      const cleanBranch = branchName.trim();
      if (!cleanName || !cleanBranch) return null;

      try {
        const base =
          baseBranch ||
          roomSnapshotRef.current?.room.branch ||
          proj.defaultBranch ||
          undefined;
        const wt = await window.crew.worktreeCreate(repoRoot, cleanBranch, base);
        if (!wt.ok || !wt.worktreePath) {
          notify('error', wt.error || 'Failed to create Git worktree.');
          return null;
        }

        await window.crew.grantProjectRoot(proj.id, wt.worktreePath);

        const res = await apiFetch<{ room: Room }>(API_ROUTES.projectRooms(proj.id), {
          method: 'POST',
          body: JSON.stringify({
            kind: 'session',
            name: cleanName,
            parentRoomId: activeRoomIdRef.current ?? undefined,
            branch: wt.branch || cleanBranch,
            baseBranch: base,
            worktreePath: wt.worktreePath,
          }),
        });

        setRooms((prev) => {
          const next = upsertById(prev, res.room);
          roomsRef.current = next;
          return next;
        });
        await selectRoom(res.room.id);
        notify('success', `Created branch session "${res.room.name}" on ${res.room.branch}`);
        return res.room;
      } catch (err) {
        notify('error', `Could not create branch session: ${(err as Error).message}`);
        return null;
      }
    },
    [apiFetch, notify, selectRoom],
  );

  const createChannelOrDm = useCallback(
    async (kind: 'channel' | 'dm', name: string, memberIds?: ID[]): Promise<Room | null> => {
      const proj = activeProjectRef.current;
      if (!proj || !name.trim()) return null;
      try {
        const res = await apiFetch<{ room: Room }>(API_ROUTES.projectRooms(proj.id), {
          method: 'POST',
          body: JSON.stringify({
            kind,
            name: name.trim(),
            memberAccountIds: memberIds,
          }),
        });
        setRooms((prev) => {
          const next = upsertById(prev, res.room);
          roomsRef.current = next;
          return next;
        });
        await selectRoom(res.room.id);
        return res.room;
      } catch (err) {
        notify('error', `Could not create ${kind}: ${(err as Error).message}`);
        return null;
      }
    },
    [apiFetch, notify, selectRoom],
  );

  const implementPlan = useCallback(
    async (planKey: string, sessionName: string, branchName: string, planText: string) => {
      const proj = activeProjectRef.current;
      const parentRoomId = activeRoomIdRef.current;
      if (!proj || !parentRoomId) {
        notify('warning', 'No active session for plan handoff.');
        return;
      }

      const repoRoot = proj.rootPath;
      const baseBranch = roomSnapshotRef.current?.room.branch || proj.defaultBranch || 'main';

      try {
        let worktreePath: string | undefined;
        let finalBranch = branchName;

        const wt = await window.crew.worktreeCreate(repoRoot, branchName, baseBranch);
        if (wt.ok && wt.worktreePath) {
          worktreePath = wt.worktreePath;
          finalBranch = wt.branch || branchName;
        } else {
          // Idempotent retry: reuse existing worktree for this branch if already created
          const existingWts = await window.crew.worktreeList(repoRoot).catch(() => []);
          const matched = existingWts.find(
            (w) => w.branch === branchName || w.branch === `refs/heads/${branchName}`,
          );
          if (matched) {
            worktreePath = matched.path;
          } else {
            notify('error', wt.error || 'Could not create worktree for plan.');
            return;
          }
        }

        await window.crew.grantProjectRoot(proj.id, worktreePath);

        const res = await apiFetch<{ room: Room; message: RoomMessage; created: boolean }>(
          API_ROUTES.roomImplementPlan(parentRoomId),
          {
            method: 'POST',
            body: JSON.stringify({
              planKey,
              name: sessionName,
              branch: finalBranch,
              worktreePath,
              baseBranch,
              planText,
            }),
          },
        );

        setRooms((prev) => {
          const next = upsertById(prev, res.room);
          roomsRef.current = next;
          return next;
        });

        await selectRoom(res.room.id);
        await startHostForRoomInternal(res.room.id, proj.id, worktreePath, true);
        notify(
          'success',
          res.created
            ? `Plan handed off to "${res.room.name}" (${finalBranch})`
            : `Opened existing plan session "${res.room.name}"`,
        );
      } catch (err) {
        notify('error', `Plan handoff failed: ${(err as Error).message}`);
      }
    },
    [apiFetch, notify, selectRoom, startHostForRoomInternal],
  );

  // ============================================================================
  // Global Keyboard Shortcuts
  // ============================================================================
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inXterm = Boolean(target?.closest('.xterm'));
      const isMac = (bootstrapRef.current?.platform ?? navigator.platform)
        .toLowerCase()
        .includes('mac') || bootstrapRef.current?.platform === 'darwin';
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();

      // Escape dismisses topmost overlay or exits settings
      if (e.key === 'Escape') {
        if (commandPaletteMode !== null) {
          e.preventDefault();
          setCommandPaletteMode(null);
          return;
        }
        if (newProjectOpen) {
          e.preventDefault();
          setNewProjectOpen(false);
          return;
        }
        if (peopleDrawerOpen) {
          e.preventDefault();
          setPeopleDrawerOpen(false);
          return;
        }
        if (activeThreadRequestId) {
          e.preventDefault();
          setActiveThreadRequestId(null);
          return;
        }
        if (viewRef.current === 'settings') {
          if (e.defaultPrevented) return;
          const activeEl = document.activeElement as HTMLElement | null;
          const tag = activeEl?.tagName?.toUpperCase();
          const isEditable =
            tag === 'INPUT' ||
            tag === 'TEXTAREA' ||
            tag === 'SELECT' ||
            Boolean(activeEl?.isContentEditable) ||
            Boolean(activeEl?.closest?.('[contenteditable="true"], [contenteditable=""]'));
          if (isEditable) {
            return;
          }
          e.preventDefault();
          setViewState(activeProjectRef.current ? prevViewRef.current : 'home');
          return;
        }
        return;
      }

      // Ctrl+` or Mod+` or Mod+J toggles terminal in workbench
      if (
        viewRef.current === 'workbench' &&
        ((e.ctrlKey && e.key === '`') || (mod && e.key === '`') || (mod && !e.shiftKey && key === 'j'))
      ) {
        e.preventDefault();
        setTerminalOpen((prev) => !prev);
        return;
      }

      // Preserve bare Ctrl keys inside xterm on macOS
      if (inXterm && !e.metaKey && isMac) {
        return;
      }

      if (!mod) return;

      // ⌘, Settings toggle
      if (key === ',' && sessionRef.current) {
        e.preventDefault();
        if (viewRef.current === 'settings') {
          setViewState(activeProjectRef.current ? prevViewRef.current : 'home');
        } else {
          setView('settings');
        }
        return;
      }

      if (viewRef.current !== 'workbench') return;

      // ⌘K Command Palette
      if (!e.shiftKey && key === 'k') {
        e.preventDefault();
        setCommandPaletteMode((prev) => (prev === 'commands' ? null : 'commands'));
        return;
      }

      // ⌘P Quick Open Files
      if (!e.shiftKey && key === 'p') {
        e.preventDefault();
        setCommandPaletteMode((prev) => (prev === 'files' ? null : 'files'));
        return;
      }

      // ⌘B Toggle Sidebar
      if (!e.shiftKey && key === 'b') {
        e.preventDefault();
        setSidebarOpen((prev) => !prev);
        return;
      }

      // ⌘W Close Active Closable Tab
      if (!e.shiftKey && key === 'w') {
        const curr = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (curr?.closable) {
          e.preventDefault();
          closeTab(curr.id);
        }
        return;
      }

      // ⌘⇧E Explorer
      if (e.shiftKey && key === 'e') {
        e.preventDefault();
        setRailSection('explorer');
        return;
      }

      // ⌘⇧G Git
      if (e.shiftKey && key === 'g') {
        e.preventDefault();
        setRailSection('git');
        return;
      }

      // ⌘⇧H GitHub
      if (e.shiftKey && key === 'h') {
        e.preventDefault();
        setRailSection('github');
        return;
      }

      // ⌘⇧T Tasks
      if (e.shiftKey && key === 't') {
        e.preventDefault();
        setRailSection('tasks');
        return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeThreadRequestId,
    closeTab,
    commandPaletteMode,
    newProjectOpen,
    peopleDrawerOpen,
    setRailSection,
    setView,
  ]);

  const value = useMemo<CrewStoreValue>(
    () => ({
      bootstrap,
      serverHealth,
      session,
      knownAccounts,
      prefs,
      cliProbe,
      providers,
      providerModels,
      projects,
      invitations,
      activeProject,
      rooms,
      activeRoomId,
      roomSnapshot,
      connectionState,
      hostStatus,
      agents,
      teams,
      tasks,
      decisions,
      rules,
      connectors,
      activeCheckoutPath,
      fileTree,
      gitStatus,
      terminals,
      activeTerminalId,
      view,
      railSection,
      sidebarOpen,
      dockOpen,
      dockTab,
      terminalOpen,
      tabs,
      activeTabId,
      commandPaletteMode,
      peopleDrawerOpen,
      activeThreadRequestId,
      newProjectOpen,
      outbox,
      draft,
      toasts,
      dirtyFiles,
      setSession,
      switchAccount,
      logout,
      refreshHome,
      updatePrefs,
      refreshProviders,
      refreshCliProbe,
      loadModelsForProvider,
      setView,
      setRailSection,
      setSidebarOpen,
      setDockOpen,
      setDockTab,
      setTerminalOpen,
      setCommandPaletteMode,
      setPeopleDrawerOpen,
      setActiveThreadRequestId,
      setNewProjectOpen,
      openProject,
      selectRoom,
      createBranchSession,
      createChannelOrDm,
      implementPlan,
      openFileTab,
      openDiffTab,
      openSpecialTab,
      activateTab,
      closeTab,
      markFileDirty,
      sendMessage,
      retryOutboxEntry,
      saveDraft,
      answerQuestion,
      approveProposal,
      rejectProposal,
      stopAssignment,
      steerAssignment,
      startHostForActiveRoom,
      refreshFilesAndGit,
      refreshProjectData,
      refreshTerminals,
      setActiveTerminalId,
      notify,
      dismissToast,
      apiFetch,
    }),
    [
      bootstrap,
      serverHealth,
      session,
      knownAccounts,
      prefs,
      cliProbe,
      providers,
      providerModels,
      projects,
      invitations,
      activeProject,
      rooms,
      activeRoomId,
      roomSnapshot,
      connectionState,
      hostStatus,
      agents,
      teams,
      tasks,
      decisions,
      rules,
      connectors,
      activeCheckoutPath,
      fileTree,
      gitStatus,
      terminals,
      activeTerminalId,
      view,
      railSection,
      sidebarOpen,
      dockOpen,
      dockTab,
      terminalOpen,
      tabs,
      activeTabId,
      commandPaletteMode,
      peopleDrawerOpen,
      activeThreadRequestId,
      newProjectOpen,
      outbox,
      draft,
      toasts,
      dirtyFiles,
      setSession,
      switchAccount,
      logout,
      refreshHome,
      updatePrefs,
      refreshProviders,
      refreshCliProbe,
      loadModelsForProvider,
      setView,
      setRailSection,
      openProject,
      selectRoom,
      createBranchSession,
      createChannelOrDm,
      implementPlan,
      openFileTab,
      openDiffTab,
      openSpecialTab,
      activateTab,
      closeTab,
      markFileDirty,
      sendMessage,
      retryOutboxEntry,
      saveDraft,
      answerQuestion,
      approveProposal,
      rejectProposal,
      stopAssignment,
      steerAssignment,
      startHostForActiveRoom,
      refreshFilesAndGit,
      refreshProjectData,
      refreshTerminals,
      notify,
      dismissToast,
      apiFetch,
    ],
  );

  return <CrewStoreContext.Provider value={value}>{children}</CrewStoreContext.Provider>;
};

export function useCrewStore(): CrewStoreValue {
  const ctx = useContext(CrewStoreContext);
  if (!ctx) {
    throw new Error('useCrewStore must be used within a CrewStoreProvider');
  }
  return ctx;
}
