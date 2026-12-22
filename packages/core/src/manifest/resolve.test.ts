// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  UnknownBaselineError,
  evaluateBaseline,
  evaluateSharedComponent,
  findManifestVersionBySha256,
  loadManifest,
} from './resolve.js';
import { FIXTURE_MANIFEST } from '../testing/fixtures.js';
import { AIRCRAFT_COMPONENTS, RADIO_COMPONENTS } from '../devices.js';

const resolved = loadManifest(FIXTURE_MANIFEST);

describe('ResolvedManifest', () => {
  it('resolves baselines by id and throws on unknown ids', () => {
    expect(resolved.baseline('rf-2.2-stable').anchorVersion).toBe('2.2.1');
    expect(resolved.tryBaseline('nope')).toBeUndefined();
    expect(() => resolved.baseline('nope')).toThrow(UnknownBaselineError);
  });

  it('picks the newest baseline per channel by anchor version', () => {
    expect(resolved.latest('stable')?.id).toBe('rf-2.2-stable');
    expect(resolved.latest('latest')?.id).toBe('rf-2.3-preview');
  });

  it('never offers a candidate as the newest of a released channel', () => {
    // A candidate with a HIGHER anchor than everything released is still not
    // what latest('latest') or latest('stable') returns — a first run must
    // not land on firmware nobody has qualified.
    const withCandidate = loadManifest({
      ...FIXTURE_MANIFEST,
      baselines: [
        ...FIXTURE_MANIFEST.baselines,
        {
          id: 'rf-9.9-candidate',
          channel: 'candidate',
          components: { rotorflight: { compatible: '9.9.x', recommended: '9.9.0' } },
        },
      ],
    });
    expect(withCandidate.baseline('rf-9.9-candidate').channel).toBe('candidate');
    expect(withCandidate.latest('latest')?.id).toBe('rf-2.3-preview');
    expect(withCandidate.latest('stable')?.id).toBe('rf-2.2-stable');
  });

  it('exposes install targets and artifacts', () => {
    const baseline = resolved.baseline('rf-2.2-stable');
    expect(baseline.installTarget('elrs')).toBe('3.5.5');
    expect(baseline.installTarget('edgetx')).toBeUndefined();
    expect(baseline.artifactFor('rotorflight', 'GOOSKY_S2')?.redistributable).toBe(true);
    expect(baseline.artifactFor('rotorflight', 'UNKNOWN_BOARD')).toBeUndefined();
  });

  it('lists presets for a baseline', () => {
    expect(resolved.presetsFor('rf-2.2-stable').map((p) => p.id)).toEqual([
      'goosky-s2-ultra-official',
    ]);
    expect(resolved.presetsFor('rf-2.1-stable')).toEqual([]);
  });

  it('finds manifest versions by artifact sha256 (case-insensitive, newest-listed first)', () => {
    const shaOld = '1'.repeat(64);
    const shaNew = 'a'.repeat(64);
    const m = loadManifest({
      schemaVersion: 1,
      updatedAt: '2026-12-21',
      baselines: [
        {
          id: 'b-old',
          channel: 'stable',
          components: {
            rotorflight: { compatible: '4.5.x', recommended: '4.5.1' },
            am32: { compatible: '2.x', recommended: '2.20' },
          },
          artifacts: {
            am32: {
              targets: {
                GOOSKY_3S_F421: { sha256: shaOld, redistributable: false },
                SHARED: { sha256: shaNew, redistributable: false },
              },
            },
          },
        },
        {
          id: 'b-new',
          channel: 'latest',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            am32: { compatible: '2.x', recommended: '2.22' },
          },
          artifacts: {
            am32: {
              targets: {
                SHARED: { sha256: shaNew, redistributable: false },
              },
            },
          },
        },
      ],
      presets: [],
    });
    expect(findManifestVersionBySha256(m, 'am32', shaOld.toUpperCase())).toBe('2.20');
    expect(findManifestVersionBySha256(m, 'am32', shaNew)).toBe('2.22');
    expect(findManifestVersionBySha256(m, 'rotorflight', shaNew)).toBeUndefined();
    expect(findManifestVersionBySha256(m, 'am32', '0'.repeat(64))).toBeUndefined();
  });

  it('resolves versions, artifacts, boardConfigs, and sha256 lookups across baselines and releases', () => {
    const shaBase = 'b'.repeat(64);
    const shaRel221 = 'c'.repeat(64);
    const shaRel219 = 'd'.repeat(64);
    const shaBoard = 'e'.repeat(64);
    const m = loadManifest({
      schemaVersion: 1,
      updatedAt: '2026-12-21',
      baselines: [
        {
          id: 'b-stable',
          channel: 'stable',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            am32: { compatible: '2.x', recommended: '2.20' },
          },
          artifacts: {
            am32: {
              targets: {
                GOOSKY_3S_F421: { sha256: shaBase, redistributable: true, url: 'https://example.com/2.20.hex' },
              },
            },
          },
        },
        {
          id: 'b-latest',
          channel: 'latest',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            am32: { compatible: '2.x', recommended: '2.22' },
          },
        },
      ],
      releases: {
        rotorflight: {
          '4.5.1': {
            targets: {
              STM32F405: { sha256: shaBase, redistributable: true, url: 'https://example.com/4.5.1.hex' },
            },
            boardConfigs: {
              'GSKY-GOOSKY_F4MINI': {
                sha256: shaBoard,
                redistributable: true,
                url: 'https://example.com/board.config',
              },
            },
          },
        },
        am32: {
          '2.19': {
            targets: {
              GOOSKY_3S_F421: { sha256: shaRel219, redistributable: true, url: 'https://example.com/2.19.hex' },
            },
          },
          '2.21': {
            targets: {
              GOOSKY_3S_F421: { sha256: shaRel221, redistributable: true, url: 'https://example.com/2.21.hex' },
            },
          },
          // Baseline entry takes precedence over a duplicate release entry.
          '2.20': {
            targets: {
              GOOSKY_3S_F421: { sha256: 'f'.repeat(64), redistributable: true, url: 'https://example.com/dup.hex' },
            },
          },
        },
      },
      presets: [],
    });

    expect(m.versionsFor('am32')).toEqual(['2.22', '2.21', '2.20', '2.19']);
    expect(m.versionsFor('rotorflight')).toEqual(['4.6.0', '4.5.1']);
    expect(m.artifactForVersion('am32', '2.20', 'GOOSKY_3S_F421')?.sha256).toBe(shaBase);
    expect(m.artifactForVersion('am32', '2.21', 'GOOSKY_3S_F421')?.sha256).toBe(shaRel221);
    expect(m.artifactForVersion('am32', '2.19', 'GOOSKY_3S_F421')?.sha256).toBe(shaRel219);
    expect(m.artifactForVersion('am32', '9.99', 'GOOSKY_3S_F421')).toBeUndefined();
    expect(m.boardConfigForVersion('rotorflight', '4.5.1', 'GSKY-GOOSKY_F4MINI')?.sha256).toBe(shaBoard);
    expect(findManifestVersionBySha256(m, 'am32', shaRel221.toUpperCase())).toBe('2.21');
    expect(findManifestVersionBySha256(m, 'am32', shaRel219)).toBe('2.19');
    expect(findManifestVersionBySha256(m, 'rotorflight', shaBase)).toBe('4.5.1');
  });
});

