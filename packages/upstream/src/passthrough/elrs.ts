// SPDX-License-Identifier: GPL-3.0-only

import {
  MspClient,
  SERIAL_FUNCTION,
  enterSerialPassthrough,
  sleep as wait,
  type CliSessionOptions,
  type SerialTransport,
} from '@heliup/core';
import {
  ELRS_UID_LENGTH,
  appendElrsOptions,
  carryElrsOptions,
  deriveElrsUid,
  readElrsOptions,
  type ElrsOptions,
} from '../flash/elrsOptions.js';
import { crc8Crsf } from './crsf.js';
import { EspLoader } from './esp.js';
import { enterElrsPassthroughViaCli } from './elrsProbe.js';
import { SERIAL_PASSTHROUGH_SETTLE_MS } from './scan.js';

/**
 * Flashing an ExpressLRS receiver through the FC:
 *
 *   1. MSP_SET_PASSTHROUGH bridges the UART the receiver is wired to.
 *   2. A magic sequence on that link asks the running ELRS firmware to
 *      reboot into its ESP8285 ROM bootloader.
 *   3. From there it is plain esptool ({@link EspLoader}).
 *
 * Step 2 is the one piece heliup cannot derive from a protocol spec — it is an
 * ExpressLRS convention, and heliup's first guess at it was wrong. It is now
 * {@link elrsBootloaderFrame}, transcribed from `src/python/bootloader.py` and
 * verified byte for byte against that module's own output. The receiver
 * announces its target on the way down, which is what makes the flash safe
 * without asking the operator which hardware they own.
 *
 * Still unproven on hardware: no receiver has been written by this path. The
 * read-only detection route (`scanElrsViaCli`) is the confirmed one.
 */

/**
 * The ESP ROM loader's auto-baud training pattern.
 *
 * `reset_to_bootloader()` writes this BEFORE the reboot command, with the
 * comment: "this is the training sequ for the ROM bootloader, we send it here
 * so it doesn't auto-neg to the wrong baudrate by the BootloaderInitSeq that
 * we send to reset ELRS". Order matters — send the CRSF frame first and the
 * ROM can latch onto its bit pattern instead.
 *
 * It is the same bytes as the SYNC command payload, sent raw rather than SLIP
 * framed, because nothing is listening for a command yet.
 */
export const ESP_ROM_TRAINING_SEQUENCE = Uint8Array.from([
  0x07, 0x07, 0x12, 0x20,
  ...new Array<number>(32).fill(0x55),
]);

/** The chip-type key upstream sends for an ESP8285 receiver. */
export const ELRS_CHIP_TYPE_ESP82 = 'ESP82';

/**
 * Build the CRSF COMMAND frame that reboots a running receiver into its ROM
 * bootloader.
 *
 * From `src/python/bootloader.py`:
 *
 *     INIT_SEQ = [0xEC, 0x04, 0x32, ord('b'), ord('l')]
 *     payload += key; payload[1] += len(key)
 *     payload += [calc_crc8(payload[2:])]     # poly 0xD5
 *
 * so with the default key the wire bytes are
 * `EC 09 32 62 6C 45 53 50 38 32 1A`. The CRC covers everything from index 2
 * — type and payload, not the address or the length — which is ordinary CRSF;
 * what is not ordinary is that 'b' and 'l' occupy the extended header's
 * destination and origin slots, which is why the receiver matches this frame
 * before normal routing.
 */
export function elrsBootloaderFrame(key: string = ELRS_CHIP_TYPE_ESP82): Uint8Array {
  const keyBytes = [...key].map((character) => character.charCodeAt(0));
  const payload = [0xec, 0x04 + keyBytes.length, 0x32, 0x62, 0x6c, ...keyBytes];
  const frame = Uint8Array.from([...payload, 0]);
  frame[frame.length - 1] = crc8Crsf(frame, 2, frame.length - 1);
  return frame;
}

/**
 * No longer thrown: there IS a verified sequence now
 * ({@link elrsBootloaderFrame}). Retained so a caller that still catches it
 * keeps compiling, and as the anchor for the story of why the default used to
 * be a refusal.
 */
export class ElrsBootloaderSequenceError extends Error {
  constructor() {
    super(
      'no verified ELRS bootloader sequence — the shipped ' +
        'ELRS_BOOTLOADER_SEQUENCE is known wrong; use elrsBootloaderFrame().',
    );
    this.name = 'ElrsBootloaderSequenceError';
  }
}

