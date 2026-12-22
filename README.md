# heliup

*A package manager for RC helicopters. Keep Rotorflight, EdgeTX, ExpressLRS,
and AM32 versions in sync across your fleet.*

A working Rotorflight helicopter is five independently-versioned firmware
targets — flight controller, Lua suite on the radio's SD card, EdgeTX,
ExpressLRS (TX module + receiver), and the AM32 ESC — with an implicit,
unpublished compatibility matrix. Each has its own flashing tool, and upgrades
routinely break settings, telemetry, or Lua script loading.

**heliup is an orchestrator, not another flasher.** It resolves known-good
version baselines, plans changes across all devices Terraform-style, applies them
with full backups, and rolls back as a unit.

> Status: **hardware-validated end to end on reference hardware.** heliup can
> detect an aircraft, plan it onto a known-good baseline, apply that plan
> backup-first, and roll it back to a snapshot — firmware and settings as one
> job. On the Goosky S2 / S2 Ultra + RadioMaster TX16S bench, heliup has
> validated FC DFU flashing and recovery ([m2](docs/m2-hardware-validation.md),
> [m2b](docs/m2b-hardware-validation.md)), full rollback, AM32 2.22 ESC
> qualification ([am32-2.22](docs/am32-2.22-qualification.md)), ELRS RX
> flashing and TX16S bind, and radio SD Lua sync.
>
> **Try it: <https://hoverup.github.io/heliup/>** (Chromium-based browser +
> a flight controller on USB).

## Principles

- **No login, ever, for core flows.** Local-first; works at the flying field
  with a cached manifest.
- **Plan → apply.** Never flash without showing the diff first.
- **Backup before every change.** Rollback is the trust feature.
- **Orchestrate, don't rewrite.** Reuse existing flashing logic and protocols.
- **Browser-first.** WebSerial + WebUSB + File System Access API; Chromium-only
  is acceptable for v1.

## Repository layout

```
packages/
  core/       @heliup/core — framework-free engine (browser + node)
    src/
      version/    firmware-tolerant semver + ranges with "era" prerelease semantics
      manifest/   compatibility manifest types, parser, resolver
      registry/   local-first fleet registry (aircraft ⇄ radios, snapshots)
      plan/       plan/apply engine: diff → ordered actions → backup-first execution
      adapters/   per-device adapter interface + mock adapter
      transport/  WebSerial/DFU/SD-shaped transport interfaces + mocks
      msp/        MSPv2 framing, request/response client, mock FC device
      cli/        Rotorflight CLI session (enter, diff all capture, exit)
  upstream/   @heliup/upstream — everything TRANSCRIBED from another project
              (AM32, ExpressLRS, esptool, EdgeTX, rotorflight-targets)
  flows/      @heliup/flows — heliup's orchestration: detect, plan a job, flash,
              back up, restore. No DOM, no node — every question is a callback
  manifest/   @heliup/manifest — known-good version baselines (JSON) + JSON Schema
  app/        @heliup/app — browser shell: WebSerial transport, IndexedDB
              registry store, detect flow UI (Chromium-only, like all
              WebSerial tools)
  node/       @heliup/node — the host implementations for a process with a
              filesystem: serialport transport, NodeDfuTransport (libusb),
              SdVolume over a mounted handset, JSON registry store with an
              advisory lock, ByteStore for ESC backups, on-disk artifact cache
  cmd/        @heliup/cmd — the `heliup` command line (see below)
docs/       the reference material, and the two you want before a bench session:
              bench-runbook.md          the commands, in order
              hardware-certification.md what each step proves, and the recovery
              handoff.md                the founding product brief
              *-hardware-validation.md  records of sessions that happened
              ota-feasibility.md        why heliup is not going wireless
              rotorflight-fork.md       the two firmware patches heliup carries
              upstream-proposals.md     changes worth asking Rotorflight for
              cli-surface.md            UI concept -> CLI surface, kept honest
```

The flow the engine implements (all of it exercised end-to-end in
`packages/core/src/integration.test.ts`):

```mermaid
flowchart LR
    detect["detect\n(MSP over serial)"] --> registry["registry\n(aircraft ⇄ radios)"]
    manifest["compatibility\nmanifest"] --> resolve["resolver\n(baselines, channels,\nshared-Lua checks)"]
    registry --> plan["planner\n(diff → actions\n+ warnings)"]
    resolve --> plan
    plan --> apply["executor\n(backup → apply\n→ verify)"]
    apply --> snapshot["snapshots\n(unit rollback)"]
    snapshot --> plan
```

## Development

Requires Node ≥ 20 and pnpm 10 (`corepack enable`).

```sh
pnpm install
pnpm run ci        # build → typecheck → test (what CI runs)
```

`pnpm run build` must run before the first `pnpm run test`, because
`@heliup/manifest`'s and `@heliup/app`'s tests consume `@heliup/core`'s
built output.

### Running it against real hardware

**`pnpm run dev` can detect, and cannot flash.** heliup fetches firmware from
`artifacts/<sha256><ext>` **same-origin** — GitHub release assets refuse
cross-origin fetches — and that directory is produced by the deploy workflow,
not by the dev server. Use `bench`, which vendors every pinned artifact and
verifies its hash before serving:

```sh
pnpm --filter @heliup/app run bench   # then http://127.0.0.1:5173 in Chrome
```

Use `127.0.0.1` consistently: WebSerial port permissions are per-origin, and
`localhost` is a different origin.

### The command line

```sh
pnpm run build
node packages/cmd/dist/bin.js --help
```

