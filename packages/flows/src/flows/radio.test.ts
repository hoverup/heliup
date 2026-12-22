// SPDX-License-Identifier: GPL-3.0-only

/**
 * Mounting a radio card. The thing that matters here is IDENTITY: a handset
 * has no serial heliup can read, so the only durable link between a card and
 * its registry entry is a file heliup wrote on the card. Every pinned baseline and
 * every install receipt hangs off that link, so the tests that count are the
 * ones about not breaking it — mounting twice must not mint two radios, and an
 * id heliup cannot understand must never be overwritten.
 */

import { describe, expect, it } from 'vitest';
import { FatSdVolume, MemoryRegistryStore, Registry } from '@heliup/core';
import { NotARadioCardError, describeRadioMount, mountRadio } from './radio.js';

/** Enough of an EdgeTX card that `looksLikeEdgeTx` is true (two root dirs). */
const CARD = {
  'RADIO/radio.yml': 'board: tx16s\r\nsemver: 2.10.5\r\n',
  'SCRIPTS/README.txt': 'scripts live here',
  'edgetx.sdcard.version': '2.10\r\n',
};

const SUITE = {
  'SCRIPTS/RF2/rf2.lua': 'luaVersion = "2.2.1"\nreturn {}\n',
};

async function registry(): Promise<Registry> {
  return Registry.open(new MemoryRegistryStore());
}

/** Deterministic ids, so a test can assert what landed on the card. */
function ids(...values: readonly string[]): () => string {
  let at = 0;
  return () => values[at++] ?? `overflow-${at}`;
}

/**
 * The handset's own firmware version comes off the CARD, and heliup was
 * reading it for the panel summary and throwing it away — so the Radio panel
 * printed "EdgeTX 2.12.2" while the Handset firmware row below it said "not
 * read yet". Two surfaces describing one device differently, which is this
 * codebase's most-repeated bug, one transport over from where it usually
 * happens.
 */
describe('what a mount records', () => {
  it('records the EdgeTX version it read, not just the Lua suite', async () => {
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const store = await registry();
    const mount = await mountRadio({ volume, registry: store, newCardId: ids('sd-abc') });

    const devices = store.getRadio(mount.radio.id).devices;
    expect(devices.sd?.version).toBe('2.2.1');
    // The row that said "not read yet" beside a panel printing the version.
    expect(devices.fw?.version).toBe('2.10.5');
    expect(devices.fw?.source).toBe('sd');
    expect(store.getRadio(mount.radio.id).boardFlavour).toBe('tx16s');
  });

  it('preserves boardFlavour on subsequent upserts that omit it', async () => {
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const store = await registry();
    const mount = await mountRadio({ volume, registry: store, newCardId: ids('sd-abc') });
    expect(store.getRadio(mount.radio.id).boardFlavour).toBe('tx16s');

    const updated = await store.upsertRadio({ sdId: 'sd-abc', name: 'Bench TX16S' });
    expect(updated.name).toBe('Bench TX16S');
    expect(updated.boardFlavour).toBe('tx16s');
  });
});

