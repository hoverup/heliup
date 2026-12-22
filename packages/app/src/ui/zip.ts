// SPDX-License-Identifier: GPL-3.0-only

/**
 * Zero-dependency PKZIP archive builder using STORE (compression method 0)
 * and standard IEEE 802.3 CRC-32.
 */

import { crc32 } from '@heliup/core';

export { crc32 };

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
}

// Fixed valid DOS timestamp: 1980-01-01 00:00:00 (deterministic output).
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
// Version 2.0 needed to extract, UTF-8 filename flag (bit 11).
const VERSION = 20;
const FLAG_UTF8 = 0x0800;

const utf8 = new TextEncoder();

export function buildZip(files: readonly ZipEntryInput[]): Uint8Array {
  const prepared = files.map((file) => {
    const nameBytes = utf8.encode(file.name);
    const crc = crc32(file.data);
    return { nameBytes, data: file.data, crc };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const entry of prepared) {
    localSize += 30 + entry.nameBytes.length + entry.data.length;
    centralSize += 46 + entry.nameBytes.length;
  }
  const totalSize = localSize + centralSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  const offsets: number[] = [];
  let pos = 0;

  // Local file headers + payloads.
  for (const entry of prepared) {
    offsets.push(pos);
    view.setUint32(pos, 0x04034b50, true); // Local file header signature
    view.setUint16(pos + 4, VERSION, true); // Version needed to extract
    view.setUint16(pos + 6, FLAG_UTF8, true); // General purpose bit flag
    view.setUint16(pos + 8, 0, true); // Compression method: STORE
    view.setUint16(pos + 10, DOS_TIME, true);
    view.setUint16(pos + 12, DOS_DATE, true);
    view.setUint32(pos + 14, entry.crc, true);
    view.setUint32(pos + 18, entry.data.length, true); // Compressed size
    view.setUint32(pos + 22, entry.data.length, true); // Uncompressed size
    view.setUint16(pos + 26, entry.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true); // Extra field length
    pos += 30;
    out.set(entry.nameBytes, pos);
    pos += entry.nameBytes.length;
    out.set(entry.data, pos);
    pos += entry.data.length;
  }

  // Central directory headers.
  const centralOffset = pos;
  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i]!;
    view.setUint32(pos, 0x02014b50, true); // Central directory header signature
    view.setUint16(pos + 4, VERSION, true); // Version made by
    view.setUint16(pos + 6, VERSION, true); // Version needed to extract
    view.setUint16(pos + 8, FLAG_UTF8, true);
    view.setUint16(pos + 10, 0, true); // Compression method: STORE
    view.setUint16(pos + 12, DOS_TIME, true);
    view.setUint16(pos + 14, DOS_DATE, true);
    view.setUint32(pos + 16, entry.crc, true);
    view.setUint32(pos + 20, entry.data.length, true);
    view.setUint32(pos + 24, entry.data.length, true);
    view.setUint16(pos + 28, entry.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // Extra field length
    view.setUint16(pos + 32, 0, true); // File comment length
    view.setUint16(pos + 34, 0, true); // Disk number start
    view.setUint16(pos + 36, 0, true); // Internal file attributes
    view.setUint32(pos + 38, 0, true); // External file attributes
    view.setUint32(pos + 42, offsets[i]!, true); // Local header offset
    pos += 46;
    out.set(entry.nameBytes, pos);
    pos += entry.nameBytes.length;
  }

  // End of central directory record (EOCD).
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true); // Disk number
  view.setUint16(pos + 6, 0, true); // Disk with central directory
  view.setUint16(pos + 8, prepared.length, true); // Entries on this disk
  view.setUint16(pos + 10, prepared.length, true); // Total entries
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, centralOffset, true);
  view.setUint16(pos + 20, 0, true); // Comment length

  return out;
}
