import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isCliManagedProposal,
  type AppPreferences,
  type EditProposal,
  type HostLease,
  type ID,
  type ProviderKind,
  type Room,
} from '../shared/contracts';
import type {
  BootstrapInfo,
  ProposalApplyInput,
  ServerConfigState,
  ServerProbeResult,
} from '../shared/ipc';
import {
  HostRuntime,
  probeInstalledClis,
  resolveProviderTestInput,
  testProviderConnection,
} from '../host/index';
import {
  clearModelCatalogCache,
  isValidProviderKind,
  listProviderModels,
} from '../host/model-catalog';
import { startCrewServer, type CrewServerHandle } from '../service/index';
import { AuthorizedRootsStore } from './authorized-roots';
import { FsService } from './fs-service';
import { GitService } from './git-service';
import { GitHubService } from './github-service';
import { SecretStore } from './secret-store';
import {
  ServerConfigStore,
  normalizeRemoteServerUrl,
  probeRemoteCrewServer,
} from './server-config';
import { TerminalService } from './terminal-service';
import { WriteExecutor } from './write-executor';

interface CliOptions {
  dataDir?: string;
  serviceUrl?: string;
  screenshotPath?: string;
  width: number;
  height: number;
}

function parseCliOptions(argv: string[]): CliOptions {
  let dataDir: string | undefined;
  let serviceUrl: string | undefined;
  let screenshotPath: string | undefined;
  let width = 1280;
  let height = 820;

  const readArgValue = (index: number, arg: string): { value?: string; consumedNext: boolean } => {
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      return { value: arg.slice(eq + 1), consumedNext: false };
    }
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      return { value: next, consumedNext: true };
    }
    return { value: undefined, consumedNext: false };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const parsed = readArgValue(i, arg);
      if (parsed.value) dataDir = path.resolve(parsed.value);
      if (parsed.consumedNext) i++;
    } else if (arg === '--service-url' || arg.startsWith('--service-url=')) {
      const parsed = readArgValue(i, arg);
      if (parsed.value) serviceUrl = parsed.value.trim();
      if (parsed.consumedNext) i++;
    } else if (arg === '--screenshot' || arg.startsWith('--screenshot=')) {
      const parsed = readArgValue(i, arg);
      if (parsed.value) screenshotPath = path.resolve(parsed.value);
      if (parsed.consumedNext) i++;
    } else if (arg === '--width' || arg.startsWith('--width=')) {
      const parsed = readArgValue(i, arg);
      const n = Number(parsed.value);
      if (Number.isFinite(n) && n >= 640) width = Math.max(940, Math.floor(n));
      if (parsed.consumedNext) i++;
    } else if (arg === '--height' || arg.startsWith('--height=')) {
      const parsed = readArgValue(i, arg);
      const n = Number(parsed.value);
      if (Number.isFinite(n) && n >= 480) height = Math.max(560, Math.floor(n));
      if (parsed.consumedNext) i++;
    }
  }

  return { dataDir, serviceUrl, screenshotPath, width, height };
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function isAllowedRendererUrl(rawUrl: string, devUrl: string | undefined, rendererHtmlPath: string): boolean {
  if (!rawUrl) return false;
  if (devUrl) {
    try {
      const target = new URL(rawUrl);
      const allowed = new URL(devUrl);
      if (target.origin === allowed.origin) return true;
    } catch {
      // fall through
    }
  }
  try {
    const target = new URL(rawUrl);
    if (target.protocol === 'file:') {
      const targetFile = path.resolve(fileURLToPath(target));
      const expectedFile = path.resolve(rendererHtmlPath);
      return targetFile === expectedFile;
    }
  } catch {
    return false;
  }
  return false;
}

const cli = parseCliOptions(process.argv);
if (cli.dataDir) {
  fs.mkdirSync(cli.dataDir, { recursive: true });
  app.setPath('userData', cli.dataDir);
}
const devUrl = process.env.CREW_DEV_URL?.trim() || undefined;
const rendererHtmlPath = path.resolve(__dirname, '../renderer/index.html');
const preloadPath = path.resolve(__dirname, 'preload.cjs');

let mainWindow: BrowserWindow | null = null;
let serviceHandle: CrewServerHandle | null = null;
let serverMode: 'embedded' | 'remote' = 'embedded';
let remoteAllowedOrigins: { origin: string; wsOrigin: string } | null = null;
let serviceUrl = '';
let wsUrl = '';
let dataDir = '';

let fsService: FsService;
let gitService: GitService;
let writeExecutor: WriteExecutor;
let terminalService: TerminalService;
let githubService: GitHubService;
let secretStore: SecretStore;
let serverConfigStore: ServerConfigStore;
let hostRuntime: HostRuntime;
let authorizedRoots: AuthorizedRootsStore;

function buildRendererCsp(): string {
  const connectSources = [
    "'self'",
    'http://127.0.0.1:*',
    'ws://127.0.0.1:*',
    'http://localhost:*',
    'ws://localhost:*',
  ];
  if (serverMode === 'remote' && remoteAllowedOrigins) {
    connectSources.push(remoteAllowedOrigins.origin, remoteAllowedOrigins.wsOrigin);
  }
  return `default-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ${connectSources.join(' ')};`;
}

