// SPDX-License-Identifier: GPL-3.0-only
/*
 * Emit the exact (address, bytes) stream heliup would put on the wire for one
 * ESC flash, by driving the REAL flashAm32 against a recording client.
 *
 * Nothing here reimplements heliup's addressing — that is the whole point.
 * The ops that come out are whatever flashAm32 decided to send.
 */
import { writeFileSync } from 'node:fs';
import { AM32_MCU_VARIANTS, flashAm32 } from '../../packages/upstream/dist/index.js';

const F051 = AM32_MCU_VARIANTS[0x1f06];
const MCU_FLASH_START = 0x08000000;

const imageBytes = Number(process.argv[2] ?? 27648);
const outPath = process.argv[3] ?? 'ops.bin';
// 'legacy' reproduces the erase/write loop heliup shipped BEFORE planAm32Flash
// existed — no end bound. Running it through AM32's own flash routine is how
// the guard earns its place.
const mode = process.argv[4] ?? 'heliup';

const image = Uint8Array.from({ length: imageBytes }, (_, i) => (i * 11) & 0xff);

const ops = [];
const client = {
  async initFlash() {
    // [sigLo, sigHi, bootloaderInput, interfaceMode] — STM32F051.
    return Uint8Array.of(0x06, 0x1f, 0x35, 0x01);
  },
  async readFlash(address, length) {
    return new Uint8Array(length).fill(0);
  },
  async pageErase(address) {
    ops.push({ kind: 'erase', address });
  },
  async writeFlash(address, data) {
    ops.push({ kind: 'write', address, data: Uint8Array.from(data) });
  },
  async resetDevice() {},
};

try {
if (mode === 'legacy') {
  const start = F051.firmwareStart;
  const end = start + image.length;
  for (let page = start; page < end; page += F051.pageSize) ops.push({ kind: 'erase', address: page });
  for (let off = 0; off < image.length; off += 256) {
    ops.push({ kind: 'write', address: start + off, data: image.subarray(off, Math.min(off + 256, image.length)) });
  }
} else {
  await flashAm32(client, 0, image, { skipSettingsCheck: true });
}
} catch (error) {
  console.log(`REFUSED by heliup: ${error.message}`);
  process.exit(3);
}

// The op stream the C model consumes: u32 address, u32 length, body.
// Erases are emitted with a zero-length body so the model sees them exactly as
// the ESC would — and does nothing with them, because CMD_ERASE_FLASH is a
// no-op on ARM parts. That is the behaviour under test.
const chunks = [];
let writeBytes = 0;
for (const op of ops) {
  const header = new ArrayBuffer(8);
  const view = new DataView(header);
  const body = op.kind === 'write' ? op.data : new Uint8Array(0);
  view.setUint32(0, MCU_FLASH_START + op.address, true);
  view.setUint32(4, body.length, true);
  chunks.push(new Uint8Array(header), body);
  if (op.kind === 'write') writeBytes += body.length;
}
const total = chunks.reduce((n, c) => n + c.length, 0);
const out = new Uint8Array(total);
let at = 0;
for (const c of chunks) { out.set(c, at); at += c.length; }
writeFileSync(outPath, out);

writeFileSync(outPath + '.expected', image);
console.log(
  `image=${imageBytes} erases=${ops.filter((o) => o.kind === 'erase').length} ` +
    `writes=${ops.filter((o) => o.kind === 'write').length} writeBytes=${writeBytes} ` +
    `firstWrite=0x${(MCU_FLASH_START + ops.find((o) => o.kind === 'write').address).toString(16)}`,
);
