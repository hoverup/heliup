// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { EDGETX_ROOT_DIRS } from './edgetxCard.js';

describe('EdgeTX card layout', () => {
  it('lists the EdgeTX root directories a real card carries', () => {
    // Cross-checked against the real c480x320.zip: FIRMWARE IMAGES LOGS
    // MODELS RADIO SCREENSHOTS SCRIPTS SOUNDS TEMPLATES THEMES WIDGETS.
    for (const dir of [
      'FIRMWARE',
      'IMAGES',
      'LOGS',
      'MODELS',
      'RADIO',
      'SCREENSHOTS',
      'SCRIPTS',
      'SOUNDS',
      'TEMPLATES',
      'THEMES',
      'WIDGETS',
    ]) {
      expect(EDGETX_ROOT_DIRS).toContain(dir);
    }
  });
});
