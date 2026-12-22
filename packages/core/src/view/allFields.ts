// SPDX-License-Identifier: GPL-3.0-only

/**
 * EVERY FIELD HELIUP HOLDS, NO EXCEPTIONS — beside the bytes it came from.
 *
 * ## Why this exists
 *
 * heliup read Rotorflight's `MSP_BATTERY_STATE` with Betaflight's field order
 * for months. A 12.36 V 3S pack came back as 0.04 V — 4 × 10 mA of idle current
 * printed as volts — and a healthy pack (BATTERY_OK = 0) came back as zero
 * cells, which the app renders as "the FC cannot see a pack". heliup grew a
 * whole operator-attestation path to work around what was its own parser bug.
 *
 * Every test passed the entire time, because the fixture was hand-built in the
 * same wrong layout: the mock agreed with the parser and neither agreed with
 * the firmware. It was found by a human putting the Rotorflight configurator
 * next to heliup and reading two numbers.
 *
 * That comparison is the cheapest bug-finding tool this project has, and it was
 * only possible for the one field that happened to be on screen. So: show
 * everything. A field heliup decodes but never displays is a field whose layout
 * nobody can check.
 *
 * ## Two rules that make it worth reading
 *
 *  - **RAW BYTES BESIDE THE FIELDS.** A decoded value is only ever as right as
 *    the layout it was decoded with, and a wrong layout is invisible from the
 *    decoded side — every number looks like a number. The payload hex is what
 *    turns "that reading looks odd" into "byte 6 is 0xD4 0x04, so voltage is at
 *    offset 6 and we are reading offset 8".
 *  - **ABSENT IS A VALUE.** A field heliup did not read is shown saying so,
 *    never omitted and never zero. Omission reads as "there is nothing there";
 *    zero reads as a measurement. Both hide exactly the failure this page is
 *    for.
 *
 * Pure: no DOM, no transport. `ui/allFields.ts` paints what this decides.
 */

import { MSP, cellVoltage, type BatteryState } from '../msp/client.js';
import { VOLTAGE_METER_SOURCE, type BatteryConfig, type FcDiagnostics } from '../msp/diagnostics.js';
import type { Am32Info, CrsfDeviceInfo } from './readings.js';
import type { EscReading, RxReading } from './devices.js';
import {
  FINGERPRINT_EVIDENCE_TEXT,
  FINGERPRINT_SUBJECT_LABEL,
  escApplicationFingerprint,
  type Fingerprint,
} from '../fingerprint/index.js';

export interface FieldRow {
  readonly label: string;
  /** Always a string. `undefined` is rendered by {@link absent}, never dropped. */
  readonly value: string;
  /** Where the value came from — a byte offset, an MSP command, a file. */
  readonly source?: string;
  /** True when heliup holds no reading. Rendered differently from a zero. */
  readonly missing?: boolean;
}

export interface FieldGroup {
  readonly title: string;
  /** Why this group is worth reading, when that is not obvious. */
  readonly note?: string;
  readonly rows: readonly FieldRow[];
  /** The payload these rows were decoded from, as hex. */
  readonly raw?: string;
}

/** The one phrase for "heliup holds no reading", so it never reads as a zero. */
const ABSENT = '— not read —';

const row = (label: string, value: unknown, source?: string): FieldRow => {
  if (value === undefined || value === null || value === '') {
    return { label, value: ABSENT, missing: true, ...(source !== undefined ? { source } : {}) };
  }
  return { label, value: String(value), ...(source !== undefined ? { source } : {}) };
};

/** Payload bytes as offset-annotated hex, which is what makes an offset bug visible. */
export function hexDump(bytes: Uint8Array | undefined): string | undefined {
  if (bytes === undefined) return undefined;
  const parts: string[] = [];
  for (let at = 0; at < bytes.length; at += 16) {
    const slice = [...bytes.subarray(at, at + 16)].map((b) => b.toString(16).padStart(2, '0'));
    parts.push(`${at.toString(16).padStart(4, '0')}  ${slice.join(' ')}`);
  }
  return parts.join('\n');
}

/**
 * A fingerprint as a field row.
 *
 * This page's `source` column is the natural home for a fingerprint's claim: it
 * already answers "where did this value come from" for every other row, and
 * "what was hashed, and is it a read-back" is the same question. So the hash
 * gets its full sixty-four characters in the value column and can never appear
 * without the sentence saying what it covers — which is the rule the type
 * exists to enforce (`fingerprint/types.ts`, rules 1 and 2).
 *
 * Emitted inside the device's own group rather than collected into a
 * fingerprints section, for the reason the whole page exists: one fact, one
 * place, beside the bytes it came from.
 */
