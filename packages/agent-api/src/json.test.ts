import { describe, expect, it } from 'vite-plus/test';

import { isRecord, parseJsonLines } from './json.ts';

describe('parseJsonLines', () => {
  it('decodes one value per line and ignores surrounding whitespace', () => {
    expect(parseJsonLines('\n{"type":"a"}\n[1]\n"text"\n')).toEqual([{ type: 'a' }, [1], 'text']);
  });

  it('rejects the whole output when any line is malformed or blank', () => {
    expect(parseJsonLines('{"type":"a"}\nnot json\n{"type":"b"}')).toBeUndefined();
    expect(parseJsonLines('{"type":"a"}\n\n{"type":"b"}')).toBeUndefined();
    expect(parseJsonLines('')).toBeUndefined();
  });

  it('drops malformed lines when asked to skip them', () => {
    expect(parseJsonLines('log line\n{"type":"a"}\n\n{"type":"b"}', 'skip')).toEqual([
      { type: 'a' },
      { type: 'b' },
    ]);
    expect(parseJsonLines('', 'skip')).toEqual([]);
  });
});

describe('isRecord', () => {
  it('accepts only plain objects', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord('text')).toBe(false);
  });
});
