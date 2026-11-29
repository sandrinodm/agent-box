"""Bridge a pseudo-terminal child process over JSON lines on stdin/stdout."""

import base64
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


def set_winsize(fd: int, cols: int, rows: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def emit(event: dict) -> None:
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def decode_exit_status(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


def main() -> None:
    config = json.loads(sys.stdin.readline())
    argv: list[str] = config["argv"]
    cwd: str = config["cwd"]
    env: dict[str, str] = config["env"]
    cols: int = config.get("cols", 80)
    rows: int = config.get("rows", 24)

    pid, master_fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execve(argv[0], argv, env)

    set_winsize(master_fd, cols, rows)
    emit({"type": "pid", "pid": pid})

    stdin_fd = sys.stdin.fileno()
    os.set_blocking(stdin_fd, False)
    os.set_blocking(master_fd, False)

    stdin_buf = b""
    stdin_open = True
    master_open = True
    exit_code: int | None = None

    while master_open or exit_code is None:
        if exit_code is None:
            waited_pid, status = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                exit_code = decode_exit_status(status)

        read_fds: list[int] = []
        if master_open:
            read_fds.append(master_fd)
        if stdin_open and exit_code is None:
            read_fds.append(stdin_fd)

        if not read_fds:
            if exit_code is None:
                _, status = os.waitpid(pid, 0)
                exit_code = decode_exit_status(status)
            break

        timeout = 0.02 if exit_code is None else 0.05
        ready, _, _ = select.select(read_fds, [], [], timeout)

        if master_fd in ready:
            try:
                chunk = os.read(master_fd, 65536)
                if not chunk:
                    master_open = False
                else:
                    emit({"type": "data", "data": base64.b64encode(chunk).decode("ascii")})
            except OSError as err:
                if err.errno in (errno.EIO, errno.EBADF):
                    master_open = False
                elif err.errno != errno.EAGAIN:
                    raise
        elif exit_code is not None:
            # Child has exited and no more PTY output is pending.
            master_open = False

        if stdin_fd in ready:
            try:
                incoming = os.read(stdin_fd, 65536)
            except BlockingIOError:
                continue
            if not incoming:
                stdin_open = False
                if exit_code is None:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            else:
                stdin_buf += incoming
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    if not raw_line:
                        continue
                    command = json.loads(raw_line.decode("utf-8"))
                    kind = command.get("type")
                    if kind == "write" and master_open:
                        write_all(master_fd, base64.b64decode(command["data"]))
                    elif kind == "resize" and master_open:
                        set_winsize(master_fd, command["cols"], command["rows"])
                    elif kind == "kill" and exit_code is None:
                        sig_name = command.get("signal", "SIGKILL")
                        sig = getattr(signal, sig_name, signal.SIGKILL)
                        try:
                            os.kill(pid, sig)
                        except ProcessLookupError:
                            pass

    try:
        os.close(master_fd)
    except OSError:
        pass

    emit({"type": "exit", "code": exit_code if exit_code is not None else 1})


if __name__ == "__main__":
    main()
