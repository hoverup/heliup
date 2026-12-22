// SPDX-License-Identifier: GPL-3.0-only

/**
 * The order an ESC firmware update has to happen in, when the operator has one
 * helicopter and no spare ESC.
 *
 * Every individual piece already existed — the plan, the read-back, the flash,
 * the verify. What did not exist was anything making them happen in the right
 * order, with the refusals in front rather than behind. This is that:
 *
 *   1. refuse on a flat pack, BEFORE anything else
 *   2. identify the ESC and work out the flash plan (refuses if unsafe)
 *   3. read the whole current application region back and hand it to the
 *      caller to persist — a byte-exact restore image
 *   4. show the plan and require an explicit yes
 *   5. erase, write
 *   6. read the settings page back and prove it survived
 *   7. verify the application region against the image
 *
 * Steps 1 to 4 all happen before the first page erase. That is the property
 * worth stating plainly: every way this flow can say no, it says no while the
 * ESC is still untouched.
 */

import { FourWayClient, LOW_CELL_VOLTAGE, cellVoltage, type BatteryState } from '@heliup/core';
import {
  AM32_EEPROM_FIELD,
  AM32_EEPROM_LAYOUT,
  AM32_NAME_SIZE,
  AM32_WRITE_BLOCK,
  flashAm32,
  parseAm32DeviceInfo,
  resetAm32,
  verifyAm32,
  type Am32FlashProgress,
} from './am32.js';
import { readAm32SettingsPage, restoreAm32Settings } from './am32Settings.js';
import { describeAm32Plan, planAm32Flash, type Am32FlashPlan } from './am32Plan.js';

/** STM32 flash is mapped here; Intel HEX addresses for these parts are absolute. */
export const MCU_FLASH_BASE = 0x08000000;

export class Am32BatteryError extends Error {
  constructor(detail: string) {
    super(`refusing to flash the ESC: ${detail}`);
    this.name = 'Am32BatteryError';
  }
}

/**
 * A settings edit heliup cannot make sense of — an unknown field or a value
 * that is not a byte. Raised before the backup and before the first erase.
 */
export class Am32SettingsEditError extends Error {
  constructor(detail: string) {
    super(`refusing the settings that go with this image: ${detail} — nothing was erased`);
    this.name = 'Am32SettingsEditError';
  }
}

/**
 * One named setting to put in the settings page once the new image verifies,
 * by its `AM32_EEPROM_LAYOUT` name.
 */
export interface Am32SettingsEdit {
  readonly field: string;
  readonly value: number;
}

/** What happened to the settings that came with the image. */
export interface Am32SettingsEditOutcome {
  /** Only the fields whose byte actually differed — an equal byte is not written. */
  readonly changes: readonly {
    readonly field: string;
    readonly offset: number;
    readonly from: number;
    readonly to: number;
  }[];
  /** The page was written and an independent read matched it. */
  readonly verified: boolean;
  /** Why nothing was written, when the edits were deliberately not made. */
  readonly skipped?: string;
  /** Why the write failed, when it was attempted and did not verify. */
  readonly error?: string;
}

/**
 * AM32 resets offsets 0x05..0x10 to its own defaults on the first boot of a
 * page older than layout 3 (`loadEEpromSettings()`, `eeprom_version < 3`, in
 * v2.20 through v2.22 — those bytes held the old firmware name). A value
 * written there before that boot would be silently thrown away, so heliup
 * refuses to claim it set one.
 */
const AM32_EDITS_SURVIVE_FROM_LAYOUT = 3;

export class Am32NotConfirmedError extends Error {
  constructor() {
    super('ESC flash not confirmed — nothing was erased');
    this.name = 'Am32NotConfirmedError';
  }
}

/** The supplied image is not laid out where this ESC's application lives. */
export class Am32ImageAddressError extends Error {
  constructor(detail: string) {
    super(`refusing to flash the ESC: ${detail}`);
    this.name = 'Am32ImageAddressError';
  }
}

export class Am32BackupError extends Error {
  constructor(detail: string) {
    super(`refusing to flash the ESC without a backup: ${detail}`);
    this.name = 'Am32BackupError';
  }
}

