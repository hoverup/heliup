// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { AM32_MCU_VARIANTS } from './am32.js';
import { Am32PlanError, describeAm32Plan, planAm32Flash } from './am32Plan.js';

const F051 = AM32_MCU_VARIANTS[0x1f06]!; // start 0x1000, eeprom 0x7c00, page 1024
const NXP = AM32_MCU_VARIANTS[0x1506]!; // start 0x4000, eeprom 0xe000

/** Bytes between the application start and the settings page. */
const room = (variant: typeof F051): number => variant.eepromOffset - variant.firmwareStart;

describe('planAm32Flash', () => {
  it('erases only whole pages from the application start', () => {
    const plan = planAm32Flash({ variant: F051, imageBytes: 22120 });
    expect(plan.startAddress).toBe(0x1000);
    expect(plan.erasePages[0]).toBe(0x1000);
    expect(plan.erasePages.every((page) => page >= F051.firmwareStart)).toBe(true);
    expect(plan.erasePages.every((page) => (page - 0x1000) % F051.pageSize === 0)).toBe(true);
    // 22120 bytes over 1024-byte pages.
    expect(plan.erasePages).toHaveLength(Math.ceil(22120 / 1024));
  });

  it('never lets the erase reach the settings page', () => {
    // The property that matters, checked over every size that is allowed at
    // all rather than at a couple of hand-picked points.
    for (const variant of [F051, NXP]) {
      for (let size = 1; size <= room(variant); size++) {
        const plan = planAm32Flash({ variant, imageBytes: size });
        expect(plan.eraseEnd, `${variant.name} size ${size}`).toBeLessThan(
          variant.eepromOffset,
        );
        expect(plan.erasePages[0]).toBeGreaterThanOrEqual(variant.firmwareStart);
      }
    }
  });

  it('refuses the image that is one byte too long', () => {
    // The real margin on an S2 Ultra: the official image fills the application
    // region and misses the settings page by a single byte. One more and the
    // final page erase takes motor direction and timing with it.
    const fits = room(F051);
    expect(() => planAm32Flash({ variant: F051, imageBytes: fits })).not.toThrow();
    expect(() => planAm32Flash({ variant: F051, imageBytes: fits + 1 })).toThrow(Am32PlanError);
    expect(() => planAm32Flash({ variant: F051, imageBytes: fits + 1 })).toThrow(
      /would erase the ESC settings/,
    );
  });

  it('refuses a start address below the bootloader boundary', () => {
    // On the NXP part the application starts at 0x4000; erasing from 0x1000
    // there would take the bootloader, which means a solder station.
    expect(() =>
      planAm32Flash({ variant: NXP, imageBytes: 1024, startAddress: 0x1000 }),
    ).toThrow(/bootloader/);
  });

  it('refuses an empty image rather than erasing for nothing', () => {
    expect(() => planAm32Flash({ variant: F051, imageBytes: 0 })).toThrow(/empty/);
  });

  it('reports the headroom left before the settings page', () => {
    const plan = planAm32Flash({ variant: F051, imageBytes: 22120 });
    expect(plan.slackBytes).toBe(room(F051) - 22120);
    expect(plan.protectedFrom).toBe(0x7c00);
  });

  it('accepts the official image, which fills the region and rewrites the name block', () => {
    // AM32_GOOSKY_3S_F421_2.20.hex spans 0x1000..0x7c00 and carries the name
    // block as its second segment. An earlier version of this planner treated
    // that block as protected and refused the real artifact.
    const plan = planAm32Flash({ variant: F051, imageBytes: 0x6c00 });
    expect(plan.slackBytes).toBe(0);
    expect(plan.eraseEnd).toBe(0x7bff);
    expect(plan.nameBlockAt).toBe(0x7be0);
    // The name block is inside what gets erased and rewritten, by design.
    expect(plan.eraseEnd).toBeGreaterThan(plan.nameBlockAt);
    expect(plan.eraseEnd).toBeLessThan(0x7c00);
  });

  it('uses the variant flash map rather than STM32F051 constants', () => {
    const plan = planAm32Flash({ variant: NXP, imageBytes: 4096 });
    expect(plan.startAddress).toBe(0x4000);
    expect(plan.protectedFrom).toBe(0xe000);
  });

  it('describes itself in terms an operator can check', () => {
    const lines = describeAm32Plan(planAm32Flash({ variant: F051, imageBytes: 22120 }), F051);
    expect(lines.join('\n')).toContain('0x1000');
    expect(lines.join('\n')).toContain('NOT touched');
    expect(lines.join('\n')).toContain('0x7c00');
  });
});
