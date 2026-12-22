# m2b hardware validation — the DfuSe rework and the recovery door, from a terminal

Bench session 2026-08-07 evening, Goosky S2 Ultra (GOOSKY_F4MINI / STM32F405,
ROM bootloader serial `386434893035`), macOS, USB only — flight pack
disconnected throughout, blades off. Everything below ran through
`heliup recover` and the same `@heliup/flows` engine it drives, over
`@heliup/node`'s libusb transport — the browser was not involved. This is the
record the bench handoff (`docs/bench-handoff-fc.md`) asked for; the ladder
was A–B with the door's own failure loop exercised for real in the middle.
Log lines quoted are from the session transcript verbatim.

## The claims, each tied to what was seen

**The CLI `dfu` route into the bootloader works, and the terminal adopts it
unaided.** `CliSession` sent `dfu`, `0483:df11 STM32 BOOTLOADER` enumerated
within 0.8 s, and `waitForDfuDevice`/`openDfuDevice` claimed it with no
chooser and no gesture — the one way a terminal is simpler than the browser.

**Rung A — adopt, describe, cancel — passed on hardware.** The door fetched
and hash-verified the real 4.6.0 artifact
(`6418209baf1b…`, the manifest's pin), spliced the real board configuration
(`board configuration written: 1859 of 6136 bytes at 0x8002808
(GSKY-GOOSKY_F4MINI)`), put the image hash, the splice line, the
cannot-back-up sentence and the snapshot offer in one confirmation, and on
"anything but yes" exited 3 with the board untouched in DFU. Every sentence
it printed was true.

**Rung B — the full flash — passed end to end.** Per-sector erase (12
sectors, never a mass-erase command), 551,258 bytes written in ~32 s
(matching m2's browser numbers), **read-back verify in 1.8 s**, manifestation
reboot, first boot applying the spliced defaults, `snapshot-8bbb13b2`
restored with **0 of 351 lines rejected**, the one BOXARM line withheld
through the restore and re-enabled by the completion, and the configuration
fingerprint round-trip **identical** (351 sorted lines diffed clean against
the pre-flash export).

**The splice is proven on the flying side, not just in the image.** Read
live off the freshly booted firmware before any settings restore:
`system_hse_mhz = 8` with `Clock=168MHz (PLLP-HSE)` in `status` (the crystal
actually in use), `battery_meter = ESC`, gyro `ICM42688P … locked` at
4 kHz, `serial 20 1` (MSP on the VCP). A generic image has none of that and
a settings restore returns none of it.

**The board ended on the OFFICIAL release.** Before: build
`Aug 7 2026 16:23:51 norevis` (a local build). After: `Jun 30 2026 07:19:54
118e912` — the release revision. The recovery deliberately replaces whatever
was there with the pinned artifact; the operator confirmed that intent
before the ladder ran.

**Exit-code honesty held under real failure.** Two runs died mid-erase (see
below). Both printed exit 4's sentence — `SOMETHING WAS WRITTEN. Re-detect
before flying.` — with `RecoveryIncompleteError`'s come-straight-back
remedy, and both times the remedy was true: the door re-adopted the
half-erased board and the third full attempt completed. The cancel path's
exit 3 (`nothing was written`) was equally true both times it fired. This is
drills D1/D2's substance, arrived at involuntarily: a genuinely failed flash,
a board only the door could reach, recovered by the door alone.

## Assumption scorecard (handoff §"PROVEN vs ASSUMED")

1. **Per-sector erase delays honestly reported — FALSE, quantified.** The
   F405 ROM reports `100 ms` for every sector. Measured stalls: 16 KB
   sectors ~220 ms, 64 KB 863 ms, each 128 KB sector 1719–1829 ms, during
   which the ROM NAKs the bus and the poll simply waits. Being stalled by
   the device is the flow control; the transcription's own host
   (`chrome.usb`) runs with no timeout at all.
2. **Verify wall-clock ~30 s — ten times too cautious.** 1.8 s for 551 KB.
3. **Interrupted bootloader clears to `dfuIDLE` — TRUE.** Seen twice: from
   `dfuERROR`/`errUNKNOWN` after a crashed probe, and from `dfuDNLOAD_IDLE`
   after an interrupted erase; `clearStatus`'s CLRSTATUS loop walked both
   back.
4. **WebUSB grant survives a BOOT0 replug — moot for this host.** libusb
   needs no grant. Untested in the browser tonight.
5. **The recovery door end to end — TRUE**, including re-adopting a board
   after its own failed write.

## What the bench found that nothing else could

- **node-usb v3, three defects in one file** (`usb/dist/index.js`): control
  transfers take their timeout as a hidden per-call third argument defaulting
  to 1000 ms; the `deviceTimeout` option never reaches them; and a data-less
  `controlTransferOut` crashes on `undefined`. The 1000 ms default cancelled
  a stalled GETSTATUS ~1064 ms into the first 128 KB sector erase, three runs
  in a row; the crash fired on the first CLRSTATUS (data-less) against the
  real ROM. Fixed in `node/src/dfu.ts` (per-call timeout on every transfer,
  empty view instead of absent data), each pinned by a test.
- **Cancelling a transfer against a busy ROM wedges its USB stack.** After
  the timeout cancel, the bootloader answered nothing (IOKit
  `kIOReturnNotResponding`) while still enumerating from cached descriptors.
  A USB port reset (`device.reset()`) recovered it in 70 ms without touching
  the MCU. Worth building into the door's adoption as self-healing — noted
  as follow-up, not yet implemented.
- **node-serialport cannot read a USB CDC device on macOS unaided** — found
  during the day's read-only sweep, fixed as `pumpReads` +
  `withoutStreamReads` (see the CLAUDE.md bullet; two defects, one hour
  each).
- **First boot after a splice is slow and MSP-shy.** With custom defaults
  applying on first boot, MSP did not answer for tens of seconds while the
  CLI did; after the restore's reboots the product `detect` path worked
  first try. Not fully root-caused; the working theory is boot-time
  application plus scripts querying faster than the port settles. Watch it;
  do not paper over it.

## Rung C — the plan path, both directions, later the same night

**Both flashes ran through `heliup run` itself** — the runner's own
`waitForDfuDevice` wiring, fresh pre-flash snapshots each way
(`snapshot-4a18c136` down, `snapshot-4c62b838` up), per-sector erase, verify,
and the report's careful read-back wording ("the firmware naming itself on a
board that booted — it is not a comparison of the bytes on the flash").

**The downgrade surfaces rendered from real readings**: the plan and the
confirmation both carried `4.6.0 -> 4.5.1   GOES BACKWARDS`, with
`outside-compatible-range` as knowledge beside the operator's intent.

**The cross-version restore produced the shipped migration rule's own
case**: 4.5.1 rejected `set gov_mode = ELECTRIC` (`INVALID VALUE` — its enum
is OFF/PASSTHROUGH/STANDARD/MODE1/MODE2), the exact rule
`migrations.json` carries as deliberately unverified because it changes
flight behaviour. The gate answered correctly: arm withheld, CANNOT-ARM
printed, no flag past it.

**A real gap in the warning's gating, found by the upgrade leg**: the
upgrade's own snapshot captured the DEGRADED config (348 lines — the arm
line absent because the downgrade's rejection was never settled), and its
restore rejected 1 line with 0 arm lines withheld — so the CANNOT-ARM block,
gated on `heldBack > 0`, stayed silent over a rejection on an aircraft that
also could not arm. Filed as follow-up: the warning must fire on rejections
too, with wording for the no-arm-line-existed case.

**The night closed with the known-good config restored** (0 rejected, the
arm line withheld and re-enabled by completion) and the round trip proven at
its widest: the final capture (`snapshot-2ae5baa0`, 351 lines) diffed
IDENTICAL against the pre-flash export taken before any of it — one
configuration through two full erase-and-write cycles in opposite
directions.

## Still unproven

- **BOOT0-while-plugging never reached the ROM tonight** — two attempts
  enumerated normal firmware. Prior sessions proved the route on this board;
  tonight's failures are unexplained (technique vs. button). Until
  re-proven, the CLI `dfu` route is the demonstrated way in — which requires
  RUNNING firmware, so a genuinely dark board still depends on BOOT0.
- The drills **as designed** (deliberate kill mid-write, deliberate USB
  pull) — though rung B's involuntary failures exercised their substance:
  a genuinely interrupted erase, a board only the door could reach,
  recovered by the door alone.
- The tail-motor/receiver side of the aircraft was untouched throughout, per
  the handoff's FC-only scope.
