"""Check window resize and keyboard signals through the compiled CLI's controlling PTY."""

import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

READ_TIMEOUT_SECONDS = 20
INITIAL_SIZE = (24, 80)
SIZES = [(36, 102), (42, 135)]
SIGNAL_HANDLER = (
    "let count = 0;"
    "process.on('SIGINT', () => console.log('GUEST-INT=' + ++count));"
    "process.stdin.once('data', () => {"
    "console.log('GUEST-COUNT=' + count); process.exit(count === 1 ? 0 : 1);"
    "}); console.log('GUEST-SIGNAL-READY');"
)


def read_until(fd, marker, captured):
    """Wait for an exact marker in newly received terminal output."""
    start = len(captured)
    deadline = time.monotonic() + READ_TIMEOUT_SECONDS
    while captured.find(marker, start) < 0:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise AssertionError(f"Missing {marker!r} in {captured[-1024:]!r}")
        chunk = os.read(fd, 4096)
        if not chunk:
            raise AssertionError(f"PTY closed before {marker!r}")
        captured.extend(chunk)


def set_size(fd, rows, columns):
    """Let the kernel generate SIGWINCH for the foreground group."""
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def verify_resize(fd, captured):
    """Check both successive sizes in the guest."""
    read_until(fd, b"$ ", captured)
    for rows, columns in SIZES:
        set_size(fd, rows, columns)
        deadline = time.monotonic() + READ_TIMEOUT_SECONDS
        expected = f"{rows} {columns}\r\n".encode()
        while time.monotonic() < deadline:
            os.write(fd, b"stty size; printf 'SIZE%s\\n' done\n")
            start = len(captured)
            read_until(fd, b"SIZEdone", captured)
            if expected in captured[start:]:
                print(f"e2e PTY guest resize rows={rows} cols={columns}", flush=True)
                break
        else:
            raise AssertionError(f"Guest did not report {rows}x{columns}")


def verify_interrupt(fd, captured):
    """Deliver one keyboard Ctrl-C and count actual guest SIGINT events."""
    command = f'node -e "{SIGNAL_HANDLER}"; printf "GUEST-EXIT=%s\\n" "$?"\n'
    os.write(fd, command.encode())
    read_until(fd, b"GUEST-SIGNAL-READY\r\n", captured)
    os.write(fd, b"\x03")
    read_until(fd, b"GUEST-INT=1\r\n", captured)
    os.write(fd, b"count\n")
    read_until(fd, b"GUEST-EXIT=0\r\n", captured)
    assert captured.count(b"GUEST-INT=" + b"1\r\n") == 1, captured[-1024:]
    assert b"GUEST-INT=2\r\n" not in captured, captured[-1024:]
    assert b"GUEST-COUNT=1\r\n" in captured, captured[-1024:]
    print("e2e PTY single keyboard Ctrl-C delivered one SIGINT", flush=True)


def verify_terminal(binary, box):
    """Drive the real interactive handoff through the kernel's controlling PTY."""
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(binary, [binary, "shell", box, "-s", "tty-resize"])

    captured = bytearray()
    try:
        set_size(fd, *INITIAL_SIZE)
        verify_resize(fd, captured)
        verify_interrupt(fd, captured)
        os.write(fd, b"exit\n")
        read_until(fd, b"terminating", captured)
        deadline = time.monotonic() + READ_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            child, status = os.waitpid(pid, os.WNOHANG)
            if child:
                pid = None
                assert os.waitstatus_to_exitcode(status) == 0, status
                return
            if select.select([fd], [], [], 0.02)[0]:
                try:
                    os.read(fd, 4096)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
        raise AssertionError("Compiled terminal session did not exit")
    finally:
        os.close(fd)
        if pid is not None:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


if __name__ == "__main__":
    verify_terminal(*sys.argv[1:])
