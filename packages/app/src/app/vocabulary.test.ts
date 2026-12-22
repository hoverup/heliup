// SPDX-License-Identifier: GPL-3.0-only
/// <reference types="vite/client" />

import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>('./*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/**
 * Enforce single-source-of-truth UI vocabulary: views and actions must route
 * device, firmware-family, facet, and progress labels through the typed
 * formatters in `state.ts` instead of scattering ad-hoc string literals.
 */
describe('UI vocabulary guard (no ad-hoc strings in views/actions)', () => {
  const sourceEntries = Object.entries(SOURCES).filter(
    ([path]) => !path.endsWith('.test.ts') && path !== './state.ts',
  );

  const BANNED_UI_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
    {
      name: 'bare "FC" abbreviation in UI string literal (use deviceLabel("fc"))',
      regex: /['"`][^'"`\n]*\bFC\b[^'"`\n]*['"`]/,
    },
    {
      name: 'bare "RTFL" abbreviation in UI string literal (use firmwareFamilyLabel("fc"))',
      regex: /['"`][^'"`\n]*\bRTFL\b[^'"`\n]*['"`]/,
    },
    {
      name: 'facet-less progress label (must specify firmware/settings/etc.)',
      regex: /['"`](Writing|Restoring|Backing up|Verifying|Flashing|Erasing)(?:…|\.\.\.)?['"`]/,
    },
    {
      name: 'ad-hoc label inside setDeviceBusy (use phase: ActivityPhase.<Name>)',
      regex: /setDeviceBusy\s*\(\s*\{[^}]*\blabel\s*:/,
    },
  ];

  // Lines that are intentionally protocol-level identifiers or comments, not UI copy.
  const ALLOWED_LINE =
    /^\s*(\/\/|\*|if\s*\(|.*variant\s*===|.*variant:\s*'RTFL'|.*log\(|.*abandon\(|.*reacquire\(|.*reconnectAfterReboot\(|.*acquireDfu\(|.*note:)/;

  it('discovers app view and action source files', () => {
    expect(sourceEntries.length).toBeGreaterThan(5);
  });

  for (const [file, content] of sourceEntries) {
    it(`${file} contains no banned ad-hoc UI strings`, () => {
      const lines = content.split('\n');
      const violations: string[] = [];
      lines.forEach((line, idx) => {
        if (ALLOWED_LINE.test(line)) return;
        for (const rule of BANNED_UI_PATTERNS) {
          if (rule.regex.test(line)) {
            violations.push(`${file}:${idx + 1} — ${rule.name}: ${line.trim()}`);
          }
        }
      });
      // Also guard multi-line setDeviceBusy({ ... label: ... }) calls.
      const multiLineSetDeviceBusy = /setDeviceBusy\s*\(\s*\{[\s\S]*?\}\s*\)/g;
      for (const match of content.matchAll(multiLineSetDeviceBusy)) {
        if (/\blabel\s*:/.test(match[0])) {
          violations.push(
            `${file} — ad-hoc label inside setDeviceBusy (use phase: ActivityPhase.<Name>): ${match[0].replace(/\s+/g, ' ')}`,
          );
        }
      }
      expect(violations).toEqual([]);
    });
  }
});
