<!-- SPDX-License-Identifier: GPL-3.0-only -->
# Bench runbook — the operator's side

> **Before the next bench session (2026-08-06).** The FC flash was silently
> wrong until today: Rotorflight releases are UNIFIED targets and heliup wrote
> them without the board's custom-defaults blob, so every FC it flashed came up
> with no motor or servo pins, no gyro orientation, no clock setting and no ESC
> telemetry — and a settings restore cannot put those back. **Do not fly
> anything heliup flashed before this build.** The fix splices the board config
> in and is proven byte-for-byte against the real 4.6.0 artifact, but it has
> NEVER RUN ON A BOARD. The first job is §Rung — flash, then `diff all` against
> a Configurator-flashed board and compare. See `docs/handoff.md` §7a.

The commands you type, in the order you type them. `docs/hardware-certification.md`
is the reference: what each rung proves, every outcome branch, and the recovery
per device. **This is the short one you keep open on the laptop.**

Everything here is zsh on macOS. Aircraft: Goosky S2 Ultra, Rotorflight 4.5.1,
STM32F405, two AM32 ESCs (0 = main, 1 = motorised tail), BETAFPV Nano 2.4GHz RX.

> **Chrome or Edge.** WebSerial, WebUSB and the SD-card picker exist in neither
> Firefox nor Safari.

## What changed since the last bench session

**READ THIS FIRST — the shell was rebuilt on 2026-08-06 and the gestures are
different.** Everything below still happens; how you drive it does not.

- **THERE ARE NO TICK BOXES.** A run is composed in a **write queue**. Each row
  carries a `Stage <version>` control on its trailing edge; pressing it puts
  that step in the queue under the tree. Nothing else stages. **The commit
  control does not exist until something is staged** — with an empty queue there
  is a `Stage the whole plan — N steps` button that FILLS the list, and that is
  how you run everything. "Nothing staged" can never widen into "everything".
- **Un-staging is on the QUEUE ITEM, not the row.** One place composes a run and
  one place reads it.
- **The write button says `Upgrade`** and carries no count. The scope is on the
  line above it and, decisively, in the confirmation, which names the closure
  device by device with each artifact's filename.
- **A dependency heliup adds shows as `Required`** on the row, in the queue, and
  in the dialog. On this aircraft, staging the tail ESC pulls the flight
  controller in — that is a full-chip erase, and it is meant to be loud.
- **`KEPT ON` became `TEMPLATE` — an "Apply template…" ACT, in the rail**, on
  the expanded aircraft, directly above the rows whose versions it decides.
  Picking a template WRITES an intended version onto each device (a per-device
  intent) and is finished; the control then shows the last-applied template
  and its date as HISTORY. The rows' own intents are the live state — there is
  no standing per-machine baseline any more.
- **Status and the progress bar moved to the BOTTOM of the rail.** They are
  still pinned and still cannot be scrolled away from.
- **There is no `Plan update…` button.** Detection produces the plan.
- **NOTHING HERE HAS BEEN DRIVEN ON HARDWARE.** The shell is a day old. Three
  of today's bugs were found in ninety seconds on a bench and none of 1,914
  tests caught any of them, so treat the UI itself as under test: if a control
  reads wrong, that is a finding worth writing down, not a distraction from the
  rung.
- **The UI is a shell, not a scroll.** Four fixed regions; the page never
  scrolls. The aircraft's devices — FC, pack, ESC 0, ESC 1, receiver — are
  permanent rows with their operations attached, and the log is a drawer at the
  bottom. `docs/ui-design.md` explains the layout.
- **The flight pack has its own region**, showing what the FC reads now AND what
  heliup is holding for an ESC write, with its age. That second number is the
  one that gates a write, and its absence is what made three sessions fail.
- **The ESC battery gate is passable.** It never was before: the scan sampled
  the pack and the re-detect immediately after destroyed the reading.
