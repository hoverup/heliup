<!-- SPDX-License-Identifier: GPL-3.0-only -->
# Running heliup's ESC flash against AM32's own code

heliup writes to an ESC through the 4-way interface, and until now everything
it believed about what that does to flash came from reading AM32's source. This
runs the two against each other instead.

`model.c` is a model of an STM32F051's flash: 64 KB mapped where the MCU maps
it, plus a FLASH peripheral. **`eeprom_real.c` is AM32's own
`Mcu/f051/Src/eeprom.c`, unmodified** apart from its `#include` line — `run.sh`
fetches it and refuses to continue if it differs by anything else. The op
stream comes from heliup's real `flashAm32`, driven against a recording client,
so nothing about the addressing is reimplemented here.

```sh
./run.sh
```

## What the model has to get right

The peripheral is **synchronous with the CPU**. A polling thread was tried
first and observed *zero* erases: the window in which `FLASH_CR_STRT` is set
lasts a few nanoseconds, and the real code sets it and clears it either side of
a busy-wait that a model must actually satisfy.

So the register page is mapped read-only and every write traps. `SIGSEGV`
unprotects the page and sets the x86 trap flag; one instruction executes;
`SIGTRAP` re-protects and runs the controller. No instruction decoding, and the
erase is complete before the code under test reads `BSY` — which is the
behaviour the silicon has.

Erases are **observed, not asserted**: flash is pre-filled with a marker, so a
byte reading `0xFF` that was never written was erased by the code under test.

Programming is **AND-only**, as NOR flash is: a program cycle clears bits and
never sets them, which is the entire reason an erase exists. The flash region
traps writes through the same mechanism as the register page, and the trap
applies `new &= old` using the faulting address from `si_addr` — no decoding.
Modelling it as plain assignment (as this did at first) left one thing
untestable, and it is the thing the retry rests on: whether reissuing a write
over cells that already hold that data is harmless.

## Two harnesses

`emit-ops.mjs` records heliup's write stream and replays it — **writes only**.
`roundtrip.mjs` wires heliup's `FourWayClient` to the model as a live device,
so its reads go through AM32's `read_flash_bin` and its writes through
`save_flash_nolib`. That second one is what puts the backup, the settings check
and `verifyAm32` under test, because each is reading what the real routine
actually left in flash.

The round trip runs heliup's real `updateEscFirmware` — the whole safety
sequence, not a reduced version of it.

## What it showed

| case | result |
| --- | --- |
| heliup, 27648 B (the official image size) | 27 erases, `0x1000..0x7bff`, bootloader and settings page byte-identical |
| heliup, 27904 B | refused, naming motor direction / timing / bidirectional mode |
| heliup **before** `planAm32Flash`, 27904 B | 28 erases, reaches `0x7fff` — **settings page destroyed** |
| write below `APPLICATION_ADDRESS` | rejected by the ESC's own `checkAddressWritable` |
| full round trip, 27648 B | 544 reads / 108 writes / 27 erases: backup matches the pre-state, flash matches the image, `verifyAm32` agrees, settings survived |
| round trip with a dropped write | caught by heliup's `verifyAm32` |
| round trip with one flipped byte | caught by heliup's `verifyAm32` — note `save_flash_nolib`'s own memcmp does **not** catch this, since it compares against the corrupted buffer it was handed |
| round trip with write 2 (mid-page) reissued | identical outcome — the retry reprograms cells in place and AM32's memcmp still passes |
| round trip with write 5 (page-aligned) reissued | identical outcome — the retry re-erases the page and rewrites it |
| `0xFF` written over programmed cells, mid-page | nothing changes, and AM32 returns false so the ESC BAD_ACKs |
| `0xFF` written at a page-aligned address | the whole 1024-byte page reads `0xFF`, with no erase command sent |

The last four are what makes heliup's retry safe to rely on. It reissues every
4-way command in a flash up to four times, so a lost ACK means AM32's own
routine runs a second time over cells it has already programmed — and whether
that is harmless is a question about the silicon, not about heliup. The two
`0xFF` rows are the same pair of behaviours the probe measured on a real S2
Ultra ESC on 2026-08-04, so the model and the hardware now agree on them.

The third row is the bug the erase bound was added for, executed rather than
argued. The fourth is worth noting for a different reason: that guard is on the
*device*, so reaching the bootloader takes two independent failures.

## Limits

- Only the F051 flash routine is modelled. The NXP part has an 8 KB sector and
  a different `save_flash_nolib`.
- This models the ESC. The FC's 4-way translation between heliup's frames and
  the ESC bootloader protocol is not in the loop, and neither is the bit-banged
  signal wire. The harness raises confidence in addressing, bounds and the
  read/write round trip — not in the link.
