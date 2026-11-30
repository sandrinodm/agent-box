"""Exercise the scriptc-linked terminal functions in a foreground PTY process group."""
import fcntl
import os
from pathlib import Path
import pty
import select
import signal
import struct
import sys
import termios
import time
import unittest

PROBE = str(Path(sys.argv.pop(1)).resolve())
ENTER = b"\x1b[?1049h"
LEAVE = b"\x1b[?1049l"
DEADLINE_SECONDS = 3


class Terminal:
    def __init__(self, operation):
        self.master, self.slave = pty.openpty()
        self.resize(24, 80)
        self.original = termios.tcgetattr(self.slave)
        reader, writer = os.pipe()
        # The supervisor holds the PTY as its controlling terminal until the test closes this pipe.
        # On macOS a session leader's exit revokes that terminal, so tcgetattr on self.slave would
        # fail with ENOTTY if the supervisor exited before the test read the restored mode.
        release, self.hold = os.pipe()
        self.supervisor = os.fork()
        if self.supervisor == 0:
            os.close(reader)
            os.close(self.hold)
            try:
                self.supervise(operation, writer, release)
            finally:
                os._exit(1)

        os.close(writer)
        os.close(release)
        self.events = os.fdopen(reader, "rb", buffering=0)
        self.output = b""
        self.pid = None

    def supervise(self, operation, writer, release):
        # The supervisor keeps the job group non-orphaned, as an interactive shell does.
        os.close(self.master)
        os.setsid()
        fcntl.ioctl(self.slave, termios.TIOCSCTTY, 0)
        gate_in, gate_out = os.pipe()
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTSTP, signal.SIG_DFL)
            os.close(writer)
            os.close(release)
            os.close(gate_out)
            os.read(gate_in, 1)
            os.close(gate_in)
            for fd in (0, 1, 2):
                os.dup2(self.slave, fd)
            os.close(self.slave)
            if operation == "wait-enter":
                os.set_blocking(0, False)
            os.execve(PROBE, [PROBE, operation], {"TERM": "xterm-256color"})

        os.close(gate_in)
        os.setpgid(pid, pid)
        os.tcsetpgrp(self.slave, pid)
        os.write(writer, f"pid {pid}\n".encode())
        os.write(gate_out, b"1")
        os.close(gate_out)
        while True:
            _, status = os.waitpid(pid, os.WUNTRACED)
            if os.WIFSTOPPED(status):
                os.write(writer, f"stop {os.WSTOPSIG(status)}\n".encode())
            else:
                os.write(writer, f"exit {os.waitstatus_to_exitcode(status)}\n".encode())
                # Stay alive like an interactive shell until the test is done with the terminal.
                os.read(release, 1)
                os._exit(0)

    def event(self, expected):
        if not select.select([self.events], [], [], DEADLINE_SECONDS)[0]:
            raise AssertionError(f"timeout waiting for {expected}; PTY output {self.output!r}")
        event = self.events.readline().decode().split()
        if len(event) != 2 or event[0] != expected:
            raise AssertionError(f"wanted {expected}, got {event}; PTY output {self.output!r}")
        return int(event[1])

    def expect(self, token):
        deadline = time.monotonic() + DEADLINE_SECONDS
        while token not in self.output:
            remaining = max(0, deadline - time.monotonic())
            if not select.select([self.master], [], [], remaining)[0]:
                raise AssertionError(f"did not receive {token!r}; PTY output {self.output!r}")
            self.output += os.read(self.master, 4096)
        _, self.output = self.output.split(token, 1)

    def resize(self, rows, columns):
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    def mode(self):
        return termios.tcgetattr(self.slave)

    def send(self, data):
        os.write(self.master, data)

    def close(self):
        try:
            if self.pid is not None:
                os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        finally:
            os.close(self.master)
            os.close(self.slave)
            self.events.close()
            os.close(self.hold)
            os.waitpid(self.supervisor, 0)