- **THE ESC CARD HAS NO WRITE BUTTONS ANY MORE, and this changes how you drive
  every ESC rung below.** `Update firmware…`, `Restore firmware…` and `Restore
  settings…` were buttons that each ran their own flash sequence; they are plan
  STEPS now, staged and committed like everything else. `Test write (1 blank
  page)` is deleted.
  - To update an ESC: stage its row in the rail (`Stage 2.20` on `ESC 1`) and
    press the commit control under the queue. heliup asks which image AT COMMIT
    — the pinned AM32 build first, a file of your own second.
  - To put a stored backup back: open **Firmware files** at the foot of the left
    column. Every backup heliup holds is listed with two switches, `Stage
    firmware` and `Stage settings`. They land in the write queue like any other
    step and are committed by the same control.
  - The two restores are still separate acts, for the reason they always were:
    one is 27 KB and changes what code runs, the other is one page and changes
    how the motor behaves.
- **Flash your own build** is in the same **Firmware files** disclosure. It can
  remember a build folder and offer the newest image for the connected board —
  one click per rebuild, no file copying. There is no `Advanced` surface.
- **The template picker shows every version a template pins**, not just
  Rotorflight. If the helicopter is on firmware NEWER than its intended
  version, the row says so in words (`4.6.0 ↓ 4.5.1 OLDER`), the queue item
  says `DOWNGRADE`, and the commit control reads **Downgrade** rather than
  Upgrade. heliup will still do it — that is what applying an older template
  means — but nothing about it looks like an upgrade.
- **One console, at the bottom.** heliup's activity log and the FC's own command
  line are in the same drawer. There is no `CLI console…` button on the flight
  controller's card and no Console tab in the expert column.
- **Disconnect is in the band**, beside the link phase and the port. The theme
  control is in the header. Neither is behind a `More…` menu.
- **The DFU driver was rebuilt on 2026-08-07** after the 2026-08-06 failure:
  it now erases SECTOR BY SECTOR with the device's own per-sector delays
  (transcribed from the Rotorflight Configurator's `stm32usbdfu.js` — the DfuSe
  mass-erase command is never sent again) and READS THE IMAGE BACK after
  writing. Expect the erase phase to log sectors rather than one long silence,
  and the whole flash to take a little longer for the verify.
- **There is a recovery door**: `Firmware files → A board already in DFU`,
  visible whenever heliup holds no serial link. See "If the FC flash fails"
  below — it is the first resort now, the configurator the second.

---

> **When anything says "replug", that means the flight battery too.** The FC is
> powered from the pack as well as from USB, so pulling the cable alone leaves
> it running — it never resets, never re-enumerates, and never leaves
> passthrough, because the firmware's only exit from passthrough is a reboot.
> You will be waiting for a board that is working perfectly. This matters most
> on the ESC rungs, where a pack is **mandatory**: heliup refuses to start an
> ESC write without one, so every ESC replug is a battery replug.

---

## 0. Before you touch the helicopter

### Set up a session directory and start capturing

Everything you record goes in one dated folder, so the ledger at the end has
something to point at.

```zsh
export BENCH=~/heliup-bench/$(date +%Y-%m-%d)
mkdir -p $BENCH && cd $BENCH
# Every command AND its output from here on. Ctrl-D closes it.
script -q $BENCH/session.log
```

### Build and serve with firmware attached

**A plain `pnpm dev` cannot flash anything.** heliup fetches firmware from
`artifacts/<sha256>.hex` **same-origin** — GitHub release assets refuse
cross-origin fetches — and that directory is normally produced only by the
deploy workflow. `pnpm run bench` vendors it first, verifying every hash on the
way in, then serves.

From a clean machine:

```zsh
brew install node git && corepack enable   # pnpm comes from packageManager
brew install --cask google-chrome          # WebSerial/WebUSB live nowhere else

git clone https://github.com/hoverup/heliup.git ~/heliup
cd ~/heliup
pnpm install
pnpm run ci                      # must be green before you plug anything in
pnpm --filter @heliup/app run bench
```

Or on a clone you already have: `git pull && pnpm install && pnpm run ci`.

`pnpm run ci` must end with every package green — as of 2026-08-07 that is
**566 / 360 / 23 / 344 / 47 / 342 / 106** tests (core / upstream / manifest /
flows / node / app / cmd) and `licence boundary intact`. A red tree is a
reason to stop, not a reason to be careful.

Expect, before the server starts:

```
vendored rf-2.2-stable/rotorflight/STM32F405        → artifacts/c1495535a6ed….hex
vendored rf-2.3/rotorflight/STM32F405               → artifacts/6418209baf1b….hex
vendored rf-2.3/rotorflight/GSKY-GOOSKY_F4MINI      → artifacts/c84e73c555b2….config
20/20 artifact entries vendored, all hashes verified
```

