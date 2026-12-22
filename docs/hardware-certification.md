# heliup hardware certification protocol

> **Status: WRITTEN 2026-08-05. NOT YET RUN. Nothing in this document is a
> record of anything.** The three existing hardware documents
> (`m1-hardware-validation.md`, `m2-hardware-validation.md`,
> `m5-hardware-validation.md`) are records of sessions that happened. This one
> is the script for the session that has not. It is written before the bench so
> that the aircraft is not the place where the thinking gets done.
>
> The house style is `m5-hardware-validation.md` §6 — a ladder of rungs, each
> the cheapest experiment that can still fail informatively, with an outcome
> table per rung. Every claim below about what the code does cites the file it
> came from and was read on 2026-08-05 at commit `624773a`. Where something is
> inferred rather than read, the text says so in those words.

---

## 0. The aircraft, and why this is written down

One helicopter. No spare.

| | |
| --- | --- |
| Airframe | Goosky S2 Ultra |
| FC | STM32F405, board `GOOSKY_F4MINI`, `manufacturer_id GSKY`, Rotorflight 4.5.1 factory (`docs/m1-hardware-validation.md`) |
| `mcu_id` | `001000aa1111222200040a01` — the aircraft's identity in the registry |
| ESC 0 | AM32 `GOOSKY_3S_F421` 2.20 on STM32F051 — 24-pole ≈480 kV **main** |
| ESC 1 | AM32 `GOOSKY_3S_F421` 2.20 on STM32F051 — 12-pole ≈2080 kV **motorised tail** |
| Receiver | BETAFPV Nano 2.4 GHz ExpressLRS, reads `BFPV Nano 2G4RX 4.1.0`, ESP8285 |
| Radio | RadioMaster TX15S Max (EdgeTX), separate hardware, no cable to heliup |

Everything below is ordered on one rule: **everything reversible happens before
anything that is not, and each rung's success is the precondition for the
next.** Where a rung is irreversible the text says exactly which action is the
point of no return, and §9 says what tool gets the device back.

---

## 1. What is actually unproven — established from the code, not from memory

This section was built by reading the source, not by trusting the summaries in
`CLAUDE.md` or the validation docs. Nine things came back different from the
starting assumption. They are listed first because four of them change the
protocol's order and two of them are refusals that must be fixed before a rung
can run at all.

### 1.1 Corrections and additions to the "believed unproven" list

**C1 — The job path cannot start with a same-version rehearsal, and this is
structural.** `actionForDevice` (`packages/core/src/plan/planner.ts`) emits a
`noop` when `satisfies(detected, spec.compatible)`, and `runJob`
(`packages/flows/src/flows/job.ts`) throws `this plan writes nothing: the
aircraft already matches the target` when `planHasChanges`
(`packages/core/src/plan/types.ts`) is false. With the FC at 4.5.1 and set
`rf-2.2-stable` pinning `compatible: "4.5.x"`, the plan is one `noop` and the
job refuses. So the first thing the job path ever does on this aircraft is a
real 4.5.1 → 4.6.0 upgrade.

**There is no rehearsal any more.** This paragraph used to offer the
m2-validated same-version path through the Advanced panel's per-device buttons
(`Snapshot + reboot to bootloader` / `Connect DFU + flash` / `Verify + restore
settings`). Those are DELETED as of 2026-08-06: they were a second orchestration
of the same three primitives and, decisively, the door that never learned about
board configuration — `prepareFirmware` had no parameter for it, so that path
wrote unified images with the custom-defaults area blank. Keeping a certified
rehearsal that produces a mis-configured aircraft is worse than having none.

An image heliup did not resolve is still writable through **Flash a firmware
file**, which goes through the same `applyBoardConfig` gate. That is not a
rehearsal of the plan path, and must not be recorded as one.

**C2 — The ESC and receiver steps are unreachable from an UPGRADE plan on this
aircraft, with the shipped manifest.** Both baselines pin `am32:
{compatible: "2.x", recommended: "2.20"}` and `elrs: {compatible: "4.x",
recommended: "4.1.0"}` (`packages/manifest/data/manifest.json`). The ESCs read
2.20 and the receiver reads 4.1.0, so both are `noop`. **The only way an `esc`
action ever appears in a plan is `planRollback` against a snapshot whose
`am32` version differs from what is detected now** (`planRollback` compares
`snapshot.versions[component]` against `aircraft.detected[component]`,
`planner.ts`). That inverts an obvious ordering: the ESC version has to be
changed OUTSIDE a job before the job path's ESC branch can be exercised at all.

**C3 — There is no `elrs-rx` adapter, so a plan carrying a receiver flash is
blocked whole.** `heliupAdapters` (`packages/flows/src/adapters/index.ts`) builds
`fc` and `esc` and nothing else; `jobBlockers` (`flows/job.ts`) raises
`no-adapter` for any device with a writing action and no adapter, and refuses
the ENTIRE job rather than the step. There is no receiver adapter anywhere:
`ElrsRxPassthroughAdapter` was deleted on 2026-08-06 — it had been exported
from core since M0 with zero call sites, and it was not a smaller version of a
working adapter but a version WITHOUT the flight-pack gate, the per-`escIndex`
instance and the reconnect that `EscDeviceAdapter` has. This confirms the
receiver flash has never run and adds that it cannot run through a job today.

**C4 — `flashElrsReceiver` refuses heliup's own recommended update image.**
This is a live contradiction, introduced by commit `3a363ed`, and it will stop
the receiver flash on its first line:

- `prepareElrsImage({ identity: { kind: 'keep' } })` is the documented right
  choice for an update. It calls `carryElrsOptions` with no `uid`, and that
  function `delete`s any `uid` carried in from `previous`
  (`packages/upstream/src/flash/elrsOptions.ts` — "OMITTING `uid` IS A REAL CHOICE").
  The image therefore has an options block with **no `uid`**.
- `flashElrsReceiver` (`packages/upstream/src/passthrough/elrs.ts`) opens with
  `if (options.allowUnbound !== true)`, reads the options back, and throws
  `ElrsUnboundImageError('the image has an options block with no uid')`.

`3a363ed` changed `prepareElrsImage` and `carryElrsOptions` and did not change
that guard. The two now disagree about what a correct update image looks like.
**This must be settled in code before rung D3 can run** — see §2.3.

**C5 — `flashElrsReceiver` enters passthrough over MSP, and the MSP bridge
cannot hear a CRSF receiver.** `flashElrsReceiver` calls `enterElrsBootloader`,
which calls `enterSerialPassthrough(client, …)` — the `MSP_SET_PASSTHROUGH`
route (`packages/core/src/passthrough/msp.ts`). `EspLoader.sync()` must HEAR the
ROM's answer. `CLAUDE.md`'s own invariant, proven on this hardware in
`m5` §3e, is that over MSP the CRSF driver owns the UART's rx callback so
`serialPassthrough` reads an empty buffer forever. `probeElrsBootloader`
(`packages/upstream/src/passthrough/elrsProbe.ts`) gets this right — it uses
`enterElrsPassthroughViaCli`. **INFERENCE, clearly marked**: the callback
belongs to the FC's CRSF driver and the FC does not reboot when the receiver
does, so the bridge stays write-only after the receiver enters its ROM loader
and `sync()` will never see a byte. That has not been observed; the read path
proved the same mechanism for detection. Either way, the flash path uses the
route already known to be deaf and the probe uses the one already proven to
hear. **Also fix before D3.**

**C6 — `restoreAm32Settings` has no call site anywhere in the app**, confirming
the starting list — and the backup situation is more specific than "older
backups are the short kind":

- `updateEscFirmware` (`packages/upstream/src/passthrough/am32Update.ts`) stores a
  WHOLE PAGE via `readAm32SettingsPage` since `624773a`. Those records are
  restorable.
- `EscDeviceAdapter.backup()` (`packages/flows/src/adapters/esc.ts`) returns
  `entry.info.raw`, which `readAm32Info` fills with a
  `readFlash(eepromOffset, AM32_LAYOUT_SIZE)` — **192 bytes**. Its own doc
  comment calls this "the settings page"; it is the settings BLOCK. That
  `BackupArtifact` lives in the executor's report, not in
  `IdbEscBackupStore`, and is not restorable.
- `StoredEscBackup.settings` (`packages/app/src/registry/escBackups.ts`) is
  typed `Uint8Array` with no length constraint, so a pre-`624773a` record holds
  184 bytes and looks identical to a good one in the store.
  `checkAm32SettingsPage` is the guard and it refuses on length — but it is
  only reachable if something calls it, and nothing does.

**C7 — The radio SD path writes exactly one file, and the Lua sync is not
wired at all.** `mountRadio` (`packages/flows/src/flows/radio.ts`) calls
`inspectRadioSdCard`, `ensureRadioIdentity` and `inspectLuaSuite`.
`ensureRadioIdentity` (`packages/upstream/src/radio/sdcard.ts`) writes
`HELIUP/radio.json` and only when the card has none.
`planLuaSync`/`applyLuaSync` (`packages/core/src/radio/sync.ts`) have **no call
site in `packages/app`** (grepped), and the manifest publishes no `lua-suite`
artifact, so there is nothing to sync FROM either. So the FAT case-folding
behaviour is exercised by `FileSystemDirectoryVolume`'s `list`/`read`/`exists`,
and the only write is the `HELIUP` directory plus `HELIUP/radio.json` — not a
suite sync. That is still worth certifying (the folding code is the same code
the sync will use), but it is a much smaller claim than "the SD path".

**C8 — The FC flash needs vendored artifacts served same-origin, and a plain
`pnpm dev` server does not have them.** `fetchVerifiedArtifact`
(`packages/app/src/flash/artifacts.ts`) fetches `artifacts/<sha256><ext>` —
relative, same-origin — because GitHub release assets are not fetchable
cross-origin. Those files are produced by
`packages/manifest/scripts/vendor-artifacts.mjs`, which only runs in
`.github/workflows/deploy.yml`. There is no `packages/app/public/` in the tree.
**A locally served app will fail every FC flash with
`artifact fetch failed: artifacts/… (HTTP 404)`** — safely, inside `backup()`
before the snapshot, so the executor reports "backup failed, device untouched".
This is a session-blocker and §2.2 says how to clear it.

**C9 — THE ROLLBACK BUG. A rollback to the job's own pre-flash snapshot
resolves the WRONG IMAGE.** This is the most consequential finding in this
document and it lands squarely on the rung the owner most wants to certify.

The chain, all read on 2026-08-05:

1. `onPlanJob` (`packages/app/src/main.ts`) calls `pinSelectedBaseline()` before
   planning, with the comment "Planning a job IS choosing a baseline". So planning
   an upgrade to `rf-2.3` sets `aircraft.pinnedBaselineId = 'rf-2.3'` **while the
   aircraft is still running 4.5.1**.
2. The job's pre-flash backup calls `snapshotAndEnterBootloader`
   (`packages/flows/src/flash/flashFlow.ts`), which stamps the snapshot
   `baselineId: aircraft.pinnedBaselineId` and `versions: detectedVersionsOf(aircraft)`.
   The snapshot therefore reads **`baselineId: rf-2.3`, `versions.rotorflight:
   4.5.1`** — a baseline id and a version from opposite sides of the upgrade.
3. `planRollback` (`packages/core/src/plan/planner.ts`) takes `target` from
   `snapshot.versions[component]` (4.5.1) and the artifact from
   `baseline.artifactFor(component, hardwareTarget)` where `baseline =
   manifest.tryBaseline(snapshot.baselineId)` — i.e. from **rf-2.3, which publishes the
   4.6.0 image**. `ResolvedBaseline.artifactFor`
   (`packages/core/src/manifest/resolve.ts`) has no version dimension; a baseline
   has exactly one image per target.
4. The plan therefore says "roll back to snapshot version 4.5.1" and carries
   the 4.6.0 file. `FcDeviceAdapter.prepareImage`
   (`packages/flows/src/adapters/fc.ts`) uses `action.artifact`, and `main.ts`
   passes no `artifactFor` override.

What happens if it is run: the FC is mass-erased and written with 4.6.0;
`verify('4.5.1')` compares against the version read after manifestation and
fails; the action is recorded `failed`; the `fc-settings` action `dependsOn:
['fc']` is **skipped as a failed dependency** (`applyPlan`,
`packages/core/src/plan/executor.ts`); and because `heliupAdapters` set
`restoreAfterFlash: false` (the plan carries its own restore), the flash does
not restore either. **End state: a mass-erased flight controller on default
settings with no restore performed.** It is recoverable — both snapshots are in
the registry and `Restore settings` will replay one — but it is precisely the
outcome the whole codebase is built to prevent, and it is silent until the
verify fails.

