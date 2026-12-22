// SPDX-License-Identifier: GPL-3.0-only

/**
 * Choosing which of an operator's builds to offer.
 *
 * The rules here are small but two of them are load-bearing, and both come from
 * the same fact: a locally built image's FILE NAME tells you nothing you can
 * trust. `flashLocalBuild` refuses to derive a version from it for exactly that
 * reason, so nothing downstream may quietly start trusting it either.
 */

import { describe, expect, it } from 'vitest';
import {
  describeBuild,
  explainNoBuild,
  isBuildImage,
  matchesTarget,
  pickBuild,
  type BuildCandidate,
} from './buildDirectory.js';

const at = (name: string, modifiedAt: number, sizeBytes = 500_000): BuildCandidate => ({
  name,
  modifiedAt,
  sizeBytes,
});

describe('which files are even candidates', () => {
  it('takes .hex, case-insensitively', () => {
    expect(isBuildImage('rotorflight_STM32F405.hex')).toBe(true);
    expect(isBuildImage('ROTORFLIGHT.HEX')).toBe(true);
  });

  it('does NOT offer .bin automatically', () => {
    // `readLocalBuild` accepts a .bin, but only under an assumption about where
    // it starts — a raw binary carries no load address. Offering one
    // automatically would make heliup guess on the operator's behalf about the
    // placement of a vector table, which is a bricked FC when it is wrong.
    expect(isBuildImage('rotorflight.bin')).toBe(false);
  });

  it('ignores the rest of a build directory', () => {
    for (const name of ['rotorflight.elf', 'rotorflight.map', 'notes.txt', 'obj']) {
      expect(isBuildImage(name), name).toBe(false);
    }
  });
});

describe('matching the board', () => {
  it('matches the FC target name anywhere in the file name', () => {
    // Upstream naming has varied, so this is deliberately loose rather than a
    // strict pattern that silently matches nothing on a layout heliup has not
    // seen. Whatever is chosen is shown with its hash and confirmed first.
    expect(matchesTarget('rotorflight_4.6.0_STM32F405.hex', 'STM32F405')).toBe(true);
    expect(matchesTarget('rf_STM32F405_crsf-schema.hex', 'STM32F405')).toBe(true);
    expect(matchesTarget('stm32f405-dev.hex', 'STM32F405')).toBe(true);
  });

  it('rejects another board, because that is a bricked FC', () => {
    expect(matchesTarget('rotorflight_4.6.0_STM32F411.hex', 'STM32F405')).toBe(false);
  });

  it('filters nothing when the FC never reported a target', () => {
    // BOARD_INFO not answering is a reason to show everything and let the
    // operator decide, not a reason to show nothing.
    expect(matchesTarget('anything.hex', undefined)).toBe(true);
  });
});

describe('picking the build to offer', () => {
  it('offers the NEWEST match, not the highest-looking version', () => {
    // The whole point of the feature. A fork's file name may say 4.6.0 forever
    // while its contents change every rebuild, so modification time is the only
    // ordering that means "the thing I just built".
    const choice = pickBuild({
      candidates: [
        at('rotorflight_4.6.0_STM32F405.hex', 1_000),
        at('rotorflight_4.5.1_STM32F405.hex', 9_000),
      ],
      targetName: 'STM32F405',
    });
    expect(choice.best?.name).toBe('rotorflight_4.5.1_STM32F405.hex');
  });

  it('keeps the rest, newest first, so a picker can offer them', () => {
    const choice = pickBuild({
      candidates: [at('a_STM32F405.hex', 1), at('b_STM32F405.hex', 3), at('c_STM32F405.hex', 2)],
      targetName: 'STM32F405',
    });
    expect(choice.matching.map((c) => c.name)).toEqual([
      'b_STM32F405.hex',
      'c_STM32F405.hex',
      'a_STM32F405.hex',
    ]);
  });

  it('separates images for other boards rather than dropping them', () => {
    const choice = pickBuild({
      candidates: [at('rf_STM32F411.hex', 5), at('rf_STM32F722.hex', 4)],
      targetName: 'STM32F405',
    });
    expect(choice.best).toBeUndefined();
    expect(choice.otherTargets).toHaveLength(2);
  });

  it('has no best when the directory holds no images at all', () => {
    const choice = pickBuild({ candidates: [at('rotorflight.elf', 1)], targetName: 'STM32F405' });
    expect(choice.best).toBeUndefined();
    expect(choice.matching).toEqual([]);
    expect(choice.otherTargets).toEqual([]);
  });
});

describe('saying why nothing was offered', () => {
  it('names the other-target files, because that is the likely mistake', () => {
    // "You built for the wrong board" is a different problem from "your build
    // did not produce anything", and an operator iterating on firmware hits the
    // first one far more often.
    const choice = pickBuild({
      candidates: [at('rf_STM32F411.hex', 5)],
      targetName: 'STM32F405',
    });
    const said = explainNoBuild(choice, 'STM32F405');
    expect(said).toMatch(/STM32F405/);
    expect(said).toMatch(/rf_STM32F411\.hex/);
  });

  it('says the directory is empty of images when it is', () => {
    const choice = pickBuild({ candidates: [], targetName: 'STM32F405' });
    expect(explainNoBuild(choice, 'STM32F405')).toMatch(/no \.hex files/);
  });
});

describe('describing a build', () => {
  it('leads with the name and says how fresh it is', () => {
    const said = describeBuild(at('rf_STM32F405.hex', 1_000_000, 512_000), 1_000_000 + 30_000);
    expect(said).toContain('rf_STM32F405.hex');
    expect(said).toContain('500 KiB');
    expect(said).toContain('just now');
  });

  it('scales the age so a stale directory is obvious', () => {
    const now = 1_000_000_000;
    expect(describeBuild(at('a.hex', now - 600_000), now)).toContain('10 min ago');
    expect(describeBuild(at('a.hex', now - 7_200_000), now)).toContain('2 h ago');
    expect(describeBuild(at('a.hex', now - 3 * 86_400_000), now)).toContain('3 days ago');
  });
});
