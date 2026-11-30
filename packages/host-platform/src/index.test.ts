import { describe, expect, it } from 'vite-plus/test';

import { detectHostTarget, hostStatus, hostTarget } from './index.ts';

describe('hostTarget', () => {
  it.each([
    ['darwin', 'arm64', 501],
    ['linux', 'x64', 1000],
    ['linux', 'x64', 0],
    ['linux', 'riscv64', 1000],
    ['freebsd', 'x64', undefined],
  ] as const)('drops the support decision of %s %s with euid %s', (os, arch, euid) => {
    const target = detectHostTarget(os, arch);
    const status = hostStatus(target, euid);
    expect(hostTarget(status)).toEqual(target);
    expect(hostTarget(status)).not.toBe(status);
    expect(Object.keys(hostTarget(status))).toEqual(['os', 'arch', 'guestArch']);
  });
});
