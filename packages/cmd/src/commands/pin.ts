// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup pin <template-id>` — APPLY A TEMPLATE: materialise a `desired`
 * intent onto each device and be finished.
 *
 * ## One intent per device, and the template is an act
 *
 * The two pinning systems (`pinnedBaselineId` per machine, `DevicePin` per
 * device) are one field now: `Device.intent`. Applying a template COPIES its
 * install targets onto the machine's device class slots — a desire is a copy,
 * never a live reference, so no later manifest change can silently retarget a
 * device — and records the template id + time as history. Nothing later
 * resolves a version through the template: the per-device intents are what
 * every verdict and every plan reads, and this command reports exactly what
 * was set, device by device.
 *
 * ## `--device` is the per-device pin, unchanged
 *
 * `heliup pin --device esc-1 2.19` holds ONE device at a version — the
 * exception discovered in the air ("pin tail if the new firmware has issue").
 * `--device esc-1 --clear` releases it, restoring the desire the pin
 * displaced, so the device returns to its template's intention.
 */

import { intentFor, isDeviceId, type DeviceIntent, type DeviceId } from '@heliup/core';
import { flag, stringOption, transmitterOption } from '../args.js';
import type { Cli } from '../context.js';
import { resolveAircraft, resolveRadio } from '../context.js';
import { CommandError, Refusal } from '../exit.js';

export async function commandPin(cli: Cli): Promise<number> {
  const registry = await cli.openRegistry();
  const clear = flag(cli.args, 'clear');
  const [positional] = cli.args.rest;
  const aircraftSelector = stringOption(cli.args, 'aircraft');
  const radioSelector = transmitterOption(cli.args);
  const deviceId = stringOption(cli.args, 'device');

  if (aircraftSelector !== undefined && radioSelector !== undefined) {
    throw new Refusal(
      'a template is applied to one aircraft or transmitter, and --aircraft and --transmitter name two.',
      'Run heliup pin twice, once for each.',
    );
  }

  // ---- the per-device pin, unchanged in meaning ----
  const libraryPrefix = stringOption(cli.args, 'library');
  const note = stringOption(cli.args, 'note');

  if (libraryPrefix !== undefined) {
    if (deviceId === undefined) {
      throw new CommandError('heliup pin --library requires --device <id>.');
    }
    if (!isDeviceId(deviceId)) {
      throw new CommandError(
        `"${deviceId}" is not a device id. Devices are fc, esc-0, esc-1, rx, fw, sd, rf.`,
      );
    }
    const prefix = libraryPrefix.toLowerCase();
    const entries = registry.libraryEntries();
    const matches = entries.filter((e) => e.sha256.toLowerCase().startsWith(prefix));
    if (matches.length === 0) {
      throw new Refusal(
        `no entry in the library index matches sha256 prefix "${libraryPrefix}".`,
        'Run `heliup library list` to see available entries.',
      );
    }
    if (matches.length > 1) {
      throw new Refusal(
        `sha256 prefix "${libraryPrefix}" is ambiguous — matches: ${matches.map((m) => m.sha256.slice(0, 8)).join(', ')}.`,
        'Provide a longer sha256 prefix.',
      );
    }
    const entry = matches[0]!;
    const aircraft = resolveAircraft(registry.listAircraft(), aircraftSelector);
    const updated = await registry.pinAircraftDeviceToLibrary(aircraft.id, deviceId, entry, note);
    cli.out.line(describeDeviceLibraryPin(aircraft.name, deviceId, updated.intents?.[deviceId]));
    cli.out.record(devicePinRecord('aircraft', aircraft.id, aircraft.name, deviceId, entry.version ?? entry.sha256.slice(0, 8)));
    return 0;
  }

  if (deviceId !== undefined) {
    if (!isDeviceId(deviceId)) {
      throw new CommandError(
        `"${deviceId}" is not a device id. Devices are fc, esc-0, esc-1, rx, fw, sd, rf.`,
      );
    }
    const version = clear ? undefined : positional;
    if (!clear && version === undefined) {
      throw new CommandError(
        'heliup pin --device needs the version to hold the device at, or --clear to release it, or --library <hash>.',
      );
    }
    if (radioSelector !== undefined) {
      const radio = resolveRadio(registry.listRadios(), radioSelector);
      const updated = await registry.pinRadioDevice(radio.id, deviceId, version);
      cli.out.line(describeDevicePin(radio.name, deviceId, updated.intents?.[deviceId], version));
      cli.out.record(devicePinRecord('radio', radio.id, radio.name, deviceId, version));
      return 0;
    }
    const aircraft = resolveAircraft(registry.listAircraft(), aircraftSelector);
    const updated = await registry.pinAircraftDevice(aircraft.id, deviceId, version);
    cli.out.line(describeDevicePin(aircraft.name, deviceId, updated.intents?.[deviceId], version));
    cli.out.record(devicePinRecord('aircraft', aircraft.id, aircraft.name, deviceId, version));
    return 0;
  }

  // ---- apply (or clear) a template ----
  const templateId = positional;
  if (clear && templateId !== undefined) {
    throw new Refusal(
      `--clear removes the intents and "${templateId}" sets them; heliup will not do both.`,
      'Drop one of them.',
    );
  }
  if (!clear && templateId === undefined) {
    throw new CommandError(
      'heliup pin needs a template id (see `heliup baselines`), or --clear to remove the intents.',
    );
  }
  const template = templateId !== undefined ? cli.manifest.tryBaseline(templateId) : undefined;
  if (templateId !== undefined && template === undefined) {
    throw new Refusal(
      `this build of heliup does not ship a template called "${templateId}".`,
      `Pick one of: ${cli.manifest.baselines.map((baseline) => baseline.id).join(', ')}`,
    );
  }

  if (radioSelector !== undefined) {
    const radio = resolveRadio(registry.listRadios(), radioSelector);
    const updated = await registry.applyRadioTemplate(radio.id, template);
    cli.out.line(describeApply('radio', radio.name, radio.id, templateId));
    cli.out.lines(intentLines(updated.intents, ['fw', 'sd', 'rf']));
    cli.out.record(applyRecord('radio', radio.id, radio.name, templateId, updated.intents));
    return 0;
  }
  const aircraft = resolveAircraft(registry.listAircraft(), aircraftSelector);
  const updated = await registry.applyAircraftTemplate(aircraft.id, template);
  cli.out.line(describeApply('aircraft', aircraft.name, aircraft.id, templateId));
  cli.out.lines(intentLines(updated.intents, ['fc', 'esc', 'rx']));
  cli.out.record(applyRecord('aircraft', aircraft.id, aircraft.name, templateId, updated.intents));
  return 0;
}

