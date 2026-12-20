import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  ActivityEntry,
  ApprovalPolicy,
  AuthProvider,
  ID,
  MemberRole,
  ParticipantKind,
  ProjectSetupState,
  RoomEvent,
  SendMessageInput,
} from '../shared/contracts';
import type {
  AgentMessageRequest,
  AssignmentUpdateRequest,
  ClientWsFrame,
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
  ServerWsFrame,
  UpdateDecisionRequest,
} from '../shared/api-contract';
import {
  CrewStore,
  ServiceError,
  type CrewStoreOptions,
  type MemberRevokedEvent,
} from './store';

export type CrewServerMode = 'embedded' | 'standalone';

export interface StartCrewServerOptions {
  dbPath: string;
  host?: string;
  port?: number;
  storeOptions?: CrewStoreOptions;
  drainIntervalMs?: number;
  allowedOrigins?: string[];
  mode?: CrewServerMode;
  serverToken?: string;
}

export interface CrewServerHandle {
  url: string;
  wsUrl: string;
  port: number;
  store: CrewStore;
  drainOutboxNow: () => number;
  close: () => Promise<void>;
}

interface RoomSocketClient {
  ws: WebSocket;
  accountId: ID;
  displayName: string;
  handle: string;
  roomId: ID;
  status: 'online' | 'away';
  seenEventIds: Set<string>;
}

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB
const LOCAL_ORIGIN_RE =
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '*') return '*';
  if (trimmed === 'null') return 'null';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeAllowedOrigins(origins?: readonly string[]): Set<string> {
  const allowed = new Set<string>();
  if (!origins) return allowed;
  for (const entry of origins) {
    const normalized = normalizeOrigin(entry);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

function resolveSelfHost(listenHost: string): string {
  const trimmed = listenHost.trim();
  if (
    !trimmed ||
    trimmed === '0.0.0.0' ||
    trimmed === '::' ||
    trimmed === '[::]'
  ) {
    return '127.0.0.1';
  }
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins?: Set<string> | readonly string[]
): void {
  const origin = req.headers.origin;
  if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (
    LOCAL_ORIGIN_RE.test(origin) ||
    origin === 'null' ||
    origin === 'file://'
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    const allowedSet =
      allowedOrigins instanceof Set
        ? allowedOrigins
        : normalizeAllowedOrigins(allowedOrigins);
    const hasWildcard = allowedSet.has('*') && !/[\r\n]/.test(origin);
    const normalizedOrigin = normalizeOrigin(origin);
    if (
      hasWildcard ||
      (normalizedOrigin !== null && allowedSet.has(normalizedOrigin))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, PATCH, DELETE, OPTIONS'
  );
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Device-Id'
  );
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(
          new ServiceError(
            413,
            'payload_too_large',
            'Request payload exceeds size limit'
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new ServiceError(400, 'invalid_json', 'Malformed JSON body'));
      }
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ServiceError(400, 'invalid_uri', 'Malformed URI parameter');
  }
}

function sendWsFrame(ws: WebSocket, frame: ServerWsFrame): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function recordSeenEvent(client: RoomSocketClient, eventId: string): boolean {
  if (client.seenEventIds.has(eventId)) {
    return false;
  }
  client.seenEventIds.add(eventId);
  if (client.seenEventIds.size > 4096) {
    const first = client.seenEventIds.values().next().value;
    if (first !== undefined) {
      client.seenEventIds.delete(first);
    }
  }
  return true;
}

export async function startCrewServer(
  options: StartCrewServerOptions
): Promise<CrewServerHandle> {
  const rawHost = options.host ?? '127.0.0.1';
  const listenHost =
    rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1)
      : rawHost;
  const selfHost = resolveSelfHost(listenHost);
  const parseBaseUrl = `http://${selfHost}`;
  const requestedPort = options.port ?? 0;
  const drainIntervalMs = options.drainIntervalMs ?? 250;
  const mode: CrewServerMode = options.mode ?? 'embedded';
  const serverToken = options.serverToken?.trim() || undefined;
  const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);

  const store = new CrewStore(options.dbPath, options.storeOptions);
  const roomClients = new Map<ID, Set<RoomSocketClient>>();
  const wss = new WebSocketServer({ noServer: true });

  function getRoomPresence(
    roomId: ID
  ): Array<{
    accountId: ID;
    displayName: string;
    handle: string;
    status: 'online' | 'away';
  }> {
    const set = roomClients.get(roomId);
    if (!set || set.size === 0) return [];
    const byAccount = new Map<
      ID,
      {
        accountId: ID;
        displayName: string;
        handle: string;
        status: 'online' | 'away';
      }
    >();
    for (const client of set) {
      const existing = byAccount.get(client.accountId);
      if (!existing || client.status === 'online') {
        byAccount.set(client.accountId, {
          accountId: client.accountId,
          displayName: client.displayName,
          handle: client.handle,
          status: client.status,
        });
      }
    }
    return [...byAccount.values()];
  }

  function broadcastPresence(roomId: ID, excludeWs?: WebSocket): void {
    const set = roomClients.get(roomId);
    if (!set || set.size === 0) return;
    const event: RoomEvent = {
      sequence: 0,
      eventId: `pres_${crypto.randomUUID().slice(0, 12)}`,
      roomId,
      kind: 'presence.updated',
      payload: { presence: getRoomPresence(roomId) },
      createdAt: Date.now(),
    };
    for (const client of set) {
      if (excludeWs && client.ws === excludeWs) continue;
      if (!store.isRoomMember(roomId, client.accountId)) continue;
      sendWsFrame(client.ws, { type: 'room_event', event });
    }
  }

  function deliverRoomEvent(event: RoomEvent): void {
    const set = roomClients.get(event.roomId);
    if (set && set.size > 0) {
      for (const client of [...set]) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          set.delete(client);
          continue;
        }
        // Defense in depth: never deliver events to revoked accounts
        if (!store.isRoomMember(event.roomId, client.accountId)) {
          continue;
        }
        if (!recordSeenEvent(client, event.eventId)) {
          continue;
        }
        sendWsFrame(client.ws, { type: 'room_event', event });
      }
    }
  }

  function handleMemberRevoked(rev: MemberRevokedEvent): void {
    if (rev.participantKind !== 'human') return;
    const set = roomClients.get(rev.roomId);
    if (!set || set.size === 0) return;
    for (const client of [...set]) {
      if (client.accountId === rev.participantId) {
        set.delete(client);
        sendWsFrame(client.ws, {
          type: 'revoked',
          roomId: rev.roomId,
          reason: rev.reason,
        });
        try {
          client.ws.close(4003, 'Access revoked');
        } catch {
          // Ignore close errors on already closing sockets
        }
      }
    }
    if (set.size === 0) {
      roomClients.delete(rev.roomId);
    }
  }

  function drainOutboxNow(): number {
    if (!store.db.isOpen) return 0;
    const pending = store.listPendingPublications(100);
    let published = 0;
    for (const pub of pending) {
      try {
        const event: RoomEvent = {
          sequence: pub.sequence,
          eventId: pub.eventId,
          roomId: pub.roomId,
          kind: pub.kind,
          payload: pub.payload,
          createdAt: pub.createdAt,
        };
        deliverRoomEvent(event);
        store.markPublicationPublished(pub.id);
        published += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        store.markPublicationFailed(pub.id, message);
      }
    }
    return published;
  }

  store.on('member_revoked', (rev: MemberRevokedEvent) => {
    handleMemberRevoked(rev);
  });

  store.on('room_event', (event: RoomEvent) => {
    deliverRoomEvent(event);
    try {
      store.markPublicationPublishedByEventId(event.eventId);
    } catch {
      // Drainer will reconcile if marking fails
    }
  });

  const drainTimer = setInterval(() => {
    try {
      drainOutboxNow();
    } catch {
      // Ignore transient errors during shutdown
    }
  }, drainIntervalMs);
  drainTimer.unref?.();

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    applyCorsHeaders(req, res, allowedOrigins);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', parseBaseUrl);
    } catch {
      throw new ServiceError(400, 'invalid_url', 'Malformed request URL');
    }
    const pathname = parsedUrl.pathname;
    const segments = pathname.split('/').filter(Boolean);

    const requireAuth = () => {
      const token = extractBearerToken(req);
      return store.requireSession(token);
    };

    // ------------------------------------------------------------------------
    // Health
    // ------------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'crew',
        mode,
        wsPath: '/ws',
        timestamp: Date.now(),
        requiresPassword: mode === 'standalone',
        requiresServerToken: mode === 'standalone' && Boolean(serverToken),
      });
      return;
    }

    // ------------------------------------------------------------------------
    // Auth & Accounts
    // ------------------------------------------------------------------------
    if (method === 'POST' && pathname === '/api/auth/start') {
      const body = await readJsonBody<{
        provider?: AuthProvider;
        mode?: 'signin' | 'create';
        returnScreen?: 'home' | 'invite' | 'room';
        inviteCode?: string;
        ttlMs?: number;
      }>(req);
      const attempt = store.startLoginAttempt({
        provider: body.provider ?? 'local',
        mode: body.mode ?? 'signin',
        returnScreen: body.returnScreen ?? 'home',
        inviteCode: body.inviteCode,
        ttlMs: body.ttlMs,
      });
      sendJson(res, 201, { attempt });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/cancel') {
      const body = await readJsonBody<{ attemptId: ID }>(req);
      const attempt = store.cancelLoginAttempt(body.attemptId);
      sendJson(res, 200, { attempt });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/complete') {
      const body = await readJsonBody<{
        attemptId: ID;
        handle: string;
        displayName?: string;
        email?: string;
        githubLogin?: string;
        providerSubject?: string;
        password?: string;
        serverToken?: string;
        deviceId?: string;
      }>(req);
      if (
        body.password !== undefined &&
        body.password !== null &&
        typeof body.password !== 'string'
      ) {
        throw new ServiceError(400, 'invalid_password', 'Password must be a string');
      }
      if (
        body.serverToken !== undefined &&
        body.serverToken !== null &&
        typeof body.serverToken !== 'string'
      ) {
        throw new ServiceError(
          400,
          'invalid_server_token',
          'Server token must be a string'
        );
      }
      const session = store.completeLoginAttempt({
        attemptId: body.attemptId,
        handle: body.handle,
        displayName: body.displayName,
        email: body.email,
        githubLogin: body.githubLogin,
        providerSubject: body.providerSubject,
        password: typeof body.password === 'string' ? body.password : undefined,
        serverToken:
          typeof body.serverToken === 'string' ? body.serverToken : undefined,
        requirePassword: mode === 'standalone',
        expectedServerToken: mode === 'standalone' ? serverToken : undefined,
        deviceId:
          body.deviceId ||
          (typeof req.headers['x-device-id'] === 'string'
            ? req.headers['x-device-id']
            : undefined),
      });
      sendJson(res, 200, { session });
      return;
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const session = requireAuth();
      sendJson(res, 200, {
        account: session.account,
        accounts:
          mode === 'standalone' ? [session.account] : store.listAccounts(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/auth/accounts') {
      if (mode === 'standalone') {
        throw new ServiceError(
          403,
          'standalone_auth_restricted',
          'Account listing is disabled on standalone team servers'
        );
      }
      sendJson(res, 200, { accounts: store.listAccounts() });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/switch') {
      if (mode === 'standalone') {
        throw new ServiceError(
          403,
          'standalone_auth_restricted',
          'Passwordless account switching is disabled on standalone team servers. Sign out and sign in with your password.'
        );
      }
      const body = await readJsonBody<{ accountId: ID; deviceId?: string }>(req);
      if (!body.accountId) {
        throw new ServiceError(400, 'invalid_account_id', 'accountId is required');
      }
      const session = store.switchAccount(body.accountId, body.deviceId);
      sendJson(res, 200, { session });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const session = requireAuth();
      const result = store.logoutSession(session.token);
      sendJson(res, 200, result);
      return;
    }

    // ------------------------------------------------------------------------
    // Invitations
    // ------------------------------------------------------------------------
    if (pathname === '/api/invitations') {
      if (method === 'GET') {
        const session = requireAuth();
        sendJson(res, 200, {
          invitations: store.listInvitationsForAccount(session.account.id),
        });
        return;
      }
      if (method === 'POST') {
        const session = requireAuth();
        const body = await readJsonBody<{
          projectId: ID;
          roomId?: ID;
          offeredRole: 'member' | 'observer';
          targetHandle?: string;
          ttlMs?: number;
        }>(req);
        const invitation = store.createInvitation(session.account.id, body);
        sendJson(res, 201, { invitation });
        return;
      }
    }

    if (segments[0] === 'api' && segments[1] === 'invitations') {
      if (segments.length === 4 && segments[3] === 'accept' && method === 'POST') {
        const session = requireAuth();
        const code = decodeSegment(segments[2]);
        const result = store.acceptInvitation(session.account.id, code);
        sendJson(res, 200, result);
        return;
      }
      if (segments.length === 4 && segments[3] === 'revoke' && method === 'POST') {
        const session = requireAuth();
        const id = decodeSegment(segments[2]);
        const invitation = store.revokeInvitation(session.account.id, id);
        sendJson(res, 200, { invitation });
        return;
      }
      if (segments.length === 3 && method === 'GET') {
        const code = decodeSegment(segments[2]);
        const invitation = store.getInvitationByCode(code);
        sendJson(res, 200, { invitation });
        return;
      }
    }

    // ------------------------------------------------------------------------
    // Projects & Project-scoped sub-resources
    // ------------------------------------------------------------------------
    if (pathname === '/api/projects') {
      if (method === 'GET') {
        const session = requireAuth();
        sendJson(res, 200, {
          projects: store.listProjectsForAccount(session.account.id),
        });
        return;
      }
      if (method === 'POST') {
        const session = requireAuth();
        const body = await readJsonBody<CreateProjectRequest>(req);
        const created = store.createProject(session.account.id, body);
        sendJson(res, 201, created);
        return;
      }
    }

    if (segments[0] === 'api' && segments[1] === 'projects' && segments.length >= 3) {
      const projectId = decodeSegment(segments[2]);

      if (segments.length === 3) {
        const session = requireAuth();
        if (method === 'GET') {
          const details = store.getProjectDetails(session.account.id, projectId);
          sendJson(res, 200, details);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<Partial<CreateProjectRequest>>(req);
          const project = store.updateProject(session.account.id, projectId, body);
          sendJson(res, 200, { project });
          return;
        }
        if (method === 'DELETE') {
          const result = store.deleteProject(session.account.id, projectId);
          sendJson(res, 200, result);
          return;
        }
      }

      if (segments.length === 4) {
        const sub = segments[3];
        const session = requireAuth();

        if (sub === 'repair' && method === 'POST') {
          const body = await readJsonBody<{
            rootPath?: string;
            gitRoot?: string;
            defaultBranch?: string;
            remoteOrigin?: string;
            githubRepo?: string;
            setupState: ProjectSetupState;
            setupError?: string | null;
          }>(req);
          const project = store.repairProject(session.account.id, projectId, body);
          sendJson(res, 200, { project });
          return;
        }

        if (sub === 'rooms') {
          if (method === 'GET') {
            sendJson(res, 200, {
              rooms: store.listRoomsForProject(session.account.id, projectId),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<CreateRoomRequest>(req);
            const result = store.createRoom(session.account.id, projectId, body);
            sendJson(res, result.existing ? 200 : 201, result);
            return;
          }
        }

        if (sub === 'teams') {
          if (method === 'GET') {
            sendJson(res, 200, {
              teams: store.listTeams(projectId, session.account.id),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<SaveTeamRequest>(req);
            const team = store.saveTeam(session.account.id, projectId, body);
            sendJson(res, 201, { team });
            return;
          }
        }

        if (sub === 'agents') {
          if (method === 'GET') {
            sendJson(res, 200, {
              agents: store.listAgents(projectId, session.account.id),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<SaveAgentRequest>(req);
            const agent = store.saveAgent(session.account.id, projectId, body);
            sendJson(res, 201, { agent });
            return;
          }
        }

        if (sub === 'decisions') {
          if (method === 'GET') {
            store.assertProjectAccess(session.account.id, projectId);
            sendJson(res, 200, {
              decisions: store.listDecisionsForAccount(session.account.id, projectId),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<CreateDecisionRequest>(req);
            const decision = store.createDecision(session.account.id, projectId, body);
            sendJson(res, 201, { decision });
            return;
          }
        }

        if (sub === 'tasks') {
          if (method === 'GET') {
            sendJson(res, 200, {
              tasks: store.listTasks(session.account.id, projectId),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<CreateTaskRequest>(req);
            const task = store.createTask(session.account.id, projectId, body);
            sendJson(res, 201, { task });
            return;
          }
        }

        if (sub === 'rules') {
          if (method === 'GET') {
            sendJson(res, 200, {
              rules: store.listRules(session.account.id, projectId),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<CreateRuleRequest>(req);
            const rule = store.createRule(session.account.id, projectId, body);
            sendJson(res, 201, { rule });
            return;
          }
        }

        if (sub === 'connectors') {
          if (method === 'GET') {
            sendJson(res, 200, {
              connectors: store.listConnectors(session.account.id, projectId),
            });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<CreateConnectorRequest>(req);
            const connector = store.createConnector(session.account.id, projectId, body);
            sendJson(res, 201, { connector });
            return;
          }
        }
      }
    }

    // ------------------------------------------------------------------------
    // Rooms & Room-scoped sub-resources
    // ------------------------------------------------------------------------
    if (segments[0] === 'api' && segments[1] === 'rooms' && segments.length >= 3) {
      const roomId = decodeSegment(segments[2]);
      const session = requireAuth();

      if (segments.length === 3) {
        if (method === 'GET') {
          const snapshot = store.getRoomSnapshot(session.account.id, roomId);
          snapshot.presence = getRoomPresence(roomId);
          sendJson(res, 200, { snapshot });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<{
            name?: string;
            planOnly?: boolean;
            approvalPolicy?: ApprovalPolicy;
            archived?: boolean;
            branch?: string;
            baseBranch?: string;
            worktreePath?: string;
          }>(req);
          const room = store.updateRoom(session.account.id, roomId, body);
          sendJson(res, 200, { room });
          return;
        }
      }

      if (segments.length === 4) {
        const sub = segments[3];

        if (sub === 'events' && method === 'GET') {
          const sinceParam = parsedUrl.searchParams.get('since');
          const since = sinceParam ? Number(sinceParam) : 0;
          const result = store.getRoomEventsSince(
            session.account.id,
            roomId,
            Number.isFinite(since) ? since : 0
          );
          sendJson(res, 200, result);
          return;
        }

        if (sub === 'members' && method === 'POST') {
          const body = await readJsonBody<{
            participantId: ID;
            participantKind: ParticipantKind;
            role: MemberRole;
            accessSince?: number;
            fullHistory?: boolean;
          }>(req);
          const result = store.addRoomMember(session.account.id, roomId, body);
          sendJson(res, 200, result);
          return;
        }

        if (sub === 'draft') {
          if (method === 'GET') {
            const draft = store.getRoomDraft(session.account.id, roomId);
            sendJson(res, 200, { draft });
            return;
          }
          if (method === 'PUT') {
            const body = await readJsonBody<{
              text?: string;
              selectedAgentIds?: ID[];
              selectedTeams?: Array<{ teamId: ID; revision: number }>;
              replyToMessageId?: ID | null;
              attachments?: Array<{
                id: ID;
                name: string;
                relativePath?: string;
                mimeType: string;
                size: number;
                contentSnippet?: string;
              }>;
            }>(req);
            const draft = store.saveRoomDraft(session.account.id, roomId, body);
            sendJson(res, 200, { draft });
            return;
          }
        }

        if (sub === 'messages' && method === 'POST') {
          const body = await readJsonBody<SendMessageInput>(req);
          const result = store.sendMessage(session.account.id, {
            ...body,
            roomId,
          });
          sendJson(res, result.deduplicated ? 200 : 201, result);
          return;
        }

        if (sub === 'agent-messages' && method === 'POST') {
          const body = await readJsonBody<AgentMessageRequest>(req);
          const message = store.postAgentMessage(roomId, body, session.account.id);
          sendJson(res, 201, { message });
          return;
        }

        if (sub === 'implement-plan' && method === 'POST') {
          const body = await readJsonBody<{
            planKey: string;
            name: string;
            branch: string;
            worktreePath?: string;
            baseBranch?: string;
            planText: string;
            individualAgentIds?: ID[];
            teamSelections?: Array<{ teamId: ID; revision: number }>;
          }>(req);
          const result = store.implementPlan(session.account.id, roomId, body);
          sendJson(res, result.created ? 201 : 200, result);
          return;
        }

        if (sub === 'questions' && method === 'POST') {
          const body = await readJsonBody<OpenQuestionRequest>(req);
          const request = store.openQuestion(roomId, body, session.account.id);
          sendJson(res, 201, { request });
          return;
        }

        if (sub === 'proposals' && method === 'POST') {
          const body = await readJsonBody<CreateProposalRequest>(req);
          const proposal = store.createProposal(roomId, body, session.account.id);
          sendJson(res, 201, { proposal });
          return;
        }

        if (sub === 'lease' && method === 'POST') {
          const body = await readJsonBody<{ hostId: ID; ttlMs?: number }>(req);
          const lease = store.acquireHostLease(
            roomId,
            body.hostId,
            body.ttlMs,
            session.account.id
          );
          sendJson(res, 200, { lease });
          return;
        }

        if (sub === 'claim-assignments' && method === 'POST') {
          const body = await readJsonBody<{ hostId: ID; generation: number }>(req);
          const result = store.claimAssignmentsForHost(
            roomId,
            body.hostId,
            body.generation,
            session.account.id
          );
          sendJson(res, 200, result);
          return;
        }
      }

      if (segments.length === 5) {
        if (segments[3] === 'members' && method === 'DELETE') {
          const participantId = decodeSegment(segments[4]);
          const result = store.removeRoomMember(
            session.account.id,
            roomId,
            participantId
          );
          sendJson(res, 200, result);
          return;
        }

        if (segments[3] === 'lease' && segments[4] === 'renew' && method === 'POST') {
          const body = await readJsonBody<{
            hostId: ID;
            generation: number;
            ttlMs?: number;
          }>(req);
          const lease = store.renewHostLease(
            roomId,
            body.hostId,
            body.generation,
            body.ttlMs,
            session.account.id
          );
          sendJson(res, 200, { lease });
          return;
        }

        if (segments[3] === 'lease' && segments[4] === 'release' && method === 'POST') {
          const body = await readJsonBody<{ hostId: ID; generation: number }>(req);
          const result = store.releaseHostLease(
            roomId,
            body.hostId,
            body.generation,
            session.account.id
          );
          sendJson(res, 200, result);
          return;
        }
      }
    }

    // ------------------------------------------------------------------------
    // Questions
    // ------------------------------------------------------------------------
    if (
      segments[0] === 'api' &&
      segments[1] === 'questions' &&
      segments.length === 4 &&
      segments[3] === 'answer' &&
      method === 'POST'
    ) {
      const session = requireAuth();
      const requestId = decodeSegment(segments[2]);
      const body = await readJsonBody<{
        clientMessageId: ID;
        answerText: string;
      }>(req);
      const result = store.answerQuestion(session.account.id, requestId, body);
      sendJson(res, 200, result);
      return;
    }

    // ------------------------------------------------------------------------
    // Proposals
    // ------------------------------------------------------------------------
    if (
      segments[0] === 'api' &&
      segments[1] === 'proposals' &&
      segments.length === 4 &&
      method === 'POST'
    ) {
      const session = requireAuth();
      const proposalId = decodeSegment(segments[2]);
      if (segments[3] === 'decide') {
        const body = await readJsonBody<{
          decision: 'approve' | 'reject';
          rejectionReason?: string;
        }>(req);
        const result = store.decideProposal(session.account.id, proposalId, body);
        sendJson(res, 200, result);
        return;
      }
      if (segments[3] === 'result') {
        const body = await readJsonBody<ProposalResultRequest>(req);
        const proposal = store.recordProposalResult(
          proposalId,
          body,
          session.account.id
        );
        sendJson(res, 200, { proposal });
        return;
      }
    }

    // ------------------------------------------------------------------------
    // Assignments
    // ------------------------------------------------------------------------
    if (
      segments[0] === 'api' &&
      segments[1] === 'assignments' &&
      segments.length >= 3
    ) {
      const session = requireAuth();
      const assignmentId = decodeSegment(segments[2]);

      if (segments.length === 3 && method === 'PATCH') {
        const body = await readJsonBody<AssignmentUpdateRequest>(req);
        const assignment = store.updateAssignment(
          assignmentId,
          body,
          session.account.id
        );
        sendJson(res, 200, { assignment });
        return;
      }
      if (segments.length === 4 && segments[3] === 'activity' && method === 'POST') {
        const body = await readJsonBody<ActivityEntry & { attemptId?: ID }>(req);
        const assignment = store.appendAssignmentActivity(
          assignmentId,
          body,
          session.account.id
        );
        sendJson(res, 200, { assignment });
        return;
      }
      if (segments.length === 4 && segments[3] === 'stream' && method === 'POST') {
        const body = await readJsonBody<{ attemptId: ID; delta: string }>(req);
        const result = store.emitAssignmentStream(
          assignmentId,
          body,
          session.account.id
        );
        sendJson(res, 200, result);
        return;
      }
    }

    // ------------------------------------------------------------------------
    // Teams, Agents, Decisions, Tasks, Rules, Connectors by ID
    // ------------------------------------------------------------------------
    if (segments[0] === 'api' && segments.length === 3) {
      const resource = segments[1];
      const id = decodeSegment(segments[2]);
      const session = requireAuth();

      if (resource === 'teams') {
        if (method === 'PUT') {
          const body = await readJsonBody<SaveTeamRequest>(req);
          const team = store.updateTeamById(session.account.id, id, body);
          sendJson(res, 200, { team });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteTeam(session.account.id, id));
          return;
        }
      }

      if (resource === 'agents') {
        if (method === 'PUT') {
          const body = await readJsonBody<SaveAgentRequest>(req);
          const agent = store.updateAgentById(session.account.id, id, body);
          sendJson(res, 200, { agent });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteAgent(session.account.id, id));
          return;
        }
      }

      if (resource === 'decisions') {
        if (method === 'PUT') {
          const body = await readJsonBody<UpdateDecisionRequest>(req);
          const decision = store.updateDecision(session.account.id, id, body);
          sendJson(res, 200, { decision });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteDecision(session.account.id, id));
          return;
        }
      }

      if (resource === 'tasks') {
        if (method === 'PATCH') {
          const body = await readJsonBody<Partial<CreateTaskRequest>>(req);
          const task = store.updateTask(session.account.id, id, body);
          sendJson(res, 200, { task });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteTask(session.account.id, id));
          return;
        }
      }

      if (resource === 'rules') {
        if (method === 'PATCH') {
          const body = await readJsonBody<Partial<CreateRuleRequest>>(req);
          const rule = store.updateRule(session.account.id, id, body);
          sendJson(res, 200, { rule });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteRule(session.account.id, id));
          return;
        }
      }

      if (resource === 'connectors') {
        if (method === 'PATCH') {
          const body = await readJsonBody<Partial<CreateConnectorRequest>>(req);
          const connector = store.updateConnector(session.account.id, id, body);
          sendJson(res, 200, { connector });
          return;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, store.deleteConnector(session.account.id, id));
          return;
        }
      }
    }

    sendJson(res, 404, {
      error: `Route not found: ${method} ${pathname}`,
      code: 'not_found',
    });
  }

  const httpServer = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof ServiceError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal server error';
      sendJson(res, 500, {
        error: message,
        code: 'internal_error',
      });
    });
  });

  function rejectUpgrade(socket: Duplex, status: number, text: string): void {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
    );
    socket.destroy();
  }

  httpServer.on('upgrade', (req, socket, head) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', parseBaseUrl);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (parsedUrl.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const token = parsedUrl.searchParams.get('token') ?? '';
    const roomId = parsedUrl.searchParams.get('roomId') ?? '';
    const sinceParam = parsedUrl.searchParams.get('since');

    let session;
    try {
      session = store.requireSession(token);
    } catch (err) {
      const status = err instanceof ServiceError ? err.status : 401;
      rejectUpgrade(socket, status, status === 403 ? 'Forbidden' : 'Unauthorized');
      return;
    }

    if (!roomId || !store.isRoomMember(roomId, session.account.id)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: RoomSocketClient = {
        ws,
        accountId: session.account.id,
        displayName: session.account.displayName,
        handle: session.account.handle,
        roomId,
        status: 'online',
        seenEventIds: new Set<string>(),
      };

      let set = roomClients.get(roomId);
      if (!set) {
        set = new Set<RoomSocketClient>();
        roomClients.set(roomId, set);
      }
      set.add(client);

      try {
        const snapshot = store.getRoomSnapshot(session.account.id, roomId);
        snapshot.presence = getRoomPresence(roomId);
        sendWsFrame(ws, { type: 'room_state', snapshot });

        if (sinceParam !== null && sinceParam.trim() !== '') {
          const since = Number(sinceParam);
          if (Number.isFinite(since) && since >= 0) {
            const replay = store.getRoomEventsSince(
              session.account.id,
              roomId,
              since
            );
            for (const evt of replay.events) {
              recordSeenEvent(client, evt.eventId);
            }
            sendWsFrame(ws, {
              type: 'replay_events',
              events: replay.events,
              lastSequence: replay.lastSequence,
            });
          }
        }

        broadcastPresence(roomId, ws);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Admission failed';
        sendWsFrame(ws, { type: 'error', code: 'admission_failed', message });
        ws.close(4003, 'Admission failed');
        return;
      }

      ws.on('message', (data) => {
        let frame: ClientWsFrame;
        try {
          frame = JSON.parse(data.toString('utf8')) as ClientWsFrame;
        } catch {
          sendWsFrame(ws, {
            type: 'error',
            code: 'invalid_frame',
            message: 'Malformed JSON WebSocket frame',
          });
          return;
        }

        if (frame.type === 'ping') {
          sendWsFrame(ws, { type: 'pong', serverTime: Date.now() });
          return;
        }

        // Re-check room authorization on interactive frames
        if (!store.isRoomMember(roomId, client.accountId)) {
          sendWsFrame(ws, {
            type: 'revoked',
            roomId,
            reason: 'Access to this room was revoked',
          });
          ws.close(4003, 'Access revoked');
          return;
        }

        if (frame.type === 'request_replay') {
          const since = Number.isFinite(frame.since) ? frame.since : 0;
          const replay = store.getRoomEventsSince(client.accountId, roomId, since);
          for (const evt of replay.events) {
            recordSeenEvent(client, evt.eventId);
          }
          sendWsFrame(ws, {
            type: 'replay_events',
            events: replay.events,
            lastSequence: replay.lastSequence,
          });
          return;
        }

        if (frame.type === 'presence') {
          client.status = frame.status === 'away' ? 'away' : 'online';
          broadcastPresence(roomId);
          return;
        }
      });

      ws.on('close', () => {
        const clients = roomClients.get(roomId);
        if (clients) {
          clients.delete(client);
          if (clients.size === 0) {
            roomClients.delete(roomId);
          } else {
            broadcastPresence(roomId);
          }
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, listenHost, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const port = addr.port;
  const url = `http://${selfHost}:${port}`;
  const wsUrl = `ws://${selfHost}:${port}/ws`;

  return {
    url,
    wsUrl,
    port,
    store,
    drainOutboxNow,
    async close(): Promise<void> {
      clearInterval(drainTimer);
      for (const set of roomClients.values()) {
        for (const client of set) {
          try {
            client.ws.close(1001, 'Server shutting down');
          } catch {
            // ignore
          }
        }
      }
      roomClients.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      httpServer.closeIdleConnections?.();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      store.close();
    },
  };
}