describe('mounting a radio card', () => {
  it('refuses a directory that is not a radio card, without writing to it', async () => {
    // The operator picked this with a file chooser, and picking the wrong
    // directory is easy. heliup must not leave an id file in someone's
    // Downloads folder to mark the occasion.
    const volume = FatSdVolume.from({ 'notes.txt': 'hello' });
    await expect(mountRadio({ volume, registry: await registry() })).rejects.toThrow(
      NotARadioCardError,
    );
    expect(await volume.exists('heliup/radio.json')).toBe(false);
  });

  it('writes its id on a card it has never seen, and creates the radio', async () => {
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const store = await registry();
    const mount = await mountRadio({ volume, registry: store, newCardId: ids('sd-abc') });

    expect(mount.firstSight).toBe(true);
    expect(store.listRadios()).toHaveLength(1);
    expect(mount.radio.sdId).toBe('sd-abc');
    // And the card carries it, which is what makes the next mount recognise it.
    expect(await volume.exists('heliup/radio.json')).toBe(true);
  });

  it('mounting the same card twice does NOT mint a second radio', async () => {
    // The bug this flow is shaped to avoid. `upsertRadio` can only find an
    // existing radio by an `sdId` it already has, so creating the registry
    // entry first and labelling the card second would mint a new radio on
    // every single mount, forever, and the fleet would fill with ghosts.
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const store = await registry();
    const first = await mountRadio({ volume, registry: store, newCardId: ids('sd-abc') });
    const second = await mountRadio({ volume, registry: store, newCardId: ids('sd-DIFFERENT') });

    expect(store.listRadios()).toHaveLength(1);
    expect(second.radio.id).toBe(first.radio.id);
    expect(second.firstSight).toBe(false);
    // The second call's id generator must never have been reached.
    expect(second.radio.sdId).toBe('sd-abc');
  });

  it('refuses rather than overwriting an id file it cannot parse', async () => {
    // That file is the only link between this card and its registry entry.
    // Replacing it silently would orphan every receipt and pinned baseline on it,
    // and whatever is in there might be recoverable by a human.
    const volume = FatSdVolume.from({ ...CARD, 'heliup/radio.json': '{ this is not json' });
    await expect(mountRadio({ volume, registry: await registry() })).rejects.toThrow();
  });

  it('records the Lua suite version against the radio', async () => {
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const store = await registry();
    const mount = await mountRadio({ volume, registry: store, newCardId: ids('sd-abc') });
    expect(store.getRadio(mount.radio.id).devices.sd?.version).toBe('2.2.1');
    expect(store.getRadio(mount.radio.id).devices.sd?.source).toBe('sd');
  });

  it('mounts a card with no suite at all, and says so', async () => {
    const volume = FatSdVolume.from(CARD);
    const lines: string[] = [];
    const mount = await mountRadio({
      volume,
      registry: await registry(),
      newCardId: ids('sd-abc'),
      onLog: (line) => lines.push(line),
    });
    expect(mount.suite.present).toBe(false);
    expect(lines.join('\n')).toMatch(/no Rotorflight Lua suite/);
  });

  it('names the radio from the board when the card says which', async () => {
    const volume = FatSdVolume.from({ ...CARD, ...SUITE });
    const mount = await mountRadio({
      volume,
      registry: await registry(),
      newCardId: ids('sd-abc'),
    });
    // tx16s is a flavour heliup has a name for; either way it must not be the
    // bare default.
    expect(mount.radio.name).not.toBe('Radio');
  });
});

describe('describeRadioMount', () => {
  it('distinguishes "no suite" from "suite heliup could not read"', async () => {
    // These are different facts and the difference decides the action. A card
    // whose version is unreadable shown as having none reads as "install it",
    // when the right move may be to find out why it cannot be read.
    const none = await mountRadio({
      volume: FatSdVolume.from(CARD),
      registry: await registry(),
      newCardId: ids('sd-1'),
    });
    expect(describeRadioMount(none)).toMatch(/no Lua suite/);

    const unreadable = await mountRadio({
      volume: FatSdVolume.from({ ...CARD, 'SCRIPTS/RF2/rf2.lua': 'no version constant here' }),
      registry: await registry(),
      newCardId: ids('sd-2'),
    });
    expect(describeRadioMount(unreadable)).toMatch(/version unknown/);
  });

  it('leads with the board and carries the EdgeTX version', async () => {
    const mount = await mountRadio({
      volume: FatSdVolume.from({ ...CARD, ...SUITE }),
      registry: await registry(),
      newCardId: ids('sd-abc'),
    });
    expect(describeRadioMount(mount)).toMatch(/EdgeTX 2\.10\.5/);
    expect(describeRadioMount(mount)).toMatch(/Lua suite 2\.2\.1/);
  });
});
