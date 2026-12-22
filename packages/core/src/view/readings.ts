// SPDX-License-Identifier: GPL-3.0-only

/**
 * What a device READING looks like, for the two devices heliup reaches through
 * the flight controller.
 *
 * These are data shapes, not protocol. The bytes that produce them are decoded
 * by `@heliup/upstream` — the AM32 settings page and the CRSF DEVICE_INFO
 * frame, both transcribed from GPL projects and neither of them heliup's to
 * relicense — but the SHAPE of the answer is heliup's own, and it is what the
 * view models in this directory judge against a baseline. `@heliup/core` is
 * the bottom of the package graph, so the declarations live here and
 * `@heliup/upstream` imports and re-exports them: the parsers stay where the
 * transcription is, and the shape stays where the judging is.
 */

/**
 * The AM32 settings page decoded into named values.
 *
 * Deliberately open: which names are present depends on the layout revision
 * the ESC's page carries, and a page written by an older AM32 simply has fewer
 * of them.
 */
export type Am32Settings = Readonly<Record<string, number>>;

/** One ESC, as `parseAm32Settings` reports it. */
export interface Am32Info {
  /** Firmware version as "major.minor", e.g. "2.20". */
  readonly version: string;
  /** Firmware/target name read from the name block, e.g. "AM32_F051_16". */
  readonly name?: string;
  /** MCU family inferred from the device signature, e.g. "STM32F051". */
  readonly mcu?: string;
  readonly signature: number;
  /** Settings layout revision — the layout differs across AM32 generations. */
  readonly eepromLayout: number;
  readonly bootloaderRevision: number;
  /** True when the first byte is AM32's boot marker (0x01). */
  readonly bootloaderMarker: boolean;
  /** Decoded configuration; absent fields were not written by this layout. */
  readonly settings?: Am32Settings;
  /** The settings page verbatim — what a backup should keep. */
  readonly raw?: Uint8Array;
}

/**
 * DEVICE_INFO (0x29) payload, past the extended header.
 *
 * `deviceInformationPacket_t` in `crsf_protocol.h` is
 * `{uint32 serialNo; uint32 hardwareVer; uint32 softwareVer; uint8 fieldCnt;
 * uint8 parameterVersion;}` and `sendDeviceInformationPacket` writes the
 * NUL-terminated display name BEFORE it ("Packet starts with device name"),
 * with every 32-bit field byte-swapped through `htobe32`. CRSF is big-endian
 * on the wire; the TBS spec says so outright ("Endianness: Big endian (MSB)").
 */
export interface CrsfDeviceInfo {
  readonly displayName: string;
  readonly serialNumber: number;
  readonly hardwareVersion: number;
  readonly softwareVersion: number;
  /** Number of configurable parameters the device exposes. */
  readonly fieldCount: number;
  readonly parameterVersion: number;
}
