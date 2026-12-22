---
name: Hardware Verification Report
about: Submit a bench verification report for an airframe, FC, ESC, ELRS receiver, or radio
title: "[HW Verify] <Airframe / Target>"
labels: ["hardware-verification"]
assignees: []
---

> **SECURITY WARNING — NEVER paste your ExpressLRS bind phrase** (or any Wi-Fi password, secret, or personal token) anywhere in this issue, in command output, or in attached logs. Redact it before submitting.

## Hardware

- **Airframe / heli:** (e.g. Goosky S2 Ultra, OMP M2, etc.)
- **Flight controller / MCU target:** (e.g. `GOOSKY_F4MINI` / `STM32F405`)
- **ESC target & version:** (e.g. `GOOSKY_3S_F421` 2.20 → 2.22)
- **ELRS receiver & regulatory domain:** (e.g. `BFPV Nano 2G4RX`, FCC / LBT)
- **Radio & EdgeTX version:** (e.g. RadioMaster TX16S, EdgeTX 2.11)
- **Host OS & interface:** (e.g. macOS / Linux / Windows; CLI or Chromium web app)
- **Baseline / channel tested:** (e.g. `rf-2.2-stable`, `rf-2.3`, `rf-2.3.1`)

## Discovery Output

Paste the redacted output of:

### `heliup detect`

```text

```

### `heliup scan esc`

```text

```

### `heliup scan rx`

```text

```

## Verification Checklist

- [ ] **Backup** — snapshot / ESC backup completed before any write
- [ ] **Flash** — update completed without error and read-back verified
- [ ] **Reboot** — FC / ESC / RX rebooted cleanly and re-enumerated
- [ ] **Settings** — CLI diff / ESC settings / RX bind intact after reboot
- [ ] **Spool-up (blades off first)** — motor direction, soft start, and motor-off coast/brake behaved as expected

## Notes & Anomalies

Describe any unexpected behavior, power-cycle requirements, error messages, or exit codes encountered.
