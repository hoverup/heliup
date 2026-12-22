// SPDX-License-Identifier: GPL-3.0-only

/**
 * The fleet: every aircraft and every radio heliup knows about, and which one
 * the detail view is showing.
 *
 * This is the change the RX/TX design calls the biggest, and it is a change of
 * SUBJECT. Everything on screen used to be a view of whatever was on the far
 * end of one USB cable — which is why the radio had nowhere to live (it is
 * never on that cable) and why a receiver had no honest tense (its reading only
 * exists once the link is gone). The fleet is the subject; a live cable is one
 * capability the fleet happens to have at the moment.
 *
 * Two roots, not one. A radio is a PEER of an aircraft, never a child, for
 * three independent reasons:
 *
 *  - it is many-to-many with aircraft (`RadioAircraftLink` in core has modelled
 *    this since M0 and has never been called);
 *  - it lives on a different transport entirely — a directory handle, not a
 *    serial port;
 *  - its components are SHARED, so every helicopter linked to it depends on
 *    them. "Update the Lua suite" is a fleet-wide act, not an aircraft's.
 *
 * Pure: no DOM, no transport, no registry calls. It takes what the registry
 * already stores and decides what to say about it.
 */

import type {
  Aircraft,
  DetectedDevice,
  DetectedDevices,
  Radio,
  TemplateApplication,
} from '../registry/types.js';
import { appliedIntentOf, intentFor } from '../registry/types.js';
import type { ComponentId, DeviceId, RadioDeviceId } from '../devices.js';
import { RADIO_DEVICE_IDS, deviceComponentOf, escIndexOf } from '../devices.js';
import { COMPONENT_LABEL } from './naming.js';
import {
  judge,
  worstStatus,
  type DeviceKind,
  type DeviceNode,
  type DeviceStatus,
  type DeviceVerdict,
} from './devices.js';

export type FleetEntryKind = 'aircraft' | 'radio';

export interface FleetEntry {
  readonly id: string;
  readonly kind: FleetEntryKind;
  readonly name: string;
  /** One line under the name: what it is running, or that nothing is known. */
  readonly summary: string;
  readonly status: DeviceStatus;
  /** True for the thing on the other end of the cable right now. */
  readonly connected: boolean;
  /**
   * CONNECTIVITY — can heliup read this machine right now?
   *
   * The fleet's grouping axis (`docs/data-model.md` §5.5): live machines sit
   * expanded on top, remembered ones collapse below with their summary as the
   * trace. It is deliberately WIDER than {@link connected}, which is a fact
   * about the serial cable alone: a transmitter is never on that cable, but a
   * handset whose storage is mounted this session is every bit as readable as
   * the helicopter on USB, and drawing it collapsed under "remembered" would
   * tell the operator heliup cannot see a card it is holding open.
   */
  readonly live: boolean;
  readonly selected: boolean;
  /**
   * THE LAST TEMPLATE APPLIED, off the record — HISTORY, never a live state.
   *
   * The "Apply template…" control shows it (with its date) so the operator can
   * see what was applied and when; the per-device intents are what every row,
   * verdict and plan actually read. Absent means no template has been applied,
   * which is a real state and not a default: heliup judges nothing and plans
   * nothing for intentless devices, and a control showing a template the
   * operator never applied would tell them they had.
   */
  readonly appliedTemplate?: TemplateApplication;
}

export interface Fleet {
  readonly aircraft: readonly FleetEntry[];
  readonly radios: readonly FleetEntry[];
  /** True when there is nothing at all — a first run, not an empty fleet. */
  readonly empty: boolean;
}

/**
 * How a detection was come by, in words, for anything that is not a live read.
 *
 * `DetectionSource` has been recorded on every detection since M0 and
 * displayed nowhere. That is survivable while every version comes from MSP over
 * a cable. It stops being survivable the moment the radio arrives, because most
 * radio-side versions are `manual` — the operator typed them — and rendering an
 * operator's claim identically to a measurement launders a guess into a
 * reading.
 */
