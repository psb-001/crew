// Locked HTTP REST & WebSocket protocol contract between Service, Host, and Renderer.
import type {
  Account,
  ActivityEntry,
  AgentCapabilities,
  AgentConfig,
  ApprovalPolicy,
  Assignment,
  AssignmentStatus,
  AuthProvider,
  AuthSession,
  ConnectorConfig,
  DecisionReviewerStatus,
  EditProposal,
  EffortLevel,
  HostLease,
  ID,
  Invitation,
  LoginAttempt,
  OpenRequest,
  Project,
  ProjectDecision,
  ProjectRule,
  ProviderKind,
  Room,
  RoomDraft,
  RoomEvent,
  RoomKind,
  RoomMember,
  RoomMessage,
  RoomSnapshot,
  SendMessageInput,
  SendMessageResult,
  TaskItem,
  TaskPriority,
  TaskStatus,
  TaskSubtask,
  Team,
  TokenUsage,
} from './contracts';

// ============================================================================
// HTTP REST API Routes (served at http://127.0.0.1:<port>/api/...)
// Auth header: Authorization: Bearer <token>
// ============================================================================

export const API_ROUTES = {
  health: '/api/health',

  // Auth & Accounts
  authStart: '/api/auth/start', // POST { provider, mode, returnScreen, inviteCode? } -> { attempt: LoginAttempt }
  authCancel: '/api/auth/cancel', // POST { attemptId } -> { attempt: LoginAttempt }
  authComplete: '/api/auth/complete', // POST { attemptId, handle, displayName, email?, githubLogin? } -> { session: AuthSession }
  authMe: '/api/auth/me', // GET -> { account: Account, accounts: Account[] }
  authAccounts: '/api/auth/accounts', // GET -> { accounts: Account[] } (known local profiles for account switching)
  authSwitch: '/api/auth/switch', // POST { accountId } -> { session: AuthSession }
  authLogout: '/api/auth/logout', // POST -> { ok: true }

  // Invitations
  invitations: '/api/invitations', // GET -> { invitations: Invitation[] } | POST { projectId, roomId?, offeredRole, targetHandle? } -> { invitation }
  invitationByCode: (code: string) => `/api/invitations/${encodeURIComponent(code)}`, // GET -> { invitation }
  invitationAccept: (code: string) => `/api/invitations/${encodeURIComponent(code)}/accept`, // POST -> { invitation, project, alreadyJoined }
  invitationRevoke: (id: ID) => `/api/invitations/${encodeURIComponent(id)}/revoke`, // POST -> { invitation }

  // Projects
  projects: '/api/projects', // GET -> { projects: Project[] } | POST CreateProjectRequest -> { project, mainRoom }
  projectById: (id: ID) => `/api/projects/${encodeURIComponent(id)}`, // GET -> { project, rooms, members, agents, teams } | PATCH -> { project } | DELETE -> { ok: true }
  projectRepair: (id: ID) => `/api/projects/${encodeURIComponent(id)}/repair`, // POST { rootPath?, gitRoot?, defaultBranch?, setupState, setupError? } -> { project }

  // Rooms (Sessions, Channels, DMs)
  projectRooms: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/rooms`, // GET -> { rooms } | POST CreateRoomRequest -> { room, existing? }
  roomById: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}`, // GET -> { snapshot: RoomSnapshot } | PATCH -> { room }
  roomEvents: (roomId: ID, since: number) => `/api/rooms/${encodeURIComponent(roomId)}/events?since=${since}`, // GET -> { events: RoomEvent[], lastSequence: number }
  roomMembers: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/members`, // POST { participantId, participantKind, role } -> { members, membershipVersion }
  roomMemberDelete: (roomId: ID, participantId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(participantId)}`, // DELETE -> { members, membershipVersion }
  roomDraft: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/draft`, // GET -> { draft: RoomDraft | null } | PUT -> { draft }

  // Messages, Questions, Proposals, Leases
  roomMessages: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/messages`, // POST SendMessageInput -> SendMessageResult
  roomAgentMessage: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/agent-messages`, // POST AgentMessageRequest -> { message: RoomMessage }
  roomImplementPlan: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/implement-plan`, // POST { planKey, name, branch, worktreePath, baseBranch, planText } -> { room, message, created }
  roomQuestions: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/questions`, // POST OpenQuestionRequest -> { request: OpenRequest }
  questionAnswer: (requestId: ID) => `/api/questions/${encodeURIComponent(requestId)}/answer`, // POST { clientMessageId, answerText } -> { request: OpenRequest, message: RoomMessage, alreadyResolved: boolean }
  roomProposals: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/proposals`, // POST CreateProposalRequest -> { proposal: EditProposal }
  proposalDecide: (proposalId: ID) => `/api/proposals/${encodeURIComponent(proposalId)}/decide`, // POST { decision: 'approve'|'reject', rejectionReason? } -> { proposal: EditProposal, operationId?: ID }
  proposalResult: (proposalId: ID) => `/api/proposals/${encodeURIComponent(proposalId)}/result`, // POST ProposalResultRequest -> { proposal: EditProposal }

  // Assignments & Host Leases
  assignmentUpdate: (assignmentId: ID) => `/api/assignments/${encodeURIComponent(assignmentId)}`, // PATCH AssignmentUpdateRequest -> { assignment: Assignment }
  assignmentActivity: (assignmentId: ID) => `/api/assignments/${encodeURIComponent(assignmentId)}/activity`, // POST ActivityEntry -> { assignment }
  assignmentStream: (assignmentId: ID) => `/api/assignments/${encodeURIComponent(assignmentId)}/stream`, // POST { attemptId, delta } -> { ok: true }
  roomLeaseAcquire: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/lease`, // POST { hostId, ttlMs? } -> { lease: HostLease }
  roomLeaseRenew: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/lease/renew`, // POST { hostId, generation, ttlMs? } -> { lease: HostLease }
  roomLeaseRelease: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/lease/release`, // POST { hostId, generation } -> { ok: true }
  roomClaimAssignments: (roomId: ID) => `/api/rooms/${encodeURIComponent(roomId)}/claim-assignments`, // POST { hostId, generation } -> { assignments: Assignment[], messages: RoomMessage[], agents: AgentConfig[] }

  // Teams & Agents
  projectTeams: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/teams`, // GET -> { teams } | POST SaveTeamRequest -> { team }
  teamById: (teamId: ID) => `/api/teams/${encodeURIComponent(teamId)}`, // PUT SaveTeamRequest -> { team } | DELETE -> { ok: true }
  projectAgents: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/agents`, // GET -> { agents } | POST SaveAgentRequest -> { agent }
  agentById: (agentId: ID) => `/api/agents/${encodeURIComponent(agentId)}`, // PUT SaveAgentRequest -> { agent } | DELETE -> { ok: true }

  // Decisions / Memory
  projectDecisions: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/decisions`, // GET -> { decisions } | POST CreateDecisionRequest -> { decision }
  decisionById: (decisionId: ID) => `/api/decisions/${encodeURIComponent(decisionId)}`, // PUT UpdateDecisionRequest -> { decision } | DELETE -> { ok: true }

  // Tasks, Rules, Connectors
  projectTasks: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/tasks`, // GET -> { tasks } | POST CreateTaskRequest -> { task }
  taskById: (taskId: ID) => `/api/tasks/${encodeURIComponent(taskId)}`, // PATCH UpdateTaskRequest -> { task } | DELETE -> { ok: true }
  projectRules: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/rules`, // GET -> { rules } | POST CreateRuleRequest -> { rule }
  ruleById: (ruleId: ID) => `/api/rules/${encodeURIComponent(ruleId)}`, // PATCH -> { rule } | DELETE -> { ok: true }
  projectConnectors: (projectId: ID) => `/api/projects/${encodeURIComponent(projectId)}/connectors`, // GET -> { connectors } | POST CreateConnectorRequest -> { connector }
  connectorById: (connectorId: ID) => `/api/connectors/${encodeURIComponent(connectorId)}`, // PATCH -> { connector } | DELETE -> { ok: true }
} as const;

