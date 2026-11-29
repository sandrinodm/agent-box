import { describe, expect, it } from 'vite-plus/test';

import { AGENT_NAMES, requireAgent } from '../../agents.ts';
import { selectMode } from '../auth/configure.ts';
import { authChoices } from './auth-choices.ts';

describe('authChoices', () => {
  it('selects exactly the listed mode with the options it previews', () => {
    for (const agent of AGENT_NAMES) {
      for (const choice of authChoices(agent)) {
        const option = (name: string) => {
          const index = choice.args.indexOf(name);
          return index < 0 ? undefined : choice.args[index + 1];
        };
        const access = option('--access');
        const login = choice.args[1] === 'login';
        const selected = selectMode(
          requireAgent(agent),
          {
            provider: option('--provider'),
            mode: option('--mode') ?? 'api-key',
            access:
              access === 'masked' || access === 'global' || access === 'local' ? access : undefined,
          },
          login ? 'login' : 'set',
        );
        expect(`${selected.provider} / ${selected.mode} · ${choice.label.split(' · ')[1]}`).toBe(
          choice.label,
        );
        expect(selected.kind).toBe(choice.kind);
      }
    }
  });

  it('skips unsupported modes and labels routes by reported status', () => {
    const choices = authChoices('cursor', [
      { provider: 'cursor', mode: 'login', access: 'local', status: 'verified' },
    ]);
    expect(choices).toEqual([
      {
        label: 'cursor / login · local',
        status: 'verified',
        kind: 'native-login',
        args: ['auth', 'set', 'cursor', '--mode', 'login'],
      },
    ]);
  });
});
