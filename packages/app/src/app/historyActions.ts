// SPDX-License-Identifier: GPL-3.0-only

import {
  baselineDescribingAircraft,
  copySettingsDump,
  type CopySettingsRefusal,
  CliSession,
  FourWayClient,
  escIndexOf,
  fingerprintEscSettings,
  sha256Hex,
  slugify,
  type Aircraft,
  type JournalEntry,
  type Registry,
  type SettingsSnapshot,
} from '@heliup/core';
import {
  captureSettingsSnapshot,
  completeRestore,
  detectedVersionsOf,
  enterPassthroughSamplingPack,
  escReadingsFrom,
  exportFileBody,
  restoreAircraftEscSettings,
  restoreSettings,
  scanAircraftEscs,
} from '@heliup/flows';
import { AM32_EEPROM_FIELD, parseAm32SettingsMap } from '@heliup/upstream';
import { downloadBytes } from '../ui/files.js';
import { downloadSnapshot } from '../ui/snapshots.js';
import { buildZip, type ZipEntryInput } from '../ui/zip.js';
import type { ActionContext } from './actions.js';
import { diffCopiedSettings } from './copyDiff.js';
import { copySources } from './copySources.js';
import { chooseDialog, confirmDialog } from './dialog.js';
import { errorMessage } from './dom.js';
import {
  ActivityPhase,
  IDLE_BUSY,
  combineSettingsDiff,
  deviceLabel,
  diffEscSettingsPages,
  diffSettingsDumps,
  snapshotEscSettingEntries,
} from './state.js';

const COPY_REFUSALS: Readonly<Record<CopySettingsRefusal, string>> = {
  'different-board': 'That aircraft has a different board, so pick one of the same model.',
  'different-firmware': 'The two aircraft run different firmware, so update them to match and try again.',
  unidentified: 'Those settings do not name their board and firmware, so record new ones and try again.',
};

export interface HistoryActionsDeps {
  readonly reconnectAfterReboot: (reason: string) => Promise<void>;
}

