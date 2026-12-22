// SPDX-License-Identifier: GPL-3.0-only

// Same contract as `@heliup/core`'s `src/env.d.ts`, and for the same reason:
// these flows have to run in a browser AND in a CLI, so neither DOM nor
// @types/node may be pulled in. Ambient declarations are not part of a
// package's exported types, so depending on core does not inherit them — hence
// the duplication.
//
// The list is longer than core's by exactly the host globals an ORCHESTRATION
// needs and a library does not: a clock that fires, a hash, a random id, and a
// way to ask for bytes. Each is declared down to the members actually used
// rather than by pulling in a lib, because the narrow declaration is what
// stops a DOM-only member from creeping in unnoticed.
// Widened from core's `() => void`: `new Promise((resolve) => setTimeout(resolve, ms))`
// is how every settle in these flows is spelled, and a promise's `resolve`
// takes an argument.
declare function setTimeout(handler: (...args: never[]) => void, timeout?: number): unknown;
declare function clearTimeout(id: unknown): void;

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
declare class TextDecoder {
  constructor(label?: string);
  decode(input?: Uint8Array): string;
}

// WebCrypto. SHA-256 is how heliup verifies an artifact against the manifest
// pin and how it fingerprints an ESC's application region; `randomUUID` names
// an SD card heliup has mounted. A WHATWG global in both hosts — Chromium
// always, Node since 19 — so neither needs a polyfill.
declare const crypto: {
  subtle: { digest(algorithm: string, data: ArrayBuffer): Promise<ArrayBuffer> };
  randomUUID(): string;
};

// Fetching an artifact. `fetchVerifiedArtifact` takes the fetch as a parameter
// so a host can supply its own; this declares the default and the shape of what
// comes back. Deliberately narrower than the DOM's `fetch` — a path in, four
// members out — because everything the integrity check needs is here and
// anything wider would let a browser-only member in.
declare class Response {
  constructor(
    body?: ArrayBuffer | Uint8Array | string | null,
    init?: { status?: number; headers?: Record<string, string> },
  );
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}
declare function fetch(input: string): Promise<Response>;

// Base64. `flows/radioState.ts` writes a radio's MODELS/ and RADIO/ into ONE
// JSON file an operator can keep, and a model is binary. WHATWG globals in
// browsers and Node alike.
declare function btoa(data: string): string;
declare function atob(data: string): string;
