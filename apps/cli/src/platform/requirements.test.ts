import { detectHostTarget, hostStatus } from '@agent-box/host-platform';
import { constants } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';

import { requireCommandTools } from './command-requirements.ts';
import { fixturePlatform } from './platform.fixture.ts';
import { inspectRequirements } from './requirements.ts';

describe('host requirements', () => {
  it.each([
    ['x64', 'x64', 'amd64'],
    ['x86_64', 'x64', 'amd64'],
    ['amd64', 'x64', 'amd64'],
    ['arm64', 'arm64', 'arm64'],
    ['aarch64', 'arm64', 'arm64'],
  ])('uses the matching host policy and guest image for %s', (cpu, arch, guestArch) => {
    const target = detectHostTarget('linux', cpu);
    expect(target).toEqual({ os: 'linux', arch, guestArch });
    expect(hostStatus(target, 1500)).toEqual({ ...target, support: 'supported', warning: null });
  });

  it('finds the required macOS tools without looking for KVM', () => {
    const { requirements, host } = inspectRequirements(fixturePlatform());
    expect(host.support).toBe('supported');
    expect(requirements.every((item) => item.ok && item.hint === null)).toBe(true);
    expect(requirements.some((item) => item.name === 'KVM')).toBe(false);
  });

  it('does not require timeout on macOS, where host Git falls back to running without it', () => {
    const platform = fixturePlatform('darwin', 'arm64', 501, {
      executable: (path) => !path.endsWith('/timeout'),
    });
    expect(() => requireCommandTools(platform, 'workspace new')).not.toThrow();
    const { requirements } = inspectRequirements(platform);
    expect(requirements.some((item) => item.name === 'timeout')).toBe(false);
  });

  it.each([
    [
      'git',
      'land',
      'Git 2.39 or later is required at /usr/bin/git. Install or upgrade system Git with sudo apt install git.',
    ],
    [
      'timeout',
      'workspace new',
      'Install GNU timeout at /usr/bin/timeout: sudo apt install coreutils',
    ],
    ['mkfifo', 'land', 'Install mkfifo: sudo apt install coreutils'],
    ['rm', 'land', 'Install rm: sudo apt install coreutils'],
    ['sleep', '_renew-box', 'Install sleep: sudo apt install coreutils'],
    ['sha256sum', 'shell', 'Install sha256sum at /usr/bin/sha256sum: sudo apt install coreutils'],
    [
      'sqlite3',
      'image build',
      'Install the SQLite CLI at /usr/bin/sqlite3: sudo apt install sqlite3',
    ],
  ] as const)('refuses work that needs %s with the package hint', (name, command, hint) => {
    const platform = fixturePlatform('linux', 'arm64', 1500, {
      executable: (path) => !path.endsWith('/' + name),
    });
    expect(() => requireCommandTools(platform, command)).toThrow(
      expect.objectContaining({
        code: 'host-dependency-missing',
        retryable: false,
        hint,
      }),
    );
  });

  it.each([
    ['ID=ubuntu', 'sudo apt install sqlite3'],
    ['ID=derivative\nID_LIKE="rhel fedora"', 'sudo dnf install sqlite'],
    ['ID=opensuse-leap', 'sudo zypper install sqlite3'],
    ['ID=unknown', 'system package manager'],
  ])('selects the OpenCode login remediation from %s', (release, hint) => {
    const platform = fixturePlatform('linux', 'arm64', 1500, {
      executable: () => false,
      osRelease: () => release,
    });
    expect(() => requireCommandTools(platform, 'auth login', { openCodeLogin: true })).toThrow(
      expect.objectContaining({ hint: expect.stringContaining(hint) }),
    );
    expect(() => requireCommandTools(platform, 'auth login')).not.toThrow();
  });

  it.each([
    ['linux', 'git version 2.37.9', false],
    ['linux', 'git version 2.38.5', false],
    ['linux', 'git version 2.39.0', true],
    ['linux', 'git version 2.39.5', true],
    ['darwin', 'git version 2.50.1 (Apple Git-155)', true],
    ['linux', 'git version 3.0.0', true],
    ['linux', '', false],
    ['linux', 'git version 2.39bogus', false],
  ] as const)('checks the system Git version on %s with %j', (os, version, ok) => {
    const platform = fixturePlatform(os, 'arm64', 1500, {
      gitVersion: (path) => {
        expect(path).toBe('/usr/bin/git');
        return version;
      },
    });
    const row = inspectRequirements(platform).requirements.find((item) => item.name === 'git');
    expect(row?.ok).toBe(ok);
  });

  it('refuses unsafe Git before the version probe and gives a manual repair step', () => {
    const error = 'Unsafe executable path: /usr/libexec/git (must be owned by root)';
    const platform = fixturePlatform('linux', 'arm64', 1500, {
      executable: (path) => {
        if (path === '/usr/bin/git') {
          throw new Error(error);
        }

        return true;
      },
      gitVersion: () => {
        throw new Error('unsafe Git must never run');
      },
    });
    const { requirements, install } = inspectRequirements(platform);
    expect(requirements).toContainEqual(
      expect.objectContaining({ name: 'git', unsafe: true, detail: error }),
    );
    expect(install).toMatchObject({
      argv: [],
      needsTerminal: false,
      reason: expect.stringContaining('Repair'),
    });
    expect(() => requireCommandTools(platform, 'workspace new')).toThrow(error);
  });

  it('requires an upgrade of an older distribution Git before workspace writes', () => {
    const platform = fixturePlatform('linux', 'arm64', 1500, {
      gitVersion: () => 'git version 2.38.5',
    });
    expect(() => requireCommandTools(platform, 'workspace new')).toThrow(
      expect.objectContaining({
        code: 'host-dependency-missing',
        hint: expect.stringContaining(
          'Git 2.39 or later is required at /usr/bin/git. Install or upgrade system Git with sudo apt install git.',
        ),
      }),
    );
  });

  it.each([
    ['darwin', 'shasum', 'sha256sum', 'Restore the macOS system tool'],
    ['linux', 'sha256sum', 'shasum', 'sudo apt install coreutils'],
  ] as const)('checks only the native hash tool on %s', (os, selected, other, hint) => {
    const platform = fixturePlatform(os, 'arm64', 1500, {
      executable: (path) => path !== '/usr/bin/' + selected,
    });
    const report = inspectRequirements(platform);
    expect(report.requirements).toContainEqual({
      name: selected,
      ok: false,
      required: true,
      detail: `Missing or not executable: /usr/bin/${selected}`,
      hint: expect.stringContaining(hint),
    });
    expect(report.requirements.map(({ name }) => name)).not.toContain(other);
    expect(report.install?.reason).toContain(hint);
  });

  it('requires a readable and writable KVM character device', () => {
    const missing = fixturePlatform('linux', 'arm64', 1500, { stat: inaccessible });
    const regular = fixturePlatform('linux', 'arm64', 1500, {
      stat: () => ({ uid: 0, gid: 108, mode: 0o660, characterDevice: false }),
    });
    for (const platform of [missing, regular]) {
      expect(() => requireCommandTools(platform, 'run')).toThrow(
        expect.objectContaining({
          code: 'host-dependency-missing',
          hint: expect.stringContaining('Enable hardware virtualization'),
        }),
      );
    }

    const denied = fixturePlatform('linux', 'arm64', 1500, {
      access: (path, mode) => {
        expect(path).toBe('/dev/kvm');
        expect(mode).toBe(constants.R_OK | constants.W_OK);
        inaccessible();
      },
    });
    expect(() => requireCommandTools(denied, 'run')).toThrow(
      expect.objectContaining({
        message: expect.stringContaining('owner=0 group=108 mode=0660'),
        hint: expect.stringContaining('sudo usermod -aG kvm fixture'),
      }),
    );
    expect(inspectRequirements(denied).install).toMatchObject({
      argv: ['sudo', 'usermod', '-aG', 'kvm', 'fixture'],
      needsTerminal: true,
      reason: expect.stringContaining('desktop seat does not apply over SSH'),
    });
  });

  it('uses the actual device group and leaves multi-step KVM repairs manual', () => {
    const denied = fixturePlatform('linux', 'arm64', 1500, {
      access: inaccessible,
      groupName: (gid) => {
        expect(gid).toBe(108);
        return 'virtualization';
      },
    });
    expect(inspectRequirements(denied).install).toEqual({
      argv: [],
      needsTerminal: false,
      reason: expect.stringContaining('group virtualization (GID 108)'),
    });
  });

  it.each([
    { description: 'the account is outside kvm', groups: [1500], status: undefined },
    { description: 'account group membership is unknown', groups: undefined, status: undefined },
    { description: 'the process status is unreadable', groups: [1500, 108], status: undefined },
    {
      description: 'the process already has the kvm GID',
      groups: [1500, 108],
      status: procStatus(60, 50, 1500, [108, 1500]),
    },
  ])('keeps the existing KVM repair when $description', ({ groups, status }) => {
    const denied = fixturePlatform('linux', 'arm64', 1500, {
      access: inaccessible,
      accountGroups: () => groups,
      processFile: (pid, file) => (pid === 'self' && file === 'status' ? status : undefined),
    });
    expect(inspectRequirements(denied).install).toEqual({
      argv: ['sudo', 'usermod', '-aG', 'kvm', 'fixture'],
      needsTerminal: true,
      reason:
        'Check read and write permissions on /dev/kvm, owned by group kvm (GID 108). ' +
        'Access granted at a desktop seat does not apply over SSH. ' +
        'If your account is missing from kvm, run sudo usermod -aG kvm fixture and log in again.',
    });
  });

  it.each([
    {
      description: 'a multiplexer service launched by the systemd user manager',
      files: {
        '60/cgroup': '0::/user.slice/user-1500.slice/user@1500.service/app.slice/hc-hold.service\n',
        '50/cgroup': '0::/user.slice/user-1500.slice/user@1500.service/app.slice/hc-hold.service\n',
        '50/comm': 'herdr-core\n',
        '40/cgroup': '0::/user.slice/user-1500.slice/user@1500.service/init.scope\n',
        '40/comm': 'systemd\n',
      },
      culprit: 'Your systemd user manager (PID 40)',
      advice: 'Run loginctl terminate-user fixture (ends all sessions) or reboot.',
    },
    {
      description: 'the systemd user manager on cgroup v1 with unreadable comm',
      files: {
        '40/cgroup':
          '2:cpu:/\n1:name=systemd:/user.slice/user-1500.slice/user@1500.service/init.scope\n',
        '40/comm': undefined,
      },
      culprit: 'Your systemd user manager (PID 40)',
      advice: 'Run loginctl terminate-user fixture (ends all sessions) or reboot.',
    },
    {
      description: 'a multiplexer outside the user manager',
      files: {},
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a multiplexer whose parent status is hidden',
      files: { '1/status': undefined },
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a multiplexer after a UID change mid-chain',
      files: {
        '40/status': procStatus(40, 30),
        '30/status': procStatus(30, 20, 0),
        '20/status': procStatus(20, 1),
      },
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a multiplexer with a cycle in its ancestry',
      files: { '40/status': procStatus(40, 50) },
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a multiplexer whose parent status has a mismatched PID',
      files: { '1/status': procStatus(2, 0) },
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a process named systemd outside the manager scope',
      files: {
        '40/cgroup':
          '2:cpu:/user@1500.service/init.scope\n0::/user@1500.service/init.scope/child\n',
        '40/comm': 'systemd\n',
      },
      culprit: 'systemd (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a process with terminal control characters in its name',
      files: { '40/comm': 'tmux\u001b[31m\t\n' },
      culprit: String.raw`tmux\u001b[31m\u0009 (PID 40)`,
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a multiplexer with unreadable cgroup membership',
      files: { '40/cgroup': undefined },
      culprit: 'tmux: server (PID 40)',
      advice: 'Restart it from a fresh login.',
    },
    {
      description: 'a process with an unreadable name',
      files: { '40/comm': undefined },
      culprit: 'Process 40',
      advice: 'Restart it from a fresh login.',
    },
  ])('reports a manual KVM fix for stale groups inherited from $description', (scenario) => {
    const files = new Map(
      Object.entries({
        'self/status': procStatus(60, 50),
        '50/status': procStatus(50, 40),
        '40/status': procStatus(40, 1),
        '40/comm': 'tmux: server\n',
        '40/cgroup': '0::/user.slice/user-1500.slice/session-3.scope\n',
        '1/status': procStatus(1, 0, 0, []),
        ...scenario.files,
      }),
    );
    const cgroupReads: Array<number | 'self'> = [];
    const denied = fixturePlatform('linux', 'arm64', 1500, {
      access: inaccessible,
      accountGroups: (user) => {
        expect(user).toBe('fixture');
        return [1500, 108];
      },
      processFile: (pid, file) => {
        if (file === 'cgroup') {
          cgroupReads.push(pid);
        }

        return files.get(`${pid}/${file}`);
      },
    });

    const reason =
      `This session predates the kvm group change. ${scenario.culprit} still lacks kvm. ` +
      `${scenario.advice} For one command, use sg kvm -c '<abx command>'.`;
    const { install, requirements } = inspectRequirements(denied);
    expect(install).toEqual({ argv: [], needsTerminal: false, reason });
    expect(requirements.find(({ name }) => name === 'KVM')?.hint).toBe(reason);
    expect(cgroupReads).toEqual([40]);
  });

  it.each(['darwin', 'linux'])('reports mkfs.ext4 as advisory on %s', (os) => {
    const platform = fixturePlatform(os, 'arm64', 1500, {
      executable: (path) => !path.endsWith('/mkfs.ext4'),
    });
    const { requirements, install } = inspectRequirements(platform);
    expect(requirements).toContainEqual(
      expect.objectContaining({ name: 'mkfs.ext4', ok: false, required: false }),
    );
    expect(requirements.map(({ name }) => name)).not.toContain('sh');
    expect(install).toBeNull();
    expect(() => requireCommandTools(platform, 'image build')).not.toThrow();
  });

  it.each([
    ['arm64', 'arm64', 'e62323b2c0489b69bc7301816b3f20e1f3692978423d43bb3f1604dcfe13498a'],
    ['x64', 'x86_64', 'e3bd8e348e3c7eda4cca44fc120cd37ef5aa8f9330c827cb025b5df36fcf49b4'],
  ])('reports the pinned verified Linux install on %s', (arch, releaseArch, digest) => {
    const platform = fixturePlatform('linux', arch, 1500, {
      backend: () => ({
        binary: '/bin/smolvm',
        supported: false,
        version: 'old',
        error: 'wrong version',
      }),
    });
    expect(() => requireCommandTools(platform, 'run')).toThrow(
      expect.objectContaining({
        code: 'host-dependency-missing',
        hint: expect.stringContaining(
          `printf '%s\\n' '${digest}  smolvm-1.38.2-linux-${releaseArch}.tar.gz' | sha256sum -c -`,
        ),
      }),
    );
  });

  it('reports optional utilities and scopes hard dependencies to their callers', () => {
    const platform = fixturePlatform('linux', 'arm64', 1500, {
      executable: (path) => path === '/usr/bin/sqlite3' || path === '/usr/bin/sha256sum',
    });
    expect(inspectRequirements(platform).requirements).toContainEqual(
      expect.objectContaining({ name: 'pass', ok: false, required: false }),
    );
    expect(() => requireCommandTools(platform, 'shell', { scratch: true })).not.toThrow();
  });
});

function procStatus(pid: number, parent: number, uid = 1500, groups = [uid]): string {
  return (
    `Pid:\t${pid}\nPPid:\t${parent}\n` +
    `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${uid}\t${uid}\t${uid}\t${uid}\n` +
    `Groups:\t${groups.join(' ')}\n`
  );
}

const inaccessible = (): never => {
  throw new Error('inaccessible');
};
