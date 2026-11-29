import { vi } from 'vite-plus/test';

// Unit fixtures live on the runner's temporary volume. Exercise the Linux state policy with
// controlled mount types on either OS while retaining real directory, ownership and mode checks.
vi.mock('./linux-mount.ts', () => ({
  linuxMountType: vi.fn<(directory: string) => string>(() => 'ext4'),
  linuxDescriptorMountType: vi.fn<(descriptor: number) => string>(() => 'ext4'),
}));
