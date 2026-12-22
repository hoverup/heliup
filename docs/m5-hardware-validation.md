# M5 hardware validation checklist — passthrough (AM32 ESC + ELRS RX)

> **Status: ESC DETECTION and a COMPLETE SAME-VERSION FLASH are both CONFIRMED
> on hardware (2026-08-04, Goosky S2 Ultra).** Passthrough entry, 4-way
> framing/CRC, interface commands, the settle window, the AM32
> signature→variant mapping and the settings decode all work end to end — §1e
> has the reading. A whole 27-page firmware image has now been written to a
> real ESC and confirmed byte-for-byte by an independent read afterwards —
> **§5**, which also records the two heliup bugs the attempt turned up — one of
> which reported a good flash as a failure. A flash that CHANGES version has
> still never run. Getting to detection took three separate corrections, none
> of them derivable from a protocol spec (§1b–§1d); treat the remaining
> untested constants accordingly.
>
> **ELRS: read-only detection is CONFIRMED on hardware (§3f) — a BETAFPV Nano
> 2.4GHz RX read as `BFPV Nano 2G4RX 4.1.0`.** Getting there needed three
> corrections, none derivable from the protocol: the serial-function bit index
> (§3a), the listen-before-ping split, and above all the discovery that MSP
> passthrough CANNOT read a CRSF receiver at all — only the CLI route can
> (§3e).** Its CRSF constants are transcribed from three agreeing upstream
> sources rather than inferred, which is a better starting point than the
> first AM32 attempt had — but "better starting point" is not "validated".
> Two things changed as a result of reading those sources: the serial-function
> id heliup used to find the receiver's UART was wrong (§3a), and
> `ELRS_BOOTLOADER_SEQUENCE` is confirmed wrong and left in place on purpose
> (§3d). **Run §3 before anything else ELRS.**

**Safety.** ESC work means motors. Props OFF and, for the first passes,
**motor leads disconnected** — a mis-flashed ESC can spin up unexpectedly on
reboot. An ESC bricked below its bootloader is a solder-station recovery, so
the flash path deliberately page-erases only the application region and never
mass-erases.

## What is implemented

| Piece | Where | Confidence |
| --- | --- | --- |
| `MSP_SET_PASSTHROUGH` (245), ESC-4way / serial-function selectors | `passthrough/msp.ts` | Betaflight-lineage command, high |
| 4-way framing, CRC16-XMODEM, ACK vocabulary | `passthrough/fourway.ts` | Published protocol, high |
| AM32 settings layout + read | `passthrough/am32.ts` | **Hardware-confirmed** (§1e) |
| AM32 flash/verify | `passthrough/am32.ts` | **Flash hardware-confirmed for a same-version reflash** (§5); `verifyAm32`'s own call path has still not completed against a real ESC |
| Read-only ESC sweep (app: "Scan ESCs") | `passthrough/scan.ts` | **Hardware-confirmed**; writes nothing |
| ESP8285 SLIP + sync/flash | `passthrough/esp.ts` | esptool protocol, medium-high |
| CRSF framing, CRC8, DEVICE_PING/DEVICE_INFO | `passthrough/crsf.ts` | Transcribed from ExpressLRS + TBS spec + Rotorflight (three agreeing sources), **never run on hardware** |
| Read-only receiver ping (`scanElrs`) | `passthrough/scan.ts` | Same; writes only a payload-less ping |
| Serial-function ids (`SERIAL_FUNCTION`) | `passthrough/msp.ts` | **Corrected 2026-08-04** — see §3a |
| ELRS bootloader entry sequence | `passthrough/elrs.ts` | **KNOWN WRONG — see §3d** |
| Adapters for the plan/apply engine | `adapters/passthrough.ts` | Followed the M0 interface. **Deleted 2026-08-06** — zero call sites, and it lacked the pack gate the app's own `EscDeviceAdapter` enforces |

## Order of work (safest first)

### 1. ESC detection only — no writes

**This step is now wired into the app**: connect the FC, then use **Scan
ESCs**. It runs `scanEscs` (`passthrough/scan.ts`), which enters the 4-way
interface, reads each ESC's EEPROM page, and always leaves with
`InterfaceExit` — it issues no write, page-erase or reset command, and there
is a regression test asserting exactly that. Every line it logs is the raw
material for the boxes below; the activity log is the record to paste back.

An ESC that does not answer is reported per-index rather than aborting the
sweep, so a 4-output FC with one ESC wired reads cleanly.

#### 1a. First passes — transport works, no ESC answers (2026-08-04)

Identical output **with and without the flight battery connected**:

```
FC 4-way interface: m4wFCIntf
ESC 0: not readable — 4-way command 0x37 failed: D_GENERAL_ERROR
ESC 1: not readable — 4-way command 0x37 failed: D_GENERAL_ERROR
```

`0x37` is `DeviceInitFlash`; the `D_` prefix marks a device-side error — the
FC bit-banged the ESC signal line and nothing answered. An unpowered ESC
would explain it, but the battery-connected run rules that out. See §1b for
what remains.

Confirmed by those runs:

- [x] `MSP_SET_PASSTHROUGH` (245) with the ESC-4way selector is accepted by
      Rotorflight 4.5.1 and hands the link over.
- [x] The FC reports **2 motor outputs** on an S2 Ultra.
- [x] 4-way framing, CRC16-XMODEM and the length-byte dummy convention all
      round-trip — a clean ASCII interface name cannot come back otherwise.
- [x] `InterfaceTestAlive` (0x30) and `InterfaceGetName` (0x32) succeed;
      the name is `m4wFCIntf`, exactly the Betaflight-lineage prediction.
- [x] ACK values decode by name (`D_GENERAL_ERROR`), not as bare numbers.
- [x] A dead ESC is reported per index, the sweep continues, the interface
      is left cleanly, and MSP detect works again straight afterwards.

#### 1b. Why no ESC answered — RESOLVED against the AM32 configurator

The AM32 configurator reached the ESCs on the same aircraft where heliup did
not, so its source (`am32-firmware/am32-configurator`) was read directly.
**heliup's spec-derived AM32 layer was wrong in every particular** — which is
what the "Needs confirmation" flag on that row was for.

| heliup assumed | Actually (upstream) |
| --- | --- |
| one `DeviceInitFlash` attempt | **retried** — 10 by default, 2 in `getInfo` |
| `DeviceReadEEprom` (0x3D) | `DeviceRead` (0x3A) |
| settings page always at 0x7C00 | per-MCU, from the device signature: 0x7C00 / 0xF800 / 0xE000 |
| 48-byte read | AM32's `eeprom_t` union = 0xC0 (192) |
| firmware name at settings[4..15] | separate 32-byte block at `eepromOffset − 32` |
| version at settings[2].[3] | `MAIN_REVISION`.`SUB_REVISION` at [3].[4] |
| `InterfaceSetMode(ARM_BLB)` required | never sent in the read path |

The **retry** is almost certainly why the scan reported nothing: the ESC
bootloader handshake is bit-banged over the signal wire and fails
intermittently by design. Upstream defaulting to ten attempts is not
defensive padding, it is the expected failure rate. heliup tried once and
called a healthy ESC absent.

The structural reason for the read command: AM32 targets ARM MCUs with no
EEPROM peripheral. What it calls the EEPROM is a flash page — heliup's own
source comment said exactly that while the code called `DeviceReadEEprom`,
which serves the 8-bit SiLabs/Atmel parts.

All of the above is now implemented in `passthrough/am32.ts`, transcribed
with the upstream files named in its header. **Re-run the scan** — that is
the next hardware step, and only if it still fails do the hypotheses below
apply.

#### 1c. Second failure — the ESCs need time to notice (FIXED)

With the layout corrected, the scan still failed identically. The
configurator's connect path explains it:

```ts
const passthroughResult = await Msp.getInstance().sendWithPromise(MSP_COMMANDS.MSP_SET_PASSTHROUGH);
await delay(2000);
serialStore.isFourWay = true;
```

**A hard 2-second wait between entering passthrough and any 4-way command.**
Entering passthrough calls `motorDisable()` on the FC, and the ESCs need time
to notice their signal line has gone quiet before they will answer the
bootloader handshake. That is why the *interface* commands succeeded
immediately — the FC was ready — while every `DeviceInitFlash` failed: the
FC was ready and the ESCs were not.

This is an empirical timing constant, exactly like the DfuSe erase timings in
M2. It cannot be derived from a protocol spec, only measured or copied.
`PASSTHROUGH_SETTLE_MS` in `passthrough/scan.ts` now matches upstream.

#### 1e. Working — the first real ESC reading (2026-08-04)

```
FC 4-way interface: m4wFCIntf
ESC 0: GOOSKY_3S_F421 2.20 on STM32F051 (settings layout 3, bootloader 1)
ESC 1: GOOSKY_3S_F421 2.20 on STM32F051 (settings layout 3, bootloader 1)
```

- [x] `enterEsc4Way` reports 2 motor outputs; both answer.
- [x] `InterfaceGetName` → `m4wFCIntf`.
- [x] `DeviceInitFlash` succeeds and its signature (0x1F06 → STM32F051)
      selects the right settings offset.
- [x] The name block below the settings page decodes: `GOOSKY_3S_F421`.
- [x] `MAIN_REVISION`.`SUB_REVISION` → **2.20**, which is the current AM32
      release (v2.20, 2025-12-18) — so this ESC is already up to date.
- [x] Settings layout revision 3, bootloader revision 1.
- [x] `InterfaceExit` and MSP re-detect afterwards.

**Consequence for shipped data — the `am32` pin was wrong.** Both baselines
pinned `am32: "4.5.1"`, which is Rotorflight's firmware version copied into
the ESC slot. AM32 versions on a 2.x line. heliup would have told an
operator with a fully up-to-date ESC that it needed updating to a version
that does not exist. Corrected to `{compatible: "2.x", recommended: "2.20"}`.
This is the SECOND time a version from one project's line was pinned against
another's — the first was Rotorflight Configurator numbers against firmware
versions, also caught on hardware.

