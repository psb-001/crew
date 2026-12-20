import type {
  ActivityEntry,
  AgentConfig,
  Assignment,
  AssignmentStatus,
  AuthSession,
  EditProposal,
  HostLease,
  ID,
  LoginAttempt,
  OpenRequest,
  OutboxEntry,
  ProjectDecision,
  ProposalStatus,
  Room,
  RoomEvent,
  RoomMember,
  RoomMessage,
  RoomSnapshot,
  SendMessageInput,
  Team,
} from './contracts';

// ============================================================================
// 1. Desktop Identity State Machine (START-HERE.md §3, A01, I01)
// ============================================================================

export type IdentityStatus = 'signed_out' | 'waiting' | 'authenticated';

export interface IdentityState {
  status: IdentityStatus;
  generation: number;
  activeAttempt: LoginAttempt | null;
  canceledAttemptIds: ID[];
  session: AuthSession | null;
  error: string | null;
}

export const INITIAL_IDENTITY_STATE: IdentityState = {
  status: 'signed_out',
  generation: 0,
  activeAttempt: null,
  canceledAttemptIds: [],
  session: null,
  error: null,
};

export type IdentityAction =
  | { type: 'start_login'; attempt: LoginAttempt }
  | { type: 'cancel_login'; attemptId?: ID }
  | { type: 'expire_login'; attemptId: ID }
  | { type: 'complete_login'; attemptId: ID; generation?: number; session: AuthSession }
  | { type: 'login_failed'; attemptId: ID; generation?: number; error: string }
  | { type: 'restore_session'; session: AuthSession }
  | { type: 'switch_account'; session: AuthSession }
  | { type: 'session_expired'; error?: string }
  | { type: 'logout' };

function appendCanceledAttempt(canceled: readonly ID[], attemptId?: ID): ID[] {
  if (!attemptId || canceled.includes(attemptId)) {
    return [...canceled];
  }
  return [...canceled, attemptId];
}

export function identityReducer(state: IdentityState, action: IdentityAction): IdentityState {
  switch (action.type) {
    case 'start_login': {
      const nextGeneration = Math.max(state.generation + 1, action.attempt.generation);
      const prevAttemptId =
        state.activeAttempt && state.activeAttempt.attemptId !== action.attempt.attemptId
          ? state.activeAttempt.attemptId
          : undefined;
      return {
        ...state,
        status: 'waiting',
        generation: nextGeneration,
        activeAttempt: {
          ...action.attempt,
          status: 'pending',
          generation: nextGeneration,
        },
        canceledAttemptIds: appendCanceledAttempt(state.canceledAttemptIds, prevAttemptId),
        error: null,
      };
    }

    case 'cancel_login': {
      if (!state.activeAttempt) {
        return state;
      }
      if (action.attemptId && action.attemptId !== state.activeAttempt.attemptId) {
        return state;
      }
      return {
        ...state,
        status: state.session ? 'authenticated' : 'signed_out',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(
          state.canceledAttemptIds,
          state.activeAttempt.attemptId,
        ),
        error: null,
      };
    }

    case 'expire_login': {
      if (!state.activeAttempt || state.activeAttempt.attemptId !== action.attemptId) {
        return state;
      }
      return {
        ...state,
        status: state.session ? 'authenticated' : 'signed_out',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(state.canceledAttemptIds, action.attemptId),
        error: 'Login attempt expired.',
      };
    }

    case 'complete_login': {
      // Strictly reject late, canceled, or stale-generation completions (A01 / I01).
      if (state.status !== 'waiting' || !state.activeAttempt) {
        return state;
      }
      if (state.activeAttempt.status !== 'pending') {
        return state;
      }
      if (state.activeAttempt.attemptId !== action.attemptId) {
        return state;
      }
      if (state.canceledAttemptIds.includes(action.attemptId)) {
        return state;
      }
      if (action.generation !== undefined && action.generation !== state.generation) {
        return state;
      }
      if (action.session.account.status !== 'active') {
        return {
          ...state,
          status: state.session ? 'authenticated' : 'signed_out',
          generation: state.generation + 1,
          activeAttempt: null,
          canceledAttemptIds: appendCanceledAttempt(state.canceledAttemptIds, action.attemptId),
          error: `Account is ${action.session.account.status}.`,
        };
      }
      return {
        ...state,
        status: 'authenticated',
        activeAttempt: null,
        session: action.session,
        error: null,
      };
    }

    case 'login_failed': {
      if (state.status !== 'waiting' || !state.activeAttempt) {
        return state;
      }
      if (state.activeAttempt.attemptId !== action.attemptId) {
        return state;
      }
      if (action.generation !== undefined && action.generation !== state.generation) {
        return state;
      }
      return {
        ...state,
        status: state.session ? 'authenticated' : 'signed_out',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(state.canceledAttemptIds, action.attemptId),
        error: action.error,
      };
    }

    case 'restore_session':
    case 'switch_account': {
      if (action.session.account.status !== 'active') {
        return {
          ...state,
          error: `Account is ${action.session.account.status}.`,
        };
      }
      return {
        ...state,
        status: 'authenticated',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(
          state.canceledAttemptIds,
          state.activeAttempt?.attemptId,
        ),
        session: action.session,
        error: null,
      };
    }

    case 'session_expired': {
      return {
        ...state,
        status: 'signed_out',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(
          state.canceledAttemptIds,
          state.activeAttempt?.attemptId,
        ),
        session: null,
        error: action.error ?? 'Session expired. Please sign in again.',
      };
    }

    case 'logout': {
      return {
        ...state,
        status: 'signed_out',
        generation: state.generation + 1,
        activeAttempt: null,
        canceledAttemptIds: appendCanceledAttempt(
          state.canceledAttemptIds,
          state.activeAttempt?.attemptId,
        ),
        session: null,
        error: null,
      };
    }

    default: {
      const _exhaustive: never = action;
      void _exhaustive;
      return state;
    }
  }
}

// ============================================================================
// 2. Snapshot Event Application (pure, immutable, idempotent, A12, A13, B05)
// ============================================================================

export const TERMINAL_ASSIGNMENT_STATUSES: ReadonlySet<AssignmentStatus> = new Set<AssignmentStatus>([
  'stopped',
  'completed',
  'failed',
  'blocked',
]);