The bug does NOT bite a snapshot taken by `Capture snapshot` while the aircraft
is pinned to the baseline it is actually on. That is the protocol's answer (rung B1)
and §4/§5 gate on it.

There is also a bench-visible check, which is why the plan view earns its keep:
`ui/job.ts` renders `Image sha256 <first 12 hex>…` on every action carrying an
artifact. The two shipped images are

| baseline | version | sha256 prefix shown in the plan |
| --- | --- | --- |
| `rf-2.2-stable` | 4.5.1 | `c1495535a6ed` |
| `rf-2.3` | 4.6.0 | `6418209baf1b` |

**Never start a rollback whose "Image sha256" prefix does not match the version
the plan says it is rolling back to.** That single check would have caught this.

### 1.2 The starting list, confirmed

| Believed unproven | Verdict | Where |
| --- | --- | --- |
| Job path end to end (`flows/job.ts` → `adapters/fc.ts` → `applyPlan`) has never executed | **Confirmed.** No hardware record exists; `m2` validated the per-device buttons, not the job path. | `flows/job.ts`, `adapters/fc.ts` |
| `planUpgrade` / `planRollback` / backup-first execution / blockers unproven on hardware | **Confirmed**, plus C1, C2, C3, C9 above | `plan/planner.ts`, `plan/executor.ts` |
| Rollback 4.6.0 → 4.5.1 unproven | **Confirmed**, and `m2` §4 still lists it open. C9 says how it can go wrong. | `m2` §4 |
| A version-CHANGING ESC flash unproven | **Confirmed.** `m5` §5 was same-version and says why that cannot separate a correct rewrite from no write. | `m5` §5 |
| `restoreAm32Settings` never on silicon | **Confirmed**, plus C6 | `passthrough/am32Settings.ts` |
| ELRS flash never run | **Confirmed**, plus C3, C4, C5 | `passthrough/elrs.ts` |
| Radio SD never touched a real card | **Confirmed**, plus C7 | `radio/fsVolume.ts` |
| `verifyAm32`'s own call path never completed | **Confirmed.** `updateEscFirmware` step 7 calls it; `m5` §5's run aborted inside it, and the reset-order fix landed afterwards with no hardware run since. | `passthrough/am32Update.ts` |
| 4-way retry path never exercised by a real dropped frame | **Confirmed.** `m5` §5's 108 writes reported no failure. | `m5` §5 |
| Whether a flashed ESC RUNS is unknown | **Confirmed** — and §6 has a zero-cost test for it that nobody has noticed (rung C6). | `adapters/esc.ts` `verify()` |

### 1.3 Two more things nobody listed

**The settings-survival check covers 184 of 1024 bytes.** `flashAm32`
(`packages/upstream/src/passthrough/am32.ts`) reads `AM32_LAYOUT_SIZE` before and
after and compares. `settingsIntact: true` therefore means "the settings BLOCK
is unchanged", not "the settings PAGE is unchanged". The whole-page claim rests
on the `page_size = 1024` alignment argument in `CLAUDE.md`, which is a
measurement plus arithmetic, not a read-back. Rung C4 reads the whole page
before and after and closes this.

**`ELRS_BOOTLOADER_BAUD` is never consumed by anything.** Grepped: it is
exported, referenced in comments, and pinned by `elrsBootloader.test.ts`. The
MSP passthrough route takes no baud at all, and `probeElrsBootloader` uses
`ELRS_CRSF_BAUD` directly. The 2026-08-05 correction is right and currently
inert; whatever fixes C5 is what will make it load-bearing.

---

## 2. Before the bench — prerequisites that are not bench steps

### 2.1 Software state

- [ ] `pnpm run ci` green. Verified 2026-08-05 at `624773a`: build, typecheck,
      then **525 core + 18 manifest + 326 app tests, all passing**. Record the
      commit you actually run from; a certification is about a commit.
- [ ] Chromium or Chrome on the bench machine. WebSerial and WebUSB need it,
      and `showDirectoryPicker` (the SD card) needs desktop Chrome or Edge
      (`packages/app/src/radio/fsVolume.ts` `canMountSdCard`).

### 2.2 Serving the app so an FC flash can find its image

Do ONE of these, and record which. See C8.

**Option A — the deployed app.** <https://hoverup.github.io/heliup/>, built by
`.github/workflows/deploy.yml`, which runs `vendor-artifacts.mjs` into
`packages/app/dist` before publishing. The artifacts are present by
construction. Confirm the build banner matches the commit you certified in 2.1;
if it does not, the certification is of a different commit.

**Option B — local, with artifacts vendored by hand.**

```sh
pnpm run build
node packages/manifest/scripts/vendor-artifacts.mjs packages/app/public
pnpm --filter @heliup/app run dev
```

`vite`'s default `publicDir` is `public/`, which is served at the site root,
and `vendoredArtifactPath` builds a relative `artifacts/<sha256>.hex`. The
script downloads from the manifest URL and re-verifies the SHA-256, so it fails
loudly rather than serving something unpinned.

- [ ] Before touching the aircraft, open the app and confirm both files fetch:
      `artifacts/c1495535a6ed22ec249457ee786d2c409ab032dcf0dff88601c65617381bcb3e.hex`
      and
      `artifacts/6418209baf1b67f60233024e492a423ec9abe9124f0509ea2a44bd86bf010142.hex`
      return 200. Two URL bar hits. It costs nothing and it removes the one
      failure that would otherwise abort a job mid-session.

### 2.3 Code that does not exist yet, and which rungs depend on it

These are **work items, not bench steps**. Nobody should arrive at the bench
expecting a button that is not there.

| # | What is missing | Rungs it blocks | Note |
| --- | --- | --- | --- |
| W1 | Any way to call `probeElrsBootloader` from the app. Nothing is exposed on `window`/`globalThis` (grepped `main.ts`), and the bundle's exports are unreachable from the console. | D1, D2 | Either a button, or a tiny separate bench page in the repo that imports `@heliup/core` and drives `navigator.serial` itself. |
| W2 | Any way to call `restoreAm32Settings`. Same problem; also no UI concept of "restore this ESC's settings". | C7 | `checkAm32SettingsPage` must be called first and its refusal shown — that is the whole guard against a 184-byte record. |
| W3 | C4 — `flashElrsReceiver`'s no-`uid` refusal vs `prepareElrsImage`'s no-`uid` default. | D3 | Decide which is right. Passing `allowUnbound: true` at the call site silences the guard but leaves it lying in the source; the honest fix is for the guard to accept an options block that deliberately carries no `uid`. |
| W4 | C5 — `flashElrsReceiver` uses the MSP passthrough route. | D3 | The probe already has the CLI entry (`enterElrsPassthroughViaCli`, `elrsProbe.ts`). |
| W5 | C9 — the rollback artifact resolution. | B5 is runnable WITHOUT this only by using a correctly-stamped snapshot (rung B1). Fixing it properly is separate work. | The narrow fix is to resolve the artifact against a baseline whose `rotorflight` install target equals `snapshot.versions.rotorflight`, and to warn rather than silently mismatch. |

**Sessions A, B and C do not depend on any of these** (C7 depends on W2 and can
be dropped from the session without affecting anything before it). Session D
depends on W1, W3 and W4 and must not be attempted until they land.

### 2.4 Physical and paper preparation

- [ ] **Props OFF.** Every session. There is no rung in this document that
      needs a rotor blade fitted.
- [ ] **Motor leads disconnected** for Sessions A and C rungs C1–C5. Two motors
      can spin on this airframe, not one (`m5` §1e) — the tail is motorised.
      Reconnect only where a rung says to.
- [ ] Flight pack charged. Session C needs it; §7 has the exact gate.
- [ ] A voltmeter, because heliup cannot read this aircraft's pack: `m5` §5
      recorded `the FC reports no battery present (it reads 0.08V)`. The write
      gate will fall through to `confirmUnmeasuredPack`, which is an
      attestation, not a measurement (`am32Update.ts`).
- [ ] The AM32 configurator installed and known to reach these ESCs. It did on
      2026-08-04 (`m5` §1b). It is the ESC recovery tool; find out it works
      BEFORE you need it.
- [ ] Rotorflight Configurator installed. It is the FC recovery tool.
- [ ] A paper or text-file log with a column for every RECORD line below.
- [ ] **Somewhere off this machine to put the config dumps.** IndexedDB is one
      browser profile on one laptop. Rung A3 is not optional.

---

## 3. Session map, and where each device's point of no return is

