// Locked Renderer Store types shared across UI Shell (Worker 5), Room/Editor/Terminal (Worker 6), and Workspace Pages (Worker 7).
import type {
  Account,
  AgentConfig,
  AppPreferences,
  ConnectorConfig,
  EditProposal,
  ID,
  Invitation,
  OutboxEntry,
  Project,
  ProjectDecision,
  ProjectRule,
  ProviderKind,
  Room,
  RoomDraft,
  RoomSnapshot,
  SendMessageInput,
  TaskItem,
  Team,
} from '../../shared/contracts';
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

export type RailSection = 'explorer' | 'git' | 'github' | 'tasks' | 'decisions' | 'teams' | 'rules';

export type CenterTabKind =
  | 'conversation'
  | 'file'
  | 'diff'
  | 'github'
  | 'tasks'
  | 'decisions'
  | 'teams'
  | 'rules';

export interface OpenTab {
  id: string;
  kind: CenterTabKind;
  title: string;
  roomId?: ID;
  relativePath?: string;
  checkoutPath?: string;
  diffStaged?: boolean;
  diffCommit?: string;
  dirty?: boolean;
  closable: boolean;
}

export type ConnectionState = 'disconnected' | 'joining' | 'replaying' | 'admitted' | 'reconnecting';

export interface ToastNotice {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface ServerHealthInfo {
  requiresPassword: boolean;
  requiresServerToken: boolean;
  mode?: string;
}

export interface CrewStoreValue {
  // Bootstrap & Auth
  bootstrap: BootstrapInfo | null;
  serverHealth: ServerHealthInfo | null;
  session: { token: string; account: Account } | null;
  knownAccounts: Account[];
  prefs: AppPreferences;
  cliProbe: CliToolProbe | null;
  providers: ProviderSecretMeta[];
  providerModels: Partial<Record<ProviderKind, ProviderModelsResult>>;

  // Home / Projects / Invitations
  projects: Project[];
  invitations: Invitation[];
  activeProject: Project | null;
  rooms: Room[];
  activeRoomId: ID | null;
  roomSnapshot: RoomSnapshot | null;
  connectionState: ConnectionState;
  hostStatus: HostRoomStatus | null;

  // Project auxiliary collections (real SQLite data)
  agents: AgentConfig[];
  teams: Team[];
  tasks: TaskItem[];
  decisions: ProjectDecision[];
  rules: ProjectRule[];
  connectors: ConnectorConfig[];

  // Local workbench state (real FS / Git / Terminal)
  activeCheckoutPath: string | null;
  fileTree: FileTreeNode[];
  gitStatus: GitStatusResult | null;
  terminals: TerminalSessionInfo[];
  activeTerminalId: ID | null;

  // Layout & Navigation
  view: 'auth' | 'home' | 'workbench' | 'settings';
  railSection: RailSection;
  sidebarOpen: boolean;
  dockOpen: boolean;
  dockTab: 'context' | 'runs' | 'files';
  terminalOpen: boolean;
  tabs: OpenTab[];
  activeTabId: string;
  commandPaletteMode: null | 'commands' | 'files';
  peopleDrawerOpen: boolean;
  activeThreadRequestId: ID | null;
  newProjectOpen: boolean;

  // Outbox & Drafts
  outbox: OutboxEntry[];
  draft: RoomDraft | null;
  toasts: ToastNotice[];
  dirtyFiles: Record<string, boolean>;

  // Actions — Auth & Account
  setSession(token: string, account: Account): void;
  switchAccount(accountId: ID): Promise<void>;
  logout(): Promise<void>;
  refreshHome(): Promise<void>;
  updatePrefs(patch: Partial<AppPreferences>): Promise<void>;
  refreshProviders(): Promise<void>;
  refreshCliProbe(): Promise<CliToolProbe | null>;
  loadModelsForProvider(provider: ProviderKind, refresh?: boolean): Promise<ProviderModelsResult | null>;

  // Actions — Navigation & Layout
  setView(view: 'auth' | 'home' | 'workbench' | 'settings'): void;
  setRailSection(section: RailSection): void;
  setSidebarOpen(open: boolean): void;
  setDockOpen(open: boolean): void;
  setDockTab(tab: 'context' | 'runs' | 'files'): void;
  setTerminalOpen(open: boolean): void;
  setCommandPaletteMode(mode: null | 'commands' | 'files'): void;
  setPeopleDrawerOpen(open: boolean): void;
  setActiveThreadRequestId(id: ID | null): void;
  setNewProjectOpen(open: boolean): void;

  // Actions — Projects, Rooms, Tabs
  openProject(projectId: ID): Promise<void>;
  selectRoom(roomId: ID): Promise<void>;
  createBranchSession(name: string, branchName: string, baseBranch?: string): Promise<Room | null>;
  createChannelOrDm(kind: 'channel' | 'dm', name: string, memberIds?: ID[]): Promise<Room | null>;
  implementPlan(planKey: string, sessionName: string, branchName: string, planText: string): Promise<void>;
  openFileTab(relativePath: string, checkoutPath?: string): void;
  openDiffTab(relativePath: string, options?: { staged?: boolean; commit?: string; checkoutPath?: string }): void;
  openSpecialTab(kind: 'github' | 'tasks' | 'decisions' | 'teams' | 'rules'): void;
  activateTab(tabId: string): void;
  closeTab(tabId: string): void;
  markFileDirty(relativePath: string, dirty: boolean): void;

  // Actions — Room Messaging, Proposals, Questions, Host
  sendMessage(input: Omit<SendMessageInput, 'roomId'>): Promise<void>;
  retryOutboxEntry(clientMessageId: ID): Promise<void>;
  saveDraft(draft: Partial<RoomDraft>): Promise<void>;
  answerQuestion(requestId: ID, answerText: string): Promise<void>;
  approveProposal(proposal: EditProposal): Promise<void>;
  rejectProposal(proposal: EditProposal, reason: string): Promise<void>;
  stopAssignment(assignmentId: ID, attemptId: ID): Promise<void>;
  steerAssignment(assignmentId: ID, text: string): Promise<void>;
  startHostForActiveRoom(): Promise<void>;

  // Actions — Refresh & Sync
  refreshFilesAndGit(): Promise<void>;
  refreshProjectData(): Promise<void>;
  refreshTerminals(): Promise<void>;
  setActiveTerminalId(id: ID | null): void;
  notify(kind: ToastNotice['kind'], message: string): void;
  dismissToast(id: string): void;

  // Authenticated HTTP helper for feature panels
  apiFetch<T>(path: string, init?: RequestInit): Promise<T>;
}