/** Everything needed to put an ESC back exactly as it was. */
export interface Am32Backup {
  readonly escIndex: number;
  readonly startAddress: number;
  /** The full application region, byte for byte. */
  readonly application: Uint8Array;
  /**
   * The settings page — the WHOLE page, because that is the unit a restore
   * writes: `restoreAm32Settings` lands on the page-aligned `eepromOffset`,
   * which erases all of it. A settings-block-sized backup cannot be put back.
   */
  readonly settings: Uint8Array;
  /** The 32-byte name block as it was. */
  readonly nameBlock: Uint8Array;
  readonly signature: number;
  readonly mcu?: string;
}

export interface Am32UpdateResult {
  readonly plan: Am32FlashPlan;
  readonly backup: Am32Backup;
  readonly settingsIntact: boolean;
  readonly verified: boolean;
  /** The ESC restarted into the new firmware; false means power-cycle it. */
  readonly reset: boolean;
  /** Present when the caller supplied settings to go with the image. */
  readonly settingsEdits?: Am32SettingsEditOutcome;
}

export interface Am32UpdateInput {
  readonly client: FourWayClient;
  readonly escIndex: number;
  readonly image: Uint8Array;
  /**
   * Where the image says it belongs, if it came from a format that carries an
   * address (Intel HEX does). Checked against the ESC's application start,
   * because an image written to the wrong offset is wrong firmware — and an
   * AM32 release hex and a full-flash dump look identical apart from this.
   *
   * Absolute (0x08001000), matching what `parseIntelHex` produces.
   */
  readonly imageStartAddress?: number;
  /**
   * Pack state sampled BEFORE passthrough was entered — the last moment the FC
   * answers MSP. Absent means heliup could not read it, which is itself a
   * refusal: an ESC write is not something to start blind.
   */
  readonly battery?: BatteryState;
  /**
   * Persist the pre-flash backup. Must resolve before anything is erased; if
   * it throws, the flash does not happen.
   */
  readonly saveBackup: (backup: Am32Backup) => Promise<void>;
  /** Show the plan and return true only on an explicit yes. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  /**
   * Called ONLY when the FC cannot measure the pack at all, with the reason.
   * Return true on an explicit operator yes.
   *
   * This is NOT an override for a pack heliup can read and finds flat — that
   * stays a refusal with no way past it, because there heliup knows the answer.
   * This is for the case where it knows nothing. A zero cell count is the
   * firmware saying `BATTERY_NOT_PRESENT` (`sensors/battery.c` sets
   * `batteryCellCount = 0` on the same lines), and on an aircraft whose FC has
   * no working vbat sensing that is PERMANENT. Refusing outright there makes
   * nothing safer: it makes ESC updates impossible on that helicopter and sends
   * the operator to a tool with no gate at all.
   *
   * Absent means refuse, so a caller that has not thought about this gets the
   * safe behaviour by default.
   */
  readonly confirmUnmeasuredPack?: (reason: string) => Promise<boolean>;
  /**
   * Settings that go WITH this image — for AM32 2.22 on a helicopter's main
   * motor, `BRAKE_ON_ZERO_THROTTLE = 1` (coast), without which the rotor
   * brakes at motor-off and the airframe yaws (bench, 2026-12-20).
   *
   * Written into the page heliup has just backed up, changing ONLY the named
   * bytes, AFTER the image verifies and BEFORE the reset — the first boot of
   * the new firmware then keeps the page and restamps its version. Shown in
   * the confirmation; verified by an independent read; never written onto a
   * page old enough for that first boot to reset (see
   * `AM32_EDITS_SURVIVE_FROM_LAYOUT`).
   */
  readonly settingsEdits?: readonly Am32SettingsEdit[];
  /** One line saying why these settings go with the image, for the confirmation. */
  readonly settingsEditsReason?: string;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (progress: Am32FlashProgress) => void;
  readonly readRetries?: number;
  /** Skip the battery gate. For tests and bench work on a supply, not flight. */
  readonly allowFlatPack?: boolean;
}

/**
 * Update one ESC, refusing early and loudly rather than late and quietly.
 *
 * Deliberately one ESC per call. A helicopter with a main and a motorised tail
 * has two, and doing them together doubles the window in which a power loss
 * lands mid-write — for no gain, since the second one can be done a minute
 * later against a known-good outcome from the first.
 */
