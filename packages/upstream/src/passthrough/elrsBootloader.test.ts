// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  ELRS_BOOTLOADER_BAUD,
  ELRS_CRSF_BAUD,
  ESP_ROM_TRAINING_SEQUENCE,
  ElrsUnboundImageError,
  ElrsWriteError,
  elrsBootloaderFrame,
  enterElrsBootloader,
  flashElrsReceiver,
  prepareElrsImage,
} from './elrs.js';
import { crc8Crsf } from './crsf.js';
import { MockCrsfDevice } from './mockDevices.js';
import { deriveElrsUid, readElrsOptions } from '../flash/elrsOptions.js';
import { findEspTargetNames } from '../flash/espImage.js';
import {
  MockFcDevice,
  MockSerialTransport,
  MspClient,
  bytesFromAscii,
} from '@heliup/core';

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');

describe('elrsBootloaderFrame', () => {
  it('produces the exact bytes upstream sends for an ESP8285', () => {
    // bootloader.get_init_seq('ESP82') in src/python/bootloader.py. This is
    // the value CLAUDE.md records as the replacement for the wrong constant;
    // pinning the literal here is the point of the test.
    expect(hex(elrsBootloaderFrame())).toBe('ec 09 32 62 6c 45 53 50 38 32 1a');
  });

  it('produces the keyless form when asked', () => {
    // INIT_SEQ alone: 0xEC, 0x04, 0x32, 'b', 'l', then the CRC.
    const frame = elrsBootloaderFrame('');
    expect(hex(frame)).toBe('ec 04 32 62 6c 0a');
  });

  it('puts the length and the CRC where CRSF wants them', () => {
    const frame = elrsBootloaderFrame();
    // Byte 1 is the frame length: everything after it, which for CRSF counts
    // the type, the payload and the CRC.
    expect(frame[1]).toBe(frame.length - 2);
    // The CRC covers from index 2 up to (not including) itself.
    expect(frame.at(-1)).toBe(crc8Crsf(frame, 2, frame.length - 1));
  });

  it('carries "bl" in the extended header slots', () => {
    const frame = elrsBootloaderFrame();
    expect(frame[0]).toBe(0xec); // CRSF_ADDRESS_CRSF_RECEIVER
    expect(frame[2]).toBe(0x32); // CRSF_FRAMETYPE_COMMAND
    expect(String.fromCharCode(frame[3]!, frame[4]!)).toBe('bl');
    expect(String.fromCharCode(...frame.subarray(5, 10))).toBe('ESP82');
  });
});

describe('baud constants', () => {
  it('speaks to the ROM loader at the CRSF rate, not at 115200', () => {
    // ExpressLRS drives the whole passthrough flash on ONE number:
    //   build_env_setup.py, espressif8266 / _BETAFLIGHTPASSTHROUGH:
    //     UPLOAD_SPEED=420000, and esptool gets "-b", "$UPLOAD_SPEED"
    //   BFinitPassthrough.init_passthrough() hands that same UPLOAD_SPEED to
    //     bf_passthrough_init()  -> `serialpassthrough <index> 420000`
    //     reset_to_bootloader()  -> opens the port at it, then writes the ROM
    //                               training pattern and the CRSF reboot frame
    //   BFinitPassthrough.main()'s own --baud default is 420000.
    // The only 115200 in that flow is the rate bf_passthrough_init() opens the
    // FC's CLI at. heliup shipped that as ELRS_BOOTLOADER_BAUD until
    // 2026-08-05; a flash at the wrong rate could not have worked at all.
    expect(ELRS_CRSF_BAUD).toBe(420000);
    expect(ELRS_BOOTLOADER_BAUD).toBe(420000);
    // Equal by construction: the UART is never reconfigured between the CRSF
    // frame and the ROM's auto-baud training pattern. Splitting them would be
    // a regression, not a refinement.
    expect(ELRS_BOOTLOADER_BAUD).toBe(ELRS_CRSF_BAUD);
  });
});

describe('ESP_ROM_TRAINING_SEQUENCE', () => {
  it('is the ROM auto-baud pattern, and must precede the reboot frame', () => {
    expect(ESP_ROM_TRAINING_SEQUENCE).toHaveLength(36);
    expect([...ESP_ROM_TRAINING_SEQUENCE.subarray(0, 4)]).toEqual([0x07, 0x07, 0x12, 0x20]);
    expect(ESP_ROM_TRAINING_SEQUENCE.subarray(4).every((byte) => byte === 0x55)).toBe(true);
  });
});

