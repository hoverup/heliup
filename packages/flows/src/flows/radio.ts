// SPDX-License-Identifier: GPL-3.0-only

/**
 * Mounting a radio's SD card, and what heliup learns from it.
 *
 * The wiring M3 never got. `packages/core/src/radio/` — eight modules, 86
 * tests — could identify an EdgeTX card, read its Lua suite, diff it against a
 * target release and apply the difference without touching the pilot's own
 * files, and the app called NONE of it. `Registry.upsertRadio` had zero
 * callsites, so the fleet's Radios group could never contain anything, so the
 * EdgeTX quarter of "keep Rotorflight, EdgeTX, ExpressLRS and AM32 in sync"
 * existed only in the README.
 *
 * No DOM. The caller supplies the volume and the logging, and gets state back
 * — same shape as `flows/detect.ts`.
 *
 * **THE CARD IS THE IDENTITY, AND IT IS WRITTEN ONCE.** A handset has no
 * serial number heliup can read over a cable it does not have, so the only
 * durable link between a card and its registry entry is a file heliup itself
 * put there (`HELIUP_RADIO_FILE`). `ensureRadioIdentity` never overwrites one
 * and never overwrites a file it could not parse — every pinned baseline and every
 * receipt hangs off that link, and silently replacing it would orphan them.
 * So the id is minted HERE, before the registry entry exists: `upsertRadio`
 * can only find an existing radio by a `sdId` it already has, so creating the
 * registry entry first and labelling the card second would mint a second radio
 * on the next mount, forever.
 */

import {
  inspectLuaSuite,
  isRead,
  type LuaSuiteInstallation,
  type Radio,
  type Registry,
  type SdVolume,
} from '@heliup/core';
import { ensureRadioIdentity, inspectRadioSdCard, type RadioSdCard } from '@heliup/upstream';

export class NotARadioCardError extends Error {
  constructor(readonly card: RadioSdCard) {
    super(
      'this directory does not look like an EdgeTX radio' +
        (card.rootDirs.length === 0
          ? ' — it is empty'
          : ` — heliup found ${card.rootDirs.join(', ')} and expected at least two of EdgeTX's own ` +
            'directories'),
    );
    this.name = 'NotARadioCardError';
  }
}

export interface RadioMount {
  readonly radio: Radio;
  readonly volume: SdVolume;
  readonly card: RadioSdCard;
  readonly suite: LuaSuiteInstallation;
  /** True when heliup wrote its id file on this mount — a card it had never seen. */
  readonly firstSight: boolean;
  /**
   * The card's recorded board no longer matches `radio.yml`. The card has been
   * moved between handsets, or the handset was replaced under it. Either way
   * the registry entry this id points at may describe a different radio.
   */
  readonly boardChanged?: { readonly recorded: string; readonly current: string };
}

export interface MountRadioInput {
  readonly volume: SdVolume;
  readonly registry: Registry;
  readonly onLog?: (message: string) => void;
  /**
   * Supplies the id written to a card that has none. Injected so tests are
   * deterministic and so core stays free of host crypto.
   */
  readonly newCardId?: () => string;
}

function defaultCardId(): string {
  // Not the registry's id: `Radio.sdId` is explicitly a FALLBACK identity —
  // "contents of a heliup-written id file on the SD card" — and keeping them
  // separate means a registry rebuilt from scratch can still recognise a card.
  return `sd-${crypto.randomUUID()}`;
}

/**
 * Read a card, make sure heliup and it agree on who it is, and record what is
 * installed.
 *
 * Refuses a directory that is not a radio card rather than writing an id file
 * into it — the operator picked a directory with a file chooser, and picking
 * the wrong one is easy.
 */
export async function mountRadio(input: MountRadioInput): Promise<RadioMount> {
  const log = input.onLog ?? ((): void => undefined);
  const { volume, registry } = input;

  const card = await inspectRadioSdCard(volume);
  if (!card.looksLikeEdgeTx) throw new NotARadioCardError(card);

  const known = isRead(card.heliupRadioId) ? card.heliupRadioId.value : undefined;
  const cardId = known ?? (input.newCardId ?? defaultCardId)();
  // Writes only when the card has none, and throws rather than clobbering an
  // id file it could not parse.
  const identity = await ensureRadioIdentity(volume, { radioId: cardId });
  if (identity.minted) log(`this card is new to heliup — wrote its id (${identity.radioId})`);

  const board = isRead(card.board) ? card.board.value : undefined;
  const radio = await registry.upsertRadio({
    sdId: identity.radioId,
    // Only ever a default: `upsertRadio` overwrites the name when one is
    // given, and a card whose board heliup cannot name must not rename a radio
    // the operator has already named themselves.
    ...(board !== undefined ? { name: board.name ?? board.flavour, boardFlavour: board.flavour } : {}),
  });

  // The handset's own firmware version, which the card carries and heliup was
  // reading and throwing away. The panel printed "EdgeTX 2.12.2" from the live
  // mount while the Handset firmware row two inches below said "not read yet",
  // because only the Lua suite was ever recorded against the radio. Two
  // surfaces describing one device differently — the same bug as the aircraft
  // rail, one transport over.
  if (isRead(card.firmwareVersion)) {
    await registry.recordRadioDetection(radio.id, [
      { device: 'fw', version: card.firmwareVersion.value, source: 'sd' },
    ]);
  }

  const suite = await inspectLuaSuite(volume);
  if (isRead(suite.version)) {
    await registry.recordRadioDetection(radio.id, [
      { device: 'sd', version: suite.version.value, source: 'sd' },
    ]);
    log(`Lua suite ${suite.version.value} installed`);
  } else if (suite.present) {
    // Present but unreadable is NOT absent, and the difference decides whether
    // a sync is an install or an upgrade.
    log('a Lua suite is installed but heliup could not read its version');
  } else {
    log('no Rotorflight Lua suite on this card');
  }

  for (const unreadable of suite.unreadable) {
    // These directories' contents are unknown, not empty. A plan built over
    // them can only ever be partial, and the operator should know which.
    log(`could not read ${unreadable.path} (${unreadable.detail}) — its contents are UNKNOWN`);
  }
  if (suite.staleMarkers.length > 0) {
    log(
      `${suite.staleMarkers.length} stale version marker(s) on this card — an older suite was ` +
        'unzipped over a newer one, so the card reports two versions of itself',
    );
  }
  if (suite.legacySuitePresent) {
    log('a Rotorflight 1.x suite is also installed; heliup does not manage it and will not remove it');
  }

  return {
    radio,
    volume,
    card,
    suite,
    firstSight: identity.minted,
    ...(identity.boardChanged !== undefined ? { boardChanged: identity.boardChanged } : {}),
  };
}

/**
 * What heliup can say about this card in one line, for the fleet list.
 *
 * Deliberately says "unknown" rather than guessing: an unreadable version and
 * an absent suite are different facts, and a card whose suite heliup could not
 * read must not be shown as having none — that reads as "install it" when the
 * right action may be "find out why it cannot be read".
 */
export function describeRadioMount(mount: RadioMount): string {
  const parts: string[] = [];
  const board = isRead(mount.card.board) ? mount.card.board.value : undefined;
  parts.push(board?.name ?? board?.flavour ?? 'unknown board');
  if (isRead(mount.card.firmwareVersion)) parts.push(`EdgeTX ${mount.card.firmwareVersion.value}`);
  parts.push(
    isRead(mount.suite.version)
      ? `Lua suite ${mount.suite.version.value}`
      : mount.suite.present
        ? 'Lua suite present, version unknown'
        : 'no Lua suite',
  );
  return parts.join(' · ');
}
