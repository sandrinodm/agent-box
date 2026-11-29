import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { ensureTestWorkspace } from './state.fixture.ts';
import { archiveBox, boxDirectory } from './state.ts';
import { makeBox, REPO_ID } from './stop.fixture.ts';
import { boxMounts, createTranscriptStore, ensureTranscriptStore } from './transcripts.ts';

describe('createTranscriptStore', () => {
  it('creates the box directory and its private transcripts at their canonical path', () => {
    withHome((home) => {
      ensureTestWorkspace(home, REPO_ID);
      const box = createTranscriptStore(home, makeBox('task'));
      const directory = boxDirectory(home, box);
      expect(box.transcripts).toBe(join(realpathSync(directory), 'transcripts'));
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(box.transcripts).mode & 0o777).toBe(0o700);
      expect(readdirSync(directory)).toEqual(['transcripts']);
      expect(boxMounts(box)).toEqual([{ host: box.transcripts, guest: '/abx/transcripts' }]);
    });
  });

  it('refuses a workspace that is not registered', () => {
    withHome((home) => {
      expect(() => createTranscriptStore(home, makeBox('task'))).toThrow('not registered');
    });
  });
});

describe('ensureTranscriptStore', () => {
  it('recreates a deleted share inside the box directory', () => {
    withHome((home) => {
      ensureTestWorkspace(home, REPO_ID);
      const box = createTranscriptStore(home, makeBox('task'));
      rmSync(box.transcripts, { recursive: true });
      ensureTranscriptStore(home, box);
      expect(statSync(box.transcripts).mode & 0o7777).toBe(0o700);
    });
  });

  it('rejects a path other than the box directory’s own transcripts', () => {
    withHome((home) => {
      ensureTestWorkspace(home, REPO_ID);
      const box = createTranscriptStore(home, makeBox('task'));
      const elsewhere = realpathSync(mkdtempSync(join(home, 'elsewhere-')));
      expect(() => ensureTranscriptStore(home, { ...box, transcripts: elsewhere })).toThrow(
        'must be a directory you own',
      );
      expect(() =>
        ensureTranscriptStore(home, { ...box, transcripts: join(elsewhere, 'transcripts') }),
      ).toThrow('must be a directory you own');
    });
  });

  it('rejects a symlinked transcripts directory and never recreates an archived box', () => {
    withHome((home) => {
      ensureTestWorkspace(home, REPO_ID);
      const box = createTranscriptStore(home, makeBox('task'));
      const target = join(home, 'target');
      mkdirSync(target, { mode: 0o700 });
      rmSync(box.transcripts, { recursive: true });
      symlinkSync(target, box.transcripts);
      expect(() => ensureTranscriptStore(home, box)).toThrow('must be a directory you own');

      unlinkSync(box.transcripts);
      mkdirSync(box.transcripts, { mode: 0o700 });
      archiveBox(home, box);
      expect(() => ensureTranscriptStore(home, box)).toThrow('must be a directory you own');
      expect(() => statSync(boxDirectory(home, box))).toThrow(/ENOENT/u);
    });
  });
});

const withHome = (action: (home: string) => void): void => {
  const home = mkdtempSync(join(tmpdir(), 'abx-transcripts-'));
  try {
    action(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};
