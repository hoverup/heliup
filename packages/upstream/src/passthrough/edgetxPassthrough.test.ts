// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockSerialTransport } from '@heliup/core';
import { CRSF_ADDRESS } from './crsf.js';
import { MockCrsfDevice, MockEspDevice } from './mockDevices.js';
import { ElrsWriteError } from './elrs.js';
import {
  EDGETX_PASSTHROUGH_BAUD,
  HELIUP_RADIO_MARKER_DIR,
  enterEdgeTxPassthrough,
  enterElrsTxBootloader,
  flashEsp32Parts,
  parseHeliupRadioMarker,
  probeEdgeTxCli,
  readEdgeTxRadioMarker,
  rebootEdgeTxToDfu,
  scanElrsTxOverPassthrough,
} from './edgetxPassthrough.js';

describe('probeEdgeTxCli', () => {
  it('returns true when the device answers with serialpassthrough help and prompt', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const stop = device.onData((chunk) => {
      if (dec.decode(chunk).includes('help serialpassthrough')) {
        void device.write(enc.encode('serialpassthrough rfmod 0 [baudrate]\n> '));
      }
    });
    try {
      await expect(probeEdgeTxCli(host, { timeoutMs: 200 })).resolves.toBe(true);
    } finally {
      stop();
    }
  });

  it('returns false when the device stays silent until timeout', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(probeEdgeTxCli(host, { timeoutMs: 40 })).resolves.toBe(false);
  });
});

describe('parseHeliupRadioMarker', () => {
  it('extracts a matching radio-<hex> line and normalizes case', () => {
    expect(parseHeliupRadioMarker('ls /HELIUP\r\nradio.json\r\nradio-A1B2c3d4\r\n> ')).toBe(
      'radio-a1b2c3d4',
    );
  });

  it('ignores non-marker filenames and partial lines', () => {
    expect(parseHeliupRadioMarker('radio.json\nlua-suite.json\nradio-a1b2.json\nradio-xyz\n')).toBe(
      undefined,
    );
  });
});

describe('readEdgeTxRadioMarker', () => {
  it('returns the matched radio ID when /HELIUP contains a marker file', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const stop = device.onData((chunk) => {
      if (dec.decode(chunk).includes(`ls /${HELIUP_RADIO_MARKER_DIR}`)) {
        void device.write(enc.encode('ls /HELIUP\r\nradio.json\r\nradio-a1b2c3d4\r\n> '));
      }
    });
    try {
      await expect(readEdgeTxRadioMarker(host, { timeoutMs: 200 })).resolves.toBe('radio-a1b2c3d4');
    } finally {
      stop();
    }
  });

  it('waits for a complete line before matching a chunked marker ID', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const stop = device.onData((chunk) => {
      if (dec.decode(chunk).includes(`ls /${HELIUP_RADIO_MARKER_DIR}`)) {
        void device.write(enc.encode('radio-a1b2'));
        setTimeout(() => {
          void device.write(enc.encode('c3d4\r\n> '));
        }, 15);
      }
    });
    try {
      await expect(readEdgeTxRadioMarker(host, { timeoutMs: 200 })).resolves.toBe('radio-a1b2c3d4');
    } finally {
      stop();
    }
  });

  it('returns undefined promptly on Invalid directory', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const stop = device.onData((chunk) => {
      if (dec.decode(chunk).includes(`ls /${HELIUP_RADIO_MARKER_DIR}`)) {
        void device.write(enc.encode('Invalid directory\r\n> '));
      }
    });
    try {
      await expect(readEdgeTxRadioMarker(host, { timeoutMs: 500 })).resolves.toBeUndefined();
    } finally {
      stop();
    }
  });

  it('returns undefined promptly for an empty directory', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const stop = device.onData((chunk) => {
      if (dec.decode(chunk).includes(`ls /${HELIUP_RADIO_MARKER_DIR}`)) {
        void device.write(enc.encode('ls /HELIUP\r\n> '));
      }
    });
    try {
      await expect(readEdgeTxRadioMarker(host, { timeoutMs: 500 })).resolves.toBeUndefined();
    } finally {
      stop();
    }
  });

  it('returns undefined when the device stays silent until timeout', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(readEdgeTxRadioMarker(host, { timeoutMs: 40 })).resolves.toBeUndefined();
  });
});

describe('enterEdgeTxPassthrough', () => {
  it('writes the EdgeTX CLI sequence to bridge the internal RF module', async () => {
    const [host, device] = MockSerialTransport.pair();
    const received: string[] = [];
    const dec = new TextDecoder();
    device.onData((chunk) => received.push(dec.decode(chunk)));

    await enterEdgeTxPassthrough(host, { lineDelayMs: 0 });
    expect(received.join('')).toBe(
      `set pulses 0\nset rfmod 0 power on\nserialpassthrough rfmod 0 ${EDGETX_PASSTHROUGH_BAUD}\n`,
    );
  });

  it('passes explicit baudrate when supplied', async () => {
    const [host, device] = MockSerialTransport.pair();
    const received: string[] = [];
    const dec = new TextDecoder();
    device.onData((chunk) => received.push(dec.decode(chunk)));

    await enterEdgeTxPassthrough(host, { baud: 460_800, lineDelayMs: 0 });
    expect(received.join('')).toBe(
      'set pulses 0\nset rfmod 0 power on\nserialpassthrough rfmod 0 460800\n',
    );
  });
});

