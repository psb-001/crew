import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { API_ROUTES } from '../shared/api-contract';
import type { ServerWsFrame } from '../shared/api-contract';
import type {
  AgentConfig,
  Assignment,
  EditProposal,
  HostLease,
  ID,
  ProjectDecision,
  ProposalStatus,
  Room,
  RoomEvent,
  RoomMessage,
  RoomSnapshot,
  Team,
  ProviderKind,
} from '../shared/contracts';
import type { HostRoomStatus } from '../shared/ipc';
import { AgentRunner } from './agent-runner';
import type { ProposalOutcome } from './agent-runner';
import { LeaseClient } from './lease-client';
import {
  ProviderConfigError,
  createRealProviderAdapter,
  isBaseUrlOriginBound,
  isCliProvider,
  parseTrustedBaseUrlOrigin,
} from './providers';
import type { ProviderAdapter } from './providers';

export interface ProviderCredentials {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

export interface StartRoomHostInput {
  roomId: ID;
  projectId: ID;
  checkoutPath: string;
  authToken: string;
}

export interface HostRuntimeOptions {
  serviceUrl: string;
  wsUrl?: string;
  hostId?: ID;
  getProviderSecret?: (
    provider: ProviderKind,
  ) => Promise<ProviderCredentials | null | undefined> | ProviderCredentials | null | undefined;
  adapterFactory?: (
    agent: AgentConfig,
    context: { checkoutPath: string; room: Room },
  ) => Promise<ProviderAdapter> | ProviderAdapter;
  leaseTtlMs?: number;
  leaseRenewIntervalMs?: number;
  maxStepsPerAssignment?: number;
  proposalApprovedSettleMs?: number;
  proposalCommandSettleMs?: number;
  onStatusChange?: (status: HostRoomStatus) => void;
  onError?: (roomId: ID, error: Error) => void;
}

interface RoomHostSession {
  roomId: ID;
  projectId: ID;
  checkoutPath: string;
  authToken: string;
  leaseClient: LeaseClient;
  running: boolean;
  stopping: boolean;
  lastError?: string;
  ws: WebSocket | null;
  wsPingTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectDelayMs: number;
  lastSequence: number;
  snapshotLastSequence: number;
  seenEventIds: Set<ID>;
  room: Room | null;
  roomPolicyEpoch: number;
  messages: Map<ID, RoomMessage>;
  agents: Map<ID, AgentConfig>;
  hasMemberList: boolean;
  activeAgentMemberIds: Set<ID>;
  agentAccessSince: Map<ID, number>;
  agentMemberTokens: Map<ID, string>;
  agentAdapterKeys: Map<ID, string>;
  resolvedDefaultModels: Map<ProviderKind, string>;
  teams: Map<ID, Team>;
  decisions: Map<ID, ProjectDecision>;
  activeRunners: Map<ID, AgentRunner>;
  cliSessionIds: Map<string, string>;
  persistentAdapters: Map<string, ProviderAdapter>;
  pendingDisposals: Set<Promise<void>>;
  dispatchedAttempts: Set<ID>;
  claimInFlight: boolean;
  claimPending: boolean;
}

const TERMINAL_WS_CLOSE_CODES = new Set([4001, 4002, 4003, 4409]);

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function deriveWsUrl(serviceUrl: string, explicitWsUrl?: string): string {
  if (explicitWsUrl?.trim()) {
    const clean = stripTrailingSlash(explicitWsUrl.trim());
    return clean.endsWith('/ws') ? clean : `${clean}/ws`;
  }
  const clean = stripTrailingSlash(serviceUrl);
  const wsBase = clean.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export class HostRuntime {
  private readonly serviceUrl: string;
  private readonly wsUrl: string;
  private readonly hostId: ID;
  private readonly options: HostRuntimeOptions;
  private readonly sessions = new Map<ID, RoomHostSession>();

  constructor(options: HostRuntimeOptions) {
    this.serviceUrl = stripTrailingSlash(options.serviceUrl);
    this.wsUrl = deriveWsUrl(this.serviceUrl, options.wsUrl);
    this.hostId = options.hostId ?? `host-${randomUUID()}`;
    this.options = options;
  }

  async startForRoom(input: StartRoomHostInput): Promise<HostRoomStatus> {
    const existing = this.sessions.get(input.roomId);
    if (
      existing &&
      existing.running &&
      !existing.stopping &&
      existing.leaseClient.active &&
      existing.checkoutPath === input.checkoutPath
    ) {
      existing.authToken = input.authToken;
      existing.leaseClient.updateAuthToken(input.authToken);
      void this.claimAndDispatch(existing);
      return this.buildStatus(existing);
    }

    if (existing) {
      await this.stopForRoom(input.roomId);
    }

    const leaseClient = new LeaseClient({
      serviceUrl: this.serviceUrl,
      authToken: input.authToken,
      roomId: input.roomId,
      hostId: this.hostId,
      ttlMs: this.options.leaseTtlMs,
      renewIntervalMs: this.options.leaseRenewIntervalMs,
      onLeaseLost: (reason) => {
        this.handleLeaseLost(input.roomId, reason);
      },
    });

    const session: RoomHostSession = {
      roomId: input.roomId,
      projectId: input.projectId,
      checkoutPath: input.checkoutPath,
      authToken: input.authToken,
      leaseClient,
      running: false,
      stopping: false,
      ws: null,
      wsPingTimer: null,
      reconnectTimer: null,
      reconnectDelayMs: 2_000,
      lastSequence: 0,
      snapshotLastSequence: 0,
      seenEventIds: new Set(),
      room: null,
      roomPolicyEpoch: 0,
      messages: new Map(),
      agents: new Map(),
      hasMemberList: false,
      activeAgentMemberIds: new Set(),
      agentAccessSince: new Map(),
      agentMemberTokens: new Map(),
      agentAdapterKeys: new Map(),
      resolvedDefaultModels: new Map(),
      teams: new Map(),
      decisions: new Map(),
      activeRunners: new Map(),
      cliSessionIds: new Map(),
      persistentAdapters: new Map(),
      pendingDisposals: new Set(),
      dispatchedAttempts: new Set(),
      claimInFlight: false,
      claimPending: false,
    };

    this.sessions.set(input.roomId, session);

    try {
      await leaseClient.acquire();
      if (session.stopping || this.sessions.get(input.roomId) !== session) {
        await leaseClient.release().catch(() => undefined);
        return this.buildStatus(session);
      }

      await this.fetchRoomSnapshot(session);
      if (session.stopping || this.sessions.get(input.roomId) !== session) {
        await leaseClient.release().catch(() => undefined);
        return this.buildStatus(session);
      }

      session.running = true;
      session.lastError = undefined;
      this.connectWebSocket(session);
      this.emitStatus(session);

      // Immediately claim any already-queued assignments without waiting for next WS message.
      void this.claimAndDispatch(session);
      return this.buildStatus(session);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      session.running = false;
      session.lastError = error.message;
      await leaseClient.release().catch(() => undefined);
      if (this.sessions.get(input.roomId) === session) {
        this.emitStatus(session);
      }
      this.options.onError?.(input.roomId, error);
      throw error;
    }
  }

  async stopForRoom(roomId: ID): Promise<{ ok: boolean }> {
    const session = this.sessions.get(roomId);
    if (!session) {
      return { ok: true };
    }

    session.stopping = true;
    session.running = false;
    this.clearSessionTimers(session);
    this.closeWebSocket(session);

    // Stop active runners before releasing lease so they can settle cleanly if lease is still active.
    const runners = [...session.activeRunners.values()];
    if (runners.length > 0) {
      const stopPromises = runners.map((runner) => {
        if (session.leaseClient.active) {
          return runner.stop(runner.attemptId).catch(() => undefined);
        }
        runner.abortForLeaseLoss('Host stopped');
        return Promise.resolve();
      });
      await raceWithTimeout(Promise.allSettled(stopPromises), 2_500);
      session.activeRunners.clear();
    }

    // Timeout exceeds terminateChildProcessAndWait's 2,250ms SIGTERM->SIGKILL ceiling.
    await raceWithTimeout(this.disposePersistentAdapters(session), 3_000);

    await session.leaseClient.release().catch(() => undefined);
    this.emitStatus(session);
    if (this.sessions.get(roomId) === session) {
      this.sessions.delete(roomId);
    }
    return { ok: true };
  }

  getStatus(roomId: ID): HostRoomStatus {
    const session = this.sessions.get(roomId);
    if (!session) {
      return {
        roomId,
        running: false,
        activeAssignments: 0,
      };
    }
    return this.buildStatus(session);
  }

  listStatuses(): HostRoomStatus[] {
    return [...this.sessions.values()].map((s) => this.buildStatus(s));
  }

  async stopAssignment(
    roomId: ID,
    assignmentId: ID,
    attemptId: ID,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.sessions.get(roomId);
    if (!session) {
      return { ok: false, error: 'Room host is not active for this room.' };
    }
    const runner = session.activeRunners.get(assignmentId);
    if (!runner) {
      return { ok: false, error: 'Assignment is not actively running on this host.' };
    }
    if (runner.attemptId !== attemptId) {
      return { ok: false, error: 'Attempt ID does not match the active run.' };
    }
    const stopped = await runner.stop(attemptId);
    return stopped
      ? { ok: true }
      : { ok: false, error: 'Assignment is already stopping or finished.' };
  }

  async steerAssignment(
    roomId: ID,
    assignmentId: ID,
    text: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.sessions.get(roomId);
    if (!session) {
      return { ok: false, error: 'Room host is not active for this room.' };
    }
    const runner = session.activeRunners.get(assignmentId);
    if (!runner) {
      return { ok: false, error: 'Assignment is not actively running on this host.' };
    }
    return runner.steer(text);
  }

  async stopAll(): Promise<void> {
    const roomIds = [...this.sessions.keys()];
    await Promise.allSettled(roomIds.map((id) => this.stopForRoom(id)));
  }

  // ============================================================================
  // WebSocket Connection & Live Room Event Handling
  // ============================================================================

  private connectWebSocket(session: RoomHostSession): void {
    if (session.stopping || !session.leaseClient.active) return;

    this.closeWebSocket(session);

    const url = `${this.wsUrl}?token=${encodeURIComponent(
      session.authToken,
    )}&roomId=${encodeURIComponent(session.roomId)}&since=${session.lastSequence}`;

    const ws = new WebSocket(url);
    session.ws = ws;

    ws.on('open', () => {
      if (session.ws !== ws || session.stopping) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
        return;
      }
      session.reconnectDelayMs = 2_000;
      this.sendWsFrame(ws, { type: 'presence', status: 'online' });
      this.startWsPing(session, ws);
      void this.claimAndDispatch(session);
    });

    ws.on('message', (data) => {
      if (session.ws !== ws || session.stopping) return;
      const text = typeof data === 'string' ? data : data.toString('utf8');
      let frame: ServerWsFrame;
      try {
        frame = JSON.parse(text) as ServerWsFrame;
      } catch {
        return;
      }
      this.handleWsFrame(session, frame);
    });

    ws.on('close', (code, reasonBuf) => {
      if (session.ws !== ws) return;
      session.ws = null;
      this.clearWsPing(session);
      if (session.stopping) return;

      const reason = reasonBuf?.toString('utf8') || `WebSocket closed (${code})`;
      if (TERMINAL_WS_CLOSE_CODES.has(code)) {
        session.leaseClient.markLost(`Room connection terminated (${code}): ${reason}`);
        return;
      }

      this.scheduleReconnect(session);
    });

    ws.on('error', (err) => {
      if (session.ws !== ws || session.stopping) return;
      this.options.onError?.(session.roomId, err);
    });
  }

  private handleWsFrame(session: RoomHostSession, frame: ServerWsFrame): void {
    switch (frame.type) {
      case 'room_state':
        this.applySnapshot(session, frame.snapshot);
        void this.claimAndDispatch(session);
        break;

      case 'replay_events':
        for (const evt of frame.events) {
          // Skip historical replayed events already reflected in the freshly applied room_state snapshot
          // so old member.revoked events never wipe a re-invited agent after applySnapshot.
          if (evt.sequence <= session.snapshotLastSequence) {
            session.seenEventIds.add(evt.eventId);
            if (session.seenEventIds.size > 2_000) {
              const oldest = session.seenEventIds.values().next().value;
              if (oldest) session.seenEventIds.delete(oldest);
            }
            continue;
          }
          this.handleRoomEvent(session, evt);
        }
        if (frame.lastSequence > session.lastSequence) {
          session.lastSequence = frame.lastSequence;
        }
        break;

      case 'room_event':
        this.handleRoomEvent(session, frame.event);
        break;

      case 'revoked':
        session.leaseClient.markLost(frame.reason || 'Room access revoked');
        break;

      case 'pong':
      case 'error':
        break;
    }
  }

  private handleRoomEvent(session: RoomHostSession, event: RoomEvent): void {
    if (event.roomId !== session.roomId) return;
    if (session.seenEventIds.has(event.eventId)) return;
    session.seenEventIds.add(event.eventId);
    if (session.seenEventIds.size > 2_000) {
      const oldest = session.seenEventIds.values().next().value;
      if (oldest) session.seenEventIds.delete(oldest);
    }
    if (event.sequence > session.lastSequence) {
      session.lastSequence = event.sequence;
    }

    const payload = isRecord(event.payload) ? event.payload : {};

    switch (event.kind) {
      case 'message.accepted': {
        const msg = this.extractMessage(payload);
        if (msg) {
          session.messages.set(msg.id, msg);
        }
        // Only trigger assignment claims when lease is active; ordinary discussion replies
        // NEVER resolve open questions (that only happens on 'request.resolved').
        void this.claimAndDispatch(session);
        break;
      }

      case 'request.resolved': {
        const req = isRecord(payload.request) ? payload.request : payload;
        const requestId =
          (typeof req.id === 'string' ? req.id : undefined) ??
          (typeof payload.requestId === 'string' ? payload.requestId : undefined);
        const messageObj = isRecord(payload.message) ? payload.message : null;
        const answerText =
          (typeof req.answerText === 'string' ? req.answerText : undefined) ??
          (typeof payload.answerText === 'string' ? payload.answerText : undefined) ??
          (messageObj && typeof messageObj.text === 'string' ? messageObj.text : '');

        if (requestId) {
          for (const runner of session.activeRunners.values()) {
            if (runner.resolveQuestion(requestId, answerText)) {
              break;
            }
          }
        }
        break;
      }

      case 'proposal.decided':
      case 'proposal.applied':
      case 'proposal.stale': {
        const outcome = this.extractProposalOutcome(event.kind, payload);
        if (outcome) {
          for (const runner of session.activeRunners.values()) {
            if (runner.resolveProposal(outcome.proposalId, outcome)) {
              break;
            }
          }
        }
        break;
      }

      case 'member.changed': {
        const nextAgentMembers = new Map<
          ID,
          { token: string; accessSinceSequence?: number }
        >();
        let isFullMemberList = false;

        if (Array.isArray(payload.members)) {
          isFullMemberList = true;
          for (const rawMember of payload.members) {
            if (!isRecord(rawMember)) continue;
            if (
              rawMember.participantKind === 'agent' &&
              typeof rawMember.participantId === 'string'
            ) {
              const joinedAt =
                typeof rawMember.joinedAt === 'number' ? rawMember.joinedAt : 0;
              const accessRevision =
                typeof rawMember.accessRevision === 'number' ? rawMember.accessRevision : 0;
              nextAgentMembers.set(rawMember.participantId, {
                token: `${joinedAt}:${accessRevision}`,
                accessSinceSequence:
                  typeof rawMember.accessSinceSequence === 'number'
                    ? rawMember.accessSinceSequence
                    : undefined,
              });
            }
          }
        } else {
          const single = isRecord(payload.member) ? payload.member : payload;
          if (
            single.participantKind === 'agent' &&
            typeof single.participantId === 'string'
          ) {
            const joinedAt = typeof single.joinedAt === 'number' ? single.joinedAt : 0;
            const accessRevision =
              typeof single.accessRevision === 'number' ? single.accessRevision : 0;
            nextAgentMembers.set(single.participantId, {
              token: `${joinedAt}:${accessRevision}`,
              accessSinceSequence:
                typeof single.accessSinceSequence === 'number'
                  ? single.accessSinceSequence
                  : undefined,
            });
          }
        }

        let agentMembershipMutated = false;

        if (isFullMemberList) {
          session.hasMemberList = true;
          const previouslyTracked = new Set<ID>([
            ...session.activeAgentMemberIds,
            ...session.agentMemberTokens.keys(),
            ...session.agentAccessSince.keys(),
            ...[...session.activeRunners.values()].map((r) => r.agentId),
          ]);
          for (const agentId of previouslyTracked) {
            if (!nextAgentMembers.has(agentId)) {
              agentMembershipMutated = true;
              session.activeAgentMemberIds.delete(agentId);
              session.agentAccessSince.delete(agentId);
              session.agentMemberTokens.delete(agentId);
              session.agentAdapterKeys.delete(agentId);
              void this.abortAgentRunners(
                session,
                agentId,
                `Agent ${agentId} removed from room membership`,
              );
              void this.disposeAgentPersistentAdapters(session, agentId);
            }
          }
        }

        for (const [agentId, memberInfo] of nextAgentMembers.entries()) {
          const wasMember = session.activeAgentMemberIds.has(agentId);
          const prevToken = session.agentMemberTokens.get(agentId);
          const prevSince = session.agentAccessSince.get(agentId);
          const tokenChanged = prevToken !== undefined && prevToken !== memberInfo.token;
          const sinceAdvanced =
            prevSince !== undefined &&
            memberInfo.accessSinceSequence !== undefined &&
            memberInfo.accessSinceSequence > prevSince;

          if (!wasMember) {
            agentMembershipMutated = true;
          }

          if (tokenChanged || sinceAdvanced) {
            agentMembershipMutated = true;
            void this.abortAgentRunners(
              session,
              agentId,
              `Agent ${agentId} membership revised`,
            );
            void this.disposeAgentPersistentAdapters(session, agentId);
          }

          session.activeAgentMemberIds.add(agentId);
          session.agentMemberTokens.set(agentId, memberInfo.token);
          if (memberInfo.accessSinceSequence !== undefined) {
            session.agentAccessSince.set(agentId, memberInfo.accessSinceSequence);
          }
        }

        if (session.room && event.createdAt > session.room.updatedAt) {
          session.room = { ...session.room, updatedAt: event.createdAt };
        }

        if (agentMembershipMutated) {
          void this.claimAndDispatch(session);
        }
        break;
      }

      case 'member.revoked': {
        const memberObj = isRecord(payload.member) ? payload.member : payload;
        const revokedId =
          (typeof memberObj.participantId === 'string' ? memberObj.participantId : undefined) ??
          (typeof payload.participantId === 'string' ? payload.participantId : undefined) ??
          (typeof payload.agentId === 'string' ? payload.agentId : undefined) ??
          (typeof payload.accountId === 'string' ? payload.accountId : undefined);

        if (revokedId) {
          session.activeAgentMemberIds.delete(revokedId);
          session.agentAccessSince.delete(revokedId);
          session.agentMemberTokens.delete(revokedId);
          session.agentAdapterKeys.delete(revokedId);
          // Always abort active runners BEFORE disposing persistent adapters.
          void this.abortAgentRunners(
            session,
            revokedId,
            `Agent ${revokedId} membership revoked`,
          );
          // Clear cached CLI sessions and dispose persistent adapters for revoked agents (B13 isolation).
          void this.disposeAgentPersistentAdapters(session, revokedId);
        }
        break;
      }

      case 'lease.updated': {
        const leaseObj = (isRecord(payload.lease) ? payload.lease : payload) as Partial<HostLease>;
        if (
          leaseObj.status === 'revoked' ||
          (typeof leaseObj.generation === 'number' &&
            leaseObj.generation > session.leaseClient.generation) ||
          (typeof leaseObj.hostId === 'string' &&
            leaseObj.hostId !== session.leaseClient.hostId &&
            leaseObj.status === 'active')
        ) {
          session.leaseClient.markLost(
            `Host lease superseded (holder=${leaseObj.hostId ?? 'unknown'}, generation=${leaseObj.generation ?? 'unknown'})`,
          );
        }
        break;
      }

      case 'room.updated': {
        const roomObj = isRecord(payload.room) ? payload.room : payload;
        if (typeof roomObj.id === 'string' && typeof roomObj.planOnly === 'boolean') {
          const prevRoom = session.room;
          const updatedRoom = roomObj as unknown as Room;
          session.room = updatedRoom;
          this.applyRoomPolicyTransition(session, prevRoom, updatedRoom);
        }
        break;
      }

      case 'agent.updated': {
        if (payload.deleted === true || typeof payload.deletedAgentId === 'string') {
          const deletedId =
            typeof payload.deletedAgentId === 'string'
              ? payload.deletedAgentId
              : typeof payload.agentId === 'string'
                ? payload.agentId
                : isRecord(payload.agent) && typeof payload.agent.id === 'string'
                  ? payload.agent.id
                  : undefined;
          if (deletedId) {
            session.agents.delete(deletedId);
            session.activeAgentMemberIds.delete(deletedId);
            session.agentAccessSince.delete(deletedId);
            session.agentMemberTokens.delete(deletedId);
            session.agentAdapterKeys.delete(deletedId);
            void this.abortAgentRunners(session, deletedId, `Agent ${deletedId} deleted`);
            void this.disposeAgentPersistentAdapters(session, deletedId);
          }
          break;
        }
        const agentObj = isRecord(payload.agent) ? payload.agent : payload;
        if (typeof agentObj.id === 'string' && typeof agentObj.provider === 'string') {
          const updatedAgent = agentObj as unknown as AgentConfig;
          session.agents.set(updatedAgent.id, updatedAgent);
          if (updatedAgent.active === false) {
            session.agentAdapterKeys.delete(updatedAgent.id);
            void this.abortAgentRunners(
              session,
              updatedAgent.id,
              `Agent ${updatedAgent.id} deactivated`,
            );
            void this.disposeAgentPersistentAdapters(session, updatedAgent.id);
            break;
          }
          const prevKey = session.agentAdapterKeys.get(updatedAgent.id);
          const expectedKey = this.makeAdapterKey(session, updatedAgent);
          const keyChanged =
            (prevKey !== undefined && prevKey !== expectedKey) ||
            this.hasStaleAgentAdapterKeys(session, updatedAgent.id, expectedKey);
          session.agentAdapterKeys.set(updatedAgent.id, expectedKey);
          if (keyChanged) {
            void this.abortAgentRunners(
              session,
              updatedAgent.id,
              `Agent ${updatedAgent.id} configuration updated`,
            );
            void this.disposeAgentPersistentAdapters(session, updatedAgent.id, expectedKey);
          }
        }
        break;
      }

      case 'team.updated': {
        if (payload.deleted === true || typeof payload.deletedTeamId === 'string') {
          const deletedId =
            typeof payload.deletedTeamId === 'string'
              ? payload.deletedTeamId
              : typeof payload.teamId === 'string'
                ? payload.teamId
                : isRecord(payload.team) && typeof payload.team.id === 'string'
                  ? payload.team.id
                  : undefined;
          if (deletedId) session.teams.delete(deletedId);
          break;
        }
        const teamObj = isRecord(payload.team) ? payload.team : payload;
        if (typeof teamObj.id === 'string' && Array.isArray(teamObj.memberAgentIds)) {
          session.teams.set(teamObj.id, teamObj as unknown as Team);
        }
        break;
      }

      case 'decision.updated': {
        if (payload.deleted === true || typeof payload.deletedDecisionId === 'string') {
          const deletedId =
            typeof payload.deletedDecisionId === 'string'
              ? payload.deletedDecisionId
              : typeof payload.decisionId === 'string'
                ? payload.decisionId
                : isRecord(payload.decision) && typeof payload.decision.id === 'string'
                  ? payload.decision.id
                  : undefined;
          if (deletedId) session.decisions.delete(deletedId);
          break;
        }
        const decObj = isRecord(payload.decision) ? payload.decision : payload;
        if (typeof decObj.id === 'string' && typeof decObj.title === 'string') {
          if (decObj.deleted === true) {
            session.decisions.delete(decObj.id);
          } else {
            session.decisions.set(decObj.id, decObj as unknown as ProjectDecision);
          }
        }
        break;
      }

      default:
        break;
    }
  }

  // ============================================================================
  // Assignment Claiming & Independent AgentRunner Dispatch
  // ============================================================================

  private async claimAndDispatch(session: RoomHostSession): Promise<void> {
    if (session.stopping || !session.running || !session.leaseClient.active) {
      return;
    }
    if (session.claimInFlight) {
      session.claimPending = true;
      return;
    }

    session.claimInFlight = true;
    try {
      do {
        session.claimPending = false;
        if (session.stopping || !session.leaseClient.active) break;

        const generation = session.leaseClient.generation;
        const claimed = await this.servicePost<{
          assignments?: Assignment[];
          messages?: RoomMessage[];
          agents?: AgentConfig[];
          accessSinceByAgent?: Record<ID, number>;
        }>(session, API_ROUTES.roomClaimAssignments(session.roomId), {
          hostId: session.leaseClient.hostId,
          generation,
        });

        for (const msg of claimed.messages ?? []) {
          session.messages.set(msg.id, msg);
        }
        for (const agent of claimed.agents ?? []) {
          session.agents.set(agent.id, agent);
        }
        let accessWindowAdvanced = false;
        const claimedSinceEntries: Array<[ID, number]> = [];
        if (claimed.accessSinceByAgent && typeof claimed.accessSinceByAgent === 'object') {
          for (const [agentId, sinceSeq] of Object.entries(claimed.accessSinceByAgent)) {
            if (typeof sinceSeq === 'number') {
              claimedSinceEntries.push([agentId, sinceSeq]);
              const prevSince = session.agentAccessSince.get(agentId);
              if (prevSince !== undefined && sinceSeq > prevSince) {
                // B13 isolation: access window advanced (revoked & re-invited).
                // Abort active runners BEFORE disposing persistent adapters; defer updating
                // session.agentAccessSince so fetchRoomSnapshot -> applySnapshot sees the advance too.
                accessWindowAdvanced = true;
                void this.abortAgentRunners(
                  session,
                  agentId,
                  `Agent ${agentId} access window advanced`,
                );
                void this.disposeAgentPersistentAdapters(session, agentId);
              }
            }
          }
        }

        const assignments = claimed.assignments ?? [];
        if (assignments.length === 0) {
          if (accessWindowAdvanced) {
            await this.fetchRoomSnapshot(session).catch(() => undefined);
          }
          for (const [agentId, sinceSeq] of claimedSinceEntries) {
            const existingSince = session.agentAccessSince.get(agentId);
            if (existingSince === undefined || sinceSeq > existingSince) {
              session.agentAccessSince.set(agentId, sinceSeq);
            }
          }
          continue;
        }

        // Ensure room snapshot is loaded if any referenced agent/message/room is missing,
        // if an inline-invited agent isn't in activeAgentMemberIds yet, or if an agent's
        // access window advanced (so applySnapshot reconciles tokens & accessSince).
        const needsRefresh =
          !session.room ||
          accessWindowAdvanced ||
          assignments.some(
            (a) =>
              !session.messages.has(a.messageId) ||
              !session.agents.has(a.agentId) ||
              (session.hasMemberList && !session.activeAgentMemberIds.has(a.agentId)),
          );
        if (needsRefresh) {
          await this.fetchRoomSnapshot(session).catch(() => undefined);
        }

        for (const [agentId, sinceSeq] of claimedSinceEntries) {
          const existingSince = session.agentAccessSince.get(agentId);
          if (existingSince === undefined || sinceSeq > existingSince) {
            session.agentAccessSince.set(agentId, sinceSeq);
          }
        }

        for (const assignment of assignments) {
          if (session.stopping || !session.leaseClient.active) break;
          if (
            session.activeRunners.has(assignment.id) ||
            session.dispatchedAttempts.has(assignment.attemptId)
          ) {
            continue;
          }
          session.dispatchedAttempts.add(assignment.attemptId);
          if (session.dispatchedAttempts.size > 2_000) {
            const oldest = session.dispatchedAttempts.values().next().value;
            if (oldest) session.dispatchedAttempts.delete(oldest);
          }

          const claimedSinceSeq = claimed.accessSinceByAgent?.[assignment.agentId];
          // Spawn each agent assignment concurrently and independently!
          void this.launchRunnerForAssignment(session, assignment, claimedSinceSeq);
        }
      } while (session.claimPending && !session.stopping && session.leaseClient.active);
    } catch (err) {
      if (!session.stopping && session.leaseClient.active) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.options.onError?.(session.roomId, error);
      }
    } finally {
      session.claimInFlight = false;
    }
  }

