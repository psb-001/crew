import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  API_ROUTES,
  CLI_APPROVAL_TURN_MARKER,
  isCliManagedProposal,
} from '../dist/shared/index.mjs';
import { startCrewServer } from '../dist/service/index.mjs';
import {
  HostRuntime,
  createAgyCliAdapter,
  createClaudeCliAdapter,
  createCodexCliAdapter,
  createOpenCodeCliAdapter,
  parseAgyStreamLine,
  parseClaudeStreamLine,
  createClaudeStreamParserState,
  parseCodexJsonlLine,
  parseOpenCodeStreamLine,
  resolveProviderTestInput,
  testProviderConnection,
} from '../dist/host/index.mjs';
import { SecretStore } from '../dist/desktop/services.mjs';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeExecutableScript(dir, name, source) {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  await fs.chmod(filePath, 0o755);
  return filePath;
}

async function collectTurnEvents(adapter, input, signal) {
  const events = [];
  for await (const evt of adapter.runTurn(input, signal ?? new AbortController().signal)) {
    events.push(evt);
  }
  return events;
}

async function waitFor(predicate, timeoutMs = 10_000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function apiRaw(baseUrl, route, token, method = 'GET', body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

async function apiJson(baseUrl, route, token, method = 'GET', body) {
  const res = await apiRaw(baseUrl, route, token, method, body);
  if (!res.ok) {
    throw new Error(`${method} ${route} -> ${res.status}: ${JSON.stringify(res.json)}`);
  }
  return res.json;
}

async function createAccount(baseUrl, handle, displayName) {
  const authStart = await apiJson(baseUrl, API_ROUTES.authStart, null, 'POST', {
    provider: 'local',
    mode: 'create',
    returnScreen: 'home',
  });
  return apiJson(baseUrl, API_ROUTES.authComplete, null, 'POST', {
    attemptId: authStart.attempt.attemptId,
    handle,
    displayName,
  });
}

// ============================================================================
// 1. Codex CLI Persistent App-Server (JSON-RPC 2.0): Handshake, Policy Matrix,
//    Multi-Turn Resume, Deterministic Live Steer, Approvals, Mutex & Dispose
// ============================================================================
test('Codex CLI app-server: handshake, developerInstructions, policy matrix, multi-turn resume, deterministic live steer, approvals, mutex & dispose', async () => {
  const dir = await makeTempDir('crew-codex-appserver-');
  const logFile = path.join(dir, 'rpc-log.jsonl');
  const pidFile = path.join(dir, 'pid.txt');
  const adaptersToDispose = [];
  let abortCtrl = null;

  try {
    const fakeCodex = await writeExecutableScript(
      dir,
      'fake-codex',
      `
const fs = require('node:fs');
const readline = require('node:readline');
const logFile = ${JSON.stringify(logFile)};
const pidFile = ${JSON.stringify(pidFile)};

fs.writeFileSync(pidFile, String(process.pid), 'utf8');

if (process.argv[2] !== 'app-server') {
  process.stderr.write('unexpected subcommand: ' + process.argv.slice(2).join(' '));
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify(obj) + '\\n');

let threadCounter = 0;
let turnCounter = 0;
let serverReqId = 9000;
const pendingServerReqs = new Map();
let activeSteerResolver = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);

  // Response to our ServerRequest
  if ((typeof msg.id === 'number' || typeof msg.id === 'string') && !msg.method) {
    const resolver = pendingServerReqs.get(msg.id);
    if (resolver) {
      pendingServerReqs.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex/0.179.0' } });
    return;
  }

  if (msg.method === 'initialized') {
    return;
  }

  if (msg.method === 'thread/start') {
    threadCounter += 1;
    const threadId = 'thr_' + threadCounter;
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'thread/resume') {
    const threadId = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === 'turn/steer') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } });
    if (activeSteerResolver) {
      const fn = activeSteerResolver;
      activeSteerResolver = null;
      fn(msg.params.input?.[0]?.text || '');
    }
    return;
  }

  if (msg.method === 'turn/interrupt') {
    const tid = msg.params?.turnId;
    setImmediate(() => {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (tid) {
        setImmediate(() => {
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params?.threadId, turn: { id: tid, status: 'interrupted', items: [] } } });
        });
      }
    });
    return;
  }

  if (msg.method === 'turn/start') {
    turnCounter += 1;
    const turnId = 'turn_' + turnCounter;
    const threadId = msg.params.threadId;
    const text = msg.params.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });

    const askClient = (method, params) => new Promise((resolve) => {
      const id = ++serverReqId;
      pendingServerReqs.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
    });

    (async () => {
      if (text.includes('DO_APPROVAL_AND_STEER')) {
        send({
          jsonrpc: '2.0',
          method: 'item/reasoning/textDelta',
          params: { threadId, turnId, itemId: 'r1', delta: 'Planning command...' },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: { id: 'cmd_1', type: 'commandExecution', command: 'echo hello', status: 'inProgress' },
          },
        });
        const cmdDecision = await askClient('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'cmd_1',
          command: 'echo hello',
          cwd: msg.params.cwd,
          reason: 'Run echo test',
        });
        const unknownResp = await askClient('experimental/unknownMethod', {});
        const steerPromise = new Promise((resolve) => {
          activeSteerResolver = resolve;
          const timer = setTimeout(() => resolve('NO_STEER'), 4000);
          timer.unref?.();
        });
        // Deterministic ready signal emitted AFTER activeSteerResolver is armed
        send({
          jsonrpc: '2.0',
          method: 'item/reasoning/textDelta',
          params: { threadId, turnId, itemId: 'r_steer', delta: 'READY_FOR_STEER' },
        });
        const steerText = await steerPromise;
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            item: { id: 'cmd_1', type: 'commandExecution', command: 'echo hello', exitCode: 0, status: 'completed' },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: 'am_1',
            delta: 'CMD=' + cmdDecision.result?.decision + ';UNK=' + unknownResp.error?.code + ';STEER=' + steerText + ';PID=' + process.pid,
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId,
            tokenUsage: {
              last: { inputTokens: 50, outputTokens: 20 },
              total: { inputTokens: 50, outputTokens: 20 },
              modelContextWindow: 200000,
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId,
            tokenUsage: {
              last: { inputTokens: 120, outputTokens: 45 },
              total: { inputTokens: 120, outputTokens: 45 },
              modelContextWindow: 200000,
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        });
        return;
      }

      if (text.includes('WAIT_FOR_ABORT')) {
        // Emit deterministic marker once turn/start & turn/started have been sent
        send({
          jsonrpc: '2.0',
          method: 'item/reasoning/textDelta',
          params: { threadId, turnId, itemId: 'r_abort', delta: 'WAIT_FOR_ABORT_READY' },
        });
        return;
      }

      if (text.includes('DO_MULTI_PATH_EDIT')) {
        const editDecision = await askClient('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'fc_1',
          grantRoot: '/etc',
          changes: {
            'ok.ts': { type: 'update', unified_diff: '+ok', move_path: '../../renamed-outside.txt' },
            '../../outside.txt': { type: 'update', unified_diff: '+evil' },
          },
          reason: 'Edit files',
        });
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: 'am_edit', delta: 'EDIT=' + editDecision.result?.decision },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        });
        return;
      }

      // Simple turn with slight delay to test mutex serialization
      await new Promise((r) => setTimeout(r, 25));
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'am_' + turnCounter, delta: 'ECHO:' + text.trim() + ':PID=' + process.pid },
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
      });
    })();
  }
});
`,
    );

    const adapter = createCodexCliAdapter({
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      effort: 'high',
      cwd: dir,
      binaryPath: fakeCodex,
    });
    adaptersToDispose.push(adapter);
    assert.equal(adapter.nativeHarness, true);

    // Turn 1: owner policy + both caps -> sandbox='read-only', approvalPolicy='untrusted';
    // interactive approval + deterministic mid-turn steer triggered on READY_FOR_STEER
    const approvalsSeen = [];
    const turn1Events = [];
    let steerSent = false;
    const turn1Ctrl = new AbortController();
    for await (const evt of adapter.runTurn(
      {
        systemPrompt: 'You are a test agent.',
        messages: [{ role: 'user', content: 'DO_APPROVAL_AND_STEER' }],
        tools: [],
        planOnly: false,
        approvalPolicy: 'owner',
        capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
        requestApproval: async (req) => {
          approvalsSeen.push(req);
          return 'accept';
        },
      },
      turn1Ctrl.signal,
    )) {
      turn1Events.push(evt);
      if (evt.type === 'thinking' && evt.text === 'READY_FOR_STEER') {
        steerSent = await adapter.steerActiveTurn('focus on tests', turn1Ctrl.signal);
      }
    }

    const sessionEvt = turn1Events.find((e) => e.type === 'session_id');
    assert.ok(sessionEvt && sessionEvt.sessionId === 'thr_1');
    const text1 = turn1Events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.match(text1, /CMD=accept;UNK=-32601;STEER=focus on tests;PID=\d+/);
    assert.equal(steerSent, true);
    assert.equal(approvalsSeen.length, 1);
    assert.equal(approvalsSeen[0].kind, 'command');
    assert.equal(approvalsSeen[0].cwd, dir);
    assert.equal(approvalsSeen[0].itemId, 'cmd_1');
    const usageEvents = turn1Events.filter((e) => e.type === 'usage');
    assert.equal(usageEvents.length, 1, 'should emit single final usage on turn/completed (no double-counting)');
    assert.deepEqual(usageEvents[0]?.usage, {
      inputTokens: 120,
      outputTokens: 45,
      contextWindow: 200000,
    });
    assert.ok(turn1Events.some((e) => e.type === 'cli_tool_activity' && e.status === 'running'));
    assert.ok(turn1Events.some((e) => e.type === 'cli_tool_activity' && e.status === 'done'));

    const serverPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    assert.ok(Number.isFinite(serverPid) && serverPid > 0);
    assert.equal(isProcessAlive(serverPid), true);

    // Turn 2: planOnly=true -> sandbox='read-only', approvalPolicy='on-request';
    // auto-declines edit approvals without even invoking callback
    let planCallbackCalled = false;
    const turn2Events = await collectTurnEvents(adapter, {
      systemPrompt: 'ignored on resume',
      messages: [{ role: 'user', content: 'DO_MULTI_PATH_EDIT' }],
      tools: [],
      cliSessionId: 'thr_1',
      planOnly: true,
      approvalPolicy: 'owner',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
      requestApproval: async () => {
        planCallbackCalled = true;
        return 'accept';
      },
    });
    assert.equal(planCallbackCalled, false);
    const text2 = turn2Events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.equal(text2, 'EDIT=decline');

    // Turn 3: split capability (edit-only under auto) -> MUST fail closed to read-only + untrusted;
    // also verify targetPaths includes grantRoot + all changed paths + move_path destination
    let multiPathReq = null;
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'DO_MULTI_PATH_EDIT' }],
      tools: [],
      cliSessionId: 'thr_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true },
      requestApproval: async (req) => {
        multiPathReq = req;
        return 'decline';
      },
    });
    assert.ok(multiPathReq);
    assert.equal(multiPathReq.kind, 'edit');
    assert.ok(Array.isArray(multiPathReq.targetPaths));
    assert.ok(multiPathReq.targetPaths.includes('/etc'));
    assert.ok(multiPathReq.targetPaths.includes('../../outside.txt'));
    assert.ok(
      multiPathReq.targetPaths.includes('../../renamed-outside.txt'),
      'targetPaths must include move_path rename destination',
    );

    // Turn 4: split capability (run-only under auto) -> MUST also stay read-only + untrusted
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'POLICY_SPLIT_RUN_ONLY' }],
      tools: [],
      cliSessionId: 'thr_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: false, runCommand: true, askQuestion: true },
    });

    // Turn 5: approvalPolicy='auto' && proposeEdit && runCommand -> ONLY mode allowing workspace-write + never
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'POLICY_FULL_AUTO' }],
      tools: [],
      cliSessionId: 'thr_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });

    // Concurrent turns on same persistent adapter serialize cleanly without dropping either turn
    const [concA, concB] = await Promise.all([
      collectTurnEvents(adapter, {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'CONCURRENT_A' }],
        tools: [],
        cliSessionId: 'thr_1',
        planOnly: true,
        capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
      }),
      collectTurnEvents(adapter, {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'CONCURRENT_B' }],
        tools: [],
        cliSessionId: 'thr_1',
        planOnly: true,
        capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
      }),
    ]);
    const textA = concA.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    const textB = concB.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.equal(textA, `ECHO:CONCURRENT_A:PID=${serverPid}`);
    assert.equal(textB, `ECHO:CONCURRENT_B:PID=${serverPid}`);

    // Deterministic abort test: wait for WAIT_FOR_ABORT_READY before queuing AFTER_ABORT & aborting
    abortCtrl = new AbortController();
    let resolveWaitReady;
    const waitReadyPromise = new Promise((resolve) => {
      resolveWaitReady = resolve;
    });
    const abortedTurnPromise = (async () => {
      const evts = [];
      for await (const evt of adapter.runTurn(
        {
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'WAIT_FOR_ABORT' }],
          tools: [],
          cliSessionId: 'thr_1',
          planOnly: true,
          capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
        },
        abortCtrl.signal,
      )) {
        evts.push(evt);
        if (evt.type === 'thinking' && evt.text === 'WAIT_FOR_ABORT_READY') {
          resolveWaitReady();
        }
      }
      return evts;
    })();
    await waitReadyPromise;

    const afterAbortTurnPromise = collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'AFTER_ABORT' }],
      tools: [],
      cliSessionId: 'thr_1',
      planOnly: true,
      capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
    });
    abortCtrl.abort();
    await abortedTurnPromise;
    const afterAbortEvts = await afterAbortTurnPromise;
    assert.equal(
      afterAbortEvts.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      `ECHO:AFTER_ABORT:PID=${serverPid}`,
    );

    // Verify tightened RPC contract & complete resolveCodexPolicy matrix
    const loggedLines = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(
      loggedLines.some((m) => JSON.stringify(m).includes('danger-full-access')),
      false,
    );

    const threadStartReq = loggedLines.find((m) => m.method === 'thread/start');
    assert.equal(threadStartReq?.params?.developerInstructions, 'You are a test agent.');
    assert.equal(threadStartReq?.params?.baseInstructions, undefined);
    assert.equal(threadStartReq?.params?.sandbox, 'read-only');
    assert.equal(threadStartReq?.params?.approvalPolicy, 'untrusted');

    const turnStarts = loggedLines.filter((m) => m.method === 'turn/start');
    const threadResumes = loggedLines.filter((m) => m.method === 'thread/resume');

    // Turn 1 (owner + edit + run): read-only / untrusted, no duplicated systemPrompt
    assert.equal(
      String(turnStarts[0]?.params?.input?.[0]?.text ?? '').includes('# System Instructions'),
      false,
      'Turn 1 must not duplicate systemPrompt when developerInstructions was sent in thread/start',
    );
    assert.deepEqual(turnStarts[0]?.params?.sandboxPolicy, { type: 'readOnly' });
    assert.equal(turnStarts[0]?.params?.approvalPolicy, 'untrusted');

    // Turn 2 (planOnly=true): read-only / on-request
    assert.equal(threadResumes[0]?.params?.sandbox, 'read-only');
    assert.equal(threadResumes[0]?.params?.approvalPolicy, 'on-request');
    assert.deepEqual(turnStarts[1]?.params?.sandboxPolicy, { type: 'readOnly' });
    assert.equal(turnStarts[1]?.params?.approvalPolicy, 'on-request');

    // Turn 3 (auto + edit-only split): read-only / untrusted
    assert.equal(threadResumes[1]?.params?.sandbox, 'read-only');
    assert.equal(threadResumes[1]?.params?.approvalPolicy, 'untrusted');
    assert.deepEqual(turnStarts[2]?.params?.sandboxPolicy, { type: 'readOnly' });
    assert.equal(turnStarts[2]?.params?.approvalPolicy, 'untrusted');

    // Turn 4 (auto + run-only split): read-only / untrusted
    assert.equal(threadResumes[2]?.params?.sandbox, 'read-only');
    assert.equal(threadResumes[2]?.params?.approvalPolicy, 'untrusted');
    assert.deepEqual(turnStarts[3]?.params?.sandboxPolicy, { type: 'readOnly' });
    assert.equal(turnStarts[3]?.params?.approvalPolicy, 'untrusted');

    // Turn 5 (auto + edit + run): workspace-write / never
    assert.equal(threadResumes[3]?.params?.sandbox, 'workspace-write');
    assert.equal(threadResumes[3]?.params?.approvalPolicy, 'never');
    assert.deepEqual(turnStarts[4]?.params?.sandboxPolicy, { type: 'workspaceWrite' });
    assert.equal(turnStarts[4]?.params?.approvalPolicy, 'never');

    // turn/interrupt must precede AFTER_ABORT's turn/start
    const interruptIdx = loggedLines.findIndex((m) => m.method === 'turn/interrupt');
    const afterAbortStartIdx = loggedLines.findIndex(
      (m) => m.method === 'turn/start' && String(m.params?.input?.[0]?.text ?? '').includes('AFTER_ABORT'),
    );
    assert.ok(interruptIdx >= 0 && afterAbortStartIdx > interruptIdx);

    // Flag-injection rejection on model
    const badModelAdapter = createCodexCliAdapter({
      provider: 'codex-cli',
      model: '--dangerously-bypass-approvals-and-sandbox',
      cwd: dir,
      binaryPath: fakeCodex,
    });
    adaptersToDispose.push(badModelAdapter);
    const badEvents = await collectTurnEvents(badModelAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(badEvents.length, 1);
    assert.equal(badEvents[0].type, 'error');
    assert.match(badEvents[0].message, /Invalid Codex model name/i);

    // Dispose cleanly terminates persistent server child
    await adapter.dispose();
    await waitFor(() => !isProcessAlive(serverPid), 4_000, 20);
    assert.equal(isProcessAlive(serverPid), false);
  } finally {
    abortCtrl?.abort();
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Codex CLI Automatic Fallback (`codex exec --json` & `exec resume --json`)
// ============================================================================
test('Codex CLI: automatic fallback to codex exec --json & exec resume --json + JSONL parser', async () => {
  const dir = await makeTempDir('crew-codex-fallback-');
  const argsFile = path.join(dir, 'args.jsonl');
  const adaptersToDispose = [];
  let stubAbort = null;

  try {
    const legacyCodex = await writeExecutableScript(
      dir,
      'fake-legacy-codex',
      `
const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
fs.appendFileSync(argsFile, JSON.stringify(process.argv.slice(2)) + '\\n');

if (process.argv[2] === 'app-server') {
  process.stderr.write('unknown subcommand app-server\\n');
  process.exit(2);
}

let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  const isResume = process.argv[3] === 'resume';
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  if (!isResume) {
    emit({ type: 'thread.started', thread_id: 'legacy_thr_9' });
  }
  emit({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } });
  emit({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', exit_code: 0, status: 'completed' } });
  emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: (isResume ? 'RESUMED:' : 'FIRST:') + stdin.trim().slice(-24) } });
  emit({ type: 'turn.completed', usage: { input_tokens: 33, output_tokens: 17 } });
});
`,
    );

    const adapter = createCodexCliAdapter({
      provider: 'codex-cli',
      model: 'o3',
      effort: 'medium',
      cwd: dir,
      binaryPath: legacyCodex,
    });
    adaptersToDispose.push(adapter);

    const firstEvents = await collectTurnEvents(adapter, {
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'HELLO_FALLBACK' }],
      tools: [],
      planOnly: true,
      capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
    });
    assert.equal(firstEvents.find((e) => e.type === 'session_id')?.sessionId, 'legacy_thr_9');
    assert.match(
      firstEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      /FIRST:[\s\S]*HELLO_FALLBACK/,
    );
    assert.deepEqual(firstEvents.find((e) => e.type === 'usage')?.usage, {
      inputTokens: 33,
      outputTokens: 17,
    });

    // Second turn resumes with `-- <sessionId> -` and MUST stay read-only when approvalPolicy !== 'auto'
    const secondEvents = await collectTurnEvents(adapter, {
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'SECOND_TURN' }],
      tools: [],
      cliSessionId: 'legacy_thr_9',
      planOnly: false,
      approvalPolicy: 'owner',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: false },
    });
    assert.match(
      secondEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      /RESUMED:SECOND_TURN/,
    );
    assert.ok(
      secondEvents.some(
        (e) => e.type === 'cli_tool_activity' && e.label.includes('read-only'),
      ),
      'fallback should emit read-only downgrade activity when approvalPolicy !== auto',
    );

    // Third turn with approvalPolicy='auto' AND both capabilities enabled -> workspace-write allowed
    await collectTurnEvents(adapter, {
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'AUTO_FALLBACK' }],
      tools: [],
      cliSessionId: 'legacy_thr_9',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: false },
    });

    // Unsafe cliSessionId starting with '-' must NOT be passed as a flag to exec resume
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'INJECTION_TEST' }],
      tools: [],
      cliSessionId: '--dangerously-bypass-approvals-and-sandbox',
      planOnly: true,
      capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
    });

    const invocations = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(invocations[0], ['app-server', '--stdio']);
    assert.ok(invocations[1].includes('--sandbox') && invocations[1].includes('read-only'));
    assert.ok(
      invocations[2].includes('resume') &&
        invocations[2].includes('--') &&
        invocations[2].includes('legacy_thr_9') &&
        invocations[2].includes('sandbox_mode=read-only'),
      'fallback resume under approvalPolicy=owner must enforce sandbox_mode=read-only',
    );
    assert.ok(
      invocations[3].includes('sandbox_mode=workspace-write'),
      'fallback resume under approvalPolicy=auto with edit+command capabilities allows workspace-write',
    );
    assert.equal(invocations[4].includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(invocations[4][1], '--json');

    // Abort fallback child that ignores SIGTERM -> must be SIGKILL'd (no orphan leak!)
    const stubPidFile = path.join(dir, 'stubborn.pid');
    const stubbornCodex = await writeExecutableScript(
      dir,
      'stubborn-codex',
      `
const fs = require('node:fs');
if (process.argv[2] === 'app-server') {
  process.exit(2);
}
process.on('SIGTERM', () => { /* intentionally ignore SIGTERM */ });
fs.writeFileSync(${JSON.stringify(stubPidFile)}, String(process.pid), 'utf8');
setInterval(() => {}, 1000);
`,
    );
    const stubbornAdapter = createCodexCliAdapter({
      provider: 'codex-cli',
      model: '',
      cwd: dir,
      binaryPath: stubbornCodex,
    });
    adaptersToDispose.push(stubbornAdapter);
    stubAbort = new AbortController();
    const stubPromise = collectTurnEvents(
      stubbornAdapter,
      {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hang' }],
        tools: [],
        planOnly: true,
      },
      stubAbort.signal,
    );
    const stubbornPid = await waitFor(async () => {
      try {
        const txt = (await fs.readFile(stubPidFile, 'utf8')).trim();
        return Number(txt) > 0 ? Number(txt) : false;
      } catch {
        return false;
      }
    }, 3_000);
    stubAbort.abort();
    await stubPromise;
    await waitFor(() => !isProcessAlive(stubbornPid), 4_000, 30);
    assert.equal(isProcessAlive(stubbornPid), false);

    // Direct parser unit checks
    assert.deepEqual(
      parseCodexJsonlLine(JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } })),
      [{ type: 'error', message: 'boom' }],
    );
  } finally {
    stubAbort?.abort();
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Codex CLI App-Server: Legacy v1 Approvals, Cross-Runner Steering Isolation
//    & Mid-Turn Dispose Error Contract
// ============================================================================
test('Codex CLI app-server: v1 execCommandApproval/applyPatchApproval, cross-runner steering isolation & mid-turn dispose error', async () => {
  const dir = await makeTempDir('crew-codex-v1-steer-');
  const pidFile = path.join(dir, 'v1-codex.pid');
  const adaptersToDispose = [];

  try {
    const fakeCodex = await writeExecutableScript(
      dir,
      'fake-codex-v1',
      `
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 100;
const pending = new Map();
let turnSeq = 0;
let steerResolver = null;
const receivedSteers = [];

const ask = (method, params) => new Promise((resolve) => {
  const id = ++reqSeq;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ((typeof msg.id === 'number' || typeof msg.id === 'string') && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex-v1/1.0' } });
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_v1' } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  if (msg.method === 'turn/steer') {
    const steerText = msg.params.input?.[0]?.text || '';
    receivedSteers.push(steerText);
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } });
    if (steerResolver) {
      const fn = steerResolver;
      steerResolver = null;
      fn(steerText);
    }
    return;
  }
  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn_v1_' + turnSeq;
    const threadId = msg.params.threadId;
    const text = msg.params.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });

    (async () => {
      if (text.includes('V1_APPROVALS_AND_STEER')) {
        const execApprove = await ask('execCommandApproval', {
          threadId,
          turnId,
          callId: 'v1_cmd_ok',
          command: ['echo', 'v1-ok'],
          cwd: msg.params.cwd,
          reason: 'allow-exec',
        });
        const execDeny = await ask('execCommandApproval', {
          threadId,
          turnId,
          callId: 'v1_cmd_no',
          command: ['rm', '-rf', 'tmp'],
          cwd: msg.params.cwd,
          reason: 'deny-exec',
        });
        const patchApprove = await ask('applyPatchApproval', {
          threadId,
          turnId,
          callId: 'v1_patch_ok',
          changes: { 'ok.ts': { type: 'update', unified_diff: '+ok' } },
          reason: 'allow-patch',
        });
        const patchDeny = await ask('applyPatchApproval', {
          threadId,
          turnId,
          callId: 'v1_patch_no',
          changes: { 'no.ts': { type: 'update', unified_diff: '+no' } },
          reason: 'deny-patch',
        });

        const steerPromise = new Promise((resolve) => {
          steerResolver = resolve;
          const t = setTimeout(() => resolve('NO_STEER'), 4000);
          t.unref?.();
        });
        send({
          jsonrpc: '2.0',
          method: 'item/reasoning/textDelta',
          params: { threadId, turnId, itemId: 'r_v1', delta: 'READY_FOR_STEER_CHECK' },
        });
        await steerPromise;

        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: 'am_v1',
            delta: JSON.stringify({
              execApprove: execApprove.result,
              execDeny: execDeny.result,
              patchApprove: patchApprove.result,
              patchDeny: patchDeny.result,
              receivedSteers,
            }),
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        });
        return;
      }

      if (text.includes('HOLD_FOR_DISPOSE')) {
        send({
          jsonrpc: '2.0',
          method: 'item/reasoning/textDelta',
          params: { threadId, turnId, itemId: 'r_disp', delta: 'READY_FOR_DISPOSE' },
        });
        // Hold turn open until adapter.dispose() tears down the server
      }
    })();
  }
});
`,
    );

    const adapter = createCodexCliAdapter({
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      cwd: dir,
      binaryPath: fakeCodex,
    });
    adaptersToDispose.push(adapter);

    // 1. Legacy v1 approvals + cross-runner steerActiveTurn signal isolation
    const activeCtrl = new AbortController();
    const wrongCtrl = new AbortController();
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();

    let wrongSteerOk = null;
    let abortedSteerOk = null;
    let activeSteerOk = null;
    const v1Events = [];

    for await (const evt of adapter.runTurn(
      {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'V1_APPROVALS_AND_STEER' }],
        tools: [],
        planOnly: false,
        approvalPolicy: 'owner',
        capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
        requestApproval: async (req) => {
          if (req.detail?.includes('allow-exec') || req.detail?.includes('allow-patch')) {
            return 'accept';
          }
          return 'decline';
        },
      },
      activeCtrl.signal,
    )) {
      v1Events.push(evt);
      if (evt.type === 'thinking' && evt.text === 'READY_FOR_STEER_CHECK') {
        wrongSteerOk = await adapter.steerActiveTurn('wrong-runner steer', wrongCtrl.signal);
        abortedSteerOk = await adapter.steerActiveTurn('aborted steer', abortedCtrl.signal);
        activeSteerOk = await adapter.steerActiveTurn('valid-runner steer', activeCtrl.signal);
      }
    }

    assert.equal(wrongSteerOk, false, 'steerActiveTurn with mismatched signal must return false');
    assert.equal(abortedSteerOk, false, 'steerActiveTurn with aborted signal must return false');
    assert.equal(activeSteerOk, true, 'steerActiveTurn with active turn signal must return true');

    const payloadText = v1Events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    const result = JSON.parse(payloadText);
    assert.deepEqual(result.execApprove, { decision: 'approved' });
    assert.equal(typeof result.execDeny?.decision?.denied?.rejection, 'string');
    assert.deepEqual(result.patchApprove, { decision: 'approved' });
    assert.equal(typeof result.patchDeny?.decision?.denied?.rejection, 'string');
    assert.deepEqual(result.receivedSteers, ['valid-runner steer']);

    const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    assert.equal(isProcessAlive(pid), true);

    // 2. Calling adapter.dispose() mid-turn pushes { type: 'error', code: 'adapter_disposed' } (never clean done!)
    const disposeEvents = [];
    let disposeTriggered = null;
    for await (const evt of adapter.runTurn(
      {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'HOLD_FOR_DISPOSE' }],
        tools: [],
        cliSessionId: 'thr_v1',
        planOnly: true,
        capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
      },
      new AbortController().signal,
    )) {
      disposeEvents.push(evt);
      if (evt.type === 'thinking' && evt.text === 'READY_FOR_DISPOSE' && !disposeTriggered) {
        disposeTriggered = adapter.dispose();
      }
    }
    assert.ok(disposeTriggered, 'expected mid-turn dispose to be triggered');
    await disposeTriggered;

    const disposedErr = disposeEvents.find(
      (e) => e.type === 'error' && e.code === 'adapter_disposed',
    );
    assert.ok(disposedErr, 'mid-turn dispose must emit error with code=adapter_disposed');
    assert.equal(disposedErr.retryable, false);
    assert.equal(
      disposeEvents.some((e) => e.type === 'done'),
      false,
      'mid-turn dispose must never emit a clean done event',
    );

    // Subsequent turn on an already-disposed adapter also yields adapter_disposed
    const postDisposeEvents = await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'AFTER_DISPOSE' }],
      tools: [],
    });
    assert.equal(postDisposeEvents.length, 1);
    assert.equal(postDisposeEvents[0].type, 'error');
    assert.equal(postDisposeEvents[0].code, 'adapter_disposed');

    await waitFor(() => !isProcessAlive(pid), 4_000, 20);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. AGY CLI (`--output-format stream-json`): arg order, mode matrix, dedupe, AGY_ERROR, resume
