// SPDX-License-Identifier: GPL-3.0-only

/**
 * Run heliup's SETTINGS RESTORE against AM32's own flash routine.
 *
 * The settings page is the one write heliup performs that changes how a MOTOR
 * BEHAVES rather than what code runs, so the claim underneath it is worth
 * proving against real code rather than asserting from a comment:
 *
 *   Writing a whole page at the page-aligned `eepromOffset` erases the page
 *   and rewrites every byte of it, so nothing is lost — while writing only
 *   the 192-byte settings block erases the same page and rewrites a fraction
 *   of it, silently destroying the rest.
 *
 * Both halves are demonstrated below through `save_flash_nolib`, AM32's own
 * routine, with no erase command sent by heliup at any point. The second half
 * is the interesting one: it is the bug this module was written to prevent,
 * and heliup's ESC backup stored exactly those settings-block bytes until
 * the page-sized backup landed.
 */

import { spawn } from 'node:child_process';
import { AM32_LAYOUT_SIZE, AM32_MCU_VARIANTS, restoreAm32Settings } from '../../packages/upstream/dist/index.js';

const F051 = AM32_MCU_VARIANTS[0x1f06];
const MCU_FLASH_START = 0x08000000;

class ModelDevice {
  constructor() {
    this.proc = spawn('./model', ['--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.queue = [];
    this.buf = Buffer.alloc(0);
    this.proc.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    this.erases = 0;
  }
  drain() {
    while (this.queue.length) {
      if (this.buf.length < 5) return;
      const len = this.buf.readUInt32LE(1);
      if (this.buf.length < 5 + len) return;
      const status = this.buf[0];
      const body = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      this.queue.shift()({ status, body: Uint8Array.from(body) });
    }
  }
  request(op, address, lengthOrData) {
    const isWrite = op === 'W';
    const data = isWrite ? lengthOrData : new Uint8Array(0);
    const len = isWrite ? data.length : lengthOrData;
    const head = Buffer.alloc(9);
    head.write(op, 0, 'ascii');
    head.writeUInt32LE((MCU_FLASH_START + address) >>> 0, 1);
    head.writeUInt32LE(len, 5);
    return new Promise((resolve) => {
      this.queue.push(resolve);
      this.proc.stdin.write(Buffer.concat([head, Buffer.from(data)]));
    });
  }
  close() {
    this.proc.stdin.write(Buffer.from('Q'));
  }
}

const model = new ModelDevice();

const client = {
  async initFlash() {
    return Uint8Array.of(0x06, 0x1f, 0x35, 0x01); // STM32F051
  },
  async readFlash(address, length) {
    const { body } = await model.request('R', address, length);
    return body;
  },
  async writeFlash(address, data) {
    const { status } = await model.request('W', address, data);
    if (status !== 0) {
      throw new Error(`ESC refused write at 0x${address.toString(16)} (status ${status})`);
    }
  },
  async pageErase() {
    // heliup must never send one. If this fires the test is meaningless,
    // because the erase would no longer be the implicit one under test.
    model.erases++;
  },
  async resetDevice() {},
};

const device = { signature: 0x1f06, bootloaderInput: 0, interfaceMode: 0, variant: F051 };

let fail = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) fail = 1;
};

const readPage = async () => {
  const page = new Uint8Array(F051.pageSize);
  for (let at = 0; at < F051.pageSize; at += 256) {
    page.set(await client.readFlash(F051.eepromOffset + at, 256), at);
  }
  return page;
};

/** Put a full page of known content on the "ESC", through AM32's own writer. */
async function seed(fill) {
  for (let at = 0; at < F051.pageSize; at += 256) {
    await client.writeFlash(
      F051.eepromOffset + at,
      Uint8Array.from({ length: 256 }, (_, i) => fill(at + i)),
    );
  }
}

// --- the ESC as the operator's helicopter left it ---------------------------
await seed((i) => (i * 13 + 5) & 0xff);
const original = await readPage();
console.log(`  seeded ${original.length} B settings page at 0x${F051.eepromOffset.toString(16)}`);

// --- what heliup would restore: a DIFFERENT full page -----------------------
const wanted = Uint8Array.from({ length: F051.pageSize }, (_, i) => (i * 7 + 3) & 0xff);
// Make the settings block look like settings rather than a blank page.
wanted[0] = 0x01;

const result = await restoreAm32Settings({ client, device, variant: F051, page: wanted });
const after = await readPage();

check(result.verified, 'heliup reported the restore verified');
check(result.bytesWritten === F051.pageSize, `wrote the whole page (${result.bytesWritten} B)`);
check(
  after.every((byte, i) => byte === wanted[i]),
  'AM32 read_flash_bin returns exactly what heliup wrote — the whole page',
);
check(
  after.slice(AM32_LAYOUT_SIZE).some((byte) => byte !== 0xff),
  'the page BEYOND the settings block is real data, not erased',
);
check(model.erases === 0, 'heliup sent no erase command — the erase was implicit');
check(
  !after.every((byte, i) => byte === original[i]),
  'the page actually changed (so the checks above are not passing on a no-op)',
);

// --- and now the bug, demonstrated ------------------------------------------
// Write ONLY the settings block, which is what heliup's backup used to store
// and what an obvious "restore what you saved" would do.
console.log('\n  ── the same restore done the wrong way: settings block only');
await seed((i) => (i * 13 + 5) & 0xff);
await client.writeFlash(F051.eepromOffset, wanted.subarray(0, AM32_LAYOUT_SIZE));
const short = await readPage();