/**
 * The rate everything on this route runs at.
 *
 * `CRSF_BAUDRATE` in both firmwares (rotorflight `src/main/rx/crsf_protocol.h`,
 * ExpressLRS `src/include/crsf_protocol.h`) — and, more to the point here, the
 * number `serialpassthrough <id> <baud>` is given, which is what
 * `cliSerialPassthrough` (`rotorflight-firmware src/main/cli/cli.c`) feeds to
 * `serialSetBaudRate()` on the already-open receiver UART.
 */
export const ELRS_CRSF_BAUD = 420000;

/**
 * The rate the ESP8285 ROM loader is spoken to over FC passthrough. **420000,
 * not 115200** — corrected 2026-08-05.
 *
 * The whole passthrough flash flow upstream runs on ONE number, and this is it:
 *
 *   - `src/python/build_env_setup.py`, the `espressif8266` /
 *     `_BETAFLIGHTPASSTHROUGH` branch, sets `UPLOAD_SPEED=420000` and gives
 *     esptool `"-b", "$UPLOAD_SPEED"`.
 *   - `src/python/BFinitPassthrough.py: init_passthrough()` passes that same
 *     `env['UPLOAD_SPEED']` to `bf_passthrough_init()` — which sends
 *     `serialpassthrough <index> <requestedBaudrate>`, setting the FC↔RX UART
 *     to it — and then to `reset_to_bootloader()`, which OPENS THE PORT AT IT
 *     before writing the training pattern and the CRSF reboot frame.
 *   - `BFinitPassthrough.main()`'s own `--baud` default is 420000 too.
 *
 * The only 115200 anywhere in that flow is `bf_passthrough_init()`'s
 * `serial.Serial(port=port, baudrate=115200, …)` — the rate it opens the FC's
 * **CLI** at before passthrough begins, which on a USB CDC link the hardware
 * ignores. heliup shipped that number as the bootloader baud until 2026-08-05.
 * It is not a directly-wired ESP's rate either: the `_UART` env in the same
 * file uses 460800.
 *
 * Equal to {@link ELRS_CRSF_BAUD} by construction, not by coincidence — the
 * UART is never reconfigured between the CRSF frame and the ROM's auto-baud
 * training pattern, which is exactly why upstream can send both on one link.
 * `elrsBootloader.test.ts` pins them together so a future edit cannot split
 * them by accident.
 */
export const ELRS_BOOTLOADER_BAUD = ELRS_CRSF_BAUD;

export interface ElrsBootloaderRequestOptions {
  /**
   * Override the reboot frame. Defaults to {@link elrsBootloaderFrame}, which
   * is now the verified one — this stays only so a future chip type can be
   * passed without a code change.
   */
  readonly bootloaderSequence?: Uint8Array;
  /**
   * Quiet time between the training pattern and the reboot frame. Upstream's
   * `reset_to_bootloader()` sleeps 0.2 s here.
   */
  readonly trainingSettleMs?: number;
  /** Settle time after the reboot request before the ROM loader answers. */
  readonly bootDelayMs?: number;
  /** Skip the ROM auto-baud training pattern (for tests). */
  readonly skipTraining?: boolean;
  readonly onLog?: (message: string) => void;
}

export interface ElrsPassthroughOptions extends ElrsBootloaderRequestOptions {
  /** Serial function whose UART carries the receiver. */
  readonly functionId?: number;
  /** Explicit port identifier, when the function lookup is not wanted. */
  readonly portId?: number;
}

/**
 * Ask the receiver to enter its bootloader over an ALREADY-RAW link.
 *
 * Split out of {@link enterElrsBootloader} so the CLI passthrough route can
 * send the identical bytes in the identical order. That matters more than
 * ordinary code sharing does: the order is the part heliup got wrong before,
 * and two copies of it is two chances to get it wrong again.
 *
 * Order is load bearing, from `reset_to_bootloader()`
 * (`ExpressLRS/src/python/BFinitPassthrough.py`): the ROM auto-baud training
 * pattern goes FIRST, then `time.sleep(0.2)`, then the CRSF reboot frame, then
 * one line is read back. Send the frame first and the ROM can auto-negotiate
 * onto its bit pattern instead of the real baud rate.
 *
 * SIDE EFFECT, and it is the whole point of the function: a receiver that
 * hears the frame calls `reset_into_bootloader()` (`src/src/rx_main.cpp`),
 * which on an ESP8285 is `ESP.rebootIntoUartDownloadMode()`. It stays in the
 * ROM loader until it is power-cycled — it does not time out back into the
 * firmware.
 */