// Main-process at-most-once execution fence for approved proposal operationIds.
const executedOperationIds = new Set<string>();

function canonicalizePath(targetPath: string): string {
  return fs.realpathSync(path.resolve(targetPath));
}

let rendererBusyState = {
  dirtyFiles: [] as string[],
  busyTerminals: 0,
  runningAgents: 0,
};

let cleanupInFlight: Promise<void> | null = null;
let cleanupCompleted = false;

function sendToRenderer(channel: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send(channel, payload);
  } catch {
    // Window may be closing
  }
}

function guardIpc(event: IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized IPC sender');
  }
  const frameUrl = event.senderFrame?.url || event.sender.getURL();
  if (!isAllowedRendererUrl(frameUrl, devUrl, rendererHtmlPath)) {
    throw new Error(`Unauthorized IPC origin: ${frameUrl}`);
  }
}

function registerGuardedHandler<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (...args: TArgs) => Promise<TResult> | TResult,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    guardIpc(event);
    return handler(...(args as TArgs));
  });
}

function assertCheckoutAllowed(checkoutPath: string): void {
  if (!fsService.isPathAllowed(checkoutPath, '')) {
    throw new Error(`Access denied: checkout path is not inside an authorized project root (${checkoutPath})`);
  }
}

async function assertRepoRootAllowed(checkoutPath: string): Promise<string> {
  assertCheckoutAllowed(checkoutPath);
  const canonicalTopLevel = await gitService.resolveRepoTopLevel(checkoutPath);
  if (!fsService.isPathAllowed(canonicalTopLevel, '')) {
    throw new Error(
      `Access denied: Git repository root (${canonicalTopLevel}) is not authorized. Open or authorize the repository root directly.`,
    );
  }
  return canonicalTopLevel;
}

async function shutdownAll(): Promise<void> {
  if (cleanupInFlight) return cleanupInFlight;
  cleanupInFlight = (async () => {
    try {
      terminalService?.killAll();
    } catch {
      // ignore
    }
    try {
      fsService?.closeAllWatchers();
    } catch {
      // ignore
    }
    try {
      await hostRuntime?.stopAll();
    } catch {
      // ignore
    }
    try {
      if (serviceHandle) {
        await serviceHandle.close();
      }
    } catch {
      // ignore
    }
    cleanupCompleted = true;
  })();
  return cleanupInFlight;
}

