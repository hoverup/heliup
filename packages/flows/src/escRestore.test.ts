// SPDX-License-Identifier: GPL-3.0-only

/**
 * The two checks that belong to a restore and to nothing else. Both must
 * happen before the ESC is touched, so both are asserted by the transport
 * never being used at all.
 */

import { describe, expect, it, vi } from 'vitest';
import { EscBackupMismatchError, restoreAircraftEsc } from './esc.js';
import type { StoredEscBackup } from './registry/escBackups.js';
import { sha256Hex } from './flash/artifacts.js';

const application = Uint8Array.from({ length: 4096 }, (_, i) => (i * 11) & 0xff);

async function backup(over: Partial<StoredEscBackup> = {}): Promise<StoredEscBackup> {
  return {
    id: 'esc1-2026-08-04',
    aircraftId: 'aircraft-1',
    escIndex: 1,
    takenAt: '2026-08-04T22:21:18.394Z',
    startAddress: 0x1000,
    signature: 0x1f06,
    sha256: await sha256Hex(application),
    application,
    settings: new Uint8Array(0xb8),
    nameBlock: new Uint8Array(32),
    ...over,
  };
}

/** A transport that fails the test if anything reaches it. */
const untouchable = {
  get serialPort(): never {
    throw new Error('the restore touched the transport before its own checks passed');
  },
  write: vi.fn(async () => {
    throw new Error('the restore wrote before its own checks passed');
  }),
  onData: vi.fn(() => () => undefined),
  isOpen: true,
} as never;

const options = async (over: Record<string, unknown> = {}) => ({
  transport: untouchable,
  aircraftId: 'aircraft-1',
  escIndex: 1,
  backup: await backup(),
  backups: {} as never,
  confirm: async () => true,
  ...over,
});

describe('restoring an ESC backup', () => {
  it('refuses a backup whose bytes no longer hash to what was recorded', async () => {
    // Storage rots. Writing a damaged backup turns a recovery into a second,
    // deliberate corruption — and unlike the first one, nobody is expecting it.
    const damaged = await backup({ sha256: 'f'.repeat(64) });
    await expect(
      restoreAircraftEsc(await options({ backup: damaged })),
    ).rejects.toBeInstanceOf(EscBackupMismatchError);
  });

  it('refuses a backup taken from a different ESC', async () => {
    // A heli's two ESCs are a main and a tail with different motors, and the
    // 32-byte name block inside the image says which. Restoring one onto the
    // other is a decision, not something to let happen by a misclick.
    await expect(
      restoreAircraftEsc(await options({ escIndex: 0 })),
    ).rejects.toThrow(/taken from ESC 1, and this is ESC 0/);
  });
});
