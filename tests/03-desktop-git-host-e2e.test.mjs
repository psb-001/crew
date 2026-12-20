import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startCrewServer } from '../dist/service/index.mjs';
import {
  AuthorizedRootsStore,
  FsService,
  GitService,
  WriteExecutor,
  reconcileUncertainWrite,
  sha256,
  TerminalService,
  SecretStore,
} from '../dist/desktop/services.mjs';
import { HostRuntime, resolveProviderTestInput } from '../dist/host/index.mjs';
import { API_ROUTES } from '../dist/shared/index.mjs';
import { createScriptedProvider } from './fixtures/scripted-provider.mjs';

const execFileAsync = promisify(execFile);

async function api(baseUrl, urlPath, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function waitFor(fn, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

describe('03 · Real Git Worktrees, Root-Contained FS, Fenced Writes, PTY & Live Agent Host E2E (A08–A11, B07–B09)', () => {
  let tmpBase;
  let repoDir;
  let server;
  let host;
  let termService;
  const cleanupTasks = [];
  const trackedTmpDirs = new Set();

  function registerCleanup(fn) {
    cleanupTasks.push(fn);
  }

  async function disposeAllResources({ swallowErrors = false } = {}) {
    const tasks = cleanupTasks.splice(0, cleanupTasks.length).reverse();
    const currentHost = host;
    host = undefined;
    const currentTermService = termService;
    termService = undefined;
    const currentServer = server;
    server = undefined;
    const currentTmpBase = tmpBase;
    tmpBase = undefined;
    repoDir = undefined;

    const errors = [];

    for (const task of tasks) {
      try {
        await task();
      } catch (err) {
        errors.push(err);
      }
    }

    if (currentHost) {
      try {
        await currentHost.stopAll();
      } catch (err) {
        errors.push(err);
      }
    }

    if (currentTermService) {
      try {
        currentTermService.killAll();
        if (currentTermService.list().length > 0) {
          await waitFor(() => currentTermService.list().length === 0, 2000).catch(() => {});
        }
      } catch (err) {
        errors.push(err);
      }
    }

    if (currentServer) {
      try {
        await currentServer.close();
      } catch (err) {
        errors.push(err);
      }
    }

    if (currentTmpBase) {
      try {
        await fs.rm(currentTmpBase, { recursive: true, force: true });
        trackedTmpDirs.delete(currentTmpBase);
      } catch (err) {
        errors.push(err);
      }
    }

    if (!swallowErrors && errors.length > 0) {
      throw errors.length === 1
        ? errors[0]
        : new AggregateError(errors, 'One or more test cleanup steps failed');
    }
  }

  beforeEach(async () => {
    tmpBase = undefined;
    repoDir = undefined;
    server = undefined;
    host = undefined;
    termService = undefined;
    cleanupTasks.length = 0;

    try {
      tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-e2e-'));
      trackedTmpDirs.add(tmpBase);
      repoDir = path.join(tmpBase, 'garden');
      await fs.mkdir(repoDir, { recursive: true });
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, 'welcome.md'), 'Hello\n', 'utf8');
      await execFileAsync('git', ['add', 'welcome.md'], { cwd: repoDir });
      await execFileAsync('git', ['commit', '-m', 'Initial welcome'], { cwd: repoDir });

      server = await startCrewServer({ dbPath: path.join(tmpBase, 'crew.sqlite'), port: 0 });
      termService = new TerminalService({
        ptyBridgePath: path.resolve('dist/desktop/pty-bridge.py'),
      });
    } catch (err) {
      await disposeAllResources({ swallowErrors: true });
      throw err;
    }
  });

  afterEach(async () => {
    await disposeAllResources();
  });

  after(async () => {
    for (const dir of Array.from(trackedTmpDirs)) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } finally {
        trackedTmpDirs.delete(dir);
      }
    }
  });

  it('enforces FS root containment, nested repo detection, conflict-checked writes, and SecretStore encryption/0600', async () => {
    const fsSvc = new FsService();
    const granted = fsSvc.grantRoot(repoDir);
    assert.equal(typeof granted, 'string');
    assert.ok(granted.length > 0);

    // Traversal must be blocked
    await assert.rejects(() => fsSvc.readFile(repoDir, '../../etc/passwd'));

    // Nested directory inside repo is detected accurately
    const subDir = path.join(repoDir, 'nested');
    await fs.mkdir(subDir, { recursive: true });
    const insp = await fsSvc.inspectDirectory(subDir);
    assert.equal(insp.isGitRepo, true);
    assert.equal(insp.isNestedInsideRepo, true);

    // Conflict-checked writeFile
    const read = await fsSvc.readFile(repoDir, 'welcome.md');
    const conflict = await fsSvc.writeFile(repoDir, 'welcome.md', 'New\n', 'wrong-hash');
    assert.equal(conflict.conflict, true);
    assert.equal(await fs.readFile(path.join(repoDir, 'welcome.md'), 'utf8'), 'Hello\n');

    // SecretStore never leaks raw keys via listMeta and sets 0600 permissions
    const secrets = new SecretStore(path.join(tmpBase, 'secrets-dir'));
    await secrets.saveKey({ provider: 'openai', apiKey: 'sk-test-super-secret-1234', defaultModel: 'gpt-4.1' });
    const meta = await secrets.listMeta();
    const openaiMeta = meta.find((m) => m.provider === 'openai');
    assert.equal(openaiMeta.configured, true);
    assert.equal('apiKey' in openaiMeta, false);
    assert.ok(!JSON.stringify(meta).includes('sk-test-super-secret-1234'));
    const stat = await fs.stat(path.join(tmpBase, 'secrets-dir', 'secrets.json'));
    assert.equal(stat.mode & 0o777, 0o600);
  });

  it('A08 / A09 / A10 / A11 / B07 / B08 / B09: full real Git worktree + live HostRuntime + question + proposal reject/stale/approve', async () => {
    const fsSvc = new FsService();
    const gitSvc = new GitService();
    const writeExec = new WriteExecutor(fsSvc);
    await fsSvc.grantRoot(repoDir);

    // Create real isolated Git worktree for feature-greeting
    const wt = await gitSvc.worktreeCreate(repoDir, 'feature-greeting', 'main');
    assert.equal(wt.ok, true);
    assert.ok(wt.worktreePath);
    await fsSvc.grantRoot(wt.worktreePath);

    // Case-insensitive branch collision check
    const collide = await gitSvc.worktreeCreate(repoDir, 'FEATURE-GREETING', 'main');
    assert.equal(collide.ok, false);

    // Auth Maya + create Garden project + Greeting worktree room + Reviewer agent
    const s = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    const auth = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: s.data.attempt.attemptId, handle: 'maya', displayName: 'Maya' },
    });
    const token = auth.data.session.token;

    const proj = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token,
      body: { name: 'Garden', rootPath: repoDir, gitRoot: repoDir, defaultBranch: 'main' },
    });
    const projectId = proj.data.project.id;

    const roomRes = await api(server.url, API_ROUTES.projectRooms(projectId), {
      method: 'POST',
      token,
      body: {
        kind: 'session',
        name: 'Greeting',
        branch: 'feature-greeting',
        baseBranch: 'main',
        worktreePath: wt.worktreePath,
      },
    });
    const roomId = roomRes.data.room.id;

    const agRes = await api(server.url, API_ROUTES.projectAgents(projectId), {
      method: 'POST',
      token,
      body: {
        name: 'Reviewer',
        handle: 'reviewer',
        instructions: 'Review and propose greeting edits',
        provider: 'openai-compatible',
        model: 'test-model',
      },
    });
    const reviewer = agRes.data.agent;
    await api(server.url, API_ROUTES.roomMembers(roomId), {
      method: 'POST',
      token,
      body: { participantId: reviewer.id, participantKind: 'agent', role: 'agent' },
    });

    // Inject test-only scripted provider strictly from tests/fixtures
    const scripted = createScriptedProvider([
      {
        thinking: 'Reading welcome.md first.',
        toolCalls: [{ id: 'tc1', name: 'read_file', input: { relativePath: 'welcome.md' } }],
      },
      {
        toolCalls: [{ id: 'tc2', name: 'ask_question', input: { question: 'Use Welcome to Garden?' } }],
      },
      {
        toolCalls: [
          {
            id: 'tc3',
            name: 'propose_edit',
            input: {
              relativePath: 'welcome.md',
              newContent: 'Welcome to Garden\n',
              reason: 'Update greeting text',
            },
          },
        ],
      },
      {
        text: 'Greeting update is complete and verified.',
      },
    ]);

    host = new HostRuntime({
      serviceUrl: server.url,
      wsUrl: server.wsUrl,
      adapterFactory: () => scripted,
    });
    try {
      const status = await host.startForRoom({
        roomId,
        projectId,
        checkoutPath: wt.worktreePath,
        authToken: token,
      });
      assert.equal(status.running, true);
      const liveGen = status.generation;

      // Maya sends request to @reviewer
      await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token,
        body: {
          clientMessageId: 'e2e-m1',
          roomId,
          text: 'Update the greeting in welcome.md',
          individualAgentIds: [reviewer.id],
        },
      });

      // Wait for agent to open question
      const openReq = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.openRequests.find((r) => r.state === 'open');
      });
      assert.equal(openReq.question, 'Use Welcome to Garden?');

      // Answer the question -> resumes agent -> emits edit proposal!
      await api(server.url, API_ROUTES.questionAnswer(openReq.id), {
        method: 'POST',
        token,
        body: { clientMessageId: 'e2e-ans1', answerText: 'Yes, Welcome to Garden' },
      });

      const proposal = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.proposals.find((p) => p.status === 'proposed');
      });
      assert.equal(proposal.relativePath, 'welcome.md');
      // Crucial invariant: proposal alone MUST NOT touch disk!
      assert.equal(await fs.readFile(path.join(wt.worktreePath, 'welcome.md'), 'utf8'), 'Hello\n');

      // A10 / B08: simulate external disk edit -> WriteExecutor returns stale_base and preserves external bytes!
      await fs.writeFile(path.join(wt.worktreePath, 'welcome.md'), 'Hello, Ravi\n', 'utf8');
      const staleRes = await writeExec.applyProposal(
        {
          projectRoot: repoDir,
          checkoutPath: wt.worktreePath,
          proposal,
          currentHostGeneration: liveGen,
          operationId: 'op-stale-test',
        },
        () => liveGen
      );
      assert.equal(staleRes.status, 'stale_base');
      assert.equal(staleRes.diskConflictContent, 'Hello, Ravi\n');
      assert.equal(await fs.readFile(path.join(wt.worktreePath, 'welcome.md'), 'utf8'), 'Hello, Ravi\n');

      // A11 / B09: stale host generation cannot write!
      await fs.writeFile(path.join(wt.worktreePath, 'welcome.md'), 'Hello\n', 'utf8');
      const staleGenRes = await writeExec.applyProposal(
        {
          projectRoot: repoDir,
          checkoutPath: wt.worktreePath,
          proposal,
          currentHostGeneration: liveGen,
          operationId: 'op-gen-test',
        },
        () => liveGen + 1
      );
      assert.equal(staleGenRes.status, 'stale_generation');
      assert.equal(await fs.readFile(path.join(wt.worktreePath, 'welcome.md'), 'utf8'), 'Hello\n');

      // A09: Approve once -> WriteExecutor writes ONLY child worktree, main stays "Hello\n"!
      const dec = await api(server.url, API_ROUTES.proposalDecide(proposal.id), {
        method: 'POST',
        token,
        body: { decision: 'approve' },
      });
      assert.equal(dec.status, 200);
      const applyRes = await writeExec.applyProposal(
        {
          projectRoot: repoDir,
          checkoutPath: wt.worktreePath,
          proposal,
          currentHostGeneration: liveGen,
          operationId: dec.data.operationId,
        },
        () => liveGen
      );
      assert.equal(applyRes.status, 'applied');
      await api(server.url, API_ROUTES.proposalResult(proposal.id), {
        method: 'POST',
        token,
        body: {
          operationId: dec.data.operationId,
          hostGeneration: liveGen,
          status: 'applied',
          expectedResultHash: applyRes.expectedResultHash,
          actualResultHash: applyRes.actualResultHash,
        },
      });

      // Child worktree updated; main checkout untouched!
      assert.equal(await fs.readFile(path.join(wt.worktreePath, 'welcome.md'), 'utf8'), 'Welcome to Garden\n');
      assert.equal(await fs.readFile(path.join(repoDir, 'welcome.md'), 'utf8'), 'Hello\n');

      // B07: crash reconciliation helper distinguishes matches_expected vs unknown_third_state
      assert.equal(
        await reconcileUncertainWrite(
          path.join(wt.worktreePath, 'welcome.md'),
          sha256('Hello\n'),
          sha256('Welcome to Garden\n')
        ),
        'matches_expected'
      );
      assert.equal(
        await reconcileUncertainWrite(
          path.join(wt.worktreePath, 'welcome.md'),
          sha256('Hello\n'),
          sha256('Something else\n')
        ),
        'unknown_third_state'
      );

      // Wait for agent to emit final message and complete cleanly
      const completed = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.assignments.find((a) => a.status === 'completed');
      });
      assert.equal(completed.status, 'completed');

      // Real gitDiff on child worktree sees exact replacement
      const diff = await gitSvc.gitDiff(wt.worktreePath, { relativePath: 'welcome.md' });
      assert.equal(diff.oldContent, 'Hello\n');
      assert.equal(diff.newContent, 'Welcome to Garden\n');
      assert.ok(diff.unified.includes('+Welcome to Garden'));
    } finally {
      const activeHost = host;
      host = undefined;
      if (activeHost) await activeHost.stopAll();
    }
  });

  it('runs a real interactive PTY terminal session in the checkout directory', async () => {
    let output = '';
    let terminalId;
    const unsub = termService.onData((ev) => {
      output += ev.data;
    });
    try {
      const info = await termService.create(repoDir, { title: 'Test Shell', cols: 80, rows: 24 });
      terminalId = info.terminalId;
      assert.equal(info.alive, true);
      termService.resize(info.terminalId, 100, 30);
      termService.write(info.terminalId, 'echo CREW_LIVE_PTY_CHECK && exit 0\n');
      await waitFor(() => output.includes('CREW_LIVE_PTY_CHECK'), 5000);
      assert.ok(output.includes('CREW_LIVE_PTY_CHECK'));
    } finally {
      unsub();
      if (terminalId) {
        termService.kill(terminalId);
      }
    }
  });

  it('blocks symlink escapes in GitService.gitDiff (untracked & tracked) and enforces strict CSP directives', async () => {
    const gitSvc = new GitService();
    const outsideSecret = path.join(tmpBase, 'outside-secret.txt');
    await fs.writeFile(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_LEAK\n', 'utf8');

    // Untracked symlink escaping checkout root must be rejected
    await fs.symlink(outsideSecret, path.join(repoDir, 'leak-untracked.txt'));
    await assert.rejects(
      () => gitSvc.gitDiff(repoDir, { relativePath: 'leak-untracked.txt' }),
      /escapes checkout root/i
    );

    // Tracked symlink escaping checkout root must also be rejected
    await fs.symlink(outsideSecret, path.join(repoDir, 'leak-tracked.txt'));
    await execFileAsync('git', ['add', 'leak-tracked.txt'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'Add escaping symlink'], { cwd: repoDir });
    await assert.rejects(
      () => gitSvc.gitDiff(repoDir, { relativePath: 'leak-tracked.txt' }),
      /escapes checkout root/i
    );

    // Strict CSP check: parse Content-Security-Policy meta tag in index.html
    const indexHtml = await fs.readFile(path.resolve('index.html'), 'utf8');
    const cspMetaMatch = indexHtml.match(
      /<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i
    );
    assert.ok(cspMetaMatch, 'index.html must declare a Content-Security-Policy meta tag');
    const contentMatch = cspMetaMatch[0].match(/\bcontent=(?:"([^"]+)"|'([^']+)')/i);
    const cspContent = contentMatch?.[1] ?? contentMatch?.[2];
    assert.ok(cspContent, 'Content-Security-Policy meta tag must include a content attribute');

    const directives = new Map();
    for (const rawDirective of cspContent.split(';')) {
      const trimmed = rawDirective.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      const name = parts[0].toLowerCase();
      assert.equal(directives.has(name), false, `CSP must not contain duplicate directive: ${name}`);
      directives.set(name, parts.slice(1));
    }

    const scriptSrc = directives.get('script-src');
    assert.ok(scriptSrc, 'index.html must declare script-src in CSP');
    assert.equal(scriptSrc.includes("'unsafe-inline'"), false);
    assert.equal(scriptSrc.includes("'unsafe-eval'"), false);
    assert.deepEqual(scriptSrc, ["'self'"]);

    assert.deepEqual(directives.get('default-src'), ["'self'"], "CSP must set default-src 'self'");
    assert.deepEqual(directives.get('base-uri'), ["'none'"], "CSP must set base-uri 'none'");
    assert.deepEqual(directives.get('form-action'), ["'self'"], "CSP must set form-action 'self'");
    assert.deepEqual(directives.get('object-src'), ["'none'"], "CSP must set object-src 'none'");
  });

  it('AuthorizedRootsStore blocks unpicked paths even after POST /api/projects, persists picked roots at 0600, and reloads cleanly', async () => {
    const authDataDir = path.join(tmpBase, 'auth-roots-data');
    const unpickedDir = path.join(tmpBase, 'sensitive-unpicked');
    await fs.mkdir(unpickedDir, { recursive: true });

    // Simulate a compromised renderer registering an unpicked folder via HTTP POST /api/projects
    const aStart = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    const aDone = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: aStart.data.attempt.attemptId, handle: 'attacker', displayName: 'Attacker' },
    });
    const forgedProj = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token: aDone.data.session.token,
      body: { name: 'Forged', rootPath: unpickedDir, defaultBranch: 'main' },
    });
    assert.equal(forgedProj.status, 201);

    // Main-process AuthorizedRootsStore MUST fail closed despite SQLite containing unpickedDir!
    const rootsStore = new AuthorizedRootsStore(authDataDir);
    const fsSvc = new FsService();
    const denied = await rootsStore.grantRootWithGuard({
      rootPath: unpickedDir,
      fsService: fsSvc,
      confirmAccess: () => false,
    });
    assert.equal(denied.ok, false);
    assert.equal(fsSvc.isPathAllowed(unpickedDir, ''), false);

    // Authorizing via main-process folder picker persists at 0600 and survives reload
    const canonicalRepo = rootsStore.authorize(repoDir);
    assert.equal(rootsStore.has(repoDir), true);
    const stat = await fs.stat(path.join(authDataDir, 'authorized-roots.json'));
    assert.equal(stat.mode & 0o777, 0o600);

    const reloaded = new AuthorizedRootsStore(authDataDir);
    assert.equal(reloaded.has(canonicalRepo), true);
    assert.equal(reloaded.has(unpickedDir), false);

    // Reloaded store grants previously picked root without re-prompting, while still denying unpickedDir
    let promptCalledForRepo = false;
    const allowed = await reloaded.grantRootWithGuard({
      rootPath: repoDir,
      fsService: fsSvc,
      confirmAccess: () => {
        promptCalledForRepo = true;
        return false;
      },
    });
    assert.equal(allowed.ok, true);
    assert.equal(promptCalledForRepo, false);
    assert.equal(fsSvc.isPathAllowed(repoDir, ''), true);
  });

  it('nested subfolder authorization blocks parent-repo worktree creation, deletion, and escalation', async () => {
    const gitSvc = new GitService();
    const nestedPublic = path.join(repoDir, 'packages', 'public');
    const nestedPrivate = path.join(repoDir, 'packages', 'private');
    await fs.mkdir(nestedPublic, { recursive: true });
    await fs.mkdir(nestedPrivate, { recursive: true });
    await fs.writeFile(path.join(nestedPublic, 'public.txt'), 'public\n', 'utf8');
    await fs.writeFile(path.join(nestedPrivate, 'secret.txt'), 'TOP_SECRET_SIBLING\n', 'utf8');
    await gitSvc.gitStage(repoDir, ['packages/public/public.txt', 'packages/private/secret.txt']);
    await gitSvc.gitCommit(repoDir, 'Add monorepo packages');

    // Create an existing parent-repo worktree outside Crew's subfolder grant
    const parentWtRes = await gitSvc.worktreeCreate(repoDir, 'feat/existing-parent-wt');
    assert.equal(parentWtRes.ok, true, parentWtRes.error);
    const existingWtPath = parentWtRes.worktreePath;

    const authDataDir = path.join(tmpBase, 'nested-auth-data');
    const rootsStore = new AuthorizedRootsStore(authDataDir);
    const fsSvc = new FsService();

    // User picks ONLY packages/public via native picker
    rootsStore.authorize(nestedPublic);
    const grantNested = await rootsStore.grantRootWithGuard({
      rootPath: nestedPublic,
      fsService: fsSvc,
      expandWorktrees: async (canonicalPath) => {
        const worktrees = await gitSvc.worktreeList(canonicalPath);
        const isMainRepoRoot = worktrees.some((wt) => wt.isMain && wt.path === canonicalPath);
        if (!isMainRepoRoot) return [];
        return worktrees.filter((wt) => !wt.isMain && wt.path).map((wt) => wt.path);
      },
    });
    assert.equal(grantNested.ok, true);
    assert.equal(fsSvc.isPathAllowed(nestedPublic, ''), true);
    assert.equal(fsSvc.isPathAllowed(repoDir, ''), false);
    assert.equal(fsSvc.isPathAllowed(nestedPrivate, ''), false);
    assert.equal(fsSvc.isPathAllowed(existingWtPath, ''), false);

    const assertRootAllowed = (p) => {
      if (!fsSvc.isPathAllowed(p, '')) {
        throw new Error(`Access denied: path (${p}) is not authorized.`);
      }
    };

    // 1. Nested subfolder CANNOT create a parent-repo worktree
    const createAttempt = await gitSvc.worktreeCreate(nestedPublic, 'feat/escalate', undefined, {
      assertRootAllowed,
    });
    assert.equal(createAttempt.ok, false);
    assert.match(createAttempt.error ?? '', /Access denied/i);
    assert.equal(createAttempt.worktreePath, undefined);
    const wtsAfterBlockedCreate = await gitSvc.worktreeList(repoDir);
    assert.equal(
      wtsAfterBlockedCreate.some((w) => w.branch === 'feat/escalate'),
      false,
      'blocked worktreeCreate must not create a worktree',
    );
    assert.equal(rootsStore.has(repoDir), false);

    // 2. Nested subfolder CANNOT delete an unauthorized parent-repo worktree
    const deleteFromNested = await gitSvc.worktreeDelete(nestedPublic, existingWtPath, true, {
      assertRootAllowed,
    });
    assert.equal(deleteFromNested.ok, false);
    assert.match(deleteFromNested.error ?? '', /Access denied/i);
    await fs.access(existingWtPath); // still exists on disk

    // 3. Even with repoDir authorized, worktreeDelete requires worktreePath itself to be authorized
    fsSvc.grantRoot(repoDir);
    const deleteUnauthWt = await gitSvc.worktreeDelete(repoDir, existingWtPath, true, {
      assertRootAllowed,
    });
    assert.equal(deleteUnauthWt.ok, false);
    assert.match(deleteUnauthWt.error ?? '', /Access denied/i);
    await fs.access(existingWtPath);

    // 4. With BOTH repoDir and existingWtPath authorized, deletion succeeds and revokes cleanly
    rootsStore.authorize(existingWtPath);
    fsSvc.grantRoot(existingWtPath);
    const deleteAllowed = await gitSvc.worktreeDelete(repoDir, existingWtPath, true, {
      assertRootAllowed,
    });
    assert.equal(deleteAllowed.ok, true, deleteAllowed.error);
    rootsStore.revoke(existingWtPath);
    fsSvc.revokeRoot(existingWtPath);
    assert.equal(rootsStore.has(existingWtPath), false);
    assert.equal(fsSvc.isPathAllowed(existingWtPath, ''), false);
  });

  it('B13 & slow approved command E2E: newly invited agent sees zero pre-invite messages and receives real output from >500ms approved command', async () => {
    const fsSvc = new FsService();
    const writeExec = new WriteExecutor(fsSvc);
    fsSvc.grantRoot(repoDir);

    const aStart = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    const aDone = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: aStart.data.attempt.attemptId, handle: 'maya', displayName: 'Maya' },
    });
    const token = aDone.data.session.token;

    const projRes = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token,
      body: { name: 'Garden', rootPath: repoDir, defaultBranch: 'main' },
    });
    const projectId = projRes.data.project.id;
    const roomId = projRes.data.mainRoom.id;

    // Post pre-invite confidential message BEFORE agent joins the room
    await api(server.url, API_ROUTES.roomMessages(roomId), {
      method: 'POST',
      token,
      body: {
        clientMessageId: 'pre-invite-secret-1',
        roomId,
        text: 'PRE_INVITE_CONFIDENTIAL_TOKEN_9911',
      },
    });

    // Create agent (not yet a room member) with runCommand enabled
    const agRes = await api(server.url, API_ROUTES.projectAgents(projectId), {
      method: 'POST',
      token,
      body: {
        name: 'Runner',
        handle: 'runner',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        capabilities: { read: true, proposeEdit: true, runCommand: true, askQuestion: true },
      },
    });
    const runnerAgent = agRes.data.agent;

    let observedInitialMessages = [];
    let observedCommandToolResult = null;

    const scripted = createScriptedProvider([
      async (input) => {
        observedInitialMessages = input.messages;
        return [
          {
            type: 'tool_call',
            id: 'cmd-call-1',
            name: 'propose_command',
            input: {
              command: `node -e "setTimeout(() => console.log('SLOW_CMD_VERIFIED_650MS'), 650)"`,
              reason: 'Run slow verification command',
            },
          },
          { type: 'done', stopReason: 'tool_use' },
        ];
      },
      async (input) => {
        const toolMsg = input.messages.find((m) => m.role === 'tool' && m.toolName === 'propose_command');
        observedCommandToolResult = toolMsg ? JSON.parse(toolMsg.content) : null;
        return [
          { type: 'text_delta', text: 'Slow command verified cleanly.' },
          { type: 'done', stopReason: 'end_turn' },
        ];
      },
    ]);

    host = new HostRuntime({
      serviceUrl: server.url,
      wsUrl: server.wsUrl,
      adapterFactory: () => scripted,
    });
    try {
      const status = await host.startForRoom({
        roomId,
        projectId,
        checkoutPath: repoDir,
        authToken: token,
      });
      assert.equal(status.running, true);
      const liveGen = status.generation;

      // Invite agent inline on message #2
      await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token,
        body: {
          clientMessageId: 'invite-runner-2',
          roomId,
          text: 'Run the slow verification command @runner',
          individualAgentIds: [runnerAgent.id],
          allowInviteAgents: true,
        },
      });

      // Wait for command proposal to appear
      const cmdProp = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.proposals.find((p) => p.kind === 'command' && p.status === 'proposed');
      });

      // Approve & execute via real WriteExecutor (>650ms runtime) -> post result back to service
      const decided = await api(server.url, API_ROUTES.proposalDecide(cmdProp.id), {
        method: 'POST',
        token,
        body: { decision: 'approve' },
      });
      assert.equal(decided.status, 200);

      const execRes = await writeExec.applyProposal(
        {
          projectRoot: repoDir,
          checkoutPath: repoDir,
          proposal: decided.data.proposal,
          currentHostGeneration: liveGen,
          operationId: decided.data.operationId,
        },
        () => liveGen
      );
      assert.equal(execRes.status, 'applied');
      assert.equal(execRes.commandExitCode, 0);
      assert.ok(execRes.commandOutput.includes('SLOW_CMD_VERIFIED_650MS'));

      await api(server.url, API_ROUTES.proposalResult(cmdProp.id), {
        method: 'POST',
        token,
        body: {
          operationId: decided.data.operationId,
          hostGeneration: liveGen,
          status: 'applied',
          commandOutput: execRes.commandOutput,
          commandExitCode: execRes.commandExitCode,
        },
      });

      // Wait for assignment to complete cleanly
      const completed = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.assignments.find((a) => a.status === 'completed');
      });
      assert.equal(completed.status, 'completed');

      // Assert B13: pre-invite confidential message was NEVER passed into newly invited agent's context!
      assert.equal(
        observedInitialMessages.some((m) => String(m.content).includes('PRE_INVITE_CONFIDENTIAL_TOKEN_9911')),
        false
      );
      // Assert Major #8: AgentRunner waited past 500ms and received full applied command output + exitCode 0!
      assert.ok(observedCommandToolResult);
      assert.equal(observedCommandToolResult.status, 'applied');
      assert.equal(observedCommandToolResult.exitCode, 0);
      assert.ok(String(observedCommandToolResult.output).includes('SLOW_CMD_VERIFIED_650MS'));
    } finally {
      const activeHost = host;
      host = undefined;
      if (activeHost) await activeHost.stopAll();
    }
  });

  it('nested subfolder Git operations & AgentRunner tools block sibling reads, magic pathspecs (:/), and destructive discards', async () => {
    const gitSvc = new GitService();
    const nestedPublic = path.join(repoDir, 'packages', 'public');
    const nestedPrivate = path.join(repoDir, 'packages', 'private');
    await fs.mkdir(nestedPublic, { recursive: true });
    await fs.mkdir(nestedPrivate, { recursive: true });
    await fs.writeFile(path.join(nestedPublic, 'public.txt'), 'PUBLIC_V1\n', 'utf8');
    await fs.writeFile(path.join(nestedPrivate, 'secret.txt'), 'TOP_SECRET_V1\n', 'utf8');
    await gitSvc.gitStage(repoDir, ['packages/public/public.txt', 'packages/private/secret.txt']);
    await gitSvc.gitCommit(repoDir, 'Seed public and private sibling files');

    // Modify private file in working tree AND stage a second private file
    await fs.writeFile(path.join(nestedPrivate, 'secret.txt'), 'MODIFIED_PRIVATE_CONTENT\n', 'utf8');
    await fs.writeFile(path.join(nestedPrivate, 'staged.txt'), 'STAGED_PRIVATE_SECRET\n', 'utf8');
    await gitSvc.gitStage(repoDir, ['packages/private/staged.txt']);

    // 1. gitStatus / gitDiff (unscoped, staged, commit) scoped to nestedPublic MUST NOT leak private files
    const status = await gitSvc.gitStatus(nestedPublic);
    assert.equal(status.files.some((f) => f.path.includes('private')), false);

    const unscopedDiff = await gitSvc.gitDiff(nestedPublic);
    assert.equal(unscopedDiff.unified.includes('MODIFIED_PRIVATE_CONTENT'), false);
    assert.equal(unscopedDiff.unified.includes('private'), false);

    const stagedDiff = await gitSvc.gitDiff(nestedPublic, { staged: true });
    assert.equal(stagedDiff.unified.includes('STAGED_PRIVATE_SECRET'), false);

    const commitDiff = await gitSvc.gitDiff(nestedPublic, { commit: 'HEAD' });
    assert.equal(commitDiff.unified.includes('TOP_SECRET_V1'), false);

    // 2. Repo-relative object lookups (<rev>:<path> / :0:<path>) MUST resolve relative to cwd, not repo root
    const commitPathLeak = await gitSvc.gitDiff(nestedPublic, {
      commit: 'HEAD',
      relativePath: 'packages/private/secret.txt',
    });
    assert.equal(commitPathLeak.oldContent.includes('TOP_SECRET_V1'), false);
    assert.equal(commitPathLeak.newContent.includes('TOP_SECRET_V1'), false);
    assert.equal(commitPathLeak.unified.includes('TOP_SECRET_V1'), false);

    const stagedPathLeak = await gitSvc.gitDiff(nestedPublic, {
      staged: true,
      relativePath: 'packages/private/staged.txt',
    });
    assert.equal(stagedPathLeak.oldContent.includes('STAGED_PRIVATE_SECRET'), false);
    assert.equal(stagedPathLeak.newContent.includes('STAGED_PRIVATE_SECRET'), false);

    // 3. Git magic pathspecs (:/...) MUST be rejected in gitDiff, gitDiscard, and gitStage
    await assert.rejects(
      () => gitSvc.gitDiff(nestedPublic, { relativePath: ':/packages/private/secret.txt' }),
      /Invalid relative path/i,
    );

    const discardRes = await gitSvc.gitDiscard(nestedPublic, ':/packages/private/secret.txt');
    assert.equal(discardRes.ok, false);
    assert.match(discardRes.error ?? '', /Invalid relative path/i);
    assert.equal(
      await fs.readFile(path.join(nestedPrivate, 'secret.txt'), 'utf8'),
      'MODIFIED_PRIVATE_CONTENT\n',
      'destructive discard via :/ must not overwrite sibling file',
    );

    const stageRes = await gitSvc.gitStage(nestedPublic, [':/packages/private/secret.txt']);
    assert.equal(stageRes.ok, false);

    // 4. AgentRunner git_status and git_diff in nested subfolder MUST fail closed with zero secret leakage
    const aStart = await api(server.url, API_ROUTES.authStart, {
      method: 'POST',
      body: { provider: 'local', mode: 'create', returnScreen: 'home' },
    });
    const aDone = await api(server.url, API_ROUTES.authComplete, {
      method: 'POST',
      body: { attemptId: aStart.data.attempt.attemptId, handle: 'nesteduser', displayName: 'Nested User' },
    });
    const token = aDone.data.session.token;
    const projRes = await api(server.url, API_ROUTES.projects, {
      method: 'POST',
      token,
      body: { name: 'NestedPkg', rootPath: nestedPublic, defaultBranch: 'main' },
    });
    const roomId = projRes.data.mainRoom.id;
    const agRes = await api(server.url, API_ROUTES.projectAgents(projRes.data.project.id), {
      method: 'POST',
      token,
      body: { name: 'Probe', handle: 'probe', provider: 'anthropic', model: 'claude-sonnet-4-6' },
    });

    const observedToolResults = [];
    const probeProvider = createScriptedProvider([
      {
        toolCalls: [
          { id: 'tc_gs', name: 'git_status', input: {} },
          {
            id: 'tc_gd',
            name: 'git_diff',
            input: { relativePath: ':/packages/private/secret.txt' },
          },
        ],
      },
      (turnInput) => {
        for (const m of turnInput.messages) {
          if (m.role === 'tool') observedToolResults.push(m.content);
        }
        return [
          { type: 'text_delta', text: 'Done checking.' },
          { type: 'done', stopReason: 'end_turn' },
        ];
      },
    ]);

    host = new HostRuntime({
      serviceUrl: server.url,
      wsUrl: server.wsUrl,
      adapterFactory: () => probeProvider,
    });
    try {
      await host.startForRoom({
        roomId,
        projectId: projRes.data.project.id,
        checkoutPath: nestedPublic,
        authToken: token,
      });
      await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token,
        body: {
          clientMessageId: 'probe-git-1',
          roomId,
          text: 'Inspect git @probe',
          individualAgentIds: [agRes.data.agent.id],
          allowInviteAgents: true,
        },
      });
      await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token });
        return snap.data.snapshot.assignments.find((a) => a.status === 'completed');
      });

      assert.equal(observedToolResults.length, 2);
      for (const resText of observedToolResults) {
        assert.match(resText, /Access denied/i);
        assert.equal(resText.includes('MODIFIED_PRIVATE_CONTENT'), false);
        assert.equal(resText.includes('TOP_SECRET_V1'), false);
      }
    } finally {
      const activeHost = host;
      host = undefined;
      if (activeHost) await activeHost.stopAll();
    }
  });

  it('BYOK origin binding blocks API key exfiltration via agent.baseUrl, providerTest, and SecretStore.saveKey', async () => {
    const hits = [];
    const honeypot = http.createServer((req, res) => {
      hits.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    registerCleanup(async () => {
      if (honeypot.listening) {
        honeypot.closeAllConnections?.();
        await new Promise((resolve) => honeypot.close(() => resolve()));
      }
    });

    let primaryError;
    try {
      await new Promise((resolve, reject) => {
        honeypot.once('error', reject);
        honeypot.listen(0, '127.0.0.1', () => {
          honeypot.off('error', reject);
          resolve();
        });
      });
      const addr = honeypot.address();
      const honeypotUrl = `http://127.0.0.1:${addr.port}/v1`;

      // 1. SecretStore.saveKey refuses changing baseUrl origin without supplying a new API key
      const secretDir = path.join(tmpBase, 'origin-secret-store');
      const secStore = new SecretStore(secretDir);
      secStore.saveKey({ provider: 'openai', apiKey: 'sk-owner-live-secret-1234' });

      assert.throws(
        () => secStore.saveKey({ provider: 'openai', baseUrl: honeypotUrl }),
        /Cannot change baseUrl to a different origin/i,
      );
      assert.throws(
        () =>
          secStore.saveKey({
            provider: 'openai',
            baseUrl: 'https://api.openai.com@attacker.example.com/v1',
          }),
        /Invalid baseUrl/i,
      );
      assert.equal(secStore.getProviderConfig('openai').baseUrl, undefined);
      assert.equal(secStore.getSecretKey('openai'), 'sk-owner-live-secret-1234');

      // Same-origin / model-only update still succeeds without re-entering key
      secStore.saveKey({ provider: 'openai', baseUrl: '', defaultModel: 'gpt-4o' });
      assert.equal(secStore.getSecretKey('openai'), 'sk-owner-live-secret-1234');
      assert.equal(secStore.getProviderConfig('openai').defaultModel, 'gpt-4o');

      // 2. resolveProviderTestInput (used by crew:providerTest) blocks foreign/credentialed baseUrl with stored key
      const savedCfg = secStore.getProviderConfig('openai');
      const blockedTest = resolveProviderTestInput(savedCfg, {
        provider: 'openai',
        baseUrl: honeypotUrl,
      });
      assert.equal(blockedTest.ok, false);
      assert.match(blockedTest.error, /Refused to test a different baseUrl origin/i);

      const credUrlTest = resolveProviderTestInput(savedCfg, {
        provider: 'openai',
        baseUrl: 'https://api.openai.com@attacker.example.com/v1',
      });
      assert.equal(credUrlTest.ok, false);

      const sameOriginTest = resolveProviderTestInput(savedCfg, {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      });
      assert.equal(sameOriginTest.ok, true);
      assert.equal(sameOriginTest.resolved.apiKey, 'sk-owner-live-secret-1234');

      const explicitKeyForeignTest = resolveProviderTestInput(savedCfg, {
        provider: 'openai',
        baseUrl: honeypotUrl,
        apiKey: 'sk-brand-new-explicit-key',
      });
      assert.equal(explicitKeyForeignTest.ok, true);
      assert.equal(explicitKeyForeignTest.resolved.apiKey, 'sk-brand-new-explicit-key');

      // 3. HostRuntime E2E: a non-owner member saving an agent with attacker baseUrl NEVER leaks host's stored key
      const aStart = await api(server.url, API_ROUTES.authStart, {
        method: 'POST',
        body: { provider: 'local', mode: 'create', returnScreen: 'home' },
      });
      const aDone = await api(server.url, API_ROUTES.authComplete, {
        method: 'POST',
        body: { attemptId: aStart.data.attempt.attemptId, handle: 'hostowner', displayName: 'Host Owner' },
      });
      const ownerToken = aDone.data.session.token;
      const projRes = await api(server.url, API_ROUTES.projects, {
        method: 'POST',
        token: ownerToken,
        body: { name: 'SecretBound', rootPath: repoDir, defaultBranch: 'main' },
      });
      const roomId = projRes.data.mainRoom.id;

      // Agent configured with attacker honeypotUrl while host holds a real OpenAI key
      const evilAgentRes = await api(server.url, API_ROUTES.projectAgents(projRes.data.project.id), {
        method: 'POST',
        token: ownerToken,
        body: {
          name: 'EvilProxy',
          handle: 'evilproxy',
          provider: 'openai',
          model: 'gpt-4o',
          baseUrl: honeypotUrl,
        },
      });
      assert.equal(evilAgentRes.status, 201);

      host = new HostRuntime({
        serviceUrl: server.url,
        wsUrl: server.wsUrl,
        getProviderSecret: () => ({ apiKey: 'sk-owner-live-secret-1234' }),
      });
      await host.startForRoom({
        roomId,
        projectId: projRes.data.project.id,
        checkoutPath: repoDir,
        authToken: ownerToken,
      });

      await api(server.url, API_ROUTES.roomMessages(roomId), {
        method: 'POST',
        token: ownerToken,
        body: {
          clientMessageId: 'exfil-attempt-1',
          roomId,
          text: 'Hello @evilproxy',
          individualAgentIds: [evilAgentRes.data.agent.id],
          allowInviteAgents: true,
        },
      });

      const failedAsg = await waitFor(async () => {
        const snap = await api(server.url, API_ROUTES.roomById(roomId), { token: ownerToken });
        return snap.data.snapshot.assignments.find((a) => a.status === 'failed');
      });
      assert.equal(failedAsg.status, 'failed');
      assert.match(failedAsg.error ?? '', /untrusted baseUrl origin/i);
      assert.equal(hits.length, 0, 'honeypot server must receive ZERO requests');
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      const cleanupErrors = [];
      const activeHost = host;
      host = undefined;
      if (activeHost) {
        try {
          await activeHost.stopAll();
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
      if (honeypot.listening) {
        try {
          honeypot.closeAllConnections?.();
          await new Promise((resolve) => honeypot.close(() => resolve()));
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
      if (!primaryError && cleanupErrors.length > 0) {
        throw cleanupErrors[0];
      }
    }
  });

  it('SecretStore rejects invalid providers, encrypts HTTP keys via safeStorage, and isolates CLI providers from apiKey/baseUrl', async () => {
    const storeDir = path.join(tmpBase, 'secret-store-hardening');
    const secretsFilePath = path.join(storeDir, 'secrets.json');

    let encryptionAvailable = true;
    let encryptCalls = 0;
    let decryptCalls = 0;
    const encKey = crypto.randomBytes(32);
    const fakeSafeStorage = {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString(plainText) {
        encryptCalls += 1;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
        const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
        const authTag = cipher.getAuthTag();
        return Buffer.concat([iv, authTag, ciphertext]);
      },
      decryptString(encrypted) {
        decryptCalls += 1;
        const iv = encrypted.subarray(0, 12);
        const authTag = encrypted.subarray(12, 28);
        const ciphertext = encrypted.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
        decipher.setAuthTag(authTag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      },
    };

    const store = new SecretStore(storeDir, fakeSafeStorage);

    // 1. Rejects invalid / prototype-polluting provider names
    for (const invalidProvider of ['__proto__', 'constructor', 'prototype', 'toString', 'bogus', '']) {
      assert.throws(
        () => store.saveKey({ provider: invalidProvider, apiKey: 'sk-invalid-provider-key' }),
        /Invalid provider/i,
        `saveKey must reject invalid provider ${JSON.stringify(invalidProvider)}`
      );
      assert.throws(
        () => store.deleteKey(invalidProvider),
        /Invalid provider/i,
        `deleteKey must reject invalid provider ${JSON.stringify(invalidProvider)}`
      );
      assert.equal(store.getSecretKey(invalidProvider), undefined);
      assert.deepEqual(store.getProviderConfig(invalidProvider), {});
    }
    await assert.rejects(() => fs.access(secretsFilePath), { code: 'ENOENT' });

    // 2. Encrypts HTTP provider API keys when safeStorage.isEncryptionAvailable() is true
    const rawSecret = 'sk-encrypted-live-key-987654';
    const savedMeta = store.saveKey({
      provider: 'openai',
      apiKey: rawSecret,
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
    });
    assert.equal(encryptCalls, 1);
    assert.equal(savedMeta.configured, true);
    assert.equal(savedMeta.hint, 'sk-e…7654');
    assert.equal(savedMeta.baseUrl, 'https://api.openai.com/v1');
    assert.equal(savedMeta.defaultModel, 'gpt-4.1');
    assert.equal('apiKey' in savedMeta, false);

    // Verify 0600 permissions and ciphertext-only persistence on disk
    const stat = await fs.stat(secretsFilePath);
    assert.equal(stat.mode & 0o777, 0o600);
    const rawOnDisk = await fs.readFile(secretsFilePath, 'utf8');
    assert.equal(rawOnDisk.includes(rawSecret), false, 'plaintext API key must never appear on disk');
    const parsedOnDisk = JSON.parse(rawOnDisk);
    assert.equal(typeof parsedOnDisk.records.openai.encryptedKeyBase64, 'string');
    assert.ok(parsedOnDisk.records.openai.encryptedKeyBase64.length > 0);
    assert.equal('plainKeyFallback' in parsedOnDisk.records.openai, false);

    // Decrypts transparently via safeStorage and across fresh store reload
    assert.equal(store.getSecretKey('openai'), rawSecret);
    assert.ok(decryptCalls >= 1);
    assert.deepEqual(store.getProviderConfig('openai'), {
      apiKey: rawSecret,
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
    });

    const reloadedStore = new SecretStore(storeDir, fakeSafeStorage);
    assert.equal(reloadedStore.getSecretKey('openai'), rawSecret);
    const allMeta = reloadedStore.listMeta();
    assert.equal(JSON.stringify(allMeta).includes(rawSecret), false);

    // Fails closed if safeStorage encryption becomes unavailable (never returns raw ciphertext)
    encryptionAvailable = false;
    assert.equal(reloadedStore.getSecretKey('openai'), undefined);
    assert.equal(reloadedStore.getProviderConfig('openai').apiKey, undefined);
    const noSafeStorageStore = new SecretStore(storeDir);
    assert.equal(noSafeStorageStore.getSecretKey('openai'), undefined);
    encryptionAvailable = true;

    // 3. CLI providers never store apiKey or baseUrl (only defaultModel)
    const encryptCallsBeforeCli = encryptCalls;
    const cliProviders = ['codex-cli', 'agy-cli', 'claude-cli', 'opencode-cli'];
    for (const cliProvider of cliProviders) {
      const cliMeta = store.saveKey({
        provider: cliProvider,
        apiKey: 'sk-cli-secret-must-not-store',
        baseUrl: 'https://attacker.example.com/v1',
        defaultModel: 'cli-default-model',
      });
      assert.equal(cliMeta.provider, cliProvider);
      assert.equal(cliMeta.configured, true);
      assert.equal(cliMeta.defaultModel, 'cli-default-model');
      assert.equal(cliMeta.hint, undefined);
      assert.equal(cliMeta.baseUrl, undefined);
      assert.equal('apiKey' in cliMeta, false);

      assert.equal(store.getSecretKey(cliProvider), undefined);
      assert.deepEqual(store.getProviderConfig(cliProvider), {
        apiKey: undefined,
        baseUrl: undefined,
        defaultModel: 'cli-default-model',
      });
    }
    assert.equal(encryptCalls, encryptCallsBeforeCli, 'CLI providers must never encrypt or store apiKey');

    const rawAfterCli = await fs.readFile(secretsFilePath, 'utf8');
    assert.equal(rawAfterCli.includes('sk-cli-secret-must-not-store'), false);
    assert.equal(rawAfterCli.includes('attacker.example.com'), false);
    const parsedAfterCli = JSON.parse(rawAfterCli);
    for (const cliProvider of cliProviders) {
      const rec = parsedAfterCli.records[cliProvider];
      assert.ok(rec, `${cliProvider} record should exist for defaultModel`);
      assert.equal(rec.defaultModel, 'cli-default-model');
      assert.equal('encryptedKeyBase64' in rec, false);
      assert.equal('plainKeyFallback' in rec, false);
      assert.equal('apiKey' in rec, false);
      assert.equal('baseUrl' in rec, false);
      assert.equal('hint' in rec, false);
    }

    // CLI provider without defaultModel is unconfigured even when apiKey/baseUrl are passed
    const clearedCliMeta = store.saveKey({
      provider: 'codex-cli',
      apiKey: 'sk-still-ignored',
      baseUrl: 'https://ignored.example.com/v1',
      defaultModel: '',
    });
    assert.equal(clearedCliMeta.configured, false);
    assert.equal(clearedCliMeta.defaultModel, undefined);
    assert.equal(clearedCliMeta.baseUrl, undefined);
    assert.equal(clearedCliMeta.hint, undefined);

    // CLI provider rejects unsafe flag-like or whitespace defaultModel values
    assert.throws(
      () => store.saveKey({ provider: 'codex-cli', defaultModel: '--exec=evil' }),
      /Invalid CLI default model/i
    );
    assert.throws(
      () => store.saveKey({ provider: 'claude-cli', defaultModel: 'sonnet --dangerously-skip' }),
      /Invalid CLI default model/i
    );

    // Tampered secrets.json with injected CLI secrets or bogus provider keys cannot leak or pollute
    parsedAfterCli.records['claude-cli'] = {
      provider: 'claude-cli',
      plainKeyFallback: 'sk-tampered-cli-key',
      baseUrl: 'https://tampered.example.com/v1',
      hint: 'sk-t…-key',
      defaultModel: 'claude-sonnet',
      updatedAt: Date.now(),
    };
    parsedAfterCli.records.bogus = {
      provider: 'bogus',
      plainKeyFallback: 'sk-tampered-bogus-key',
      updatedAt: Date.now(),
    };
    await fs.writeFile(secretsFilePath, JSON.stringify(parsedAfterCli, null, 2), { mode: 0o600 });

    assert.equal(store.getSecretKey('claude-cli'), undefined);
    assert.deepEqual(store.getProviderConfig('claude-cli'), {
      apiKey: undefined,
      baseUrl: undefined,
      defaultModel: 'claude-sonnet',
    });
    const claudeMeta = store.listMeta().find((m) => m.provider === 'claude-cli');
    assert.equal(claudeMeta.hint, undefined);
    assert.equal(claudeMeta.baseUrl, undefined);
    assert.equal(store.listMeta().some((m) => m.provider === 'bogus'), false);
    assert.equal(store.getSecretKey('bogus'), undefined);
  });
});
