import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as hostModule from '../dist/host/index.mjs';
import {
  createOpenCodeCliAdapter,
  parseOpenCodeModelsOutput,
  parseAgyModelsOutput,
  getCuratedProviderCatalog,
  clearModelCatalogCache,
  listProviderModels,
} from '../dist/host/index.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function makeTempDir(prefix, cleanups) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let removed = false;
  cleanups.push(async () => {
    if (removed) return;
    removed = true;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeExecutableShellScript(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

async function startEphemeralHttpServer(handler, cleanups) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };
  cleanups.push(close);

  const address = server.address();
  assert.ok(address && typeof address === 'object', 'expected ephemeral TCP address');
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close,
  };
}

async function drainCleanups(stack) {
  while (stack.length > 0) {
    const fn = stack.pop();
    try {
      await fn();
    } catch {
      // Best-effort cleanup
    }
  }
}

describe('06 · Provider Model Discovery, CLI Parsers, Live HTTP Discovery & Caching', () => {
  const cleanups = [];

  beforeEach(() => {
    clearModelCatalogCache();
  });

  afterEach(async () => {
    clearModelCatalogCache();
    await drainCleanups(cleanups);
  });

  // ==========================================================================
  // 1. parseOpenCodeModelsOutput
  // ==========================================================================
  it('parseOpenCodeModelsOutput parses multi-provider models, strips ANSI, deduplicates, and rejects headers & unsafe flags', () => {
    const rawStdout = [
      'Available models:',
      '',
      '   ',
      '\x1b[32mgoogle/gemini-4-neon\x1b[0m',
      '\x1b[1;36mopencode/big-pickle\x1b[0m',
      'google/gemini-4-neon', // duplicate (plain vs ANSI)
      '  anthropic/claude-sonnet-4-6  ',
      'openai/gpt-5-codex\r',
      'opencode/big-pickle', // exact duplicate
      'google/gemini-2.5-pro',
      'Header without slash',
      'Fetching models...',
      '--evil/model',
      '-f/flag-model',
      'bad;cmd/model',
      'provider/',
      '/missing-provider',
      'invalid provider/model with spaces',
      '',
    ].join('\n');

    const models = parseOpenCodeModelsOutput(rawStdout);
    assert.ok(Array.isArray(models));

    const ids = models.map((m) => m.id);
    assert.equal(ids.length, 5);
    assert.equal(new Set(ids).size, ids.length, 'must deduplicate model IDs');
    assert.deepEqual(
      [...ids].sort(),
      [
        'anthropic/claude-sonnet-4-6',
        'google/gemini-2.5-pro',
        'google/gemini-4-neon',
        'openai/gpt-5-codex',
        'opencode/big-pickle',
      ],
    );

    const byId = new Map(models.map((m) => [m.id, m]));

    const neon = byId.get('google/gemini-4-neon');
    assert.ok(neon);
    assert.equal(neon.provider, 'opencode-cli');
    assert.equal(neon.source, 'cli-live');
    assert.equal(neon.group, 'google');
    assert.equal(typeof neon.label, 'string');
    assert.ok(neon.label.trim().length > 0);
    assert.equal(neon.label.includes('\x1b'), false);

    const bigPickle = byId.get('opencode/big-pickle');
    assert.ok(bigPickle);
    assert.equal(bigPickle.provider, 'opencode-cli');
    assert.equal(bigPickle.source, 'cli-live');
    assert.equal(bigPickle.group, 'opencode');
    assert.equal(bigPickle.label.includes('\x1b'), false);

    const claude = byId.get('anthropic/claude-sonnet-4-6');
    assert.ok(claude);
    assert.equal(claude.group, 'anthropic');

    const codex = byId.get('openai/gpt-5-codex');
    assert.ok(codex);
    assert.equal(codex.group, 'openai');
    assert.equal(codex.id.includes('\r'), false);

    for (const badId of [
      '--evil/model',
      '-f/flag-model',
      'bad;cmd/model',
      'provider/',
      '/missing-provider',
      'Available models:',
      'Header without slash',
    ]) {
      assert.equal(byId.has(badId), false, `unsafe or header line must be rejected: ${badId}`);
    }

    assert.deepEqual(parseOpenCodeModelsOutput(''), []);
    assert.deepEqual(parseOpenCodeModelsOutput('   \n\n\t\n'), []);
  });

  // ==========================================================================
  // 1b. Multi-segment OpenCode model IDs (e.g. openrouter/vendor/model)
  // ==========================================================================
  it('parses and accepts multi-segment OpenCode model IDs in parseOpenCodeModelsOutput and OpenCode model validation', async () => {
    const multiSegId = 'openrouter/anthropic/claude-sonnet-4';
    const secondaryMultiSegId = 'openrouter/meta-llama/llama-3.3-70b-instruct:free';

    const parsed = parseOpenCodeModelsOutput(
      [
        `\x1b[32m${multiSegId}\x1b[0m`,
        multiSegId, // duplicate after ANSI stripping
        secondaryMultiSegId,
        'openrouter//claude-sonnet-4',
        '--evil/anthropic/claude-sonnet-4',
      ].join('\n'),
    );

    assert.deepEqual(
      parsed.map((m) => m.id),
      [multiSegId, secondaryMultiSegId],
    );

    const byId = new Map(parsed.map((m) => [m.id, m]));

    const openRouterClaude = byId.get(multiSegId);
    assert.ok(openRouterClaude, `expected ${multiSegId} to be parsed`);
    assert.equal(openRouterClaude.id, multiSegId);
    assert.equal(openRouterClaude.label, multiSegId);
    assert.equal(openRouterClaude.provider, 'opencode-cli');
    assert.equal(openRouterClaude.group, 'openrouter');
    assert.equal(openRouterClaude.source, 'cli-live');

    const openRouterLlama = byId.get(secondaryMultiSegId);
    assert.ok(openRouterLlama, `expected ${secondaryMultiSegId} to be parsed`);
    assert.equal(openRouterLlama.group, 'openrouter');
    assert.equal(openRouterLlama.provider, 'opencode-cli');
    assert.equal(openRouterLlama.source, 'cli-live');

    // Directly exercise isValidOpenCodeModel when exported from dist/host/index.mjs
    if (typeof hostModule.isValidOpenCodeModel === 'function') {
      assert.equal(hostModule.isValidOpenCodeModel(multiSegId), true);
      assert.equal(hostModule.isValidOpenCodeModel(secondaryMultiSegId), true);
      assert.equal(hostModule.isValidOpenCodeModel('openrouter//claude-sonnet-4'), false);
      assert.equal(hostModule.isValidOpenCodeModel('openrouter/anthropic/'), false);
      assert.equal(hostModule.isValidOpenCodeModel('--evil/anthropic/claude-sonnet-4'), false);
    }

    // Verify isValidOpenCodeModel acceptance & rejection end-to-end via createOpenCodeCliAdapter
    const tmpDir = makeTempDir('crew-opencode-multiseg-', cleanups);
    const argsFile = path.join(tmpDir, 'opencode-args.txt');
    const fakeOpenCode = writeExecutableShellScript(
      tmpDir,
      'fake-opencode-multiseg',
      [
        'cat >/dev/null',
        `printf '%s\\n' "$@" > ${shQuote(argsFile)}`,
        `printf '{"type":"step_start","sessionID":"ses_multiseg_1"}\\n'`,
        `printf '{"type":"text","sessionID":"ses_multiseg_1","part":{"text":"ok"}}\\n'`,
        `printf '{"type":"step_finish","sessionID":"ses_multiseg_1","part":{"reason":"stop"}}\\n'`,
      ].join('\n'),
    );

    const validAdapter = createOpenCodeCliAdapter({
      provider: 'opencode-cli',
      model: multiSegId,
      cwd: tmpDir,
      binaryPath: fakeOpenCode,
    });
    cleanups.push(() => validAdapter.dispose?.());

    assert.equal(
      validAdapter.model,
      multiSegId,
      'createOpenCodeCliAdapter must accept multi-segment OpenCode model IDs via isValidOpenCodeModel',
    );

    const turnEvents = [];
    for await (const evt of validAdapter.runTurn(
      {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
        planOnly: true,
        capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
      },
      new AbortController().signal,
    )) {
      turnEvents.push(evt);
    }

    assert.equal(
      turnEvents.some((e) => e.type === 'error'),
      false,
      `multi-segment OpenCode model "${multiSegId}" must not fail model validation`,
    );
    assert.equal(
      turnEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''),
      'ok',
    );

    const passedArgv = (await fsp.readFile(argsFile, 'utf8')).trim().split('\n');
    const modelFlagIdx = passedArgv.indexOf('--model');
    assert.ok(modelFlagIdx >= 0, 'expected --model flag in opencode invocation');
    assert.equal(passedArgv[modelFlagIdx + 1], multiSegId);

    for (const badMultiSegId of [
      'openrouter//claude-sonnet-4',
      'openrouter/anthropic/',
      '--evil/anthropic/claude-sonnet-4',
    ]) {
      const badAdapter = createOpenCodeCliAdapter({
        provider: 'opencode-cli',
        model: badMultiSegId,
        cwd: tmpDir,
        binaryPath: fakeOpenCode,
      });
      cleanups.push(() => badAdapter.dispose?.());

      assert.equal(
        badAdapter.model,
        'opencode',
        `malformed multi-segment model "${badMultiSegId}" must not be accepted`,
      );
      const badEvents = [];
      for await (const evt of badAdapter.runTurn(
        {
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'ping' }],
          tools: [],
          planOnly: true,
          capabilities: { read: true, proposeEdit: false, runCommand: false, askQuestion: false },
        },
        new AbortController().signal,
      )) {
        badEvents.push(evt);
      }
      assert.equal(badEvents.length, 1);
      assert.equal(badEvents[0].type, 'error');
      assert.match(badEvents[0].message, /Invalid OpenCode model/i);
    }
  });

  // ==========================================================================
  // 2. parseAgyModelsOutput
  // ==========================================================================
  it('parseAgyModelsOutput parses tab-separated IDs and labels, strips ANSI & status headers, deduplicates, and rejects unsafe flags', () => {
    const rawStdout = [
      'Fetching available models...',
      '',
      '\x1b[2mFetching available models...\x1b[0m',
      'gemini-helium-high\tGemini Helium (High)',
      'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)\r',
      '\x1b[36mgemini-4-neon-xhigh\x1b[0m\t\x1b[1mGemini 4 Neon (XHigh)\x1b[0m',
      'gemini-helium-high\tGemini Helium (High)', // duplicate
      '   ',
      '--bad\tBad',
      '-x\tShort Flag',
      'bad;cmd\tShell Metachar',
      '',
    ].join('\n');

    const models = parseAgyModelsOutput(rawStdout);
    assert.ok(Array.isArray(models));

    const ids = models.map((m) => m.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, ids.length, 'must deduplicate agy model IDs');
    assert.deepEqual(
      [...ids].sort(),
      ['gemini-4-hydrogen-xhigh', 'gemini-4-neon-xhigh', 'gemini-helium-high'],
    );

    const byId = new Map(models.map((m) => [m.id, m]));

    const helium = byId.get('gemini-helium-high');
    assert.ok(helium);
    assert.equal(helium.provider, 'agy-cli');
    assert.equal(helium.source, 'cli-live');
    assert.equal(helium.label, 'Gemini Helium (High)');

    const hydrogen = byId.get('gemini-4-hydrogen-xhigh');
    assert.ok(hydrogen);
    assert.equal(hydrogen.provider, 'agy-cli');
    assert.equal(hydrogen.source, 'cli-live');
    assert.equal(hydrogen.label, 'Gemini Hydrogen (XHigh)');

    const neon = byId.get('gemini-4-neon-xhigh');
    assert.ok(neon);
    assert.equal(neon.provider, 'agy-cli');
    assert.equal(neon.source, 'cli-live');
    assert.equal(neon.label, 'Gemini 4 Neon (XHigh)');

    for (const model of models) {
      assert.equal(model.id.includes('\x1b'), false);
      assert.equal(model.label.includes('\x1b'), false);
      assert.equal(/fetching available models/i.test(model.id), false);
      assert.equal(/fetching available models/i.test(model.label), false);
    }

    assert.equal(byId.has('--bad'), false);
    assert.equal(byId.has('-x'), false);
    assert.equal(byId.has('bad;cmd'), false);

    assert.deepEqual(parseAgyModelsOutput('Fetching available models...\n\n'), []);
  });

  // ==========================================================================
  // 3. listProviderModels for opencode-cli & agy-cli via real executable scripts
  // ==========================================================================
  it('listProviderModels executes live opencode-cli and agy-cli scripts via binaryOverride and falls back to cli-catalog on errors', async () => {
    const tmpDir = makeTempDir('crew-model-cli-', cleanups);
    const openCodeArgsFile = path.join(tmpDir, 'opencode-args.txt');
    const agyArgsFile = path.join(tmpDir, 'agy-args.txt');

    const fakeOpenCode = writeExecutableShellScript(
      tmpDir,
      'fake-opencode',
      [
        `printf '%s\\n' "$*" > ${shQuote(openCodeArgsFile)}`,
        `printf 'Available models:\\n'`,
        `printf '\\033[32mgoogle/gemini-4-neon\\033[0m\\n'`,
        `printf 'opencode/big-pickle\\n'`,
        `printf 'anthropic/claude-sonnet-4-6\\n'`,
        `printf -- '--evil/model\\n'`,
        `printf 'google/gemini-4-neon\\n'`,
      ].join('\n'),
    );

    const fakeAgy = writeExecutableShellScript(
      tmpDir,
      'fake-agy',
      [
        `printf '%s\\n' "$*" > ${shQuote(agyArgsFile)}`,
        `printf 'Fetching available models...\\n'`,
        `printf 'gemini-helium-high\\tGemini Helium (High)\\n'`,
        `printf 'gemini-4-hydrogen-xhigh\\tGemini Hydrogen (XHigh)\\n'`,
        `printf '\\033[36mgemini-4-neon-xhigh\\033[0m\\tGemini 4 Neon (XHigh)\\n'`,
        `printf -- '--bad\\tBad\\n'`,
      ].join('\n'),
    );

    const failingOpenCode = writeExecutableShellScript(
      tmpDir,
      'failing-opencode',
      [
        `printf 'opencode auth error: not logged in\\n' >&2`,
        `exit 1`,
      ].join('\n'),
    );

    const failingAgy = writeExecutableShellScript(
      tmpDir,
      'failing-agy',
      [
        `printf 'agy backend unavailable\\n' >&2`,
        `exit 2`,
      ].join('\n'),
    );

    const nonexistentBinary = path.join(tmpDir, 'does-not-exist-cli-bin');

    // 3a. opencode-cli live discovery
    const ocLive = await listProviderModels('opencode-cli', {
      refresh: true,
      binaryOverride: fakeOpenCode,
      timeoutMs: 5_000,
    });
    assert.equal(ocLive.provider, 'opencode-cli');
    assert.equal(ocLive.source, 'cli-live');
    assert.equal(ocLive.error, undefined);
    assert.equal(typeof ocLive.fetchedAt, 'number');
    assert.ok(ocLive.fetchedAt > 0);
    assert.equal(ocLive.models.length, 3);
    assert.deepEqual(
      ocLive.models.map((m) => m.id).sort(),
      ['anthropic/claude-sonnet-4-6', 'google/gemini-4-neon', 'opencode/big-pickle'],
    );
    const ocById = new Map(ocLive.models.map((m) => [m.id, m]));
    assert.equal(ocById.get('google/gemini-4-neon')?.group, 'google');
    assert.equal(ocById.get('opencode/big-pickle')?.group, 'opencode');
    assert.equal(ocById.get('anthropic/claude-sonnet-4-6')?.group, 'anthropic');
    assert.ok(
      ocLive.models.every((m) => m.provider === 'opencode-cli' && m.source === 'cli-live'),
    );
    const ocArgs = (await fsp.readFile(openCodeArgsFile, 'utf8')).trim();
    assert.match(ocArgs, /\bmodels\b/);

    // 3b. agy-cli live discovery
    const agyLive = await listProviderModels('agy-cli', {
      refresh: true,
      binaryOverride: fakeAgy,
      timeoutMs: 5_000,
    });
    assert.equal(agyLive.provider, 'agy-cli');
    assert.equal(agyLive.source, 'cli-live');
    assert.equal(agyLive.error, undefined);
    assert.equal(typeof agyLive.fetchedAt, 'number');
    assert.ok(agyLive.fetchedAt > 0);
    assert.equal(agyLive.models.length, 3);
    assert.deepEqual(
      agyLive.models.map((m) => m.id).sort(),
      ['gemini-4-hydrogen-xhigh', 'gemini-4-neon-xhigh', 'gemini-helium-high'],
    );
    const agyById = new Map(agyLive.models.map((m) => [m.id, m]));
    assert.equal(agyById.get('gemini-helium-high')?.label, 'Gemini Helium (High)');
    assert.equal(agyById.get('gemini-4-hydrogen-xhigh')?.label, 'Gemini Hydrogen (XHigh)');
    assert.equal(agyById.get('gemini-4-neon-xhigh')?.label, 'Gemini 4 Neon (XHigh)');
    assert.ok(agyLive.models.every((m) => m.provider === 'agy-cli' && m.source === 'cli-live'));
    const agyArgs = (await fsp.readFile(agyArgsFile, 'utf8')).trim();
    assert.match(agyArgs, /\bmodels\b/);

    // 3c. opencode-cli fallback on failing script (non-zero exit)
    const ocFailed = await listProviderModels('opencode-cli', {
      refresh: true,
      binaryOverride: failingOpenCode,
      timeoutMs: 5_000,
    });
    assert.equal(ocFailed.provider, 'opencode-cli');
    assert.equal(ocFailed.source, 'cli-catalog');
    assert.equal(typeof ocFailed.error, 'string');
    assert.ok(ocFailed.error.trim().length > 0, 'failing opencode script must populate error');
    assert.ok(ocFailed.models.length > 0, 'failing opencode script must fall back to curated catalog');
    assert.ok(
      ocFailed.models.every((m) => m.provider === 'opencode-cli' && m.source === 'cli-catalog'),
    );

    // 3d. agy-cli fallback on failing script (non-zero exit)
    const agyFailed = await listProviderModels('agy-cli', {
      refresh: true,
      binaryOverride: failingAgy,
      timeoutMs: 5_000,
    });
    assert.equal(agyFailed.provider, 'agy-cli');
    assert.equal(agyFailed.source, 'cli-catalog');
    assert.equal(typeof agyFailed.error, 'string');
    assert.ok(agyFailed.error.trim().length > 0, 'failing agy script must populate error');
    assert.ok(agyFailed.models.length > 0, 'failing agy script must fall back to curated catalog');
    assert.ok(
      agyFailed.models.every((m) => m.provider === 'agy-cli' && m.source === 'cli-catalog'),
    );

    // 3e. fallback on non-existent binary path (ENOENT) for both opencode-cli & agy-cli
    const ocMissing = await listProviderModels('opencode-cli', {
      refresh: true,
      binaryOverride: nonexistentBinary,
      timeoutMs: 5_000,
    });
    assert.equal(ocMissing.provider, 'opencode-cli');
    assert.equal(ocMissing.source, 'cli-catalog');
    assert.equal(typeof ocMissing.error, 'string');
    assert.ok(ocMissing.error.trim().length > 0);
    assert.ok(ocMissing.models.length > 0);

    const agyMissing = await listProviderModels('agy-cli', {
      refresh: true,
      binaryOverride: nonexistentBinary,
      timeoutMs: 5_000,
    });
    assert.equal(agyMissing.provider, 'agy-cli');
    assert.equal(agyMissing.source, 'cli-catalog');
    assert.equal(typeof agyMissing.error, 'string');
    assert.ok(agyMissing.error.trim().length > 0);
    assert.ok(agyMissing.models.length > 0);
  });

  // ==========================================================================
  // 4. listProviderModels for claude-cli & codex-cli + getCuratedProviderCatalog
  // ==========================================================================
  it('listProviderModels returns documented claude-cli and codex-cli catalogs, merges custom defaultModel, and getCuratedProviderCatalog covers all providers', async () => {
    // 4a. claude-cli documented models
    const claudeResult = await listProviderModels('claude-cli', { refresh: true });
    assert.equal(claudeResult.provider, 'claude-cli');
    assert.equal(claudeResult.source, 'cli-catalog');
    assert.equal(typeof claudeResult.fetchedAt, 'number');
    assert.ok(claudeResult.fetchedAt > 0);

    const claudeIds = claudeResult.models.map((m) => m.id);
    for (const expected of [
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
      'sonnet',
      'opus',
      'haiku',
    ]) {
      assert.ok(
        claudeIds.includes(expected),
        `claude-cli catalog must include documented model "${expected}"`,
      );
    }
    assert.equal(new Set(claudeIds).size, claudeIds.length);
    assert.ok(
      claudeResult.models.every(
        (m) =>
          m.provider === 'claude-cli' &&
          m.source === 'cli-catalog' &&
          typeof m.label === 'string' &&
          m.label.trim().length > 0,
      ),
    );

    // 4b. claude-cli includes custom secretConfig.defaultModel when not in curated list
    const customClaudeModel = 'claude-sonnet-4-6-custom-tier';
    const claudeWithCustom = await listProviderModels('claude-cli', {
      refresh: true,
      secretConfig: {
        provider: 'claude-cli',
        defaultModel: customClaudeModel,
      },
    });
    assert.equal(claudeWithCustom.source, 'cli-catalog');
    assert.ok(
      claudeWithCustom.models.some((m) => m.id === customClaudeModel),
      'custom secretConfig.defaultModel must be surfaced in claude-cli models',
    );
    const customIds = claudeWithCustom.models.map((m) => m.id);
    assert.equal(new Set(customIds).size, customIds.length);

    // Passing a defaultModel already in the catalog must not create a duplicate
    const claudeWithExisting = await listProviderModels('claude-cli', {
      refresh: true,
      secretConfig: {
        provider: 'claude-cli',
        defaultModel: 'claude-sonnet-4-6',
      },
    });
    assert.equal(
      claudeWithExisting.models.filter((m) => m.id === 'claude-sonnet-4-6').length,
      1,
      'existing defaultModel must not be duplicated',
    );

    // 4c. codex-cli documented models
    const codexResult = await listProviderModels('codex-cli', { refresh: true });
    assert.equal(codexResult.provider, 'codex-cli');
    assert.equal(codexResult.source, 'cli-catalog');
    assert.equal(typeof codexResult.fetchedAt, 'number');
    assert.ok(codexResult.fetchedAt > 0);

    const codexIds = codexResult.models.map((m) => m.id);
    for (const expected of ['gpt-5.3-codex', 'gpt-5-codex', 'o3']) {
      assert.ok(
        codexIds.includes(expected),
        `codex-cli catalog must include documented model "${expected}"`,
      );
    }
    assert.equal(new Set(codexIds).size, codexIds.length);
    assert.ok(
      codexResult.models.every(
        (m) =>
          m.provider === 'codex-cli' &&
          m.source === 'cli-catalog' &&
          typeof m.label === 'string' &&
          m.label.trim().length > 0,
      ),
    );

    // 4d. getCuratedProviderCatalog sanity across every ProviderKind
    const cliProviders = ['codex-cli', 'agy-cli', 'claude-cli', 'opencode-cli'];
    const apiProviders = ['anthropic', 'openai', 'gemini', 'openai-compatible'];

    for (const provider of cliProviders) {
      const catalog = getCuratedProviderCatalog(provider);
      assert.ok(Array.isArray(catalog) && catalog.length > 0, `${provider} catalog should be non-empty`);
      const ids = catalog.map((m) => m.id);
      assert.equal(new Set(ids).size, ids.length, `${provider} catalog IDs must be unique`);
      assert.ok(
        catalog.every((m) => m.provider === provider && m.source === 'cli-catalog' && m.label.length > 0),
      );
    }

    for (const provider of apiProviders) {
      const catalog = getCuratedProviderCatalog(provider);
      assert.ok(Array.isArray(catalog), `${provider} catalog should be an array`);
      if (provider !== 'openai-compatible') {
        assert.ok(catalog.length > 0, `${provider} curated API catalog should be non-empty`);
      }
      const ids = catalog.map((m) => m.id);
      assert.equal(new Set(ids).size, ids.length, `${provider} catalog IDs must be unique`);
      assert.ok(
        catalog.every((m) => m.provider === provider && m.source === 'api-catalog' && m.label.length > 0),
      );
    }
  });

  // ==========================================================================
  // 5. Real ephemeral HTTP /v1/models live discovery + error fallback & redaction
  // ==========================================================================
  it('discovers models live over HTTP /v1/models for openai-compatible and openai, falls back to api-catalog on 500/unreachable, and never leaks apiKey', async () => {
    const compatRequests = [];
    const compatServer = await startEphemeralHttpServer((req, res) => {
      compatRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
      });
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'custom-local-llm-70b' }, { id: 'qwen2.5-coder-32b' }],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
    }, cleanups);

    const openaiLiveRequests = [];
    const openaiLiveServer = await startEphemeralHttpServer((req, res) => {
      openaiLiveRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
      });
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-5' }, { id: 'o3' }],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
    }, cleanups);

    const secretApiKey500 = 'sk-super-secret-do-not-leak-987654321';
    const error500Server = await startEphemeralHttpServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Upstream failure while authenticating ${req.headers.authorization || secretApiKey500}`,
          },
        }),
      );
    }, cleanups);

    // Reserve and immediately close a local port so requests deterministically hit ECONNREFUSED
    const closedServer = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200);
      res.end();
    }, cleanups);
    const closedPort = closedServer.port;
    await closedServer.close();

    try {
      // 5a. openai-compatible live /v1/models discovery
      const compatRes = await listProviderModels('openai-compatible', {
        refresh: true,
        timeoutMs: 5_000,
        secretConfig: {
          provider: 'openai-compatible',
          apiKey: 'test-token-123',
          baseUrl: `${compatServer.baseUrl}/v1`,
        },
      });
      assert.equal(compatRequests.length, 1);
      assert.equal(compatRequests[0].method, 'GET');
      assert.equal(compatRequests[0].url, '/v1/models');
      assert.equal(compatRequests[0].authorization, 'Bearer test-token-123');
      assert.equal(compatRes.provider, 'openai-compatible');
      assert.equal(compatRes.source, 'api-live');
      assert.equal(compatRes.error, undefined);
      const compatIds = compatRes.models.map((m) => m.id);
      assert.ok(compatIds.includes('custom-local-llm-70b'));
      assert.ok(compatIds.includes('qwen2.5-coder-32b'));
      assert.ok(
        compatRes.models.every(
          (m) => m.provider === 'openai-compatible' && m.source === 'api-live',
        ),
      );

      // 5b. openai live /v1/models discovery
      const openaiLiveRes = await listProviderModels('openai', {
        refresh: true,
        timeoutMs: 5_000,
        secretConfig: {
          provider: 'openai',
          apiKey: 'sk-openai-live-456',
          baseUrl: `${openaiLiveServer.baseUrl}/v1`,
        },
      });
      assert.equal(openaiLiveRequests.length, 1);
      assert.equal(openaiLiveRequests[0].method, 'GET');
      assert.equal(openaiLiveRequests[0].url, '/v1/models');
      assert.equal(openaiLiveRequests[0].authorization, 'Bearer sk-openai-live-456');
      assert.equal(openaiLiveRes.provider, 'openai');
      assert.equal(openaiLiveRes.source, 'api-live');
      assert.equal(openaiLiveRes.error, undefined);
      const openaiLiveIds = openaiLiveRes.models.map((m) => m.id);
      assert.ok(openaiLiveIds.includes('gpt-5'));
      assert.ok(openaiLiveIds.includes('o3'));

      // 5c. HTTP 500 fallback to api-catalog + strict apiKey redaction
      const err500Res = await listProviderModels('openai', {
        refresh: true,
        timeoutMs: 5_000,
        secretConfig: {
          provider: 'openai',
          apiKey: secretApiKey500,
          baseUrl: `${error500Server.baseUrl}/v1`,
        },
      });
      assert.equal(err500Res.provider, 'openai');
      assert.equal(err500Res.source, 'api-catalog');
      assert.ok(err500Res.models.length > 0, 'HTTP 500 must fall back to curated api-catalog');
      assert.equal(typeof err500Res.error, 'string');
      assert.ok(err500Res.error.trim().length > 0);
      assert.equal(
        err500Res.error.includes(secretApiKey500),
        false,
        'result.error must NEVER leak apiKey on HTTP 500',
      );
      assert.equal(
        JSON.stringify(err500Res).includes(secretApiKey500),
        false,
        'serialized ProviderModelsResult must NEVER leak apiKey',
      );

      // 5d. Unreachable server fallback to api-catalog + strict apiKey redaction
      const secretApiKeyUnreachable = 'sk-unreachable-secret-xyz-444555';
      const unreachableRes = await listProviderModels('openai', {
        refresh: true,
        timeoutMs: 2_000,
        secretConfig: {
          provider: 'openai',
          apiKey: secretApiKeyUnreachable,
          baseUrl: `http://127.0.0.1:${closedPort}/v1`,
        },
      });
      assert.equal(unreachableRes.provider, 'openai');
      assert.equal(unreachableRes.source, 'api-catalog');
      assert.ok(
        unreachableRes.models.length > 0,
        'unreachable endpoint must fall back to curated api-catalog',
      );
      assert.equal(typeof unreachableRes.error, 'string');
      assert.ok(unreachableRes.error.trim().length > 0);
      assert.equal(
        unreachableRes.error.includes(secretApiKeyUnreachable),
        false,
        'result.error must NEVER leak apiKey when server is unreachable',
      );
      assert.equal(
        JSON.stringify(unreachableRes).includes(secretApiKeyUnreachable),
        false,
      );
    } finally {
      await Promise.allSettled([
        compatServer.close(),
        openaiLiveServer.close(),
        error500Server.close(),
        closedServer.close(),
      ]);
    }
  });

  // ==========================================================================
  // 6. Cache TTL, cache hits & refresh: true busting
  // ==========================================================================
  it('caches provider model results within TTL, busts cache on refresh: true, and resets cleanly via clearModelCatalogCache', async () => {
    clearModelCatalogCache();

    // 6a. claude-cli cache hit & refresh: true busting
    const first = await listProviderModels('claude-cli');
    assert.equal(first.provider, 'claude-cli');
    assert.equal(first.source, 'cli-catalog');
    assert.equal(typeof first.fetchedAt, 'number');

    await delay(20);
    const second = await listProviderModels('claude-cli');
    assert.equal(
      second.fetchedAt,
      first.fetchedAt,
      'second call within TTL must return cached fetchedAt',
    );
    assert.deepEqual(
      second.models.map((m) => m.id),
      first.models.map((m) => m.id),
    );

    await delay(20);
    const refreshed = await listProviderModels('claude-cli', { refresh: true });
    assert.ok(
      refreshed.fetchedAt > first.fetchedAt,
      'refresh: true must bust cache and produce a newer fetchedAt timestamp',
    );

    await delay(15);
    const cachedAfterRefresh = await listProviderModels('claude-cli');
    assert.equal(
      cachedAfterRefresh.fetchedAt,
      refreshed.fetchedAt,
      'subsequent call after refresh must hit the refreshed cache entry',
    );

    clearModelCatalogCache();
    await delay(20);
    const afterClear = await listProviderModels('claude-cli');
    assert.ok(
      afterClear.fetchedAt > refreshed.fetchedAt,
      'clearModelCatalogCache() must evict cached entries',
    );

    // 6b. Live HTTP cache hit suppresses duplicate network fetches; refresh: true re-fetches
    clearModelCatalogCache();
    let hitCount = 0;
    const cacheServer = await startEphemeralHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        hitCount += 1;
        const modelId = hitCount === 1 ? 'cached-local-v1' : 'refreshed-local-v2';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: modelId }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    }, cleanups);

    try {
      const secretConfig = {
        provider: 'openai-compatible',
        apiKey: 'cache-test-token',
        baseUrl: `${cacheServer.baseUrl}/v1`,
      };

      const httpFirst = await listProviderModels('openai-compatible', {
        secretConfig,
        timeoutMs: 5_000,
      });
      assert.equal(hitCount, 1);
      assert.equal(httpFirst.source, 'api-live');
      assert.ok(httpFirst.models.some((m) => m.id === 'cached-local-v1'));

      await delay(20);
      const httpCached = await listProviderModels('openai-compatible', {
        secretConfig,
        timeoutMs: 5_000,
      });
      assert.equal(hitCount, 1, 'cached HTTP discovery must not trigger a second network request');
      assert.equal(httpCached.fetchedAt, httpFirst.fetchedAt);
      assert.ok(httpCached.models.some((m) => m.id === 'cached-local-v1'));

      await delay(20);
      const httpRefreshed = await listProviderModels('openai-compatible', {
        refresh: true,
        secretConfig,
        timeoutMs: 5_000,
      });
      assert.equal(hitCount, 2, 'refresh: true must bypass cache and re-query /v1/models');
      assert.ok(httpRefreshed.fetchedAt > httpFirst.fetchedAt);
      assert.ok(httpRefreshed.models.some((m) => m.id === 'refreshed-local-v2'));
    } finally {
      await cacheServer.close();
    }
  });
});