export function fingerprintRow(fingerprint: Fingerprint): FieldRow {
  return {
    label: FINGERPRINT_SUBJECT_LABEL[fingerprint.subject],
    value: fingerprint.hex,
    source: `${fingerprint.covers} · ${FINGERPRINT_EVIDENCE_TEXT[fingerprint.evidence]}`,
  };
}

const MSP_NAME: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(MSP).map(([name, command]) => [command, name]),
);

function batteryRows(battery: BatteryState | undefined): FieldRow[] {
  if (battery === undefined) return [row('everything', undefined, 'MSP_BATTERY_STATE')];
  const perCell = cellVoltage(battery);
  return [
    // Offsets are named because they are the thing to check against msp.c when
    // a value looks wrong — which is the entire lesson of this page.
    row('FC verdict', battery.state, 'byte 0 (batteryState_e)'),
    row('Cell count', battery.cellCount, 'byte 1'),
    row('Capacity', `${battery.capacity} mAh`, 'bytes 2-3'),
    row('Consumed', `${battery.drawn} mAh`, 'bytes 4-5'),
    row('Voltage', `${battery.voltage.toFixed(2)} V`, 'bytes 6-7 (10mV steps)'),
    row('Current', `${battery.amps.toFixed(2)} A`, 'bytes 8-9 (10mA steps)'),
    row('Charge level', battery.chargeLevel === undefined ? undefined : `${battery.chargeLevel}%`, 'byte 10'),
    row('Per cell', perCell === undefined ? undefined : `${perCell.toFixed(2)} V/cell`, 'derived'),
  ];
}

function batteryConfigRows(config: BatteryConfig | undefined): FieldRow[] {
  if (config === undefined) return [row('everything', undefined, 'MSP_BATTERY_CONFIG')];
  return [
    row('Configured capacity', `${config.capacity} mAh`, 'bytes 0-1'),
    row('Configured cells', config.cellCount, 'byte 2'),
    row(
      'Voltage meter source',
      `${config.voltageMeterSource} (${VOLTAGE_METER_SOURCE[config.voltageMeterSource] ?? 'unknown'})`,
      'byte 3',
    ),
    row('Current meter source', config.currentMeterSource, 'byte 4'),
    row('Min cell', `${config.minCellVoltage.toFixed(2)} V`, 'bytes 5-6'),
    row('Max cell', `${config.maxCellVoltage.toFixed(2)} V`, 'bytes 7-8'),
    row('Full cell', `${config.fullCellVoltage.toFixed(2)} V`, 'bytes 9-10'),
    row('Warning cell', `${config.warningCellVoltage.toFixed(2)} V`, 'bytes 11-12'),
  ];
}

export interface AllFieldsInput {
  readonly fc?: {
    readonly variant?: string;
    readonly version?: string;
    readonly boardName?: string;
    readonly boardId?: string;
    readonly targetName?: string;
    readonly build?: string;
    readonly gitRevision?: string;
    readonly apiVersion?: string;
    readonly uid?: string;
    /**
     * The build fingerprint, and the config fingerprint of the newest snapshot.
     *
     * Passed in, not computed: hashing is asynchronous and this function is
     * pure and synchronous. The caller fingerprints once, where the reading is
     * taken — see `flows/ui/fields.ts`.
     */
    readonly fingerprints?: readonly Fingerprint[];
  };
  readonly diagnostics?: FcDiagnostics;
  readonly escs?: readonly EscReading[];
  readonly rx?: RxReading;
  /**
   * Where each named AM32 setting sits in the settings page, for the source
   * column beside it.
   *
   * SUPPLIED BY THE HOST rather than read from a table here, because that table
   * (`AM32_EEPROM_LAYOUT`) is transcribed from AM32's own `eeprom.h` and lives
   * in `@heliup/upstream`, which this package may not import. The offsets are
   * the whole point of the column — "settings 0x2e" is what turns a value that
   * looks wrong into a byte an operator can check against the hex dump — so
   * they are passed in rather than dropped. With no map the rows still appear
   * and their source reads "settings page", which is true and unhelpful; the
   * app always passes one.
   */
  readonly escSettingOffsets?: Readonly<Record<string, number>>;
  /**
   * Settings snapshots, newest first, for their CONFIG FINGERPRINTS.
   *
   * A config fingerprint belongs to a snapshot and not to the flight
   * controller, and that distinction is load-bearing rather than tidy. Hung off
   * the FC it would be a hash with no date beside it, which reads as "this is
   * how the aircraft is configured now" — the exact "a bare hash implies this
   * is what is on the device" failure the fingerprint rules exist to stop. It
   * is what the configuration WAS at a stated moment, so it is shown against
   * the moment.
   *
   * Two adjacent rows here answer the question that has no other answer in
   * heliup: whether an aircraft has been reconfigured between two captures, by
   * this tool or by another one.
   */
  readonly snapshots?: readonly {
    readonly id: string;
    readonly takenAt: string;
    readonly configFingerprint?: Fingerprint;
  }[];
  /** Anything the caller wants appended verbatim — radio, card, suite. */
  readonly extra?: readonly FieldGroup[];
}

