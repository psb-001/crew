#!/usr/bin/env python3
"""Crew PTY Bridge — stdlib-only interactive PTY harness communicating via NDJSON frames."""

import argparse
import codecs
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


SIGNAL_MAP = {
    "SIGINT": signal.SIGINT,
    "SIGTERM": signal.SIGTERM,
    "SIGHUP": signal.SIGHUP,
    "SIGKILL": signal.SIGKILL,
    "SIGQUIT": signal.SIGQUIT,
    "SIGSTOP": signal.SIGSTOP,
    "SIGCONT": signal.SIGCONT,
}


def emit(frame: dict) -> None:
    try:
        sys.stdout.write(json.dumps(frame, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        sys.exit(0)


def set_winsize(fd: int, rows: int, cols: int) -> None:
    safe_rows = max(1, min(500, int(rows)))
    safe_cols = max(1, min(1000, int(cols)))
    winsize = struct.pack("HHHH", safe_rows, safe_cols, 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            select.select([], [fd], [], 0.05)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                select.select([], [fd], [], 0.05)
            else:
                break


def resolve_shell(requested: str | None) -> str:
    candidates = []
    if requested:
        candidates.append(requested)
    env_shell = os.environ.get("SHELL")
    if env_shell:
        candidates.append(env_shell)
    candidates.extend(["/bin/zsh", "/bin/bash", "/bin/sh"])
    for cand in candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return "/bin/sh"


def wait_status_to_code(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 0


def signal_child(pid: int, sig: int) -> None:
    try:
        pgid = os.getpgid(pid)
        os.killpg(pgid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Crew PTY Bridge")
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--cols", type=int, default=80)
    parser.add_argument("--rows", type=int, default=24)
    parser.add_argument("--shell", default=None)
    args = parser.parse_args()

    shell = resolve_shell(args.shell)
    cwd = args.cwd if os.path.isdir(args.cwd) else os.path.expanduser("~")

    pid, master_fd = pty.fork()

    if pid == 0:
        # Child process inside new session & PTY slave
        try:
            os.chdir(cwd)
        except OSError:
            try:
                os.chdir(os.path.expanduser("~"))
            except OSError:
                pass

        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env.setdefault("LANG", "en_US.UTF-8")
        # Remove Electron/Node harness vars so user commands run cleanly
        env.pop("ELECTRON_RUN_AS_NODE", None)
        env.pop("NODE_OPTIONS", None)

        try:
            os.execvpe(shell, [shell, "-i"], env)
        except OSError:
            os.execvpe("/bin/sh", ["/bin/sh", "-i"], env)
        os._exit(127)

    # Parent bridge process
    set_winsize(master_fd, args.rows, args.cols)

    # Make master_fd and stdin non-blocking
    stdin_fd = sys.stdin.fileno()
    for fd in (master_fd, stdin_fd):
        try:
            flags = fcntl.fcntl(fd, fcntl.F_GETFL)
            fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        except OSError:
            pass

    stop_requested = False

    def handle_stop(_signum, _frame):
        nonlocal stop_requested
        stop_requested = True
        signal_child(pid, signal.SIGHUP)

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    emit({"type": "ready", "pid": pid})

    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    stdin_buf = b""
    stdin_open = True
    child_exit_code: int | None = None

    def flush_master(timeout: float = 0.0) -> bool:
        """Read available bytes from master_fd. Returns False on EOF/EIO."""
        while True:
            rlist, _, _ = select.select([master_fd], [], [], timeout)
            if not rlist:
                return True
            timeout = 0.0
            try:
                chunk = os.read(master_fd, 65536)
            except BlockingIOError:
                return True
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    return True
                return False
            if not chunk:
                return False
            text = decoder.decode(chunk, final=False)
            if text:
                emit({"type": "data", "data": text})

    while not stop_requested:
        watch_fds = [master_fd]
        if stdin_open:
            watch_fds.append(stdin_fd)

        try:
            readable, _, _ = select.select(watch_fds, [], [], 0.1)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break

        if master_fd in readable:
            alive_stream = flush_master(0.0)
            if not alive_stream:
                break

        if stdin_open and stdin_fd in readable:
            try:
                in_chunk = os.read(stdin_fd, 65536)
            except BlockingIOError:
                in_chunk = None
            except OSError:
                in_chunk = b""

            if in_chunk == b"":
                stdin_open = False
                signal_child(pid, signal.SIGHUP)
            elif in_chunk:
                stdin_buf += in_chunk
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    line = raw_line.decode("utf-8", errors="replace").rstrip("\r")
                    if not line:
                        continue
                    try:
                        frame = json.loads(line)
                    except json.JSONDecodeError:
                        # Raw line fallback
                        write_all(master_fd, (line + "\n").encode("utf-8"))
                        continue

                    if not isinstance(frame, dict):
                        write_all(master_fd, (line + "\n").encode("utf-8"))
                        continue

                    ftype = frame.get("type")
                    if ftype == "input":
                        payload = frame.get("data", "")
                        if isinstance(payload, str) and payload:
                            write_all(master_fd, payload.encode("utf-8"))
                    elif ftype == "resize":
                        cols = frame.get("cols", 80)
                        rows = frame.get("rows", 24)
                        set_winsize(master_fd, rows, cols)
                        signal_child(pid, signal.SIGWINCH)
                    elif ftype == "signal":
                        sig_name = str(frame.get("sig", "SIGINT")).upper()
                        sig_num = SIGNAL_MAP.get(sig_name, signal.SIGINT)
                        signal_child(pid, sig_num)

        # Poll child exit status without blocking
        try:
            waited_pid, status = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                child_exit_code = wait_status_to_code(status)
                # Drain any remaining bytes buffered in PTY
                flush_master(0.03)
                break
        except ChildProcessError:
            if child_exit_code is None:
                child_exit_code = 0
            break

    # Final decoder flush
    tail = decoder.decode(b"", final=True)
    if tail:
        emit({"type": "data", "data": tail})

    # Reap child if not already reaped
    if child_exit_code is None:
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            try:
                waited_pid, status = os.waitpid(pid, os.WNOHANG)
                if waited_pid == pid:
                    child_exit_code = wait_status_to_code(status)
                    break
            except ChildProcessError:
                child_exit_code = 0
                break
            time.sleep(0.02)

        if child_exit_code is None:
            signal_child(pid, signal.SIGTERM)
            time.sleep(0.05)
            try:
                waited_pid, status = os.waitpid(pid, os.WNOHANG)
                if waited_pid == pid:
                    child_exit_code = wait_status_to_code(status)
                else:
                    signal_child(pid, signal.SIGKILL)
                    _, status = os.waitpid(pid, 0)
                    child_exit_code = wait_status_to_code(status)
            except ChildProcessError:
                child_exit_code = 0

    try:
        os.close(master_fd)
    except OSError:
        pass

    emit({"type": "exit", "code": child_exit_code if child_exit_code is not None else 0})
    return 0


if __name__ == "__main__":
    sys.exit(main())
