// SPDX-License-Identifier: GPL-3.0-only

/**
 * The rules that keep a hash on a row honest.
 *
 * `fingerprint/wiring.test.ts` pins the same rules where a fingerprint reaches
 * the DETAIL rows; these pin them where it reaches a ROW, which is the harder
 * case: a row has no space for a sentence, so the temptation is to print the
 * hex and stop. Every assertion below is about something that would still
 * render if it were dropped.
 */

import { describe, expect, it } from 'vitest';
import {
  escApplicationFingerprint,
  fingerprintEscSettings,
  fingerprintFcBuild,
} from '../fingerprint/index.js';
import { buildDeviceTree } from './devices.js';
import {
  artifactMark,
  describeIdentity,
  fingerprintMark,
  identityMarks,
  revisionMark,
} from './identity.js';

describe('an identity mark', () => {
  it('never exists without saying what it covers', async () => {
    // The rule the whole `Fingerprint` type exists for, carried across. Twelve
    // hex characters beside a device name read as "this is what is on it", and
    // for three of the four subjects that is not a claim heliup can make.
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const mark = fingerprintMark(build);
    expect(mark.covers).toBe(build.covers);
    expect(mark.covers).not.toBe('');
    expect(describeIdentity(mark)).toContain(build.covers);
  });

  it('abbreviates to TWELVE, the length this product already prints', () => {
    // Not the developer convention of seven or eight: `ui/job.ts`,
    // `cmd/render/plan.ts`, `flows/esc.ts` and the local-build note all print
    // twelve, and two surfaces abbreviating one kind of value to two lengths is
    // how an operator comes to believe they are two different values.
    const mark = fingerprintMark(
      escApplicationFingerprint({ sha256: 'ab'.repeat(32), bytes: 27392 }),
    );
    expect(mark.short).toHaveLength(12);
    expect(mark.full.startsWith(mark.short)).toBe(true);
    expect(mark.full).toHaveLength(64);
  });

  it('leaves a git revision exactly as the firmware reported it', () => {
    // Truncating a value the firmware chose the length of would produce a
    // string that matches nothing an operator can paste into `git`.
    const mark = revisionMark('e69823a');
    expect(mark.short).toBe('e69823a');
    expect(mark.full).toBe('e69823a');
  });

  it('cannot make an ESC read-back look like a flight controller’s metadata', async () => {
    // heliup cannot read flight-controller flash over MSP or the CLI. If the
    // two ever rendered alike, a hex string beside `Flight controller` would be
    // claiming an image of a flash heliup has never held.
    const settings = fingerprintMark(await fingerprintEscSettings(new Uint8Array(48), 0x7c00));
    const build = fingerprintMark(await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' }));
    expect(settings.evidenceWord).toBe('read back');
    expect(build.evidenceWord).toBe('computed');
    expect(settings.evidenceWord).not.toBe(build.evidenceWord);
    // ...and in the long form too, which is what a title and a popover carry.
    expect(describeIdentity(settings)).toContain('read back off the device');
    expect(describeIdentity(build)).not.toContain('read back off the device');
  });

  it('marks an artifact as a value about the FUTURE', () => {
    // A pinned hash rendered like a reading says "this is what is on it" about
    // a file that is still on a server.
    const mark = artifactMark({ sha256: 'cd'.repeat(32), redistributable: true }, 'esc image');
    expect(mark.prospective).toBe(true);
    expect(mark.evidence).toBe('pinned');
    expect(describeIdentity(mark)).toContain('nothing here was read off the device');
  });
});

describe('the marks for one device', () => {
  const escInfo = {
    version: '2.20',
    name: 'GOOSKY_3S_F421',
    signature: 0x1f06,
    eepromLayout: 3,
    bootloaderRevision: 1,
    bootloaderMarker: true,
  };

  it('puts the revision first, because it is the one an operator can act on', async () => {
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1', gitRevision: 'e69823a', fingerprints: [build] },
    });
    const marks = identityMarks(tree.children[0]!);
    expect(marks.map((mark) => mark.label)).toEqual(['rev', 'build']);
  });

  it('says nothing at all about a device nobody has fingerprinted', () => {
    // Absence of evidence. A placeholder here would be indistinguishable from a
    // reading heliup took and found unremarkable.
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1' },
    });
    expect(identityMarks(tree.children[0]!)).toEqual([]);
  });

  it('gives an ESC both of its read-backs, and says so of each', async () => {
    const settings = await fingerprintEscSettings(new Uint8Array(48), 0x7c00);
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      escs: [
        {
          index: 0,
          info: escInfo,
          settingsFingerprint: settings,
          firmware: { sha256: 'aa'.repeat(32), bytes: 27392, startAddress: 0x1000 },
        },
      ],
    });
    const marks = identityMarks(tree.children[0]!);
    expect(marks.map((mark) => mark.label)).toEqual(['settings', 'firmware']);
    // The ESC is the ONE device heliup can genuinely read back, and both of its
    // marks say so — which is exactly what makes the word mean something on the
    // rows that cannot.
    expect(marks.every((mark) => mark.evidenceWord === 'read back')).toBe(true);
  });
});
