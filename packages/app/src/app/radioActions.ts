// SPDX-License-Identifier: GPL-3.0-only

import { formatBytes as formatBackupSize, readZip, slugify, type Radio, type Registry } from '@heliup/core';
import {
  backupRadioSdCard,
  describeRadioMount,
  fetchVerifiedArtifact,
  flashRadioEdgeTx,
  mountRadio,
  rebootEdgeTxToDfu,
  syncRadioSuite,
  type RadioMount,
  type RadioSdBackupResult,
} from '@heliup/flows';
import { EDGETX_CLI_BAUD, parseEdgeTxFwIndex } from '@heliup/upstream';
import {
  flashElrsTxController,
  resolveElrsBundle,
  resolveElrsFlashBinding,
  scanElrsTxController,
} from '../controllers/elrsController.js';
import { vendoredArtifactPath } from '../flash/artifacts.js';
import {
  canMountSdCard,
  ensureSdRadioMarker,
  pickSdCard,
  readSdRadioMarker,
} from '../radio/fsVolume.js';
import { acquireDfuTransport } from '../transport/acquireDfu.js';
import { WebSerialTransport, getAuthorizedPort } from '../transport/webserial.js';
import { downloadBytes, downloadJson } from '../ui/files.js';
import { buildZip } from '../ui/zip.js';
import type { ActionContext } from './actions.js';
import { chooseDialog, confirmDialog, elrsFlashDialog } from './dialog.js';
import { bytesToBase64, errorMessage, hasWebUsb } from './dom.js';
import {
  ActivityPhase,
  IDLE_BUSY,
  baselineForElrsRadio,
  baselineForRadioFw,
  baselineForRadioLua,
  deviceLabel,
  firmwareFamilyLabel,
} from './state.js';

export interface RadioActions {
  onApplyRadioTemplate(radioId: string, chosen: string | undefined): Promise<void>;
  onRenameRadio(radioId: string, name: string): Promise<void>;
  onOpenSd(): Promise<void>;
  onBackupRadioSd(radio: Radio): Promise<void>;
  onFlashRadioFw(radio: Radio): Promise<void>;
  onSyncRadioLua(radio: Radio): Promise<void>;
  onScanRadioRf(): Promise<void>;
  onFlashRadioRf(radio: Radio): Promise<void>;
}

function radioBackupZipName(radioName: string, now = new Date()): string {
  const slug = slugify(radioName, 'radio');
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `heliup-radio-backup-${slug}-${dateStamp}.zip`;
}