  private async launchRunnerForAssignment(
    session: RoomHostSession,
    assignment: Assignment,
    claimedAccessSince?: number,
  ): Promise<void> {
    if (session.stopping || !session.leaseClient.active) return;

    const room = session.room;
    const agent = session.agents.get(assignment.agentId);
    const triggerMessage = session.messages.get(assignment.messageId);

    if (!room || !agent || !triggerMessage) {
      await this.failAssignmentDirectly(
        session,
        assignment,
        `Cannot execute assignment ${assignment.id}: missing ${!room ? 'room' : !agent ? 'agent config' : 'trigger message'} context.`,
      );
      return;
    }

    if (!this.isAgentActiveRoomMember(session, agent.id)) {
      return;
    }

    const launchMemberToken = session.agentMemberTokens.get(agent.id);

    // Resolve effective model (including CLI defaultModel from Settings when agent.model is empty)
    // BEFORE computing adapterKey so changing defaultModel immediately invalidates warm adapters.
    const resolvedModel = await this.resolveEffectiveModel(agent);
    if (!agent.model?.trim()) {
      session.resolvedDefaultModels.set(agent.provider, resolvedModel);
    }

    if (
      session.stopping ||
      !session.leaseClient.active ||
      !this.isAgentActiveRoomMember(session, agent.id)
    ) {
      return;
    }

    const currentAgent = session.agents.get(agent.id);
    const currentRoom = session.room;
    if (!currentAgent || !currentAgent.active || !currentRoom) {
      return;
    }

    const effectiveModel = currentAgent.model?.trim()
      ? currentAgent.model.trim()
      : resolvedModel;
    const adapterKey = this.makeAdapterKey(session, currentAgent, effectiveModel);

    // If effective model (e.g. saved CLI defaultModel) or config changed, abort stale runners and
    // dispose superseded persistent adapters before proceeding.
    const prevKey = session.agentAdapterKeys.get(currentAgent.id);
    if (
      (prevKey !== undefined && prevKey !== adapterKey) ||
      this.hasStaleAgentAdapterKeys(session, currentAgent.id, adapterKey)
    ) {
      void this.abortAgentRunners(
        session,
        currentAgent.id,
        `Agent ${currentAgent.id} adapter configuration changed`,
      );
      void this.disposeAgentPersistentAdapters(session, currentAgent.id, adapterKey);
    }
    session.agentAdapterKeys.set(currentAgent.id, adapterKey);

    let adapter = session.persistentAdapters.get(adapterKey);
    let createdNewAdapter = false;
    if (!adapter) {
      try {
        adapter = await this.resolveAdapter(
          currentAgent,
          {
            checkoutPath: session.checkoutPath,
            room: currentRoom,
          },
          effectiveModel,
        );
        createdNewAdapter = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.failAssignmentDirectly(session, assignment, message);
        return;
      }

      const postResolveAgent = session.agents.get(currentAgent.id);
      const postResolveExpectedKey = postResolveAgent
        ? this.makeAdapterKey(session, postResolveAgent)
        : undefined;
      const memberTokenChanged =
        launchMemberToken !== undefined &&
        session.agentMemberTokens.get(currentAgent.id) !== launchMemberToken;
      const keyMismatch =
        !postResolveAgent ||
        postResolveExpectedKey !== adapterKey ||
        session.agentAdapterKeys.get(currentAgent.id) !== adapterKey;

      if (
        session.stopping ||
        !session.leaseClient.active ||
        !this.isAgentActiveRoomMember(session, currentAgent.id) ||
        memberTokenChanged ||
        keyMismatch
      ) {
        if (createdNewAdapter && session.persistentAdapters.get(adapterKey) !== adapter) {
          await this.disposeSingleAdapter(session, adapter);
        }
        return;
      }

      if (adapter.nativeHarness && typeof adapter.dispose === 'function') {
        const existingPersistent = session.persistentAdapters.get(adapterKey);
        if (existingPersistent) {
          await this.disposeSingleAdapter(session, adapter);
          adapter = existingPersistent;
        } else {
          if (this.hasStaleAgentAdapterKeys(session, currentAgent.id, adapterKey)) {
            void this.abortAgentRunners(
              session,
              currentAgent.id,
              `Agent ${currentAgent.id} adapter superseded`,
            );
          }
          void this.disposeAgentPersistentAdapters(session, currentAgent.id, adapterKey);
          session.persistentAdapters.set(adapterKey, adapter);
        }
      }
    }

    const finalRoom = session.room;
    const finalAgent = session.agents.get(currentAgent.id);
    const finalMemberTokenChanged =
      launchMemberToken !== undefined &&
      session.agentMemberTokens.get(currentAgent.id) !== launchMemberToken;
    if (
      session.stopping ||
      !session.leaseClient.active ||
      !finalRoom ||
      !finalAgent ||
      !this.isAgentActiveRoomMember(session, finalAgent.id) ||
      finalMemberTokenChanged ||
      session.agentAdapterKeys.get(finalAgent.id) !== adapterKey
    ) {
      return;
    }

    const accessSinceSequence =
      typeof claimedAccessSince === 'number'
        ? claimedAccessSince
        : (session.agentAccessSince.get(assignment.agentId) ?? 0);
    const allowedMessages = [...session.messages.values()].filter(
      (m) => m.sequence > accessSinceSequence,
    );

    const existingCliSessionId = session.cliSessionIds.get(adapterKey);
    const runnerPolicyEpoch = session.roomPolicyEpoch;

    const runner = new AgentRunner({
      serviceUrl: this.serviceUrl,
      authToken: session.authToken,
      leaseClient: session.leaseClient,
      room: finalRoom,
      checkoutPath: session.checkoutPath,
      assignment,
      triggerMessage,
      agent: finalAgent,
      adapter,
      cliSessionId: existingCliSessionId,
      getCliSessionId: () => {
        if (
          session.stopping ||
          session.agentAdapterKeys.get(finalAgent.id) !== adapterKey ||
          !this.isAgentActiveRoomMember(session, finalAgent.id)
        ) {
          return undefined;
        }
        return session.cliSessionIds.get(adapterKey);
      },
      onCliSessionId: (sessionId) => {
        const trimmed = sessionId.trim();
        if (!trimmed || session.stopping) return;
        if (session.agentAdapterKeys.get(finalAgent.id) !== adapterKey) return;
        if (!this.isAgentActiveRoomMember(session, finalAgent.id)) return;
        if (
          launchMemberToken !== undefined &&
          session.agentMemberTokens.get(finalAgent.id) !== launchMemberToken
        ) {
          return;
        }
        if (session.roomPolicyEpoch !== runnerPolicyEpoch) return;
        session.cliSessionIds.set(adapterKey, trimmed);
      },
      onCliSessionInvalidated: (failedSessionId) => {
        if (!failedSessionId || session.cliSessionIds.get(adapterKey) === failedSessionId) {
          session.cliSessionIds.delete(adapterKey);
        }
      },
      recentMessages: allowedMessages,
      accessSinceSequence,
      teams: [...session.teams.values()],
      decisions: [...session.decisions.values()],
      maxSteps: this.options.maxStepsPerAssignment,
      proposalApprovedSettleMs: this.options.proposalApprovedSettleMs,
      proposalCommandSettleMs: this.options.proposalCommandSettleMs,
      onFinished: (finishedAssignmentId) => {
        if (session.activeRunners.get(finishedAssignmentId) === runner) {
          session.activeRunners.delete(finishedAssignmentId);
          this.emitStatus(session);
        }
      },
    });

    session.activeRunners.set(assignment.id, runner);
    this.emitStatus(session);

    try {
      await runner.start();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.options.onError?.(session.roomId, error);
    }
  }