Open **http://127.0.0.1:5173**. Not `localhost` unless that is what you used
last time — WebSerial port permissions are per-origin, and the two are different
origins.

### Know your two hashes by sight

You will check these against what heliup prints in the plan. They are how you
catch a rollback that names one version and carries another.

```zsh
cd ~/heliup/packages/app/public/artifacts && shasum -a 256 *.hex
```

| version | sha256 starts |
| --- | --- |
| **4.5.1** (STM32F405) | `c1495535a6ed` |
| **4.6.0** (STM32F405) | `6418209baf1b` |
| **GSKY-GOOSKY_F4MINI** board config | `c84e73c555b2` |

The board config is new and is the fix for the unified-target defect. If the
plan does not mention writing it, the flash is the OLD, broken one — stop.

**If the plan's `Image sha256` does not match the version the plan names, stop.**

### Pack, bench, escape route

- Flight pack **charged** — an ESC write refuses below the per-cell floor and
  must never be aborted half-way to save a battery.
- **Blades off.** Every ESC rung ends with a motor that may spin.
- Rotorflight Configurator and the AM32 configurator installed and known to
  launch. They are the recovery path; find out now, not at 11pm.

---

## 1. Read-only rungs — nothing is written

Work through §A of the certification doc in the browser. Between steps, capture
what you will need later.

### Save the settings snapshot to disk, not just to the browser

The single most important thing you do all session. IndexedDB is one Chrome
profile away from gone.

In heliup: **Capture snapshot** → **Download**. Then:

```zsh
mv ~/Downloads/heliup-*.txt $BENCH/
wc -l $BENCH/heliup-*.txt          # expect ~300 lines for an S2 Ultra
grep -c '^set ' $BENCH/heliup-*.txt
grep '^mcu_id' $BENCH/heliup-*.txt  # must match the uid heliup shows
```

### Record the ESC firmware, both of them

Read each ESC's firmware in heliup and download it. This is your before-image
and the thing a version-changing flash is measured against.

```zsh
mv ~/Downloads/heliup-*esc*.bin $BENCH/
cd $BENCH && shasum -a 256 *esc*.bin | tee esc-before.sha256
```

---

## 2. FC rungs — the first thing that writes

### Capture the snapshot you can come back to

Just capture one. **You no longer pin anything first** — a snapshot works out
which baseline describes it from the versions it recorded, so it cannot disagree
with itself. Capture, then **Download** it to `$BENCH`.

> Until 2026-08-05 the snapshot's baseline was copied from a *pin* you had to set in
> a different section of the page before scrolling down here — and getting that
> order wrong silently produced a snapshot whose baseline and version came from
> opposite sides of the upgrade. A rollback to 4.5.1 then carried the 4.6.0
> image. If you ever see **"the image heliup resolved is NOT the version
> named"**, that guard has caught something and you should not proceed.

### Apply the template FIRST — this changed again on 2026-08-07

**Apply `rf-2.3` (the `TEMPLATE` control on the rail entry) before planning.**
Applying it materialises an intended version onto each device — fc → 4.6.0,
esc → 2.20, rx → 4.1.0 — and the plan derives from those intents. With no
template applied heliup intends NOTHING: grey dots, no intended column, no
runnable step, and the worklist says so with the one act that fixes it. There
is no default baseline anywhere any more — the old fallback-judging (and the
pinned-but-judged-against-something-else limbo) is gone, and applying a
template re-judges immediately, no re-detect needed. The line below about
snapshots still holds — a snapshot derives its own baseline and needs no
template.

### Run the upgrade job

There is no same-version rehearsal: a satisfying version plans as a `noop` and
the job refuses to run a plan that writes nothing. **The first job this aircraft
ever runs is a real 4.5.1 → 4.6.0.**

**Drive it like this**: `Stage 4.6.0` on the flight controller row (or
`Stage the whole plan`), check the queue lists exactly what you expect, then
`Upgrade`. The confirmation names every step and its artifact — read it, because
it is the last thing between you and a mass erase, and **Cancel is the focused
control** so a stray Enter does nothing.

