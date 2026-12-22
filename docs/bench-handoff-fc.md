# Bench handoff: prove the FC flash, end to end

> Paste this file's opening block into a LOCAL Claude Code session in this
> repo, on the machine the helicopter plugs into. Scope is the FLIGHT
> CONTROLLER ONLY — no ESC work, no ELRS. Those are separately validated or
> separately blocked, and mixing them into this session burns bench time.

## Opening prompt for the local session

Continuing heliup. `git pull` on `claude/unify-radio-tree-devicerow-1ah8qy`
first — the bench-relevant commit is `e223053` (the DfuSe rework); later
commits are the data-model refactor (stage 1: one device vocabulary; stage 2:
one intent per device — the `KEPT ON` select is now an **Apply template…**
act, see the ladder), so the newest tip is fine. Read, in order:
`docs/bench-handoff-fc.md` (this file), `docs/bench-runbook.md` §"If the FC
flash fails — recovery" and §"The DFU-rework ladder", then `CLAUDE.md`'s
DfuSe and board-configuration bullets. Build with `pnpm install && pnpm run
ci`, serve with `pnpm --filter @heliup/app run bench`. The job is to run the
ladder below to completion, fix what breaks (rules at the end), and leave a
validation record in `docs/m2b-hardware-validation.md`.

## What this session is for

The FC flash is the LAST unproven core operation, and it has failed once on
real hardware, at 14:25:41 on 2026-08-07, sixteen seconds into a mass erase.

**Root cause, already found and fixed — but the fix has NEVER run on
silicon.** heliup sent DfuSe mass erase (`DNLOAD 0x41`) and polled GETSTATUS
across one ~15 s busy window; whether the poll survives is a race, and the
margins were always luck (the driver was byte-identical since the initial
import — the old M2 pass won the same race). The Rotorflight Configurator
never issues mass erase at all: it erases sector by sector from the device's
own published layout. heliup's driver is now a function-by-function
transcription of the configurator's `stm32usbdfu.js`
(`packages/upstream/src/flash/stm32Dfuse.ts`, provenance in the header), plus
a read-back verify heliup never had.

## What is PROVEN vs ASSUMED — read this before rung A

Proven on this exact board (Goosky S2 Ultra, GOOSKY_F4MINI/STM32F405):
- CLI `dfu` enters the bootloader; 0483:df11 enumerates; DfuSe transfers work
  (505 KiB was written once, luckily, under the old driver).
- The board-config SPLICE runs: the 2026-08-07 log shows
  `board configuration written: 1875 of 6136 bytes at 0x8002808`.
- Snapshot-before-erase held: `snapshot-1e70b368` (353 lines) predates the
  failed erase and restored the aircraft afterwards.
- BOOT0-while-plugging reaches the ROM bootloader; the Configurator recovers
  the board. F405 has NO empty-flash fallback — a dead board after a failed
  flash is EXPECTED, not a brick.

Assumed by the new driver and mock, VERIFIED NOWHERE — these are what the
ladder exists to check, and any of them failing is a finding, not a nuisance:
1. The F405's per-sector erase delays are honestly reported (the mock models
   mass-erase under-reporting; sector erase is assumed honest).
2. The read-back verify's wall-clock cost is acceptable (~30 s guess).
3. An interrupted bootloader clears back to `dfuIDLE` the way `connect()`
   assumes (CLRSTATUS loop, incl. the H743 double-clear, transcribed).
4. The WebUSB permission grant survives a BOOT0 replug (the chooser fallback
   covers it if not — but note which happened).
5. The recovery door end to end: it has never adopted a real board.

## The ladder — run in order, stop at the first surprise

Bench setup for EVERY rung: **flight pack disconnected** (USB powers the FC;
removing the pack removes both a variable and a hazard), blades off,
Configurator installed as backstop, activity log expanded. Capture the log
text (Copy button) after every rung, pass or fail, into the session
directory.

- **A — adopt and cancel.** BOOT0-replug into DFU with the CURRENT firmware
  intact. `Firmware files → Recover a board in DFU…` must list the board;
  cancel; replug; board boots normally. Zero risk. Proves detection and the
  chooser path (assumption 4).
- **B — same-version flash through the recovery door.** Capture a fresh
  snapshot over serial FIRST. BOOT0 into DFU. Recover with the pinned 4.6.0
  artifact. Watch the log for per-sector erase lines (not one mass-erase
  line) and the read-back verify. Worst case is the already-survived state.
  Afterwards: reconnect, restore the snapshot, arming gate to zero, and
  compare the FC config fingerprint before/after — matching fingerprints IS
  the round-trip proof.
- **C — the plan path, both directions.** Apply template `rf-2.2-stable`
  (the **Template** control on the expanded rail entry — an act now: picking
  one writes an intended version onto each device and the control shows the
  last applied as history) → stage → the control must read **Downgrade**, the
  confirmation must lead with GOES BACKWARDS → run 4.6.0→4.5.1. Then apply
  `rf-2.3` → upgrade back to 4.6.0. This is the original failed rung, twice,
  with the downgrade surfaces exercised on hardware. Watch ~16 s: the old
  failure landed there.
- **D — deliberate failure drills, ONLY after A–C pass.**
  D1: kill the tab mid-write; board stays in DFU; reopen heliup; the recovery
  door must adopt it WITHOUT BOOT0. D2: pull USB mid-write; board is dark
  (expected, F405); BOOT0 → door → flash → restore. D2 is the full
  worst-case loop with heliup alone — no Configurator.

**Splice verification (rungs B and C):** `diff all` CANNOT show the board
config (it diffs against defaults that already include it). Verify per the
runbook: read the values directly — `get gyro_1_align_yaw` (or board
orientation), `system_hse_mhz` = 8, `feature ESC_SENSOR` present,
`battery_meter = ESC` — and confirm ESC telemetry is alive on the FC.

## What "fully benched" means — the exit criteria

All of: A–D green · per-sector erase observed in the log · read-back verify
ran and its duration recorded · splice values read back correct · config
fingerprint round-trip matched · downgrade surfaces seen on hardware ·
recovery door adopted a board both with and without BOOT0 · every failure
message that appeared was TRUE (no "nothing was written" over a partial
write, no "failed" over a verified flash). Write the record as
`docs/m2b-hardware-validation.md` in the style of `docs/m5-…` — claims tied
to log lines, and what remains UNproven stated plainly.

## Rules for fixing things live

- Small fixes in the moment are the point of a local session — but `pnpm run
  ci` green before every commit, named-path staging, commit messages in the
  repo's style, push after each green fix so this remote session can follow.
- The invariants that bend for nobody: snapshot before erase; the four
  confirmations; `applyBoardConfig` is the only path to `flashImage`; exit
  3 = nothing written, exit 4 = partial; a fault message never claims more
  than heliup checked.
- If the driver misbehaves, compare against `stm32usbdfu.js` FIRST and
  transcribe — do not reason a fix from the DFU spec. The spec-derived
  driver is what failed for months on AM32 and for one night here.
- If a rung fails the same way twice, stop flashing and file the transcript —
  a third identical attempt risks the board for no new information.