  private async resolveEffectiveModel(agent: AgentConfig): Promise<string> {
    const explicit = agent.model?.trim() || '';
    if (explicit) return explicit;
    if (this.options.getProviderSecret) {
      try {
        const meta = await this.options.getProviderSecret(agent.provider);
        return meta?.defaultModel?.trim() || '';
      } catch {
        return '';
      }
    }
    return '';
  }

  private getCachedEffectiveModel(session: RoomHostSession, agent: AgentConfig): string {
    const explicit = agent.model?.trim() || '';
    if (explicit) return explicit;
    return session.resolvedDefaultModels.get(agent.provider) ?? '';
  }

  private async resolveAdapter(
    agent: AgentConfig,
    context: { checkoutPath: string; room: Room },
    preResolvedModel?: string,
  ): Promise<ProviderAdapter> {
    if (this.options.adapterFactory) {
      return await this.options.adapterFactory(agent, context);
    }

    if (isCliProvider(agent.provider)) {
      let resolvedModel =
        preResolvedModel !== undefined ? preResolvedModel.trim() : (agent.model?.trim() || '');
      if (!resolvedModel && preResolvedModel === undefined && this.options.getProviderSecret) {
        const meta = await this.options.getProviderSecret(agent.provider);
        resolvedModel = meta?.defaultModel?.trim() || '';
      }
      return createRealProviderAdapter({
        provider: agent.provider,
        model: resolvedModel,
        effort: agent.effort,
        cwd: context.checkoutPath,
      });
    }

    const creds = this.options.getProviderSecret
      ? await this.options.getProviderSecret(agent.provider)
      : null;

    const requestedBaseUrl = agent.baseUrl?.trim();
    const savedBaseUrl = creds?.baseUrl?.trim();
    if (requestedBaseUrl) {
      const requestedOrigin = parseTrustedBaseUrlOrigin(requestedBaseUrl);
      if (!requestedOrigin) {
        throw new ProviderConfigError(
          agent.provider,
          `Invalid baseUrl configured for ${agent.provider}: must be a valid http(s) URL without embedded credentials.`,
        );
      }
      if (creds?.apiKey && !isBaseUrlOriginBound(agent.provider, requestedBaseUrl, savedBaseUrl)) {
        throw new ProviderConfigError(
          agent.provider,
          `Refused to send stored API key for ${agent.provider} to untrusted baseUrl origin (${requestedOrigin}). Configure the endpoint in Settings → Providers on this host.`,
        );
      }
    }

    return createRealProviderAdapter({
      provider: agent.provider,
      apiKey: creds?.apiKey,
      baseUrl: requestedBaseUrl || savedBaseUrl,
      model: agent.model || creds?.defaultModel || '',
      effort: agent.effort,
      cwd: context.checkoutPath,
    });
  }

