// SPDX-License-Identifier: GPL-3.0-only

// Typings for the plain-JS upstream watch script so tests can import it.
declare module '*check-upstream.mjs' {
  export interface UpstreamRef {
    readonly component: string;
    readonly repo: string;
  }
  export interface NumericVersion {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
  }
  export const UPSTREAMS: readonly UpstreamRef[];
  export function releaseVersionsFromTags(tags: readonly string[]): NumericVersion[];
  export function newestVersion(versions: readonly NumericVersion[]): NumericVersion | undefined;
  export function formatVersion(version: NumericVersion): string;
  export function parsePin(text: string): NumericVersion | undefined;
  export const PRERELEASE_PIN: RegExp;
  export function assessComponent(
    pin: NumericVersion | undefined,
    latest: NumericVersion | undefined,
    options?: { openRange?: boolean; prerelease?: boolean },
  ): 'current' | 'upgrade-candidate' | 'different-line' | 'prerelease-ahead' | 'unknown';
  export function buildReport(
    manifest: unknown,
    latestByComponent: Record<string, NumericVersion | undefined>,
    generatedAt: string,
  ): string;
  export function tagsFor(repo: string): string[];
}
