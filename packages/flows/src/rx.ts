// SPDX-License-Identifier: GPL-3.0-only

/**
 * Receiver (ExpressLRS / CRSF) read/scan orchestration reached through the FC.
 *
 * Moved out of `esc.ts` so ESC 4-way logic and receiver CRSF/CLI-passthrough
 * logic live in separate cohesive modules.
 */

import {
  compareVersions,
  tryParseVersion,
  type FcIdentity,
  type Registry,
  type RxReading,
  type SerialTransport,
} from '@heliup/core';
import { scanElrsViaCli, type ElrsScanResult } from '@heliup/upstream';

/**
 * Stable fingerprint of the exact FC firmware build currently installed, used
 * to scope observed firmware capabilities so flashing another build invalidates
 * cached observations automatically.
 */
export function fcBuildFingerprint(identity: FcIdentity): string {
  return [
    identity.variant,
    identity.fcVersion,
    identity.build?.gitRevision ?? '',
    identity.build?.date ?? '',
  ].join('|');
}

const MIN_DTR_REBOOT_RTFL = tryParseVersion('4.7.0')!;

/**
 * True when this FC firmware cleanly exits `serialpassthrough` on USB DTR drop
 * (Rotorflight PR #639) — either by official release version (`RTFL >= 4.7.0`)
 * or because heliup already observed an automatic reconnect on this exact build.
 */
export function supportsPassthroughDtrReboot(
  identity: FcIdentity,
  observedBuildFingerprint?: string,
): boolean {
  if (identity.variant === 'RTFL') {
    const version = tryParseVersion(identity.fcVersion);
    if (version !== null && compareVersions(version, MIN_DTR_REBOOT_RTFL) >= 0) {
      return true;
    }
  }
  return (
    observedBuildFingerprint !== undefined &&
    observedBuildFingerprint === fcBuildFingerprint(identity)
  );
}

/**
 * How fast the USB bus must show an FC rebooting by itself, measured from the
 * moment heliup starts closing the port.
 *
 * The test is for LEARNING that a build reboots on DTR drop, and it has to be
 * one a person could not pass by replugging. A firmware reset takes the device
 * off the bus at once; a hand cannot see that the port closed and pull a cable
 * inside a second, let alone have the board back a few seconds later. The
 * disconnect is the discriminating half — a slow one is somebody's replug.
 */
export const SELF_REBOOT_DISCONNECT_MS = 1_000;
export const SELF_REBOOT_RECONNECT_MS = 4_000;

/** USB events seen around closing the port, as offsets from the start of the close. */
export interface UsbRebootTiming {
  readonly disconnectedAfterMs?: number;
  readonly reconnectedAfterMs?: number;
}

/** True only when both events were seen, in order, inside the budget. Unseen is not evidence. */
export function isSelfReboot(timing: UsbRebootTiming): boolean {
  const { disconnectedAfterMs: gone, reconnectedAfterMs: back } = timing;
  if (gone === undefined || back === undefined) return false;
  return gone <= SELF_REBOOT_DISCONNECT_MS && back >= gone && back <= SELF_REBOOT_RECONNECT_MS;
}

export interface RxScanOutcome {
  readonly result: ElrsScanResult;
  readonly recordedVersion?: string;
}

/**
 * CRSF `DEVICE_INFO` packs `softwareVersion` as 3 integer bytes
 * (`major.minor.patch`) with no prerelease field, so ExpressLRS `4.2.0-RC1`
 * reports `4.2.0` on the wire. If the device's currently recorded version or
 * most recent firmware write in the journal is a prerelease of that exact same
 * `major.minor.patch`, preserve it instead of clobbering it back to `4.2.0`
 * (which SemVer would treat as newer than `4.2.0-RC1` and offer to downgrade).
 */