Reads: `detect`, `show [--all-fields]`, `fleet`, `baselines`, `pin`,
`plan [--detailed-exitcode]`, `snapshot`, `scan esc`, `scan rx`, `radio read`,
`esc backups`, `ports`. Writes: `run`, `rollback`, `esc update`, `esc restore`,
`rx update`, `radio sync`, `recover`.

**It runs the same flows the web app runs, and that is what makes the writes
safe.** The worry was never a terminal — it was a SECOND IMPLEMENTATION, which
is exactly the defect the browser grew by having three doors to `flashImage` and
fixing only one. So the platform-free half of the browser's job panel lives in
`@heliup/flows` as `createJobRunner`, and both hosts drive that one object;
`heliup run` adds no sequencing of its own. `docs/cli-surface.md` is the map of
which app verb is which command.

**It flashes flight controllers via STM32 DFU.** `@heliup/node` provides
`NodeDfuTransport` over `libusb` (`usb`), so `heliup run`, `heliup rollback`,
and `heliup recover` handle full FC DFU erase/write/verify cycles from the
terminal — hardware-validated on STM32F405 (Goosky S2 / S2 Ultra) in
[docs/m2b-hardware-validation.md](docs/m2b-hardware-validation.md).

No `--force`, no `--yes`, no `--no-verify`. A write asks up to four separate
questions because they are four different sets of facts — and **if stdin is not
a terminal, heliup answers all of them NO and refuses**, because a `read()` on a
closed stdin returns EOF instantly and `heliup run < /dev/null` must not be a
mass erase. `--json` emits NDJSON on stdout with the human text on stderr, and
consents to nothing.

Exit codes: `0` success, `1` error, `2` changes pending
(`plan --detailed-exitcode`), `3` **heliup refused and nothing was written**,
`4` **heliup wrote something and did not finish — re-detect before flying**. The
last exists so the third can go on meaning what it says.

Before touching an aircraft, read **[docs/bench-runbook.md](docs/bench-runbook.md)** —
the commands in order — and **[docs/hardware-certification.md](docs/hardware-certification.md)**,
which is what each step proves, every outcome branch, the recovery per device,
and what is too dangerous to attempt at all.

Design notes worth knowing before contributing:

- **Versions are firmware-tolerant.** `2.10` (EdgeTX style) and `v4.5.1` parse
  fine. Ranges written as partials (`2.2.x`, `>=2.10`) use *era semantics*:
  `2.2.0-RC3` is 2.2-era and matches, `2.3.0-RC1` is not. Fully specified
  bounds keep exact semver precedence. See `packages/core/src/version/`.
- **Plans are pure data.** `planUpgrade()` / `planRollback()` never touch a
  device; `applyPlan()` executes with per-device adapters, backing up before
  every change and skipping dependents of failed actions (passthrough targets
  depend on the FC).
- **Transports are interfaces.** Real WebSerial/WebUSB/File System Access
  implementations land in later milestones; everything above them is already
  testable via the mocks in `transport/mock.ts` and `msp/mockDevice.ts`.

## Support Tiers

| Tier | Status | Hardware |
| --- | --- | --- |
| **Tier 1 — Bench-certified** | Full backup → flash → verify → rollback validated on real hardware | Goosky S2 / S2 Ultra (`GOOSKY_F4MINI` / `STM32F405`), AM32 `GOOSKY_3S_F421` (2.20 & 2.22), ELRS `BFPV Nano 2G4RX` (flash + bind), RadioMaster TX16S (Lua suite SD sync) |
| **Tier 2 — Hash-verified / untested** | Artifacts pinned with verified SHA-256 or URL-derivable, awaiting community bench reports | Other Rotorflight unified MCU targets, other AM32 targets, other ELRS receivers, EdgeTX radios (e.g. TX15) |
| **Tier 3 — Refused / unsupported** | Explicitly blocked before any write to prevent bricking or unverified behavior | Unknown/unmapped targets, unverified local images, non-terminal stdin for writes, missing safety preconditions |

If you test Tier 2 hardware, please submit a report using the [hardware verification issue template](.github/ISSUE_TEMPLATE/hardware-verification.md).

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 | Monorepo, core engine, manifest schema + resolver, mock transports | ✅ |
| M1 | Detect: WebSerial MSP — identify FC, STM32 UID, `diff all` dump | ✅ [hardware-validated](docs/m1-hardware-validation.md) |
| M2 | Flash FC via WebUSB DFU from a manifest baseline; backup/restore settings | 🟡 [same-version flash + restore validated on hardware](docs/m2-hardware-validation.md) (Goosky S2 Ultra); 4.6 upgrade + rollback rehearsal remaining |
| M3 | Lua suite sync to the radio SD card; radio registry entry | 🟡 card identified, radio joins the fleet, suite version read; the `lua-suite` artifact is now pinned and `luaSuiteArtifactFromZip` turns the release ZIP into what `planLuaSync` takes — the app has yet to call any of it |
| M4 | Plan/apply UX: cross-device diff view; rollback from snapshot | 🟡 wired end to end and priced in physical costs; never run on hardware |
| M5 | Passthrough flashing: ELRS RX + AM32 ESC via the FC | 🟡 ESC detection AND one whole-image write [hardware-confirmed](docs/m5-hardware-validation.md); RX detection confirmed, RX **flash never run** |
| M6 | Doctor + fleet view | ⬜ |

Board serial numbers in the tests and documents are made-up placeholders,
including those inside captured payloads and bench records.

## License

[GPL-3.0](LICENSE), every package. This keeps heliup compatible with the
GPL-3.0 projects it works alongside (Rotorflight, ExpressLRS, AM32). Device
protocols and layouts were established by reading those projects' firmware and
tools; each source file names what it was checked against.
