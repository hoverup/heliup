// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup detect` — what is on the cable, and the aircraft it anchors to.
 *
 * The command is thin because `detectAircraft` is not: it reads the FC identity
 * over MSP, anchors the aircraft on its STM32 96-bit UID (which survives
 * reflashes, so it is the board itself rather than a name) and records the
 * detected Rotorflight version. The verdicts printed below come from the
 * per-device INTENTS on the record — (reading, intent) through the same
 * `judge` every surface uses — not from any baseline resolved here.
 */

import { detectAircraft, type DetectResult } from '@heliup/flows';
import type { SerialTransport } from '@heliup/core';
import type { Cli } from '../context.js';
import { withLink } from '../context.js';
import { detectRecord, renderChanges, renderIdentity, renderIntents, renderRawReads } from '../render/detect.js';

export interface DetectOnCable {
  readonly detect: DetectResult;
}

/**
 * Detect, shared by every command that needs to know what it is talking to.
 *
 * Leaves the transport OPEN with the MSP client detached, which is what
 * `detectAircraft` is built to do — a settings snapshot follows on the same
 * link, and re-opening between the two would lose the FC's attention.
 */
export async function detectOnCable(
  cli: Cli,
  link: { readonly transport: SerialTransport },
): Promise<DetectOnCable> {
  const registry = await cli.openRegistry();
  const detect = await detectAircraft({ transport: link.transport, registry });
  return { detect };
}

export async function commandDetect(cli: Cli): Promise<number> {
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    cli.out.heading('Flight controller');
    cli.out.lines(renderIdentity(detect));
    cli.out.heading('Intents');
    cli.out.lines(renderIntents(detect));
    cli.out.heading('Since heliup last looked');
    cli.out.lines(renderChanges(detect));
    if (cli.out.verbosity === 'verbose') {
      // Raw bytes are only printed under -v so default detect stays readable
      // while hardware/bug reports can still inspect every decoded frame.
      cli.out.heading('Raw MSP payloads');
      cli.out.detailLines(renderRawReads(detect));
    }
    cli.out.record(detectRecord(detect));
    return 0;
  });
}
