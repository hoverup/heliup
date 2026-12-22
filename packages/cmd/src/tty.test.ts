// SPDX-License-Identifier: GPL-3.0-only

/**
 * ASKING, and the one answer that must never be assumed.
 *
 * A `<dialog>` dismissal resolves to the SAFE answer; a terminal's equivalent
 * is stdin that is not a terminal, and it has to mean the same thing. There is
 * no `--yes` to rescue it and no retry loop to wear the operator down.
 */

import { describe, expect, it } from 'vitest';
import {
  NoTtyRefusal,
  ask,
  attest,
  chooseBoard,
  decideRejection,
  requireInteractive,
  type Terminal,
} from './tty.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadManifest, sha256Hex } from '@heliup/core';
import type { BoardChoiceRequest, RejectionRequest } from '@heliup/flows';
import { Output } from './output.js';
import { Refusal } from './exit.js';
import { loadEscImage } from './escImage.js';
import { parseSelection } from './commands/run.js';

function collector(): { lines: string[]; out: Output } {
  const lines: string[] = [];
  return {
    lines,
    out: new Output({ out: (t) => lines.push(t), err: (t) => lines.push(t) }, false),
  };
}

const scripted = (answers: readonly string[]): Terminal => {
  const queue = [...answers];
  return { interactive: true, question: async () => queue.shift() };
};

const piped: Terminal = { interactive: false, question: async () => undefined };

describe('requireInteractive', () => {
  it('refuses a write with no terminal, and it is a Refusal — so exit 3', () => {
    expect(() => requireInteractive(piped, 'heliup run')).toThrow(NoTtyRefusal);
    expect(() => requireInteractive(piped, 'heliup run')).toThrow(Refusal);
    expect(() => requireInteractive(scripted([]), 'heliup run')).not.toThrow();
  });

  it('names the absent flag rather than leaving somebody hunting for it', () => {
    try {
      requireInteractive(piped, 'heliup run');
      expect.unreachable();
    } catch (error) {
      expect((error as Refusal).remedy).toContain('no flag that answers for you');
      expect((error as Refusal).remedy).toContain('four different sets of facts');
    }
  });
});

describe('ask', () => {
  // The cheap answer must not be the destructive one — the same reasoning as
  // the dialog's rule that a `writes` action is never the focused control.
  it('takes the confirming word in full, and treats everything else as no', async () => {
    const { out } = collector();
    const detail = ['erase 8 pages'];
    for (const answer of ['yes', 'YES', ' yes ']) {
      expect(await ask(scripted([answer]), out, { title: 'Flash?', detail })).toBe(true);
    }
    for (const answer of ['y', 'n', '', 'sure', 'no']) {
      expect(await ask(scripted([answer]), out, { title: 'Flash?', detail }), answer).toBe(false);
    }
  });

  // End of input is a NO, instantly. `heliup run < /dev/null` would otherwise
  // hear four EOFs in a millisecond and erase a flight controller.
  it('reads end of input as no', async () => {
    const { out } = collector();
    expect(await ask(scripted([]), out, { title: 'Flash?', detail: [] })).toBe(false);
    expect(await ask(piped, out, { title: 'Flash?', detail: [] })).toBe(false);
  });

  it('prints the facts whole, and the costs, before asking', async () => {
    const { lines, out } = collector();
    await ask(scripted(['yes']), out, {
      title: 'Run this job?',
      detail: ['fc 4.5.1 -> 4.6.0', 'esc 2.19 -> 2.20'],
      needs: ['reboot', 'flight battery'],
    });
    const text = lines.join('');
    expect(text).toContain('fc 4.5.1 -> 4.6.0');
    expect(text).toContain('esc 2.19 -> 2.20');
    expect(text).toContain('NEEDS: REBOOT · FLIGHT BATTERY');
  });
});

describe('attest', () => {
  /**
   * An ATTESTATION, not a confirmation, and deliberately a different word.
   *
   * The operator is asserting a fact heliup could not measure — that a charged
   * pack is connected — rather than agreeing to a plan, and they should have to
   * notice the difference. `yes` does not work here.
   */
  it('needs the whole sentence, and refuses a plain yes', async () => {
    const { out } = collector();
    expect(await attest(scripted(['i have checked the pack']), out, 'no reading')).toBe(true);
    expect(await attest(scripted(['yes']), out, 'no reading')).toBe(false);
    expect(await attest(piped, out, 'no reading')).toBe(false);
  });
});