describe('prepareElrsImage / flash refusal', () => {
  const bare = (): Uint8Array => {
    // A minimal ESP8285 image: outer header says two segments, real header a
    // page in, one small segment.
    const inner = [0xe9, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 16, 0, 0, 0, ...new Array(16).fill(1)];
    const image = new Uint8Array(0x1000 + inner.length + 64);
    image.set([0xe9, 2, 0, 0, 0, 0, 0, 0]);
    image.set(inner, 0x1000);
    return image;
  };

  it('gives a release image this aircraft s binding', () => {
    const patched = prepareElrsImage({
      image: bare(),
      identity: { kind: 'phrase', phrase: 'example phrase ultra' },
      flashDiscriminator: 0x1234,
    });
    expect(readElrsOptions(patched)?.uid).toEqual([...deriveElrsUid('example phrase ultra')]);
    expect(readElrsOptions(patched)?.['flash-discriminator']).toBe(0x1234);
  });

  it('carries the outgoing firmware s other settings forward', () => {
    const patched = prepareElrsImage({
      image: bare(),
      identity: { kind: 'phrase', phrase: 'phrase' },
      previousOptions: { 'wifi-ssid': 'workshop', 'rcvr-uart-baud': 420000 },
      flashDiscriminator: 1,
    });
    expect(readElrsOptions(patched)?.['wifi-ssid']).toBe('workshop');
    expect(readElrsOptions(patched)?.['rcvr-uart-baud']).toBe(420000);
  });

  it('carries the prior target name into the image the receiver will check', () => {
    // Without this, a receiver still on a pre-unified vendor build answers
    // {"status": "mismatch"} to the WiFi upload and the operator has to go
    // through /forceupdate.
    const patched = prepareElrsImage({
      image: bare(),
      identity: { kind: 'phrase', phrase: 'phrase' },
      flashDiscriminator: 1,
      priorTargetName: 'BETAFPV_Nano_2400_RX',
    });
    expect(findEspTargetNames(patched)).toEqual(['BETAFPV_NANO_2400_RX']);
    // And nothing appears when the target has no prior name.
    const plain = prepareElrsImage({
      image: bare(),
      identity: { kind: 'phrase', phrase: 'phrase' },
      flashDiscriminator: 1,
    });
    expect(findEspTargetNames(plain)).toEqual([]);
  });

  it('writes NO uid for an update, so the stored binding survives', () => {
    // The whole reason heliup can flash a receiver over USB at all. The ESP8285
    // ROM cannot read flash, so heliup can never check a UID it might write
    // against the one the receiver actually has — and `CheckUpdateFlashedUid()`
    // commits whatever is in the block, because heliup mints a fresh
    // `flash-discriminator` every flash and that is what defeats its guard.
    // Writing no uid leaves `hasUID` false and the function returns before it
    // touches RX config storage. The bind survives whatever it is and however
    // it was made — phrase, bind button, or one heliup has never seen.
    const patched = prepareElrsImage({
      image: bare(),
      identity: { kind: 'keep' },
      flashDiscriminator: 0x99,
    });
    const options = readElrsOptions(patched);
    expect(options).toBeDefined();
    // Absent, not null and not zeroed: the receiver's parser tests for the KEY.
    expect(options).not.toHaveProperty('uid');
    // …and the block is still well-formed and still fresh, which it must be —
    // a PRESENT but unparseable block makes `options_LoadFromFlashOrFile`
    // return before it reads LittleFS, and the receiver boots with nothing.
    expect(options?.['flash-discriminator']).toBe(0x99);
  });

  it('strips a uid carried in from the OUTGOING image when keeping the bind', () => {
    // `previousOptions` is read off the image being replaced, not off the
    // receiver's config storage — it is whatever the last flash asserted.
    // Spreading it would turn "keep whatever this receiver is bound to" into
    // "re-assert what some earlier image claimed", silently.
    const patched = prepareElrsImage({
      image: bare(),
      identity: { kind: 'keep' },
      previousOptions: { uid: [1, 2, 3, 4, 5, 6], 'wifi-ssid': 'workshop' },
      flashDiscriminator: 1,
    });
    const options = readElrsOptions(patched);
    expect(options).not.toHaveProperty('uid');
    // Everything that is NOT the binding still carries across.
    expect(options?.['wifi-ssid']).toBe('workshop');
  });

  it('refuses an empty bind phrase rather than binding to the hash of nothing', () => {
    // `deriveElrsUid('')` returns a perfectly valid MD5 of the empty wrapper.
    // A caller that passed '' meant `keep` and did not say so.
    expect(() =>
      prepareElrsImage({
        image: bare(),
        identity: { kind: 'phrase', phrase: '' },
        flashDiscriminator: 1,
      }),
    ).toThrow(ElrsUnboundImageError);
  });

  it('refuses to flash a bare release image, before touching the link', async () => {
    const [host, device] = MockSerialTransport.pair();
    const fc = new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    await expect(flashElrsReceiver(host, bare())).rejects.toBeInstanceOf(
      ElrsUnboundImageError,
    );
    // The refusal has to land BEFORE passthrough is entered: once it is, the
    // FC will not speak MSP again until it reboots, so refusing afterwards
    // costs the operator a replug for nothing.
    expect(fc.inPassthrough).toBe(false);
  });

  it('ACCEPTS heliup s own recommended image, which carries no uid', async () => {
    // The refusal this test exists to prevent. `{kind:'keep'}` strips the uid
    // deliberately — that is what makes an update leave the receiver's stored
    // binding alone — and the guard demanded one, so heliup refused the exact
    // image it recommends. It got past code review because the guard predates
    // the finding that no-uid is the SAFE case, not the unbound one.
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const keep = prepareElrsImage({
      image: bare(),
      identity: { kind: 'keep' },
      flashDiscriminator: 0x99,
    });
    const error = await flashElrsReceiver(host, keep, {
      skipTraining: true,
      bootDelayMs: 1,
      syncAttempts: 3,
      syncTimeoutMs: 100,
      cli: { timeoutMs: 200, settleMs: 10 },
    }).catch((thrown: unknown) => thrown);
    // It must get PAST the guard. What it fails on afterwards is the absent
    // ESP loader in this fixture, which is a different error entirely.
    expect(error).not.toBeInstanceOf(ElrsUnboundImageError);
  });

  it('lets a caller flash unbound on purpose', async () => {
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    // Deliberately unbound: it must get past the guard and reach the ESP
    // loader, which is not present in this fixture — so the failure it gives
    // is a sync timeout, not a refusal.
    const error = await flashElrsReceiver(host, bare(), {
      allowUnbound: true,
      skipTraining: true,
      bootDelayMs: 1,
      syncAttempts: 3,
      syncTimeoutMs: 100,
    }).catch((thrown: unknown) => thrown);
    // A sync that never answers is BEFORE FLASH_BEGIN — the step that erases —
    // so the error says nothing was erased.
    expect(error).toBeInstanceOf(ElrsWriteError);
    expect((error as ElrsWriteError).erased).toBe(false);
    expect((error as Error).message).toContain('sync');
    expect(error).not.toBeInstanceOf(ElrsUnboundImageError);
  });
});

describe('target readback', () => {
  it('reports the target the receiver announces on its way down', async () => {
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    // The receiver prints its target and reboots. Upstream reads exactly one
    // line here and compares it with the firmware about to be written — which
    // is why heliup does not have to ask the operator what hardware they own.
    device.onData((chunk) => {
      if (chunk[0] === 0xec) void device.write(bytesFromAscii('BETAFPV_2400_RX\r\n'));
    });
    const entry = await enterElrsBootloader(msp, host, {
      skipTraining: true,
      bootDelayMs: 400,
    });
    expect(entry.target).toBe('BETAFPV_2400_RX');
  });

  it('treats a silent receiver as unknown rather than as a failure', async () => {
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    // Upstream's own comment for this case is "Cannot detect RX target,
    // blindly flashing!" — a quiet receiver is still flashable.
    const entry = await enterElrsBootloader(msp, host, { skipTraining: true, bootDelayMs: 50 });
    expect(entry.target).toBeUndefined();
  });
});