/**
 * Everything, as groups a person can read top to bottom.
 *
 * Groups are emitted even when empty, carrying one row that says nothing was
 * read. A section that disappears when its device is absent makes the page
 * different lengths on different aircraft, and an operator comparing two
 * readings has to work out whether a section is missing or the device is.
 */
export function allFields(input: AllFieldsInput): FieldGroup[] {
  const groups: FieldGroup[] = [];
  const fc = input.fc;
  const diag = input.diagnostics;

  groups.push({
    title: 'Flight controller',
    rows: [
      row('Firmware variant', fc?.variant, 'MSP_FC_VARIANT'),
      row('Firmware version', fc?.version, 'MSP_FC_VERSION'),
      row('MSP API version', fc?.apiVersion, 'MSP_API_VERSION'),
      row('Board name', fc?.boardName, 'MSP_BOARD_INFO (Rotorflight extended)'),
      row('Board id', fc?.boardId, 'MSP_BOARD_INFO'),
      row('MCU target', fc?.targetName, 'MSP_BOARD_INFO'),
      row('Build', fc?.build, 'MSP_BUILD_INFO'),
      row('Git revision', fc?.gitRevision, 'MSP_BUILD_INFO'),
      row('STM32 UID', fc?.uid, 'MSP_UID (three LE u32)'),
      // Absent renders as "— not read —" like everything else on this page: a
      // group that grows and shrinks cannot be diffed against another reading,
      // and a missing fingerprint is exactly as worth seeing as a missing field.
      ...(fc?.fingerprints !== undefined && fc.fingerprints.length > 0
        ? fc.fingerprints.map(fingerprintRow)
        : [row('Build fingerprint', undefined, 'sha256 of what the firmware reports about itself')]),
    ],
    ...(hexDump(diag?.raw?.[MSP.BOARD_INFO]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.BOARD_INFO]) }
      : {}),
  });

  groups.push({
    title: 'Pack — MSP_BATTERY_STATE',
    note:
      'The reading every ESC write is gated on. Rotorflight’s field order is NOT ' +
      'Betaflight’s: state, cells, capacity, used, voltage (10mV), current (10mA), charge, ' +
      'profile. Check the hex against those offsets before trusting a number that looks wrong.',
    rows: batteryRows(diag?.battery),
    ...(hexDump(diag?.raw?.[MSP.BATTERY_STATE]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.BATTERY_STATE]) }
      : {}),
  });

  groups.push({
    title: 'Pack — MSP_BATTERY_CONFIG',
    note: 'How the pack is configured to be measured, which is not what it currently reads.',
    rows: batteryConfigRows(diag?.batteryConfig),
    ...(hexDump(diag?.raw?.[MSP.BATTERY_CONFIG]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.BATTERY_CONFIG]) }
      : {}),
  });

  groups.push({
    title: 'Voltage meters',
    note: 'Every meter the FC has, with its own reading — independent of its verdict about the pack.',
    rows:
      diag === undefined || diag.voltageMeters.length === 0
        ? [row('meters', undefined, 'MSP_VOLTAGE_METERS')]
        : diag.voltageMeters.map((meter) =>
            row(`#${meter.id} ${meter.name}`, `${meter.volts.toFixed(3)} V`, 'u8 id + u16 mV'),
          ),
    ...(hexDump(diag?.raw?.[MSP.VOLTAGE_METERS]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.VOLTAGE_METERS]) }
      : {}),
  });

  groups.push({
    title: 'Current meters',
    rows:
      diag === undefined || diag.currentMeters.length === 0
        ? [row('meters', undefined, 'MSP_CURRENT_METERS')]
        : diag.currentMeters.flatMap((meter) => [
            row(`#${meter.id} ${meter.name} current`, `${meter.amps.toFixed(2)} A`, 'u16 10mA steps'),
            row(`#${meter.id} ${meter.name} drawn`, `${meter.drawn} mAh`, 'u16 mAh'),
          ]),
    ...(hexDump(diag?.raw?.[MSP.CURRENT_METERS]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.CURRENT_METERS]) }
      : {}),
  });

  groups.push({
    title: 'Motor telemetry',
    note:
      'Zeros here mean no telemetry source is running (ESC sensor, DShot or a frequency sensor), ' +
      'NOT that a motor is stopped.',
    rows:
      diag === undefined || diag.motors.length === 0
        ? [row('motors', undefined, 'MSP_MOTOR_TELEMETRY')]
        : diag.motors.flatMap((motor) => [
            row(`Motor ${motor.index} RPM`, motor.rpm, 'u32'),
            row(`Motor ${motor.index} error ratio`, motor.errorRatio, 'u16'),
            row(`Motor ${motor.index} ESC voltage`, `${motor.volts.toFixed(3)} V`, 'u16 1mV'),
            row(`Motor ${motor.index} ESC current`, `${motor.amps.toFixed(3)} A`, 'u16 1mA'),
            row(`Motor ${motor.index} consumed`, `${motor.drawn} mAh`, 'u16'),
            row(`Motor ${motor.index} temperature`, `${motor.celsius.toFixed(1)} °C`, 'u16 0.1C'),
            row(`Motor ${motor.index} temperature 2`, `${motor.celsius2.toFixed(1)} °C`, 'u16 0.1C'),
          ]),
    ...(hexDump(diag?.raw?.[MSP.MOTOR_TELEMETRY]) !== undefined
      ? { raw: hexDump(diag?.raw?.[MSP.MOTOR_TELEMETRY]) }
      : {}),
  });

  for (const esc of input.escs ?? []) {
    groups.push(escGroup(esc, input.escSettingOffsets));
  }
  if ((input.escs?.length ?? 0) === 0) {
    groups.push({ title: 'ESCs', rows: [row('ESCs', undefined, '4-way passthrough scan')] });
  }

  groups.push(rxGroup(input.rx));
  groups.push(snapshotGroup(input.snapshots ?? []));

  if (diag !== undefined && diag.unsupported.length > 0) {
    groups.push({
      title: 'Commands this FC did not answer',
      note: 'A fact about the aircraft rather than an error — older firmware serves fewer commands.',
      rows: diag.unsupported.map((command) =>
        row(MSP_NAME[command] ?? `command ${command}`, `no reply (${command})`, 'MSP'),
      ),
    });
  }

  groups.push(...(input.extra ?? []));
  return groups;
}

