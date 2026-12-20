import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  GitCommitEntry,
  GitDiffResult,
  GitFileStatus,
  GitStatusResult,
  GitWorktreeInfo,
} from '../shared/ipc';

interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function execGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 25 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_LITERAL_PATHSPECS: '1',
          LC_ALL: 'C',
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        if (execErr.code === 'ENOENT') {
          reject(new Error('Git is not installed or not found on PATH'));
          return;
        }
        const numericCode = typeof execErr.code === 'number' ? execErr.code : 1;
        resolve({ stdout: stdout ?? '', stderr: stderr ?? err.message, exitCode: numericCode });
      },
    );
  });
}

async function execGitOrThrow(cwd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  const res = await execGit(cwd, args, timeoutMs);
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `git ${args[0]} failed with code ${res.exitCode}`).trim());
  }
  return res.stdout;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return trimmed;
}

function assertSafeRelativePath(checkoutPath: string, relativePath: string): string {
  if (
    !relativePath ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath) ||
    relativePath.trim().startsWith(':')
  ) {
    throw new Error(`Invalid relative path: ${relativePath}`);
  }
  const realRoot = fs.realpathSync(path.resolve(checkoutPath));
  const candidate = path.resolve(realRoot, relativePath);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!candidate.startsWith(prefix)) {
    throw new Error(`Path escapes checkout root: ${relativePath}`);
  }

  // Symlink containment check: inspect lstat on target (or nearest existing ancestor)
  // and verify realpath strictly stays inside realRoot.
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  if (lstat) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw new Error(`Symlink target cannot be resolved safely inside checkout root: ${relativePath}`);
    }
    if (!realTarget.startsWith(prefix)) {
      throw new Error(`Symlink escapes checkout root: ${relativePath}`);
    }
    return candidate;
  }

  // Target does not exist on disk (e.g., deleted tracked file): verify nearest existing ancestor
  let probe = path.dirname(candidate);
  while (probe.startsWith(prefix) || probe === realRoot) {
    try {
      const realAncestor = fs.realpathSync(probe);
      if (realAncestor !== realRoot && !realAncestor.startsWith(prefix)) {
        throw new Error(`Path ancestor escapes checkout root: ${relativePath}`);
      }
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (probe === realRoot) break;
        probe = path.dirname(probe);
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Path escapes checkout root: ${relativePath}`);
}

function sanitizeBranchForDir(branchName: string): string {
  const cleaned = branchName
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || 'worktree';
}

function assertSafeRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('\0') || /\s/.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${ref}`);
  }
  return trimmed;
}

