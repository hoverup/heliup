// SPDX-License-Identifier: GPL-3.0-only

// The core library targets both browsers and Node without pulling in DOM or
// @types/node typings; these are the only host globals it relies on.
declare function setTimeout(handler: () => void, timeout?: number): unknown;
declare function clearTimeout(id: unknown): void;

// UTF-8 codec. Needed rather than the ASCII helpers in msp/frame.ts because an
// ExpressLRS bind phrase is hashed as UTF-8 upstream
// (`'-DMY_BINDING_PHRASE="…"'.encode()`), so a phrase with an accent in it must
// produce the same bytes here or the receiver binds to nothing. Standard in
// browsers and a Node global since 11.
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
declare class TextDecoder {
  constructor(label?: string);
  decode(input?: Uint8Array): string;
}

// SHA-256, for the device fingerprints in `fingerprint/`. A WHATWG global in
// both hosts heliup runs on — Chromium always, Node since 18 — which is what
// lets a runtime-dependency-free core hash without shipping its own
// implementation of a primitive nobody should be writing twice. (`crypto/md5.ts`
// IS hand-rolled, and only because `crypto.subtle` has no MD5.)
//
// Declared down to the one method that is called, in the ONE algorithm heliup
// asks for: a wider declaration would let a future edit quietly hash something
// with SHA-1 and still typecheck.
declare const crypto: {
  readonly subtle: {
    digest(algorithm: 'SHA-256', data: ArrayBufferLike): Promise<ArrayBuffer>;
  };
};

// DEFLATE, for reading a Lua suite release ZIP (`radio/zip.ts`). A WHATWG
// global in both hosts heliup runs on — Chromium since 103, Node since 18 —
// which is what lets core unpack an archive without a runtime dependency.
// Declared down to the two methods that are actually called rather than
// pulling in the whole streams lib; `typeof DecompressionStream` is checked
// before construction, so a host without it gets a named error rather than a
// ReferenceError.
declare class DecompressionStream {
  constructor(format: 'deflate-raw' | 'deflate' | 'gzip');
  readonly readable: {
    getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
  };
  readonly writable: {
    getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> };
  };
}