describe('chooseBoard', () => {
  // An FC that does not name its board: the operator names it, in full.
  const score = (matched: number, total: number, extra: string[] = []) => ({
    total,
    matched,
    differ: [],
    extra,
    full: matched === total,
  });
  const artifact = { url: 'https://example.test/c', sha256: 'c'.repeat(64), redistributable: true };
  const request: BoardChoiceRequest = {
    manufacturerId: 'GOOSK',
    targetName: 'STM32F405',
    evidence: { snapshotId: 'snapshot-1', takenAt: '2026-12-19T02:30:00.000Z' },
    offered: [
      { key: 'GSKY-GOOSKY_F4MINI', artifact, score: score(23, 23, ['LED_STRIP 1']), offerable: true },
    ],
    ruledOut: [
      {
        key: 'GSKY-GOOSKY_F701',
        artifact,
        score: { ...score(0, 20), full: false },
        offerable: false,
        reason: 'written for STM32F7X2, this board is STM32F405',
      },
    ],
  };

  it('takes a plain yes when exactly one board matches, naming it in the question', async () => {
    const { out, lines } = collector();
    let prompt = '';
    const terminal: Terminal = {
      interactive: true,
      question: async (text) => {
        prompt = text;
        return 'yes';
      },
    };
    expect(await chooseBoard(terminal, out, request)).toBe('GSKY-GOOSKY_F4MINI');
    expect(prompt).toContain('Is this board GSKY-GOOSKY_F4MINI?');
    const text = lines.join('\n');
    expect(text).toContain('maker GOOSK and no board name');
    expect(text).toContain('GSKY-GOOSKY_F4MINI  23 of 23 pins · this board also uses LED_STRIP 1');
    expect(text).toContain('GSKY-GOOSKY_F701  written for STM32F7X2');
    expect(text).toContain('snapshot-1');
  });

  it('treats y, a number, another name, an empty answer and no terminal as stop', async () => {
    const { out } = collector();
    for (const answer of ['y', '1', 'GSKY-GOOSKY_F701', 'no', '']) {
      expect(await chooseBoard(scripted([answer]), out, request), answer).toBeUndefined();
    }
    expect(await chooseBoard(piped, out, request)).toBeUndefined();
  });

  it('needs the name typed in full when more than one board matches — yes would not say which', async () => {
    const { out } = collector();
    const two: BoardChoiceRequest = {
      ...request,
      offered: [
        ...request.offered,
        { key: 'GSKY-GOOSKY_F4MINI_V2', artifact, score: score(23, 23), offerable: true },
      ],
    };
    expect(await chooseBoard(scripted(['GSKY-GOOSKY_F4MINI_V2']), out, two)).toBe('GSKY-GOOSKY_F4MINI_V2');
    for (const answer of ['yes', 'GSKY-GOOSKY_F701', 'gsky-goosky_f4mini', '']) {
      expect(await chooseBoard(scripted([answer]), out, two), answer).toBeUndefined();
    }
  });
});

describe('decideRejection', () => {
  // The governor rule every Goosky factory config hits on 4.6, as shipped.
  const governor: RejectionRequest = {
    index: 1,
    total: 1,
    fromVersion: '4.5.0',
    toVersion: '4.6.0',
    resolution: {
      line: 'set gov_mode = MODE1',
      setting: 'gov_mode',
      status: 'proposed',
      replacement: 'set gov_mode = ELECTRIC',
      response: '###ERROR IN set: INVALID VALUE###\nAllowed values: OFF, LIMIT, DIRECT, ELECTRIC, NITRO',
      rule: {
        id: 'rf-4.6-gov-mode',
        component: 'rotorflight',
        from: '4.5.x',
        to: '4.6.x',
        setting: 'gov_mode',
        action: 'map-value',
        values: { MODE1: 'ELECTRIC' },
        verified: false,
        rationale: 'MODE1 maps to ELECTRIC.',
        source: 'https://example.test/changes',
        reviewHint: 'review the governor page.',
      },
    },
  };

  it('shows the rule and its evidence, and applies it on yes', async () => {
    const { out, lines } = collector();
    expect(await decideRejection(scripted(['yes']), out, governor)).toBe('apply');
    const text = lines.join('\n');
    expect(text).toContain('rejected by Rotorflight 4.6.0');
    expect(text).toContain('set gov_mode = MODE1');
    expect(text).toContain('Allowed values: OFF, LIMIT, DIRECT, ELECTRIC, NITRO');
    expect(text).toContain("heliup's rule proposes  set gov_mode = ELECTRIC");
    expect(text).toContain('MODE1 maps to ELECTRIC.');
    expect(text).toContain('Afterwards: review the governor page.');
    expect(text).toContain('not verified');
  });

  it('takes default as the firmware default, and anything else as no decision', async () => {
    const { out } = collector();
    expect(await decideRejection(scripted(['default']), out, governor)).toBe('default');
    for (const answer of ['y', 'ELECTRIC', 'no', '']) {
      expect(await decideRejection(scripted([answer]), out, governor), answer).toBeUndefined();
    }
    expect(await decideRejection(piped, out, governor)).toBeUndefined();
  });

  it('cannot apply what no rule proposes — only default settles an unknown setting', async () => {
    const { out, lines } = collector();
    const unknown: RejectionRequest = {
      ...governor,
      resolution: {
        line: 'set mystery = 1',
        setting: 'mystery',
        status: 'unknown',
        replacement: null,
        response: '###ERROR IN set: INVALID NAME###',
      },
    };
    expect(await decideRejection(scripted(['yes']), out, unknown)).toBeUndefined();
    expect(await decideRejection(scripted(['default']), out, unknown)).toBe('default');
    expect(lines.join('\n')).toContain('no rule for this setting');
  });
});