// ============================================================================
test('AGY CLI adapter: strict flag order before --print=, --disable-slash-commands, mode security matrix, streaming & AGY_ERROR', async () => {
  const dir = await makeTempDir('crew-agy-cli-');
  const argsFile = path.join(dir, 'agy-args.jsonl');
  const adaptersToDispose = [];

  try {
    const fakeAgy = await writeExecutableScript(
      dir,
      'fake-agy',
      `
const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
const argv = process.argv.slice(2);
fs.appendFileSync(argsFile, JSON.stringify(argv) + '\\n');

const printArg = argv.find((a) => a.startsWith('--print='));
if (!printArg || argv[argv.length - 1] !== printArg) {
  process.stderr.write('AGY_ERROR: {"short_error":"--print= must be final arg","error_code":"BAD_ARGS","retryable":false}\\n');
  process.exit(1);
}

if (printArg.includes('TRIGGER_QUOTA')) {
  process.stderr.write('AGY_ERROR: {"short_error":"Quota exhausted","error_code":"RESOURCE_EXHAUSTED","retryable":true}\\n');
  process.exit(1);
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ event: 'init', conversation_id: 'agy_conv_42' });
emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'CORTEX_STEP_TYPE_THINKING', thinking: 'Inspecting workspace' } });
emit({ event: 'step_update', step_update: { step_index: 2, step_type: 'CORTEX_STEP_TYPE_RUN_COMMAND', tool_name: 'run_command', state: 'RUNNING', tool_call: { command: 'git status' } } });
emit({ event: 'step_update', step_update: { step_index: 2, step_type: 'CORTEX_STEP_TYPE_RUN_COMMAND', tool_name: 'run_command', state: 'DONE', tool_call: { command: 'git status' } } });
emit({ event: 'text_delta', text: 'Streamed ' });
emit({ event: 'text_delta', text: 'reply!' });
emit({ event: 'result', result: { conversation_id: 'agy_conv_42', status: 'OK', response: 'Streamed reply!', usage: { input_tokens: 55, output_tokens: 12 } } });
`,
    );

    const adapter = createAgyCliAdapter({
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      cwd: dir,
      binaryPath: fakeAgy,
    });
    adaptersToDispose.push(adapter);
    assert.equal(adapter.nativeHarness, true);

    // Plan-only -> --mode plan
    const planEvents = await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Analyze repo' }],
      tools: [],
      planOnly: true,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });
    // result.response must NOT duplicate already streamed text_delta
    assert.equal(
      planEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      'Streamed reply!',
    );
    assert.equal(planEvents.filter((e) => e.type === 'session_id').length, 1);
    assert.equal(planEvents.find((e) => e.type === 'session_id')?.sessionId, 'agy_conv_42');
    assert.deepEqual(planEvents.find((e) => e.type === 'usage')?.usage, {
      inputTokens: 55,
      outputTokens: 12,
    });

    // approvalPolicy='owner' (non-auto) MUST fail closed to --mode plan + --conversation resume
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Edit file under owner policy' }],
      tools: [],
      cliSessionId: 'agy_conv_42',
      planOnly: false,
      approvalPolicy: 'owner',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });

    // approvalPolicy='auto' + proposeEdit only -> --mode accept-edits
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Auto edit only' }],
      tools: [],
      cliSessionId: 'agy_conv_42',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true },
    });

    // Auto + both capabilities -> --mode auto
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Auto run' }],
      tools: [],
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });

    // AGY_ERROR handling (with --conversation must NOT silently retry/drop conversation on RESOURCE_EXHAUSTED!)
    const errEvents = await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'TRIGGER_QUOTA' }],
      tools: [],
      cliSessionId: 'agy_conv_42',
      planOnly: true,
    });
    const errEvt = errEvents.find((e) => e.type === 'error');
    assert.ok(errEvt);
    assert.equal(errEvt.message, 'Quota exhausted');
    assert.equal(errEvt.code, 'RESOURCE_EXHAUSTED');
    assert.equal(errEvt.retryable, true);

    const calls = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 5, 'RESOURCE_EXHAUSTED must not trigger stale-conversation retry');
    assert.equal(calls[0][calls[0].indexOf('--mode') + 1], 'plan');
    assert.equal(calls[1][calls[1].indexOf('--mode') + 1], 'plan');
    assert.equal(calls[1][calls[1].indexOf('--conversation') + 1], 'agy_conv_42');
    assert.equal(calls[2][calls[2].indexOf('--mode') + 1], 'accept-edits');
    assert.equal(calls[3][calls[3].indexOf('--mode') + 1], 'auto');
    for (const c of calls) {
      assert.equal(c.includes('--dangerously-skip-permissions'), false);
      assert.equal(c.includes('--disable-slash-commands'), true);
      assert.equal(c.includes('--effort'), false, 'gemini-4-neon must omit --effort');
      assert.ok(c[c.length - 1].startsWith('--print='));
    }

    // Invalid model name rejected before spawn
    const badAgy = createAgyCliAdapter({
      provider: 'agy-cli',
      model: '--dangerously-skip-permissions',
      cwd: dir,
      binaryPath: fakeAgy,
    });
    adaptersToDispose.push(badAgy);
    const badEvts = await collectTurnEvents(badAgy, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(badEvts[0].type, 'error');

    // Direct parser smoke check
    assert.deepEqual(parseAgyStreamLine('{"event":"init","conversation_id":"c_1"}'), [
      { type: 'session_id', sessionId: 'c_1' },
    ]);
  } finally {
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. AGY 1.6.1 Real Protocol: step_update agent_response/tool_info, ignored steps,
//    effort gating & conflict retry, CANCELED, usage tokens, denied_actions, stale conversation retry
// ============================================================================
test('AGY 1.6.1 real protocol: step_update agent_response/tool_info, ignored steps, effort gating & retry, CANCELED, usage tokens, denied_actions & stale conversation fallback', async () => {
  const dir = await makeTempDir('crew-agy-161-');
  const argsFile = path.join(dir, 'agy161-args.jsonl');
  const adaptersToDispose = [];

  try {
    const fakeAgy161 = await writeExecutableScript(
      dir,
      'fake-agy-161',
      `
const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
const argv = process.argv.slice(2);
fs.appendFileSync(argsFile, JSON.stringify(argv) + '\\n');

const printArg = argv.find((a) => a.startsWith('--print=')) || '';
const hasEffort = argv.includes('--effort');
const convIdx = argv.indexOf('--conversation');
const convId = convIdx >= 0 ? argv[convIdx + 1] : null;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (printArg.includes('EFFORT_CONFLICT') && hasEffort) {
  process.stderr.write('Error: model custom-model conflicts with --effort\\n');
  process.exit(1);
}

if (printArg.includes('STALE_CONV') && convId === 'stale_conv_999') {
  process.stderr.write('AGY_ERROR: {"short_error":"Conversation stale_conv_999 not found","error_code":"NOT_FOUND","retryable":false}\\n');
  process.exit(1);
}

if (printArg.includes('RETURN_CANCELED')) {
  emit({ event: 'init', conversation_id: 'agy_canceled_1' });
  emit({ event: 'result', result: { conversation_id: 'agy_canceled_1', status: 'CANCELED' } });
  process.exit(0);
}

emit({ event: 'init', conversation_id: convId || 'agy_fresh_161' });
// Ignored non-tool step types MUST NOT emit cli_tool_activity or spurious events
emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'system_message', text: 'sys init' } });
emit({ event: 'step_update', step_update: { step_index: 2, step_type: 'checkpoint', text: 'cp1' } });
// Real tool step with tool_info { name, parameters, output, error }
emit({
  event: 'step_update',
  step_update: {
    step_index: 3,
    step_type: 'tool',
    state: 'RUNNING',
    tool_info: { name: 'read_file', parameters: { file_path: 'src/app.ts' } },
  },
});
emit({
  event: 'step_update',
  step_update: {
    step_index: 3,
    step_type: 'tool',
    state: 'DONE',
    tool_info: { name: 'read_file', parameters: { file_path: 'src/app.ts' }, output: 'export const ok = true;' },
  },
});
emit({
  event: 'step_update',
  step_update: {
    step_index: 4,
    step_type: 'tool',
    state: 'DONE',
    tool_info: {
      name: 'write_file',
      parameters: { file_path: 'src/app.ts' },
      error: { type: 'PermissionDenied', message: 'read-only plan mode' },
    },
  },
});
// Real 1.6.1 agent_response streaming via step_update + text_delta
emit({
  event: 'step_update',
  step_update: { step_index: 5, step_type: 'agent_response', text_delta: 'Hello ' },
});
emit({
  event: 'step_update',
  step_update: { step_index: 5, step_type: 'agent_response', text_delta: 'from 1.6.1!' },
});
emit({ event: 'step_update', step_update: { step_index: 6, step_type: 'finish' } });
emit({
  event: 'result',
  result: {
    conversation_id: convId || 'agy_fresh_161',
    status: 'OK',
    response: 'Hello from 1.6.1!',
    usage: {
      input_tokens: 100,
      cache_read_tokens: 40,
      output_tokens: 20,
      thinking_tokens: 15,
      context_window: 1000000,
    },
    denied_actions: [
      { tool_name: 'write_file', reason: 'Denied by plan mode' },
      'Blocked shell execution',
    ],
  },
});
`,
    );

    // 1. Model with effort suffix (`gemini-4-hydrogen-high`) omits --effort + tests full 1.6.1 stream parsing
    const suffixAdapter = createAgyCliAdapter({
      provider: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
      effort: 'high',
      cwd: dir,
      binaryPath: fakeAgy161,
    });
    adaptersToDispose.push(suffixAdapter);

    const evts1 = await collectTurnEvents(suffixAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'TEST_PROTOCOL' }],
      tools: [],
      planOnly: true,
    });

    // agent_response text_delta streamed cleanly and NOT duplicated by result.response
    assert.equal(
      evts1.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      'Hello from 1.6.1!',
    );
    // tool_info parsing: running (parameters), done (output), error (error object), plus 2 denied_actions;
    // system_message, checkpoint, finish produced ZERO activities
    const toolEvts = evts1.filter((e) => e.type === 'cli_tool_activity');
    assert.equal(toolEvts.length, 5);
    assert.equal(toolEvts[0].toolName, 'read_file');
    assert.equal(toolEvts[0].status, 'running');
    assert.equal(toolEvts[0].detail, 'src/app.ts');
    assert.equal(toolEvts[1].toolName, 'read_file');
    assert.equal(toolEvts[1].status, 'done');
    assert.equal(toolEvts[1].detail, 'export const ok = true;');
    assert.equal(toolEvts[2].toolName, 'write_file');
    assert.equal(toolEvts[2].status, 'error');
    assert.equal(toolEvts[2].detail, 'PermissionDenied: read-only plan mode');
    assert.equal(toolEvts[3].callId, 'agy-denied-1');
    assert.equal(toolEvts[3].toolName, 'write_file');
    assert.equal(toolEvts[3].status, 'error');
    assert.match(toolEvts[3].detail, /Denied by plan mode/);
    assert.equal(toolEvts[4].callId, 'agy-denied-2');
    assert.equal(toolEvts[4].status, 'error');
    assert.match(toolEvts[4].detail, /Blocked shell execution/);

    // Usage combines input_tokens + cache_read_tokens and output_tokens + thinking_tokens
    assert.deepEqual(evts1.find((e) => e.type === 'usage')?.usage, {
      inputTokens: 140,
      outputTokens: 35,
      contextWindow: 1000000,
    });
    assert.equal(evts1.some((e) => e.type === 'done'), true);

    // 2. Direct parser check for ignored step types
    assert.deepEqual(
      parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'finish' } })),
      [],
    );
    assert.deepEqual(
      parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'checkpoint' } })),
      [],
    );
    assert.deepEqual(
      parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'system_message' } })),
      [],
    );

    // 3. gemini-4-neon also omits --effort
    const neonAdapter = createAgyCliAdapter({
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      cwd: dir,
      binaryPath: fakeAgy161,
    });
    adaptersToDispose.push(neonAdapter);
    await collectTurnEvents(neonAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'NEON_CHECK' }],
      tools: [],
      planOnly: true,
    });

    // 4. Auto-retry without --effort when CLI reports effort conflict
    const retryEffortAdapter = createAgyCliAdapter({
      provider: 'agy-cli',
      model: 'custom-model',
      effort: 'high',
      cwd: dir,
      binaryPath: fakeAgy161,
    });
    adaptersToDispose.push(retryEffortAdapter);
    const effortRetryEvts = await collectTurnEvents(retryEffortAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'EFFORT_CONFLICT' }],
      tools: [],
      planOnly: true,
    });
    assert.equal(effortRetryEvts.some((e) => e.type === 'error'), false);
    assert.equal(
      effortRetryEvts.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      'Hello from 1.6.1!',
    );

    // 5. result.status: 'CANCELED' -> error event (and NO done event)
    const canceledEvts = await collectTurnEvents(neonAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'RETURN_CANCELED' }],
      tools: [],
      planOnly: true,
    });
    const canceledErr = canceledEvts.find((e) => e.type === 'error');
    assert.ok(canceledErr);
    assert.match(canceledErr.message, /CANCELED/i);
    assert.equal(canceledEvts.some((e) => e.type === 'done'), false);

    // 6. Stale --conversation auto-retries fresh without --conversation and succeeds
    const staleConvEvts = await collectTurnEvents(neonAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'STALE_CONV' }],
      tools: [],
      cliSessionId: 'stale_conv_999',
      planOnly: true,
    });
    assert.equal(staleConvEvts.some((e) => e.type === 'error'), false);
    assert.equal(staleConvEvts.find((e) => e.type === 'session_id')?.sessionId, 'agy_fresh_161');
    assert.equal(
      staleConvEvts.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      'Hello from 1.6.1!',
    );

    // Verify exact argv progression across all calls
    const calls = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    for (const c of calls) {
      assert.equal(c.includes('--disable-slash-commands'), true);
      assert.ok(c[c.length - 1].startsWith('--print='));
    }
    // Call 0: gemini-4-hydrogen-high omitted --effort
    assert.equal(calls[0].includes('--effort'), false);
    // Call 1: gemini-4-neon omitted --effort
    assert.equal(calls[1].includes('--effort'), false);
    // Call 2 & 3: custom-model passed --effort high, failed conflict, retried without --effort
    assert.equal(calls[2].includes('--effort'), true);
    assert.equal(calls[2][calls[2].indexOf('--effort') + 1], 'high');
    assert.equal(calls[3].includes('--effort'), false);
    // Call 5 & 6: STALE_CONV first tried --conversation stale_conv_999, then retried without --conversation
    assert.equal(calls[5][calls[5].indexOf('--conversation') + 1], 'stale_conv_999');
    assert.equal(calls[6].includes('--conversation'), false);
  } finally {
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Claude Code CLI (`--output-format stream-json`): streaming, dedupe, permissions, resume
// ============================================================================
test('Claude Code CLI adapter: stream-json deduplication, permission modes, --append-system-prompt=, resume & security', async () => {
  const dir = await makeTempDir('crew-claude-cli-');
  const argsFile = path.join(dir, 'claude-args.jsonl');
  let adapter = null;

  try {
    const fakeClaude = await writeExecutableScript(
      dir,
      'fake-claude',
      `
const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
fs.appendFileSync(argsFile, JSON.stringify(process.argv.slice(2)) + '\\n');
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: 'claude_sess_7' });
  emit({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'Read' } } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/index.ts' } }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const x = 1;', is_error: false }] } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking export' } } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Looks good.' } } });
  // Duplicate assistant snapshot after deltas must NOT emit text_delta twice
  emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Checking export' }, { type: 'text', text: 'Looks good.' }] } });
  emit({ type: 'result', subtype: 'success', session_id: 'claude_sess_7', usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 25 } });
});
`,
    );

    adapter = createClaudeCliAdapter({
      provider: 'claude-cli',
      model: 'claude-sonnet-4-6',
      cwd: dir,
      binaryPath: fakeClaude,
    });
    assert.equal(adapter.nativeHarness, true);

    const events1 = await collectTurnEvents(adapter, {
      systemPrompt: 'Be thorough.',
      messages: [{ role: 'user', content: 'Review src/index.ts' }],
      tools: [],
      planOnly: true,
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });
    assert.equal(events1.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'Looks good.');
    assert.equal(events1.filter((e) => e.type === 'thinking').map((e) => e.text).join(''), 'Checking export');
    assert.deepEqual(events1.find((e) => e.type === 'usage')?.usage, {
      inputTokens: 150,
      outputTokens: 25,
    });
    const toolDone = events1.find(
      (e) => e.type === 'cli_tool_activity' && e.callId === 'tu_1' && e.status === 'done',
    );
    assert.ok(toolDone && toolDone.toolName === 'Read');

    // Second turn under approvalPolicy='owner' MUST stay in read-only 'plan' mode (no unapproved mutations!)
    await collectTurnEvents(adapter, {
      systemPrompt: 'Be thorough.',
      messages: [{ role: 'user', content: 'Suggest fix under owner policy' }],
      tools: [],
      cliSessionId: 'claude_sess_7',
      planOnly: false,
      approvalPolicy: 'owner',
      capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true },
    });

    // Third turn with approvalPolicy='auto' & proposeEdit -> acceptEdits, --resume, no --append-system-prompt=
    await collectTurnEvents(adapter, {
      systemPrompt: 'Be thorough.',
      messages: [{ role: 'user', content: 'Now apply fix' }],
      tools: [],
      cliSessionId: 'claude_sess_7',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true },
    });

    const calls = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls[0][calls[0].indexOf('--permission-mode') + 1], 'plan');
    assert.equal(
      calls[0].some((a) => a.startsWith('--append-system-prompt=')),
      true,
      'initial turn must pass --append-system-prompt=<prompt> as a single = token',
    );
    assert.ok(calls[0].includes('--append-system-prompt=Be thorough.'));
    assert.equal(calls[1][calls[1].indexOf('--permission-mode') + 1], 'plan');
    assert.equal(calls[1][calls[1].indexOf('--resume') + 1], 'claude_sess_7');
    assert.equal(
      calls[1].some((a) => a.startsWith('--append-system-prompt=')),
      false,
    );
    assert.equal(calls[2][calls[2].indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(calls[2][calls[2].indexOf('--resume') + 1], 'claude_sess_7');
    assert.equal(
      calls[2].some((a) => a.startsWith('--append-system-prompt=')),
      false,
    );
    for (const c of calls) {
      assert.equal(c.includes('--dangerously-skip-permissions'), false);
    }

    // Direct parser state check
    const pState = createClaudeStreamParserState();
    assert.deepEqual(
      parseClaudeStreamLine(JSON.stringify({ type: 'system', session_id: 's1' }), pState),
      [{ type: 'session_id', sessionId: 's1' }],
    );
  } finally {
    await adapter?.dispose?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. OpenCode CLI (`opencode run --standalone --format json --thinking`):
//    stdin, multi-step tools, OPENCODE_CONFIG_CONTENT security matrix & model validation
// ============================================================================
test('OpenCode CLI adapter: --standalone, stdin delivery, multi-step tool_use, --session resume, OPENCODE_CONFIG_CONTENT matrix & model validation', async () => {
  const dir = await makeTempDir('crew-opencode-cli-');
  const argsFile = path.join(dir, 'opencode-args.jsonl');
  const adaptersToDispose = [];

  try {
    const fakeOpenCode = await writeExecutableScript(
      dir,
      'fake-opencode',
      `
const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  fs.appendFileSync(
    argsFile,
    JSON.stringify({
      argv: process.argv.slice(2),
      stdin,
      permission: process.env.OPENCODE_PERMISSION || null,
      configContent: process.env.OPENCODE_CONFIG_CONTENT || null,
    }) + '\\n',
  );
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'step_start', sessionID: 'ses_oc_1' });
  emit({ type: 'reasoning', sessionID: 'ses_oc_1', part: { text: 'Reading README' } });
  emit({ type: 'tool_use', sessionID: 'ses_oc_1', part: { id: 'prt_1', tool: 'read', state: { status: 'completed', input: { filePath: 'README.md' }, title: 'README.md', output: '# Hi' } } });
  emit({ type: 'step_finish', sessionID: 'ses_oc_1', part: { reason: 'tool-calls', tokens: { input: 20, output: 10, reasoning: 5, cache: { read: 100 } } } });
  emit({ type: 'text', sessionID: 'ses_oc_1', part: { text: 'Done reading README.' } });
  emit({ type: 'step_finish', sessionID: 'ses_oc_1', part: { reason: 'stop', tokens: { input: 10, output: 15, reasoning: 0, cache: { read: 50 } } } });
});
`,
    );

    const adapter = createOpenCodeCliAdapter({
      provider: 'opencode-cli',
      model: 'openai/gpt-5',
      cwd: dir,
      binaryPath: fakeOpenCode,
    });
    adaptersToDispose.push(adapter);
    assert.equal(adapter.nativeHarness, true);

    // Turn 1: planOnly=true with approvalPolicy='auto' -> read-only (--agent plan + deny edit/shell/external_directory)
    const events1 = await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Check README' }],
      tools: [],
      planOnly: true,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });
    assert.equal(events1.filter((e) => e.type === 'session_id').length, 1);
    assert.equal(events1.find((e) => e.type === 'session_id')?.sessionId, 'ses_oc_1');
    assert.equal(events1.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'Done reading README.');
    assert.equal(events1.filter((e) => e.type === 'done').length, 1);
    const usages = events1.filter((e) => e.type === 'usage');
    assert.equal(usages.length, 2);
    assert.deepEqual(usages[0].usage, { inputTokens: 120, outputTokens: 15 });
    assert.deepEqual(usages[1].usage, { inputTokens: 60, outputTokens: 15 });

    // Turn 2: approvalPolicy='owner' (non-auto) -> read-only (--agent plan + deny edit/shell/external_directory)
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Inspect under owner policy' }],
      tools: [],
      cliSessionId: 'ses_oc_1',
      planOnly: false,
      approvalPolicy: 'owner',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });

    // Turn 3: approvalPolicy='auto' + edit-only -> --auto + deny shell & external_directory
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Edit without shell' }],
      tools: [],
      cliSessionId: 'ses_oc_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: false, askQuestion: true },
    });

    // Turn 4: approvalPolicy='auto' + run-only -> --auto + deny edit & external_directory
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Run without edit' }],
      tools: [],
      cliSessionId: 'ses_oc_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: false, runCommand: true, askQuestion: true },
    });

    // Turn 5: !planOnly && approvalPolicy='auto' && proposeEdit && runCommand -> --auto + deny external_directory
    await collectTurnEvents(adapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Apply changes' }],
      tools: [],
      cliSessionId: 'ses_oc_1',
      planOnly: false,
      approvalPolicy: 'auto',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });

    const calls = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 5);
    for (const c of calls) {
      assert.equal(c.argv.includes('--standalone'), true, 'OpenCode must always pass --standalone');
      assert.equal(c.permission, null, 'legacy OPENCODE_PERMISSION must not be set');
      const parsedCfg = JSON.parse(c.configContent);
      assert.ok(
        parsedCfg.permissions.some(
          (r) => r.action === 'external_directory' && r.resource === '*' && r.effect === 'deny',
        ),
        'external_directory must always be denied',
      );
    }

    // Mode 1: planOnly read-only
    assert.equal(calls[0].argv.includes('--auto'), false);
    assert.equal(calls[0].argv[calls[0].argv.indexOf('--agent') + 1], 'plan');
    assert.deepEqual(JSON.parse(calls[0].configContent), {
      permissions: [
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
    });
    assert.ok(calls[0].stdin.includes('Check README'));

    // Mode 2: owner non-auto read-only
    assert.equal(calls[1].argv.includes('--auto'), false);
    assert.equal(calls[1].argv[calls[1].argv.indexOf('--agent') + 1], 'plan');
    assert.deepEqual(JSON.parse(calls[1].configContent), {
      permissions: [
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
    });

    // Mode 3: edit-only under auto
    assert.equal(calls[2].argv.includes('--auto'), true);
    assert.equal(calls[2].argv.includes('--agent'), false);
    assert.deepEqual(JSON.parse(calls[2].configContent), {
      permissions: [
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
    });

    // Mode 4: run-only under auto
    assert.equal(calls[3].argv.includes('--auto'), true);
    assert.equal(calls[3].argv.includes('--agent'), false);
    assert.deepEqual(JSON.parse(calls[3].configContent), {
      permissions: [
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
    });

    // Mode 5: full auto (edit + run)
    assert.equal(calls[4].argv.includes('--auto'), true);
    assert.equal(calls[4].argv.includes('--agent'), false);
    assert.deepEqual(JSON.parse(calls[4].configContent), {
      permissions: [
        { action: 'external_directory', resource: '*', effect: 'deny' },
      ],
    });
    assert.equal(calls[4].argv[calls[4].argv.indexOf('--session') + 1], 'ses_oc_1');
    assert.equal(calls[4].stdin, 'Apply changes');

    // OpenCode model validation: reject models without provider/model format
    const noSlashAdapter = createOpenCodeCliAdapter({
      provider: 'opencode-cli',
      model: 'gpt-5',
      cwd: dir,
      binaryPath: fakeOpenCode,
    });
    adaptersToDispose.push(noSlashAdapter);
    const noSlashEvts = await collectTurnEvents(noSlashAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(noSlashEvts.length, 1);
    assert.equal(noSlashEvts[0].type, 'error');
    assert.match(noSlashEvts[0].message, /provider\/model/i);

    const flagModelAdapter = createOpenCodeCliAdapter({
      provider: 'opencode-cli',
      model: '--evil/model',
      cwd: dir,
      binaryPath: fakeOpenCode,
    });
    adaptersToDispose.push(flagModelAdapter);
    const flagModelEvts = await collectTurnEvents(flagModelAdapter, {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(flagModelEvts.length, 1);
    assert.equal(flagModelEvts[0].type, 'error');
    assert.match(flagModelEvts[0].message, /provider\/model/i);

    // Direct parser unit check: step_finish reason='tool-calls' emits usage, not done
    const stepEvts = parseOpenCodeStreamLine(
      JSON.stringify({ type: 'step_finish', sessionID: 's', part: { reason: 'tool-calls', tokens: { input: 1, output: 2 } } }),
    );
    assert.equal(stepEvts.some((e) => e.type === 'done'), false);
    assert.equal(stepEvts.some((e) => e.type === 'usage'), true);
  } finally {
    await Promise.allSettled(adaptersToDispose.map((a) => a.dispose?.()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Full E2E: CrewServer + HostRuntime + AgentRunner + Persistent Codex CLI Harness
//    (Approval Bridge, Dangling Symlink & Path/Command Containment, Closeout & Operation Journal)
// ============================================================================
test('E2E HostRuntime + AgentRunner with persistent local Codex CLI: containment, dangling symlink, move_path, unapproved result 409, operation journal closeout & reject', async () => {
  const dir = await makeTempDir('crew-cli-e2e-');
  const checkoutDir = path.join(dir, 'repo');
  const subDir = path.join(checkoutDir, 'sub');
  const dbPath = path.join(dir, 'crew.sqlite');
  const pidFile = path.join(dir, 'codex.pid');
  const releaseOkCmdGate = path.join(dir, 'release-ok-cmd.gate');
  let server = null;
  let hostRuntime = null;

  try {
    await fs.mkdir(subDir, { recursive: true });
    await fs.mkdir(path.join(checkoutDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(checkoutDir, 'hello.txt'), 'world\n', 'utf8');
    await fs.writeFile(path.join(checkoutDir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');

    // Create a dangling symlink inside checkout pointing to a non-existent file outside checkout
    const outsideDanglingTarget = path.join(
      os.tmpdir(),
      `outside-crew-escape-${process.pid}-${Date.now()}.txt`,
    );
    await fs.symlink(outsideDanglingTarget, path.join(checkoutDir, 'dangling-link'));

    const fakeCodex = await writeExecutableScript(
      dir,
      'fake-codex-e2e',
      `
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const releaseOkCmdGate = ${JSON.stringify(releaseOkCmdGate)};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 500;
const pending = new Map();
let turnCount = 0;

const ask = (method, params) => new Promise((resolve) => {
  const id = ++reqSeq;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const waitForFile = (filePath) => new Promise((resolve) => {
  const timer = setInterval(() => {
    if (fs.existsSync(filePath)) {
      clearInterval(timer);
      resolve();
    }
  }, 15);
  timer.unref?.();
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ((typeof msg.id === 'number' || typeof msg.id === 'string') && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex-e2e/1.0' } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_e2e_1' } } });
  } else if (msg.method === 'thread/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
  } else if (msg.method === 'turn/start') {
    turnCount += 1;
    const turnId = 'turn_e2e_' + turnCount;
    const threadId = msg.params.threadId;
    const text = msg.params.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });

    (async () => {
      if (turnCount === 1) {
        // Stream 60 rapid reasoning token deltas (must coalesce into 1 Reasoning activity row!)
        for (let i = 0; i < 60; i++) {
          send({
            jsonrpc: '2.0',
            method: 'item/reasoning/textDelta',
            params: { threadId, turnId, itemId: 'r_burst', delta: 'tok' + i + ' ' },
          });
        }
        // Containment checks — ALL of these MUST be auto-declined with ZERO proposals created:
        const emptyEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'empty_edit',
          reason: 'Opaque edit with no paths',
        });
        const evilEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'evil_1',
          changes: { '../escape.txt': { type: 'update', unified_diff: '+pwn' } },
          reason: 'Should be declined',
        });
        const danglingEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'dangling_1',
          changes: { 'dangling-link': { type: 'update', unified_diff: '+escape' } },
          reason: 'Dangling symlink escape (relative)',
        });
        const danglingAbsEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'dangling_abs',
          changes: { [${JSON.stringify(path.join(checkoutDir, 'dangling-link'))}]: { type: 'update', unified_diff: '+escape' } },
          reason: 'Dangling symlink escape (absolute)',
        });
        const movePathEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'move_1',
          changes: { 'hello.txt': { type: 'update', move_path: '../../outside.txt', unified_diff: '+move' } },
          reason: 'Move path escape',
        });
        const movePathCamelEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'move_2',
          changes: [{ path: 'hello.txt', kind: { type: 'update', movePath: '../../outside2.txt' } }],
          reason: 'MovePath camel escape',
        });
        const evilCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'evil_cmd',
          command: 'ls',
          cwd: '/tmp',
          reason: 'Escaping cwd',
        });
        const emptyCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'empty_cmd',
          command: '',
          cwd: ${JSON.stringify(checkoutDir)},
          reason: 'Empty command',
        });
        const blankCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'blank_cmd',
          command: '   ',
          cwd: ${JSON.stringify(checkoutDir)},
          reason: 'Whitespace command',
        });
        const missingCwdCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'missing_cwd_cmd',
          command: 'echo hi',
          cwd: ${JSON.stringify(path.join(checkoutDir, 'missing-subdir'))},
          reason: 'Missing cwd',
        });
        const fileCwdCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'file_cwd_cmd',
          command: 'echo hi',
          cwd: ${JSON.stringify(path.join(checkoutDir, 'hello.txt'))},
          reason: 'Non-directory file cwd',
        });

        // Proposal 1: Valid in-checkout subdirectory command approval -> approved -> claimed -> applied (exit 0)
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: { id: 'ok_cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
          },
        });
        const okCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'ok_cmd',
          command: 'npm test',
          cwd: ${JSON.stringify(subDir)},
          reason: 'Run test suite in sub/',
        });
        // Hold completion until test verifies operation_journal is in 'claimed' state!
        await waitForFile(releaseOkCmdGate);
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            item: { id: 'ok_cmd', type: 'commandExecution', command: 'npm test', exitCode: 0, aggregatedOutput: 'All tests passed', status: 'completed' },
          },
        });

        // Proposal 2: Valid command approval -> approved -> closes out with exitCode=1 -> failed!
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: { id: 'fail_cmd', type: 'commandExecution', command: 'npm run lint', status: 'inProgress' },
          },
        });
        const failCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'fail_cmd',
          command: 'npm run lint',
          cwd: ${JSON.stringify(checkoutDir)},
          reason: 'Run linter',
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            item: { id: 'fail_cmd', type: 'commandExecution', command: 'npm run lint', exitCode: 1, aggregatedOutput: 'Lint error', status: 'completed' },
          },
        });

        // Proposal 3: Valid command approval -> human REJECTS -> Codex gets 'decline' & no operation claimed
        const rejCmd = await ask('item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'rej_cmd',
          command: 'git reset --hard',
          cwd: ${JSON.stringify(checkoutDir)},
          reason: 'Risky command',
        });

        // Proposal 4: Valid in-checkout file_edit approval -> approved -> applied!
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: {
              id: 'ok_edit',
              type: 'fileChange',
              changes: { 'src/app.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\\n-export const v = 1;\\n+export const v = 2;' } },
              status: 'inProgress',
            },
          },
        });
        const okEdit = await ask('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'ok_edit',
          changes: { 'src/app.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\\n-export const v = 1;\\n+export const v = 2;' } },
          reason: 'Bump version constant',
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            item: {
              id: 'ok_edit',
              type: 'fileChange',
              changes: { 'src/app.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\\n-export const v = 1;\\n+export const v = 2;' } },
              status: 'completed',
            },
          },
        });

        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: 'msg_1',
            delta: JSON.stringify({
              emptyEdit: emptyEdit.result?.decision,
              evilEdit: evilEdit.result?.decision,
              danglingEdit: danglingEdit.result?.decision,
              danglingAbsEdit: danglingAbsEdit.result?.decision,
              movePathEdit: movePathEdit.result?.decision,
              movePathCamelEdit: movePathCamelEdit.result?.decision,
              evilCmd: evilCmd.result?.decision,
              emptyCmd: emptyCmd.result?.decision,
              blankCmd: blankCmd.result?.decision,
              missingCwdCmd: missingCwdCmd.result?.decision,
              fileCwdCmd: fileCwdCmd.result?.decision,
              okCmd: okCmd.result?.decision,
              failCmd: failCmd.result?.decision,
              rejCmd: rejCmd.result?.decision,
              okEdit: okEdit.result?.decision,
              pid: process.pid,
            }),
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: 'msg_2',
            delta: 'T2:resumed=' + threadId + ',pid=' + process.pid + ',prompt=' + text.trim(),
          },
        });
      }
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
    })();
  }
});
`,
    );

    server = await startCrewServer({ dbPath, port: 0 });
    hostRuntime = new HostRuntime({
      serviceUrl: server.url,
      wsUrl: server.wsUrl,
      adapterFactory: (agent, ctx) =>
        createCodexCliAdapter({
          provider: agent.provider,
          model: agent.model,
          effort: agent.effort,
          cwd: ctx.checkoutPath,
          binaryPath: fakeCodex,
        }),
    });

    const auth = await createAccount(server.url, 'cliowner', 'CLI Owner');
    const token = auth.session.token;

    const projRes = await apiJson(server.url, API_ROUTES.projects, token, 'POST', {
      name: 'CLI Harness Repo',
      rootPath: checkoutDir,
      defaultBranch: 'main',
    });
    const project = projRes.project;
    const room = projRes.mainRoom;

    const agentRes = await apiJson(server.url, API_ROUTES.projectAgents(project.id), token, 'POST', {
      name: 'Codex CLI',
      handle: 'codex',
      description: 'Local Codex CLI agent',
      instructions: 'Be concise.',
      provider: 'codex-cli',
      model: '',
      effort: 'high',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });
    const agent = agentRes.agent;
    assert.equal(agent.provider, 'codex-cli');
    assert.equal(agent.model, '');

    await apiJson(server.url, API_ROUTES.roomMembers(room.id), token, 'POST', {
      participantId: agent.id,
      participantKind: 'agent',
      role: 'agent',
    });

    await hostRuntime.startForRoom({
      roomId: room.id,
      projectId: project.id,
      checkoutPath: checkoutDir,
      authToken: token,
    });

    // Turn 1: send message mentioning @codex
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'cli_m1',
      text: '@codex please run checks',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });

    // Proposal 1 (ok_cmd): wait for valid subdirectory command proposal
    const propOkCmd = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.proposals.find((p) => p.status === 'proposed' && p.command === 'npm test');
    });
    assert.equal(propOkCmd.kind, 'command');
    const canonicalSubDir = await fs.realpath(subDir);
    assert.equal(propOkCmd.cwd, canonicalSubDir);
    assert.equal(isCliManagedProposal(propOkCmd), true);
    assert.ok(propOkCmd.turnId.includes(CLI_APPROVAL_TURN_MARKER));

    // Unapproved CLI execution bypass MUST be blocked (409 proposal_not_approved) and MUST NOT wake AgentRunner!
    const bypassRes = await apiRaw(server.url, API_ROUTES.proposalResult(propOkCmd.id), token, 'POST', {
      operationId: 'op_forged',
      hostGeneration: propOkCmd.hostGeneration,
      status: 'applied',
      commandExitCode: 0,
    });
    assert.equal(bypassRes.status, 409);
    assert.equal(bypassRes.json?.code, 'proposal_not_approved');
    const stillProposedSnap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
    assert.equal(stillProposedSnap.snapshot.proposals.length, 1);
    assert.equal(stillProposedSnap.snapshot.proposals[0].status, 'proposed');
    const waitingAsg = stillProposedSnap.snapshot.assignments.find((a) => a.agentId === agent.id);
    assert.equal(waitingAsg?.status, 'waiting', 'unapproved /result 409 must never wake AgentRunner');

    // Legitimately approve Proposal 1 -> verify operation_journal transitions 'claimed' -> 'applied'
    const approve1 = await apiJson(server.url, `/api/proposals/${propOkCmd.id}/decide`, token, 'POST', {
      decision: 'approve',
    });
    assert.ok(approve1.operationId);
    const op1Claimed = server.store.getOperationRecord(approve1.operationId);
    assert.equal(op1Claimed?.status, 'claimed');
    await fs.writeFile(releaseOkCmdGate, 'go', 'utf8');

    await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      const p = snap.snapshot.proposals.find((x) => x.id === propOkCmd.id);
      return p?.status === 'applied' ? p : false;
    });
    assert.equal(server.store.getOperationRecord(approve1.operationId)?.status, 'applied');

    // Proposal 2 (fail_cmd): approve -> exits with code 1 -> proposal.status='failed', operation='failed'
    const propFailCmd = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.proposals.find((p) => p.status === 'proposed' && p.command === 'npm run lint');
    });
    const approve2 = await apiJson(server.url, `/api/proposals/${propFailCmd.id}/decide`, token, 'POST', {
      decision: 'approve',
    });
    assert.ok(approve2.operationId);
    const closedFailCmd = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      const p = snap.snapshot.proposals.find((x) => x.id === propFailCmd.id);
      return p?.status === 'failed' ? p : false;
    });
    assert.equal(closedFailCmd.commandExitCode, 1);
    assert.equal(server.store.getOperationRecord(approve2.operationId)?.status, 'failed');

    // Proposal 3 (rej_cmd): human rejects -> Codex receives 'decline' & NO operation claimed
    const propRejCmd = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.proposals.find((p) => p.status === 'proposed' && p.command === 'git reset --hard');
    });
    const reject3 = await apiJson(server.url, `/api/proposals/${propRejCmd.id}/decide`, token, 'POST', {
      decision: 'reject',
      rejectionReason: 'Too risky',
    });
    assert.equal(reject3.proposal.status, 'rejected');
    assert.equal(reject3.operationId, undefined);
    assert.equal(reject3.proposal.operationId, undefined);
    const rejOpCount = Number(
      server.store.db
        .prepare('SELECT COUNT(*) AS cnt FROM operation_journal WHERE proposal_id = ?')
        .get(propRejCmd.id)?.cnt ?? -1,
    );
    assert.equal(rejOpCount, 0, 'rejected proposal must not create an operation_journal entry');

    // Proposal 4 (ok_edit): valid in-checkout file_edit proposal with relativePath & diff -> approved -> applied
    const propOkEdit = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.proposals.find((p) => p.status === 'proposed' && p.kind === 'file_edit');
    });
    assert.equal(propOkEdit.relativePath, 'src/app.ts');
    assert.match(propOkEdit.diff ?? '', /\+export const v = 2;/);
    const approve4 = await apiJson(server.url, `/api/proposals/${propOkEdit.id}/decide`, token, 'POST', {
      decision: 'approve',
    });
    assert.ok(approve4.operationId);

    // Wait for Turn 1 final assistant message & Proposal 4 closeout
    const turn1Msg = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find(
        (m) => m.authorKind === 'agent' && m.text.startsWith('{'),
      );
    });
    const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    const t1Summary = JSON.parse(turn1Msg.text);
    assert.deepEqual(t1Summary, {
      emptyEdit: 'decline',
      evilEdit: 'decline',
      danglingEdit: 'decline',
      danglingAbsEdit: 'decline',
      movePathEdit: 'decline',
      movePathCamelEdit: 'decline',
      evilCmd: 'decline',
      emptyCmd: 'decline',
      blankCmd: 'decline',
      missingCwdCmd: 'decline',
      fileCwdCmd: 'decline',
      okCmd: 'accept',
      failCmd: 'accept',
      rejCmd: 'decline',
      okEdit: 'accept',
      pid,
    });

    const snapAfterT1 = await waitFor(async () => {
      const res = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      const editProp = res.snapshot.proposals.find((p) => p.id === propOkEdit.id);
      return editProp?.status === 'applied' ? res : false;
    });
    // ONLY the 4 valid proposals were ever created (ZERO proposals for any of the 9 containment violations!)
    assert.equal(snapAfterT1.snapshot.proposals.length, 4);
    assert.equal(server.store.getOperationRecord(approve4.operationId)?.status, 'applied');
    const t1Assignment = snapAfterT1.snapshot.assignments.find((a) => a.agentId === agent.id);
    assert.ok(t1Assignment);
    const thinkingRows = t1Assignment.activities.filter((a) => a.kind === 'thinking');
    assert.equal(thinkingRows.length, 1, '60 thinking deltas must coalesce into 1 Reasoning activity row');
    assert.ok(thinkingRows[0].detail.includes('tok0') && thinkingRows[0].detail.includes('tok59'));
    assert.equal(thinkingRows[0].status, 'done');

    // Turn 2: follow-up message reuses persistent Codex PID and resumes thr_e2e_1
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'cli_m2',
      text: '@codex follow up now',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const turn2Msg = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find(
        (m) => m.authorKind === 'agent' && m.text.includes('T2:'),
      );
    });
    assert.match(turn2Msg.text, new RegExp(`^T2:resumed=thr_e2e_1,pid=${pid},prompt=`));

    // Stop host -> persistent Codex subprocess must exit cleanly with zero orphans
    await hostRuntime.stopAll();
    await waitFor(() => !isProcessAlive(pid), 4_000, 20);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    await hostRuntime?.stopAll().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. Service Security Invariants: Cross-Agent Spoof, Observer Write Forbidden,