export function resolveCrsfVersion(
  reportedVersion: string,
  registry: Registry,
  machineId: string,
  device: 'rx' | 'rf',
): string {
  const rep = tryParseVersion(reportedVersion);
  if (rep === null || rep.prerelease.length > 0) return reportedVersion;

  const matchesBase = (candidate: string | undefined): candidate is string => {
    if (candidate === undefined) return false;
    const v = tryParseVersion(candidate);
    return (
      v !== null &&
      v.prerelease.length > 0 &&
      v.major === rep.major &&
      v.minor === rep.minor &&
      v.patch === rep.patch
    );
  };

  const current =
    device === 'rx'
      ? registry.listAircraft().find((a) => a.id === machineId)?.devices.rx?.version
      : registry.listRadios().find((r) => r.id === machineId)?.devices.rf?.version;
  if (matchesBase(current)) return current;

  const latestWrite = registry
    .journalEntries(machineId, { device, facet: 'firmware' })
    .find((entry) => entry.cause === 'write')?.version;
  if (matchesBase(latestWrite)) return latestWrite;

  return reportedVersion;
}

/**
 * Read the receiver through the FC and record what it says.
 *
 * Unlike the ESC scan this ENDS the MSP link: `serialPassthrough` in the
 * firmware is a byte pump with no exit, so the FC cannot speak MSP again
 * until it reboots. The caller must make the operator replug — never present
 * this as having handed the link back.
 */
export async function scanAircraftRx(options: {
  transport: SerialTransport;
  registry: Registry;
  aircraftId: string;
  onLog?: (message: string) => void;
}): Promise<RxScanOutcome> {
  const { transport, registry, aircraftId } = options;
  // The CLI route, not MSP: `mspSerialPassthroughFn` leaves the CRSF driver's
  // receive callback in place, so the receiver's bytes never reach the byte
  // pump and heliup can write to it but never hear it. `cliSerialPassthrough`
  // clears that callback. See scanElrsViaCli for the firmware citations.
  const result = await scanElrsViaCli(transport, {
    msp: { timeoutMs: 2000 },
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  });
  // Only record a version when the device actually identified as ExpressLRS:
  // a CRSF answer from something else is not an `elrs` component.
  const recordedVersion =
    result.version !== undefined && result.isElrs === true
      ? resolveCrsfVersion(result.version, registry, aircraftId, 'rx')
      : undefined;
  if (recordedVersion !== undefined) {
    await registry.recordAircraftDetection(aircraftId, [
      { device: 'rx', version: recordedVersion, source: 'msp' },
    ]);
  }
  return {
    result:
      recordedVersion !== undefined && recordedVersion !== result.version
        ? { ...result, version: recordedVersion }
        : result,
    ...(recordedVersion !== undefined ? { recordedVersion } : {}),
  };
}

/** Lines describing a receiver scan, including the informative failures. */
export function rxScanLines(result: ElrsScanResult): string[] {
  if (result.info === undefined) {
    const heard = result.heardTypes ?? [];
    if (heard.length > 0 || result.frameCount > 0) {
      return [
        'The receiver is alive but did not answer the ping.',
        `Heard ${heard.map((t) => `0x${t.toString(16)}`).join(', ') || 'traffic'}` +
          ` · ${result.frameCount} frame(s) during the ping · FC bridged ${result.portCount} UART(s).` +
          ' The wire and the UART are right, so this is a CRSF addressing question, not a wiring one.',
      ];
    }
    return [
      'Nothing on the link at all — the receiver is silent, not merely unresponsive.',
      'An ELRS receiver stops speaking CRSF once it drops into WiFi mode, which it does after' +
        ' a spell with no link. Switch the handset on, power-cycle the FC, and scan again.' +
        ` FC bridged ${result.portCount} UART(s)${result.error !== undefined ? ` · ${result.error}` : ''}.`,
    ];
  }
  const { info } = result;
  return [
    `${info.displayName} ${result.version ?? '(version unknown)'}`,
    `hardware 0x${info.hardwareVersion.toString(16)} · ${result.frameCount} CRSF frame(s) seen` +
      (result.isElrs === true ? '' : ' · serial number is not "ELRS" — may not be ExpressLRS'),
  ];
}

/** The stored/session reading for one receiver scan: the one shape both the manual and the automatic scan write. */
export function rxReadingFrom(result: ElrsScanResult): RxReading {
  return {
    ...(result.info !== undefined ? { info: result.info } : {}),
    ...(result.version !== undefined ? { version: result.version } : {}),
    ...(result.isElrs !== undefined ? { isElrs: result.isElrs } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    notes: rxScanLines(result),
  };
}