/** One ESC, including every settings byte the layout defines. */
function escGroup(
  esc: EscReading,
  settingOffsets: Readonly<Record<string, number>> = {},
): FieldGroup {
  const info: Am32Info | undefined = esc.info;
  if (info === undefined) {
    return {
      title: `ESC ${esc.index}`,
      rows: [row('reading', undefined, esc.error ?? '4-way scan')],
    };
  }
  const rows: FieldRow[] = [
    row('Firmware name', info.name, 'name block at eepromOffset-32'),
    row('Version', info.version, 'settings bytes 0x03/0x04'),
    row('MCU', info.mcu, 'device signature'),
    row('Signature', `0x${info.signature.toString(16)}`, 'DeviceInitFlash'),
    row('Settings layout revision', info.eepromLayout, 'settings byte 0x01'),
    row('Bootloader revision', info.bootloaderRevision, 'settings byte 0x02'),
    row('Boot marker', info.bootloaderMarker ? '0x01 (present)' : 'absent', 'settings byte 0x00'),
  ];
  // EVERY setting, with its offset. These are what a flash must leave alone —
  // a changed motor direction or timing is a crash on a tail motor, not a
  // cosmetic difference, so they belong where somebody can diff them.
  for (const [name, value] of Object.entries(info.settings ?? {})) {
    const offset = settingOffsets[name];
    rows.push(
      // Padded to two digits: this page is meant to be diffed against another
      // reading, and a column that changes width between rows breaks that.
      row(
        name,
        value,
        offset === undefined ? 'settings page' : `settings 0x${offset.toString(16).padStart(2, '0')}`,
      ),
    );
  }
  // The two ESC fingerprints, in the group whose hex dump they can be checked
  // against. Both are genuine read-backs — the ESC bootloader serves
  // `DeviceRead`, which no other device here does.
  if (esc.settingsFingerprint !== undefined) rows.push(fingerprintRow(esc.settingsFingerprint));
  if (esc.firmware !== undefined) {
    rows.push(fingerprintRow(escApplicationFingerprint(esc.firmware)));
  }
  return {
    title: `ESC ${esc.index}`,
    rows,
    ...(hexDump(info.raw) !== undefined ? { raw: hexDump(info.raw) } : {}),
  };
}

