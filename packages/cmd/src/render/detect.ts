// SPDX-License-Identifier: GPL-3.0-only

/**
 * What came off the cable, printed.
 *
 * Two things get room they would not get on a screen. The RAW MSP PAYLOADS are
 * printed as hex, because a decoded value can never reveal a wrong field layout
 * — every number looks like a number — and heliup read Rotorflight's
 * `MSP_BATTERY_STATE` in Betaflight's order for months with every test green.
 * A terminal is the easiest place there is to put those bytes next to
 * somebody else's tool and compare. And the BASELINE IS NAMED along with where
 * it came from: an aircraft is judged against the baseline it is PINNED to, and
 * heliup once showed one baseline while writing against another.
 */

import {
  AIRCRAFT_DEVICE_IDS,
  STATUS_TEXT,
  appliedIntentOf,
  intentFor,
  judge,
} from '@heliup/core';
import type { DeviceId } from '@heliup/core';
import type { DetectResult } from '@heliup/flows';
import { pairs, wrap } from './text.js';

export function renderIdentity(detect: DetectResult): string[] {
  const { identity, aircraft } = detect;
  return pairs([
    ['aircraft', `${aircraft.name} (${aircraft.id})`],
    ['stm32 uid', identity.uid ?? 'not reported'],
    ['firmware', `${identity.variant} ${identity.fcVersion}`],
    ['msp api', identity.apiVersion],
    ['board', identity.boardName ?? 'not reported'],
    ['board id', identity.boardId ?? 'not reported'],
    // The flash-artifact key, and NOT the board name — heliup had these the
    // wrong way round until 2026-08-05 and every plan resolved no artifact.
    ['mcu target', identity.targetName ?? 'not reported'],
    ['manufacturer', identity.manufacturerId ?? 'not reported'],
    [
      'build',
      identity.build === undefined
        ? 'not reported'
        : `${identity.build.date} ${identity.build.time} ${identity.build.gitRevision}`,
    ],
  ]);
}

/**
 * THE PER-DEVICE VERDICTS — (reading, intent) through the one `judge` every
 * surface uses. The template line is HISTORY: what was applied, and when. The
 * intents are the live state, and each line prints both halves.
 */
export function renderIntents(detect: DetectResult): string[] {
  const { aircraft } = detect;
  const lines: string[] = [];
  const applied = aircraft.appliedTemplate;
  lines.push(
    ...pairs([
      [
        'template',
        applied === undefined
          ? 'none applied — heliup intends nothing and plans nothing (`heliup pin <template>`)'
          : `${applied.templateId} · applied ${applied.appliedAt.slice(0, 10)}`,
      ],
    ]),
  );
  const slots: readonly DeviceId[] = [
    ...AIRCRAFT_DEVICE_IDS.filter((id) => id !== 'esc'),
    ...(Object.keys(aircraft.devices) as DeviceId[]).filter((id) => id.startsWith('esc')),
  ].sort((a, b) => (a === 'fc' ? -1 : b === 'fc' ? 1 : a.localeCompare(b)));
  for (const id of [...new Set(slots)]) {
    const reading = aircraft.devices[id]?.version;
    const intent = intentFor(aircraft.intents, id);
    if (reading === undefined && intent === undefined) continue;
    const active = appliedIntentOf(intent, reading);
    const verdict = judge(active, reading);
    const wants =
      active === undefined
        ? 'nothing intended'
        : active.kind === 'pinned'
          ? `pinned ${active.version}`
          : `intended ${active.version}`;
    lines.push(
      ...pairs([
        [`  ${id}`, `${reading ?? 'not detected'} · ${wants} · ${STATUS_TEXT[verdict.status]}`],
      ]),
    );
  }
  return lines;
}

export function renderChanges(detect: DetectResult): string[] {
  if (detect.changes.length === 0) return ['nothing changed since heliup last saw this aircraft'];
  return detect.changes.map(
    (change) =>
      `${change.component}: now ${change.version}` +
      (change.previousVersion !== undefined ? ` (was ${change.previousVersion})` : ''),
  );
}

/**
 * The byte-level readouts, kept since M1 for hardware validation.
 *
 * Printed in full rather than summarised: the whole value of this block is that
 * somebody can put it beside the Rotorflight configurator and read two numbers.
 */
export function renderRawReads(detect: DetectResult): string[] {
  const lines: string[] = [];
  for (const read of detect.raw) {
    if (read.error !== undefined) {
      lines.push(`${read.name} (${read.command})  ${read.error}`);
      continue;
    }
    lines.push(`${read.name} (${read.command})  ${read.byteLength} bytes`);
    lines.push(...wrap(read.hex, 72, '    '));
  }
  return lines;
}

export function detectRecord(detect: DetectResult): Record<string, unknown> {
  const { identity, aircraft } = detect;
  return {
    type: 'detect',
    aircraftId: aircraft.id,
    aircraftName: aircraft.name,
    stm32Uid: identity.uid ?? null,
    variant: identity.variant,
    fcVersion: identity.fcVersion,
    apiVersion: identity.apiVersion,
    boardName: identity.boardName ?? null,
    boardId: identity.boardId ?? null,
    targetName: identity.targetName ?? null,
    manufacturerId: identity.manufacturerId ?? null,
    build:
      identity.build === undefined
        ? null
        : {
            date: identity.build.date,
            time: identity.build.time,
            gitRevision: identity.build.gitRevision,
          },
    appliedTemplate:
      detect.aircraft.appliedTemplate === undefined
        ? null
        : {
            templateId: detect.aircraft.appliedTemplate.templateId,
            appliedAt: detect.aircraft.appliedTemplate.appliedAt,
          },
    intents: Object.fromEntries(
      Object.entries(detect.aircraft.intents ?? {}).map(([device, intent]) => [
        device,
        intent === undefined
          ? null
          : { kind: intent.kind, version: intent.version },
      ]),
    ),
    changes: detect.changes.map((change) => ({
      component: change.component,
      version: change.version,
      previousVersion: change.previousVersion ?? null,
    })),
    raw: detect.raw.map((read) => ({
      command: read.command,
      name: read.name,
      byteLength: read.byteLength,
      hex: read.hex,
      error: read.error ?? null,
    })),
  };
}
