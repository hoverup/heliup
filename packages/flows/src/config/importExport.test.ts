// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { DumpParseError, type SettingsSnapshot } from '@heliup/core';
import {
  exportFileBody,
  exportFileName,
  importBlocker,
  importNote,
  importedVersions,
  reviewImport,
} from './importExport.js';

const UID = '001000aa1111222200040a01';

const DUMP = [
  '# diff all',
  '',
  '# version',
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8',
  '',
  'batch start',
  'board_name GOOSKY_F4MINI',
  `mcu_id ${UID}`,
  '# name: S2 Ultra',
  'servo 1 1444 -650 650 535 535 400 60 2',
  'set gov_headspeed = 4400',
  'save',
].join('\n');

describe('reviewImport', () => {
  it('accepts a config that proves it belongs to this aircraft', () => {
    const candidate = reviewImport({ text: DUMP, sourceName: 's2.txt', aircraftUid: UID });
    expect(candidate.identity).toBe('match');
    expect(candidate.metadata.firmwareVersion).toBe('4.5.1');
    expect(importBlocker(candidate, UID)).toBeUndefined();
    expect(importedVersions(candidate)).toEqual({ rotorflight: '4.5.1' });
    expect(importNote(candidate)).toBe('imported from s2.txt · diff all · S2 Ultra');
  });

  it('names both boards when the file is another helicopter’s', () => {
    const other = 'cafe0123beef4567deadd00d';
    const candidate = reviewImport({ text: DUMP, sourceName: 'other.txt', aircraftUid: other });
    expect(candidate.identity).toBe('mismatch');
    const blocker = importBlocker(candidate, other);
    // The operator has to be able to see WHICH board it came from.
    expect(blocker).toContain(UID);
    expect(blocker).toContain(other);
    expect(importNote(candidate)).toContain('identity mismatch');
  });

  it('says identity is unprovable rather than pretending it checked', () => {
    const anonymous = reviewImport({
      text: 'board_name GOOSKY_F4MINI\nset gov_headspeed = 4400',
      sourceName: 'paste',
      aircraftUid: UID,
    });
    expect(anonymous.identity).toBe('unknown');
    expect(importBlocker(anonymous, UID)).toContain('no mcu_id');
    // No version header: nothing to claim about which firmware it came from.
    expect(importedVersions(anonymous)).toEqual({});

    const disconnected = reviewImport({ text: DUMP, sourceName: 's2.txt', aircraftUid: undefined });
    expect(importBlocker(disconnected, undefined)).toContain('Connect the flight controller');
  });

  it('refuses text that is not a config at all', () => {
    expect(() =>
      reviewImport({ text: 'shopping list\nmilk', sourceName: 'x.txt', aircraftUid: UID }),
    ).toThrowError(DumpParseError);
  });
});

describe('export', () => {
  const snapshot: SettingsSnapshot = {
    id: 'snapshot-7',
    takenAt: '2026-08-04T09:07:31.000Z',
    versions: { rotorflight: '4.6.0' },
    settingsDump: 'board_name GOOSKY_F4MINI\nset gov_headspeed = 4400',
    note: 'pre-flash',
  };

  it('names files so a backups folder still makes sense a year later', () => {
    expect(exportFileName(snapshot, 'S2 Ultra')).toBe(
      'heliup-s2-ultra-rf4.6.0-2026-08-04T09-07-31-000.txt',
    );
    // No usable name and no version still yields a valid filename.
    const bare: SettingsSnapshot = {
      id: 'x',
      takenAt: '2026-01-01T00:00:00.000Z',
      versions: {},
    };
    expect(exportFileName(bare, '🚁')).toBe('heliup-aircraft-2026-01-01T00-00-00-000.txt');
  });

  it('writes a header of comment lines so the file replays unchanged', () => {
    const body = exportFileBody(snapshot, 'S2 Ultra');
    const header = body.split('\n').slice(0, 5);
    expect(header.every((line) => line === '' || line.startsWith('#'))).toBe(true);
    expect(body).toContain('# rotorflight 4.6.0');
    expect(body).toContain('set gov_headspeed = 4400');
    // Round-trips: heliup can read back what it just wrote.
    const reread = reviewImport({ text: body, sourceName: 'roundtrip', aircraftUid: undefined });
    expect(reread.metadata.boardName).toBe('GOOSKY_F4MINI');
  });
});
