// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { DesiredIntent, Radio, DetectionSource } from '../index.js';
import { buildFleet, buildRadioTree } from './fleet.js';

/**
 * The intents `applyRadioTemplate(rf-2.3)` would have materialised: a concrete
 * desired version per class slot, and NOTHING for EdgeTX — the template only
 * ranges over it, and heliup does not install what it cannot name.
 */
const desired = (version: string): DesiredIntent => ({
  kind: 'desired',
  version,
  templateId: 'rf-2.3',
  appliedAt: '2026-08-01T00:00:00.000Z',
});

const INTENTS = {
  sd: desired('2.3.0'),
  rf: desired('4.1.0'),
};

const read = (version: string, source: DetectionSource = 'sd') => ({
  version,
  source,
  detectedAt: '2026-08-05T12:00:00Z',
});

const radio = (devices: Radio['devices'] = {}, intents?: Radio['intents']): Radio => ({
  id: 'radio-1',
  name: 'RadioMaster TX16S',
  edgetxSerial: 'TX16S-0001',
  devices,
  ...(intents !== undefined ? { intents } : {}),
  createdAt: '2026-08-01T09:00:00Z',
  updatedAt: '2026-08-05T12:00:00Z',
});

const childOf = (node: ReturnType<typeof buildRadioTree>, id: string) =>
  node.children.find((child) => child.id === id);

describe('buildRadioTree — judged by the same function the aircraft uses', () => {
  it('carries the component, the verbatim reading AND the applied intent', () => {
    const sd = childOf(buildRadioTree(radio({ sd: read('2.2.1') }, INTENTS)), 'sd');
    // The intent on the node is what the rail's intended column reads — the
    // same field the verdict was judged against, so the two cannot disagree.
    expect(sd?.component).toBe('lua-suite');
    expect(sd?.version).toBe('2.2.1');
    expect(sd?.intent).toMatchObject({ kind: 'desired', version: '2.3.0' });
  });

  it('calls a suite behind its intent an update, not "no target version"', () => {
    const sd = childOf(buildRadioTree(radio({ sd: read('2.2.1') }, INTENTS)), 'sd');
    expect(sd?.status).toBe('update');
    expect(sd?.statusNote).toContain('2.3.0');
  });

  it('calls a suite on its intended version current', () => {
    const sd = childOf(buildRadioTree(radio({ sd: read('2.3.0') }, INTENTS)), 'sd');
    expect(sd?.status).toBe('ok');
  });

  /**
   * The template pins no EdgeTX version — heliup does not install it — so no
   * intent was materialised and a handset firmware reading has no verdict:
   * heliup judges nothing it was not asked to.
   */
  it('gives a handset firmware reading no target, because nothing concrete is intended', () => {
    const fw = childOf(buildRadioTree(radio({ fw: read('2.11.5') }, INTENTS)), 'fw');
    expect(fw?.status).toBe('no-target');
    expect(fw?.intent).toBeUndefined();
  });

  it('leaves a component nobody has read unscanned, ahead of any verdict', () => {
    const tree = buildRadioTree(radio({ sd: read('2.2.1') }, INTENTS));
    // heliup has never looked at the Internal RF Module. That is an absence of evidence,
    // and it must not borrow the amber of a component that IS behind.
    expect(childOf(tree, 'rf')?.status).toBe('unscanned');
    expect(childOf(tree, 'rf')?.version).toBeUndefined();
  });

  /**
   * A version heliup cannot parse must never render as "out of date": the
   * update verdict would invite a sync chosen on the strength of a reading
   * nobody understood.
   */
  it('refuses to judge a version it cannot parse', () => {
    const sd = childOf(
      buildRadioTree(radio({ sd: read('release-candidate') }, INTENTS)),
      'sd',
    );
    expect(sd?.status).toBe('unknown-version');
  });

  it('keeps the provenance of a reading the operator typed, beside the verdict', () => {
    const sd = childOf(
      buildRadioTree(radio({ sd: read('2.2.1', 'manual') }, INTENTS)),
      'sd',
    );
    // Both facts: what is intended, and that this rests on a claim rather
    // than a measurement.
    expect(sd?.statusNote).toContain('2.3.0');
    expect(sd?.statusNote).toContain('you told heliup this');
    expect(sd?.statusNote).toContain('2026-08-05');
  });

  it('honours a per-device pin on the handset, exactly as on a helicopter', () => {
    const pinned = {
      kind: 'pinned',
      version: '2.2.1',
      pinnedAt: '2026-08-02T00:00:00.000Z',
      displaced: desired('2.3.0'),
    } as const;
    const sd = childOf(
      buildRadioTree(radio({ sd: read('2.2.1') }, { ...INTENTS, sd: pinned })),
      'sd',
    );
    expect(sd?.status).toBe('ok');
    expect(sd?.pin).toMatchObject({ version: '2.2.1' });
  });

  describe('with no template applied — heliup intends nothing', () => {
    const tree = () => buildRadioTree(radio({ sd: read('2.2.1') }));

    it('gives a reading no target rather than a verdict', () => {
      expect(childOf(tree(), 'sd')?.status).toBe('no-target');
    });

    /**
     * ONCE, on the root. Three copies of the same paragraph down the rows is
     * the cry-wolf failure that hides the note that matters — and the reason
     * is a fact about the RADIO, not about any one component.
     */
    it('says why once, on the radio, not on each of its components', () => {
      expect(tree().statusNote).toContain('No template has been applied');
      for (const child of tree().children) {
        expect(child.statusNote ?? '').not.toContain('template');
      }
    });
  });
});

describe('buildFleet — connectivity', () => {
  const aircraft = (id: string) => ({
    id,
    name: `Heli ${id}`,
    stm32Uid: id,
    devices: { fc: read('4.5.1', 'msp') },
    snapshots: [],
    createdAt: '2026-08-01T09:00:00Z',
    updatedAt: '2026-08-05T12:00:00Z',
  });

  it('marks the connected aircraft live and everything else remembered', () => {
    const fleet = buildFleet({
      aircraft: [aircraft('uid-a'), aircraft('uid-b')],
      radios: [radio()],
      connectedAircraftId: 'uid-a',
    });
    expect(fleet.aircraft.map((entry) => entry.live)).toEqual([true, false]);
    expect(fleet.radios[0]?.live).toBe(false);
  });

  it('marks a transmitter live while its storage is mounted', () => {
    // A handset is never on the serial cable, so `connected` cannot carry its
    // connectivity — the mounted volume is what makes it readable right now.
    const fleet = buildFleet({
      aircraft: [],
      radios: [radio()],
      mountedRadioId: 'radio-1',
    });
    expect(fleet.radios[0]?.live).toBe(true);
    expect(fleet.radios[0]?.connected).toBe(false);
  });

  it('prints the summary in the operator’s component nouns, never internal ids', () => {
    // A collapsed entry's summary is its only trace, and `lua-suite 2.2.1` is
    // heliup's internal spelling on the one line an operator gets.
    const fleet = buildFleet({
      aircraft: [aircraft('uid-a')],
      radios: [radio({ sd: read('2.2.1') })],
    });
    expect(fleet.aircraft[0]?.summary).toBe('Rotorflight 4.5.1');
    expect(fleet.radios[0]?.summary).toBe('Lua suite 2.2.1');
    expect(fleet.radios[0]?.summary).not.toContain('lua-suite');
  });
});