**Resolved:** the S2 Ultra has **two ESCs — main motor and a motorised
tail**, both running `GOOSKY_3S_F421 2.20`. The identical readings are two
distinct devices, not one answering twice, so index 0 and index 1 are
separate flash targets.

Two consequences:

- **Safety: two motors can spin, not one.** Every instruction in this
  document about props off and motor leads disconnected applies to the tail
  as well. A tail motor spinning up unexpectedly on a bench is no less
  dangerous for being smaller.
- **The registry models one `am32` version per aircraft.** Main and tail can
  legitimately diverge — flash one, interrupt the other, or replace a single
  ESC — and today that collapses to a single version with a `mixed` warning
  from `summariseEscVersions`. Good enough to *notice* divergence, not good
  enough to *track* it. Per-ESC detection entries are the fix; until then
  the component-swap signal (a changed version on a weak-identity child)
  cannot say WHICH ESC changed.

**Also unverified:** the firmware name says `F421` while the signature maps
to STM32F051. AM32 target names and bootloader signatures are not the same
namespace, and the read worked, so the offset is right — but do not assume
the flash geometry (`firmwareStart`, `pageSize`) follows the *name* rather
than the signature.

#### 1g. Settings and firmware read back — CONFIRMED (2026-08-04)

```
ESC 0: GOOSKY_3S_F421 2.20 on STM32F051 (settings layout 3, bootloader 1)
  motor poles: 24 · motor KV (x40): 12 · PWM frequency: 18 kHz · startup power: 50
ESC 1: GOOSKY_3S_F421 2.20 on STM32F051 (settings layout 3, bootloader 1)
  motor poles: 12 · motor KV (x40): 52 · PWM frequency: 24 kHz · startup power: 100

ESC 0: 27648 bytes from 0x1000 — sha256 b4a7457b28df19fc…e4e380
ESC 1: 27648 bytes from 0x1000 — sha256 b4a7457b28df19fc…e4e380
```

- [x] 27648 bytes read from 0x1000 — exactly `0x7C00 − 0x1000`, so the
      per-variant addressing is right.
- [x] **Both ESCs hash identically while their settings differ.** That pair
      of facts is the strong result: differing settings prove
      `DeviceInitFlash(index)` really selects different devices, so the
      matching hash is two independently-addressed reads agreeing
      byte-for-byte, not a stuck read returning ESC 0 twice. The read half of
      `verifyAm32` is sound.
- [x] The settings are physically plausible for the airframe: a 24-pole
      480 kV main motor and a 12-pole 2080 kV tail, which is what a heli of
      this size carries.
- [x] ~16 s per ESC for 108 blocks of 256 bytes.

Observations worth understanding rather than acting on:

- `BIDIRECTIONAL_MODE` is 0 on both, so no bidirectional-DShot RPM
  telemetry. The S2 feeds the governor over the ESC's serial telemetry wire
  instead; confirm before concluding anything is misconfigured.
- `TEMPERATURE_LIMIT` is 255 — effectively disabled.

**Bug this run exposed:** the FC reported `m4wFCIntf v200.6`. `serial_4way.c`
packs the interface version as MAIN*1000 + SUB_1*100 + SUB_2 and sends it as
HI = version/100, LO = version%100 — so [200, 6] is 20006, meaning **20.0.6**.
Reading the two bytes as major.minor printed a nonsense "200.6". Fixed, and
the mock now sends what a real FC sends.

#### 1h. Byte-for-byte against the official build — CONFIRMED

The official `AM32_GOOSKY_3S_F421_2.20.hex` (AM32 release v2.20) was parsed
and its application region hashed:

```
hex spans 0x08001000..0x08007c00  (27648 bytes)
official app region sha256: b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
read off the ESC          : b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
IDENTICAL
```

The hex was then checked properly, because the first pass overstated it:

- 1388 records, **0 bad Intel HEX checksums**, EOF record present, nothing
  addressed outside the region — the file is intact.
- **22120 of the 27648 bytes are actually programmed.** One gap of 5528 bytes
  (0x6648..0x7be0) was filled with 0xFF padding before hashing, so those bytes
  are a both-erased agreement rather than a comparison of real data. Since the
  combined hashes match, the ESC must return 0xFF across that gap too — which
  is what unprogrammed flash reads as, and does prove the ESC holds nothing
  extra there.
- heliup's own `parseIntelHex`/`flattenSegments` reproduce the same image and
  hash independently, and report exactly **2 segments** — confirming the gap.
- **The gap boundary is itself a confirmation.** It ends at 0x7be0 =
  `eepromOffset - 32`, and those last 32 bytes ARE programmed: the official
  binary puts the firmware name exactly where `AM32_NAME_SIZE` says it is.
  The two segments are the code and the name block.

Source substitution VERIFIED: the proxy refused am32.ca, so the GitHub
release asset was used instead. The two were then compared — decoding every
hex digit in each file gives 29066 bytes and
sha256 `356edb1568d3d1664b71727f2de78748894d317376f79dc69d6719e4699b03c5`
from both, so they are the same file.

Note that `xxd -r -p` on an Intel HEX file does NOT produce the firmware
image: it decodes the record headers, addresses, types and checksums too
(29066 bytes rather than 27648). It is fine for comparing two copies of the
same file, and wrong for anything else.

This is the strongest result in the M5 pass:

- [x] **22 KB of programmed flash read back byte-identical** to an
      independently produced binary — not merely self-consistent.
- [x] **`verifyAm32`'s read half is proven.** A post-flash verify will work.
- [x] **The variant table's addresses are exactly right**: the official hex
      spans precisely `firmwareStart` (0x1000) to `eepromOffset` (0x7C00).
- [x] Both ESCs run **unmodified official AM32 v2.20**. `GOOSKY_3S_F421` is
      an official AM32 target, not a Goosky-modified build — an earlier
      assumption here that the vendor name implied divergence was wrong.

Consequence: an ESC flash on this airframe now has verified addressing on
both the read and the target side. Only the write and erase commands remain
unexercised.

#### 1i. Setting units — taken from the firmware, not inferred

heliup first displayed raw setting bytes under invented unit labels
("motor KV (x40)", "cutoff threshold (0.1V/cell)"). Every guess was wrong,
and the operator caught it by putting heliup's output next to the AM32
configurator's for the same two ESCs.

The conversions now come from the AM32 firmware itself — `Inc/eeprom.h` for
offsets, `Src/main.c` for arithmetic — and each is cited at its field:

| field | firmware | conversion |
| --- | --- | --- |
| `MOTOR_KV` | `main.c:651` | `raw * 40 + 20` |
| `TIMING_ADVANCE` | `main.c:619-628`, `:907` | range-picked encoding, then `steps * 0.9375°` ("0.9375 degree increments") |
| `LOW_VOLTAGE_THRESHOLD` | `main.c:674` | `raw + 250` centivolts/cell |
| `TEMPERATURE_LIMIT` | `main.c:720` | valid 70..140 °C, anything else disabled |
| `CURRENT_LIMIT` | `main.c:724`, `:1426` | enabled 1..100, amps = `raw * 2` |
| `PWM_FREQUENCY` | `main.c:631` | kHz directly, valid 8..144 |

Note the timing encoding is chosen by VALUE RANGE, not by eeprom layout
version: config tools before 1.90 wrote 0-3, later ones write 10-42. The
tests use the real bytes from both ESCs as fixtures.

`ESC_PROTOCOL` is deliberately shown as a raw number — heliup has not
verified the enum, and naming a protocol wrongly is worse than not naming it.

#### 1f. Reading settings and firmware back — how it works

Both are READ-ONLY and both are now in the app.

**Settings.** The 184-byte page was always being read; only five identity
bytes were decoded. `AM32_EEPROM_LAYOUT` now transcribes all forty-odd
fields from the configurator's `EepromLayout`, gated on the layout revision
so a revision-2 page never reports revision-3 fields that were never
written. The scan shows the ones that change how a helicopter behaves —
`BIDIRECTIONAL_MODE` first, because Rotorflight's governor depends on the
RPM telemetry it enables.

- [ ] Confirm the decoded settings against the AM32 configurator's own
      display for the same ESC. Any disagreement is heliup's bug.

**Firmware read-back.** `readAm32Firmware` reads the application region
(variant `firmwareStart` up to `eepromOffset`) in 256-byte blocks and the app
hashes it. This is the read half of `verifyAm32` — the same addressing, block
size and length-byte convention a post-flash verify depends on — proven
against a real ESC without erasing anything. It also fingerprints what an ESC
is actually running.

- [ ] Read both ESCs; the images should be identical if main and tail run
      the same build (both report `GOOSKY_3S_F421 2.20`).
- [ ] Diff against the official AM32 v2.20 build for this target. A
      mismatch is expected and informative: `GOOSKY_3S_F421` is a vendor
      build, so this measures how far it diverges.
- [ ] Re-read and confirm the hash is stable across runs. An unstable hash
      means the read path is wrong, and that would have surfaced as a
      post-flash verify failure on an ESC that was actually fine.

#### 1d. If it STILL fails — remaining hypotheses (superseded by §1e)

The FC's side of the 4-way interface is proven, so the silence is on the ESC
side of the signal wire. In rough order:

1. **The S2's ESC has no BLHeli/AM32-compatible bootloader.** `DeviceInitFlash`
   only succeeds against an ESC whose bootloader listens on the signal line.
   A vendor ESC with proprietary firmware answers nothing, forever, and no
   amount of heliup fixing changes that. **If this is the case the manifest is
   wrong**: `rf-2.2-stable` and `rf-2.3` both pin an `am32` component at
   4.5.1, which would be claiming a component this aircraft does not have.
   (That pin was already suspect — the official AM32 project versions on a
   2.x line.)
2. **The ESC is not wired to a 4-way-reachable motor output.** Open question
   1 in this document. Some heli setups run the ESC for throttle/telemetry
   on a UART, leaving nothing on the bit-banged signal pads.
