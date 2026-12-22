# M1 hardware validation checklist

> **Status: PASSED** on 2026-08-04 against a Goosky S2 Ultra (factory
> firmware). Results and follow-up fixes below; the raw payloads live on as
> regression fixtures in `packages/core/src/msp/client.test.ts`.

The MSP and CLI code paths were self-consistent and mock-validated only
until this pass pinned the byte-level assumptions against real hardware.
Kept for re-use when new boards or firmware eras appear; the flow is ~15
minutes with the FC on USB and a Chromium browser; no props installed.

## Setup

Open the hosted app (<https://hoverup.github.io/heliup/>) — or run it
locally:

```sh
pnpm install
pnpm run build                      # app imports @heliup/core from dist/
pnpm --filter @heliup/app run dev   # then open the printed localhost URL
```

Click **Connect flight controller**, pick the FC's serial port, and the app
runs the detect flow. The **Raw MSP payloads** panel shows the exact bytes
each assumption below is about. Then click **Capture snapshot** once to
exercise the CLI path (this reboots the FC at the end — expected).

## Assumptions verified

### 1. `MSP_UID` (160) word order — CONFIRMED

`readFcIdentity` renders the STM32 96-bit UID as three little-endian 32-bit
words, in payload order.

- [x] Raw payload is exactly 12 bytes.
- [x] Identical across two connect cycles; re-detect matched the same
      registry aircraft (dedupe works).
- [x] Cross-check: the `diff all` dump's own `mcu_id` line — the firmware's
      canonical rendering — matches our string byte for byte
      (`001000aa1111222200040a01`). No DFU cross-check needed.

### 2. `MSP_BOARD_INFO` (4) layout — MAPPED, parser extended

- [x] First 4 bytes are an ASCII identifier — but it's the generic MCU
      target (`S405`), not a board-specific code. The useful name lives
      deeper in the payload.
- [x] Full 84-byte layout mapped, with field names confirmed by the
      matching CLI dump lines:
      `ident[4]` `hwRev:u16` `fcType:u8` `capabilities:u8`, then
      length-prefixed `targetName` (`STM32F405`), `board_name`
      (`GOOSKY_F4MINI`), `board_design` (`RTFL`), `manufacturer_id`
      (`GSKY`), then `signature[32]` (zeros here, matching the dump's empty
      `signature` line), `mcuTypeId:u8`=F40X, `configState:u8`,
      `gyroRateHz:u16`=4000, `problems:u32`, `spi:u8`, `i2c:u8`.
      → `parseBoardInfo` now reads this; **`board_name` is the flash-target
      key** (`Aircraft.hardwareTarget`).

### 3. `MSP_FC_VERSION` (3) semantics — CONFIRMED; our assumption inverted

- [x] FC_VERSION (`04 05 01` → 4.5.1) agrees with the `# version` header in
      the captured dump and with BUILD_INFO's version string. The field
      faithfully reports the firmware's **self-declared** version and the
      parsing is correct.
- [x] The wrong assumption was OURS: Rotorflight FIRMWARE versions on its
      own **4.x line** (4.5.1 here; 4.6 current, community-confirmed across
      multiple boards), while the **2.x numbers (2.2, 2.3) belong to the
      Configurator/suite generation**. The seed manifest had pinned a
      Configurator-style "2.2.1" as the rotorflight version — wrong line.
      The baseline now pins firmware versions (`4.5.x` / `4.5.1`), which makes
      the S2 Ultra factory firmware evaluate as OK against `rf-2.2-stable`.
      (An earlier read of this data as a "Goosky vendor version namespace"
      was wrong and is retracted.)
- [x] `MSP_API_VERSION` = `00 0c 08` → 12.8 (Rotorflight numbering).
- [x] `MSP_FC_VARIANT` = `RTFL`.
- [x] `MSP_BUILD_INFO` answers on real firmware (mock previously rejected
      it): `date[11] time[8] gitRev[7]` + length-prefixed version —
      `Jul 25 2025 / 06:36:57 / e69823a / "4.5.1"`. Parsed by
      `parseBuildInfo`; the mock now answers it too.

### 4. CLI behaviour — CONFIRMED

- [x] Enter with `#`, capture `diff all` (~9 KB, full of `# ` comment lines
      — the settle-window prompt detection held), snapshot saved.
- [x] `exit` reboots the FC; the port drops and re-enumerates; reconnect +
      re-detect found the same aircraft.
- [ ] Exact banner text was not recorded (entry worked, so the
      banner-ends-in-prompt assumption holds). Capture it opportunistically
      next session — cosmetic only.

## Captured ground truth (Goosky S2 Ultra, 2026-08-04)

```
firmware:  # Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8
board:     board_name GOOSKY_F4MINI · board_design RTFL · manufacturer_id GSKY
mcu_id:    001000aa1111222200040a01
model:     name = S2 Ultra (official tune: gov_headspeed 4400/5100/5500)

MSP_API_VERSION (1)   3 B   00 0c 08
MSP_FC_VARIANT  (2)   4 B   52 54 46 4c                                  "RTFL"
MSP_FC_VERSION  (3)   3 B   04 05 01                                     4.5.1
MSP_BOARD_INFO  (4)  84 B   53 34 30 35 … (full bytes in client.test.ts)
MSP_BUILD_INFO  (5)  32 B   4a 75 6c … (date/time/rev + "4.5.1")
MSP_UID       (160)  12 B   aa 00 10 00 22 22 11 11 01 0a 04 00
```

## Follow-ups spawned by this pass

- Add the current-generation baseline (Configurator 2.3 / firmware 4.6.x) once
  the exact known-good pins are confirmed — needs the precise 4.6.x patch
  version and the matching lua-suite 2.3.x version.
- Parse `board_name` / `mcu_id` out of captured dumps to cross-validate
  identity automatically on every snapshot.
