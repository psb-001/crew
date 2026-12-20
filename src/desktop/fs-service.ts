import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DirectoryInspection,
  FileReadResult,
  FileTreeNode,
  FileWriteResult,
  ReplaceResult,
  SearchMatch,
  SearchResult,
} from '../shared/ipc';

const execFileAsync = promisify(execFile);

const IGNORED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'dist']);
const MAX_FILES = 5000;
const MAX_DEPTH = 12;
const MAX_TEXT_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
const MAX_SEARCH_MATCHES = 2000;
const MAX_SEARCH_LINE_CHARS = 400;
const MAX_SEARCH_WALK_CHARS = 64 * 1024 * 1024; // 64 Mi-chars
const MAX_REGEX_TIME_MS = 10_000;
const MAX_REPLACEMENT_CHARS = 10_000;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.css': 'text/css',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.sh': 'text/x-shellscript',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.toml': 'text/plain',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
};

export function parseGithubRepoFromRemote(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return undefined;

  // HTTPS: https://github.com/owner/repo(.git)? or https://user@github.com/owner/repo
  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@/\s]+@)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`;
  }

  // SSH scp-like: git@github.com:owner/repo(.git)?
  const scpMatch = trimmed.match(/^[^@\s]+@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i);
  if (scpMatch) {
    return `${scpMatch[1]}/${scpMatch[2]}`;
  }

  // SSH URL: ssh://git@github.com/owner/repo(.git)?
  const sshUrlMatch = trimmed.match(/^ssh:\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i);
  if (sshUrlMatch) {
    return `${sshUrlMatch[1]}/${sshUrlMatch[2]}`;
  }

  return undefined;
}

function toPosixRelative(rel: string): string {
  return rel.split(path.sep).join('/');
}

function isWithinDirectory(baseReal: string, candidateReal: string): boolean {
  if (candidateReal === baseReal) return true;
  const prefix = baseReal.endsWith(path.sep) ? baseReal : `${baseReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function computeSha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function computeFileSha256Stream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function detectBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i];
    if (byte === 0) return true;
    if (byte < 7 || (byte > 14 && byte < 32 && byte !== 27)) {
      suspicious++;
    }
  }
  return sampleLen > 0 && suspicious / sampleLen > 0.3;
}

function detectLineEnding(text: string): 'lf' | 'crlf' | 'mixed' | 'none' {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) {
        crlf++;
      } else {
        lf++;
      }
    }
  }
  if (crlf > 0 && lf > 0) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (lf > 0) return 'lf';
  return 'none';
}

function clipLine(line: string, matchStart: number, maxChars = MAX_SEARCH_LINE_CHARS): string {
  if (line.length <= maxChars) return line;
  if (matchStart < maxChars - 60) {
    return `${line.slice(0, maxChars - 1)}…`;
  }
  const start = Math.max(0, matchStart - Math.floor(maxChars / 2));
  const end = Math.min(line.length, start + maxChars - 2);
  return `…${line.slice(start, end)}…`;
}

