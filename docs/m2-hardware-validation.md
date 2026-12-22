# M2 hardware validation checklist — first real flash

> **Status: same-version AND upgrade passes COMPLETE** (2026-08-04,
> Goosky S2 Ultra). 4.5.1 → 4.5.1: 310-command restore, **0 rejected**.
> 4.5.1 → 4.6.0: verified 4.6.0, 308-command restore, **2 rejected**
> (`gov_mode = MODE1`, `rc_arm_throttle` — see §3b; these are the first
> entries for the M4 settings-migration table). A config wipe traced to a
> replayed `batch start` was root-caused against the firmware source and
> fixed; the recovery is verified in §3d. Remaining: the rollback
> rehearsal (4.6.0 → 4.5.1). Four macOS/browser field bugs were found and
> fixed along the way: main-thread hex parse blocking paint; serial
> cancel/close against a re-enumerating device wedging Chrome; a stale
> "already open" port on same-tab reconnect; and a wedged `open()` that
> hung the Connect button. The flow now abandons dying ports, survives a
> killed tab, fails fast with a replug hint, and auto-reconnects without
> the picker.

The DFU flash flow is code-complete and validated against mocks and a
scripted DfuSe bootloader. This pass proves it on the Goosky S2 Ultra
before anyone trusts it. **This one writes to flash** — read the safety
notes first.

## Safety

- Motors disconnected, props off, on the bench.
- The flow mass-erases the chip (config included) and restores from the
  snapshot it takes first. If anything fails mid-way, the FC stays in DFU
  mode and can be re-flashed — the pre-flash snapshot is in the app's
  registry and the factory firmware image is Goosky's to re-obtain, so the
  recommended FIRST test is a **same-version reflash** (see order below).
- Rotorflight Configurator can always recover a DFU-mode board — the
  escape hatch is never heliup itself.

## Recommended order

1. **Dry checks first** (no writes): steps 1–3 below.
2. **Reflash the same era**: flash `rf-2.2-stable` (firmware 4.5.1) over
   the factory 4.5.1. If restore works, the heli is exactly where it
   started — lowest-stakes full exercise of erase/write/restore.
3. **The real upgrade**: flash `rf-2.3` (4.6.0), restore, verify, and
   check the restore report for renamed/rejected settings.
4. **The rollback rehearsal**: flash `rf-2.2-stable` again + restore — that
   is M2's unit-rollback story proven.

## What to verify

### 1. CLI bootloader entry — CONFIRMED

- [x] The CLI command `dfu` reboots into the bootloader (factory 4.5.1
      firmware accepts it).
- [x] The FC re-enumerates as `STM32 BOOTLOADER` (0483:df11) and shows up
      in the WebUSB picker with the filter applied. (~14 s from `dfu` to
      the user completing the picker, including the human click.)

### 2. DfuSe assumptions — CONFIRMED

- [x] Transfer size 2048 works (253 blocks, no stalls).
- [x] Mass erase: **~15 s** on the F405 (timeout 120 s is comfortable).
- [x] Write: 517,162 bytes in **~32 s** (~16 KiB/s — control-transfer
      bound; progress advanced smoothly to 100%).
- [x] Manifestation: FC left DFU and booted the new firmware without a
      power cycle.

### 3. Post-flash verify + restore — CONFIRMED (same-version pass)

- [x] Re-detect showed the flashed version (4.5.1) and the same aircraft
      (registry dedupe held across the mass erase).
- [x] Restore replayed the full dump: **310 commands, 0 rejected**, ~20 s,
      committed with `save`. Board identity restored from the dump.
- [x] 4.5 → 4.5 has an empty migration report, as expected; the 4.6 pass
      below is where renamed settings would appear.
- [x] **4.6.0 pass (2026-08-04)**: 4.5.1 → 4.6.0 flashed and verified
      (`verify: FC reports 4.6.0 — matches target`); mass erase ~15 s,
      539 KiB written in ~33 s; 308 commands replayed with **2 rejected**
      — the first real migration data (see below).

### 3b. Settings migration findings: 4.5.1 → 4.6.0

Two settings from a 4.5.1 Goosky S2 Ultra dump do not survive into 4.6.0.
Both are silently DEFAULTED on the flashed FC, so they matter:

Both were then run down in the upstream source; the findings are now
shipped as migration rules in `packages/manifest/data/migrations.json`.

