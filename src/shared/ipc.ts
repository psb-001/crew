// Typed Desktop <-> Renderer IPC bridge contract (`window.crew`).
import type {
  AppPreferences,
  EditProposal,
  ID,
  ProviderKind,
} from './contracts';

export interface BootstrapInfo {
  serviceUrl: string;
  wsUrl: string;
  serverMode?: 'embedded' | 'remote';
  appVersion: string;
  platform: string;
  dataDir: string;
}

export interface ServerConfigState {
  mode: 'embedded' | 'remote';
  remoteUrl?: string;
  updatedAt?: number;
}

export interface ServerProbeResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  mode?: string;
  serviceUrl?: string;
  wsUrl?: string;
}

export interface DirectoryInspection {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  gitRoot?: string;
  isNestedInsideRepo: boolean;
  currentBranch?: string;
  remoteOrigin?: string;
  githubRepo?: string;
  gitAvailable: boolean;
  error?: string;
}

export interface FileTreeNode {
  name: string;
  relativePath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  size?: number;
  children?: FileTreeNode[];
}

export interface FileReadResult {
  relativePath: string;
  absolutePath: string;
  content?: string;
  base64DataUrl?: string;
  sha256: string;
  size: number;
  isBinary: boolean;
  isImage: boolean;
  mimeType: string;
  lineEnding: 'lf' | 'crlf' | 'mixed' | 'none';
}

export interface FileWriteResult {
  relativePath: string;
  sha256: string;
  size: number;
  conflict?: boolean;
  currentDiskSha256?: string;
  currentDiskContent?: string;
}

export interface SearchMatch {
  relativePath: string;
  line: number;
  column: number;
  lineText: string;
  matchText: string;
}

export interface SearchResult {
  query: string;
  matches: SearchMatch[];
  filesScanned: number;
  truncated: boolean;
  canceled: boolean;
}

export interface ReplaceResult {
  filesAffected: number;
  replacementsCount: number;
  dryRun: boolean;
  changedFiles: string[];
}

export interface GitFileStatus {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatusResult {
  branch: string;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  clean: boolean;
}

export interface GitDiffResult {
  path?: string;
  unified: string;
  oldContent: string;
  newContent: string;
  isUntracked?: boolean;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  refs: string;
}

export interface GitWorktreeInfo {
  path: string;
  head: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  isMain: boolean;
}

export interface ProposalApplyInput {
  projectRoot: string;
  checkoutPath: string;
  proposal: EditProposal;
  currentHostGeneration: number;
  operationId: ID;
  authToken?: string;
}

export interface ProposalApplyResult {
  status: 'applied' | 'stale_base' | 'stale_generation' | 'denied_root' | 'failed';
  operationId: ID;
  baseHash?: string;
  expectedResultHash?: string;
  actualResultHash?: string;
  diskConflictContent?: string;
  commandOutput?: string;
  commandExitCode?: number | null;
  error?: string;
}

export interface TerminalSessionInfo {
  terminalId: ID;
  cwd: string;
  title: string;
  pid: number;
  alive: boolean;
  busy: boolean;
  createdAt: number;
}

export interface ProviderSecretMeta {
  provider: ProviderKind;
  configured: boolean;
  hint?: string;
  baseUrl?: string;
  defaultModel?: string;
  updatedAt?: number;
}

export interface CliBinaryProbe {
  installed: boolean;
  path?: string;
  version?: string;
  authenticated?: boolean;
  detail?: string;
  protocol?: 'json-rpc' | 'stream-json' | 'jsonl' | 'ndjson';
}

export interface CliToolProbe {
  codex: CliBinaryProbe;
  agy: CliBinaryProbe;
  claude: CliBinaryProbe;
  opencode: CliBinaryProbe;
  gh: { installed: boolean; authenticated: boolean; login?: string; path?: string };
  git: { installed: boolean; version?: string };
  python3: { installed: boolean; version?: string };
}

export type ModelSourceKind = 'cli-live' | 'cli-catalog' | 'api-live' | 'api-catalog';

export interface ProviderModelOption {
  id: string;
  label: string;
  provider: ProviderKind;
  group?: string;
  source: ModelSourceKind;
  description?: string;
}

export interface ProviderModelsResult {
  provider: ProviderKind;
  models: ProviderModelOption[];
  source: ModelSourceKind;
  fetchedAt: number;
  error?: string;
}

export interface GitHubStatusResult {
  ghInstalled: boolean;
  authenticated: boolean;
  login?: string;
  repo?: string;
  error?: string;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  state: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  url: string;
  updatedAt: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  body?: string;
  mergeable?: string;
  comments?: Array<{ author: string; body: string; createdAt: string }>;
  commits?: Array<{ oid: string; messageHeadline: string; authors: string[] }>;
}

export interface GitHubIssue {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  url: string;
  updatedAt: string;
  body?: string;
  comments?: Array<{ author: string; body: string; createdAt: string }>;
}

export interface HostRoomStatus {
  roomId: ID;
  running: boolean;
  hostId?: ID;
  generation?: number;
  checkoutPath?: string;
  activeAssignments: number;
  lastError?: string;
}

export type Unsubscribe = () => void;

export interface CrewBridge {
  // Bootstrap & Window
  getBootstrap(): Promise<BootstrapInfo>;
  getPrefs(): Promise<AppPreferences>;
  setPrefs(patch: Partial<AppPreferences>): Promise<AppPreferences>;
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  revealInFinder(targetPath: string): Promise<{ ok: boolean }>;
  setBusyState(busy: { dirtyFiles: string[]; busyTerminals: number; runningAgents: number }): Promise<void>;
  requestRestart(): Promise<{ deferred: boolean; reasons: string[] }>;

