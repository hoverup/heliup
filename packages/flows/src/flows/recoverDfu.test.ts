// SPDX-License-Identifier: GPL-3.0-only

/**
 * The recovery door: adopt a board ALREADY in DFU and flash it.
 *
 * The property under test is honesty about the two things this flow cannot
 * have: a backup (a dead board has no firmware to ask, and the confirmation
 * must say so) and certainty after a failed write (once the erase may have
 * run, "nothing was written" is a guess and the wrong guess is the most
 * dangerous sentence heliup could print — the app's exit-4 analogue).
 */

import { describe, expect, it } from 'vitest';
import { CUSTOM_DEFAULTS_POINTER_ADDRESS } from '@heliup/upstream';
import { MockDfuTransport } from '@heliup/core';
import {
  RecoveryCancelledError,
  RecoveryIncompleteError,
  describeRecovery,
  recoverBoardInDfu,
  type RecoveryImage,
} from './recoverDfu.js';

const BASE = 0x08000000;

function plainImage(length = 4096): RecoveryImage {
  return {
    label: 'rotorflight_4.6.0_STM32F405.hex',
    sha256: 'a'.repeat(64),
    startAddress: BASE,
    image: Uint8Array.from({ length }, (_, i) => i & 0xff),
  };
}

/** An image that RESERVES a blank custom-defaults area — a unified target. */
function unifiedImage(): RecoveryImage {
  const image = new Uint8Array(0x5000).fill(0xff);
  const at = CUSTOM_DEFAULTS_POINTER_ADDRESS - BASE;
  const view = new DataView(image.buffer);
  view.setUint32(at, CUSTOM_DEFAULTS_POINTER_ADDRESS + 8, true);
  view.setUint32(at + 4, BASE + 0x4000, true);
  return { ...plainImage(), image };
}

const NOW = new Date('2026-08-07T12:00:00Z');

describe('what the confirmation says', () => {
  const snapshot = {
    id: 'snapshot-1e70b368',
    takenAt: '2026-08-06T14:20:00Z',
    rotorflightVersion: '4.6.0',
  };

  it('carries the hash, the board-config line, the no-backup fact and the snapshot offer', () => {
    const lines = describeRecovery({
      image: plainImage(),
      boardConfig: {
        key: 'GSKY-GOOSKY_F4MINI',
        header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
      },
      aircraftName: 'Goosky S2 Ultra',
      snapshot,
      now: NOW,
    }).join('\n');
    expect(lines).toContain('a'.repeat(64));
    expect(lines).toContain('GSKY-GOOSKY_F4MINI');
    expect(lines).toContain('cannot back this board up first');
    expect(lines).toContain('it has no firmware to ask');
    expect(lines).toContain('Settings come back afterwards from a stored snapshot');
    expect(lines).toContain('snapshot-1e70b368');
    // The snapshot's AGE, so a week-old backup is agreed to as a week old.
    expect(lines).toMatch(/taken \d+ hours ago/);
    expect(lines).toContain('Rotorflight 4.6.0');
  });

  it('says plainly when no snapshot exists and when no board was named', () => {
    const lines = describeRecovery({ image: plainImage(), now: NOW }).join('\n');
    expect(lines).toContain('No stored snapshot');
    expect(lines).toContain('NONE NAMED');
  });
});

describe('recoverBoardInDfu', () => {
  const locate = (ref: { sha256: string }): string => `artifacts/${ref.sha256}`;

  it('confirms, writes, and reboots — no snapshot step, because there is nothing to ask', async () => {
    const dfu = new MockDfuTransport();
    let confirmed: readonly string[] | undefined;
    const log: string[] = [];
    await recoverBoardInDfu({
      image: plainImage(),
      locate,
      acquireDfu: async () => dfu,
      confirm: async (lines) => {
        confirmed = lines;
        return true;
      },
      snapshot: { id: 'snapshot-1e70b368', takenAt: '2026-08-06T14:20:00Z' },
      now: () => NOW,
      onLog: (message) => log.push(message),
    });
    expect(dfu.flashed).toHaveLength(1);
    expect(dfu.leftDfu).toBe(true);
    expect(confirmed?.join('\n')).toContain('cannot back this board up first');
    expect(confirmed?.join('\n')).toContain('snapshot-1e70b368');
  });

  it('a dismissed confirmation writes nothing and never touches the chooser’s device', async () => {
    const dfu = new MockDfuTransport();
    let dfuAsked = false;
    await expect(
      recoverBoardInDfu({
        image: plainImage(),
        locate,
        acquireDfu: async () => {
          dfuAsked = true;
          return dfu;
        },
        confirm: async () => false,
      }),
    ).rejects.toThrow(RecoveryCancelledError);
    expect(dfuAsked).toBe(false);
    expect(dfu.flashed).toHaveLength(0);
  });

  it('REFUSES a unified image with no config pinned, before the confirmation', async () => {
    // The same `applyBoardConfig` gate as the plan path and the local build —
    // a board in DFU is still a board, and writing a blank-area unified image
    // to it produces the no-pins-no-gyro aircraft the gate exists to prevent.
    let confirmAsked = false;
    await expect(
      recoverBoardInDfu({
        image: unifiedImage(),
        boardConfig: {
          key: 'GSKY-GOOSKY_F4MINI',
          header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        },
        locate,
        acquireDfu: async () => {
          throw new Error('should never be reached');
        },
        confirm: async () => {
          confirmAsked = true;
          return true;
        },
      }),
    ).rejects.toThrow(/GSKY-GOOSKY_F4MINI/);
    expect(confirmAsked).toBe(false);
  });

  it('a failure once the write started is a RecoveryIncompleteError pointing BACK AT THIS DOOR', async () => {
    const dfu = new MockDfuTransport(undefined, true /* fail on download */);
    const attempt = recoverBoardInDfu({
      image: plainImage(),
      locate,
      acquireDfu: async () => dfu,
      confirm: async () => true,
    });
    await expect(attempt).rejects.toThrow(RecoveryIncompleteError);
    await expect(attempt).rejects.toThrow(/may hold a partial image/);
    await expect(attempt).rejects.toThrow(/Recover a board in DFU/);
    // And it does NOT claim nothing was written — that sentence belongs only
    // to refusals made before the erase.
    await expect(attempt).rejects.not.toThrow(/nothing was written/);
  });
});