export async function requestElrsBootloader(
  transport: SerialTransport,
  options: ElrsBootloaderRequestOptions = {},
): Promise<ElrsBootloaderEntry> {
  if (options.skipTraining !== true) {
    options.onLog?.('sending the ESP ROM auto-baud training pattern');
    await transport.write(ESP_ROM_TRAINING_SEQUENCE);
    await delay(options.trainingSettleMs ?? ELRS_TRAINING_SETTLE_MS);
  }
  const frame = options.bootloaderSequence ?? elrsBootloaderFrame();
  options.onLog?.(
    `asking the receiver to reboot into its bootloader (${[...frame]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ')})`,
  );
  // Listen from BEFORE the write: the receiver prints its target and reboots
  // immediately, so a listener attached afterwards can miss the whole line.
  const announced = captureLine(transport, options.bootDelayMs ?? 500);
  await transport.write(frame);
  const target = await announced;
  if (target !== undefined) options.onLog?.(`receiver reports target ${target}`);
  return { ...(target !== undefined ? { target } : {}) };
}

/** Upstream's `time.sleep(0.2)` between the training pattern and the frame. */
export const ELRS_TRAINING_SETTLE_MS = 200;

/**
 * Put the FC into serial passthrough and ask the receiver to enter its
 * bootloader. Leaves the MSP client detached — the link is raw afterwards.
 *
 * NOTE the MSP route can WRITE to a CRSF receiver but can never HEAR it (see
 * CLAUDE.md and `scanElrsViaCli`), so the target-name readback below is
 * expected to come back empty here. The CLI route is the one that can listen.
 */
export async function enterElrsBootloader(
  client: MspClient,
  transport: SerialTransport,
  options: ElrsPassthroughOptions = {},
): Promise<ElrsBootloaderEntry> {
  await enterSerialPassthrough(client, {
    ...(options.portId !== undefined ? { portId: options.portId } : {}),
    functionId: options.functionId ?? SERIAL_FUNCTION.RX_SERIAL,
  });
  client.detach(); // the FC is a bridge now; MSP framing no longer applies
  return requestElrsBootloader(transport, options);
}

/**
 * Collect one line of ASCII from a raw link, giving up after `ms`.
 *
 * `reset_to_bootloader()` does `rl.read_line()` here: the running ELRS
 * firmware prints its own target name before jumping to the ROM loader, and
 * upstream compares it against the firmware about to be flashed. That readback
 * is the reason heliup does not have to ask the operator which target they
 * have — the device says so.
 *
 * Absence is not an error. Upstream's own comment is "Cannot detect RX target,
 * blindly flashing!" — a receiver that stays quiet is still flashable, and the
 * ROM loader is the next thing to speak either way.
 */
function captureLine(transport: SerialTransport, ms: number): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    let text = '';
    const stop = transport.onData((chunk) => {
      for (const byte of chunk) {
        if (byte === 0x0a || byte === 0x0d) {
          if (text.trim() !== '') {
            stop();
            clearTimeout(timer);
            resolve(text.trim().toUpperCase());
            return;
          }
          continue;
        }
        // Printable ASCII only; the ROM loader's SLIP frames start arriving on
        // this same link and must not be mistaken for a target name.
        if (byte >= 0x20 && byte < 0x7f) text += String.fromCharCode(byte);
      }
    });
    const timer = setTimeout(() => {
      stop();
      resolve(text.trim() === '' ? undefined : text.trim().toUpperCase());
    }, ms);
  });
}

export interface ElrsBootloaderEntry {
  /** The target the receiver announced, when it announced one. */
  readonly target?: string;
}

const delay = wait;