  // Remote Team Server Connectivity
  serverGetConfig(): Promise<ServerConfigState>;
  serverSaveConfig(input: {
    mode: 'embedded' | 'remote';
    remoteUrl?: string;
  }): Promise<{ ok: boolean; config?: ServerConfigState; error?: string }>;
  serverTestConnection(url: string): Promise<ServerProbeResult>;

  // Directory & Filesystem (strictly root-contained)
  pickDirectory(): Promise<{ canceled: boolean; path?: string }>;
  inspectDirectory(dirPath: string): Promise<DirectoryInspection>;
  grantProjectRoot(projectId: ID, rootPath: string): Promise<{ ok: boolean; canonicalPath?: string; error?: string }>;
  readTree(rootPath: string, maxDepth?: number): Promise<FileTreeNode[]>;
  readChildren(rootPath: string, relativePath: string): Promise<FileTreeNode[]>;
  listFiles(rootPath: string): Promise<string[]>;
  readFile(rootPath: string, relativePath: string): Promise<FileReadResult>;
  writeFile(rootPath: string, relativePath: string, content: string, expectedSha256?: string): Promise<FileWriteResult>;
  createEntry(rootPath: string, relativePath: string, kind: 'file' | 'directory', content?: string): Promise<{ ok: boolean; error?: string }>;
  renameEntry(rootPath: string, oldRelativePath: string, newRelativePath: string): Promise<{ ok: boolean; error?: string }>;
  deleteEntry(rootPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }>;
  searchInFiles(rootPath: string, query: string, options?: { regex?: boolean; caseSensitive?: boolean; generation?: number }): Promise<SearchResult>;
  replaceInFiles(rootPath: string, query: string, replacement: string, options?: { dryRun?: boolean; regex?: boolean; caseSensitive?: boolean; includePaths?: string[] }): Promise<ReplaceResult>;
  watchProject(rootPath: string): Promise<{ ok: boolean }>;
  unwatchProject(rootPath: string): Promise<{ ok: boolean }>;
  onFsChanged(cb: (evt: { rootPath: string; relativePath: string; eventType: string }) => void): Unsubscribe;

