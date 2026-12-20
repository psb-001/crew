import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startCrewServer } from '../dist/service/index.mjs';
import { API_ROUTES } from '../dist/shared/index.mjs';
import {
  ServerConfigStore,
  normalizeRemoteServerUrl,
  probeRemoteCrewServer,
  resolveServerTarget,
} from '../dist/desktop/services.mjs';

async function api(baseUrl, route, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function startAuth(baseUrl, options = {}) {
  return api(baseUrl, API_ROUTES.authStart, {
    method: 'POST',
    body: {
      provider: options.provider ?? 'local',
      mode: options.mode ?? 'create',
      returnScreen: options.returnScreen ?? 'home',
    },
  });
}

async function completeAuth(baseUrl, body) {
  return api(baseUrl, API_ROUTES.authComplete, {
    method: 'POST',
    body,
  });
}

async function createAccount(baseUrl, handle, displayName, options = {}) {
  const start = await startAuth(baseUrl, {
    provider: options.provider ?? 'local',
    mode: 'create',
    returnScreen: 'home',
  });
  assert.equal(start.status, 201, JSON.stringify(start.data));
  const body = {
    attemptId: start.data.attempt.attemptId,
    handle,
    displayName,
  };
  if (options.password !== undefined) body.password = options.password;
  if (options.serverToken !== undefined) body.serverToken = options.serverToken;
  const done = await completeAuth(baseUrl, body);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return done.data.session;
}

async function signInAccount(baseUrl, handle, displayName, options = {}) {
  const start = await startAuth(baseUrl, {
    provider: options.provider ?? 'local',
    mode: 'signin',
    returnScreen: 'home',
  });
  assert.equal(start.status, 201, JSON.stringify(start.data));
  const body = {
    attemptId: start.data.attempt.attemptId,
    handle,
    displayName,
  };
  if (options.password !== undefined) body.password = options.password;
  if (options.serverToken !== undefined) body.serverToken = options.serverToken;
  return completeAuth(baseUrl, body);
}

async function drainCleanups(stack) {
  while (stack.length > 0) {
    const fn = stack.pop();
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
}

describe('Remote multi-user server, server-config store & proposal-result lease hardening', () => {
  const cleanups = [];

  afterEach(async () => {
    await drainCleanups(cleanups);
  });

  it('exposes unauthenticated GET /api/health, enforces allowedOrigins CORS, and supports two-user standalone collaboration', async () => {
    try {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-standalone-test-'));
      cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

      const server = await startCrewServer({
        dbPath: path.join(tmpDir, 'crew.sqlite'),
        host: '127.0.0.1',
        port: 0,
        mode: 'standalone',
        allowedOrigins: ['https://crew.team.example'],
      });
      cleanups.push(() => server.close());

      // 1. Unauthenticated health endpoint
      const health = await api(server.url, API_ROUTES.health);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.service, 'crew');
      assert.equal(health.data.mode, 'standalone');
      assert.equal(health.data.wsPath, '/ws');
      assert.equal(typeof health.data.timestamp, 'number');
      assert.equal(health.data.requiresPassword, true);
      assert.equal(health.data.requiresServerToken, false);

      // 2. CORS allows configured origin + loopback + Electron file:// null, rejects unlisted third-party origin
      const allowedRes = await fetch(`${server.url}/api/health`, {
        headers: { Origin: 'https://crew.team.example' },
      });
      assert.equal(
        allowedRes.headers.get('access-control-allow-origin'),
        'https://crew.team.example',
      );
      assert.match(allowedRes.headers.get('vary') || '', /Origin/i);

      const fileOriginRes = await fetch(`${server.url}/api/health`, {
        headers: { Origin: 'null' },
      });
      assert.equal(fileOriginRes.headers.get('access-control-allow-origin'), 'null');

      const blockedRes = await fetch(`${server.url}/api/health`, {
        headers: { Origin: 'https://evil.attacker.invalid' },
      });
      assert.equal(blockedRes.headers.get('access-control-allow-origin'), null);

      // 3. Real multi-user password-authenticated flow over standalone server: Alice invites Bob -> Bob joins and chats
      const alice = await createAccount(server.url, 'alice', 'Alice', {
        password: 'alice-secret-pass-123',
      });
      const bob = await createAccount(server.url, 'bob', 'Bob', {
        password: 'bob-secret-pass-456',
      });

      const projRes = await api(server.url, API_ROUTES.projects, {
        method: 'POST',
        token: alice.token,
        body: { name: 'Shared Repo', rootPath: tmpDir, defaultBranch: 'main' },
      });
      assert.equal(projRes.status, 201);
      const projectId = projRes.data.project.id;
      const roomId = projRes.data.mainRoom.id;

      const invRes = await api(server.url, API_ROUTES.invitations, {
        method: 'POST',
        token: alice.token,
        body: { projectId, offeredRole: 'member', targetHandle: 'bob' },
      });
      assert.equal(invRes.status, 201);

      const acceptRes = await api(
        server.url,
        API_ROUTES.invitationAccept(invRes.data.invitation.code),
        { method: 'POST', token: bob.token, body: {} },
      );
      assert.equal(acceptRes.status, 200);
      assert.equal(acceptRes.data.project.id, projectId);

      const bobMsg = await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token: bob.token,
        body: { clientMessageId: 'bob-hi-1', roomId, text: 'Hello from Bob over remote server!' },
      });
      assert.equal(bobMsg.status, 201);

      const aliceSnap = await api(server.url, API_ROUTES.roomById(roomId), { token: alice.token });
      assert.equal(aliceSnap.status, 200);
      assert.ok(
        aliceSnap.data.snapshot.messages.some(
          (m) => m.text === 'Hello from Bob over remote server!',
        ),
      );

      // 4. Bob can sign out (revoking old token) and sign back in with mode: 'signin' + right password
      const logoutRes = await api(server.url, API_ROUTES.authLogout, {
        method: 'POST',
        token: bob.token,
        body: {},
      });
      assert.equal(logoutRes.status, 200);
      assert.equal(logoutRes.data.ok, true);

      const revokedMe = await api(server.url, API_ROUTES.authMe, { token: bob.token });
      assert.equal(revokedMe.status, 401);

      const bobReSignIn = await signInAccount(server.url, 'bob', 'Bob', {
        password: 'bob-secret-pass-456',
      });
      assert.equal(bobReSignIn.status, 200, JSON.stringify(bobReSignIn.data));
      const bobSession2 = bobReSignIn.data.session;
      assert.equal(bobSession2.account.id, bob.account.id);
      assert.equal(bobSession2.account.handle, 'bob');
      assert.notEqual(bobSession2.token, bob.token);

      const bobSnap = await api(server.url, API_ROUTES.roomById(roomId), {
        token: bobSession2.token,
      });
      assert.equal(bobSnap.status, 200);
      assert.ok(
        bobSnap.data.snapshot.messages.some(
          (m) => m.text === 'Hello from Bob over remote server!',
        ),
      );
    } finally {
      await drainCleanups(cleanups);
    }
  });

  it('standalone mode blocks unauthenticated enumeration, passwordless switching, handle takeover, unverified github claims, and enforces optional serverToken', async () => {
    try {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-standalone-sec-'));
      cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

      const serverToken = 'team-join-secret-999';
      const server = await startCrewServer({
        dbPath: path.join(tmpDir, 'crew.sqlite'),
        host: '127.0.0.1',
        port: 0,
        mode: 'standalone',
        serverToken,
      });
      cleanups.push(() => server.close());

      // 1. Health endpoint advertises password + serverToken enforcement
      const health = await api(server.url, API_ROUTES.health);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.service, 'crew');
      assert.equal(health.data.mode, 'standalone');
      assert.equal(health.data.requiresPassword, true);
      assert.equal(health.data.requiresServerToken, true);

      // 2. Account creation without serverToken or with wrong serverToken fails closed with 403 invalid_server_token
      const missingTokenStart = await startAuth(server.url, { mode: 'create' });
      assert.equal(missingTokenStart.status, 201);
      const missingTokenRes = await completeAuth(server.url, {
        attemptId: missingTokenStart.data.attempt.attemptId,
        handle: 'alice',
        displayName: 'Alice',
        password: 'alice-secret-pass-123',
      });
      assert.equal(missingTokenRes.status, 403, JSON.stringify(missingTokenRes.data));
      assert.equal(missingTokenRes.data.code, 'invalid_server_token');

      const wrongTokenStart = await startAuth(server.url, { mode: 'create' });
      assert.equal(wrongTokenStart.status, 201);
      const wrongTokenRes = await completeAuth(server.url, {
        attemptId: wrongTokenStart.data.attempt.attemptId,
        handle: 'alice',
        displayName: 'Alice',
        password: 'alice-secret-pass-123',
        serverToken: 'wrong-server-token',
      });
      assert.equal(wrongTokenRes.status, 403, JSON.stringify(wrongTokenRes.data));
      assert.equal(wrongTokenRes.data.code, 'invalid_server_token');

      // 3. Short or missing password fails closed with 400 weak_password
      const shortPassStart = await startAuth(server.url, { mode: 'create' });
      assert.equal(shortPassStart.status, 201);
      const shortPassRes = await completeAuth(server.url, {
        attemptId: shortPassStart.data.attempt.attemptId,
        handle: 'alice',
        displayName: 'Alice',
        password: '123',
        serverToken,
      });
      assert.equal(shortPassRes.status, 400, JSON.stringify(shortPassRes.data));
      assert.equal(shortPassRes.data.code, 'weak_password');

      const missingPassStart = await startAuth(server.url, { mode: 'create' });
      assert.equal(missingPassStart.status, 201);
      const missingPassRes = await completeAuth(server.url, {
        attemptId: missingPassStart.data.attempt.attemptId,
        handle: 'alice',
        displayName: 'Alice',
        serverToken,
      });
      assert.equal(missingPassRes.status, 400, JSON.stringify(missingPassRes.data));
      assert.equal(missingPassRes.data.code, 'weak_password');

      // 4. Create Alice with valid serverToken + valid password -> succeeds (200)
      const alice = await createAccount(server.url, 'alice', 'Alice', {
        password: 'alice-secret-pass-123',
        serverToken,
      });
      assert.equal(alice.account.handle, 'alice');
      assert.ok(alice.token);

      // 5. Unauthenticated GET /api/auth/accounts is blocked with 403 standalone_auth_restricted
      const unauthAccounts = await api(server.url, API_ROUTES.authAccounts);
      assert.equal(unauthAccounts.status, 403, JSON.stringify(unauthAccounts.data));
      assert.equal(unauthAccounts.data.code, 'standalone_auth_restricted');

      // 6. Unauthenticated POST /api/auth/switch with Alice's account.id is blocked with 403 standalone_auth_restricted
      const unauthSwitch = await api(server.url, API_ROUTES.authSwitch, {
        method: 'POST',
        body: { accountId: alice.account.id },
      });
      assert.equal(unauthSwitch.status, 403, JSON.stringify(unauthSwitch.data));
      assert.equal(unauthSwitch.data.code, 'standalone_auth_restricted');

      // 7. Create Bob with valid serverToken + valid password -> succeeds (200)
      const bob = await createAccount(server.url, 'bob', 'Bob', {
        password: 'bob-secret-pass-456',
        serverToken,
      });
      assert.equal(bob.account.handle, 'bob');
      assert.notEqual(bob.account.id, alice.account.id);

      // Authenticated switch attempt by Bob targeting Alice is also blocked
      const bobSwitchAttempt = await api(server.url, API_ROUTES.authSwitch, {
        method: 'POST',
        token: bob.token,
        body: { accountId: alice.account.id },
      });
      assert.equal(bobSwitchAttempt.status, 403, JSON.stringify(bobSwitchAttempt.data));
      assert.equal(bobSwitchAttempt.data.code, 'standalone_auth_restricted');

      // 8. GET /api/auth/me with Alice's token returns ONLY Alice and NEVER exposes Bob
      const aliceMe = await api(server.url, API_ROUTES.authMe, {
        token: alice.token,
      });
      assert.equal(aliceMe.status, 200);
      assert.equal(aliceMe.data.account.id, alice.account.id);
      assert.ok(Array.isArray(aliceMe.data.accounts));
      assert.equal(aliceMe.data.accounts.length, 1);
      assert.equal(aliceMe.data.accounts[0].id, alice.account.id);
      assert.equal(
        aliceMe.data.accounts.some((acc) => acc.id === bob.account.id),
        false,
      );

      // 9. mode: 'create' with Alice's existing handle 'alice' fails closed with 409 handle_taken
      const takeoverStart = await startAuth(server.url, { mode: 'create' });
      assert.equal(takeoverStart.status, 201);
      const takeoverRes = await completeAuth(server.url, {
        attemptId: takeoverStart.data.attempt.attemptId,
        handle: 'alice',
        displayName: 'Impostor Alice',
        password: 'impostor-secret-pass-789',
        serverToken,
      });
      assert.equal(takeoverRes.status, 409, JSON.stringify(takeoverRes.data));
      assert.equal(takeoverRes.data.code, 'handle_taken');

      // 10. mode: 'signin' for 'alice' with wrong password (and for missing handle) returns 401 invalid_credentials
      const wrongPassSignIn = await signInAccount(server.url, 'alice', 'Alice', {
        password: 'wrong-secret-pass-999',
      });
      assert.equal(wrongPassSignIn.status, 401, JSON.stringify(wrongPassSignIn.data));
      assert.equal(wrongPassSignIn.data.code, 'invalid_credentials');

      const missingUserSignIn = await signInAccount(server.url, 'nonexistent', 'Nobody', {
        password: 'valid-length-pass-123',
      });
      assert.equal(missingUserSignIn.status, 401, JSON.stringify(missingUserSignIn.data));
      assert.equal(missingUserSignIn.data.code, 'invalid_credentials');

      // 11. mode: 'signin' for 'alice' with right password and NO serverToken succeeds (200)
      const validSignIn = await signInAccount(server.url, 'alice', 'Alice', {
        password: 'alice-secret-pass-123',
      });
      assert.equal(validSignIn.status, 200, JSON.stringify(validSignIn.data));
      assert.equal(validSignIn.data.session.account.id, alice.account.id);
      assert.equal(validSignIn.data.session.account.handle, 'alice');
      assert.ok(validSignIn.data.session.token);

      const signedInMe = await api(server.url, API_ROUTES.authMe, {
        token: validSignIn.data.session.token,
      });
      assert.equal(signedInMe.status, 200);
      assert.equal(signedInMe.data.account.id, alice.account.id);
      assert.equal(signedInMe.data.accounts.length, 1);

      // 12. provider: 'github' attempt in standalone mode returns 403 standalone_provider_disabled
      const ghStart = await startAuth(server.url, {
        provider: 'github',
        mode: 'create',
        returnScreen: 'home',
      });
      if (ghStart.status === 403) {
        assert.equal(ghStart.data.code, 'standalone_provider_disabled');
      } else {
        assert.equal(ghStart.status, 201, JSON.stringify(ghStart.data));
        const ghComplete = await completeAuth(server.url, {
          attemptId: ghStart.data.attempt.attemptId,
          handle: 'octocat',
          displayName: 'Octocat',
          githubLogin: 'octocat',
          password: 'octocat-secret-pass-123',
          serverToken,
        });
        assert.equal(ghComplete.status, 403, JSON.stringify(ghComplete.data));
        assert.equal(ghComplete.data.code, 'standalone_provider_disabled');
      }
    } finally {
      await drainCleanups(cleanups);
    }
  });

  it('validates remote server URLs strictly, persists ServerConfigStore at 0600, and probes live vs non-Crew servers', async () => {
    try {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-server-cfg-'));
      cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

      // URL validation fail-closed cases
      const badUrls = [
        '',
        'javascript:alert(1)',
        'file:///etc/passwd',
        'http://user:pass@192.168.1.50:4789',
        'https://token@crew.example.com',
        'http://0.0.0.0:4789',
        'http://[::]:4789',
        'http://127.0.0.1:0',
        'http://crew.example.com\\evil',
        'http://crew.example.com\r\nX-Injected: 1',
        'ws://127.0.0.1:4789',
      ];
      for (const bad of badUrls) {
        const res = normalizeRemoteServerUrl(bad);
        assert.equal(res.ok, false, `Expected URL to be rejected: ${JSON.stringify(bad)}`);
      }

      // Valid URLs normalize cleanly
      const lan = normalizeRemoteServerUrl('http://192.168.1.50:4789///');
      assert.equal(lan.ok, true);
      assert.equal(lan.serviceUrl, 'http://192.168.1.50:4789');
      assert.equal(lan.wsUrl, 'ws://192.168.1.50:4789/ws');
      assert.equal(lan.origin, 'http://192.168.1.50:4789');
      assert.equal(lan.wsOrigin, 'ws://192.168.1.50:4789');

      const httpsSub = normalizeRemoteServerUrl('https://crew.example.com/team/');
      assert.equal(httpsSub.ok, true);
      assert.equal(httpsSub.serviceUrl, 'https://crew.example.com/team');
      assert.equal(httpsSub.wsUrl, 'wss://crew.example.com/team/ws');
      assert.equal(httpsSub.origin, 'https://crew.example.com');
      assert.equal(httpsSub.wsOrigin, 'wss://crew.example.com');

      // Persistence at 0600 + reload + resolveServerTarget
      const store = new ServerConfigStore(tmpDir);
      assert.deepEqual(store.load(), { mode: 'embedded' });

      const saved = store.save({ mode: 'remote', remoteUrl: 'https://crew.example.com/team/' });
      assert.equal(saved.mode, 'remote');
      assert.equal(saved.remoteUrl, 'https://crew.example.com/team');

      const stat = await fs.stat(store.getConfigPath());
      assert.equal(stat.mode & 0o777, 0o600);

      const reloaded = new ServerConfigStore(tmpDir).load();
      assert.equal(reloaded.mode, 'remote');
      assert.equal(reloaded.remoteUrl, 'https://crew.example.com/team');

      const target = resolveServerTarget(reloaded, {
        serviceUrl: 'http://127.0.0.1:41000',
        wsUrl: 'ws://127.0.0.1:41000/ws',
      });
      assert.equal(target.mode, 'remote');
      assert.equal(target.wsUrl, 'wss://crew.example.com/team/ws');

      // Live probe against real standalone Crew server succeeds
      const crewServer = await startCrewServer({
        dbPath: path.join(tmpDir, 'probe.sqlite'),
        host: '127.0.0.1',
        port: 0,
        mode: 'standalone',
      });
      cleanups.push(() => crewServer.close());

      const goodProbe = await probeRemoteCrewServer(crewServer.url, 3_000);
      assert.equal(goodProbe.ok, true, goodProbe.message);
      assert.equal(goodProbe.mode, 'standalone');
      assert.match(goodProbe.message, /Connected/i);

      // Probe against a non-Crew HTTP 200 server fails closed
      const fakeServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'not-crew' }));
      });
      await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
      cleanups.push(
        () =>
          new Promise((resolve) => {
            fakeServer.closeAllConnections?.();
            fakeServer.close(resolve);
          }),
      );
      const fakeAddr = fakeServer.address();
      const fakeUrl = `http://127.0.0.1:${fakeAddr.port}`;

      const badProbe = await probeRemoteCrewServer(fakeUrl, 3_000);
      assert.equal(badProbe.ok, false);
      assert.match(badProbe.message, /not a Crew server/i);
    } finally {
      await drainCleanups(cleanups);
    }
  });

  it('recordProposalResult enforces exact hostGeneration match and active non-expired lease (rejects forged/bumped generation, released lease, and expired lease)', async () => {
    try {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-prop-gen-'));
      cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

      const server = await startCrewServer({
        dbPath: path.join(tmpDir, 'crew.sqlite'),
        port: 0,
      });
      cleanups.push(() => server.close());

      const owner = await createAccount(server.url, 'owner', 'Owner');
      const projRes = await api(server.url, API_ROUTES.projects, {
        method: 'POST',
        token: owner.token,
        body: { name: 'Gen Guard', rootPath: tmpDir, defaultBranch: 'main' },
      });
      const projectId = projRes.data.project.id;
      const roomId = projRes.data.mainRoom.id;

      const agRes = await api(server.url, API_ROUTES.projectAgents(projectId), {
        method: 'POST',
        token: owner.token,
        body: { name: 'Coder', handle: 'coder', provider: 'agy-cli' },
      });
      const agentId = agRes.data.agent.id;

      const msgRes = await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token: owner.token,
        body: {
          clientMessageId: 'gen-msg-1',
          roomId,
          text: 'Edit README @coder',
          individualAgentIds: [agentId],
          allowInviteAgents: true,
        },
      });
      assert.equal(msgRes.status, 201);
      const asg = msgRes.data.assignments[0];

      const lease1 = await api(server.url, API_ROUTES.roomLeaseAcquire(roomId), {
        method: 'POST',
        token: owner.token,
        body: { hostId: 'host-1' },
      });
      assert.equal(lease1.status, 200);
      const gen1 = lease1.data.lease.generation;

      const claim1 = await api(server.url, API_ROUTES.roomClaimAssignments(roomId), {
        method: 'POST',
        token: owner.token,
        body: { hostId: 'host-1', generation: gen1 },
      });
      assert.equal(claim1.status, 200);
      const claimedAsg = claim1.data.assignments.find((a) => a.id === asg.id) ?? asg;

      const propRes = await api(server.url, API_ROUTES.roomProposals(roomId), {
        method: 'POST',
        token: owner.token,
        body: {
          assignmentId: claimedAsg.id,
          attemptId: claimedAsg.attemptId,
          agentId,
          agentName: 'Coder',
          turnId: 'turn-1',
          kind: 'file_edit',
          relativePath: 'README.md',
          reason: 'Update README',
          oldContent: 'a',
          newContent: 'b',
          baseHash: 'abc',
          hostGeneration: gen1,
        },
      });
      assert.equal(propRes.status, 201, JSON.stringify(propRes.data));
      const propId = propRes.data.proposal.id;

      const approveRes = await api(server.url, API_ROUTES.proposalDecide(propId), {
        method: 'POST',
        token: owner.token,
        body: { decision: 'approve' },
      });
      assert.equal(approveRes.status, 200);
      const opId = approveRes.data.operationId;
      assert.ok(opId);

      // 1. Forged/bumped higher hostGeneration MUST be rejected with 409 stale_host_generation
      const bumpedRes = await api(server.url, API_ROUTES.proposalResult(propId), {
        method: 'POST',
        token: owner.token,
        body: {
          operationId: opId,
          hostGeneration: gen1 + 99,
          status: 'applied',
        },
      });
      assert.equal(bumpedRes.status, 409);
      assert.equal(bumpedRes.data.code, 'stale_host_generation');

      // 2. Released lease MUST be rejected even with matching generation
      const relRes = await api(server.url, API_ROUTES.roomLeaseRelease(roomId), {
        method: 'POST',
        token: owner.token,
        body: { hostId: 'host-1', generation: gen1 },
      });
      assert.equal(relRes.status, 200);

      const afterReleaseRes = await api(server.url, API_ROUTES.proposalResult(propId), {
        method: 'POST',
        token: owner.token,
        body: {
          operationId: opId,
          hostGeneration: gen1,
          status: 'applied',
        },
      });
      assert.equal(afterReleaseRes.status, 409);
      assert.equal(afterReleaseRes.data.code, 'stale_host_generation');

      // 3. Re-acquiring lease bumps generation to gen2; stale gen1 proposal now fails generation check
      const lease2 = await api(server.url, API_ROUTES.roomLeaseAcquire(roomId), {
        method: 'POST',
        token: owner.token,
        body: { hostId: 'host-2' },
      });
      assert.equal(lease2.status, 200);
      const gen2 = lease2.data.lease.generation;
      assert.ok(gen2 > gen1);

      const mismatchedGen2Res = await api(server.url, API_ROUTES.proposalResult(propId), {
        method: 'POST',
        token: owner.token,
        body: {
          operationId: opId,
          hostGeneration: gen2,
          status: 'applied',
        },
      });
      assert.equal(mismatchedGen2Res.status, 409);
      assert.equal(mismatchedGen2Res.data.code, 'stale_host_generation');

      // 4. Fresh proposal created under active gen2 succeeds when exact gen2 + opId match
      const prop2Res = await api(server.url, API_ROUTES.roomProposals(roomId), {
        method: 'POST',
        token: owner.token,
        body: {
          assignmentId: claimedAsg.id,
          attemptId: claimedAsg.attemptId,
          agentId,
          agentName: 'Coder',
          turnId: 'turn-2',
          kind: 'file_edit',
          relativePath: 'README.md',
          reason: 'Update README v2',
          oldContent: 'a',
          newContent: 'c',
          baseHash: 'abc',
          hostGeneration: gen2,
        },
      });
      assert.equal(prop2Res.status, 201, JSON.stringify(prop2Res.data));
      const prop2Id = prop2Res.data.proposal.id;

      const app2 = await api(server.url, API_ROUTES.proposalDecide(prop2Id), {
        method: 'POST',
        token: owner.token,
        body: { decision: 'approve' },
      });
      assert.equal(app2.status, 200);

      const okRes = await api(server.url, API_ROUTES.proposalResult(prop2Id), {
        method: 'POST',
        token: owner.token,
        body: {
          operationId: app2.data.operationId,
          hostGeneration: gen2,
          status: 'applied',
          actualResultHash: 'hash-c',
        },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.data.proposal.status, 'applied');

      // 5. Naturally expired host lease (expires_at <= now while status remains 'active') MUST fail closed with 409 stale_host_generation
      const lease3 = await api(server.url, API_ROUTES.roomLeaseAcquire(roomId), {
        method: 'POST',
        token: owner.token,
        body: { hostId: 'host-3', ttlMs: 80 },
      });
      assert.equal(lease3.status, 200);
      const gen3 = lease3.data.lease.generation;
      assert.ok(gen3 > gen2);
      assert.equal(lease3.data.lease.status, 'active');

      const prop3Res = await api(server.url, API_ROUTES.roomProposals(roomId), {
        method: 'POST',
        token: owner.token,
        body: {
          assignmentId: claimedAsg.id,
          attemptId: claimedAsg.attemptId,
          agentId,
          agentName: 'Coder',
          turnId: 'turn-3',
          kind: 'file_edit',
          relativePath: 'README.md',
          reason: 'Update README v3 (expired lease guard)',
          oldContent: 'a',
          newContent: 'd',
          baseHash: 'abc',
          hostGeneration: gen3,
        },
      });
      assert.equal(prop3Res.status, 201, JSON.stringify(prop3Res.data));
      const prop3Id = prop3Res.data.proposal.id;

      const app3 = await api(server.url, API_ROUTES.proposalDecide(prop3Id), {
        method: 'POST',
        token: owner.token,
        body: { decision: 'approve' },
      });
      assert.equal(app3.status, 200, JSON.stringify(app3.data));
      assert.ok(app3.data.operationId);

      // Do NOT call releaseHostLease: wait past the 80ms TTL so status stays 'active' while expires_at <= now
      const waitMs = Math.max(140, lease3.data.lease.expiresAt - Date.now() + 60);
      await new Promise((resolve) => setTimeout(resolve, waitMs));

      const expiredLeaseRes = await api(server.url, API_ROUTES.proposalResult(prop3Id), {
        method: 'POST',
        token: owner.token,
        body: {
          operationId: app3.data.operationId,
          hostGeneration: gen3,
          status: 'applied',
          actualResultHash: 'hash-d',
        },
      });
      assert.equal(expiredLeaseRes.status, 409, JSON.stringify(expiredLeaseRes.data));
      assert.equal(expiredLeaseRes.data.code, 'stale_host_generation');
    } finally {
      await drainCleanups(cleanups);
    }
  });
});