const TERMINAL_PROPOSAL_STATUSES: ReadonlySet<ProposalStatus> = new Set<ProposalStatus>([
  'applied',
  'rejected',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function upsertMessage(messages: readonly RoomMessage[], incoming: RoomMessage): RoomMessage[] {
  const idx = messages.findIndex(
    (m) => m.id === incoming.id || m.clientMessageId === incoming.clientMessageId,
  );
  if (idx !== -1) {
    const next = [...messages];
    next[idx] = incoming;
    return next;
  }
  const next = [...messages, incoming];
  next.sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
  return next;
}

export function upsertAssignment(assignments: readonly Assignment[], incoming: Assignment): Assignment[] {
  const normalizedIncoming: Assignment = {
    ...incoming,
    activities: Array.isArray(incoming.activities) ? incoming.activities : [],
  };
  const idx = assignments.findIndex((a) => a.id === normalizedIncoming.id);
  if (idx === -1) {
    return [...assignments, normalizedIncoming];
  }

  const existing = assignments[idx];

  // Older attempt number can never overwrite a newer attempt.
  if (normalizedIncoming.attemptNumber < existing.attemptNumber) {
    return [...assignments];
  }

  // Terminal assignment on the same attempt cannot be reopened by a late non-terminal update (A13).
  if (
    TERMINAL_ASSIGNMENT_STATUSES.has(existing.status) &&
    normalizedIncoming.attemptNumber === existing.attemptNumber
  ) {
    if (
      normalizedIncoming.attemptId !== existing.attemptId ||
      !TERMINAL_ASSIGNMENT_STATUSES.has(normalizedIncoming.status)
    ) {
      return [...assignments];
    }
  }

  const sameAttempt = normalizedIncoming.attemptId === existing.attemptId;
  const merged: Assignment = {
    ...existing,
    ...normalizedIncoming,
    streamText:
      normalizedIncoming.streamText !== undefined
        ? normalizedIncoming.streamText
        : sameAttempt
          ? existing.streamText
          : undefined,
    activities:
      normalizedIncoming.activities.length > 0
        ? normalizedIncoming.activities
        : sameAttempt
          ? existing.activities
          : [],
  };

  const next = [...assignments];
  next[idx] = merged;
  return next;
}

function upsertProposal(
  proposals: readonly EditProposal[],
  incoming: EditProposal,
): EditProposal[] {
  const idx = proposals.findIndex((p) => p.id === incoming.id);
  if (idx === -1) {
    return [...proposals, incoming];
  }
  const existing = proposals[idx];
  // Never regress a terminal proposal back to proposed.
  if (TERMINAL_PROPOSAL_STATUSES.has(existing.status) && incoming.status === 'proposed') {
    return [...proposals];
  }
  const next = [...proposals];
  next[idx] = { ...existing, ...incoming };
  return next;
}

function upsertOpenRequest(
  requests: readonly OpenRequest[],
  incoming: OpenRequest,
): OpenRequest[] {
  const idx = requests.findIndex((r) => r.id === incoming.id);
  if (idx === -1) {
    return [...requests, incoming];
  }
  const existing = requests[idx];
  // Once resolved, preserve the winning resolution (B10).
  if (existing.state === 'resolved') {
    return [...requests];
  }
  const next = [...requests];
  next[idx] = { ...existing, ...incoming };
  return next;
}

function upsertActivity(
  activities: readonly ActivityEntry[],
  entry: ActivityEntry,
): ActivityEntry[] {
  const idx = activities.findIndex((a) => a.id === entry.id);
  if (idx === -1) {
    return [...activities, entry];
  }
  const next = [...activities];
  next[idx] = entry;
  return next;
}

function applyPresencePayload(
  current: RoomSnapshot['presence'],
  payload: unknown,
): RoomSnapshot['presence'] {
  if (!isRecord(payload)) return current;
  if (Array.isArray(payload.presence)) {
    return payload.presence as RoomSnapshot['presence'];
  }
  if (typeof payload.accountId === 'string') {
    const accountId = payload.accountId;
    const status = payload.status;
    if (status === 'offline') {
      return current.filter((p) => p.accountId !== accountId);
    }
    if (status === 'online' || status === 'away') {
      const entry = {
        accountId,
        displayName:
          typeof payload.displayName === 'string' ? payload.displayName : accountId,
        handle: typeof payload.handle === 'string' ? payload.handle : accountId,
        status,
      } as const;
      const idx = current.findIndex((p) => p.accountId === accountId);
      if (idx === -1) {
        return [...current, entry];
      }
      const copy = [...current];
      copy[idx] = entry;
      return copy;
    }
  }
  return current;
}

/**
 * Pure, immutable snapshot updater handling every `RoomEventKind`:
 * - Ignores events belonging to another room or with duplicate/older `sequence <= snapshot.lastSequence`
 *   (except ephemeral live `presence.updated` events with `sequence === 0`).
 * - Enforces terminal assignment immutability so late `assignment.stream` / `assignment.activity`
 *   or non-terminal `assignment.updated` events can never reopen a completed/stopped/failed/blocked turn (A13).
 */
export function applyRoomEventToSnapshot(snapshot: RoomSnapshot, event: RoomEvent): RoomSnapshot {
  if (event.roomId !== snapshot.room.id) {
    return snapshot;
  }

  // Ephemeral live presence updates carry sequence: 0 and must apply regardless of
  // snapshot.lastSequence without mutating monotonic sequence tracking.
  if (event.kind === 'presence.updated' && event.sequence === 0) {
    return {
      ...snapshot,
      presence: applyPresencePayload(snapshot.presence, event.payload),
    };
  }

  if (event.sequence <= snapshot.lastSequence) {
    return snapshot;
  }

  let nextRoom: Room = {
    ...snapshot.room,
    lastSequence: Math.max(snapshot.room.lastSequence, event.sequence),
    updatedAt: Math.max(snapshot.room.updatedAt, event.createdAt),
  };
  let nextMembers = snapshot.members;
  let nextTeams = snapshot.teams;
  let nextAgents = snapshot.agents;
  let nextMessages = snapshot.messages;
  let nextAssignments = snapshot.assignments;
  let nextOpenRequests = snapshot.openRequests;
  let nextProposals = snapshot.proposals;
  let nextHostLease = snapshot.hostLease;
  let nextDecisions = snapshot.decisions;
  let nextPresence = snapshot.presence;
  let nextMembershipVersion = snapshot.membershipVersion;

  const payload = event.payload;

  switch (event.kind) {
    case 'message.accepted': {
      if (isRecord(payload)) {
        const msg = isRecord(payload.message)
          ? (payload.message as unknown as RoomMessage)
          : typeof payload.id === 'string' && typeof payload.clientMessageId === 'string'
            ? (payload as unknown as RoomMessage)
            : null;
        if (msg) {
          nextMessages = upsertMessage(nextMessages, msg);
        }
        if (Array.isArray(payload.assignments)) {
          for (const rawAssign of payload.assignments) {
            if (isRecord(rawAssign) && typeof rawAssign.id === 'string') {
              nextAssignments = upsertAssignment(
                nextAssignments,
                rawAssign as unknown as Assignment,
              );
            }
          }
        }
        if (typeof payload.membershipVersion === 'number') {
          nextMembershipVersion = Math.max(nextMembershipVersion, payload.membershipVersion);
        }
      }
      break;
    }

    case 'assignment.updated': {
      if (isRecord(payload)) {
        const assign = isRecord(payload.assignment)
          ? (payload.assignment as unknown as Assignment)
          : typeof payload.id === 'string' && typeof payload.status === 'string'
            ? (payload as unknown as Assignment)
            : null;
        if (assign) {
          nextAssignments = upsertAssignment(nextAssignments, assign);
        }
      }
      break;
    }

    case 'assignment.stream': {
      if (isRecord(payload)) {
        const assignmentId =
          typeof payload.assignmentId === 'string' ? payload.assignmentId : undefined;
        const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : undefined;
        const delta = typeof payload.delta === 'string' ? payload.delta : undefined;
        const fullText = typeof payload.text === 'string' ? payload.text : undefined;

        if (assignmentId) {
          const idx = nextAssignments.findIndex((a) => a.id === assignmentId);
          if (idx !== -1) {
            const existing = nextAssignments[idx];
            // Never reopen or mutate terminal assignments or mismatched attempts (A13).
            const attemptMatches = !attemptId || existing.attemptId === attemptId;
            if (!TERMINAL_ASSIGNMENT_STATUSES.has(existing.status) && attemptMatches) {
              const updatedStream =
                delta !== undefined
                  ? `${existing.streamText ?? ''}${delta}`
                  : fullText !== undefined
                    ? fullText
                    : existing.streamText;
              const copy = [...nextAssignments];
              copy[idx] = { ...existing, streamText: updatedStream };
              nextAssignments = copy;
            }
          }
        }
      }
      break;
    }

    case 'assignment.activity': {
      if (isRecord(payload)) {
        const assignmentId =
          typeof payload.assignmentId === 'string'
            ? payload.assignmentId
            : isRecord(payload.assignment) && typeof payload.assignment.id === 'string'
              ? payload.assignment.id
              : undefined;
        const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : undefined;
        const entry = isRecord(payload.activity)
          ? (payload.activity as unknown as ActivityEntry)
          : isRecord(payload.entry)
            ? (payload.entry as unknown as ActivityEntry)
            : undefined;

        if (assignmentId && entry && typeof entry.id === 'string') {
          const idx = nextAssignments.findIndex((a) => a.id === assignmentId);
          if (idx !== -1) {
            const existing = nextAssignments[idx];
            // Late activity events cannot reopen or mutate terminal assignments (A13).
            const attemptMatches = !attemptId || existing.attemptId === attemptId;
            if (!TERMINAL_ASSIGNMENT_STATUSES.has(existing.status) && attemptMatches) {
              const copy = [...nextAssignments];
              copy[idx] = {
                ...existing,
                lastStep: entry.label || existing.lastStep,
                activities: upsertActivity(existing.activities, entry),
              };
              nextAssignments = copy;
            }
          }
        }
      }
      break;
    }

    case 'request.opened': {
      if (isRecord(payload)) {
        const req = isRecord(payload.request)
          ? (payload.request as unknown as OpenRequest)
          : typeof payload.id === 'string' && typeof payload.question === 'string'
            ? (payload as unknown as OpenRequest)
            : null;
        if (req) {
          nextOpenRequests = upsertOpenRequest(nextOpenRequests, req);
        }
      }
      break;
    }

    case 'request.resolved': {
      if (isRecord(payload)) {
        const req = isRecord(payload.request)
          ? (payload.request as unknown as OpenRequest)
          : typeof payload.id === 'string' && typeof payload.question === 'string'
            ? (payload as unknown as OpenRequest)
            : null;
        if (req) {
          nextOpenRequests = upsertOpenRequest(nextOpenRequests, { ...req, state: 'resolved' });
        } else if (typeof payload.requestId === 'string') {
          const idx = nextOpenRequests.findIndex((r) => r.id === payload.requestId);
          if (idx !== -1 && nextOpenRequests[idx].state !== 'resolved') {
            const copy = [...nextOpenRequests];
            copy[idx] = {
              ...copy[idx],
              state: 'resolved',
              answerText:
                typeof payload.answerText === 'string'
                  ? payload.answerText
                  : copy[idx].answerText,
              resolutionMessageId:
                typeof payload.resolutionMessageId === 'string'
                  ? payload.resolutionMessageId
                  : copy[idx].resolutionMessageId,
              resolvedByAccountId:
                typeof payload.resolvedByAccountId === 'string'
                  ? payload.resolvedByAccountId
                  : copy[idx].resolvedByAccountId,
              resolvedAt:
                typeof payload.resolvedAt === 'number' ? payload.resolvedAt : event.createdAt,
            };
            nextOpenRequests = copy;
          }
        }
        if (isRecord(payload.message) && typeof payload.message.id === 'string') {
          nextMessages = upsertMessage(nextMessages, payload.message as unknown as RoomMessage);
        }
      }
      break;
    }

    case 'proposal.created': {
      if (isRecord(payload)) {
        const proposal = isRecord(payload.proposal)
          ? (payload.proposal as unknown as EditProposal)
          : typeof payload.id === 'string' && typeof payload.kind === 'string'
            ? (payload as unknown as EditProposal)
            : null;
        if (proposal) {
          nextProposals = upsertProposal(nextProposals, proposal);
        }
      }
      break;
    }

    case 'proposal.decided':
    case 'proposal.applied':
    case 'proposal.stale': {
      if (isRecord(payload)) {
        if (event.kind === 'proposal.stale' && Array.isArray(payload.proposals)) {
          for (const rawProp of payload.proposals) {
            if (isRecord(rawProp) && typeof rawProp.id === 'string') {
              nextProposals = upsertProposal(nextProposals, rawProp as unknown as EditProposal);
            }
          }
          break;
        }
        const proposal = isRecord(payload.proposal)
          ? (payload.proposal as unknown as EditProposal)
          : typeof payload.id === 'string' && typeof payload.kind === 'string'
            ? (payload as unknown as EditProposal)
            : null;
        if (proposal) {
          nextProposals = upsertProposal(nextProposals, proposal);
        } else if (typeof payload.proposalId === 'string') {
          const idx = nextProposals.findIndex((p) => p.id === payload.proposalId);
          if (idx !== -1) {
            const existing = nextProposals[idx];
            const fallbackStatus: ProposalStatus =
              event.kind === 'proposal.applied'
                ? 'applied'
                : event.kind === 'proposal.stale'
                  ? 'stale'
                  : existing.status;
            const nextStatus =
              typeof payload.status === 'string'
                ? (payload.status as ProposalStatus)
                : fallbackStatus;
            if (!(TERMINAL_PROPOSAL_STATUSES.has(existing.status) && nextStatus === 'proposed')) {
              const copy = [...nextProposals];
              copy[idx] = {
                ...existing,
                status: nextStatus,
                operationId:
                  typeof payload.operationId === 'string'
                    ? payload.operationId
                    : existing.operationId,
                expectedResultHash:
                  typeof payload.expectedResultHash === 'string'
                    ? payload.expectedResultHash
                    : existing.expectedResultHash,
                actualResultHash:
                  typeof payload.actualResultHash === 'string'
                    ? payload.actualResultHash
                    : existing.actualResultHash,
                diskConflictContent:
                  typeof payload.diskConflictContent === 'string'
                    ? payload.diskConflictContent
                    : existing.diskConflictContent,
                commandOutput:
                  typeof payload.commandOutput === 'string'
                    ? payload.commandOutput
                    : existing.commandOutput,
                commandExitCode:
                  typeof payload.commandExitCode === 'number' || payload.commandExitCode === null
                    ? (payload.commandExitCode as number | null)
                    : existing.commandExitCode,
                decidedByAccountId:
                  typeof payload.decidedByAccountId === 'string'
                    ? payload.decidedByAccountId
                    : existing.decidedByAccountId,
                rejectionReason:
                  typeof payload.rejectionReason === 'string'
                    ? payload.rejectionReason
                    : existing.rejectionReason,
                updatedAt: event.createdAt,
              };
              nextProposals = copy;
            }
          }
        }
      }
      break;
    }

    case 'lease.updated': {
      if (payload === null) {
        nextHostLease = null;
      } else if (isRecord(payload)) {
        const hasLeaseProp = 'lease' in payload;
        const candidate = hasLeaseProp
          ? (payload.lease as HostLease | null)
          : typeof payload.hostId === 'string' && typeof payload.generation === 'number'
            ? (payload as unknown as HostLease)
            : undefined;
        if (candidate === null) {
          nextHostLease = null;
        } else if (candidate) {
          // Reject stale lease generations (A11 / B09).
          if (!nextHostLease || candidate.generation >= nextHostLease.generation) {
            nextHostLease = candidate;
          }
        }
      }
      break;
    }

    case 'member.changed': {
      if (isRecord(payload)) {
        if (Array.isArray(payload.members)) {
          nextMembers = payload.members as RoomMember[];
        } else {
          const member = isRecord(payload.member)
            ? (payload.member as unknown as RoomMember)
            : typeof payload.participantId === 'string'
              ? (payload as unknown as RoomMember)
              : null;
          if (member) {
            const idx = nextMembers.findIndex((m) => m.participantId === member.participantId);
            if (idx === -1) {
              nextMembers = [...nextMembers, member];
            } else {
              const copy = [...nextMembers];
              copy[idx] = member;
              nextMembers = copy;
            }
          }
        }
        nextMembershipVersion =
          typeof payload.membershipVersion === 'number'
            ? Math.max(nextMembershipVersion, payload.membershipVersion)
            : nextMembershipVersion + 1;
      }
      break;
    }

    case 'member.revoked': {
      if (isRecord(payload)) {
        const revokedId =
          typeof payload.participantId === 'string'
            ? payload.participantId
            : typeof payload.accountId === 'string'
              ? payload.accountId
              : undefined;
        if (Array.isArray(payload.members)) {
          nextMembers = payload.members as RoomMember[];
        } else if (revokedId) {
          nextMembers = nextMembers.filter((m) => m.participantId !== revokedId);
        }
        if (revokedId) {
          nextPresence = nextPresence.filter((p) => p.accountId !== revokedId);
        }
        nextMembershipVersion =
          typeof payload.membershipVersion === 'number'
            ? Math.max(nextMembershipVersion, payload.membershipVersion)
            : nextMembershipVersion + 1;
      }
      break;
    }

    case 'team.updated': {
      if (isRecord(payload)) {
        if (Array.isArray(payload.teams)) {
          nextTeams = payload.teams as Team[];
        } else if (payload.deleted === true || typeof payload.deletedTeamId === 'string') {
          const deletedId =
            typeof payload.deletedTeamId === 'string'
              ? payload.deletedTeamId
              : typeof payload.teamId === 'string'
                ? payload.teamId
                : isRecord(payload.team) && typeof payload.team.id === 'string'
                  ? payload.team.id
                  : undefined;
          if (deletedId) {
            nextTeams = nextTeams.filter((t) => t.id !== deletedId);
          }
        } else {
          const team = isRecord(payload.team)
            ? (payload.team as unknown as Team)
            : typeof payload.id === 'string' && typeof payload.revision === 'number'
              ? (payload as unknown as Team)
              : null;
          if (team) {
            const idx = nextTeams.findIndex((t) => t.id === team.id);
            if (idx === -1) {
              nextTeams = [...nextTeams, team];
            } else if (team.revision >= nextTeams[idx].revision) {
              const copy = [...nextTeams];
              copy[idx] = team;
              nextTeams = copy;
            }
          }
        }
      }
      break;
    }

    case 'agent.updated': {
      if (isRecord(payload)) {
        if (Array.isArray(payload.agents)) {
          nextAgents = payload.agents as AgentConfig[];
        } else if (payload.deleted === true || typeof payload.deletedAgentId === 'string') {
          const deletedId =
            typeof payload.deletedAgentId === 'string'
              ? payload.deletedAgentId
              : typeof payload.agentId === 'string'
                ? payload.agentId
                : isRecord(payload.agent) && typeof payload.agent.id === 'string'
                  ? payload.agent.id
                  : undefined;
          if (deletedId) {
            nextAgents = nextAgents.filter((a) => a.id !== deletedId);
          }
        } else {
          const agent = isRecord(payload.agent)
            ? (payload.agent as unknown as AgentConfig)
            : typeof payload.id === 'string' && typeof payload.version === 'number'
              ? (payload as unknown as AgentConfig)
              : null;
          if (agent) {
            const idx = nextAgents.findIndex((a) => a.id === agent.id);
            if (idx === -1) {
              nextAgents = [...nextAgents, agent];
            } else if (agent.version >= nextAgents[idx].version) {
              const copy = [...nextAgents];
              copy[idx] = agent;
              nextAgents = copy;
            }
          }
        }
      }
      break;
    }

    case 'decision.updated': {
      if (isRecord(payload)) {
        if (Array.isArray(payload.decisions)) {
          nextDecisions = payload.decisions as ProjectDecision[];
        } else if (payload.deleted === true || typeof payload.deletedDecisionId === 'string') {
          const deletedId =
            typeof payload.deletedDecisionId === 'string'
              ? payload.deletedDecisionId
              : typeof payload.decisionId === 'string'
                ? payload.decisionId
                : isRecord(payload.decision) && typeof payload.decision.id === 'string'
                  ? payload.decision.id
                  : undefined;
          if (deletedId) {
            nextDecisions = nextDecisions.filter((d) => d.id !== deletedId);
          }
        } else {
          const decision = isRecord(payload.decision)
            ? (payload.decision as unknown as ProjectDecision)
            : typeof payload.id === 'string' && typeof payload.revision === 'number'
              ? (payload as unknown as ProjectDecision)
              : null;
          if (decision) {
            if (decision.deleted) {
              nextDecisions = nextDecisions.filter((d) => d.id !== decision.id);
            } else {
              const idx = nextDecisions.findIndex((d) => d.id === decision.id);
              if (idx === -1) {
                nextDecisions = [...nextDecisions, decision];
              } else if (decision.revision >= nextDecisions[idx].revision) {
                const copy = [...nextDecisions];
                copy[idx] = decision;
                nextDecisions = copy;
              }
            }
          }
        }
      }
      break;
    }

    case 'room.updated': {
      if (isRecord(payload)) {
        const patch = isRecord(payload.room)
          ? (payload.room as Partial<Room>)
          : (payload as Partial<Room>);
        nextRoom = {
          ...nextRoom,
          ...patch,
          id: snapshot.room.id,
          lastSequence: Math.max(nextRoom.lastSequence, patch.lastSequence ?? 0, event.sequence),
          updatedAt: Math.max(nextRoom.updatedAt, patch.updatedAt ?? 0, event.createdAt),
        };
      }
      break;
    }

    case 'presence.updated': {
      nextPresence = applyPresencePayload(nextPresence, payload);
      break;
    }

    default: {
      const _exhaustive: never = event.kind;
      void _exhaustive;
      break;
    }
  }

  return {
    ...snapshot,
    room: nextRoom,
    members: nextMembers,
    teams: nextTeams,
    agents: nextAgents,
    messages: nextMessages,
    assignments: nextAssignments,
    openRequests: nextOpenRequests,
    proposals: nextProposals,
    hostLease: nextHostLease,
    decisions: nextDecisions,
    presence: nextPresence,
    lastSequence: event.sequence,
    membershipVersion: nextMembershipVersion,
  };
}

// ============================================================================
// 3. Room Connection State Machine (START-HERE.md §3, A04, A12, A17, B05)
// ============================================================================

export type RoomConnectionPhase =
  | 'disconnected'
  | 'joining'
  | 'replaying'
  | 'admitted'
  | 'reconnecting';

export const NON_RETRYABLE_WS_CLOSE_CODES: ReadonlySet<number> = new Set([4001, 4002, 4003, 4409]);

export interface RoomConnectionState {
  roomId: ID | null;
  phase: RoomConnectionPhase;
  generation: number;
  snapshot: RoomSnapshot | null;
  lastSequence: number;
  bufferedEvents: RoomEvent[];
  missingFromSeq: number | null;
  revokedReason: string | null;
  lastError: string | null;
}

export const INITIAL_ROOM_CONNECTION_STATE: RoomConnectionState = {
  roomId: null,
  phase: 'disconnected',
  generation: 0,
  snapshot: null,
  lastSequence: 0,
  bufferedEvents: [],
  missingFromSeq: null,
  revokedReason: null,
  lastError: null,
};

export type RoomConnectionAction =
  | { type: 'connect'; roomId: ID; generation?: number }
  | { type: 'socket_open'; generation: number }
  | { type: 'room_state'; generation: number; snapshot: RoomSnapshot }
  | { type: 'room_event'; generation: number; event: RoomEvent }
  | { type: 'replay_started'; generation: number }
  | { type: 'replay_events'; generation: number; events: readonly RoomEvent[] }
  | { type: 'socket_closed'; generation: number; code?: number; reason?: string }
  | { type: 'revoked'; generation: number; roomId: ID; reason: string }
  | { type: 'disconnect' };

function mergeBufferedEvents(
  existing: readonly RoomEvent[],
  incoming: readonly RoomEvent[],
  minSequenceExclusive: number,
  roomId: ID,
): RoomEvent[] {
  const bySeq = new Map<number, RoomEvent>();
  for (const evt of existing) {
    if (evt.roomId === roomId && evt.sequence > minSequenceExclusive) {
      bySeq.set(evt.sequence, evt);
    }
  }
  for (const evt of incoming) {
    if (evt.roomId === roomId && evt.sequence > minSequenceExclusive && !bySeq.has(evt.sequence)) {
      bySeq.set(evt.sequence, evt);
    }
  }
  return [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
}

function drainContiguousBuffer(
  snapshot: RoomSnapshot,
  buffered: readonly RoomEvent[],
): {
  snapshot: RoomSnapshot;
  lastSequence: number;
  bufferedEvents: RoomEvent[];
  missingFromSeq: number | null;
} {
  let current = snapshot;
  let lastSeq = snapshot.lastSequence;
  let idx = 0;

  while (idx < buffered.length) {
    const evt = buffered[idx];
    if (evt.sequence <= lastSeq) {
      idx++;
      continue;
    }
    if (evt.sequence === lastSeq + 1) {
      current = applyRoomEventToSnapshot(current, evt);
      lastSeq = current.lastSequence;
      idx++;
      continue;
    }
    break;
  }

  const remaining = buffered.slice(idx);
  return {
    snapshot: current,
    lastSequence: lastSeq,
    bufferedEvents: remaining,
    missingFromSeq: remaining.length > 0 ? lastSeq + 1 : null,
  };
}

export function roomConnectionReducer(
  state: RoomConnectionState,
  action: RoomConnectionAction,
): RoomConnectionState {
  switch (action.type) {
    case 'connect': {
      const nextGeneration =
        action.generation !== undefined && action.generation > state.generation
          ? action.generation
          : state.generation + 1;
      const sameRoom = state.roomId === action.roomId;
      return {
        roomId: action.roomId,
        phase: 'joining',
        generation: nextGeneration,
        snapshot: sameRoom ? state.snapshot : null,
        lastSequence: sameRoom ? state.lastSequence : 0,
        bufferedEvents: sameRoom ? state.bufferedEvents : [],
        missingFromSeq: sameRoom ? state.missingFromSeq : null,
        revokedReason: null,
        lastError: null,
      };
    }

    case 'socket_open': {
      if (action.generation !== state.generation) {
        return state;
      }
      // An open socket by itself is never admission (A04); stay in joining/replaying until room_state.
      return {
        ...state,
        phase: state.phase === 'replaying' ? 'replaying' : 'joining',
        lastError: null,
      };
    }

    case 'room_state': {
      if (action.generation !== state.generation) {
        return state;
      }
      if (state.roomId !== null && action.snapshot.room.id !== state.roomId) {
        return state;
      }
      const roomId = action.snapshot.room.id;
      const mergedBuffer = mergeBufferedEvents(
        state.bufferedEvents,
        [],
        action.snapshot.lastSequence,
        roomId,
      );
      const drained = drainContiguousBuffer(action.snapshot, mergedBuffer);
      return {
        ...state,
        roomId,
        phase: drained.missingFromSeq !== null ? 'replaying' : 'admitted',
        snapshot: drained.snapshot,
        lastSequence: drained.lastSequence,
        bufferedEvents: drained.bufferedEvents,
        missingFromSeq: drained.missingFromSeq,
        revokedReason: null,
        lastError: null,
      };
    }

    case 'replay_started': {
      if (action.generation !== state.generation) {
        return state;
      }
      return {
        ...state,
        phase: 'replaying',
      };
    }

    case 'room_event': {
      if (action.generation !== state.generation) {
        return state;
      }
      if (!state.roomId || action.event.roomId !== state.roomId) {
        return state;
      }

      // Ephemeral live presence updates (sequence === 0) apply immediately without sequence gating
      if (action.event.kind === 'presence.updated' && action.event.sequence === 0) {
        if (!state.snapshot) {
          return state;
        }
        return {
          ...state,
          snapshot: applyRoomEventToSnapshot(state.snapshot, action.event),
        };
      }

      // If a live event arrives before initial `room_state`, hold it in buffer until admission.
      if (!state.snapshot) {
        const bufferedEvents = mergeBufferedEvents(
          state.bufferedEvents,
          [action.event],
          state.lastSequence,
          state.roomId,
        );
        return {
          ...state,
          bufferedEvents,
        };
      }

      // Ignore duplicate or older events.
      if (action.event.sequence <= state.lastSequence) {
        return state;
      }

      // Out-of-order gap: buffer event and report `missingFromSeq = lastSequence + 1` (B05).
      if (action.event.sequence > state.lastSequence + 1) {
        const bufferedEvents = mergeBufferedEvents(
          state.bufferedEvents,
          [action.event],
          state.lastSequence,
          state.roomId,
        );
        return {
          ...state,
          phase: 'replaying',
          bufferedEvents,
          missingFromSeq: state.lastSequence + 1,
        };
      }

      // Exact next sequence (`lastSequence + 1`): apply immediately and drain any contiguous buffer.
      const applied = applyRoomEventToSnapshot(state.snapshot, action.event);
      const drained = drainContiguousBuffer(applied, state.bufferedEvents);
      return {
        ...state,
        phase: drained.missingFromSeq !== null ? 'replaying' : 'admitted',
        snapshot: drained.snapshot,
        lastSequence: drained.lastSequence,
        bufferedEvents: drained.bufferedEvents,
        missingFromSeq: drained.missingFromSeq,
      };
    }

    case 'replay_events': {
      if (action.generation !== state.generation) {
        return state;
      }
      if (!state.roomId) {
        return state;
      }
      const merged = mergeBufferedEvents(
        state.bufferedEvents,
        action.events,
        state.lastSequence,
        state.roomId,
      );
      if (!state.snapshot) {
        return {
          ...state,
          bufferedEvents: merged,
        };
      }
      const drained = drainContiguousBuffer(state.snapshot, merged);
      return {
        ...state,
        phase: drained.missingFromSeq !== null ? 'replaying' : 'admitted',
        snapshot: drained.snapshot,
        lastSequence: drained.lastSequence,
        bufferedEvents: drained.bufferedEvents,
        missingFromSeq: drained.missingFromSeq,
      };
    }

    case 'socket_closed': {
      if (action.generation !== state.generation) {
        return state;
      }
      const nonRetryable =
        action.code !== undefined && NON_RETRYABLE_WS_CLOSE_CODES.has(action.code);
      return {
        ...state,
        phase: nonRetryable ? 'disconnected' : 'reconnecting',
        lastError:
          action.reason ??
          (action.code !== undefined ? `Connection closed (${action.code}).` : state.lastError),
      };
    }

    case 'revoked': {
      if (action.generation !== state.generation) {
        return state;
      }
      if (state.roomId && action.roomId !== state.roomId) {
        return state;
      }
      return {
        ...state,
        phase: 'disconnected',
        generation: state.generation + 1,
        bufferedEvents: [],
        missingFromSeq: null,
        revokedReason: action.reason,
        lastError: action.reason,
      };
    }

    case 'disconnect': {
      return {
        ...INITIAL_ROOM_CONNECTION_STATE,
        generation: state.generation + 1,
      };
    }

    default: {
      const _exhaustive: never = action;
      void _exhaustive;
      return state;
    }
  }
}

// ============================================================================
// 4. Outbox State Machine (START-HERE.md §3, A05, A07, A14, B01, B12)
// ============================================================================

export interface OutboxState {
  /** Entries strictly isolated by `${accountId}::${roomId}`. */
  byScope: Record<string, OutboxEntry[]>;
}

export const INITIAL_OUTBOX_STATE: OutboxState = {
  byScope: {},
};

export type OutboxAction =
  | {
      type: 'save_draft';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      input: SendMessageInput;
      now: number;
    }
  | {
      type: 'persist';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      input: SendMessageInput;
      now: number;
    }
  | {
      type: 'mark_pending';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      now: number;
    }
  | {
      type: 'mark_accepted';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      serverMessageId: ID;
      now: number;
    }
  | {
      type: 'mark_failed';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      error: string;
      now: number;
    }
  | {
      type: 'retry';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
      now: number;
    }
  | {
      type: 'remove';
      accountId: ID;
      roomId: ID;
      clientMessageId: ID;
    }
  | {
      type: 'clear_accepted';
      accountId: ID;
      roomId: ID;
    }
  | {
      type: 'clear_account';
      accountId: ID;
    };

export function outboxScopeKey(accountId: ID, roomId: ID): string {
  return `${accountId}::${roomId}`;
}

export function getOutboxForRoom(
  state: OutboxState,
  accountId: ID,
  roomId: ID,
): readonly OutboxEntry[] {
  return state.byScope[outboxScopeKey(accountId, roomId)] ?? [];
}

/**
 * Returns outbox entries eligible for automatic reconnect replay (`persisted` or `pending`).
 * Drafts, accepted messages, and failed messages (requiring explicit manual retry) are excluded.
 */
export function getReplayableOutboxForRoom(
  state: OutboxState,
  accountId: ID,
  roomId: ID,
): OutboxEntry[] {
  return getOutboxForRoom(state, accountId, roomId).filter(
    (entry) => entry.status === 'persisted' || entry.status === 'pending',
  );
}

function withScopeEntries(
  state: OutboxState,
  key: string,
  entries: OutboxEntry[],
): OutboxState {
  if (entries.length === 0) {
    if (!(key in state.byScope)) {
      return state;
    }
    const nextScope = { ...state.byScope };
    delete nextScope[key];
    return { byScope: nextScope };
  }
  return {
    byScope: {
      ...state.byScope,
      [key]: entries,
    },
  };
}

export function outboxReducer(state: OutboxState, action: OutboxAction): OutboxState {
  if (action.type === 'clear_account') {
    const prefix = `${action.accountId}::`;
    const nextScope: Record<string, OutboxEntry[]> = {};
    let changed = false;
    for (const [key, value] of Object.entries(state.byScope)) {
      if (key.startsWith(prefix)) {
        changed = true;
      } else {
        nextScope[key] = value;
      }
    }
    return changed ? { byScope: nextScope } : state;
  }

  const key = outboxScopeKey(action.accountId, action.roomId);
  const current = state.byScope[key] ?? [];

  switch (action.type) {
    case 'save_draft': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx !== -1) {
        // Never overwrite an already persisted/pending/accepted/failed message with a draft update.
        if (current[idx].status !== 'draft') {
          return state;
        }
        const next = [...current];
        next[idx] = {
          ...current[idx],
          input: action.input,
          updatedAt: action.now,
        };
        return withScopeEntries(state, key, next);
      }
      const created: OutboxEntry = {
        clientMessageId: action.clientMessageId,
        accountId: action.accountId,
        roomId: action.roomId,
        input: action.input,
        status: 'draft',
        attempts: 0,
        createdAt: action.now,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, [...current, created]);
    }

    case 'persist': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx !== -1) {
        const existing = current[idx];
        // Deduplicate by clientMessageId: only upgrade `draft` -> `persisted`.
        if (existing.status !== 'draft') {
          return state;
        }
        const next = [...current];
        next[idx] = {
          ...existing,
          input: action.input,
          status: 'persisted',
          error: undefined,
          updatedAt: action.now,
        };
        return withScopeEntries(state, key, next);
      }
      const created: OutboxEntry = {
        clientMessageId: action.clientMessageId,
        accountId: action.accountId,
        roomId: action.roomId,
        input: action.input,
        status: 'persisted',
        attempts: 0,
        createdAt: action.now,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, [...current, created]);
    }

    case 'mark_pending': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx === -1) {
        return state;
      }
      const existing = current[idx];
      if (existing.status === 'accepted') {
        return state;
      }
      const next = [...current];
      next[idx] = {
        ...existing,
        status: 'pending',
        attempts: existing.attempts + 1,
        error: undefined,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, next);
    }

    case 'mark_accepted': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx === -1) {
        return state;
      }
      const existing = current[idx];
      if (existing.status === 'accepted' && existing.serverMessageId === action.serverMessageId) {
        return state;
      }
      const next = [...current];
      next[idx] = {
        ...existing,
        status: 'accepted',
        serverMessageId: action.serverMessageId,
        error: undefined,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, next);
    }

    case 'mark_failed': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx === -1) {
        return state;
      }
      const existing = current[idx];
      // A late network error must never regress an accepted message into failed.
      if (existing.status === 'accepted') {
        return state;
      }
      const next = [...current];
      next[idx] = {
        ...existing,
        status: 'failed',
        error: action.error,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, next);
    }

    case 'retry': {
      const idx = current.findIndex((e) => e.clientMessageId === action.clientMessageId);
      if (idx === -1) {
        return state;
      }
      const existing = current[idx];
      if (existing.status !== 'failed') {
        return state;
      }
      const next = [...current];
      next[idx] = {
        ...existing,
        status: 'pending',
        attempts: existing.attempts + 1,
        error: undefined,
        updatedAt: action.now,
      };
      return withScopeEntries(state, key, next);
    }

    case 'remove': {
      const next = current.filter((e) => e.clientMessageId !== action.clientMessageId);
      if (next.length === current.length) {
        return state;
      }
      return withScopeEntries(state, key, next);
    }

    case 'clear_accepted': {
      const next = current.filter((e) => e.status !== 'accepted');
      if (next.length === current.length) {
        return state;
      }
      return withScopeEntries(state, key, next);
    }

    default: {
      const _exhaustive: never = action;
      void _exhaustive;
      return state;
    }
  }
}