export function createRadioActions(ctx: ActionContext): RadioActions {
  const { manifest, registryPromise, log } = ctx;

  async function runRadioSdBackup(
    radio: Radio,
    mount: RadioMount,
    reg: Registry,
  ): Promise<RadioSdBackupResult> {
    const result = await backupRadioSdCard({
      mount,
      registry: reg,
      onLog: (m) => log('sd', `backup: ${m}`),
    });
    const zipBytes = buildZip(result.files.map((f) => ({ name: f.path, data: f.data })));
    const fileName = radioBackupZipName(radio.name);
    downloadBytes(fileName, zipBytes, 'application/zip');
    log('sd', `downloaded ${fileName} (${formatBackupSize(zipBytes.byteLength)})`);
    return result;
  }

  async function onBackupRadioSd(radio: Radio): Promise<void> {
    const mount = ctx.getRadioMount();
    if (mount === undefined || mount.radio.id !== radio.id) return;
    ctx.setBusyState({
      kind: 'device',
      activity: {
        targetId: radio.id,
        deviceId: 'sd',
        phase: ActivityPhase.BackingUpUserData,
      },
    });
    try {
      const reg = await registryPromise;
      const result = await runRadioSdBackup(radio, mount, reg);
      if (result.includedDirs.length === 0) {
        ctx.setNotice('No user-data folders were found on the SD card.', 'info');
      } else {
        const countLabel = `${result.files.length} file${result.files.length === 1 ? '' : 's'}`;
        const dirs = result.includedDirs.join(', ');
        const unreadSuffix =
          result.unreadable.length > 0
            ? ` (${result.unreadable.length} unreadable)`
            : '';
        ctx.setNotice(
          `Backed up ${countLabel} (${formatBackupSize(result.totalBytes)}) from ${dirs}${unreadSuffix}.`,
          'ok',
        );
      }
    } catch (error) {
      const message = errorMessage(error);
      log('sd', `backup failed: ${message}`, 'error');
      ctx.setNotice(`${deviceLabel('sd')} backup failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onApplyRadioTemplate(
    radioId: string,
    chosen: string | undefined,
  ): Promise<void> {
    const reg = await registryPromise;
    const template = chosen !== undefined ? manifest.tryBaseline(chosen) : undefined;
    if (chosen !== undefined && template === undefined) {
      ctx.setNotice(`Unknown template ${chosen}`, 'error');
      return;
    }
    await reg.applyRadioTemplate(radioId, template);
    log('sd', template !== undefined ? `radio template ${template.id} applied` : 'radio template cleared');
    ctx.renderAll();
  }

  async function onRenameRadio(radioId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (trimmed === '') return;
    const reg = await registryPromise;
    const updated = await reg.renameRadio(radioId, trimmed);
    log('sd', `renamed transmitter to ${updated.name}`);
    ctx.renderAll();
  }

  async function onOpenSd(): Promise<void> {
    if (!canMountSdCard()) {
      ctx.setNotice('File System Access API is unavailable in this browser.', 'error');
      return;
    }
    // On the card's row when a transmitter is on screen; a first mount has no row yet.
    const shown = ctx.getSelection();
    ctx.setBusyState(
      shown?.kind === 'radio'
        ? {
            kind: 'device',
            activity: { targetId: shown.id, deviceId: 'sd', phase: ActivityPhase.Scanning },
          }
        : { kind: 'global', label: 'Reading SD card…' },
    );
    try {
      const volume = await pickSdCard();
      if (volume === undefined) return;
      const reg = await registryPromise;
      const markerId = await readSdRadioMarker(volume);
      const matchedRadio =
        markerId !== undefined ? reg.listRadios().find((r) => r.id === markerId) : undefined;
      const mount = await mountRadio({
        volume,
        registry: reg,
        ...(matchedRadio?.sdId !== undefined ? { newCardId: () => matchedRadio.sdId! } : {}),
        onLog: (m) => log('sd', `${m}`),
      });
      await ensureSdRadioMarker(volume, mount.radio.id);
      ctx.setRadioMount(mount);
      ctx.setSelection({ kind: 'radio', id: mount.radio.id });
      ctx.setRadioMode('sd');
      ctx.selectRadioTab('overview');
      log('sd', `${mount.radio.name} · ${describeRadioMount(mount)}`);
    } catch (error) {
      const message = errorMessage(error);
      log('sd', `${message}`, 'error');
      ctx.setNotice(`SD card error: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onSyncRadioLua(radio: Radio): Promise<void> {
    const mount = ctx.getRadioMount();
    if (mount === undefined || mount.radio.id !== radio.id) return;
    const baseline = baselineForRadioLua(radio, manifest);
    if (baseline === undefined) {
      ctx.setNotice('No release is available in the manifest.', 'error');
      return;
    }
    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: radio.id, deviceId: 'sd', phase: ActivityPhase.SyncingPackages },
    });
    try {
      const reg = await registryPromise;
      if (radio.appliedTemplate === undefined) {
        await reg.applyRadioTemplate(radio.id, baseline);
        log('sd', `applied release ${baseline.id} to ${radio.name}`);
      }
      const outcome = await syncRadioSuite({
        mount,
        baseline,
        journal: { registry: reg },
        locate: vendoredArtifactPath,
        confirm: () =>
          confirmDialog({
            title: `Update ${firmwareFamilyLabel('sd')} Suite`,
            rows: [
              ['Transmitter', radio.name],
              ['Lua suite', baseline.installTarget('lua-suite') ?? baseline.id],
            ],
            note: 'A backup of your current scripts will be downloaded before anything is written to the SD card.',
            confirmLabel: 'Update Suite',
            tone: 'primary',
          }),
        saveBackup: async (backup) => {
          downloadJson(`heliup-lua-backup-${backup.planId}.json`, {
            planId: backup.planId,
            takenAt: backup.takenAt,
            files: backup.files.map((f) => ({ path: f.path, base64: bytesToBase64(f.data) })),
          });
        },
        onLog: (m) => log('sd', `${m}`),
        onProgress: (done, total) => {
          if (total > 0) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: radio.id,
                deviceId: 'sd',
                phase: ActivityPhase.SyncingPackages,
                percent: Math.round((done / total) * 100),
              },
            });
          }
        },
      });
      if (outcome.ranWrites) {
        ctx.setRadioMount(
          await mountRadio({
            volume: mount.volume,
            registry: reg,
            onLog: (m) => log('sd', `${m}`),
          }),
        );
      }
      log(
        'sd',
        outcome.ranWrites
          ? `${firmwareFamilyLabel('sd')} synced to ${outcome.plan.targetVersion}`
          : 'Already up to date',
      );
    } catch (error) {
      const message = errorMessage(error);
      log('sd', `sync failed: ${message}`, 'error');
      ctx.setNotice(`${firmwareFamilyLabel('sd')} sync failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onScanRadioRf(): Promise<void> {
    const sel = ctx.getSelection();
    const mount = ctx.getRadioMount();
    const radioId = sel?.kind === 'radio' ? sel.id : mount?.radio.id;
    if (radioId !== undefined) {
      ctx.setBusyState({
        kind: 'device',
        activity: { targetId: radioId, deviceId: 'rf', phase: ActivityPhase.Scanning },
      });
    } else {
      ctx.setBusyState({ kind: 'global', label: `Scanning ${deviceLabel('rf')}…` });
    }
    try {
      const reg = await registryPromise;
      const result = await scanElrsTxController({
        registry: reg,
        ...(radioId !== undefined ? { radioId } : {}),
        dialogs: {
          confirmScanTx: async () => true,
        },
        onLog: (m) => log('rf', `scan: ${m}`),
      });
      if (result.status === 'cancelled') return;
      if (result.status === 'error') {
        if (radioId !== undefined) ctx.setDeviceLive(radioId, 'rf', false);
        log('rf', `scan failed: ${result.message}`, 'error');
        ctx.setNotice(`${deviceLabel('rf')} scan failed: ${result.message}`, 'error');
        return;
      }
      const targetRadioId =
        result.matchedRadioId ??
        radioId ??
        (() => {
          const selNow = ctx.getSelection();
          if (selNow?.kind === 'radio') return selNow.id;
          const radios = [...reg.listRadios()].sort((a, b) => a.name.localeCompare(b.name));
          return radios[0]?.id;
        })();
      if (result.matchedRadioId !== undefined) {
        ctx.setSelection({ kind: 'radio', id: result.matchedRadioId });
      } else if (radioId !== undefined) {
        ctx.setSelection({ kind: 'radio', id: radioId });
      } else if (ctx.getSelection() === undefined && targetRadioId !== undefined) {
        ctx.setSelection({ kind: 'radio', id: targetRadioId });
      }
      if (result.outcome.version !== undefined) {
        if (targetRadioId !== undefined) ctx.setDeviceLive(targetRadioId, 'rf', true);
        ctx.setRadioMode('rf');
        ctx.selectRadioTab('overview');
        log(
          'rf',
          `${deviceLabel('rf')}: ${result.outcome.name ?? firmwareFamilyLabel('rf')} ${result.outcome.version}`,
        );
      } else {
        if (targetRadioId !== undefined) ctx.setDeviceLive(targetRadioId, 'rf', false);
        log('rf', `${deviceLabel('rf')} scan: no response over EdgeTX passthrough`);
        ctx.setNotice(
          `No ${deviceLabel('rf')} answered. Make sure the internal module is enabled on the active model, reboot the transmitter, and try again.`,
          'error',
        );
      }
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onFlashRadioRf(radio: Radio): Promise<void> {
    const bundle = resolveElrsBundle(baselineForElrsRadio(radio, manifest));
    if (bundle === undefined) {
      ctx.setNotice(`No pinned ${firmwareFamilyLabel('rf')} bundle in manifest.`, 'error');
      return;
    }
    const reg = await registryPromise;
    const saved = reg.elrsDefaults();
    const chosen = await elrsFlashDialog({
      title: `Flash ${deviceLabel('rf')}`,
      version: bundle.version,
      ...(saved !== undefined ? { defaultDomain: saved.domain } : {}),
      ...(saved?.uid !== undefined ? { savedUid: saved.uid } : {}),
      warning: `The ${deviceLabel('rf')} cannot be backed up first, and you will need to reboot the transmitter after flashing completes.`,
    });
    if (chosen === undefined) return;
    const binding = resolveElrsFlashBinding(chosen);
    await reg.setElrsDefaults({
      domain: chosen.domain,
      ...(binding.uid !== undefined ? { uid: binding.uid } : {}),
    });
    const regulatoryDomain = chosen.domain === 'lbt' ? 'LBT' : 'FCC';
    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: radio.id, deviceId: 'rf', phase: ActivityPhase.FlashingFirmware },
    });
    try {
      const result = await flashElrsTxController({
        registry: reg,
        radioId: radio.id,
        bundle,
        domain: regulatoryDomain,
        ...(binding.phrase !== undefined ? { phrase: binding.phrase } : {}),
        dialogs: {
          chooseDomain: async () => regulatoryDomain,
          chooseBindingMode: async () => binding.bindingMode,
          promptBindingPhrase: async () => binding.phrase,
          confirmScanTx: async () => true,
          confirmFlashRx: async () => true,
          confirmFlashTx: async () => true,
        },
        onLog: (m) => log('rf', `flash: ${m}`),
        onProgress: (written, total) => {
          if (total > 0) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: radio.id,
                deviceId: 'rf',
                phase: ActivityPhase.FlashingFirmware,
                percent: Math.round((written / total) * 100),
              },
            });
          }
        },
      });
      if (result.status === 'cancelled') return;
      const msg =
        result.status === 'flashed'
          ? `${deviceLabel('rf')} flashed to ${result.outcome.facts.targetVersion}`
          : `${deviceLabel('rf')} flash ${result.status}: ${result.message}`;
      if (result.status === 'flashed') {
        log('rf', msg);
      } else {
        ctx.setNotice(msg, 'error');
      }
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onFlashRadioFw(radio: Radio): Promise<void> {
    if (!hasWebUsb()) {
      ctx.setNotice('This browser does not expose WebUSB for STM32 DFU flashing.', 'error');
      return;
    }
    const baseline = baselineForRadioFw(radio, manifest);
    const artifact = baseline?.artifactFor('edgetx', 'radio-fw');
    const version = baseline?.installTarget('edgetx');
    if (baseline === undefined || artifact === undefined || version === undefined) {
      ctx.setNotice(`No ${firmwareFamilyLabel('fw')} firmware bundle is pinned for this release.`, 'error');
      return;
    }

    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: radio.id, deviceId: 'fw', phase: ActivityPhase.PreparingUpdate },
    });
    try {
      const reg = await registryPromise;
      log('fw', `fetching ${firmwareFamilyLabel('fw')} ${version} firmware bundle…`);
      const bundleBytes = await fetchVerifiedArtifact(artifact, vendoredArtifactPath);
      log('fw', `verified ${firmwareFamilyLabel('fw')} ${version} (${(bundleBytes.byteLength / (1024 * 1024)).toFixed(1)} MiB)`);

      let boardFlavour = radio.boardFlavour;
      if (boardFlavour === undefined) {
        const entries = await readZip(bundleBytes);
        const fwIndex = entries.find((entry) => !entry.directory && /(^|\/)fw\.json$/i.test(entry.name));
        if (fwIndex === undefined) {
          throw new Error(`${firmwareFamilyLabel('fw')} release bundle is missing fw.json.`);
        }
        const targets = parseEdgeTxFwIndex(fwIndex.data);
        const needle = radio.name.trim().toLowerCase();
        const matched = targets.find(
          (t) =>
            t.flavour.toLowerCase() === needle ||
            t.prefix.toLowerCase() === needle ||
            t.displayName.toLowerCase() === needle,
        );
        if (matched !== undefined) {
          boardFlavour = matched.flavour;
        } else {
          boardFlavour = await chooseDialog<string>({
            title: `Select ${deviceLabel('fw')} target`,
            lede: `Choose the hardware target for ${radio.name}.`,
            options: targets.map((t) => ({
              label: `${t.displayName} (${t.flavour})`,
              value: t.flavour,
            })),
          });
          if (boardFlavour === undefined) {
            log('fw', `${firmwareFamilyLabel('fw')} flash cancelled — no board target selected`);
            return;
          }
        }
      }

      const mountedForRadio = ctx.getRadioMount()?.radio.id === radio.id ? ctx.getRadioMount() : undefined;
      const outcome = await flashRadioEdgeTx({
        bundle: { bytes: bundleBytes, artifact, version },
        boardFlavour,
        registry: reg,
        radioId: radio.id,
        onLog: (m) => log('fw', `${m}`),
        onProgress: ({ bytesTransferred, totalBytes }) => {
          if (totalBytes > 0) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: radio.id,
                deviceId: 'fw',
                phase: ActivityPhase.FlashingFirmware,
                percent: Math.round((bytesTransferred / totalBytes) * 100),
              },
            });
          }
        },
        confirm: (facts) =>
          confirmDialog({
            title: `Update ${deviceLabel('fw')}`,
            rows: [
              ['Transmitter', radio.name],
              ['Target', `${facts.displayName} (${facts.boardFlavour})`],
              [
                'Version',
                facts.currentVersion !== undefined
                  ? `${facts.currentVersion} → ${facts.targetVersion}`
                  : facts.targetVersion,
              ],
              ['Image', `${facts.fileName} (${Math.round(facts.totalBytes / 1024)} KiB)`],
              ['Bundle SHA-256', `${facts.bundleSha256.slice(0, 12)}…`],
            ],
            note:
              mountedForRadio !== undefined
                ? `A backup of your SD card user data will be downloaded first, then ${firmwareFamilyLabel('fw')} ${facts.targetVersion} will be written over STM32 DFU and verified by read-back.`
                : `This writes ${firmwareFamilyLabel('fw')} ${facts.targetVersion} directly to internal flash over STM32 DFU and verifies every byte by read-back.`,
            confirmLabel: `Flash ${facts.targetVersion}`,
            tone: 'danger',
          }),
        openDfu: async () => {
          if (mountedForRadio !== undefined) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: radio.id,
                deviceId: 'sd',
                phase: ActivityPhase.BackingUpUserData,
              },
            });
            await runRadioSdBackup(radio, mountedForRadio, reg);
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: radio.id,
                deviceId: 'fw',
                phase: ActivityPhase.PreparingUpdate,
              },
            });
          }
          let rebooted = false;
          const authorizedPort = await getAuthorizedPort();
          if (authorizedPort !== undefined) {
            const serial = new WebSerialTransport(authorizedPort, { baudRate: EDGETX_CLI_BAUD });
            try {
              await serial.open();
              rebooted = await rebootEdgeTxToDfu(serial, {
                timeoutMs: 500,
                onLog: (m) => log('fw', `${m}`),
              });
            } catch (error) {
              log('fw', `serial reboot probe skipped (${errorMessage(error)})`);
            } finally {
              if (rebooted) {
                serial.abandon();
              } else {
                await serial.close().catch(() => undefined);
              }
            }
          }

          if (!rebooted) {
            const ready = await confirmDialog({
              title: `Enter ${deviceLabel('fw')} DFU Mode`,
              note: 'Power off your transmitter and connect USB to enter STM32 DFU mode, then click Select DFU device.',
              confirmLabel: 'Select DFU device',
              tone: 'primary',
            });
            if (!ready) {
              throw new Error(`Cancelled before opening the DFU device; nothing was written.`);
            }
          }

          return acquireDfuTransport(
            `acquiring STM32 DFU device for ${firmwareFamilyLabel('fw')} ${version}`,
            (m) => log('fw', `${m}`),
            undefined,
            {
              title: `Select ${radio.name} in DFU mode`,
              body: [
                'Power off your transmitter and connect USB to enter STM32 DFU mode, then choose the device below.',
                'Nothing has been erased yet. Cancelling here leaves the transmitter untouched.',
                'Choose the device named "STM32  BOOTLOADER" (0483:df11).',
              ],
            },
            { eraseAll: false },
          );
        },
      });

      if (outcome.status === 'flashed') {
        ctx.setDeviceLive(radio.id, 'fw', true);
        log('fw', `${deviceLabel('fw')} flashed to ${outcome.facts.targetVersion}`);
      } else {
        log('fw', `${deviceLabel('fw')} flash cancelled (${outcome.reason})`);
      }
    } catch (error) {
      const message = errorMessage(error);
      log('fw', `update failed: ${message}`, 'error');
      ctx.setNotice(`${firmwareFamilyLabel('fw')} flash failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  return {
    onApplyRadioTemplate,
    onRenameRadio,
    onOpenSd,
    onBackupRadioSd,
    onFlashRadioFw,
    onSyncRadioLua,
    onScanRadioRf,
    onFlashRadioRf,
  };
}
