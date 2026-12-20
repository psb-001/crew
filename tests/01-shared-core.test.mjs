import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripCodeSpans,
  extractMentionTokens,
  evaluateMentionAdmission,
  applySplice,
  transformCursor,
  transformSplice,
  computeContextBudget,
  parsePlanFromText,
  computeDiffLines,
  computeUnifiedDiff,
  identityReducer,
  INITIAL_IDENTITY_STATE,
  roomConnectionReducer,
  INITIAL_ROOM_CONNECTION_STATE,
  applyRoomEventToSnapshot,
  outboxReducer,
  INITIAL_OUTBOX_STATE,
  getOutboxForRoom,
  canVoteWithKeyboard,
  fuzzyMatchPath,
} from '../dist/shared/index.mjs';

describe('01 · Shared Core, Mentions, OT, Budget, Plan Parser & Reducers', () => {
  it('strips fenced and inline code spans before extracting @mentions', () => {
    const text = 'Ask @Designer and `@IgnoreInline` and\n```ts\n// @IgnoreFence\n```\nplus @designer (dup) and user@example.com';
    const stripped = stripCodeSpans(text);
    assert.ok(!stripped.includes('@IgnoreInline'));
    assert.ok(!stripped.includes('@IgnoreFence'));
    assert.deepEqual(extractMentionTokens(text), ['designer']);
  });

  it('evaluates Buzz + First Tree mention admission rules (DM outsider, stale team, 32-agent cap, archived)', () => {
    const members = [
      { roomId: 'r1', participantId: 'u1', participantKind: 'human', displayName: 'Owner', handle: 'owner', role: 'owner', canWrite: true, canInvite: true, canApprove: true, joinedAt: 1, accessRevision: 1 },
      { roomId: 'r1', participantId: 'a1', participantKind: 'agent', displayName: 'Designer', handle: 'designer', role: 'agent', canWrite: true, canInvite: false, canApprove: false, joinedAt: 1, accessRevision: 1 },
    ];
    const agents = [
      { id: 'a1', projectId: 'p1', name: 'Designer', handle: 'designer', description: '', instructions: '', provider: 'openai', model: 'gpt-4.1', effort: 'high', capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true }, active: true, version: 1, createdAt: 1, updatedAt: 1 },
      { id: 'a2', projectId: 'p1', name: 'Reviewer', handle: 'reviewer', description: '', instructions: '', provider: 'openai', model: 'gpt-4.1', effort: 'high', capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true }, active: true, version: 1, createdAt: 1, updatedAt: 1 },
    ];
    const teams = [
      { id: 't1', projectId: 'p1', name: 'Review', instructions: '', revision: 9, memberAgentIds: ['a1', 'a2'], updatedAt: 1 },
    ];

    // Fixed DM rejects outsider a2
    const dmRes = evaluateMentionAdmission({
      roomKind: 'dm',
      archived: false,
      members,
      agents,
      teams,
      text: '@designer @reviewer',
      explicitAgentIds: ['a1', 'a2'],
      selectedTeams: [],
    });
    assert.deepEqual(dmRes.resolvedAgentIds, ['a1']);
    assert.ok(dmRes.items.some((i) => i.id === 'a2' && i.status === 'excluded_dm_outsider'));

    // Stale team revision (B02)
    const staleRes = evaluateMentionAdmission({
      roomKind: 'session',
      archived: false,
      members,
      agents,
      teams,
      text: 'Check this',
      explicitAgentIds: [],
      selectedTeams: [{ teamId: 't1', revision: 8 }],
    });
    assert.equal(staleRes.staleTeams.length, 1);
    assert.equal(staleRes.staleTeams[0].currentRevision, 9);

    // Archived room admits nobody
    const archRes = evaluateMentionAdmission({
      roomKind: 'session',
      archived: true,
      members,
      agents,
      teams,
      text: '@designer',
      explicitAgentIds: ['a1'],
      selectedTeams: [],
    });
    assert.deepEqual(archRes.resolvedAgentIds, []);

    // 33-agent cap
    const manyAgents = Array.from({ length: 33 }, (_, i) => ({
      ...agents[0],
      id: `ag_${i}`,
      name: `Agent ${i}`,
      handle: `ag_${i}`,
    }));
    const manyMembers = [
      members[0],
      ...manyAgents.map((a) => ({ ...members[1], participantId: a.id, displayName: a.name, handle: a.handle })),
    ];
    const capRes = evaluateMentionAdmission({
      roomKind: 'session',
      archived: false,
      members: manyMembers,
      agents: manyAgents,
      teams: [],
      text: 'Run all',
      explicitAgentIds: manyAgents.map((a) => a.id),
      selectedTeams: [],
    });
    assert.ok(capRes.errors.some((e) => e.includes('32')));
  });

  it('applies OT splices, shifts cursors accurately, and converges on concurrent edits', () => {
    assert.equal(transformCursor(9, { pos: 3, del: 2, ins: '12345' }), 12);
    const base = 'hello world';
    const a = { pos: 5, del: 1, ins: ' amazing ' };
    const b = { pos: 11, del: 0, ins: '!' };
    const aPrime = transformSplice(a, b, true);
    const bPrime = transformSplice(b, a, false);
    assert.equal(applySplice(applySplice(base, a), bPrime), applySplice(applySplice(base, b), aPrime));
  });

  it('matches MECHANICS.md context budget worked example', () => {
    const res = computeContextBudget(200000, { manualFraction: 0.8, applyQualityCeiling: true });
    assert.equal(res.reserveTokens, 72000);
    assert.equal(res.thresholdTokens, 128000);
    assert.equal(res.recentHistoryCap, 20000);
  });

  it('parses numbered plans skipping fenced code blocks and builds git-safe branches', () => {
    const md = [
      '## Plan',
      '```md',
      '1. Not a step inside code fence',
      '```',
      '1. Update welcome_message wording in welcome.md',
      '2. Verify diff against main checkout',
    ].join('\n');
    const plan = parsePlanFromText(md);
    assert.ok(plan);
    assert.equal(plan.steps.length, 2);
    assert.ok(plan.suggestedBranchName.startsWith('feat/'));
    assert.ok(plan.suggestedSessionName.length <= 50);
  });

  it('computes line diffs and unified diff headers cleanly', () => {
    const diff = computeUnifiedDiff('Hello\n', 'Welcome to Crew\n', 'welcome.md');
    assert.ok(diff.includes('-Hello'));
    assert.ok(diff.includes('+Welcome to Crew'));
    const lines = computeDiffLines('a\nb\n', 'a\nc\n');
    assert.ok(lines.some((l) => l.type === 'del' && l.text === 'b'));
    assert.ok(lines.some((l) => l.type === 'add' && l.text === 'c'));
  });

  it('enforces A01 canceled login guard, A04/B05 connection & out-of-order replay, A13 terminal immutability, and 600ms vote guard', () => {
    // A01 identity reducer
    let idState = INITIAL_IDENTITY_STATE;
    const attempt1 = { attemptId: 'att1', provider: 'local', mode: 'signin', returnScreen: 'home', status: 'pending', generation: 1, createdAt: 1, expiresAt: 999999 };
    const attempt2 = { attemptId: 'att2', provider: 'local', mode: 'signin', returnScreen: 'home', status: 'pending', generation: 2, createdAt: 2, expiresAt: 999999 };
    idState = identityReducer(idState, { type: 'start_login', attempt: attempt1 });
    idState = identityReducer(idState, { type: 'cancel_login', attemptId: 'att1' });
    idState = identityReducer(idState, { type: 'start_login', attempt: attempt2 });
    const acc1 = { id: 'acc1', handle: 'first', displayName: 'First', avatarColor: '#fff', status: 'active', authProvider: 'local', createdAt: 1 };
    const acc2 = { id: 'acc2', handle: 'second', displayName: 'Second', avatarColor: '#fff', status: 'active', authProvider: 'local', createdAt: 2 };
    idState = identityReducer(idState, { type: 'complete_login', attemptId: 'att2', session: { token: 't2', account: acc2, deviceId: 'd1', createdAt: 2 } });
    // Late attempt 1 completion MUST NOT override acc2
    idState = identityReducer(idState, { type: 'complete_login', attemptId: 'att1', session: { token: 't1', account: acc1, deviceId: 'd1', createdAt: 3 } });
    assert.equal(idState.session?.account.id, 'acc2');

    // B05 out-of-order buffering
    let conn = roomConnectionReducer(INITIAL_ROOM_CONNECTION_STATE, { type: 'connect', roomId: 'r1', generation: 1 });
    conn = roomConnectionReducer(conn, { type: 'socket_open', generation: 1 });
    assert.equal(conn.phase, 'joining'); // A04: socket open alone is NOT admitted
    const baseSnapshot = {
      room: { id: 'r1', projectId: 'p1', kind: 'session', name: 'main', slug: 'main', isMain: true, planOnly: false, approvalPolicy: 'owner', archived: false, lastSequence: 10, createdAt: 1, updatedAt: 1 },
      project: { id: 'p1', name: 'P', slug: 'p', ownerAccountId: 'u1', rootPath: '/tmp', defaultBranch: 'main', mode: 'local', setupState: 'host_ready', createdAt: 1, updatedAt: 1 },
      members: [], teams: [], agents: [], messages: [],
      assignments: [{ id: 'as1', messageId: 'm1', roomId: 'r1', agentId: 'a1', agentName: 'A', attemptId: 'at1', attemptNumber: 1, status: 'stopped', hostGeneration: 1, activities: [] }],
      openRequests: [], proposals: [], hostLease: null, decisions: [], presence: [], lastSequence: 10, membershipVersion: 1,
    };
    conn = roomConnectionReducer(conn, { type: 'room_state', generation: 1, snapshot: baseSnapshot });
    assert.equal(conn.phase, 'admitted');
    // Event 12 arrives before 11 -> buffered, missingFromSeq = 11
    conn = roomConnectionReducer(conn, { type: 'room_event', generation: 1, event: { sequence: 12, eventId: 'e12', roomId: 'r1', kind: 'presence.updated', payload: { presence: [] }, createdAt: 2 } });
    assert.equal(conn.lastSequence, 10);
    assert.equal(conn.missingFromSeq, 11);

    // A13 late stream cannot reopen stopped assignment
    const afterLate = applyRoomEventToSnapshot(baseSnapshot, {
      sequence: 11,
      eventId: 'e11',
      roomId: 'r1',
      kind: 'assignment.stream',
      payload: { assignmentId: 'as1', attemptId: 'at1', delta: 'late ghost chunk' },
      createdAt: 3,
    });
    assert.equal(afterLate.assignments[0].status, 'stopped');
    assert.equal(afterLate.assignments[0].streamText, undefined);

    // Outbox account/room isolation (A05/A14)
    let ob = INITIAL_OUTBOX_STATE;
    ob = outboxReducer(ob, { type: 'persist', accountId: 'u1', roomId: 'r1', clientMessageId: 'c1', input: { clientMessageId: 'c1', roomId: 'r1', text: 'hi' }, now: 1 });
    assert.equal(getOutboxForRoom(ob, 'u1', 'r1').length, 1);
    assert.equal(getOutboxForRoom(ob, 'u2', 'r1').length, 0);
    assert.equal(getOutboxForRoom(ob, 'u1', 'r2').length, 0);

    // 600ms keyboard vote safety guard
    assert.equal(canVoteWithKeyboard({ composerFocused: true, composerText: '', proposalShownAt: 1000, lastSentAt: 900, now: 1400 }), false);
    assert.equal(canVoteWithKeyboard({ composerFocused: true, composerText: '', proposalShownAt: 1000, lastSentAt: 900, now: 1700 }), true);
    assert.equal(canVoteWithKeyboard({ composerFocused: true, composerText: 'typing', proposalShownAt: 1000, lastSentAt: 900, now: 5000 }), false);

    // Fuzzy path ranking
    const m1 = fuzzyMatchPath('rv', 'src/renderer/features/room/RoomView.tsx');
    const m2 = fuzzyMatchPath('rv', 'src/service/server.ts');
    assert.ok(m1 && m2 && m1.score > m2.score);
  });

  it('applies ephemeral presence.updated (seq 0) without resetting lastSequence, removes deleted teams/agents/decisions, and guards blocked assignments', () => {
    const baseSnapshot = {
      room: { id: 'r1', projectId: 'p1', kind: 'session', name: 'main', slug: 'main', isMain: true, planOnly: false, approvalPolicy: 'owner', archived: false, lastSequence: 10, createdAt: 1, updatedAt: 1 },
      project: { id: 'p1', name: 'P', slug: 'p', ownerAccountId: 'u1', rootPath: '/tmp', defaultBranch: 'main', mode: 'local', setupState: 'host_ready', createdAt: 1, updatedAt: 1 },
      members: [],
      teams: [{ id: 't1', projectId: 'p1', name: 'Core', slug: 'core', instructions: '', memberAgentIds: ['a1'], revision: 1, createdAt: 1, updatedAt: 1 }],
      agents: [{ id: 'a1', projectId: 'p1', name: 'Builder', handle: 'builder', description: '', provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', instructions: '', capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true }, active: true, version: 1, createdAt: 1, updatedAt: 1 }],
      messages: [],
      assignments: [{ id: 'as-blk', messageId: 'm1', roomId: 'r1', agentId: 'a1', agentName: 'Builder', attemptId: 'att-blk', attemptNumber: 1, status: 'blocked', hostGeneration: 1, activities: [] }],
      openRequests: [],
      proposals: [],
      hostLease: null,
      decisions: [{ id: 'd1', projectId: 'p1', title: 'Auth', body: 'Use JWT', audience: 'project', authorAccountId: 'u1', authorName: 'Maya', reviewerStatus: 'published', revision: 1, deleted: false, createdAt: 1, updatedAt: 1 }],
      presence: [],
      lastSequence: 10,
      membershipVersion: 1,
    };

    // Ephemeral presence.updated (sequence: 0) must apply even when lastSequence === 10, without mutating lastSequence
    const presEvent = {
      sequence: 0,
      eventId: 'pres_1',
      roomId: 'r1',
      kind: 'presence.updated',
      payload: { presence: [{ accountId: 'u1', displayName: 'Maya', handle: 'maya', status: 'online' }] },
      createdAt: 20,
    };
    const afterPres = applyRoomEventToSnapshot(baseSnapshot, presEvent);
    assert.equal(afterPres.presence.length, 1);
    assert.equal(afterPres.presence[0].handle, 'maya');
    assert.equal(afterPres.lastSequence, 10);
    assert.equal(afterPres.room.lastSequence, 10);

    // roomConnectionReducer also applies ephemeral presence.updated immediately without triggering replay
    let conn = roomConnectionReducer(INITIAL_ROOM_CONNECTION_STATE, { type: 'connect', roomId: 'r1', generation: 1 });
    conn = roomConnectionReducer(conn, { type: 'room_state', generation: 1, snapshot: baseSnapshot });
    conn = roomConnectionReducer(conn, { type: 'room_event', generation: 1, event: presEvent });
    assert.equal(conn.phase, 'admitted');
    assert.equal(conn.lastSequence, 10);
    assert.equal(conn.missingFromSeq, null);
    assert.equal(conn.snapshot.presence.length, 1);

    // Deleted team / agent / decision payloads remove records cleanly
    let s = applyRoomEventToSnapshot(afterPres, {
      sequence: 11, eventId: 'e11', roomId: 'r1', kind: 'team.updated',
      payload: { team: baseSnapshot.teams[0], deleted: true, deletedTeamId: 't1' }, createdAt: 21,
    });
    assert.equal(s.teams.length, 0);

    s = applyRoomEventToSnapshot(s, {
      sequence: 12, eventId: 'e12', roomId: 'r1', kind: 'agent.updated',
      payload: { agentId: 'a1', deleted: true, deletedAgentId: 'a1' }, createdAt: 22,
    });
    assert.equal(s.agents.length, 0);

    s = applyRoomEventToSnapshot(s, {
      sequence: 13, eventId: 'e13', roomId: 'r1', kind: 'decision.updated',
      payload: { decisionId: 'd1', deleted: true, deletedDecisionId: 'd1' }, createdAt: 23,
    });
    assert.equal(s.decisions.length, 0);

    // Blocked assignment is terminal and cannot be reopened by late assignment.updated / stream / activity
    s = applyRoomEventToSnapshot(s, {
      sequence: 14, eventId: 'e14', roomId: 'r1', kind: 'assignment.updated',
      payload: { assignment: { ...baseSnapshot.assignments[0], status: 'running' } }, createdAt: 24,
    });
    s = applyRoomEventToSnapshot(s, {
      sequence: 15, eventId: 'e15', roomId: 'r1', kind: 'assignment.stream',
      payload: { assignmentId: 'as-blk', attemptId: 'att-blk', delta: 'should be ignored' }, createdAt: 25,
    });
    s = applyRoomEventToSnapshot(s, {
      sequence: 16, eventId: 'e16', roomId: 'r1', kind: 'assignment.activity',
      payload: { assignmentId: 'as-blk', attemptId: 'att-blk', entry: { id: 'act1', kind: 'notice', label: 'Ghost', status: 'done', timestamp: 26 } }, createdAt: 26,
    });
    assert.equal(s.assignments[0].status, 'blocked');
    assert.equal(s.assignments[0].streamText, undefined);
    assert.equal(s.assignments[0].activities.length, 0);
  });
});