describe('scanElrsTxOverPassthrough', () => {
  it('enters passthrough and reads CRSF DEVICE_INFO from the internal TX module (0xEE)', async () => {
    const [host, device] = MockSerialTransport.pair();
    const crsf = new MockCrsfDevice(device, {
      deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
      displayName: 'RM TX16S Int',
      softwareVersion: 0x00030503,
    });
    try {
      const result = await scanElrsTxOverPassthrough(host, {
        lineDelayMs: 0,
        settleMs: 0,
        pingTimeoutMs: 200,
      });
      expect(result.isElrs).toBe(true);
      expect(result.info?.displayName).toBe('RM TX16S Int');
      expect(result.version).toBe('3.5.3');
    } finally {
      crsf.dispose();
    }
  });

  it('returns undefined info when the module does not answer CRSF', async () => {
    const [host] = MockSerialTransport.pair();
    const result = await scanElrsTxOverPassthrough(host, {
      lineDelayMs: 0,
      settleMs: 0,
      pingTimeoutMs: 30,
      pingAttempts: 2,
    });
    expect(result.info).toBeUndefined();
    expect(result.isElrs).toBe(false);
    expect(result.version).toBeUndefined();
  });
});

describe('enterElrsTxBootloader', () => {
  it('sends the CRSF bootloader frame onto the bridged link', async () => {
    const [host, device] = MockSerialTransport.pair();
    const chunks: Uint8Array[] = [];
    device.onData((chunk) => chunks.push(chunk));

    await enterElrsTxBootloader(host);
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    // Frame carries CRSF extended type 0x32 ('b' 'l' ...).
    expect(bytes.length).toBeGreaterThan(0);
    expect([...bytes]).toContain(0x32);
    expect([...bytes]).toContain(0x62);
    expect([...bytes]).toContain(0x6c);
  });
});

describe('flashEsp32Parts', () => {
  it('writes multiple ESP32 flash segments to their offsets and reports progress', async () => {
    const [host, device] = MockSerialTransport.pair();
    const esp = new MockEspDevice(device);
    void esp;
    const parts = [
      { name: 'bootloader.bin', offset: 0x1000, data: new Uint8Array(16).fill(0xaa) },
      { name: 'partitions.bin', offset: 0x8000, data: new Uint8Array(16).fill(0xbb) },
      { name: 'firmware.bin', offset: 0x10000, data: new Uint8Array(32).fill(0xcc) },
    ];
    const progress: Array<[number, number]> = [];
    const outcome = await flashEsp32Parts(host, parts, {
      syncAttempts: 2,
      syncTimeoutMs: 200,
      onProgress: (written, total) => progress.push([written, total]),
    });
    expect(outcome.partsWritten).toBe(3);
    expect(outcome.bytesWritten).toBe(64);
    expect(progress.at(-1)).toEqual([64, 64]);
  });

  it('throws ElrsWriteError with erased=false when ROM sync never responds', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(
      flashEsp32Parts(
        host,
        [{ name: 'firmware.bin', offset: 0x10000, data: new Uint8Array(16) }],
        { syncAttempts: 1, syncTimeoutMs: 30 },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof ElrsWriteError && err.erased === false);
  });
});

describe('rebootEdgeTxToDfu', () => {
  it('sends reboot dfu and returns true when help reboot advertises dfu', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const commands: string[] = [];
    const stop = device.onData((chunk) => {
      const text = dec.decode(chunk);
      commands.push(text);
      if (text.includes('help reboot')) {
        void device.write(enc.encode('reboot [dfu|bootloader]\r\n> '));
      }
    });
    try {
      await expect(rebootEdgeTxToDfu(host, { timeoutMs: 200 })).resolves.toBe(true);
      expect(commands.join('')).toBe('help reboot\nreboot dfu\n');
    } finally {
      stop();
    }
  });

  it('returns false cleanly without sending reboot dfu when unsupported (e.g. 2.12.x)', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const commands: string[] = [];
    const stop = device.onData((chunk) => {
      const text = dec.decode(chunk);
      commands.push(text);
      if (text.includes('help reboot')) {
        void device.write(enc.encode('help reboot\r\nreboot [wdt]\r\n> '));
      }
    });
    try {
      await expect(rebootEdgeTxToDfu(host, { timeoutMs: 200 })).resolves.toBe(false);
      expect(commands.join('')).toBe('help reboot\n');
    } finally {
      stop();
    }
  });

  it('returns false cleanly on timeout', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(rebootEdgeTxToDfu(host, { timeoutMs: 40 })).resolves.toBe(false);
  });
});