3. **Bootloader entry window.** Some ESC bootloaders only listen for a short
   period after power-up. Powering the ESC *while* the 4-way interface is
   already open would test this; the current sweep is one-shot and cannot.

Note that hypothesis 1 is now *unlikely*: the AM32 configurator reached
these ESCs, so they do have a compatible bootloader and the `am32` component
in the shipped baselines is not obviously wrong data after all. Its version pin
still needs checking against whatever the ESC actually reports.

## Battery telemetry

ESC work requires the flight battery connected, and a bench session can run
for many minutes — long enough to drag a LiPo down without anyone watching a
voltmeter. heliup requires the battery, so heliup should watch it.

**Done:** `parseBatteryState` (`msp/client.ts`, MSP_BATTERY_STATE = 130,
field layout transcribed from the AM32 configurator) and a reading taken at
the start of every ESC scan — before passthrough, while MSP still answers,
which is the last chance to look. Pack voltage, cell count, per-cell voltage
and mAh drawn are logged, and anything below `LOW_CELL_VOLTAGE` (3.5 V/cell)
warns. A scan is read-only, so a low pack warns rather than refuses, and an
FC that does not answer at all is noted rather than treated as fatal.

Note the legacy voltage byte is decivolts and saturates at 25.5 V, so a 6S
pack overflows it; the parser prefers the 16-bit field at offset 8 when the
payload carries it.

**Still to do:**

1. **Refuse to START an ESC write below the threshold.** Refusing to begin is
   safe; aborting a half-written ESC is not, so the guard belongs at the
   entry point, never in the write loop.
2. **Poll during long operations** rather than sampling once, so a pack
   sagging under a flash is visible while it happens.
3. **A "battery still connected" reminder** when a session ends — the flow
   requires plugging one in and nothing currently prompts to remove it.
4. `MSP_MOTOR_CONFIG` for the motor count, which is what the AM32
   configurator trusts rather than the passthrough reply.

- [ ] `enterEsc4Way` returns a plausible motor count on the Goosky S2
      (expect 1 for a single-motor heli; the tail is servo-driven).
- [ ] `InterfaceTestAlive` succeeds and `InterfaceGetName` returns the FC's
      interface name (Betaflight lineage reports `m4wFCIntf`).
- [ ] `DeviceInitFlash` on ESC 0 returns a device signature — record the
      bytes; they identify the MCU family.
- [ ] EEPROM read at `0x7C00` (48 bytes) — **record the raw bytes.** The
      decode assumes: `[0]=0x01` boot marker, `[1]` layout version, `[2]`
      major, `[3]` minor, `[4..15]` name. If the Goosky ESC disagrees,
      `parseAm32Eeprom` changes, not the checklist.
- [ ] Cross-check the decoded version against the AM32 configurator (or the
      Goosky spec sheet, which claims 4.5.1 — note that the official AM32
      repo versions on a 2.x line, so this cross-check may itself resolve
      the AM32 namespace question left open in the manifest).
- [ ] `InterfaceExit` returns the FC to normal operation; MSP works again
      afterwards without a power cycle.

### 2. ESC flash — only after step 1 fully agrees

**Partly done, 2026-08-04 — the run is written up in §5.**

- [x] Same-version reflash first, motor leads disconnected. §5, ESC index 1,
      27 pages. (The log does not record the motor-lead state; the instruction
      stands regardless.)
- [x] Page erase touches only addresses ≥ `AM32_APP_ADDRESS` (0x1000). The
      planned range was 0x1000–0x7bff, and three minutes later the ESC answered
      a fresh `DeviceInitFlash` and served a full read — which it could not do
      with an erased bootloader.
- [ ] `verifyAm32` read-back matches byte-for-byte. **The image does** — an
      independent `readAm32Firmware` hashed identical to the official build
      (§5) — but `verifyAm32` itself aborted before it read a single byte, and
      the ordering bug behind that was fixed afterwards. Re-run it.
- [ ] ESC boots, is detected again, and reports the expected version. Every
      reading heliup has ever taken comes out of the bootloader, which reports
      what is in flash, not that the application runs.
- [ ] Only then: a real version change, then a rollback.

### 3. ELRS receiver — READ-ONLY detection (do this first)

**This is the ELRS equivalent of §1, and the same reasoning applies: it is the
cheapest way to find out whether every constant is right, with nothing at
stake if they are not.** `scanElrs` (`passthrough/scan.ts`) enters serial
passthrough, sends CRSF `DEVICE_PING` frames and decodes the `DEVICE_INFO`
reply. The only bytes it puts on the wire are pings — six bytes, no payload,
no side effects. It cannot reboot, rebind or reconfigure the receiver, and a
test asserts that the only frame type it writes is 0x28.

Unlike the ESC scan it does **not** need a flight battery: the receiver runs
off the FC's 5 V, which USB provides. Props off anyway.

#### What to run

Connect the FC over USB and call `scanElrs(transport)`. There is no app
button for it yet — from a console:

```ts
const result = await scanElrs(transport, { onLog: console.log });
```

Then **replug the FC**. That is not optional; see "the link does not come
back" below.

#### What each outcome means

| What you see | What it means | What to do |
| --- | --- | --- |
| `PassthroughError: FC reports no matching UART` | The FC has no port with the serial-RX function, or `SERIAL_FUNCTION.RX_SERIAL` is still wrong. | Check `serial` in the CLI for a port with function bit 64 (`FUNCTION_RX_SERIAL`). Record its port id and retry with `{ portId }`. |
| `receiver: <name> <version>` | **Working.** Record the display name, version, field count and whether `isElrs` is true. | Nothing — this is the result the whole section exists for. |
| `no DEVICE_INFO, but N CRSF frame(s) arrived` | The wire works and the receiver is streaming RC/telemetry, but it did not answer the ping. | The framing is proven; the addressing or the ping itself is wrong. Try `{ crsf: { destination: 0x00, origin: 0xEA } }` (the broadcast form the ELRS Lua uses). Also check team-race model match — `SerialCRSF::forwardMessage` silently drops replies when team race is on and the model does not match. |
| `nothing on the link at all` | No CRSF traffic in either direction. | Wrong UART, receiver unpowered, or the link is half duplex / inverted. Upstream's own passthrough refuses to run unless `serialrx_inverted = OFF` and `serialrx_halfduplex = OFF`/`AUTO` — check both. |
| A version ending `.0.0` | Possibly a real release, possibly `VersionStrToU32` failing to parse the firmware's version string and substituting `OTA_VERSION_ID << 16`. | Cross-check against the display name before writing it to the registry. |
| `isElrs: false` | The serial number is not `'ELRS'`, so this is a CRSF device that is not ExpressLRS (a TBS Crossfire receiver, say). | Do not treat its version as an ELRS version. |

#### Things that are already settled, and need no bench time

- **Baud.** Nothing to configure. `mspSerialPassthroughFn`
  (rotorflight-firmware `src/main/msp/msp.c:275`) bridges the receiver UART *as
  already opened* — `CRSF_BAUDRATE` 420000 (`src/main/rx/crsf_protocol.h:30`),
  or whatever CRSF v3 negotiated — and does not reconfigure it. The host end is
  the FC's USB CDC link, where the requested rate is ignored by the hardware.
  The CLI route DOES set it: `cliSerialPassthrough` calls
  `serialSetBaudRate(*port, ports[i].baud)` on an already-open port
  (`src/main/cli/cli.c:1594`), which is why `scanElrsViaCli` passes 420000.
  **Corrected 2026-08-05:** `ELRS_BOOTLOADER_BAUD` was 115200 and is now 420000
  — see §6a. Both constants are now the same number, deliberately.
- **The link does not come back.** `serialPassthrough`
  (rotorflight-firmware `src/main/io/serial.c`) is a `while (1)` byte pump
  with no exit — there is no `InterfaceExit` equivalent and the source's only
  escape idea (`+++`) is an unimplemented TODO. The FC leaves passthrough by
  rebooting, full stop. `ElrsScanResult.reconnectRequired` is therefore always
  true, and the operator must replug. Do not report this as a fault.

#### 3a. `SERIAL_FUNCTION.RX_SERIAL` was wrong (corrected, untested)

`mspFindPassthroughSerialPort` looks the port up with
`findSerialPortConfig(1 << mspPassthroughArgument)`, so the MSP argument is a
**bit index** into `serialPortFunction_e` (`src/main/io/serial.h`), where
`FUNCTION_RX_SERIAL = (1 << 6)`. heliup shipped `RX_SERIAL: 1` — the index of
`FUNCTION_GPS` — and `ESC_SENSOR: 7`, the index of `FUNCTION_BLACKBOX`. A
passthrough request with the old value would have bridged the GPS UART or
found nothing, and looked exactly like "no receiver fitted".

Corrected to `RX_SERIAL: 6` / `ESC_SENSOR: 10`. Transcribed, not tested: the
first `scanElrs` run on hardware is what confirms it.

#### 3b. Sources for every CRSF constant

All three agree, which is why this layer starts at higher confidence than the
first AM32 attempt did:

- `ExpressLRS/ExpressLRS` @ 5909f77 — `src/include/crsf_protocol.h`,
  `src/lib/CrsfProtocol/{CRSFRouter,CRSFParser,CRSFEndpoint}.cpp`,
  `src/lib/CRC/crc.cpp`, `src/lua/elrs.lua`, and the byte-exact
  `src/test/test_crsf/test_crsf.cpp` fixture (reproduced verbatim in
  `crsf.test.ts`).
- `tbs-fpv/tbs-crsf-spec` `crsf.md` — frame construction, the CRC8 table,
  device addresses, 0x28 and 0x29.
- `rotorflight/rotorflight-firmware` — `src/main/rx/crsf_protocol.h`,
  `src/main/rx/crsf.c`, `src/main/telemetry/crsf.c`.

Wire format, for reading a capture by hand:

