// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { headerMcuTarget, parseResourceAssignments, scoreBoardConfig } from './boardMatch.js';

// Synthetic, in the shapes Rotorflight prints. The real-hardware case (the
// older Goosky factory diff against GSKY-GOOSKY_F4MINI.config) is in flows
// `boardChoice.test.ts`, which is GPL and may carry the upstream config text.
const config = [
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8',
  'board_name SOME_BOARD',
  'manufacturer_id MAKR',
  'resource MOTOR 1 C08',
  'resource SERVO 1 B04',
  'resource GYRO_CS 1 C04',
  'set align_board_roll = 180',
].join('\n');

describe('parseResourceAssignments', () => {
  it('keys by function and index, and normalises zero-padded pins', () => {
    const map = parseResourceAssignments('resource MOTOR 1 C08\nresource serial_tx 3 b10\n# resource MOTOR 2 A08');
    expect([...map]).toEqual([
      ['MOTOR 1', 'C8'],
      ['SERIAL_TX 3', 'B10'],
    ]);
  });
});

describe('headerMcuTarget', () => {
  it('reads the MCU off the version header', () => {
    expect(headerMcuTarget(config)).toBe('STM32F405');
    expect(headerMcuTarget('resource MOTOR 1 C08')).toBeUndefined();
  });
});

describe('scoreBoardConfig', () => {
  it('is FULL when every pin the config assigns is assigned the same way on the board', () => {
    const dump = 'resource MOTOR 1 C8\r\nresource SERVO 1 B04\r\nresource GYRO_CS 1 C04\r\nresource LED_STRIP 1 C09';
    const score = scoreBoardConfig(dump, config);
    expect(score).toEqual({ total: 3, matched: 3, differ: [], extra: ['LED_STRIP 1'], full: true });
  });

  it('is NOT full when one pin differs, however many others agree', () => {
    // A config claiming a pin this board uses differently is another board.
    const dump = 'resource MOTOR 1 C08\nresource SERVO 1 B05\nresource GYRO_CS 1 C04';
    const score = scoreBoardConfig(dump, config);
    expect(score.full).toBe(false);
    expect(score.matched).toBe(2);
    expect(score.differ).toEqual(['SERVO 1']);
  });

  it('is NOT full when the board does not assign a slot the config does', () => {
    expect(scoreBoardConfig('resource MOTOR 1 C08', config).differ).toEqual(['SERVO 1', 'GYRO_CS 1']);
  });

  it('is never full for a config that assigns no pins at all', () => {
    // Nothing to agree with is not agreement.
    expect(scoreBoardConfig('resource MOTOR 1 C08', 'set align_board_roll = 180').full).toBe(false);
  });

  it('ignores set lines entirely — the board legitimately overrides defaults', () => {
    const dump = 'resource MOTOR 1 C08\nresource SERVO 1 B04\nresource GYRO_CS 1 C04\nset align_board_roll = 0';
    expect(scoreBoardConfig(dump, config).full).toBe(true);
  });
});