function registerIpcHandlers(): void {
  // ---- Bootstrap & Window ----
  registerGuardedHandler('crew:getBootstrap', (): BootstrapInfo => ({
    serviceUrl,
    wsUrl,
    serverMode,
    appVersion: app.getVersion(),
    platform: process.platform,
    dataDir,
  }));

  // ---- Remote Team Server Connectivity ----
  registerGuardedHandler('crew:serverGetConfig', (): ServerConfigState => serverConfigStore.load());

  registerGuardedHandler(
    'crew:serverSaveConfig',
    (input: {
      mode: 'embedded' | 'remote';
      remoteUrl?: string;
    }): { ok: boolean; config?: ServerConfigState; error?: string } => {
      try {
        const config = serverConfigStore.save(input);
        return { ok: true, config };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  registerGuardedHandler(
    'crew:serverTestConnection',
    (url: string): Promise<ServerProbeResult> => probeRemoteCrewServer(url),
  );

  registerGuardedHandler('crew:getPrefs', (): AppPreferences => secretStore.loadPrefs());

  registerGuardedHandler('crew:setPrefs', (patch: Partial<AppPreferences>): AppPreferences => {
    const saved = secretStore.savePrefs(patch);
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.setZoomFactor(saved.zoom);
      } catch {
        // ignore zoom errors
      }
    }
    return saved;
  });

  registerGuardedHandler('crew:openExternal', async (url: string): Promise<{ ok: boolean; error?: string }> => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url)) {
      return { ok: false, error: 'Refused to open URL with unsupported protocol' };
    }
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  registerGuardedHandler('crew:revealInFinder', (targetPath: string): { ok: boolean } => {
    try {
      if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false };
      const resolved = path.resolve(targetPath);
      const isGranted = fsService.isPathAllowed(resolved, '');
      const isDataDir = resolved === dataDir || resolved.startsWith(`${dataDir}${path.sep}`);
      if (!isGranted && !isDataDir) {
        return { ok: false };
      }
      shell.showItemInFolder(resolved);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  registerGuardedHandler(
    'crew:setBusyState',
    (busy: { dirtyFiles: string[]; busyTerminals: number; runningAgents: number }): void => {
      rendererBusyState = {
        dirtyFiles: Array.isArray(busy?.dirtyFiles) ? busy.dirtyFiles.map(String) : [],
        busyTerminals: typeof busy?.busyTerminals === 'number' ? Math.max(0, busy.busyTerminals) : 0,
        runningAgents: typeof busy?.runningAgents === 'number' ? Math.max(0, busy.runningAgents) : 0,
      };
    },
  );

  registerGuardedHandler('crew:requestRestart', async (): Promise<{ deferred: boolean; reasons: string[] }> => {
    const reasons: string[] = [];

    if (rendererBusyState.dirtyFiles.length > 0) {
      reasons.push(`Unsaved files (${rendererBusyState.dirtyFiles.length}): ${rendererBusyState.dirtyFiles.slice(0, 3).join(', ')}`);
    }

    const busyTerminals = Math.max(rendererBusyState.busyTerminals, terminalService.getBusyCount());
    if (busyTerminals > 0) {
      reasons.push(`${busyTerminals} active terminal command${busyTerminals === 1 ? '' : 's'} running`);
    }

    const hostRunningAssignments = hostRuntime
      .listStatuses()
      .reduce((acc, st) => acc + (st.activeAssignments || 0), 0);
    const runningAgents = Math.max(rendererBusyState.runningAgents, hostRunningAssignments);
    if (runningAgents > 0) {
      reasons.push(`${runningAgents} agent assignment${runningAgents === 1 ? '' : 's'} currently running`);
    }

    if (reasons.length > 0) {
      return { deferred: true, reasons };
    }

    if (!cli.screenshotPath) {
      setTimeout(() => {
        void shutdownAll().finally(() => {
          app.relaunch();
          app.exit(0);
        });
      }, 50);
    }

    return { deferred: false, reasons: [] };
  });

  // ---- Directory & Filesystem ----
  registerGuardedHandler('crew:pickDirectory', async (): Promise<{ canceled: boolean; path?: string }> => {
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Repository Directory',
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true };
    }
    const picked = res.filePaths[0];
    try {
      authorizedRoots.authorize(picked);
    } catch {
      // If directory cannot be canonicalized yet, grantProjectRoot will still fail closed
    }
    return { canceled: false, path: picked };
  });

  registerGuardedHandler('crew:inspectDirectory', (dirPath: string) => fsService.inspectDirectory(dirPath));

  registerGuardedHandler(
    'crew:grantProjectRoot',
    async (_projectId: ID, rootPath: string): Promise<{ ok: boolean; canonicalPath?: string; error?: string }> => {
      const confirmAccess = async (canonicalPath: string): Promise<boolean> => {
        if (cli.screenshotPath || process.env.CREW_NON_INTERACTIVE === '1') {
          return false;
        }
        const opts: Electron.MessageBoxOptions = {
          type: 'question',
          title: 'Authorize Folder Access',
          message: 'Allow Crew to access this folder?',
          detail:
            `${canonicalPath}\n\n` +
            'Crew will allow reading and editing files, running Git operations, and opening terminals inside this folder. Only approve folders you intentionally chose.',
          buttons: ['Deny', 'Allow Folder Access'],
          defaultId: 0,
          cancelId: 0,
        };
        const res = mainWindow
          ? await dialog.showMessageBox(mainWindow, opts)
          : await dialog.showMessageBox(opts);
        return res.response === 1;
      };

      return authorizedRoots.grantRootWithGuard({
        rootPath,
        fsService,
        confirmAccess,
        expandWorktrees: async (canonicalPath) => {
          const worktrees = await gitService.worktreeList(canonicalPath);
          // Only auto-authorize attached Git worktrees when the user authorized the repo root itself
          const isMainRepoRoot = worktrees.some((wt) => wt.isMain && wt.path === canonicalPath);
          if (!isMainRepoRoot) return [];
          return worktrees
            .filter((wt) => !wt.isMain && wt.path && fs.existsSync(wt.path))
            .map((wt) => wt.path);
        },
      });
    },
  );

  registerGuardedHandler('crew:readTree', (rootPath: string, maxDepth?: number) =>
    fsService.readTree(rootPath, maxDepth),
  );
  registerGuardedHandler('crew:readChildren', (rootPath: string, relativePath: string) =>
    fsService.readChildren(rootPath, relativePath),
  );
  registerGuardedHandler('crew:listFiles', (rootPath: string) => fsService.listFiles(rootPath));
  registerGuardedHandler('crew:readFile', (rootPath: string, relativePath: string) =>
    fsService.readFile(rootPath, relativePath),
  );
  registerGuardedHandler(
    'crew:writeFile',
    (rootPath: string, relativePath: string, content: string, expectedSha256?: string) =>
      fsService.writeFile(rootPath, relativePath, content, expectedSha256),
  );
  registerGuardedHandler(
    'crew:createEntry',
    (rootPath: string, relativePath: string, kind: 'file' | 'directory', content?: string) =>
      fsService.createEntry(rootPath, relativePath, kind, content),
  );
  registerGuardedHandler(
    'crew:renameEntry',
    (rootPath: string, oldRelativePath: string, newRelativePath: string) =>
      fsService.renameEntry(rootPath, oldRelativePath, newRelativePath),
  );
  registerGuardedHandler('crew:deleteEntry', (rootPath: string, relativePath: string) =>
    fsService.deleteEntry(rootPath, relativePath),
  );
  registerGuardedHandler(
    'crew:searchInFiles',
    (rootPath: string, query: string, options?: { regex?: boolean; caseSensitive?: boolean; generation?: number }) =>
      fsService.searchInFiles(rootPath, query, options),
  );
  registerGuardedHandler(
    'crew:replaceInFiles',
    (
      rootPath: string,
      query: string,
      replacement: string,
      options?: { dryRun?: boolean; regex?: boolean; caseSensitive?: boolean; includePaths?: string[] },
    ) => fsService.replaceInFiles(rootPath, query, replacement, options),
  );
  registerGuardedHandler('crew:watchProject', (rootPath: string) =>
    fsService.watchProject(rootPath, (evt) => sendToRenderer('crew:event:fs-changed', evt)),
  );
  registerGuardedHandler('crew:unwatchProject', (rootPath: string) => fsService.unwatchProject(rootPath));

  // ---- Git & Worktrees ----
  registerGuardedHandler('crew:gitStatus', async (checkoutPath: string) => {
    await assertRepoRootAllowed(checkoutPath);
    return gitService.gitStatus(checkoutPath);
  });
  registerGuardedHandler(
    'crew:gitDiff',
    async (checkoutPath: string, options?: { relativePath?: string; staged?: boolean; commit?: string }) => {
      await assertRepoRootAllowed(checkoutPath);
      return gitService.gitDiff(checkoutPath, options);
    },
  );
  registerGuardedHandler('crew:gitLog', async (checkoutPath: string, limit?: number) => {
    await assertRepoRootAllowed(checkoutPath);
    return gitService.gitLog(checkoutPath, limit);
  });
  registerGuardedHandler('crew:gitStage', async (checkoutPath: string, paths: string[]) => {
    try {
      await assertRepoRootAllowed(checkoutPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return gitService.gitStage(checkoutPath, paths);
  });
  registerGuardedHandler('crew:gitUnstage', async (checkoutPath: string, paths: string[]) => {
    try {
      await assertRepoRootAllowed(checkoutPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return gitService.gitUnstage(checkoutPath, paths);
  });
  registerGuardedHandler('crew:gitDiscard', async (checkoutPath: string, relativePath: string) => {
    try {
      await assertRepoRootAllowed(checkoutPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return gitService.gitDiscard(checkoutPath, relativePath);
  });
  registerGuardedHandler('crew:gitCommit', async (checkoutPath: string, message: string) => {
    try {
      await assertRepoRootAllowed(checkoutPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return gitService.gitCommit(checkoutPath, message);
  });
  registerGuardedHandler('crew:gitPush', async (checkoutPath: string) => {
    try {
      await assertRepoRootAllowed(checkoutPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return gitService.gitPush(checkoutPath);
  });
  registerGuardedHandler('crew:gitBranches', async (checkoutPath: string) => {
    await assertRepoRootAllowed(checkoutPath);
    return gitService.gitBranches(checkoutPath);
  });
  registerGuardedHandler('crew:worktreeList', async (repoRoot: string) => {
    assertCheckoutAllowed(repoRoot);
    try {
      await assertRepoRootAllowed(repoRoot);
    } catch {
      return [];
    }
    const worktrees = await gitService.worktreeList(repoRoot);
    return worktrees.filter((wt) => fsService.isPathAllowed(wt.path, ''));
  });
  registerGuardedHandler(
    'crew:worktreeCreate',
    async (repoRoot: string, branchName: string, baseBranch?: string) => {
      assertCheckoutAllowed(repoRoot);
      let canonicalTopLevel: string;
      try {
        canonicalTopLevel = await gitService.resolveRepoTopLevel(repoRoot);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!fsService.isPathAllowed(canonicalTopLevel, '')) {
        return {
          ok: false,
          error: `Access denied: Git repository root (${canonicalTopLevel}) is not authorized. Open or authorize the repository root directly to create worktrees.`,
        };
      }
      const res = await gitService.worktreeCreate(canonicalTopLevel, branchName, baseBranch, {
        assertRootAllowed: (resolvedTopLevel) => {
          if (!fsService.isPathAllowed(resolvedTopLevel, '')) {
            throw new Error(
              `Access denied: Git repository root (${resolvedTopLevel}) is not authorized. Open or authorize the repository root directly to create worktrees.`,
            );
          }
        },
      });
      if (res.ok && res.worktreePath) {
        const wtCanonical = authorizedRoots.authorize(res.worktreePath);
        fsService.grantRoot(wtCanonical);
      }
      return res;
    },
  );
  registerGuardedHandler(
    'crew:worktreeDelete',
    async (repoRoot: string, worktreePath: string, force?: boolean) => {
      assertCheckoutAllowed(repoRoot);
      let canonicalTopLevel: string;
      try {
        canonicalTopLevel = await gitService.resolveRepoTopLevel(repoRoot);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!fsService.isPathAllowed(canonicalTopLevel, '')) {
        return {
          ok: false,
          error: `Access denied: Git repository root (${canonicalTopLevel}) is not authorized.`,
        };
      }
      if (!fsService.isPathAllowed(worktreePath, '')) {
        return {
          ok: false,
          error: `Access denied: worktree path (${worktreePath}) is not authorized.`,
        };
      }
      let canonicalWorktree = path.resolve(worktreePath);
      try {
        canonicalWorktree = fs.realpathSync(canonicalWorktree);
      } catch {
        // worktreeDelete handles missing/prunable paths cleanly
      }
      const res = await gitService.worktreeDelete(canonicalTopLevel, worktreePath, force, {
        assertRootAllowed: (resolvedPath) => {
          if (!fsService.isPathAllowed(resolvedPath, '')) {
            throw new Error(`Access denied: path (${resolvedPath}) is not authorized.`);
          }
        },
      });
      if (res.ok) {
        authorizedRoots.revoke(canonicalWorktree);
        fsService.revokeRoot(canonicalWorktree);
      }
      return res;
    },
  );

  // ---- Fenced Atomic Proposal Execution ----
  registerGuardedHandler('crew:applyProposal', async (input: ProposalApplyInput) => {
    const operationId = input?.operationId ?? '';
    if (!input?.proposal?.id) {
      return {
        status: 'failed' as const,
        operationId,
        error: 'Proposal id missing',
      };
    }

    let authProposal: EditProposal | null = null;
    let authRoom: Room | null = null;
    let remoteLease: HostLease | null = null;

    if (serviceHandle) {
      authProposal = serviceHandle.store.getAuthoritativeProposal(input.proposal.id);
      if (!authProposal) {
        return {
          status: 'failed' as const,
          operationId,
          error: `Proposal not found in authoritative store (${input.proposal.id})`,
        };
      }
      authRoom = serviceHandle.store.getAuthoritativeRoom(authProposal.roomId);
      if (!authRoom) {
        return {
          status: 'failed' as const,
          operationId,
          error: `Room not found in authoritative store (${authProposal.roomId})`,
        };
      }
    } else {
      // Remote team server mode: fetch authoritative room snapshot over authenticated HTTP
      const authToken = typeof input.authToken === 'string' ? input.authToken.trim() : '';
      const roomId = typeof input.proposal.roomId === 'string' ? input.proposal.roomId.trim() : '';
      if (!serviceUrl || !authToken || !roomId) {
        return {
          status: 'failed' as const,
          operationId,
          error: 'Authoritative remote server verification requires an active session token and room id',
        };
      }
      try {
        const res = await fetch(`${serviceUrl}/api/rooms/${encodeURIComponent(roomId)}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${authToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) {
          return {
            status: 'failed' as const,
            operationId,
            error: `Remote Crew server rejected authoritative proposal verification (HTTP ${res.status})`,
          };
        }
        const body = (await res.json()) as {
          snapshot?: {
            room?: Room;
            proposals?: EditProposal[];
            hostLease?: HostLease | null;
          };
          room?: Room;
          proposals?: EditProposal[];
          hostLease?: HostLease | null;
        };
        const snap = body.snapshot ?? body;
        authRoom = snap.room ?? null;
        authProposal = Array.isArray(snap.proposals)
          ? snap.proposals.find((p) => p.id === input.proposal.id) ?? null
          : null;
        remoteLease = snap.hostLease ?? null;
      } catch (err) {
        return {
          status: 'failed' as const,
          operationId,
          error: `Unable to verify proposal with remote Crew server: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!authRoom || !authProposal || authProposal.roomId !== authRoom.id) {
        return {
          status: 'failed' as const,
          operationId,
          error: `Proposal (${input.proposal.id}) not found in authoritative remote room (${roomId})`,
        };
      }
    }

    if (authRoom.planOnly) {
      return {
        status: 'failed' as const,
        operationId,
        error: 'Cannot apply edit or command proposals while Plan Mode is active in this room',
      };
    }

    if (authProposal.status !== 'approved') {
      return {
        status: 'failed' as const,
        operationId,
        error: `Proposal is not approved (current status: ${authProposal.status})`,
      };
    }

    if (isCliManagedProposal(authProposal)) {
      return {
        status: 'failed' as const,
        operationId,
        error:
          'This proposal is executed directly by the local CLI agent upon approval; Desktop WriteExecutor will not double-execute it.',
      };
    }

    if (
      authProposal.roomId !== input.proposal.roomId ||
      authProposal.kind !== input.proposal.kind ||
      !authProposal.operationId ||
      authProposal.operationId !== input.operationId
    ) {
      return {
        status: 'failed' as const,
        operationId,
        error: 'Proposal metadata or operationId does not match authoritative record',
      };
    }

    if (authProposal.kind === 'file_edit') {
      if (
        (authProposal.relativePath ?? '') !== (input.proposal.relativePath ?? '') ||
        (authProposal.newContent ?? '') !== (input.proposal.newContent ?? '') ||
        (authProposal.baseHash ?? '') !== (input.proposal.baseHash ?? '')
      ) {
        return {
          status: 'failed' as const,
          operationId,
          error: 'File edit proposal payload does not match authoritative approved record',
        };
      }
    } else if (authProposal.kind === 'command') {
      if ((authProposal.command ?? '') !== (input.proposal.command ?? '')) {
        return {
          status: 'failed' as const,
          operationId,
          error: 'Command proposal payload does not match authoritative approved record',
        };
      }
    }

    // Require an authoritative checkoutPath on the proposal and verify containment
    if (!authProposal.checkoutPath || !authProposal.checkoutPath.trim()) {
      return {
        status: 'denied_root' as const,
        operationId,
        error: 'Authoritative proposal is missing checkoutPath',
      };
    }

    if (!input.checkoutPath || !fsService.isPathAllowed(input.checkoutPath, '')) {
      return {
        status: 'denied_root' as const,
        operationId,
        error: `Checkout path is not authorized: ${input.checkoutPath}`,
      };
    }

    let canonicalCheckout: string;
    try {
      canonicalCheckout = canonicalizePath(input.checkoutPath);
    } catch {
      return {
        status: 'denied_root' as const,
        operationId,
        error: `Checkout path does not exist: ${input.checkoutPath}`,
      };
    }

    try {
      const expectedCheckout = canonicalizePath(authProposal.checkoutPath);
      if (canonicalCheckout !== expectedCheckout) {
        return {
          status: 'denied_root' as const,
          operationId,
          error: 'Checkout path does not match authoritative proposal checkout',
        };
      }
    } catch {
      return {
        status: 'denied_root' as const,
        operationId,
        error: 'Authoritative proposal checkout path is no longer accessible',
      };
    }

    // Single-execution fence: prevent duplicate execution of the same approved operationId
    if (executedOperationIds.has(authProposal.operationId)) {
      return {
        status: 'failed' as const,
        operationId: authProposal.operationId,
        error: `Operation ${authProposal.operationId} has already been executed`,
      };
    }
    executedOperationIds.add(authProposal.operationId);

    // Never trust renderer-supplied proposal payload or generation; execute authoritative record
    const verifiedInput: ProposalApplyInput = {
      projectRoot: input.projectRoot,
      checkoutPath: canonicalCheckout,
      proposal: authProposal,
      currentHostGeneration: authProposal.hostGeneration,
      operationId: authProposal.operationId,
    };

    const verifyLeaseGeneration = (): number => {
      const authoritativeLease = serviceHandle
        ? serviceHandle.store.getHostLease(authProposal.roomId)
        : remoteLease;
      if (authoritativeLease !== null) {
        if (
          authoritativeLease.status !== 'active' ||
          authoritativeLease.expiresAt <= Date.now()
        ) {
          return -1;
        }
        return authoritativeLease.generation;
      }
      const status = hostRuntime.getStatus(authProposal.roomId);
      if (status.running && typeof status.generation === 'number') {
        return status.generation;
      }
      return -1;
    };
    return writeExecutor.applyProposal(verifiedInput, verifyLeaseGeneration);
  });

  // ---- Interactive PTY Terminal ----
  registerGuardedHandler(
    'crew:terminalCreate',
    (cwd: string, options?: { title?: string; cols?: number; rows?: number }) => {
      assertCheckoutAllowed(cwd);
      return terminalService.create(cwd, options);
    },
  );
  registerGuardedHandler('crew:terminalWrite', (terminalId: ID, data: string) =>
    terminalService.write(terminalId, data),
  );
  registerGuardedHandler('crew:terminalResize', (terminalId: ID, cols: number, rows: number) =>
    terminalService.resize(terminalId, cols, rows),
  );
  registerGuardedHandler('crew:terminalKill', (terminalId: ID) => terminalService.kill(terminalId));
  registerGuardedHandler('crew:terminalList', () => terminalService.list());

  // ---- Real GitHub CLI Integration ----
  registerGuardedHandler('crew:githubStatus', async (checkoutPath: string) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubStatus(checkoutPath);
  });
  registerGuardedHandler('crew:githubPrList', async (checkoutPath: string, state?: 'open' | 'closed' | 'all') => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubPrList(checkoutPath, state);
  });
  registerGuardedHandler('crew:githubPrView', async (checkoutPath: string, number: number) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubPrView(checkoutPath, number);
  });
  registerGuardedHandler('crew:githubPrDiff', async (checkoutPath: string, number: number) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubPrDiff(checkoutPath, number);
  });
  registerGuardedHandler('crew:githubPrComment', async (checkoutPath: string, number: number, body: string) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubPrComment(checkoutPath, number, body);
  });
  registerGuardedHandler(
    'crew:githubPrCreate',
    async (checkoutPath: string, input: { title: string; body: string; base?: string; draft?: boolean }) => {
      await assertRepoRootAllowed(checkoutPath);
      return githubService.githubPrCreate(checkoutPath, input);
    },
  );
  registerGuardedHandler('crew:githubIssueList', async (checkoutPath: string, state?: 'open' | 'closed' | 'all') => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubIssueList(checkoutPath, state);
  });
  registerGuardedHandler('crew:githubIssueView', async (checkoutPath: string, number: number) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubIssueView(checkoutPath, number);
  });
  registerGuardedHandler('crew:githubIssueComment', async (checkoutPath: string, number: number, body: string) => {
    await assertRepoRootAllowed(checkoutPath);
    return githubService.githubIssueComment(checkoutPath, number, body);
  });

  // ---- Real Agent Host & Encrypted BYOK Provider Keys ----
  registerGuardedHandler(
    'crew:hostStartForRoom',
    async (input: { roomId: ID; projectId: ID; checkoutPath: string; authToken: string }) => {
      assertCheckoutAllowed(input.checkoutPath);
      const canonicalCheckoutPath = canonicalizePath(input.checkoutPath);
      assertCheckoutAllowed(canonicalCheckoutPath);
      return hostRuntime.startForRoom({
        ...input,
        checkoutPath: canonicalCheckoutPath,
      });
    },
  );
  registerGuardedHandler('crew:hostStopForRoom', (roomId: ID) => hostRuntime.stopForRoom(roomId));
  registerGuardedHandler('crew:hostStatus', (roomId: ID) => hostRuntime.getStatus(roomId));
  registerGuardedHandler(
    'crew:hostStopAssignment',
    (roomId: ID, assignmentId: ID, attemptId: ID) =>
      hostRuntime.stopAssignment(roomId, assignmentId, attemptId),
  );
  registerGuardedHandler('crew:hostSteerAssignment', (roomId: ID, assignmentId: ID, text: string) =>
    hostRuntime.steerAssignment(roomId, assignmentId, text),
  );
  registerGuardedHandler('crew:providerList', () => secretStore.listMeta());
  registerGuardedHandler(
    'crew:providerSaveKey',
    (input: { provider: ProviderKind; apiKey?: string; baseUrl?: string; defaultModel?: string }) => {
      const saved = secretStore.saveKey(input);
      clearModelCatalogCache();
      return saved;
    },
  );
  registerGuardedHandler('crew:providerDeleteKey', (provider: ProviderKind) => {
    const res = secretStore.deleteKey(provider);
    clearModelCatalogCache();
    return res;
  });
  registerGuardedHandler(
    'crew:providerTest',
    (input: { provider: ProviderKind; apiKey?: string; baseUrl?: string; model?: string }) => {
      const saved = secretStore.getProviderConfig(input.provider);
      const checked = resolveProviderTestInput(saved, input);
      if (!checked.ok) {
        return {
          ok: false,
          latencyMs: 0,
          message: checked.error,
        };
      }
      return testProviderConnection(checked.resolved);
    },
  );
  registerGuardedHandler('crew:cliProbe', () => probeInstalledClis());
  registerGuardedHandler(
    'crew:listModels',
    async (provider: ProviderKind, options?: { refresh?: boolean }) => {
      if (!isValidProviderKind(provider)) {
        return {
          provider: (typeof provider === 'string' ? provider : 'unknown') as ProviderKind,
          models: [],
          source: 'api-catalog' as const,
          fetchedAt: Date.now(),
          error: 'Unsupported provider',
        };
      }
      const secretConfig = secretStore.getProviderConfig(provider);
      return listProviderModels(provider, {
        refresh: Boolean(options?.refresh),
        secretConfig,
      });
    },
  );
}

function createMainWindow(): BrowserWindow {
  const prefs = secretStore.loadPrefs();
  const isScreenshotMode = Boolean(cli.screenshotPath);

  const win = new BrowserWindow({
    width: cli.width,
    height: cli.height,
    minWidth: 940,
    minHeight: 560,
    show: false,
    title: 'Crew',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 14 } : undefined,
    backgroundColor: prefs.theme === 'light' ? '#F6F4EF' : '#111318',
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      webSecurity: true,
    },
  });

  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);

  let devOrigin: string | null = null;
  if (devUrl) {
    try {
      devOrigin = new URL(devUrl).origin;
    } catch {
      devOrigin = null;
    }
  }
  ses.webRequest.onHeadersReceived((details, callback) => {
    const url = details.url ?? '';
    if (devOrigin) {
      try {
        if (new URL(url).origin === devOrigin) {
          callback({ responseHeaders: details.responseHeaders });
          return;
        }
      } catch {
        // fall through
      }
    }
    const isLocalOrFile =
      url.startsWith('file://') ||
      url.startsWith('http://127.0.0.1:') ||
      url.startsWith('http://localhost:');
    if (!isLocalOrFile) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers: Record<string, string[]> = { ...(details.responseHeaders ?? {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') {
        delete headers[key];
      }
    }
    headers['Content-Security-Policy'] = [buildRendererCsp()];
    callback({ responseHeaders: headers });
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedRendererUrl(targetUrl, devUrl, rendererHtmlPath)) {
      event.preventDefault();
      if (isSafeExternalUrl(targetUrl)) {
        void shell.openExternal(targetUrl);
      }
    }
  });

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    try {
      win.webContents.setZoomFactor(prefs.zoom);
    } catch {
      // ignore
    }
    if (isScreenshotMode) {
      win.showInactive();
    } else {
      win.show();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (isScreenshotMode && cli.screenshotPath) {
    const outputPngPath = cli.screenshotPath;
    let screenshotFailed = false;
    let screenshotDone = false;

    const failScreenshot = async (reason: string) => {
      if (screenshotDone) return;
      screenshotDone = true;
      screenshotFailed = true;
      console.error(`[crew screenshot] failed: ${reason}`);
      await shutdownAll();
      app.exit(1);
    };

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      void failScreenshot(`did-fail-load (${errorCode}): ${errorDescription} [${validatedURL}]`);
    });

    win.webContents.on('render-process-gone', (_event, details) => {
      void failScreenshot(`render-process-gone (${details.reason})`);
    });

    win.webContents.on('console-message', (details) => {
      if (
        details.level === 'error' &&
        /Uncaught|TypeError|ReferenceError|SyntaxError/i.test(details.message)
      ) {
        void failScreenshot(`renderer console error: ${details.message} (${details.sourceId}:${details.lineNumber})`);
      }
    });

    win.webContents.once('did-finish-load', () => {
      if (screenshotFailed || screenshotDone) return;
      if (!win.isVisible()) {
        win.showInactive();
      }
      setTimeout(() => {
        if (screenshotFailed || screenshotDone || win.isDestroyed()) return;
        void (async () => {
          try {
            const img = await win.webContents.capturePage();
            const png = img.toPNG();
            if (!png || png.length === 0) {
              await failScreenshot('captured PNG buffer is empty');
              return;
            }
            await fsp.mkdir(path.dirname(outputPngPath), { recursive: true });
            await fsp.writeFile(outputPngPath, png);
            screenshotDone = true;
            await shutdownAll();
            app.exit(0);
          } catch (err) {
            await failScreenshot(err instanceof Error ? err.message : String(err));
          }
        })();
      }, 1800);
    });
  }

  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(rendererHtmlPath);
  }

  mainWindow = win;
  return win;
}