```
ping  : C8 04 28 EC C8 5A           sync len type dest orig crc
reply : C8 <len> 29 C8 EC <name…> 00 <serial:4> <hw:4> <sw:4> <fields> <ver> <crc>
```

`len` counts everything after itself. The CRC is over the type byte through
the last payload byte, poly 0xD5 — **the same algorithm as MSP's**
(Betaflight-lineage firmware computes it with its own `crc8_dvb_s2` helper).
All 32-bit fields are big-endian. The display name comes FIRST, before the
packed struct — the struct declaration in `crsf_protocol.h` does not say so;
`sendDeviceInformationPacket` does.

#### 3c. Still unverified in the detection path

- `SERIAL_PASSTHROUGH_SETTLE_MS` (200 ms). Borrowed from ELRS's
  `time.sleep(.2)` in `BFinitPassthrough.py`, which is the **CLI** passthrough
  route, not the MSP one. Guessed for MSP; the ping retries are the safety
  net.
- Whether the receiver answers a ping addressed to `0xEC` with origin `0xC8`
  in a real FC-bridged setup. That combination is what upstream's own
  `test_device_info` exercises, but it has not been on a wire.
- Whether a half-duplex ELRS wiring (one wire, common on small receivers)
  makes detection impossible rather than merely unreliable.

#### 3d. `ELRS_BOOTLOADER_SEQUENCE` is wrong — checked 2026-08-04

The constant is 32 ASCII `'b'` characters. **Nothing resembling it exists
anywhere in ExpressLRS.** The real trigger, from `src/python/bootloader.py`:

```python
INIT_SEQ = [0xEC, 0x04, 0x32, ord('b'), ord('l')]
```

— a CRSF frame with sync byte `0xEC` (`CRSF_ADDRESS_CRSF_RECEIVER`), type
`0x32` (`CRSF_FRAMETYPE_COMMAND`) and `'b'`,`'l'` sitting in the extended
header's destination/origin slots, plus a CRC8. `get_telemetry_seq` optionally
appends a chip-type key (`"ESP82"`) and adds its length to the length byte, so
the bytes actually sent for an ESP8285 receiver are:

```
EC 09 32 62 6C 45 53 50 38 32 1A      # 'b','l' + "ESP82"
EC 04 32 62 6C 0A                     # bare, no chip-type key
```

The receiving half is `RXEndpoint::handleRaw` (`src/lib/rx-crsf/RXEndpoint.cpp`):
it requires `sync_byte == 0xEC`, `frame_size >= 4`, `type == 0x32` and
`payload[0]=='b' && payload[1]=='l'`, then calls `reset_into_bootloader()`.
Same file, same shape: `'b','d'` enters binding, `'m','m'` sets the model id.

Two further things upstream does that heliup does not
(`BFinitPassthrough.py`, `reset_to_bootloader`):

1. It writes `07 07 12 20` + 32 × `55` **before** the reset sequence, at the
   passthrough baud — the ESP ROM loader's auto-baud training pattern, "so it
   doesn't auto-neg to the wrong baudrate by the BootloaderInitSeq". This is
   almost certainly the answer to "if sync fails, baud handling is the first
   suspect" below.
2. It then reads one line: `reset_into_bootloader()` (`src/src/rx_main.cpp`)
   prints the receiver's target name before rebooting, and upstream refuses
   to flash a mismatched target. heliup has no equivalent guard.

**Not changed here.** Correcting it is a flashing change and belongs in its
own commit with its own tests and its own bench run — the detection work
deliberately does not alter an untested flash path. The source comment on the
constant carries this finding so it cannot be trusted by accident.

### 4. ELRS receiver — passthrough entry for flashing

**Superseded by §6, which is the ordered script. Kept as the checklist §6
discharges.**

- [x] Replace `ELRS_BOOTLOADER_SEQUENCE` with the real frame from §3d,
      including the chip-type key and the ROM auto-baud training pattern.
      *(Done: `elrsBootloaderFrame()`, byte-pinned in `elrsBootloader.test.ts`.)*
