import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  isCliManagedProposal,
  isCliProvider,
  type Account,
  AccountStatus,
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
  IdentityLink,
  Invitation,
  InvitationStatus,
  LoginAttempt,
  LoginAttemptStatus,
  MemberRole,
  MessageAttachment,
  MessagePurpose,
  OpenRequest,
  OperationJournalRecord,
  ParticipantKind,
  Project,
  ProjectDecision,
  ProjectRule,
  ProjectSetupState,
  ProposalKind,
  ProposalStatus,
  ProviderKind,
  Room,
  RoomDraft,
  RoomEvent,
  RoomEventKind,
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
  TeamSelectionRef,
  TokenUsage,
} from '../shared/contracts';
import type {
  AgentMessageRequest,
  AssignmentUpdateRequest,
  CreateConnectorRequest,
  CreateDecisionRequest,
  CreateProjectRequest,
  CreateProposalRequest,
  CreateRoomRequest,
  CreateRuleRequest,
  CreateTaskRequest,
  OpenQuestionRequest,
  ProposalResultRequest,
  SaveAgentRequest,
  SaveTeamRequest,
  UpdateDecisionRequest,
} from '../shared/api-contract';
import { openCrewDatabase, withTransaction } from './db';
import { InboxEngine } from './inbox';

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface CrewStoreOptions {
  clock?: () => number;
  beforePublishHook?: (ctx: { roomId: ID; messageId: ID }) => void;
  loginAttemptTtlMs?: number;
  invitationTtlMs?: number;
  defaultLeaseTtlMs?: number;
}

export interface MemberRevokedEvent {
  roomId: ID;
  participantId: ID;
  participantKind: ParticipantKind;
  reason: string;
  membershipVersion: number;
}

export interface OutboxPublicationRow {
  id: ID;
  eventId: ID;
  roomId: ID;
  sequence: number;
  kind: RoomEventKind;
  payload: unknown;
  status: 'pending' | 'published' | 'failed';
  attempts: number;
  lastError?: string;
  createdAt: number;
  publishedAt?: number;
}

type Row = Record<string, SQLOutputValue>;

const AVATAR_PALETTE = [
  '#4f46e5',
  '#0891b2',
  '#059669',
  '#d97706',
  '#dc2626',
  '#7c3aed',
  '#db2777',
  '#2563eb',
];

const TERMINAL_ASSIGNMENT_STATUSES = new Set<AssignmentStatus>([
  'completed',
  'stopped',
  'failed',
  'blocked',
]);

const VALID_PROVIDERS = new Set<string>([
  'anthropic',
  'openai',
  'openai-compatible',
  'gemini',
  'codex-cli',
  'agy-cli',
  'claude-cli',
  'opencode-cli',
]);

const VALID_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh']);

const VALID_PROPOSAL_RESULT_STATUSES = new Set<string>([
  'applying',
  'applied',
  'stale',
  'failed',
]);

