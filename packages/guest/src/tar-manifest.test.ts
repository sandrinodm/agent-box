import { describe, expect, it } from 'vite-plus/test';

import { validateDirectoryTarballManifest } from './tar-manifest.ts';

const VALID_MANIFEST = [
  'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
  '-rwxr-xr-x 0/0 1234 2026-01-01 00:00:00 bundle/node',
  'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/bin/',
  '-rwxr-xr-x 0/0 42 2026-01-01 00:00:00 bundle/bin/agent',
  '-rw-r--r-- 0/0 100 2026-01-01 00:00:00 bundle/bin/@scope+pkg_1.0-rc.js',
].join('\n');

describe('validateDirectoryTarballManifest', () => {
  it('accepts a valid directory tarball manifest with trailing newline', () => {
    expect(() => validateDirectoryTarballManifest(`${VALID_MANIFEST}\n`, 'bundle')).not.toThrow();
  });

  it('rejects symlinks and special file modes', () => {
    const symlinkManifest = [
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
      'lrwxrwxrwx 0/0 0 2026-01-01 00:00:00 bundle/link -> /etc/passwd',
    ].join('\n');
    const setuidManifest = [
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
      '-rwsr-xr-x 0/0 100 2026-01-01 00:00:00 bundle/suid',
    ].join('\n');
    expect(() => validateDirectoryTarballManifest(symlinkManifest, 'bundle')).toThrow(
      'Malformed archive manifest line',
    );
    expect(() => validateDirectoryTarballManifest(setuidManifest, 'bundle')).toThrow(
      'Disallowed archive entry mode',
    );
  });

  it('rejects wrong roots, traversal segments, unsafe characters, and duplicate paths', () => {
    const invalidCases = [
      ['drwxr-xr-x 0/0 0 2026-01-01 00:00:00 other/', 'Unexpected or duplicate archive entry path'],
      [
        [
          'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
          '-rw-r--r-- 0/0 1 2026-01-01 00:00:00 bundle/../escape',
        ].join('\n'),
        'Unsafe archive path segment',
      ],
      [
        [
          'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
          '-rw-r--r-- 0/0 1 2026-01-01 00:00:00 bundle/./dot',
        ].join('\n'),
        'Unsafe archive path segment',
      ],
      [
        [
          'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
          '-rw-r--r-- 0/0 1 2026-01-01 00:00:00 bundle/bad$name',
        ].join('\n'),
        'Unsafe archive path segment',
      ],
      [
        [
          'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
          '-rw-r--r-- 0/0 1 2026-01-01 00:00:00 bundle/file',
          '-rw-r--r-- 0/0 1 2026-01-01 00:00:00 bundle/file',
        ].join('\n'),
        'Unexpected or duplicate archive entry path',
      ],
    ] as const;
    for (const [manifest, message] of invalidCases) {
      expect(() => validateDirectoryTarballManifest(manifest, 'bundle')).toThrow(message);
    }
  });

  it('rejects missing root directories and missing parent directories', () => {
    const missingRoot = '-rwxr-xr-x 0/0 10 2026-01-01 00:00:00 bundle/node';
    const missingParent = [
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
      '-rwxr-xr-x 0/0 10 2026-01-01 00:00:00 bundle/bin/agent',
    ].join('\n');
    const fileAsParent = [
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
      '-rw-r--r-- 0/0 10 2026-01-01 00:00:00 bundle/bin',
      '-rwxr-xr-x 0/0 10 2026-01-01 00:00:00 bundle/bin/agent',
    ].join('\n');
    expect(() => validateDirectoryTarballManifest('', 'bundle')).toThrow('missing root directory');
    expect(() => validateDirectoryTarballManifest(missingRoot, 'bundle')).toThrow(
      'missing root directory',
    );
    expect(() => validateDirectoryTarballManifest(missingParent, 'bundle')).toThrow(
      'missing parent directory',
    );
    expect(() => validateDirectoryTarballManifest(fileAsParent, 'bundle')).toThrow(
      'missing parent directory',
    );
  });
});
