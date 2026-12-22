// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { FcDiagnostics } from '../index.js';
import type { DesiredIntent, DeviceIntents } from '../registry/types.js';
import { DEVICE_SUMMARY_MAX } from './fault.js';
import {
  STATUS_SEVERITY,
  STATUS_TEXT,
  buildDeviceTree,
  judge,
  worstStatus,
  type DeviceStatus,
  type DeviceNode,
  type DeviceTreeInput,
} from './devices.js';

/** A desired intent as `applyAircraftTemplate` materialises one. */
const desired = (version: string): DesiredIntent => ({
  kind: 'desired',
  version,
  templateId: 'rf-2.2-stable',
  appliedAt: '2026-08-01T00:00:00.000Z',
});

// Shaped like the real Goosky S2 Ultra readings from the bench, with the
// intents a template application would have materialised: one desired version
// per device class slot, the per-ESC ids inheriting `esc` through `intentFor`.
const INTENTS: DeviceIntents = {
  fc: desired('4.5.1'),
  esc: desired('2.20'),
  rx: desired('4.1.0'),
};

const S2: DeviceTreeInput = {
  aircraftName: 'S2 Ultra',
  fc: { variant: 'RTFL', version: '4.5.1', boardName: 'GOOSKY_F4MINI', targetName: 'STM32F405' },
  escs: [
    {
      index: 0,
      info: {
        version: '2.20',
        name: 'GOOSKY_3S_F421',
        mcu: 'STM32F051',
        signature: 0x1f06,
        eepromLayout: 3,
        bootloaderRevision: 1,
        bootloaderMarker: true,
      },
    },
    {
      index: 1,
      info: {
        version: '2.20',
        name: 'GOOSKY_3S_F421',
        mcu: 'STM32F051',
        signature: 0x1f06,
        eepromLayout: 3,
        bootloaderRevision: 1,
        bootloaderMarker: true,
      },
    },
  ],
  rx: {
    info: {
      displayName: 'BFPV Nano 2G4RX',
      serialNumber: 0x454c5253,
      hardwareVersion: 0,
      softwareVersion: 0x040100,
      fieldCount: 0,
      parameterVersion: 0,
    },
    version: '4.1.0',
    isElrs: true,
  },
  intents: INTENTS,
};

/** A child by device id, so these assertions do not depend on row order. */
function child(tree: { readonly children: readonly DeviceNode[] }, id: string): DeviceNode | undefined {
  return tree.children.find((node) => node.id === id);
}

