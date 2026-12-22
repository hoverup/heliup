// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE FLIGHT PACK, as a region of the screen rather than a log line.
 *
 * The pack is not a device — heliup cannot read a version off it or write
 * anything to it — but it is hardware, it is on the bench, and it GATES the
 * most dangerous thing this application does. `updateEscFirmware` refuses to
 * start without a reading (`Am32BatteryError`), refuses outright below
 * `LOW_CELL_VOLTAGE`, and on an aircraft whose FC cannot sense a pack at all it
 * asks the operator to attest one instead. Three different states, all of them
 * invisible until the moment a write was refused.
 *
 * That invisibility shipped a bug, and it took a bench session to find. The ESC
 * scan samples the pack at the last instant MSP answers and stores it; the app
 * then re-detects to prove the FC took the link back; and the re-detect
 * destroyed the reading the scan had just taken. Every ESC write was refused
 * with "no battery reading was taken before passthrough" seconds after a scan
 * that took one. Nothing on screen said whether heliup held a usable reading,
 * so there was nothing to contradict the refusal.
 *
 * So this region states two facts side by side, and they are genuinely
 * different:
 *
 *  - **now** — what the FC's own sensing says at this moment, which is a
 *    property of the helicopter;
 *  - **held** — the reading an ESC write would actually be judged against,
 *    which is a property of this session and can be absent while the first one
 *    is healthy.
 *
 * And it keeps MEASURED apart from ATTESTED. On a Goosky S2 Ultra the FC
 * reports `BATTERY_NOT_PRESENT` with a pack plugged in, because vbat is sensed
 * through ESC telemetry rather than a divider — so the honest reading is "you
 * told heliup this", and it must never look like a measurement.
 *
 * Pure: no DOM, no transport. `ui/render.ts` paints what this decides.
 */

import type { BatteryState } from '../msp/client.js';
import type { FcDiagnostics } from '../msp/diagnostics.js';
import { LOW_CELL_VOLTAGE, cellVoltage } from '../msp/client.js';
import { VOLTAGE_METER_SOURCE, explainPackSensing } from '../msp/diagnostics.js';
import type { DeviceDetail, DotSeverity } from './devices.js';

/**
 * The colour vocabulary, named in the state layer so `ui/render.ts` keeps the
 * choice of pixel and this keeps the choice of meaning. Deliberately NOT
 * `DeviceStatus`: that union answers "how does this version compare with the
 * target baseline", and a battery has no version. Sharing it would have meant
 * calling a flat pack "update available".
 */
export type PackSeverity = 'ok' | 'warn' | 'unknown' | 'bad';

/**
 * The pack's own colours, mapped to the four the stylesheet defines. Stated
 * once here, beside the vocabulary it translates, because both the pack card
 * and the pack's row in the rail need it and a second copy is how the two come
 * to paint one battery two colours.
 */
export const PACK_DOT_SEVERITY: Record<PackSeverity, DotSeverity> = {
  ok: 'ok',
  warn: 'update',
  unknown: 'unknown',
  bad: 'error',
};

/**
 * THE PACK AS A MACHINE GAUGE — what the fleet entry draws.
 *
 * The pack is not a device (`docs/data-model.md` §1.5): it has no firmware, no
 * intent and no journal, and modelling it as a sibling of the FC forced a
 * special case into every surface — `not-versioned`, `selectable: false`, a row
 * with nothing to say. It is a READING ABOUT THE MACHINE, so it renders at
 * machine level: one line on the aircraft's own fleet entry.
 *
 * The gauge is ABSENT — not a dead row — while there is nothing to say:
 * `no-link` means the precondition is the thing the screen is already asking
 * for, and `unsampled` means nothing has measured a pack this session, which
 * stopped having any consequence the day the ESC write gate started taking its
 * own reading at passthrough entry. Text that outlives the reason it was
 * written is how a card becomes an essay; a gauge inherits the rule.
 */
export interface PackGauge {
  readonly severity: DotSeverity;
  /** The exact state, for the dot's tooltip — there are more states than colours. */
  readonly statusText: string;
  /** The reading, in the fewest words that are true (`PackRegion.summary`). */
  readonly text: string;
}

export function packGauge(pack: PackRegion): PackGauge | undefined {
  if (pack.kind === 'no-link' || pack.kind === 'unsampled') return undefined;
  return {
    severity: PACK_DOT_SEVERITY[pack.severity],
    statusText: pack.statusText,
    text: pack.summary,
  };
}

