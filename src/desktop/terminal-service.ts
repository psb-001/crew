import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ID } from '../shared/contracts';
import type { TerminalSessionInfo, Unsubscribe } from '../shared/ipc';

const MAX_SCROLLBACK_LINES = 5000;
const BUSY_IDLE_DELAY_MS = 1200;

interface ManagedTerminal {
  id: ID;
  cwd: string;
  title: string;
  createdAt: number;
  process: ChildProcess;
  shellPid: number;
  usesPtyBridge: boolean;
  alive: boolean;
  busy: boolean;
  stdoutRemainder: string;
  scrollbackLines: string[];
  busyTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  exitEmitted: boolean;
}

export interface TerminalServiceOptions {
  ptyBridgePath?: string;
  validateCwd?: (cwd: string) => void;
}

function detectPython3(): boolean {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function resolvePtyBridgePath(explicitPath?: string): string | null {
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);

  // In CommonJS Electron bundle (dist/desktop/main.cjs), __dirname points to dist/desktop/
  if (typeof __dirname === 'string' && __dirname) {
    candidates.push(path.join(__dirname, 'pty-bridge.py'));
  }

  candidates.push(
    path.resolve(process.cwd(), 'dist/desktop/pty-bridge.py'),
    path.resolve(process.cwd(), 'src/desktop/pty-bridge.py'),
  );

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'pty-bridge.py'));
    candidates.push(path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'desktop', 'pty-bridge.py'));
  }

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // keep trying
    }
  }
  return null;
}

function hasForegroundChildren(shellPid: number): Promise<boolean> {
  if (!shellPid || shellPid <= 0 || process.platform === 'win32') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    execFile('pgrep', ['-P', String(shellPid)], { timeout: 1500 }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      resolve(Boolean(stdout && stdout.trim().length > 0));
    });
  });
}

export class TerminalService {
  private readonly sessions = new Map<ID, ManagedTerminal>();
  private readonly dataListeners = new Set<(evt: { terminalId: ID; data: string }) => void>();
  private readonly exitListeners = new Set<(evt: { terminalId: ID; exitCode: number | null }) => void>();
  private readonly python3Available: boolean;
  private readonly ptyBridgePath: string | null;
  private readonly validateCwd?: (cwd: string) => void;

  constructor(options?: TerminalServiceOptions) {
    this.python3Available = detectPython3();
    this.ptyBridgePath = resolvePtyBridgePath(options?.ptyBridgePath);
    this.validateCwd = options?.validateCwd;
  }

  onData(cb: (evt: { terminalId: ID; data: string }) => void): Unsubscribe {
    this.dataListeners.add(cb);
    return () => {
      this.dataListeners.delete(cb);
    };
  }

  onExit(cb: (evt: { terminalId: ID; exitCode: number | null }) => void): Unsubscribe {
    this.exitListeners.add(cb);
    return () => {
      this.exitListeners.delete(cb);
    };
  }

  private emitData(terminalId: ID, data: string): void {
    const snapshot = Array.from(this.dataListeners);
    for (const cb of snapshot) {
      try {
        cb({ terminalId, data });
      } catch {
        // isolate listener failure
      }
    }
  }

  private emitExit(terminalId: ID, exitCode: number | null): void {
    const snapshot = Array.from(this.exitListeners);
    for (const cb of snapshot) {
      try {
        cb({ terminalId, exitCode });
      } catch {
        // isolate listener failure
      }
    }
  }

  private appendScrollback(session: ManagedTerminal, chunk: string): void {
    const parts = chunk.split('\n');
    if (session.scrollbackLines.length === 0) {
      session.scrollbackLines.push(...parts);
    } else {
      session.scrollbackLines[session.scrollbackLines.length - 1] += parts[0];
      if (parts.length > 1) {
        session.scrollbackLines.push(...parts.slice(1));
      }
    }
    if (session.scrollbackLines.length > MAX_SCROLLBACK_LINES) {
      session.scrollbackLines.splice(0, session.scrollbackLines.length - MAX_SCROLLBACK_LINES);
    }
  }

