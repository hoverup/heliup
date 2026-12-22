// SPDX-License-Identifier: GPL-3.0-only

/**
 * A MISSING BOARD CONFIG MUST BE LOUD, and the shape of the answer is what
 * makes it so.
 *
 * A Rotorflight release image is a UNIFIED target: generic for the MCU, with a
 * blank area the Configurator splices the board's own configuration into before
 * flashing. heliup wrote the hex unchanged, so every FC it flashed came up with
 * no motor or servo pins, no gyro orientation, no clock setting and no ESC
 * telemetry — and a settings restore cannot put any of it back, because
 * `diff all` is computed against defaults that already include it. Reported
 * from the bench as "the telemetry doesn't work; if I reflash with the RF
 * configurator then apply config with heliup it works".
 *
 * So the interesting case is not the happy one. It is the board heliup HAS
 * identified and has no config for: returning nothing there would skip
 * `applyBoardConfig` entirely and flash the generic image silently, which is
 * the original bug wearing the fix's clothes. Returning a source with a KEY and
 * NO ARTIFACT is what makes the gate refuse and name what is missing.
 */

import { describe, expect, it } from 'vitest';
import { ResolvedBaseline, type Baseline, type FcIdentity } from '@heliup/core';
import { boardConfigSourceFor } from './flashFlow.js';

const config = {
  url: 'https://example.test/GSKY-GOOSKY_F4MINI.config',
  sha256: 'c'.repeat(64),
  redistributable: true,
};

/**
 * Built from a `Baseline` literal rather than through `loadManifest`, and
 * deliberately: `parseComponentArtifacts` does not carry `boardConfigs`
 * through today, so a parsed manifest would answer `undefined` here for reasons
 * that have nothing to do with the function under test. What is asserted below
 * is what `boardConfigSourceFor` does with the answer it is given.
 */
const baseline = new ResolvedBaseline({
  id: 'rf-2.3',
  channel: 'stable',
  components: { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } },
  artifacts: {
    rotorflight: {
      targets: {
        STM32F405: {
          url: 'https://example.test/rf-4.6.0.hex',
          sha256: 'b'.repeat(64),
          redistributable: true,
        },
      },
      boardConfigs: { 'GSKY-GOOSKY_F4MINI': config },
    },
  },
} satisfies Baseline);

const identity = (over: Partial<FcIdentity> = {}): FcIdentity => ({
  variant: 'RTFL',
  fcVersion: '4.6.0',
  apiVersion: '12.8',
  uid: 'deadbeefdeadbeefdeadbeef',
  boardName: 'GOOSKY_F4MINI',
  manufacturerId: 'GSKY',
  targetName: 'STM32F405',
  ...over,
});

describe('boardConfigSourceFor', () => {
  it('resolves the pinned config for a board the manifest carries', () => {
    const source = boardConfigSourceFor(identity(), baseline);
    expect(source?.key).toBe('GSKY-GOOSKY_F4MINI');
    expect(source?.artifact).toEqual(config);
  });

  it('returns a source WITH A KEY AND NO ARTIFACT for a board it has no config for', () => {
    // NOT `undefined`. That distinction is the whole gate: with a key,
    // `applyBoardConfig` refuses and says which config is missing; with
    // nothing, it never runs and the generic image goes on the helicopter.
    const source = boardConfigSourceFor(identity({ boardName: 'SOMEONE_ELSES_F4' }), baseline);
    expect(source).toBeDefined();
    expect(source?.key).toBe('GSKY-SOMEONE_ELSES_F4');
    expect(source?.artifact).toBeUndefined();
  });

  it('does the same when no baseline has been chosen at all', () => {
    // A board heliup can name is a board it must not flash blind, whatever the
    // manifest happens to hold at that moment.
    const source = boardConfigSourceFor(identity(), undefined);
    expect(source?.key).toBe('GSKY-GOOSKY_F4MINI');
    expect(source?.artifact).toBeUndefined();
  });

  it('names nothing only when nothing was asked of the board at all', () => {
    expect(boardConfigSourceFor(undefined, baseline)).toBeUndefined();
  });

  it('an FC that answers but does not NAME its board gets a source with NO artifact — the gate refuses', () => {
    // This returned `undefined` until 2026-12-19, on the theory that "an older
    // FC that answers neither is the one case where a bare unified image is
    // all heliup has". Real hardware disproved both halves: the third bench
    // aircraft (Goosky factory "Rotorflight 4.5.0", Jun 2 2025, e77d192 —
    // payloads pinned in core `msp/client.test.ts`) answers manufacturer
    // "GOOSK" and NO board name, and it IS a board heliup has a config for.
    // `undefined` skipped `applyBoardConfig` entirely, so `heliup run` would
    // have written the bare 4.6.0 image (docs/first-run-older-goosky.md).
    const goosk450: FcIdentity = {
      variant: 'RTFL',
      fcVersion: '4.5.0',
      apiVersion: '12.8',
      uid: '001000cc1111222200040c03',
      manufacturerId: 'GOOSK',
      targetName: 'STM32F405',
      build: { date: 'Jun  2 2025', time: '21:14:34', gitRevision: 'e77d192' },
    };
    const source = boardConfigSourceFor(goosk450, baseline);
    expect(source).toBeDefined();
    expect(source?.artifact).toBeUndefined();
    expect(source?.key).toBe('GOOSK-(no board name)');
    // What the host needs to ASK instead: every pinned config, as candidates.
    expect(source?.unnamed).toEqual({
      manufacturerId: 'GOOSK',
      targetName: 'STM32F405',
      candidates: [{ key: 'GSKY-GOOSKY_F4MINI', artifact: config }],
    });
    expect(source?.confirmed).toBeUndefined();
  });

  it('treats a missing maker the same as a missing name', () => {
    const source = boardConfigSourceFor(identity({ manufacturerId: undefined }), baseline);
    expect(source?.artifact).toBeUndefined();
    expect(source?.unnamed?.candidates).toHaveLength(1);
    expect(boardConfigSourceFor(identity({ boardName: undefined }), undefined)?.unnamed?.candidates).toEqual([]);
  });

  it('carries the running build into the header, when the FC reports one', () => {
    // Provenance in the blob: which build the configuration was read beside.
    const withBuild = boardConfigSourceFor(
      identity({ build: { date: '2026-01-01', time: '00:00:00', gitRevision: 'abc1234' } }),
      baseline,
    );
    expect(withBuild?.header).toEqual({
      config: 'GOOSKY_F4MINI',
      board: 'GOOSKY_F4MINI',
      make: 'GSKY',
      hash: 'abc1234',
    });
    expect(boardConfigSourceFor(identity(), baseline)?.header.hash).toBeUndefined();
  });
});