Before agreeing, check the plan shows `Image sha256 6418209baf1b…`.

**And watch the log for the board configuration.** It must say
`board configuration written: N of 6136 bytes at 0x8002808 (GSKY-GOOSKY_F4MINI)`.
If it says *"reserves no board-configuration area"* or *"already carries a board
configuration"*, STOP — the splice did not happen, and a unified image written
with that area blank gives an aircraft with no motor or servo pins, no gyro
orientation and no ESC telemetry. A settings restore cannot put any of it back.

Until 2026-08-06 that line could never appear: `parseComponentArtifacts` dropped
`boardConfigs` on the floor, so `boardConfigFor` answered `undefined` for every
board and the flash refused every time, blaming the manifest.

### Verifying the splice — `diff all` cannot do it

`diff all` is computed against defaults that ALREADY include the custom
defaults, so a good flash and a bad one produce the same diff. Read the values
directly, before and after, and compare:

```
get align_board_roll      # gyro orientation
get system_hse_mhz        # clock
resource                  # motor + servo pins
feature                   # ESC_SENSOR present
get battery_meter         # ESC
```

The test is **before == after**, which needs no knowledge of what a generic
F405 defaults to. Then plug a pack and confirm ESC telemetry appears — that is
the symptom that exposed the original bug, in the operator's own terms.

### If the FC flash fails — recovery

What happened on 2026-08-06 is the reference case: the write died at the
erase/write boundary (`The device was disconnected`, 16 s in — the old DFU
driver's mass-erase poll, since replaced by the configurator-transcribed
per-sector erase), and the board was left in DFU with no firmware.

Four facts to hold on to, in the order they matter:

1. **The board is never bricked.** The STM32 ROM bootloader cannot be erased
   by an application flash — heliup never writes below the application region
   and a mass/sector erase touches only user flash. Whatever a failed flash
   did, the ROM loader survives it.