class TerminalTest(unittest.TestCase):
    def start(self, operation):
        tty = Terminal(operation)
        self.addCleanup(tty.close)
        tty.pid = tty.event("pid")
        if operation not in ("ticker", "wait-enter"):
            tty.expect(ENTER)
            tty.expect(b"size 24 80")
            self.assertFalse(tty.mode()[3] & (termios.ECHO | termios.ICANON | termios.ISIG))
        return tty

    def assert_released(self, tty, status=0):
        tty.expect(LEAVE)
        self.assertEqual(tty.event("exit"), status)
        tty.pid = None
        self.assertEqual(tty.mode(), tty.original)

    def test_normal_exit_restores_terminal(self):
        tty = self.start("normal")
        tty.send(b"q")
        self.assert_released(tty)

    def test_process_exit_restores_terminal_without_explicit_end(self):
        tty = self.start("atexit")
        tty.send(b"q")
        self.assert_released(tty)

    def test_interrupt_restores_terminal_and_delivers_signal(self):
        tty = self.start("interrupt")
        os.kill(tty.pid, signal.SIGINT)
        self.assert_released(tty, -signal.SIGINT)

    def test_suspend_restores_terminal_and_continue_reopens_it(self):
        tty = self.start("suspend")
        os.kill(tty.pid, signal.SIGTSTP)
        # Darwin drains pending terminal output in tcsetattr(TCSAFLUSH).
        tty.expect(LEAVE)
        self.assertEqual(tty.event("stop"), signal.SIGTSTP)
        self.assertEqual(tty.mode(), tty.original)

        tty.resize(31, 100)
        os.kill(tty.pid, signal.SIGCONT)
        tty.expect(ENTER)
        tty.expect(b"size 31 100")
        self.assertFalse(tty.mode()[3] & (termios.ECHO | termios.ICANON | termios.ISIG))
        tty.resize(33, 94)
        tty.expect(b"size 33 94")
        tty.send(b"x")
        tty.expect(b"key 120")
        tty.send(b"\x1b[<0;5;4M")
        tty.expect(b"click 4 5")
        tty.send(b"q")
        self.assert_released(tty)

    def test_ctrl_z_restores_terminal_and_continue_reopens_it(self):
        tty = self.start("suspend")
        tty.send(b"\x1a")
        tty.expect(LEAVE)
        self.assertEqual(tty.event("stop"), signal.SIGTSTP)
        self.assertEqual(tty.mode(), tty.original)

        tty.resize(29, 92)
        os.kill(tty.pid, signal.SIGCONT)
        tty.expect(ENTER)
        tty.expect(b"size 29 92")
        self.assertFalse(tty.mode()[3] & (termios.ECHO | termios.ICANON | termios.ISIG))
        tty.send(b"x")
        tty.expect(b"key 120")
        tty.send(b"q")
        self.assert_released(tty)

    def test_wait_enter_blocks_on_nonblocking_stdin_until_newline(self):
        tty = self.start("wait-enter")
        tty.expect(b"ready\r\n")
        self.assertFalse(
            select.select([tty.events], [], [], 0.2)[0],
            "wait_enter returned on EAGAIN before input",
        )
        tty.send(b"abc")
        self.assertFalse(
            select.select([tty.events], [], [], 0.2)[0],
            "wait_enter returned before Enter",
        )
        tty.send(b"\n")
        tty.expect(b"done\r\n")
        self.assertEqual(tty.event("exit"), 0)
        tty.pid = None

    def test_ticker_joins_and_leaves_the_terminal_usable(self):
        tty = self.start("ticker")
        tty.expect("ticker: ⠋ working".encode())
        tty.expect("ticker: ⠙ working".encode())
        tty.send(b"s\n")
        tty.expect(b"stopped\r\n")
        self.assertEqual(tty.output, b"")
        self.assertFalse(select.select([tty.master], [], [], 0.4)[0], "ticker drew after stop")
        self.assertEqual(tty.mode(), tty.original)
        tty.send(b"q\n")
        self.assertEqual(tty.event("exit"), 0)
        tty.pid = None
        self.assertEqual(tty.mode(), tty.original)


if __name__ == "__main__":
    unittest.main(verbosity=2)
