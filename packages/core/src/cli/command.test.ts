// SPDX-License-Identifier: GPL-3.0-only

/**
 * The classifier is DEFAULT-DENY, so most of what is worth asserting here is
 * about what it refuses to assume. The dangerous mistakes are asymmetric:
 * calling a write a read runs it with no confirmation, and calling a
 * prompt-returning command `link-ends` abandons a healthy link.
 */

import { describe, expect, it } from 'vitest';
import { classifyCliCommand, cliCommandNeedsConfirmation, parseCliHelp } from './command.js';

describe('classifyCliCommand', () => {
  it('lets a plain read through with no question asked', () => {
    for (const command of ['diff all', 'dump master', 'status', 'version', 'get gov_headspeed']) {
      const verdict = classifyCliCommand(command);
      expect(verdict.effect, command).toBe('read');
      expect(verdict.ending, command).toBe('prompt');
      expect(cliCommandNeedsConfirmation(verdict), command).toBe(false);
    }
  });

  it('splits `set` on the `=`, because that is what the firmware branches on', () => {
    expect(classifyCliCommand('set gov_headspeed').effect).toBe('read');
    expect(classifyCliCommand('set').effect).toBe('read');
    expect(classifyCliCommand('set gov_headspeed = 4400').effect).toBe('writes');
  });

  it('treats a command it does not recognise as a write, and says so', () => {
    const verdict = classifyCliCommand('feature');
    expect(verdict.effect).toBe('writes');
    expect(cliCommandNeedsConfirmation(verdict)).toBe(true);
    // Naming the verb matters: the operator has to be able to tell "heliup does
    // not know this" from "heliup knows this is dangerous".
    expect(verdict.because).toContain('feature');
    expect(verdict.because).toContain('does not recognise');
  });

  it('NEVER sends batch, whichever end of it', () => {
    for (const command of ['batch start', 'batch end', '  BATCH START  ']) {
      const verdict = classifyCliCommand(command);
      expect(verdict.effect, command).toBe('refused');
      expect(verdict.because, command).toContain('save');
    }
  });

  it('refuses a whole pasted dump rather than sending its first line', () => {
    const verdict = classifyCliCommand('set gov_headspeed = 4400\nbatch end\nsave');
    expect(verdict.effect).toBe('refused');
    expect(verdict.because).toContain('one command at a time');
  });

  it('refuses an arming line while heliup is holding the arming mapping back', () => {
    const arming = 'aux 0 0 0 1700 2100 0 0';
    expect(classifyCliCommand(arming).effect).toBe('writes');
    const withheld = classifyCliCommand(arming, { armingWithheld: true });
    expect(withheld.effect).toBe('refused');
    expect(withheld.because).toContain('Resolve');
    // An unused slot is not the arming mapping, and refusing it would be
    // refusing a line that cannot enable arming.
    expect(classifyCliCommand('aux 3 0 0 1500 1500 0 0', { armingWithheld: true }).effect).toBe(
      'writes',
    );
    // Nor is anything else the operator might type.
    expect(classifyCliCommand('get gov_mode', { armingWithheld: true }).effect).toBe('read');
  });

  it('knows only the three commands heliup has watched end the link', () => {
    expect(classifyCliCommand('exit').ending).toBe('link-ends');
    expect(classifyCliCommand('dfu').ending).toBe('link-ends');
    const passthrough = classifyCliCommand('serialpassthrough 5 420000');
    expect(passthrough.ending).toBe('link-ends');
    // The one that does not come back on its own — and on an FC a replug means
    // the flight battery too.
    expect(passthrough.recoverable).toBe(false);
    expect(passthrough.needs.join(' ')).toContain('flight battery');
    // …and asks about all of them, because losing the link is a cost even when
    // nothing is written.
    expect(cliCommandNeedsConfirmation(classifyCliCommand('exit'))).toBe(true);
  });

  it('asks the FC about save rather than claiming to know', () => {
    const save = classifyCliCommand('save');
    expect(save.ending).toBe('may-end');
    expect(save.effect).toBe('writes');
    expect(save.because).toContain('REFUSED');
    for (const uncertain of ['defaults', 'reboot', 'bl', 'msc']) {
      expect(classifyCliCommand(uncertain).ending, uncertain).toBe('may-end');
    }
  });

  it('carries what a motor command needs, not what it costs', () => {
    const verdict = classifyCliCommand('motor 0 1200');
    expect(verdict.effect).toBe('writes');
    expect(verdict.needs).toContain('blades off');
  });

  it('never rewrites the command it was handed', () => {
    expect(classifyCliCommand('  set  gov_headspeed = 4400  ').command).toBe(
      'set  gov_headspeed = 4400',
    );
    expect(classifyCliCommand('').command).toBe('');
    expect(cliCommandNeedsConfirmation(classifyCliCommand(''))).toBe(false);
  });
});

describe('parseCliHelp', () => {
  it('takes command names from column zero and ignores the argument lines', () => {
    const output = [
      'adjrange - configure adjustment ranges',
      '\t<index> <unused> <range channel> <start> <end> <adjustment> <aux channel>',
      'batch - start or end a batch of commands',
      'diff - list configuration changes from default',
      'save - save and reboot',
      '',
    ].join('\r\n');
    expect(parseCliHelp(output)).toEqual(['adjrange', 'batch', 'diff', 'save']);
  });

  it('yields nothing rather than a guess when the output is not a command list', () => {
    expect(parseCliHelp("###ERROR: UNKNOWN COMMAND: 'help'###")).toEqual([]);
    expect(parseCliHelp('')).toEqual([]);
  });
});
