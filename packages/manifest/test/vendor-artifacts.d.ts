// SPDX-License-Identifier: GPL-3.0-only

// Typings for the plain-JS vendoring script so tests can import it.
declare module '*vendor-artifacts.mjs' {
  export interface VendorArtifactRef {
    readonly sha256: string;
    readonly redistributable: boolean;
    readonly url?: string;
    /** Where the operator fetches it themselves when it may not be mirrored. */
    readonly fetchFromVendorUrl?: string;
    readonly sizeBytes?: number;
  }
  export interface VendorEntry {
    readonly baselineId: string;
    readonly component: string;
    /** MCU target for an image; `<MAKE>-<BOARD>` for a board configuration. */
    readonly target: string;
    readonly ref: VendorArtifactRef;
    /**
     * Which artifact dimension this came from. Images and board configurations
     * are pinned differently — one names the version its baseline installs, the
     * other names an immutable commit — so the checks that guard them have to
     * be able to tell them apart.
     */
    readonly kind: 'target' | 'boardConfig';
    /** Present when this entry came from the top-level `releases` vertical catalog. */
    readonly version?: string;
  }
  export function artifactFileName(ref: VendorArtifactRef): string;
  export function collectArtifacts(manifest: unknown): VendorEntry[];
  export function sourceOf(url: string): { licence: string; source: string };
  export function sourcesNotice(refs: readonly VendorArtifactRef[]): string;
}
