// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { baudRate, parseCommandLine, requireKnownOptions } from './args.js';
import { CommandError, EXIT, Refusal, exitCodeFor } from './exit.js';
import { Output, nullable } from './output.js';
import { resolveAircraft } from './context.js';
import type { Aircraft } from '@heliup/core';

describe('parseCommandLine', () => {
  it('splits the command from its subcommand and options', () => {
    const args = parseCommandLine(['snapshot', 'export', 'snap-1', '--json']);
    expect(args.command).toBe('snapshot');
    expect(args.rest).toEqual(['export', 'snap-1']);
    expect(args.options['json']).toBe(true);
  });

  it('rejects an option nobody declared', () => {
    expect(() => parseCommandLine(['plan', '--force'])).toThrow(CommandError);
  });

  // An accepted-and-ignored flag is a lie about what heliup is doing.
  it('rejects an option this command does not take, even though it exists', () => {
    const args = parseCommandLine(['fleet', '--all-fields']);
    expect(() => requireKnownOptions(args, 'fleet', [])).toThrow(/--all-fields/);
    expect(() => requireKnownOptions(args, 'show', ['all-fields'])).not.toThrow();
  });

  it('refuses a baud rate that is not a positive whole number', () => {
    expect(baudRate(parseCommandLine(['detect', '--baud', '420000']))).toBe(420000);
    expect(() => baudRate(parseCommandLine(['detect', '--baud', 'fast']))).toThrow(CommandError);
    expect(() => baudRate(parseCommandLine(['detect', '--baud', '-1']))).toThrow(CommandError);
  });
});

describe('exit codes', () => {
  // The distinction the whole scheme exists for: an operator who reads "failed"
  // where heliup means "declined, and your hardware is untouched" reads the safe
  // answer as the dangerous one.
  it('maps a refusal to 3 and everything else to 1', () => {
    expect(exitCodeFor(new Refusal('no'))).toBe(EXIT.refused);
    expect(exitCodeFor(new CommandError('broke'))).toBe(EXIT.error);
    expect(exitCodeFor(new Error('broke'))).toBe(EXIT.error);
  });
});

function sinks(): { out: string[]; err: string[]; sinks: { out(t: string): void; err(t: string): void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sinks: { out: (t) => out.push(t), err: (t) => err.push(t) } };
}

describe('Output', () => {
  it('puts human text on stdout in the default mode', () => {
    const s = sinks();
    const output = new Output(s.sinks, false);
    output.line('hello');
    output.record({ type: 'ignored' });
    expect(s.out.join('')).toBe('hello\n');
    expect(s.err).toEqual([]);
  });

  // So `heliup show --json > file` yields records and a terminal that still
  // says what happened.
  it('moves human text to stderr under --json and puts records on stdout', () => {
    const s = sinks();
    const output = new Output(s.sinks, true);
    output.line('hello');
    output.record({ type: 'device', version: null });
    expect(s.err.join('')).toBe('hello\n');
    expect(s.out.join('')).toBe('{"type":"device","version":null}\n');
  });

  it('always puts a payload on stdout and a problem on stderr, in both modes', () => {
    for (const json of [false, true]) {
      const s = sinks();
      const output = new Output(s.sinks, json);
      output.payload('# diff all\n');
      output.problem('declined');
      expect(s.out.join('')).toBe('# diff all\n');
      expect(s.err.join('')).toBe('declined\n');
    }
  });

  it('turns absent into null with the key kept', () => {
    expect(JSON.stringify({ version: nullable(undefined) })).toBe('{"version":null}');
  });
});

const aircraft = (id: string, name: string): Aircraft => ({
  id,
  name,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  devices: {},
  snapshots: [],
});

describe('resolveAircraft', () => {
  it('uses the only aircraft when there is one', () => {
    expect(resolveAircraft([aircraft('a', 'Blade')], undefined).id).toBe('a');
  });

  // heliup will not export one helicopter's swashplate geometry under another's
  // name, so an ambiguous selector is a refusal rather than a first match.
  it('refuses to guess between several, and refuses an ambiguous prefix', () => {
    const fleet = [aircraft('abc', 'Blade'), aircraft('abd', 'Goosky')];
    expect(() => resolveAircraft(fleet, undefined)).toThrow(Refusal);
    expect(() => resolveAircraft(fleet, 'ab')).toThrow(Refusal);
    expect(resolveAircraft(fleet, 'abc').id).toBe('abc');
    expect(resolveAircraft(fleet, 'Goosky').id).toBe('abd');
  });

  it('says heliup has never met one, rather than refusing', () => {
    expect(() => resolveAircraft([], undefined)).toThrow(CommandError);
  });
});
