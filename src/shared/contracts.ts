// Shared domain contracts for Crew — locked across Service, Desktop, Host, and Renderer.

export type ID = string;

export type AccountStatus = 'active' | 'suspended' | 'closed';
export type AuthProvider = 'local' | 'github';

export interface Account {
  id: ID;
  handle: string;
  displayName: string;
  email?: string;
  avatarColor: string;
  status: AccountStatus;
  authProvider: AuthProvider;
  githubLogin?: string;
  createdAt: number;
}

export interface IdentityLink {
  id: ID;
  accountId: ID;
  provider: AuthProvider;
  providerSubject: string;
  verifiedAt: number;
}

export type LoginAttemptStatus = 'pending' | 'completed' | 'canceled' | 'expired';

export interface LoginAttempt {
  attemptId: ID;
  provider: AuthProvider;
  mode: 'signin' | 'create';
  returnScreen: 'home' | 'invite' | 'room';
  inviteCode?: string;
  status: LoginAttemptStatus;
  generation: number;
  createdAt: number;
  expiresAt: number;
}

export interface AuthSession {
  token: string;
  account: Account;
  deviceId: string;
  createdAt: number;
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface Invitation {
  id: ID;
  code: string;
  projectId: ID;
  projectName: string;
  roomId?: ID;
  invitedByAccountId: ID;
  invitedByName: string;
  offeredRole: 'member' | 'observer';
  targetHandle?: string;
  status: InvitationStatus;
  createdAt: number;
  expiresAt: number;
}

export type ProjectSetupState = 'requested' | 'registered' | 'checkout_ready' | 'host_ready' | 'error';

export interface Project {
  id: ID;
  name: string;
  slug: string;
  ownerAccountId: ID;
  rootPath: string;
  gitRoot?: string;
  defaultBranch: string;
  remoteOrigin?: string;
  githubRepo?: string;
  mode: 'local' | 'cloud';
  setupState: ProjectSetupState;
  setupError?: string;
  memberCount?: number;
  sessionCount?: number;
  createdAt: number;
  updatedAt: number;
}

export type RoomKind = 'session' | 'channel' | 'dm';
export type ApprovalPolicy = 'owner' | 'majority' | 'unanimous' | 'auto';

export interface Room {
  id: ID;
  projectId: ID;
  kind: RoomKind;
  name: string;
  slug: string;
  parentRoomId?: ID;
  branch?: string;
  baseBranch?: string;
  worktreePath?: string;
  isMain: boolean;
  planOnly: boolean;
  approvalPolicy: ApprovalPolicy;
  archived: boolean;
  lastSequence: number;
  unreadCount?: number;
  createdAt: number;
  updatedAt: number;
}

export type ParticipantKind = 'human' | 'agent';
export type MemberRole = 'owner' | 'member' | 'observer' | 'agent';

export interface RoomMember {
  roomId: ID;
  participantId: ID;
  participantKind: ParticipantKind;
  displayName: string;
  handle: string;
  role: MemberRole;
  canWrite: boolean;
  canInvite: boolean;
  canApprove: boolean;
  joinedAt: number;
  accessRevision: number;
  accessSinceSequence?: number;
}

export type ProviderKind =
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'openai-compatible'
  | 'codex-cli'
  | 'agy-cli'
  | 'claude-cli'
  | 'opencode-cli';

export const CLI_PROVIDERS: readonly ProviderKind[] = [
  'codex-cli',
  'agy-cli',
  'claude-cli',
  'opencode-cli',
] as const;

export function isCliProvider(provider: ProviderKind): boolean {
  return (
    provider === 'codex-cli' ||
    provider === 'agy-cli' ||
    provider === 'claude-cli' ||
    provider === 'opencode-cli'
  );
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export interface AgentCapabilities {
  read: boolean;
  proposeEdit: boolean;
  runCommand: boolean;
  askQuestion: boolean;
}

export interface AgentConfig {
  id: ID;
  projectId: ID;
  name: string;
  handle: string;
  description: string;
  instructions: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  effort: EffortLevel;
  capabilities: AgentCapabilities;
  active: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface Team {
  id: ID;
  projectId: ID;
  name: string;
  instructions: string;
  revision: number;
  archivedAt?: number;
  memberAgentIds: ID[];
  updatedAt: number;
}

export type MentionAdmissionStatus =
  | 'will_receive'
  | 'reference_only'
  | 'needs_invitation'
  | 'excluded_dm_outsider'
  | 'unavailable'
  | 'stale_team';

export interface MentionAdmissionItem {
  id: ID;
  kind: 'human' | 'agent' | 'team';
  displayName: string;
  handle: string;
  status: MentionAdmissionStatus;
  reason?: string;
  teamRevision?: number;
  resolvedAgentIds?: ID[];
}

export type MessagePurpose = 'request' | 'discussion' | 'answer' | 'final' | 'system';

export interface MessageAttachment {
  id: ID;
  name: string;
  relativePath?: string;
  mimeType: string;
  size: number;
  contentSnippet?: string;
}

export interface TeamSelectionRef {
  teamId: ID;
  revision: number;
}

export interface RoomMessage {
  id: ID;
  roomId: ID;
  sequence: number;
  clientMessageId: ID;
  authorId: ID;
  authorKind: 'human' | 'agent' | 'system';
  authorName: string;
  parentMessageId?: ID;
  resolvesRequestId?: ID;
  purpose: MessagePurpose;
  text: string;
  recipients: ID[];
  teamSelections: TeamSelectionRef[];
  attachments: MessageAttachment[];
  createdAt: number;
}

export type AssignmentStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'blocked';

export interface ActivityEntry {
  id: ID;
  kind: 'thinking' | 'tool_call' | 'tool_result' | 'plan' | 'notice' | 'error';
  label: string;
  detail?: string;
  status?: 'running' | 'done' | 'error';
  timestamp: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  contextWindow?: number;
}

export interface Assignment {
  id: ID;
  messageId: ID;
  roomId: ID;
  agentId: ID;
  agentName: string;
  attemptId: ID;
  attemptNumber: number;
  status: AssignmentStatus;
  hostGeneration: number;
  startedAt?: number;
  finishedAt?: number;
  lastStep?: string;
  error?: string;
  streamText?: string;
  usage?: TokenUsage;
  activities: ActivityEntry[];
}

export interface OpenRequest {
  id: ID;
  roomId: ID;
  messageId: ID;
  assignmentId: ID;
  requesterAgentId: ID;
  requesterName: string;
  question: string;
  options?: string[];
  state: 'open' | 'resolved';
  resolutionMessageId?: ID;
  answerText?: string;
  resolvedByAccountId?: ID;
  resolvedAt?: number;
  createdAt: number;
}

export type ProposalKind = 'file_edit' | 'command';
export type ProposalStatus =
  | 'proposed'
  | 'approved'
  | 'applying'
  | 'applied'
  | 'rejected'
  | 'stale'
  | 'failed';

export interface EditProposal {
  id: ID;
  roomId: ID;
  assignmentId: ID;
  agentId: ID;
  agentName: string;
  turnId: ID;
  kind: ProposalKind;
  relativePath?: string;
  branch?: string;
  checkoutPath?: string;
  baseHash?: string;
  oldContent?: string;
  newContent?: string;
  diff?: string;
  command?: string;
  cwd?: string;
  commandOutput?: string;
  commandExitCode?: number | null;
  reason: string;
  status: ProposalStatus;
  hostGeneration: number;
  operationId?: ID;
  expectedResultHash?: string;
  actualResultHash?: string;
  diskConflictContent?: string;
  decidedByAccountId?: ID;
  rejectionReason?: string;
  createdAt: number;
  updatedAt: number;
}

export const CLI_APPROVAL_TURN_MARKER = ':cli-approval-';

/**
 * Returns true when an EditProposal represents an interactive approval request
 * emitted by a local CLI agent (e.g. `codex app-server`) that executes the approved
 * action itself upon approval rather than delegating to Desktop WriteExecutor.
 */
export function isCliManagedProposal(proposal: Pick<EditProposal, 'turnId'> | null | undefined): boolean {
  return typeof proposal?.turnId === 'string' && proposal.turnId.includes(CLI_APPROVAL_TURN_MARKER);
}

export interface HostLease {
  roomId: ID;
  hostId: ID;
  generation: number;
  status: 'active' | 'released' | 'revoked';
  acquiredAt: number;
  expiresAt: number;
}

export interface OperationJournalRecord {
  operationId: ID;
  proposalId: ID;
  roomId: ID;
  hostGeneration: number;
  relativePath: string;
  baseHash: string;
  expectedResultHash: string;
  actualResultHash?: string;
  status: 'claimed' | 'applying' | 'applied' | 'conflict' | 'failed' | 'reconciled_uncertain';
  createdAt: number;
  updatedAt: number;
}

export type DecisionReviewerStatus = 'published' | 'in_review' | 'blocked' | 'superseded';

export interface ProjectDecision {
  id: ID;
  projectId: ID;
  title: string;
  body: string;
  audience: 'project' | 'room';
  sourceRoomId?: ID;
  sourceMessageId?: ID;
  authorAccountId: ID;
  authorName: string;
  reviewerStatus: DecisionReviewerStatus;
  revision: number;
  supersededById?: ID;
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export type TaskStatus = 'todo' | 'in_progress' | 'review' | 'done';
export type TaskPriority = 'low' | 'medium' | 'high';

export interface TaskSubtask {
  id: ID;
  title: string;
  done: boolean;
}

export interface TaskItem {
  id: ID;
  projectId: ID;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId?: ID;
  assigneeName?: string;
  linkedRoomId?: ID;
  linkedBranch?: string;
  linkedPrUrl?: string;
  subtasks: TaskSubtask[];
  createdAt: number;
  updatedAt: number;
}

export interface ProjectRule {
  id: ID;
  projectId: ID;
  scope: 'project' | 'personal';
  title: string;
  body: string;
  provenanceRoomId?: ID;
  held: boolean;
  authorName: string;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectorConfig {
  id: ID;
  projectId: ID;
  scope: 'project' | 'personal';
  kind: 'mcp' | 'skill';
  name: string;
  commandOrUrl: string;
  args?: string[];
  envKeys?: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RoomDraft {
  accountId: ID;
  roomId: ID;
  text: string;
  selectedAgentIds: ID[];
  selectedTeams: TeamSelectionRef[];
  replyToMessageId?: ID;
  attachments: MessageAttachment[];
  updatedAt: number;
}

export type RoomEventKind =
  | 'message.accepted'
  | 'assignment.updated'
  | 'assignment.stream'
  | 'assignment.activity'
  | 'request.opened'
  | 'request.resolved'
  | 'proposal.created'
  | 'proposal.decided'
  | 'proposal.applied'
  | 'proposal.stale'
  | 'lease.updated'
  | 'member.changed'
  | 'member.revoked'
  | 'team.updated'
  | 'agent.updated'
  | 'decision.updated'
  | 'room.updated'
  | 'presence.updated';

export interface RoomEvent {
  sequence: number;
  eventId: ID;
  roomId: ID;
  kind: RoomEventKind;
  payload: unknown;
  createdAt: number;
}

export interface RoomSnapshot {
  room: Room;
  project: Project;
  members: RoomMember[];
  teams: Team[];
  agents: AgentConfig[];
  messages: RoomMessage[];
  assignments: Assignment[];
  openRequests: OpenRequest[];
  proposals: EditProposal[];
  hostLease: HostLease | null;
  decisions: ProjectDecision[];
  presence: Array<{ accountId: ID; displayName: string; handle: string; status: 'online' | 'away' }>;
  lastSequence: number;
  membershipVersion: number;
}

export interface SendMessageInput {
  clientMessageId: ID;
  roomId: ID;
  text: string;
  purpose?: MessagePurpose;
  parentMessageId?: ID;
  resolvesRequestId?: ID;
  teamSelections?: TeamSelectionRef[];
  individualAgentIds?: ID[];
  attachments?: MessageAttachment[];
  allowInviteAgents?: boolean;
}

export interface SendMessageResult {
  message: RoomMessage;
  assignments: Assignment[];
  deduplicated: boolean;
  membershipVersion: number;
}

export interface PlanStep {
  index: number;
  title: string;
  raw: string;
}

export interface ParsedPlan {
  heading?: string;
  suggestedSessionName: string;
  suggestedBranchName: string;
  steps: PlanStep[];
}

export interface ContextBudgetResult {
  contextWindow: number;
  reserveTokens: number;
  thresholdTokens: number;
  recentHistoryCap: number;
}

export interface OutboxEntry {
  clientMessageId: ID;
  accountId: ID;
  roomId: ID;
  input: SendMessageInput;
  status: 'draft' | 'persisted' | 'pending' | 'accepted' | 'failed';
  attempts: number;
  error?: string;
  serverMessageId?: ID;
  createdAt: number;
  updatedAt: number;
}

export interface AppPreferences {
  theme: 'dark' | 'light';
  zoom: number;
  editorFontSize: number;
  terminalFontSize: number;
  wordWrap: boolean;
  reducedMotion: boolean;
  sendOnEnter: boolean;
  confirmTerminalClose: boolean;
  sidebarWidth: number;
  dockWidth: number;
  terminalHeight: number;
  defaultProvider: ProviderKind;
  defaultModel: string;
  defaultEffort: EffortLevel;
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  theme: 'dark',
  zoom: 1,
  editorFontSize: 13,
  terminalFontSize: 12,
  wordWrap: false,
  reducedMotion: false,
  sendOnEnter: true,
  confirmTerminalClose: true,
  sidebarWidth: 256,
  dockWidth: 380,
  terminalHeight: 230,
  defaultProvider: 'openai-compatible',
  defaultModel: '',
  defaultEffort: 'high',
};