function describeApply(
  kind: string,
  name: string,
  id: string,
  templateId: string | undefined,
): string {
  if (templateId === undefined) {
    return (
      `${name} (${kind} ${id}): intents cleared. heliup intends nothing for its devices and ` +
      'plans nothing until you apply a template or pin one.'
    );
  }
  return `${name} (${kind} ${id}): template ${templateId} applied — intents set, device by device:`;
}

/** WHAT WAS SET, device by device — the materialised copies, not the template. */
function intentLines(
  intents: Parameters<typeof intentFor>[0],
  slots: readonly DeviceId[],
): string[] {
  const lines: string[] = [];
  for (const slot of slots) {
    const intent = intents?.[slot];
    if (intent === undefined) {
      lines.push(`  ${slot.padEnd(9)} nothing intended (the template only ranges over it)`);
    } else if (intent.kind === 'desired') {
      lines.push(`  ${slot.padEnd(9)} → ${intent.version}`);
    } else {
      lines.push(
        `  ${slot.padEnd(9)} pinned to ${intent.version} by you — the template does not touch it`,
      );
    }
  }
  return lines;
}

function describeDevicePin(
  name: string,
  deviceId: string,
  after: DeviceIntent | undefined,
  version: string | undefined,
): string {
  if (version !== undefined) {
    return `${name}: ${deviceId} pinned to ${version} — heliup leaves it alone until you release it.`;
  }
  if (after?.kind === 'desired') {
    return `${name}: ${deviceId} released — its template's intent (${after.version}) stands again.`;
  }
  return `${name}: ${deviceId} released — nothing is intended for it now.`;
}

function describeDeviceLibraryPin(
  name: string,
  deviceId: string,
  intent: DeviceIntent | undefined,
): string {
  if (intent?.kind === 'library') {
    return `${name}: ${deviceId} pinned to library build ${intent.label} (${intent.sha256.slice(0, 8)}) — heliup plans this exact artifact until you release it.`;
  }
  return `${name}: ${deviceId} pinned to library artifact.`;
}

function devicePinRecord(
  kind: string,
  id: string,
  name: string,
  deviceId: string,
  version: string | undefined,
): Record<string, unknown> {
  return { type: 'device-pin', kind, id, name, deviceId, version: version ?? null };
}

function applyRecord(
  kind: string,
  id: string,
  name: string,
  templateId: string | undefined,
  intents: Parameters<typeof intentFor>[0],
): Record<string, unknown> {
  return {
    type: 'apply-template',
    kind,
    id,
    name,
    templateId: templateId ?? null,
    intents: Object.fromEntries(
      Object.entries(intents ?? {}).map(([device, intent]) => [
        device,
        intent === undefined
          ? null
          : intent.kind === 'desired'
            ? { kind: 'desired', version: intent.version, templateId: intent.templateId }
            : { kind: 'pinned', version: intent.version },
      ]),
    ),
  };
}