export type PackKind =
  /** No flight controller on the cable, so nothing has been asked. */
  | 'no-link'
  /** The FC measured a pack and it is above the write floor. */
  | 'measured'
  /** The FC measured a pack and it is below the floor. A write will refuse. */
  | 'flat'
  /** The FC answered, and what it said is that there is no pack it can see. */
  | 'not-sensed'
  /** Connected, but nothing has sampled the pack yet this session. */
  | 'unsampled';

export interface PackRegion {
  readonly kind: PackKind;
  readonly severity: PackSeverity;
  /** The dot's tooltip: the exact state, where the colour has only four. */
  readonly statusText: string;
  /** One line beside the name. */
  readonly summary: string;
  /** The thing worth saying about it, when there is one. */
  readonly note?: string;
  readonly details: readonly DeviceDetail[];
}

export interface PackSample {
  readonly battery: BatteryState;
  /** ISO timestamp. Absent means "this session, moment unknown". */
  readonly at?: string;
}

export interface PackInput {
  /** Is there a flight controller on the cable at all? */
  readonly connected: boolean;
  /** What the FC says about its own sensing, read whole on detect. */
  readonly diagnostics?: FcDiagnostics;
  /** The most recent MSP sample of the pack. */
  readonly sample?: PackSample;
  /**
   * The last reading taken at the pre-passthrough moment — the ESC scan's.
   *
   * INDICATIVE, not determinative: an ESC write takes its own reading as it
   * enters passthrough and is judged against that, so this neither permits nor
   * refuses anything. It is still worth showing, because it is the reading the
   * operator watched the ESC scan take, and seeing it agree with `sample` is
   * how they know the pack heliup measured is the pack on the bench.
   */
  readonly held?: PackSample;
  /**
   * True when a reading IS held but has aged out of standing for the pack.
   *
   * Kept separate from `held` being absent because the two look identical from
   * outside and mean different things: one is "heliup has never measured a
   * pack on this aircraft", the other is "it did, long enough ago that the
   * number on screen should not be read as current".
   */
  readonly heldExpired?: boolean;
  /** When the operator last attested a pack heliup could not measure. */
  readonly attestedAt?: string;
  /** Renders a timestamp as "just now" / "4 minutes ago". */
  readonly describeAge: (at: string) => string;
}

function voltageLine(battery: BatteryState): string {
  const perCell = cellVoltage(battery);
  return perCell === undefined
    ? `${battery.voltage.toFixed(2)} V · no cell count`
    : `${battery.voltage.toFixed(2)} V · ${battery.cellCount}S · ${perCell.toFixed(2)} V/cell`;
}

/**
 * What the FC currently reports, preferring a live sample over the standing
 * diagnostics read — both come from `MSP_BATTERY_STATE`, and the sample is the
 * later of the two.
 */
function currentBattery(input: PackInput): BatteryState | undefined {
  return input.sample?.battery ?? input.diagnostics?.battery;
}

/**
 * The last reading taken at the pre-passthrough moment, for reference.
 *
 * This row used to be headed "Held for an ESC write" and used to tell an
 * operator with no reading to go and scan the ESCs first. Both were true of a
 * design where the gate consulted a cache, and both were a lie the day the
 * cache stopped being how the gate is answered — an ESC write now takes its
 * own reading as it enters passthrough, so there is nothing to hold and no
 * scan to do first. Saying otherwise invented a prerequisite and sent people
 * round a loop that could not help.
 *
 * It is still worth a row. It is the number the operator watched the ESC scan
 * take, and agreeing with "Now" is how they know the pack heliup measures is
 * the pack on the bench.
 */
/** Append a row only when there is one. See {@link heldDetail}. */
function pushDetail(into: DeviceDetail[], detail: DeviceDetail | undefined): void {
  if (detail !== undefined) into.push(detail);
}

function heldDetail(input: PackInput): DeviceDetail | undefined {
  const held = input.held?.battery;
  const label = 'Last measured before passthrough';
  // NOTHING TO SAY, SO SAY NOTHING. This row used to explain, in two
  // sentences, that no reading had been taken and that none was needed — a
  // paragraph about a non-event, on a card, forever. It was written when the
  // absence MATTERED, because an ESC write was gated on it; now a write takes
  // its own reading and the absence has no consequence at all. Text that
  // survives the reason it was written is how a card becomes an essay.
  if (held === undefined) return undefined;
  const when = input.held?.at !== undefined ? ` · ${input.describeAge(input.held.at)}` : '';
  return {
    label,
    value: `${voltageLine(held)}${when}${input.heldExpired === true ? ' · stale' : ''}`,
  };
}

