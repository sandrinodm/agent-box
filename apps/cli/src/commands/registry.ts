import type { Command } from './command.ts';

import { authCommand } from './auth/auth-command.ts';
import { diffCommand } from './diff/diff-command.ts';
import { helpCommand } from './help.ts';
import { imageCommand } from './image.ts';
import { landCommand } from './land.ts';
import { listCommand } from './ls.ts';
import { netCommand } from './net.ts';
import { removeCommand } from './rm.ts';
import { runCommand } from './run.ts';
import { shellCommand } from './shell.ts';
import { skillCommand } from './skill.ts';
import { statusCommand } from './status.ts';
import { stopCommand } from './stop.ts';
import { tuiCommand } from './tui.ts';
import { wizardCommand } from './wizard.ts';
import { workspaceCommand } from './workspace.ts';

/**
 * The public CLI surface in the order shown by help and the agent reference.
 */
export const COMMANDS: ReadonlyArray<Command> = [
  runCommand,
  shellCommand,
  listCommand,
  netCommand,
  stopCommand,
  removeCommand,
  workspaceCommand,
  diffCommand,
  landCommand,
  statusCommand,
  imageCommand,
  authCommand,
  skillCommand,
  tuiCommand,
  wizardCommand,
  helpCommand,
];