async function atomicWriteUtf8(targetPath: string, content: string, preserveMode?: number): Promise<{ sha256: string; size: number }> {
  const dir = path.dirname(targetPath);
  const tmpName = `.crew-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const buf = Buffer.from(content, 'utf8');

  let fd: fsp.FileHandle | null = null;
  try {
    fd = await fsp.open(tmpPath, 'wx', preserveMode ?? 0o644);
    await fd.writeFile(buf);
    await fd.sync();
    await fd.close();
    fd = null;
    if (preserveMode !== undefined) {
      await fsp.chmod(tmpPath, preserveMode);
    }
    await fsp.rename(tmpPath, targetPath);
    return { sha256: computeSha256(buf), size: buf.length };
  } catch (err) {
    if (fd) {
      try {
        await fd.close();
      } catch {
        // ignore close error
      }
    }
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export class FsService {
  private readonly grantedRoots = new Set<string>();
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly searchGenerations = new Map<string, number>();

  grantRoot(dirPath: string): string {
    const resolved = path.resolve(dirPath);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Cannot grant non-directory path: ${resolved}`);
    }
    const real = fs.realpathSync(resolved);
    this.grantedRoots.add(real);
    return real;
  }

  revokeRoot(dirPath: string): void {
    const resolved = path.resolve(dirPath);
    this.grantedRoots.delete(resolved);
    try {
      const real = fs.realpathSync(resolved);
      this.grantedRoots.delete(real);
    } catch {
      // Directory may already be removed
    }
  }

  getGrantedRoots(): string[] {
    return Array.from(this.grantedRoots);
  }

  private resolveGrantedRoot(rootPath: string): string {
    if (!rootPath || rootPath.includes('\0')) {
      throw new Error('Access denied: invalid root path');
    }
    const resolved = path.resolve(rootPath);
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(resolved);
    } catch {
      throw new Error(`Access denied: root does not exist (${resolved})`);
    }
    for (const granted of this.grantedRoots) {
      if (isWithinDirectory(granted, realRoot)) {
        return realRoot;
      }
    }
    throw new Error(`Access denied: root is not granted (${realRoot})`);
  }

  resolveContainedPath(
    rootPath: string,
    relativePath: string,
    options?: { allowRoot?: boolean; followFinalSymlink?: boolean },
  ): { realRoot: string; targetPath: string; normalizedRelative: string } {
    const realRoot = this.resolveGrantedRoot(rootPath);
    const allowRoot = options?.allowRoot ?? false;
    const followFinalSymlink = options?.followFinalSymlink ?? true;

    if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
      throw new Error('Access denied: invalid relative path');
    }

    const trimmed = relativePath.trim();
    if (trimmed === '' || trimmed === '.') {
      if (!allowRoot) {
        throw new Error('Access denied: target path cannot be the root directory itself');
      }
      return { realRoot, targetPath: realRoot, normalizedRelative: '' };
    }

    if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
      throw new Error(`Access denied: absolute paths are not permitted (${trimmed})`);
    }

    const candidate = path.resolve(realRoot, trimmed);
    if (!isWithinDirectory(realRoot, candidate)) {
      throw new Error(`Access denied: path escapes root (${trimmed})`);
    }
    if (!allowRoot && candidate === realRoot) {
      throw new Error('Access denied: target path resolves to root directory');
    }

    // Verify existing symlink targets or nearest existing ancestor stay inside realRoot
    let existsAsEntry = false;
    try {
      fs.lstatSync(candidate);
      existsAsEntry = true;
    } catch {
      existsAsEntry = false;
    }

    if (existsAsEntry && followFinalSymlink) {
      let realCandidate: string;
      try {
        realCandidate = fs.realpathSync(candidate);
      } catch {
        throw new Error(`Access denied: broken symlink or inaccessible target (${trimmed})`);
      }
      if (!isWithinDirectory(realRoot, realCandidate)) {
        throw new Error(`Access denied: symlink escapes granted root (${trimmed})`);
      }
      const rel = toPosixRelative(path.relative(realRoot, candidate));
      return { realRoot, targetPath: realCandidate, normalizedRelative: rel };
    }

    // Walk upward to verify nearest existing ancestor's realpath is contained in realRoot
    let probe = existsAsEntry ? path.dirname(candidate) : candidate;
    while (true) {
      try {
        const realProbe = fs.realpathSync(probe);
        if (!isWithinDirectory(realRoot, realProbe)) {
          throw new Error(`Access denied: ancestor symlink escapes granted root (${trimmed})`);
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          const parent = path.dirname(probe);
          if (parent === probe) {
            throw new Error(`Access denied: path escapes root (${trimmed})`);
          }
          probe = parent;
        } else {
          throw err;
        }
      }
    }

    const rel = toPosixRelative(path.relative(realRoot, candidate));
    return { realRoot, targetPath: candidate, normalizedRelative: rel };
  }

  isPathAllowed(rootPath: string, relativePath = ''): boolean {
    try {
      this.resolveContainedPath(rootPath, relativePath, {
        allowRoot: relativePath === '' || relativePath === '.',
        followFinalSymlink: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async inspectDirectory(dirPath: string): Promise<DirectoryInspection> {
    const resolved = path.resolve(dirPath);
    let gitAvailable = false;
    try {
      await execFileAsync('git', ['--version'], { timeout: 5000 });
      gitAvailable = true;
    } catch {
      gitAvailable = false;
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      return {
        path: resolved,
        exists: false,
        isDirectory: false,
        isGitRepo: false,
        isNestedInsideRepo: false,
        gitAvailable,
        error: 'Directory does not exist',
      };
    }

    if (!stat.isDirectory()) {
      return {
        path: resolved,
        exists: true,
        isDirectory: false,
        isGitRepo: false,
        isNestedInsideRepo: false,
        gitAvailable,
        error: 'Path is not a directory',
      };
    }

    const realDir = await fsp.realpath(resolved).catch(() => resolved);

    if (!gitAvailable) {
      return {
        path: realDir,
        exists: true,
        isDirectory: true,
        isGitRepo: false,
        isNestedInsideRepo: false,
        gitAvailable: false,
      };
    }

    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    let isGitRepo = false;
    let gitRoot: string | undefined;
    let isNestedInsideRepo = false;
    let currentBranch: string | undefined;
    let remoteOrigin: string | undefined;
    let githubRepo: string | undefined;

    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: realDir,
        timeout: 5000,
        env: gitEnv,
      });
      const rawTop = stdout.trim();
      if (rawTop) {
        isGitRepo = true;
        gitRoot = await fsp.realpath(rawTop).catch(() => path.resolve(rawTop));
        isNestedInsideRepo = gitRoot !== realDir;
      }
    } catch {
      isGitRepo = false;
    }

    if (isGitRepo) {
      try {
        const { stdout } = await execFileAsync('git', ['symbolic-ref', '--short', 'HEAD'], {
          cwd: realDir,
          timeout: 5000,
          env: gitEnv,
        });
        currentBranch = stdout.trim() || undefined;
      } catch {
        try {
          const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: realDir,
            timeout: 5000,
            env: gitEnv,
          });
          const br = stdout.trim();
          if (br && br !== 'HEAD') {
            currentBranch = br;
          } else {
            const sha = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
              cwd: realDir,
              timeout: 5000,
              env: gitEnv,
            });
            currentBranch = sha.stdout.trim() || 'HEAD';
          }
        } catch {
          currentBranch = undefined;
        }
      }

      try {
        const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
          cwd: realDir,
          timeout: 5000,
          env: gitEnv,
        });
        const url = stdout.trim();
        if (url) {
          remoteOrigin = url;
          githubRepo = parseGithubRepoFromRemote(url);
        }
      } catch {
        // No origin remote configured
      }
    }

    return {
      path: realDir,
      exists: true,
      isDirectory: true,
      isGitRepo,
      gitRoot,
      isNestedInsideRepo,
      currentBranch,
      remoteOrigin,
      githubRepo,
      gitAvailable,
    };
  }

  async readTree(rootPath: string, maxDepth = 4): Promise<FileTreeNode[]> {
    const realRoot = this.resolveGrantedRoot(rootPath);
    const depthCap = Math.min(Math.max(1, Math.floor(maxDepth)), MAX_DEPTH);
    const state = { count: 0 };
    const visitedDirs = new Set<string>([realRoot]);

    const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<FileTreeNode[]> => {
      if (depth > depthCap || state.count >= MAX_FILES) return [];
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return [];
      }

      const nodes: FileTreeNode[] = [];
      for (const entry of entries) {
        if (state.count >= MAX_FILES) break;
        if (IGNORED_NAMES.has(entry.name) || entry.name.startsWith('.crew-tmp-')) continue;

        const childAbs = path.join(dirAbs, entry.name);
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

        let kind: 'file' | 'directory';
        let size: number | undefined;
        let resolvedAbs = childAbs;

        if (entry.isSymbolicLink()) {
          try {
            resolvedAbs = await fsp.realpath(childAbs);
            if (!isWithinDirectory(realRoot, resolvedAbs)) continue;
            const st = await fsp.stat(resolvedAbs);
            if (st.isDirectory()) {
              if (visitedDirs.has(resolvedAbs)) continue;
              kind = 'directory';
            } else if (st.isFile()) {
              kind = 'file';
              size = st.size;
            } else {
              continue;
            }
          } catch {
            continue;
          }
        } else if (entry.isDirectory()) {
          kind = 'directory';
        } else if (entry.isFile()) {
          kind = 'file';
          try {
            const st = await fsp.stat(childAbs);
            size = st.size;
          } catch {
            size = 0;
          }
        } else {
          continue;
        }

        state.count++;

        if (kind === 'directory') {
          visitedDirs.add(resolvedAbs);
          const children = depth < depthCap ? await walk(resolvedAbs, childRel, depth + 1) : undefined;
          nodes.push({
            name: entry.name,
            relativePath: childRel,
            absolutePath: childAbs,
            kind: 'directory',
            children,
          });
        } else {
          nodes.push({
            name: entry.name,
            relativePath: childRel,
            absolutePath: childAbs,
            kind: 'file',
            size,
          });
        }
      }

      nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
        const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
      });

      return nodes;
    };

    return walk(realRoot, '', 1);
  }

  async readChildren(rootPath: string, relativePath: string): Promise<FileTreeNode[]> {
    const { realRoot, targetPath, normalizedRelative } = this.resolveContainedPath(rootPath, relativePath, {
      allowRoot: true,
      followFinalSymlink: true,
    });
    const stat = await fsp.stat(targetPath);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${relativePath || '.'}`);
    }

    const entries = await fsp.readdir(targetPath, { withFileTypes: true });
    const nodes: FileTreeNode[] = [];

    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.startsWith('.crew-tmp-')) continue;
      const childAbs = path.join(targetPath, entry.name);
      const childRel = normalizedRelative ? `${normalizedRelative}/${entry.name}` : entry.name;

      let kind: 'file' | 'directory';
      let size: number | undefined;

      if (entry.isSymbolicLink()) {
        try {
          const resolved = await fsp.realpath(childAbs);
          if (!isWithinDirectory(realRoot, resolved)) continue;
          const st = await fsp.stat(resolved);
          if (st.isDirectory()) kind = 'directory';
          else if (st.isFile()) {
            kind = 'file';
            size = st.size;
          } else continue;
        } catch {
          continue;
        }
      } else if (entry.isDirectory()) {
        kind = 'directory';
      } else if (entry.isFile()) {
        kind = 'file';
        try {
          size = (await fsp.stat(childAbs)).size;
        } catch {
          size = 0;
        }
      } else {
        continue;
      }

      nodes.push({
        name: entry.name,
        relativePath: childRel,
        absolutePath: childAbs,
        kind,
        size,
      });
    }

    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
    });

    return nodes;
  }

  async listFiles(rootPath: string): Promise<string[]> {
    const realRoot = this.resolveGrantedRoot(rootPath);
    const files: string[] = [];
    const visitedDirs = new Set<string>([realRoot]);

    const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || files.length >= MAX_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

      for (const entry of entries) {
        if (files.length >= MAX_FILES) break;
        if (IGNORED_NAMES.has(entry.name) || entry.name.startsWith('.crew-tmp-')) continue;

        const childAbs = path.join(dirAbs, entry.name);
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

        if (entry.isSymbolicLink()) {
          try {
            const resolved = await fsp.realpath(childAbs);
            if (!isWithinDirectory(realRoot, resolved)) continue;
            const st = await fsp.stat(resolved);
            if (st.isDirectory()) {
              if (!visitedDirs.has(resolved)) {
                visitedDirs.add(resolved);
                await walk(resolved, childRel, depth + 1);
              }
            } else if (st.isFile()) {
              files.push(childRel);
            }
          } catch {
            continue;
          }
        } else if (entry.isDirectory()) {
          visitedDirs.add(childAbs);
          await walk(childAbs, childRel, depth + 1);
        } else if (entry.isFile()) {
          files.push(childRel);
        }
      }
    };

    await walk(realRoot, '', 1);
    return files;
  }

  async readFile(rootPath: string, relativePath: string): Promise<FileReadResult> {
    const { targetPath, normalizedRelative } = this.resolveContainedPath(rootPath, relativePath, {
      allowRoot: false,
      followFinalSymlink: true,
    });

    const stat = await fsp.stat(targetPath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${normalizedRelative}`);
    }

    const ext = path.extname(targetPath).toLowerCase();
    const imageMime = IMAGE_MIME_BY_EXT[ext];

    if (imageMime) {
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new Error(`Image file exceeds 20 MiB read limit (${stat.size} bytes)`);
      }
      const buf = await fsp.readFile(targetPath);
      const digest = computeSha256(buf);
      const isSvg = ext === '.svg';
      const svgText = isSvg && stat.size <= MAX_TEXT_BYTES ? buf.toString('utf8') : undefined;
      return {
        relativePath: normalizedRelative,
        absolutePath: targetPath,
        content: svgText,
        base64DataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
        sha256: digest,
        size: stat.size,
        isBinary: !isSvg,
        isImage: true,
        mimeType: imageMime,
        lineEnding: svgText !== undefined ? detectLineEnding(svgText) : 'none',
      };
    }

    // Probe head chunk to detect binary before loading large files into RAM
    const sampleSize = Math.min(stat.size, 8192);
    const probeBuf = Buffer.alloc(sampleSize);
    if (sampleSize > 0) {
      const fh = await fsp.open(targetPath, 'r');
      try {
        await fh.read(probeBuf, 0, sampleSize, 0);
      } finally {
        await fh.close();
      }
    }

    if (detectBinaryBuffer(probeBuf)) {
      const digest = await computeFileSha256Stream(targetPath);
      return {
        relativePath: normalizedRelative,
        absolutePath: targetPath,
        sha256: digest,
        size: stat.size,
        isBinary: true,
        isImage: false,
        mimeType: 'application/octet-stream',
        lineEnding: 'none',
      };
    }

    if (stat.size > MAX_TEXT_BYTES) {
      throw new Error(`File exceeds 5 MiB text read limit (${stat.size} bytes)`);
    }

    const buf = await fsp.readFile(targetPath);
    const content = buf.toString('utf8');
    return {
      relativePath: normalizedRelative,
      absolutePath: targetPath,
      content,
      sha256: computeSha256(buf),
      size: buf.length,
      isBinary: false,
      isImage: false,
      mimeType: TEXT_MIME_BY_EXT[ext] ?? 'text/plain',
      lineEnding: detectLineEnding(content),
    };
  }

  async writeFile(
    rootPath: string,
    relativePath: string,
    content: string,
    expectedSha256?: string,
  ): Promise<FileWriteResult> {
    const { realRoot, targetPath, normalizedRelative } = this.resolveContainedPath(rootPath, relativePath, {
      allowRoot: false,
      followFinalSymlink: true,
    });

    let existingMode: number | undefined;
    let exists = false;
    let currentDiskSha256: string | undefined;
    let currentDiskContent: string | undefined;

    try {
      const st = await fsp.stat(targetPath);
      if (st.isDirectory()) {
        throw new Error(`Cannot write to directory: ${normalizedRelative}`);
      }
      exists = true;
      existingMode = st.mode & 0o777;
      if (expectedSha256 !== undefined) {
        const currentBuf = await fsp.readFile(targetPath);
        currentDiskSha256 = computeSha256(currentBuf);
        currentDiskContent = currentBuf.toString('utf8');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (expectedSha256 !== undefined) {
      const emptyHash = computeSha256('');
      if (exists && currentDiskSha256 !== expectedSha256) {
        return {
          relativePath: normalizedRelative,
          sha256: currentDiskSha256!,
          size: Buffer.byteLength(currentDiskContent ?? '', 'utf8'),
          conflict: true,
          currentDiskSha256,
          currentDiskContent,
        };
      }
      if (!exists && expectedSha256 !== '' && expectedSha256 !== emptyHash) {
        return {
          relativePath: normalizedRelative,
          sha256: '',
          size: 0,
          conflict: true,
          currentDiskSha256: '',
          currentDiskContent: '',
        };
      }
    }

    const parentDir = path.dirname(targetPath);
    if (!isWithinDirectory(realRoot, parentDir)) {
      throw new Error(`Access denied: parent directory escapes root (${normalizedRelative})`);
    }
    await fsp.mkdir(parentDir, { recursive: true });
    // Re-verify realpath of parent after mkdir
    const realParent = await fsp.realpath(parentDir);
    if (!isWithinDirectory(realRoot, realParent)) {
      throw new Error(`Access denied: parent symlink escapes root (${normalizedRelative})`);
    }

    const { sha256, size } = await atomicWriteUtf8(targetPath, content, existingMode);
    return {
      relativePath: normalizedRelative,
      sha256,
      size,
    };
  }

  async createEntry(
    rootPath: string,
    relativePath: string,
    kind: 'file' | 'directory',
    content = '',
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const { realRoot, targetPath, normalizedRelative } = this.resolveContainedPath(rootPath, relativePath, {
        allowRoot: false,
        followFinalSymlink: false,
      });

      try {
        await fsp.lstat(targetPath);
        return { ok: false, error: `Entry already exists: ${normalizedRelative}` };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      if (kind === 'directory') {
        await fsp.mkdir(targetPath, { recursive: true });
        const realCreated = await fsp.realpath(targetPath);
        if (!isWithinDirectory(realRoot, realCreated)) {
          return { ok: false, error: 'Created directory escapes granted root' };
        }
        return { ok: true };
      }

      const parentDir = path.dirname(targetPath);
      await fsp.mkdir(parentDir, { recursive: true });
      const realParent = await fsp.realpath(parentDir);
      if (!isWithinDirectory(realRoot, realParent)) {
        return { ok: false, error: 'Parent directory escapes granted root' };
      }

      await atomicWriteUtf8(targetPath, content ?? '');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async renameEntry(
    rootPath: string,
    oldRelativePath: string,
    newRelativePath: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const oldResolved = this.resolveContainedPath(rootPath, oldRelativePath, {
        allowRoot: false,
        followFinalSymlink: false,
      });
      const newResolved = this.resolveContainedPath(rootPath, newRelativePath, {
        allowRoot: false,
        followFinalSymlink: false,
      });

      const oldStat = await fsp.lstat(oldResolved.targetPath);

      const isCaseOnlySamePath =
        oldResolved.targetPath.toLowerCase() === newResolved.targetPath.toLowerCase() &&
        oldResolved.targetPath !== newResolved.targetPath;

      if (!isCaseOnlySamePath) {
        try {
          const destStat = await fsp.lstat(newResolved.targetPath);
          if (destStat.ino !== oldStat.ino || destStat.dev !== oldStat.dev) {
            return { ok: false, error: `Destination already exists: ${newResolved.normalizedRelative}` };
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }

      const destParent = path.dirname(newResolved.targetPath);
      await fsp.mkdir(destParent, { recursive: true });
      const realDestParent = await fsp.realpath(destParent);
      if (!isWithinDirectory(newResolved.realRoot, realDestParent)) {
        return { ok: false, error: 'Destination escapes granted root' };
      }

      await fsp.rename(oldResolved.targetPath, newResolved.targetPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async deleteEntry(rootPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const { targetPath, normalizedRelative } = this.resolveContainedPath(rootPath, relativePath, {
        allowRoot: false,
        followFinalSymlink: false,
      });

      if (normalizedRelative === '.git' || normalizedRelative.startsWith('.git/')) {
        return { ok: false, error: 'Refusing to delete .git metadata directly' };
      }

      await fsp.lstat(targetPath); // verify exists
      await fsp.rm(targetPath, { recursive: true, force: false });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async searchInFiles(
    rootPath: string,
    query: string,
    options?: { regex?: boolean; caseSensitive?: boolean; generation?: number },
  ): Promise<SearchResult> {
    const realRoot = this.resolveGrantedRoot(rootPath);
    const prevGen = this.searchGenerations.get(realRoot) ?? 0;
    let myGen: number;
    if (options?.generation !== undefined) {
      myGen = options.generation;
      if (myGen < prevGen) {
        return { query, matches: [], filesScanned: 0, truncated: false, canceled: true };
      }
      if (myGen > prevGen) {
        this.searchGenerations.set(realRoot, myGen);
      }
    } else {
      myGen = prevGen + 1;
      this.searchGenerations.set(realRoot, myGen);
    }

    if (!query) {
      return { query, matches: [], filesScanned: 0, truncated: false, canceled: false };
    }

    const useRegex = Boolean(options?.regex);
    const caseSensitive = Boolean(options?.caseSensitive);

    let regex: RegExp | null = null;
    if (useRegex) {
      try {
        regex = new RegExp(query, caseSensitive ? 'g' : 'gi');
      } catch (err) {
        throw new Error(`Invalid search regex: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const needle = caseSensitive ? query : query.toLowerCase();

    const files = await this.listFiles(realRoot);
    const matches: SearchMatch[] = [];
    let filesScanned = 0;
    let truncated = false;
    let canceled = false;
    let walkedChars = 0;
    const startedAt = Date.now();

    for (let idx = 0; idx < files.length; idx++) {
      if ((this.searchGenerations.get(realRoot) ?? 0) > myGen) {
        canceled = true;
        break;
      }
      if (idx > 0 && idx % 25 === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if ((this.searchGenerations.get(realRoot) ?? 0) > myGen) {
          canceled = true;
          break;
        }
      }
      if (useRegex && Date.now() - startedAt > MAX_REGEX_TIME_MS) {
        truncated = true;
        break;
      }
      if (matches.length >= MAX_SEARCH_MATCHES || walkedChars >= MAX_SEARCH_WALK_CHARS) {
        truncated = true;
        break;
      }

      const rel = files[idx];
      const abs = path.join(realRoot, rel);
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(abs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TEXT_BYTES) continue;

      let buf: Buffer;
      try {
        buf = await fsp.readFile(abs);
      } catch {
        continue;
      }
      if (detectBinaryBuffer(buf)) continue;

      const text = buf.toString('utf8');
      filesScanned++;
      walkedChars += text.length;

      const lines = text.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          break;
        }
        if (useRegex && Date.now() - startedAt > MAX_REGEX_TIME_MS) {
          truncated = true;
          break;
        }

        const lineText = lines[lineIdx];
        if (regex) {
          regex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = regex.exec(lineText)) !== null) {
            matches.push({
              relativePath: rel,
              line: lineIdx + 1,
              column: m.index + 1,
              lineText: clipLine(lineText, m.index),
              matchText: m[0],
            });
            if (matches.length >= MAX_SEARCH_MATCHES) {
              truncated = true;
              break;
            }
            if (m[0].length === 0) {
              regex.lastIndex++;
            }
          }
        } else {
          const hay = caseSensitive ? lineText : lineText.toLowerCase();
          let pos = 0;
          while (pos <= hay.length) {
            const found = hay.indexOf(needle, pos);
            if (found === -1) break;
            matches.push({
              relativePath: rel,
              line: lineIdx + 1,
              column: found + 1,
              lineText: clipLine(lineText, found),
              matchText: lineText.slice(found, found + query.length),
            });
            if (matches.length >= MAX_SEARCH_MATCHES) {
              truncated = true;
              break;
            }
            pos = found + Math.max(1, needle.length);
          }
        }
      }
    }

    return {
      query,
      matches,
      filesScanned,
      truncated,
      canceled,
    };
  }

  async replaceInFiles(
    rootPath: string,
    query: string,
    replacement: string,
    options?: { dryRun?: boolean; regex?: boolean; caseSensitive?: boolean; includePaths?: string[] },
  ): Promise<ReplaceResult> {
    const realRoot = this.resolveGrantedRoot(rootPath);
    const dryRun = Boolean(options?.dryRun);

    if (replacement.length > MAX_REPLACEMENT_CHARS) {
      throw new Error(`Replacement text exceeds ${MAX_REPLACEMENT_CHARS} character limit`);
    }
    if (!query) {
      return { filesAffected: 0, replacementsCount: 0, dryRun, changedFiles: [] };
    }

    const useRegex = Boolean(options?.regex);
    const caseSensitive = Boolean(options?.caseSensitive);

    let regex: RegExp | null = null;
    if (useRegex) {
      try {
        regex = new RegExp(query, caseSensitive ? 'g' : 'gi');
      } catch (err) {
        throw new Error(`Invalid replace regex: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!caseSensitive) {
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      regex = new RegExp(escaped, 'gi');
    }

    let candidateFiles: string[];
    if (options?.includePaths && options.includePaths.length > 0) {
      candidateFiles = [];
      for (const p of options.includePaths) {
        const { normalizedRelative } = this.resolveContainedPath(realRoot, p, {
          allowRoot: false,
          followFinalSymlink: true,
        });
        candidateFiles.push(normalizedRelative);
      }
    } else {
      candidateFiles = await this.listFiles(realRoot);
    }

    const changedFiles: string[] = [];
    let replacementsCount = 0;

    for (const rel of candidateFiles) {
      const { targetPath } = this.resolveContainedPath(realRoot, rel, {
        allowRoot: false,
        followFinalSymlink: true,
      });

      let stat: fs.Stats;
      try {
        stat = await fsp.stat(targetPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) continue;

      const buf = await fsp.readFile(targetPath);
      if (detectBinaryBuffer(buf)) continue;

      const original = buf.toString('utf8');
      let fileMatches = 0;
      let updated: string;

      if (regex) {
        regex.lastIndex = 0;
        if (useRegex) {
          let m: RegExpExecArray | null;
          while ((m = regex.exec(original)) !== null) {
            fileMatches++;
            if (m[0].length === 0) regex.lastIndex++;
          }
          regex.lastIndex = 0;
          updated = fileMatches > 0 ? original.replace(regex, replacement) : original;
        } else {
          // Literal case-insensitive replacement (treat replacement literally without $& expansion)
          updated = original.replace(regex, () => {
            fileMatches++;
            return replacement;
          });
        }
      } else {
        // Literal case-sensitive replacement
        const parts = original.split(query);
        fileMatches = parts.length - 1;
        updated = fileMatches > 0 ? parts.join(replacement) : original;
      }

      if (fileMatches > 0) {
        changedFiles.push(rel);
        replacementsCount += fileMatches;
        if (!dryRun) {
          await atomicWriteUtf8(targetPath, updated, stat.mode & 0o777);
        }
      }
    }

    return {
      filesAffected: changedFiles.length,
      replacementsCount,
      dryRun,
      changedFiles,
    };
  }

  watchProject(
    rootPath: string,
    onChange: (evt: { rootPath: string; relativePath: string; eventType: string }) => void,
  ): { ok: boolean } {
    const realRoot = this.resolveGrantedRoot(rootPath);
    this.unwatchProject(realRoot);

    const recursive = process.platform === 'darwin' || process.platform === 'win32';
    const watcher = fs.watch(realRoot, { recursive }, (eventType, filename) => {
      if (!filename) return;
      const rel = toPosixRelative(String(filename));
      const segments = rel.split('/');
      if (segments.some((seg) => IGNORED_NAMES.has(seg) || seg.startsWith('.crew-tmp-') || seg.startsWith('.crew-apply-'))) {
        return;
      }
      onChange({
        rootPath: realRoot,
        relativePath: rel,
        eventType: String(eventType),
      });
    });

    watcher.on('error', () => {
      this.unwatchProject(realRoot);
    });

    this.watchers.set(realRoot, watcher);
    return { ok: true };
  }

  unwatchProject(rootPath: string): { ok: boolean } {
    let key = path.resolve(rootPath);
    try {
      key = fs.realpathSync(key);
    } catch {
      // use resolved key
    }
    const existing = this.watchers.get(key);
    if (existing) {
      try {
        existing.close();
      } catch {
        // ignore
      }
      this.watchers.delete(key);
    }
    return { ok: true };
  }

  closeAllWatchers(): void {
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
  }
}
