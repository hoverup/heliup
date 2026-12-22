// SPDX-License-Identifier: GPL-3.0-only

/**
 * The step between "a Lua suite release ZIP" and "files `planLuaSync` can
 * place on a card".
 *
 * `planLuaSync` takes a {@link LuaSuiteArtifact} — a version label and a flat
 * list of `{path, data}`. The manifest pins the release as an `ArtifactRef`
 * with a SHA-256, and the release is a ZIP. Nothing joined the two, so a
 * `lua-suite` artifact entry was data nothing could consume. This is that
 * join, and it is deliberately the whole of it: no policy lives here.
 *
 * ## Why the paths come out unfiltered
 *
 * `rotorflight-lua-scripts-2.2.1.zip` and `-2.3.0.zip` were unpacked and
 * listed (2026-08-05): every one of their 176 and 205 entries sits inside the
 * suite's footprint — `SCRIPTS/RF2/`, `WIDGETS/RfTool/`, `WIDGETS/RfStats/`,
 * and the two named single files. Their paths are already relative to the SD
 * card root, so no prefix has to be stripped.
 *
 * A future release that adds something outside that footprint is therefore
 * evidence that heliup's model of the suite is out of date — and heliup's
 * footprint model is what drives DELETION, so being wrong about it is not a
 * cosmetic error. Such an entry is passed through rather than quietly
 * dropped, so `planLuaSync`'s existing refusal fires and names the path.
 * Filtering here would install a silently partial suite and leave the new
 * files looking `foreign` on the card forever.
 *
 * The version label likewise comes from the CALLER (the manifest pin), not
 * from the bytes: `planLuaSync` already compares the label against the
 * version constant inside the artifact and warns `artifact-marker-mismatch`
 * when they disagree, because upstream has shipped exactly that
 * (release/2.2.0-RC4 carried "2.2.0-RC3"). Reading the label out of the
 * artifact would make that check compare a value with itself.
 *
 * ## The reader
 *
 * Container parsing only — DEFLATE itself is the platform's
 * `DecompressionStream('deflate-raw')`, a WHATWG global in both hosts heliup
 * runs on (Chromium, and Node since 18), which is why this file adds no
 * dependency. It reads the CENTRAL DIRECTORY rather than scanning for local
 * headers: the central directory is the authority on what an archive
 * contains, it carries real sizes even for entries written with a streaming
 * data descriptor, and a local-header scan can be fooled by bytes inside a
 * stored entry. Every entry's CRC-32 and length are checked against it.
 *
 * Anything it cannot read exactly, it refuses: ZIP64, multi-disk, encryption,
 * compression methods other than STORE and DEFLATE, and names that are not
 * demonstrably decodable. A ZIP written for a pilot's SD card is not a place
 * to guess.
 */

import { canonicalPath } from './layout.js';
import type { LuaSuiteArtifact, LuaSuiteFile } from './types.js';

export class ZipError extends Error {
  constructor(detail: string) {
    super(`zip: ${detail}`);
    this.name = 'ZipError';
  }
}

/** One member of an archive, decompressed and checked. */
export interface ZipEntry {
  /** The name exactly as stored, '/'-separated. Directories keep their trailing '/'. */
  readonly name: string;
  /** True when the entry is a directory marker (zero-length, name ends in '/'). */
  readonly directory: boolean;
  readonly data: Uint8Array;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
/** A ZIP comment's length field is 16 bits, so the EOCD starts no further back than this. */
const MAX_COMMENT = 0xffff;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
/** General-purpose flag bit 0. */
const FLAG_ENCRYPTED = 0x0001;
/** General-purpose flag bit 11: the name is UTF-8 rather than CP437. */
const FLAG_UTF8_NAMES = 0x0800;
/** A 32-bit field of all ones is ZIP64's "look in the extra field" marker. */
const ZIP64_MARKER = 0xffffffff;

// ---------------------------------------------------------------------------
// CRC-32 (the ZIP variant: reflected, polynomial 0xEDB88320, pre/post inverted)
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | undefined;

function crc32Table(): Uint32Array {
  if (crcTable === undefined) {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    crcTable = table;
  }
  return crcTable;
}

export function crc32(bytes: Uint8Array): number {
  const table = crc32Table();
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (table[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Byte offset of the End Of Central Directory record. */
function findEocd(bytes: Uint8Array): number {
  if (bytes.length < EOCD_MIN_SIZE) throw new ZipError('too short to be an archive');
  const dv = view(bytes);
  const earliest = Math.max(0, bytes.length - EOCD_MIN_SIZE - MAX_COMMENT);
  for (let at = bytes.length - EOCD_MIN_SIZE; at >= earliest; at--) {
    if (dv.getUint32(at, true) !== EOCD_SIGNATURE) continue;
    // The comment length has to account for exactly the remaining bytes, or
    // this is the signature appearing inside somebody's data.
    if (dv.getUint16(at + 20, true) === bytes.length - at - EOCD_MIN_SIZE) return at;
  }
  throw new ZipError('no end-of-central-directory record found');
}

async function inflateRaw(compressed: Uint8Array, expectedLength: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ZipError(
      'this entry is DEFLATE-compressed and the host has no DecompressionStream to expand it',
    );
  }
  const stream = new DecompressionStream('deflate-raw');
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Start draining BEFORE writing: a stream applies backpressure, so a write
  // awaited with nothing reading can deadlock on an archive larger than the
  // internal queue. A Lua suite release is over a megabyte.
  const reader = stream.readable.getReader();
  const drained = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value !== undefined) {
        chunks.push(chunk.value);
        total += chunk.value.length;
      }
    }
  })();
  const writer = stream.writable.getWriter();
  await writer.write(compressed);
  await writer.close();
  await drained;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  if (out.length !== expectedLength) {
    throw new ZipError(
      `inflated to ${out.length} bytes where the directory says ${expectedLength}`,
    );
  }
  return out;
}

