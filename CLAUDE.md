# heliup — notes for coding agents

heliup manages firmware, settings and scripts for Rotorflight helicopters:
flight controller (FC), AM32 ESCs, ExpressLRS receiver, EdgeTX transmitter and
its SD card. It has two hosts, a Chromium web app and the `heliup` command line.
`docs/handoff.md` is the founding product brief.

This file holds what you cannot learn quickly from the code and what is costly
to get wrong. Module headers carry the detail and the evidence; read the header
before changing a module. Keep this file short: add a rule, not a history.

## Commands

```sh
pnpm install
pnpm run ci          # build → typecheck → test → licence check (what CI runs)
pnpm run build
pnpm run test        # needs a prior build: tests import packages from dist/
pnpm --filter @heliup/app run dev    # WebSerial needs Chromium on localhost/HTTPS
node packages/cmd/dist/bin.js --help
pnpm --filter @heliup/core exec vitest run src/version/range.test.ts
```

Bench tools, not part of CI: `tools/manifest-verify` (run when a pin changes;
needs the network), `tools/lua-sync-real` (real Lua suite archives),
`tools/am32-model` (heliup against AM32's own flash routine; Linux only).

## Packages

| Package | Holds |
| --- | --- |
| `core` | Framework-free engine: manifest, planner, executor, registry, journal, library, MSP, CLI, radio card logic. No runtime dependencies, no DOM or node typings. |
| `upstream` | What was learned from another project's code: AM32, ExpressLRS, esptool, DfuSe, EdgeTX, rotorflight-targets. |
| `flows` | Platform-free orchestration. Every `confirm`/`choose`/`pick` is a callback the host supplies. |
| `manifest` | Shipped compatibility data and schemas; its tests are the manifest CI. |
| `app` | Browser host: WebSerial, WebUSB, IndexedDB, UI. |
| `node` | Node host: serialport, libusb, files. |
| `cmd` | The `heliup` binary. Named `cmd` because "CLI" means the FC's serial console here. |

Orchestration belongs in `flows`. A host supplies answers and surfaces, never
sequencing: if a command or a view starts to look like a flash sequence, it is
a second implementation. `docs/cli-surface.md` maps app actions to commands.

## Licence and provenance (strict)

- Every package is GPL-3.0-only; every source file starts with
  `// SPDX-License-Identifier: GPL-3.0-only`. `tools/licence-check` enforces it.
- Anything learned from another project's code goes in `upstream`, and its
  header names the source.
- **am32-configurator has no licence** and **EdgeTX is GPL-2.0-only**: record
  facts from them, never copy their code or comments.
- AM32 setting names come from AM32's own `Inc/eeprom.h`
  (`manifest/data/am32-eeprom.json`).

## UI and CLI copy (strict)

- Main screens have no paragraphs: short labels, versions and `key: value` chips.
- Natural English: one complete sentence, never a telegram fragment.
- Read actions have no modal unless they interrupt the link. Write actions have
  at most one: a sentence plus `old → new` rows.
- An error is one sentence: what failed and what to do next. `flows` returns
  typed facts, not prose.
- Never hardcode device, firmware or facet names, or bare progress verbs, in
  app views and actions. Use `deviceLabel`, `firmwareFamilyLabel`,
  `facetLabel` and `ActivityPhase`/`activityLabel` (`app/src/app/`).
  `vocabulary.test.ts` enforces this.
- Never invent or change UI wording without the owner's approval.
- The display words are Aircraft and Transmitter; internal ids never render.

## Engineering discipline (strict)

- One source of truth per concept. If two places compute the same thing,
  extract one typed function.
- Model the domain: no `if (kind === 'special')` beside existing logic. Use
  closed unions and exhaustive switches.
- Loud failures over silent fallbacks.
- Views render; actions orchestrate I/O; planning is pure.
- Every bug fix gets a test, including the round trip and sibling call sites.
- Mocks must be as strict as the hardware. A mock that agrees with the code has
  hidden real bugs here more than once: when silicon refuses something, make the
  mock refuse it too.
- Transcribe a payload layout from the firmware that serves it, never from
  another tool that reads it.
- On the bench, record results and findings in the registry or journal.

## The model: source of truth decides the operations

| Source of truth | Operations | Backup |
| --- | --- | --- |
| Upstream (firmware, Lua suite, EdgeTX, AM32) | resolve, fetch, verify, install | never needed |
| The device (FC settings, ESC settings, radio `MODELS/` and `RADIO/`) | back up, restore | the only protection |

The source of truth belongs to what is on the device now. A local build or an
edited script is the operator's: heliup cannot fetch it back.

## Safety rules

Breaking one of these can wipe a configuration, brick a part or crash a heli.

### Writing in general

- **No write without a successful backup.** `adapter.backup()` returning `null`
  means there is nothing to back up; throwing aborts the action.
- **No TTY means no.** `requireInteractive` runs before the port opens. There is
  no `--yes`.
- **Never merge confirmations** that state different facts.
- In dialogs, dismissal resolves to the safe answer and a writing action must
  not be the default focus. Use the platform `<dialog>`, never `window.confirm`.
- CLI exit `3` means heliup refused and nothing was written. Exit `4` means
  something may be half written. If unsure, use `4`.
- A host that cannot flash (no DFU) refuses the whole job before the backup.
- Run a subset of a plan only through `subsetPlan`, and show what it pulled in.
- The journal is append-only and is a record, never a gate. Journal an ESC
  write only after its read-back verifies.

### FC firmware

- `applyBoardConfig` is the only way to reach `flashImage`. Release images are
  generic per MCU; without the board's config spliced in, the FC has no pin map
  and a settings restore cannot put it back. A board that does not name itself
  is asked about, never flashed bare.
- Artifacts are keyed by `targetName` (MCU), board configs by
  `<manufacturerId>-<boardName>`.
- `ResolvedBaseline.artifactFor` has no version dimension. Check the baseline
  installs the version you want before using its artifact.
- Flashing erases the chip, then settings are replayed from a `diff all` taken
  in the same CLI session that enters DFU. Never offer a flash without it.
- DFU: never mass-erase with `0x41` and no address; erase sector by sector and
  wait the device's own delay. Change `stm32Dfuse.ts` only against its named
  upstream. F405 recovery needs BOOT0 held while plugging in.
- A local build reports whatever its source says. Record it with
  `baselineDescribingAircraft`, or a rollback overwrites it with stock.

### Settings restore

- Never replay `batch start`/`batch end`: one rejected line would then stop
  `save` writing anything.
- Believe a save only when the FC reboots.
- **The arming gate:** restore withholds live `aux` lines for arm (mode 0).
  Only `completeRestore` re-enables them, after every rejection is settled.
- Rotorflight 4.6 ties accelerometer calibration to the board;
  `rekeyAccCalibration` rewrites it, only when the dump is from this board.
- An imported dump with another `mcu_id` needs an explicit override.
- Only `verified: true` migration rules apply automatically. Anything changing
  flight behaviour is proposed to a human.

### Link and MSP

- `LinkSession` (`flows/src/state/session.ts`) is the only owner of the
  transport. Never keep a handle across an await. A flow that drops the link and
  has a message drops first, then speaks.
- The CLI's `exit` and `save` reboot the FC. Never call `cancel()`/`close()` on
  a port whose device is rebooting; use `abandon()`.
- One link, one consumer: `MspClient.detach()` before `CliSession.enter()`.
- After MSP passthrough the FC needs a reboot before it speaks MSP again.
  Builds with the DTR fix reboot when the port closes; others need a replug.
- **A replug means unplugging the flight battery too.**
- Read a CRSF receiver through CLI `serialpassthrough`; MSP passthrough cannot
  hear it on stock firmware.
- `SERIAL_FUNCTION` values are bit indexes, not masks.
- `requestDevice()` needs a fresh click; use `requestGesture` and call the API
  first in the handler.

### ESC (AM32)

- Never mass-erase. Flash only from the variant's `firmwareStart`, never into
  the settings page (`planAm32Flash`); the margin is one byte.
- Never send page erase (`0x39`). The erase is implicit when a write lands on a
  page boundary, so writes must ascend and stay 256 bytes.
- Retry every 4-way command in a flash. `DeviceInitFlash` fails intermittently
  by design.
- Wait `PASSTHROUGH_SETTLE_MS` after entering passthrough.
- The ESC reset comes last and is non-fatal: write → settings check → verify →
  reset.
- The pack is read at the moment passthrough is entered
  (`enterPassthroughSamplingPack`). Nothing may supply a cached reading. Refuse
  to start on a low pack; never abort half way.
- The settings page is read with `DeviceRead`, not `DeviceReadEEprom`.
- Signatures `0x2B06` and `0x1606` need address shifting that is not
  implemented. Keep refusing them.
- The name block is the artifact key. Never cross-flash a factory build heliup
  has no image for, and never guess an ESC index.
- A pinned image may carry `escSettings` (AM32 2.22 brakes the main rotor at
  motor-off unless set to coast).
- Keep `am32.ts` changes tied to a checked source.

### Receiver (ExpressLRS)

- **A flashed UID overwrites the stored binding.** A wrong bind phrase unbinds
  the receiver; a bind-button receiver must get no `uid`. The ESP8285 ROM cannot
  read flash, so the old binding cannot be backed up. The WiFi route can check
  it first.
- Mint a new `flash-discriminator` on every flash.
- Append a well-formed options block (`appendElrsOptions`).
- `flashBegin` takes the erase size (`esp8266EraseSize`), not the image size.
- No `FLASH_END` after the data on the ESP8266 ROM; leave with `runUserCode`.
- `ELRS_BOOTLOADER_BAUD` equals the CRSF baud (420000).
- Send the ROM training sequence before the reboot frame.

### Transmitter SD card

- `MODELS/`, `RADIO/`, `LOGS/` and `SOUNDS/` are the pilot's; heliup writes only
  scripts, widgets and verified firmware files.
- Never delete a file heliup cannot prove is the suite's. Warn before replacing
  an edited one, and say so when edits cannot be told apart.
- A radio without the Lua suite is a choice, not an outdated device.
- Paths compare case-insensitively (`foldPath`), including on node.
- Write to a temporary name and rename.

## Other things that bite

- **Versions.** Partial ranges (`2.2.x`, `>=2.10`) include that era's
  prereleases. `tryParseVersion` returns `null`, not `undefined`. An unreadable
  version is never "out of date". Each component has its own version line:
  Rotorflight firmware is 4.x, the Configurator and suite are 2.x.
- **Intent.** A device's intent is pinned, desired (materialised from a
  template) or absent (judge and plan nothing). Intents decide; `compatible`
  ranges only warn. Going backwards is allowed and always labelled.
