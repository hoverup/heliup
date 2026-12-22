// SPDX-License-Identifier: GPL-3.0-only

/**
 * ASK, THEN SPLICE, against the real case (docs/first-run-older-goosky.md).
 *
 * The board dump is the identity and `resource` section of the third bench
 * aircraft's own `diff all` (Goosky factory 4.5.0, uid 001000cc…), and the
 * config is the identity and pin map of rotorflight-targets
 * `configs/GSKY-GOOSKY_F4MINI.config` — the facts the matcher compares, not
 * the whole file.
 */

import { describe, expect, it } from 'vitest';
import type { ArtifactRef } from '@heliup/core';
import { sha256Hex, type ArtifactFetch } from './artifacts.js';
import { confirmedBoardSource, rankBoardCandidates, stripBoardIdentityLines } from './boardChoice.js';

const F4MINI_CONFIG = `# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8

board_name GOOSKY_F4MINI
board_design RTFL
manufacturer_id GSKY

# resources
resource MOTOR 1 C08
resource MOTOR 2 A08
resource SERVO 1 B04
resource SERVO 2 B05
resource SERVO 3 B00
resource SERIAL_TX 1 B06
resource SERIAL_TX 2 A02
resource SERIAL_RX 1 B07
resource SERIAL_RX 2 A03
resource SERIAL_RX 5 D02
resource I2C_SCL 1 B08
resource I2C_SDA 1 B09
resource LED 1 C14
resource LED 2 C15
resource SPI_SCK 1 A05
resource SPI_SCK 3 C10
resource SPI_MISO 1 A06
resource SPI_MISO 3 C11
resource SPI_MOSI 1 A07
resource SPI_MOSI 3 C12
resource FLASH_CS 1 B03
resource GYRO_EXTI 1 C05
resource GYRO_CS 1 C04
`;

const GOOSK_450_DUMP = `# version
# Rotorflight / STM32F405 (S405) 4.5.0 Jun  2 2025 / 21:14:34 (e77d192) MSP API: 12.8
defaults nosave
manufacturer_id GOOSK
mcu_id 001000cc1111222200040c03
# name: GOOSKY F405
# resources
resource MOTOR 1 C08
resource MOTOR 2 A08
resource SERVO 1 B04
resource SERVO 2 B05
resource SERVO 3 B00
resource LED_STRIP 1 C09
resource SERIAL_TX 1 B06
resource SERIAL_TX 2 A02
resource SERIAL_TX 3 B10
resource SERIAL_TX 6 C06
resource SERIAL_RX 1 B07
resource SERIAL_RX 2 A03
resource SERIAL_RX 3 B11
resource SERIAL_RX 5 D02
resource SERIAL_RX 6 C07
resource I2C_SCL 1 B08
resource I2C_SDA 1 B09
resource LED 1 C14
resource LED 2 C15
resource SPI_SCK 1 A05
resource SPI_SCK 3 C10
resource SPI_MISO 1 A06
resource SPI_MISO 3 C11
resource SPI_MOSI 1 A07
resource SPI_MOSI 3 C12
resource FLASH_CS 1 B03
resource GYRO_EXTI 1 C05
resource GYRO_CS 1 C04
set align_board_roll = 180
set gov_mode = MODE1
`;

// Another F405 board whose motor 1 is elsewhere — must be ruled out.
const OTHER_F405 = `# Rotorflight / STM32F405 (S405) 4.6.0
board_name OTHER_F4
manufacturer_id OTHR
resource MOTOR 1 B06
resource SERVO 1 B04
`;

// A config for another MCU — ruled out whatever its pins say.
const F7_CONFIG = `# Rotorflight / STM32F7X2 (S7X2) 4.6.0
board_name SOME_F7
manufacturer_id SEVN
resource MOTOR 1 C08
`;

async function serve(files: Record<string, string>): Promise<{
  candidates: { key: string; artifact: ArtifactRef }[];
  fetchImpl: ArtifactFetch;
  locate: (ref: ArtifactRef) => string | undefined;
}> {
  const byPath = new Map<string, Uint8Array>();
  const candidates: { key: string; artifact: ArtifactRef }[] = [];
  for (const [key, text] of Object.entries(files)) {
    const bytes = new TextEncoder().encode(text);
    const sha256 = await sha256Hex(bytes);
    byPath.set(`artifacts/${sha256}.config`, bytes);
    candidates.push({ key, artifact: { url: `https://example.test/${key}.config`, sha256, redistributable: true } });
  }
  return {
    candidates,
    locate: (ref) => `artifacts/${ref.sha256}.config`,
    fetchImpl: async (path) => {
      const bytes = byPath.get(path);
      return bytes === undefined
        ? new Response(null, { status: 404 })
        : new Response(bytes.slice().buffer, { headers: { 'content-type': 'text/plain' } });
    },
  };
}