export class GitService {
  async gitStatus(checkoutPath: string): Promise<GitStatusResult> {
    const stdout = await execGitOrThrow(checkoutPath, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '-b',
      '-uall',
      '--',
      '.',
    ]);
    const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);

    let branch = 'HEAD';
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3).trim();
        const unbornMatch = header.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/);
        if (unbornMatch) {
          branch = unbornMatch[1].trim();
        } else if (header.startsWith('HEAD (no branch)')) {
          branch = 'HEAD';
        } else {
          const bracketMatch = header.match(/\[([^\]]+)\]\s*$/);
          if (bracketMatch) {
            const bracketText = bracketMatch[1];
            const aheadMatch = bracketText.match(/ahead\s+(\d+)/);
            const behindMatch = bracketText.match(/behind\s+(\d+)/);
            if (aheadMatch) ahead = Number(aheadMatch[1]);
            if (behindMatch) behind = Number(behindMatch[1]);
          }
          const branchPart = header.replace(/\s*\[[^\]]+\]\s*$/, '');
          const dotIdx = branchPart.indexOf('...');
          branch = (dotIdx >= 0 ? branchPart.slice(0, dotIdx) : branchPart).trim() || 'HEAD';
        }
        continue;
      }

      if (line.length < 4) continue;
      const indexStatus = line[0];
      const worktreeStatus = line[1];
      let filePath = line.slice(3);

      // Rename/copy format: "old -> new"
      if ((indexStatus === 'R' || indexStatus === 'C') && filePath.includes(' -> ')) {
        const arrowIdx = filePath.lastIndexOf(' -> ');
        filePath = filePath.slice(arrowIdx + 4);
      }
      filePath = unquoteGitPath(filePath);

      const untracked = indexStatus === '?' && worktreeStatus === '?';
      const staged = !untracked && indexStatus !== ' ' && indexStatus !== '!';
      const unstaged = !untracked && worktreeStatus !== ' ' && worktreeStatus !== '!';

      files.push({
        path: filePath,
        indexStatus,
        worktreeStatus,
        staged,
        unstaged,
        untracked,
      });
    }

    return {
      branch,
      ahead,
      behind,
      files,
      clean: files.length === 0,
    };
  }

  async gitDiff(
    checkoutPath: string,
    options?: { relativePath?: string; staged?: boolean; commit?: string },
  ): Promise<GitDiffResult> {
    const rel = options?.relativePath?.trim();
    const staged = Boolean(options?.staged);
    const commit = options?.commit?.trim();

    let absTarget: string | undefined;
    let relPosix: string | undefined;
    if (rel) {
      absTarget = assertSafeRelativePath(checkoutPath, rel);
      const realRoot = fs.realpathSync(path.resolve(checkoutPath));
      relPosix = path.relative(realRoot, absTarget).split(path.sep).join('/');
    }

    // Commit diff
    if (commit) {
      const safeCommit = assertSafeRef(commit, 'commit');
      const args = ['show', '--format=', '--patch', safeCommit, '--', relPosix ?? '.'];
      const unified = await execGitOrThrow(checkoutPath, args);

      let oldContent = '';
      let newContent = '';
      if (relPosix) {
        const prevRes = await execGit(checkoutPath, ['show', `${safeCommit}~1:./${relPosix}`]);
        if (prevRes.exitCode === 0) oldContent = prevRes.stdout;
        const currRes = await execGit(checkoutPath, ['show', `${safeCommit}:./${relPosix}`]);
        if (currRes.exitCode === 0) newContent = currRes.stdout;
      }

      return { path: rel, unified, oldContent, newContent };
    }

    // Staged diff
    if (staged) {
      const args = ['diff', '--cached', '--', relPosix ?? '.'];
      const unified = await execGitOrThrow(checkoutPath, args);

      let oldContent = '';
      let newContent = '';
      if (relPosix) {
        const headRes = await execGit(checkoutPath, ['show', `HEAD:./${relPosix}`]);
        if (headRes.exitCode === 0) oldContent = headRes.stdout;
        const idxRes = await execGit(checkoutPath, ['show', `:0:./${relPosix}`]);
        if (idxRes.exitCode === 0) newContent = idxRes.stdout;
      }

      return { path: rel, unified, oldContent, newContent };
    }

    // Unstaged / working tree diff
    if (rel && absTarget && relPosix) {
      const trackedCheck = await execGit(checkoutPath, ['ls-files', '--error-unmatch', '--', relPosix]);
      const isTracked = trackedCheck.exitCode === 0;

      if (!isTracked) {
        // Re-verify symlink containment on realpath before reading or passing to git --no-index
        const realRoot = fs.realpathSync(path.resolve(checkoutPath));
        const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
        const realFile = fs.realpathSync(absTarget);
        if (!realFile.startsWith(realPrefix)) {
          throw new Error(`Symlink escapes checkout root: ${rel}`);
        }
        let newContent = '';
        try {
          newContent = await fsp.readFile(realFile, 'utf8');
        } catch {
          newContent = '';
        }
        const noIndexRes = await execGit(checkoutPath, ['diff', '--no-index', '--', '/dev/null', realFile]);
        return {
          path: rel,
          unified: noIndexRes.stdout,
          oldContent: '',
          newContent,
          isUntracked: true,
        };
      }

      const unified = await execGitOrThrow(checkoutPath, ['diff', '--', relPosix]);

      let oldContent = '';
      const idxRes = await execGit(checkoutPath, ['show', `:0:./${relPosix}`]);
      if (idxRes.exitCode === 0) {
        oldContent = idxRes.stdout;
      } else {
        const headRes = await execGit(checkoutPath, ['show', `HEAD:./${relPosix}`]);
        if (headRes.exitCode === 0) oldContent = headRes.stdout;
      }

      let newContent = '';
      try {
        newContent = await fsp.readFile(absTarget, 'utf8');
      } catch {
        // File deleted in worktree
        newContent = '';
      }

      return { path: rel, unified, oldContent, newContent };
    }

    const unified = await execGitOrThrow(checkoutPath, ['diff', '--', '.']);
    return { unified, oldContent: '', newContent: '' };
  }

  async gitLog(checkoutPath: string, limit = 50): Promise<GitCommitEntry[]> {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 500);
    const res = await execGit(checkoutPath, [
      'log',
      '-n',
      String(safeLimit),
      '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e',
      '--',
      '.',
    ]);
    if (res.exitCode !== 0) {
      if (/does not have any commits yet|unknown revision|bad default revision/i.test(res.stderr)) {
        return [];
      }
      throw new Error((res.stderr || 'git log failed').trim());
    }

    const entries: GitCommitEntry[] = [];
    const records = res.stdout.split('\x1e');
    for (const raw of records) {
      const rec = raw.trim();
      if (!rec) continue;
      const parts = rec.split('\x1f');
      if (parts.length < 6) continue;
      entries.push({
        hash: parts[0],
        shortHash: parts[1],
        author: parts[2],
        email: parts[3],
        date: parts[4],
        subject: parts[5],
        refs: parts[6] ?? '',
      });
    }
    return entries;
  }

  async gitStage(checkoutPath: string, paths: string[]): Promise<{ ok: boolean; error?: string }> {
    try {
      const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
      if (cleanPaths.length === 0) return { ok: true };
      for (const p of cleanPaths) {
        if (p !== '.') {
          assertSafeRelativePath(checkoutPath, p);
        }
      }
      await execGitOrThrow(checkoutPath, ['add', '--', ...cleanPaths]);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitUnstage(checkoutPath: string, paths: string[]): Promise<{ ok: boolean; error?: string }> {
    try {
      const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
      if (cleanPaths.length === 0) return { ok: true };
      for (const p of cleanPaths) {
        if (p !== '.') {
          assertSafeRelativePath(checkoutPath, p);
        }
      }
      const headExists = (await execGit(checkoutPath, ['rev-parse', '--verify', 'HEAD'])).exitCode === 0;
      if (headExists) {
        await execGitOrThrow(checkoutPath, ['reset', 'HEAD', '--', ...cleanPaths]);
      } else {
        await execGitOrThrow(checkoutPath, ['rm', '--cached', '-r', '--', ...cleanPaths]);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitDiscard(checkoutPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const absTarget = assertSafeRelativePath(checkoutPath, relativePath);
      const tracked = (await execGit(checkoutPath, ['ls-files', '--error-unmatch', '--', relativePath])).exitCode === 0;
      if (tracked) {
        await execGitOrThrow(checkoutPath, ['checkout', '--', relativePath]);
      } else {
        await fsp.rm(absTarget, { recursive: true, force: true });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitCommit(checkoutPath: string, message: string): Promise<{ ok: boolean; hash?: string; error?: string }> {
    try {
      const trimmed = message.trim();
      if (!trimmed) {
        return { ok: false, error: 'Commit message cannot be empty' };
      }
      await execGitOrThrow(checkoutPath, ['commit', '-m', trimmed]);
      const hash = (await execGitOrThrow(checkoutPath, ['rev-parse', 'HEAD'])).trim();
      return { ok: true, hash };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitPush(checkoutPath: string): Promise<{ ok: boolean; output?: string; error?: string }> {
    try {
      const upstreamCheck = await execGit(checkoutPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      let res: GitExecResult;
      if (upstreamCheck.exitCode === 0) {
        res = await execGit(checkoutPath, ['push'], 60_000);
      } else {
        const branchRes = await execGit(checkoutPath, ['symbolic-ref', '--short', 'HEAD']);
        const branch = branchRes.stdout.trim();
        const originCheck = await execGit(checkoutPath, ['remote', 'get-url', 'origin']);
        if (branch && originCheck.exitCode === 0) {
          res = await execGit(checkoutPath, ['push', '-u', 'origin', branch], 60_000);
        } else {
          res = await execGit(checkoutPath, ['push'], 60_000);
        }
      }

      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode !== 0) {
        return { ok: false, error: combined || `git push failed with code ${res.exitCode}` };
      }
      return { ok: true, output: combined || 'Pushed cleanly.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitBranches(checkoutPath: string): Promise<{ current: string; local: string[]; remote: string[] }> {
    let current = '';
    const symRes = await execGit(checkoutPath, ['symbolic-ref', '--short', 'HEAD']);
    if (symRes.exitCode === 0) {
      current = symRes.stdout.trim();
    } else {
      const revRes = await execGit(checkoutPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (revRes.exitCode === 0) current = revRes.stdout.trim();
    }

    const localRes = await execGit(checkoutPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    const local =
      localRes.exitCode === 0
        ? localRes.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    const remoteRes = await execGit(checkoutPath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']);
    const remote =
      remoteRes.exitCode === 0
        ? remoteRes.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => Boolean(s) && !s.endsWith('/HEAD'))
        : [];

    return { current, local, remote };
  }

  async worktreeList(repoRoot: string): Promise<GitWorktreeInfo[]> {
    const stdout = await execGitOrThrow(repoRoot, ['worktree', 'list', '--porcelain']);
    const stanzas = stdout.split(/\r?\n\r?\n/);
    const result: GitWorktreeInfo[] = [];

    for (const stanza of stanzas) {
      const lines = stanza
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;

      let wtPath = '';
      let head = '';
      let branch: string | undefined;
      let bare = false;
      let detached = false;

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          wtPath = line.slice('worktree '.length).trim();
        } else if (line.startsWith('HEAD ')) {
          head = line.slice('HEAD '.length).trim();
        } else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length).trim();
          branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (line === 'bare') {
          bare = true;
        } else if (line === 'detached') {
          detached = true;
        }
      }

      if (wtPath) {
        const canonicalPath = await fsp.realpath(wtPath).catch(() => path.resolve(wtPath));
        result.push({
          path: canonicalPath,
          head,
          branch,
          bare,
          detached,
          isMain: result.length === 0,
        });
      }
    }

    return result;
  }

  async resolveRepoTopLevel(repoRoot: string): Promise<string> {
    const topLevelRaw = (await execGitOrThrow(repoRoot, ['rev-parse', '--show-toplevel'])).trim();
    return fsp.realpath(topLevelRaw);
  }

  async worktreeCreate(
    repoRoot: string,
    branchName: string,
    baseBranch?: string,
    options?: { assertRootAllowed?: (canonicalRepoRoot: string) => void },
  ): Promise<{ ok: boolean; worktreePath?: string; branch?: string; error?: string }> {
    try {
      const trimmedBranch = branchName.trim();
      if (
        !trimmedBranch ||
        trimmedBranch.startsWith('-') ||
        trimmedBranch.includes('\0') ||
        trimmedBranch.includes('..') ||
        trimmedBranch.includes('@{') ||
        /[\s~^:?*[\]\\]/.test(trimmedBranch) ||
        trimmedBranch.endsWith('.') ||
        trimmedBranch.endsWith('/') ||
        trimmedBranch.endsWith('.lock')
      ) {
        return { ok: false, error: `Invalid branch name: "${branchName}"` };
      }

      // Resolve canonical git top-level root BEFORE touching the filesystem or creating worktrees
      const realRepoRoot = await this.resolveRepoTopLevel(repoRoot);
      if (options?.assertRootAllowed) {
        options.assertRootAllowed(realRepoRoot);
      }

      // Verify git itself accepts the branch name
      const checkRef = await execGit(realRepoRoot, ['check-ref-format', '--branch', trimmedBranch]);
      if (checkRef.exitCode !== 0) {
        return { ok: false, error: `Invalid Git branch name: "${trimmedBranch}"` };
      }

      // Verify repository has at least one commit
      const headVerify = await execGit(realRepoRoot, ['rev-parse', '--verify', 'HEAD']);
      if (headVerify.exitCode !== 0) {
        return { ok: false, error: 'Repository has no commits yet. Create an initial commit before branching.' };
      }

      // Check local branches for exact match and case-insensitive collisions
      const branches = await this.gitBranches(realRepoRoot);
      const lowerTarget = trimmedBranch.toLowerCase();
      let exactBranchExists = false;

      for (const existing of branches.local) {
        if (existing === trimmedBranch) {
          exactBranchExists = true;
        } else if (existing.toLowerCase() === lowerTarget) {
          return {
            ok: false,
            error: `Branch "${trimmedBranch}" collides case-insensitively with existing branch "${existing}"`,
          };
        }
      }

      // Reject if branch is already checked out in another worktree
      const existingWorktrees = await this.worktreeList(realRepoRoot);
      const checkedOutWt = existingWorktrees.find(
        (wt) => wt.branch && wt.branch.toLowerCase() === lowerTarget,
      );
      if (checkedOutWt) {
        return {
          ok: false,
          error: `Branch "${checkedOutWt.branch}" is already checked out at ${checkedOutWt.path}`,
        };
      }

      // Isolated sibling directory: <parent>/.crew-worktrees/<repoName>/<sanitized-branch>
      const parentDir = path.dirname(realRepoRoot);
      const repoName = path.basename(realRepoRoot);
      const worktreesBase = path.join(parentDir, '.crew-worktrees', repoName);
      await fsp.mkdir(worktreesBase, { recursive: true });

      const sanitized = sanitizeBranchForDir(trimmedBranch);
      let worktreePath = path.join(worktreesBase, sanitized);
      if (fs.existsSync(worktreePath)) {
        worktreePath = path.join(worktreesBase, `${sanitized}-${Date.now().toString(36)}`);
      }

      if (exactBranchExists) {
        await execGitOrThrow(realRepoRoot, ['worktree', 'add', worktreePath, trimmedBranch], 60_000);
      } else {
        const baseRef = baseBranch && baseBranch.trim() ? assertSafeRef(baseBranch, 'base branch') : 'HEAD';
        await execGitOrThrow(
          realRepoRoot,
          ['worktree', 'add', '-b', trimmedBranch, worktreePath, baseRef],
          60_000,
        );
      }

      const canonicalWt = await fsp.realpath(worktreePath);
      return {
        ok: true,
        worktreePath: canonicalWt,
        branch: trimmedBranch,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async worktreeDelete(
    repoRoot: string,
    worktreePath: string,
    force = false,
    options?: { assertRootAllowed?: (canonicalPath: string) => void },
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const realRepoRoot = await this.resolveRepoTopLevel(repoRoot);
      if (options?.assertRootAllowed) {
        options.assertRootAllowed(realRepoRoot);
      }

      const canonicalTarget = await fsp.realpath(worktreePath).catch(() => path.resolve(worktreePath));
      if (options?.assertRootAllowed) {
        options.assertRootAllowed(canonicalTarget);
      }

      const worktrees = await this.worktreeList(realRepoRoot);
      const found = worktrees.find((wt) => wt.path === canonicalTarget);

      if (!found) {
        return { ok: false, error: `Worktree not registered for this repository: ${canonicalTarget}` };
      }
      if (found.isMain) {
        return { ok: false, error: 'Cannot remove the main repository checkout' };
      }

      const args = ['worktree', 'remove'];
      if (force) args.push('--force');
      args.push(canonicalTarget);

      await execGitOrThrow(realRepoRoot, args, 30_000);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