  private scheduleBusyRecheck(session: ManagedTerminal): void {
    if (!session.alive) return;
    if (session.busyTimer) {
      clearTimeout(session.busyTimer);
    }
    session.busyTimer = setTimeout(() => {
      if (!session.alive) {
        session.busy = false;
        return;
      }
      void hasForegroundChildren(session.shellPid).then((hasChild) => {
        if (!session.alive) {
          session.busy = false;
          return;
        }
        session.busy = hasChild;
        if (hasChild) {
          this.scheduleBusyRecheck(session);
        }
      });
    }, BUSY_IDLE_DELAY_MS);
    session.busyTimer.unref();
  }

  private toInfo(session: ManagedTerminal): TerminalSessionInfo {
    return {
      terminalId: session.id,
      cwd: session.cwd,
      title: session.title,
      pid: session.shellPid || session.process.pid || 0,
      alive: session.alive,
      busy: session.busy,
      createdAt: session.createdAt,
    };
  }

  async create(
    cwd: string,
    options?: { title?: string; cols?: number; rows?: number },
  ): Promise<TerminalSessionInfo> {
    const resolvedCwd = path.resolve(cwd);
    const stat = fs.statSync(resolvedCwd);
    if (!stat.isDirectory()) {
      throw new Error(`Terminal cwd is not a directory: ${resolvedCwd}`);
    }
    const realCwd = fs.realpathSync(resolvedCwd);
    if (this.validateCwd) {
      this.validateCwd(realCwd);
    }

    const terminalId: ID = `term_${crypto.randomBytes(6).toString('hex')}`;
    const cols = Math.max(10, Math.min(500, Math.floor(options?.cols ?? 80)));
    const rows = Math.max(4, Math.min(200, Math.floor(options?.rows ?? 24)));
    const title = options?.title?.trim() || path.basename(realCwd) || 'Shell';

    const useBridge = this.python3Available && Boolean(this.ptyBridgePath);
    let child: ChildProcess;

    if (useBridge && this.ptyBridgePath) {
      child = spawn(
        'python3',
        ['-u', this.ptyBridgePath, '--cwd', realCwd, '--cols', String(cols), '--rows', String(rows)],
        {
          cwd: realCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            PYTHONUNBUFFERED: '1',
          },
        },
      );
    } else {
      // Graceful fallback to piped shell if python3 or pty-bridge.py is unavailable
      const fallbackShell = process.env.SHELL || '/bin/sh';
      child = spawn(fallbackShell, ['-i'], {
        cwd: realCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TERM: 'xterm-256color',
        },
      });
    }

    const session: ManagedTerminal = {
      id: terminalId,
      cwd: realCwd,
      title,
      createdAt: Date.now(),
      process: child,
      shellPid: child.pid ?? 0,
      usesPtyBridge: useBridge,
      alive: true,
      busy: false,
      stdoutRemainder: '',
      scrollbackLines: [],
      exitEmitted: false,
    };

    this.sessions.set(terminalId, session);

    const handleTerminalExit = (exitCode: number | null) => {
      if (session.exitEmitted) return;
      session.exitEmitted = true;
      session.alive = false;
      session.busy = false;
      if (session.busyTimer) {
        clearTimeout(session.busyTimer);
        session.busyTimer = undefined;
      }
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = undefined;
      }
      this.sessions.delete(terminalId);
      this.emitExit(terminalId, exitCode);
    };

    if (useBridge) {
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        session.stdoutRemainder += chunk;
        let newlineIdx: number;
        while ((newlineIdx = session.stdoutRemainder.indexOf('\n')) !== -1) {
          const line = session.stdoutRemainder.slice(0, newlineIdx).trim();
          session.stdoutRemainder = session.stdoutRemainder.slice(newlineIdx + 1);
          if (!line) continue;
          try {
            const frame = JSON.parse(line) as { type?: string; data?: string; code?: number; pid?: number };
            if (frame.type === 'ready' && typeof frame.pid === 'number') {
              session.shellPid = frame.pid;
            } else if (frame.type === 'data' && typeof frame.data === 'string') {
              this.appendScrollback(session, frame.data);
              this.emitData(terminalId, frame.data);
              if (session.busy) {
                this.scheduleBusyRecheck(session);
              }
            } else if (frame.type === 'exit') {
              handleTerminalExit(typeof frame.code === 'number' ? frame.code : 0);
            }
          } catch {
            // Non-JSON line from bridge stdout -> surface safely
            this.appendScrollback(session, `${line}\n`);
            this.emitData(terminalId, `${line}\n`);
          }
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (!chunk) return;
        this.appendScrollback(session, chunk);
        this.emitData(terminalId, chunk);
      });
    } else {
      const forwardPipe = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        this.appendScrollback(session, text);
        this.emitData(terminalId, text);
        if (session.busy) {
          this.scheduleBusyRecheck(session);
        }
      };
      child.stdout?.on('data', forwardPipe);
      child.stderr?.on('data', forwardPipe);
    }

    child.on('error', (err) => {
      this.emitData(terminalId, `\r\n[terminal error: ${err.message}]\r\n`);
      handleTerminalExit(1);
    });

    child.on('exit', (code) => {
      handleTerminalExit(code);
    });

    return this.toInfo(session);
  }

  write(terminalId: ID, data: string): { ok: boolean } {
    const session = this.sessions.get(terminalId);
    if (!session || !session.alive || !session.process.stdin?.writable) {
      return { ok: false };
    }

    if (data.includes('\r') || data.includes('\n')) {
      session.busy = true;
      this.scheduleBusyRecheck(session);
    }

    try {
      if (session.usesPtyBridge) {
        const frame = JSON.stringify({ type: 'input', data }) + '\n';
        session.process.stdin.write(frame);
      } else {
        session.process.stdin.write(data);
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  resize(terminalId: ID, cols: number, rows: number): { ok: boolean } {
    const session = this.sessions.get(terminalId);
    if (!session || !session.alive || !session.process.stdin?.writable) {
      return { ok: false };
    }
    if (!session.usesPtyBridge) {
      return { ok: true };
    }
    try {
      const frame =
        JSON.stringify({
          type: 'resize',
          cols: Math.max(10, Math.min(500, Math.floor(cols))),
          rows: Math.max(4, Math.min(200, Math.floor(rows))),
        }) + '\n';
      session.process.stdin.write(frame);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  kill(terminalId: ID): { ok: boolean } {
    const session = this.sessions.get(terminalId);
    if (!session) return { ok: false };

    session.alive = false;
    session.busy = false;
    if (session.busyTimer) {
      clearTimeout(session.busyTimer);
      session.busyTimer = undefined;
    }

    try {
      if (session.usesPtyBridge && session.process.stdin?.writable) {
        session.process.stdin.write(JSON.stringify({ type: 'signal', sig: 'SIGHUP' }) + '\n');
        session.process.stdin.end();
      } else {
        session.process.stdin?.end();
      }
    } catch {
      // ignore write error during kill
    }

    try {
      session.process.kill('SIGTERM');
    } catch {
      // already dead
    }

    session.killTimer = setTimeout(() => {
      try {
        session.process.kill('SIGKILL');
      } catch {
        // already dead
      }
    }, 1500);
    session.killTimer.unref();

    return { ok: true };
  }

  list(): TerminalSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => this.toInfo(s));
  }

  getScrollback(terminalId: ID): string {
    const session = this.sessions.get(terminalId);
    if (!session) return '';
    return session.scrollbackLines.join('\n');
  }

  getBusyCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.alive && session.busy) count++;
    }
    return count;
  }

  killAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }
}
