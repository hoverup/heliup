// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { DumpParseError, matchDumpToAircraft, parseDumpMetadata } from './dump.js';

// Shaped exactly like a real Goosky S2 Ultra `diff all`.
const REAL_DUMP = [
  '# version',
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8',
  '',
  '# start the command batch',
  'batch start',
  '',
  'board_name GOOSKY_F4MINI',
  'board_design RTFL',
  'manufacturer_id GSKY',
  'mcu_id 001000aa1111222200040a01',
  'signature ',
  '',
  '# name: S2 Ultra',
  '',
  '# servo',
  'servo 1 1444 -650 650 535 535 400 60 2',
  '',
  '# master',
  'set gov_headspeed = 4400',
  'set name = S2 Ultra',
  '',
  '# save configuration',
  'save',
].join('\n');

describe('parseDumpMetadata', () => {
  it('identifies a real Rotorflight dump', () => {
    const meta = parseDumpMetadata(REAL_DUMP);
    expect(meta).toMatchObject({
      firmwareVersion: '4.5.1',
      targetName: 'STM32F405',
      mcuId: '001000aa1111222200040a01',
      boardName: 'GOOSKY_F4MINI',
      craftName: 'S2 Ultra',
    });
    // batch/save/comments/blanks are not replayable commands; the eight that
    // remain are board_name, board_design, manufacturer_id, mcu_id,
    // signature, servo, and the two `set` lines.
    expect(meta.commandCount).toBe(8);
  });

  it('tells a diff from an absolute dump', () => {
    expect(parseDumpMetadata(REAL_DUMP).kind).toBe('unknown');
    expect(parseDumpMetadata(`# diff all\n${REAL_DUMP}`).kind).toBe('diff');
    expect(parseDumpMetadata(`# dump all\n${REAL_DUMP}`).kind).toBe('dump');
  });

  it('handles CRLF files, as saved from a terminal on any OS', () => {
    expect(parseDumpMetadata(REAL_DUMP.replace(/\n/g, '\r\n')).mcuId).toBe(
      '001000aa1111222200040a01',
    );
  });

  it('refuses text that is not a config dump', () => {
    expect(() => parseDumpMetadata('hello world\nthis is my shopping list')).toThrowError(
      DumpParseError,
    );
    expect(() => parseDumpMetadata('')).toThrowError(/no CLI commands/);
    // Commands but no identity at all: not safe to treat as a config.
    expect(() => parseDumpMetadata('set gov_headspeed = 4400')).toThrowError(/refusing/);
  });
});

describe('matchDumpToAircraft', () => {
  const meta = parseDumpMetadata(REAL_DUMP);

  it('confirms the dump belongs to this board', () => {
    expect(matchDumpToAircraft(meta, '001000aa1111222200040a01')).toBe('match');
    expect(matchDumpToAircraft(meta, '001000aa1111222200040a01'.toUpperCase())).toBe('match');
  });

  it('flags another helicopter’s config — wrong trims are a damage risk', () => {
    expect(matchDumpToAircraft(meta, 'cafe0123beef4567deadd00d')).toBe('mismatch');
  });

  it('says so when identity cannot be proven', () => {
    expect(matchDumpToAircraft(meta, undefined)).toBe('unknown');
    const anonymous = parseDumpMetadata('board_name GOOSKY_F4MINI\nset gov_headspeed = 4400');
    expect(matchDumpToAircraft(anonymous, '001000aa11')).toBe('unknown');
  });
});