export interface ElrsFlashOptions extends ElrsPassthroughOptions {
  readonly offset?: number;
  readonly onProgress?: (written: number, total: number) => void;
  /**
   * Flash an image with no options block at all. Refused by default — see
   * {@link ElrsUnboundImageError}. NOT about the `uid`: an image with a
   * well-formed block and no uid is heliup's own default for an update.
   */
  readonly allowUnbound?: boolean;
  /** CLI session settings — this route hands the UART over through the CLI. */
  readonly cli?: CliSessionOptions;
  /** Rate for `serialpassthrough`. Defaults to {@link ELRS_BOOTLOADER_BAUD}. */
  readonly baud?: number;
  /** Settle after passthrough, before the ROM is spoken to. */
  readonly settleMs?: number;
  /** Handshake budget; defaults to {@link ELRS_SYNC_ATTEMPTS} × {@link ELRS_SYNC_TIMEOUT_MS}. */
  readonly syncAttempts?: number;
  readonly syncTimeoutMs?: number;
}

/**
 * Thrown when the image about to be written has no `uid` in its options block.
 *
 * A unified binary straight from an ExpressLRS release has no options at all,
 * and writing one leaves the receiver unable to answer the handset it was
 * bound to. Worse, whether the PREVIOUS block survives depends on whether the
 * new image is longer or shorter than the old one, and a block left
 * half-overwritten makes the receiver's own loader bail out before it reads
 * the LittleFS copy — so it comes up with no options at all.
 *
 * `prepareElrsImage` is how an image gets a binding.
 */
export class ElrsUnboundImageError extends Error {
  constructor(detail: string) {
    super(
      `refusing to flash a receiver image with no binding: ${detail}. ` +
        'Patch it with prepareElrsImage() first, or pass allowUnbound to flash ' +
        'it anyway and re-bind the receiver by hand afterwards.',
    );
    this.name = 'ElrsUnboundImageError';
  }
}

/**
 * What this flash should do to the receiver's BINDING — stated, never inferred.
 *
 * A discriminated union rather than an optional `bindPhrase`, because the two
 * outcomes are not degrees of the same thing and the difference is a helicopter
 * that answers its handset or does not. With an optional field, forgetting it
 * and meaning it look identical at the call site.
 *
 *   - `keep` writes NO `uid` into the options block. `hasUID` is false,
 *     `CheckUpdateFlashedUid()` returns before touching RX config storage, and
 *     whatever the receiver is bound to survives — a phrase bind, a button
 *     bind, or a bind heliup has never seen. **This is the right choice for an
 *     UPDATE**, and it is the only one that is safe over USB, because the
 *     ESP8285 ROM cannot read flash and so heliup cannot check any UID it might
 *     write against the one the receiver actually has.
 *   - `phrase` re-binds: heliup derives the UID and the receiver adopts it on
 *     the next boot. Correct only when the operator is deliberately (re)binding
 *     and is certain of the phrase. A wrong phrase here does not fail — it
 *     replaces a working binding.
 *   - `uid` is the same act with the bytes supplied directly.
 */
export type ElrsIdentityChoice =
  | { readonly kind: 'keep' }
  | { readonly kind: 'phrase'; readonly phrase: string }
  | { readonly kind: 'uid'; readonly uid: Uint8Array };

export interface PrepareElrsImageInput {
  /** A unified binary straight from an ExpressLRS release. */
  readonly image: Uint8Array;
  /**
   * What to do about the binding. Required: there is no safe default that
   * suits both an update and a re-bind, so the caller says which this is.
   */
  readonly identity: ElrsIdentityChoice;
  /** Options read off the outgoing firmware, to carry forward. */
  readonly previousOptions?: ElrsOptions;
  /**
   * A fresh random 32-bit id. Supplied by the caller rather than generated
   * here so core stays free of host crypto — and so tests are deterministic.
   */
  readonly flashDiscriminator: number;
  readonly productName?: string;
  readonly luaName?: string;
  readonly layout?: string;
  /**
   * `prior_target_name` from this receiver's `targets.json` entry. Pass it
   * whenever the entry has one — see {@link appendElrsOptions}. Without it a
   * receiver still running a pre-unified vendor build reports a target mismatch
   * on the WiFi route and the operator has to confirm through `/forceupdate`.
   */
  readonly priorTargetName?: string;
}