// ============================================================================
// 5. Keyboard Approval Guard (SESSIONS.md §5)
// ============================================================================

export const KEYBOARD_VOTE_GUARD_MS = 600;

export interface KeyboardVoteGuardOptions {
  composerFocused: boolean;
  composerText: string;
  proposalShownAt: number;
  lastSentAt: number;
  now: number;
  otherInputFocused?: boolean;
}

/**
 * Prevents accidental keyboard approval right after sending a message or showing a proposal:
 * - Suppressed whenever another text field is focused.
 * - Requires at least 600ms since both `proposalShownAt` and `lastSentAt`.
 * - Requires an empty composer whenever the composer is focused (and rejects non-empty text).
 */
export function canVoteWithKeyboard(opts: KeyboardVoteGuardOptions): boolean {
  if (opts.otherInputFocused) {
    return false;
  }
  if (opts.composerText.trim().length > 0 && opts.composerFocused) {
    return false;
  }
  if (opts.now - opts.proposalShownAt < KEYBOARD_VOTE_GUARD_MS) {
    return false;
  }
  if (opts.now - opts.lastSentAt < KEYBOARD_VOTE_GUARD_MS) {
    return false;
  }
  return true;
}

// ============================================================================
// 6. Fuzzy File Path Matcher for Quick Open (⌘P)
// ============================================================================

