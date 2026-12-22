// SPDX-License-Identifier: GPL-3.0-only

// Same contract as `@heliup/core`'s `src/env.d.ts`: these layers target both
// browsers and Node without pulling in DOM or @types/node typings, and these
// are the only host globals they rely on. Ambient declarations are not part of
// a package's exported types, so depending on core does not inherit them —
// hence the duplication. `DecompressionStream` is not repeated: the only
// consumer is `radio/zip.ts`, which stayed in core.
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
