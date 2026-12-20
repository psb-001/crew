import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startCrewServer } from '../dist/service/index.mjs';
import { API_ROUTES } from '../dist/shared/index.mjs';

async function api(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function createAccount(baseUrl, handle, displayName) {
  const s = await api(baseUrl, API_ROUTES.authStart, {
    method: 'POST',
    body: { provider: 'local', mode: 'create', returnScreen: 'home' },
  });
  assert.equal(s.status, 201);
  const c = await api(baseUrl, API_ROUTES.authComplete, {
    method: 'POST',
    body: { attemptId: s.data.attempt.attemptId, handle, displayName },
  });
  assert.equal(c.status, 200);
  return c.data.session;
}

describe('02 · Authoritative SQLite + HTTP/WS Service Acceptance Suite (A01–A17, B01–B16, I01–I08, M01–M10)', () => {
  let server;

  beforeEach(async () => {
    server = await startCrewServer({ dbPath: ':memory:', port: 0 });
  });

  afterEach(async () => {
    await server.close();
  });

  it('starts completely empty with zero seed/fake records', async () => {
    const h = await api(server.url, API_ROUTES.health);
    assert.equal(h.status, 200);
    const acc = await api(server.url, API_ROUTES.authAccounts);
    assert.deepEqual(acc.data.accounts, []);
  });

  it('A01 / I01 / I02 / I03: rejects canceled login attempt, converges concurrent identity, refuses unlinking last method', async () => {
    const a1 = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    const a2 = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    await api(server.url, API_ROUTES.authCancel, {
      method: 'POST',
      body: { attemptId: a1.data.attempt.attemptId },
    });

    const late1 = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: a1.data.attempt.attemptId, handle: 'ghost', displayName: 'Ghost' },
    });
    assert.equal(late1.ok, false);

    const ok2 = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: a2.data.attempt.attemptId, handle: 'maya', displayName: 'Maya' },
    });
    assert.equal(ok2.status, 200);

    // I02: signing in again with same handle converges on one account ID
    const a3 = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'signin', returnScreen: 'home' },
    });
    const ok3 = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: a3.data.attempt.attemptId, handle: 'maya', displayName: 'Maya' },
    });
    assert.equal(ok3.data.session.account.id, ok2.data.session.account.id);

    // I03: unlinking last usable auth method is refused
    assert.throws(() => {
      server.store.unlinkIdentity(ok2.data.session.account.id, 'local');
    });
  });

  it('A02 / A03 / I04 / A06: project repair without duplicates, idempotent invitation + revocation, idempotent implementPlan', async () => {
    const maya = await createAccount(server.url, 'maya', 'Maya');
    const ravi = await createAccount(server.url, 'ravi', 'Ravi');

    // A02: create project in error state then repair -> still 1 project
    const p = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token: maya.token,
      body: { name: 'Garden', rootPath: '/tmp/garden', setupState: 'error', setupError: 'git missing' },
    });
    assert.equal(p.status, 201);
    const projectId = p.data.project.id;
    const mainRoomId = p.data.mainRoom.id;

    const repaired = await api(server.url, API_ROUTES.projectRepair(projectId), {
      method: 'POST',
      token: maya.token,
      body: { setupState: 'host_ready', defaultBranch: 'main' },
    });
    assert.equal(repaired.status, 200);
    assert.equal(repaired.data.project.id, projectId);
    const list = await api(server.url, API_ROUTES.projects, { token: maya.token });
    assert.equal(list.data.projects.length, 1);

    // A03: invite Ravi and accept twice -> 1 membership, second returns alreadyJoined: true
    const inv = await api(server.url, API_ROUTES.invitations, {
      method: 'POST',
      token: maya.token,
      body: { projectId, offeredRole: 'member', targetHandle: 'ravi' },
    });
    assert.equal(inv.status, 201);
    const acc1 = await api(server.url, API_ROUTES.invitationAccept(inv.data.invitation.code), {
      method: 'POST',
      token: ravi.token,
    });
    assert.equal(acc1.status, 200);
    assert.equal(acc1.data.alreadyJoined, false);
    const acc2 = await api(server.url, API_ROUTES.invitationAccept(inv.data.invitation.code), {
      method: 'POST',
      token: ravi.token,
    });
    assert.equal(acc2.status, 200);
    assert.equal(acc2.data.alreadyJoined, true);

    // I04: revoked invitation fails to accept
    const inv2 = await api(server.url, API_ROUTES.invitations, {
      method: 'POST',
      token: maya.token,
      body: { projectId, offeredRole: 'observer' },
    });
    await api(server.url, API_ROUTES.invitationRevoke(inv2.data.invitation.id), {
      method: 'POST',
      token: maya.token,
    });
    const tess = await createAccount(server.url, 'tess', 'Tess');
    const revAcc = await api(server.url, API_ROUTES.invitationAccept(inv2.data.invitation.code), {
      method: 'POST',
      token: tess.token,
    });
    assert.equal(revAcc.ok, false);

    // A06: clicking implementPlan twice reuses exact same child room & message
    const implBody = {
      planKey: 'plan-greeting-1',
      name: 'Greeting',
      branch: 'feat/greeting',
      baseBranch: 'main',
      worktreePath: '/tmp/garden-wt',
      planText: '1. Update greeting',
    };
    const i1 = await api(server.url, API_ROUTES.roomImplementPlan(mainRoomId), {
      method: 'POST',
      token: maya.token,
      body: implBody,
    });
    const i2 = await api(server.url, API_ROUTES.roomImplementPlan(mainRoomId), {
      method: 'POST',
      token: maya.token,
      body: implBody,
    });
    assert.equal(i1.data.created, true);
    assert.equal(i2.data.created, false);
    assert.equal(i1.data.room.id, i2.data.room.id);
    assert.equal(i1.data.message.id, i2.data.message.id);
  });

  it('Proofs #1–#13, B01–B04, B09–B14, B16, A13, A14, A17, M02, M03, M09', async () => {
    const maya = await createAccount(server.url, 'maya', 'Maya');
    const ravi = await createAccount(server.url, 'ravi', 'Ravi');
    const tess = await createAccount(server.url, 'tess', 'Tess');

    const proj = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token: maya.token,
      body: { name: 'Garden', rootPath: '/tmp/garden' },
    });
    const projectId = proj.data.project.id;
    const roomId = proj.data.mainRoom.id;

    // Invite Ravi to project & room
    const inv = await api(server.url, API_ROUTES.invitations, {
      method: 'POST',
      token: maya.token,
      body: { projectId, offeredRole: 'member' },
    });
    await api(server.url, API_ROUTES.invitationAccept(inv.data.invitation.code), {
      method: 'POST',
      token: ravi.token,
    });

    // Create 3 real agents: D, R, O (O is observer/unaddressed)
    const mkAgent = async (name, handle) => {
      const res = await api(server.url, API_ROUTES.projectAgents(projectId), {
        method: 'POST',
        token: maya.token,
        body: { name, handle, instructions: `Act as ${name}`, provider: 'openai-compatible', model: 'local' },
      });
      assert.equal(res.status, 201);
      await api(server.url, API_ROUTES.roomMembers(roomId), {
        method: 'POST',
        token: maya.token,
        body: { participantId: res.data.agent.id, participantKind: 'agent', role: 'agent' },
      });
      return res.data.agent;
    };
    const agentD = await mkAgent('Designer', 'designer');
    const agentR = await mkAgent('Reviewer', 'reviewer');
    const agentO = await mkAgent('Observer', 'observer');

    // Create Team Review rev 1 with [D, R]
    const teamRes = await api(server.url, API_ROUTES.projectTeams(projectId), {
      method: 'POST',
      token: maya.token,
      body: { name: 'Review', instructions: 'Check wording', memberAgentIds: [agentD.id, agentR.id] },
    });
    assert.equal(teamRes.status, 201);
    const team = teamRes.data.team;

    // Proof #1: interrupted send rolls back atomically across messages, assignments, publications
    server.store.beforePublishHook = () => {
      throw new Error('simulated crash before publish');
    };
    try {
      assert.throws(() => {
        server.store.sendMessage(maya.account.id, {
          clientMessageId: 'fail-tx',
          roomId,
          text: 'Should rollback',
          teamSelections: [{ teamId: team.id, revision: team.revision }],
          individualAgentIds: [agentR.id],
        });
      }, /simulated crash/);
    } finally {
      server.store.beforePublishHook = undefined;
    }
    const snapAfterFail = await api(server.url, API_ROUTES.roomById(roomId), { token: maya.token });
    assert.equal(snapAfterFail.data.snapshot.messages.length, 0);
    assert.equal(snapAfterFail.data.snapshot.assignments.length, 0);

    // Proof #2 & #3 & B01: team + direct overlap deduplicates to [D, R], zero assignment for O; replay returns same receipt
    const sendPayload = {
      clientMessageId: 'm1',
      roomId,
      text: 'Suggest a clearer greeting.',
      teamSelections: [{ teamId: team.id, revision: team.revision }],
      individualAgentIds: [agentR.id],
    };
    const s1 = await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: maya.token,
      body: sendPayload,
    });
    assert.equal(s1.status, 201);
    assert.equal(s1.data.assignments.length, 2);
    assert.ok(!s1.data.assignments.some((a) => a.agentId === agentO.id));

    const s1Retry = await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: maya.token,
      body: sendPayload,
    });
    assert.equal(s1Retry.data.deduplicated, true);
    assert.equal(s1Retry.data.message.id, s1.data.message.id);

    // Proof #4: reusing clientMessageId with changed intent -> 409
    const s1Mutated = await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: maya.token,
      body: { ...sendPayload, text: 'Different intent!' },
    });
    assert.equal(s1Mutated.status, 409);

    // Proof #6 & #7 & B02 & B03: edit team -> revision bumps; stale new send fails 409; retry of m1 keeps frozen audience
    const teamUp = await api(server.url, API_ROUTES.teamById(team.id), {
      method: 'PUT',
      token: maya.token,
      body: { name: 'Review', instructions: 'Updated', memberAgentIds: [agentD.id], expectedRevision: team.revision },
    });
    assert.equal(teamUp.status, 200);
    assert.equal(teamUp.data.team.revision, team.revision + 1);

    const staleNew = await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: maya.token,
      body: { ...sendPayload, clientMessageId: 'm2' },
    });
    assert.equal(staleNew.status, 409);

    const frozenRetry = await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: maya.token,
      body: sendPayload,
    });
    assert.equal(frozenRetry.data.deduplicated, true);
    assert.equal(frozenRetry.data.assignments.length, 2);

    const assignD = s1.data.assignments.find((a) => a.agentId === agentD.id);
    const assignR = s1.data.assignments.find((a) => a.agentId === agentR.id);
    assert.ok(assignD && assignR);

    // B11: agent final message mentioning @Designer creates zero recursive assignments
    const finalMsg = await api(server.url, API_ROUTES.roomAgentMessage(roomId), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: assignD.id,
        attemptId: assignD.attemptId,
        agentId: agentD.id,
        agentName: 'Designer',
        text: 'Done! Also cc @reviewer and @observer',
        purpose: 'final',
      },
    });
    assert.equal(finalMsg.status, 201);
    const snapAfterFinal = await api(server.url, API_ROUTES.roomById(roomId), { token: maya.token });
    assert.equal(snapAfterFinal.data.snapshot.assignments.length, 2);

    // B10 & Proof #9: discussion reply leaves question open; first answer wins, second returns alreadyResolved
    const qRes = await api(server.url, API_ROUTES.roomQuestions(roomId), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: assignD.id,
        attemptId: assignD.attemptId,
        messageId: s1.data.message.id,
        requesterAgentId: agentD.id,
        requesterName: 'Designer',
        question: 'Mobile first?',
      },
    });
    assert.equal(qRes.status, 201);
    const reqId = qRes.data.request.id;

    // Normal discussion reply
    await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token: ravi.token,
      body: { clientMessageId: 'disc-1', roomId, text: 'Let us think', purpose: 'discussion', parentMessageId: s1.data.message.id },
    });
    const snapOpen = await api(server.url, API_ROUTES.roomById(roomId), { token: maya.token });
    assert.equal(snapOpen.data.snapshot.openRequests.find((r) => r.id === reqId).state, 'open');

    const ans1 = await api(server.url, API_ROUTES.questionAnswer(reqId), {
      method: 'POST',
      token: maya.token,
      body: { clientMessageId: 'ans-1', answerText: 'Mobile first' },
    });
    assert.equal(ans1.data.alreadyResolved, false);
    assert.equal(ans1.data.request.answerText, 'Mobile first');
    const ans2 = await api(server.url, API_ROUTES.questionAnswer(reqId), {
      method: 'POST',
      token: ravi.token,
      body: { clientMessageId: 'ans-2', answerText: 'Desktop first' },
    });
    assert.equal(ans2.data.alreadyResolved, true);
    assert.equal(ans2.data.request.answerText, 'Mobile first');

    // Proofs #10–#11 & A11/B09: host lease monotonic generation fencing on proposal results
    const lease1 = await api(server.url, API_ROUTES.roomLeaseAcquire(roomId), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-1' },
    });
    const gen1 = lease1.data.lease.generation;
    const prop = await api(server.url, API_ROUTES.roomProposals(roomId), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: assignR.id,
        attemptId: assignR.attemptId,
        agentId: agentR.id,
        agentName: 'Reviewer',
        turnId: 't1',
        hostGeneration: gen1,
        kind: 'file_edit',
        relativePath: 'welcome.md',
        baseHash: 'abc',
        oldContent: 'Hello\n',
        newContent: 'Welcome\n',
        reason: 'Clearer greeting',
      },
    });
    assert.equal(prop.status, 201);
    // Ravi (member, not owner) cannot approve writes
    const raviApprove = await api(server.url, API_ROUTES.proposalDecide(prop.data.proposal.id), {
      method: 'POST',
      token: ravi.token,
      body: { decision: 'approve' },
    });
    assert.equal(raviApprove.status, 403);

    const mayaApprove = await api(server.url, API_ROUTES.proposalDecide(prop.data.proposal.id), {
      method: 'POST',
      token: maya.token,
      body: { decision: 'approve' },
    });
    assert.equal(mayaApprove.status, 200);
    const opId = mayaApprove.data.operationId;

    // Second host takes over -> generation bumps!
    const lease2 = await api(server.url, API_ROUTES.roomLeaseAcquire(roomId), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-2' },
    });
    assert.equal(lease2.data.lease.generation, gen1 + 1);

    // Former host (gen1) cannot publish applied result -> 409!
    const staleResult = await api(server.url, API_ROUTES.proposalResult(prop.data.proposal.id), {
      method: 'POST',
      token: maya.token,
      body: { operationId: opId, hostGeneration: gen1, status: 'applied' },
    });
    assert.equal(staleResult.status, 409);

    // A13: stopped assignment ignores late stream/status updates
    const as0 = s1.data.assignments[0];
    await api(server.url, API_ROUTES.assignmentUpdate(as0.id), {
      method: 'PATCH',
      token: maya.token,
      body: { attemptId: as0.attemptId, status: 'stopped' },
    });
    const lateUp = await api(server.url, API_ROUTES.assignmentUpdate(as0.id), {
      method: 'PATCH',
      token: maya.token,
      body: { attemptId: as0.attemptId, status: 'running' },
    });
    assert.equal(lateUp.data.assignment.status, 'stopped');

    // B14: Fixed DM rejects outside agent
    const dmRoom = await api(server.url, API_ROUTES.projectRooms(projectId), {
      method: 'POST',
      token: maya.token,
      body: { kind: 'dm', name: 'Maya + Ravi', memberAccountIds: [ravi.account.id] },
    });
    const dmSend = await api(server.url, API_ROUTES.roomMessages(dmRoom.data.room.id), {
      method: 'POST',
      token: maya.token,
      body: { clientMessageId: 'dm-1', roomId: dmRoom.data.room.id, text: 'Ping', individualAgentIds: [agentR.id], allowInviteAgents: true },
    });
    assert.equal(dmSend.status, 403);

    // M02 / M03 / M09 & Proofs #12–#13: Decisions revision conflict, tombstone deletion, audience isolation
    const dec = await api(server.url, API_ROUTES.projectDecisions(projectId), {
      method: 'POST',
      token: maya.token,
      body: { title: 'Mobile first', body: 'Start at 390px', audience: 'project' },
    });
    assert.equal(dec.status, 201);
    const d1 = dec.data.decision;
    const u1 = await api(server.url, API_ROUTES.decisionById(d1.id), {
      method: 'PUT',
      token: maya.token,
      body: { body: 'First edit', expectedRevision: d1.revision },
    });
    assert.equal(u1.status, 200);
    const u2Conflict = await api(server.url, API_ROUTES.decisionById(d1.id), {
      method: 'PUT',
      token: maya.token,
      body: { body: 'Stale edit', expectedRevision: d1.revision },
    });
    assert.equal(u2Conflict.status, 409);
    await api(server.url, API_ROUTES.decisionById(d1.id), { method: 'DELETE', token: maya.token });
    const reviveAttempt = await api(server.url, API_ROUTES.decisionById(d1.id), {
      method: 'PUT',
      token: maya.token,
      body: { body: 'Revive', expectedRevision: u1.data.decision.revision },
    });
    assert.equal(reviveAttempt.status, 409);

    // M09: Tess (non-member) cannot read Garden decisions
    const tessDec = await api(server.url, API_ROUTES.projectDecisions(projectId), { token: tess.token });
    assert.equal(tessDec.status, 403);

    // A14 / I08 / B12: Drafts isolated by accountId + roomId
    await api(server.url, API_ROUTES.roomDraft(roomId), {
      method: 'PUT',
      token: maya.token,
      body: { text: 'Maya secret draft', selectedAgentIds: [], selectedTeams: [], attachments: [] },
    });
    const raviDraft = await api(server.url, API_ROUTES.roomDraft(roomId), { token: ravi.token });
    assert.equal(raviDraft.data.draft, null);

    // B16: Inbox prefix gap protection
    const inbox = server.store.inbox;
    const nowMs = Date.now();
    const e1 = inbox.enqueueTrigger({ inboxOwnerId: 'ag-box', roomId, messageId: s1.data.message.id, messageCreatedAt: nowMs });
    const e2 = inbox.enqueueTrigger({ inboxOwnerId: 'ag-box', roomId, messageId: finalMsg.data.message.id, messageCreatedAt: nowMs + 1 });
    // Mark only e2 delivered while e1 is still pending -> ack through e2 MUST fail with prefix_gap!
    server.store.db.prepare("UPDATE inbox_entries SET state='delivered', delivered_at=1000 WHERE id=?").run(e2.id);
    const gapAck = inbox.acknowledgeThrough('ag-box', roomId, e2.id);
    assert.equal(gapAck.ok, false);
    assert.equal(gapAck.code, 'prefix_gap');
    assert.equal(gapAck.blockedByEntryId, e1.id);

    // A17 & Proof #8: Live WebSocket receives room_state, then instant revoke + close 4003 when removed
    const wsUrl = `${server.wsUrl}?token=${encodeURIComponent(ravi.token)}&roomId=${encodeURIComponent(roomId)}`;
    const wsResult = await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const frames = [];
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw));
        frames.push(frame);
        if (frame.type === 'room_state') {
          // Now Maya revokes Ravi from the room!
          api(server.url, API_ROUTES.roomMemberDelete(roomId, ravi.account.id), {
            method: 'DELETE',
            token: maya.token,
          }).catch(reject);
        }
      });
      ws.on('close', (code) => resolve({ code, frames }));
      ws.on('error', reject);
      setTimeout(() => reject(new Error('WS revoke test timed out')), 5000);
    });
    assert.equal(wsResult.code, 4003);
    assert.ok(wsResult.frames.some((f) => f.type === 'room_state'));
    assert.ok(wsResult.frames.some((f) => f.type === 'revoked'));
  });

  it('enforces M09 cross-room decision authorization & redaction, revoked blocked immutability, planOnly proposal denial, B13 claim boundary, and mention rules', async () => {
    const maya = await createAccount(server.url, 'maya', 'Maya');
    const ravi = await createAccount(server.url, 'ravi', 'Ravi');

    const projRes = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token: maya.token,
      body: { name: 'Vault', rootPath: '/tmp/vault', defaultBranch: 'main' },
    });
    const projectId = projRes.data.project.id;
    const roomA = projRes.data.mainRoom.id; // Maya only (private to Maya)

    // Invite Ravi to the project and create Room B where Ravi IS a member (not Room A!)
    const inv = await api(server.url, API_ROUTES.invitations, {
      method: 'POST',
      token: maya.token,
      body: { projectId, offeredRole: 'member' },
    });
    assert.equal(inv.status, 201);
    await api(server.url, API_ROUTES.invitationAccept(inv.data.invitation.code), {
      method: 'POST',
      token: ravi.token,
      body: {},
    });
    // Ensure Ravi is NOT in Room A, and IS in Room B
    await api(server.url, API_ROUTES.roomMemberDelete(roomA, ravi.account.id), {
      method: 'DELETE',
      token: maya.token,
    }).catch(() => {});

    const roomBRes = await api(server.url, API_ROUTES.projectRooms(projectId), {
      method: 'POST',
      token: maya.token,
      body: { kind: 'session', name: 'Room B', memberAccountIds: [ravi.account.id] },
    });
    const roomB = roomBRes.data.room.id;

    // Seed a message in Room A for provenance link testing
    const msgARes = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: { clientMessageId: 'priv-a-1', roomId: roomA, text: 'Private architecture note' },
    });
    const msgAId = msgARes.data.message.id;

    // Open WS clients for Maya (Room A) and Ravi (Room B)
    const openWs = (token, rId) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${server.wsUrl}?token=${encodeURIComponent(token)}&roomId=${encodeURIComponent(rId)}`);
        const events = [];
        let ready = false;
        ws.on('message', (raw) => {
          const frame = JSON.parse(String(raw));
          if (frame.type === 'room_state' && !ready) {
            ready = true;
            resolve({ ws, events });
          } else if (frame.type === 'room_event') {
            events.push(frame.event);
          }
        });
        ws.on('error', reject);
      });

    const mayaWs = await openWs(maya.token, roomA);
    const raviWs = await openWs(ravi.token, roomB);

    try {
      // 1. Maya creates a room-scoped decision in Room A
      const privDecRes = await api(server.url, API_ROUTES.projectDecisions(projectId), {
        method: 'POST',
        token: maya.token,
        body: {
          title: 'Private Room A Secret',
          body: 'Only Room A members may see or edit this',
          audience: 'room',
          sourceRoomId: roomA,
          sourceMessageId: msgAId,
        },
      });
      assert.equal(privDecRes.status, 201);
      const privDec = privDecRes.data.decision;

      // Outsider Ravi MUST get 403 trying to update or delete Room A's private decision
      const raviEditPriv = await api(server.url, API_ROUTES.decisionById(privDec.id), {
        method: 'PUT',
        token: ravi.token,
        body: { body: 'Hijacked', expectedRevision: privDec.revision },
      });
      assert.equal(raviEditPriv.status, 403);

      const raviDeletePriv = await api(server.url, API_ROUTES.decisionById(privDec.id), {
        method: 'DELETE',
        token: ravi.token,
      });
      assert.equal(raviDeletePriv.status, 403);

      // Maya updates Room A's private decision (still audience: 'room') -> MUST NOT leak to Room B WS!
      const mayaUpdatePriv = await api(server.url, API_ROUTES.decisionById(privDec.id), {
        method: 'PUT',
        token: maya.token,
        body: { body: 'Updated secret', expectedRevision: privDec.revision },
      });
      assert.equal(mayaUpdatePriv.status, 200);
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(mayaWs.events.some((e) => e.kind === 'decision.updated' && e.payload?.decision?.body === 'Updated secret'));
      assert.equal(raviWs.events.filter((e) => e.kind === 'decision.updated').length, 0);

      // Maya promotes decision to audience: 'project' -> Room A gets source links, Room B gets REDACTED links!
      const promoteRes = await api(server.url, API_ROUTES.decisionById(privDec.id), {
        method: 'PUT',
        token: maya.token,
        body: { audience: 'project', expectedRevision: mayaUpdatePriv.data.decision.revision },
      });
      assert.equal(promoteRes.status, 200);
      await new Promise((r) => setTimeout(r, 80));

      const mayaPromoted = mayaWs.events.find(
        (e) => e.kind === 'decision.updated' && e.payload?.decision?.audience === 'project'
      );
      const raviPromoted = raviWs.events.find(
        (e) => e.kind === 'decision.updated' && e.payload?.decision?.audience === 'project'
      );
      assert.ok(mayaPromoted);
      assert.equal(mayaPromoted.payload.decision.sourceRoomId, roomA);
      assert.equal(mayaPromoted.payload.decision.sourceMessageId, msgAId);
      assert.ok(raviPromoted);
      assert.equal(raviPromoted.payload.decision.sourceRoomId, undefined);
      assert.equal(raviPromoted.payload.decision.sourceMessageId, undefined);

      // Outsider Ravi cannot demote a room-sourced project decision back to audience: 'room'
      const raviDemote = await api(server.url, API_ROUTES.decisionById(privDec.id), {
        method: 'PUT',
        token: ravi.token,
        body: { audience: 'room', expectedRevision: promoteRes.data.decision.revision },
      });
      assert.equal(raviDemote.status, 403);

      // Room-scoped decision without sourceRoomId is rejected (400 source_room_required)
      const orphanRoomDec = await api(server.url, API_ROUTES.projectDecisions(projectId), {
        method: 'POST',
        token: maya.token,
        body: { title: 'Orphan', body: 'Missing room', audience: 'room' },
      });
      assert.equal(orphanRoomDec.status, 400);
      assert.equal(orphanRoomDec.data.code, 'source_room_required');

      // Sourceless project decision cannot be demoted to room-scoped (400 source_room_required)
      const sourcelessProjDec = await api(server.url, API_ROUTES.projectDecisions(projectId), {
        method: 'POST',
        token: maya.token,
        body: { title: 'Project Wide', body: 'Applies everywhere', audience: 'project' },
      });
      assert.equal(sourcelessProjDec.status, 201);
      const invalidDemote = await api(
        server.url,
        API_ROUTES.decisionById(sourcelessProjDec.data.decision.id),
        {
          method: 'PUT',
          token: maya.token,
          body: { expectedRevision: 1, audience: 'room' },
        },
      );
      assert.equal(invalidDemote.status, 400);
      assert.equal(invalidDemote.data.code, 'source_room_required');

      // Cross-project sourceRoomId is rejected (403 cross_project_room)
      const otherProj = await api(server.url, API_ROUTES.projects, {
        method: 'POST',
        token: maya.token,
        body: { name: 'Other', rootPath: '/tmp/other', defaultBranch: 'main' },
      });
      const crossProjDec = await api(server.url, API_ROUTES.projectDecisions(projectId), {
        method: 'POST',
        token: maya.token,
        body: {
          title: 'Cross Project',
          body: 'Wrong room',
          audience: 'room',
          sourceRoomId: otherProj.data.mainRoom.id,
        },
      });
      assert.equal(crossProjDec.status, 403);
      assert.equal(crossProjDec.data.code, 'cross_project_room');
    } finally {
      mayaWs.ws.close();
      raviWs.ws.close();
    }

    // 2. Plan-only room ALLOWS openQuestion (201) while REJECTING createProposal (403 room_plan_only)
    const planRoomRes = await api(server.url, API_ROUTES.projectRooms(projectId), {
      method: 'POST',
      token: maya.token,
      body: { kind: 'session', name: 'Planning Room', planOnly: true },
    });
    const planRoomId = planRoomRes.data.room.id;
    const agentRes = await api(server.url, API_ROUTES.projectAgents(projectId), {
      method: 'POST',
      token: maya.token,
      body: { name: 'Planner', handle: 'planner', provider: 'anthropic', model: 'claude-sonnet-4-6' },
    });
    const agentId = agentRes.data.agent.id;
    const planMsg = await api(server.url, API_ROUTES.roomMessages(planRoomId), {
      method: 'POST',
      token: maya.token,
      body: {
        clientMessageId: 'plan-1',
        roomId: planRoomId,
        text: 'Plan this change @planner',
        individualAgentIds: [agentId],
        allowInviteAgents: true,
      },
    });
    assert.equal(planMsg.status, 201);
    const planAsg = planMsg.data.assignments[0];

    // Active agent in planOnly room MUST be able to ask clarifying questions!
    const planQuestion = await api(server.url, API_ROUTES.roomQuestions(planRoomId), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: planAsg.id,
        attemptId: planAsg.attemptId,
        messageId: planMsg.data.message.id,
        requesterAgentId: agentId,
        requesterName: 'Planner',
        question: 'Should the migration be backward compatible?',
      },
    });
    assert.equal(planQuestion.status, 201);
    assert.equal(planQuestion.data.request.state, 'open');

    const planLease = await api(server.url, API_ROUTES.roomLeaseAcquire(planRoomId), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-plan' },
    });
    const planProp = await api(server.url, API_ROUTES.roomProposals(planRoomId), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: planAsg.id,
        attemptId: planAsg.attemptId,
        agentId,
        agentName: 'Planner',
        turnId: 't-plan',
        hostGeneration: planLease.data.lease.generation,
        kind: 'file_edit',
        relativePath: 'README.md',
        newContent: 'edited',
        reason: 'Should fail in planOnly room',
      },
    });
    assert.equal(planProp.status, 403);
    assert.equal(planProp.data.code, 'room_plan_only');

    // 3. Revoking an agent in a STANDARD (non-plan-only) room sets assignment to 'blocked'
    //    and blocks late update/stream/openQuestion with exact error codes (never room_plan_only)
    const stdMsg = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        clientMessageId: 'std-revoke-1',
        roomId: roomA,
        text: 'Work on this @planner',
        individualAgentIds: [agentId],
        allowInviteAgents: true,
      },
    });
    assert.equal(stdMsg.status, 201);
    const stdAsg = stdMsg.data.assignments[0];

    // Also verify createProposal fills authoritative checkoutPath even when omitted
    const stdLease = await api(server.url, API_ROUTES.roomLeaseAcquire(roomA), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-std' },
    });
    const stdProp = await api(server.url, API_ROUTES.roomProposals(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: stdAsg.id,
        attemptId: stdAsg.attemptId,
        agentId,
        agentName: 'Planner',
        turnId: 't-std',
        hostGeneration: stdLease.data.lease.generation,
        kind: 'file_edit',
        relativePath: 'README.md',
        newContent: 'edited',
        reason: 'Verify authoritative checkoutPath fallback',
      },
    });
    assert.equal(stdProp.status, 201);
    assert.equal(stdProp.data.proposal.checkoutPath, '/tmp/vault');

    await api(server.url, API_ROUTES.roomMemberDelete(roomA, agentId), {
      method: 'DELETE',
      token: maya.token,
    });
    const lateBlockedUpdate = await api(server.url, API_ROUTES.assignmentUpdate(stdAsg.id), {
      method: 'PATCH',
      token: maya.token,
      body: { attemptId: stdAsg.attemptId, status: 'running' },
    });
    assert.equal(lateBlockedUpdate.data.assignment.status, 'blocked');

    const lateBlockedStream = await api(server.url, API_ROUTES.assignmentStream(stdAsg.id), {
      method: 'POST',
      token: maya.token,
      body: { attemptId: stdAsg.attemptId, delta: 'ghost output after revoke' },
    });
    assert.equal(lateBlockedStream.data.ignored, true);

    const lateBlockedQuestion = await api(server.url, API_ROUTES.roomQuestions(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        assignmentId: stdAsg.id,
        attemptId: stdAsg.attemptId,
        messageId: stdMsg.data.message.id,
        requesterAgentId: agentId,
        requesterName: 'Planner',
        question: 'Can a revoked agent ask questions?',
      },
    });
    assert.equal(lateBlockedQuestion.status, 409);
    assert.equal(lateBlockedQuestion.data.code, 'stale_attempt_or_terminal');

    // 4. B13 access_since_sequence on claimAssignmentsForHost + inline member.changed + empty team + final purpose
    const lateAgentRes = await api(server.url, API_ROUTES.projectAgents(projectId), {
      method: 'POST',
      token: maya.token,
      body: { name: 'LateJoiner', handle: 'latejoiner', provider: 'openai', model: 'gpt-4.1' },
    });
    const lateAgentId = lateAgentRes.data.agent.id;

    // Post pre-invite secret in Room A before inviting LateJoiner
    const secretPreMsg = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: { clientMessageId: 'pre-b13', roomId: roomA, text: 'TOP_SECRET_PRE_INVITE_PAYLOAD' },
    });
    const preSeq = secretPreMsg.data.message.sequence;

    // Inline invite via allowInviteAgents -> emits member.changed + sets access_since_sequence
    const inviteMsg = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        clientMessageId: 'post-b13',
        roomId: roomA,
        text: 'Please help @latejoiner',
        individualAgentIds: [lateAgentId],
        allowInviteAgents: true,
      },
    });
    assert.equal(inviteMsg.status, 201);

    const replayAfterInvite = await api(server.url, API_ROUTES.roomEvents(roomA, preSeq), {
      token: maya.token,
    });
    assert.ok(
      replayAfterInvite.data.events.some(
        (e) =>
          e.kind === 'member.changed' &&
          (e.payload?.member?.participantId === lateAgentId ||
            e.payload?.members?.some((m) => m.participantId === lateAgentId))
      )
    );

    const leaseA = await api(server.url, API_ROUTES.roomLeaseAcquire(roomA), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-a' },
    });
    const claimed = await api(server.url, API_ROUTES.roomClaimAssignments(roomA), {
      method: 'POST',
      token: maya.token,
      body: { hostId: 'host-a', generation: leaseA.data.lease.generation },
    });
    assert.equal(claimed.status, 200);
    assert.ok(claimed.data.accessSinceByAgent[lateAgentId] >= preSeq);
    assert.equal(
      claimed.data.messages.some((m) => m.text.includes('TOP_SECRET_PRE_INVITE_PAYLOAD')),
      false
    );

    // Empty team rejected with 400 team_empty
    const emptyTeam = await api(server.url, API_ROUTES.projectTeams(projectId), {
      method: 'POST',
      token: maya.token,
      body: { name: 'Empty Squad', slug: 'empty-squad', memberAgentIds: [] },
    });
    const emptyTeamSend = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        clientMessageId: 'empty-team-1',
        roomId: roomA,
        text: 'Ping empty squad',
        teamSelections: [{ teamId: emptyTeam.data.team.id, revision: emptyTeam.data.team.revision }],
      },
    });
    assert.equal(emptyTeamSend.status, 400);
    assert.equal(emptyTeamSend.data.code, 'team_empty');

    // Final/system purpose suppresses mention dispatch
    const finalNoMention = await api(server.url, API_ROUTES.roomMessages(roomA), {
      method: 'POST',
      token: maya.token,
      body: {
        clientMessageId: 'final-suppress-1',
        roomId: roomA,
        text: 'Summary mentioning @latejoiner',
        purpose: 'final',
        individualAgentIds: [lateAgentId],
      },
    });
    assert.equal(finalNoMention.status, 201);
    assert.equal(finalNoMention.data.assignments.length, 0);
  });
});