- **Identity.** An aircraft is its STM32 UID. ESCs and receivers have no serial
  number, so a changed reading means the part may have changed.
- **Artifacts.** Never put placeholder hashes in the shipped manifest. A missing
  file is not a corrupt one (`ArtifactMissingError`); dev servers answer missing
  paths with HTML.
- **Library and journal.** Binary content is stored by sha256 and re-hashed on
  read. Manifest artifacts are a live view, never copied into the library.
  Classifying an image never replaces the flash path's own checks.
- **macOS serial.** node-serialport cannot read USB CDC unaided (`pumpReads`).
- **node-usb.** Pass the long timeout on every control transfer and an empty
  view for data-less requests.
- **Servo centring** (`heliup swash`) moves only servo centres, while disarmed.

## Conventions

- ESM only, `verbatimModuleSyntax` (use `import type`), strict TS with
  `noUncheckedIndexedAccess`.
- Tests are colocated (`*.test.ts`); shared fixtures live in `src/testing/`.
- App tests run in node; opt into a DOM with `// @vitest-environment happy-dom`
  on the first line.
- Export new public API from the package's `src/index.ts`.
- Captured hardware payloads in `core/src/msp/client.test.ts` are fixtures:
  do not edit them to make a test pass.

## Where to read more

| Topic | Document |
| --- | --- |
| Registry, journal, library, intents | `docs/data-model.md` |
| App ↔ command line | `docs/cli-surface.md` |
| Firmware sources and routes | `docs/firmware-acquisition.md`, `docs/edgetx.md` |
| What has run on real hardware | `docs/m1-…`, `m2-…`, `m2b-…`, `m5-hardware-validation.md`, `am32-2.22-qualification.md`, `hardware-certification.md` |
| Bench procedures | `docs/bench-runbook.md` |
| Proposed firmware changes | `docs/upstream-proposals.md` |

The `ui-*.md` documents describe earlier designs of the web app; check the code
before relying on them.