// Request Payloads
export interface CreateProjectRequest {
  name: string;
  rootPath: string;
  gitRoot?: string;
  defaultBranch?: string;
  remoteOrigin?: string;
  githubRepo?: string;
  mode?: 'local' | 'cloud';
  setupState?: Project['setupState'];
  setupError?: string;
}

export interface CreateRoomRequest {
  kind: RoomKind;
  name: string;
  parentRoomId?: ID;
  branch?: string;
  baseBranch?: string;
  worktreePath?: string;
  planOnly?: boolean;
  approvalPolicy?: ApprovalPolicy;
  memberAccountIds?: ID[];
  memberAgentIds?: ID[];
}

export interface AgentMessageRequest {
  assignmentId: ID;
  attemptId: ID;
  agentId: ID;
  agentName: string;
  text: string;
  purpose: 'final' | 'discussion';
  parentMessageId?: ID;
}

export interface OpenQuestionRequest {
  assignmentId: ID;
  attemptId: ID;
  messageId: ID;
  requesterAgentId: ID;
  requesterName: string;
  question: string;
  options?: string[];
}

export interface CreateProposalRequest {
  assignmentId: ID;
  attemptId: ID;
  agentId: ID;
  agentName: string;
  turnId: ID;
  hostGeneration: number;
  kind: 'file_edit' | 'command';
  relativePath?: string;
  branch?: string;
  checkoutPath?: string;
  baseHash?: string;
  oldContent?: string;
  newContent?: string;
  diff?: string;
  command?: string;
  cwd?: string;
  reason: string;
}