export interface FuzzyPathMatch {
  score: number;
  positions: number[];
}

function isPathSeparator(ch: string): boolean {
  return ch === '/' || ch === '\\';
}

function isWordBoundarySeparator(ch: string): boolean {
  return ch === '/' || ch === '\\' || ch === '-' || ch === '_' || ch === '.' || ch === ' ';
}

function isLowerAscii(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isUpperAscii(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isDigitAscii(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Fuzzy path matcher for Quick Open (`⌘P`):
 * - Requires every character of `query` (trimmed) to match in order (case-insensitive).
 * - Ranks optimal alignment using dynamic programming favoring:
 *   filename start, basename matches, separator boundaries, camelCase transitions,
 *   and contiguous runs, while penalizing gaps and excess path length.
 */
export function fuzzyMatchPath(query: string, filePath: string): FuzzyPathMatch | null {
  const q = query.trim();
  if (q.length === 0) {
    return { score: 0, positions: [] };
  }
  if (q.length > filePath.length) {
    return null;
  }

  const qLower = q.toLowerCase();
  const pLower = filePath.toLowerCase();
  const qLen = qLower.length;
  const pLen = pLower.length;

  // Fast O(pLen) ordered subsequence check before running DP.
  let scanQ = 0;
  for (let j = 0; j < pLen && scanQ < qLen; j++) {
    if (pLower[j] === qLower[scanQ]) {
      scanQ++;
    }
  }
  if (scanQ < qLen) {
    return null;
  }

  // Locate filename start index (character immediately after last path separator).
  let basenameStart = 0;
  for (let j = pLen - 1; j >= 0; j--) {
    if (isPathSeparator(filePath[j])) {
      basenameStart = j + 1;
      break;
    }
  }

  // Precompute per-position intrinsic bonuses.
  const posBonus = new Int32Array(pLen);
  for (let j = 0; j < pLen; j++) {
    let bonus = 100;
    if (j === basenameStart) {
      bonus += 250;
    } else if (j > basenameStart) {
      bonus += 100;
    }

    if (j === 0 || isWordBoundarySeparator(filePath[j - 1])) {
      bonus += 180;
    } else {
      const prevCode = filePath.charCodeAt(j - 1);
      const currCode = filePath.charCodeAt(j);
      if (
        (isLowerAscii(prevCode) && isUpperAscii(currCode)) ||
        (!isDigitAscii(prevCode) && isDigitAscii(currCode))
      ) {
        bonus += 150;
      }
    }

    posBonus[j] = bonus;
  }

  // Guard against pathological ultra-long inputs with greedy boundary-aware fallback.
  if (qLen * pLen > 50_000) {
    const positions: number[] = [];
    let score = 0;
    let prev = -1;
    let start = 0;
    for (let i = 0; i < qLen; i++) {
      let matched = -1;
      for (let j = start; j < pLen; j++) {
        if (pLower[j] === qLower[i]) {
          matched = j;
          break;
        }
      }
      if (matched === -1) return null;
      positions.push(matched);
      score += posBonus[matched] + (q[i] === filePath[matched] ? 10 : 0);
      if (prev !== -1) {
        if (matched === prev + 1) {
          score += matched >= basenameStart ? 200 : 160;
        } else {
          score -= Math.min(matched - prev - 1, 15) * 8;
        }
      }
      prev = matched;
      start = matched + 1;
    }
    return { score: score - (pLen - qLen), positions };
  }

  // DP tables:
  // `dpMatch[i * pLen + j]` = best score when `q[i]` matches at exact position `j`.
  // `parent[i * pLen + j]`  = position `k < j` where `q[i - 1]` matched for optimal `dpMatch[i][j]`.
  const NEG_INF = -1_000_000_000;
  const dpMatch = new Int32Array(qLen * pLen);
  const parent = new Int32Array(qLen * pLen);
  dpMatch.fill(NEG_INF);
  parent.fill(-1);

  for (let j = 0; j < pLen; j++) {
    if (pLower[j] === qLower[0]) {
      const exactCase = q[0] === filePath[j] ? 10 : 0;
      dpMatch[j] = posBonus[j] + exactCase;
    }
  }

  for (let i = 1; i < qLen; i++) {
    const rowOffset = i * pLen;
    const prevRowOffset = (i - 1) * pLen;

    for (let j = i; j < pLen; j++) {
      if (pLower[j] !== qLower[i]) {
        continue;
      }

      const charScore = posBonus[j] + (q[i] === filePath[j] ? 10 : 0);
      let bestScore = NEG_INF;
      let bestPrev = -1;

      for (let k = i - 1; k < j; k++) {
        const prevScore = dpMatch[prevRowOffset + k];
        if (prevScore === NEG_INF) continue;

        let transition: number;
        if (k === j - 1) {
          transition = j >= basenameStart ? 200 : 160;
        } else {
          transition = -Math.min(j - k - 1, 15) * 8;
        }

        const candidate = prevScore + transition + charScore;
        if (candidate > bestScore) {
          bestScore = candidate;
          bestPrev = k;
        }
      }

      dpMatch[rowOffset + j] = bestScore;
      parent[rowOffset + j] = bestPrev;
    }
  }

  // Pick best ending position in final row.
  const lastRowOffset = (qLen - 1) * pLen;
  let bestEndPos = -1;
  let bestFinalScore = NEG_INF;
  for (let j = qLen - 1; j < pLen; j++) {
    const s = dpMatch[lastRowOffset + j];
    if (s > bestFinalScore) {
      bestFinalScore = s;
      bestEndPos = j;
    }
  }

  if (bestEndPos === -1 || bestFinalScore === NEG_INF) {
    return null;
  }

  const positions = new Array<number>(qLen);
  let cursor = bestEndPos;
  for (let i = qLen - 1; i >= 0; i--) {
    positions[i] = cursor;
    cursor = parent[i * pLen + cursor];
  }

  // Subtle tie-breaker favoring tighter / shorter paths.
  const finalScore = bestFinalScore - (pLen - qLen);
  return { score: finalScore, positions };
}
