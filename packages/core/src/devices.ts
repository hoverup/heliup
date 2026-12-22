// SPDX-License-Identifier: GPL-3.0-only

/**
 * The five independently-versioned components of a Rotorflight helicopter
 * system, and the physical devices they live on. One component (elrs) spans
 * two devices: the radio's internal TX module and the aircraft's receiver.
 */

export const COMPONENT_IDS = ['rotorflight', 'lua-suite', 'edgetx', 'elrs', 'am32'] as const;
export type ComponentId = (typeof COMPONENT_IDS)[number];

export function isComponentId(value: string): value is ComponentId {
  return (COMPONENT_IDS as readonly string[]).includes(value);
}

export const DEVICE_KINDS = ['fc', 'esc', 'elrs-rx', 'radio', 'radio-sd', 'elrs-tx'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const DEVICE_COMPONENT: Record<DeviceKind, ComponentId> = {
  fc: 'rotorflight',
  esc: 'am32',
  'elrs-rx': 'elrs',
  radio: 'edgetx',
  'radio-sd': 'lua-suite',
  'elrs-tx': 'elrs',
};

/** Devices that belong to an aircraft (ESC and receiver are children of the aircraft). */
export const AIRCRAFT_DEVICES = ['fc', 'esc', 'elrs-rx'] as const satisfies readonly DeviceKind[];

/** Devices that belong to a radio. */
export const RADIO_DEVICES = ['radio', 'radio-sd', 'elrs-tx'] as const satisfies readonly DeviceKind[];

/**
 * The components reachable through an AIRCRAFT, derived from the device table
 * above rather than listed again.
 *
 * `elrs` is in both this and RADIO_COMPONENTS on purpose: the receiver is the
 * aircraft's and the TX module is the radio's, and they run the same component
 * on different hardware. That overlap is the reason a bind is a relationship
 * between two devices rather than a property of either.
 */
export const AIRCRAFT_COMPONENTS: readonly ComponentId[] = [
  ...new Set(AIRCRAFT_DEVICES.map((device) => DEVICE_COMPONENT[device])),
];

/**
 * THE ID A DEVICE IS KNOWN BY ACROSS THE WHOLE APPLICATION — one vocabulary,
 * shared by the registry, the device tree, the planner's action ids, the rail's
 * selectors and the per-device pin keys.
 *
 * There used to be two: a plan step named the receiver `elrs-rx` (its
 * `DeviceKind`) while `buildDeviceTree` named its node `rx`, and `devicePinKey`
 * existed purely to translate between two of heliup's own names — which is the
 * confession that there was one name too many. The id set is the tree's,
 * because the tree's ids were already load-bearing everywhere (pin keys, backup
 * filenames, rail selectors): `fc`, `esc-0`/`esc-1` (one physical ESC each),
 * `rx`, and the radio's `fw`, `sd`, `rf`.
 *
 * The bare `esc` id is the COLLECTIVE: a remembered detection has one `am32`
 * number and no indexes, so it gets ONE record and ONE plan step covering every
 * ESC fitted, naming no particular device — inventing an index for it would put
 * a real 4-way address on a guess. A per-device pin can never be about it.
 */
export type AircraftDeviceId = 'fc' | 'esc' | `esc-${number}` | 'rx';
export type RadioDeviceId = 'fw' | 'sd' | 'rf';
export type DeviceId = AircraftDeviceId | RadioDeviceId;

/**
 * The aircraft's device SLOTS in plan order. The `esc` slot expands to
 * `esc-0`, `esc-1`, … when per-ESC readings exist, and stays the collective
 * `esc` otherwise.
 */
export const AIRCRAFT_DEVICE_IDS = ['fc', 'esc', 'rx'] as const satisfies readonly DeviceId[];

/** The radio's device ids, in tree order. */
export const RADIO_DEVICE_IDS = ['fw', 'sd', 'rf'] as const satisfies readonly DeviceId[];

/** The physical ESC a per-ESC id names; undefined for everything else. */
export function escIndexOf(id: string): number | undefined {
  const match = /^esc-(\d+)$/.exec(id);
  return match === null ? undefined : Number(match[1]);
}

export function isDeviceId(value: string): value is DeviceId {
  return (
    value === 'fc' ||
    value === 'esc' ||
    value === 'rx' ||
    value === 'fw' ||
    value === 'sd' ||
    value === 'rf' ||
    escIndexOf(value) !== undefined
  );
}

/**
 * A device id's KIND — the dispatch axis a plan step and an adapter share.
 *
 * This is the ONE remaining translation between the id vocabulary and the kind
 * vocabulary, and it lives at the boundary where a plan is built rather than at
 * N render sites. The kinds survive because they answer a different question
 * ("what sort of hardware is this step about", which is what the executor
 * dispatches adapters on); the ids answer "which physical thing".
 */
export function deviceKindOf(id: DeviceId): DeviceKind {
  if (id === 'fc') return 'fc';
  if (id === 'rx') return 'elrs-rx';
  if (id === 'fw') return 'radio';
  if (id === 'sd') return 'radio-sd';
  if (id === 'rf') return 'elrs-tx';
  return 'esc';
}

/** The project whose version line the device with this id runs. */
export function deviceComponentOf(id: DeviceId): ComponentId {
  return DEVICE_COMPONENT[deviceKindOf(id)];
}

/** The components reachable through a RADIO — see AIRCRAFT_COMPONENTS. */
export const RADIO_COMPONENTS: readonly ComponentId[] = [
  ...new Set(RADIO_DEVICES.map((device) => DEVICE_COMPONENT[device])),
];