  private makeAdapterKey(
    session: RoomHostSession,
    agent: AgentConfig,
    effectiveModel?: string,
  ): string {
    const modelKey = (
      effectiveModel !== undefined ? effectiveModel : this.getCachedEffectiveModel(session, agent)
    ).trim();
    return `${agent.id}:${agent.provider}:${modelKey}:${agent.effort}:${agent.version}:${session.checkoutPath}`;
  }

  private isAgentActiveRoomMember(session: RoomHostSession, agentId: ID): boolean {
    const agent = session.agents.get(agentId);
    if (!agent || !agent.active) return false;
    if (session.hasMemberList && !session.activeAgentMemberIds.has(agentId)) {
      return false;
    }
    return true;
  }

  private hasStaleAgentAdapterKeys(
    session: RoomHostSession,
    agentId: ID,
    expectedKey: string,
  ): boolean {
    const prefix = `${agentId}:`;
    for (const key of session.persistentAdapters.keys()) {
      if (key.startsWith(prefix) && key !== expectedKey) return true;
    }
    for (const key of session.cliSessionIds.keys()) {
      if (key.startsWith(prefix) && key !== expectedKey) return true;
    }
    return false;
  }

  private abortAgentRunners(
    session: RoomHostSession,
    agentId: ID,
    reason: string,
  ): Promise<void> {
    const runners: AgentRunner[] = [];
    for (const runner of session.activeRunners.values()) {
      if (runner.agentId === agentId) {
        runners.push(runner);
      }
    }
    if (runners.length === 0) return Promise.resolve();
    return Promise.allSettled(
      runners.map((runner) => runner.abortForRevocation(reason)),
    ).then(() => undefined);
  }