  // Git & Worktrees
  gitStatus(checkoutPath: string): Promise<GitStatusResult>;
  gitDiff(checkoutPath: string, options?: { relativePath?: string; staged?: boolean; commit?: string }): Promise<GitDiffResult>;
  gitLog(checkoutPath: string, limit?: number): Promise<GitCommitEntry[]>;
  gitStage(checkoutPath: string, paths: string[]): Promise<{ ok: boolean; error?: string }>;
  gitUnstage(checkoutPath: string, paths: string[]): Promise<{ ok: boolean; error?: string }>;
  gitDiscard(checkoutPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }>;
  gitCommit(checkoutPath: string, message: string): Promise<{ ok: boolean; hash?: string; error?: string }>;
  gitPush(checkoutPath: string): Promise<{ ok: boolean; output?: string; error?: string }>;
  gitBranches(checkoutPath: string): Promise<{ current: string; local: string[]; remote: string[] }>;
  worktreeList(repoRoot: string): Promise<GitWorktreeInfo[]>;
  worktreeCreate(repoRoot: string, branchName: string, baseBranch?: string): Promise<{ ok: boolean; worktreePath?: string; branch?: string; error?: string }>;
  worktreeDelete(repoRoot: string, worktreePath: string, force?: boolean): Promise<{ ok: boolean; error?: string }>;

  // Fenced Atomic Proposal Execution
  applyProposal(input: ProposalApplyInput): Promise<ProposalApplyResult>;

  // Interactive PTY Terminal
  terminalCreate(cwd: string, options?: { title?: string; cols?: number; rows?: number }): Promise<TerminalSessionInfo>;
  terminalWrite(terminalId: ID, data: string): Promise<{ ok: boolean }>;
  terminalResize(terminalId: ID, cols: number, rows: number): Promise<{ ok: boolean }>;
  terminalKill(terminalId: ID): Promise<{ ok: boolean }>;
  terminalList(): Promise<TerminalSessionInfo[]>;
  onTerminalData(cb: (evt: { terminalId: ID; data: string }) => void): Unsubscribe;
  onTerminalExit(cb: (evt: { terminalId: ID; exitCode: number | null }) => void): Unsubscribe;

  // Real GitHub CLI Integration
  githubStatus(checkoutPath: string): Promise<GitHubStatusResult>;
  githubPrList(checkoutPath: string, state?: 'open' | 'closed' | 'all'): Promise<{ ok: boolean; items: GitHubPullRequest[]; error?: string }>;
  githubPrView(checkoutPath: string, number: number): Promise<{ ok: boolean; item?: GitHubPullRequest; error?: string }>;
  githubPrDiff(checkoutPath: string, number: number): Promise<{ ok: boolean; diff?: string; error?: string }>;
  githubPrComment(checkoutPath: string, number: number, body: string): Promise<{ ok: boolean; error?: string }>;
  githubPrCreate(checkoutPath: string, input: { title: string; body: string; base?: string; draft?: boolean }): Promise<{ ok: boolean; url?: string; error?: string }>;
  githubIssueList(checkoutPath: string, state?: 'open' | 'closed' | 'all'): Promise<{ ok: boolean; items: GitHubIssue[]; error?: string }>;
  githubIssueView(checkoutPath: string, number: number): Promise<{ ok: boolean; item?: GitHubIssue; error?: string }>;
  githubIssueComment(checkoutPath: string, number: number, body: string): Promise<{ ok: boolean; error?: string }>;

  // Real Agent Host & Encrypted BYOK Provider Keys
  hostStartForRoom(input: { roomId: ID; projectId: ID; checkoutPath: string; authToken: string }): Promise<HostRoomStatus>;
  hostStopForRoom(roomId: ID): Promise<{ ok: boolean }>;
  hostStatus(roomId: ID): Promise<HostRoomStatus>;
  hostStopAssignment(roomId: ID, assignmentId: ID, attemptId: ID): Promise<{ ok: boolean; error?: string }>;
  hostSteerAssignment(roomId: ID, assignmentId: ID, text: string): Promise<{ ok: boolean; error?: string }>;
  providerList(): Promise<ProviderSecretMeta[]>;
  providerSaveKey(input: { provider: ProviderKind; apiKey?: string; baseUrl?: string; defaultModel?: string }): Promise<ProviderSecretMeta>;
  providerDeleteKey(provider: ProviderKind): Promise<{ ok: boolean }>;
  providerTest(input: { provider: ProviderKind; apiKey?: string; baseUrl?: string; model?: string }): Promise<{ ok: boolean; latencyMs?: number; message: string }>;
  cliProbe(): Promise<CliToolProbe>;
  listModels(provider: ProviderKind, options?: { refresh?: boolean }): Promise<ProviderModelsResult>;
}

declare global {
  interface Window {
    crew: CrewBridge;
  }
}