- [x] Read back the target name the receiver prints before rebooting.
      *(Done: `requestElrsBootloader` returns `ElrsBootloaderEntry.target`.
      Refusing a mismatched image is the caller's job and is not yet built.)*
- [ ] `enterSerialPassthrough` finds the UART carrying the RX and reports a
      non-zero port count. (§3 proves this on the read-only path first.)
- [ ] After the sequence, `EspLoader.sync()` gets a response (the ROM
      loader is auto-baud — if sync fails, the training pattern in §3d is
      the first suspect, and the baud in §6a is the second).

### 5. ELRS receiver — flash

**Do not run this before §6.** Every box below is a WRITE to the operator's only
receiver, and §6 is the read-only ladder that has to come first.

- [ ] `FLASH_BEGIN` accepted at offset 0 with a 1024-byte block size.
- [ ] Write completes and the receiver rebinds afterwards.
- [ ] Record timings; if writes are painfully slow, the esptool stub loader
      (deliberately out of scope) is the answer.

## Open questions for the bench

1. Does the Goosky S2's FC expose the ESC on 4-way at all? Some heli setups
   wire the ESC to a UART for telemetry only. **Partly answered (§1b): the
   FC's 4-way interface works, and no ESC answers on either output.**
2. AM32 version namespace: what does the ESC actually report versus the
   manifest's `4.5.1` pin? **Unanswerable so far — nothing has been read off
   an ESC. If the S2's ESC turns out not to be AM32 at all, the `am32`
   component in both shipped baselines is wrong data and must be removed rather
   than re-pinned.**
3. Which UART carries the ELRS RX, and does the FC's serial-function
   passthrough select it without extra configuration? **§3 is the experiment
   that answers this**, now that the function id itself has been corrected
   (§3a). Fall back to an explicit `portId` if the function lookup fails.
4. Is the S2 Ultra's receiver wiring full duplex? Upstream's own passthrough
   refuses to run on an inverted or half-duplex serial RX, and heliup has no
   equivalent pre-flight check — a `nothing on the link at all` result in §3
   is the symptom.
5. Serial passthrough is one-way: the FC cannot leave it without rebooting
   (`while (1)` in `serialPassthrough`). Every ELRS operation therefore costs
   a replug, which the app flow does not yet account for.
6. **Why did the post-passthrough MSP re-detect time out?**
   `MSP command 1 timed out after 1000ms` (§5, 01:24:28). Command 1 is
   `MSP_API_VERSION` — the first thing the re-detect asks for once the 4-way
   session has closed — and the FC did not answer inside 1000 ms. Facts, and
   only facts: it followed a READ-ONLY firmware read, so it is not something a
   write did; the read had already completed, so nothing was lost; and earlier
   read-only sweeps re-detected cleanly (§1a, §1e), so it is not a constant
   property of the path either. A settle time after `InterfaceExit` that is too
   short, a one-off, and something the preceding flash left behind are all
   still open. This run does not say which.

## §4 — the first ESC WRITE on real hardware (2026-08-04, S2 Ultra)

heliup has now erased and written flash on a real AM32 ESC. It did it on a
page chosen because it holds nothing, and it put the page back.

```
23:59:23  esc probe: looking for a page that holds nothing (nothing else is touched)
23:59:41  esc probe: 4 blank page(s) in 0x1000..0x7c00
23:59:41  esc probe: using blank page 0x7400 (1024 bytes)
23:59:43  esc probe: pattern written and read back correctly
23:59:43  esc probe: page returned to blank — the ESC is exactly as it was found
```

### The result that matters is not the probe's own report

A full 27648-byte read of BOTH ESCs, before and after:

```
23:59:03  ESC 0: sha256 b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
23:59:18  ESC 1: sha256 b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
             ---- probe writes and erases page 0x7400 on ESC 0 ----
00:00:24  ESC 0: sha256 b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
00:00:39  ESC 1: sha256 b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
```

Identical. The ESC that was written to is byte-for-byte what it was, confirmed
by an independent full read rather than by the probe checking its own work.

### What this proves that no model could

**The erase is implicit on a page-aligned write.** `probeEscWrite` never sends
`DevicePageErase` — it only writes. The page held 1024 bytes of pattern; one
256-byte write of `0xFF` at `0x7400` was issued; all 1024 bytes then read back
`0xFF`. Something cleared the 768 bytes nobody wrote to, and no erase command
was sent. That is `save_flash_nolib`'s `if ((add % page_size) == 0)` observed
on silicon, and it independently confirms `CMD_ERASE_FLASH` does nothing on
these parts.

**`page_size` is 1024 — measured, not read out of a header.** The same
observation pins it exactly. The pattern write filled `0x7400..0x77ff` with
non-`0xFF` bytes; the restore wrote 256 bytes of `0xFF` at `0x7400` and nothing
else; all 1024 bytes then read `0xFF`. Programming flash can only clear bits,
so writing `0xFF` cannot by itself blank anything — the 768 bytes at
`0x7500..0x77ff` were cleared by an erase, and `save_flash_nolib` issues one
only `if ((add % page_size) == 0)`, with `add` = `0x7400`. Therefore:

- `page_size` divides `0x7400` = 29696 = 2¹⁰ × 29;
- `page_size` ≥ 1024, because the erase cleared at least that much;
- flash page sizes are powers of two, and 2¹⁰ is the largest one dividing
  29696.

**So the settings page cannot be reached from below.** `0x7c00` is a multiple
of 1024 and is therefore a page boundary: no page containing an address below
it extends into it, and the final erase of a full image — at `0x7800`, ending
`0x7bff` — stops one byte short. That was previously an assertion resting on
AM32's `#define page_size 0x400`; it is now a measurement on this silicon.

What does NOT prove any of this is the unchanged whole-region hash. `0x7000`
was already blank, so an over-large erase reaching down into it would leave no
trace at all. The hash only excludes an erase large enough to reach the name
block at `0x7be0`. The alignment argument above is what closes the gap.

**The flash map read out of the official hex is correct.** Predicted from
`AM32_GOOSKY_3S_F421_2.20.hex`: code ends `0x6648`, a 5528-byte gap, name block
at `0x7be0`. That gives exactly four complete blank pages — `0x6800`, `0x6c00`,
`0x7000`, `0x7400` — and page `0x7800` is NOT blank because the name block sits
inside it. The ESC reported **4 blank pages** and the probe chose **`0x7400`**.
Matches exactly.

### Timings (both ESCs, 4-way over the FC)

| operation | time |
| --- | --- |
| ESC scan (incl. the 2 s settle) | ~2 s |
| read 27648 B | ~13 s (≈2.2 kB/s) |
| blank-page search (a full region read) | ~18 s |
| write 1024 B + read back + restore + read back | ~2 s |

So a full update — backup read, write, verify read — should be roughly 60–90 s
per ESC. Nothing here is slow enough to need a progress redesign.

### Still untested as of §4 — the first three were answered by §5

- **The multi-page loop.** One page was written; a real flash writes 27 in
  ascending order, and it is that ordering that makes the implicit erase safe.
  **Answered in §5**: 27 pages, 108 blocks, ascending, ~18 s.
- **Page `0x7800`.** It holds the name block, so the probe cannot use it — which
  means the page ADJACENT to the settings page has still never been written.
  Its erase is now bounded by measurement rather than by a header, but the
  write itself is only exercised by a real flash.
  **Answered in §5**: that flash wrote it, and `0x7c00` above it came back
  unchanged.
- **Writing actual firmware**, and therefore the settings-page survival check
  under a real flash rather than a probe.
  **Answered in §5**: the official 27648-byte v2.20 image, settings page read
  back and compared.
- **A dropped frame mid-sweep.** The probe's 5 writes all landed first time.
  A real image is 108 of them over a link that drops frames by design, so
  every 4-way command in a flash is now retried four times (`Am32FlashOptions.retries`);
  the mock covers a failed write, a lost ACK for a write that already landed,
  and a lost restart, but none of those three has happened on hardware.
  **Still open after §5** — its 108 writes reported no failed command, so the
  retry path was not entered on the one run that could have entered it.

## §5 — the first COMPLETE ESC FLASH on real hardware (2026-08-04, S2 Ultra)

heliup has now written a whole firmware image to a real AM32 ESC. It wrote the
image the ESC was already running, so there was nothing to unwind if it went
wrong. Two things did go wrong, both heliup's own bugs: one stopped an earlier
attempt before a single byte was written (§5a), and one made this run report a
failure after the flash had already succeeded (§5b).

The target was **index 1** — the backup id and the confirming read both name it
— which §1g's settings identify as the 12-pole tail. The first complete flash
heliup ever performed landed on a tail motor's ESC; §1e's safety note about the
tail is not hypothetical.

```
01:20:13  esc scan: ESC 0: GOOSKY_3S_F421 2.20
01:20:13  esc scan: ESC 1: GOOSKY_3S_F421 2.20
01:20:58  esc update: AM32_GOOSKY_3S_F421_2.20 (2).hex — 27648 bytes from 0x8001000
01:21:00  esc update: the FC reports no battery present (it reads 0.08V) ...
01:21:02  esc update: pack state ATTESTED BY THE OPERATOR, not measured
01:21:02  esc update: image start 0x8001000 matches the application start
01:21:02  esc update: reading the current firmware back as a restore point…
01:21:18  esc update: backup stored as esc1-2026-08-04T22-21-18-394Z
01:21:18  esc update: backup taken: 27648 bytes from 0x1000
01:21:18  esc update: MCU STM32F051, application starts at 0x1000
01:21:18  esc update: erase 27 page(s) of 1024 bytes: 0x1000–0x7bff
01:21:18  esc update: write 27648 bytes in 108 block(s) of 256
01:21:18  esc update: NOT touched: bootloader below 0x1000, settings page at 0x7c00
01:21:18  esc update: rewritten from the image: name block at 0x7be0
01:21:18  esc update: 0 byte(s) of headroom before the settings page
01:21:19  esc update: erasing implicitly: each page-aligned write clears its own page (no erase command is sent)
01:21:37  esc update: settings page unchanged by the flash (read back and compared)
01:21:37  esc update: verifying the written image…
01:21:38  esc update ERROR: 4-way command 0x37 failed: D_GENERAL_ERROR
```

The file's name and its 27648-byte span from `0x8001000` are §1h's official
`AM32_GOOSKY_3S_F421_2.20.hex`; the `(2)` is a browser duplicate-download
suffix, not a different build. The log records no hash for the file itself,
which matters — see "does NOT establish" below. The backup id timestamps in UTC
while the console log is local: same second, three hours apart, so
`esc1-2026-08-04T22-21-18-394Z` is the 01:21:18 line and not a second backup.

The run ended in an error, and the flash still succeeded. Both halves of that
sentence matter, and the error is §5's second bug.

### The proof is a separate read three minutes later

An independent, read-only firmware read of the same ESC, on its own 4-way
session:

```
01:24:27  esc firmware: ESC 1: 27648 bytes from 0x1000 — sha256 b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380
01:24:28  esc firmware ERROR: MSP command 1 timed out after 1000ms
```

That hash is byte-identical to the pre-flash reading of BOTH ESCs (§1g), to the
region read either side of §4's probe, and to the application region of the
official v2.20 hex (§1h). After 27 erased and rewritten pages the ESC holds
exactly the official image, **confirmed by a read that knew nothing about the
flash** — different operation, different 4-way session, three minutes later —
rather than by the flash marking its own homework. That distinction is the
whole point of doing it this way; `verifyAm32` grading itself would have been a
weaker result even if it had run.

(The trailing MSP timeout is unexplained and is open question 6. It came after
the read had already completed, so it cost nothing here.)

### What this run establishes

- **The multi-page ascending write loop.** 27 pages, 108 blocks of 256 bytes,
  0x1000–0x7bff, in ~18 s (01:21:19 → 01:21:37). §4 wrote a single page.
- **Page `0x7800` has been written** — the page adjacent to the settings page,
  the one holding the name block at `0x7be0`. §4 lists it as untested because
  the probe could not use it. It is tested now, and `0x7c00` above it came back
  unchanged.
- **The implicit erase across a whole image, not one page.** No erase command
  is sent at all (see the first bug below — heliup used to send one, and it was
  pure downside). Each of the 27 page-aligned writes cleared its own page the
  way `save_flash_nolib` does, and the end state is correct across all 27.
- **The settings page survives a real flash.** §4 could only bound this by
  measuring `page_size` and arguing about alignment; this run read `0x7c00`
  before and after a full image and compared the bytes.
- **"0 bytes of headroom" is literal.** The plan said so and the flash landed
  on it: the last erase ends at `0x7bff`, one byte below the settings page.
  There is no margin, and there was never meant to be one.
- **The bootloader below `0x1000` is intact.** Three minutes later the ESC
  answered a fresh `DeviceInitFlash` and served a 27648-byte read, which an ESC
  with an erased bootloader cannot do.
- **A same-version reflash is a rehearsal with nothing to unwind.** Worth
  keeping as the standard first step on any new airframe: the backup, the plan,
  the erase, the write and the settings check all run for real, and the worst
  case restores to the state it started in.

### What this run does NOT establish

- **A same-version reflash cannot separate "wrote it correctly" from "wrote
  nothing" by hash alone.** The end state is identical either way. What the
  matching hash *does* exclude is any partial or corrupt write: programming is
  preceded by the page erase, so a page erased and not fully reprogrammed reads
  `0xFF` and changes the hash — all 27 pages were erased and correctly filled,
  or none was touched at all. Only the ACKs and the ~18 s of wall clock argue
  against the second, and neither is a measurement. **A version-CHANGING flash
  is what closes this**, and it is the next hardware step.
- **The same hole applies to identifying the file that was written.** The log
  records its name and span, not its hash. The post-flash hash matching the
  official build is consistent with "the operator supplied the official hex and
  heliup wrote it" and equally with "heliup left the official image alone".
- **`verifyAm32` has still never completed against a real ESC.** This run
  aborted inside it, and the confirming read is `readAm32Firmware` driven from
  the app. The two share the read addressing proven in §1h, but the verify call
  path — init, read, compare, report — has not run end to end on hardware.
- **Nothing here shows the ESC RUNS the firmware.** Every reading heliup takes
  comes out of the bootloader, and a bootloader read reports what is in flash,
  not that the application boots. No motor was spun.
- **No retry was exercised.** The log reports no failed 4-way command across
  the 108 writes, so the four-deep retry that exists precisely for this loop is
  still proven only against the mock and `tools/am32-model`.

### The pack was attested, not measured

```
01:21:00  esc update: the FC reports no battery present (it reads 0.08V) ...
01:21:02  esc update: pack state ATTESTED BY THE OPERATOR, not measured
```

heliup's rule is that a write must REFUSE TO START below `LOW_CELL_VOLTAGE`.
The FC's reading here was 0.08 V, which is not a low pack — it is no
measurement at all, and refusing on it would refuse every flash on an FC that
does not sense pack voltage. The run went ahead on an explicit operator
attestation, and the log says so in exactly those words so that the record can
never later be read as a measurement.

Keep the consequence in view rather than filing this as solved: the guard
exists so a pack cannot die mid-write, and an attestation is a promise, not a
reading. Whether the S2 Ultra's FC senses pack voltage at all is not answered
here.

### Two heliup bugs on the way, both now fixed

#### 5a. The explicit page erase — `4-way command 0x39 failed: D_GENERAL_ERROR`

An earlier attempt, at 01:10:31, aborted with
`4-way command 0x39 failed: D_GENERAL_ERROR` (recorded here as prose — the
verbatim line was not kept).

`0x39` is `DevicePageErase`. heliup sent one per planned page before writing.
It was wrong twice over, independently:

1. **On an ARM AM32 part the command erases nothing.** The bootloader checks
   the CRC, checks the address, ACKs and returns. The erase that matters
   happens inside `save_flash_nolib` when a write lands on a page-aligned
   address — which §4 measured on this silicon. So the command's only two
   possible outcomes were "no effect" and "abort the flash", and it took the
   second.
2. **Its parameter was encoded wrongly.** `serial_4way.c` documents the
   argument as `APageNumber`, and the FC scales it itself: `ADDR_H = page << 2`
   on ARM. heliup passed `address >> 8`. With a 1024-byte page an address is
   `page << 10`, so `address >> 8` is `page << 2` — already scaled — and the FC
   shifted it again, giving `page << 12`. Every erase heliup asked for was at
   **four times** the address it meant.

heliup no longer sends `0x39` at all, which disposes of both at once. The shape
of this is worth remembering: an erase command that could not succeed and could
not have helped is what stopped the first real flash.

#### 5b. The reset before the verify — `4-way command 0x37 failed: D_GENERAL_ERROR`

`0x37` is `DeviceInitFlash`, the bootloader handshake. `flashAm32` reset the
ESC after writing, and `verifyAm32` then opened with `DeviceInitFlash`.
Resetting is precisely what makes the ESC LEAVE its bootloader, and
verification is a bootloader conversation — the order was write → settings
check → reset → verify, which cannot work. It is now
**write → settings check → verify → reset**: the reset comes last because
everything after it is unreachable.

This one is worth dwelling on, because **no test caught it**. The AM32 mock
kept answering `DeviceInitFlash` after a reset, so mock and code agreed and the
suite confirmed the bug rather than finding it. When the mock was made faithful
— a reset ends the bootloader session — **nine existing tests failed, every one
of them having encoded the bug as expected behaviour.** A mock that mirrors the
implementation instead of the device tests nothing about the device.

The prose in `CLAUDE.md` had the order right the whole time: the post-flash
`resetDevice` is non-fatal "because by then the image is written and verified",
which is only true if the reset is last. The rule was written down and the code
did the opposite.

### Timings (ESC 1, 4-way over the FC)

| step | time |
| --- | --- |
| backup read, 27648 B (01:21:02 → 01:21:18) | 16 s (~1.7 kB/s) |
| erase + write, 108 blocks, incl. the settings read-back (01:21:19 → 01:21:37) | ~18 s (~1.5 kB/s) |
| whole update, image chosen → verify attempt (01:20:58 → 01:21:38) | 40 s |

**Writing costs about what reading costs** — 108 write commands in 18 s against
108 read commands in 16 s. Erase and program time is small next to the 4-way
link, so a progress display can treat write and verify as the same rate. With a
working verify (a further ~15 s read) a complete same-version update lands just
under a minute per ESC, slightly better than §4's 60–90 s estimate and still
nowhere near slow enough to need a progress redesign.

## §6 — the receiver bench script (written 2026-08-05, NOT YET RUN)

The ELRS side of M5 in the order it should actually happen. It exists because
the ESC side worked: §1 read before §4 wrote, §4 wrote one throwaway page
before §5 wrote an image, and every step was cheap enough that failing it cost
nothing. The receiver deserves the same ladder and has more at stake — **there
is one aircraft and one receiver, and a wrong move costs the bind, which is a
handset trip and a re-pair, not a solder station.**

Read this whole section before plugging anything in. The steps are ordered so
that everything reversible happens before anything that is not.

### 6a. Two things changed in the code first — read these before running

**`ELRS_BOOTLOADER_BAUD` was wrong and is now 420000** (was 115200). This alone
would have made §6.4 and everything after it fail, and the failure would have
looked like "the receiver did not enter its bootloader" rather than like a
wrong constant.

The whole ExpressLRS passthrough flash runs on ONE number:

- `src/python/build_env_setup.py`, the `espressif8266` +
  `_BETAFLIGHTPASSTHROUGH` branch: `UPLOAD_SPEED=420000`, and esptool is given
  `"-b", "$UPLOAD_SPEED"`.
- `src/python/BFinitPassthrough.py: init_passthrough()` passes that same
  `env['UPLOAD_SPEED']` to `bf_passthrough_init()` — which sends
  `serialpassthrough <index> <requestedBaudrate>` — and then to
  `reset_to_bootloader()`, which **opens the port at it** before writing the ROM
  training pattern and the CRSF reboot frame.
- `BFinitPassthrough.main()`'s own `--baud` default is 420000.

The only 115200 anywhere in that flow is `bf_passthrough_init()` opening the
**FC's CLI**, which on a USB CDC link the hardware ignores anyway. It is not a
directly-wired ESP's rate either — the `_UART` env in the same file uses 460800.
`elrsBootloader.test.ts` now pins `ELRS_BOOTLOADER_BAUD === ELRS_CRSF_BAUD` so
the two cannot be split apart by a later edit.

**The `prior_target_name` trailer is now written.** `appendElrsOptions` takes
`priorTargetName` and appends `BE EF CA FE` + the uppercased name + NUL after
the hardware layout, exactly as `UnifiedConfiguration.py: appendToFirmware()`
does. It matters on the WiFi route and not on this one, but it is in the same
image, so it is stated here: for the bench receiver
(`targets.json` @ `8c636b3c`, `betafpv.rx_2400.nano`) the value is
`BETAFPV_Nano_2400_RX`, written as `BETAFPV_NANO_2400_RX`.

### 6b. What must be true before the first write — the preconditions

Every one of these is checkable without touching the receiver. If any is
unknown, stop; the answer is cheaper to get than a lost bind.

1. **The bind phrase is written down, and heliup derives the UID the receiver
   is actually running.** This is the precondition, not a step. On this route
   heliup CANNOT check it: the ESP8285 ROM has no flash-read command
   (`read_flash_slow` raises `NotImplementedInROMError` outside ESP32), so a
   wrong phrase is written silently and discovered at the field.

   And it is not merely useless — it is destructive. `RxConfig::Load()` calls
   `CheckUpdateFlashedUid()` (`ExpressLRS/src/lib/CONFIG/config.cpp:901`), which
   writes the flashed UID into RX config storage whenever the options block
   carries one and the `flash-discriminator` has changed. heliup mints a fresh
   discriminator on every flash by design, so that test always fails and the
   flashed UID always wins. A wrong phrase replaces a working binding.

   **If the receiver was bound with the bind button rather than a phrase, no
   phrase can match it, and the right image carries no `uid` at all** — then
   `firmwareOptions.hasUID` is false, `CheckUpdateFlashedUid` returns
   immediately, and the stored bind survives. `prepareElrsImage` refuses to
   guess; build that image by calling `appendElrsOptions` directly.

   *The cheap way to settle this without a flash: put the receiver in WiFi mode
   and `GET http://10.0.0.1/config`. It returns `config.uid` — the live
   `UID[UID_LEN]`, `devWIFI.cpp` `copyArray(UID, UID_LEN, uid)` — and
   `settings.uidtype`, one of `Bound` / `Not Bound` / `Volatile` / `Loaned`.
   Compare it against `deriveElrsUid(phrase)` by eye. This costs no serial time
   and no replug and it is the ONLY way to be sure before writing.*

2. **An image exists, and heliup can say where it came from.** There is no
   `elrs` artifact in the manifest and there is not going to be one
   (`docs/firmware-acquisition.md` §3a, six reasons). For the bench, an
   operator-supplied `firmware.bin` from the Configurator or the web flasher is
   fine — record its sha256 in the log before anything else, and check with
   `findEspTargetNames(image)` that it declares `UNIFIED_ESP8285_2400_RX`.
   An image whose embedded target is not what the receiver reports is the wrong
   image, and that check is stronger than a hash pin.

3. **Serial RX preflight, read out of a `diff all` or with `get`.** These are
   the three conditions `BFinitPassthrough.bf_passthrough_init()` refuses to run
   without: `serialrx_provider` in {CRSF, ELRS}, `serialrx_inverted` OFF,
   `serialrx_halfduplex` in {OFF, AUTO}. heliup has no equivalent check
   (open question 4). Read them by hand before step 1.

4. **No flight battery, props off.** Unlike the ESC work this needs no pack —
   the receiver runs off the FC's 5 V, which USB supplies. Props off anyway.

5. **The handset is ON for §6.1 and can be OFF afterwards.** A receiver with no
   link drops into WiFi mode and stops speaking CRSF, which looks identical to
   no receiver at all.

### 6c. The ladder

Each rung is the cheapest experiment that can still fail informatively.
**Do not skip a rung because the one before it worked.**

| # | Step | Writes to the RX? | Costs | If it fails |
| --- | --- | --- | --- | --- |
| 1 | `scanElrsViaCli` — DEVICE_PING / DEVICE_INFO | no | 1 replug | §3's outcome table |
| 2 | `scanElrsViaCli` again, handset OFF | no | 1 replug | settles open question 1 |
| 3 | `GET /config` over WiFi | no | WiFi switch | settles the UID, §6b.1 |
| 4 | `probeElrsBootloader` | **no**, but the RX ends in its ROM loader | 1 replug + 1 RX power cycle | §6d |
| 5 | Re-run step 1 after the power cycle | no | 1 replug | proves the probe was reversible |
| 6 | `flashElrsReceiver` | **YES** | 1 replug + 1 RX power cycle — and the bind, if the phrase is wrong | §6e |

**1. `scanElrsViaCli`, handset on.** Already hardware-confirmed once
(`BFPV Nano 2G4RX 4.1.0`) — run it again anyway, because it is the only step
that proves the wiring and the UART are what they were, and it costs one
replug. Record the display name, the version, `heardTypes` and `frameCount`.

**2. The same scan with the handset OFF.** Free information nobody has: it
answers open question 1 in `docs/ui-rx-tx-design.md` §8 — whether an RX scan can
tell "bound but the handset is off" from "not bound". Record `heardTypes` both
times. If a bound-but-unlinked receiver emits nothing, then silence has two
causes and the `answered` bind evidence in §4.4 of that document is worth less
than it looks.

**3. WiFi mode and `GET /config`.** The receiver's own AP is `ExpressLRS RX` /
`expresslrs` at `10.0.0.1` (`options.cpp:20-24`). heliup cannot put it in WiFi
mode — `MSP_ELRS_SET_RX_WIFI_MODE` comes over the RF uplink from the TX module,
not over the wired CRSF endpoint — so this is a handset Lua action, or power the
RX with the handset off and wait out `wifi-on-interval`.

Read and write down, from the JSON: `config.uid`, `settings.uidtype`,
`settings.target`, `settings.product_name`, `settings.lua_name`,
`settings.version`, `settings.git-commit`. Then compare `config.uid` with
`deriveElrsUid(phrase)`.

*This step is what decides whether rung 6 may ever run.* If the UIDs disagree,
the phrase is wrong or the receiver is button-bound, and flashing a `uid` would
break the bind. It also settles open question 2 in `ui-rx-tx-design.md` §8 with
a real reading rather than a source-code inference.

**4. `probeElrsBootloader` — the first real test of the flash path.** This is
the §4-of-the-ESC-side step: everything a flash does except the writing.
Training sequence, CRSF reboot frame, target readback, SLIP `SYNC`, `READ_REG`
of the chip magic and the four efuse words, stop. The only ESP commands it
sends are `0x08` SYNC and `0x0a` READ_REG, and `elrsProbe.test.ts` asserts that
against the bytes that actually left the transport.

Run it as `probeElrsBootloader(transport, { onLog: console.log })`. Defaults are
right; do not pass a `baud`.

**Two consequences, both expected, neither a fault:**

- **The receiver ends up in its ROM bootloader and needs a POWER CYCLE.**
  `reset_into_bootloader()` is `ESP.rebootIntoUartDownloadMode()` on an
  ESP8285; UART download mode persists until the chip is reset and does not
  time out back into the firmware. The probe deliberately does not send
  `FLASH_END`, which is the one command that would reboot it, because that is a
  flash command. `powerCycleRequired` is true in every result, including the
  failures — heliup cannot tell "the frame was ignored" from "the frame worked
  and the ROM is quiet", so it assumes the receiver moved.
- **MSP does not come back.** Replug the FC.

**5. Re-run step 1.** After the power cycle the receiver should read exactly
what it read in step 1 — same name, same version. That is the proof the probe
was reversible, and it is the thing that earns the write in step 6. If the
receiver does not come back, STOP; nothing has been written, so it is in its
bootloader still, and another power cycle is the first thing to try.

**6. The flash.** Only with steps 1–5 green, the UID confirmed in step 3, and
the image identified in §6b.2. See §6e for what to record.

### 6d. What each probe outcome means

| What you see | What it means | What to do |
| --- | --- | --- |
| `no UART carries the serial-RX function` | The CLI's `serial` listing has no port with function bit 64, or `parseSerialRxPort` did not match it. Nothing was handed over; the probe `exit`s the CLI, so the FC reboots and comes back. | Read `serial` by hand. This is free to retry. |
| `receiver reports target UNIFIED_ESP8285_2400_RX` | **The CRSF reboot frame worked.** The running firmware printed its own target on the way down. This is the single most valuable line in the whole run — it means `elrsBootloaderFrame()` is right on hardware. | Note it. It should match what step 3 read as `settings.target`. |
| target line absent, but `synced: true` | Also fine. Upstream's own comment for this case is "Cannot detect RX target, blindly flashing!" — the readback is best-effort and the ROM loader is the next thing to speak either way. | Continue. |
| `synced: true, syncAttempts: 1` | The ROM answered first time. The training pattern did its job at 420000. | This is the result the section exists for. |
| `synced: true` after several attempts | Normal — esptool sends seven SYNCs per connect attempt across several attempts. Record the count; a consistently high number is a baud or timing signal, not a failure. | Continue, note the number. |
| `synced: false` | Either the receiver never left its firmware, or it did and the ROM is not being heard. **These look identical and are not.** | The CRSF frame is byte-pinned against upstream, so suspect (a) the baud — §6a — (b) half-duplex or inverted wiring, which upstream refuses to run on at all, (c) the training pattern order. Power-cycle the RX and re-run step 1: if the receiver comes back reading normally, the frame was ignored; if it does not answer CRSF, it IS in its bootloader and the ROM is what heliup cannot hear. |
| `chipMagic` = `0xfff0c101` | An ESP8266-family part, as an ELRS receiver should be. | Continue. |
| `chipMagic` anything else | **Not an ESP8266/8285.** Every constant in heliup's ELRS flash path assumes an ESP8285 — the erase-size workaround, the 1 MB layout, the ROM's inability to read flash. | STOP. Do not flash. Record the magic. |
| `chipDescription` = `ESP8285N08` / `H08` / `N16` / `H16` | The efuse decode worked. `N08` is the 1 MB part these receivers use. | Note it beside the MAC. |
| `chipDescription` = `ESP8266EX` | External flash, not an ESP8285. Same conclusion as a wrong magic. | STOP. |
| `mac` present | A stable hardware identity for this receiver, which heliup otherwise does not have. Write it in the log; it is the only thing that would let a future heliup tell two receivers apart. | Note it. |
| `synced: true` then an error on a register read | The link works and the ROM is there; READ_REG did not answer. A real finding, not a crash — heliup returns it rather than throwing. | Note it, power-cycle, and do not proceed to §6.6 on this run. |

### 6e. The flash, and what to record

Only after §6c steps 1–5. This has never run, on this hardware or any other.

Before: record the image's sha256, `findEspTargetNames(image)`, the phrase, the
derived UID, the `config.uid` read in step 3, and the fresh
`flash-discriminator` heliup is about to mint. All of it, before the write,
because the ROM cannot read any of it back afterwards.

Then, from the run:

- Did `FLASH_BEGIN` succeed at offset 0 with a 1024-byte block size?
  (`ESP_FLASH_WRITE_SIZE` is `0x400` — the ROM loader's size; the stub's 0x4000
  is not in play because heliup never uploads a stub.)
- The **erase size** heliup asked for versus the image size. These are not the
  same number and must not be: `flashBegin` sends `esp8266EraseSize(offset,
  size)`, the workaround from `esptool/targets/esp8266.py:
  ESP8266ROM.get_erase_size()`. Sending the raw size is the stub's behaviour and
  on a receiver the surplus erase runs past the application partition into
  LittleFS, which is where `/options.json` lives. Log both numbers.
- Wall-clock time and bytes/second. If it is painfully slow the answer is the
  esptool stub loader, which is deliberately out of scope.
- Whether the receiver **rebinds** afterwards. This is the only thing that
  matters and no reading heliup takes can substitute for it: like the ESC
  bootloader, everything the ROM reports is about flash contents, not about
  whether the application runs.

Afterwards, in order: power-cycle the receiver, replug the FC, re-run §6c step
1 and check the version changed, then step 3 and check `config.uid` is what
heliup wrote.

### 6f. What this route still cannot do, and what would fix it

- **It cannot check the bind before writing.** That is a property of the
  ESP8285 ROM, not of heliup, and it is the whole reason
  `docs/ui-rx-tx-design.md` §4.2 makes the WiFi route primary. Uploading
  esptool's stub loader would give heliup a flash read and close this; it is
  real work and nobody has started it.
- **It costs a replug per operation that touches the FC** — five for the ladder
  above (rungs 1, 2, 4, 5 and 6; rung 3 is WiFi and costs none), plus one
  receiver power cycle after rung 4.
  `serialPassthrough` is a `while (1)` byte pump with no exit. There IS a fix,
  and it is one identifier in rotorflight's `cli.c`: see
  `docs/upstream-proposals.md` RF-1. Until that lands, budget the replugs.
- **It needs a CLI descent for anything the receiver has to answer**, because
  MSP passthrough cannot hear a CRSF receiver at all. `docs/upstream-proposals.md`
  RF-2 is the fix; RF-2 and RF-1 together would reduce the whole ladder to one
  connection.

---

## §7 — the version change, and the proof that it RUNS (2026-08-05, Goosky S2 Ultra)

**This is the run §5 said had to happen next, and it closes the two biggest
open questions on the ESC path.**

§5 flashed the official AM32 v2.20 image onto an ESC that was already running
v2.20. It proved the write mechanism — 27 pages, 108 blocks, an independent
read three minutes later hashing byte-identical — but it could not prove the
write had *changed* anything, because a same-version reflash cannot distinguish
a correct rewrite from no write at all by hash alone.

This run flashed **2.20 → 2.19 on ESC 1, the motorised tail**, and then power
cycled.

### What was written

```
esc update: AM32_GOOSKY_3S_F421_2.19.hex — 27648 bytes from 0x8001000
esc update: image start 0x8001000 matches the application start
esc update: backup stored as esc1-2026-08-05T13-16-31-938Z
esc update: backup taken: 27648 bytes from 0x1000
esc update: MCU STM32F051, application starts at 0x1000
esc update: erase 27 page(s) of 1024 bytes: 0x1000–0x7bff
esc update: write 27648 bytes in 108 block(s) of 256
esc update: NOT touched: bootloader below 0x1000, settings page at 0x7c00
esc update: rewritten from the image: name block at 0x7be0
esc update: 0 byte(s) of headroom before the settings page
esc update: erasing implicitly: each page-aligned write clears its own page
esc update: settings page unchanged by the flash (read back and compared)
esc update: verified: the ESC holds exactly the image that was written
```

Write to verify: **16:16:31 → 16:17:20, about 49 s.**

`0 byte(s) of headroom` is `planAm32Flash`'s arithmetic confirmed on silicon:
the official image fills the application region so exactly that its final page
erase ends at `0x7bff`, one byte below the settings page. There is no margin,
and this is why the plan is computed before anything is erased.

### The proof, and why it needed a power cycle

**After a full power cycle (pack AND USB — the FC runs on either), ESC 1 reads
`GOOSKY_3S_F421 2.19`.** ESC 0, untouched, still reads 2.20.

That reading is the whole point, and it is worth being precise about why:

- heliup reads an ESC's version from `MAIN_REVISION`/`SUB_REVISION` in the
  **settings page**, at `0x7c00`.
- The flash **never writes that page** — the log line
  `settings page unchanged by the flash (read back and compared)` is a
  read-back comparison proving it did not.
- So immediately after the flash, and for as long as the ESC stays in its
  bootloader, it still reports **2.20**. That is expected and is NOT a failed
  flash.
- The version only becomes 2.19 when the **freshly flashed application boots
  and stamps its own version into the settings page.**

Every other reading heliup takes comes out of the bootloader, which reports
what is in flash — not that the code runs. This is the only reading in the
entire ESC path that can distinguish "the right bytes are present" from "the
firmware is alive", and it is the first time it has been obtained.

### What this run establishes

1. **A flash that changes version works end to end.** (§5 could not show this.)
2. **A flashed ESC actually RUNS.** Previously unprovable by construction.
3. **`verifyAm32` passes on its own call path** — in §5b the run that proved
   the write aborted *inside* verify, so verify itself had never returned true
   against real silicon. It has now.
4. **The settings survive a full application rewrite.** Motor direction and
   timing are in that page; a silent change there is a crash on a tail motor.
5. **Mixed versions across ESCs are detected and reported** rather than one
   silently winning — main on 2.20, tail on 2.19.

### What it still does NOT establish

- **The rollback.** The backup `esc1-2026-08-05T13-16-31-938Z` (27648 bytes
  from `0x1000`) exists and is byte-exact, but restoring it has never been run
  on hardware. It is now the cheapest remaining test and it has a known-good
  target: putting the tail back on 2.20 to match the main.
- **The retry path against real dropped frames.** The handset was powered off
  for this run, deliberately, so nothing exercised the backoff.
- **That the tail motor spins correctly.** Firmware booting is not the same as
  the aircraft flying; the settings page was unchanged, but that is an argument,
  not a test flight.

### The pack was attested, not measured — and now we know why

```
esc update: using the pack reading taken 39s ago (0.04V over 0S)
esc update: the FC reports no battery present (it reads 0.04V)
esc update: pack state ATTESTED BY THE OPERATOR, not measured
```

`MSP_BATTERY_STATE` reports **0.04 V** on this aircraft while ESC telemetry
reports **11.28 V**. The FC's own vbat input is not fed at all — this is not a
reading that needs time to settle, and it never settles. `explainPackSensing`
said it would ("this usually settles on its own — rescan in a moment") and was
corrected in the same commit as this section.

### Three heliup bugs found getting here

1. **The battery gate was UNPASSABLE.** The ESC scan sampled the pack, stored
   it on the `AircraftSession`, then re-detected to prove the FC took the MSP
   link back — and that re-detect began a fresh session, destroying the reading
   the scan had just taken. Every ESC write was refused with "no battery
   reading was taken before passthrough" seconds after a scan that took one.
   No test caught it: every test called `begin` once.
2. **A pack reading that says "no pack" was logged as nothing at all.** The
   scan logged the battery only when `cellCount > 0`, so on this aircraft it
   took a reading, stored it, and said nothing — making "no reading was taken"
   and "a reading was taken and there is no pack" indistinguishable in the log.
   They need opposite fixes. This is why bug 1 took three bench attempts.
3. **The operator was running `main`, not the working branch**, so two of those
   attempts tested code that did not contain the fix. The build stamp in the
   footer exists precisely to catch this and was not checked.

Bugs 2 and 3 are the same lesson from different directions: the bench can only
report what the tool makes visible.

---

## §8 — the two open questions closed, from a terminal (2026-08-07 evening)

§7 left exactly two things unproven: the ROLLBACK ("the cheapest remaining
test, and it is set up") and `restoreAm32Settings`, which had "never run on
hardware". Both ran tonight, on the same Goosky S2 Ultra, through
`heliup esc` — the CLI driving the same `@heliup/flows` engine the browser
does, over the terminal's own libusb/serialport host. Handset off, pack in,
blades off.

### What was found on the aircraft, not what was expected

§7 recorded the tail left on 2.19. The scan found **both ESCs on 2.20** — the
tail had been put back by some route not recorded here. So the ladder was run
forwards rather than resumed: 2.20 → 2.19 on ESC 1, power cycle, then the
rollback proper.

### The write, the boot, and the rollback

**Update ESC 1 → 2.19** (`AM32_GOOSKY_3S_F421_2.19.hex`): pack sampled at the
last MSP moment (11.35 V, 3.78 V/cell), a 27,648-byte backup taken and stored
BEFORE the first erase, 27 pages erased implicitly, 108 blocks written,
settings page read back unchanged, image verified in-session, reset last.
Power cycle → rescan: **ESC 1 reports 2.19**. The application booted and
stamped its own version; the bootloader could not have.

**Rollback — `heliup esc restore`, the path that had never run.** The byte-exact
2.20 backup was written back through the ORDINARY update path: same battery
gate, same plan in front of a human, and a fresh backup of the 2.19 that was
about to be overwritten. Verified in-session, reset sent. Power cycle →
rescan: **ESC 1 reports 2.20, matching ESC 0.** So a heliup backup does not
merely land byte-exact — the firmware it restores BOOTS. That is the whole
question the byte-exact backup existed to answer, and the aircraft ended the
session in sync and flyable.

**heliup's 27 KB read reproduces the upstream artifact exactly.** The backup
taken before the 2.19 flash hashes `b4a7457b28df19fc…`, and the official
`AM32_GOOSKY_3S_F421_2.20.hex` release, flattened over the same
0x1000–0x7bff window, hashes the same. An independent check of the read path
that costs nothing and was free evidence sitting in the backup store.

### §3d — the settings page, on its own

`heliup esc restore … --settings` against the page captured at 20:14:27:
**`bytes written 0`, `read back matched`** — the ESC already held exactly
those bytes. That page was captured before the 2.19 flash, and survives TWO
full application flashes and two power cycles byte-identical. It is a stronger
statement than §5's in-session `settingsIntact` check, because it compares
against a copy taken beforehand and stored off the aircraft rather than
against a read taken moments earlier in the same session.

The flow also asks NOTHING when nothing differs: it reads the page, compares,
and returns. The confirmation it would otherwise show counts the differing
bytes. **Still unproven: the settings-page WRITE itself** (`bytesWritten > 0`)
— the no-op is the outcome the bench produced, and the runbook anticipated
both.

### Three heliup defects found by looking at the output

1. **A BACKUP WAS LABELLED WITH THE VERSION THAT REPLACED IT.** The record took
   the version of the image being WRITTEN, so a byte-exact copy of 2.20 was
   stored as `version: "2.19"`. A backup is chosen BY VERSION when something
   has gone wrong, and back-to-back flashes make every label name its own
   successor — the two backups in the bench store are both labelled 2.19 while
   holding different firmware. Fixed: the version now comes from the settings
   page the backup itself captured, since only a running application stamps
   that page. **Records written before the fix keep their wrong labels.**
2. **A restore printed no progress at all.** The byte counter was written
   inline at `esc update`'s call site and `esc restore`'s did not have one, so
   a 27 KB restore ran ~40 seconds in silence — on the path somebody runs when
   a write has already gone wrong, and where the temptation to pull the pack is
   highest. One reporter, both call sites.
3. **The write transcript repeated itself three times over** — the six-line
   flash plan logged AND shown in the confirmation, the pack reported on two
   consecutive lines both carrying the voltage, the backup on two more. Plus
   whole sentences inside value cells. Tidied; the app's own rules (a row never
   carries prose; mechanism belongs to the dialog that needs it) now hold in
   the terminal too.

None of the three was visible to a test. All three were found by a human
reading forty lines of output.

### §8 — Replug-Free ELRS Receiver Scan & DTR Passthrough Exit (2026-08-08 Bench Test)

- **Firmware Flashed**: Rotorflight 4.6.0 (`Aug 8 2026 01:25:58`, SHA-256 `583038e273fd…`) with **only RF-1** (unconditional VCP DTR exit in `cli.c`). All unproven patches were reverted.
- **ELRS Receiver Scan (`heliup scan rx`)**: Connected over CLI serial passthrough on UART0 (`FUNCTION_RX_SERIAL`), sent CRSF `DEVICE_PING` (0x28), received `DEVICE_INFO` (0x29). Note: `rxCallback` clearing was verified to already exist in upstream Rotorflight `cli.c`.
- **Hardware Identified**: `BFPV Nano 2G4RX 4.1.0` (recorded into aircraft registry journal).
- **Replug-Free Passthrough Exit**: `scan rx` closed the port, dropping DTR on USB VCP. RF-1 (`ports[1].port` VCP DTR callback) caught the DTR drop and triggered `systemResetHard()`. The FC rebooted immediately.
- **Post-Scan MSP Detection (`heliup detect`)**: `heliup detect` ran 2 seconds later **without any physical USB or battery unplug**, successfully connecting over MSP and reporting the full aircraft state (`Rotorflight 4.6.0 · AM32 2.20 · ExpressLRS 4.1.0`).

### §9 — Reversion of Unproven Patches & Final Clean Firmware State (2026-08-08 Bench Test)

- **RF-1 (Kept)**: USB VCP DTR registration bug fix in `cli.c` (`ports[0]` → `ports[1]`). Fully proven on hardware; enables replug-free CLI passthrough exit.
- **RF-2 (Reverted)**: Verified to already be part of upstream Rotorflight `cli.c` (`(*port)->rxCallback = NULL`).
- **RF-3 (Reverted)**: Reverted from `serial_4way.c` (unproven on hardware).
- **`serialPassthroughActive` (Reverted)**: Reverted from `serial.h`, `serial.c`, and `msp.c` after bench testing proved CLI mode structurally requires a hard reboot (`systemResetHard()`) to restore MSP flight operations.

