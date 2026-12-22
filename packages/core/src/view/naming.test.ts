// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { defaultAircraftName, humaniseBoardName } from './naming.js';

describe('humaniseBoardName', () => {
  it('names the hardware rather than showing a database key', () => {
    expect(humaniseBoardName('GOOSKY_F4MINI')).toBe('Goosky F4MINI');
  });

  it('leaves a model number exactly as the vendor wrote it', () => {
    // `F4MINI` -> `F4mini` would be heliup prettifying a name into one that
    // matches nothing printed on the board.
    expect(humaniseBoardName('MATEKF405')).toBe('MATEKF405');
    expect(humaniseBoardName('SPEEDYBEE_F405_V3')).toBe('Speedybee F405 V3');
  });

  it('survives the shapes a board name can actually take', () => {
    expect(humaniseBoardName('')).toBe('');
    expect(humaniseBoardName('__')).toBe('');
    expect(humaniseBoardName('betaflight')).toBe('Betaflight');
  });
});

describe('defaultAircraftName', () => {
  it('prefers the board', () => {
    expect(defaultAircraftName('GOOSKY_F4MINI', '001000aa1111222200040a01')).toBe('Goosky F4MINI');
  });

  it('falls back to the uid rather than inventing a friendlier name', () => {
    // heliup cannot identify the hardware; a made-up name would be information
    // it does not have.
    expect(defaultAircraftName(undefined, '001000aa1111222200040a01')).toBe('Aircraft 040a01');
    expect(defaultAircraftName('', undefined)).toBe('Aircraft');
  });
});