/**
 * Turn a release image into one that belongs to this aircraft.
 *
 * The step the ELRS Configurator performs and heliup used to have no answer
 * for. Everything the receiver needs is written into the block appended after
 * the firmware; the identity comes from the bind phrase because the ESP8285
 * ROM loader cannot read the old one back (`read_flash_slow` is
 * `NotImplementedInROMError` outside ESP32).
 *
 * **A `uid` IN THIS BLOCK OVERWRITES THE RECEIVER'S STORED BINDING.** It is not
 * merely a fallback for a receiver that has none. `RxConfig::Load()`
 * (`ExpressLRS/src/lib/CONFIG/config.cpp`) calls `CheckUpdateFlashedUid()`,
 * which is:
 *
 *     if (!firmwareOptions.hasUID) return;
 *     if (!skipDescrimCheck &&
 *         m_config.flash_discriminator == firmwareOptions.flash_discriminator) return;
 *     SetUID(firmwareOptions.uid);
 *     m_config.flash_discriminator = firmwareOptions.flash_discriminator;
 *     ...
 *     Commit();
 *
 * A fresh `flash-discriminator` — which heliup mints on every flash, and must —
 * guarantees that second test fails, so a flashed UID is written into RX config
 * storage on the next boot. A correct phrase writes back the UID already there;
 * a wrong one replaces a working binding and the aircraft answers nobody.
 *
 * **So heliup's default is to write no UID at all** — `{ kind: 'keep' }`, the
 * first line of {@link ElrsIdentityChoice}. `hasUID` is false, the function
 * above returns immediately, and the binding survives whatever it is and
 * however it was made. An update does not need to assert an identity, so it
 * does not.
 *
 * This is what makes the USB route safe without the WiFi route's `GET /config`.
 * That endpoint returns the live `UID` (`devWIFI.cpp` —
 * `copyArray(UID, UID_LEN, uid)`), which would let heliup check a phrase before
 * writing it; over USB the ESP8285 ROM cannot read flash, so no such check is
 * possible and a wrong phrase would be written silently. The answer is not to
 * check more carefully — it is to not write the field.
 */
export function prepareElrsImage(input: PrepareElrsImageInput): Uint8Array {
  const identity = input.identity;
  let uid: Uint8Array | undefined;
  switch (identity.kind) {
    case 'keep':
      uid = undefined;
      break;
    case 'phrase':
      if (identity.phrase === '') {
        // `deriveElrsUid('')` would produce a perfectly valid MD5 of the empty
        // wrapper and bind the receiver to it. An empty phrase is a caller that
        // meant `keep` and did not say so.
        throw new ElrsUnboundImageError('the bind phrase is empty');
      }
      uid = deriveElrsUid(identity.phrase);
      break;
    case 'uid':
      uid = identity.uid;
      break;
  }
  return appendElrsOptions({
    image: input.image,
    options: carryElrsOptions({
      ...(input.previousOptions !== undefined ? { previous: input.previousOptions } : {}),
      ...(uid !== undefined ? { uid } : {}),
      flashDiscriminator: input.flashDiscriminator,
    }),
    ...(input.productName !== undefined ? { productName: input.productName } : {}),
    ...(input.luaName !== undefined ? { luaName: input.luaName } : {}),
    ...(input.layout !== undefined ? { layout: input.layout } : {}),
    ...(input.priorTargetName !== undefined ? { priorTargetName: input.priorTargetName } : {}),
  });
}

/**
 * Full receiver flash over passthrough. The caller supplies a verified
 * image (same artifact chain as the FC: manifest hash → vendored file →
 * re-verified in the browser) that has been through
 * {@link prepareElrsImage}.
 */
export async function flashElrsReceiver(
  transport: SerialTransport,
  image: Uint8Array,
  options: ElrsFlashOptions = {},
): Promise<void> {
  if (options.allowUnbound !== true) assertElrsImageConfigured(image);
  // THE CLI ROUTE, not MSP. `enterElrsBootloader` hands the UART over with
  // `MSP_SET_PASSTHROUGH`, which can write to a CRSF receiver and can never
  // hear it — and `EspLoader.sync()` has to hear. See CLAUDE.md.
  await enterElrsPassthroughViaCli(
    transport,
    {
      ...(options.cli !== undefined ? { cli: options.cli } : {}),
      baud: options.baud ?? ELRS_BOOTLOADER_BAUD,
    },
    options.onLog ?? ((): void => undefined),
  );
  await wait(options.settleMs ?? SERIAL_PASSTHROUGH_SETTLE_MS);
  await flashElrsOverRawLink(transport, image, options);
}

/**
 * The write itself, over a link that is ALREADY a raw bridge to the receiver at
 * {@link ELRS_BOOTLOADER_BAUD}: reboot it into the ROM loader, sync, write.
 *
 * Split out of {@link flashElrsReceiver} so a caller that has just READ the
 * receiver over the same passthrough (to choose its target) can flash without
 * a second passthrough — which would cost a second replug, because
 * `serialPassthrough` has no exit. One copy of the sequence, two entry points.
 */