  private applyRoomPolicyTransition(
    session: RoomHostSession,
    prevRoom: Room | null,
    nextRoom: Room,
  ): void {
    const planOnlyChanged = prevRoom !== null && prevRoom.planOnly !== nextRoom.planOnly;
    const planOnlyTightened = prevRoom !== null && !prevRoom.planOnly && nextRoom.planOnly;
    const approvalTightened =
      prevRoom !== null &&
      prevRoom.approvalPolicy === 'auto' &&
      nextRoom.approvalPolicy !== 'auto';

    if (planOnlyChanged || approvalTightened) {
      session.roomPolicyEpoch += 1;
      session.cliSessionIds.clear();
    }

    for (const runner of session.activeRunners.values()) {
      runner.updateRoom(nextRoom);
    }

    if (planOnlyTightened || approvalTightened) {
      const cliAgentIds = new Set<ID>();
      for (const runner of session.activeRunners.values()) {
        if (runner.isNativeCliRunner) {
          cliAgentIds.add(runner.agentId);
          void runner.abortForRevocation('Room policy tightened');
        }
      }
      for (const key of session.persistentAdapters.keys()) {
        const idx = key.indexOf(':');
        if (idx > 0) cliAgentIds.add(key.slice(0, idx));
      }
      for (const agentId of cliAgentIds) {
        void this.disposeAgentPersistentAdapters(session, agentId);
      }
    }
  }