export async function updateEscFirmware(input: Am32UpdateInput): Promise<Am32UpdateResult> {
  const { client, escIndex, image } = input;
  const log = input.onLog ?? ((): void => undefined);
  const retries = input.readRetries ?? 4;

  // 1. The pack, first, because a write that stops half way is worse than a
  //    write that never starts. Never re-checked once writing begins — aborting
  //    a half-written ESC to save a battery is the wrong trade.
  if (input.allowFlatPack !== true) {
    const battery = input.battery;
    if (battery === undefined) {
      // The caller reads the pack at the instant it enters passthrough, so
      // reaching here means the FC did not answer MSP_BATTERY_STATE then —
      // never that somebody forgot a step earlier. This message used to end
      // "connect a flight pack and rescan", which sent operators round a loop
      // that could not help: a rescan asks the same command of the same FC.
      throw new Am32BatteryError(
        'the flight controller did not answer MSP_BATTERY_STATE when heliup asked, immediately ' +
          'before passthrough — so nothing here can tell whether a pack can finish this write',
      );
    }
    const perCell = cellVoltage(battery);
    if (perCell === undefined) {
      // Not "unknown" — the FC answered, and what it said was that there is no
      // battery. rotorflight-firmware `sensors/battery.c` sets
      // `batteryCellCount = 0` and `voltageState = BATTERY_NOT_PRESENT`
      // together, so a zero cell count is a statement, not a missing reading.
      //
      // The interesting case is an FC whose vbat sensing does not work at all:
      // it says NOT_PRESENT with a flight pack plugged in and will say it
      // forever. So this asks rather than refuses — see confirmUnmeasuredPack.
      // The lede of the attestation dialog, so it says what heliup READ and what
      // that leaves undecided — and stops. The advice that followed ("this
      // aircraft's voltage sensing is not working and heliup will never be able
      // to check it") is a diagnosis for the doctor screen, which owns it, not
      // for the moment somebody is deciding whether to vouch for a battery.
      const reason =
        `the FC reports no battery present (it reads ${battery.voltage.toFixed(2)}V), so heliup ` +
        'cannot measure your pack.';
      const confirmed = await input.confirmUnmeasuredPack?.(reason);
      if (confirmed !== true) {
        throw new Am32BatteryError(
          `${reason} Connect a charged pack and try again, or confirm its state explicitly.`,
        );
      }
      log(
        'pack state ATTESTED BY THE OPERATOR, not measured — heliup could not read it, ' +
          'so nothing here checked that the pack can finish the write',
      );
    } else if (perCell < LOW_CELL_VOLTAGE) {
      // No override here, deliberately: heliup read the pack and it is flat.
      // The numbers ARE the reason, and this is a refusal rather than a
      // warning: nothing was erased. The sentence about what a dying pack does
      // to a half-written ESC lives in the dialog that is about to start one —
      // said here as well it was the fourth copy, and the one nobody could act
      // on differently for having read it.
      throw new Am32BatteryError(
        `pack is at ${perCell.toFixed(2)}V/cell, below the ${LOW_CELL_VOLTAGE}V floor — ` +
          'charge it before flashing.',
      );
    } else {
      // The reading AND the verdict on one line — the caller logs the cell
      // count as it samples and stops there, so the pack is reported once.
      log(
        `pack ${battery.voltage.toFixed(2)} V · ${perCell.toFixed(2)} V/cell · ` +
          `above the ${LOW_CELL_VOLTAGE} V floor`,
      );
    }
  }

  // 2. Who is it, and what would the flash do?
  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, retries));
  const variant = device?.variant;
  if (variant === undefined) {
    throw new Error(
      `unknown AM32 device signature 0x${(device?.signature ?? 0).toString(16)} — ` +
        'refusing to erase without a known flash map',
    );
  }
  const plan = planAm32Flash({ variant, imageBytes: image.length });

  // Settings that cannot be understood are refused HERE — before the backup
  // and before anything is erased — never discovered after a good flash.
  const edits = input.settingsEdits ?? [];
  for (const edit of edits) {
    const spec = AM32_EEPROM_LAYOUT[edit.field];
    if (spec === undefined) {
      throw new Am32SettingsEditError(`heliup does not know an AM32 setting called ${edit.field}`);
    }
    if (spec.size !== 1 || !Number.isInteger(edit.value) || edit.value < 0 || edit.value > 0xff) {
      throw new Am32SettingsEditError(`${edit.field} = ${edit.value} is not a single byte`);
    }
  }

  // Where the file says it goes must be where this ESC's application starts.
  // The official AM32 hex begins at 0x08001000; a full-flash image begins at
  // 0x08000000 and would put bootloader bytes into the application region,
  // which no later check would catch — the write would verify perfectly
  // against an image that is simply the wrong thing.
  if (input.imageStartAddress !== undefined) {
    const expected = MCU_FLASH_BASE + plan.startAddress;
    if (input.imageStartAddress !== expected) {
      throw new Am32ImageAddressError(
        `the image says it starts at 0x${input.imageStartAddress.toString(16)}, but this ESC's ` +
          `application starts at 0x${expected.toString(16)}. Writing it anyway would place the ` +
          'wrong bytes at the wrong offset — check you have the right file for this ESC.',
      );
    }
    log(`image start 0x${input.imageStartAddress.toString(16)} matches the application start`);
  }

  // 3. A byte-exact copy of what is there now, persisted before anything is
  //    erased. heliup's read path is the one part of this already proven on
  //    hardware — the read-back matched the official artifact exactly.
  log('reading the current firmware back as a restore point…');
  const application = new Uint8Array(plan.protectedFrom - plan.startAddress);
  for (let offset = 0; offset < application.length; offset += AM32_WRITE_BLOCK) {
    const length = Math.min(AM32_WRITE_BLOCK, application.length - offset);
    const block = await client.readFlash(plan.startAddress + offset, length, retries);
    application.set(block.subarray(0, length), offset);
  }
  const nameBlock = await client.readFlash(plan.nameBlockAt, AM32_NAME_SIZE, retries);
  // The WHOLE page, not `AM32_LAYOUT_SIZE`. A settings restore writes at the
  // page-aligned `eepromOffset`, which erases the entire page — so a backup of
  // the 192-byte settings block cannot be put back without leaving the rest of
  // the page 0xFF. `restoreAm32Settings` refuses anything shorter, and this is
  // where the page-sized backups come from. See `am32Settings.ts`.
  const settings = await readAm32SettingsPage(client, variant, retries);
  const backup: Am32Backup = {
    escIndex,
    startAddress: plan.startAddress,
    application,
    settings,
    nameBlock,
    signature: variant === undefined ? 0 : (device?.signature ?? 0),
    ...(variant.name !== undefined ? { mcu: variant.name } : {}),
  };
  // Look at the CODE only. The 32-byte name block sits inside the backed-up
  // range, and its bytes alone would make an otherwise-blank ESC look
  // programmed.
  const code = application.subarray(0, plan.nameBlockAt - plan.startAddress);
  if (code.every((byte) => byte === 0xff)) {
    throw new Am32BackupError(
      'the application region read back as entirely erased — the ESC is not in a state ' +
        'worth flashing over without looking at it first',
    );
  }
  try {
    await input.saveBackup(backup);
  } catch (error) {
    throw new Am32BackupError(
      `could not store it (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  // The size and address travel with the id, in the `saveBackup` callback —
  // one line for one backup.

  // 4. The plan, in front of a human, before the first erase.
  //
  // SHOWN ONCE, in the confirmation — the place it is being weighed. It was
  // logged here as well, so every terminal flash printed the same six lines
  // twice, a few lines apart (bench, 2026-08-07). The log keeps a one-line
  // record of what was agreed, which is what a transcript is for; the detail
  // belongs to the question.
  const editPlan = planSettingsEdits(edits, settings);
  const lines = [...describeAm32Plan(plan, variant), ...describeSettingsEdits(editPlan, input.settingsEditsReason)];
  if (!(await input.confirm(lines))) throw new Am32NotConfirmedError();
  log(
    `plan agreed: erase ${plan.erasePages.length} page(s), write ${plan.imageBytes} bytes ` +
      `from 0x${plan.startAddress.toString(16)}`,
  );

  // 5-6. Erase, write, and prove the settings page survived.
  const flashed = await flashAm32(client, escIndex, image, {
    ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
    retries,
    // Already shown above, and again in the confirmation the operator just
    // agreed to.
    logPlan: false,
    // The restart has to wait for the verify below. It is what makes the ESC
    // leave its bootloader, and the verify is a bootloader conversation — one
    // reset too early and a flawless flash reports D_GENERAL_ERROR on
    // DeviceInitFlash, which is what happened on hardware on 2026-08-04.
    skipReset: true,
    onLog: log,
  });

  // 7. Read it all back and compare, while the ESC is still in its bootloader.
  log('verifying the written image…');
  const verified = await verifyAm32(client, escIndex, image, plan.startAddress, retries);
  log(
    verified
      ? 'verified: the ESC holds exactly the image that was written'
      : 'WARNING: verify FAILED — the ESC does not match the image. Do not fly. Re-run the flash.',
  );

  // 7b. The settings that go with the image — only onto a flash that verified
  //     and left the page as it was, so the page being edited is exactly the
  //     one in the backup. Still inside the bootloader session, before the
  //     reset, so the new firmware's first boot finds them already there.
  let settingsEdits: Am32SettingsEditOutcome | undefined;
  if (edits.length > 0) {
    if (editPlan.skipped !== undefined || editPlan.changes.length === 0) {
      settingsEdits = { changes: [], verified: editPlan.skipped === undefined, ...(editPlan.skipped !== undefined ? { skipped: editPlan.skipped } : {}) };
      log(
        editPlan.skipped !== undefined
          ? `settings NOT set: ${editPlan.skipped}`
          : 'settings already as intended — the page was left alone',
      );
    } else if (!verified || !flashed.settingsIntact) {
      settingsEdits = {
        changes: editPlan.changes,
        verified: false,
        skipped: 'the image did not verify cleanly, so heliup did not touch the settings page',
      };
      log(`settings NOT set: ${settingsEdits.skipped}`);
    } else {
      const page = Uint8Array.from(settings);
      for (const change of editPlan.changes) page[change.offset] = change.to;
      try {
        const written = await restoreAm32Settings({
          client,
          device: device!,
          variant,
          page,
          retries,
          onLog: log,
        });
        settingsEdits = { changes: editPlan.changes, verified: written.verified };
        log(
          `settings set: ${editPlan.changes.map((c) => `${c.field} ${c.from} -> ${c.to}`).join(', ')}` +
            ' — read back and verified',
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        settingsEdits = { changes: editPlan.changes, verified: false, error: message };
        log(`WARNING: the settings page edit did not verify (${message})`);
      }
    }
  }

  // 8. Only now: leave the bootloader and run what was written.
  const reset = await resetAm32(client, escIndex, retries, log);

  return {
    plan,
    backup,
    settingsIntact: flashed.settingsIntact,
    verified,
    reset,
    ...(settingsEdits !== undefined ? { settingsEdits } : {}),
  };
}

interface SettingsEditPlan {
  readonly changes: Am32SettingsEditOutcome['changes'];
  readonly skipped?: string;
}

/** Which named bytes would change on this page, or why none may be written. */
function planSettingsEdits(edits: readonly Am32SettingsEdit[], page: Uint8Array): SettingsEditPlan {
  if (edits.length === 0) return { changes: [] };
  const layout = page[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0;
  if (layout < AM32_EDITS_SURVIVE_FROM_LAYOUT) {
    return {
      changes: [],
      skipped:
        `this ESC's settings page is layout ${layout}, and AM32 resets those bytes to its defaults ` +
        'on the new firmware\'s first boot — set them after a power cycle',
    };
  }
  const changes: Am32SettingsEditOutcome['changes'][number][] = [];
  for (const edit of edits) {
    const offset = AM32_EEPROM_LAYOUT[edit.field]!.offset;
    const from = page[offset] ?? 0;
    if (from !== edit.value) changes.push({ field: edit.field, offset, from, to: edit.value });
  }
  return { changes };
}

function describeSettingsEdits(plan: SettingsEditPlan, reason: string | undefined): string[] {
  if (plan.skipped !== undefined) return ['', `settings that go with this image: NOT SET — ${plan.skipped}`];
  if (plan.changes.length === 0) return [];
  return [
    '',
    'then, after the image verifies, set in the settings page (nothing else on it changes):',
    ...plan.changes.map(
      (c) => `  ${c.field} at 0x${c.offset.toString(16).padStart(2, '0')}: ${c.from} -> ${c.to}`,
    ),
    ...(reason !== undefined ? [`  why: ${reason}`] : []),
  ];
}