describe('rankBoardCandidates — the older Goosky factory board', () => {
  it('offers GSKY-GOOSKY_F4MINI: every one of its 23 pins agrees with the board', async () => {
    const served = await serve({
      'GSKY-GOOSKY_F4MINI': F4MINI_CONFIG,
      'OTHR-OTHER_F4': OTHER_F405,
      'SEVN-SOME_F7': F7_CONFIG,
    });
    const ranked = await rankBoardCandidates({
      unnamed: { manufacturerId: 'GOOSK', targetName: 'STM32F405', candidates: served.candidates },
      dump: GOOSK_450_DUMP,
      locate: served.locate,
      fetchImpl: served.fetchImpl,
    });

    const [first, ...rest] = ranked;
    expect(first?.key).toBe('GSKY-GOOSKY_F4MINI');
    expect(first?.offerable).toBe(true);
    expect(first?.score).toMatchObject({ total: 23, matched: 23, differ: [], full: true });
    // The board turns on more than the config does — extra, not a contradiction.
    expect(first?.score.extra).toEqual([
      'LED_STRIP 1',
      'SERIAL_TX 3',
      'SERIAL_TX 6',
      'SERIAL_RX 3',
      'SERIAL_RX 6',
    ]);
    expect(first).toMatchObject({ boardName: 'GOOSKY_F4MINI', manufacturerId: 'GSKY', targetName: 'STM32F405' });

    expect(rest.map((candidate) => [candidate.key, candidate.offerable, candidate.reason])).toEqual([
      // Both agree on one pin; ties go by key.
      ['OTHR-OTHER_F4', false, '1 of 2 pins differ (MOTOR 1)'],
      // Its one pin even agrees — and it is still another MCU's config.
      ['SEVN-SOME_F7', false, 'written for STM32F7X2, this board is STM32F405'],
    ]);
  });

  it('refuses to rank a config that does not hash — it is not evidence of anything', async () => {
    const served = await serve({ 'GSKY-GOOSKY_F4MINI': F4MINI_CONFIG });
    const tampered = served.candidates.map((candidate) => ({
      ...candidate,
      artifact: { ...candidate.artifact, sha256: 'f'.repeat(64) },
    }));
    await expect(
      rankBoardCandidates({
        unnamed: { candidates: tampered },
        dump: GOOSK_450_DUMP,
        locate: served.locate,
        fetchImpl: async () => new Response(new TextEncoder().encode(F4MINI_CONFIG).slice().buffer),
      }),
    ).rejects.toThrow();
  });
});

describe('confirmedBoardSource', () => {
  it('names what the CONFIG names, and is marked confirmed', async () => {
    const served = await serve({ 'GSKY-GOOSKY_F4MINI': F4MINI_CONFIG });
    const [candidate] = await rankBoardCandidates({
      unnamed: { targetName: 'STM32F405', candidates: served.candidates },
      dump: GOOSK_450_DUMP,
      locate: served.locate,
      fetchImpl: served.fetchImpl,
    });
    const source = confirmedBoardSource(candidate!, 'e77d192');
    expect(source).toEqual({
      key: 'GSKY-GOOSKY_F4MINI',
      artifact: served.candidates[0]!.artifact,
      header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY', hash: 'e77d192' },
      confirmed: true,
    });
  });
});

describe('stripBoardIdentityLines', () => {
  it('drops only manufacturer_id / board_name / board_design — every setting still replays', () => {
    const { dump, dropped } = stripBoardIdentityLines(
      `${GOOSK_450_DUMP}board_name OLD\r\nboard_design X\n`,
    );
    expect(dropped).toEqual(['manufacturer_id GOOSK', 'board_name OLD', 'board_design X']);
    expect(dump).not.toMatch(/manufacturer_id|board_name|board_design/);
    expect(dump).toContain('resource MOTOR 1 C08');
    expect(dump).toContain('mcu_id 001000cc1111222200040c03');
    expect(dump).toContain('set gov_mode = MODE1');
    expect(dump).toContain('defaults nosave');
  });
});