function decodeName(raw: Uint8Array, utf8Flag: boolean): string {
  if (!utf8Flag && raw.some((byte) => byte >= 0x80)) {
    // Without the UTF-8 flag the name is CP437, which heliup has no table
    // for. Guessing produces a path — the one thing that must not be guessed
    // by code that writes to a pilot's card.
    throw new ZipError('an entry name is not ASCII and is not flagged UTF-8; refusing to guess it');
  }
  return new TextDecoder('utf-8').decode(raw);
}

/**
 * Read every member of a ZIP archive, decompressed and CRC-checked.
 *
 * Refuses rather than approximates: see the file header for the list.
 */
export async function readZip(bytes: Uint8Array): Promise<ZipEntry[]> {
  const dv = view(bytes);
  const eocd = findEocd(bytes);
  if (dv.getUint16(eocd + 4, true) !== 0 || dv.getUint16(eocd + 6, true) !== 0) {
    throw new ZipError('multi-disk archives are not supported');
  }
  const count = dv.getUint16(eocd + 10, true);
  const directorySize = dv.getUint32(eocd + 12, true);
  const directoryOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || directorySize === ZIP64_MARKER || directoryOffset === ZIP64_MARKER) {
    throw new ZipError('ZIP64 archives are not supported');
  }
  if (directoryOffset + directorySize > bytes.length) {
    throw new ZipError('the central directory runs past the end of the file');
  }

  const entries: ZipEntry[] = [];
  let at = directoryOffset;
  for (let index = 0; index < count; index++) {
    if (at + 46 > bytes.length || dv.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      throw new ZipError(`central directory entry ${index} is malformed`);
    }
    const flags = dv.getUint16(at + 8, true);
    const method = dv.getUint16(at + 10, true);
    const expectedCrc = dv.getUint32(at + 16, true);
    const compressedSize = dv.getUint32(at + 20, true);
    const uncompressedSize = dv.getUint32(at + 24, true);
    const nameLength = dv.getUint16(at + 28, true);
    const extraLength = dv.getUint16(at + 30, true);
    const commentLength = dv.getUint16(at + 32, true);
    const localOffset = dv.getUint32(at + 42, true);
    if (at + 46 + nameLength + extraLength + commentLength > directoryOffset + directorySize) {
      throw new ZipError(`central directory entry ${index} runs past the directory`);
    }
    const name = decodeName(
      bytes.subarray(at + 46, at + 46 + nameLength),
      (flags & FLAG_UTF8_NAMES) !== 0,
    );

    if ((flags & FLAG_ENCRYPTED) !== 0) throw new ZipError(`"${name}" is encrypted`);
    if (
      compressedSize === ZIP64_MARKER ||
      uncompressedSize === ZIP64_MARKER ||
      localOffset === ZIP64_MARKER
    ) {
      throw new ZipError(`"${name}" uses ZIP64 fields, which are not supported`);
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipError(
        `"${name}" uses compression method ${method}; only store and deflate are read`,
      );
    }

    // The local header's name and extra fields are allowed to differ in
    // length from the central directory's, so the data offset has to be read
    // from the local header itself rather than assumed.
    if (localOffset + 30 > bytes.length || dv.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw new ZipError(`"${name}" has no local file header at the offset the directory gives`);
    }
    const localNameLength = dv.getUint16(localOffset + 26, true);
    const localExtraLength = dv.getUint16(localOffset + 28, true);
    const dataAt = localOffset + 30 + localNameLength + localExtraLength;
    if (dataAt + compressedSize > bytes.length) {
      throw new ZipError(`"${name}" runs past the end of the file`);
    }
    const raw = bytes.subarray(dataAt, dataAt + compressedSize);
    const data = method === METHOD_STORE ? raw.slice() : await inflateRaw(raw, uncompressedSize);
    if (data.length !== uncompressedSize) {
      throw new ZipError(
        `"${name}" is ${data.length} bytes where the directory says ${uncompressedSize}`,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new ZipError(
        `"${name}" fails its CRC-32 (directory says ${expectedCrc.toString(16)}, ` +
          `contents give ${actualCrc.toString(16)})`,
      );
    }

    entries.push({ name, directory: name.endsWith('/') && data.length === 0, data });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// The Lua suite adapter
// ---------------------------------------------------------------------------

export interface LuaSuiteArtifactOptions {
  /**
   * The version this artifact is LABELLED with — the manifest's pin, not
   * anything read out of the bytes. `planLuaSync` compares the two and warns
   * when they disagree; deriving it here would compare a value with itself.
   */
  readonly version: string;
}

/**
 * Turn a Rotorflight Lua suite release ZIP into the artifact `planLuaSync`
 * takes.
 *
 * Directory markers are dropped — they are archive bookkeeping, and a
 * zero-byte file named `SCRIPTS/RF2` on the card is not what they mean.
 * Everything else is passed through with its path canonicalised; see the file
 * header for why nothing is filtered out.
 */
export async function luaSuiteArtifactFromZip(
  bytes: Uint8Array,
  options: LuaSuiteArtifactOptions,
): Promise<LuaSuiteArtifact> {
  const entries = await readZip(bytes);
  const files: LuaSuiteFile[] = [];
  for (const entry of entries) {
    if (entry.directory) continue;
    // `canonicalPath` throws on '..', which is the Zip Slip defence, and
    // strips the trailing separator an archiver may have left on a name that
    // still carried data.
    const path = canonicalPath(entry.name);
    if (path === '') continue;
    files.push({ path, data: entry.data });
  }
  if (files.length === 0) throw new ZipError('the archive holds no files');
  return { version: options.version, files };
}
