// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup rx update` — flash the receiver THROUGH THE FLIGHT CONTROLLER.
 *
 * A single-device operation, so it starts on the device (`docs/ui-flows.md`
 * §2.3), like `heliup esc update`: no dependency closure, nothing else moves.
 * It drives `flashAircraftReceiver` and supplies only answers — the sequence
 * (one passthrough: read, resolve, ask, write) is the flows', and a second copy
 * of it here would be the third door.
 *
 * ## What it asks, and why each is its own question
 *
 *  - **`--domain lbt|fcc`** is REQUIRED, with no default. FCC and LBT are
 *    different binaries, an LBT handset will not link with an FCC receiver, and
 *    which one is legal is the operator's to say. A default would ship a
 *    regulatory decision.
 *  - **The binding phrase**, typed TWICE. A phrase in the image OVERWRITES the
 *    receiver's stored binding on its next boot, and the ESP8285 ROM cannot
 *    read the old one back to check it — so a typo is a helicopter answering
 *    nobody. Typing it twice is the only check available on this route.
 *    `--keep-binding` writes no UID at all and leaves the stored binding alone.
 *  - **The flash itself**, a `yes` over the facts — read off the receiver, not
 *    assumed: what it calls itself, what it runs, which target that resolves
 *    to, and what the image carries.
 *
 * ## It works with NO transmitter, and that dictates the order
 *
 * The receiver answers the FC's DEVICE_PING whether or not anything is linked
 * to it — the bench scan of a receiver its 4.1.0 handset could not talk to
 * heard no link traffic and still got DEVICE_INFO. What it does NOT do is stay
 * on the serial line: with no link, ExpressLRS starts its own WiFi about a
 * minute after power-on (`wifi-on-interval`) and stops answering. So the
 * receiver's minute must not be spent on the operator typing. Everything slow
 * comes FIRST, with the heli unplugged — the domain, the phrase typed twice —
 * and only then does heliup ask for USB and the flight battery, wait for the
 * board to appear, and go straight to the receiver.
 *
 * ## Exit codes
 *
 * `3` for every refusal: nothing was written to the receiver. A refusal after
 * the hand-over still leaves the FC stuck in passthrough, and the remedy says
 * so — exit 3 is about the receiver's flash, not about the link. `4` once the
 * write has started and did not finish.
 */

import { appliedIntentOf, intentFor, sleep } from '@heliup/core';
import {
  ReceiverFlashIncomplete,
  ReceiverFlashRefusal,
  flashAircraftReceiver,
  type ReceiverFlashFacts,
} from '@heliup/flows';
import type { ElrsRegulatoryDomain } from '@heliup/upstream';
import { flag, stringOption } from '../args.js';
import type { Cli, LinkHandle } from '../context.js';
import { openLink, resolvePortPath } from '../context.js';
import {
  askBindingPhrase,
  fetchElrsBundle,
  newFlashDiscriminator,
  parseElrsDomain,
  resolveBindingPhrase,
} from '../elrsPrompt.js';
import { CommandError, PartialWrite, Refusal } from '../exit.js';
import { pairs, wrap } from '../render/text.js';
import { ask, requireInteractive, type Terminal } from '../tty.js';
import type { Output } from '../output.js';
import { detectOnCable } from './detect.js';

// The receiver runs off USB, so the flight battery is NOT needed for this
// (bench, 2026-12-19) — but if one is connected the FC stays powered through it,
// so a replug has to include it.
const REPLUG =
  'Unplug USB (and the flight battery, if one is connected), then plug back in: the flight ' +
  'controller is still bridging the receiver and will not speak to heliup again until it reboots.';

export async function commandRx(cli: Cli): Promise<number> {
  const verb = cli.args.rest[0];
  if (verb === 'update') return update(cli);
  throw new CommandError(
    verb === undefined
      ? 'heliup rx needs a verb. It has `heliup rx update`.'
      : `heliup rx has no "${verb}". It has \`heliup rx update\`.`,
  );
}

