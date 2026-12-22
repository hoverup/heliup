# heliup — Project Handoff Brief

> Working name: `heliup` (provisional — alternatives considered: `rotorup`, `groundcrew`, `hangar`).
> Tagline: *"A package manager for RC helicopters. Keep Rotorflight, EdgeTX, ELRS, and AM32 versions in sync across your fleet."*

## 1. Problem

A working Rotorflight helicopter (reference hardware: Goosky S2 / S2 Ultra + RadioMaster TX15S Max) is **five independently-versioned firmware targets** with an implicit, unpublished compatibility matrix:

1. **Rotorflight firmware** on the flight controller (STM32, DFU flashing over USB)
2. **Rotorflight Lua suite** on the radio's SD card (must match RF major version)
3. **EdgeTX** on the radio
4. **ExpressLRS** on the internal TX module and the receiver (flashed via WiFi or FC passthrough)
5. **AM32** on the ESC (flashed via FC passthrough)

Each has its own flashing tool (Rotorflight Configurator, EdgeTX Buddy, ELRS Configurator, AM32 configurator, manual SD-card file copying). Upgrades routinely break settings, telemetry sensor discovery, or Lua script loading. Users resolve this via forum archaeology.

**heliup is an orchestrator, not another flasher.** It resolves known-good version baselines, plans changes across all devices, applies them with full backups, and rolls back as a unit.

## 2. Product principles

- **No login, ever, for core flows.** Local-first. Must work at a flying field with no connectivity (manifest cached).
- **Plan → apply semantics** (Terraform mental model). Never flash without showing a diff first.
- **Backup before every change.** Rollback is the trust feature that makes people press "upgrade."
- **Orchestrate, don't rewrite.** Reuse existing flashing logic/protocols; reimplement only where extraction is impractical.
- **Browser-first** (WebSerial/WebUSB, zero install — on-theme for a tool whose pitch is "easier to install"). Tauri desktop wrapper later if SD-card filesystem work demands it.

## 3. Core architecture

### 3.1 Compatibility manifest (the heart of the system)
A versioned JSON repo, separate from the app, community-maintainable, CI-validated.

Sketch:

```json
{
  "baselines": [
    {
      "id": "rf-2.2-stable",
      "channel": "stable",
      "components": {
        "rotorflight": "2.2.1",
        "lua-suite": "2.2.x",
        "edgetx": ">=2.10",
        "elrs": "3.5.x",
        "am32": "4.5.1"
      },
      "artifacts": {
        "rotorflight": {
          "targets": { "GOOSKY_S2": { "url": "...", "sha256": "...", "redistributable": true } }
        }
      }
    }
  ],
  "presets": [
    { "id": "goosky-s2-ultra-official", "appliesTo": "rf-2.2-stable", "description": "Official S2 Ultra tune, RPM profiles 4400/5100/5500" }
  ]
}
```

Design notes:
- `redistributable` flag + optional `fetch-from-vendor-url` handles any vendor-specific blobs with unclear licensing.
- All artifacts pinned by SHA-256.
- Resolver must support semver ranges and "channels" (stable / latest).

### 3.2 Device registry (local-first)
Two entity types, **many-to-many linked**:

- **Aircraft** — anchored to the STM32 96-bit unique ID (read over MSP/CLI; survives reflashes). Holds: pinned firmware baseline, detected versions, settings snapshot history (`diff all` dumps), tune/preset lineage, backup archive. ESC and receiver are tracked as *children* of the aircraft (AM32 has weak identity; a physical swap is detected via version mismatch against the pinned baseline).
- **Radio** — identified by EdgeTX serial, with a tool-written ID file on the SD card as fallback. Holds: EdgeTX version, Lua suite version, its own pinned baseline, linked aircraft.

**Superseded 2026-08-06.** This section said the resolver's key constraint was that a radio's Lua suite must satisfy *all linked aircraft*, and that its baseline should be derived from them. That models a coupling that does not exist: a transmitter is set up independently and bound in the field, to a new airframe or to somebody else's, so there is no fixed set of helicopters to satisfy. **A radio pins its own baseline, exactly as an aircraft does** — any device to any baseline, changed at any time, as a field decision.

What survives is the WARNING, which is a different question. Where the links are known, a caller may ask "would this suite break other aircraft on this radio" and the planner emits `shared-lua-conflict`. What it may never do is *resolve* a radio's baseline from links.

Storage: IndexedDB in browser; plain JSON files in a git-friendly folder for the Tauri build. Optional sync is a far-future, opt-in feature — no auth system in v1.

