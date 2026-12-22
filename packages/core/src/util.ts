// SPDX-License-Identifier: GPL-3.0-only

/**
 * Small platform-free utilities shared across heliup packages.
 *
 * Kept intentionally tiny and dependency-free so `core` and every
 * package can reuse one implementation instead of carrying ad-hoc clones.
 */

/** Resolve after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(() => resolve(), ms));
}

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Format a byte count for display.
 *
 * Defaults to SI-style decimal thresholds with `B` / `KB` / `MB` labels
 * (matching existing UI/backup copy). Pass `'iec'` for `B` / `KiB` / `MiB`.
 */
export function formatBytes(bytes: number, units: 'si' | 'iec' = 'si'): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = units === 'iec' ? 'KiB' : 'KB';
  const mb = units === 'iec' ? 'MiB' : 'MB';
  if (bytes < 1024 * 1024) {
    const value = bytes / 1024;
    return `${value.toFixed(value < 10 ? 1 : 0)} ${kb}`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} ${mb}`;
}

/**
 * Convert an arbitrary label into a lowercase ASCII filename slug.
 *
 * Returns `fallback` (default `'item'`) when no alphanumeric characters remain.
 */
export function slugify(value: string, fallback = 'item'): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? fallback : slug;
}
