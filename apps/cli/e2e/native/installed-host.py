"""Link only host.o through the production FFI signatures and test a disposable install."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[4]
SYMBOLS = {"abx_exec", "abx_spawn_wait", "abx_spawn_worker", "abx_lock", "abx_unlock"}


def check_install(directory):
    source = ROOT / "apps/cli/e2e/native/host-probe.ts"
    manifest = json.loads((ROOT / "apps/cli/native/ffi.json").read_text())
    manifest["functions"] = [fn for fn in manifest["functions"] if fn["symbol"] in SYMBOLS]
    assert {fn["symbol"] for fn in manifest["functions"]} == SYMBOLS
    target = os.uname()
    manifest["libraries"] = [str(ROOT / "build" / f"{target.sysname.lower()}-{target.machine}" / "host.o")]
    ffi = directory / "ffi.json"
    ffi.write_text(json.dumps(manifest))
    probe = directory / "host-probe"
    subprocess.run([ROOT / "node_modules/.bin/scriptc", "build", source, "--ffi", ffi,
                    "--no-keep-llvm", "-o", probe], cwd=directory, check=True)
    installed = directory / "bin/host-probe"
    installed.parent.mkdir()
    subprocess.run(["install", "-m", "0755", probe, installed], check=True)
    alias = directory / "symlink"
    alias.symlink_to(installed)
    subprocess.run(["file", installed], check=True)
    if sys.platform == "linux":
        versions = subprocess.check_output(["readelf", "--version-info", installed], text=True)
        requirements = re.findall(r'Name: GLIBC_([0-9.]+)', versions)
        print("highest required GLIBC_" + max(requirements, key=lambda v: tuple(map(int, v.split(".")))))
    env = {"AMBIENT_PROBE": "must-be-absent"}
    target = directory / "child"
    target.write_text('#!/bin/sh\ntest "$PROBE" = "" && test -z "$AMBIENT_PROBE" && '
                      'test "$ABX_PROBE" = installed-worker && exit 37\nexit 1\n')
    target.chmod(0o700)
    for op in ("exec", "wait"):
        result = subprocess.run([alias, op, target], env=env, timeout=5)
        assert result.returncode == 37, (op, result.returncode)
        print(op, "exit 37, explicit environment")
    lock = directory / "lock"
    subprocess.run([alias, "lock", lock], env=env, check=True, timeout=5)
    assert lock.stat().st_mode & 0o777 == 0o600
    print("lock acquired and released")
    cases = ["symlink"]
    if sys.platform == "linux":
        cases.append("replacement")
    for case in cases:
        report = directory / case if case != "symlink" else directory / "symlink-receipt"
        command = [alias, "launch", report]
        original = installed.stat().st_ino
        if case == "replacement":
            replacement = directory / "next"
            shutil.copy("/bin/false", replacement)
            command.extend([installed, replacement])
        subprocess.run(command, env=env, check=True, timeout=5)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not (report.exists() and report.stat().st_size):
            time.sleep(0.01)
        assert report.read_text() == "installed-worker"
        if case == "replacement":
            assert installed.stat().st_ino != original
            assert subprocess.run([alias], env=env, timeout=5).returncode == 1
        print(f"{case}: original worker receipt, launching inode {original}, "
              f"installed inode {installed.stat().st_ino}")


if __name__ == "__main__":
    assert os.geteuid() != 0
    with tempfile.TemporaryDirectory() as temp:
        check_install(Path(temp))