export function describeSource(component: DetectedDevice): string | undefined {
  switch (component.source) {
    case 'manual':
      return 'you told heliup this';
    case 'sd':
      return 'read from the card';
    case 'dfu':
      return 'flashed over DFU';
    case 'mock':
      return 'mock data, not a real device';
    case 'msp':
      // The only source that IS a live read, and the common case. Saying so
      // everywhere would drown the cases that matter.
      return undefined;
    case 'remembered':
      // The adopt shim's marker: the aircraft's single remembered ESC number,
      // copied onto the collective record. Aircraft surfaces carry reading age
      // through `ReadingProvenance`, so there is nothing extra to say here.
      return undefined;
    default:
      return undefined;
  }
}

/**
 * The newest thing known about a set of devices, as a summary line.
 *
 * Printed on the COMPONENT axis (`AM32 2.20`), which is the operator-facing
 * name a version belongs to, in device order; two devices agreeing on one
 * component say it once, and only genuinely different versions repeat the name.
 * The name is {@link COMPONENT_LABEL}'s, never the raw component id — a
 * collapsed entry's summary is its ONLY trace, and `lua-suite 2.2.1` is
 * heliup's internal spelling on the one line an operator gets.
 */
function summarise(devices: DetectedDevices, ids: readonly DeviceId[]): string {
  const known: string[] = [];
  for (const id of ids) {
    const found = devices[id];
    if (found === undefined) continue;
    const part = `${COMPONENT_LABEL[deviceComponentOf(id)]} ${found.version}`;
    if (!known.includes(part)) known.push(part);
  }
  return known.length > 0 ? known.join(' · ') : 'nothing read yet';
}

/** An aircraft's device ids in summary order: fc, its ESC records, rx. */
function aircraftSummaryIds(devices: DetectedDevices): readonly DeviceId[] {
  const escIds = (Object.keys(devices) as DeviceId[])
    .filter((id) => escIndexOf(id) !== undefined)
    .sort((a, b) => escIndexOf(a)! - escIndexOf(b)!);
  return ['fc', 'esc', ...escIds, 'rx'];
}

export interface BuildFleetInput {
  readonly aircraft: readonly Aircraft[];
  readonly radios: readonly Radio[];
  /** The aircraft on the other end of the cable, if any. */
  readonly connectedAircraftId?: string;
  /**
   * The transmitter whose storage is mounted THIS SESSION, if any.
   *
   * A handset's connectivity: it is never on the serial cable, so `connected`
   * cannot say heliup can read it — the mounted volume can. See
   * {@link FleetEntry.live}.
   */
  readonly mountedRadioId?: string;
  readonly selectedId?: string;
  /** Status of the connected aircraft, which the device tree has already judged. */
  readonly connectedStatus?: DeviceStatus;
}

export function buildFleet(input: BuildFleetInput): Fleet {
  // Default the selection to whatever is plugged in — the overwhelmingly
  // common case is one operator, one cable, one helicopter in front of them.
  const selectedId = input.selectedId ?? input.connectedAircraftId ?? input.aircraft[0]?.id;

  const aircraft = input.aircraft.map((entry): FleetEntry => {
    const connected = entry.id === input.connectedAircraftId;
    return {
      id: entry.id,
      kind: 'aircraft',
      name: entry.name,
      summary: summarise(entry.devices, aircraftSummaryIds(entry.devices)),
      // Only the connected aircraft has a judged status: the others hold
      // remembered versions that nothing has re-read, and colouring them from
      // stale data would state a verdict heliup has not earned.
      status: connected ? (input.connectedStatus ?? 'unscanned') : 'unscanned',
      connected,
      live: connected,
      selected: entry.id === selectedId,
      ...(entry.appliedTemplate !== undefined ? { appliedTemplate: entry.appliedTemplate } : {}),
    };
  });

  const radios = input.radios.map((entry): FleetEntry => ({
    id: entry.id,
    kind: 'radio',
    name: entry.name,
    summary: summarise(entry.devices, RADIO_DEVICE_IDS),
    // A radio is never "connected" in the serial sense — it is reached by
    // mounting an SD card, which is a different capability entirely. That
    // capability is exactly what `live` reports.
    status: 'unscanned',
    connected: false,
    live: entry.id === input.mountedRadioId,
    selected: entry.id === selectedId,
    ...(entry.appliedTemplate !== undefined ? { appliedTemplate: entry.appliedTemplate } : {}),
  }));

  return {
    aircraft,
    radios,
    empty: aircraft.length === 0 && radios.length === 0,
  };
}

