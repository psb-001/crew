import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { CrewBridge, Unsubscribe } from '../shared/ipc';

type Listener<T> = (payload: T) => void;

function createChannelHub<T>(channel: string): (cb: Listener<T>) => Unsubscribe {
  const listeners = new Set<Listener<T>>();
  let attached = false;

  const handler = (_event: IpcRendererEvent, payload: T) => {
    const snapshot = Array.from(listeners);
    for (const cb of snapshot) {
      try {
        cb(payload);
      } catch {
        // Isolate subscriber callback errors so one listener cannot break others
      }
    }
  };

  return (cb: Listener<T>): Unsubscribe => {
    listeners.add(cb);
    if (!attached) {
      ipcRenderer.on(channel, handler);
      attached = true;
    }
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0 && attached) {
        ipcRenderer.removeListener(channel, handler);
        attached = false;
      }
    };
  };
}

const subscribeFsChanged = createChannelHub<{ rootPath: string; relativePath: string; eventType: string }>(
  'crew:event:fs-changed',
);
const subscribeTerminalData = createChannelHub<{ terminalId: string; data: string }>(
  'crew:event:terminal-data',
);
const subscribeTerminalExit = createChannelHub<{ terminalId: string; exitCode: number | null }>(
  'crew:event:terminal-exit',
);