/** `--domain` is required and has no default: it is a regulatory statement. */
export function parseDomain(raw: string | undefined): ElrsRegulatoryDomain {
  return parseElrsDomain(
    raw,
    'heliup rx update',
    'The receiver must match the transmitter: an LBT (CE) handset will not link with an FCC ' +
      'receiver. Use the domain your transmitter module was flashed with. Nothing was written.',
  );
}

/**
 * Ask for the binding phrase twice. Undefined means stop. The phrase is not
 * echoed back in any output heliup writes afterwards — only the UID derived
 * from it, which is what the operator can compare.
 */
export async function askPhrase(terminal: Terminal, out: Output): Promise<string | undefined> {
  return askBindingPhrase(terminal, out, 'receiver');
}

export function factsLines(facts: ReceiverFlashFacts): string[] {
  return [
    ...pairs([
      ['receiver', `${facts.name} ${facts.currentVersion ?? '(version not reported)'}`],
      ['becomes', `ExpressLRS ${facts.targetVersion} · ${facts.domain}`],
      ['target', `${facts.targetKey} — ${facts.productName}`],
      ['firmware', facts.firmwarePath],
      ['layout', facts.layoutPath],
      [
        'binding',
        facts.binding === 'phrase'
          ? `from your phrase — UID ${facts.uidHex ?? '?'} REPLACES the stored binding`
          : 'kept — no UID written, the stored binding survives',
      ],
      ['wifi', `starts after ${facts.wifiOnIntervalSeconds} s with no link (the recovery route)`],
      ['bytes', `${facts.imageBytes} at 0x0`],
      ['bundle', `sha256 ${facts.bundleSha256.slice(0, 16)}… (verified)`],
    ]),
    '',
    ...wrap(
      'NOT possible on this route: a backup or a read-back. The ESP8285 ROM cannot read its ' +
        'own flash. What makes that acceptable is that the firmware can always be fetched ' +
        'again and the binding comes from your phrase. The proof the flash took is the next ' +
        '`heliup scan rx`, where the RUNNING firmware reports its own version.',
      78,
    ),
  ];
}

/** How long heliup waits for the operator to plug the heli in. */
const PLUG_IN_TIMEOUT_MS = 180_000;
const PLUG_IN_POLL_MS = 300;

/**
 * Wait for the flight controller to appear, then open it.
 *
 * If one is ALREADY there, heliup cannot know how long its receiver has been
 * powered, so it says the minute may be gone and goes on — the read will
 * refuse cleanly if the receiver is already in WiFi mode.
 */
async function openWhenPluggedIn(cli: Cli): Promise<LinkHandle> {
  const present = await resolvePortPath(cli).catch(() => undefined);
  if (present !== undefined) {
    cli.out.line('Already plugged in — going ahead. If the receiver does not answer, heliup');
    cli.out.line('stops without writing and tells you to replug.');
    return openLink(cli, present);
  }
  cli.out.line();
  cli.out.line('Now plug in USB (no flight battery needed). heliup is waiting…');
  const deadline = Date.now() + (cli.deps.reconnectTimeoutMs ?? PLUG_IN_TIMEOUT_MS);
  for (;;) {
    const path = await resolvePortPath(cli).catch(() => undefined);
    if (path !== undefined) {
      // A port that has just appeared can refuse its first open while the
      // USB stack settles; keep polling rather than failing on it.
      try {
        return await openLink(cli, path);
      } catch {
        // fall through to the poll
      }
    }
    if (Date.now() >= deadline) {
      throw new Refusal(
        'no flight controller appeared.',
        'Nothing was written. Run this again and plug the heli in when heliup asks.',
      );
    }
    await sleep(PLUG_IN_POLL_MS);
  }
}

