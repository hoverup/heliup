// SPDX-License-Identifier: GPL-3.0-only

/**
 * Test support for the adapters. Nothing in the app imports this.
 *
 * It exists because the costliest recurring bug in this project has been a
 * mock that agrees with the implementation instead of with the hardware — an
 * AM32 mock that kept answering after a reset, so nine tests encoded a bug
 * that reported a good flash as a failure. The one thing this mock has to get
 * right is the same class of fact: A LINK THAT HAS BEEN HANDED OVER IS GONE.
 *
 * `MockSerialTransport` alone cannot express that. Its writes keep working
 * after a CLI `dfu`, which is precisely the mistake — a real board is
 * re-enumerating as a USB DFU device by then and takes no serial bytes at all.
 * So this wraps one and makes `abandon()` mean what it means on hardware:
 * writes fail from that moment, listeners hear nothing more, and getting the
 * link back means a NEW transport object, exactly as a re-enumeration does.
 *
 * `abandon()` also performs no device I/O whatsoever, which is the property
 * `WebSerialTransport.abandon()` exists for: cancel/close against a
 * re-enumerating device wedges Chrome on macOS.
 */

import { TransportClosedError, type SerialTransport, type Unsubscribe } from '@heliup/core';
import { AM32_MCU_VARIANTS, AM32_NAME_SIZE } from '@heliup/upstream';
import type { MockFcDevice, MockSerialTransport } from '@heliup/core';
import type { MockFourWayDevice } from '@heliup/upstream';
import type { OwnedLink } from '../state/session.js';

export class MockOwnedLink implements SerialTransport, OwnedLink {
  private live = true;
  private readonly subscriptions = new Set<Unsubscribe>();
  /** Real closes — must stay at 0 across every reboot hand-over. */
  closes = 0;
  abandons = 0;

  constructor(private readonly inner: MockSerialTransport) {}

  get isOpen(): boolean {
    return this.live && this.inner.isOpen;
  }

  /**
   * A no-op on a live link, like `WebSerialTransport.open()`, and a refusal on
   * one that has been handed over: the device behind an abandoned port has
   * re-enumerated, so getting it back means a new port object and a new
   * transport — never the old one waking up.
   */
  async open(): Promise<void> {
    if (this.isOpen) return;
    throw new TransportClosedError('open — this link was handed over and is gone');
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.isOpen) throw new TransportClosedError('write');
    await this.inner.write(data);
  }

  onData(listener: (chunk: Uint8Array) => void): Unsubscribe {
    const off = this.inner.onData(listener);
    const wrapped = (): void => {
      this.subscriptions.delete(wrapped);
      off();
    };
    this.subscriptions.add(wrapped);
    return wrapped;
  }

  async close(): Promise<void> {
    this.closes += 1;
    this.release();
  }

  abandon(): void {
    this.abandons += 1;
    this.release();
  }

  private release(): void {
    this.live = false;
    for (const off of [...this.subscriptions]) off();
  }
}

const F051 = AM32_MCU_VARIANTS[0x1f06]!;

/**
 * Give a mock FC's ESCs a plausible application region.
 *
 * `updateEscFirmware` refuses an ESC that reads back entirely erased, and
 * rightly so — but `MockFcDevice` builds a FRESH `MockFourWayDevice` on every
 * passthrough entry, so an ESC's flash evaporates whenever the FC leaves 4-way
 * mode. Real flash does not. Seeding once is therefore not enough, and this
 * hooks the assignment instead: the FC creates the interface synchronously
 * while answering `MSP_SET_PASSTHROUGH`, before any 4-way command can exist, so
 * hooking is deterministic where polling would be a race.
 *
 * The returned counter is asserted by the tests that depend on it, so this
 * scaffolding cannot quietly stop working.
 */
export function seedEscFlash(device: MockFcDevice): () => number {
  let seeds = 0;
  let current: MockFourWayDevice | undefined;
  Object.defineProperty(device, 'fourway', {
    configurable: true,
    get: () => current,
    set: (value: MockFourWayDevice | undefined) => {
      current = value;
      if (value === undefined) return;
      for (const memory of value.flash.values()) {
        // Everything below the 32-byte name block, which the mock has already
        // written and the scan reads the ESC's name out of.
        for (let at = F051.firmwareStart; at < F051.eepromOffset - AM32_NAME_SIZE; at++) {
          memory.set(at, (at * 7) & 0xff);
        }
      }
      seeds += 1;
    },
  });
  return () => seeds;
}