function attestation(input: PackInput): DeviceDetail | undefined {
  if (input.attestedAt === undefined) return undefined;
  return {
    label: 'Attested by you',
    value:
      `${input.describeAge(input.attestedAt)} — you confirmed a charged pack. heliup has NOT ` +
      'measured it and cannot check it.',
  };
}

/**
 * Judge the pack. Never states more than it was told: an FC that says
 * `BATTERY_NOT_PRESENT` is reporting its own sensing, not the absence of a
 * battery, and this says so in those terms.
 */
export function describePack(input: PackInput): PackRegion {
  if (!input.connected) {
    return {
      kind: 'no-link',
      severity: 'unknown',
      statusText: 'nothing connected',
      summary: 'no flight controller on the cable',
      details: [],
    };
  }

  const details: DeviceDetail[] = [];
  const config = input.diagnostics?.batteryConfig;
  if (config !== undefined) {
    details.push({
      label: 'Measured via',
      value: VOLTAGE_METER_SOURCE[config.voltageMeterSource] ?? 'unknown',
    });
  }

  const battery = currentBattery(input);
  const attested = attestation(input);
  const sensing = input.diagnostics !== undefined ? explainPackSensing(input.diagnostics) : undefined;

  if (battery === undefined) {
    pushDetail(details, heldDetail(input));
    if (attested !== undefined) details.push(attested);
    return {
      kind: 'unsampled',
      severity: 'unknown',
      statusText: 'not sampled yet',
      summary: 'not read yet',
      details,
    };
  }

  const perCell = cellVoltage(battery);
  if (perCell === undefined) {
    // A zero cell count is the firmware SAYING no battery is present
    // (`sensors/battery.c` sets `batteryCellCount = 0` and
    // `voltageState = BATTERY_NOT_PRESENT` on the same lines), not a missing
    // reading. On an aircraft with no working vbat sensing it says that
    // forever, with a full pack plugged in — which is the reference hardware.
    // THE NUMBER AS A FIELD, NOT INSIDE THE ROW WORD. `summary` is what the
    // rail row prints where a version belongs, and this one read `not
    // measurable here — the FC reads 0.00 V and reports no pack`: a sentence,
    // ellipsised, on an always-visible row. The reading itself is worth having,
    // so it becomes a detail on the selected device's pane, beside the note
    // that explains it.
    details.push({ label: 'FC reading', value: `${battery.voltage.toFixed(2)} V · no cell count` });
    pushDetail(details, heldDetail(input));
    if (attested !== undefined) details.push(attested);
    return {
      kind: 'not-sensed',
      severity: 'unknown',
      statusText: 'the FC cannot see a pack',
      summary: 'no pack sensed',
      note:
        (sensing ?? 'The flight controller reports no battery present.') +
        ' An ESC write will ask you to vouch for the pack.',
      details,
    };
  }

  details.push({ label: 'Now', value: `${voltageLine(battery)}${battery.drawn > 0 ? ` · ${battery.drawn} mAh drawn` : ''}` });
  pushDetail(details, heldDetail(input));
  if (attested !== undefined) details.push(attested);

  if (perCell < LOW_CELL_VOLTAGE) {
    return {
      kind: 'flat',
      severity: 'bad',
      statusText: `below the ${LOW_CELL_VOLTAGE} V/cell floor`,
      summary: voltageLine(battery),
      // THE FINDING, NOT THE LECTURE. What a dying pack does to a half-written
      // ESC is the FLASH dialog's sentence, said once, at the click that starts
      // one — on an idle card it is a paragraph about something that is not
      // happening. What a card owes is the state and the consequence for the
      // OPERATOR'S NEXT ACT: this one will be refused.
      note: `Below the ${LOW_CELL_VOLTAGE} V/cell floor — an ESC write will refuse to start.`,
      details,
    };
  }

  return {
    kind: 'measured',
    severity: 'ok',
    statusText: 'measured, above the write floor',
    summary: voltageLine(battery),
    ...(sensing !== undefined ? { note: sensing } : {}),
    details,
  };
}
