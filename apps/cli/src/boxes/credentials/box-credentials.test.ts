import { networkPolicy } from '@agent-box/network';
import { describe, expect, it } from 'vite-plus/test';

import type { Box } from '../state.ts';

import { newBox } from '../state.ts';
import { verifiedBoxBindings } from './box-credentials.ts';

const BINDING = { name: 'claude-anthropic', env: 'ANTHROPIC_API_KEY', host: 'api.anthropic.com' };

const boxWithoutSelections = (bindings: Box['bindings']): Box => {
  return {
    ...newBox({
      workspaceId: '28045097-e2ed-44dd-b112-cc85eea9059a',
      name: 'task',
      workspacePath: '/src/app',
      base: '7ed015a773180ed678a1a024d4f374ba20b0228c',
      template: 'template-abcdef',
      network: networkPolicy('restricted', [BINDING.host]),
      agents: ['claude'],
      bindings,
    }),
    transcripts: '/abx-test/task/transcripts',
  };
};

describe('verifiedBoxBindings', () => {
  it('grants nothing to a box that recorded no credential selection', () => {
    expect(
      verifiedBoxBindings({ home: '/nonexistent', backend: {} }, boxWithoutSelections([])),
    ).toEqual([]);
  });

  it('rejects recorded bindings that no recorded selection accounts for', () => {
    const box = boxWithoutSelections([BINDING]);
    expect(() => verifiedBoxBindings({ home: '/nonexistent', backend: {} }, box)).toThrow(
      'Credential bindings differ from the recorded box policy.',
    );
  });

  it('refuses to resolve credentials during a pending revocation', () => {
    const box = { ...boxWithoutSelections([]), revoking: 'claude' };
    expect(() => verifiedBoxBindings({ home: '/nonexistent', backend: {} }, box)).toThrow(
      'pending revocation',
    );
  });
});