/**
 * The radio as a tree of its own devices.
 *
 * Deliberately the same shape as an aircraft's, so one renderer serves both
 * and the two cannot drift into describing hardware differently. The radio's
 * three devices are the handset itself (EdgeTX), its SD card (the Lua suite)
 * and its internal TX module (ExpressLRS).
 *
 * ## Judged from the radio's OWN intents, by the same `judge`
 *
 * Until 2026-08-06 every child came out `status: 'no-target'`, hardcoded — a
 * parallel implementation of `judge` that always returned the same answer.
 * It then judged against the radio's pinned baseline; the intents refactor
 * removes even that parameter: the handset's per-device intents were
 * materialised when a template was applied to IT, so nothing a helicopter on
 * the cable carries can name a version for the handset in your hand — the
 * separation `RailInput.radioBaseline` used to enforce is now the data's own
 * shape.
 *
 * A component nobody has read stays `unscanned`, ahead of any verdict, and
 * that is the honest state: heliup has never looked. With no intents every
 * reading comes out `no-target`, and the ROOT carries the one sentence saying
 * why — no template has been applied — rather than three copies of it.
 */
export function buildRadioTree(radio: Radio): DeviceNode {
  const child = (
    id: RadioDeviceId,
    kind: DeviceKind,
    name: string,
    component: ComponentId,
  ): DeviceNode => {
    const found = radio.devices[id];
    const provenance = found === undefined ? undefined : describeSource(found);
    // The intent governing THIS device, applied against its reading — the same
    // reduction every aircraft node makes, in the one function that judges.
    const intent = intentFor(radio.intents, id);
    const applied = appliedIntentOf(intent, found?.version);
    const pin = intent?.kind === 'pinned' ? intent : undefined;
    const verdict: DeviceVerdict =
      found === undefined ? { status: 'unscanned' } : judge(applied, found.version);
    // Both facts, in the one slot a row has for them, and in this order: what
    // is intended is what the operator would act on, and how heliup came by
    // the reading is what says whether that verdict rests on a measurement or
    // on something somebody typed. Dropping either would be dropping the only
    // copy — the rail has one note per row.
    const note = [
      verdict.statusNote,
      provenance !== undefined ? `${provenance} on ${found!.detectedAt.slice(0, 10)}` : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join(' · ');
    return {
      id,
      kind,
      name,
      component,
      ...(found !== undefined ? { version: found.version } : {}),
      ...(applied !== undefined ? { intent: applied } : {}),
      ...(pin !== undefined ? { pin } : {}),
      summary: found !== undefined ? `${component} ${found.version}` : 'not read yet',
      status: verdict.status,
      ...(note !== '' ? { statusNote: note } : {}),
      details: [],
      children: [],
    };
  };

  const children = [
    child('fw', 'radio', 'Handset firmware', 'edgetx'),
    child('sd', 'radio-sd', 'Lua suite', 'lua-suite'),
    child('rf', 'elrs-tx', 'Internal RF Module', 'elrs'),
  ];
  // Said once, on the root: shared-ness is the fact that makes a radio
  // different from an aircraft, and "no template applied" is one fact about
  // the radio, not three about its components.
  const noIntent =
    children.every((node) => node.intent === undefined) &&
    ' No template has been applied, so heliup intends nothing here.';
  return {
    id: `radio-${radio.id}`,
    kind: 'radio-root',
    name: radio.name,
    summary: summarise(radio.devices, RADIO_DEVICE_IDS),
    status: worstStatus(children),
    statusNote:
      'Shared across every helicopter linked to this transmitter — an update ' +
      'here changes all of them.' +
      (noIntent === false ? '' : noIntent),
    details: [],
    children,
  };
}