function isSafeCliOptionValue(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (value.startsWith('-')) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

const MAX_AGENTS_PER_MESSAGE = 32;
const DEFAULT_LOGIN_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 30_000;

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (
    !salt ||
    !expectedHex ||
    expectedHex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== 64) {
    return false;
  }
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (derivedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(derivedBuf, expectedBuf);
}

export function verifySecretToken(
  supplied: string | undefined,
  expected: string
): boolean {
  if (typeof expected !== 'string' || expected.length === 0) {
    return false;
  }
  const suppliedStr = typeof supplied === 'string' ? supplied : '';
  const suppliedDigest = crypto
    .createHash('sha256')
    .update(suppliedStr, 'utf8')
    .digest();
  const expectedDigest = crypto
    .createHash('sha256')
    .update(expected, 'utf8')
    .digest();
  const equal = crypto.timingSafeEqual(suppliedDigest, expectedDigest);
  return suppliedStr.length > 0 && equal;
}

export function computeIntentDigest(params: {
  text: string;
  purpose: MessagePurpose;
  parentMessageId?: string | null;
  teamSelections: TeamSelectionRef[];
  individualAgentIds: string[];
}): string {
  const normalizedTeams = [...params.teamSelections]
    .map((sel) => ({ teamId: sel.teamId, revision: sel.revision }))
    .sort((a, b) => a.teamId.localeCompare(b.teamId) || a.revision - b.revision);
  const normalizedAgents = [...new Set(params.individualAgentIds)].sort();
  return sha256(
    JSON.stringify([
      params.text,
      params.purpose,
      params.parentMessageId ?? null,
      normalizedTeams,
      normalizedAgents,
    ])
  );
}

function makeId(prefix: string): ID {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function makeInviteCode(): string {
  const hex = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `CREW-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function slugify(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'item';
}

function pickAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function parseJson<T>(raw: SQLOutputValue | undefined, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapAccount(row: Row): Account {
  return {
    id: String(row.id),
    handle: String(row.handle),
    displayName: String(row.display_name),
    email: row.email != null ? String(row.email) : undefined,
    avatarColor: String(row.avatar_color),
    status: String(row.status) as AccountStatus,
    authProvider: String(row.auth_provider) as AuthProvider,
    githubLogin: row.github_login != null ? String(row.github_login) : undefined,
    createdAt: Number(row.created_at),
  };
}

function mapIdentityLink(row: Row): IdentityLink {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    provider: String(row.provider) as AuthProvider,
    providerSubject: String(row.provider_subject),
    verifiedAt: Number(row.verified_at),
  };
}

function mapLoginAttempt(row: Row): LoginAttempt {
  return {
    attemptId: String(row.attempt_id),
    provider: String(row.provider) as AuthProvider,
    mode: String(row.mode) as 'signin' | 'create',
    returnScreen: String(row.return_screen) as 'home' | 'invite' | 'room',
    inviteCode: row.invite_code != null ? String(row.invite_code) : undefined,
    status: String(row.status) as LoginAttemptStatus,
    generation: Number(row.generation),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

function mapProject(row: Row): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    ownerAccountId: String(row.owner_account_id),
    rootPath: String(row.root_path),
    gitRoot: row.git_root != null ? String(row.git_root) : undefined,
    defaultBranch: String(row.default_branch),
    remoteOrigin: row.remote_origin != null ? String(row.remote_origin) : undefined,
    githubRepo: row.github_repo != null ? String(row.github_repo) : undefined,
    mode: String(row.mode) as 'local' | 'cloud',
    setupState: String(row.setup_state) as ProjectSetupState,
    setupError: row.setup_error != null ? String(row.setup_error) : undefined,
    memberCount: row.member_count != null ? Number(row.member_count) : undefined,
    sessionCount: row.session_count != null ? Number(row.session_count) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapRoom(row: Row): Room {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: String(row.kind) as RoomKind,
    name: String(row.name),
    slug: String(row.slug),
    parentRoomId: row.parent_room_id != null ? String(row.parent_room_id) : undefined,
    branch: row.branch != null ? String(row.branch) : undefined,
    baseBranch: row.base_branch != null ? String(row.base_branch) : undefined,
    worktreePath: row.worktree_path != null ? String(row.worktree_path) : undefined,
    isMain: Number(row.is_main) === 1,
    planOnly: Number(row.plan_only) === 1,
    approvalPolicy: String(row.approval_policy) as ApprovalPolicy,
    archived: Number(row.archived) === 1,
    lastSequence: Number(row.last_sequence),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapRoomMember(row: Row): RoomMember {
  return {
    roomId: String(row.room_id),
    participantId: String(row.participant_id),
    participantKind: String(row.participant_kind) as ParticipantKind,
    displayName: String(row.display_name),
    handle: String(row.handle),
    role: String(row.role) as MemberRole,
    canWrite: Number(row.can_write) === 1,
    canInvite: Number(row.can_invite) === 1,
    canApprove: Number(row.can_approve) === 1,
    joinedAt: Number(row.joined_at),
    accessRevision: Number(row.access_revision),
    ...(row.access_since_sequence !== undefined && row.access_since_sequence !== null
      ? { accessSinceSequence: Number(row.access_since_sequence) }
      : {}),
  };
}

function mapAgent(row: Row): AgentConfig {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    handle: String(row.handle),
    description: String(row.description),
    instructions: String(row.instructions),
    provider: String(row.provider) as ProviderKind,
    model: String(row.model),
    baseUrl: row.base_url != null ? String(row.base_url) : undefined,
    effort: String(row.effort) as EffortLevel,
    capabilities: parseJson<AgentCapabilities>(row.capabilities_json, {
      read: true,
      proposeEdit: true,
      runCommand: false,
      askQuestion: true,
    }),
    active: Number(row.active) === 1,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapMessage(row: Row): RoomMessage {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    sequence: Number(row.sequence),
    clientMessageId: String(row.client_message_id),
    authorId: String(row.actor_id),
    authorKind: String(row.author_kind) as 'human' | 'agent' | 'system',
    authorName: String(row.author_name),
    parentMessageId:
      row.parent_message_id != null ? String(row.parent_message_id) : undefined,
    resolvesRequestId:
      row.resolves_request_id != null ? String(row.resolves_request_id) : undefined,
    purpose: String(row.purpose) as MessagePurpose,
    text: String(row.text),
    recipients: parseJson<ID[]>(row.recipients_json, []),
    teamSelections: parseJson<TeamSelectionRef[]>(row.team_selections_json, []),
    attachments: parseJson<MessageAttachment[]>(row.attachments_json, []),
    createdAt: Number(row.created_at),
  };
}

function mapAssignment(row: Row): Assignment {
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    roomId: String(row.room_id),
    agentId: String(row.agent_id),
    agentName: String(row.agent_name),
    attemptId: String(row.attempt_id),
    attemptNumber: Number(row.attempt_number),
    status: String(row.status) as AssignmentStatus,
    hostGeneration: Number(row.host_generation),
    startedAt: row.started_at != null ? Number(row.started_at) : undefined,
    finishedAt: row.finished_at != null ? Number(row.finished_at) : undefined,
    lastStep: row.last_step != null ? String(row.last_step) : undefined,
    error: row.error != null ? String(row.error) : undefined,
    streamText: row.stream_text != null ? String(row.stream_text) : '',
    usage:
      row.usage_json != null
        ? parseJson<TokenUsage | undefined>(row.usage_json, undefined)
        : undefined,
    activities: parseJson<ActivityEntry[]>(row.activities_json, []),
  };
}

function mapOpenRequest(row: Row): OpenRequest {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    messageId: String(row.message_id),
    assignmentId: String(row.assignment_id),
    requesterAgentId: String(row.requester_agent_id),
    requesterName: String(row.requester_name),
    question: String(row.question),
    options:
      row.options_json != null
        ? parseJson<string[] | undefined>(row.options_json, undefined)
        : undefined,
    state: String(row.state) as 'open' | 'resolved',
    resolutionMessageId:
      row.resolution_message_id != null
        ? String(row.resolution_message_id)
        : undefined,
    answerText: row.answer_text != null ? String(row.answer_text) : undefined,
    resolvedByAccountId:
      row.resolved_by_account_id != null
        ? String(row.resolved_by_account_id)
        : undefined,
    resolvedAt: row.resolved_at != null ? Number(row.resolved_at) : undefined,
    createdAt: Number(row.created_at),
  };
}

function mapProposal(row: Row): EditProposal {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    assignmentId: String(row.assignment_id),
    agentId: String(row.agent_id),
    agentName: String(row.agent_name),
    turnId: String(row.turn_id),
    kind: String(row.kind) as ProposalKind,
    relativePath: row.relative_path != null ? String(row.relative_path) : undefined,
    branch: row.branch != null ? String(row.branch) : undefined,
    checkoutPath: row.checkout_path != null ? String(row.checkout_path) : undefined,
    baseHash: row.base_hash != null ? String(row.base_hash) : undefined,
    oldContent: row.old_content != null ? String(row.old_content) : undefined,
    newContent: row.new_content != null ? String(row.new_content) : undefined,
    diff: row.diff != null ? String(row.diff) : undefined,
    command: row.command != null ? String(row.command) : undefined,
    cwd: row.cwd != null ? String(row.cwd) : undefined,
    commandOutput: row.command_output != null ? String(row.command_output) : undefined,
    commandExitCode:
      row.command_exit_code !== null && row.command_exit_code !== undefined
        ? Number(row.command_exit_code)
        : undefined,
    reason: String(row.reason),
    status: String(row.status) as ProposalStatus,
    hostGeneration: Number(row.host_generation),
    operationId: row.operation_id != null ? String(row.operation_id) : undefined,
    expectedResultHash:
      row.expected_result_hash != null
        ? String(row.expected_result_hash)
        : undefined,
    actualResultHash:
      row.actual_result_hash != null ? String(row.actual_result_hash) : undefined,
    diskConflictContent:
      row.disk_conflict_content != null
        ? String(row.disk_conflict_content)
        : undefined,
    decidedByAccountId:
      row.decided_by_account_id != null
        ? String(row.decided_by_account_id)
        : undefined,
    rejectionReason:
      row.rejection_reason != null ? String(row.rejection_reason) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapHostLease(row: Row): HostLease {
  return {
    roomId: String(row.room_id),
    hostId: String(row.host_id),
    generation: Number(row.generation),
    status: String(row.status) as 'active' | 'released' | 'revoked',
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
  };
}

function mapOperationRecord(row: Row): OperationJournalRecord {
  return {
    operationId: String(row.operation_id),
    proposalId: String(row.proposal_id),
    roomId: String(row.room_id),
    hostGeneration: Number(row.host_generation),
    relativePath: String(row.relative_path),
    baseHash: String(row.base_hash),
    expectedResultHash: String(row.expected_result_hash),
    actualResultHash:
      row.actual_result_hash != null ? String(row.actual_result_hash) : undefined,
    status: String(row.status) as OperationJournalRecord['status'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapDecision(row: Row): ProjectDecision {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    body: String(row.body),
    audience: String(row.audience) as 'project' | 'room',
    sourceRoomId: row.source_room_id != null ? String(row.source_room_id) : undefined,
    sourceMessageId:
      row.source_message_id != null ? String(row.source_message_id) : undefined,
    authorAccountId: String(row.author_account_id),
    authorName: String(row.author_name),
    reviewerStatus: String(row.reviewer_status) as DecisionReviewerStatus,
    revision: Number(row.revision),
    supersededById:
      row.superseded_by_id != null ? String(row.superseded_by_id) : undefined,
    deleted: Number(row.deleted) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapTask(row: Row): TaskItem {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    description: String(row.description),
    status: String(row.status) as TaskStatus,
    priority: String(row.priority) as TaskPriority,
    assigneeId: row.assignee_id != null ? String(row.assignee_id) : undefined,
    assigneeName: row.assignee_name != null ? String(row.assignee_name) : undefined,
    linkedRoomId: row.linked_room_id != null ? String(row.linked_room_id) : undefined,
    linkedBranch: row.linked_branch != null ? String(row.linked_branch) : undefined,
    linkedPrUrl: row.linked_pr_url != null ? String(row.linked_pr_url) : undefined,
    subtasks: parseJson<TaskSubtask[]>(row.subtasks_json, []),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapRule(row: Row): ProjectRule {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    scope: String(row.scope) as 'project' | 'personal',
    title: String(row.title),
    body: String(row.body),
    provenanceRoomId:
      row.provenance_room_id != null ? String(row.provenance_room_id) : undefined,
    held: Number(row.held) === 1,
    authorName: String(row.author_name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapConnector(row: Row): ConnectorConfig {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    scope: String(row.scope) as 'project' | 'personal',
    kind: String(row.kind) as 'mcp' | 'skill',
    name: String(row.name),
    commandOrUrl: String(row.command_or_url),
    args:
      row.args_json != null
        ? parseJson<string[] | undefined>(row.args_json, undefined)
        : undefined,
    envKeys:
      row.env_keys_json != null
        ? parseJson<string[] | undefined>(row.env_keys_json, undefined)
        : undefined,
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapDraft(row: Row): RoomDraft {
  return {
    accountId: String(row.account_id),
    roomId: String(row.room_id),
    text: String(row.text),
    selectedAgentIds: parseJson<ID[]>(row.selected_agent_ids_json, []),
    selectedTeams: parseJson<TeamSelectionRef[]>(row.selected_teams_json, []),
    replyToMessageId:
      row.reply_to_message_id != null
        ? String(row.reply_to_message_id)
        : undefined,
    attachments: parseJson<MessageAttachment[]>(row.attachments_json, []),
    updatedAt: Number(row.updated_at),
  };
}

function mapRoomEvent(row: Row): RoomEvent {
  return {
    sequence: Number(row.sequence),
    eventId: String(row.event_id),
    roomId: String(row.room_id),
    kind: String(row.kind) as RoomEventKind,
    payload: parseJson<unknown>(row.payload_json, null),
    createdAt: Number(row.created_at),
  };
}

interface PendingCommitNotifications {
  roomEvents: RoomEvent[];
  revocations: MemberRevokedEvent[];
  publicationIds: ID[];
}

export class CrewStore extends EventEmitter {
  readonly db: DatabaseSync;
  readonly inbox: InboxEngine;
  public beforePublishHook?: (ctx: { roomId: ID; messageId: ID }) => void;

  private readonly clock: () => number;
  private readonly loginAttemptTtlMs: number;
  private readonly invitationTtlMs: number;
  private readonly defaultLeaseTtlMs: number;

  constructor(dbOrPath: DatabaseSync | string, options: CrewStoreOptions = {}) {
    super();
    this.db =
      typeof dbOrPath === 'string' ? openCrewDatabase(dbOrPath) : dbOrPath;
    this.clock = options.clock ?? (() => Date.now());
    this.beforePublishHook = options.beforePublishHook;
    this.loginAttemptTtlMs =
      options.loginAttemptTtlMs ?? DEFAULT_LOGIN_ATTEMPT_TTL_MS;
    this.invitationTtlMs = options.invitationTtlMs ?? DEFAULT_INVITATION_TTL_MS;
    this.defaultLeaseTtlMs = options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.inbox = new InboxEngine(this.db, this.clock);
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }

  private now(): number {
    return this.clock();
  }

  private runTx<T>(
    fn: (pending: PendingCommitNotifications) => T
  ): T {
    const pending: PendingCommitNotifications = {
      roomEvents: [],
      revocations: [],
      publicationIds: [],
    };
    const result = withTransaction(this.db, () => fn(pending));
    if (!this.db.isTransaction) {
      for (const rev of pending.revocations) {
        this.emit('member_revoked', rev);
      }
      for (const evt of pending.roomEvents) {
        this.emit('room_event', evt);
      }
      for (const pubId of pending.publicationIds) {
        this.emit('publication_queued', pubId);
      }
    }
    return result;
  }

  private appendRoomEventInTx(
    pending: PendingCommitNotifications,
    roomId: ID,
    kind: RoomEventKind,
    payload: unknown,
    now: number,
    explicitSequence?: number
  ): RoomEvent {
    let sequence = explicitSequence;
    if (sequence === undefined) {
      const roomRow = this.db
        .prepare('SELECT last_sequence FROM rooms WHERE id = ?')
        .get(roomId);
      if (!roomRow) {
        throw new ServiceError(404, 'room_not_found', `Room ${roomId} not found`);
      }
      sequence = Number(roomRow.last_sequence) + 1;
      this.db
        .prepare('UPDATE rooms SET last_sequence = ?, updated_at = ? WHERE id = ?')
        .run(sequence, now, roomId);
    }

    const eventId = makeId('evt');
    const payloadJson = JSON.stringify(payload);
    this.db
      .prepare(
        `INSERT INTO room_events (event_id, room_id, sequence, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(eventId, roomId, sequence, kind, payloadJson, now);

    const pubId = makeId('pub');
    this.db
      .prepare(
        `INSERT INTO outbox_publications (
           id, event_id, room_id, sequence, kind, payload_json, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(pubId, eventId, roomId, sequence, kind, payloadJson, now);

    const event: RoomEvent = {
      sequence,
      eventId,
      roomId,
      kind,
      payload,
      createdAt: now,
    };
    pending.roomEvents.push(event);
    pending.publicationIds.push(pubId);
    return event;
  }

  private emitProjectRoomsEventInTx(
    pending: PendingCommitNotifications,
    projectId: ID,
    kind: RoomEventKind,
    payload: unknown,
    now: number
  ): void {
    const rooms = this.db
      .prepare('SELECT id FROM rooms WHERE project_id = ? AND archived = 0')
      .all(projectId);
    for (const r of rooms) {
      this.appendRoomEventInTx(pending, String(r.id), kind, payload, now);
    }
  }

  private emitDecisionEventInTx(
    pending: PendingCommitNotifications,
    projectId: ID,
    decision: ProjectDecision,
    now: number,
    previousAudience?: 'room' | 'project'
  ): void {
    if (decision.audience === 'room') {
      if (decision.sourceRoomId) {
        this.appendRoomEventInTx(
          pending,
          decision.sourceRoomId,
          'decision.updated',
          { decision },
          now
        );
      }
      // If demoted from project -> room, remove from sibling rooms so private data is never retained.
      if (previousAudience === 'project') {
        const rooms = this.db
          .prepare('SELECT id FROM rooms WHERE project_id = ? AND archived = 0')
          .all(projectId);
        for (const r of rooms) {
          const rid = String(r.id);
          if (rid === decision.sourceRoomId) continue;
          this.appendRoomEventInTx(
            pending,
            rid,
            'decision.updated',
            { decisionId: decision.id, deletedDecisionId: decision.id, deleted: true },
            now
          );
        }
      }
      return;
    }

    // audience === 'project': emit full payload to sourceRoomId, and redacted payload
    // (omitting private sourceRoomId/sourceMessageId) to all other project rooms (M09).
    const redactedDecision: ProjectDecision = decision.sourceRoomId
      ? {
          ...decision,
          sourceRoomId: undefined,
          sourceMessageId: undefined,
        }
      : decision;
    const rooms = this.db
      .prepare('SELECT id FROM rooms WHERE project_id = ? AND archived = 0')
      .all(projectId);
    for (const r of rooms) {
      const rid = String(r.id);
      const payloadDecision =
        decision.sourceRoomId && rid === decision.sourceRoomId
          ? decision
          : redactedDecision;
      this.appendRoomEventInTx(
        pending,
        rid,
        'decision.updated',
        { decision: payloadDecision },
        now
      );
    }
  }

  getAuthoritativeProposal(proposalId: ID): EditProposal | null {
    const row = this.db
      .prepare('SELECT * FROM proposals WHERE id = ?')
      .get(proposalId);
    return row ? mapProposal(row) : null;
  }

  getAuthoritativeRoom(roomId: ID): Room | null {
    const row = this.db
      .prepare('SELECT * FROM rooms WHERE id = ?')
      .get(roomId);
    return row ? mapRoom(row) : null;
  }

  // ============================================================================
  // Auth & Accounts
  // ============================================================================

  startLoginAttempt(input: {
    provider: AuthProvider;
    mode: 'signin' | 'create';
    returnScreen: 'home' | 'invite' | 'room';
    inviteCode?: string;
    ttlMs?: number;
  }): LoginAttempt {
    const now = this.now();
    const ttl = input.ttlMs ?? this.loginAttemptTtlMs;
    if (input.provider !== 'local' && input.provider !== 'github') {
      throw new ServiceError(400, 'invalid_provider', 'Unsupported auth provider');
    }

    return this.runTx(() => {
      const genRow = this.db
        .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM login_attempts')
        .get();
      const generation = Number(genRow?.max_gen ?? 0) + 1;
      const attemptId = makeId('la');
      const expiresAt = now + ttl;

      this.db
        .prepare(
          `INSERT INTO login_attempts (
             attempt_id, provider, mode, return_screen, invite_code,
             status, generation, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
        .run(
          attemptId,
          input.provider,
          input.mode,
          input.returnScreen,
          input.inviteCode ?? null,
          generation,
          now,
          expiresAt
        );

      const row = this.db
        .prepare('SELECT * FROM login_attempts WHERE attempt_id = ?')
        .get(attemptId);
      return mapLoginAttempt(row!);
    });
  }

  cancelLoginAttempt(attemptId: ID): LoginAttempt {
    return this.runTx(() => {
      const row = this.db
        .prepare('SELECT * FROM login_attempts WHERE attempt_id = ?')
        .get(attemptId);
      if (!row) {
        throw new ServiceError(404, 'attempt_not_found', 'Login attempt not found');
      }
      if (row.status === 'pending') {
        this.db
          .prepare(`UPDATE login_attempts SET status = 'canceled' WHERE attempt_id = ?`)
          .run(attemptId);
      }
      const updated = this.db
        .prepare('SELECT * FROM login_attempts WHERE attempt_id = ?')
        .get(attemptId);
      return mapLoginAttempt(updated!);
    });
  }

  completeLoginAttempt(input: {
    attemptId: ID;
    handle: string;
    displayName?: string;
    email?: string;
    githubLogin?: string;
    providerSubject?: string;
    deviceId?: string;
    password?: string;
    serverToken?: string;
    requirePassword?: boolean;
    expectedServerToken?: string;
  }): AuthSession {
    const now = this.now();
    const rawHandle = (input.handle ?? '').trim();
    const displayName = (input.displayName ?? '').trim();
    if (!rawHandle) {
      throw new ServiceError(400, 'invalid_handle', 'Handle is required');
    }
    if (!input.requirePassword && !displayName) {
      throw new ServiceError(400, 'invalid_display_name', 'Display name is required');
    }

    // Check expiration outside main throw so expired state persists durably.
    let expired = false;
    const result = this.runTx(() => {
      const attemptRow = this.db
        .prepare('SELECT * FROM login_attempts WHERE attempt_id = ?')
        .get(input.attemptId);
      if (!attemptRow) {
        throw new ServiceError(404, 'attempt_not_found', 'Login attempt not found');
      }

      const status = String(attemptRow.status) as LoginAttemptStatus;
      if (status === 'canceled') {
        throw new ServiceError(
          409,
          'attempt_canceled',
          'Login attempt was canceled and cannot complete'
        );
      }
      if (status === 'completed') {
        throw new ServiceError(
          409,
          'attempt_already_completed',
          'Login attempt was already completed'
        );
      }
      if (status === 'expired' || now > Number(attemptRow.expires_at)) {
        if (status === 'pending') {
          this.db
            .prepare(`UPDATE login_attempts SET status = 'expired' WHERE attempt_id = ?`)
            .run(input.attemptId);
        }
        expired = true;
        return null;
      }

      const provider = String(attemptRow.provider) as AuthProvider;
      const subject = (
        input.providerSubject ||
        (provider === 'github' ? input.githubLogin || rawHandle : rawHandle)
      )
        .trim()
        .toLowerCase();

      if (!subject) {
        throw new ServiceError(400, 'invalid_subject', 'Provider subject is required');
      }

      let accountRow: Row | undefined;

      if (input.requirePassword === true) {
        // Standalone remote multi-user mode: enforce password auth & prevent account takeover.
        if (provider !== 'local') {
          throw new ServiceError(
            403,
            'standalone_provider_disabled',
            'Only password-authenticated accounts are permitted on standalone team servers'
          );
        }
        if (
          typeof input.password !== 'string' ||
          input.password.length < 8 ||
          input.password.length > 256
        ) {
          throw new ServiceError(
            400,
            'weak_password',
            'Password must be between 8 and 256 characters'
          );
        }

        const attemptMode = String(attemptRow.mode) as 'signin' | 'create';
        if (attemptMode === 'create') {
          if (!displayName) {
            throw new ServiceError(
              400,
              'invalid_display_name',
              'Display name is required'
            );
          }
          if (input.expectedServerToken && input.expectedServerToken.length > 0) {
            if (!verifySecretToken(input.serverToken, input.expectedServerToken)) {
              throw new ServiceError(
                403,
                'invalid_server_token',
                'A valid server join token is required to create an account on this server'
              );
            }
          }

          const existingHandle = this.db
            .prepare('SELECT id FROM accounts WHERE LOWER(handle) = LOWER(?)')
            .get(rawHandle);
          const existingLink = this.db
            .prepare(
              `SELECT account_id FROM identity_links
               WHERE provider = 'local' AND provider_subject = ?`
            )
            .get(subject);
          if (existingHandle || existingLink) {
            throw new ServiceError(
              409,
              'handle_taken',
              'An account with this handle already exists. Sign in with your password instead.'
            );
          }

          const accountId = makeId('acc');
          const avatarColor = pickAvatarColor(rawHandle.toLowerCase());
          const passwordHash = hashPassword(input.password);
          this.db
            .prepare(
              `INSERT INTO accounts (
                 id, handle, display_name, email, avatar_color,
                 status, auth_provider, github_login, password_hash, created_at
               ) VALUES (?, ?, ?, ?, ?, 'active', 'local', NULL, ?, ?)`
            )
            .run(
              accountId,
              rawHandle,
              displayName,
              input.email ?? null,
              avatarColor,
              passwordHash,
              now
            );

          const linkId = makeId('idl');
          this.db
            .prepare(
              `INSERT INTO identity_links (id, account_id, provider, provider_subject, verified_at)
               VALUES (?, ?, 'local', ?, ?)`
            )
            .run(linkId, accountId, subject, now);

          accountRow = this.db
            .prepare('SELECT * FROM accounts WHERE id = ?')
            .get(accountId);
        } else {
          // signin: authenticate against existing password-protected account only.
          const existingLink = this.db
            .prepare(
              `SELECT account_id FROM identity_links
               WHERE provider = 'local' AND provider_subject = ?`
            )
            .get(subject);
          if (existingLink) {
            accountRow = this.db
              .prepare('SELECT * FROM accounts WHERE id = ?')
              .get(String(existingLink.account_id));
          }
          if (!accountRow) {
            accountRow = this.db
              .prepare('SELECT * FROM accounts WHERE LOWER(handle) = LOWER(?)')
              .get(rawHandle);
          }

          if (
            !accountRow ||
            typeof accountRow.password_hash !== 'string' ||
            !accountRow.password_hash ||
            !verifyPassword(input.password, accountRow.password_hash)
          ) {
            throw new ServiceError(
              401,
              'invalid_credentials',
              'Invalid handle or password'
            );
          }
          if (accountRow.status !== 'active') {
            throw new ServiceError(
              403,
              'account_suspended',
              `Account is ${String(accountRow.status)}`
            );
          }
        }
      } else {
        // Converge on existing identity link for (provider, provider_subject) — I02!
        const existingLink = this.db
          .prepare(
            `SELECT account_id FROM identity_links
             WHERE provider = ? AND provider_subject = ?`
          )
          .get(provider, subject);

        if (existingLink) {
          accountRow = this.db
            .prepare('SELECT * FROM accounts WHERE id = ?')
            .get(String(existingLink.account_id));
          if (!accountRow) {
            throw new ServiceError(404, 'account_not_found', 'Linked account not found');
          }
          if (accountRow.status !== 'active') {
            throw new ServiceError(
              403,
              'account_suspended',
              `Account is ${String(accountRow.status)}`
            );
          }
          // Refresh optional profile fields for active account
          this.db
            .prepare(
              `UPDATE accounts
               SET email = COALESCE(?, email),
                   github_login = COALESCE(?, github_login)
               WHERE id = ?`
            )
            .run(input.email ?? null, input.githubLogin ?? null, String(accountRow.id));
          accountRow = this.db
            .prepare('SELECT * FROM accounts WHERE id = ?')
            .get(String(accountRow.id));
        } else {
          // Ensure unique handle without overwriting a different account
          let finalHandle = rawHandle;
          const handleClash = this.db
            .prepare('SELECT id FROM accounts WHERE handle = ?')
            .get(finalHandle);
          if (handleClash) {
            finalHandle = `${rawHandle}-${crypto.randomBytes(2).toString('hex')}`;
          }

          const accountId = makeId('acc');
          const avatarColor = pickAvatarColor(finalHandle.toLowerCase());
          this.db
            .prepare(
              `INSERT INTO accounts (
                 id, handle, display_name, email, avatar_color,
                 status, auth_provider, github_login, created_at
               ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`
            )
            .run(
              accountId,
              finalHandle,
              displayName,
              input.email ?? null,
              avatarColor,
              provider,
              input.githubLogin ?? null,
              now
            );

          const linkId = makeId('idl');
          this.db
            .prepare(
              `INSERT INTO identity_links (id, account_id, provider, provider_subject, verified_at)
               VALUES (?, ?, ?, ?, ?)`
            )
            .run(linkId, accountId, provider, subject, now);

          accountRow = this.db
            .prepare('SELECT * FROM accounts WHERE id = ?')
            .get(accountId);
        }
      }

      const markRes = this.db
        .prepare(
          `UPDATE login_attempts SET status = 'completed'
           WHERE attempt_id = ? AND status = 'pending'`
        )
        .run(input.attemptId);
      if (Number(markRes.changes) !== 1) {
        throw new ServiceError(
          409,
          'attempt_state_conflict',
          'Login attempt could not be finalized'
        );
      }

      const account = mapAccount(accountRow!);
      const token = crypto.randomBytes(32).toString('hex');
      const deviceId = input.deviceId || makeId('dev');
      this.db
        .prepare(
          `INSERT INTO device_sessions (token, account_id, device_id, revoked, created_at)
           VALUES (?, ?, ?, 0, ?)`
        )
        .run(token, account.id, deviceId, now);

      return {
        token,
        account,
        deviceId,
        createdAt: now,
      } satisfies AuthSession;
    });

    if (expired || !result) {
      throw new ServiceError(409, 'attempt_expired', 'Login attempt has expired');
    }
    return result;
  }

  linkIdentity(
    accountId: ID,
    provider: AuthProvider,
    providerSubject: string
  ): IdentityLink {
    const now = this.now();
    const subject = providerSubject.trim().toLowerCase();
    if (!subject) {
      throw new ServiceError(400, 'invalid_subject', 'Provider subject is required');
    }

    return this.runTx(() => {
      const accountRow = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(accountId);
      if (!accountRow) {
        throw new ServiceError(404, 'account_not_found', 'Account not found');
      }
      if (accountRow.status !== 'active') {
        throw new ServiceError(403, 'account_suspended', 'Account is not active');
      }

      const existingSubject = this.db
        .prepare(
          `SELECT * FROM identity_links
           WHERE provider = ? AND provider_subject = ?`
        )
        .get(provider, subject);
      if (existingSubject) {
        if (String(existingSubject.account_id) === accountId) {
          return mapIdentityLink(existingSubject);
        }
        throw new ServiceError(
          409,
          'identity_already_linked',
          'This external identity is already linked to another account'
        );
      }

      const existingProvider = this.db
        .prepare(
          `SELECT * FROM identity_links
           WHERE account_id = ? AND provider = ?`
        )
        .get(accountId, provider);
      if (existingProvider) {
        throw new ServiceError(
          409,
          'provider_already_linked',
          `Account already has a linked ${provider} identity`
        );
      }

      const id = makeId('idl');
      this.db
        .prepare(
          `INSERT INTO identity_links (id, account_id, provider, provider_subject, verified_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(id, accountId, provider, subject, now);

      const row = this.db
        .prepare('SELECT * FROM identity_links WHERE id = ?')
        .get(id);
      return mapIdentityLink(row!);
    });
  }

  unlinkIdentity(
    accountId: ID,
    provider: AuthProvider,
    availableProviders?: AuthProvider[]
  ): { ok: true } {
    return this.runTx(() => {
      const accountRow = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(accountId);
      if (!accountRow) {
        throw new ServiceError(404, 'account_not_found', 'Account not found');
      }

      const links = this.db
        .prepare('SELECT * FROM identity_links WHERE account_id = ?')
        .all(accountId)
        .map(mapIdentityLink);

      const target = links.find((l) => l.provider === provider);
      if (!target) {
        throw new ServiceError(
          404,
          'identity_link_not_found',
          `No ${provider} identity link found for account`
        );
      }

      const remaining = links.filter((l) => l.provider !== provider);
      const usableRemaining = availableProviders
        ? remaining.filter((l) => availableProviders.includes(l.provider))
        : remaining;

      if (usableRemaining.length === 0) {
        throw new ServiceError(
          409,
          'cannot_unlink_last_auth_method',
          'Cannot unlink the last usable authentication method'
        );
      }

      this.db
        .prepare('DELETE FROM identity_links WHERE id = ?')
        .run(target.id);
      return { ok: true };
    });
  }

  listIdentityLinks(accountId: ID): IdentityLink[] {
    return this.db
      .prepare('SELECT * FROM identity_links WHERE account_id = ? ORDER BY verified_at ASC')
      .all(accountId)
      .map(mapIdentityLink);
  }

  getSessionByToken(token: string): AuthSession | null {
    if (!token) return null;
    const row = this.db
      .prepare(
        `SELECT s.token, s.device_id, s.created_at AS session_created_at, s.revoked,
                a.id, a.handle, a.display_name, a.email, a.avatar_color,
                a.status, a.auth_provider, a.github_login, a.created_at
         FROM device_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE s.token = ? AND s.revoked = 0`
      )
      .get(token);
    if (!row) return null;
    if (String(row.status) !== 'active') return null;

    return {
      token: String(row.token),
      account: mapAccount(row),
      deviceId: String(row.device_id),
      createdAt: Number(row.session_created_at),
    };
  }

  requireSession(token: string | undefined | null): AuthSession {
    if (!token) {
      throw new ServiceError(401, 'unauthorized', 'Authentication token is required');
    }
    const row = this.db
      .prepare(
        `SELECT s.token, s.device_id, s.created_at AS session_created_at, s.revoked,
                a.id, a.handle, a.display_name, a.email, a.avatar_color,
                a.status, a.auth_provider, a.github_login, a.created_at
         FROM device_sessions s
         JOIN accounts a ON a.id = s.account_id
         WHERE s.token = ?`
      )
      .get(token);

    if (!row || Number(row.revoked) === 1) {
      throw new ServiceError(401, 'unauthorized', 'Session is invalid or revoked');
    }
    if (String(row.status) !== 'active') {
      throw new ServiceError(
        403,
        'account_suspended',
        `Account is ${String(row.status)}`
      );
    }
    return {
      token: String(row.token),
      account: mapAccount(row),
      deviceId: String(row.device_id),
      createdAt: Number(row.session_created_at),
    };
  }

  getAccountById(accountId: ID): Account | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(accountId);
    return row ? mapAccount(row) : null;
  }

  listAccounts(): Account[] {
    return this.db
      .prepare(`SELECT * FROM accounts WHERE status != 'closed' ORDER BY created_at ASC`)
      .all()
      .map(mapAccount);
  }

  switchAccount(accountId: ID, deviceId?: string): AuthSession {
    const now = this.now();
    return this.runTx(() => {
      const accountRow = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(accountId);
      if (!accountRow) {
        throw new ServiceError(404, 'account_not_found', 'Account not found');
      }
      if (accountRow.status !== 'active') {
        throw new ServiceError(
          403,
          'account_suspended',
          `Account is ${String(accountRow.status)}`
        );
      }

      const account = mapAccount(accountRow);
      const token = crypto.randomBytes(32).toString('hex');
      const devId = deviceId || makeId('dev');
      this.db
        .prepare(
          `INSERT INTO device_sessions (token, account_id, device_id, revoked, created_at)
           VALUES (?, ?, ?, 0, ?)`
        )
        .run(token, account.id, devId, now);

      return {
        token,
        account,
        deviceId: devId,
        createdAt: now,
      };
    });
  }

  logoutSession(token: string): { ok: true } {
    const now = this.now();
    return this.runTx(() => {
      this.db
        .prepare(
          `UPDATE device_sessions SET revoked = 1, revoked_at = ?
           WHERE token = ? AND revoked = 0`
        )
        .run(now, token);
      return { ok: true };
    });
  }

  suspendAccount(accountId: ID): Account {
    const now = this.now();
    return this.runTx(() => {
      const row = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(accountId);
      if (!row) {
        throw new ServiceError(404, 'account_not_found', 'Account not found');
      }
      this.db
        .prepare(`UPDATE accounts SET status = 'suspended' WHERE id = ?`)
        .run(accountId);
      this.db
        .prepare(
          `UPDATE device_sessions SET revoked = 1, revoked_at = ?
           WHERE account_id = ? AND revoked = 0`
        )
        .run(now, accountId);

      const updated = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(accountId);
      return mapAccount(updated!);
    });
  }

  // ============================================================================
  // Invitations
  // ============================================================================

  private mapInvitationRow(row: Row, now: number): Invitation {
    let status = String(row.status) as InvitationStatus;
    if (status === 'pending' && now > Number(row.expires_at)) {
      status = 'expired';
    }
    return {
      id: String(row.id),
      code: String(row.code),
      projectId: String(row.project_id),
      projectName: String(row.project_name),
      roomId: row.room_id != null ? String(row.room_id) : undefined,
      invitedByAccountId: String(row.invited_by_account_id),
      invitedByName: String(row.invited_by_name),
      offeredRole: String(row.offered_role) as 'member' | 'observer',
      targetHandle: row.target_handle != null ? String(row.target_handle) : undefined,
      status,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  createInvitation(
    actorAccountId: ID,
    input: {
      projectId: ID;
      roomId?: ID;
      offeredRole: 'member' | 'observer';
      targetHandle?: string;
      ttlMs?: number;
    }
  ): Invitation {
    const now = this.now();
    const ttl = input.ttlMs ?? this.invitationTtlMs;

    return this.runTx(() => {
      const pm = this.requireProjectMember(input.projectId, actorAccountId);
      if (pm.role !== 'owner' && Number(pm.can_invite) !== 1) {
        throw new ServiceError(
          403,
          'invite_forbidden',
          'You do not have permission to invite members to this project'
        );
      }

      if (input.roomId) {
        const roomRow = this.db
          .prepare('SELECT id, project_id FROM rooms WHERE id = ?')
          .get(input.roomId);
        if (!roomRow || String(roomRow.project_id) !== input.projectId) {
          throw new ServiceError(
            404,
            'room_not_found',
            'Target room does not belong to this project'
          );
        }
      }

      const id = makeId('inv');
      const code = makeInviteCode();
      const expiresAt = now + ttl;

      this.db
        .prepare(
          `INSERT INTO invitations (
             id, code, project_id, room_id, invited_by_account_id,
             offered_role, target_handle, status, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          id,
          code,
          input.projectId,
          input.roomId ?? null,
          actorAccountId,
          input.offeredRole,
          input.targetHandle?.trim() || null,
          now,
          expiresAt
        );

      const row = this.db
        .prepare(
          `SELECT i.*, p.name AS project_name, a.display_name AS invited_by_name
           FROM invitations i
           JOIN projects p ON p.id = i.project_id
           JOIN accounts a ON a.id = i.invited_by_account_id
           WHERE i.id = ?`
        )
        .get(id);
      return this.mapInvitationRow(row!, now);
    });
  }

  listInvitationsForAccount(actorAccountId: ID): Invitation[] {
    const now = this.now();
    const account = this.getAccountById(actorAccountId);
    if (!account) return [];

    const rows = this.db
      .prepare(
        `SELECT DISTINCT i.*, p.name AS project_name, a.display_name AS invited_by_name
         FROM invitations i
         JOIN projects p ON p.id = i.project_id
         JOIN accounts a ON a.id = i.invited_by_account_id
         LEFT JOIN project_members pm ON pm.project_id = i.project_id AND pm.account_id = ?
         WHERE i.invited_by_account_id = ?
            OR LOWER(COALESCE(i.target_handle, '')) = LOWER(?)
            OR pm.role = 'owner'
         ORDER BY i.created_at DESC`
      )
      .all(actorAccountId, actorAccountId, account.handle);

    return rows.map((r) => this.mapInvitationRow(r, now));
  }

  getInvitationByCode(code: string): Invitation {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT i.*, p.name AS project_name, a.display_name AS invited_by_name
         FROM invitations i
         JOIN projects p ON p.id = i.project_id
         JOIN accounts a ON a.id = i.invited_by_account_id
         WHERE i.code = ?`
      )
      .get(code.trim());
    if (!row) {
      throw new ServiceError(404, 'invitation_not_found', 'Invitation not found');
    }
    return this.mapInvitationRow(row, now);
  }

  acceptInvitation(
    actorAccountId: ID,
    code: string
  ): { invitation: Invitation; project: Project; alreadyJoined: boolean } {
    const now = this.now();
    let expired = false;

    const result = this.runTx((pending) => {
      const accountRow = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(actorAccountId);
      if (!accountRow || accountRow.status !== 'active') {
        throw new ServiceError(403, 'account_suspended', 'Account is not active');
      }
      const account = mapAccount(accountRow);

      const invRow = this.db
        .prepare(
          `SELECT i.*, p.name AS project_name, a.display_name AS invited_by_name
           FROM invitations i
           JOIN projects p ON p.id = i.project_id
           JOIN accounts a ON a.id = i.invited_by_account_id
           WHERE i.code = ?`
        )
        .get(code.trim());

      if (!invRow) {
        throw new ServiceError(404, 'invitation_not_found', 'Invitation not found');
      }

      const status = String(invRow.status) as InvitationStatus;
      const projectId = String(invRow.project_id);

      if (status === 'revoked') {
        throw new ServiceError(
          409,
          'invitation_revoked',
          'This invitation has been revoked'
        );
      }
      if (status === 'expired' || (status === 'pending' && now > Number(invRow.expires_at))) {
        if (status === 'pending') {
          this.db
            .prepare(`UPDATE invitations SET status = 'expired' WHERE id = ?`)
            .run(String(invRow.id));
        }
        expired = true;
        return null;
      }

      const existingMembership = this.db
        .prepare(
          `SELECT * FROM project_members WHERE project_id = ? AND account_id = ?`
        )
        .get(projectId, actorAccountId);

      if (status === 'accepted') {
        const acceptedBy =
          invRow.accepted_by_account_id != null
            ? String(invRow.accepted_by_account_id)
            : null;
        if (existingMembership && (acceptedBy === null || acceptedBy === actorAccountId)) {
          const project = this.getProjectRowWithCounts(projectId);
          return {
            invitation: this.mapInvitationRow(invRow, now),
            project,
            alreadyJoined: true,
          };
        }
        throw new ServiceError(
          409,
          'invitation_already_used',
          'This invitation has already been accepted'
        );
      }

      // Status is 'pending'
      if (
        invRow.target_handle != null &&
        String(invRow.target_handle).trim().toLowerCase() !==
          account.handle.toLowerCase()
      ) {
        throw new ServiceError(
          403,
          'invitation_target_mismatch',
          'This invitation was issued for a different account'
        );
      }

      const offeredRole = String(invRow.offered_role) as 'member' | 'observer';
      const canWrite = offeredRole === 'member' ? 1 : 0;
      const alreadyJoined = Boolean(existingMembership);

      if (!existingMembership) {
        this.db
          .prepare(
            `INSERT INTO project_members (
               project_id, account_id, role, can_write, can_invite, can_approve,
               joined_at, access_revision
             ) VALUES (?, ?, ?, ?, 0, 0, ?, 1)`
          )
          .run(projectId, actorAccountId, offeredRole, canWrite, now);
      }

      // Add actor to target room (if specified) and main room without duplicating.
      const roomIdsToJoin = new Set<ID>();
      if (invRow.room_id != null) {
        roomIdsToJoin.add(String(invRow.room_id));
      }
      const mainRoom = this.db
        .prepare('SELECT id FROM rooms WHERE project_id = ? AND is_main = 1 LIMIT 1')
        .get(projectId);
      if (mainRoom) {
        roomIdsToJoin.add(String(mainRoom.id));
      }

      for (const roomId of roomIdsToJoin) {
        const existingRoomMember = this.db
          .prepare(
            'SELECT 1 FROM room_members WHERE room_id = ? AND participant_id = ?'
          )
          .get(roomId, actorAccountId);
        if (!existingRoomMember) {
          this.db
            .prepare(
              `INSERT INTO room_members (
                 room_id, participant_id, participant_kind, display_name, handle,
                 role, can_write, can_invite, can_approve,
                 joined_at, access_since, access_since_sequence, access_revision
               ) VALUES (?, ?, 'human', ?, ?, ?, ?, 0, 0, ?, ?, 0, 1)`
            )
            .run(
              roomId,
              actorAccountId,
              account.displayName,
              account.handle,
              offeredRole,
              canWrite,
              now,
              now
            );
          this.db
            .prepare(
              'UPDATE rooms SET membership_version = membership_version + 1, updated_at = ? WHERE id = ?'
            )
            .run(now, roomId);
          const members = this.listRoomMembers(roomId);
          const roomRow = this.db
            .prepare('SELECT membership_version FROM rooms WHERE id = ?')
            .get(roomId);
          this.appendRoomEventInTx(
            pending,
            roomId,
            'member.changed',
            {
              members,
              membershipVersion: Number(roomRow?.membership_version ?? 1),
            },
            now
          );
        }
      }

      this.db
        .prepare(
          `UPDATE invitations
           SET status = 'accepted', accepted_by_account_id = ?, accepted_at = ?
           WHERE id = ?`
        )
        .run(actorAccountId, now, String(invRow.id));

      const updatedInv = this.db
        .prepare(
          `SELECT i.*, p.name AS project_name, a.display_name AS invited_by_name
           FROM invitations i
           JOIN projects p ON p.id = i.project_id
           JOIN accounts a ON a.id = i.invited_by_account_id
           WHERE i.id = ?`
        )
        .get(String(invRow.id));

      return {
        invitation: this.mapInvitationRow(updatedInv!, now),
        project: this.getProjectRowWithCounts(projectId),
        alreadyJoined,
      };
    });

    if (expired || !result) {
      throw new ServiceError(409, 'invitation_expired', 'This invitation has expired');
    }
    return result;
  }

  revokeInvitation(actorAccountId: ID, invitationId: ID): Invitation {
    const now = this.now();
    return this.runTx(() => {
      const invRow = this.db
        .prepare('SELECT * FROM invitations WHERE id = ?')
        .get(invitationId);
      if (!invRow) {
        throw new ServiceError(404, 'invitation_not_found', 'Invitation not found');
      }

      const pm = this.requireProjectMember(String(invRow.project_id), actorAccountId);
      if (
        pm.role !== 'owner' &&
        String(invRow.invited_by_account_id) !== actorAccountId
      ) {
        throw new ServiceError(
          403,
          'revoke_forbidden',
          'Only project owners or the inviter can revoke an invitation'
        );
      }

      if (invRow.status === 'accepted') {
        throw new ServiceError(
          409,
          'invitation_already_accepted',
          'Cannot revoke an invitation that was already accepted'
        );
      }

      this.db
        .prepare(`UPDATE invitations SET status = 'revoked' WHERE id = ?`)
        .run(invitationId);

      const updated = this.db
        .prepare(
          `SELECT i.*, p.name AS project_name, a.display_name AS invited_by_name
           FROM invitations i
           JOIN projects p ON p.id = i.project_id
           JOIN accounts a ON a.id = i.invited_by_account_id
           WHERE i.id = ?`
        )
        .get(invitationId);
      return this.mapInvitationRow(updated!, now);
    });
  }

  // ============================================================================
  // Projects & Rooms
  // ============================================================================

  assertProjectAccess(actorAccountId: ID, projectId: ID): void {
    this.requireProjectMember(projectId, actorAccountId);
  }

  private requireProjectMember(projectId: ID, accountId: ID): Row {
    const projectExists = this.db
      .prepare('SELECT id FROM projects WHERE id = ?')
      .get(projectId);
    if (!projectExists) {
      throw new ServiceError(404, 'project_not_found', 'Project not found');
    }
    const pm = this.db
      .prepare(
        'SELECT * FROM project_members WHERE project_id = ? AND account_id = ?'
      )
      .get(projectId, accountId);
    if (!pm) {
      throw new ServiceError(
        403,
        'no_project_access',
        'You do not have access to this project'
      );
    }
    return pm;
  }

  private getProjectRowWithCounts(projectId: ID): Project {
    const row = this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = p.id) AS member_count,
                (SELECT COUNT(*) FROM rooms r WHERE r.project_id = p.id AND r.kind = 'session' AND r.archived = 0) AS session_count
         FROM projects p
         WHERE p.id = ?`
      )
      .get(projectId);
    if (!row) {
      throw new ServiceError(404, 'project_not_found', 'Project not found');
    }
    return mapProject(row);
  }

  createProject(
    actorAccountId: ID,
    input: CreateProjectRequest
  ): { project: Project; mainRoom: Room } {
    const now = this.now();
    const name = (input.name ?? '').trim();
    const rootPath = (input.rootPath ?? '').trim();
    if (!name) {
      throw new ServiceError(400, 'invalid_project_name', 'Project name is required');
    }
    if (!rootPath) {
      throw new ServiceError(400, 'invalid_root_path', 'Project rootPath is required');
    }

    return this.runTx(() => {
      const accountRow = this.db
        .prepare('SELECT * FROM accounts WHERE id = ?')
        .get(actorAccountId);
      if (!accountRow || accountRow.status !== 'active') {
        throw new ServiceError(403, 'account_suspended', 'Account is not active');
      }
      const account = mapAccount(accountRow);

      const projectId = makeId('prj');
      const slug = slugify(name);
      const defaultBranch = (input.defaultBranch ?? 'main').trim() || 'main';
      const mode = input.mode ?? 'local';
      const setupState: ProjectSetupState = input.setupState ?? 'registered';

      this.db
        .prepare(
          `INSERT INTO projects (
             id, name, slug, owner_account_id, root_path, git_root,
             default_branch, remote_origin, github_repo, mode,
             setup_state, setup_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          projectId,
          name,
          slug,
          actorAccountId,
          rootPath,
          input.gitRoot ?? null,
          defaultBranch,
          input.remoteOrigin ?? null,
          input.githubRepo ?? null,
          mode,
          setupState,
          input.setupError ?? null,
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO project_members (
             project_id, account_id, role, can_write, can_invite, can_approve,
             joined_at, access_revision
           ) VALUES (?, ?, 'owner', 1, 1, 1, ?, 1)`
        )
        .run(projectId, actorAccountId, now);

      const mainRoomId = makeId('rm');
      this.db
        .prepare(
          `INSERT INTO rooms (
             id, project_id, kind, name, slug, parent_room_id,
             branch, base_branch, worktree_path, is_main, plan_only,
             approval_policy, archived, last_sequence, membership_version,
             created_at, updated_at
           ) VALUES (?, ?, 'session', 'main', 'main', NULL, ?, ?, ?, 1, 0, 'owner', 0, 0, 1, ?, ?)`
        )
        .run(
          mainRoomId,
          projectId,
          defaultBranch,
          defaultBranch,
          rootPath,
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO room_members (
             room_id, participant_id, participant_kind, display_name, handle,
             role, can_write, can_invite, can_approve,
             joined_at, access_since, access_since_sequence, access_revision
           ) VALUES (?, ?, 'human', ?, ?, 'owner', 1, 1, 1, ?, ?, 0, 1)`
        )
        .run(
          mainRoomId,
          actorAccountId,
          account.displayName,
          account.handle,
          now,
          now
        );

      const mainRoomRow = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(mainRoomId);

      return {
        project: this.getProjectRowWithCounts(projectId),
        mainRoom: mapRoom(mainRoomRow!),
      };
    });
  }

  repairProject(
    actorAccountId: ID,
    projectId: ID,
    patch: {
      rootPath?: string;
      gitRoot?: string;
      defaultBranch?: string;
      remoteOrigin?: string;
      githubRepo?: string;
      setupState: ProjectSetupState;
      setupError?: string | null;
    }
  ): Project {
    const now = this.now();
    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'owner_required',
          'Only the project owner can repair project setup'
        );
      }

      const existing = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectId);
      if (!existing) {
        throw new ServiceError(404, 'project_not_found', 'Project not found');
      }

      const nextRootPath = patch.rootPath ?? String(existing.root_path);
      const nextGitRoot =
        patch.gitRoot !== undefined
          ? patch.gitRoot
          : existing.git_root != null
            ? String(existing.git_root)
            : null;
      const nextDefaultBranch =
        patch.defaultBranch ?? String(existing.default_branch);
      const nextRemoteOrigin =
        patch.remoteOrigin !== undefined
          ? patch.remoteOrigin
          : existing.remote_origin != null
            ? String(existing.remote_origin)
            : null;
      const nextGithubRepo =
        patch.githubRepo !== undefined
          ? patch.githubRepo
          : existing.github_repo != null
            ? String(existing.github_repo)
            : null;
      const nextSetupError =
        patch.setupError === undefined
          ? patch.setupState === 'error'
            ? existing.setup_error != null
              ? String(existing.setup_error)
              : null
            : null
          : patch.setupError;

      this.db
        .prepare(
          `UPDATE projects
           SET root_path = ?, git_root = ?, default_branch = ?,
               remote_origin = ?, github_repo = ?,
               setup_state = ?, setup_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextRootPath,
          nextGitRoot,
          nextDefaultBranch,
          nextRemoteOrigin,
          nextGithubRepo,
          patch.setupState,
          nextSetupError,
          now,
          projectId
        );

      // Keep main room checkout metadata synced without duplicating rooms
      this.db
        .prepare(
          `UPDATE rooms
           SET branch = ?, base_branch = ?, worktree_path = ?, updated_at = ?
           WHERE project_id = ? AND is_main = 1`
        )
        .run(nextDefaultBranch, nextDefaultBranch, nextRootPath, now, projectId);

      return this.getProjectRowWithCounts(projectId);
    });
  }

  updateProject(
    actorAccountId: ID,
    projectId: ID,
    patch: Partial<{
      name: string;
      rootPath: string;
      gitRoot: string;
      defaultBranch: string;
      remoteOrigin: string;
      githubRepo: string;
      setupState: ProjectSetupState;
      setupError: string | null;
    }>
  ): Project {
    const now = this.now();
    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'owner_required',
          'Only the project owner can update this project'
        );
      }

      const existing = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectId);
      if (!existing) {
        throw new ServiceError(404, 'project_not_found', 'Project not found');
      }

      const nextName = patch.name?.trim() || String(existing.name);
      this.db
        .prepare(
          `UPDATE projects
           SET name = ?, slug = ?, root_path = ?, git_root = ?,
               default_branch = ?, remote_origin = ?, github_repo = ?,
               setup_state = ?, setup_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          slugify(nextName),
          patch.rootPath ?? String(existing.root_path),
          patch.gitRoot !== undefined
            ? patch.gitRoot
            : existing.git_root != null
              ? String(existing.git_root)
              : null,
          patch.defaultBranch ?? String(existing.default_branch),
          patch.remoteOrigin !== undefined
            ? patch.remoteOrigin
            : existing.remote_origin != null
              ? String(existing.remote_origin)
              : null,
          patch.githubRepo !== undefined
            ? patch.githubRepo
            : existing.github_repo != null
              ? String(existing.github_repo)
              : null,
          patch.setupState ?? String(existing.setup_state),
          patch.setupError !== undefined
            ? patch.setupError
            : existing.setup_error != null
              ? String(existing.setup_error)
              : null,
          now,
          projectId
        );

      return this.getProjectRowWithCounts(projectId);
    });
  }

  deleteProject(actorAccountId: ID, projectId: ID): { ok: true } {
    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'owner_required',
          'Only the project owner can delete this project'
        );
      }
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      return { ok: true };
    });
  }

  listProjectsForAccount(actorAccountId: ID): Project[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM project_members pm2 WHERE pm2.project_id = p.id) AS member_count,
                (SELECT COUNT(*) FROM rooms r WHERE r.project_id = p.id AND r.kind = 'session' AND r.archived = 0) AS session_count
         FROM projects p
         JOIN project_members pm ON pm.project_id = p.id
         WHERE pm.account_id = ?
         ORDER BY p.updated_at DESC`
      )
      .all(actorAccountId);
    return rows.map(mapProject);
  }

  getProjectDetails(
    actorAccountId: ID,
    projectId: ID
  ): {
    project: Project;
    rooms: Room[];
    members: RoomMember[];
    agents: AgentConfig[];
    teams: Team[];
  } {
    this.requireProjectMember(projectId, actorAccountId);
    const project = this.getProjectRowWithCounts(projectId);
    const rooms = this.listRoomsForProject(actorAccountId, projectId);
    const mainRoom = rooms.find((r) => r.isMain);
    const memberRoomRef = mainRoom?.id ?? projectId;

    const pmRows = this.db
      .prepare(
        `SELECT pm.*, a.display_name, a.handle
         FROM project_members pm
         JOIN accounts a ON a.id = pm.account_id
         WHERE pm.project_id = ?
         ORDER BY pm.joined_at ASC`
      )
      .all(projectId);

    const members: RoomMember[] = pmRows.map((row) => ({
      roomId: memberRoomRef,
      participantId: String(row.account_id),
      participantKind: 'human',
      displayName: String(row.display_name),
      handle: String(row.handle),
      role: String(row.role) as MemberRole,
      canWrite: Number(row.can_write) === 1,
      canInvite: Number(row.can_invite) === 1,
      canApprove: Number(row.can_approve) === 1,
      joinedAt: Number(row.joined_at),
      accessRevision: Number(row.access_revision),
    }));

    const agents = this.listAgents(projectId);
    const teams = this.listTeams(projectId);
    return { project, rooms, members, agents, teams };
  }

  listRoomsForProject(actorAccountId: ID, projectId: ID): Room[] {
    this.requireProjectMember(projectId, actorAccountId);
    const rows = this.db
      .prepare(
        `SELECT r.*
         FROM rooms r
         JOIN room_members rm ON rm.room_id = r.id
         WHERE r.project_id = ? AND rm.participant_id = ?
         ORDER BY r.is_main DESC, r.created_at ASC`
      )
      .all(projectId, actorAccountId);
    return rows.map(mapRoom);
  }

  createRoom(
    actorAccountId: ID,
    projectId: ID,
    input: CreateRoomRequest
  ): { room: Room; existing?: boolean } {
    const now = this.now();
    const name = (input.name ?? '').trim();
    if (!name) {
      throw new ServiceError(400, 'invalid_room_name', 'Room name is required');
    }

    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'room_create_forbidden',
          'Observers cannot create rooms'
        );
      }

      // If a session for the exact same branch already exists in this project, return it!
      if (input.kind === 'session' && input.branch && input.branch.trim().length > 0) {
        const existingRow = this.db
          .prepare(
            `SELECT * FROM rooms
             WHERE project_id = ? AND kind = 'session' AND branch = ? AND archived = 0
             LIMIT 1`
          )
          .get(projectId, input.branch.trim());
        if (existingRow) {
          const existingRoomId = String(existingRow.id);
          const isMember = this.db
            .prepare(
              'SELECT 1 FROM room_members WHERE room_id = ? AND participant_id = ?'
            )
            .get(existingRoomId, actorAccountId);
          if (!isMember) {
            throw new ServiceError(
              403,
              'no_room_access',
              'A session for this branch already exists, and you do not have access to it'
            );
          }
          return { room: mapRoom(existingRow), existing: true };
        }
      }

      const roomId = makeId('rm');
      const slug = slugify(name);
      const approvalPolicy: ApprovalPolicy = input.approvalPolicy ?? 'owner';

      this.db
        .prepare(
          `INSERT INTO rooms (
             id, project_id, kind, name, slug, parent_room_id,
             branch, base_branch, worktree_path, is_main, plan_only,
             approval_policy, archived, last_sequence, membership_version,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 0, 1, ?, ?)`
        )
        .run(
          roomId,
          projectId,
          input.kind,
          name,
          slug,
          input.parentRoomId ?? null,
          input.branch?.trim() || null,
          input.baseBranch?.trim() || null,
          input.worktreePath?.trim() || null,
          input.planOnly ? 1 : 0,
          approvalPolicy,
          now,
          now
        );

      // Determine human members:
      // - For DMs: creator + explicit memberAccountIds ONLY (never auto-add everyone)
      // - For session/channel: if memberAccountIds provided, creator + those; else all project members
      const humanMemberIds = new Set<ID>([actorAccountId]);
      if (input.memberAccountIds) {
        for (const id of input.memberAccountIds) {
          humanMemberIds.add(id);
        }
      } else if (input.kind !== 'dm') {
        const projectHumans = this.db
          .prepare('SELECT account_id FROM project_members WHERE project_id = ?')
          .all(projectId);
        for (const row of projectHumans) {
          humanMemberIds.add(String(row.account_id));
        }
      }

      for (const accountId of humanMemberIds) {
        const memberJoin = this.db
          .prepare(
            `SELECT pm.role, pm.can_write, pm.can_invite, pm.can_approve,
                    a.display_name, a.handle
             FROM project_members pm
             JOIN accounts a ON a.id = pm.account_id
             WHERE pm.project_id = ? AND pm.account_id = ?`
          )
          .get(projectId, accountId);
        if (!memberJoin) {
          throw new ServiceError(
            400,
            'member_not_in_project',
            `Account ${accountId} is not a member of project ${projectId}`
          );
        }
        this.db
          .prepare(
            `INSERT INTO room_members (
               room_id, participant_id, participant_kind, display_name, handle,
               role, can_write, can_invite, can_approve,
               joined_at, access_since, access_since_sequence, access_revision
             ) VALUES (?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`
          )
          .run(
            roomId,
            accountId,
            String(memberJoin.display_name),
            String(memberJoin.handle),
            String(memberJoin.role),
            Number(memberJoin.can_write),
            Number(memberJoin.can_invite),
            Number(memberJoin.can_approve),
            now,
            now
          );
      }

      // Add explicit memberAgentIds (if any)
      if (input.memberAgentIds && input.memberAgentIds.length > 0) {
        const uniqueAgents = new Set(input.memberAgentIds);
        for (const agentId of uniqueAgents) {
          const agentRow = this.db
            .prepare('SELECT * FROM agents WHERE id = ? AND project_id = ?')
            .get(agentId, projectId);
          if (!agentRow) {
            throw new ServiceError(
              404,
              'agent_not_found',
              `Agent ${agentId} not found in project`
            );
          }
          this.db
            .prepare(
              `INSERT INTO room_members (
                 room_id, participant_id, participant_kind, display_name, handle,
                 role, can_write, can_invite, can_approve,
                 joined_at, access_since, access_since_sequence, access_revision
               ) VALUES (?, ?, 'agent', ?, ?, 'agent', 1, 0, 0, ?, ?, 0, 1)`
            )
            .run(
              roomId,
              agentId,
              String(agentRow.name),
              String(agentRow.handle),
              now,
              now
            );
        }
      }

      const createdRow = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(roomId);
      return { room: mapRoom(createdRow!), existing: false };
    });
  }

  updateRoom(
    actorAccountId: ID,
    roomId: ID,
    patch: Partial<{
      name: string;
      planOnly: boolean;
      approvalPolicy: ApprovalPolicy;
      archived: boolean;
      branch: string;
      baseBranch: string;
      worktreePath: string;
    }>
  ): Room {
    const now = this.now();
    return this.runTx((pending) => {
      const member = this.requireRoomMember(roomId, actorAccountId);
      if (!member.canWrite && member.role !== 'owner') {
        throw new ServiceError(
          403,
          'room_update_forbidden',
          'You do not have permission to update this room'
        );
      }
      const existing = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(roomId);
      if (!existing) {
        throw new ServiceError(404, 'room_not_found', 'Room not found');
      }

      const nextName = patch.name?.trim() || String(existing.name);
      this.db
        .prepare(
          `UPDATE rooms
           SET name = ?, slug = ?, plan_only = ?, approval_policy = ?,
               archived = ?, branch = ?, base_branch = ?, worktree_path = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          slugify(nextName),
          patch.planOnly !== undefined ? (patch.planOnly ? 1 : 0) : Number(existing.plan_only),
          patch.approvalPolicy ?? String(existing.approval_policy),
          patch.archived !== undefined ? (patch.archived ? 1 : 0) : Number(existing.archived),
          patch.branch !== undefined
            ? patch.branch
            : existing.branch != null
              ? String(existing.branch)
              : null,
          patch.baseBranch !== undefined
            ? patch.baseBranch
            : existing.base_branch != null
              ? String(existing.base_branch)
              : null,
          patch.worktreePath !== undefined
            ? patch.worktreePath
            : existing.worktree_path != null
              ? String(existing.worktree_path)
              : null,
          now,
          roomId
        );

      const updatedRow = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(roomId);
      const room = mapRoom(updatedRow!);
      this.appendRoomEventInTx(pending, roomId, 'room.updated', { room }, now);
      return room;
    });
  }

  implementPlan(
    actorAccountId: ID,
    sourceRoomId: ID,
    input: {
      planKey: string;
      name: string;
      branch: string;
      worktreePath?: string;
      baseBranch?: string;
      planText: string;
      individualAgentIds?: ID[];
      teamSelections?: TeamSelectionRef[];
    }
  ): { room: Room; message: RoomMessage; created: boolean } {
    const now = this.now();
    const planKey = (input.planKey ?? '').trim();
    if (!planKey) {
      throw new ServiceError(400, 'invalid_plan_key', 'planKey is required');
    }

    return this.runTx((pending) => {
      const actorMember = this.requireRoomMember(sourceRoomId, actorAccountId);
      if (!actorMember.canWrite) {
        throw new ServiceError(
          403,
          'read_only_member',
          'Observers cannot implement plans'
        );
      }

      // Idempotency check by (account_id, source_room_id, plan_key) — A06!
      const existingHandoff = this.db
        .prepare(
          `SELECT * FROM plan_handoffs
           WHERE account_id = ? AND source_room_id = ? AND plan_key = ?`
        )
        .get(actorAccountId, sourceRoomId, planKey);

      if (existingHandoff) {
        const roomRow = this.db
          .prepare('SELECT * FROM rooms WHERE id = ?')
          .get(String(existingHandoff.target_room_id));
        const msgRow = this.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(String(existingHandoff.initial_message_id));
        if (roomRow && msgRow) {
          return {
            room: mapRoom(roomRow),
            message: mapMessage(msgRow),
            created: false,
          };
        }
      }

      const sourceRoomRow = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(sourceRoomId);
      if (!sourceRoomRow) {
        throw new ServiceError(404, 'room_not_found', 'Source room not found');
      }
      const projectId = String(sourceRoomRow.project_id);

      // Copy existing members from sourceRoom into child session
      const sourceMembers = this.listRoomMembers(sourceRoomId);
      const humanIds = sourceMembers
        .filter((m) => m.participantKind === 'human')
        .map((m) => m.participantId);
      const agentIds = sourceMembers
        .filter((m) => m.participantKind === 'agent')
        .map((m) => m.participantId);

      // Reuse existing session if exact branch already exists, else create child room
      const { room: targetRoom } = this.createRoom(actorAccountId, projectId, {
        kind: 'session',
        name: input.name,
        parentRoomId: sourceRoomId,
        branch: input.branch,
        baseBranch: input.baseBranch ?? (sourceRoomRow.branch != null ? String(sourceRoomRow.branch) : undefined),
        worktreePath: input.worktreePath,
        planOnly: false,
        approvalPolicy: String(sourceRoomRow.approval_policy) as ApprovalPolicy,
        memberAccountIds: humanIds,
        memberAgentIds: agentIds,
      });

      // Determine target agents for the queued implementation instruction
      let targetAgentIds: ID[] = [];
      const teamSelections = input.teamSelections ?? [];
      if (
        (input.individualAgentIds && input.individualAgentIds.length > 0) ||
        teamSelections.length > 0
      ) {
        targetAgentIds = input.individualAgentIds ?? [];
      } else {
        // Default to the agent that wrote the most recent agent message in sourceRoom (if active & in room)
        const lastAgentMsg = this.db
          .prepare(
            `SELECT actor_id FROM messages
             WHERE room_id = ? AND author_kind = 'agent'
             ORDER BY sequence DESC LIMIT 1`
          )
          .get(sourceRoomId);
        if (lastAgentMsg) {
          const candidateId = String(lastAgentMsg.actor_id);
          const activeRow = this.db
            .prepare(
              `SELECT a.id FROM agents a
               JOIN room_members rm ON rm.participant_id = a.id AND rm.room_id = ?
               WHERE a.id = ? AND a.active = 1`
            )
            .get(targetRoom.id, candidateId);
          if (activeRow) {
            targetAgentIds = [candidateId];
          }
        }
        if (targetAgentIds.length === 0) {
          const firstActive = this.db
            .prepare(
              `SELECT a.id FROM agents a
               JOIN room_members rm ON rm.participant_id = a.id AND rm.room_id = ?
               WHERE a.active = 1
               ORDER BY a.created_at ASC LIMIT 1`
            )
            .get(targetRoom.id);
          if (firstActive) {
            targetAgentIds = [String(firstActive.id)];
          }
        }
      }

      const sendRes = this.sendMessageInTx(
        pending,
        actorAccountId,
        {
          clientMessageId: `plan:${planKey}`,
          roomId: targetRoom.id,
          text: input.planText,
          purpose: 'request',
          teamSelections,
          individualAgentIds: targetAgentIds,
        },
        now
      );

      this.db
        .prepare(
          `INSERT INTO plan_handoffs (
             id, account_id, source_room_id, plan_key,
             target_room_id, initial_message_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          makeId('ph'),
          actorAccountId,
          sourceRoomId,
          planKey,
          targetRoom.id,
          sendRes.message.id,
          now
        );

      const updatedTargetRoom = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(targetRoom.id);

      return {
        room: mapRoom(updatedTargetRoom!),
        message: sendRes.message,
        created: true,
      };
    });
  }

  isRoomMember(roomId: ID, participantId: ID): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 FROM room_members WHERE room_id = ? AND participant_id = ?'
      )
      .get(roomId, participantId);
    return Boolean(row);
  }

  requireRoomMember(roomId: ID, participantId: ID): RoomMember {
    const roomExists = this.db
      .prepare('SELECT id FROM rooms WHERE id = ?')
      .get(roomId);
    if (!roomExists) {
      throw new ServiceError(404, 'room_not_found', `Room ${roomId} not found`);
    }
    const row = this.db
      .prepare(
        'SELECT * FROM room_members WHERE room_id = ? AND participant_id = ?'
      )
      .get(roomId, participantId);
    if (!row) {
      throw new ServiceError(
        403,
        'no_room_access',
        'You do not have access to this room'
      );
    }
    return mapRoomMember(row);
  }

  listRoomMembers(roomId: ID): RoomMember[] {
    return this.db
      .prepare(
        'SELECT * FROM room_members WHERE room_id = ? ORDER BY joined_at ASC, participant_id ASC'
      )
      .all(roomId)
      .map(mapRoomMember);
  }

  getRoomSnapshot(actorAccountId: ID, roomId: ID): RoomSnapshot {
    this.requireRoomMember(roomId, actorAccountId);

    const roomRow = this.db
      .prepare('SELECT * FROM rooms WHERE id = ?')
      .get(roomId);
    if (!roomRow) {
      throw new ServiceError(404, 'room_not_found', 'Room not found');
    }
    const room = mapRoom(roomRow);
    const project = this.getProjectRowWithCounts(room.projectId);
    const members = this.listRoomMembers(roomId);
    const teams = this.listTeams(room.projectId);
    const agents = this.listAgents(room.projectId);
    const messages = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY sequence ASC')
      .all(roomId)
      .map(mapMessage);
    const assignments = this.db
      .prepare('SELECT * FROM assignments WHERE room_id = ? ORDER BY created_at ASC')
      .all(roomId)
      .map(mapAssignment);
    const openRequests = this.db
      .prepare('SELECT * FROM open_requests WHERE room_id = ? ORDER BY created_at ASC')
      .all(roomId)
      .map(mapOpenRequest);
    const proposals = this.db
      .prepare('SELECT * FROM proposals WHERE room_id = ? ORDER BY created_at ASC')
      .all(roomId)
      .map(mapProposal);
    const hostLease = this.getHostLease(roomId);
    const decisions = this.listDecisionsForAccount(actorAccountId, room.projectId);

    return {
      room,
      project,
      members,
      teams,
      agents,
      messages,
      assignments,
      openRequests,
      proposals,
      hostLease,
      decisions,
      presence: [],
      lastSequence: room.lastSequence,
      membershipVersion: Number(roomRow.membership_version),
    };
  }

  getRoomEventsSince(
    actorAccountId: ID,
    roomId: ID,
    since: number
  ): { events: RoomEvent[]; lastSequence: number } {
    this.requireRoomMember(roomId, actorAccountId);
    const roomRow = this.db
      .prepare('SELECT last_sequence FROM rooms WHERE id = ?')
      .get(roomId);
    const events = this.db
      .prepare(
        `SELECT * FROM room_events
         WHERE room_id = ? AND sequence > ?
         ORDER BY sequence ASC`
      )
      .all(roomId, since)
      .map(mapRoomEvent);
    return {
      events,
      lastSequence: Number(roomRow?.last_sequence ?? 0),
    };
  }

  // ============================================================================
  // Membership & Revocation
  // ============================================================================

  addRoomMember(
    actorAccountId: ID,
    roomId: ID,
    input: {
      participantId: ID;
      participantKind: ParticipantKind;
      role: MemberRole;
      accessSince?: number;
      fullHistory?: boolean;
    }
  ): { members: RoomMember[]; membershipVersion: number } {
    const now = this.now();
    return this.runTx((pending) => {
      const actorMember = this.requireRoomMember(roomId, actorAccountId);
      if (actorMember.role !== 'owner' && !actorMember.canInvite) {
        throw new ServiceError(
          403,
          'invite_forbidden',
          'You do not have permission to add members to this room'
        );
      }

      const roomRow = this.db
        .prepare('SELECT * FROM rooms WHERE id = ?')
        .get(roomId);
      if (!roomRow) {
        throw new ServiceError(404, 'room_not_found', 'Room not found');
      }

      // B14: Fixed DMs cannot add new members in place!
      if (String(roomRow.kind) === 'dm') {
        throw new ServiceError(
          409,
          'dm_fixed_membership',
          'Direct messages have fixed membership; start a new conversation instead'
        );
      }

      const projectId = String(roomRow.project_id);
      let displayName: string;
      let handle: string;
      let role: MemberRole = input.role;
      let canWrite = 1;
      let canInvite = 0;
      let canApprove = 0;

      if (input.participantKind === 'human') {
        const acc = this.db
          .prepare('SELECT * FROM accounts WHERE id = ?')
          .get(input.participantId);
        if (!acc || acc.status !== 'active') {
          throw new ServiceError(404, 'account_not_found', 'Target account not found');
        }
        displayName = String(acc.display_name);
        handle = String(acc.handle);
        if (role === 'owner') {
          canWrite = 1;
          canInvite = 1;
          canApprove = 1;
        } else if (role === 'observer') {
          canWrite = 0;
          canInvite = 0;
          canApprove = 0;
        } else {
          role = 'member';
          canWrite = 1;
          canInvite = 0;
          canApprove = 0;
        }
        // Ensure human is a project member as well
        const pm = this.db
          .prepare(
            'SELECT 1 FROM project_members WHERE project_id = ? AND account_id = ?'
          )
          .get(projectId, input.participantId);
        if (!pm) {
          const projectRole: 'owner' | 'member' | 'observer' = role;
          this.db
            .prepare(
              `INSERT INTO project_members (
                 project_id, account_id, role, can_write, can_invite, can_approve,
                 joined_at, access_revision
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
            )
            .run(
              projectId,
              input.participantId,
              projectRole,
              canWrite,
              canInvite,
              canApprove,
              now
            );
        }
      } else {
        const agent = this.db
          .prepare('SELECT * FROM agents WHERE id = ? AND project_id = ?')
          .get(input.participantId, projectId);
        if (!agent) {
          throw new ServiceError(
            404,
            'agent_not_found',
            'Target agent not found in project'
          );
        }
        displayName = String(agent.name);
        handle = String(agent.handle);
        role = 'agent';
        canWrite = 1;
        canInvite = 0;
        canApprove = 0;
      }

      const existing = this.db
        .prepare(
          'SELECT * FROM room_members WHERE room_id = ? AND participant_id = ?'
        )
        .get(roomId, input.participantId);

      const accessSince = input.fullHistory
        ? 0
        : input.accessSince !== undefined
          ? input.accessSince
          : now;
      const accessSinceSequence = input.fullHistory
        ? 0
        : Number(roomRow.last_sequence);

      if (existing) {
        this.db
          .prepare(
            `UPDATE room_members
             SET role = ?, can_write = ?, can_invite = ?, can_approve = ?,
                 access_revision = access_revision + 1
             WHERE room_id = ? AND participant_id = ?`
          )
          .run(role, canWrite, canInvite, canApprove, roomId, input.participantId);
      } else {
        this.db
          .prepare(
            `INSERT INTO room_members (
               room_id, participant_id, participant_kind, display_name, handle,
               role, can_write, can_invite, can_approve,
               joined_at, access_since, access_since_sequence, access_revision
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
          )
          .run(
            roomId,
            input.participantId,
            input.participantKind,
            displayName,
            handle,
            role,
            canWrite,
            canInvite,
            canApprove,
            now,
            accessSince,
            accessSinceSequence
          );
      }

      // If agent joined with explicit fullHistory, backfill silent context; otherwise
      // access_since_sequence = current last_sequence ensures B13 (no earlier restricted messages).
      if (input.participantKind === 'agent' && !existing && input.fullHistory) {
        this.inbox.backfillSilentContext(input.participantId, roomId, {
          accessSince,
          accessSinceSequence,
          now,
        });
      }

      this.db
        .prepare(
          `UPDATE rooms
           SET membership_version = membership_version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, roomId);

      const updatedRoom = this.db
        .prepare('SELECT membership_version FROM rooms WHERE id = ?')
        .get(roomId);
      const membershipVersion = Number(updatedRoom!.membership_version);
      const members = this.listRoomMembers(roomId);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'member.changed',
        { members, membershipVersion },
        now
      );

      return { members, membershipVersion };
    });
  }

  removeRoomMember(
    actorAccountId: ID,
    roomId: ID,
    participantId: ID,
    reason = 'Removed from room'
  ): { members: RoomMember[]; membershipVersion: number } {
    const now = this.now();
    return this.runTx((pending) => {
      const actorMember = this.requireRoomMember(roomId, actorAccountId);
      const isSelf = actorAccountId === participantId;
      if (!isSelf && actorMember.role !== 'owner' && !actorMember.canInvite) {
        throw new ServiceError(
          403,
          'remove_member_forbidden',
          'You do not have permission to remove members from this room'
        );
      }

      const target = this.db
        .prepare(
          'SELECT * FROM room_members WHERE room_id = ? AND participant_id = ?'
        )
        .get(roomId, participantId);
      if (!target) {
        throw new ServiceError(
          404,
          'member_not_found',
          'Participant is not a member of this room'
        );
      }

      const participantKind = String(target.participant_kind) as ParticipantKind;

      // Increment access_revision before removal (also on project_members for human)
      if (participantKind === 'human') {
        const roomRow = this.db
          .prepare('SELECT project_id FROM rooms WHERE id = ?')
          .get(roomId);
        if (roomRow) {
          this.db
            .prepare(
              `UPDATE project_members
               SET access_revision = access_revision + 1
               WHERE project_id = ? AND account_id = ?`
            )
            .run(String(roomRow.project_id), participantId);
        }
      }

      this.db
        .prepare(
          'DELETE FROM room_members WHERE room_id = ? AND participant_id = ?'
        )
        .run(roomId, participantId);

      // B04: If an agent is revoked, block any queued/waiting/running assignments for that agent
      if (participantKind === 'agent') {
        const activeAssignments = this.db
          .prepare(
            `SELECT id FROM assignments
             WHERE room_id = ? AND agent_id = ?
               AND status IN ('queued', 'running', 'waiting')`
          )
          .all(roomId, participantId);
        for (const row of activeAssignments) {
          const asgId = String(row.id);
          this.db
            .prepare(
              `UPDATE assignments
               SET status = 'blocked',
                   error = 'Agent access to this room was revoked',
                   last_step = 'Blocked (access revoked)',
                   finished_at = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(now, now, asgId);
          const updatedAsg = this.db
            .prepare('SELECT * FROM assignments WHERE id = ?')
            .get(asgId);
          if (updatedAsg) {
            this.appendRoomEventInTx(
              pending,
              roomId,
              'assignment.updated',
              { assignment: mapAssignment(updatedAsg) },
              now
            );
          }
        }
      }

      this.db
        .prepare(
          `UPDATE rooms
           SET membership_version = membership_version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, roomId);

      const updatedRoom = this.db
        .prepare('SELECT membership_version FROM rooms WHERE id = ?')
        .get(roomId);
      const membershipVersion = Number(updatedRoom!.membership_version);
      const members = this.listRoomMembers(roomId);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'member.revoked',
        {
          participantId,
          participantKind,
          reason,
          members,
          membershipVersion,
        },
        now
      );

      pending.revocations.push({
        roomId,
        participantId,
        participantKind,
        reason,
        membershipVersion,
      });

      return { members, membershipVersion };
    });
  }

  // ============================================================================
  // Teams & Agents
  // ============================================================================

  private loadTeam(teamId: ID): Team | null {
    const row = this.db
      .prepare('SELECT * FROM teams WHERE id = ?')
      .get(teamId);
    if (!row) return null;
    const memberRows = this.db
      .prepare('SELECT agent_id FROM team_members WHERE team_id = ? ORDER BY agent_id ASC')
      .all(teamId);
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      instructions: String(row.instructions),
      revision: Number(row.revision),
      archivedAt: row.archived_at != null ? Number(row.archived_at) : undefined,
      memberAgentIds: memberRows.map((m) => String(m.agent_id)),
      updatedAt: Number(row.updated_at),
    };
  }

  listTeams(projectId: ID, actorAccountId?: ID): Team[] {
    if (actorAccountId) {
      this.requireProjectMember(projectId, actorAccountId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM teams
         WHERE project_id = ? AND archived_at IS NULL
         ORDER BY updated_at DESC, name ASC`
      )
      .all(projectId);
    return rows.map((row) => {
      const teamId = String(row.id);
      const memberRows = this.db
        .prepare('SELECT agent_id FROM team_members WHERE team_id = ? ORDER BY agent_id ASC')
        .all(teamId);
      return {
        id: teamId,
        projectId: String(row.project_id),
        name: String(row.name),
        instructions: String(row.instructions),
        revision: Number(row.revision),
        archivedAt: row.archived_at != null ? Number(row.archived_at) : undefined,
        memberAgentIds: memberRows.map((m) => String(m.agent_id)),
        updatedAt: Number(row.updated_at),
      };
    });
  }

  saveTeam(
    actorAccountId: ID,
    projectId: ID,
    input: SaveTeamRequest & { teamId?: ID }
  ): Team {
    const now = this.now();
    const name = (input.name ?? '').trim();
    if (!name) {
      throw new ServiceError(400, 'invalid_team_name', 'Team name is required');
    }

    return this.runTx((pending) => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'team_write_forbidden',
          'Observers cannot modify teams'
        );
      }

      const uniqueAgents = [...new Set(input.memberAgentIds ?? [])];
      if (uniqueAgents.length > MAX_AGENTS_PER_MESSAGE) {
        throw new ServiceError(
          400,
          'too_many_team_members',
          `A team may contain at most ${MAX_AGENTS_PER_MESSAGE} agents`
        );
      }
      for (const agentId of uniqueAgents) {
        const exists = this.db
          .prepare('SELECT 1 FROM agents WHERE id = ? AND project_id = ?')
          .get(agentId, projectId);
        if (!exists) {
          throw new ServiceError(
            404,
            'agent_not_found',
            `Agent ${agentId} not found in project`
          );
        }
      }

      let teamId = input.teamId;
      if (teamId) {
        const current = this.loadTeam(teamId);
        if (!current || current.projectId !== projectId || current.archivedAt != null) {
          throw new ServiceError(404, 'team_not_found', 'Team not found');
        }
        if (
          input.expectedRevision !== undefined &&
          current.revision !== input.expectedRevision
        ) {
          throw new ServiceError(
            409,
            'team_revision_conflict',
            'Team revision has changed; refresh before saving',
            { currentTeam: current }
          );
        }

        const nextRev = current.revision + 1;
        this.db
          .prepare(
            `UPDATE teams
             SET name = ?, instructions = ?, revision = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(name, input.instructions ?? '', nextRev, now, teamId);

        this.db.prepare('DELETE FROM team_members WHERE team_id = ?').run(teamId);
        for (const agentId of uniqueAgents) {
          this.db
            .prepare('INSERT INTO team_members (team_id, agent_id) VALUES (?, ?)')
            .run(teamId, agentId);
        }
      } else {
        teamId = makeId('tm');
        this.db
          .prepare(
            `INSERT INTO teams (id, project_id, name, instructions, revision, updated_at)
             VALUES (?, ?, ?, ?, 1, ?)`
          )
          .run(teamId, projectId, name, input.instructions ?? '', now);

        for (const agentId of uniqueAgents) {
          this.db
            .prepare('INSERT INTO team_members (team_id, agent_id) VALUES (?, ?)')
            .run(teamId, agentId);
        }
      }

      const saved = this.loadTeam(teamId)!;
      this.emitProjectRoomsEventInTx(
        pending,
        projectId,
        'team.updated',
        { team: saved },
        now
      );
      return saved;
    });
  }

  updateTeamById(
    actorAccountId: ID,
    teamId: ID,
    input: SaveTeamRequest
  ): Team {
    const existing = this.loadTeam(teamId);
    if (!existing || existing.archivedAt != null) {
      throw new ServiceError(404, 'team_not_found', 'Team not found');
    }
    return this.saveTeam(actorAccountId, existing.projectId, {
      ...input,
      teamId,
    });
  }

  deleteTeam(actorAccountId: ID, teamId: ID): { ok: true } {
    const now = this.now();
    return this.runTx((pending) => {
      const existing = this.loadTeam(teamId);
      if (!existing || existing.archivedAt != null) {
        throw new ServiceError(404, 'team_not_found', 'Team not found');
      }
      const pm = this.requireProjectMember(existing.projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'team_write_forbidden', 'Forbidden');
      }
      this.db
        .prepare(
          `UPDATE teams SET archived_at = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, now, teamId);
      const archived = this.loadTeam(teamId)!;
      this.emitProjectRoomsEventInTx(
        pending,
        existing.projectId,
        'team.updated',
        { team: archived, deleted: true, deletedTeamId: archived.id },
        now
      );
      return { ok: true };
    });
  }

  listAgents(projectId: ID, actorAccountId?: ID): AgentConfig[] {
    if (actorAccountId) {
      this.requireProjectMember(projectId, actorAccountId);
    }
    return this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId)
      .map(mapAgent);
  }

  saveAgent(
    actorAccountId: ID,
    projectId: ID,
    input: SaveAgentRequest & { agentId?: ID }
  ): AgentConfig {
    const now = this.now();
    const name = (input.name ?? '').trim();
    const handle = (input.handle ?? '').trim();
    if (!name) {
      throw new ServiceError(400, 'invalid_agent_name', 'Agent name is required');
    }
    if (!handle) {
      throw new ServiceError(400, 'invalid_agent_handle', 'Agent handle is required');
    }
    if (typeof input.provider !== 'string' || !VALID_PROVIDERS.has(input.provider)) {
      throw new ServiceError(
        400,
        'invalid_provider',
        `Unsupported provider: ${String(input.provider ?? '')}`
      );
    }
    if (input.effort !== undefined) {
      if (typeof input.effort !== 'string' || !VALID_EFFORTS.has(input.effort)) {
        throw new ServiceError(
          400,
          'invalid_effort',
          `Invalid effort level: ${String(input.effort)}`
        );
      }
    }
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (isCliProvider(input.provider) && model.length > 0 && !isSafeCliOptionValue(model)) {
      throw new ServiceError(
        400,
        'invalid_cli_model',
        'Invalid CLI model: must not start with "-", exceed 256 characters, or contain whitespace or control characters'
      );
    }

    return this.runTx((pending) => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'agent_write_forbidden',
          'Observers cannot modify agents'
        );
      }

      const defaultCaps: AgentCapabilities = {
        read: true,
        proposeEdit: true,
        runCommand: false,
        askQuestion: true,
      };
      const caps: AgentCapabilities = {
        ...defaultCaps,
        ...(input.capabilities ?? {}),
      };
      const effort: EffortLevel = input.effort ?? 'high';
      const active = input.active !== undefined ? (input.active ? 1 : 0) : 1;

      let agentId = input.agentId;
      if (agentId) {
        const existing = this.db
          .prepare('SELECT * FROM agents WHERE id = ? AND project_id = ?')
          .get(agentId, projectId);
        if (!existing) {
          throw new ServiceError(404, 'agent_not_found', 'Agent not found');
        }
        this.db
          .prepare(
            `UPDATE agents
             SET name = ?, handle = ?, description = ?, instructions = ?,
                 provider = ?, model = ?, base_url = ?, effort = ?,
                 capabilities_json = ?, active = ?, version = version + 1, updated_at = ?
             WHERE id = ?`
          )
          .run(
            name,
            handle,
            input.description ?? String(existing.description),
            input.instructions ?? '',
            input.provider,
            model,
            input.baseUrl ?? null,
            effort,
            JSON.stringify(caps),
            active,
            now,
            agentId
          );

        this.db
          .prepare(
            `UPDATE room_members
             SET display_name = ?, handle = ?
             WHERE participant_id = ? AND participant_kind = 'agent'`
          )
          .run(name, handle, agentId);
      } else {
        agentId = makeId('ag');
        this.db
          .prepare(
            `INSERT INTO agents (
               id, project_id, name, handle, description, instructions,
               provider, model, base_url, effort, capabilities_json,
               active, version, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
          .run(
            agentId,
            projectId,
            name,
            handle,
            input.description ?? '',
            input.instructions ?? '',
            input.provider,
            model,
            input.baseUrl ?? null,
            effort,
            JSON.stringify(caps),
            active,
            now,
            now
          );
      }

      const row = this.db
        .prepare('SELECT * FROM agents WHERE id = ?')
        .get(agentId);
      const agent = mapAgent(row!);
      this.emitProjectRoomsEventInTx(
        pending,
        projectId,
        'agent.updated',
        { agent },
        now
      );
      return agent;
    });
  }

  updateAgentById(
    actorAccountId: ID,
    agentId: ID,
    input: SaveAgentRequest
  ): AgentConfig {
    const row = this.db
      .prepare('SELECT project_id FROM agents WHERE id = ?')
      .get(agentId);
    if (!row) {
      throw new ServiceError(404, 'agent_not_found', 'Agent not found');
    }
    return this.saveAgent(actorAccountId, String(row.project_id), {
      ...input,
      agentId,
    });
  }

  deleteAgent(actorAccountId: ID, agentId: ID): { ok: true } {
    const now = this.now();
    return this.runTx((pending) => {
      const row = this.db
        .prepare('SELECT * FROM agents WHERE id = ?')
        .get(agentId);
      if (!row) {
        throw new ServiceError(404, 'agent_not_found', 'Agent not found');
      }
      const projectId = String(row.project_id);
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'agent_write_forbidden', 'Forbidden');
      }

      this.db
        .prepare(
          `DELETE FROM room_members WHERE participant_id = ? AND participant_kind = 'agent'`
        )
        .run(agentId);
      this.db.prepare('DELETE FROM agents WHERE id = ?').run(agentId);

      this.emitProjectRoomsEventInTx(
        pending,
        projectId,
        'agent.updated',
        { agentId, deleted: true, deletedAgentId: agentId },
        now
      );
      return { ok: true };
    });
  }

  // ============================================================================
  // Messages, Agent Final Messages, and Questions
  // ============================================================================

  sendMessage(
    actorAccountId: ID,
    input: SendMessageInput
  ): SendMessageResult {
    const now = this.now();
    return this.runTx((pending) =>
      this.sendMessageInTx(pending, actorAccountId, input, now)
    );
  }

  private sendMessageInTx(
    pending: PendingCommitNotifications,
    actorAccountId: ID,
    input: SendMessageInput,
    now: number
  ): SendMessageResult {
    if (!input.clientMessageId || !input.clientMessageId.trim()) {
      throw new ServiceError(
        400,
        'invalid_client_message_id',
        'clientMessageId is required'
      );
    }

    // 1. Check actor account + room membership BEFORE receipt lookup (revocation precedes receipt lookup — A17/B04/proof #8!)
    const accountRow = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(actorAccountId);
    if (!accountRow || accountRow.status !== 'active') {
      throw new ServiceError(403, 'account_suspended', 'Account is not active');
    }

    const roomRow = this.db
      .prepare('SELECT * FROM rooms WHERE id = ?')
      .get(input.roomId);
    if (!roomRow) {
      throw new ServiceError(404, 'room_not_found', 'Room not found');
    }

    const actorMemberRow = this.db
      .prepare(
        'SELECT * FROM room_members WHERE room_id = ? AND participant_id = ?'
      )
      .get(input.roomId, actorAccountId);
    if (!actorMemberRow) {
      throw new ServiceError(
        403,
        'no_room_access',
        'Actor does not have access to this room'
      );
    }
    if (Number(actorMemberRow.can_write) !== 1) {
      throw new ServiceError(
        403,
        'read_only_member',
        'Observers cannot send messages in this room'
      );
    }
    if (Number(roomRow.archived) === 1) {
      throw new ServiceError(
        409,
        'room_archived',
        'Cannot send messages to an archived room'
      );
    }

    const purpose: MessagePurpose = input.purpose ?? 'request';
    const teamSelections = (input.teamSelections ?? []).map((sel) => ({
      teamId: sel.teamId,
      revision: sel.revision,
    }));
    const individualAgentIds = [...new Set(input.individualAgentIds ?? [])];

    // 2. Compute canonical intentDigest
    const intentDigest = computeIntentDigest({
      text: input.text,
      purpose,
      parentMessageId: input.parentMessageId ?? null,
      teamSelections,
      individualAgentIds,
    });

    // 3. Receipt lookup by (room_id, actor_id, client_message_id) — BEFORE checking current team revision (B01/B03/proof #7!)
    const existingMsgRow = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE room_id = ? AND actor_id = ? AND client_message_id = ?`
      )
      .get(input.roomId, actorAccountId, input.clientMessageId);

    if (existingMsgRow) {
      if (String(existingMsgRow.intent_digest) !== intentDigest) {
        throw new ServiceError(
          409,
          'intent_changed',
          'Client message ID was already committed with different intent'
        );
      }
      const existingAssignments = this.db
        .prepare(
          'SELECT * FROM assignments WHERE message_id = ? ORDER BY agent_id ASC'
        )
        .all(String(existingMsgRow.id))
        .map(mapAssignment);
      return {
        message: mapMessage(existingMsgRow),
        assignments: existingAssignments,
        deduplicated: true,
        membershipVersion: Number(roomRow.membership_version),
      };
    }

    const projectId = String(roomRow.project_id);
    const roomKind = String(roomRow.kind) as RoomKind;
    let membershipVersion = Number(roomRow.membership_version);
    const baseSequence = Number(roomRow.last_sequence);

    // 4. Validate every teamSelections revision matches current team revision (B02/proof #6!)
    // Align with shared/mentions.ts: suppress mention expansion for 'final' / 'system' messages,
    // and reject empty teams ('team_empty').
    const suppressMentions = purpose === 'final' || purpose === 'system';
    const resolvedAgentSet = new Set<ID>();
    if (!suppressMentions) {
      for (const sel of teamSelections) {
        const team = this.loadTeam(sel.teamId);
        if (!team || team.projectId !== projectId || team.archivedAt != null) {
          throw new ServiceError(
            404,
            'team_not_found',
            `Team ${sel.teamId} not found in project`
          );
        }
        if (team.revision !== sel.revision) {
          throw new ServiceError(
            409,
            'team_revision_conflict',
            `Team "${team.name}" changed from revision ${sel.revision} to ${team.revision}`,
            {
              teamId: team.id,
              expectedRevision: sel.revision,
              currentRevision: team.revision,
              currentTeam: team,
            }
          );
        }
        if (team.memberAgentIds.length === 0) {
          throw new ServiceError(
            400,
            'team_empty',
            `Team "${team.name}" has no member agents`
          );
        }
        for (const agentId of team.memberAgentIds) {
          resolvedAgentSet.add(agentId);
        }
      }

      // 5. Deduplicated union of teams + individualAgentIds; enforce max 32 agents & membership rules
      for (const agentId of individualAgentIds) {
        resolvedAgentSet.add(agentId);
      }
    }

    const resolvedAgentIds = [...resolvedAgentSet].sort();
    if (resolvedAgentIds.length > MAX_AGENTS_PER_MESSAGE) {
      throw new ServiceError(
        400,
        'too_many_recipients',
        `Cannot address more than ${MAX_AGENTS_PER_MESSAGE} agents in one message`
      );
    }

    const resolvedAgentRows = new Map<ID, Row>();
    let invitedAgentsInline = false;
    for (const agentId of resolvedAgentIds) {
      const agentRow = this.db
        .prepare('SELECT * FROM agents WHERE id = ? AND project_id = ?')
        .get(agentId, projectId);
      if (!agentRow) {
        throw new ServiceError(
          403,
          'recipient_outside_room',
          `Recipient ${agentId} is not an eligible agent in this room`,
          { agentId }
        );
      }
      if (Number(agentRow.active) !== 1) {
        throw new ServiceError(
          409,
          'agent_unavailable',
          `Agent "${String(agentRow.name)}" is currently inactive`,
          { agentId }
        );
      }

      const isAgentMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(input.roomId, agentId);

      if (!isAgentMember) {
        if (roomKind === 'dm') {
          // B14: fixed DM strictly rejects non-members!
          throw new ServiceError(
            403,
            'dm_outsider_rejected',
            'Cannot address an agent outside a fixed direct message; start a new conversation instead',
            { agentId }
          );
        }

        const actorCanInvite =
          String(actorMemberRow.role) === 'owner' ||
          Number(actorMemberRow.can_invite) === 1;
        if (input.allowInviteAgents && actorCanInvite) {
          // B13: newly admitted agent gets access from current sequence onward (no earlier restricted messages!)
          this.db
            .prepare(
              `INSERT INTO room_members (
                 room_id, participant_id, participant_kind, display_name, handle,
                 role, can_write, can_invite, can_approve,
                 joined_at, access_since, access_since_sequence, access_revision
               ) VALUES (?, ?, 'agent', ?, ?, 'agent', 1, 0, 0, ?, ?, ?, 1)`
            )
            .run(
              input.roomId,
              agentId,
              String(agentRow.name),
              String(agentRow.handle),
              now,
              now,
              baseSequence
            );
          membershipVersion += 1;
          invitedAgentsInline = true;
          this.db
            .prepare(
              'UPDATE rooms SET membership_version = ?, updated_at = ? WHERE id = ?'
            )
            .run(membershipVersion, now, input.roomId);
        } else {
          throw new ServiceError(
            403,
            'recipient_outside_room',
            `Agent "${String(agentRow.name)}" is not a member of this room`,
            { agentId }
          );
        }
      }

      resolvedAgentRows.set(agentId, agentRow);
    }

    let currentSequence = baseSequence;
    if (invitedAgentsInline) {
      const members = this.listRoomMembers(input.roomId);
      const memberEvt = this.appendRoomEventInTx(
        pending,
        input.roomId,
        'member.changed',
        { members, membershipVersion },
        now
      );
      currentSequence = memberEvt.sequence;
    }

    // 6. Atomic multi-table insert: sequence, message, assignments, inbox entries, event, outbox
    const nextSequence = currentSequence + 1;
    this.db
      .prepare('UPDATE rooms SET last_sequence = ?, updated_at = ? WHERE id = ?')
      .run(nextSequence, now, input.roomId);

    const messageId = makeId('msg');
    const attachments = input.attachments ?? [];

    this.db
      .prepare(
        `INSERT INTO messages (
           id, room_id, sequence, actor_id, author_kind, author_name,
           client_message_id, intent_digest, parent_message_id, resolves_request_id,
           purpose, text, recipients_json, team_selections_json, attachments_json, created_at
         ) VALUES (?, ?, ?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        messageId,
        input.roomId,
        nextSequence,
        actorAccountId,
        String(accountRow.display_name),
        input.clientMessageId,
        intentDigest,
        input.parentMessageId ?? null,
        input.resolvesRequestId ?? null,
        purpose,
        input.text,
        JSON.stringify(resolvedAgentIds),
        JSON.stringify(teamSelections),
        JSON.stringify(attachments),
        now
      );

    const leaseRow = this.db
      .prepare('SELECT generation FROM host_leases WHERE room_id = ?')
      .get(input.roomId);
    const currentLeaseGen = leaseRow ? Number(leaseRow.generation) : 0;

    const createdAssignments: Assignment[] = [];
    for (const agentId of resolvedAgentIds) {
      const agentRow = resolvedAgentRows.get(agentId)!;
      const assignmentId = makeId('asg');
      const attemptId = makeId('att');

      this.db
        .prepare(
          `INSERT INTO assignments (
             id, message_id, room_id, agent_id, agent_name,
             attempt_id, attempt_number, status, host_generation,
             stream_text, activities_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?, '', '[]', ?, ?)`
        )
        .run(
          assignmentId,
          messageId,
          input.roomId,
          agentId,
          String(agentRow.name),
          attemptId,
          currentLeaseGen,
          now,
          now
        );

      this.inbox.enqueueTrigger({
        inboxOwnerId: agentId,
        roomId: input.roomId,
        messageId,
        assignmentId,
        messageCreatedAt: now,
        now,
      });

      const asgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(assignmentId);
      createdAssignments.push(mapAssignment(asgRow!));
    }

    // Unaddressed room agent observers get silent context ONLY (zero assignments!)
    const allRoomAgents = this.db
      .prepare(
        `SELECT participant_id FROM room_members
         WHERE room_id = ? AND participant_kind = 'agent'`
      )
      .all(input.roomId);
    for (const row of allRoomAgents) {
      const agentId = String(row.participant_id);
      if (!resolvedAgentSet.has(agentId)) {
        this.inbox.enqueueSilent({
          inboxOwnerId: agentId,
          roomId: input.roomId,
          messageId,
          messageCreatedAt: now,
          now,
        });
      }
    }

    // Optional test fault hook before durable event/outbox publication (proof #1)
    if (this.beforePublishHook) {
      this.beforePublishHook({ roomId: input.roomId, messageId });
    }

    const msgRow = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId);
    const message = mapMessage(msgRow!);

    this.appendRoomEventInTx(
      pending,
      input.roomId,
      'message.accepted',
      {
        message,
        assignments: createdAssignments,
        membershipVersion,
      },
      now,
      nextSequence
    );

    return {
      message,
      assignments: createdAssignments,
      deduplicated: false,
      membershipVersion,
    };
  }

  postAgentMessage(
    roomId: ID,
    input: AgentMessageRequest,
    actorAccountId?: ID
  ): RoomMessage {
    const now = this.now();
    return this.runTx((pending) => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const asgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(input.assignmentId);
      if (!asgRow || String(asgRow.room_id) !== roomId) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }
      if (String(asgRow.agent_id) !== input.agentId) {
        throw new ServiceError(
          403,
          'agent_mismatch',
          'Assignment does not belong to this agent'
        );
      }

      const currentStatus = String(asgRow.status) as AssignmentStatus;
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(currentStatus) ||
        String(asgRow.attempt_id) !== input.attemptId
      ) {
        throw new ServiceError(
          409,
          'stale_attempt_or_terminal',
          'Cannot post message for a stale attempt or terminal assignment'
        );
      }

      // B04: verify agent is still a room member
      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, input.agentId);
      if (!agentStillMember) {
        throw new ServiceError(
          403,
          'agent_revoked',
          'Agent no longer has access to this room'
        );
      }

      const roomRow = this.db
        .prepare('SELECT last_sequence, membership_version FROM rooms WHERE id = ?')
        .get(roomId);
      const nextSequence = Number(roomRow!.last_sequence) + 1;
      this.db
        .prepare('UPDATE rooms SET last_sequence = ?, updated_at = ? WHERE id = ?')
        .run(nextSequence, now, roomId);

      const messageId = makeId('msg');
      const clientMessageId = `agent:${input.assignmentId}:${input.attemptId}:${input.purpose}:${nextSequence}`;
      const purpose: MessagePurpose = input.purpose === 'discussion' ? 'discussion' : 'final';
      const intentDigest = computeIntentDigest({
        text: input.text,
        purpose,
        parentMessageId: input.parentMessageId ?? null,
        teamSelections: [],
        individualAgentIds: [],
      });

      // B11: ZERO agent assignments created — prevents recursive agent loops even if text mentions @Agent!
      this.db
        .prepare(
          `INSERT INTO messages (
             id, room_id, sequence, actor_id, author_kind, author_name,
             client_message_id, intent_digest, parent_message_id, resolves_request_id,
             purpose, text, recipients_json, team_selections_json, attachments_json, created_at
           ) VALUES (?, ?, ?, ?, 'agent', ?, ?, ?, ?, NULL, ?, ?, '[]', '[]', '[]', ?)`
        )
        .run(
          messageId,
          roomId,
          nextSequence,
          input.agentId,
          input.agentName,
          clientMessageId,
          intentDigest,
          input.parentMessageId ?? null,
          purpose,
          input.text,
          now
        );

      // Enqueue silent context ONLY for other room agents (never triggers!)
      const otherAgents = this.db
        .prepare(
          `SELECT participant_id FROM room_members
           WHERE room_id = ? AND participant_kind = 'agent' AND participant_id != ?`
        )
        .all(roomId, input.agentId);
      for (const row of otherAgents) {
        this.inbox.enqueueSilent({
          inboxOwnerId: String(row.participant_id),
          roomId,
          messageId,
          messageCreatedAt: now,
          now,
        });
      }

      const msgRow = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(messageId);
      const message = mapMessage(msgRow!);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'message.accepted',
        {
          message,
          assignments: [],
          membershipVersion: Number(roomRow!.membership_version),
        },
        now,
        nextSequence
      );

      return message;
    });
  }

  openQuestion(
    roomId: ID,
    input: OpenQuestionRequest,
    actorAccountId?: ID
  ): OpenRequest {
    const now = this.now();
    return this.runTx((pending) => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const roomRow = this.db
        .prepare('SELECT id FROM rooms WHERE id = ?')
        .get(roomId);
      if (!roomRow) {
        throw new ServiceError(404, 'room_not_found', 'Room not found');
      }

      const asgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(input.assignmentId);
      if (!asgRow || String(asgRow.room_id) !== roomId) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }
      const status = String(asgRow.status) as AssignmentStatus;
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(status) ||
        String(asgRow.attempt_id) !== input.attemptId
      ) {
        throw new ServiceError(
          409,
          'stale_attempt_or_terminal',
          'Cannot open question for stale attempt or terminal assignment'
        );
      }

      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, String(asgRow.agent_id));
      if (!agentStillMember) {
        throw new ServiceError(
          403,
          'agent_revoked',
          'Agent no longer has access to this room'
        );
      }

      const msgExists = this.db
        .prepare('SELECT id FROM messages WHERE id = ? AND room_id = ?')
        .get(input.messageId, roomId);
      if (!msgExists) {
        throw new ServiceError(404, 'message_not_found', 'Referenced message not found');
      }

      const requestId = makeId('req');
      this.db
        .prepare(
          `INSERT INTO open_requests (
             id, room_id, message_id, assignment_id,
             requester_agent_id, requester_name, question, options_json,
             state, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
        )
        .run(
          requestId,
          roomId,
          input.messageId,
          input.assignmentId,
          input.requesterAgentId,
          input.requesterName,
          input.question,
          input.options ? JSON.stringify(input.options) : null,
          now
        );

      this.db
        .prepare(
          `UPDATE assignments
           SET status = 'waiting', last_step = 'Waiting for your answer', updated_at = ?
           WHERE id = ?`
        )
        .run(now, input.assignmentId);

      const reqRow = this.db
        .prepare('SELECT * FROM open_requests WHERE id = ?')
        .get(requestId);
      const updatedAsgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(input.assignmentId);

      const request = mapOpenRequest(reqRow!);
      this.appendRoomEventInTx(
        pending,
        roomId,
        'request.opened',
        { request, assignment: mapAssignment(updatedAsgRow!) },
        now
      );

      return request;
    });
  }

  answerQuestion(
    actorAccountId: ID,
    requestId: ID,
    input: { clientMessageId: ID; answerText: string }
  ): { request: OpenRequest; message: RoomMessage; alreadyResolved: boolean } {
    const now = this.now();
    const answerText = (input.answerText ?? '').trim();
    if (!answerText) {
      throw new ServiceError(400, 'invalid_answer', 'Answer text is required');
    }
    if (!input.clientMessageId || !input.clientMessageId.trim()) {
      throw new ServiceError(
        400,
        'invalid_client_message_id',
        'clientMessageId is required'
      );
    }

    return this.runTx((pending) => {
      const reqRow = this.db
        .prepare('SELECT * FROM open_requests WHERE id = ?')
        .get(requestId);
      if (!reqRow) {
        throw new ServiceError(404, 'request_not_found', 'Question request not found');
      }

      const roomId = String(reqRow.room_id);
      const actorMember = this.requireRoomMember(roomId, actorAccountId);
      if (!actorMember.canWrite) {
        throw new ServiceError(
          403,
          'read_only_member',
          'Observers cannot answer questions'
        );
      }

      // B10 / proof #9: First valid answer wins; second answer never overwrites or double-decrements
      if (String(reqRow.state) === 'resolved') {
        const winningMsgId =
          reqRow.resolution_message_id != null
            ? String(reqRow.resolution_message_id)
            : String(reqRow.message_id);
        const winningMsgRow = this.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(winningMsgId);
        return {
          request: mapOpenRequest(reqRow),
          message: mapMessage(winningMsgRow!),
          alreadyResolved: true,
        };
      }

      const accountRow = this.db
        .prepare('SELECT display_name FROM accounts WHERE id = ?')
        .get(actorAccountId);
      const roomRow = this.db
        .prepare('SELECT last_sequence FROM rooms WHERE id = ?')
        .get(roomId);
      const nextSequence = Number(roomRow!.last_sequence) + 1;
      this.db
        .prepare('UPDATE rooms SET last_sequence = ?, updated_at = ? WHERE id = ?')
        .run(nextSequence, now, roomId);

      const messageId = makeId('msg');
      const requesterAgentId = String(reqRow.requester_agent_id);
      const intentDigest = computeIntentDigest({
        text: answerText,
        purpose: 'answer',
        parentMessageId: String(reqRow.message_id),
        teamSelections: [],
        individualAgentIds: [requesterAgentId],
      });

      this.db
        .prepare(
          `INSERT INTO messages (
             id, room_id, sequence, actor_id, author_kind, author_name,
             client_message_id, intent_digest, parent_message_id, resolves_request_id,
             purpose, text, recipients_json, team_selections_json, attachments_json, created_at
           ) VALUES (?, ?, ?, ?, 'human', ?, ?, ?, ?, ?, 'answer', ?, ?, '[]', '[]', ?)`
        )
        .run(
          messageId,
          roomId,
          nextSequence,
          actorAccountId,
          String(accountRow!.display_name),
          input.clientMessageId,
          intentDigest,
          String(reqRow.message_id),
          requestId,
          answerText,
          JSON.stringify([requesterAgentId]),
          now
        );

      const res = this.db
        .prepare(
          `UPDATE open_requests
           SET state = 'resolved',
               resolution_message_id = ?,
               answer_text = ?,
               resolved_by_account_id = ?,
               resolved_at = ?
           WHERE id = ? AND state = 'open'`
        )
        .run(messageId, answerText, actorAccountId, now, requestId);

      if (Number(res.changes) !== 1) {
        // Safety net if concurrent update won
        const winningReq = this.db
          .prepare('SELECT * FROM open_requests WHERE id = ?')
          .get(requestId);
        const winningMsg = this.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(String(winningReq!.resolution_message_id));
        return {
          request: mapOpenRequest(winningReq!),
          message: mapMessage(winningMsg!),
          alreadyResolved: true,
        };
      }

      // Resume waiting assignment once if agent is still a room member
      const asgId = String(reqRow.assignment_id);
      const asgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(asgId);
      let updatedAssignment: Assignment | undefined;
      if (asgRow && String(asgRow.status) === 'waiting') {
        const agentStillInRoom = this.isRoomMember(roomId, requesterAgentId);
        if (agentStillInRoom) {
          this.db
            .prepare(
              `UPDATE assignments
               SET status = 'running', last_step = 'Resumed with answer', updated_at = ?
               WHERE id = ? AND status = 'waiting'`
            )
            .run(now, asgId);
          const refreshed = this.db
            .prepare('SELECT * FROM assignments WHERE id = ?')
            .get(asgId);
          if (refreshed) {
            updatedAssignment = mapAssignment(refreshed);
          }
        }
      }

      const updatedReqRow = this.db
        .prepare('SELECT * FROM open_requests WHERE id = ?')
        .get(requestId);
      const msgRow = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(messageId);

      const request = mapOpenRequest(updatedReqRow!);
      const message = mapMessage(msgRow!);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'request.resolved',
        { request, message, assignment: updatedAssignment },
        now,
        nextSequence
      );

      return {
        request,
        message,
        alreadyResolved: false,
      };
    });
  }

  // ============================================================================
  // Host Leases
  // ============================================================================

  getHostLease(roomId: ID): HostLease | null {
    const row = this.db
      .prepare('SELECT * FROM host_leases WHERE room_id = ?')
      .get(roomId);
    return row ? mapHostLease(row) : null;
  }

  acquireHostLease(
    roomId: ID,
    hostId: ID,
    ttlMs?: number,
    actorAccountId?: ID
  ): HostLease {
    const now = this.now();
    const ttl = ttlMs ?? this.defaultLeaseTtlMs;
    return this.runTx((pending) => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      } else {
        const exists = this.db
          .prepare('SELECT id FROM rooms WHERE id = ?')
          .get(roomId);
        if (!exists) {
          throw new ServiceError(404, 'room_not_found', 'Room not found');
        }
      }

      const existing = this.db
        .prepare('SELECT generation FROM host_leases WHERE room_id = ?')
        .get(roomId);
      const nextGeneration = existing ? Number(existing.generation) + 1 : 1;
      const expiresAt = now + ttl;

      this.db
        .prepare(
          `INSERT INTO host_leases (room_id, host_id, generation, status, acquired_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?)
           ON CONFLICT(room_id) DO UPDATE SET
             host_id = excluded.host_id,
             generation = excluded.generation,
             status = 'active',
             acquired_at = excluded.acquired_at,
             expires_at = excluded.expires_at`
        )
        .run(roomId, hostId, nextGeneration, now, expiresAt);

      const leaseRow = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      const lease = mapHostLease(leaseRow!);

      this.appendRoomEventInTx(pending, roomId, 'lease.updated', { lease }, now);
      return lease;
    });
  }

  renewHostLease(
    roomId: ID,
    hostId: ID,
    generation: number,
    ttlMs?: number,
    actorAccountId?: ID
  ): HostLease {
    const now = this.now();
    const ttl = ttlMs ?? this.defaultLeaseTtlMs;
    return this.runTx(() => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }
      const existing = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      if (
        !existing ||
        String(existing.host_id) !== hostId ||
        Number(existing.generation) !== generation ||
        String(existing.status) !== 'active'
      ) {
        throw new ServiceError(
          409,
          'lease_lost',
          'Host lease is no longer active for this host generation'
        );
      }

      const expiresAt = now + ttl;
      this.db
        .prepare(
          `UPDATE host_leases SET expires_at = ?
           WHERE room_id = ? AND host_id = ? AND generation = ? AND status = 'active'`
        )
        .run(expiresAt, roomId, hostId, generation);

      const updated = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      return mapHostLease(updated!);
    });
  }

  releaseHostLease(
    roomId: ID,
    hostId: ID,
    generation: number,
    actorAccountId?: ID
  ): { ok: true } {
    const now = this.now();
    return this.runTx((pending) => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }
      const res = this.db
        .prepare(
          `UPDATE host_leases
           SET status = 'released', expires_at = ?
           WHERE room_id = ? AND host_id = ? AND generation = ? AND status = 'active'`
        )
        .run(now, roomId, hostId, generation);

      if (Number(res.changes) === 1) {
        const updated = this.db
          .prepare('SELECT * FROM host_leases WHERE room_id = ?')
          .get(roomId);
        if (updated) {
          this.appendRoomEventInTx(
            pending,
            roomId,
            'lease.updated',
            { lease: mapHostLease(updated) },
            now
          );
        }
      }
      return { ok: true };
    });
  }

  // ============================================================================
  // Proposals & Operation Journal Fencing
  // ============================================================================

  claimOperation(input: {
    operationId: ID;
    proposalId: ID;
    roomId: ID;
    hostGeneration: number;
    relativePath: string;
    baseHash: string;
    expectedResultHash: string;
  }): {
    claimed: boolean;
    reason?: 'already_claimed' | 'stale_host_generation';
    record?: OperationJournalRecord;
  } {
    const now = this.now();
    return this.runTx(() => {
      const res = this.db
        .prepare(
          `INSERT INTO operation_journal (
             operation_id, proposal_id, room_id, host_generation,
             relative_path, base_hash, expected_result_hash,
             status, created_at, updated_at
           )
           SELECT ?, ?, room_id, generation, ?, ?, ?, 'claimed', ?, ?
           FROM host_leases
           WHERE room_id = ? AND generation = ? AND status = 'active'
           ON CONFLICT(operation_id) DO NOTHING`
        )
        .run(
          input.operationId,
          input.proposalId,
          input.relativePath,
          input.baseHash,
          input.expectedResultHash,
          now,
          now,
          input.roomId,
          input.hostGeneration
        );

      if (Number(res.changes) === 1) {
        const row = this.db
          .prepare('SELECT * FROM operation_journal WHERE operation_id = ?')
          .get(input.operationId);
        return { claimed: true, record: mapOperationRecord(row!) };
      }

      const existing = this.db
        .prepare('SELECT * FROM operation_journal WHERE operation_id = ?')
        .get(input.operationId);
      if (existing) {
        return {
          claimed: false,
          reason: 'already_claimed',
          record: mapOperationRecord(existing),
        };
      }
      return { claimed: false, reason: 'stale_host_generation' };
    });
  }

  getOperationRecord(operationId: ID): OperationJournalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM operation_journal WHERE operation_id = ?')
      .get(operationId);
    return row ? mapOperationRecord(row) : null;
  }

  createProposal(
    roomId: ID,
    input: CreateProposalRequest,
    actorAccountId?: ID
  ): EditProposal {
    const now = this.now();
    return this.runTx((pending) => {
      if (actorAccountId) {
        const actorMember = this.requireRoomMember(roomId, actorAccountId);
        if (!actorMember.canWrite) {
          throw new ServiceError(
            403,
            'write_forbidden',
            'Read-only observers cannot create proposals'
          );
        }
      }

      const roomRow = this.db
        .prepare(
          `SELECT r.plan_only, r.worktree_path, p.root_path
           FROM rooms r
           JOIN projects p ON p.id = r.project_id
           WHERE r.id = ?`
        )
        .get(roomId);
      if (!roomRow) {
        throw new ServiceError(404, 'room_not_found', 'Room not found');
      }
      if (Number(roomRow.plan_only) === 1) {
        throw new ServiceError(
          403,
          'room_plan_only',
          'Edit and command proposals are disabled while Plan Mode is active in this room'
        );
      }

      const roomCheckoutPath =
        roomRow.worktree_path != null && String(roomRow.worktree_path).trim().length > 0
          ? String(roomRow.worktree_path).trim()
          : roomRow.root_path != null && String(roomRow.root_path).trim().length > 0
            ? String(roomRow.root_path).trim()
            : null;
      const authoritativeCheckoutPath =
        roomCheckoutPath ??
        (input.checkoutPath && input.checkoutPath.trim() ? input.checkoutPath.trim() : null);

      const asgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(input.assignmentId);
      if (!asgRow || String(asgRow.room_id) !== roomId) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }
      const authoritativeAgentId = String(asgRow.agent_id);
      if (authoritativeAgentId !== input.agentId) {
        throw new ServiceError(
          403,
          'agent_mismatch',
          'Proposal agentId does not match the assignment agent'
        );
      }
      const asgStatus = String(asgRow.status) as AssignmentStatus;
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(asgStatus) ||
        String(asgRow.attempt_id) !== input.attemptId
      ) {
        throw new ServiceError(
          409,
          'stale_attempt_or_terminal',
          'Cannot create proposal for stale attempt or terminal assignment'
        );
      }

      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, authoritativeAgentId);
      if (!agentStillMember) {
        throw new ServiceError(
          403,
          'agent_revoked',
          'Agent no longer has access to this room'
        );
      }

      if (isCliManagedProposal({ turnId: input.turnId })) {
        const agentRow = this.db
          .prepare('SELECT provider FROM agents WHERE id = ?')
          .get(authoritativeAgentId);
        if (!agentRow || !isCliProvider(String(agentRow.provider) as ProviderKind)) {
          throw new ServiceError(
            400,
            'invalid_proposal_turn_id',
            'CLI-managed approval proposals may only be created by CLI-backed agents'
          );
        }
      }

      const leaseRow = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      if (
        leaseRow &&
        String(leaseRow.status) === 'active' &&
        input.hostGeneration < Number(leaseRow.generation)
      ) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          'Cannot create proposal from a stale host generation'
        );
      }

      const proposalId = makeId('prp');
      this.db
        .prepare(
          `INSERT INTO proposals (
             id, room_id, assignment_id, agent_id, agent_name, turn_id,
             kind, relative_path, branch, checkout_path, base_hash,
             old_content, new_content, diff, command, cwd,
             reason, status, host_generation, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`
        )
        .run(
          proposalId,
          roomId,
          input.assignmentId,
          authoritativeAgentId,
          input.agentName,
          input.turnId,
          input.kind,
          input.relativePath ?? null,
          input.branch ?? null,
          authoritativeCheckoutPath,
          input.baseHash ?? null,
          input.oldContent ?? null,
          input.newContent ?? null,
          input.diff ?? null,
          input.command ?? null,
          input.cwd ?? null,
          input.reason,
          input.hostGeneration,
          now,
          now
        );

      this.db
        .prepare(
          `UPDATE assignments
           SET status = 'waiting', last_step = 'Waiting for approval', updated_at = ?
           WHERE id = ?`
        )
        .run(now, input.assignmentId);

      const propRow = this.db
        .prepare('SELECT * FROM proposals WHERE id = ?')
        .get(proposalId);
      const updatedAsgRow = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(input.assignmentId);
      const proposal = mapProposal(propRow!);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'proposal.created',
        { proposal, assignment: mapAssignment(updatedAsgRow!) },
        now
      );

      return proposal;
    });
  }

  decideProposal(
    actorAccountId: ID,
    proposalId: ID,
    input: { decision: 'approve' | 'reject'; rejectionReason?: string }
  ): { proposal: EditProposal; operationId?: ID } {
    const now = this.now();
    return this.runTx((pending) => {
      const propRow = this.db
        .prepare('SELECT * FROM proposals WHERE id = ?')
        .get(proposalId);
      if (!propRow) {
        throw new ServiceError(404, 'proposal_not_found', 'Proposal not found');
      }

      const roomId = String(propRow.room_id);
      const actorMember = this.requireRoomMember(roomId, actorAccountId);
      const roomRow = this.db
        .prepare('SELECT approval_policy, plan_only FROM rooms WHERE id = ?')
        .get(roomId);
      const policy = String(roomRow!.approval_policy) as ApprovalPolicy;

      const eligibleApprover =
        policy === 'auto'
          ? actorMember.canWrite
          : actorMember.role === 'owner' || actorMember.canApprove;

      if (!eligibleApprover) {
        throw new ServiceError(
          403,
          'approval_forbidden',
          'You do not have permission to approve or reject proposals in this room'
        );
      }

      if (input.decision !== 'approve' && input.decision !== 'reject') {
        throw new ServiceError(
          400,
          'invalid_decision',
          'Decision must be "approve" or "reject"'
        );
      }

      if (input.decision === 'approve' && Number(roomRow!.plan_only) === 1) {
        throw new ServiceError(
          403,
          'room_plan_only',
          'Cannot approve edit or command proposals while Plan Mode is active in this room'
        );
      }

      const currentStatus = String(propRow.status) as ProposalStatus;
      if (currentStatus === 'approved' && input.decision === 'approve') {
        return {
          proposal: mapProposal(propRow),
          operationId:
            propRow.operation_id != null ? String(propRow.operation_id) : undefined,
        };
      }
      if (currentStatus !== 'proposed') {
        throw new ServiceError(
          409,
          'proposal_not_pending',
          `Proposal is already in "${currentStatus}" state`
        );
      }

      if (input.decision === 'reject') {
        this.db
          .prepare(
            `UPDATE proposals
             SET status = 'rejected',
                 decided_by_account_id = ?,
                 rejection_reason = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(actorAccountId, input.rejectionReason ?? null, now, proposalId);

        const updated = mapProposal(
          this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId)!
        );
        this.appendRoomEventInTx(
          pending,
          roomId,
          'proposal.decided',
          { proposal: updated, decision: 'reject' },
          now
        );
        return { proposal: updated };
      }

      // Approve path: verify current lease generation matches & record fenced operation_journal claim!
      const proposalGen = Number(propRow.host_generation);
      const leaseRow = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);

      const operationId = makeId('op');
      const relativePath =
        propRow.relative_path != null
          ? String(propRow.relative_path)
          : propRow.command != null
            ? `command:${String(propRow.command)}`
            : '';
      const baseHash = propRow.base_hash != null ? String(propRow.base_hash) : '';
      const expectedResultHash =
        propRow.new_content != null
          ? sha256(String(propRow.new_content))
          : sha256(propRow.command != null ? String(propRow.command) : '');

      if (leaseRow) {
        if (String(leaseRow.status) !== 'active') {
          throw new ServiceError(
            409,
            'no_active_host_lease',
            'No active host lease is available for this room'
          );
        }
        if (Number(leaseRow.generation) !== proposalGen) {
          throw new ServiceError(
            409,
            'stale_host_generation',
            `Host lease generation changed (${proposalGen} → ${Number(leaseRow.generation)}); refresh proposal before approving`,
            {
              proposalGeneration: proposalGen,
              currentGeneration: Number(leaseRow.generation),
            }
          );
        }

        const claim = this.claimOperation({
          operationId,
          proposalId,
          roomId,
          hostGeneration: proposalGen,
          relativePath,
          baseHash,
          expectedResultHash,
        });
        if (!claim.claimed) {
          throw new ServiceError(
            409,
            claim.reason ?? 'operation_claim_failed',
            'Could not claim operation under current host lease'
          );
        }
      } else if (proposalGen > 0) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          'No active host lease matching proposal generation'
        );
      } else {
        // Local generation-0 fallback when no remote host lease exists
        this.db
          .prepare(
            `INSERT INTO operation_journal (
               operation_id, proposal_id, room_id, host_generation,
               relative_path, base_hash, expected_result_hash,
               status, created_at, updated_at
             ) VALUES (?, ?, ?, 0, ?, ?, ?, 'claimed', ?, ?)`
          )
          .run(
            operationId,
            proposalId,
            roomId,
            relativePath,
            baseHash,
            expectedResultHash,
            now,
            now
          );
      }

      this.db
        .prepare(
          `UPDATE proposals
           SET status = 'approved',
               operation_id = ?,
               expected_result_hash = ?,
               decided_by_account_id = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(operationId, expectedResultHash, actorAccountId, now, proposalId);

      const updated = mapProposal(
        this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId)!
      );

      this.appendRoomEventInTx(
        pending,
        roomId,
        'proposal.decided',
        { proposal: updated, decision: 'approve', operationId },
        now
      );

      return { proposal: updated, operationId };
    });
  }

  recordProposalResult(
    proposalId: ID,
    input: ProposalResultRequest,
    actorAccountId?: ID
  ): EditProposal {
    const now = this.now();
    return this.runTx((pending) => {
      const propRow = this.db
        .prepare('SELECT * FROM proposals WHERE id = ?')
        .get(proposalId);
      if (!propRow) {
        throw new ServiceError(404, 'proposal_not_found', 'Proposal not found');
      }

      const roomId = String(propRow.room_id);
      if (actorAccountId) {
        const actorMember = this.requireRoomMember(roomId, actorAccountId);
        if (!actorMember.canWrite) {
          throw new ServiceError(
            403,
            'write_forbidden',
            'Read-only observers cannot record proposal results'
          );
        }
      }

      const currentStatus = String(propRow.status) as ProposalStatus;
      if (currentStatus === 'rejected') {
        throw new ServiceError(
          409,
          'proposal_already_rejected',
          'Rejected proposal cannot be applied'
        );
      }
      if (propRow.operation_id == null) {
        throw new ServiceError(
          409,
          'proposal_not_approved',
          'Proposal must be approved before recording execution results'
        );
      }
      if (!input.operationId || String(propRow.operation_id) !== input.operationId) {
        throw new ServiceError(
          409,
          'operation_id_mismatch',
          'Operation ID does not match approved proposal'
        );
      }
      if (!VALID_PROPOSAL_RESULT_STATUSES.has(input.status)) {
        throw new ServiceError(
          400,
          'invalid_proposal_result_status',
          `Invalid proposal result status: ${String(input.status)}`
        );
      }

      // A11 / B09: Reject stale, forged, or inactive host generation!
      const expectedProposalGen = Number(propRow.host_generation);
      if (input.hostGeneration !== expectedProposalGen) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          `Refusing proposal result with host generation ${input.hostGeneration} (proposal generation: ${expectedProposalGen})`,
          {
            hostGeneration: input.hostGeneration,
            expectedGeneration: expectedProposalGen,
          }
        );
      }

      const leaseRow = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      if (
        leaseRow &&
        (String(leaseRow.status) !== 'active' ||
          Number(leaseRow.expires_at) <= now ||
          input.hostGeneration !== Number(leaseRow.generation))
      ) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          `Refusing proposal result from stale, expired, or inactive host generation ${input.hostGeneration} (current: ${Number(leaseRow.generation)}, status: ${String(leaseRow.status)})`,
          {
            hostGeneration: input.hostGeneration,
            currentGeneration: Number(leaseRow.generation),
            leaseStatus: String(leaseRow.status),
            leaseExpired: Number(leaseRow.expires_at) <= now,
          }
        );
      }
      if (!leaseRow && expectedProposalGen > 0) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          'No active host lease matching proposal generation'
        );
      }

      if (
        currentStatus === 'applied' &&
        input.status === 'applied' &&
        propRow.operation_id != null &&
        String(propRow.operation_id) === input.operationId
      ) {
        return mapProposal(propRow);
      }

      if (currentStatus !== 'approved' && currentStatus !== 'applying') {
        throw new ServiceError(
          409,
          'invalid_proposal_state',
          `Cannot record result for proposal in "${currentStatus}" state`
        );
      }

      this.db
        .prepare(
          `UPDATE proposals
           SET status = ?,
               expected_result_hash = COALESCE(?, expected_result_hash),
               actual_result_hash = COALESCE(?, actual_result_hash),
               disk_conflict_content = COALESCE(?, disk_conflict_content),
               command_output = COALESCE(?, command_output),
               command_exit_code = COALESCE(?, command_exit_code),
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          input.expectedResultHash ?? null,
          input.actualResultHash ?? null,
          input.diskConflictContent ?? null,
          input.commandOutput ?? null,
          input.commandExitCode !== undefined ? input.commandExitCode : null,
          now,
          proposalId
        );

      const opStatus: OperationJournalRecord['status'] =
        input.status === 'applied'
          ? 'applied'
          : input.status === 'stale'
            ? 'conflict'
            : input.status === 'applying'
              ? 'applying'
              : 'failed';

      this.db
        .prepare(
          `UPDATE operation_journal
           SET status = ?,
               expected_result_hash = COALESCE(?, expected_result_hash),
               actual_result_hash = COALESCE(?, actual_result_hash),
               updated_at = ?
           WHERE operation_id = ?`
        )
        .run(
          opStatus,
          input.expectedResultHash ?? null,
          input.actualResultHash ?? null,
          now,
          input.operationId
        );

      const updated = mapProposal(
        this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId)!
      );

      const eventKind: RoomEventKind =
        input.status === 'applied'
          ? 'proposal.applied'
          : input.status === 'stale' || input.status === 'failed'
            ? 'proposal.stale'
            : 'proposal.decided';

      this.appendRoomEventInTx(
        pending,
        roomId,
        eventKind,
        { proposal: updated, operationId: input.operationId },
        now
      );

      return updated;
    });
  }

  // ============================================================================
  // Assignments
  // ============================================================================

  claimAssignmentsForHost(
    roomId: ID,
    hostId: ID,
    generation: number,
    actorAccountId?: ID
  ): {
    assignments: Assignment[];
    messages: RoomMessage[];
    agents: AgentConfig[];
    accessSinceByAgent: Record<ID, number>;
  } {
    const now = this.now();
    return this.runTx((pending) => {
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const leaseRow = this.db
        .prepare('SELECT * FROM host_leases WHERE room_id = ?')
        .get(roomId);
      if (
        !leaseRow ||
        String(leaseRow.host_id) !== hostId ||
        Number(leaseRow.generation) !== generation ||
        String(leaseRow.status) !== 'active'
      ) {
        throw new ServiceError(
          409,
          'stale_host_generation',
          'Host does not hold the active lease for this room'
        );
      }

      const roomRow = this.db
        .prepare('SELECT project_id FROM rooms WHERE id = ?')
        .get(roomId);
      if (!roomRow) {
        throw new ServiceError(404, 'room_not_found', 'Room not found');
      }

      const queuedRows = this.db
        .prepare(
          `SELECT * FROM assignments
           WHERE room_id = ? AND status = 'queued'
           ORDER BY created_at ASC`
        )
        .all(roomId);

      const claimed: Assignment[] = [];
      const accessSinceByAgent: Record<ID, number> = {};
      for (const row of queuedRows) {
        const assignmentId = String(row.id);
        const agentId = String(row.agent_id);

        // B04 & B13: Re-verify current room membership, access_since_sequence, and agent active state!
        const memberRow = this.db
          .prepare(
            `SELECT access_since_sequence FROM room_members
             WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
          )
          .get(roomId, agentId);
        const agentRow = this.db
          .prepare('SELECT active FROM agents WHERE id = ?')
          .get(agentId);

        if (!memberRow || !agentRow || Number(agentRow.active) !== 1) {
          this.db
            .prepare(
              `UPDATE assignments
               SET status = 'blocked',
                   error = 'Agent access revoked or agent inactive',
                   last_step = 'Blocked (access revoked)',
                   finished_at = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(now, now, assignmentId);
          const blocked = mapAssignment(
            this.db
              .prepare('SELECT * FROM assignments WHERE id = ?')
              .get(assignmentId)!
          );
          this.appendRoomEventInTx(
            pending,
            roomId,
            'assignment.updated',
            { assignment: blocked },
            now
          );
          continue;
        }

        accessSinceByAgent[agentId] = Number(memberRow.access_since_sequence ?? 0);

        this.db
          .prepare(
            `UPDATE assignments
             SET status = 'running',
                 host_generation = ?,
                 started_at = COALESCE(started_at, ?),
                 last_step = COALESCE(last_step, 'Starting turn'),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(generation, now, now, assignmentId);

        const updated = mapAssignment(
          this.db
            .prepare('SELECT * FROM assignments WHERE id = ?')
            .get(assignmentId)!
        );
        claimed.push(updated);
        this.appendRoomEventInTx(
          pending,
          roomId,
          'assignment.updated',
          { assignment: updated },
          now
        );
      }

      // B13: Never transmit messages predating the earliest access_since_sequence of claimed agents.
      const accessFloors = Object.values(accessSinceByAgent);
      const minAccessSinceSequence =
        accessFloors.length > 0 ? Math.min(...accessFloors) : 0;

      const messages =
        claimed.length === 0
          ? []
          : this.db
              .prepare(
                `SELECT * FROM messages
                 WHERE room_id = ? AND sequence > ?
                 ORDER BY sequence ASC`
              )
              .all(roomId, minAccessSinceSequence)
              .map(mapMessage);
      const agents = this.listAgents(String(roomRow.project_id));

      return { assignments: claimed, messages, agents, accessSinceByAgent };
    });
  }

  updateAssignment(
    assignmentId: ID,
    input: AssignmentUpdateRequest,
    actorAccountId?: ID
  ): Assignment {
    const now = this.now();
    return this.runTx((pending) => {
      const row = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(assignmentId);
      if (!row) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }

      const roomId = String(row.room_id);
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const currentStatus = String(row.status) as AssignmentStatus;
      // A13 & B04: Ignore late updates for terminal/blocked assignments, stale attempts, or revoked agents!
      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, String(row.agent_id));
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(currentStatus) ||
        String(row.attempt_id) !== input.attemptId ||
        !agentStillMember
      ) {
        return mapAssignment(row);
      }

      const becomingTerminal = TERMINAL_ASSIGNMENT_STATUSES.has(input.status);
      const becomingRunning = input.status === 'running';

      this.db
        .prepare(
          `UPDATE assignments
           SET status = ?,
               last_step = COALESCE(?, last_step),
               error = COALESCE(?, error),
               usage_json = COALESCE(?, usage_json),
               started_at = CASE WHEN ? THEN COALESCE(started_at, ?) ELSE started_at END,
               finished_at = CASE WHEN ? THEN COALESCE(finished_at, ?) ELSE finished_at END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          input.lastStep ?? null,
          input.error ?? null,
          input.usage ? JSON.stringify(input.usage) : null,
          becomingRunning ? 1 : 0,
          now,
          becomingTerminal ? 1 : 0,
          now,
          now,
          assignmentId
        );

      // If stopped, close any unapproved pending proposals for this assignment
      if (input.status === 'stopped') {
        this.db
          .prepare(
            `UPDATE proposals
             SET status = 'rejected', rejection_reason = 'Turn stopped', updated_at = ?
             WHERE assignment_id = ? AND status = 'proposed'`
          )
          .run(now, assignmentId);
      }

      const updated = mapAssignment(
        this.db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId)!
      );

      this.appendRoomEventInTx(
        pending,
        roomId,
        'assignment.updated',
        { assignment: updated },
        now
      );
      return updated;
    });
  }

  appendAssignmentActivity(
    assignmentId: ID,
    entry: ActivityEntry & { attemptId?: ID },
    actorAccountId?: ID
  ): Assignment {
    const now = this.now();
    return this.runTx((pending) => {
      const row = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(assignmentId);
      if (!row) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }

      const roomId = String(row.room_id);
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const currentStatus = String(row.status) as AssignmentStatus;
      // A13 & B04: Ignore late activity after terminal/blocked, stale attempt, or agent revocation!
      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, String(row.agent_id));
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(currentStatus) ||
        (entry.attemptId && String(row.attempt_id) !== entry.attemptId) ||
        !agentStillMember
      ) {
        return mapAssignment(row);
      }

      const normalized: ActivityEntry = {
        id: entry.id || makeId('act'),
        kind: entry.kind,
        label: entry.label,
        detail: entry.detail,
        status: entry.status,
        timestamp: entry.timestamp || now,
      };

      const activities = parseJson<ActivityEntry[]>(row.activities_json, []);
      const idx = activities.findIndex((a) => a.id === normalized.id);
      if (idx >= 0) {
        activities[idx] = normalized;
      } else {
        activities.push(normalized);
      }

      this.db
        .prepare(
          `UPDATE assignments
           SET activities_json = ?, last_step = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(JSON.stringify(activities), normalized.label, now, assignmentId);

      const updated = mapAssignment(
        this.db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId)!
      );

      this.appendRoomEventInTx(
        pending,
        roomId,
        'assignment.activity',
        {
          assignmentId,
          attemptId: String(row.attempt_id),
          entry: normalized,
          assignment: updated,
        },
        now
      );

      return updated;
    });
  }

  emitAssignmentStream(
    assignmentId: ID,
    input: { attemptId: ID; delta: string },
    actorAccountId?: ID
  ): { ok: true; ignored?: boolean } {
    const now = this.now();
    return this.runTx((pending) => {
      const row = this.db
        .prepare('SELECT * FROM assignments WHERE id = ?')
        .get(assignmentId);
      if (!row) {
        throw new ServiceError(404, 'assignment_not_found', 'Assignment not found');
      }

      const roomId = String(row.room_id);
      if (actorAccountId) {
        this.requireRoomMember(roomId, actorAccountId);
      }

      const currentStatus = String(row.status) as AssignmentStatus;
      // A13 & B04: Ignore late stream chunks after terminal/blocked, stale attempt, or agent revocation!
      const agentStillMember = this.db
        .prepare(
          `SELECT 1 FROM room_members
           WHERE room_id = ? AND participant_id = ? AND participant_kind = 'agent'`
        )
        .get(roomId, String(row.agent_id));
      if (
        TERMINAL_ASSIGNMENT_STATUSES.has(currentStatus) ||
        String(row.attempt_id) !== input.attemptId ||
        !agentStillMember
      ) {
        return { ok: true, ignored: true };
      }

      const nextText = `${row.stream_text != null ? String(row.stream_text) : ''}${input.delta}`;
      this.db
        .prepare(
          `UPDATE assignments SET stream_text = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextText, now, assignmentId);

      this.appendRoomEventInTx(
        pending,
        roomId,
        'assignment.stream',
        {
          assignmentId,
          attemptId: input.attemptId,
          delta: input.delta,
          streamText: nextText,
        },
        now
      );

      return { ok: true };
    });
  }

  // ============================================================================
  // Decisions / Project Memory
  // ============================================================================

  createDecision(
    actorAccountId: ID,
    projectId: ID,
    input: CreateDecisionRequest
  ): ProjectDecision {
    const now = this.now();
    const title = (input.title ?? '').trim();
    const body = (input.body ?? '').trim();
    if (!title) {
      throw new ServiceError(400, 'invalid_title', 'Decision title is required');
    }

    return this.runTx((pending) => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'decision_write_forbidden',
          'Observers cannot create decisions'
        );
      }

      if (input.audience === 'room' && !input.sourceRoomId) {
        throw new ServiceError(
          400,
          'source_room_required',
          'Room-scoped decisions require a sourceRoomId'
        );
      }

      if (input.sourceRoomId) {
        const srcRoom = this.db
          .prepare('SELECT project_id FROM rooms WHERE id = ?')
          .get(input.sourceRoomId);
        if (!srcRoom) {
          throw new ServiceError(404, 'room_not_found', 'Source room not found');
        }
        if (String(srcRoom.project_id) !== projectId) {
          throw new ServiceError(
            403,
            'cross_project_room',
            'Source room does not belong to this project'
          );
        }
        this.requireRoomMember(input.sourceRoomId, actorAccountId);
      }

      const accountRow = this.db
        .prepare('SELECT display_name FROM accounts WHERE id = ?')
        .get(actorAccountId);

      const id = makeId('dec');
      const reviewerStatus: DecisionReviewerStatus =
        input.reviewerStatus ?? 'published';

      this.db
        .prepare(
          `INSERT INTO decisions (
             id, project_id, title, body, audience,
             source_room_id, source_message_id, author_account_id, author_name,
             reviewer_status, revision, deleted, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
        )
        .run(
          id,
          projectId,
          title,
          body,
          input.audience,
          input.sourceRoomId ?? null,
          input.sourceMessageId ?? null,
          actorAccountId,
          String(accountRow!.display_name),
          reviewerStatus,
          now,
          now
        );

      const decision = mapDecision(
        this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id)!
      );

      this.emitDecisionEventInTx(pending, projectId, decision, now);

      return decision;
    });
  }

  updateDecision(
    actorAccountId: ID,
    decisionId: ID,
    input: UpdateDecisionRequest
  ): ProjectDecision {
    const now = this.now();
    return this.runTx((pending) => {
      const existingRow = this.db
        .prepare('SELECT * FROM decisions WHERE id = ?')
        .get(decisionId);
      if (!existingRow) {
        throw new ServiceError(404, 'decision_not_found', 'Decision not found');
      }

      const projectId = String(existingRow.project_id);
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'decision_write_forbidden',
          'Observers cannot update decisions'
        );
      }

      const existingAudience = String(existingRow.audience) as 'room' | 'project';
      const existingSourceRoomId =
        existingRow.source_room_id != null ? String(existingRow.source_room_id) : null;
      const nextAudience = (input.audience ?? existingAudience) as 'room' | 'project';
      if (nextAudience === 'room' && !existingSourceRoomId) {
        throw new ServiceError(
          400,
          'source_room_required',
          'Room-scoped decisions require a sourceRoomId'
        );
      }
      // M09: Room-scoped decisions (and promoting/demoting a room-sourced decision)
      // require active membership in the source room!
      if ((existingAudience === 'room' || nextAudience === 'room') && existingSourceRoomId) {
        this.requireRoomMember(existingSourceRoomId, actorAccountId);
      }

      // M03 / proof #13: Tombstone permanently blocks stale updates from reviving deleted record!
      if (Number(existingRow.deleted) === 1) {
        throw new ServiceError(
          409,
          'decision_deleted',
          'Decision was deleted and cannot be updated or revived'
        );
      }

      const nextTitle =
        input.title !== undefined ? input.title.trim() : String(existingRow.title);
      const nextBody =
        input.body !== undefined ? input.body : String(existingRow.body);
      const nextReviewerStatus =
        input.reviewerStatus ?? String(existingRow.reviewer_status);
      const nextSupersededBy =
        input.supersededById !== undefined
          ? input.supersededById
          : existingRow.superseded_by_id != null
            ? String(existingRow.superseded_by_id)
            : null;

      // M02 / proof #12: Optimistic concurrency check on revision AND deleted = 0!
      const res = this.db
        .prepare(
          `UPDATE decisions
           SET title = ?, body = ?, audience = ?, reviewer_status = ?,
               superseded_by_id = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ? AND deleted = 0`
        )
        .run(
          nextTitle,
          nextBody,
          nextAudience,
          nextReviewerStatus,
          nextSupersededBy,
          now,
          decisionId,
          input.expectedRevision
        );

      if (Number(res.changes) !== 1) {
        const latest = this.db
          .prepare('SELECT * FROM decisions WHERE id = ?')
          .get(decisionId);
        if (latest && Number(latest.deleted) === 1) {
          throw new ServiceError(
            409,
            'decision_deleted',
            'Decision was deleted and cannot be updated'
          );
        }
        throw new ServiceError(
          409,
          'decision_revision_conflict',
          'Decision revision changed before your save; compare revisions and retry',
          latest ? { currentDecision: mapDecision(latest) } : undefined
        );
      }

      const updated = mapDecision(
        this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(decisionId)!
      );

      this.emitDecisionEventInTx(
        pending,
        projectId,
        updated,
        now,
        existingAudience
      );

      return updated;
    });
  }

  deleteDecision(actorAccountId: ID, decisionId: ID): { ok: true } {
    const now = this.now();
    return this.runTx((pending) => {
      const existingRow = this.db
        .prepare('SELECT * FROM decisions WHERE id = ?')
        .get(decisionId);
      if (!existingRow) {
        throw new ServiceError(404, 'decision_not_found', 'Decision not found');
      }

      const projectId = String(existingRow.project_id);
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(
          403,
          'decision_write_forbidden',
          'Observers cannot delete decisions'
        );
      }

      const existingAudience = String(existingRow.audience) as 'room' | 'project';
      const existingSourceRoomId =
        existingRow.source_room_id != null ? String(existingRow.source_room_id) : null;
      // M09: Room-scoped decisions require active membership in the source room!
      if (existingAudience === 'room' && existingSourceRoomId) {
        this.requireRoomMember(existingSourceRoomId, actorAccountId);
      }

      // Tombstone in place (deleted = 1, revision + 1, clear body) — M03 / proof #13!
      this.db
        .prepare(
          `UPDATE decisions
           SET deleted = 1, body = '', revision = revision + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, decisionId);

      const deletePayload = {
        decisionId,
        deletedDecisionId: decisionId,
        deleted: true,
      };
      if (existingAudience === 'room' && existingSourceRoomId) {
        this.appendRoomEventInTx(
          pending,
          existingSourceRoomId,
          'decision.updated',
          deletePayload,
          now
        );
      } else {
        this.emitProjectRoomsEventInTx(
          pending,
          projectId,
          'decision.updated',
          deletePayload,
          now
        );
      }

      return { ok: true };
    });
  }

  listDecisionsForAccount(
    actorAccountId: ID,
    projectId: ID
  ): ProjectDecision[] {
    const pm = this.db
      .prepare(
        'SELECT 1 FROM project_members WHERE project_id = ? AND account_id = ?'
      )
      .get(projectId, actorAccountId);
    if (!pm) {
      return [];
    }

    const accessibleRooms = new Set<ID>(
      this.db
        .prepare(
          `SELECT r.id
           FROM rooms r
           JOIN room_members rm ON rm.room_id = r.id
           WHERE r.project_id = ? AND rm.participant_id = ?`
        )
        .all(projectId, actorAccountId)
        .map((r) => String(r.id))
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM decisions
         WHERE project_id = ? AND deleted = 0
         ORDER BY updated_at DESC`
      )
      .all(projectId);

    const visible: ProjectDecision[] = [];
    for (const row of rows) {
      const decision = mapDecision(row);
      if (decision.audience === 'room') {
        // Room-scoped decision: only visible to current members of sourceRoomId
        if (!decision.sourceRoomId || !accessibleRooms.has(decision.sourceRoomId)) {
          continue;
        }
        visible.push(decision);
      } else {
        // Project-scoped decision: omit unauthorized source room/message links (DELIVERY.md §5 / M09)
        if (decision.sourceRoomId && !accessibleRooms.has(decision.sourceRoomId)) {
          visible.push({
            ...decision,
            sourceRoomId: undefined,
            sourceMessageId: undefined,
          });
        } else {
          visible.push(decision);
        }
      }
    }
    return visible;
  }

  // ============================================================================
  // Tasks
  // ============================================================================

  listTasks(actorAccountId: ID, projectId: ID): TaskItem[] {
    this.requireProjectMember(projectId, actorAccountId);
    return this.db
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId)
      .map(mapTask);
  }

  createTask(
    actorAccountId: ID,
    projectId: ID,
    input: CreateTaskRequest
  ): TaskItem {
    const now = this.now();
    const title = (input.title ?? '').trim();
    if (!title) {
      throw new ServiceError(400, 'invalid_title', 'Task title is required');
    }

    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'task_write_forbidden', 'Observers cannot create tasks');
      }

      const id = makeId('tsk');
      this.db
        .prepare(
          `INSERT INTO tasks (
             id, project_id, title, description, status, priority,
             assignee_id, assignee_name, linked_room_id, linked_branch,
             linked_pr_url, subtasks_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          title,
          input.description ?? '',
          input.status ?? 'todo',
          input.priority ?? 'medium',
          input.assigneeId ?? null,
          input.assigneeName ?? null,
          input.linkedRoomId ?? null,
          input.linkedBranch ?? null,
          input.linkedPrUrl ?? null,
          JSON.stringify(input.subtasks ?? []),
          now,
          now
        );

      return mapTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)!);
    });
  }

  updateTask(
    actorAccountId: ID,
    taskId: ID,
    patch: Partial<CreateTaskRequest>
  ): TaskItem {
    const now = this.now();
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM tasks WHERE id = ?')
        .get(taskId);
      if (!existing) {
        throw new ServiceError(404, 'task_not_found', 'Task not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'task_write_forbidden', 'Forbidden');
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET title = ?, description = ?, status = ?, priority = ?,
               assignee_id = ?, assignee_name = ?, linked_room_id = ?,
               linked_branch = ?, linked_pr_url = ?, subtasks_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.title !== undefined ? patch.title.trim() : String(existing.title),
          patch.description !== undefined ? patch.description : String(existing.description),
          patch.status ?? String(existing.status),
          patch.priority ?? String(existing.priority),
          patch.assigneeId !== undefined
            ? patch.assigneeId
            : existing.assignee_id != null
              ? String(existing.assignee_id)
              : null,
          patch.assigneeName !== undefined
            ? patch.assigneeName
            : existing.assignee_name != null
              ? String(existing.assignee_name)
              : null,
          patch.linkedRoomId !== undefined
            ? patch.linkedRoomId
            : existing.linked_room_id != null
              ? String(existing.linked_room_id)
              : null,
          patch.linkedBranch !== undefined
            ? patch.linkedBranch
            : existing.linked_branch != null
              ? String(existing.linked_branch)
              : null,
          patch.linkedPrUrl !== undefined
            ? patch.linkedPrUrl
            : existing.linked_pr_url != null
              ? String(existing.linked_pr_url)
              : null,
          patch.subtasks !== undefined
            ? JSON.stringify(patch.subtasks)
            : String(existing.subtasks_json),
          now,
          taskId
        );

      return mapTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId)!);
    });
  }

  deleteTask(actorAccountId: ID, taskId: ID): { ok: true } {
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT project_id FROM tasks WHERE id = ?')
        .get(taskId);
      if (!existing) {
        throw new ServiceError(404, 'task_not_found', 'Task not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'task_write_forbidden', 'Forbidden');
      }
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
      return { ok: true };
    });
  }

  // ============================================================================
  // Rules
  // ============================================================================

  listRules(actorAccountId: ID, projectId: ID): ProjectRule[] {
    this.requireProjectMember(projectId, actorAccountId);
    return this.db
      .prepare(
        `SELECT * FROM rules
         WHERE project_id = ?
           AND (scope = 'project' OR (scope = 'personal' AND owner_account_id = ?))
         ORDER BY updated_at DESC`
      )
      .all(projectId, actorAccountId)
      .map(mapRule);
  }

  createRule(
    actorAccountId: ID,
    projectId: ID,
    input: CreateRuleRequest
  ): ProjectRule {
    const now = this.now();
    const title = (input.title ?? '').trim();
    if (!title) {
      throw new ServiceError(400, 'invalid_title', 'Rule title is required');
    }

    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (input.scope === 'project' && Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'rule_write_forbidden', 'Observers cannot create project rules');
      }
      const accountRow = this.db
        .prepare('SELECT display_name FROM accounts WHERE id = ?')
        .get(actorAccountId);

      const id = makeId('rul');
      this.db
        .prepare(
          `INSERT INTO rules (
             id, project_id, owner_account_id, scope, title, body,
             provenance_room_id, held, author_name, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          actorAccountId,
          input.scope,
          title,
          input.body ?? '',
          input.provenanceRoomId ?? null,
          input.held ? 1 : 0,
          String(accountRow!.display_name),
          now,
          now
        );

      return mapRule(this.db.prepare('SELECT * FROM rules WHERE id = ?').get(id)!);
    });
  }

  updateRule(
    actorAccountId: ID,
    ruleId: ID,
    patch: Partial<CreateRuleRequest>
  ): ProjectRule {
    const now = this.now();
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM rules WHERE id = ?')
        .get(ruleId);
      if (!existing) {
        throw new ServiceError(404, 'rule_not_found', 'Rule not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (
        String(existing.scope) === 'personal' &&
        String(existing.owner_account_id) !== actorAccountId
      ) {
        throw new ServiceError(403, 'rule_write_forbidden', 'Cannot edit another user personal rule');
      }
      if (
        String(existing.scope) === 'project' &&
        Number(pm.can_write) !== 1 &&
        pm.role !== 'owner'
      ) {
        throw new ServiceError(403, 'rule_write_forbidden', 'Forbidden');
      }

      this.db
        .prepare(
          `UPDATE rules
           SET scope = ?, title = ?, body = ?, provenance_room_id = ?, held = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.scope ?? String(existing.scope),
          patch.title !== undefined ? patch.title.trim() : String(existing.title),
          patch.body !== undefined ? patch.body : String(existing.body),
          patch.provenanceRoomId !== undefined
            ? patch.provenanceRoomId
            : existing.provenance_room_id != null
              ? String(existing.provenance_room_id)
              : null,
          patch.held !== undefined ? (patch.held ? 1 : 0) : Number(existing.held),
          now,
          ruleId
        );

      return mapRule(this.db.prepare('SELECT * FROM rules WHERE id = ?').get(ruleId)!);
    });
  }

  deleteRule(actorAccountId: ID, ruleId: ID): { ok: true } {
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM rules WHERE id = ?')
        .get(ruleId);
      if (!existing) {
        throw new ServiceError(404, 'rule_not_found', 'Rule not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (
        String(existing.scope) === 'personal' &&
        String(existing.owner_account_id) !== actorAccountId
      ) {
        throw new ServiceError(403, 'rule_write_forbidden', 'Forbidden');
      }
      if (
        String(existing.scope) === 'project' &&
        Number(pm.can_write) !== 1 &&
        pm.role !== 'owner'
      ) {
        throw new ServiceError(403, 'rule_write_forbidden', 'Forbidden');
      }
      this.db.prepare('DELETE FROM rules WHERE id = ?').run(ruleId);
      return { ok: true };
    });
  }

  // ============================================================================
  // Connectors
  // ============================================================================

  listConnectors(actorAccountId: ID, projectId: ID): ConnectorConfig[] {
    this.requireProjectMember(projectId, actorAccountId);
    return this.db
      .prepare(
        `SELECT * FROM connectors
         WHERE project_id = ?
           AND (scope = 'project' OR (scope = 'personal' AND owner_account_id = ?))
         ORDER BY updated_at DESC`
      )
      .all(projectId, actorAccountId)
      .map(mapConnector);
  }

  createConnector(
    actorAccountId: ID,
    projectId: ID,
    input: CreateConnectorRequest
  ): ConnectorConfig {
    const now = this.now();
    const name = (input.name ?? '').trim();
    if (!name) {
      throw new ServiceError(400, 'invalid_name', 'Connector name is required');
    }

    return this.runTx(() => {
      const pm = this.requireProjectMember(projectId, actorAccountId);
      if (input.scope === 'project' && Number(pm.can_write) !== 1 && pm.role !== 'owner') {
        throw new ServiceError(403, 'connector_write_forbidden', 'Forbidden');
      }

      const id = makeId('con');
      this.db
        .prepare(
          `INSERT INTO connectors (
             id, project_id, owner_account_id, scope, kind, name,
             command_or_url, args_json, env_keys_json, enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          actorAccountId,
          input.scope,
          input.kind,
          name,
          input.commandOrUrl,
          input.args ? JSON.stringify(input.args) : null,
          input.envKeys ? JSON.stringify(input.envKeys) : null,
          input.enabled !== undefined ? (input.enabled ? 1 : 0) : 1,
          now,
          now
        );

      return mapConnector(
        this.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id)!
      );
    });
  }

  updateConnector(
    actorAccountId: ID,
    connectorId: ID,
    patch: Partial<CreateConnectorRequest>
  ): ConnectorConfig {
    const now = this.now();
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM connectors WHERE id = ?')
        .get(connectorId);
      if (!existing) {
        throw new ServiceError(404, 'connector_not_found', 'Connector not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (
        String(existing.scope) === 'personal' &&
        String(existing.owner_account_id) !== actorAccountId
      ) {
        throw new ServiceError(403, 'connector_write_forbidden', 'Forbidden');
      }
      if (
        String(existing.scope) === 'project' &&
        Number(pm.can_write) !== 1 &&
        pm.role !== 'owner'
      ) {
        throw new ServiceError(403, 'connector_write_forbidden', 'Forbidden');
      }

      this.db
        .prepare(
          `UPDATE connectors
           SET scope = ?, kind = ?, name = ?, command_or_url = ?,
               args_json = ?, env_keys_json = ?, enabled = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.scope ?? String(existing.scope),
          patch.kind ?? String(existing.kind),
          patch.name !== undefined ? patch.name.trim() : String(existing.name),
          patch.commandOrUrl ?? String(existing.command_or_url),
          patch.args !== undefined
            ? JSON.stringify(patch.args)
            : existing.args_json != null
              ? String(existing.args_json)
              : null,
          patch.envKeys !== undefined
            ? JSON.stringify(patch.envKeys)
            : existing.env_keys_json != null
              ? String(existing.env_keys_json)
              : null,
          patch.enabled !== undefined
            ? patch.enabled
              ? 1
              : 0
            : Number(existing.enabled),
          now,
          connectorId
        );

      return mapConnector(
        this.db.prepare('SELECT * FROM connectors WHERE id = ?').get(connectorId)!
      );
    });
  }

  deleteConnector(actorAccountId: ID, connectorId: ID): { ok: true } {
    return this.runTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM connectors WHERE id = ?')
        .get(connectorId);
      if (!existing) {
        throw new ServiceError(404, 'connector_not_found', 'Connector not found');
      }
      const pm = this.requireProjectMember(String(existing.project_id), actorAccountId);
      if (
        String(existing.scope) === 'personal' &&
        String(existing.owner_account_id) !== actorAccountId
      ) {
        throw new ServiceError(403, 'connector_write_forbidden', 'Forbidden');
      }
      if (
        String(existing.scope) === 'project' &&
        Number(pm.can_write) !== 1 &&
        pm.role !== 'owner'
      ) {
        throw new ServiceError(403, 'connector_write_forbidden', 'Forbidden');
      }
      this.db.prepare('DELETE FROM connectors WHERE id = ?').run(connectorId);
      return { ok: true };
    });
  }

  // ============================================================================
  // Room Drafts (strictly partitioned by (accountId, roomId) — A14/I08/B12!)
  // ============================================================================

  getRoomDraft(actorAccountId: ID, roomId: ID): RoomDraft | null {
    this.requireRoomMember(roomId, actorAccountId);
    const row = this.db
      .prepare('SELECT * FROM room_drafts WHERE account_id = ? AND room_id = ?')
      .get(actorAccountId, roomId);
    return row ? mapDraft(row) : null;
  }

  saveRoomDraft(
    actorAccountId: ID,
    roomId: ID,
    input: {
      text?: string;
      selectedAgentIds?: ID[];
      selectedTeams?: TeamSelectionRef[];
      replyToMessageId?: ID | null;
      attachments?: MessageAttachment[];
    }
  ): RoomDraft {
    const now = this.now();
    return this.runTx(() => {
      this.requireRoomMember(roomId, actorAccountId);
      const existing = this.db
        .prepare('SELECT * FROM room_drafts WHERE account_id = ? AND room_id = ?')
        .get(actorAccountId, roomId);

      const text =
        input.text !== undefined
          ? input.text
          : existing
            ? String(existing.text)
            : '';
      const selectedAgentIds =
        input.selectedAgentIds !== undefined
          ? input.selectedAgentIds
          : existing
            ? parseJson<ID[]>(existing.selected_agent_ids_json, [])
            : [];
      const selectedTeams =
        input.selectedTeams !== undefined
          ? input.selectedTeams
          : existing
            ? parseJson<TeamSelectionRef[]>(existing.selected_teams_json, [])
            : [];
      const replyToMessageId =
        input.replyToMessageId !== undefined
          ? input.replyToMessageId
          : existing && existing.reply_to_message_id != null
            ? String(existing.reply_to_message_id)
            : null;
      const attachments =
        input.attachments !== undefined
          ? input.attachments
          : existing
            ? parseJson<MessageAttachment[]>(existing.attachments_json, [])
            : [];

      this.db
        .prepare(
          `INSERT INTO room_drafts (
             account_id, room_id, text, selected_agent_ids_json,
             selected_teams_json, reply_to_message_id, attachments_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_id, room_id) DO UPDATE SET
             text = excluded.text,
             selected_agent_ids_json = excluded.selected_agent_ids_json,
             selected_teams_json = excluded.selected_teams_json,
             reply_to_message_id = excluded.reply_to_message_id,
             attachments_json = excluded.attachments_json,
             updated_at = excluded.updated_at`
        )
        .run(
          actorAccountId,
          roomId,
          text,
          JSON.stringify(selectedAgentIds),
          JSON.stringify(selectedTeams),
          replyToMessageId,
          JSON.stringify(attachments),
          now
        );

      const saved = this.db
        .prepare('SELECT * FROM room_drafts WHERE account_id = ? AND room_id = ?')
        .get(actorAccountId, roomId);
      return mapDraft(saved!);
    });
  }

  // ============================================================================
  // Outbox Publication Drainer Helpers
  // ============================================================================

  listPendingPublications(limit = 100): OutboxPublicationRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_publications
         WHERE status = 'pending'
         ORDER BY created_at ASC, sequence ASC
         LIMIT ?`
      )
      .all(limit);
    return rows.map((r) => ({
      id: String(r.id),
      eventId: String(r.event_id),
      roomId: String(r.room_id),
      sequence: Number(r.sequence),
      kind: String(r.kind) as RoomEventKind,
      payload: parseJson<unknown>(r.payload_json, null),
      status: String(r.status) as 'pending' | 'published' | 'failed',
      attempts: Number(r.attempts),
      lastError: r.last_error != null ? String(r.last_error) : undefined,
      createdAt: Number(r.created_at),
      publishedAt: r.published_at != null ? Number(r.published_at) : undefined,
    }));
  }

  markPublicationPublished(id: ID): void {
    const now = this.now();
    this.db
      .prepare(
        `UPDATE outbox_publications
         SET status = 'published', published_at = ?, attempts = attempts + 1
         WHERE id = ? AND status != 'published'`
      )
      .run(now, id);
  }

  markPublicationPublishedByEventId(eventId: ID): void {
    const now = this.now();
    this.db
      .prepare(
        `UPDATE outbox_publications
         SET status = 'published', published_at = ?, attempts = attempts + 1
         WHERE event_id = ? AND status != 'published'`
      )
      .run(now, eventId);
  }

  markPublicationFailed(id: ID, error: string): void {
    this.db
      .prepare(
        `UPDATE outbox_publications
         SET attempts = attempts + 1,
             last_error = ?,
             status = CASE WHEN attempts + 1 >= 10 THEN 'failed' ELSE 'pending' END
         WHERE id = ?`
      )
      .run(error, id);
  }
}
