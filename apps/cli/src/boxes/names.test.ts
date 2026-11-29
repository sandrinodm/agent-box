import { describe, expect, it } from 'vite-plus/test';

import { defaultBoxName, validateBoxName } from './names.ts';

const TASK_NAME = /^task-[a-f0-9]{8}$/u;

describe('validateBoxName', () => {
  it('accepts lowercase names of up to 40 characters', () => {
    for (const name of ['a', '0', 'fix-auth', 'a-b-c', '1st', 'a'.repeat(40)]) {
      expect(validateBoxName(name)).toBe(name);
    }
  });

  it('rejects names that could leave a ref, path or socket name', () => {
    const rejected = [
      '',
      'Fix',
      '-fix',
      'a_b',
      'a.b',
      'a/b',
      '../x',
      'a b',
      'a\nb',
      'ü',
      'a'.repeat(41),
    ];
    for (const name of rejected) {
      expect(() => validateBoxName(name)).toThrow(
        'Names must start with a lowercase letter or digit.',
      );
    }
  });
});

describe('defaultBoxName', () => {
  it('names the box after a task branch', () => {
    expect(defaultBoxName('refs/heads/fix-login')).toBe('fix-login');
  });

  it('turns other characters into single dashes and trims them', () => {
    expect(defaultBoxName('refs/heads/Feature/Add_Thing!')).toBe('feature-add-thing');
    expect(defaultBoxName('refs/heads/--x--')).toBe('x');
    expect(defaultBoxName('refs/heads/a//b')).toBe('a-b');
  });

  it('shortens a long branch to a valid name', () => {
    const name = defaultBoxName('refs/heads/' + 'long-branch-'.repeat(10));
    expect(name.length).toBeLessThanOrEqual(40);
    expect(validateBoxName(name)).toBe(name);
  });

  it('generates a task name for the default branches, no branch and unusable branches', () => {
    for (const branch of [
      'refs/heads/main',
      'refs/heads/master',
      null,
      'refs/heads/!!!',
      'refs/heads/',
    ]) {
      expect(defaultBoxName(branch)).toMatch(TASK_NAME);
    }
  });

  it('generates a different task name each time', () => {
    const names = new Set(Array.from({ length: 5 }, () => defaultBoxName(null)));
    expect(names.size).toBeGreaterThan(1);
  });
});