  private trackDisposal(session: RoomHostSession, promise: Promise<void>): Promise<void> {
    const tracked = promise.catch(() => undefined).finally(() => {
      session.pendingDisposals.delete(tracked);
    });
    session.pendingDisposals.add(tracked);
    return tracked;
  }

  private disposeSingleAdapter(session: RoomHostSession, adapter: ProviderAdapter): Promise<void> {
    if (typeof adapter.dispose !== 'function') {
      return Promise.resolve();
    }
    return this.trackDisposal(
      session,
      Promise.resolve().then(() => adapter.dispose?.()),
    );
  }

  private disposePersistentAdapters(session: RoomHostSession): Promise<void> {
    const adapters = [...session.persistentAdapters.values()];
    session.persistentAdapters.clear();
    session.cliSessionIds.clear();
    const disposals: Promise<void>[] = [];
    for (const adapter of adapters) {
      if (typeof adapter.dispose === 'function') {
        disposals.push(this.disposeSingleAdapter(session, adapter));
      }
    }
    // Include any already-in-flight disposals (e.g. triggered earlier by handleLeaseLost or revocations).
    const allPending = new Set<Promise<void>>([...session.pendingDisposals, ...disposals]);
    if (allPending.size === 0) return Promise.resolve();
    return Promise.allSettled([...allPending]).then(() => undefined);
  }