/**
 * Every stored configuration, by fingerprint.
 *
 * The only thing in heliup that can answer "has this helicopter been
 * reconfigured since?". A firmware version cannot: a configuration has no
 * version, and the FC reports the same `4.5.1` whatever has been done to its
 * settings. Two rows with the same hash mean the aircraft was configured
 * identically at both moments; two that differ mean something changed between
 * them — and NOTHING here says whether that was wanted. A restore should change
 * it. A flash-and-restore should end up back at it. A change with nothing in
 * between means another tool has been on this board, which is worth knowing and
 * is still not a fault.
 *
 * Snapshots stored before fingerprints existed carry no hash and say so, rather
 * than being dropped: a missing row would read as a snapshot with no
 * configuration in it.
 */
function snapshotGroup(
  snapshots: readonly {
    readonly id: string;
    readonly takenAt: string;
    readonly configFingerprint?: Fingerprint;
  }[],
): FieldGroup {
  return {
    title: 'Configuration snapshots',
    note:
      'The fingerprint of each stored `diff all`. Identical hashes mean identical ' +
      'configuration; different hashes mean it changed, and only you know whether that ' +
      'was intended. Comment lines and the batch/save wrapper are excluded, so a ' +
      'firmware rebuild that changed no setting does not change the hash.',
    rows:
      snapshots.length === 0
        ? [row('snapshots', undefined, 'registry')]
        : snapshots.map((snapshot) =>
            snapshot.configFingerprint === undefined
              ? row(
                  `${snapshot.takenAt} · ${snapshot.id}`,
                  undefined,
                  'taken before heliup fingerprinted configurations',
                )
              : {
                  ...fingerprintRow(snapshot.configFingerprint),
                  label: `${snapshot.takenAt} · ${snapshot.id}`,
                },
          ),
  };
}

function rxGroup(rx: RxReading | undefined): FieldGroup {
  const info: CrsfDeviceInfo | undefined = rx?.info;
  const rows: FieldRow[] = [
    row('Version', rx?.version, 'CRSF DEVICE_INFO software version'),
    row('Looks like ExpressLRS', rx?.isElrs === undefined ? undefined : String(rx.isElrs), 'serial number == "ELRS"'),
    row('Display name', info?.displayName, 'DEVICE_INFO, before the packed struct'),
    row(
      'Serial number',
      info === undefined ? undefined : `0x${info.serialNumber.toString(16)}`,
      'u32 big-endian',
    ),
    row(
      'Hardware version',
      info === undefined ? undefined : `0x${info.hardwareVersion.toString(16)}`,
      'u32 big-endian',
    ),
    row(
      'Software version',
      info === undefined ? undefined : `0x${info.softwareVersion.toString(16)}`,
      'u32 big-endian',
    ),
    row('Parameter count', info?.fieldCount, 'u8'),
    row('Parameter version', info?.parameterVersion, 'u8'),
    row('Scan outcome', rx?.error, 'CRSF ping'),
  ];
  return { title: 'ELRS Receiver', rows };
}

/**
 * The whole page as text, for pasting into a bench report or an issue.
 *
 * The hex goes in. A report without it is a report of what heliup BELIEVES,
 * and the entire point of this page is that heliup's belief is the thing under
 * suspicion.
 */
export function allFieldsAsText(groups: readonly FieldGroup[]): string {
  const out: string[] = [];
  for (const group of groups) {
    out.push(`## ${group.title}`);
    if (group.note !== undefined) out.push(`   (${group.note})`);
    const width = Math.max(...group.rows.map((r) => r.label.length), 0);
    for (const field of group.rows) {
      const source = field.source !== undefined ? `   [${field.source}]` : '';
      out.push(`   ${field.label.padEnd(width)}  ${field.value}${source}`);
    }
    if (group.raw !== undefined) {
      out.push('   raw:');
      for (const line of group.raw.split('\n')) out.push(`     ${line}`);
    }
    out.push('');
  }
  return out.join('\n');
}
