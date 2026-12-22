# First run: an older Goosky factory FC (2026-12-19)

The third bench aircraft is what a **first-time heliup user** plugs in: a Goosky
S2-family helicopter that has never been near heliup, still on the firmware it
left the factory with. It is the same F4MINI board as the other two bench
aircraft, configured the OLDER way — and heliup's board-configuration gate did
not see it. Nothing was written to this aircraft before the fix; this records
what a run WOULD have done, and what heliup does now (**Decision**, below).

Fixtures: `packages/core/src/msp/client.test.ts` (`HW_BOARD_INFO_GOOSK_450`,
`HW_BUILD_INFO_GOOSK_450`), `packages/flows/src/flash/boardConfigSource.test.ts`
and `packages/flows/src/flash/boardChoice.test.ts` (this board's real pin map
against the real GOOSKY_F4MINI config).

## What the user sees, step by step

Built from `b834a2c` (branch `claude/unify-radio-tree-devicerow-1ah8qy`).

1. **`heliup detect`** — a new aircraft, named off nothing:

   ```
   aircraft      Aircraft 040c03 (aircraft-f6bca03e)
   stm32 uid     001000cc1111222200040c03
   firmware      RTFL 4.5.0
   msp api       12.8
   board         not reported
   board id      S405
   mcu target    STM32F405
   manufacturer  GOOSK
   build         Jun  2 2025 21:14:34 e77d192
   ```

   The other two bench aircraft report `board GOOSKY_F4MINI`, `manufacturer GSKY`
   (factory 4.5.1, Jul 25 2025, e69823a). This one's `MSP_BOARD_INFO` has
   zero-length board-name and board-design strings.

2. **`heliup snapshot capture`** — works (360 lines), but warns *"No baseline
   describes what this aircraft is running"*: no shipped baseline installs 4.5.0,
   so the snapshot cannot be a firmware rollback target.

3. **`heliup pin rf-2.3` → `heliup plan`** — would show one `fc` flash,
   4.5.0 → 4.6.0, artifact resolved. Nothing in the plan mentions the board.

4. **`heliup run`** — **would have flashed the generic unified 4.6.0 image
   with no board configuration and no warning.** See the gap below. Now it
   asks which board this is first.

## The identity evidence

The board's own `# name:` comment is `GOOSKY F405`, `manufacturer_id GOOSK`, and
— unlike the newer factory build — its hardware definition is in its `diff all`:

- `resource` lines for motors (C08, A08), servos (B04, B05, B00), UARTs, SPI,
  gyro CS/EXTI, flash CS, LEDs;
- `align_board_roll = 180`, `align_board_yaw = 90`, `system_hse_mhz = 8`,
  `gyro_1_bustype = SPI`, `gyro_1_spibus = 1`;
- `feature ESC_SENSOR`, `battery_meter = ESC`, `dshot_bidir = ON`,
  `motor_pwm_protocol = DSHOT300`.

Compared against `rotorflight-targets` `configs/GSKY-GOOSKY_F4MINI.config`:
**every resource in that config is present here, on the same pin.** This board
additionally maps UART3 (B10/B11), UART6 (C06/C07) and an LED strip (C09). The
only setting the config has that this diff lacks is
`gyro_1_sensor_align = CW0`, believed to equal the default — not confirmed.

So this is a GOOSKY_F4MINI, and the evidence for that is in the bytes, not in
the name it reports.

## The gap (fixed 2026-12-19)

`boardConfigSourceFor` (`flows/src/flash/flashFlow.ts`) returns `undefined`
when `boardName` or `manufacturerId` is missing, and `prepareArtifact` treats
`undefined` as "not FC firmware" — `if (board === undefined) return flat;` —
so `applyBoardConfig` never runs. That is exactly the path the function's own
doc calls *"the original bug wearing the fix's clothes"*. The test that pinned
`undefined` justified it with *"an older FC that answers neither is the one case
where a bare unified image is all heliup has"*; this aircraft answers one of the
two, and heliup does have its config.

**What a run would actually produce is not obviously broken**, which is what
makes it worth writing down. Because this board's hardware definition is in its
`diff all` (it was computed against defaults WITHOUT custom defaults), the
settings restore would replay the resources, alignment and clock onto the
generic image. Two things are unverified: whether 4.6.0 accepts every one of
those lines (a rejected `resource` line would hold arming back, which is safe),
and whether `defaults nosave` at the top of the replay interacts with them as
expected. It would also come up still reporting no board name, so every later
flash takes the same unguarded path.

## Decision: ask, then splice

Chosen over refusing outright (blocks every owner of an older Goosky) and over
flashing bare when the snapshot carries the hardware (leaves the board nameless,
so every later flash takes the unguarded path again).

1. **No name is no longer "not FC firmware".** `boardConfigSourceFor` returns a
   source with NO artifact and an `unnamed` block for any FC that answered but
   did not name its board, carrying every config the baseline pins as
   candidates. `applyBoardConfig` refuses it with its own message. Every path
   that reaches the gate without the question — the app's local-build flash,
   a library flash, a host with no `chooseBoardConfig` — now refuses instead of
   writing a bare image.
2. **The runner asks before anything is built** (`createJobRunner`, option
   `chooseBoardConfig`). It reads the board's pin map from the newest settings
   snapshot heliup holds for it (none → refuse: "take one first"), fetches every
   candidate config through the verified artifact path, and scores it with core
   `scoreBoardConfig`: pins only (`resource` lines), never `set` lines, because
   a board's own settings legitimately override defaults.