### 3.3 Adapters (one per flash target)
- **FC**: WebUSB DFU (permissive webdfu libs exist; do NOT use GPLv2 dfu-util code) + MSP/CLI over WebSerial for detection and settings dump.
- **SD card**: radio in USB storage mode → rsync-style Lua suite sync. (Browser: File System Access API; this is the flow most likely to force the Tauri wrapper.)
- **ELRS RX**: passthrough via FC.
- **AM32 ESC**: passthrough via FC; borrow from `am32-firmware/am32-configurator` (TypeScript, web-serial, exists as of 2026).
- **EdgeTX**: integrate/embed EdgeTX Buddy's flow (MIT-licensed).

### 3.4 Settings migration
- Dump `diff all` before every flash; timestamped snapshots.
- Snapshots are not a walled garden: a `diff all`/`dump all` saved anywhere
  else can be imported (identity-checked against the board's `mcu_id`), and
  every stored snapshot can be downloaded as plain text. heliup must never be
  the only copy of an aircraft's configuration.
- Maintain a translation table for parameters renamed/rescaled between RF versions.
- After apply: emit a diff report of migrated/defaulted params.

## 4. CUJs (priority order)

1. **Fresh setup** — new FC/BNF → detect board → propose stable baseline + airframe preset → flash FC → guide SD sync → verify ELRS bind + telemetry. Target: box to configured in <30 min, zero GitHub-releases visits.
2. **Routine upgrade** — show current vs target matrix; flag untested combos *before* flashing; plan → backup → apply → settings-migration report.
3. **Rollback** — pick a snapshot → reflash prior firmware baseline + restore settings + Lua suite *as a unit*, one action.
4. **Component swap** — new RX/ESC detected via mismatch → flash just that component to the aircraft's pinned baseline → rebind.
5. **Fleet view** — per-aircraft profiles, drift report, upgrade one without touching others.
6. **Doctor** — diagnose telemetry/Lua failures: Lua↔FC version match, EdgeTX version, SD layout, ELRS packet-rate vs telemetry ratio. Output a named root cause.

CUJs 1–3 are the MVP loop. 2+3 together are the differentiator — nothing else on the market does cross-device version resolution + unit rollback.

## 5. Licensing

**Amended 2026-08-06: the boundary is now per-package, not per-project.**

- Every package, `@heliup/core` included, is **GPL-3.0-only** (core was MIT until December 2026).
- `@heliup/upstream` is **GPL-3.0-only** and holds everything transcribed from another project (AM32 configurator, ExpressLRS, esptool, EdgeTX's card layout, rotorflight-targets' custom-defaults splicer). Those are derived works and are not heliup's to relicense.
- GPL-3.0 keeps heliup compatible with the Rotorflight, ExpressLRS and AM32 projects and is a community trust signal. The AM32 configurator publishes **no licence**, so only facts may be taken from it.
- EdgeTX is **GPL-2.0-only**: record facts from it, never copy its code.
- EdgeTX Buddy (the reusable bit) is MIT.
- Protocols (MSP, CRSF, DFU, AM32 bootloader) are not copyrightable; clean reimplementation inherits nothing.
- Distributing upstream GPL binaries is fine; manifest links to upstream source.
- **TODO:** verify license terms of any Goosky-specific FC target/bootloader blobs before bundling (use `redistributable: false` + vendor URL if unclear).

## 6. Suggested tech stack

- **Language**: TypeScript throughout (matches am32-configurator, EdgeTX Buddy, ELRS Configurator ecosystems — maximizes vendorable code).
- **Core engine**: framework-free library (`packages/core`) — manifest resolver, registry, plan/apply engine, adapters. Fully unit-testable with mocked transports.
- **UI**: web app (`packages/app`) over the core. WebSerial + WebUSB + File System Access API (Chromium-only is acceptable for v1 — same constraint as ELRS web flasher).
- **Monorepo**: pnpm workspaces. Separate repo (or `packages/manifest`) for the compatibility manifest with CI schema validation.
- **Testing**: transport layer behind interfaces so DFU/MSP/passthrough can be simulated; golden-file tests for the settings migration table.

## 7. Milestones

1. **M0 — Skeleton**: monorepo, core lib, manifest schema + resolver with tests, mock transports.
2. **M1 — Detect**: WebSerial MSP — identify FC, read STM32 UID, dump `diff all`, populate registry.
3. **M2 — Flash FC**: WebUSB DFU flash of Rotorflight from a manifest baseline; backup/restore settings. *(First end-to-end value.)*
4. **M3 — Lua sync**: SD card detection + Lua suite sync; radio registry entry.
5. **M4 — Plan/apply UX**: full diff view across devices; rollback from snapshot.
6. **M5 — Passthrough**: ELRS RX + AM32 via FC passthrough.
7. **M6 — Doctor + fleet view.**

## 7a. Where we actually are (2026-08-06)

Status against §7, honestly. "Validated" means run against real hardware and
written up in `docs/m*-hardware-validation.md`.

| Milestone | State |
| --- | --- |
| **M0** Skeleton | done |
| **M1** Detect | done, validated |
| **M2** Flash FC | code done, DFU mechanics validated — **but the flash was silently wrong until 2026-08-06** (unified targets, see below) and the fix has never run on a board. ONE orchestration now: the plan. The Advanced three-button flash is deleted — it was the door the fix did not reach |
| **M3** Lua sync | engine done and validated against the real release archives. **Unblocked 2026-08-06**: a radio now pins its own baseline (`Radio.pinnedBaselineId`) instead of inheriting one from linked aircraft, so the sync finally has a version to install. Never run against a real handset |
| **M4** Plan/apply UX | done — rail, job flow, subset selection, rollback. The rail now judges a radio the same way it judges an aircraft, but no radio can be RUN from it: there is no `radio-sd` adapter. No hardware-validation record. Two safety defects closed 2026-08-06 — see "Rendered and looked at" below |
| **M5** Passthrough | ESC detect **and write** validated, including a version-changing flash. ELRS detect validated. **ELRS flash: never wired, never run** |
| **M6** Doctor + fleet | fleet view done. **Doctor does not exist** |

### What the product can actually install

Three of the five components: `rotorflight`, `lua-suite`, `am32`. `elrs` pins a
version with no artifact (deliberate — see `firmware-acquisition.md` §3a) and
`edgetx` pins an open range, so it has no install target. Both can only be READ.

Rotorflight now installs on all 14 boards upstream `rotorflight-targets` ships,
across three MCUs. Until 2026-08-06 it was one board, and before that it was
every board and all of them wrong: the releases are UNIFIED targets and heliup
wrote them without the board's custom-defaults blob, producing aircraft with no
motor or servo pins, no gyro orientation and no ESC telemetry. A settings
restore cannot put those back, because `diff all` is computed against defaults
that already include them. See `CLAUDE.md` and `flash/customDefaults.ts`.

### CUJs

CUJ 2 (routine upgrade) and CUJ 3 (rollback) — the stated differentiator — are
BUILT. That is the hard part and it is done. The gap is not features:

- **CUJ 1** — presets are modelled in the manifest, resolved by `presetsFor`,
  and called by nothing. "Propose stable baseline + airframe preset" is half
  implemented. "Verify ELRS bind + telemetry" does not exist.
- **CUJ 4** — per-ESC steps and swap detection exist; rebind does not.
- **CUJ 6** — nothing. Worth noting that the unified-target defect WAS a
  Doctor case ("telemetry doesn't work", named root cause) and was diagnosed by
  a human bisecting heliup against the Rotorflight Configurator.

### Ranked next

1. **Prove the FC flash on hardware** with the board config spliced in, and
   `diff all` it against a Configurator-flashed board. Everything else is
   theoretical until this works once.
2. **A `radio-sd` adapter**, which is the last thing between the radio and a
   plan. The tree unification landed 2026-08-06: radio rows are judged by the
   same `judge`/`deviceRow` as an aircraft's, against the baseline THE RADIO
   ITSELF IS PINNED TO (`Radio.pinnedBaselineId` — not one inherited from linked
   helicopters, which modelled a coupling that does not exist), so the rail shows
   `2.2.1 → 2.3.0` on a handset's Lua suite and draws a tick box the moment a
   plan carries a `radio-sd` step. `planUpgrade` has taken a `radio` input since M0.
   `heliupAdapters` registers no adapter, so `planAircraftJob` deliberately
   passes no radio rather than offering a step that would fail mid-job with "no
   adapter registered". `flows/luaSync.ts` already has the fetch, the plan, the
   confirm and the backup — wrapping it in a `DeviceAdapter` is the work.
4. **Presets**, which close CUJ 1 and already have their data model.
5. **Doctor**, which is cheaper than it looks: the all-fields page is its data
   layer and is already built.
6. **ELRS flash + EdgeTX wiring** — both written, neither reachable. That is
   ~2,000 lines of core (`passthrough/elrs.ts`, `passthrough/esp.ts`,
   `passthrough/elrsProbe.ts`, `flash/elrsOptions.ts`, `flash/espImage.ts`,
   `crypto/md5.ts`) plus ~1,600 lines of tests with no app entry point, joined
   by `flows/edgetxFirmware.ts` and `presetsFor`. Tested, unreachable, earning
   nothing until something calls it.

### Rendered and looked at (2026-08-06)

`packages/app/harness/flows.{html,ts}` draws all ten screens of `docs/ui-flows.md`
from the reference aircraft, through the REAL pipeline — shipped manifest, real
`planUpgrade`, real `subsetPlan`, real `railRun`. Screenshotting it found eight
defects. Six were in the mockups. **Two were in the product, and every test
passed throughout, because each fact was correct alone and wrong only in
combination — which is not a thing a test asserts about.**

- **The run button counted ticks, not writes.** `subsetPlan` puts the dependency
  closure in `plan.actions` and the ticks alone in `selected`; `railRun` reported
  the second. Ticking the tail ESC read "Run 1 selected" and ran two steps, the
  second a full-chip erase of the flight controller. `RailRun.willRun`, fixed.
- **Two baselines could get into one row.** The dot came from a tree evaluated
  against one baseline, the intended column from a baseline passed separately,
  and nothing joined them. `buildRail` now throws rather than picking a winner.

The lesson is the house rule, again: render it and look at it. Both were visible
in a screenshot and neither was visible in 1,392 passing tests.

### The command line

`@heliup/node` (a serialport transport, an `SdVolume` over a mounted handset, a
JSON registry store with an advisory lock, a file-backed ESC backup store, a
read-through artifact cache) and `@heliup/cmd` (the `heliup` binary) landed
2026-08-06. Not `@heliup/cli` — "CLI" already means the Rotorflight serial
console here.

**IT CAN WRITE, and the reason that is safe is architectural.** `docs/cli-surface.md`
is the map of UI concept → CLI surface and the place to keep the two vocabularies
honest. The reads are `detect`, `show`, `fleet`, `baselines`, `pin`, `plan`,
`snapshot`, `scan esc`, `scan rx`, `radio read`, `esc backups`, `ports`. The
writes are `run`, `rollback`, `esc update`, `esc restore` and `radio sync`.

The worry the read-only slice was built around was never a terminal — it was a
SECOND IMPLEMENTATION, and the board-configuration defect is what one costs.
So the platform-free half of the browser's job panel moved into
`@heliup/flows` as `createJobRunner`: narrowing to the ticked steps, the
pull-in confirmation, the adapter build, the arming-gate note. **Both hosts
drive that one object**, and `app/src/flows/jobPanel.ts` is now the renderer it
always claimed to be. `heliup run` adds no sequencing of its own.

**The binary still cannot flash a flight controller**, and that is a real
absence with an owner rather than a policy: `@heliup/node` has no
`DfuTransport`, because reaching an STM32 DFU bootloader needs libusb and heliup
will not take a native dependency for the one operation nobody has proved on
hardware. A plan carrying an `fc` flash is BLOCKED before step 1 with that
sentence (`NO_DFU_ON_THIS_HOST`), and the whole job is refused rather than the
step. When somebody proves the browser's flash on a board, the work is a
`DfuTransport` in `@heliup/node` and nothing anywhere else.

No `--force`, no `--yes`, no `--no-verify` — a test asserts those stay absent on
every command including the writing ones. **Piped stdin answers NO** to all four
confirmations and refuses before opening a port, because a `read()` on a closed
stdin returns EOF instantly and `heliup run < /dev/null` must not be a mass
erase. Exit `3` still means heliup refused and nothing was written; exit `4` is
new and exists so `3` can go on meaning that — heliup wrote something and did
not finish, so re-detect before flying.

## 8. Open questions

- Exact identity mechanism for the TX15S over USB (serial exposure varies by EdgeTX version) — validate early, fallback is SD ID file.
- Can File System Access API handle SD sync acceptably, or is Tauri needed sooner?
- Manifest governance: who verifies "known-good"? Start with maintainer-curated; consider community attestation later.
- Whether to scope VBar log analytics / telemetry capture into this repo eventually or keep separate (owner has a related transmitter-side telemetry app idea — keep architecture open to it, don't build it now).

## 9. Reference hardware for development

- Goosky S2 and S2 Ultra (Rotorflight, AM32 ESCs — official tune uses RPM profiles 4400/5100/5500, AM32 v4.5.1)
- RadioMaster TX15S Max (EdgeTX, internal ELRS)