const bridge: CrewBridge = {
  // Bootstrap & Window
  getBootstrap: () => ipcRenderer.invoke('crew:getBootstrap'),
  getPrefs: () => ipcRenderer.invoke('crew:getPrefs'),
  setPrefs: (patch) => ipcRenderer.invoke('crew:setPrefs', patch),
  openExternal: (url) => ipcRenderer.invoke('crew:openExternal', url),
  revealInFinder: (targetPath) => ipcRenderer.invoke('crew:revealInFinder', targetPath),
  setBusyState: (busy) => ipcRenderer.invoke('crew:setBusyState', busy),
  requestRestart: () => ipcRenderer.invoke('crew:requestRestart'),

  // Remote Team Server Connectivity
  serverGetConfig: () => ipcRenderer.invoke('crew:serverGetConfig'),
  serverSaveConfig: (input) => ipcRenderer.invoke('crew:serverSaveConfig', input),
  serverTestConnection: (url) => ipcRenderer.invoke('crew:serverTestConnection', url),

  // Directory & Filesystem (strictly root-contained)
  pickDirectory: () => ipcRenderer.invoke('crew:pickDirectory'),
  inspectDirectory: (dirPath) => ipcRenderer.invoke('crew:inspectDirectory', dirPath),
  grantProjectRoot: (projectId, rootPath) => ipcRenderer.invoke('crew:grantProjectRoot', projectId, rootPath),
  readTree: (rootPath, maxDepth) => ipcRenderer.invoke('crew:readTree', rootPath, maxDepth),
  readChildren: (rootPath, relativePath) => ipcRenderer.invoke('crew:readChildren', rootPath, relativePath),
  listFiles: (rootPath) => ipcRenderer.invoke('crew:listFiles', rootPath),
  readFile: (rootPath, relativePath) => ipcRenderer.invoke('crew:readFile', rootPath, relativePath),
  writeFile: (rootPath, relativePath, content, expectedSha256) =>
    ipcRenderer.invoke('crew:writeFile', rootPath, relativePath, content, expectedSha256),
  createEntry: (rootPath, relativePath, kind, content) =>
    ipcRenderer.invoke('crew:createEntry', rootPath, relativePath, kind, content),
  renameEntry: (rootPath, oldRelativePath, newRelativePath) =>
    ipcRenderer.invoke('crew:renameEntry', rootPath, oldRelativePath, newRelativePath),
  deleteEntry: (rootPath, relativePath) => ipcRenderer.invoke('crew:deleteEntry', rootPath, relativePath),
  searchInFiles: (rootPath, query, options) => ipcRenderer.invoke('crew:searchInFiles', rootPath, query, options),
  replaceInFiles: (rootPath, query, replacement, options) =>
    ipcRenderer.invoke('crew:replaceInFiles', rootPath, query, replacement, options),
  watchProject: (rootPath) => ipcRenderer.invoke('crew:watchProject', rootPath),
  unwatchProject: (rootPath) => ipcRenderer.invoke('crew:unwatchProject', rootPath),
  onFsChanged: (cb) => subscribeFsChanged(cb),

  // Git & Worktrees
  gitStatus: (checkoutPath) => ipcRenderer.invoke('crew:gitStatus', checkoutPath),
  gitDiff: (checkoutPath, options) => ipcRenderer.invoke('crew:gitDiff', checkoutPath, options),
  gitLog: (checkoutPath, limit) => ipcRenderer.invoke('crew:gitLog', checkoutPath, limit),
  gitStage: (checkoutPath, paths) => ipcRenderer.invoke('crew:gitStage', checkoutPath, paths),
  gitUnstage: (checkoutPath, paths) => ipcRenderer.invoke('crew:gitUnstage', checkoutPath, paths),
  gitDiscard: (checkoutPath, relativePath) => ipcRenderer.invoke('crew:gitDiscard', checkoutPath, relativePath),
  gitCommit: (checkoutPath, message) => ipcRenderer.invoke('crew:gitCommit', checkoutPath, message),
  gitPush: (checkoutPath) => ipcRenderer.invoke('crew:gitPush', checkoutPath),
  gitBranches: (checkoutPath) => ipcRenderer.invoke('crew:gitBranches', checkoutPath),
  worktreeList: (repoRoot) => ipcRenderer.invoke('crew:worktreeList', repoRoot),
  worktreeCreate: (repoRoot, branchName, baseBranch) =>
    ipcRenderer.invoke('crew:worktreeCreate', repoRoot, branchName, baseBranch),
  worktreeDelete: (repoRoot, worktreePath, force) =>
    ipcRenderer.invoke('crew:worktreeDelete', repoRoot, worktreePath, force),

  // Fenced Atomic Proposal Execution
  applyProposal: (input) => ipcRenderer.invoke('crew:applyProposal', input),

  // Interactive PTY Terminal
  terminalCreate: (cwd, options) => ipcRenderer.invoke('crew:terminalCreate', cwd, options),
  terminalWrite: (terminalId, data) => ipcRenderer.invoke('crew:terminalWrite', terminalId, data),
  terminalResize: (terminalId, cols, rows) => ipcRenderer.invoke('crew:terminalResize', terminalId, cols, rows),
  terminalKill: (terminalId) => ipcRenderer.invoke('crew:terminalKill', terminalId),
  terminalList: () => ipcRenderer.invoke('crew:terminalList'),
  onTerminalData: (cb) => subscribeTerminalData(cb),
  onTerminalExit: (cb) => subscribeTerminalExit(cb),

  // Real GitHub CLI Integration
  githubStatus: (checkoutPath) => ipcRenderer.invoke('crew:githubStatus', checkoutPath),
  githubPrList: (checkoutPath, state) => ipcRenderer.invoke('crew:githubPrList', checkoutPath, state),
  githubPrView: (checkoutPath, number) => ipcRenderer.invoke('crew:githubPrView', checkoutPath, number),
  githubPrDiff: (checkoutPath, number) => ipcRenderer.invoke('crew:githubPrDiff', checkoutPath, number),
  githubPrComment: (checkoutPath, number, body) =>
    ipcRenderer.invoke('crew:githubPrComment', checkoutPath, number, body),
  githubPrCreate: (checkoutPath, input) => ipcRenderer.invoke('crew:githubPrCreate', checkoutPath, input),
  githubIssueList: (checkoutPath, state) => ipcRenderer.invoke('crew:githubIssueList', checkoutPath, state),
  githubIssueView: (checkoutPath, number) => ipcRenderer.invoke('crew:githubIssueView', checkoutPath, number),
  githubIssueComment: (checkoutPath, number, body) =>
    ipcRenderer.invoke('crew:githubIssueComment', checkoutPath, number, body),

  // Real Agent Host & Encrypted BYOK Provider Keys
  hostStartForRoom: (input) => ipcRenderer.invoke('crew:hostStartForRoom', input),
  hostStopForRoom: (roomId) => ipcRenderer.invoke('crew:hostStopForRoom', roomId),
  hostStatus: (roomId) => ipcRenderer.invoke('crew:hostStatus', roomId),
  hostStopAssignment: (roomId, assignmentId, attemptId) =>
    ipcRenderer.invoke('crew:hostStopAssignment', roomId, assignmentId, attemptId),
  hostSteerAssignment: (roomId, assignmentId, text) =>
    ipcRenderer.invoke('crew:hostSteerAssignment', roomId, assignmentId, text),
  providerList: () => ipcRenderer.invoke('crew:providerList'),
  providerSaveKey: (input) => ipcRenderer.invoke('crew:providerSaveKey', input),
  providerDeleteKey: (provider) => ipcRenderer.invoke('crew:providerDeleteKey', provider),
  providerTest: (input) => ipcRenderer.invoke('crew:providerTest', input),
  cliProbe: () => ipcRenderer.invoke('crew:cliProbe'),
  listModels: (provider, options) => ipcRenderer.invoke('crew:listModels', provider, options),
};

contextBridge.exposeInMainWorld('crew', bridge);
