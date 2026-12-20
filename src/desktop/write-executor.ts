import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ProposalApplyInput, ProposalApplyResult } from '../shared/ipc';
import type { FsService } from './fs-service';

const COMMAND_TIMEOUT_MS = 60_000;
const MAX_COMMAND_OUTPUT_BYTES = 256 * 1024; // 256 KiB

export function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export async function reconcileUncertainWrite(
  filePath: string,
  baseHash: string,
  expectedResultHash: string,
): Promise<'not_applied' | 'matches_expected' | 'unknown_third_state'> {
  const emptyHash = sha256('');
  try {
    const buf = await fsp.readFile(filePath);
    const actualHash = sha256(buf);
    if (actualHash === expectedResultHash) {
      return 'matches_expected';
    }
    if (actualHash === baseHash) {
      return 'not_applied';
    }
    return 'unknown_third_state';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (baseHash === '' || baseHash === emptyHash) {
        return 'not_applied';
      }
      if (expectedResultHash === '' || expectedResultHash === emptyHash) {
        return 'matches_expected';
      }
      return 'unknown_third_state';
    }
    throw err;
  }
}

function isWithinDir(baseReal: string, candidateReal: string): boolean {
  if (candidateReal === baseReal) return true;
  const prefix = baseReal.endsWith(path.sep) ? baseReal : `${baseReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

export class WriteExecutor {
  private readonly checkoutLocks = new Map<string, Promise<void>>();

  constructor(private readonly fsService: FsService) {}

  private async withCheckoutLock<T>(checkoutPath: string, fn: () => Promise<T>): Promise<T> {
    let lockKey = path.resolve(checkoutPath);
    try {
      lockKey = fs.realpathSync(lockKey);
    } catch {
      // fall back to resolved path if checkout doesn't exist
    }

    const previous = this.checkoutLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.checkoutLocks.set(lockKey, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.checkoutLocks.get(lockKey) === chained) {
        this.checkoutLocks.delete(lockKey);
      }
    }
  }

  async applyProposal(
    input: ProposalApplyInput,
    verifyLeaseGeneration: () => number,
  ): Promise<ProposalApplyResult> {
    return this.withCheckoutLock(input.checkoutPath, async () => {
      const { proposal, operationId } = input;

      // Verify checkoutPath itself is inside an authorized granted root
      if (!this.fsService.isPathAllowed(input.checkoutPath, '')) {
        return {
          status: 'denied_root',
          operationId,
          error: `Checkout path is not authorized: ${input.checkoutPath}`,
        };
      }

      if (proposal.kind === 'file_edit') {
        return this.applyFileEdit(input, verifyLeaseGeneration);
      }

      if (proposal.kind === 'command') {
        return this.applyCommand(input, verifyLeaseGeneration);
      }

      return {
        status: 'failed',
        operationId,
        error: `Unsupported proposal kind: ${String((proposal as { kind?: unknown }).kind)}`,
      };
    });
  }

  private async applyFileEdit(
    input: ProposalApplyInput,
    verifyLeaseGeneration: () => number,
  ): Promise<ProposalApplyResult> {
    const { proposal, operationId, checkoutPath, currentHostGeneration } = input;

    if (!proposal.relativePath || !proposal.relativePath.trim()) {
      return {
        status: 'denied_root',
        operationId,
        error: 'File edit proposal is missing relativePath',
      };
    }

    // 1. Strict root containment check
    let realRoot: string;
    let targetPath: string;
    try {
      const resolved = this.fsService.resolveContainedPath(checkoutPath, proposal.relativePath, {
        allowRoot: false,
        followFinalSymlink: true,
      });
      realRoot = resolved.realRoot;
      targetPath = resolved.targetPath;
    } catch (err) {
      return {
        status: 'denied_root',
        operationId,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // 2. Lease generation fence
    const liveGeneration = verifyLeaseGeneration();
    if (currentHostGeneration !== liveGeneration) {
      return {
        status: 'stale_generation',
        operationId,
        error: `Stale host lease generation (proposal used ${currentHostGeneration}, current lease is ${liveGeneration})`,
      };
    }

    // 3. Read current disk state and compute SHA-256
    let currentContent = '';
    let currentHash = sha256('');
    let existingMode: number | undefined;

    try {
      const stat = await fsp.stat(targetPath);
      if (stat.isDirectory()) {
        return {
          status: 'failed',
          operationId,
          error: `Target path is a directory: ${proposal.relativePath}`,
        };
      }
      existingMode = stat.mode & 0o777;
      const diskBuf = await fsp.readFile(targetPath);
      currentHash = sha256(diskBuf);
      currentContent = diskBuf.toString('utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return {
          status: 'failed',
          operationId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 4. Stale base hash conflict guard (B08)
    if (proposal.baseHash && currentHash !== proposal.baseHash) {
      return {
        status: 'stale_base',
        operationId,
        baseHash: proposal.baseHash,
        actualResultHash: currentHash,
        diskConflictContent: currentContent,
        error: 'Target file changed on disk since this proposal was prepared',
      };
    }

    // 5. Compute expected result hash
    const newContent = proposal.newContent ?? '';
    const newBuf = Buffer.from(newContent, 'utf8');
    const expectedResultHash = sha256(newBuf);

    // 6. Stage atomic temp-file replacement in same directory, preserving mode
    const parentDir = path.dirname(targetPath);
    let tmpPath: string | null = null;
    let fd: fsp.FileHandle | null = null;

    try {
      await fsp.mkdir(parentDir, { recursive: true });
      const realParent = await fsp.realpath(parentDir);
      if (!isWithinDir(realRoot, realParent)) {
        return {
          status: 'denied_root',
          operationId,
          error: 'Parent directory symlink escapes checkout root',
        };
      }

      const tmpName = `.crew-apply-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      tmpPath = path.join(realParent, tmpName);
      fd = await fsp.open(tmpPath, 'wx', existingMode ?? 0o644);
      await fd.writeFile(newBuf);
      await fd.sync();
      await fd.close();
      fd = null;

      if (existingMode !== undefined) {
        await fsp.chmod(tmpPath, existingMode);
      }

      // Re-verify lease generation immediately before atomic rename
      const preRenameGeneration = verifyLeaseGeneration();
      if (currentHostGeneration !== preRenameGeneration) {
        await fsp.unlink(tmpPath).catch(() => {});
        tmpPath = null;
        return {
          status: 'stale_generation',
          operationId,
          error: `Host lease generation changed before commit (expected ${currentHostGeneration}, got ${preRenameGeneration})`,
        };
      }

      await fsp.rename(tmpPath, targetPath);
      tmpPath = null;

      // 7. Verify final on-disk SHA-256
      const verifiedBuf = await fsp.readFile(targetPath);
      const actualResultHash = sha256(verifiedBuf);

      if (actualResultHash !== expectedResultHash) {
        return {
          status: 'failed',
          operationId,
          baseHash: proposal.baseHash ?? currentHash,
          expectedResultHash,
          actualResultHash,
          error: 'Post-write SHA-256 verification did not match expected result',
        };
      }

      return {
        status: 'applied',
        operationId,
        baseHash: proposal.baseHash ?? currentHash,
        expectedResultHash,
        actualResultHash,
      };
    } catch (err) {
      if (fd) {
        await fd.close().catch(() => {});
      }
      if (tmpPath) {
        await fsp.unlink(tmpPath).catch(() => {});
      }
      return {
        status: 'failed',
        operationId,
        baseHash: proposal.baseHash ?? currentHash,
        expectedResultHash,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async applyCommand(
    input: ProposalApplyInput,
    verifyLeaseGeneration: () => number,
  ): Promise<ProposalApplyResult> {
    const { proposal, operationId, checkoutPath, currentHostGeneration } = input;

    // 1. Validate cwd containment
    const realCheckout = await fsp.realpath(path.resolve(checkoutPath));
    let resolvedCwd = realCheckout;

    if (proposal.cwd && proposal.cwd.trim()) {
      const rawCwd = proposal.cwd.trim();
      try {
        if (path.isAbsolute(rawCwd)) {
          const realCandidate = await fsp.realpath(rawCwd);
          if (!isWithinDir(realCheckout, realCandidate)) {
            return {
              status: 'denied_root',
              operationId,
              error: `Command cwd escapes checkout root: ${rawCwd}`,
            };
          }
          resolvedCwd = realCandidate;
        } else {
          const resolved = this.fsService.resolveContainedPath(checkoutPath, rawCwd, {
            allowRoot: true,
            followFinalSymlink: true,
          });
          resolvedCwd = resolved.targetPath;
        }
      } catch (err) {
        return {
          status: 'denied_root',
          operationId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 2. Lease generation fence
    const liveGeneration = verifyLeaseGeneration();
    if (currentHostGeneration !== liveGeneration) {
      return {
        status: 'stale_generation',
        operationId,
        error: `Stale host lease generation (proposal used ${currentHostGeneration}, current lease is ${liveGeneration})`,
      };
    }

    const command = proposal.command?.trim();
    if (!command) {
      return {
        status: 'failed',
        operationId,
        error: 'Command proposal is empty',
      };
    }

    // 3. Execute command with timeout and bounded output
    const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');

    return new Promise<ProposalApplyResult>((resolve) => {
      const child = spawn(shell, ['-lc', command], {
        cwd: resolvedCwd,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          CI: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const appendChunk = (buf: Buffer) => {
        if (totalBytes >= MAX_COMMAND_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_COMMAND_OUTPUT_BYTES - totalBytes;
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
        } else {
          chunks.push(buf);
          totalBytes += buf.length;
        }
      };

      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      const killTree = (sig: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          if (process.platform !== 'win32') {
            process.kill(-child.pid, sig);
          } else {
            child.kill(sig);
          }
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already exited
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        setTimeout(() => killTree('SIGKILL'), 2000).unref();
      }, COMMAND_TIMEOUT_MS);

      const finish = (result: ProposalApplyResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      child.on('error', (err) => {
        const output = Buffer.concat(chunks).toString('utf8');
        finish({
          status: 'failed',
          operationId,
          commandOutput: output,
          commandExitCode: null,
          error: err.message,
        });
      });

      child.on('close', (code) => {
        let output = Buffer.concat(chunks).toString('utf8');
        if (truncated) {
          output += '\n... [output truncated at 256 KiB]';
        }
        if (timedOut) {
          finish({
            status: 'failed',
            operationId,
            commandOutput: output,
            commandExitCode: code,
            error: `Command timed out after ${COMMAND_TIMEOUT_MS / 1000}s`,
          });
          return;
        }
        finish({
          status: 'applied',
          operationId,
          commandOutput: output,
          commandExitCode: code,
        });
      });
    });
  }
}