describe('buildDeviceTree', () => {
  it('lays the aircraft out as the hardware actually is', () => {
    const tree = buildDeviceTree(S2);
    expect(tree.name).toBe('S2 Ultra');
    expect(tree.children.map((c) => c.id)).toEqual(['fc', 'rx', 'esc-0', 'esc-1']);
    expect(child(tree, 'fc')?.summary).toBe('RTFL 4.5.1');
    expect(child(tree, 'rx')?.summary).toBe('BFPV Nano 2G4RX 4.1.0');
  });

  it('names two ESCs main and tail, because that is what a heli has', () => {
    const tree = buildDeviceTree(S2);
    expect(child(tree, 'esc-0')?.name).toBe('ESC 0 (main)');
    expect(child(tree, 'esc-1')?.name).toBe('ESC 1 (tail)');
    // With any other count the role would be a guess, so it is left off.
    const one = buildDeviceTree({ ...S2, escs: [S2.escs![0]!] });
    expect(child(one, 'esc-0')?.name).toBe('ESC 0');
  });

  it('calls a current aircraft current', () => {
    const tree = buildDeviceTree(S2);
    expect(tree.children.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(tree.status).toBe('ok');
    expect(tree.summary).toBe('4 current');
  });

  it('rolls the aircraft status up to its least current component', () => {
    const escs = S2.escs!;
    const tree = buildDeviceTree({
      ...S2,
      escs: [{ ...escs[0]!, info: { ...escs[0]!.info!, version: '1.99' } }, escs[1]!],
    });
    expect(tree.status).toBe('update');
    expect(tree.summary).toContain('to update');
    expect(child(tree, 'esc-0')?.statusNote).toContain('2.20');
  });

  it('judges each ESC on its own reading, not on one shared verdict', () => {
    // The registry holds ONE `am32` version per aircraft, so the baseline
    // evaluation cannot express "the main ESC is current and the tail is
    // not". A heli that carries both would hide the stale one behind the
    // fresh one — so the tree compares each ESC itself.
    const escs = S2.escs!;
    const tree = buildDeviceTree({
      ...S2,
      escs: [escs[0]!, { ...escs[1]!, info: { ...escs[1]!.info!, version: '1.99' } }],
    });
    expect(child(tree, 'esc-0')?.status).toBe('ok');
    expect(child(tree, 'esc-0')?.statusNote).toBeUndefined();
    expect(child(tree, 'esc-1')?.status).toBe('update');
    expect(child(tree, 'esc-1')?.statusNote).toContain('2.20');
  });

  it('refuses to call a version it cannot parse out of date', () => {
    const escs = S2.escs!;
    const tree = buildDeviceTree({
      ...S2,
      escs: [{ ...escs[0]!, info: { ...escs[0]!.info!, version: 'garbage' } }],
    });
    // `satisfies` says false for anything unparseable, which as an "update"
    // verdict would invite a flash off a reading heliup did not understand.
    // It is its own state, not "not scanned": heliup DID look, and the fact
    // that it looked and came away without a verdict is the thing to report.
    expect(child(tree, 'esc-0')?.status).toBe('unknown-version');
    expect(child(tree, 'esc-0')?.statusNote).toContain('cannot compare');
  });

  it('has no verdict on a device that answered without a version', () => {
    // A receiver that identified itself but reported no version leaves heliup
    // holding a device and no comparison — the same hole as an unparseable
    // version, and the same reason not to render it as either current or
    // stale. Saying so out loud is what stops it reading as "current".
    const tree = buildDeviceTree({ ...S2, rx: { ...S2.rx!, version: undefined } });
    expect(child(tree, 'rx')?.status).toBe('unknown-version');
    expect(child(tree, 'rx')?.statusNote).toBe('reported no version');
  });

  it('judges a receiver that gave up a version but no device info', () => {
    // `info` and `version` are filled in INDEPENDENTLY from the scan result, so
    // this combination is reachable. Keying the verdict on `info` alone made it
    // `unreadable` — a red dot — beside a row printing "4.1.0 = 4.1.0" in
    // green. Found by rendering the rail, not by any test: the two facts were
    // each correct on their own and only contradicted each other on screen.
    const tree = buildDeviceTree({ ...S2, rx: { version: '4.1.0', isElrs: true } });
    expect(child(tree, 'rx')?.status).toBe('ok');
  });

  it('still says unreadable when the receiver gave up NOTHING', () => {
    // The distinction the fix above must not flatten: no version and no info is
    // a receiver that never answered, which is a fault rather than a gap.
    const tree = buildDeviceTree({ ...S2, rx: { error: 'no response' } });
    expect(child(tree, 'rx')?.status).toBe('unreadable');
  });

  it('has no opinion about a device with no intent', () => {
    const tree = buildDeviceTree({
      ...S2,
      intents: { fc: desired('4.5.1') },
    });
    // "Nothing is intended for this ESC" is not the same as "this ESC is
    // stale", and it is not "nobody scanned this ESC" either — it was read.
    // The fix is applying a template or pinning, never a flash, and reporting
    // it as anything about the ESC sends the operator to the wrong place.
    expect(child(tree, 'esc-0')?.status).toBe('no-target');
    expect(child(tree, 'esc-0')?.statusNote).toBeUndefined();
  });

  it('separates "no intent" from "not scanned"', () => {
    // The tree only ever holds devices heliup has in hand, so with no intents
    // the FC has still been read: what is missing is something to judge it
    // against, not the reading.
    const tree = buildDeviceTree({ ...S2, intents: undefined });
    expect(child(tree, 'fc')?.status).toBe('no-target');
    expect(child(tree, 'fc')?.summary).toBe('RTFL 4.5.1');
  });

  it('carries the applied intent on the node — the one field both columns read', () => {
    // The verdict and the intended column used to come from two
    // independently-passed baselines that only a runtime throw kept aligned.
    // Both now read `DeviceNode.intent`, written once here, so the
    // two-baselines-in-one-row state has no encoding at all.
    const tree = buildDeviceTree(S2);
    expect(child(tree, 'fc')?.intent).toMatchObject({ kind: 'desired', version: '4.5.1' });
    expect(child(tree, 'esc-0')?.intent).toMatchObject({ kind: 'desired', version: '2.20' });
    expect(child(tree, 'rx')?.intent).toMatchObject({ kind: 'desired', version: '4.1.0' });
  });

  it('separates "not scanned" from "did not answer"', () => {
    // No ESC or RX entries at all: heliup has not looked, which is not a fault.
    const unscanned = buildDeviceTree({ ...S2, escs: undefined, rx: undefined });
    expect(unscanned.children.map((c) => c.id)).toEqual(['fc']);
    expect(unscanned.summary).not.toContain('unreadable');

    // An entry that answered nothing IS a fault and reads as one — as a WORD.
    // `nowText` falls back to `summary` when there is no version, so the fault
    // itself may never live there: the whole of a `FourWayError`, remediation
    // included, was rendered where a version belongs on both ESC rows in both
    // columns. The fault is the note and a field; the advice is in the log.
    const dead = buildDeviceTree({
      ...S2,
      escs: [{ index: 0, error: '4-way 0x37: D_GENERAL_ERROR' }],
      rx: undefined,
    });
    expect(child(dead, 'esc-0')?.status).toBe('unreadable');
    expect(child(dead, 'esc-0')?.summary).toBe(STATUS_TEXT.unreadable);
    expect(child(dead, 'esc-0')?.statusNote).toBe('4-way 0x37: D_GENERAL_ERROR');
    expect(dead.summary).toContain('unreadable');
  });

  it('never lets a device row carry prose, however long the fault is', () => {
    // The bench string, in full: a fault plus its remediation. `escScan` no
    // longer stores this — `FourWayError` splits `summary` from `remedy` — but
    // a reading from an older record, or from some other error, can still
    // arrive long. It is DROPPED rather than truncated: an ellipsis mid-word is
    // the defect this exists to remove, and the full text is in the log.
    const long =
      '4-way command 0x37 failed: D_GENERAL_ERROR. If this keeps happening part-way through a ' +
      'long read or write, POWER THE HANDSET OFF and try again.';
    const tree = buildDeviceTree({ ...S2, escs: [{ index: 0, error: long }], rx: undefined });
    const esc = child(tree, 'esc-0')!;
    expect(esc.summary.length).toBeLessThanOrEqual(DEVICE_SUMMARY_MAX);
    expect(esc.statusNote).toBeUndefined();
    // Not lost: it is a field, so the detail pane and the all-fields page have
    // it. Nothing about a device may be silently discarded to make a row fit.
    expect(esc.details.some((detail) => detail.value === long)).toBe(true);

    // EVERY node, whatever arrived. The rule is about the slot, not about one
    // device: `nowText` reads `summary` on the flight controller and the
    // receiver too.
    for (const node of [tree, ...tree.children]) {
      expect(node.summary.length).toBeLessThanOrEqual(DEVICE_SUMMARY_MAX);
    }
  });

  it('counts the facts apart in the one-line summary', () => {
    // One ESC read, one silent, and a manifest with nothing to say about
    // either. Reported as a single "3 not scanned" that is three different
    // jobs — charge nothing, go find the dead ESC, update heliup — collapsed
    // into one sentence that describes none of them.
    const escs = S2.escs!;
    const tree = buildDeviceTree({
      ...S2,
      intents: { fc: desired('4.5.1') },
      escs: [escs[0]!, { index: 1, error: 'no answer' }],
    });
    expect(tree.children.map((c) => c.status)).toEqual([
      'ok',
      'no-target',
      'no-target',
      'unreadable',
    ]);
    // "with no target version", not "not in the target baseline": the noun has
    // to be true when there is no baseline at all, which is what an unpinned
    // helicopter now produces on every device.
    expect(tree.summary).toBe('1 current · 1 unreadable · 2 with no target version');
    // The fault leads the aircraft's own verdict, not the manifest gap.
    expect(tree.status).toBe('unreadable');
  });

  it('flags a CRSF device that is not ExpressLRS', () => {
    const tree = buildDeviceTree({
      ...S2,
      rx: { ...S2.rx!, isElrs: false },
    });
    expect(child(tree, 'rx')?.statusNote).toContain('not "ELRS"');
  });

  it('ranks the aircraft dot by what the operator has to do about it', () => {
    const at = (...statuses: readonly DeviceStatus[]): DeviceStatus =>
      worstStatus(statuses.map((status) => ({ status })) as never);

    // A device that cannot be read is a worse thing to be silent about than
    // one that merely needs a newer version: it might be anything, including
    // broken, and it hides whatever it would have reported.
    expect(at('update', 'unreadable')).toBe('unreadable');

    // An actionable flash outranks every state that means "heliup has no
    // verdict" — burying a real recommendation behind a bus nobody scanned is
    // how an operator misses it.
    expect(at('update', 'unknown-version', 'missing', 'unscanned', 'no-target')).toBe('update');

    // Among the non-verdicts, a reading heliup could not judge outranks a
    // component that was never there to read, which outranks one nobody
    // looked for.
    expect(at('unknown-version', 'missing', 'unscanned', 'no-target')).toBe('unknown-version');
    expect(at('missing', 'unscanned', 'no-target')).toBe('missing');
    expect(at('unscanned', 'no-target')).toBe('unscanned');

    // A manifest gap is heliup's problem, not the aircraft's: it ranks last of
    // everything, so a heli whose every judged component is current never goes
    // amber or red because the shipped data has a hole in it. It still beats
    // `ok`, because "everything heliup could judge is current" is a smaller
    // claim than "this aircraft is current" and heliup does not make claims it
    // has not checked.
    expect(at('ok', 'no-target')).toBe('no-target');
    expect(at('ok', 'ok')).toBe('ok');

    // Nothing detected at all is an aircraft heliup has not looked at, not a
    // healthy one.
    expect(worstStatus([])).toBe('unscanned');
  });
});

describe('what the aircraft can and cannot observe about itself', () => {
  const diagnostics = (
    voltageMeterSource: number,
    extra: Partial<FcDiagnostics> = {},
  ): FcDiagnostics => ({
    batteryConfig: {
      capacity: 5000,
      cellCount: 0,
      voltageMeterSource,
      currentMeterSource: voltageMeterSource,
      minCellVoltage: 3.3,
      maxCellVoltage: 4.3,
      fullCellVoltage: 4.15,
      warningCellVoltage: 3.5,
    },
    voltageMeters: [],
    currentMeters: [],
    motors: [],
    unsupported: [],
    ...extra,
  });

  it('leaves the pack’s rows to describePack — the tree carries no second copy', () => {
    // The pack is a machine gauge; its reading and how it is measured are
    // `describePack`'s, folded onto the header by `aircraftRegions`. A second
    // derivation here put "Pack measured via" and "Pack · Measured via" on the
    // same pane — one battery described twice by two functions.
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      diagnostics: diagnostics(2),
    });
    expect(tree.details.some((d) => d.label.startsWith('Pack'))).toBe(false);
    // The sensing explanation stays on the tree node: worklist and doctor read
    // the tree, and the header takes describePack's copy instead of this one.
    expect(tree.statusNote).toMatch(/ESC telemetry/);
  });

  it('shows a meter reading zero rather than hiding it', () => {
    // "No meter" and "a meter reading nothing" are different faults, and only
    // one of them is fixed by charging the battery.
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      diagnostics: diagnostics(1, {
        voltageMeters: [{ id: 10, name: 'battery', volts: 0.04 }],
      }),
    });
    expect(tree.details).toContainEqual({
      label: 'Voltage · battery',
      value: '0.04V',
      diagnostic: true,
    });
  });

  it('says nothing when heliup has not read the diagnostics', () => {
    const tree = buildDeviceTree({ aircraftName: 'S2 Ultra' });
    expect(tree.statusNote).toBeUndefined();
    expect(tree.details.some((d) => d.label.startsWith('Voltage'))).toBe(false);
  });
});

