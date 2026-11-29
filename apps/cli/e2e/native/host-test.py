"""Drive the native ABI across real process, descriptor, and controlling-terminal boundaries."""
import errno
import os
import pty
import pwd
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

DRIVER = str(Path(sys.argv.pop(1)).resolve())
ENV = {"AMBIENT_PROBE": "must-be-absent"}


def read_byte(fd, expected):
    if not select.select([fd], [], [], 5)[0]:
        raise AssertionError(f"timeout waiting for {expected!r}")
    actual = os.read(fd, 1)
    if actual != expected:
        raise AssertionError(f"expected {expected!r}, got {actual!r}")


class HostTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.report = self.tmp / "report"

    def command(self, *args, status=0):
        child = subprocess.Popen([DRIVER, *args], env=ENV, start_new_session=True)
        try:
            self.assertEqual(child.wait(timeout=5), status, args)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
        return child.pid

    def receipt(self):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self.report.exists() and self.report.stat().st_size:
                return int(self.report.read_text())
            time.sleep(0.01)
        self.fail("child never wrote its receipt")

    def inspected(self, op, setup="open"):
        mode = "worker" if op == "worker" else setup
        launcher = self.command(op, setup, DRIVER, "inspect", mode, self.report)
        child = self.receipt()
        self.assertEqual(child == launcher, op == "exec")
        self.report.unlink()

    def test_nss_account(self):
        env = {"USER": "spoofed", "HOME": "/spoofed", "LOGNAME": "spoofed"}
        record = subprocess.check_output([DRIVER, "account"], env=env, timeout=5, text=True)
        account = pwd.getpwuid(os.geteuid())
        self.assertEqual(record.removesuffix("\n").split(":"),
                         [account.pw_name, "x", str(account.pw_uid), str(account.pw_gid),
                          "", account.pw_dir, ""])

    def test_exec_descriptors_pid_and_environment(self):
        self.inspected("exec")
        self.inspected("exec", "closed")

    def test_wait_descriptors_and_environment(self):
        self.inspected("wait")
        if sys.platform == "darwin":
            # Darwin's explicit stdio inherit actions reject a closed descriptor.
            self.command("wait", "closed", DRIVER, "inspect", "closed", self.report,
                         status=errno.EBADF)
            self.assertFalse(self.report.exists())
        else:
            self.inspected("wait", "closed")

    def test_worker_descriptors_stdio_and_reparenting(self):
        self.inspected("worker")
        self.inspected("worker", "closed")
        # A foreground launcher really has a controlling tty for the worker to lose.
        pid, terminal = pty.fork()
        if pid == 0:
            os.execve(DRIVER, [DRIVER, "worker", "open", DRIVER, "inspect", "worker",
                               str(self.report)], ENV)
        try:
            self.assertNotEqual(self.receipt(), pid)
            self.assertEqual(os.waitpid(pid, 0), (pid, 0))
        finally:
            os.close(terminal)

    def test_launcher_returns_while_detached_worker_is_alive(self):
        gate = self.tmp / "release-worker"
        launcher = self.command("worker", "open", DRIVER, "inspect", "worker", self.report, gate)
        self.assertFalse(self.report.exists())
        gate.touch()
        self.assertNotEqual(self.receipt(), launcher)

    def test_exec_and_spawn_failures_and_child_status(self):
        self.report.touch(mode=0o600)
        for op in ("exec", "wait"):
            self.command(op, "enoent", self.tmp / "missing",
                         status=127 if op == "exec" else errno.ENOENT)
            self.command(op, "eacces", self.report,
                         status=126 if op == "exec" else errno.EACCES)
            for status in (37, 126, 127):
                self.command(op, "open", "/bin/sh", "-c", f"exit {status}", status=status)
        self.command("wait", "open", "/bin/sh", "-c", "kill -TERM $$", status=143)

    def test_detached_exec_errno_with_closed_stdio(self):
        self.command("worker", "closed-big", DRIVER, "inspect", "worker", self.report,
                     status=errno.E2BIG)
        self.assertFalse(self.report.exists())

    def test_original_mask_and_ignored_disposition(self):
        self.command("wait", "mask", DRIVER, "signals", status=37)

    def test_parent_only_signal_delivery_and_interrupted_wait(self):
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT):
            with subprocess.Popen([DRIVER, "wait", "open", DRIVER, "listen"], env=ENV,
                                  stdout=subprocess.PIPE, start_new_session=True) as parent:
                try:
                    read_byte(parent.stdout.fileno(), b"R")
                    parent.send_signal(signal.SIGUSR1)
                    parent.send_signal(sig)
                    if sig in (signal.SIGINT, signal.SIGQUIT):
                        read_byte(parent.stdout.fileno(), b"I" if sig == signal.SIGINT else b"Q")
                        parent.send_signal(signal.SIGTERM)
                        sig = signal.SIGTERM
                    self.assertEqual(parent.wait(timeout=5), 128 + sig)
                finally:
                    if parent.poll() is None:
                        os.killpg(parent.pid, signal.SIGKILL)

    def test_keyboard_delivery_once_in_foreground_group(self):
        for key, expected in ((b"\x03", b"I"), (b"\x1c", b"Q")):
            pid, terminal = pty.fork()
            if pid == 0:
                import termios
                settings = termios.tcgetattr(0)
                settings[3] &= ~termios.ECHO
                settings[3] |= termios.ISIG
                termios.tcsetattr(0, termios.TCSANOW, settings)
                os.execve(DRIVER, [DRIVER, "wait", "open", DRIVER, "listen"], ENV)
            try:
                read_byte(terminal, b"R")
                # Queue the keyboard signal separately in the parent. A duplicate
                # relay after SIGCONT can no longer coalesce with the child's signal.
                os.kill(pid, signal.SIGSTOP)
                os.waitpid(pid, os.WUNTRACED)
                os.write(terminal, key)
                read_byte(terminal, expected)
                os.kill(pid, signal.SIGCONT)
                self.assertFalse(select.select([terminal], [], [], 0.3)[0])
                os.kill(pid, signal.SIGTERM)
                self.assertTrue(select.select([terminal], [], [], 5)[0])
                self.assertEqual(os.waitpid(pid, 0)[1], 143 << 8)
            finally:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.close(terminal)

    def test_lock_type_nofollow_contention_and_release(self):
        lock = self.tmp / "lock"
        with subprocess.Popen([DRIVER, "hold", lock], env=ENV, stdout=subprocess.PIPE,
                              stdin=subprocess.PIPE) as owner:
            try:
                read_byte(owner.stdout.fileno(), b"R")
                self.command("lock", lock, status=errno.EWOULDBLOCK)
                self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
                owner.stdin.write(b"x")
                owner.stdin.flush()
                self.assertEqual(owner.wait(timeout=5), 0)
            finally:
                if owner.poll() is None:
                    owner.kill()
        self.command("lock", lock)
        link = self.tmp / "link"
        link.symlink_to(lock)
        self.command("lock", link, status=errno.ELOOP)
        fifo = self.tmp / "fifo"
        os.mkfifo(fifo)
        self.command("lock", fifo, status=errno.EACCES)

    # Linux adds atomic fd-table isolation and the existing private-mode check.
    if sys.platform == "linux":
        def test_thread_opens_fd_after_close_range(self):
            self.inspected("exec", "race")

        def test_unavailable_close_range_stops_exec_and_detach(self):
            for op, status in (("exec", 126), ("worker", errno.ENOSYS)):
                self.command(op, "unsupported", DRIVER, "inspect", "worker", self.report,
                             status=status)
                self.assertFalse(self.report.exists())

        def test_failed_setsid_stops_worker(self):
            self.command("worker", "detach-failure", DRIVER, "inspect", "worker", self.report,
                         status=errno.EPERM)
            self.assertFalse(self.report.exists())

        def test_existing_lock_permissions(self):
            self.report.touch(mode=0o600)
            for mode in (0o644, 0o620, 0o601, 0o4600):
                self.report.chmod(mode)
                self.command("lock", self.report, status=errno.EACCES)
            self.report.chmod(0o600)
            self.command("lock", self.report)


if __name__ == "__main__":
    unittest.main(verbosity=2)