| Session | What it certifies | Writes to | Reversible? | Stop-safe at every rung boundary? |
| --- | --- | --- | --- | --- |
| **A** | Everything read-only: detect, snapshot, ESC scan, ESC firmware read, receiver detect, SD card, and the whole planner/blocker layer | nothing (except A8's one identity file on the SD card) | n/a | yes — aircraft ends exactly as found |
| **B** | The job path: `planUpgrade`, backup-first execution, blockers, the FC adapter, the migration report, the arming gate, and `planRollback` | FC flash + FC config | yes, via DFU + the snapshots | yes, but B4 must complete before flight |
| **C** | A version-CHANGING ESC flash, `verifyAm32`'s call path, whether a flashed ESC RUNS, the ESC rollback, and `restoreAm32Settings` | ESC 1 application region, then its settings page | yes, while the ESC bootloader lives | yes |
| **D** | The receiver: bootloader entry, reversibility, and the flash | RX application partition | **only while the receiver stays powered** | **no — see §9.3** |
| **E** | The radio SD card: FAT case folding, EdgeTX identification, the identity file | one file on the card | yes (delete the file) | yes; order-independent |

**Points of no return, stated plainly.**

- **FC:** there is none that costs hardware. The STM32 system bootloader is in
  mask ROM and DfuSe mass erase cannot reach it; `m2` §1–§2 proved the whole
  cycle on this board. The only thing a flash can destroy is the
  CONFIGURATION, and that is why rung A3 puts a copy on disk before anything.
- **ESC:** the point of no return is **the first page-aligned write at
  `0x1000`**, which implicitly erases the application (`m5` §4 measured the
  implicit erase on this silicon). From that instant until the write finishes,
  the ESC has no application. The bootloader below `0x1000` is untouched —
  `planAm32Flash` refuses to go below it AND the ESC's own
  `checkAddressWritable()` refuses — so recovery is always possible with the
  AM32 configurator. **The unrecoverable act is a MASS ERASE from any tool,
  which takes the bootloader and means a solder station. heliup cannot do it;
  do not do it by hand.**
- **ESC settings page:** the point of no return is the first write at
  `eepromOffset` (`0x7C00`), which erases all 1024 bytes. This is the one write
  heliup performs that changes how a MOTOR behaves. Rung C7 does it as an
  identity restore so there is nothing to unwind.
- **Receiver:** the point of no return is `FLASH_BEGIN`, which erases before
  any data arrives. The ESP8285's ROM loader is in mask ROM and cannot be
  erased, but **an ESP8285 with a half-written application does not enter the
  ROM loader by itself** — it needs GPIO0 held low at power-up. See §9.3; this
  is the only rung in the document where a mistake can cost hardware.

---

## 4. Session A — read-only certification

Nothing here writes to the aircraft. Every rung is free to repeat, and the
session ends with the helicopter byte-identical to how it started. Its purpose
is to certify the whole read layer and, in A9, the entire plan/blocker layer,
before any session that writes.

**Setup:** props off, motor leads disconnected, no flight pack (rungs A4/A5
work without one — `scanEscs` warns and continues; only a WRITE refuses).
Handset ON for A6, OFF for A7. USB only.

### A1 — Connect and detect

**Do:** open the app, `Connect flight controller`, pick the port.

**Expect:** the detect flow (`packages/flows/src/flows/detect.ts`) reads
`MSP_API_VERSION`, `FC_VARIANT`, `FC_VERSION`, `BOARD_INFO`, `BUILD_INFO`,
`UID`, upserts the aircraft on the lowercased STM32 UID, and paints the tree.

**RECORD:** `fcVersion`, `targetName`, `boardName`, `manufacturer_id`,
`mcu_id`, `MSP API`, build date/rev, and whether the registry matched an
existing aircraft or created one.

| Outcome | Means | Do |
| --- | --- | --- |
| `4.5.1`, `STM32F405`, `GOOSKY_F4MINI`, `mcu_id 001000aa1111222200040a01` | Matches `m1`. M1 stays certified. | Continue. |
| `targetName` absent | `parseBoardInfo` did not find it, and **every FC flash in Session B will resolve no artifact** — `hardwareTarget` comes from `identity.targetName` (`packages/flows/src/detect.ts`) and `baseline.artifactFor` is keyed on it. | STOP. Nothing in Session B can run. Capture the raw `MSP_BOARD_INFO` bytes from the Raw MSP payloads panel and fix the parser. |
| `hardwareTarget` in the registry still reads `GOOSKY_F4MINI` | A record created before the `de055c4` fix. `upsertAircraft` (`packages/core/src/registry/registry.ts`) overwrites it on every detect. | Re-detect once; it self-heals. Note it happened. |
| A different `mcu_id` | Not this helicopter. | STOP. Everything below assumes one airframe. |

### A2 — Pack sensing, on the record

**Do:** nothing — `refreshTelemetry` (`main.ts`) runs after detect and calls
`readFcDiagnostics` (`packages/core/src/msp/diagnostics.ts`), which reads
`BATTERY_STATE`, `BATTERY_CONFIG`, `VOLTAGE_METERS`, `CURRENT_METERS` and
`MOTOR_TELEMETRY` in one pass, then logs `explainPackSensing`'s verdict.

**RECORD:** the `pack sensing:` log line verbatim, the voltage meters and their
readings, the `unsupported` command list, and the motor telemetry rows.

This is the rung that answers a question `m5` §5 left open — *whether the S2
Ultra's FC senses pack voltage at all*. It matters twice: it decides whether
Session C's battery gate is a measurement or an attestation, and the motor
telemetry rows are the instrument rung C6 uses to find out whether a flashed
ESC is running.

| Outcome | Means | Do |
| --- | --- | --- |
| A voltage meter reads plausibly and `BATTERY_STATE` agrees | The gate in Session C is a real measurement. | Note it; §7's ESC gate becomes strict. |
| `BATTERY_STATE` says not present and a meter still reads a number | The FC's own verdict is `BATTERY_NOT_PRESENT` while sensing works — a configuration question, not a hardware one. | Note both. Session C will still fall to `confirmUnmeasuredPack`. |
| Everything zero, as in `m5` §5 (`0.08V`) | This aircraft cannot measure its pack, permanently. | Session C's gate is an ATTESTATION. Have the voltmeter. |
| Motor telemetry rows exist with non-zero `volts`/`celsius` for indexes 0 and 1 **with a pack connected** | The ESCs' serial telemetry is running and reaching the FC. **This is the instrument for C6.** | Record the exact fields that are non-zero. |

### A3 — Snapshot, and get a copy off this machine

**Do:** `Capture snapshot` on the FC node. **Then press `Download` on the new
snapshot in the list and save the file somewhere that is not this browser
profile.**

The download is not a nicety. `handoff.md` §3.4 states heliup must never be the
only copy of an aircraft's configuration, and every recovery in §9 assumes a
dump exists. The CLI session ends in `exit`, which reboots the FC
(`packages/core/src/cli/session.ts`); the port drops and re-enumerates. That is
expected.

**RECORD:** snapshot id, line count, the file path you saved it to, and the
`mcu_id` line inside the dump (cross-check against A1).

| Outcome | Means | Do |
| --- | --- | --- |
| ~9 KB, several hundred lines, `mcu_id` matches | Matches `m1` §4. | Continue. |
| The FC does not come back after `exit` | Normal on macOS if a port was closed against a rebooting device; `WebSerialTransport.abandon()` exists precisely for this. | Wait for auto-reconnect; if nothing, replug USB. Note it. |
| The dump is empty or truncated | The settle-window prompt detection failed. | STOP Session B. A restore replays this. Capture the raw CLI output and fix before flashing. |

### A4 — ESC scan (read-only)

**Do:** `Scan ESCs`.

`scanEscs` (`packages/upstream/src/passthrough/scan.ts`) samples
`MSP_BATTERY_STATE` first, enters the 4-way interface, waits
`PASSTHROUGH_SETTLE_MS` (2000 ms), reads each ESC, and always leaves with
`InterfaceExit` in a `finally`. A test asserts it issues no write, erase or
reset.

**RECORD:** interface name and version, both ESC lines, both settings blocks
(`escSettingLines`), and specifically **`MOTOR_DIRECTION`, `MOTOR_POLES`,
`MOTOR_KV`, `TIMING_ADVANCE`, `PWM_FREQUENCY`, `BIDIRECTIONAL_MODE` for BOTH
ESCs.** Those six are the ones that make a helicopter fly or crash, and they
are your reference for every settings comparison in Session C.

| Outcome | Means | Do |
| --- | --- | --- |
| `m4wFCIntf v20.0.6`, two ESCs, `GOOSKY_3S_F421 2.20 on STM32F051` | Matches `m5` §1e/§1g. | Continue. |
| One ESC reports and the other does not | A per-index failure, reported rather than fatal by design. The handshake is bit-banged and fails intermittently (`CLAUDE.md`). | Rescan up to three times before concluding anything. Record how many attempts. |
| Both fail with `0x37 D_GENERAL_ERROR` | Either the settle window was skipped or the ESCs are unpowered. | Confirm `waiting 2000ms for the ESCs to settle` is in the log. If it is, connect the flight pack and rescan. |
| A version other than `2.20` | An ESC has been changed since 2026-08-04. | STOP and re-baseline. Session C's arithmetic assumes 2.20 and a 27648-byte image. |
| `left the 4-way interface` absent | `exited: false`. `EscDeviceAdapter.backup()` refuses to write into this state. | Replug the FC before any ESC work. |

### A5 — ESC firmware read and hash

**Do:** `Read firmware` on an ESC node. `readEscFirmware`
(`packages/flows/src/esc.ts`) reads `firmwareStart`→`eepromOffset` in 256-byte
blocks and hashes it.

**RECORD:** for each ESC — byte count, start address, sha256, elapsed time.

| Outcome | Means | Do |
| --- | --- | --- |
| Both: 27648 bytes from `0x1000`, sha256 `b4a7457b28df19fc…e4e380` | Byte-identical to the official AM32 v2.20 build and to `m5` §1g/§1h/§4/§5. **This is Session C's before-hash.** | Continue. |
| Hashes differ between the ESCs | One has been reflashed or replaced. | Record both. Session C must name which ESC it is talking about at every step. |
| A hash that is stable across two runs but is not `b4a7457b…` | The read path is fine; the content is not what it was. | Save the image with `Download image` and diff it against the official hex before doing anything else. |
| A hash that CHANGES between two runs of the same ESC | The read path is unreliable, which means `verifyAm32` cannot be trusted. | STOP. Session C is cancelled until this is understood. |

### A6 — Receiver detect, handset ON

**Do:** `Scan receiver`. This uses `scanElrsViaCli` — the CLI route, because
the MSP route cannot hear a CRSF receiver at all (`CLAUDE.md`, `m5` §3e).

**COST:** one replug, unconditionally. `serialPassthrough` is a `while (1)`
byte pump with no exit; `reconnectRequired` is always true. This is not a
fault.

**RECORD:** display name, version, `hardwareVersion`, `frameCount`,
`heardTypes`, `isElrs`, and the UART id the log names.

| Outcome | Means | Do |
| --- | --- | --- |
| `BFPV Nano 2G4RX 4.1.0` | Matches `m5` §3f. The CLI route, `SERIAL_FUNCTION.RX_SERIAL = 6` and the CRSF constants all still hold. | Replug, continue. |
| `no UART carries the serial-RX function` | `parseSerialRxPort` found no line with mask bit 64. Nothing was handed over; the probe `exit`s the CLI so the FC reboots and comes back. | Free to retry. Read `serial` in the CLI by hand and record the line. |
| Traffic heard, no `DEVICE_INFO` | Wire and UART are right; the addressing or the ping is wrong. | Record `heardTypes`. Session D is NOT blocked by this — the probe does not use DEVICE_INFO — but note it. |
| Nothing on the link at all | Receiver silent. It drops into WiFi mode after a spell with no link and stops speaking CRSF. | Handset on, power-cycle the FC, retry. If still silent, Session D is cancelled: D2's reversibility proof depends on this rung working. |

### A7 — Receiver detect, handset OFF

**Do:** the same scan with the handset powered down.

This is free information nobody has, and it settles open question 1 in
`docs/ui-rx-tx-design.md` §8: can a scan tell "bound but the handset is off"
from "not bound"?

**RECORD:** `heardTypes` and `frameCount` in both A6 and A7.

| Outcome | Means | Do |
| --- | --- | --- |
| Same reading as A6 | The receiver answers DEVICE_PING regardless of link state. Silence in a future scan means something real. | Record. This raises the value of the `answered` bind evidence in `ui-rx-tx-design.md` §4.4. |
| Nothing at all | Silence has two causes and cannot distinguish them. | Record. The bind evidence in that document is worth less than it looks; say so there. |
| Answers but with different `heardTypes` | The device-info path is independent of the RC/telemetry stream. | Record both lists exactly. |

### A8 — Radio SD card

Order-independent; grouped here because it writes almost nothing. Aircraft not
involved. Card out of the handset and into a reader.

**Do:** `Read SD card…`, pick the card's root.

`mountRadio` refuses a directory that is not an EdgeTX card (two of EdgeTX's
own root directories required) rather than writing into it. If the card has no
`HELIUP/radio.json` it writes ONE — that is the only write in this rung.

**RECORD:** `rootDirs` as listed, board flavour and name, EdgeTX firmware
version from `RADIO/radio.yml`, `edgetx.sdcard.version`, Lua suite version,
`firstSight`, and the `radioId` written.

| Outcome | Means | Do |
| --- | --- | --- |
| Board and versions identified, `wrote its id` | The card reader path, the YAML scalar reader and the case-folding resolver all work. | Continue. Delete `HELIUP/radio.json` afterwards if you want the card untouched. |
| `this directory does not look like an EdgeTX SD card` with the real card mounted | `inspectRadioSdCard` saw fewer than two known root directories — most likely a case-folding failure in `FileSystemDirectoryVolume.list`. | STOP. Record `rootDirs` exactly as printed; that list is the bug report. |
| Directories found but `SCRIPTS` contents unreadable | Logged as "its contents are UNKNOWN" rather than empty, by design. | Record which paths. A future sync plan over them can only be partial. |
| `heliup radio id file … is present but carries no radioId` | `ensureRadioIdentity` refuses to overwrite a file it cannot parse. Correct behaviour. | Look at the file. Do not delete it without reading it. |
| Two directories differing only in case (e.g. `SCRIPTS` and `Scripts`) | The exact hazard `fsVolume.ts`'s header describes. | Record it. This is the highest-value finding this rung can produce. |

**Not certified by this rung:** the Lua suite sync. `planLuaSync`/`applyLuaSync`
have no call site and the manifest ships no `lua-suite` artifact (C7). Do not
record the SD path as certified for syncing.

### A9 — The whole plan layer, without writing

The cheapest possible certification of `planUpgrade`, artifact resolution,
`jobBlockers`, cost totalling and the plan view. Free and reversible: planning
opens nothing, fetches nothing and writes nothing (`flows/job.ts`
`startAircraftJob`).

**Do, in order, recording the plan each time:**

1. Select `rf-2.2-stable` in the baseline dropdown. Press
   `Plan update to rf-2.2-stable…`. **Then press `Discard plan`.**
2. Select `rf-2.3`. Press `Plan update to rf-2.3…`. Read it. **Discard.**

**RECORD** for each: every action with its kind, current, target and reason;
every warning; every `Image sha256 …` prefix; the cost chips; and whether
`Start job` is enabled.

| Outcome | Means | Do |
| --- | --- | --- |
| `rf-2.2-stable`: one `noop` for `fc`, `esc` and `elrs-rx` each; the button reads **`Nothing to do`** and is disabled | C1 and C2 confirmed on hardware. The planner agrees with the aircraft. | Continue. |
| `rf-2.3`: `fc` flash 4.5.1 → 4.6.0 with `Image sha256 6418209baf1b…`; `esc` and `elrs-rx` `noop`; no blockers; costs show `reboot ×1` | The artifact resolves off `targetName`, so the `de055c4` fix holds on real detection. **This is the go/no-go for Session B.** | Discard, and go to Session B. |
| `rf-2.3` warns `artifact-missing` for `fc` | `hardwareTarget` is not `STM32F405`. See A1. | STOP. Session B cannot run. |
| An `esc` or `elrs-rx` action appears as a `flash` | An ESC or the receiver is not on the version A4/A6 read, or the manifest changed. | Re-read A4/A6. Do NOT start the job — an `elrs-rx` flash action blocks the whole job (C3) and an `esc` flash action will ask for a file you have not chosen yet. |
| `Cannot start — …` appears above the plan | A blocker fired. | Record the message verbatim. It is `jobBlockers`' text and it is the thing that has never run. |

**Session A exit criterion:** the aircraft is exactly as it was found, one
snapshot exists in the registry AND on disk, and A9's `rf-2.3` plan is clean.
If any of that is false, stop here. Nothing below is worth the risk without it.

---

## 5. Session B — the FC job path

**What this certifies:** `runJob`, `applyPlan`'s backup-first execution,
`FcDeviceAdapter` (both `backup()` branches, `applyFlash`, `applyRestore`,
`verify`), the DFU cycle inside an unattended plan run, the migration report
with real rejections, the arming gate under rejections, and `planRollback`.

**What makes it safe:** the STM32 system bootloader cannot be erased, the
Rotorflight Configurator can always recover a board in DFU, and two independent
copies of the configuration exist (registry + the file from A3).

**Point of no return:** none for the hardware. The DFU mass erase is the point
of no return for the CONFIGURATION, and A3 already covered that.

**Setup:** props off, motor leads disconnected, USB only, no flight pack. This
session touches no ESC and no receiver.

### B1 — Pin the CURRENT baseline and take the rollback target snapshot

**This rung exists because of C9 and it is not optional.**

**Do:**

1. Select **`rf-2.2-stable`** in the baseline dropdown. The `change` handler calls
   `pinSelectedBaseline()` (`main.ts`), so the aircraft is now pinned to the baseline it
   is actually running.
2. Press `Capture snapshot`.
3. `Download` it and save it beside A3's.

**RECORD:** snapshot id, its `baselineId` (visible as the rollback button's presence
later; the id and note are printed under each row), line count, file path.

| Outcome | Means | Do |
| --- | --- | --- |
| Log reads `this aircraft is now managed against baseline rf-2.2-stable` | Pinned. This snapshot will carry `baselineId: rf-2.2-stable` and `versions.rotorflight: 4.5.1` — a matched pair. **This is the rollback target for B5.** | Continue. |
| No such log line | Already pinned to `rf-2.2-stable`; `pinSelectedBaseline` returns early when unchanged. | Confirm by reconnecting: `selectPinnedBaseline` puts the dropdown back on the pinned baseline. |
| Log reads `pinned to baseline …, which this build does not ship` | A stale pin. | Select `rf-2.2-stable` explicitly and re-take the snapshot. |

**Then, before B2, write down which snapshot is which.** You will have at least
three by the end of this session and only one of them is a safe rollback
target:

| Snapshot | Taken by | `baselineId` | `versions.rotorflight` | Safe rollback target? |
| --- | --- | --- | --- | --- |
| A3's | `Capture snapshot`, before any pin | whatever was pinned, possibly none | 4.5.1 | Only if `baselineId` is `rf-2.2-stable`; with no `baselineId` the Roll back button is hidden by `canRollBack` |
| **B1's** | `Capture snapshot`, pinned to `rf-2.2-stable` | `rf-2.2-stable` | 4.5.1 | **YES — use this one** |
| B2's | the job, note `pre-flash backup` | `rf-2.3` (the target baseline — C9) | 4.5.1 | **NO. It resolves the 4.6.0 image.** |
| B4's | the job's restore-settings backup | `rf-2.3` | 4.6.0 | No — it is a dump of a freshly-erased FC |

### B2 — The upgrade job: 4.5.1 → 4.6.0

**Do:** select `rf-2.3`, press `Plan update to rf-2.3…`, read the plan, press
`Start job`, confirm.

**Before confirming, check the plan shows `Image sha256 6418209baf1b…`.**

**What should happen, in order** (`adapters/fc.ts` and `flows/job.ts`):

1. `prepareImage` fetches `artifacts/6418209b….hex` same-origin and re-verifies
   its SHA-256. *An artifact failure here fails the BACKUP, which the executor
   reports as "backup failed, device untouched" — literally true.*
2. `snapshotAndEnterBootloader` captures `diff all` and sends `dfu` **in the
   same CLI session**, so there is no window where heliup could flash without
   the snapshot.
3. `session.abandon('FC dropping to the DFU bootloader')` — the port is never
   closed against a rebooting device.
4. `acquireDfu` — no picker if the bootloader is already authorized
   (`getAuthorizedDfuDevice`, `packages/app/src/transport/webdfu.ts`); a picker
   inside your click if not. Chrome keys the WebUSB grant on serial number and
   STM32 DFU bootloaders report none, so expect the picker.
5. Mass erase (~15 s on the F405, `m2` §2), write ~539 KiB (~33 s),
   manifestation reboot with no power cycle.
6. `reacquireSerial` → `detect()` → `flashedVersion`.
7. `restoreAfterFlash` is TRUE here (`planUpgrade` emits no restore action, so
   `planRestoresFcSettings` is false and `heliupAdapters` leaves the flash
   owning the restore) → `restoreSettings` replays the dump with
   `holdArming: true` → `save`.
8. `session.abandon('FC rebooting after the save')` happens BEFORE
   `onRestoreReport` fires — the ordering that has shipped backwards twice.
9. `verify('4.6.0')` compares `flashedVersion`.

**RECORD:** every log line with its timestamp; the DFU picker behaviour; erase
and write times; bytes written; `FC reports 4.6.0 after manifestation`; the
restore's command count, rejection count and `arming withheld: N line(s)`; the
job's closing sentence from `describeJobReport`.

| Outcome | Means | Do |
| --- | --- | --- |
| `restore committed with save (2 rejected, arming withheld: 1 line(s))` | The expected result: `gov_mode = MODE1` and `rc_arm_throttle` (`m2` §3b), one live BOXARM line (`m2` §3d). **The job path works end to end.** | Go to B3. |
| `0 rejected` | Either the dump had neither line, or the rejections were not detected. `m2` §3b saw exactly two on this aircraft. | Record the full restore output. Suspect the per-line rejection tracking, not the aircraft. |
| `arming withheld: 19 line(s)` | The `isArmingLine` live-range condition regressed. It should be 1 on this aircraft with a `diff all` (`m2` §3d). | Record. The aircraft is safe (it cannot arm) but the count is wrong. |
| `the FC REFUSED to save — nothing persisted after the erase` | `commitSave` saw the prompt come back, meaning EEPROM was never written, on a board whose config sectors were just erased. **The worst outcome this flow has.** | STOP. Reconnect, press `Restore settings` on B1's snapshot, and do not proceed until it saves. |
| `backup failed, device untouched: artifact fetch failed … HTTP 404` | C8 — the app is served without vendored artifacts. Nothing was touched. | Fix §2.2 and start B2 again. It costs nothing. |
| The job crashes and the report says heliup "lost track of this job" | `runJob` caught an exception outside `applyPlan`. The steps with no result were *not reported on*, which is not the same as untouched. | STOP. Establish the FC's actual state by reconnecting and re-detecting before anything else. |
| DFU device never appears | The bootloader did not enumerate, or WebUSB has no grant. | The FC is in DFU and is not damaged. Rotorflight Configurator will flash it. See §9.1. |

### B3 — The arming gate, under real rejections

`m2` §3c exercised the gate with 0 rejections. This is the case it lists as
still to do: a restore WITH rejections, so the per-line rationale and the
blocked completion button are seen on hardware.

**Do:** read the resolve panel. `rc_arm_throttle` should be auto-applied
(`verified: true` in `packages/manifest/data/migrations.json`); `gov_mode`
should be waiting on you (`verified: false`, deliberately — restoring the mode
is not restoring the tune).

**Confirm before touching anything:** the FC **cannot arm** right now. That is
the gate working, and it lives in the aircraft's own config rather than in
heliup's database precisely so it survives closing the browser.

**RECORD:** each resolution as shown — setting, action, verified flag, the
rationale text, the source link; whether `Complete restore + re-enable arming`
is disabled while `gov_mode` is unsettled; and what you decided about
`gov_mode`.

| Outcome | Means | Do |
| --- | --- | --- |
| Two resolutions, one auto and one blocking; the button is disabled | The migration layer works on real rejected lines. | Decide `gov_mode`, then press the button. |
| The button is enabled with `gov_mode` unresolved | `migrationsResolved` is wrong or `unresolvedCount` is not being passed. `completeRestore` also refuses server-side (`flashFlow.ts`). | STOP. Record. Do not fly. |
| `arming re-enabled and saved — restore complete` | The gate opened only after every rejection was settled. | Continue. |
| Close the tab here instead, then reconnect | The deliberate test: the FC should STILL be unable to arm, because the gate is in the aircraft. `m2` §3c lists this as unexercised. | Worth doing once. Record it. |

### B4 — Interim airworthiness check

Do not go to B5 with an aircraft you have not looked at. Run §11.1's checklist
now, on 4.6.0. If it fails, the rollback in B5 is your recovery and you should
run it immediately rather than investigating on a broken configuration.

**RECORD:** the §11.1 table, filled, for 4.6.0.

### B5 — The rollback job: 4.6.0 → 4.5.1

The half of the differentiator that has never existed on hardware, and `m2` §4
still lists it open.

**Do:**

1. Find **B1's snapshot** in the list (`4.5.1`, no `pre-flash backup` note).
2. Press `Roll back to 4.5.1`.
3. **STOP AND READ THE PLAN. The `fc` action must show
   `Image sha256 c1495535a6ed…`.** If it shows `6418209baf1b…`, this is C9 and
   the plan will erase your flight controller and write 4.6.0 to it while
   claiming to roll back. **Discard the plan.** You have picked the wrong
   snapshot, or W5 is unfixed and the pin moved.
4. Only then: `Start job`, confirm.

**What should happen:** two actions — `fc` flash (4.6.0 → 4.5.1) and
`fc-settings` restore-settings depending on it. `planRestoresFcSettings` is
true, so `heliupAdapters` sets `restoreAfterFlash: false` and the flash does
NOT restore; the separate restore action does.

**Expect an extra snapshot and an extra reboot.** The `fc-settings` action has
`requiresBackup: true`, and `FcDeviceAdapter.backup()`'s non-flash branch
captures a fresh `diff all` — of the just-erased, default-configured FC — and
stores it. That is noise, not a fault. It is the fourth row of B1's table.

**RECORD:** the plan's `Image sha256` prefix; both actions' results; the
restore's command and rejection counts (expect **0 rejected** — a 4.5.1 dump
onto 4.5.1); `arming withheld`; the closing sentence; and a fresh `diff all`
compared against B1's saved file.