describe('evaluateBaseline', () => {
  const baseline = resolved.baseline('rf-2.2-stable');

  it('reports ok when everything satisfies', () => {
    const evaluation = evaluateBaseline(baseline, {
      rotorflight: '2.2.1',
      'lua-suite': '2.2.0',
      edgetx: '2.10.4',
      elrs: '3.5.5',
      am32: '4.5.1',
    });
    expect(evaluation.ok).toBe(true);
    expect(evaluation.components.every((c) => c.status === 'ok')).toBe(true);
  });

  it('flags mismatches and missing detections', () => {
    const evaluation = evaluateBaseline(baseline, { rotorflight: '2.1.0', edgetx: '2.10.4' });
    const byComponent = new Map(evaluation.components.map((c) => [c.component, c.status]));
    expect(byComponent.get('rotorflight')).toBe('mismatch');
    expect(byComponent.get('edgetx')).toBe('ok');
    expect(byComponent.get('lua-suite')).toBe('not-detected');
    expect(evaluation.ok).toBe(false);
  });

  it('reports detected components the baseline does not manage', () => {
    const preview = resolved.baseline('rf-2.3-preview');
    const evaluation = evaluateBaseline(preview, { rotorflight: '2.3.0-RC2', am32: '4.5.1' });
    const am32 = evaluation.components.find((c) => c.component === 'am32');
    expect(am32?.status).toBe('not-in-set');
    expect(evaluation.ok).toBe(true);
  });
});

describe('evaluateSharedComponent', () => {
  it('detects when a shared Lua suite would break a linked aircraft', () => {
    const baselines = [resolved.baseline('rf-2.2-stable'), resolved.baseline('rf-2.1-stable')];
    const result = evaluateSharedComponent('lua-suite', '2.2.1', baselines);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toEqual([{ baselineId: 'rf-2.1-stable', compatible: '2.1.x' }]);
  });

  it('passes when every linked baseline is satisfied', () => {
    const baselines = [resolved.baseline('rf-2.2-stable')];
    expect(evaluateSharedComponent('lua-suite', '2.2.3', baselines).ok).toBe(true);
  });
});

describe('evaluateBaseline scoped to one kind of device', () => {
  it('omits components that device could not possibly have', () => {
    // An aircraft's USB cable reaches an FC, its ESCs and its receiver. It
    // does not reach the radio's SD card, so reporting `lua-suite` as
    // "not detected" under a heading about one helicopter states something
    // false ABOUT THE HELICOPTER — the suite is not missing from it, it was
    // never the aircraft's to have.
    const baseline = resolved.baseline('rf-2.2-stable');
    const scoped = evaluateBaseline(baseline, { rotorflight: '4.5.1' }, { components: AIRCRAFT_COMPONENTS });
    expect(scoped.components.some((c) => c.component === 'lua-suite')).toBe(false);
    expect(scoped.components.some((c) => c.component === 'edgetx')).toBe(false);
  });

  it('still walks everything by default, so planners are unchanged', () => {
    // A planner reasons about a whole system — aircraft AND radio — and must
    // keep seeing every component.
    const baseline = resolved.baseline('rf-2.2-stable');
    const all = evaluateBaseline(baseline, { rotorflight: '4.5.1' });
    expect(all.components.some((c) => c.component === 'lua-suite')).toBe(true);
  });

  it('puts elrs on both sides, because the bind has two ends', () => {
    // The receiver is the aircraft's and the TX module is the radio's, running
    // the same component on different hardware. That overlap is exactly why a
    // bind is a relationship rather than a property of either device.
    expect(AIRCRAFT_COMPONENTS).toContain('elrs');
    expect(RADIO_COMPONENTS).toContain('elrs');
  });
});