2. **An STM32F405 has no empty-flash fallback** (F7/H7 ROMs will fall back to
   DFU on blank flash; the F4's will not). After a failed flash the board is
   SILENT on USB — no port, no re-enumeration. That silence is not a dead
   board. Hold **BOOT0 while plugging in** to force the ROM bootloader; it
   shows as `STM32 BOOTLOADER` (0483:df11) in System Report:

   ```zsh
   system_profiler SPUSBDataType | grep -A4 -i "STM32\|DFU"   # 0483:df11 = in DFU
   ls /dev/tty.usb*                                            # gone = it is in DFU
   ```

   If the flash died while the board was still in DFU (killed tab, chooser
   trouble), it is STILL in DFU — no BOOT0 needed, just don't unplug it.
3. **The first resort is heliup's own recovery door**: **Firmware files →
   A board already in DFU → Recover a board in DFU…** in the left column. It
   is visible whenever heliup holds no serial link — a dead board cannot
   "connect first". It adopts the bootloader, offers the image for the fc
   intent on the record (or your own file), splices the board configuration through the same
   gate as every other flash, and after the reboot offers the newest stored
   snapshot back — arming withheld until every rejection is settled. If it
   fails partway, the band's **Try again** lands back in this door, not in a
   serial connect that cannot succeed.
4. **The Rotorflight Configurator is the proven second resort.** It flashed
   the stranded board on 2026-08-06 and it stays installed for exactly that.

**What makes all of this survivable has a name: the snapshot-before-erase
property.** Every heliup flash captures `diff all` and stores it BEFORE the
first erase, so the worst a failed flash can cost is firmware — which upstream
holds — never the aircraft's configuration, which nothing else holds. The
settings that came back after the 2026-08-06 recovery were the snapshot taken
by the very flash that failed. It is also why the recovery door can honestly
say "heliup cannot back this board up first": the backup already exists, taken
when the board could still answer.

### The DFU-rework ladder — validating the new driver and the recovery door

Neither the transcribed DfuSe driver (per-sector erase, device-timed polls,
read-back verify) nor the recovery door has ever run on hardware. **Pack
disconnected for ALL FC DFU rungs** (the FC runs fine on USB alone, and a
mid-rung replug must actually reset it), configurator installed as the
backstop. In order, each rung only after the previous passed:

- **(A) Adopt and cancel, firmware intact.** With the aircraft healthy and
  unplugged, hold BOOT0 while plugging in → `Recover a board in DFU…` →
  choose the bootloader → **Cancel at the confirmation.** Nothing is written
  (the confirmation is the only thing between the chooser and the erase), so
  this proves detection, the chooser and the dialogs at zero risk. Power
  cycle; the aircraft boots its existing firmware.
- **(B) Same-version flash through the recovery door.** First capture a
  snapshot over serial and download it to `$BENCH`. Then BOOT0 into DFU and
  run the door with the image matching what is already on the board. Worst
  case is the state 2026-08-06 already recovered from; expected case proves
  erase → write → verify → reboot → snapshot offer → arming gate end to end.
  Watch the log for the board-configuration splice line, same as §2.
- **(C) The plan-path flash with the timing fix.** Apply template
  `rf-2.2-stable` and run the planned flash — a real **DOWNGRADE**, 4.6.0 →
  4.5.1, which also exercises the downgrade surfaces on hardware (the
  `↓ OLDER` row, the `DOWNGRADE` queue item, the commit control reading
  **Downgrade**). Then apply `rf-2.3` and upgrade back. Two meaningful
  flashes, ending on 4.6.0.
- **(D) Deliberate failure drills — only after A–C pass.**
  1. Kill the tab mid-write. The board stays in DFU (it was never told to
     leave), so the door must adopt it **without BOOT0** on the next visit —
     and the new driver's connect must clear the half-download state.
  2. Pull USB mid-write. The board loses the bootloader session; BOOT0 back
     into DFU, recover through the door.

  Both drills end with rung B's proof: flash, snapshot restore, arming gate,
  `diff all` compare.

### After the restore: the arming gate

heliup withholds the arm switch until every rejected setting is settled. The
button says how many are left. **The helicopter cannot arm until you finish it**
— that is deliberate, and it survives closing the browser.

Diff what actually landed:

```zsh
# Capture a fresh snapshot in heliup, download it, then:
cd $BENCH && diff <(sort heliup-*4.5.1*.txt) <(sort heliup-*4.6.0*.txt) | head -40
```

---

## 3. ESC rungs

You supply the image; heliup does not ship AM32 firmware.

```zsh
cd $BENCH
curl -fsSLO https://github.com/am32-firmware/AM32/releases/download/v2.20/AM32_GOOSKY_3S_F421_2.20.hex
# The version-CHANGE test below needs a second version. 2.19 is the neighbour.
curl -fsSLO https://github.com/am32-firmware/AM32/releases/download/v2.19/AM32_GOOSKY_3S_F421_2.19.hex
shasum -a 256 AM32_GOOSKY_3S_F421_2.1*.hex
```

heliup reads the version from the **filename**, not the image — the version
lives in the settings page, which a flash never writes. Keep the name intact.

**Battery in. Blades off.** The write refuses on a flat pack and must not be
interrupted once started.

### Order of operations, and why it is not negotiable

1. **Power the handset OFF.** The FC *bit-bangs* 4-way on the motor signal
   wire, so servicing CRSF frames every 2–4 ms makes it miss edges. Confirmed
   on the bench: the same 27 KB read failed part-way with the TX on and
   completed cleanly with it off. heliup now backs off between retries
   (`[3, 7, 17, 41]` ms, deliberately not a doubling), but the cheapest fix is
   still the switch.
2. **Start the update whenever you like — a scan is not a prerequisite.** The
   write samples the pack itself, on the way into passthrough, which is the
   last moment MSP answers. This step used to read "scan the ESCs first, and
   the reading is good for 5 minutes"; that was true of a design where the gate
   consulted a cache, and on the bench it produced the opposite of a safety
   check — writes refused for want of a reading that was on screen at the time.
   Scan when you want to know what is fitted, not to unlock anything.
3. **Tail is ESC 1** on the S2 Ultra (0 = main). Getting this backwards flashes
   the wrong motor's firmware and nothing downstream would notice.

On an S2 Ultra the FC reports `BATTERY_NOT_PRESENT` even with a pack in, because
vbat is sensed through ESC telemetry rather than a divider. heliup then asks you
to attest the pack instead of measuring it. That dialog is expected; it is not a
fault, and it is the one place a human is standing in for a check.

### The test nobody had thought of: does it actually run?

Every reading heliup takes comes out of the **bootloader**, which reports what
is in flash — not that the application boots. The running firmware is what
writes the version to the settings page. So:

1. Flash a **different** version, verify, then
2. **Power cycle the aircraft**, then
3. Re-scan.

**A version that changes only after the power cycle is proof the application
booted.** Corroborate with motor telemetry (a bootloader-resident ESC reports
zero) and the startup tones.

### Rung 3c — the ROLLBACK (cheapest remaining test, and it is set up)

§7 left exactly one big ESC question open, and the material for answering it is
already on the aircraft: a byte-exact backup of 2.20 taken before the 2.19
flash, and a tail currently running 2.19 while the main runs 2.20.

Open **Firmware files** in the left column, find the backup taken from ESC 1
before the version change, and press **Stage firmware**. It appears in the write
queue as `Restore ESC 1 firmware  from backup esc1-…`; commit it. Then the same
proof as before — it is the only proof there is:

1. flash, verify;
2. **power cycle** (pack AND USB — the FC runs on either);
3. rescan.

**2.20 back on ESC 1 means the restore path works AND the restored application
boots.** Anything else means the bytes went back but the firmware did not come
up, which is worth knowing before anyone relies on a backup.

This also puts the tail back in sync with the main, so the aircraft ends the
session flyable rather than mixed.

### Rung 3d — the settings page, on its own

**Stage settings** is a separate step from **Stage firmware** and a much smaller
operation: one page, well under a second, and it never touches the firmware.
`restoreAm32Settings` has never run on hardware.

Two outcomes are both informative:

- *"already held these settings — nothing written"* means the flash genuinely
  left the settings page alone, independently confirming the `settingsIntact`
  read-back from §7.
- A byte count and a verify means the write path works. Check motor direction
  before flying either way — that is what lives in this page.

### Compare before and after

```zsh
cd $BENCH && shasum -a 256 *esc*.bin | tee esc-after.sha256
diff esc-before.sha256 esc-after.sha256
```

---

## 4. Receiver rung

Two code refusals were fixed on 2026-08-05 (`0b5d338`) — the flash used to
reject heliup's own recommended image, and took the MSP route that cannot hear
a CRSF receiver. **Neither fix has run on hardware.** This rung is the least
proven thing in the product.

- An **update writes no UID**, so your binding is not touched. Verify it: bind
  state before, bind state after.
- **Do not power-cycle a receiver whose flash failed part-way.** An ESP8285
  does not re-enter download mode on a bad image without GPIO0 pulled low, and
  whether yours exposes a pad is unknown. An interrupted flash *left powered* is
  retryable on the same link.

---

## 5. SD card rung

Order-independent — do it whenever. Take the card out of the handset or mount
the handset in USB storage mode, then **Read SD card…** in heliup.

The risky behaviour is FAT case-folding: heliup must write into your existing
`SCRIPTS`/`Scripts` directory, never create a second one.

```zsh
diskutil list                                # find the card
ls -la /Volumes/<CARD>/ | head -20           # note the EXACT casing
# After mounting it in heliup:
cat /Volumes/<CARD>/HELIUP/radio.json        # the id heliup wrote
ls -d /Volumes/<CARD>/[Ss][Cc][Rr][Ii][Pp][Tt][Ss]   # must be exactly ONE
```

---

## 6. Closing the session

```zsh
# Ctrl-D to close the `script` capture, then:
cd $BENCH && ls -la && shasum -a 256 * > MANIFEST.sha256
```

Paste the outcomes into the certification ledger in
`docs/hardware-certification.md` — claim, how it was proven, the evidence, the
date. The point is that one table says what is certified and what is still not.

### Airworthy again?

- Arming gate completed, with every rejection settled.
- A snapshot captured **after** everything, downloaded to `$BENCH`.
- Servo directions, travel limits and swashplate geometry checked by hand.
- Blades back on last.

---

## What this session cannot certify

Stated so the ledger does not overclaim: anything needing a second aircraft; the
measured-flat-pack refusal (it needs a genuinely flat pack); mid-write power
loss; and whether a flashed ESC behaves correctly **under load** rather than
merely booting. Also the Rotorflight fork — do not flash it during a
certification session, because it changes the transport everything else is being
measured through.