export interface HistoryActions {
  onRecordHistory(): Promise<void>;
  onExportSnapshot(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void>;
  onRestoreSnapshot(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void>;
  onRenameHistoryEntry(
    machineId: string,
    entryId: string,
    note: string | undefined,
  ): Promise<void>;
  onCompareWithLive(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void>;
  onCopySettings(aircraft: Aircraft): Promise<void>;
}

interface LoadedEscSettings {
  readonly index: number;
  readonly entry: JournalEntry;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

const utf8 = new TextEncoder();

function backupZipFileName(aircraftName: string, takenAt: string): string {
  const slug = slugify(aircraftName, 'aircraft');
  const stamp = takenAt.replace(/[:.]/g, '-').replace(/z$/i, '');
  return `${slug}-${stamp}-backup.zip`;
}

export function createHistoryActions(
  ctx: ActionContext,
  deps: HistoryActionsDeps,
): HistoryActions {
  const { manifest, registryPromise, readingsStore, byteStore, session, log } = ctx;

  async function loadSnapshotEscBytes(
    aircraft: Aircraft,
    snap: SettingsSnapshot,
    reg: Registry,
  ): Promise<{ readonly entries: readonly JournalEntry[]; readonly loaded: readonly LoadedEscSettings[] }> {
    const entries = snapshotEscSettingEntries(aircraft, snap, reg);
    const loaded: LoadedEscSettings[] = [];
    for (const entry of entries) {
      const index = escIndexOf(entry.device);
      if (index === undefined || entry.content.kind !== 'bytes') continue;
      const bytes = await byteStore.get(entry.content.sha256);
      if (bytes === undefined) {
        log('esc', `warning: missing stored EEPROM bytes for ${entry.device} (${entry.content.sha256.slice(0, 12)}…)`, 'warn');
        continue;
      }
      loaded.push({ index, entry, sha256: entry.content.sha256, bytes });
    }
    return { entries, loaded };
  }

  async function onRecordHistory(): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined) return;

    const batt = ac.batteryIfFresh();
    const hasBattery = batt !== undefined && batt.voltage > 0;
    if (!hasBattery) {
      const confirmed = await confirmDialog({
        title: 'No flight battery detected',
        note: 'Without a flight battery connected, heliup can only record your Rotorflight flight controller settings — your ESC settings will not be included.',
        confirmLabel: 'Record Flight Controller only',
      });
      if (!confirmed) return;
    }

    let recordedEscs = 0;
    let shouldReconnect = false;
    try {
      const reg = await registryPromise;
      if (hasBattery) {
        ctx.setBusyState({
          kind: 'device',
          activity: {
            targetId: ac.aircraftId,
            deviceId: 'esc',
            phase: ActivityPhase.RecordingSettings,
          },
        });
        const outcome = await scanAircraftEscs({
          transport,
          registry: reg,
          aircraftId: ac.aircraftId,
          includeSettingsPage: true,
          onLog: (m) => log('esc', `record: ${m}`),
        });
        const scanned = escReadingsFrom(outcome.result);
        if (outcome.result.battery !== undefined) {
          ac.observeBattery(outcome.result.battery, outcome.result.escCount);
          ac.observeTelemetry({ battery: outcome.result.battery });
        }
        await readingsStore.merge(ac.aircraftId, { escs: scanned });
        for (const esc of outcome.result.escs) {
          if (esc.settingsPage !== undefined) {
            const sha256 = await byteStore.put(esc.settingsPage);
            const fp = await fingerprintEscSettings(esc.settingsPage);
            await reg.appendJournal(ac.aircraftId, {
              device: `esc-${esc.index}`,
              facet: 'settings',
              cause: 'capture',
              provenance: 'full settings page read off ESC EEPROM over 4-way interface',
              fingerprint: fp,
              content: { kind: 'bytes', sha256, bytes: esc.settingsPage.length },
              ...(esc.info?.version !== undefined ? { version: esc.info.version } : {}),
              ...(esc.info?.name !== undefined ? { note: esc.info.name } : {}),
            });
            recordedEscs += 1;
          } else if (esc.info?.raw !== undefined) {
            log(`esc-${esc.index}`, `record: full settings page unavailable — not stored as restorable backup`);
          }
        }
      }

      ctx.setBusyState({
        kind: 'device',
        activity: {
          targetId: ac.aircraftId,
          deviceId: 'fc',
          phase: ActivityPhase.RecordingSettings,
        },
      });
      shouldReconnect = true;
      const snapshot = await captureSettingsSnapshot({
        transport,
        manifest,
        registry: reg,
        aircraftId: ac.aircraftId,
      });
      const scope =
        recordedEscs > 0
          ? `${deviceLabel('fc')} + ${recordedEscs} ESC${recordedEscs === 1 ? '' : 's'}`
          : `${deviceLabel('fc')} only`;
      log('fc', `recorded ${snapshot.id} (${scope})`);
    } catch (error) {
      const message = errorMessage(error);
      log('fc', `record failed: ${message}`, 'error');
      ctx.setNotice(`Record failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      if (shouldReconnect) {
        await deps.reconnectAfterReboot('Flight Controller rebooting after recording history');
      } else {
        ctx.renderAll();
      }
    }
  }

  async function onExportSnapshot(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void> {
    if (snap.settingsDump === undefined) return;
    try {
      const reg = await registryPromise;
      const { loaded } = await loadSnapshotEscBytes(aircraft, snap, reg);
      if (loaded.length === 0) {
        downloadSnapshot(snap, aircraft.name);
        return;
      }

      const files: ZipEntryInput[] = [];
      const manifestFiles: Array<{ readonly name: string; readonly sha256: string; readonly bytes: number }> = [];

      const fcBytes = utf8.encode(exportFileBody(snap, aircraft.name));
      files.push({ name: 'fc-diff.txt', data: fcBytes });
      manifestFiles.push({
        name: 'fc-diff.txt',
        sha256: await sha256Hex(fcBytes),
        bytes: fcBytes.length,
      });

      for (const item of loaded) {
        const binName = `esc-${item.index}-settings.bin`;
        files.push({ name: binName, data: item.bytes });
        manifestFiles.push({
          name: binName,
          sha256: item.sha256,
          bytes: item.bytes.length,
        });

        const hasHeader = item.bytes.length > AM32_EEPROM_FIELD.SUB_REVISION;
        const eepromLayout = hasHeader ? (item.bytes[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0) : undefined;
        const meta = {
          index: item.index,
          device: item.entry.device,
          ...(item.entry.version !== undefined ? { version: item.entry.version } : {}),
          ...(item.entry.note !== undefined ? { name: item.entry.note } : {}),
          when: item.entry.when,
          sha256: item.sha256,
          bytes: item.bytes.length,
          ...(eepromLayout !== undefined ? { eepromLayout } : {}),
          ...(eepromLayout !== undefined
            ? { settings: parseAm32SettingsMap(item.bytes, eepromLayout) }
            : {}),
        };
        const jsonBytes = utf8.encode(JSON.stringify(meta, null, 2) + '\n');
        const jsonName = `esc-${item.index}-settings.json`;
        files.push({ name: jsonName, data: jsonBytes });
        manifestFiles.push({
          name: jsonName,
          sha256: await sha256Hex(jsonBytes),
          bytes: jsonBytes.length,
        });
      }

      const backupManifest = {
        format: 'heliup-backup',
        formatVersion: 1,
        aircraftName: aircraft.name,
        aircraftId: aircraft.id,
        ...(aircraft.stm32Uid !== undefined ? { stm32Uid: aircraft.stm32Uid } : {}),
        takenAt: snap.takenAt,
        snapshotId: snap.id,
        ...(snap.baselineId !== undefined ? { baselineId: snap.baselineId } : {}),
        versions: snap.versions,
        files: manifestFiles,
      };
      files.push({
        name: 'backup.json',
        data: utf8.encode(JSON.stringify(backupManifest, null, 2) + '\n'),
      });

      const zipName = backupZipFileName(aircraft.name, snap.takenAt);
      downloadBytes(zipName, buildZip(files), 'application/zip');
      log('fc', `exported ${zipName} (${deviceLabel('fc')} + ${loaded.length} ESC${loaded.length === 1 ? '' : 's'})`);
    } catch (error) {
      const message = errorMessage(error);
      log('fc', `export failed: ${message}`, 'error');
      ctx.setNotice(`Export failed: ${message}`, 'error');
    }
  }

  /**
   * Replays `dump` onto the connected flight controller and settles the arming
   * lines. Restore and copy both write through here.
   */
  async function writeFcSettings(
    aircraft: Aircraft,
    ac: NonNullable<ReturnType<ActionContext['getLiveSession']>>,
    transport: NonNullable<ActionContext['session']['transport']>,
    cli: CliSession,
    dump: string,
    verb: 'restore' | 'copy',
  ): Promise<Awaited<ReturnType<typeof restoreSettings>>> {
    const noun = verb === 'restore' ? 'Restore' : 'Copy';
    ctx.setBusyState({
      kind: 'device',
      activity: {
        targetId: aircraft.id,
        deviceId: 'fc',
        phase: ActivityPhase.RestoringSettings,
      },
    });
    const stm32Uid = ac.detect.identity.uid ?? aircraft.stm32Uid;
    const firmwareVersion = ac.detect.identity.fcVersion;
    const report = await restoreSettings({
      transport,
      cliSession: cli,
      dump,
      ...(stm32Uid !== undefined && firmwareVersion !== undefined
        ? { accCalibration: { stm32Uid, firmwareVersion } }
        : {}),
      onProgress: (sent, total) => {
        if (total > 0) {
          ctx.setBusyState({
            kind: 'device',
            activity: {
              targetId: aircraft.id,
              deviceId: 'fc',
              phase: ActivityPhase.RestoringSettings,
              percent: Math.round((sent / total) * 100),
            },
          });
        }
      },
      onLog: (m) => log('fc', `${verb}: ${m}`),
    });
    if (report.saveWarning !== undefined) {
      log('fc', `${verb}: ${report.saveWarning}`, 'warn');
      ctx.setNotice(`${noun} warning: ${report.saveWarning}`, 'error');
    }

    ctx.setBusyState(IDLE_BUSY);
    await deps.reconnectAfterReboot(`Flight Controller rebooting after ${verb}`);

    if (report.saved && report.errors.length === 0 && report.heldBack.length > 0) {
      const reconnectedTransport = session.transport;
      if (reconnectedTransport === undefined) {
        throw new Error(`${deviceLabel('fc')} did not reconnect to restore arming lines`);
      }
      ctx.setBusyState({
        kind: 'device',
        activity: {
          targetId: aircraft.id,
          deviceId: 'fc',
          phase: ActivityPhase.RestoringArming,
        },
      });
      const completed = await completeRestore({
        transport: reconnectedTransport,
        armingLines: report.heldBack,
        unresolvedCount: 0,
      });
      ctx.setBusyState(IDLE_BUSY);
      if (!completed.saved || completed.errors.length > 0) {
        log(
          'fc',
          `${verb}: arming completion did not finish cleanly (${completed.errors.length} rejected` +
            `${completed.saved ? '' : ', NOT saved'})`,
          'warn',
        );
        ctx.setNotice(
          `${noun} completed, but arming (BOXARM) could not be re-enabled (${completed.errors.length} rejected).`,
          'error',
        );
      } else {
        log('fc', `${verb}: restored ${report.heldBack.length} arming line(s) (BOXARM)`);
      }
      await deps.reconnectAfterReboot('Flight Controller rebooting after restoring arming lines');
    } else if (report.errors.length > 0) {
      const count = report.errors.length;
      log('fc', `${verb}: ${count} rejected line(s) — arming (BOXARM) withheld for safety`, 'warn');
      ctx.setNotice(
        `${noun} finished with ${count} rejected ${count === 1 ? 'line' : 'lines'}; arming (BOXARM) was withheld for safety.`,
        'error',
      );
    }
    return report;
  }

  async function onCopySettings(aircraft: Aircraft): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined || ac.aircraftId !== aircraft.id) return;
    const reg = await registryPromise;
    const sources = copySources(reg.listAircraft(), aircraft.id);
    if (sources.length === 0) return;
    const source = await chooseDialog({
      title: 'Copy settings from…',
      options: sources.map((s) => ({ label: s.label, value: s })),
    });
    if (source === undefined) return;

    let cli: CliSession | undefined;
    const leaveCli = async (): Promise<void> => {
      await cli?.exit().catch(() => undefined);
      await deps.reconnectAfterReboot('Flight Controller leaving CLI without copying');
    };
    try {
      ctx.setBusyState({
        kind: 'device',
        activity: { targetId: aircraft.id, deviceId: 'fc', phase: ActivityPhase.ReadingSettings },
      });
      cli = await CliSession.enter(transport);
      const liveDump = await cli.diffAll();
      ctx.setBusyState(IDLE_BUSY);

      const copied = copySettingsDump(source.dump, liveDump);
      if (!copied.ok) {
        const why = COPY_REFUSALS[copied.reason];
        log('fc', `copy refused: ${why}`, 'warn');
        ctx.setNotice(why, 'error');
        await leaveCli();
        return;
      }
      const diff = diffCopiedSettings(liveDump, copied.dump);
      if (diff.changedCount === 0) {
        ctx.setNotice(`These settings already match ${source.name}.`, 'info');
        await leaveCli();
        return;
      }
      const confirmed = await confirmDialog({
        title: `Copy settings from ${source.name}`,
        diff,
        warning: 'This will overwrite your flight controller settings and reboot the flight controller.',
        confirmLabel: 'Copy',
        tone: 'danger',
      });
      if (!confirmed) {
        await leaveCli();
        return;
      }

      // The backup comes first: if it cannot be stored, nothing is written.
      const current = reg.getAircraft(aircraft.id);
      const baselineId = baselineDescribingAircraft(manifest, current);
      await reg.addSnapshot(aircraft.id, {
        ...(baselineId !== undefined ? { baselineId } : {}),
        versions: detectedVersionsOf(current),
        settingsDump: liveDump,
        note: `Before copying settings from ${source.name}`,
      });

      const report = await writeFcSettings(aircraft, ac, transport, cli, copied.dump, 'copy');
      if (report.saveWarning === undefined && report.errors.length === 0) {
        log('fc', `copied settings from ${source.name} (${report.commandsSent} commands)`);
      }
    } catch (error) {
      cli?.dispose();
      const message = errorMessage(error);
      log('fc', `copy failed: ${message}`, 'error');
      ctx.setNotice(`Copy failed: ${message}`, 'error');
      if (!session.isLive) {
        await deps.reconnectAfterReboot('Flight Controller recovering after copy error');
      }
    } finally {
      ctx.setBusyState(IDLE_BUSY);
    }
  }

  async function onRestoreSnapshot(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined || snap.settingsDump === undefined) return;

    const reg = await registryPromise;
    const { loaded: escTargets } = await loadSnapshotEscBytes(aircraft, snap, reg);
    const batt = ac.batteryIfFresh();
    const hasBattery = batt !== undefined && batt.voltage > 0;
    const restoreEscs = escTargets.length > 0 && hasBattery;

    // Read the aircraft's ACTUAL live settings so the confirmation dialog shows
    // a real diff against what is on the hardware right now, never a raw 1000-line dump.
    let liveEscPages: Array<{ readonly index: number; readonly bytes: Uint8Array }> | undefined;
    let cli: CliSession | undefined;
    let liveDump: string;
    try {
      if (restoreEscs) {
        ctx.setBusyState({
          kind: 'device',
          activity: { targetId: ac.aircraftId, deviceId: 'esc', phase: ActivityPhase.ReadingSettings },
        });
        const escOutcome = await scanAircraftEscs({
          transport,
          registry: reg,
          aircraftId: ac.aircraftId,
          includeSettingsPage: true,
          onLog: (m) => log('fc', `restore diff: ${m}`),
        });
        liveEscPages = escOutcome.result.escs
          .filter((e) => e.settingsPage !== undefined)
          .map((e) => ({ index: e.index, bytes: e.settingsPage! }));
      }
      ctx.setBusyState({
        kind: 'device',
        activity: { targetId: ac.aircraftId, deviceId: 'fc', phase: ActivityPhase.ReadingSettings },
      });
      cli = await CliSession.enter(transport);
      liveDump = await cli.diffAll();
    } catch (error) {
      cli?.dispose();
      ctx.setBusyState(IDLE_BUSY);
      const message = errorMessage(error);
      log('fc', `restore diff failed: ${message}`, 'error');
      ctx.setNotice(`Could not read current settings: ${message}`, 'error');
      return;
    } finally {
      ctx.setBusyState(IDLE_BUSY);
    }

    const fcDiff = diffSettingsDumps(liveDump, snap.settingsDump);
    const diff = restoreEscs
      ? combineSettingsDiff(
          fcDiff,
          diffEscSettingsPages(
            liveEscPages,
            escTargets.map((e) => ({ index: e.index, bytes: e.bytes })),
          ),
          true,
        )
      : fcDiff;

    let confirmed: boolean;
    if (restoreEscs) {
      const escList = escTargets.map((e) => `ESC ${e.index}`).join(', ');
      confirmed = await confirmDialog({
        title: `Restore ${deviceLabel('fc')} + ESC settings`,
        diff,
        warning: `This will overwrite your flight controller and ESC settings (${escList}) and reboot the flight controller. Remove the main and tail blades before continuing.`,
        confirmLabel: 'Restore',
        tone: 'danger',
      });
    } else if (escTargets.length > 0) {
      confirmed = await confirmDialog({
        title: 'No flight battery detected',
        diff,
        warning:
          'No flight battery is sensed, so only the flight controller settings can be restored now. Connect a flight battery to restore ESC settings too.',
        confirmLabel: `Restore ${deviceLabel('fc')} only`,
        tone: 'danger',
      });
    } else {
      confirmed = await confirmDialog({
        title: `Restore ${deviceLabel('fc')} settings`,
        diff,
        warning:
          'This will overwrite your flight controller settings and reboot the flight controller.',
        confirmLabel: 'Restore',
        tone: 'danger',
      });
    }
    if (!confirmed) {
      await cli.exit().catch(() => undefined);
      await deps.reconnectAfterReboot('Flight Controller leaving CLI after cancelled restore');
      return;
    }

    try {
      const report = await writeFcSettings(aircraft, ac, transport, cli, snap.settingsDump, 'restore');

      if (restoreEscs) {
        const reconnectedTransport = session.transport;
        if (reconnectedTransport === undefined) {
          throw new Error(`${deviceLabel('fc')} did not reconnect to restore ESC settings`);
        }
        ctx.setBusyState({
          kind: 'device',
          activity: {
            targetId: aircraft.id,
            deviceId: 'esc',
            phase: ActivityPhase.PreparingSettings,
          },
        });
        await enterPassthroughSamplingPack(reconnectedTransport, (m) => log('fc', `restore: ${m}`));
        const client = new FourWayClient(reconnectedTransport, { timeoutMs: 5000 });
        client.attach();
        const touchedIndices: number[] = [];
        try {
          for (const item of escTargets) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: ac.aircraftId,
                deviceId: `esc-${item.index}`,
                phase: ActivityPhase.RestoringSettings,
              },
            });
            touchedIndices.push(item.index);
            const outcome = await restoreAircraftEscSettings({
              transport: reconnectedTransport,
              passthrough: { client },
              escIndex: item.index,
              page: item.bytes,
              confirm: async () => true,
              journal: {
                registry: reg,
                aircraftId: ac.aircraftId,
                note: `Restored alongside Flight Controller snapshot ${snap.id}`,
              },
              onLog: (m) => log(`esc-${item.index}`, `restore: ${m}`),
            });
            if (!outcome.verified) {
              throw new Error(`ESC ${item.index} settings verification failed`);
            }
          }
          for (const index of touchedIndices) {
            await client.resetDevice(index, 2).catch((err) => {
              log(`esc-${index}`, `restore: did not acknowledge bootloader exit (${errorMessage(err)})`);
            });
          }
        } finally {
          await client.exit().catch(() => undefined);
          client.detach();
          ctx.setBusyState(IDLE_BUSY);
        }
      }

      if (report.saveWarning === undefined && report.errors.length === 0) {
        const scope = restoreEscs
          ? `${deviceLabel('fc')} + ${escTargets.length} ESC${escTargets.length === 1 ? '' : 's'}`
          : `${deviceLabel('fc')} only`;
        log(
          'fc',
          `restored ${snap.id} (${scope}, ${report.commandsSent} commands, ${report.errors.length} errors)`,
        );
      }
    } catch (error) {
      cli.dispose();
      const message = errorMessage(error);
      log('fc', `restore failed: ${message}`, 'error');
      ctx.setNotice(`Restore failed: ${message}`, 'error');
      ctx.setBusyState(IDLE_BUSY);
      if (!session.isLive) {
        await deps.reconnectAfterReboot('Flight Controller recovering after restore error');
      }
    }
  }

  async function onRenameHistoryEntry(
    machineId: string,
    entryId: string,
    note: string | undefined,
  ): Promise<void> {
    try {
      const reg = await registryPromise;
      await reg.setJournalNote(machineId, entryId, note);
      const trimmed = note?.trim();
      log('fc', trimmed ? `labeled checkpoint "${trimmed}"` : 'cleared checkpoint label');
      ctx.renderAll();
    } catch (error) {
      const message = errorMessage(error);
      log('fc', `rename checkpoint failed: ${message}`, 'error');
      ctx.setNotice(`Could not save label: ${message}`, 'error');
    }
  }

  async function onCompareWithLive(aircraft: Aircraft, snap: SettingsSnapshot): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined || snap.settingsDump === undefined) return;

    const reg = await registryPromise;
    const { loaded: escTargets } = await loadSnapshotEscBytes(aircraft, snap, reg);
    const batt = ac.batteryIfFresh();
    const hasBattery = batt !== undefined && batt.voltage > 0;
    const compareEscs = escTargets.length > 0 && hasBattery;

    let liveEscPages: Array<{ readonly index: number; readonly bytes: Uint8Array }> | undefined;
    let cli: CliSession | undefined;
    let liveDump: string;
    let shouldReconnect = false;
    try {
      if (compareEscs) {
        ctx.setBusyState({
          kind: 'device',
          activity: {
            targetId: aircraft.id,
            deviceId: 'esc',
            phase: ActivityPhase.ReadingSettings,
          },
        });
        const escOutcome = await scanAircraftEscs({
          transport,
          registry: reg,
          aircraftId: ac.aircraftId,
          includeSettingsPage: true,
          onLog: (m) => log('fc', `compare: ${m}`),
        });
        liveEscPages = escOutcome.result.escs
          .filter((e) => e.settingsPage !== undefined)
          .map((e) => ({ index: e.index, bytes: e.settingsPage! }));
      }
      ctx.setBusyState({
        kind: 'device',
        activity: {
          targetId: aircraft.id,
          deviceId: 'fc',
          phase: ActivityPhase.ReadingSettings,
        },
      });
      shouldReconnect = true;
      cli = await CliSession.enter(transport);
      liveDump = await cli.diffAll();
      await cli.exit().catch(() => undefined);

      const fcDiff = diffSettingsDumps(liveDump, snap.settingsDump);
      const escDiff = compareEscs
        ? diffEscSettingsPages(
            liveEscPages,
            escTargets.map((e) => ({ index: e.index, bytes: e.bytes })),
          )
        : undefined;
      const diff =
        escDiff !== undefined ? combineSettingsDiff(fcDiff, escDiff, true) : fcDiff;

      ctx.setLiveRestoreDiff({
        targetId: aircraft.id,
        snapshotId: snap.id,
        fcDiff,
        ...(escDiff !== undefined ? { escDiff } : {}),
        diff,
        measuredAt: new Date().toISOString(),
        ...(liveEscPages !== undefined ? { escPages: liveEscPages } : {}),
      });
      log('fc', `compared ${snap.id} with live ${deviceLabel('fc')} (${diff.changedCount} differences)`);
    } catch (error) {
      cli?.dispose();
      const message = errorMessage(error);
      log('fc', `compare failed: ${message}`, 'error');
      ctx.setNotice(`Could not read current settings: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      if (shouldReconnect) {
        await deps.reconnectAfterReboot('Flight Controller leaving CLI after live comparison');
      } else {
        ctx.renderMain();
      }
    }
  }

  return {
    onRecordHistory,
    onExportSnapshot,
    onRestoreSnapshot,
    onCopySettings,
    onRenameHistoryEntry,
    onCompareWithLive,
  };
}