  private disposeAgentPersistentAdapters(
    session: RoomHostSession,
    agentId: ID,
    keepKey?: string,
  ): Promise<void> {
    const prefix = `${agentId}:`;
    for (const key of [...session.cliSessionIds.keys()]) {
      if (key.startsWith(prefix) && key !== keepKey) {
        session.cliSessionIds.delete(key);
      }
    }
    const disposals: Promise<void>[] = [];
    for (const [key, adapter] of [...session.persistentAdapters.entries()]) {
      if (key.startsWith(prefix) && key !== keepKey) {
        session.persistentAdapters.delete(key);
        if (typeof adapter.dispose === 'function') {
          disposals.push(this.disposeSingleAdapter(session, adapter));
        }
      }
    }
    if (disposals.length === 0) return Promise.resolve();
    return Promise.allSettled(disposals).then(() => undefined);
  }

  private async failAssignmentDirectly(
    session: RoomHostSession,
    assignment: Assignment,
    errorMessage: string,
  ): Promise<void> {
    if (!session.leaseClient.active) return;
    try {
      await this.servicePost(session, API_ROUTES.assignmentActivity(assignment.id), {
        id: randomUUID(),
        kind: 'error',
        label: 'Provider configuration error',
        detail: errorMessage,
        status: 'error',
        timestamp: Date.now(),
      });
    } catch {
      // Ignore activity reporting failures
    }
    try {
      await this.serviceRequest(
        session,
        API_ROUTES.assignmentUpdate(assignment.id),
        'PATCH',
        {
          attemptId: assignment.attemptId,
          status: 'failed',
          lastStep: 'Provider unavailable',
          error: errorMessage,
        },
      );
    } catch {
      // Ignore patch failures
    }
  }

  // ============================================================================
  // Lease Loss, Snapshot & Utility Helpers
  // ============================================================================

  private handleLeaseLost(roomId: ID, reason: string): void {
    const session = this.sessions.get(roomId);
    if (!session) return;

    session.running = false;
    session.stopping = true;
    session.lastError = reason;
    this.clearSessionTimers(session);
    this.closeWebSocket(session);

    for (const runner of session.activeRunners.values()) {
      runner.abortForLeaseLoss(reason);
    }
    session.activeRunners.clear();
    void this.disposePersistentAdapters(session);

    this.emitStatus(session);
    this.options.onError?.(roomId, new Error(reason));
  }

  private async fetchRoomSnapshot(session: RoomHostSession): Promise<void> {
    const res = await this.serviceRequest<{ snapshot: RoomSnapshot }>(
      session,
      API_ROUTES.roomById(session.roomId),
      'GET',
    );
    if (res.snapshot) {
      if (this.options.getProviderSecret && Array.isArray(res.snapshot.agents)) {
        const cliProviders = new Set<ProviderKind>();
        for (const a of res.snapshot.agents) {
          if (!a.model?.trim() && isCliProvider(a.provider)) {
            cliProviders.add(a.provider);
          }
        }
        for (const provider of cliProviders) {
          try {
            const meta = await this.options.getProviderSecret(provider);
            session.resolvedDefaultModels.set(provider, meta?.defaultModel?.trim() || '');
          } catch {
            // Keep prior cached default model on transient store error
          }
        }
      }
      if (session.stopping || this.sessions.get(session.roomId) !== session) {
        return;
      }
      this.applySnapshot(session, res.snapshot);
    }
  }

  private applySnapshot(session: RoomHostSession, snapshot: RoomSnapshot): void {
    const prevRoom = session.room;
    session.room = snapshot.room;
    this.applyRoomPolicyTransition(session, prevRoom, snapshot.room);

    if (snapshot.lastSequence > session.snapshotLastSequence) {
      session.snapshotLastSequence = snapshot.lastSequence;
    }
    if (snapshot.lastSequence > session.lastSequence) {
      session.lastSequence = snapshot.lastSequence;
    }
    for (const m of snapshot.messages ?? []) {
      session.messages.set(m.id, m);
    }
    session.agents.clear();
    for (const a of snapshot.agents ?? []) {
      session.agents.set(a.id, a);
    }
    session.teams.clear();
    for (const t of snapshot.teams ?? []) {
      session.teams.set(t.id, t);
    }
    session.decisions.clear();
    for (const d of snapshot.decisions ?? []) {
      session.decisions.set(d.id, d);
    }

    // Reconcile any question answers or proposal decisions reflected in the snapshot
    // (since replay_events skips events with sequence <= snapshotLastSequence).
    for (const req of snapshot.openRequests ?? []) {
      if (req.state === 'resolved') {
        for (const runner of session.activeRunners.values()) {
          if (runner.resolveQuestion(req.id, req.answerText ?? '')) {
            break;
          }
        }
      }
    }
    for (const prop of snapshot.proposals ?? []) {
      if (prop.status !== 'proposed') {
        const outcome: ProposalOutcome = {
          proposalId: prop.id,
          status: prop.status,
          operationId: prop.operationId,
          rejectionReason: prop.rejectionReason,
          commandOutput: prop.commandOutput,
          commandExitCode: prop.commandExitCode,
          diskConflictContent: prop.diskConflictContent,
        };
        for (const runner of session.activeRunners.values()) {
          if (runner.resolveProposal(prop.id, outcome)) {
            break;
          }
        }
      }
    }

    // Reconcile cached persistent adapters, CLI sessions, and B13 revocation boundaries
    // across WS reconnects when member.revoked or agent.updated events may have been missed.
    const hasMemberList = Array.isArray(snapshot.members);
    const activeAgentMembers = new Map<
      ID,
      { token: string; accessSinceSequence?: number }
    >();
    if (hasMemberList) {
      session.hasMemberList = true;
      session.activeAgentMemberIds.clear();
      for (const m of snapshot.members) {
        if (m.participantKind === 'agent') {
          session.activeAgentMemberIds.add(m.participantId);
          activeAgentMembers.set(m.participantId, {
            token: `${m.joinedAt}:${m.accessRevision}`,
            accessSinceSequence:
              typeof m.accessSinceSequence === 'number' ? m.accessSinceSequence : undefined,
          });
        }
      }
    }

    const trackedAgentIds = new Set<ID>();
    for (const key of session.persistentAdapters.keys()) {
      const idx = key.indexOf(':');
      if (idx > 0) trackedAgentIds.add(key.slice(0, idx));
    }
    for (const key of session.cliSessionIds.keys()) {
      const idx = key.indexOf(':');
      if (idx > 0) trackedAgentIds.add(key.slice(0, idx));
    }
    for (const id of session.agentAdapterKeys.keys()) trackedAgentIds.add(id);
    for (const id of session.agentAccessSince.keys()) trackedAgentIds.add(id);
    for (const id of session.agentMemberTokens.keys()) trackedAgentIds.add(id);
    for (const runner of session.activeRunners.values()) trackedAgentIds.add(runner.agentId);
    for (const id of activeAgentMembers.keys()) trackedAgentIds.add(id);

    for (const agentId of trackedAgentIds) {
      const agent = session.agents.get(agentId);
      const memberInfo = hasMemberList ? activeAgentMembers.get(agentId) : undefined;
      const revokedOrDeleted = !agent || (hasMemberList && !memberInfo);

      if (revokedOrDeleted) {
        session.activeAgentMemberIds.delete(agentId);
        session.agentAccessSince.delete(agentId);
        session.agentMemberTokens.delete(agentId);
        session.agentAdapterKeys.delete(agentId);
        void this.abortAgentRunners(
          session,
          agentId,
          `Agent ${agentId} no longer active in room snapshot`,
        );
        void this.disposeAgentPersistentAdapters(session, agentId);
        continue;
      }

      if (memberInfo) {
        const prevToken = session.agentMemberTokens.get(agentId);
        const prevSince = session.agentAccessSince.get(agentId);
        const tokenChanged = prevToken !== undefined && prevToken !== memberInfo.token;
        const sinceAdvanced =
          prevSince !== undefined &&
          memberInfo.accessSinceSequence !== undefined &&
          memberInfo.accessSinceSequence > prevSince;

        if (tokenChanged || sinceAdvanced) {
          void this.abortAgentRunners(
            session,
            agentId,
            `Agent ${agentId} membership revised in room snapshot`,
          );
          void this.disposeAgentPersistentAdapters(session, agentId);
        }

        session.agentMemberTokens.set(agentId, memberInfo.token);
        if (memberInfo.accessSinceSequence !== undefined) {
          session.agentAccessSince.set(agentId, memberInfo.accessSinceSequence);
        }
      }

      if (!agent.active) {
        session.agentAdapterKeys.delete(agentId);
        void this.abortAgentRunners(
          session,
          agentId,
          `Agent ${agentId} deactivated in room snapshot`,
        );
        void this.disposeAgentPersistentAdapters(session, agentId);
        continue;
      }

      const prevKey = session.agentAdapterKeys.get(agentId);
      const expectedKey = this.makeAdapterKey(session, agent);
      const keyChanged =
        (prevKey !== undefined && prevKey !== expectedKey) ||
        this.hasStaleAgentAdapterKeys(session, agentId, expectedKey);
      session.agentAdapterKeys.set(agentId, expectedKey);
      if (keyChanged) {
        void this.abortAgentRunners(
          session,
          agentId,
          `Agent ${agentId} configuration changed in room snapshot`,
        );
        void this.disposeAgentPersistentAdapters(session, agentId, expectedKey);
      }
    }
  }