export async function flashElrsOverRawLink(
  transport: SerialTransport,
  image: Uint8Array,
  options: ElrsFlashOptions = {},
): Promise<ElrsWriteOutcome> {
  if (options.allowUnbound !== true) assertElrsImageConfigured(image);
  const log = options.onLog ?? ((): void => undefined);
  let erasing = false;
  await requestElrsBootloader(transport, options);
  const loader = new EspLoader(transport);
  loader.attach();
  try {
    try {
      // esptool's connect keeps trying for several seconds (7 connect attempts
      // of repeated SYNCs); heliup gave up after 7 × 500 ms and a real
      // ESP8285 that had just rebooted into its loader did not answer in time
      // (bench, 2026-12-19). ~10 s here; a sync writes nothing.
      await loader.sync(
        options.syncAttempts ?? ELRS_SYNC_ATTEMPTS,
        options.syncTimeoutMs ?? ELRS_SYNC_TIMEOUT_MS,
      );
      // FLASH_BEGIN erases up front on the ROM: from here the receiver's
      // application may be gone, so a failure is no longer "nothing written".
      erasing = true;
      await loader.writeImage(image, {
        offset: options.offset ?? 0,
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      });
    } catch (error) {
      throw new ElrsWriteError(error instanceof Error ? error.message : String(error), erasing);
    }
    // LAST, and NON-FATAL — the AM32 reset lesson again (CLAUDE.md): by now
    // every block is written and acknowledged, so a refusal to leave the loader
    // means a good image that needs a power cycle, not a failed flash.
    try {
      await loader.runUserCode();
      log('left the ROM loader; the receiver is starting the new firmware');
      return { ran: true };
    } catch (error) {
      log(
        `the image is written, but the ROM loader would not hand over (${
          error instanceof Error ? error.message : String(error)
        }) — a power cycle starts it`,
      );
      return { ran: false };
    }
  } finally {
    loader.detach();
  }
}

/** Handshake budget after the reboot frame: ~10 s, esptool's order of magnitude. */
export const ELRS_SYNC_ATTEMPTS = 30;
export const ELRS_SYNC_TIMEOUT_MS = 330;

export interface ElrsWriteOutcome {
  /** True when the ROM loader handed over to the new firmware without a power cycle. */
  readonly ran: boolean;
}

/**
 * The write failed. `erased` says whether it got as far as FLASH_BEGIN — which
 * erases up front — so the caller can tell "nothing written, retry" from "the
 * application may be gone".
 */
export class ElrsWriteError extends Error {
  constructor(
    detail: string,
    readonly erased: boolean,
  ) {
    super(detail);
    this.name = 'ElrsWriteError';
  }
}

/** Refuse an image whose options block is absent or malformed — see the comments inside. */
export function assertElrsImageConfigured(image: Uint8Array): void {
  {
    // Check BEFORE the link is handed away: once passthrough starts, the FC
    // will not speak MSP again until it reboots, so a refusal here costs the
    // operator nothing and a refusal later costs them a replug.
    //
    // The check is for an options BLOCK, not for a `uid`. It used to demand a
    // uid, on the belief that an image without one leaves the receiver
    // unbound — which is backwards. No uid means `firmwareOptions.hasUID` is
    // false, so `CheckUpdateFlashedUid()` returns before touching RX config
    // storage and the STORED BINDING SURVIVES. That is heliup's default for an
    // update (`ElrsIdentityChoice` `{kind:'keep'}`), so this guard was
    // rejecting the very image heliup recommends.
    //
    // What remains genuinely dangerous is a block that is ABSENT or unparseable:
    // `options_LoadFromFlashOrFile` returns before it reads LittleFS when one
    // is present and bad, and the receiver boots with no options at all.
    const carried = readElrsOptions(image);
    if (carried === undefined) {
      throw new ElrsUnboundImageError('the image carries no options block at all');
    }
    if (carried.uid !== undefined && carried.uid.length !== ELRS_UID_LENGTH) {
      // Present but the wrong length is corrupt, not deliberate.
      throw new ElrsUnboundImageError(
        `the image's options block has a ${carried.uid.length}-byte uid; a uid is ${ELRS_UID_LENGTH} bytes`,
      );
    }
  }
}