//    Unapproved Result 409, PlanOnly Decide Gating & saveAgent Validation
// ============================================================================
test('Service security invariants: cross-agent spoof (403 agent_mismatch), observer write_forbidden, unapproved result 409, planOnly decide gating & saveAgent validation', async () => {
  const dir = await makeTempDir('crew-svc-security-');
  const checkoutDir = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'crew.sqlite');
  let server = null;

  try {
    await fs.mkdir(checkoutDir, { recursive: true });
    server = await startCrewServer({ dbPath, port: 0 });

    const ownerAuth = await createAccount(server.url, 'secowner', 'Security Owner');
    const ownerToken = ownerAuth.session.token;
    const observerAuth = await createAccount(server.url, 'secobserver', 'Read-Only Observer');
    const observerToken = observerAuth.session.token;

    const projRes = await apiJson(server.url, API_ROUTES.projects, ownerToken, 'POST', {
      name: 'Security Test Repo',
      rootPath: checkoutDir,
      defaultBranch: 'main',
    });
    const project = projRes.project;
    const room = projRes.mainRoom;

    // Add observer with canWrite=false
    await apiJson(server.url, API_ROUTES.roomMembers(room.id), ownerToken, 'POST', {
      participantId: observerAuth.session.account.id,
      participantKind: 'human',
      role: 'observer',
    });

    // saveAgent validation: reject invalid provider, invalid effort, and '-'-prefixed/whitespace CLI models
    const badProvider = await apiRaw(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
      name: 'Bad Provider',
      handle: 'badprov',
      description: 'test',
      instructions: 'test',
      provider: 'bogus-provider',
      model: 'gpt-5',
      effort: 'high',
    });
    assert.equal(badProvider.status, 400);
    assert.equal(badProvider.json?.code, 'invalid_provider');

    const badEffort = await apiRaw(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
      name: 'Bad Effort',
      handle: 'badeffort',
      description: 'test',
      instructions: 'test',
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      effort: 'ludicrous',
    });
    assert.equal(badEffort.status, 400);
    assert.equal(badEffort.json?.code, 'invalid_effort');

    const dashModel = await apiRaw(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
      name: 'Dash Model',
      handle: 'dashmodel',
      description: 'test',
      instructions: 'test',
      provider: 'codex-cli',
      model: '--dangerously-bypass-approvals-and-sandbox',
      effort: 'high',
    });
    assert.equal(dashModel.status, 400);
    assert.equal(dashModel.json?.code, 'invalid_cli_model');

    const spaceModel = await apiRaw(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
      name: 'Space Model',
      handle: 'spacemodel',
      description: 'test',
      instructions: 'test',
      provider: 'agy-cli',
      model: 'gemini-4-neon --mode auto',
      effort: 'high',
    });
    assert.equal(spaceModel.status, 400);
    assert.equal(spaceModel.json?.code, 'invalid_cli_model');

    // Create one CLI agent and one HTTP agent in the room
    const cliAgent = (
      await apiJson(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
        name: 'CLI Agent',
        handle: 'clibot',
        description: 'CLI agent',
        instructions: 'test',
        provider: 'codex-cli',
        model: 'gpt-5-codex',
        effort: 'high',
        capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
      })
    ).agent;
    const httpAgent = (
      await apiJson(server.url, API_ROUTES.projectAgents(project.id), ownerToken, 'POST', {
        name: 'HTTP Agent',
        handle: 'httpbot',
        description: 'HTTP agent',
        instructions: 'test',
        provider: 'openai',
        model: 'gpt-5',
        effort: 'medium',
        capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
      })
    ).agent;
    await apiJson(server.url, API_ROUTES.roomMembers(room.id), ownerToken, 'POST', {
      participantId: cliAgent.id,
      participantKind: 'agent',
      role: 'agent',
    });
    await apiJson(server.url, API_ROUTES.roomMembers(room.id), ownerToken, 'POST', {
      participantId: httpAgent.id,
      participantKind: 'agent',
      role: 'agent',
    });

    // Trigger active assignments for both agents
    const msgRes = await apiJson(server.url, `/api/rooms/${room.id}/messages`, ownerToken, 'POST', {
      clientMessageId: 'sec_m1',
      text: '@clibot @httpbot hello',
      purpose: 'discussion',
      individualAgentIds: [cliAgent.id, httpAgent.id],
    });
    const cliAsg = msgRes.assignments.find((a) => a.agentId === cliAgent.id);
    const httpAsg = msgRes.assignments.find((a) => a.agentId === httpAgent.id);
    assert.ok(cliAsg && httpAsg);

    // 1. Cross-agent spoof: HTTP agentId on CLI agent's active assignment -> 403 agent_mismatch
    const crossSpoof1 = await apiRaw(server.url, API_ROUTES.roomProposals(room.id), ownerToken, 'POST', {
      assignmentId: cliAsg.id,
      attemptId: cliAsg.attemptId,
      agentId: httpAgent.id,
      agentName: httpAgent.name,
      turnId: `${cliAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}1111`,
      hostGeneration: 0,
      kind: 'command',
      command: 'echo spoof',
      reason: 'Cross-agent spoof',
    });
    assert.equal(crossSpoof1.status, 403);
    assert.equal(crossSpoof1.json?.code, 'agent_mismatch');

    // 2. Cross-agent spoof reverse: CLI agentId on HTTP agent's active assignment -> 403 agent_mismatch
    const crossSpoof2 = await apiRaw(server.url, API_ROUTES.roomProposals(room.id), ownerToken, 'POST', {
      assignmentId: httpAsg.id,
      attemptId: httpAsg.attemptId,
      agentId: cliAgent.id,
      agentName: cliAgent.name,
      turnId: `${httpAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}2222`,
      hostGeneration: 0,
      kind: 'command',
      command: 'echo spoof2',
      reason: 'Cross-agent spoof reverse',
    });
    assert.equal(crossSpoof2.status, 403);
    assert.equal(crossSpoof2.json?.code, 'agent_mismatch');

    // 3. Same-agent HTTP agent trying `:cli-approval-` turnId -> 400 invalid_proposal_turn_id
    const httpCliMarker = await apiRaw(server.url, API_ROUTES.roomProposals(room.id), ownerToken, 'POST', {
      assignmentId: httpAsg.id,
      attemptId: httpAsg.attemptId,
      agentId: httpAgent.id,
      agentName: httpAgent.name,
      turnId: `${httpAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}3333`,
      hostGeneration: 0,
      kind: 'command',
      command: 'echo spoof3',
      reason: 'HTTP agent trying cli marker',
    });
    assert.equal(httpCliMarker.status, 400);
    assert.equal(httpCliMarker.json?.code, 'invalid_proposal_turn_id');

    // 4. Read-only observer rejected on POST /api/rooms/:id/proposals -> 403 write_forbidden
    const observerCreateProp = await apiRaw(
      server.url,
      API_ROUTES.roomProposals(room.id),
      observerToken,
      'POST',
      {
        assignmentId: cliAsg.id,
        attemptId: cliAsg.attemptId,
        agentId: cliAgent.id,
        agentName: cliAgent.name,
        turnId: `${cliAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}4444`,
        hostGeneration: 0,
        kind: 'command',
        command: 'echo obs',
        reason: 'Observer create attempt',
      },
    );
    assert.equal(observerCreateProp.status, 403);
    assert.equal(observerCreateProp.json?.code, 'write_forbidden');

    // Legitimately create two CLI proposals as owner
    const propA = (
      await apiJson(server.url, API_ROUTES.roomProposals(room.id), ownerToken, 'POST', {
        assignmentId: cliAsg.id,
        attemptId: cliAsg.attemptId,
        agentId: cliAgent.id,
        agentName: cliAgent.name,
        turnId: `${cliAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}aaaa`,
        hostGeneration: 0,
        kind: 'command',
        command: 'echo a',
        reason: 'Valid proposal A',
      })
    ).proposal;
    const propB = (
      await apiJson(server.url, API_ROUTES.roomProposals(room.id), ownerToken, 'POST', {
        assignmentId: cliAsg.id,
        attemptId: cliAsg.attemptId,
        agentId: cliAgent.id,
        agentName: cliAgent.name,
        turnId: `${cliAsg.attemptId}${CLI_APPROVAL_TURN_MARKER}bbbb`,
        hostGeneration: 0,
        kind: 'command',
        command: 'echo b',
        reason: 'Valid proposal B',
      })
    ).proposal;

    // 5. Unapproved proposal result bypass -> 409 proposal_not_approved
    const unapprovedResult = await apiRaw(
      server.url,
      API_ROUTES.proposalResult(propA.id),
      ownerToken,
      'POST',
      {
        operationId: 'op_fake',
        hostGeneration: 0,
        status: 'applied',
        commandExitCode: 0,
      },
    );
    assert.equal(unapprovedResult.status, 409);
    assert.equal(unapprovedResult.json?.code, 'proposal_not_approved');

    // 6. Read-only observer rejected on POST /api/proposals/:id/result -> 403 write_forbidden (before & after approve)
    const obsResultBefore = await apiRaw(
      server.url,
      API_ROUTES.proposalResult(propA.id),
      observerToken,
      'POST',
      {
        operationId: 'op_fake',
        hostGeneration: 0,
        status: 'applied',
      },
    );
    assert.equal(obsResultBefore.status, 403);
    assert.equal(obsResultBefore.json?.code, 'write_forbidden');

    const approvedA = await apiJson(server.url, `/api/proposals/${propA.id}/decide`, ownerToken, 'POST', {
      decision: 'approve',
    });
    const obsResultAfter = await apiRaw(
      server.url,
      API_ROUTES.proposalResult(propA.id),
      observerToken,
      'POST',
      {
        operationId: approvedA.operationId,
        hostGeneration: 0,
        status: 'applied',
      },
    );
    assert.equal(obsResultAfter.status, 403);
    assert.equal(obsResultAfter.json?.code, 'write_forbidden');

    // 7. Flip room.planOnly = true: decideProposal rejects 'approve' (403 room_plan_only) while still allowing 'reject'
    await apiJson(server.url, API_ROUTES.roomById(room.id), ownerToken, 'PATCH', {
      planOnly: true,
    });
    const planApprove = await apiRaw(
      server.url,
      `/api/proposals/${propB.id}/decide`,
      ownerToken,
      'POST',
      { decision: 'approve' },
    );
    assert.equal(planApprove.status, 403);
    assert.equal(planApprove.json?.code, 'room_plan_only');

    const planReject = await apiRaw(
      server.url,
      `/api/proposals/${propB.id}/decide`,
      ownerToken,
      'POST',
      { decision: 'reject', rejectionReason: 'Disallowed in plan mode' },
    );
    assert.equal(planReject.status, 200);
    assert.equal(planReject.json?.proposal?.status, 'rejected');
  } finally {
    await server?.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. SecretStore Encryption, Prototype-Pollution Rejection, CLI Hygiene &
//     resolveProviderTestInput / isCliManagedProposal Invariants
// ============================================================================
test('SecretStore encryption, prototype-pollution rejection, CLI credential stripping, deleteKey & provider test invariants', async () => {
  const dir = await makeTempDir('crew-secret-cli-');
  try {
    const store = new SecretStore(dir, {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`MOCK_ENC:${s}`, 'utf8'),
      decryptString: (b) => {
        const str = b.toString('utf8');
        assert.ok(str.startsWith('MOCK_ENC:'), 'decryptString must receive encrypted payload');
        return str.slice('MOCK_ENC:'.length);
      },
    });

    const initialMeta = store.listMeta();
    const providerIds = initialMeta.map((m) => m.provider);
    assert.deepEqual(providerIds, [
      'anthropic',
      'openai',
      'gemini',
      'openai-compatible',
      'codex-cli',
      'agy-cli',
      'claude-cli',
      'opencode-cli',
    ]);

    // HTTP provider encryption & decryption roundtrip (never stores plaintext on disk)
    const savedOpenAi = store.saveKey({
      provider: 'openai',
      apiKey: 'sk-live-secret-9876543210',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5',
    });
    assert.equal(savedOpenAi.configured, true);
    assert.equal(savedOpenAi.hint, 'sk-l…3210');
    assert.equal(store.getSecretKey('openai'), 'sk-live-secret-9876543210');
    assert.deepEqual(store.getProviderConfig('openai'), {
      apiKey: 'sk-live-secret-9876543210',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5',
    });
    const rawSecretsJson = await fs.readFile(path.join(dir, 'secrets.json'), 'utf8');
    assert.equal(
      rawSecretsJson.includes('sk-live-secret-9876543210'),
      false,
      'encrypted secrets.json must not contain raw plaintext API key',
    );
    const parsedSecrets = JSON.parse(rawSecretsJson);
    assert.equal(typeof parsedSecrets.records.openai.encryptedKeyBase64, 'string');
    assert.equal(parsedSecrets.records.openai.plainKeyFallback, undefined);

    // Changing baseUrl to a different origin without providing a new key is blocked
    assert.throws(
      () => store.saveKey({ provider: 'openai', baseUrl: 'https://attacker.example/v1' }),
      /different origin/i,
    );

    // Reject invalid / prototype-pollution provider names
    for (const badProvider of ['__proto__', 'constructor', 'prototype', 'toString', 'not-a-provider']) {
      assert.throws(() => store.saveKey({ provider: badProvider, apiKey: 'sk-x' }), /Invalid provider/i);
      assert.throws(() => store.deleteKey(badProvider), /Invalid provider/i);
      assert.equal(store.getSecretKey(badProvider), undefined);
      assert.deepEqual(store.getProviderConfig(badProvider), {});
    }

    // Saving CLI providers strips apiKey & baseUrl and only persists defaultModel
    const codexMeta = store.saveKey({
      provider: 'codex-cli',
      apiKey: 'sk-should-be-stripped',
      baseUrl: 'https://evil.example',
      defaultModel: 'gpt-5-codex',
    });
    assert.equal(codexMeta.configured, true);
    assert.equal(codexMeta.defaultModel, 'gpt-5-codex');
    assert.equal(codexMeta.hint, undefined);
    assert.equal(codexMeta.baseUrl, undefined);
    assert.equal(store.getSecretKey('codex-cli'), undefined);
    assert.deepEqual(store.getProviderConfig('codex-cli'), {
      apiKey: undefined,
      baseUrl: undefined,
      defaultModel: 'gpt-5-codex',
    });
    const afterCliRaw = await fs.readFile(path.join(dir, 'secrets.json'), 'utf8');
    assert.equal(afterCliRaw.includes('sk-should-be-stripped'), false);
    assert.equal(afterCliRaw.includes('evil.example'), false);

    // Saving only defaultModel on claude-cli & opencode-cli marks configured=true without any API key
    const claudeMeta = store.saveKey({ provider: 'claude-cli', defaultModel: 'claude-sonnet-4-6' });
    assert.equal(claudeMeta.configured, true);
    assert.equal(claudeMeta.defaultModel, 'claude-sonnet-4-6');
    const ocMeta = store.saveKey({ provider: 'opencode-cli', defaultModel: 'openai/gpt-5' });
    assert.equal(ocMeta.configured, true);
    assert.equal(ocMeta.defaultModel, 'openai/gpt-5');

    // deleteKey removes HTTP key cleanly
    assert.deepEqual(store.deleteKey('openai'), { ok: true });
    assert.equal(store.getSecretKey('openai'), undefined);
    assert.equal(store.listMeta().find((m) => m.provider === 'openai')?.configured, false);
    const afterDeleteParsed = JSON.parse(await fs.readFile(path.join(dir, 'secrets.json'), 'utf8'));
    assert.equal(afterDeleteParsed.records.openai, undefined);

    // resolveProviderTestInput must strip apiKey & baseUrl for CLI providers
    const cliChecked = resolveProviderTestInput(
      { apiKey: 'should-never-leak', baseUrl: 'https://evil.example', defaultModel: 'openai/gpt-5' },
      { provider: 'opencode-cli', apiKey: 'ignored', baseUrl: 'https://evil.example' },
    );
    assert.equal(cliChecked.ok, true);
    assert.deepEqual(cliChecked.resolved, {
      provider: 'opencode-cli',
      model: 'openai/gpt-5',
    });

    // Reject invalid flag-like CLI defaultModel in both SecretStore.saveKey and testProviderConnection
    assert.throws(
      () => store.saveKey({ provider: 'codex-cli', defaultModel: '--dangerously-bypass-approvals-and-sandbox' }),
      /Invalid CLI default model/i,
    );
    const badModelTest = await testProviderConnection({
      provider: 'codex-cli',
      model: '--bad-flag',
    });
    assert.equal(badModelTest.ok, false);
    assert.match(badModelTest.message, /Invalid CLI model override/i);

    // isCliManagedProposal helper
    assert.equal(isCliManagedProposal({ turnId: 'att_1:cli-approval-abcd1234' }), true);
    assert.equal(isCliManagedProposal({ turnId: 'att_1:step-0' }), false);
    assert.equal(isCliManagedProposal(null), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 11. HostRuntime Lifecycle: agent.updated Disposal, B13 WS Reconnect room_state +
//     replay_events Ordering, Mid-Turn planOnly Revocation & Stale Session Eviction
// ============================================================================
test('HostRuntime lifecycle: agent.updated disposes stale adapters, B13 room_state+replay_events reconnect ordering, mid-turn planOnly revocation & stale session eviction', async () => {
  const dir = await makeTempDir('crew-host-lifecycle-');
  const checkoutDir = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'crew.sqlite');
  let server = null;
  let hostRuntime = null;
  let releaseMidTurnHold = null;

  try {
    await fs.mkdir(checkoutDir, { recursive: true });
    await fs.writeFile(path.join(checkoutDir, 'a.txt'), 'alpha\n', 'utf8');

    const createdAdapters = [];
    let failNextResume = false;
    let holdNextTurnForPlanToggle = false;
    let midTurnEntered = false;

    server = await startCrewServer({ dbPath, port: 0 });
    hostRuntime = new HostRuntime({
      serviceUrl: server.url,
      wsUrl: server.wsUrl,
      adapterFactory: (agent) => {
        const record = {
          id: createdAdapters.length + 1,
          effort: agent.effort,
          version: agent.version,
          disposed: false,
          seenCliSessions: [],
          seenPlanOnly: [],
          seenMessageTexts: [],
        };
        let onDisposeHook = null;
        const adapter = {
          provider: agent.provider,
          model: agent.model || 'mock-cli',
          nativeHarness: true,
          async *runTurn(input, signal) {
            record.seenCliSessions.push(input.cliSessionId ?? null);
            record.seenPlanOnly.push(Boolean(input.planOnly));
            record.seenMessageTexts.push(input.messages.map((m) => m.content).join('\n'));

            if (failNextResume && input.cliSessionId) {
              failNextResume = false;
              yield { type: 'error', message: 'Stale session not found on disk' };
              return;
            }
            yield { type: 'session_id', sessionId: `sess_${record.id}_${record.seenCliSessions.length}` };

            if (holdNextTurnForPlanToggle) {
              holdNextTurnForPlanToggle = false;
              midTurnEntered = true;
              const outcome = await new Promise((resolve) => {
                if (signal.aborted) {
                  resolve('aborted');
                  return;
                }
                const finish = (reason) => {
                  signal.removeEventListener('abort', onAbort);
                  onDisposeHook = null;
                  releaseMidTurnHold = null;
                  resolve(reason);
                };
                const onAbort = () => finish('aborted');
                onDisposeHook = () => finish('disposed');
                releaseMidTurnHold = () => finish('released');
                signal.addEventListener('abort', onAbort, { once: true });
              });
              if (outcome === 'aborted' || signal.aborted) {
                return;
              }
              if (outcome === 'disposed' || record.disposed) {
                yield { type: 'error', code: 'adapter_disposed', message: 'Adapter disposed mid-turn' };
                return;
              }
              yield { type: 'text_delta', text: 'UNEXPECTED_MUTATION_RESULT' };
              yield { type: 'done', stopReason: 'end_turn' };
              return;
            }

            yield {
              type: 'text_delta',
              text: `ADAPTER=${record.id};EFFORT=${record.effort};VER=${record.version};PLAN=${Boolean(input.planOnly)};RESUMED=${input.cliSessionId ?? 'none'}`,
            };
            yield { type: 'done', stopReason: 'end_turn' };
          },
          dispose() {
            record.disposed = true;
            onDisposeHook?.();
          },
        };
        createdAdapters.push(record);
        return adapter;
      },
    });

    const auth = await createAccount(server.url, 'lifeowner', 'Lifecycle Owner');
    const token = auth.session.token;

    const projRes = await apiJson(server.url, API_ROUTES.projects, token, 'POST', {
      name: 'Lifecycle Repo',
      rootPath: checkoutDir,
      defaultBranch: 'main',
    });
    const project = projRes.project;
    const room = projRes.mainRoom;

    const agentRes = await apiJson(server.url, API_ROUTES.projectAgents(project.id), token, 'POST', {
      name: 'CLI Worker',
      handle: 'worker',
      description: 'Lifecycle test',
      instructions: 'v1 instructions',
      provider: 'codex-cli',
      model: 'gpt-5',
      effort: 'medium',
      capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
    });
    const agent = agentRes.agent;
    await apiJson(server.url, API_ROUTES.roomMembers(room.id), token, 'POST', {
      participantId: agent.id,
      participantKind: 'agent',
      role: 'agent',
    });

    await hostRuntime.startForRoom({
      roomId: room.id,
      projectId: project.id,
      checkoutPath: checkoutDir,
      authToken: token,
    });

    // Turn 1: creates Adapter #1 (effort=medium, ver=1) and saves session sess_1_1
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m1',
      text: '@worker turn one',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const m1 = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find((m) => m.text.includes('ADAPTER=1;'));
    });
    assert.equal(m1.text, 'ADAPTER=1;EFFORT=medium;VER=1;PLAN=false;RESUMED=none');

    // Stale cliSessionId eviction: Turn 2 fails on resume -> Turn 3 receives cliSessionId=none!
    failNextResume = true;
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m2',
      text: '@worker turn two fail resume',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.assignments.some(
        (a) => a.status === 'failed' && String(a.error ?? '').includes('Stale session'),
      );
    });
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m3',
      text: '@worker turn three fresh',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const m3 = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.filter((m) => m.text.includes('ADAPTER=1;'))[1];
    });
    assert.equal(m3.text, 'ADAPTER=1;EFFORT=medium;VER=1;PLAN=false;RESUMED=none');

    // Update agent effort + instructions -> agent.updated must IMMEDIATELY dispose Adapter #1!
    await apiJson(server.url, API_ROUTES.agentById(agent.id), token, 'PUT', {
      name: agent.name,
      handle: agent.handle,
      description: agent.description,
      instructions: 'v2 updated instructions',
      provider: 'codex-cli',
      model: 'gpt-5',
      effort: 'xhigh',
      capabilities: agent.capabilities,
    });
    await waitFor(() => createdAdapters[0].disposed === true, 4_000);
    assert.equal(createdAdapters[0].disposed, true);

    // Turn 4: creates Adapter #2 (effort=xhigh, ver=2) with NO stale session from Adapter #1
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m4',
      text: '@worker turn four updated',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const m4 = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find((m) => m.text.includes('ADAPTER=2;'));
    });
    assert.equal(m4.text, 'ADAPTER=2;EFFORT=xhigh;VER=2;PLAN=false;RESUMED=none');

    // B13 WS reconnect room_state + replay_events ordering:
    // Drop the host WS deterministically, then revoke, post a restricted secret message, and re-invite
    // while WS is down. On reconnect, server sends room_state (agent active) followed by replay_events
    // (containing the historical member.revoked). HostRuntime MUST dispose Adapter #2, MUST NOT wipe
    // the re-invited agent on replayed member.revoked, and MUST run the next turn with a fresh session
    // without leaking the secret message!
    const adapter2BeforeDisconnect = createdAdapters[1];
    assert.equal(adapter2BeforeDisconnect.disposed, false);
    const internalSession = hostRuntime.sessions.get(room.id);
    assert.ok(internalSession?.ws, 'expected active host WebSocket');
    const seqBeforeDisconnect = internalSession.lastSequence;

    internalSession.ws.terminate();
    await waitFor(() => internalSession.ws === null, 3_000, 10);

    await apiJson(server.url, `${API_ROUTES.roomMembers(room.id)}/${agent.id}`, token, 'DELETE');
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_secret_while_revoked',
      text: 'TOP_SECRET_WHILE_REVOKED_B13',
      purpose: 'discussion',
    });
    await apiJson(server.url, API_ROUTES.roomMembers(room.id), token, 'POST', {
      participantId: agent.id,
      participantKind: 'agent',
      role: 'agent',
    });

    // Confirm server replay queue from seqBeforeDisconnect actually includes member.revoked
    const replayCheck = server.store.getRoomEventsSince(
      auth.session.account.id,
      room.id,
      seqBeforeDisconnect,
    );
    const revokedEvt = replayCheck.events.find((e) => e.kind === 'member.revoked');
    assert.ok(revokedEvt, 'expected member.revoked event in replay_events window');

    // Wait deterministically until WS reconnects AND replay_events containing member.revoked is processed!
    await waitFor(
      () =>
        adapter2BeforeDisconnect.disposed === true &&
        internalSession.ws !== null &&
        internalSession.seenEventIds.has(revokedEvt.eventId),
      6_000,
    );
    assert.equal(adapter2BeforeDisconnect.disposed, true);
    assert.equal(
      internalSession.activeAgentMemberIds.has(agent.id),
      true,
      'B13: replayed member.revoked after room_state must not wipe re-invited agent',
    );

    // Turn 5: re-invited agent runs cleanly on fresh Adapter #3 with cliSessionId=null & no B13 leak
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m5',
      text: '@worker turn five after reinvite',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const m5 = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find((m) => m.text.includes('ADAPTER=3;'));
    });
    assert.equal(m5.text, 'ADAPTER=3;EFFORT=xhigh;VER=2;PLAN=false;RESUMED=none');
    assert.equal(createdAdapters[2].seenCliSessions[0], null);
    assert.equal(
      createdAdapters[2].seenMessageTexts[0].includes('TOP_SECRET_WHILE_REVOKED_B13'),
      false,
      'B13: re-invited agent must not receive messages posted while revoked',
    );

    // Mid-turn room.updated flipping planOnly: false -> true on an active native CLI runner:
    // HostRuntime MUST intentionally abort the active CLI runner AND dispose its persistent adapter,
    // transitioning the assignment cleanly to 'stopped'/'failed' without posting a mutation result,
    // and evicting the stale cliSessionId so a subsequent turn in planOnly=true runs fresh!
    holdNextTurnForPlanToggle = true;
    midTurnEntered = false;
    const midTurnSend = await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m6',
      text: '@worker midturn plan toggle',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const midTurnAsgId = midTurnSend.assignments.find((a) => a.agentId === agent.id)?.id;
    assert.ok(midTurnAsgId);
    await waitFor(() => midTurnEntered === true, 4_000, 10);

    await apiJson(server.url, API_ROUTES.roomById(room.id), token, 'PATCH', { planOnly: true });

    await waitFor(() => createdAdapters[2].disposed === true, 4_000, 10);
    assert.equal(createdAdapters[2].disposed, true);

    const midTurnFinalAsg = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      const asg = snap.snapshot.assignments.find((a) => a.id === midTurnAsgId);
      return asg && (asg.status === 'stopped' || asg.status === 'failed') ? asg : false;
    }, 4_000);
    assert.ok(
      midTurnFinalAsg.status === 'stopped' || midTurnFinalAsg.status === 'failed',
      `expected mid-turn assignment to end stopped/failed, got ${midTurnFinalAsg.status}`,
    );

    const snapAfterPlanToggle = await apiJson(server.url, `/api/rooms/${room.id}`, token);
    assert.equal(
      snapAfterPlanToggle.snapshot.messages.some((m) => m.text.includes('UNEXPECTED_MUTATION_RESULT')),
      false,
      'aborted CLI runner must not post a mutation result after planOnly tightened',
    );

    // Subsequent turn in planOnly=true runs on a fresh Adapter #4 with cliSessionId=null (stale session evicted!)
    await apiJson(server.url, `/api/rooms/${room.id}/messages`, token, 'POST', {
      clientMessageId: 'life_m7',
      text: '@worker fresh turn in plan mode',
      purpose: 'discussion',
      individualAgentIds: [agent.id],
    });
    const m7 = await waitFor(async () => {
      const snap = await apiJson(server.url, `/api/rooms/${room.id}`, token);
      return snap.snapshot.messages.find((m) => m.text.includes('ADAPTER=4;'));
    });
    assert.equal(m7.text, 'ADAPTER=4;EFFORT=xhigh;VER=2;PLAN=true;RESUMED=none');
    assert.equal(createdAdapters.length, 4);
    assert.equal(createdAdapters[3].seenCliSessions[0], null);
    assert.equal(createdAdapters[3].seenPlanOnly[0], true);
  } finally {
    releaseMidTurnHold?.();
    await hostRuntime?.stopAll().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