| 4.5.1 line | 4.6.0 response | Resolution (with provenance) |
| --- | --- | --- |
| `set gov_mode = MODE1` | `INVALID VALUE` — allowed: `OFF, LIMIT, DIRECT, ELECTRIC, NITRO` | Governor refactor [#314](https://github.com/rotorflight/rotorflight-firmware/commit/25024e57d) replaced `OFF/PASSTHROUGH/STANDARD/MODE1/MODE2` with `OFF/LIMIT/DIRECT/ELECTRIC/NITRO`. `MODE1` → `ELECTRIC` positionally (index 3) and semantically (`docs/Governor.md`: ELECTRIC is full governor functionality optimised for electric motors). **Not auto-applied**: the same PR split throttle handling into the new `gov_throttle_type` and added `gov_idle_throttle`/`gov_spooldown_time`/`gov_auto_throttle`/`gov_wot_collective`/`gov_collective_curve`, all defaulted — restoring the mode is not restoring the tune. |
| `set rc_arm_throttle = 1010` | `INVALID NAME` | Removed in [#332](https://github.com/rotorflight/rotorflight-firmware/commit/33efbd601). 4.6.0 `Changes.md`: "The parameter `rc_arm_throttle` is removed, and arming is allowed when input throttle is well below `rc_min_throttle`." Nothing replaces it → **verified drop**, applied automatically. |

**The `gov_mode` default is `GOV_MODE_NONE` (OFF)** in 4.6
(`src/main/pg/governor.c`), so the rejected line left that heli with the
governor disabled entirely — not merely differently tuned. That finding is
what motivated the arming gate: a restore with unresolved rejections now
withholds the `aux … 0 …` (BOXARM) mapping, so the FC cannot arm until a
human settles each line.

### 3c. Arming gate — CONFIRMED on hardware (2026-08-04)

First real exercise, during a snapshot restore onto the rolled-back 4.5.1:

```
15:39:19  restore committed with save (0 rejected, arming withheld: 1 line(s))
15:40:59  completing restore: 0 fix(es) + 1 arming line(s)
15:40:59  arming re-enabled and saved — restore complete
```

- [x] The restore withheld the `aux … 0 …` (BOXARM) line and committed
      without it — the FC spent ~100 s configured and unable to arm.
- [x] "Complete restore + re-enable arming" applied the withheld line and
      saved; arming restored.
- [x] A clean dump (0 rejections) needs no decisions, so the gate is a
      single extra click rather than a speed bump.
- [ ] Still to exercise: a restore WITH rejections, so the resolve UI's
      per-line rationale/evidence and the blocked completion button are
      seen on hardware (the 4.6 upgrade path produces two).
- [ ] Sanity: closing the tab mid-way leaves the FC still unable to arm.

### 3d. The `batch start` config wipe — ROOT-CAUSED AND FIXED (2026-08-04)

A restore that reported **"310/310 commands, 0 rejected, saved"** left the
aircraft on near-default settings: the `# servo` section was simply absent
from the following `diff all`, even though all three `servo` lines were
present in the dump that had just been replayed.

Cause, confirmed in `rotorflight-firmware/src/main/cli/cli.c`: a dump opens
with `batch start`, and heliup replayed it verbatim. `prepareSave()` returns
false when `commandBatchActive && commandBatchError`, so `cliSave` never
reaches `writeEEPROM()` — **one rejected line anywhere in the batch silently
discards the entire restore**, while the FC still returns a prompt and heliup
still called it a success.

Fixed on both sides:

- `isBatchLine` filters `batch start`/`batch end` out of every replay, so no
  restore can be voided as a unit again.
- `commitSave` no longer assumes: a real save writes EEPROM and reboots, so
  the prompt never comes back. A returning prompt is now reported as
  `saved: false` with the firmware's own text.

Verification pass — a full `dump all` import restored onto the S2 Ultra:

```
16:49:23  restoring… 1576/1576 commands
16:49:25  restore committed with save (0 rejected, arming withheld: 19 line(s))
16:50:20  completing restore: 0 fix(es) + 19 arming line(s)
16:50:23  arming re-enabled and saved — restore complete
```

- [x] The servo section came back, values identical to the operator's own
      backup file: `servo 1 1444` / `servo 2 1635` / `servo 3 1413`
      (`-650 650 535 535 400 60 2` on each).
- [x] The arm mapping came back correctly: `aux 0 0 0 1950 2050 0 0`.
- [x] `dump all` (1576 commands) is the defaults-proof restore path and
      takes ~2 min at ~70–90 ms/line — the per-line prompt wait is what
      produces the rejection report, so it is not optional.

**Finding — the arming gate over-withheld on a `dump all`; FIXED.** 19 lines
were withheld where the aircraft has exactly one arm mapping. The aux block
from the dump shows why:

```
aux 0  0 0 1950 2050 0 0      <- the real arm switch (live range)
aux 1 53 2 1950 2050 0 0      <- some other mode
aux 2..19  0 0 1500 1500 0 0  <- 18 unused slots: mode 0 by default, zero-width
```

A `dump all` prints every aux slot, and an unused slot carries mode 0 simply
because that is the default — so matching on mode alone caught all 19. Not a
safety hole (the genuine BOXARM line was among them and the FC could not arm),
but the count misleads, and on an in-place restore a deferred empty slot
leaves a stale mode live until completion.

`isArmingLine` now requires mode 0 **and** a live range (`start < end`). A
zero-width or inverted range can only ever leave BOXARM disabled, never enable
arming, so replaying those inline is safe; anything that fails to parse is
still withheld. On this aircraft the gate now holds back exactly one line —
regression-tested against the captured aux block above.

### 4. Rollback rehearsal (order step 4)

- [ ] 4.6.0 → 4.5.1 flash + restore returns the heli to its exact
      pre-upgrade state (compare a fresh `diff all` against the original
      snapshot).

## Recording results

Paste back: bootloader entry behavior, erase/write timings, the restore
report (both directions), and any rejected settings lines. Mismatches
become fixes before M2 closes.