3. **Only full matches are offered**: same MCU (off the config's header) and
   every pin the config assigns assigned identically on the board. Extra pins
   on the board are shown, not counted against it. Everything else is listed as
   ruled out, with the reason. For this board: `GSKY-GOOSKY_F4MINI`, 23 of 23
   pins, with the board also using `LED_STRIP 1`, `SERIAL_TX/RX 3`, `SERIAL_TX/RX 6`.
4. **The operator names it.** Terminal: the config name typed in full (a menu
   number is the muscle memory `yes` in full exists to defeat). Browser: a
   choice dialog whose cancel is Stop. The runner accepts only an OFFERED key.
5. **The confirmed config owns the board's identity.** The source is marked
   `confirmed`, and the post-flash restore drops the old dump's
   `manufacturer_id` / `board_name` / `board_design` lines — otherwise
   `manufacturer_id GOOSK` would be replayed over the spliced `GSKY`, and the
   next flash would key on `GOOSK-GOOSKY_F4MINI`, which nobody pins. Every other
   line, resources included, still replays: the operator's configuration is
   device-SOT.

**Run on the real board 2026-12-19** (`heliup run --port …` on
`aircraft-f6bca03e`): the job asked "Which board is this?", offered only
`GSKY-GOOSKY_F4MINI` (23/23 pins; 4 F7/G4 configs ruled out by MCU and both
FLYWING F405 configs by 16 of 25 pins differing), and the operator typed it in
full. Pre-flash snapshot `snapshot-6a174c9c`; DfuSe sector erase, 551258 bytes
written and read back; FC reported 4.6.0 after manifestation; the restore
logged `not replaying the old board identity … manufacturer_id GOOSK`. A
re-detect then read `MSP_BOARD_INFO` as `GOOSKY_F4MINI` / maker `GSKY` — the
board names itself now. **4.6.0 accepted every `resource` line from the 4.5.0
dump**: the restore rejected exactly one line, `set gov_mode = MODE1`, and
withheld the one live arm line, as on the other Goosky boards.
Settled with the operator's yes (`completeRestore`: `gov_mode = ELECTRIC`,
then `aux 0 0 0 1645 2090 0 0`); snapshot `snapshot-d2c30888` confirms
`board_name GOOSKY_F4MINI`, `manufacturer_id GSKY`, the arm line and the
governor.

**ESCs: a stock Goosky S2 ships a FACTORY AM32 build heliup cannot replace.**
`heliup scan esc` read both as `GSK_3S_F421 2.16` (STM32F051 signature, settings
layout 1, bootloader 1). The S2 Ultra's ESCs read `GOOSKY_3S_F421`, the only
Goosky target upstream has (added in AM32 `4428a933`, 2025-11-06; v2.16 ships no
Goosky image, and `GSK` appears nowhere in v2.20's `Inc/targets.h`). The plan
correctly resolves no artifact for `GSK_3S_F421`. Cross-flashing the official
image would be a guess about the pin mapping the factory build hard-codes, so
the operator kept 2.16: `esc`, `esc-0` and `esc-1` are PINNED at 2.16 and the
plan reads `changes no`.

**A per-ESC pin does not cover the collective step.** `heliup plan` without a
fresh scan builds ONE `esc` step from the remembered collective reading, and a
pin is exact-keyed, so pins on `esc-0`/`esc-1` left that step planning a flash
(harmless here only because no artifact resolved). The collective `esc` had to
be pinned too.

**Resolved the same day by judging the build, not by pinning.** The scan now
records the ESC's firmware name (`DetectedDevice.firmwareName`), and the planner
emits a `noop` with `no-upstream-image` for a name no shipped template publishes.
Re-scanned on the real heli (port picked automatically — the one whose USB
descriptor says Rotorflight), the stored record reads
`{"version":"2.16","firmwareName":"GSK_3S_F421"}`, and a plan from the real
registry with the three pins removed reads `esc noop — GSK_3S_F421 is a factory
build with no upstream image`. The pins stay as the operator's record; a new
stock S2 needs none.

## The stock-S2 first run, as heliup now runs it

`heliup run` (no `--port`) → newest template offered, `yes` → plan with a
`Tune:` note → "Is this board GSKY-GOOSKY_F4MINI?" `yes` → plan `yes` → snapshot,
splice, flash, restore → each rejected setting (here `gov_mode = MODE1`) shown
with its rule, `yes` → fixes and arm line replayed, arming back. ESCs: a factory
build, left alone, said so. Not yet run end to end on a fresh stock S2 — every
piece is proven on hardware separately or in tests, the whole sequence is not.

## Same session, related

- The restore onto 4.6.0 rejects `set gov_mode = MODE1` (→ `ELECTRIC`, the
  unverified migration rule) and `set rc_arm_throttle` (removed, verified drop)
  on every Goosky factory config — this one carries `gov_mode = MODE1` too.
- This board's arm range is `aux 0 0 0 1645 2090` and it binds mode id 1 on
  AUX3, where the newer factory config has `aux 0 0 0 1950 2050` and RESCUE.
- The first bench S2 (`aircraft-b4960240`)'s newest snapshot (7 Aug, pre-flash)
  has NO `aux 0` arm line: a restore that day withheld arming and nothing
  completed it, and the next flash restored from that withheld dump.
