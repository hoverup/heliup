// SPDX-License-Identifier: GPL-3.0-only

/**
 * Shared ELRS CLI prompt and bundle-resolution helpers used by both
 * `heliup rx update` (aircraft ELRS Receiver) and `heliup rf update` /
 * `heliup tx update` (transmitter Internal RF Module).
 *
 * One place for the three safety invariants both routes share:
 *  - `--domain lbt|fcc` has NO default (it is a regulatory statement).
 *  - Binding phrase is typed TWICE, or skipped explicitly with `--keep-binding`.
 *  - The ExpressLRS release bundle is resolved from a shipped manifest baseline
 *    and hash-verified before any passthrough hand-over begins.
 */

import {
  baselineInstalling,
  type ArtifactRef,
  type DeviceIntent,
  type DeviceKind,
} from '@heliup/core';
import { fetchVerifiedArtifact } from '@heliup/flows';
import { artifactCache, FileByteStore, objectsPath } from '@heliup/node';
import type { ElrsRegulatoryDomain } from '@heliup/upstream';
import type { Cli } from './context.js';
import { Refusal } from './exit.js';
import type { Output } from './output.js';
import { wrap } from './render/text.js';
import type { Terminal } from './tty.js';

export interface ElrsPromptContext {
  readonly command: string;
  readonly targetLabel: string;
  readonly domainHint: string;
}

/** `--domain` is required and has no default: it is a regulatory statement. */
export function parseElrsDomain(
  raw: string | undefined,
  command = 'heliup',
  hint = 'The receiver must match the transmitter: an LBT (CE) handset will not link with an FCC receiver. Nothing was written.',
): ElrsRegulatoryDomain {
  const value = raw?.trim().toUpperCase();
  if (value === 'LBT' || value === 'FCC') return value;
  throw new Refusal(
    raw === undefined
      ? `${command} needs --domain lbt or --domain fcc, and will not choose for you.`
      : `--domain "${raw}" is not lbt or fcc.`,
    hint,
  );
}

/**
 * Ask for the binding phrase twice. Undefined means stop. The phrase is not
 * echoed back in any output heliup writes afterwards — only the UID derived
 * from it, which is what the operator can compare.
 */
export async function askBindingPhrase(
  terminal: Terminal,
  out: Output,
  targetLabel = 'receiver',
): Promise<string | undefined> {
  out.line();
  out.lines(
    wrap(
      `The binding phrase replaces whatever the ${targetLabel} is bound to now, and cannot be ` +
        'read back to check — so type it twice (`--keep-binding` writes none).',
      78,
    ),
  );
  if (!terminal.interactive) {
    out.line('Not a terminal, so heliup cannot ask. Taking that as no.');
    return undefined;
  }
  const first = await terminal.question('Binding phrase: ');
  if (first === undefined || first === '') {
    out.line('Stopped — no phrase was given.');
    return undefined;
  }
  const second = await terminal.question('The same phrase again: ');
  if (second !== first) {
    out.line('Stopped — the two phrases differ. Nothing was written.');
    return undefined;
  }
  return first;
}

/**
 * Resolve binding phrase input for `--keep-binding` vs interactive double-entry.
 * Throws {@link Refusal} if `--keep-binding` is not set and the user did not
 * confirm a matching phrase pair.
 */
export async function resolveBindingPhrase(
  terminal: Terminal,
  out: Output,
  keepBinding: boolean,
  targetLabel: string,
): Promise<string | undefined> {
  if (keepBinding) return undefined;
  const phrase = await askBindingPhrase(terminal, out, targetLabel);
  if (phrase === undefined) {
    throw new Refusal('no binding phrase was confirmed.', 'Nothing was written.');
  }
  return phrase;
}

/**
 * Fresh per flash and never zero (`flash_discriminator == 0` is the
 * "never flashed with options" state).
 */
export function newFlashDiscriminator(): number {
  const value = new Uint32Array(1);
  do globalThis.crypto.getRandomValues(value);
  while (value[0] === 0);
  return value[0]!;
}

/**
 * Resolve the pinned ExpressLRS release bundle from the manifest (preferring
 * `preferredKind`, falling back to `elrs-rx` when flashing an internal RF module)
 * and fetch/verify it via the content-addressed artifact store.
 */
export async function fetchElrsBundle(
  cli: Cli,
  intent: Pick<DeviceIntent, 'kind' | 'version'> & { readonly templateId?: string },
  preferredKind: Extract<DeviceKind, 'elrs-rx' | 'elrs-tx'> = 'elrs-rx',
): Promise<{ readonly artifact: ArtifactRef; readonly bytes: Uint8Array }> {
  const baseline = baselineInstalling(
    cli.manifest,
    'elrs',
    intent.version,
    intent.kind === 'desired' ? intent.templateId : undefined,
  );
  const artifact: ArtifactRef | undefined =
    preferredKind === 'elrs-tx'
      ? (baseline?.artifactFor('elrs', 'elrs-tx') ?? baseline?.artifactFor('elrs', 'elrs-rx'))
      : baseline?.artifactFor('elrs', 'elrs-rx');
  if (artifact === undefined) {
    throw new Refusal(
      `no shipped template pins an ExpressLRS ${intent.version} release bundle.`,
      'Nothing was written.',
    );
  }
  const cache = artifactCache({
    home: cli.home,
    byteStore: new FileByteStore(objectsPath(cli.home)),
    ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
  });
  cli.out.line(`  fetching and verifying the ExpressLRS ${intent.version} bundle…`);
  const bytes = await fetchVerifiedArtifact(artifact, cache.locate, cache.fetch);
  cli.out.line(`  verified: ${bytes.length} bytes, sha256 ${artifact.sha256.slice(0, 16)}…`);
  return { artifact, bytes };
}