describe('a remembered reading is not a measurement', () => {
  it('says so on the aircraft when nothing has been re-read this session', () => {
    // The receiver scan ends the USB link — passthrough is a byte pump with no
    // exit — so heliup routinely shows readings it cannot currently confirm.
    // An ESC version from four days ago is evidence the ESC WAS on that
    // firmware, not that it is now: it could have been swapped since.
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      readings: { capturedAt: '2026-08-01T02:00:00.000Z', live: false, age: '4 days ago' },
    });
    expect(tree.details).toContainEqual({
      label: 'Devices last read',
      value: '4 days ago — not re-read this session',
    });
  });

  it('stays silent once this session has read the hardware', () => {
    // "just now, live" on every screen is noise. The label exists to mark the
    // exception, so showing it always would stop it meaning anything.
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      readings: { capturedAt: '2026-08-05T02:00:00.000Z', live: true, age: 'just now' },
    });
    expect(tree.details.some((d) => d.label === 'Devices last read')).toBe(false);
  });
});

describe('an intent that is BEHIND the hardware', () => {
  // The bench aircraft, exactly: a flight controller on 4.6.0 whose intent —
  // materialised from `rf-2.2-stable` — is 4.5.1. The planner emits a FLASH
  // targeting 4.5.1 — a full-chip erase and a settings restore that move the
  // aircraft backwards — and every surface used to draw it as an ordinary
  // update.
  const behind = desired('4.5.1');

  it('calls it a downgrade rather than an update', () => {
    const verdict = judge(behind, '4.6.0');
    expect(verdict.status).toBe('downgrade');
    expect(verdict.statusNote).toBe('the intended 4.5.1 is older than what is fitted');
  });

  it('says which way it goes in the dot tooltip and the counting line', () => {
    // The dot is amber either way — the direction is not a severity — so the
    // words are what carry it, on both surfaces that print a status.
    expect(STATUS_TEXT.downgrade).toContain('back');
    expect(STATUS_TEXT.downgrade).not.toBe(STATUS_TEXT.update);
    expect(STATUS_SEVERITY.downgrade).toBe('update');
  });

  it('reaches the flight controller, which used to be judged somewhere else', () => {
    // The FC was the ONE device on the aircraft that did not go through
    // `judge`: it read `evaluateBaseline`'s verdict, which is
    // `satisfies(compatible)` and nothing else, so it could not tell a
    // downgrade from an update. It is also the device the defect was found on.
    const tree = buildDeviceTree({
      ...S2,
      fc: { ...S2.fc!, version: '4.6.0' },
      escs: undefined,
      rx: undefined,
      intents: { fc: desired('4.5.1') },
    });
    expect(child(tree, 'fc')?.status).toBe('downgrade');
    // And the aircraft speaks for it: a downgrade outranks an update, because
    // it is the unusual one and the one where staging without reading does harm.
    expect(tree.status).toBe('downgrade');
    expect(tree.summary).toBe('1 ahead of the baseline');
  });

  it('names AHEAD OF THE INTENT even where the old model said ok', () => {
    // The old `judge` read a device ahead of `recommended` but inside
    // `compatible` as nothing-to-do. An intent is a concrete version — the
    // range is knowledge, warned at plan time, never a verdict — so ahead of
    // the intent is a DOWNGRADE verdict wherever the range sat. Named, not
    // refused: the noop is the planner's business only when versions match.
    expect(judge(desired('4.5.1'), '4.6.0').status).toBe('downgrade');
  });

  it('refuses to claim a direction it cannot compute', () => {
    expect(judge(desired('2.20'), 'GOOSKY_3S').status).toBe('unknown-version');
    expect(judge(desired('unparseable'), '4.6.0').status).toBe('unknown-version');
  });

  it('reads a pinned device ok, and only while the reading matches', () => {
    const pin = {
      kind: 'pinned',
      version: '2.19',
      pinnedAt: '2026-08-01T00:00:00.000Z',
      displaced: desired('2.20'),
    } as const;
    expect(judge(pin, '2.19')).toEqual({ status: 'ok', statusNote: 'pinned to 2.19 by you' });
    // A pin that no longer matches arrives here already reduced to its
    // displaced desire (`appliedIntentOf`) — judged directly, the mismatched
    // pin is simply a target like any other, which callers must not do.
  });
});
