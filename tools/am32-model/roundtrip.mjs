// SPDX-License-Identifier: GPL-3.0-only
/*
 * Run heliup's WHOLE ESC update against AM32's own flash code.
 *
 * Unlike emit-ops.mjs, which recorded writes and replayed them, this wires
 * heliup's FourWayClient straight to the model as a live device. Every
 * readFlash goes through AM32's read_flash_bin and every writeFlash through
 * its save_flash_nolib — so the backup, the settings check and verifyAm32 are
 * all reading what the real routine actually left in flash.
 */
import { spawn } from 'node:child_process';
import { AM32_MCU_VARIANTS, updateEscFirmware, readAm32Firmware, verifyAm32 } from '../../packages/upstream/dist/index.js';

const MCU_FLASH_START = 0x08000000;
const F051 = AM32_MCU_VARIANTS[0x1f06];
const RETRY_WRITE = Number(process.env.HELIUP_MODEL_RETRY ?? 0);

class ModelDevice {
  constructor() {
    this.proc = spawn('./model', ['--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.queue = [];
    this.buf = Buffer.alloc(0);
    this.proc.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    this.counts = { read: 0, write: 0, erase: 0, readBytes: 0, writeBytes: 0 };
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
  close() { this.proc.stdin.write(Buffer.from('Q')); }
}

const model = new ModelDevice();

// heliup's FourWayClient surface, backed by the model.
const client = {
  async initFlash() { return Uint8Array.of(0x06, 0x1f, 0x35, 0x01); }, // STM32F051
  async readFlash(address, length) {
    model.counts.read++; model.counts.readBytes += length;
    const { body } = await model.request('R', address, length);
    return body;
  },
  async writeFlash(address, data) {
    model.counts.write++; model.counts.writeBytes += data.length;
    const { status } = await model.request('W', address, data);
    if (status !== 0) throw new Error(`ESC refused write at 0x${address.toString(16)} (status ${status})`);
    // HELIUP_MODEL_RETRY=N: send write N a second time, which is what heliup
    // does after a lost ACK. The point is that AM32's own save_flash_nolib runs
    // twice over cells it has already programmed, against a model where a
    // program cycle can only clear bits — so if reissuing a write were unsafe,
    // the verify below would catch it rather than a comment claiming otherwise.
    if (model.counts.write === RETRY_WRITE) {
      const again = await model.request('W', address, data);
      if (again.status !== 0) {
        throw new Error(`ESC refused the retry at 0x${address.toString(16)} (status ${again.status})`);
      }
      console.log(`  retried write ${RETRY_WRITE} at 0x${address.toString(16)}`);
    }
  },
  async pageErase(address) {
    model.counts.erase++;
    await model.request('E', address, 0);
  },
  async resetDevice() {},
};

const imageBytes = Number(process.argv[2] ?? 27648);
const image = Uint8Array.from({ length: imageBytes }, (_, i) => (i * 11) & 0xff);

// What is on the "ESC" before we touch it, read through AM32's reader.
const before = await readAm32Firmware(client, 0);
console.log(`  read back before: ${before.bytes.length} B from 0x${before.startAddress.toString(16)}`);

let saved;
const result = await updateEscFirmware({
  client,
  escIndex: 0,
  image,
  battery: { cellCount: 6, capacity: 5000, voltage: 24.6, drawn: 0, amps: 0 },
  saveBackup: async (b) => { saved = b; },
  confirm: async () => true,
});

const after = await readAm32Firmware(client, 0);
const appEqualsImage = image.every((b, i) => after.bytes[i] === b);
const backupMatchesBefore = saved.application.every((b, i) => before.bytes[i] === b);
const verified = await verifyAm32(client, 0, image);

console.log(`  reads=${model.counts.read} (${model.counts.readBytes} B)  ` +
            `writes=${model.counts.write} (${model.counts.writeBytes} B)  erases=${model.counts.erase}`);
const checks = [
  ['backup equals what was there before', backupMatchesBefore],
  ['application region now equals the image', appEqualsImage],
  ['heliup verifyAm32 agrees', verified === true],
  ['updateEscFirmware reported verified', result.verified === true],
  ['settings survived (read back and compared)', result.settingsIntact === true],
];

// The two behaviours the hardware probe measured on a real S2 Ultra ESC, run
// here against AM32's own routine. They are what makes every claim above mean
// something: if a program cycle could set bits, "retrying a write is harmless"
// would be false, and if a page-aligned write did not erase, heliup's flash
// would be writing into whatever was already there. Both are checked LAST
// because both change flash.
const midPage = F051.firmwareStart + 0x100; // deliberately not page-aligned
const held = await client.readFlash(midPage, 256);
// Raw, because the ESC is expected to say no here.
const ones = await model.request('W', midPage, new Uint8Array(256).fill(0xff));
const afterOnes = await client.readFlash(midPage, 256);
checks.push([
  'programming cannot set bits: 0xFF over programmed cells changes nothing',
  held.every((b, i) => afterOnes[i] === b) && held.some((b) => b !== 0xff),
]);
// And AM32 notices: save_flash_nolib ends in memcmp(data, add, length), so a
// write whose data does not match what the cells end up holding returns false
// and the ESC BAD_ACKs. That is the safety net under the retry: reissuing a
// write with the SAME data passes this memcmp (the retries above prove it),
// while a mid-page write of anything else is refused rather than half-applied.
checks.push(['AM32 refuses a mid-page write it could not honour', ones.status === 1]);

const alignedPage = F051.firmwareStart + F051.pageSize;
await client.writeFlash(alignedPage, new Uint8Array(256).fill(0xff));
const afterErase = await client.readFlash(alignedPage, F051.pageSize);
checks.push([
  'a page-aligned write erases the whole page, with no erase command sent',
  afterErase.every((b) => b === 0xff),
]);

let ok = true;
for (const [label, pass] of checks) { ok &&= pass; console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${label}`); }
model.close();
process.exit(ok ? 0 : 1);