async function bootstrap(): Promise<void> {
  dataDir = cli.dataDir || path.join(app.getPath('userData'), 'crew-data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  secretStore = new SecretStore(dataDir, safeStorage);
  serverConfigStore = new ServerConfigStore(dataDir);
  authorizedRoots = new AuthorizedRootsStore(dataDir);
  fsService = new FsService();
  gitService = new GitService();
  writeExecutor = new WriteExecutor(fsService);
  githubService = new GitHubService();
  terminalService = new TerminalService({
    ptyBridgePath: path.resolve(__dirname, 'pty-bridge.py'),
    validateCwd: (cwd) => assertCheckoutAllowed(cwd),
  });

  terminalService.onData((evt) => sendToRenderer('crew:event:terminal-data', evt));
  terminalService.onExit((evt) => sendToRenderer('crew:event:terminal-exit', evt));

  const savedServerConfig = serverConfigStore.load();
  const explicitRemoteUrl =
    cli.serviceUrl?.trim() || process.env.CREW_SERVICE_URL?.trim() || undefined;
  const candidateRemoteUrl =
    explicitRemoteUrl ||
    (savedServerConfig.mode === 'remote' ? savedServerConfig.remoteUrl : undefined);

  serverMode = 'embedded';
  remoteAllowedOrigins = null;

  if (candidateRemoteUrl) {
    const normalized = normalizeRemoteServerUrl(candidateRemoteUrl);
    if (!normalized.ok) {
      if (explicitRemoteUrl) {
        throw new Error(`Invalid --service-url / CREW_SERVICE_URL: ${normalized.error}`);
      }
    } else {
      serverMode = 'remote';
      serviceHandle = null;
      serviceUrl = normalized.serviceUrl;
      wsUrl = normalized.wsUrl;
      remoteAllowedOrigins = {
        origin: normalized.origin,
        wsOrigin: normalized.wsOrigin,
      };
    }
  }

  if (serverMode === 'embedded') {
    serviceHandle = await startCrewServer({
      dbPath: path.join(dataDir, 'crew.sqlite'),
      port: 0,
    });
    serviceUrl = serviceHandle.url;
    wsUrl = serviceHandle.wsUrl;
  }

  hostRuntime = new HostRuntime({
    serviceUrl,
    wsUrl,
    getProviderSecret: (provider) => secretStore.getProviderConfig(provider),
  });

  registerIpcHandlers();
  createMainWindow();
}

app.on('before-quit', (event) => {
  if (!cleanupCompleted) {
    event.preventDefault();
    void shutdownAll().finally(() => {
      app.quit();
    });
  }
});

app.on('window-all-closed', () => {
  if (cli.screenshotPath) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (cli.screenshotPath) return;
  if (BrowserWindow.getAllWindows().length === 0 && serviceUrl) {
    createMainWindow();
  }
});

process.on('SIGINT', () => {
  app.quit();
});
process.on('SIGTERM', () => {
  app.quit();
});

void app
  .whenReady()
  .then(() => bootstrap())
  .catch(async (err) => {
    console.error('[crew main] fatal startup error:', err);
    await shutdownAll();
    app.exit(1);
  });