| Outcome | Means | Do |
| --- | --- | --- |
| Both actions `done`, `0 rejected`, arming withheld then re-enabled, and the fresh dump matches B1's file | **Unit rollback certified.** `m2` §4 closes. This is the strongest result available in Session B. | Fill the ledger. |
| `verification failed: device does not report 4.5.1` | C9, or the wrong image. The FC has been erased and the restore was skipped as a failed dependency. | The aircraft is on default settings. Reconnect, press `Restore settings` on the snapshot matching the version the FC now reports, settle the rejections, re-enable arming. Then fix W5 before retrying. |
| `fc` done, `fc-settings` `skipped` | The dependency did not complete. | Same recovery: restore by hand from the right snapshot. |
| The fresh dump differs from B1's file in ways beyond timestamps | The restore is not faithful. | Record the diff. This is exactly the class of bug `m2` §3d found (`batch start`). |

**Session B exit criterion:** the aircraft is on 4.5.1, its `diff all` matches
B1's saved file, arming is re-enabled, and §11.1 passes. Do not start Session C
otherwise — Session C needs the FC as a transport and needs the aircraft
flyable at the end of the day.

---

## 6. Session C — the ESC

**What this certifies:** a flash that CHANGES version (the thing `m5` §5 says
its same-version run could not), `verifyAm32`'s own call path, the settings
page across a real version change over the WHOLE page, whether a flashed ESC
actually RUNS, the ESC restore path, and `restoreAm32Settings` on silicon.

