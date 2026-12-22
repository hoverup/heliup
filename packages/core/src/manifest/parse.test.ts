// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ManifestError, parseManifest } from './parse.js';
import { FIXTURE_MANIFEST, FIXTURE_SHA } from '../testing/fixtures.js';

function issuesOf(input: unknown): string[] {
  try {
    parseManifest(input);
    return [];
  } catch (error) {
    if (error instanceof ManifestError) return error.issues.map((i) => `${i.path}: ${i.message}`);
    throw error;
  }
}

function withBaseline(overrides: Record<string, unknown>): unknown {
  return {
    schemaVersion: 1,
    baselines: [
      {
        id: 'test-baseline',
        channel: 'stable',
        components: { rotorflight: '2.2.1' },
        ...overrides,
      },
    ],
  };
}

describe('parseManifest', () => {
  it('parses the fixture manifest and normalizes specs', () => {
    const manifest = parseManifest(FIXTURE_MANIFEST);
    expect(manifest.baselines).toHaveLength(3);
    const baseline = manifest.baselines[0]!;
    // Exact string spec gains itself as recommended.
    expect(baseline.components.rotorflight).toEqual({ compatible: '2.2.1', recommended: '2.2.1' });
    // Range string spec stays open.
    expect(baseline.components.edgetx).toEqual({ compatible: '>=2.10' });
    // Object spec is preserved.
    expect(baseline.components['lua-suite']).toEqual({ compatible: '2.2.x', recommended: '2.2.1' });
    expect(baseline.artifacts?.rotorflight?.targets.GOOSKY_S2?.sha256).toBe(FIXTURE_SHA);
    expect(manifest.presets[0]?.appliesTo).toBe('rf-2.2-stable');
  });

  it('reads a legacy top-level "sets" key as baselines', () => {
    // The concept was renamed from "set" to "baseline". A manifest written
    // before that rename would otherwise parse as having no baselines at all,
    // which is heliup forgetting every version it manages. Same schemaVersion:
    // nothing about the SHAPE changed.
    const { baselines, ...rest } = FIXTURE_MANIFEST as unknown as Record<string, unknown>;
    const legacy = { ...rest, sets: baselines };
    expect(parseManifest(legacy).baselines).toHaveLength(3);
  });

  it('prefers "baselines" when a manifest somehow carries both keys', () => {
    const { baselines } = FIXTURE_MANIFEST as unknown as { baselines: unknown[] };
    const both = { ...(FIXTURE_MANIFEST as object), sets: [] };
    expect(parseManifest(both).baselines).toHaveLength(baselines.length);
  });

  it('ignores unknown top-level fields like $schema', () => {
    const manifest = parseManifest({ ...(FIXTURE_MANIFEST as object), $schema: './x.json' });
    expect(manifest.baselines).toHaveLength(3);
  });

  it('rejects a wrong schemaVersion', () => {
    expect(issuesOf({ schemaVersion: 2, baselines: [] })).toContainEqual(
      expect.stringContaining('$.schemaVersion'),
    );
  });

  it('rejects non-object input', () => {
    expect(issuesOf('nope')).toContainEqual(expect.stringContaining('$'));
  });

  it('rejects unknown components', () => {
    const issues = issuesOf(
      withBaseline({ components: { rotorflight: '2.2.1', betaflight: '4.5.0' } }),
    );
    expect(issues).toContainEqual(expect.stringContaining('betaflight: unknown component'));
  });

  it('requires a rotorflight spec', () => {
    const issues = issuesOf(withBaseline({ components: { edgetx: '>=2.10' } }));
    expect(issues).toContainEqual(expect.stringContaining('rotorflight'));
  });

  it('requires rotorflight to pin an installable version', () => {
    const issues = issuesOf(withBaseline({ components: { rotorflight: '2.2.x' } }));
    expect(issues).toContainEqual(expect.stringContaining('anchors the baseline'));
  });

  it('rejects a recommended version outside its compatible range', () => {
    const issues = issuesOf(
      withBaseline({ components: { rotorflight: { compatible: '2.2.x', recommended: '2.3.0' } } }),
    );
    expect(issues).toContainEqual(expect.stringContaining('does not satisfy'));
  });

  it('rejects unparsable ranges and versions', () => {
    expect(issuesOf(withBaseline({ components: { rotorflight: 'latest' } }))).toContainEqual(
      expect.stringContaining('unparsable'),
    );
  });

  it('rejects malformed artifacts', () => {
    const issues = issuesOf(
      withBaseline({
        artifacts: {
          rotorflight: { targets: { GOOSKY_S2: { sha256: 'short', redistributable: true } } },
        },
      }),
    );
    expect(issues).toContainEqual(expect.stringContaining('sha256'));
  });

  it('rejects duplicate baseline ids and dangling preset references', () => {
    const base = {
      id: 'dup',
      channel: 'stable',
      components: { rotorflight: '2.2.1' },
    };
    const issues = issuesOf({
      schemaVersion: 1,
      baselines: [base, { ...base }],
      presets: [{ id: 'p1', appliesTo: 'missing-baseline', description: 'x' }],
    });
    expect(issues).toContainEqual(expect.stringContaining('duplicate baseline id'));
    expect(issues).toContainEqual(
      expect.stringContaining('unknown baseline "missing-baseline"'),
    );
  });

  it('rejects bad channels', () => {
    expect(issuesOf(withBaseline({ channel: 'nightly' }))).toContainEqual(
      expect.stringContaining('channel'),
    );
  });

  it('accepts a valid positive integer sequence', () => {
    const manifest = parseManifest({ ...(FIXTURE_MANIFEST as object), sequence: 42 });
    expect(manifest.sequence).toBe(42);
  });

  it('allows missing sequence for backwards compatibility', () => {
    const manifest = parseManifest(FIXTURE_MANIFEST);
    expect(manifest.sequence).toBeUndefined();
  });

  it('rejects invalid sequence values', () => {
    for (const bad of [0, -1, 1.5, '1', null, true]) {
      expect(issuesOf({ schemaVersion: 1, sequence: bad, baselines: [] })).toContainEqual(
        expect.stringContaining('$.sequence'),
      );
    }
  });

  it('aggregates every issue into the error message', () => {
    try {
      parseManifest({ schemaVersion: 9, baselines: 'x' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ManifestError);
      expect((error as ManifestError).message).toContain('$.schemaVersion');
      expect((error as ManifestError).message).toContain('$.baselines');
    }
  });

  it('parses optional top-level releases and preserves targets and boardConfigs', () => {
    const manifest = parseManifest({
      ...(FIXTURE_MANIFEST as object),
      releases: {
        rotorflight: {
          '4.5.1': {
            targets: {
              STM32F405: { sha256: FIXTURE_SHA, redistributable: true, url: 'https://example.com/rf.hex' },
            },
            boardConfigs: {
              'GSKY-GOOSKY_F4MINI': {
                sha256: FIXTURE_SHA,
                redistributable: true,
                url: 'https://example.com/board.config',
              },
            },
          },
        },
      },
    });
    expect(manifest.releases?.rotorflight?.['4.5.1']?.targets.STM32F405?.sha256).toBe(FIXTURE_SHA);
    expect(manifest.releases?.rotorflight?.['4.5.1']?.boardConfigs?.['GSKY-GOOSKY_F4MINI']?.sha256).toBe(
      FIXTURE_SHA,
    );
  });

  it('rejects malformed releases entries', () => {
    const issues = issuesOf({
      ...(FIXTURE_MANIFEST as object),
      releases: {
        betaflight: {},
        am32: {
          'not-a-version': { targets: {} },
          '2.21': { targets: { GOOSKY_3S_F421: { sha256: 'bad', redistributable: true } } },
        },
      },
    });
    expect(issues).toContainEqual(expect.stringContaining('$.releases.betaflight: unknown component'));
    expect(issues).toContainEqual(expect.stringContaining('$.releases.am32.not-a-version'));
    expect(issues).toContainEqual(expect.stringContaining('$.releases.am32.2.21.targets.GOOSKY_3S_F421.sha256'));
  });
});