async function update(cli: Cli): Promise<number> {
  requireInteractive(cli.terminal, 'heliup rx update');
  const domain = parseDomain(stringOption(cli.args, 'domain'));
  const keepBinding = flag(cli.args, 'keep-binding');

  // The slow part, BEFORE the receiver is powered: see the header.
  const phrase = await resolveBindingPhrase(cli.terminal, cli.out, keepBinding, 'receiver');

  const link = await openWhenPluggedIn(cli);
  try {
    const { detect } = await detectOnCable(cli, link);
    const record = detect.aircraft;

    // WHICH version: the receiver's own intent, resolved through the baseline
    // that INSTALLS it (the artifact-mismatch guard as the search predicate).
    const intent = appliedIntentOf(intentFor(record.intents, 'rx'), record.devices['rx']?.version);
    if (intent === undefined) {
      throw new Refusal(
        `nothing is intended for ${record.name}'s receiver, so heliup has no version to write.`,
        'Apply a template (`heliup pin rf-2.3`) or pin the receiver, then run this again. ' +
          'Nothing was written.',
      );
    }

    cli.out.heading(`Writing ${record.name}'s ELRS Receiver`);
    cli.out.lines(
      wrap(
        'One passthrough session: heliup hands the receiver’s UART over through the CLI, reads ' +
          'what the receiver is, works out its target, asks you, and only then writes. The ' +
          'hand-over ends MSP on this link either way — afterwards you replug USB (and the ' +
          'flight battery, if one is connected).',
        78,
      ),
    );

    // Everything that can be refused for free is refused before the hand-over.
    const { artifact, bytes } = await fetchElrsBundle(cli, intent, 'elrs-rx');

    let facts: ReceiverFlashFacts;
    let running: boolean;
    try {
      ({ facts, running } = await flashAircraftReceiver({
        transport: link.transport,
        registry: await cli.openRegistry(),
        aircraftId: record.id,
        bundle: { bytes, artifact, version: intent.version },
        domain,
        phrase,
        flashDiscriminator: newFlashDiscriminator(),
        confirm: async (given) =>
          ask(cli.terminal, cli.out, {
            title: `Flash ${given.name} to ExpressLRS ${given.targetVersion}?`,
            detail: [
              ...factsLines(given),
              '',
              'Keep USB plugged in until heliup prints its Result. Do NOT replug before typing yes.',
            ],
          }),
        onLog: (message) => cli.out.line(`  ${message}`),
        onProgress: (written, total) => {
          if (written % (64 * 1024) < 1024 || written === total) {
            cli.out.line(`  ${written} / ${total} bytes`);
          }
        },
      }));
    } catch (error) {
      if (error instanceof ReceiverFlashRefusal) {
        link.abandon();
        throw new Refusal(
          error.message,
          `Nothing was written to the receiver.${error.linkConsumed ? ` ${REPLUG}` : ''}`,
        );
      }
      if (error instanceof ReceiverFlashIncomplete) {
        link.abandon();
        throw new PartialWrite(
          error.message,
          `The receiver may hold a partial image. ${REPLUG} Then flash it again — the ROM ` +
            'bootloader is untouched by an application write — or use the ExpressLRS ' +
            'Configurator.',
        );
      }
      throw error;
    }

    cli.out.heading('Result');
    cli.out.lines(
      pairs([
        ['written', `ExpressLRS ${facts.targetVersion} · ${facts.domain} · ${facts.targetKey}`],
        ['started', running ? 'yes — the ROM loader handed over' : 'not yet — a replug starts it'],
        ['read back', 'not possible — the ESP8285 ROM cannot read flash'],
        ['the link', 'GONE — the FC is still bridging the receiver'],
      ]),
    );
    cli.out.line();
    cli.out.lines(
      wrap(
        `Next: ${REPLUG} Switch the transmitter on and check the receiver links (solid LED). ` +
          'Then `heliup scan rx`: the running firmware reporting ' +
          `${facts.targetVersion} is the proof the flash took.`,
        78,
      ),
    );
    cli.out.record({
      type: 'rx-write',
      aircraftId: record.id,
      name: facts.name,
      fromVersion: facts.currentVersion ?? null,
      version: facts.targetVersion,
      domain: facts.domain,
      target: facts.targetKey,
      binding: facts.binding,
      readBack: false,
      reconnectRequired: true,
    });
    link.abandon();
    return 0;
  } finally {
    await link.close().catch(() => undefined);
  }
}
