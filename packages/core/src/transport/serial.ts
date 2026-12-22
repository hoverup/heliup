// SPDX-License-Identifier: GPL-3.0-only

/**
 * Byte-stream transport, shaped so a WebSerial port (browser) or a node
 * serialport can implement it. Everything above this interface — MSP,
 * passthrough, adapters — is host-agnostic and testable against mocks.
 */

export type Unsubscribe = () => void;

export interface SerialTransport {
  readonly isOpen: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  /** Data arrives in arbitrary chunk sizes; consumers must reassemble frames. */
  onData(listener: (chunk: Uint8Array) => void): Unsubscribe;
}

export class TransportClosedError extends Error {
  constructor(operation: string) {
    super(`serial transport is closed (${operation})`);
    this.name = 'TransportClosedError';
  }
}
