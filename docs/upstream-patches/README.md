<!-- SPDX-License-Identifier: GPL-3.0-only -->
# Upstream patches — written, verified, NOT built

The three changes argued for in `docs/upstream-proposals.md`, written against
**`hoverup/rotorflight-firmware` at `b92aac0`** (master, 2026-08-05).

```sh
git clone https://github.com/hoverup/rotorflight-firmware && cd rotorflight-firmware
git apply /path/to/rf-1-2-3-combined.patch
```

Each applies cleanly on its own, and all three apply together.

| patch | file | one line summary |
| --- | --- | --- |
| RF-1 | `cli.c` | DTR exit registered on the bridged UART, which cannot deliver it |
| RF-2 | `msp.c` | MSP passthrough never clears the driver's rx callback, so it cannot hear a CRSF receiver |
| RF-3 | `serial_4way.c` | 4-way over telemetry calls `esc4wayProcess(NULL)` with the motors already disabled |

## Every claim was checked against the source, not from memory

| claim | verified at |
| --- | --- |
| RF-1: callback registered on `ports[0]` | `cli.c:1634` |
| RF-1: the guard has just established `ports[1]` is the USB VCP | `cli.c:1628` |
| RF-1: the UART driver supplies no callback | `serial_uart.c:303` — `.setCtrlLineStateCb = NULL` |
| RF-1: so the setter silently does nothing | `serial.c:96` |
| RF-2: the CLI route clears `rxCallback` | `cli.c:1607-1608` |
| RF-2: the MSP route does not | `msp.c:275-281` |
| RF-3: telemetry passes NULL | `telemetry/msp_shared.c:157` |
| RF-3: it is stored unchecked | `serial_4way.c:647` — `port = mspPort;` |
| RF-3: and dereferenced | `serial_4way.c:395` — `serialRxBytesWaiting(port)` |
| RF-3: `esc4wayInit()` disables the motors first | `serial_4way.c:155` — `motorDisable()` |
| RF-3: only `esc4wayRelease()` re-enables them | `serial_4way.c:169` — `motorEnable()` |

RF-3 is why the guard **releases** rather than just returning. By the time the
post-process function runs, `MSP_PASSTHROUGH_ESC_4WAY` has already called
`esc4wayInit()`, which ends in `motorDisable()`. Returning early without
`esc4wayRelease()` would swap an undefined indirect call for an aircraft whose
motors stay disabled with nothing left to re-enable them.

## They compile and link — 2026-08-05

`arm-none-eabi-gcc` turned out to be available after all, so "never compiled" is
no longer true.

```
TARGET=STM32F405, all three patches applied
  -> obj/rotorflight_4.6.0_STM32F405.hex        links clean, FLASH1 53.05%
```

**The control matters more than the build.** The same target was built twice
with identical flags, once with the patches and once from a pristine tree:

| tree | text | delta |
| --- | --- | --- |
| pristine `b92aac0` | 526166 | — |
| all three patches | 526226 | **+60 B** |

Both build. So the build succeeding is attributable to the patches being sound
rather than to the flags, and +60 bytes is the right order for three small
guards — a one-identifier change that costs nothing, a NULL check and an
assignment, and a NULL check with a call and a return. Nothing else moved.

### Two honesty notes about that build

**The toolchain is not the one upstream pins.** `make/tools.mk` wants gcc
9.3.1; what is installed here is 13.2.1, and `make arm_sdk_install` cannot
fetch the pinned one (the egress proxy returns 403 for the ARM download). The
build therefore ran with `GCC_REQUIRED_VERSION` overridden and four
`-Wno-error=` flags for diagnostics gcc 13 added and gcc 9.3 did not have:
`enum-int-mismatch`, `array-bounds`, `stringop-overflow`, `dangling-pointer`.

Every one of those fires in code these patches do not touch —
`drivers/flash.c`, the DMA descriptor table — and the pristine tree needs the
same flags to build at all under gcc 13. None of them can mask anything in
`cli.c`, `msp.c` or `serial_4way.c`, because none of those three changes
involves an enum, an array bound, a string operation or a pointer lifetime.

**A hex built this way is not flight firmware.** Different compiler, different
optimiser, different libc. It is evidence the patches are well-formed C that
links into a complete image, and nothing more.

## What still has NOT been done

**Not flashed, and not run.**

RF-3 is still the one to watch on hardware. Compiling proves the early return
is well-formed; it says nothing about whether releasing there is right. The
`esc4wayRelease()` call is a behaviour change on a path nobody currently
reaches without crashing, so there is no existing behaviour to regress against
— only reasoning, and a bench.

They were not pushed to the fork either. The git proxy serves public reads but
refuses a push credential for a repository outside the session's authorised
set, and `add_repo` returns `MCP error -32003: requires approval` from the
session's own permission gate before any call reaches GitHub.