export interface ProposalResultRequest {
  operationId: ID;
  hostGeneration: number;
  status: 'applying' | 'applied' | 'stale' | 'failed';
  expectedResultHash?: string;
  actualResultHash?: string;
  diskConflictContent?: string;
  commandOutput?: string;
  commandExitCode?: number | null;
}

export interface AssignmentUpdateRequest {
  attemptId: ID;
  status: AssignmentStatus;
  lastStep?: string;
  error?: string;
  usage?: TokenUsage;
}

export interface SaveTeamRequest {
  name: string;
  instructions: string;
  memberAgentIds: ID[];
  expectedRevision?: number;
}

export interface SaveAgentRequest {
  name: string;
  handle: string;
  description?: string;
  instructions: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  effort?: EffortLevel;
  capabilities?: Partial<AgentCapabilities>;
  active?: boolean;
}

export interface CreateDecisionRequest {
  title: string;
  body: string;
  audience: 'project' | 'room';
  sourceRoomId?: ID;
  sourceMessageId?: ID;
  reviewerStatus?: DecisionReviewerStatus;
}

export interface UpdateDecisionRequest {
  title?: string;
  body?: string;
  audience?: 'project' | 'room';
  reviewerStatus?: DecisionReviewerStatus;
  supersededById?: ID;
  expectedRevision: number;
}

export interface CreateTaskRequest {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  assigneeId?: ID;
  assigneeName?: string;
  linkedRoomId?: ID;
  linkedBranch?: string;
  linkedPrUrl?: string;
  subtasks?: TaskSubtask[];
}

export interface CreateRuleRequest {
  scope: 'project' | 'personal';
  title: string;
  body: string;
  provenanceRoomId?: ID;
  held?: boolean;
}

export interface CreateConnectorRequest {
  scope: 'project' | 'personal';
  kind: 'mcp' | 'skill';
  name: string;
  commandOrUrl: string;
  args?: string[];
  envKeys?: string[];
  enabled?: boolean;
}

// WebSocket Frames (ws://127.0.0.1:<port>/ws?token=<token>&roomId=<roomId>&since=<seq>)
export type ServerWsFrame =
  | { type: 'room_state'; snapshot: RoomSnapshot }
  | { type: 'room_event'; event: RoomEvent }
  | { type: 'replay_events'; events: RoomEvent[]; lastSequence: number }
  | { type: 'revoked'; roomId: ID; reason: string }
  | { type: 'pong'; serverTime: number }
  | { type: 'error'; code: string; message: string };

export type ClientWsFrame =
  | { type: 'ping' }
  | { type: 'request_replay'; since: number }
  | { type: 'presence'; status: 'online' | 'away' };

export type {
  Account,
  ActivityEntry,
  AgentConfig,
  Assignment,
  AuthProvider,
  AuthSession,
  ConnectorConfig,
  EditProposal,
  HostLease,
  Invitation,
  LoginAttempt,
  OpenRequest,
  Project,
  ProjectDecision,
  ProjectRule,
  Room,
  RoomDraft,
  RoomEvent,
  RoomMember,
  RoomMessage,
  RoomSnapshot,
  SendMessageInput,
  SendMessageResult,
  TaskItem,
  Team,
};