**Which ESC:** **index 1, the motorised tail.** Reasoning: `m5` §5's whole-image
write landed on index 1, so using it again makes the version change the ONLY
new variable — which is the discipline this whole ladder is built on. The
counter-argument is real and worth stating: a wrong tail is a crash where a
wrong main merely does not fly. It is answered by §11.2, which checks direction
on both ESCs before flight regardless of which one was touched. If you would
rather a failure be loud than subtle, use index 0 and change every "ESC 1"
below — but then you are testing two new things at once.

**Point of no return:** the first page-aligned write at `0x1000`. Before that,
every refusal is free (`updateEscFirmware` puts the pack gate, the identity
check, the address check, the backup and the confirmation all in front of the
first erase). After it, the ESC has no application until the write completes.

**Setup:** props OFF. Motor leads **disconnected** for C1–C5. Flight pack
**connected** (an ESC is powered by the pack). Measure the pack with the
voltmeter and write the reading down before you start — heliup probably cannot.

### C0 — Choose the image, before you plug anything in

heliup vendors no AM32 builds (`docs/firmware-acquisition.md` §2), so the file
is yours to supply. `am32ArtifactFor` (`packages/upstream/src/flash/am32Artifact.ts`)
names it from the ESC's own name block: `AM32_GOOSKY_3S_F421_<version>.hex` at
tag `v<version>` under
`https://github.com/am32-firmware/AM32/releases/download`.

Check the AM32 releases page at bench time and take whichever branch applies:

- **A newer official release than 2.20 exists for `GOOSKY_3S_F421`.** Use it.
  Flash forward in C3, roll back to 2.20 in C5. This is the better branch: it
  ends with the ESC on the newest firmware.
- **2.20 is still the newest.** Use the previous official build (2.19 or
  whatever precedes it) for `GOOSKY_3S_F421`. Flash BACKWARD in C3, then
  forward to 2.20 in C5. This is a deliberate downgrade and back; it is the
  only way to make the version change happen, and C5 restores the shipped
  state.

**Both branches require the file to be named `AM32_GOOSKY_3S_F421_<x.yy>.hex`**
if you intend to use the job path later — `chooseEscImage` (`main.ts`) reads the
version from the FILENAME and logs that it did. The standalone
`Update firmware…` button does not need it (it labels the backup with the
version currently ON the ESC).

**RECORD:** the file's name, its sha256 (hash it yourself — `m5` §5 records
that the log kept the name and span but not the hash, and says why that
matters), its byte span from `parseIntelHex`, and the release page URL.

| Outcome | Means | Do |
| --- | --- | --- |
| Two segments, `0x08001000..0x08007c00`, 27648 bytes | The official shape (`m5` §1h): code plus the 32-byte name block. | Continue. |
| More than 27648 bytes | `planAm32Flash` will refuse it — the final page erase would reach the settings page. | Do not try to force it. Wrong file. |
| It starts at `0x08000000` | A full-flash dump, not a release image. `updateEscFirmware`'s `Am32ImageAddressError` will refuse it. | Wrong file. This check is the one that stops bootloader bytes landing in the application region. |
| No such release asset for this target | AM32 did not build `GOOSKY_3S_F421` for that version. | Pick another version. Never substitute another target's build: `am32ArtifactFor`'s comment is right that a half-recognised name is a reason to stop, not to approximate. |

### C1 — Re-baseline: scan and full read, both ESCs

**Do:** `Scan ESCs`, then `Read firmware` — exactly A4 and A5 again, with the
pack connected this time.

This is not redundant. It is the before-state for every comparison in this
session, taken minutes before the write, on the same link.

**RECORD:** both hashes; both full settings blocks; the pack reading heliup
gives and the one your voltmeter gives.

| Outcome | Means | Do |
| --- | --- | --- |
| Both `b4a7457b28df19fc…e4e380`, settings match A4 | Baseline established. | Continue. |
| A hash differs from A5's | Something changed between sessions. | STOP until you know what. |

### C2 — The blank-page probe on ESC 1

`m5` §4 ran this on ESC 0. Running it on ESC 1 costs ~2 s and proves the write
path on the device that is about to be written for real.

**Do:** `Test write (1 blank page)` on the ESC 1 node.

`probeEscWrite` (`packages/upstream/src/passthrough/am32Probe.ts`) finds pages that
read entirely `0xFF`, picks the LAST one, writes a pattern, reads it back,
writes one 256-byte block of `0xFF` (which page-erases), and reads back blank.
No battery gate and no backup, deliberately — there is nothing to lose.

**RECORD:** blank page count, the page chosen, both verification lines.

| Outcome | Means | Do |
| --- | --- | --- |
| `4 blank page(s)`, `using blank page 0x7400`, both lines good | Matches `m5` §4 exactly, on the other ESC. The implicit erase, the write and the read-back all work here. | Continue. |
| A different blank-page count or address | This ESC's flash content is not the official 2.20 layout. | STOP. Reconcile against C1's hash before writing an image. |
| `pattern did not read back` | The write path does not work as modelled — and nothing was lost. | STOP. This is the cheapest possible failure and it has told you not to run C3. |
| `page did not return to blank` | The ESC is not as it was found, in a region that held nothing. | Record the page. Re-read the full region and compare against C1's hash before doing anything else. |

### C3 — THE VERSION-CHANGING FLASH

The rung this session exists for.

**Immediately before starting:** measure the pack with the voltmeter and write
it down. `updateEscFirmware` refuses below `LOW_CELL_VOLTAGE` (3.5 V/cell,
`packages/core/src/msp/client.ts`) when it can measure, and on this aircraft it
probably cannot — in which case it asks `confirmUnmeasuredPack` and logs
`pack state ATTESTED BY THE OPERATOR, not measured`. That log line is the
record that nothing checked. **Do not attest a pack you have not measured.**

**Do:** `Update firmware…` on the ESC 1 node, pick C0's file.

**Read the confirmation dialog before agreeing.** It is `describeAm32Plan`'s
six lines and it is the last free refusal:

```
MCU STM32F051, application starts at 0x1000
erase 27 page(s) of 1024 bytes: 0x1000–0x7bff
write 27648 bytes in 108 block(s) of 256
NOT touched: bootloader below 0x1000, settings page at 0x7c00
rewritten from the image: name block at 0x7be0
0 byte(s) of headroom before the settings page
```

`0 byte(s) of headroom` is literal and correct (`m5` §5) — the final erase ends
one byte below the settings page. It is not a warning.

**Do not disconnect anything until it finishes.** ~18 s of writing after ~16 s
of backup reading (`m5` §5 timings).

**RECORD:** the backup id; every log line with timestamps; the settings-page
line; the verify line; the reset line; the closing status; total elapsed time.

| Outcome | Means | Do |
| --- | --- | --- |
| `backup stored as escN-…`, then `settings page unchanged`, then `verified: the ESC holds exactly the image that was written`, then a reset | **The whole envelope worked and `verifyAm32`'s call path is proven for the first time.** | Go to C4. |
| `refusing to flash the ESC: pack is at X V/cell` | heliup measured a flat pack. There is no override, by design. | Charge it. Nothing was touched. |
| `refusing to flash the ESC: the image says it starts at 0x…` | Wrong file (C0). Nothing was touched. | Fix the file. |
| `refusing to flash the ESC without a backup: could not store it` | IndexedDB failed. Nothing was erased. | Fix storage. Do NOT proceed without a backup. |
| `ESC flash not confirmed — nothing was erased` | You declined. | Nothing happened. |
| `WARNING: verify FAILED — the ESC does not match the image` | The image is written but does not match. The ESC's application is in an unknown state. | **DO NOT FLY.** Re-run the flash on the same link, immediately, with the same file. `save_flash_nolib` is idempotent for identical data and heliup retries every command four times. If it fails twice, go to §9.2. |
| `WARNING: the settings page CHANGED across the flash` | Motor direction or timing may have changed. | **DO NOT FLY.** Read the full settings page and diff against C1. This is the failure the check exists for. |
| `did not restart — power-cycle the helicopter` | The reset did not ACK. Cosmetic: by then the image is written AND verified, and the reset is deliberately last and non-fatal (`m5` §5b). | Power-cycle at C6 anyway. |
| A `4-way command 0x37 failed: D_GENERAL_ERROR` **after** the verify line | The reset-order bug is back. | Record. The image is fine; the report is not. |
| A `0x39` failure anywhere | `DevicePageErase` has been reintroduced. It is a no-op on ARM AM32 parts and can only abort. | STOP and remove it. `CLAUDE.md` says never to reintroduce it. |
| Any 4-way command reports a retry | **The retry path has been exercised by a real dropped frame for the first time.** | Record the command, the offset and how many retries. This is a genuine first. |

### C4 — The independent read, and the whole settings page

`m5` §5's own words: the proof is a separate read, not the flash checking its
own work.

**Do:** wait a minute. Then `Read firmware` on ESC 1. Then `Scan ESCs` and
capture the settings block again.

**RECORD:** the new sha256; whether it equals the sha256 of C0's file's
application region; the settings block, compared field by field against C1's;
and — this is the new part — **the version the scan reports.**

