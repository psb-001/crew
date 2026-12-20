import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FsService } from './fs-service';

interface PersistedAuthorizedRoots {
  version: 1;
  roots: string[];
}

export interface GrantRootWithGuardInput {
  rootPath: string;
  fsService: FsService;
  confirmAccess?: (canonicalPath: string) => Promise<boolean> | boolean;
  expandWorktrees?: (canonicalPath: string) => Promise<string[]>;
}

/**
 * Main-process-only persistent allowlist of user-authorized project roots.
 *
 * Stored in `path.join(dataDir, 'authorized-roots.json')` with `0o600` permissions.
 * Never writable via HTTP or unguarded IPC, and never trusts SQLite project rows
 * created by the renderer.
 */
export class AuthorizedRootsStore {
  private readonly filePath: string;
  private readonly roots = new Set<string>();

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(dataDir, 'authorized-roots.json');
    this.load();
  }

  private canonicalizeDirectory(rawPath: string): string {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new Error('Root path is required');
    }
    const canonical = fs.realpathSync(path.resolve(rawPath));
    const stat = fs.statSync(canonical);
    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${rawPath}`);
    }
    return canonical;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedAuthorizedRoots>;
      if (!Array.isArray(parsed?.roots)) return;
      for (const entry of parsed.roots) {
        if (typeof entry !== 'string' || !entry.trim()) continue;
        try {
          const canonical = this.canonicalizeDirectory(entry);
          this.roots.add(canonical);
        } catch {
          // Skip stale/removed directories cleanly
        }
      }
    } catch {
      // Corrupt allowlist fails closed (empty set)
      this.roots.clear();
    }
  }

  private save(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const payload: PersistedAuthorizedRoots = {
      version: 1,
      roots: [...this.roots].sort(),
    };
    const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  has(candidatePath: string): boolean {
    try {
      const canonical = this.canonicalizeDirectory(candidatePath);
      return this.roots.has(canonical);
    } catch {
      return false;
    }
  }

  list(): string[] {
    return [...this.roots].sort();
  }

  authorize(dirPath: string): string {
    const canonical = this.canonicalizeDirectory(dirPath);
    if (!this.roots.has(canonical)) {
      this.roots.add(canonical);
      this.save();
    }
    return canonical;
  }

  revoke(dirPath: string): void {
    const resolved = path.resolve(dirPath);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // Directory may already be removed (e.g., deleted Git worktree)
    }
    let changed = false;
    if (this.roots.delete(canonical)) changed = true;
    if (canonical !== resolved && this.roots.delete(resolved)) changed = true;
    if (changed) {
      this.save();
    }
  }

  async grantRootWithGuard(
    input: GrantRootWithGuardInput,
  ): Promise<{ ok: boolean; canonicalPath?: string; error?: string }> {
    let canonicalCandidate: string;
    try {
      canonicalCandidate = this.canonicalizeDirectory(input.rootPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (!this.roots.has(canonicalCandidate)) {
      let confirmed = false;
      if (input.confirmAccess) {
        try {
          confirmed = Boolean(await input.confirmAccess(canonicalCandidate));
        } catch {
          confirmed = false;
        }
      }
      if (!confirmed) {
        return {
          ok: false,
          error:
            'Access denied: directory has not been authorized via the native folder picker or confirmation dialog',
        };
      }
      this.authorize(canonicalCandidate);
    }

    const canonicalPath = input.fsService.grantRoot(canonicalCandidate);

    if (input.expandWorktrees) {
      try {
        const worktrees = await input.expandWorktrees(canonicalPath);
        for (const wtPath of worktrees) {
          if (!wtPath) continue;
          try {
            const wtCanonical = this.authorize(wtPath);
            input.fsService.grantRoot(wtCanonical);
          } catch {
            // Ignore stale or missing worktree entries
          }
        }
      } catch {
        // Non-git folder — fine
      }
    }

    return { ok: true, canonicalPath };
  }
}