check(
  short.slice(0, AM32_LAYOUT_SIZE).every((byte, i) => byte === wanted[i]),
  'the settings block itself is correct — which is why this bug is invisible',
);
check(
  short.slice(AM32_LAYOUT_SIZE).every((byte) => byte === 0xff),
  `everything above 0x${AM32_LAYOUT_SIZE.toString(16)} was DESTROYED by the implicit erase ` +
    `(${F051.pageSize - AM32_LAYOUT_SIZE} bytes)`,
);

// --- Rotorflight master's own AM32 forward-programming write ----------------
// Reported by the crsf-schema session 2026-08-05 from upstream/master
// b92aac004: `esc_sensor.c` writes AM32_NUM_EEPROM_BYTES (48) at a
// page-aligned `matchedEepromAddr` with NO page erase — `fwifGetEepromAddress`
// sets *pageErase = 0xFF on the AM32 branch, so unlike the BLHeli_S branch it
// never calls fwifCmdDevicePageErase — then reads back the SAME 48 bytes and
// memcmps them.
//
// If AM32's bootloader erases on the page boundary, that erases 1024 bytes,
// restores 48, and the verify passes because it only ever looks at the 48 it
// wrote. This runs exactly that, against AM32's own routine.
const AM32_NUM_EEPROM_BYTES = 48;

console.log('\n  ── Rotorflight master: write 48 bytes at the page-aligned eeprom address');
await seed((i) => (i * 13 + 5) & 0xff);
const beforeUpstream = await readPage();

const upstream = Uint8Array.from({ length: AM32_NUM_EEPROM_BYTES }, (_, i) => (i * 3 + 1) & 0xff);
await client.writeFlash(F051.eepromOffset, upstream);

// Their verify: read back the same length, memcmp.
const readBack = await client.readFlash(F051.eepromOffset, AM32_NUM_EEPROM_BYTES);
const theirVerifyPasses = readBack.every((byte, i) => byte === upstream[i]);
const afterUpstream = await readPage();
const destroyed = afterUpstream
  .slice(AM32_NUM_EEPROM_BYTES)
  .filter((byte, i) => byte !== beforeUpstream[AM32_NUM_EEPROM_BYTES + i]).length;

check(theirVerifyPasses, "upstream's own read-back memcmp PASSES");
check(
  destroyed > 0,
  `…while ${destroyed} bytes above 0x${AM32_NUM_EEPROM_BYTES.toString(16)} were changed behind it`,
);
check(
  afterUpstream.slice(AM32_NUM_EEPROM_BYTES).every((byte) => byte === 0xff),
  `everything from 0x${AM32_NUM_EEPROM_BYTES.toString(16)} to 0x${(F051.pageSize - 1).toString(16)} is now ERASED ` +
    `(${F051.pageSize - AM32_NUM_EEPROM_BYTES} bytes)`,
);
check(model.erases === 0, 'and upstream sent no erase command — it is implicit');

// --- Rotorflight master's G071 address, which matches nothing in AM32 --------
// Reported by the crsf-schema session from AM32 main's Inc/targets.h: every
// distinct EEPROM_START_ADD is 0x08007c00, 0x0800f800, 0x0801f800 or 0xE000.
// There is NO 0x7E00 — yet Rotorflight master uses it for signature 0x2b.
//
// 0x7E00 % 1024 = 0x200 and % 2048 = 0x600, so it is page-aligned for NEITHER
// candidate page size, and `save_flash_nolib` erases only on a page boundary.
//
// What the model shows is MORE interesting than "it corrupts silently", and it
// cuts both ways depending on what is already at that address.
const G071_ADDR = 0x7e00;
console.log('\n  ── the 0x7E00 case: 48 bytes at an address AM32 never uses');
console.log(
  `    0x${G071_ADDR.toString(16)} % 1024 = 0x${(G071_ADDR % 1024).toString(16)}, ` +
    `% 2048 = 0x${(G071_ADDR % 2048).toString(16)} — page-aligned for neither`,
);

// Case A: the target region is BLANK.
await seed(() => 0xff);
let erasesBefore = model.erases;
await client.writeFlash(G071_ADDR, upstream);
const ontoBlank = await client.readFlash(G071_ADDR, AM32_NUM_EEPROM_BYTES);
check(model.erases === erasesBefore, 'A: no erase command sent (not page-aligned)');
check(
  ontoBlank.every((byte, i) => byte === upstream[i]),
  'A: onto BLANK flash the write SUCCEEDS — settings land in code space, silently',
);

// Case B: the target holds programmed bytes, as live application code does.
await seed(() => 0xff);
const codeLike = Uint8Array.from({ length: AM32_NUM_EEPROM_BYTES }, (_, i) => (i * 37 + 11) & 0xff);
await client.writeFlash(G071_ADDR, codeLike);
const codeBefore = await client.readFlash(G071_ADDR, AM32_NUM_EEPROM_BYTES);

erasesBefore = model.erases;
let refused = false;
try {
  await client.writeFlash(G071_ADDR, upstream);
} catch {
  refused = true;
}
const codeAfter = await client.readFlash(G071_ADDR, AM32_NUM_EEPROM_BYTES);

check(model.erases === erasesBefore, 'B: still no erase command');
check(refused, "B: onto PROGRAMMED flash AM32's own routine REFUSES — its memcmp fails");
check(
  codeAfter.every((byte, i) => byte === ((codeBefore[i] ?? 0xff) & (upstream[i] ?? 0xff))),
  'B: …but the bytes were ALREADY ANDed before the memcmp caught it',
);
check(
  !codeAfter.every((byte, i) => byte === codeBefore[i]),
  'B: so application code is corrupted even though the write reported failure',
);

model.close();
process.exit(fail);