describe('parseSelection', () => {
  // Nothing ticked never means everything.
  it('refuses an empty --only rather than widening it', () => {
    expect(parseSelection(undefined)).toBeUndefined();
    expect(parseSelection('esc-1')).toEqual(['esc-1']);
    expect(parseSelection('esc-1, fc')).toEqual(['esc-1', 'fc']);
    for (const empty of ['', ' ', ',', ' , ,']) {
      expect(() => parseSelection(empty), JSON.stringify(empty)).toThrow(Refusal);
    }
  });
});

describe('the ESC image file', () => {
  it('matches a version by manifest sha256 regardless of filename and never guesses from the filename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'heliup-esc-img-'));
    try {
      const payload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
      const payloadSha = await sha256Hex(payload);
      const manifest = loadManifest({
        schemaVersion: 1,
        updatedAt: '2026-12-21',
        baselines: [
          {
            id: 'esc-test',
            channel: 'stable',
            components: {
              rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
              am32: { compatible: '2.x', recommended: '2.22' },
            },
            artifacts: {
              am32: {
                targets: {
                  GOOSKY_3S_F421: { sha256: payloadSha, redistributable: false },
                },
              },
            },
          },
        ],
        presets: [],
      });

      const renamedPath = join(dir, 'mystery-build.bin');
      await writeFile(renamedPath, payload);
      const matched = await loadEscImage(renamedPath, 0, manifest);
      expect(matched.version).toBe('2.22');
      expect(matched.versionSource).toBe('manifest sha256 match');
      expect(matched.sha256).toBe(payloadSha);
      expect(matched.startAddress).toBeUndefined();

      // Same bytes without a manifest: no version is invented.
      const withoutManifest = await loadEscImage(renamedPath, 0);
      expect(withoutManifest.version).toBeUndefined();
      expect(withoutManifest.versionSource).toBe('not in manifest');

      // Filename looks like 2.20, bytes do NOT match the manifest: no version guess.
      const unmanifestedPath = join(dir, 'AM32_GOOSKY_3S_F421_2.20.bin');
      await writeFile(unmanifestedPath, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
      const unmatched = await loadEscImage(unmanifestedPath, 1, manifest);
      expect(unmatched.version).toBeUndefined();
      expect(unmatched.versionSource).toBe('not in manifest');

      // Intel HEX is parsed and matched against the manifest using raw file bytes.
      const hexContent = ':020000040800F2\n:0410000001020304E2\n:00000001FF\n';
      const hexBytes = new TextEncoder().encode(hexContent);
      const hexSha = await sha256Hex(hexBytes);
      const hexManifest = loadManifest({
        schemaVersion: 1,
        updatedAt: '2026-12-21',
        baselines: [
          {
            id: 'esc-hex',
            channel: 'stable',
            components: {
              rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
              am32: { compatible: '2.x', recommended: '2.21' },
            },
            artifacts: {
              am32: {
                targets: {
                  GOOSKY_3S_F421: { sha256: hexSha, redistributable: false },
                },
              },
            },
          },
        ],
        presets: [],
      });
      const hexPath = join(dir, 'renamed.hex');
      await writeFile(hexPath, hexBytes);
      const hexLoaded = await loadEscImage(hexPath, 0, hexManifest);
      expect(hexLoaded.version).toBe('2.21');
      expect(hexLoaded.versionSource).toBe('manifest sha256 match');
      expect(hexLoaded.startAddress).toBe(0x08001000);
      expect(hexLoaded.image).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));

      // Empty file is refused.
      const emptyPath = join(dir, 'empty.bin');
      await writeFile(emptyPath, new Uint8Array());
      await expect(loadEscImage(emptyPath, 0, manifest)).rejects.toThrow(Refusal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file it cannot read, before anything is opened', async () => {
    await expect(loadEscImage('/nonexistent/nope.hex', 0)).rejects.toThrow(Refusal);
  });
});