  private extractMessage(payload: Record<string, unknown>): RoomMessage | null {
    const candidate = isRecord(payload.message) ? payload.message : payload;
    if (typeof candidate.id === 'string' && typeof candidate.text === 'string') {
      return candidate as unknown as RoomMessage;
    }
    return null;
  }

  private extractProposalOutcome(
    kind: 'proposal.decided' | 'proposal.applied' | 'proposal.stale',
    payload: Record<string, unknown>,
  ): ProposalOutcome | null {
    const prop = (isRecord(payload.proposal) ? payload.proposal : payload) as Partial<EditProposal> &
      Record<string, unknown>;
    const proposalId =
      (typeof prop.id === 'string' ? prop.id : undefined) ??
      (typeof payload.proposalId === 'string' ? payload.proposalId : undefined);
    if (!proposalId) return null;

    let status: ProposalStatus;
    if (typeof prop.status === 'string') {
      status = prop.status as ProposalStatus;
    } else if (kind === 'proposal.applied') {
      status = 'applied';
    } else if (kind === 'proposal.stale') {
      status = 'stale';
    } else if (payload.decision === 'reject') {
      status = 'rejected';
    } else {
      status = 'approved';
    }

    return {
      proposalId,
      status,
      operationId:
        typeof prop.operationId === 'string'
          ? prop.operationId
          : typeof payload.operationId === 'string'
            ? payload.operationId
            : undefined,
      rejectionReason:
        typeof prop.rejectionReason === 'string'
          ? prop.rejectionReason
          : typeof payload.rejectionReason === 'string'
            ? payload.rejectionReason
            : undefined,
      commandOutput:
        typeof prop.commandOutput === 'string'
          ? prop.commandOutput
          : typeof payload.commandOutput === 'string'
            ? payload.commandOutput
            : undefined,
      commandExitCode:
        typeof prop.commandExitCode === 'number' || prop.commandExitCode === null
          ? prop.commandExitCode
          : typeof payload.commandExitCode === 'number' || payload.commandExitCode === null
            ? payload.commandExitCode
            : undefined,
      diskConflictContent:
        typeof prop.diskConflictContent === 'string'
          ? prop.diskConflictContent
          : typeof payload.diskConflictContent === 'string'
            ? payload.diskConflictContent
            : undefined,
    };
  }

  private startWsPing(session: RoomHostSession, ws: WebSocket): void {
    this.clearWsPing(session);
    session.wsPingTimer = setInterval(() => {
      if (session.ws === ws && ws.readyState === WebSocket.OPEN) {
        this.sendWsFrame(ws, { type: 'ping' });
      }
    }, 15_000);
    session.wsPingTimer.unref?.();
  }

  private clearWsPing(session: RoomHostSession): void {
    if (session.wsPingTimer) {
      clearInterval(session.wsPingTimer);
      session.wsPingTimer = null;
    }
  }

  private scheduleReconnect(session: RoomHostSession): void {
    if (session.stopping || !session.leaseClient.active) return;
    if (session.reconnectTimer) return;

    const jitter = 0.8 + Math.random() * 0.4;
    const waitMs = Math.round(session.reconnectDelayMs * jitter);
    session.reconnectDelayMs = Math.min(30_000, session.reconnectDelayMs * 2);

    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      if (!session.stopping && session.leaseClient.active) {
        this.connectWebSocket(session);
      }
    }, waitMs);
    session.reconnectTimer.unref?.();
  }

  private clearSessionTimers(session: RoomHostSession): void {
    this.clearWsPing(session);
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
  }

  private closeWebSocket(session: RoomHostSession): void {
    const ws = session.ws;
    if (!ws) return;
    session.ws = null;
    ws.removeAllListeners();
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // Ignore
    }
  }

  private sendWsFrame(ws: WebSocket, frame: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        // Ignore transient send error
      }
    }
  }

  private buildStatus(session: RoomHostSession): HostRoomStatus {
    return {
      roomId: session.roomId,
      running: session.running && session.leaseClient.active,
      hostId: session.leaseClient.hostId,
      generation: session.leaseClient.generation || undefined,
      checkoutPath: session.checkoutPath,
      activeAssignments: session.activeRunners.size,
      lastError: session.lastError,
    };
  }

  private emitStatus(session: RoomHostSession): void {
    try {
      this.options.onStatusChange?.(this.buildStatus(session));
    } catch {
      // Ignore status observer errors
    }
  }

  private servicePost<T = unknown>(
    session: RoomHostSession,
    route: string,
    body: unknown,
  ): Promise<T> {
    return this.serviceRequest<T>(session, route, 'POST', body);
  }

  private async serviceRequest<T = unknown>(
    session: RoomHostSession,
    route: string,
    method: 'GET' | 'POST' | 'PATCH',
    body?: unknown,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Host service request timed out')), 15_000);
    try {
      const res = await fetch(`${this.serviceUrl}${route}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${session.authToken}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (res.status === 409) {
        const detail = await res.text().catch(() => '');
        if (/lease|generation|revoked/i.test(detail)) {
          session.leaseClient.markLost(`Service rejected host request (409): ${detail.slice(0, 200)}`);
        }
        throw new Error(`Service ${method} ${route} rejected (409): ${detail.slice(0, 240)}`);
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => res.statusText);
        throw new Error(`Service ${method} ${route} failed (${res.status}): ${detail.slice(0, 240)}`);
      }

      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
