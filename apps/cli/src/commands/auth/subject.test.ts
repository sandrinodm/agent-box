import { describe, expect, it } from 'vite-plus/test';

import { AGENT_NAMES } from '../../agents.ts';
import { UsageError } from '../usage-error.ts';
import { resolveAuthAgent, resolveAuthSubject } from './subject.ts';

const resolveUnknownSubject = () => resolveAuthSubject('claud');

describe('resolveAuthSubject', () => {
  it('resolves every built-in agent and the github subject', () => {
    for (const name of AGENT_NAMES) {
      expect(resolveAuthSubject(name)).toMatchObject({ id: name });
    }

    expect(resolveAuthSubject('github')).toBe('github');
  });

  it('names the value, a close match and every known subject for an unknown one', () => {
    expect(resolveUnknownSubject).toThrow(UsageError);
    expect(resolveUnknownSubject).toThrow('Unknown auth subject "claud".');
    expect(resolveUnknownSubject).toThrow('Did you mean claude?');
    expect(resolveUnknownSubject).toThrow(`Choose ${[...AGENT_NAMES, 'github'].join(', ')}.`);
  });

  it('does not accept a different case', () => {
    expect(() => resolveAuthSubject('GitHub')).toThrow('Unknown auth subject "GitHub".');
  });
});

describe('resolveAuthAgent', () => {
  it('resolves an agent', () => {
    expect(resolveAuthAgent('codex', 'login')).toMatchObject({ id: 'codex' });
  });

  it('rejects github for a command that applies only to agents', () => {
    expect(() => resolveAuthAgent('github', 'verify')).toThrow(
      'abx auth verify does not apply to github.',
    );
    expect(() => resolveAuthAgent('github', 'verify')).toThrow(UsageError);
  });

  it('lists only agents for an unknown name', () => {
    expect(() => resolveAuthAgent('nobody', 'login')).toThrow(`Choose ${AGENT_NAMES.join(', ')}.`);
  });
});
