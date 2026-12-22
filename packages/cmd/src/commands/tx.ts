// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup rf` (alias: `heliup tx`) — scan and update the transmitter's Internal
 * RF Module (ExpressLRS) over EdgeTX USB VCP serial passthrough (e.g.
 * RadioMaster TX16S / TX15 internal ESP32).
 *
 *  - `heliup scan rf [--port PATH] [--baud N] [--transmitter ID]` (alias: `heliup tx scan`)
 *    Enters EdgeTX CLI passthrough (`serialpassthrough internal 420000`), reads
 *    the internal module's CRSF `DEVICE_INFO`, and optionally records `rf` on
 *    the named transmitter.
 *
 *  - `heliup rf update --domain lbt|fcc [--port PATH] [--baud N] [--transmitter ID] [--keep-binding]`
 *    (alias: `heliup tx update`)
 *    Requires an interactive terminal and an explicit `--domain` (no default).
 *    Reads the live module over EdgeTX passthrough, resolves the TX target
 *    unambiguously in the pinned ExpressLRS bundle, builds the multi-part ESP32
 *    image, asks for confirmation over the facts, and writes via the ESP ROM
 *    loader.
 */

import {
  appliedIntentOf,
  intentFor,
  type Radio,
  type Registry,
} from '@heliup/core';
import {
  RadioTxFlashIncomplete,
  RadioTxFlashRefusal,
  flashRadioTxOverPassthrough,
  scanRadioTxOverPassthrough,
  type RadioTxFlashFacts,
} from '@heliup/flows';
import {
  EDGETX_PASSTHROUGH_BAUD,
  type ElrsRegulatoryDomain,
} from '@heliup/upstream';
import { flag, stringOption, transmitterOption } from '../args.js';
import type { Cli } from '../context.js';
import { openLink, resolvePortPath } from '../context.js';
import {
  askBindingPhrase,
  fetchElrsBundle,
  newFlashDiscriminator,
  parseElrsDomain,
  resolveBindingPhrase,
} from '../elrsPrompt.js';
import { CommandError, PartialWrite, Refusal } from '../exit.js';
import type { Output } from '../output.js';
import { pairs } from '../render/text.js';
import { ask, requireInteractive, type Terminal } from '../tty.js';

const REPLUG =
  'Exit serial passthrough or reboot the handset so EdgeTX regains control of the internal RF module.';

export async function commandTx(cli: Cli): Promise<number> {
  const invoked = cli.args.command === 'rf' ? 'rf' : 'tx';
  const verb = cli.args.rest[0];
  switch (verb) {
    case 'scan':
      return scanRf(cli);
    case 'update':
      return update(cli);
    case undefined:
      throw new CommandError(`heliup ${invoked} needs a verb. It has \`scan\` and \`update\`.`);
    default:
      throw new CommandError(
        `heliup ${invoked} has no "${verb}". It has \`scan\` and \`update\`.`,
      );
  }
}

/** `--domain` is required and has no default: it is a regulatory statement. */
export function parseTxDomain(raw: string | undefined): ElrsRegulatoryDomain {
  return parseElrsDomain(
    raw,
    'heliup rf update',
    'The transmitter domain must match the receivers you fly: an LBT (CE) handset will not ' +
      'link with an FCC receiver. Nothing was written.',
  );
}

/** Ask for the binding phrase twice. Undefined means stop. */
export async function askTxPhrase(terminal: Terminal, out: Output): Promise<string | undefined> {
  return askBindingPhrase(terminal, out, 'Internal RF Module');
}

function resolveRadio(
  registry: Registry,
  explicitId: string | undefined,
  required: boolean,
): Radio | undefined {
  if (explicitId !== undefined) {
    try {
      return registry.getRadio(explicitId);
    } catch {
      throw new Refusal(
        `no transmitter with id "${explicitId}" is in the registry.`,
        'Run `heliup fleet` to see known transmitter ids. Nothing was written.',
      );
    }
  }
  const radios = registry.listRadios();
  if (radios.length === 1) return radios[0];
  if (required) {
    throw new Refusal(
      radios.length === 0
        ? 'no transmitter is registered yet.'
        : `multiple transmitters are registered (${radios.map((r) => r.id).join(', ')}) — pass --transmitter ID.`,
      'heliup will not guess which handset you are updating. Nothing was written.',
    );
  }
  return undefined;
}

export function txFactsLines(facts: RadioTxFlashFacts): string[] {
  return [
    ...pairs([
      ['module', `${facts.name} ${facts.currentVersion ?? '(version not reported)'}`],
      ['becomes', `ExpressLRS ${facts.targetVersion} · ${facts.domain}`],
      ['target', `${facts.targetKey} — ${facts.productName}`],
      ['firmware', facts.firmwarePath],
      ['layout', facts.layoutPath],
      [
        'parts',
        facts.parts.map((p) => `${p.name}@0x${p.offset.toString(16)} (${p.bytes}B)`).join(', '),
      ],
      [
        'binding',
        facts.binding === 'phrase'
          ? `from your phrase — UID ${facts.uidHex ?? '?'} REPLACES the stored binding`
          : 'kept — no UID written, the stored binding survives',
      ],
      ['bytes', `${facts.totalBytes} total`],
      ['bundle', `sha256 ${facts.bundleSha256.slice(0, 16)}… (verified)`],
    ]),
  ];
}

