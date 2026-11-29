import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vite-plus/test';

import type { BoxDispatchConstraint } from './command.ts';
import type { WizardTty } from './wizard/tty.ts';
import type { WizardBox, WizardMode } from './wizard/types.ts';

import { runWizard } from './wizard.ts';
import {
  KEY_CLICK,
  KEY_DELETE,
  KEY_DOWN,
  KEY_END,
  KEY_EOF,
  KEY_HOME,
  KEY_LEFT,
  KEY_RESIZE,
  KEY_RIGHT,
  KEY_UP,
  KEY_WHEEL_DOWN,
} from './wizard/tty.ts';

const CTRL_C = 3;
const CTRL_D = 4;
const BACKSPACE = 8;
const ENTER = 13;
const ESCAPE = 27;
const DEL = 127;
const COMMAND_EXIT_CODE = 17;
const WHITESPACE = /\s+/gu;

type Input = number | { clickLabel: string };
type WizardFixture = {
  columns?: number;
  rows?: number;
  mode?: WizardMode;
  directory?: string;
  boxes?: Array<WizardBox>;
};

describe('runWizard', () => {
  it('dispatches the previewed argv only after restoring the terminal', () => {
    const result = playWizard([
      KEY_RIGHT,
      KEY_DOWN,
      ENTER,
      ...characters('fix-auth'),
      ENTER,
      KEY_DOWN,
      KEY_RIGHT,
      ENTER,
      KEY_UP,
    ]);
    expect(result.printed).toEqual(['abx codex fix-auth\n']);
    expect(result.commands).toEqual([['codex', 'fix-auth']]);
    expect(result.exitCode).toBe(COMMAND_EXIT_CODE);
    expect(result.remainingInput).toEqual([KEY_UP]);
  });

  it('keeps the list command when Enter is pressed on the default choice', () => {
    const result = playWizard([{ clickLabel: 'List boxes' }, KEY_RIGHT, ENTER]);
    expect(result.printed).toEqual(['abx ls\n']);
    expect(result.commands).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it('dispatches removal with the identity of the selected box', () => {
    const boxes = [
      { id: 'box-first', name: 'first', state: 'stopped' },
      { id: 'box-second', name: 'second', state: 'stopped' },
    ];
    const result = playWizard(
      [{ clickLabel: 'Delete a box' }, { clickLabel: 'second' }, KEY_DOWN, ENTER],
      { mode: 'forced-scratch', boxes },
    );
    expect(result.commands).toEqual([['--no-git', 'rm', 'second']]);
    expect(result.constraints).toEqual([{ kind: 'remove', boxId: 'box-second' }]);
    expect(result.printed).toEqual(['abx --no-git rm second\n']);
  });

  it('only prints a removal command when the saved box identities are unavailable', () => {
    const result = playWizard(
      [
        { clickLabel: 'Delete a box' },
        ...characters('gone'),
        ENTER,
        KEY_DOWN,
        ENTER,
        KEY_UP,
        ENTER,
      ],
      { mode: 'scratch' },
    );
    expect(result.commands).toEqual([]);
    expect(result.printed).toEqual(['abx rm gone\n']);
  });

  it('offers scratch tasks outside Git and keeps the normal command for automatic scratch', () => {
    const result = playWizard([{ clickLabel: 'Open a shell' }, ENTER, KEY_DOWN, ENTER], {
      mode: 'scratch',
    });
    const frames = result.frames.join(' ').replaceAll(WHITESPACE, ' ');
    const header = 'Scratch boxes start with an empty /work that persists.';
    expect(frames).toContain(header + ' Host files stay on the host.');
    expect(frames.split(header)).toHaveLength(result.frames.length + 1);
    expect(frames).toContain('only scratch box for this directory');
    expect(frames).not.toContain('Review work');
    expect(frames).not.toContain('Git');
    expect(result.printed).toEqual(['abx shell\n']);
    expect(result.commands).toEqual([['shell']]);
  });

  it.each([
    ['agent', [ENTER, KEY_DOWN, ENTER, ...characters('test-run'), ENTER], ['codex', 'test-run']],
    ['shell', [KEY_DOWN, ENTER, ENTER], ['shell']],
    ['list', [KEY_DOWN, KEY_DOWN, ENTER], ['ls']],
  ])('previews and dispatches the %s command with the explicit scratch flag', (_, route, args) => {
    const result = playWizard([...route, KEY_DOWN, ENTER], { mode: 'forced-scratch' });
    const command = `abx --no-git ${args.join(' ')}`;
    expect(result.frames.join('\n')).toContain(command);
    expect(result.printed).toEqual([command + '\n']);
    expect(result.commands).toEqual([['--no-git', ...args]]);
  });

  it('repeats the -C directory for workspace commands only', () => {
    const directory = '/tmp/two words';
    const list = playWizard([KEY_DOWN, KEY_DOWN, ENTER, KEY_DOWN, ENTER], {
      mode: 'forced-scratch',
      directory,
    });
    expect(list.printed).toEqual(["abx -C '/tmp/two words' --no-git ls\n"]);
    expect(list.commands).toEqual([['-C', directory, '--no-git', 'ls']]);
    const image = playWizard([KEY_END, KEY_UP, ENTER, ENTER, KEY_DOWN, ENTER], { directory });
    expect(image.commands).toEqual([['image', 'build', 'claude']]);
    const workspace = playWizard([KEY_END, ENTER, KEY_DOWN, ENTER, KEY_DOWN, ENTER], {
      directory,
    });
    expect(workspace.commands).toEqual([['-C', directory, 'workspace', 'ls']]);
  });

  it('keeps global actions available in a forced scratch wizard', () => {
    const auth = playWizard(
      [{ clickLabel: 'Set up authentication' }, ENTER, ENTER, KEY_DOWN, ENTER],
      {
        mode: 'forced-scratch',
      },
    );
    expect(auth.commands).toEqual([['auth', 'set', 'claude']]);
    const image = playWizard([KEY_END, KEY_UP, ENTER, ENTER, KEY_DOWN, ENTER], {
      mode: 'forced-scratch',
    });
    expect(image.commands).toEqual([['image', 'build', 'claude']]);
  });

  it('restores agent selection and valid input on back and resets the confirmation to Keep', () => {
    const result = playWizard([
      ENTER,
      KEY_DOWN,
      ENTER,
      ...characters('fix-auth'),
      ENTER,
      KEY_DOWN,
      ESCAPE,
      ESCAPE,
      KEY_LEFT,
      KEY_RIGHT,
      KEY_RIGHT,
      ENTER,
      ENTER,
    ]);
    expect(result.printed).toEqual(['abx codex fix-auth\n']);
    expect(result.commands).toEqual([]);
  });

  it('restores an unfinished draft and validates it only when submitted', () => {
    const result = playWizard([
      KEY_DOWN,
      ENTER,
      ...characters('repair'),
      KEY_HOME,
      ...characters('--'),
      KEY_HOME,
      ESCAPE,
      ENTER,
      ENTER,
      KEY_DELETE,
      KEY_DELETE,
      ENTER,
      ENTER,
    ]);
    const errors = result.frames.filter((frame) => frame.includes('Names must start with'));
    expect(errors).toHaveLength(1);
    expect(result.printed).toEqual(['abx shell repair\n']);
  });

  it('edits a box name with Home, End, arrows, Backspace, and Delete and lets q be typed', () => {
    const result = playWizard([
      KEY_DOWN,
      ENTER,
      ...characters('xtmp-'),
      KEY_HOME,
      KEY_DELETE,
      ...characters('q'),
      KEY_RIGHT,
      DEL,
      KEY_END,
      BACKSPACE,
      KEY_LEFT,
      ...characters('a'),
      ENTER,
      ENTER,
    ]);
    expect(result.printed).toEqual(['abx shell qmap\n']);
  });

  it('keeps an invalid name on the input screen until it is fixed or cancelled', () => {
    const result = playWizard([KEY_DOWN, ENTER, ...characters('--net off'), ENTER, CTRL_C]);
    const frames = result.frames.join('\n');
    expect(frames).toContain('Names must start with a lowercase letter or digit.');
    expect(frames).not.toContain('Preview command');
    expect(result.printed).toEqual(['Cancelled.\n']);
    expect(result.commands).toEqual([]);
  });

  it('keeps an oversized input invalid even if its truncated prefix could be a box name', () => {
    const name = 'box' + ' '.repeat(400) + 'suffix';
    const result = playWizard([KEY_DOWN, ENTER, ...characters(name), ENTER, CTRL_C]);
    expect(result.frames.join('\n')).toContain(
      'Names must start with a lowercase letter or digit.',
    );
    expect(result.printed).toEqual(['Cancelled.\n']);
  });

  it('leaves a blank box name to the regular shell command', () => {
    const result = playWizard([KEY_DOWN, ENTER, ENTER, KEY_DOWN, ENTER]);
    expect(result.printed).toEqual(['abx shell\n']);
    expect(result.commands).toEqual([['shell']]);
  });

  it('reviews the named box and sets up authentication', () => {
    const review = playWizard([
      KEY_DOWN,
      KEY_DOWN,
      ENTER,
      ...characters('fix-auth'),
      ENTER,
      KEY_DOWN,
      ENTER,
    ]);
    expect(review.commands).toEqual([['diff', 'fix-auth']]);

    const auth = playWizard([
      { clickLabel: 'Set up authentication' },
      KEY_DOWN,
      ENTER,
      KEY_DOWN,
      ENTER,
      KEY_DOWN,
      ENTER,
    ]);
    expect(auth.commands).toEqual([['auth', 'login', 'codex', '--mode', 'device']]);
  });

  it('builds an image for one agent or all available agents', () => {
    const chooseImage = [KEY_END, KEY_UP, ENTER];
    const single = playWizard([...chooseImage, KEY_DOWN, ENTER, KEY_DOWN, ENTER]);
    expect(single.commands).toEqual([['image', 'build', 'codex']]);

    const all = playWizard([...chooseImage, KEY_END, ENTER, KEY_DOWN, ENTER]);
    expect(all.commands).toEqual([['image', 'build']]);
  });

  it('cancels without dispatch from every prompt', () => {
    const routes = [[], [ENTER], [ENTER, ENTER], [KEY_END, ENTER]];
    for (const [index, route] of routes.entries()) {
      const exitKeys = [KEY_EOF, CTRL_C, CTRL_D];
      if (index !== 2) {
        exitKeys.push(...characters('q'));
      }

      for (const key of exitKeys) {
        const result = playWizard([...route, key]);
        expect(result.printed).toEqual(['Cancelled.\n']);
        expect(result.commands).toEqual([]);
        expect(result.exitCode).toBe(0);
      }
    }
  });

  it('redraws once on resize and ignores keys that do not change the page', () => {
    const result = playWizard([KEY_LEFT, KEY_UP, KEY_RESIZE, KEY_DOWN, CTRL_C]);
    expect(result.frames).toHaveLength(3);
    expect(result.frames[0]).not.toEqual(result.frames[1]);
    expect(result.frames[2]).toContain('├─ Open a shell');
  });

  it('accepts pasted text only in the box input', () => {
    const result = playWizard([KEY_DOWN, ENTER, ENTER, KEY_DOWN, ENTER]);
    expect(result.pasteAllowed).toEqual([false, false, true, false, false]);
  });

  it('lets the wheel move the selection and a menu click open an option', () => {
    const result = playWizard([KEY_WHEEL_DOWN, { clickLabel: 'List boxes' }, ENTER]);
    expect(result.frames[1]).toContain('├─ Open a shell');
    expect(result.printed).toEqual(['abx ls\n']);
  });

  it('lets a preview click focus Run while still requiring Enter to dispatch', () => {
    const clickRun = { clickLabel: 'Run command' };
    const result = playWizard([{ clickLabel: 'List boxes' }, clickRun, clickRun, KEY_RIGHT, ENTER]);
    expect(result.remainingInput).toEqual([]);
    expect(result.commands).toEqual([['ls']]);
  });

  it('keeps the whole command when a small viewport cannot display the full preview', () => {
    const result = playWizard([KEY_END, ENTER, ENTER, KEY_DOWN, ENTER, KEY_UP, ENTER], {
      columns: 12,
      rows: 2,
    });
    expect(result.printed).toEqual(['abx workspace\n']);
    expect(result.commands).toEqual([]);
  });

  it('restores the terminal if reading input fails', () => {
    const events: Array<string> = [];
    const terminal = fakeTerminal(() => {
      throw new Error('read failed');
    }, events);
    expect(() => runWizard(terminal, unexpectedDispatch)).toThrow('read failed');
    expect(events).toEqual(['begin', 'frame', 'end']);
  });

  it('gives noninteractive callers a help command', () => {
    const events: Array<string> = [];
    const terminal = fakeTerminal(unexpectedDispatch, events);
    terminal.begin = () => false;
    expect(() => runWizard(terminal, unexpectedDispatch)).toThrow('abx help');
    expect(events).toEqual([]);
  });
});

type WizardPlayResult = {
  commands: Array<Array<string>>;
  constraints: Array<BoxDispatchConstraint | undefined>;
  exitCode: number;
  frames: Array<string>;
  pasteAllowed: Array<boolean>;
  printed: Array<string>;
  remainingInput: Array<Input>;
};

function playWizard(
  keys: Array<Input>,
  { columns = 90, rows = 24, mode = 'git', directory, boxes }: WizardFixture = {},
): WizardPlayResult {
  const remainingInput = [...keys];
  const events: Array<string> = [];
  const frames: Array<string> = [];
  const printed: Array<string> = [];
  const commands: Array<Array<string>> = [];
  const constraints: Array<BoxDispatchConstraint | undefined> = [];
  const pasteAllowed: Array<boolean> = [];
  let resized = false;
  let clickColumn = 0;
  let clickRow = 0;
  const terminal = fakeTerminal((acceptPaste) => {
    pasteAllowed.push(acceptPaste);
    const key = remainingInput.shift() ?? KEY_EOF;
    if (typeof key === 'object') {
      const lines = frames.at(-1)?.split('\r\n') ?? [];
      const row = lines.findIndex((line) => line.includes(key.clickLabel));
      const line = lines[row];
      if (line === undefined) {
        throw new Error('Missing mouse target ' + key.clickLabel);
      }

      clickRow = row + 1;
      clickColumn = line.indexOf(key.clickLabel) + 1;
      return KEY_CLICK;
    }

    if (key === KEY_RESIZE) {
      resized = true;
    }

    return key;
  }, events);
  terminal.columns = () => (resized ? 31 : columns);
  terminal.rows = () => (resized ? 8 : rows);
  terminal.clickColumn = () => clickColumn;
  terminal.clickRow = () => clickRow;
  terminal.write = (message) => {
    if (events.includes('end')) {
      printed.push(message);
    } else {
      frames.push(stripVTControlCharacters(message));
    }
  };
  const exitCode = runWizard(
    terminal,
    (args, constraint) => {
      expect(events).toEqual(['begin', 'end']);
      commands.push(args);
      constraints.push(constraint);
      return COMMAND_EXIT_CODE;
    },
    () => ({ mode, directory, boxes }),
  );
  expect(events).toEqual(['begin', 'end']);

  return { commands, constraints, exitCode, frames, pasteAllowed, printed, remainingInput };
}

function fakeTerminal(readKey: WizardTty['readKey'], events: Array<string>): WizardTty {
  return {
    begin: () => {
      events.push('begin');
      return true;
    },
    end: () => {
      events.push('end');
    },
    readKey,
    columns: () => 90,
    rows: () => 24,
    clickColumn: () => 0,
    clickRow: () => 0,
    write: () => {
      events.push('frame');
    },
  };
}

function characters(value: string): Array<number> {
  return Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
}

function unexpectedDispatch(): never {
  throw new Error('The wizard dispatched an unconfirmed command');
}