| Outcome | Means | Do |
| --- | --- | --- |
| The read hashes to C0's image, and it is NOT `b4a7457b…` | **A version-changing flash is proven on silicon by an independent read.** The hole `m5` §5 named — that a same-version reflash cannot separate a correct rewrite from no write at all — is closed. | Go to C5. |
| The read still hashes `b4a7457b…` | Nothing was written, and the same-version run could never have told you. | STOP. This is the finding the whole session was for. Record everything. |
| The read hashes to neither | A partial or corrupt write. | **DO NOT FLY.** Re-flash on the same link. §9.2 if that fails. |
| The scan still reports **2.20** | Expected and correct. The version lives in the SETTINGS page, which the flash does not write; the new firmware writes it on first boot (`adapters/esc.ts` `verify()`). | This is the setup for C6. Do not treat it as a failure. |
| The settings block differs from C1 in any field | The flash reached the settings page. | **DO NOT FLY.** §9.2. |
| The scan reports the NEW version already | Either the claim in `adapters/esc.ts` is wrong, or the ESC rebooted and ran the new firmware already (the flash's own reset would do exactly that). | Record it. It makes C6 ambiguous; use the motor-telemetry test in C6 instead. |

### C5 — The ESC rollback

**Do:** `Restore backup…` on the ESC 1 node. It offers the newest backup for
that index — the one C3 stored.

`restoreAircraftEsc` (`packages/flows/src/esc.ts`) re-hashes the stored bytes
against `backup.sha256` before writing (a backup that has rotted in the browser
must never be written), refuses a backup from a different index, and then runs
the ORDINARY update path — same pack gate, same plan, same verify, and a fresh
backup of what is on the ESC right now.

**RECORD:** the hash check line; the plan lines; verify and settings lines; the
new backup id; and afterwards, an independent `Read firmware` hash.

| Outcome | Means | Do |
| --- | --- | --- |
| Restore verifies and the independent read hashes `b4a7457b…` again | **The ESC rollback is certified**, and the ESC is back on the firmware it shipped with. | Continue. |
| `it no longer hashes to what was recorded` | The stored copy is damaged. Correct refusal. | Do not force it. Flash the official 2.20 hex from C0 instead. |
| `it was taken from ESC N, and this is ESC M` | Correct refusal. | Pick the right one. |
| The restore fails mid-write | The ESC has a partial image and its bootloader is intact. | Retry on the same link with the official 2.20 hex. §9.2 if that fails. |

### C6 — DOES THE FLASHED ESC ACTUALLY RUN?

Every reading heliup has ever taken comes out of the bootloader, which reports
what is in flash, not that the application boots. This is the rung that answers
it, and it turns out to cost nothing.

**The zero-cost test.** `adapters/esc.ts` `verify()` states that the version an
ESC reports lives in the settings page, that a flash does not write it, and
that **the new firmware updates it when it first boots**. That claim has never
been verified. So:

1. C4 recorded the version after the flash and before any power cycle — it
   should still read the OLD version.
2. Power-cycle the aircraft: disconnect the flight pack, wait ten seconds,
   reconnect. Reconnect USB, re-detect.
3. `Scan ESCs`.

If the reported version has changed to the flashed one, **the application ran**
— because only running firmware writes that byte. If it has not, either the
application did not run or the claim is false, and the next two checks
disambiguate.

**The corroborating tests, in increasing cost:**

- **Motor telemetry.** With the pack connected, `readFcDiagnostics` reads
  `MSP_MOTOR_TELEMETRY` (139) and `parseMotorTelemetry`
  (`packages/core/src/msp/diagnostics.ts`) gives per-motor `volts`, `amps`,
  `celsius`. A2 recorded whether these are non-zero on this aircraft. A running
  AM32 application feeds them over the serial telemetry wire; a
  bootloader-resident ESC feeds nothing. **This needs no motor connected.** If
  A2 showed live telemetry for index 1 and it is now zero, the ESC is not
  running.
- **The startup tones.** Reconnect ESC 1's motor leads, props off, and power
  the pack. A running AM32 application plays its startup tones through the
  motor coils. Costs a motor connection and gives an unambiguous, audible
  answer.

**RECORD:** the version C4 read; the version after the power cycle; the motor
telemetry rows before and after; whether tones were heard.

| Outcome | Means | Do |
| --- | --- | --- |
| Version changes across the power cycle | **The ESC runs the flashed firmware, and the settings-page claim in `adapters/esc.ts` is confirmed on hardware.** Two firsts in one reading. | Record both. Update the source comment's status. |
| Version does not change, but telemetry and tones are healthy | The ESC runs; the settings-page claim is WRONG. | Record. `adapters/esc.ts` `verify()`'s reasoning needs correcting — it is currently used to justify not re-reading the ESC. |
| Version does not change and telemetry is dead and there are no tones | The application does not run. | **DO NOT FLY.** Go to C5 if you have not, then §9.2. |
| Telemetry was already zero in A2 | The test is not available on this aircraft; it proves nothing either way. | Fall back to the tones. Say in the ledger which evidence you have. |

### C7 — `restoreAm32Settings` on silicon *(depends on W2)*

The write that changes how a motor behaves. Do it as an IDENTITY restore —
read the page, write the same page back — so there is nothing to unwind, the
same discipline that made `m5` §5's same-version reflash safe.

**Preconditions:** C3–C6 green; the ESC on 2.20 with its original settings;
pack measured; W2 wired.

**What the caller must do, and must be seen to do:**

1. `readAm32SettingsPage(client, variant)` — the WHOLE 1024 bytes, chunked at
   256 because a 4-way length byte cannot express more (this exact bug was
   caught by a test in `624773a`).
2. `checkAm32SettingsPage(page, variant)` and **show its refusal if it returns
   one.** This is the guard against a 184-byte record (C6 of §1.1).
3. `restoreAm32Settings({ client, device, variant, page })` with the page just
   read.
4. Read the page again independently and compare.

**RECORD:** the page's sha256 before, the log line
`restoring 1024 bytes to STM32F051 settings page at 0x7c00 (layout revision N)`,
`settings page verified by an independent read`, the page's sha256 after, and
the decoded settings compared field by field against C1.

| Outcome | Means | Do |
| --- | --- | --- |
| Identical page before and after, verified line present | **`restoreAm32Settings` is certified on silicon.** The whole-page unit is right and the implicit erase is harmless by construction, as the model said. | Record. `tools/am32-model`'s result now has a hardware counterpart. |
| `the settings page read back different from what was written` | The ESC may hold a partial configuration. The function throws exactly this. | **DO NOT FLY.** Restore again over a fresh link. If it fails again, the ESC's settings must be rebuilt with the AM32 configurator from C1's recorded values — which is why C1 recorded them. |
| `this backup holds 184 bytes and STM32F051's settings page is 1024` | The guard fired on an old record. Correct. | Take a fresh page-sized backup instead. |
| `this ESC reports X and the backup is for STM32F051` | Wrong MCU. Correct refusal. | Do not force it. |
| `this backup is a blank page` | The page read as all `0xFF`. | STOP — something has already erased the settings page. |

**Session C exit criterion:** ESC 1 is on `GOOSKY_3S_F421 2.20`, its
application region hashes `b4a7457b28df19fc…e4e380`, its settings match C1
field for field, ESC 0 is untouched, and §11.2 passes.

---

## 7. The pack gate, stated once

`updateEscFirmware`'s step 1 (`packages/upstream/src/passthrough/am32Update.ts`)
runs before anything else and is never re-checked once writing begins —
aborting a half-written ESC to save a battery is the wrong trade.

| What heliup reads | What it does |
| --- | --- |
| No reading at all (`battery` undefined) | Refuses: "the flight controller did not answer MSP_BATTERY_STATE when heliup asked". |
| `cellCount > 0` and per-cell **< 3.5 V** | Refuses. **No override exists.** heliup read the pack and it is flat. |
| `cellCount > 0` and per-cell ≥ 3.5 V | Proceeds and logs the reading. |
| `cellCount == 0` (the firmware's `BATTERY_NOT_PRESENT`) | Asks `confirmUnmeasuredPack`. On yes, logs `pack state ATTESTED BY THE OPERATOR, not measured`. On no or absent, refuses. |

The reading itself is taken by the write, in the same breath as entering
passthrough — `enterPassthroughSamplingPack` (`packages/flows/src/esc.ts`) asks
`MSP_BATTERY_STATE` on the client it already holds, microseconds before
`MSP_SET_PASSTHROUGH` stops the FC answering. It is never taken from memory and
no caller can supply one: a stale reading says nothing about whether this pack
can finish this write, and every version of this gate that consulted one was
broken on real hardware. So **a refusal in row 1 means the FC would not answer
right then** — not that a step was skipped earlier, and not something a rescan
can clear.

**On this aircraft, expect the fourth row.** `m5` §5 recorded 0.08 V. An
attestation is a promise, not a reading. Measure with the voltmeter, write the
number in the log next to the attestation, and re-measure after every ESC
operation.

---

## 8. Session D — the receiver

**Do not start this session until W1, W3 and W4 in §2.3 have landed.** Two of
them are refusals that will stop the flash on its first line and one is a route
that cannot work on this aircraft.

**Why it is last.** It is the only device in this document where a mistake can
cost hardware that no tool in the house can recover. `m5` §6 called the cost
"the bind, which is a handset trip and a re-pair, not a solder station" — that
is right for a *completed* flash with a wrong UID, and it is not right for an
*interrupted* flash. See §9.3.

**What has changed since `m5` §6 was written**, and it changes the ladder:

- The project is USB-only; the WiFi route is cancelled
  (`docs/firmware-acquisition.md`, DECISION 2026-08-05). So `m5` §6c rung 3
  (`GET /config` to check the UID before writing) is no longer available and no
  longer necessary.
- heliup writes **no UID** on an update (`ElrsIdentityChoice { kind: 'keep' }`,
  and `carryElrsOptions` strips any carried one). `firmwareOptions.hasUID` is
  false, `CheckUpdateFlashedUid()` returns immediately, and the receiver's
  stored binding survives whatever it is and however it was made.
- **That is now a CLAIM TO TEST, and the test is to read the bind state before
  and after.** Over USB, with the WiFi route gone, the only bind evidence
  available is behavioural: does the handset still show a link.

**Setup:** props off. Handset ON. Motor leads disconnected.

**A decision about power, marked as INFERENCE.** For D1–D2 use USB only: the
receiver runs off the FC's 5 V, so unplugging the FC power-cycles the receiver,
which is exactly what those rungs want. For D3 consider connecting the flight
pack, props off, motor leads disconnected — *if* the pack's BEC feeds the FC's
5 V rail on this airframe, the receiver then survives a USB replug, which is
what you want during the one write that must not be interrupted by a reset.
**I have not read the S2 Ultra's power schematic and this is inferred from the
airframe class.** Verify it before relying on it: with the pack connected and
USB unplugged, does the receiver's LED stay lit?

### D1 — `probeElrsBootloader` *(depends on W1)*

The §4-of-the-ESC-side rung: everything a flash does except the writing.
Training pattern, CRSF reboot frame, target readback, SLIP `SYNC`, `READ_REG`
of the chip magic and four efuse words, stop. The only ESP commands it sends
are `0x08` SYNC and `0x0a` READ_REG, asserted by `elrsProbe.test.ts` against
the bytes that left the transport.

**Costs:** one FC replug and one receiver power cycle, both expected, neither a
fault. `powerCycleRequired` is true in every result including the failures.

**RECORD:** `portId`, `target`, `synced`, `syncAttempts`, `chipMagic`,
`chipDescription`, `mac`, any `error`.

`m5` §6d's outcome table applies unchanged. The rows that decide the session:

| Outcome | Means | Do |
| --- | --- | --- |
| `receiver reports target UNIFIED_ESP8285_2400_RX` | **The CRSF reboot frame is right on hardware.** The single most valuable line in the session. | Record it. |
| `synced: true, syncAttempts: 1` | The ROM answered first time; the training pattern worked at 420000. | Continue. |
| `synced: false` | Either the receiver never left its firmware, or it did and heliup cannot hear it. **These look identical.** | Go to D2 and find out which. Do not proceed to D3 either way this run. |
| `chipMagic` anything but `0xfff0c101`, or `chipDescription` `ESP8266EX` | Not an ESP8285. Every constant in the flash path assumes one. | **STOP. Session D is over.** Record the magic. |
| `mac` present | The only stable hardware identity this receiver has. | Write it in the ledger. |

### D2 — Power-cycle and re-scan: the reversibility proof

**Do:** power-cycle the receiver (unplug USB from the FC, wait, replug), then
run A6's `Scan receiver` again.

**RECORD:** whether the receiver reads exactly what it read in A6.

| Outcome | Means | Do |
| --- | --- | --- |
| Same name and version as A6 | **The probe is reversible.** This is what earns the write in D3, and nothing else does. | Go to D3 only if D1 also synced. |
| The receiver does not answer | It is probably still in its bootloader — nothing was written, so nothing is lost. | Power-cycle again. If it still does not answer after three attempts, §9.3. |
| D1 reported `synced: false` and the receiver comes back reading normally here | The reboot frame was IGNORED. heliup never reached the ROM. | The frame or the route is wrong. **D3 is cancelled.** This is the cheap answer to the ambiguity D1 could not resolve. |
| D1 reported `synced: false` and the receiver does NOT answer CRSF here | The frame WORKED and the ROM is what heliup cannot hear — which is C5's prediction. | **D3 is cancelled until W4 lands.** Record it: this is the hardware confirmation that the flash path's MSP route is deaf. |

### D3 — The flash *(depends on W3 and W4, and on D1+D2 green)*

**This has never run, on this hardware or any other.** It is the only step in
this document with a hardware-loss failure mode.

**Before the write, record ALL of it — the ROM cannot read any of it back
afterwards:**

- The image's sha256 and where it came from (`docs/firmware-acquisition.md` §3a
  — ExpressLRS publishes no binaries on GitHub, so it is the Configurator's or
  the web flasher's output).
- `findEspTargetNames(image)` — it must declare `UNIFIED_ESP8285_2400_RX`, and
  that check is stronger than a hash pin.
- The identity choice. **For an update it must be `{ kind: 'keep' }`** — no
  UID, so the binding survives. Do not supply a bind phrase for an update.
- The fresh `flash-discriminator` heliup is about to mint.
- `prior_target_name`: `BETAFPV_Nano_2400_RX`, written uppercased as
  `BETAFPV_NANO_2400_RX` (`m5` §6a). Validate to printable ASCII and no
  narrower — 3 of 81 real values carry a hyphen or a space.
- **The bind state before**: with the handset on, is there a link? Photograph
  or write down the handset's telemetry/link screen. That is the before half of
  the claim this rung tests.

**Serial-RX preflight, by hand, from `diff all` or `get`** — the three
conditions `BFinitPassthrough.bf_passthrough_init()` refuses to run without and
heliup does not check (`m5` §6b.3): `serialrx_provider` in {CRSF, ELRS},
`serialrx_inverted` OFF, `serialrx_halfduplex` in {OFF, AUTO}.

**During the write, record:** whether `FLASH_BEGIN` was accepted at offset 0
with a 1024-byte block size; **the erase size heliup asked for versus the image
size** — these must NOT be the same number, because `flashBegin` sends
`esp8266EraseSize(offset, size)` and sending the raw size is the stub's
behaviour, which on a receiver erases past the application partition into
LittleFS; wall-clock time and bytes/second.

**If the write fails mid-way: DO NOT POWER-CYCLE THE RECEIVER.** Read §9.3
before you touch anything. `writeImage` calls `flashEnd(true)` only at the end,
so an interrupted write leaves the ROM loader still listening — retrying on the
same link is free, and a power cycle is what turns a retryable failure into a
recovery job.

**Afterwards, in order:** power-cycle the receiver, replug the FC, re-run A6's
scan and check the version changed, then check the handset's link.

| Outcome | Means | Do |
| --- | --- | --- |
| Write completes, receiver reads the new version, **and the handset still shows a link** | **The receiver flash is certified AND `{ kind: 'keep' }`'s claim that an update does not disturb the binding is proven.** The most valuable pair of facts in this document. | Record both halves. Neither alone is the claim. |
| Write completes, new version, **no link** | The binding did not survive. Either `hasUID` was not false or something else moved. | Re-bind with the bind button. Record it — it contradicts the `keep` reasoning and `CLAUDE.md`'s bullet needs correcting again. |
| Write completes, receiver does not answer CRSF at all | The image is on the chip; the application does not run, or its options block is unparseable — a PRESENT and unparseable block makes `options_LoadFromFlashOrFile` return before it reads LittleFS, so the receiver boots with no options at all. | Re-flash with a correctly-appended block. The ROM is reachable while the receiver has not been power-cycled into a bad app. |
| `ElrsUnboundImageError: the image has an options block with no uid` | **W3 is unfixed.** Nothing was written; the check runs before the link is handed away, precisely so a refusal is free. | STOP. Fix W3. Do not pass `allowUnbound` as a workaround at the bench. |
| `synced: false` at flash time after D1 synced | **W4 is unfixed** — the flash used the MSP route. Nothing was written. | STOP. Fix W4. Power-cycle the receiver: it is in its bootloader. |
| Write fails part-way through | The receiver has a partial application and the ROM loader is still listening. | **Do not power-cycle.** Retry on the same link with the same image. §9.3 only if the link itself is gone. |

---

## 9. Recovery, per device

### 9.1 Flight controller — always recoverable

| Situation | Recovery |
| --- | --- |
| Board is in DFU and heliup cannot drive it | **Rotorflight Configurator.** It flashes any board in DFU. `m2`'s safety note is right: the escape hatch is never heliup itself. |
| Board is flashed but the config is gone | `Restore settings` on any snapshot in the registry, or import the file saved in A3/B1 (`packages/flows/src/config/importExport.ts`; `matchDumpToAircraft`, `packages/core/src/cli/dump.ts`, checks the file's `mcu_id` against the live STM32 UID and a mismatch needs an explicit operator override). |
| The registry is gone (browser profile wiped) | The files from A3/B1. This is the entire reason those rungs are mandatory. |
| The FC will not enumerate at all | STM32 boot pins / the system bootloader. The DFU bootloader is in mask ROM and cannot be erased by DfuSe. |
| A restore reported `saved: false` | Nothing persisted. Reconnect and restore again. `commitSave` only believes a save when the board reboots. |
| Arming is disabled and the resolve panel is gone | The gate is in the aircraft's config, not the browser. Restore the snapshot again and complete the restore, or write the `aux … 0 …` line by hand in the CLI and `save`. |

**Not recoverable:** nothing. There is no state a Goosky S2 Ultra FC can be put
into by heliup that the Rotorflight Configurator plus a saved dump cannot undo.

### 9.2 ESC — recoverable while the bootloader lives

| Situation | Recovery |
| --- | --- |
| Half-written application, ESC still answers `DeviceInitFlash` | Re-flash on the same link — heliup, or the **AM32 configurator** with the official hex. `save_flash_nolib` is idempotent for identical data. |
| Verify failed and re-flashing fails | AM32 configurator. It reached these ESCs on 2026-08-04 (`m5` §1b) and is the reference implementation heliup's layer was transcribed from. |
| Settings page damaged (direction/timing wrong) | Retype the values from C1's record in the AM32 configurator. **This is why C1 records all six flight-critical fields.** heliup's own `restoreAm32Settings` is only an option once C7 has certified it. |
| Backup in IndexedDB fails its hash check | Do not write it. Use the official hex for `GOOSKY_3S_F421` at the recorded version. |
| ESC answers nothing at all after a flash | Power-cycle the aircraft and retry — the handshake is bit-banged and fails intermittently by design; upstream retries ten times. Never conclude "no ESC" from one failure. |

**NOT RECOVERABLE:** an erased bootloader below `0x1000`. That means SWD and a
solder station. heliup cannot cause it — `planAm32Flash` refuses and the ESC's
`checkAddressWritable()` refuses independently, so it takes two failures — but
**a mass erase from any other tool will do it in one step. Never mass-erase an
AM32 ESC.**

### 9.3 Receiver — the one with a real hardware loss mode

| Situation | Recovery |
| --- | --- |
| Receiver sitting in its ROM loader after a probe | Power-cycle it. UART download mode persists until reset and does not time out, so this is the normal, expected exit (`elrsProbe.ts`). |
| Flash interrupted, **receiver still powered**, link alive | Re-sync and re-flash on the same link. The ROM is still listening because `FLASH_END` was never sent. **This is the good case and it is why §8 says not to power-cycle.** |
| Flash interrupted, FC link lost but receiver still powered (pack connected) | Replug the FC, re-enter passthrough, re-sync, re-flash. The receiver never reset. |
| Flash completed but the binding is gone | Re-bind with the receiver's bind button, or with a bind phrase from the handset. A handset trip, not a hardware loss. |
| Flash completed but the receiver boots with no options | Re-flash with a well-formed options block (`appendElrsOptions`). A PRESENT and unparseable block is worse than none — `options_LoadFromFlashOrFile` returns before it reads LittleFS. |
| Receiver runs its firmware and can enter WiFi mode | The **ExpressLRS WiFi flasher** at `http://10.0.0.1` is a complete second route. It needs the application to RUN in order to bring up the AP. |

**NOT RECOVERABLE WITHOUT HARDWARE WORK:** a receiver that was power-cycled
with a half-written application. The ESP8285's ROM does not enter UART download
mode on a bad image; it needs **GPIO0 held low at power-up**. Whether this
receiver exposes a BOOT pad or a button is a question about the physical board
that this document has not answered — **find out before D3, not during it.** If
there is no pad, a power-cycled partial flash means a new receiver.

That asymmetry is the whole reason Session D is last and the whole reason
"do not power-cycle a failed flash" is written in capitals in §8.

### 9.4 Radio SD card

Everything heliup writes is one file, `HELIUP/radio.json`. Delete it to undo.
There is no state on the card heliup can damage, because there is no sync path
(C7 of §1.1).

### 9.5 The forked firmware — explicitly out of scope

`docs/rotorflight-fork.md` carries two patches (RF-1, the DTR exit; RF-2, the
MSP passthrough rx callback) which would remove the replug from every receiver
operation and make `scanElrs` work. Its own status line says: **two patches
written and compiled, neither flashed, neither run.**

**Do not flash the fork during a certification session.** It changes the
transport that every other rung is being measured through, on the only
aircraft, and a certification of heliup against an unproven firmware certifies
neither. It deserves its own session after this one, with a stock 4.5.1 image
kept ready — which the manifest already vendors, hash-verified, as
`c1495535a6ed…`.

---

## 10. Certification ledger

The point of this table is that after the session there is ONE place that says
what is certified. The prose scattered through `CLAUDE.md` and the three
validation documents should eventually point here rather than repeating itself.

**Status vocabulary, used strictly:**

- **CERTIFIED** — observed on this aircraft, by evidence independent of the
  thing being tested wherever that is possible.
- **PARTIAL** — observed, but the observation cannot distinguish the claim from
  a weaker one. (`m5` §5's same-version flash is the archetype.)
- **MODELLED** — proven against upstream's own code (`tools/am32-model`) or a
  faithful mock, never on silicon.
- **UNPROVEN** — never run.
- **REFUSED** — cannot run as the code stands; see §2.3.

### 10.1 Flight controller

| # | Claim | How it is proven | Evidence to paste | Status | Date |
| --- | --- | --- | --- | --- | --- |
| FC-1 | MSP identity: UID word order, BOARD_INFO layout, FC_VERSION semantics | Compare against the dump's own `mcu_id`; raw payloads | `m1` §1–§3 payloads | CERTIFIED | 2026-08-04 |
| FC-2 | CLI enter / `diff all` / `exit` reboots | A3's snapshot + reconnect | snapshot id, line count | CERTIFIED | 2026-08-04 |
| FC-3 | DfuSe: `dfu` entry, 0483:df11, 2048-byte transfers, mass erase, manifestation without power cycle | Timings from a real flash | `m2` §1–§2 | CERTIFIED | 2026-08-04 |
| FC-4 | Same-version restore replays cleanly (310 cmds / 0 rejected) | Restore report | `m2` §3 | CERTIFIED | 2026-08-04 |
| FC-5 | `hardwareTarget` = `targetName` resolves a real artifact | A9's `rf-2.3` plan showing `6418209baf1b…` | plan text | **UNPROVEN** | rung A9 |
| FC-6 | Artifacts fetch same-origin and re-verify their hash in the browser | The two 200s in §2.2 + the job's `sha256 verified` line | log line | **UNPROVEN** | §2.2 / B2 |
| FC-7 | `planUpgrade` produces the right plan from a real detection | A9 | plan text | **UNPROVEN** | rung A9 |
| FC-8 | `jobBlockers` refuses what it should and only what it should | A9 + any blocked plan | blocker text | **UNPROVEN** | rung A9 |
| FC-9 | `runJob` + `applyPlan`: backup strictly precedes apply, on hardware | B2's ordering in the log | timestamped log | **UNPROVEN** | rung B2 |
| FC-10 | `FcDeviceAdapter` drives the whole serial→DFU→serial cycle inside one `apply()` | B2 | full log | **UNPROVEN** | rung B2 |
| FC-11 | Migration report on real rejections (`gov_mode`, `rc_arm_throttle`) | B2/B3 | resolution list | PARTIAL (`m2` §3b saw the rejections; the resolve UI has never been driven by them) | rung B3 |
| FC-12 | The arming gate blocks completion while a rejection is unsettled | B3 | disabled-button observation | **UNPROVEN** | rung B3 |
| FC-13 | The arming gate survives closing the browser | B3's optional test | re-detect + arm attempt | **UNPROVEN** | rung B3 |
| FC-14 | `planRollback` resolves the correct image for the snapshot's version | B5's `Image sha256` check | prefix `c1495535a6ed…` | **REFUSED for job-taken snapshots (C9). Testable via B1's snapshot.** | rung B5 |
| FC-15 | Unit rollback 4.6.0 → 4.5.1 returns the aircraft to its exact prior state | B5 + `diff all` compared to B1's file | the diff | **UNPROVEN** — `m2` §4 open | rung B5 |

### 10.2 ESC

| # | Claim | How it is proven | Evidence to paste | Status | Date |
| --- | --- | --- | --- | --- | --- |
| ESC-1 | Passthrough entry, 4-way framing/CRC, the 2 s settle window | A4 | interface name + version | CERTIFIED | 2026-08-04 |
| ESC-2 | AM32 signature → variant, settings decode, name block | A4 | both ESC lines | CERTIFIED | 2026-08-04 |
| ESC-3 | The read path matches an independently produced binary | A5's hash vs the official hex | `b4a7457b…e4e380` | CERTIFIED | 2026-08-04 |
| ESC-4 | The implicit page erase on a page-aligned write | C2 | `4 blank page(s)` + both probe lines | CERTIFIED on ESC 0 | 2026-08-04 |
| ESC-5 | `page_size` = 1024 on this silicon | C2's restore blanking a whole page | probe log | CERTIFIED | 2026-08-04 |
| ESC-6 | A whole-image write, same version | Independent read three minutes later | `m5` §5 | PARTIAL — *cannot distinguish a correct rewrite from no write* | 2026-08-04 |
| ESC-7 | **A whole-image write that CHANGES version** | C4's independent read hashing to the new image | before/after hashes | **UNPROVEN** | rung C3/C4 |
| ESC-8 | `verifyAm32`'s own call path completes against a real ESC | C3's `verified:` line | the line | **UNPROVEN** — `m5` §5 aborted inside it | rung C3 |
| ESC-9 | The settings BLOCK survives a real flash | C3's `settings page unchanged` | the line | CERTIFIED for the 184-byte block | 2026-08-04 |
| ESC-10 | The settings PAGE (all 1024 bytes) survives a real flash | C4's whole-page read before/after | two page hashes | **UNPROVEN** (§1.3) | rung C4 |
| ESC-11 | The 4-way retry recovers a real dropped frame | Any retry line in C3/C5 | the line + offset | MODELLED (`tools/am32-model`, mock) | opportunistic |
| ESC-12 | A flashed ESC actually RUNS | C6: version changes across a power cycle; motor telemetry; tones | all three | **UNPROVEN** | rung C6 |
| ESC-13 | The version an ESC reports is written by the running firmware, not the flash | C6 | C4's version vs C6's | **UNPROVEN** — asserted in `adapters/esc.ts` | rung C6 |
| ESC-14 | The ESC rollback path (stored backup → ESC) | C5 + independent read | hash back to `b4a7457b…` | **UNPROVEN** | rung C5 |
| ESC-15 | `restoreAm32Settings` writes a settings page correctly on silicon | C7's independent read-back | page hashes | MODELLED (`tools/am32-model` against `save_flash_nolib`) | rung C7 (needs W2) |
| ESC-16 | `checkAm32SettingsPage` refuses a short (184-byte) backup at the point of use | C7 step 2 | the refusal text | **UNPROVEN** and currently unreachable | rung C7 (needs W2) |
| ESC-17 | The battery gate refuses a measured flat pack | Only testable by deliberately running a low pack | refusal text | **UNPROVEN**, and see §12 | — |
| ESC-18 | An ESC step inside a JOB (not the standalone button) | A rollback plan carrying an `esc` action after C3 | plan + report | **UNPROVEN** (C2 of §1.1: only reachable via `planRollback`) | after C3 |

### 10.3 Receiver

| # | Claim | How it is proven | Evidence to paste | Status | Date |
| --- | --- | --- | --- | --- | --- |
| RX-1 | CRSF detection over the CLI route | A6 | `BFPV Nano 2G4RX 4.1.0` | CERTIFIED | 2026-08-04 |
| RX-2 | `SERIAL_FUNCTION.RX_SERIAL = 6` and `parseSerialRxPort`'s mask | A6 | the UART id | CERTIFIED | 2026-08-04 |
| RX-3 | A bound-but-unlinked receiver still answers DEVICE_PING | A7 | `heardTypes` both ways | **UNPROVEN** | rung A7 |
| RX-4 | The CRSF reboot frame reaches the receiver | D1's target readback | `UNIFIED_ESP8285_2400_RX` | **UNPROVEN** | rung D1 |
| RX-5 | The ROM auto-baud training pattern works at 420000 | D1's `syncAttempts` | the count | **UNPROVEN** | rung D1 |
| RX-6 | The chip is an ESP8285 with the assumed 1 MB layout | D1's magic + efuse decode | magic, description, MAC | **UNPROVEN** | rung D1 |
| RX-7 | Bootloader entry is reversible with a power cycle | D2 | A6's reading, repeated | **UNPROVEN** | rung D2 |
| RX-8 | The MSP passthrough route cannot hear the ROM (C5) | D2's disambiguation row | the two scans | **INFERRED**, never observed for the flash path | rung D2 |
| RX-9 | `flashBegin` sends the ERASE size, not the image size | D3's two logged numbers | both numbers | MODELLED (`esp8266EraseSize` transcribed + unit-tested) | rung D3 |
| RX-10 | A receiver flash completes and the receiver runs the new firmware | D3 + A6's scan afterwards | new version | **UNPROVEN** | rung D3 (needs W3, W4) |
| RX-11 | **An update with `{kind:'keep'}` does not disturb the binding** | D3: handset link before AND after | both observations | **UNPROVEN** — this is the claim `3a363ed` rests on | rung D3 |
| RX-12 | `prepareElrsImage`'s output is acceptable to `flashElrsReceiver` | D3 | no `ElrsUnboundImageError` | **REFUSED** — C4 of §1.1 | needs W3 |

### 10.4 Radio

| # | Claim | How it is proven | Evidence to paste | Status | Date |
| --- | --- | --- | --- | --- | --- |
| SD-1 | An EdgeTX card is identified from its root layout and `radio.yml` | A8 | `rootDirs`, board, versions | **UNPROVEN** | rung A8 |
| SD-2 | FAT case folding resolves to the card's own spelling | A8 (`list`/`exists` on real directory names) | `rootDirs` as printed | **UNPROVEN** | rung A8 |
| SD-3 | `HELIUP/radio.json` is written once and never clobbered | A8 twice on the same card | `firstSight` true then false | **UNPROVEN** | rung A8 |
| SD-4 | Lua suite sync (`planLuaSync`/`applyLuaSync`) | — | — | **NOT WIRED** (C7 of §1.1); also no `lua-suite` artifact in the manifest | — |

---

## 11. Pre-flight and post-flight

The aircraft has to fly afterwards. These are not part of the certification —
they are what makes it responsible to run it.

### 11.1 After any FC work — airworthy again requires ALL of these

| # | Check | Why |
| --- | --- | --- |
| 1 | A fresh `diff all` matches the reference dump field for field (ignoring the `# version` header) | The restore is only believed when its output matches. `m2` §3d found a restore that reported "310/310, 0 rejected, saved" and had written nothing. |
| 2 | The `# servo` section is present with the right values (`servo 1 1444` / `servo 2 1635` / `servo 3 1413` on this aircraft, `m2` §3d) | Servo trims and travel are the section that vanished in the `batch start` incident. |
| 3 | The arm mapping is present and live (`aux 0 0 0 1950 2050 0 0`) | `restoreDump` withholds it until every rejection is settled; `completeRestore` puts it back. Without this line the aircraft cannot arm, which is the gate working, not a fault. |
| 4 | Every rejected line has been settled and `arming re-enabled and saved` is in the log | A rejected line is a SILENTLY DEFAULTED setting. `gov_mode` defaulting to `OFF` in 4.6 leaves the governor disabled entirely, not differently tuned. |
| 5 | `board_name`, `board_design`, `manufacturer_id` are back | The mass erase takes board identity too; the dump restores it. |
| 6 | Swashplate: collective and cyclic move the right way and to the right extent, by hand, with the FC powered and disarmed | Nothing in software checks this. |
| 7 | Tail: correct direction of correction | Same. |
| 8 | Failsafe: switch the handset off and confirm the FC's failsafe behaviour on the bench | Configuration that a restore can silently default. |
| 9 | The governor page has been read by a human if `gov_mode` was migrated | Restoring the mode is not restoring the tune: the same PR added `gov_throttle_type`, `gov_idle_throttle`, `gov_spooldown_time`, `gov_auto_throttle`, `gov_wot_collective`, `gov_collective_curve`, all defaulted. |
| 10 | Handset link and telemetry sensors present | An FC reflash re-runs sensor discovery. |

**"Airworthy again" is all ten.** The arming gate deliberately makes the
aircraft refuse to arm until #3 and #4 are true, which is the only one of these
the software can enforce.

### 11.2 After any ESC work

| # | Check | Why |
| --- | --- | --- |
| 1 | The application region hashes to the image that was intended, by an independent read | The flash checking its own work is the weaker result (`m5` §5). |
| 2 | Every one of the six flight-critical settings matches C1's record, on BOTH ESCs | `MOTOR_DIRECTION`, `MOTOR_POLES`, `MOTOR_KV`, `TIMING_ADVANCE`, `PWM_FREQUENCY`, `BIDIRECTIONAL_MODE`. A silently reversed tail is a crash. |
| 3 | The ESC RUNS (C6) | Every reading otherwise comes from the bootloader. |
| 4 | `INTERVAL_TELEMETRY` unchanged on both, and the two ESCs do not share a non-zero id | They share one telemetry wire on this airframe; two ESCs on the same non-zero id talk over each other, and Rotorflight's governor is fed by that wire. |
| 5 | **Motor direction confirmed physically**: leads reconnected, props OFF, a brief low-throttle spool, both motors turning the right way | The one check no reading substitutes for. Do this before the first flight after ANY ESC work, even if nothing reports a change. |
| 6 | Pack removed and the "battery still connected" habit observed | The ESC flow requires a pack and nothing prompts to remove it (`m5` "Battery telemetry", still-to-do #3). |

### 11.3 After any receiver work

| # | Check | Why |
| --- | --- | --- |
| 1 | The receiver answers a CRSF scan with the expected version | Proves the application runs, not just that flash holds bytes. |
| 2 | The handset shows a link | The binding survived. This is RX-11 and nothing else tests it. |
| 3 | All channels move correctly, including every switch and the arm switch | A model-match or channel-order change is silent. |
| 4 | Failsafe: handset off, correct behaviour | An options-block change can move it. |
| 5 | Telemetry sensors rediscovered on the handset | Sensor ids change across ELRS versions. |

---

## 12. What this protocol CANNOT certify, and why

Stated so that nothing in §10 is read as a broader claim than it is.

1. **Anything needing a second aircraft.** Registry dedupe across two airframes,
   the shared-Lua-suite conflict warning (`shared-lua-conflict` in
   `planner.ts`), the "component swapped" signal, and the fleet view's whole
   reason for existing. One helicopter cannot produce a fleet.

2. **Anything needing a receiver the owner is willing to lose.** Specifically:
   a deliberate re-bind with a WRONG phrase (which is how you would prove that
   a wrong phrase really does replace a working binding); a flash interrupted
   on purpose to test the recovery path; and any test of the GPIO0 route in
   §9.3. Every one of those is a possible new receiver.

3. **Anything needing motors to actually spin under load.** §11.2 asks for a
   brief low-throttle spool to confirm direction; it does not ask for a run-up,
   a governor test or a flight. So: whether a flashed ESC governs correctly,
   whether timing changes affect the head, and whether the aircraft flies as it
   did before are all outside this document. **A certification here is a
   certification that heliup did what it said to the firmware — never that the
   helicopter is well.**

4. **The measured-flat-pack refusal (ESC-17).** Proving it means deliberately
   running a pack below 3.5 V/cell and attempting a write. That damages a pack
   to test a refusal that has unit-test coverage and, on this aircraft, is
   unreachable anyway because the FC reports no battery at all. Left UNPROVEN
   on purpose.

5. **A power loss mid-write.** The failure the whole ESC envelope is designed
   around. Testing it means pulling the pack during a write, which is exactly
   the "worst thing this code can do" that the design exists to prevent. Not
   attempted.

6. **Half-duplex or inverted serial-RX wiring.** Open question 4 in `m5`.
   Answering it means rewiring the receiver, which this aircraft's owner has no
   reason to do.

7. **The upstream fork (RF-1/RF-2).** §9.5. Certifying heliup against a
   never-flashed firmware certifies neither.

8. **Anything about the radio beyond the card.** No cable, no EdgeTX serial
   identity, no EdgeTX flash, no ELRS TX module. `handoff.md` §8's open question
   about TX15S identity over USB stays open.

9. **The Lua suite sync (SD-4).** Not wired and no artifact to sync from.

10. **`scanElrs` (the MSP route).** Known structurally unable to hear a CRSF
    receiver; kept only because it is the right shape for a device whose port
    has no driver callback, and this aircraft has no such device. Testing it
    here would only re-prove the defect.

### Things too dangerous to attempt at all on this aircraft

Not "not certified" — **do not do these**:

- **Any tool's MASS ERASE on an AM32 ESC.** Bootloader gone, solder station.
  There is no undo and no second ESC.
- **Flashing an ESC with another target's build.** `am32ArtifactFor` refuses to
  guess a name for exactly this reason. `GOOSKY_3S_F421` or nothing.
- **Power-cycling a receiver whose flash failed part-way** (§9.3). The single
  most expensive mistake available in this document, and the most tempting one
  — "turn it off and on again" is the wrong instinct here.
- **Flashing the receiver before W3 and W4 land** (§2.3). Two known refusals
  and a route known to be deaf.
- **Rolling back to a snapshot whose `Image sha256` prefix does not match its
  stated version** (C9). It erases the FC and writes the wrong image.
- **Running the whole ladder in one sitting.** Every session boundary is a
  place where the aircraft is airworthy and the operator is not tired. Sessions
  C and D each end with a helicopter that has been taken apart; neither should
  begin at 11pm on the same day as the other.