export async function scanRf(cli: Cli): Promise<number> {
  const radio = resolveRadio(await cli.openRegistry(), transmitterOption(cli.args), false);
  const path = await resolvePortPath(cli);
  const link = await openLink(cli, path, EDGETX_PASSTHROUGH_BAUD);
  try {
    const registry = await cli.openRegistry();
    const outcome = await scanRadioTxOverPassthrough({
      transport: link.transport,
      baud: EDGETX_PASSTHROUGH_BAUD,
      ...(radio !== undefined ? { registry, radioId: radio.id } : {}),
      onLog: (message) => cli.out.line(`  ${message}`),
    });

    cli.out.heading('Internal RF Module');
    cli.out.lines(
      pairs([
        ['port', link.path],
        ['name', outcome.name ?? '(no response)'],
        ['version', outcome.version ?? '(not reported)'],
        ['elrs', outcome.isElrs ? 'yes' : 'no'],
        [
          'recorded',
          outcome.recorded && radio !== undefined
            ? `rf on ${radio.name} (${radio.id})`
            : 'no',
        ],
      ]),
    );
    cli.out.record({
      type: 'tx-scan',
      port: link.path,
      name: outcome.name ?? null,
      version: outcome.version ?? null,
      isElrs: outcome.isElrs,
      radioId: outcome.recorded && radio !== undefined ? radio.id : null,
      recorded: outcome.recorded,
    });
    link.abandon();
    return 0;
  } finally {
    await link.close().catch(() => undefined);
  }
}

async function update(cli: Cli): Promise<number> {
  const invoked = cli.args.command === 'rf' ? 'rf' : 'tx';
  requireInteractive(cli.terminal, `heliup ${invoked} update`);
  const domain = parseTxDomain(stringOption(cli.args, 'domain'));
  const keepBinding = flag(cli.args, 'keep-binding');

  const registry = await cli.openRegistry();
  const radio = resolveRadio(registry, transmitterOption(cli.args), true)!;

  const intent = appliedIntentOf(
    intentFor(radio.intents, 'rf'),
    radio.devices.rf?.version,
  );
  if (intent === undefined) {
    throw new Refusal(
      `nothing is intended for ${radio.name}'s Internal RF Module, so heliup has no version to write.`,
      `Apply a template (\`heliup pin <template> --transmitter ${radio.id}\`) or pin \`rf\`, then try again.`,
    );
  }

  const phrase = await resolveBindingPhrase(
    cli.terminal,
    cli.out,
    keepBinding,
    'Internal RF Module',
  );

  cli.out.heading(`Updating ${radio.name}'s Internal RF Module`);
  const { artifact, bytes } = await fetchElrsBundle(cli, intent, 'elrs-tx');

  const path = await resolvePortPath(cli);
  const link = await openLink(cli, path, EDGETX_PASSTHROUGH_BAUD);
  try {
    let outcome;
    try {
      outcome = await flashRadioTxOverPassthrough({
        transport: link.transport,
        registry,
        radioId: radio.id,
        bundle: { bytes, artifact, version: intent.version },
        domain,
        phrase,
        flashDiscriminator: newFlashDiscriminator(),
        baud: EDGETX_PASSTHROUGH_BAUD,
        confirm: async (facts) =>
          ask(cli.terminal, cli.out, {
            title: `Flash ${facts.name} to ExpressLRS ${facts.targetVersion}?`,
            detail: txFactsLines(facts),
          }),
        onLog: (message) => cli.out.line(`  ${message}`),
      });
    } catch (error) {
      if (error instanceof RadioTxFlashRefusal) {
        if (error.linkConsumed) link.abandon();
        throw new Refusal(
          error.message,
          `Nothing was written to the Internal RF Module.${error.linkConsumed ? ` ${REPLUG}` : ''}`,
        );
      }
      if (error instanceof RadioTxFlashIncomplete) {
        link.abandon();
        throw new PartialWrite(
          error.message,
          `The Internal RF Module may hold a partial image. ${REPLUG}`,
        );
      }
      throw error;
    }

    cli.out.heading('Result');
    cli.out.lines(
      pairs([
        ['written', `ExpressLRS ${outcome.facts.targetVersion} · ${outcome.facts.domain} · ${outcome.facts.targetKey}`],
        ['parts', String(outcome.partsWritten)],
        ['bytes', String(outcome.bytesWritten)],
        ['started', outcome.running ? 'yes — reboot requested' : 'not yet — reboot the radio'],
      ]),
    );
    cli.out.record({
      type: 'tx-write',
      radioId: radio.id,
      name: outcome.facts.name,
      fromVersion: outcome.facts.currentVersion ?? null,
      version: outcome.facts.targetVersion,
      domain: outcome.facts.domain,
      target: outcome.facts.targetKey,
      binding: outcome.facts.binding,
      partsWritten: outcome.partsWritten,
      bytesWritten: outcome.bytesWritten,
      running: outcome.running,
    });
    link.abandon();
    return 0;
  } finally {
    await link.close().catch(() => undefined);
  }
}
