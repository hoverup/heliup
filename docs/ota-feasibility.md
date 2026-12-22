# Could heliup work over the air?

The question, from the project owner on 2026-08-05: **could the flight
controller support OTA programming — of itself, of the ELRS receiver, and of the
ESCs?**

This is a feasibility study, not a plan and not a decision. Nothing in it is
implemented and nothing in `packages/` was changed to write it. It does not
reopen the USB-only decision for the receiver
(`firmware-acquisition.md` §3c) — it asks the separate question of whether a
wireless path exists at all, and what it would cost.

Everything below is read from a source named with a line number, or marked as
unverified. Where a claim rests on a document this environment could not fetch,
it says so in the sentence that makes the claim, not in a footnote.

## Sources pinned

| tree | ref | resolved |
| --- | --- | --- |
| `rotorflight/rotorflight-firmware` | `master` | `b92aac00447be724078eb4c2c95619c8faa7e4bf` |
| `rotorflight/rotorflight-targets` | `master` | read 2026-08-05 |
| `rotorflight/rotorflight-docs` | `master` | read 2026-08-05 |
| `rotorflight/rotorflight-lua-scripts` | — | `34e67b17805ac3ab4e179697b9a48c50d99b128b` |
| `ExpressLRS/ExpressLRS` | `4.1.0` | `a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6` |
| `EdgeTX/edgetx` | `main` | `992096f4c9d75f89e29bf67d82caa95ce0482157` |
| `betaflight/betaflight-configurator` | `master` | `ea04576` |
| `florisla/stm32loader` | `master` | read 2026-08-05 |

**Could not be fetched.** `st.com` is refused by this sandbox's egress policy
(403 to CONNECT), as are three mirrors of the same PDFs. So **AN2606** (which
device's system bootloader listens on which peripheral and which pin) and
**AN3155** (the USART bootloader protocol) were never read here. Everything this
document says about the ROM bootloader's *protocol* is instead taken from two
independent implementations of it that were read (`stm32loader`,
`betaflight-configurator`). Everything it says about the ROM bootloader's *pin
assignments* is recalled, not verified, and is flagged at each use.

---

## Verdict in one table

| | Flash it over the air? | Why |
| --- | --- | --- |
| **Flight controller** | **No, and not by fixing anything.** | Entering the bootloader stops the FC's firmware before `main()`, which destroys any bridge the FC itself was providing. The ROM that takes over speaks a protocol heliup does not implement, on pins the receiver is not wired to, with a UART framing (8E1) that no ELRS serial mode can produce (all `SERIAL_8N1`). |
| **ESC** | **No — and the naive attempt takes the flight controller down.** | 4-way is a raw byte protocol that takes over a `serialPort_t`. Over CRSF telemetry the FC passes `NULL` as that port, after having already disabled the motors. There is no MSP command that performs one 4-way transaction, so there is nothing to carry even if there were a link. |
| **Receiver** | **No firmware path exists over RF.** But the RF link is the *only* way to start one. | ExpressLRS 4.1.0 has exactly two `Update.begin()` call sites: WiFi and its own serial updater. Neither is reachable from the air. The uplink *can* send `MSP_ELRS_SET_RX_WIFI_MODE`, which puts the receiver into the WiFi mode where `/update` lives. |
| **Everything that is not flashing** | **Yes, mostly — and this is the interesting answer.** | MSP over CRSF is real, enabled on this target, and in daily use by Rotorflight's own Lua suite. Detection, telemetry and settings *reads* fit comfortably. `diff all` does not, because the CLI is unreachable by construction. |

---

## 1. The flight controller

### 1.1 What actually happens when the FC enters its bootloader

heliup's FC flash begins with the CLI `dfu` command
(`m2-hardware-validation.md` §1, hardware confirmed). The chain is short and it
is worth reading in full, because the whole OTA question for the FC turns on it.

```c
/* cli.c:6733 */  CLI_COMMAND_DEF("dfu", "reboot into DFU bootloader", NULL, cliDFU),

/* cli.c:3973 */
static void cliDFU(const char *cmdName, char *cmdline)
{
    …
    cliRebootEx(REBOOT_TARGET_BOOTLOADER_ROM);
}

/* cli.c:3944 */  static void cliRebootEx(rebootTarget_e rebootTarget)
/* cli.c:3951 */      case REBOOT_TARGET_BOOTLOADER_ROM:
/* cli.c:3952 */          systemReset(RESET_BOOTLOADER_REQUEST_ROM);
```

`systemReset` (`drivers/system.c`) writes the reason into the persistent
(backup-domain) object and calls `systemResetHard()`, which is
`__disable_irq(); NVIC_SystemReset();`
(`drivers/system_stm32f4xx.c:36-40`). The chip resets.

On the way back up, **before the firmware exists**:

```asm
; startup_stm32f40xx.s:77,87-88
Reset_Handler:
  bl persistentObjectInit
  bl checkForBootLoaderRequest
```

That is the second instruction of the reset handler, ahead of the `.data` copy.
And `checkForBootLoaderRequest` does not return:

```c
/* drivers/system_stm32f4xx.c:50-64 */
void checkForBootLoaderRequest(void)
{
    uint32_t bootloaderRequest = persistentObjectRead(PERSISTENT_OBJECT_RESET_REASON);
    if (bootloaderRequest != RESET_BOOTLOADER_REQUEST_ROM) return;
    persistentObjectWrite(PERSISTENT_OBJECT_RESET_REASON, RESET_NONE);

    extern isrVector_t system_isr_vector_table_base;
    __set_MSP(system_isr_vector_table_base.stackEnd);
    system_isr_vector_table_base.resetHandler();
    while (1);
}
```

`system_isr_vector_table_base` is placed by the linker in
`SYSTEM_MEMORY (rx): ORIGIN = 0x1FFF0000, LENGTH = 29K`
(`src/link/stm32_flash_f405.ld:28`). So the firmware sets the stack pointer from
ST's ROM vector table and jumps into ST's ROM.

**Established:** at that moment there is no Rotorflight on the chip. No UART is
configured by Rotorflight, no CRSF driver, no MSP, no serial passthrough. The
only code running is mask ROM, and the only peripherals initialised are the ones
that ROM initialises for itself.

The MSP route is the same destination by a different door.
`MSP_REBOOT` with `MSP_REBOOT_BOOTLOADER_ROM` (`msp/msp.c:2305-2341`) reaches
`mspRebootFn` (`msp.c:352`), whose `MSP_REBOOT_BOOTLOADER_ROM` arm is
`systemReset(RESET_BOOTLOADER_REQUEST_ROM)` (`msp.c:361-363`) — the same
destination as `dfu`. And it is **reachable over CRSF telemetry**: `mspRebootFn`
begins with
`UNUSED(serialPort)`, so the `NULL` that the telemetry path passes is harmless.
This is the trap in one line: *the one bootloader command that works wirelessly
is the one that ends the conversation.*

### 1.2 What the ROM listens on

**Unverified — AN2606 could not be fetched.** From recollection, the
STM32F405/415/407/417 system bootloader (device ID 0x413) serves USART1 on
PA9/PA10, USART3 on PB10/PB11 or PC10/PC11, CAN2 on PB5/PB13, and USB OTG FS
(DFU) on PA11/PA12; it is entered either by BOOT0 high at reset or by the
software jump above. Treat every pin in that sentence as unconfirmed.

What **is** verified is the half that decides the question anyway — where this
aircraft's wires actually go. The official Goosky board config
(`rotorflight/rotorflight-targets`, `configs/GSKY-GOOSKY_F4MINI.config`):

```
board_name GOOSKY_F4MINI
resource SERIAL_TX 1 B06
resource SERIAL_RX 1 B07
resource SERIAL_TX 2 A02
resource SERIAL_RX 2 A03
resource SERIAL_RX 5 D02
resource SPI_SCK  3 C10
resource SPI_MISO 3 C11
resource SPI_MOSI 3 C12
serial 0 64 115200 57600 0 115200
```

`serial 0 64` is USART1 (identifier 0, `io/serial.h:SERIAL_PORT_USART1 = 0`)
carrying function 64, and `FUNCTION_RX_SERIAL = (1 << 6) = 64`
(`io/serial.h:43`). **The ELRS receiver is on USART1, and this board's USART1 is
remapped to PB6/PB7** — not the PA9/PA10 the ROM is believed to use. PC10/PC11,
the other candidate, are consumed by SPI3 (the onboard flash). PB10/PB11 appear
nowhere in the config, so if the ROM does listen there it is listening at pins
with nothing attached — though whether those pins reach a pad on the S2 Ultra's
board is a schematic question this document cannot answer.

So even granting the recalled pin table entirely, the receiver is not on a pin
the ROM serves.

### 1.3 The UART protocol is not DfuSe

heliup implements DfuSe over WebUSB — USB control transfers, `DFU_DNLOAD`,
`DFU_GETSTATUS`, and the DfuSe commands `DFUSE_CMD_SET_ADDRESS = 0x21` /
`DFUSE_CMD_ERASE = 0x41` (`packages/app/src/transport/webdfu.ts:30-40`;
hardware-validated, `m2-hardware-validation.md` §2). The ROM's *serial*
bootloader is a different protocol with different framing, and the cleanest
proof is that the one tool implementing both keeps them in separate files:
Betaflight Configurator's `src/js/protocols/webstm32.js` (serial) beside
`src/js/protocols/usbdfu.js` (USB). The serial one:

```js
/* webstm32.js:67-72 */
get_ID: 0x02, read_memory: 0x11, go: 0x21,
write_memory: 0x31, erase: 0x43, extended_erase: 0x44,
/* webstm32.js:299 */
serial.connect(port, { baudRate: this.baud, parityBit: "even", stopBits: "one" });
/* webstm32.js:563 */
this.send([0x7f], 1, (reply) => { …
```

`stm32loader` agrees independently: `SYNCHRONIZE = 0x7F`, `ACK = 0x79`,
`NACK = 0x1F` (`src/stm32loader/bootloader.py:234,243-244`), 8 data bits, parity
`"E"`, one stop bit (`src/stm32loader/uart.py:36,66-70`). Only the BlueNRG family
sets `FORCE_PARITY_NONE` (`device_family.py:54,210`); the STM32 families use even
parity.

Two consequences.

1. **heliup would have to implement a second, unrelated flashing protocol.** The
   existing DfuSe code would carry over nothing but the hex parser.
2. **The link must be able to send 8E1.** Nine data-ish bits per character, with
   the ninth computed by the sender. A transparent 8N1 byte bridge cannot
   produce it. Every ELRS serial port is opened `SERIAL_8N1`
   (`rx_main.cpp:1320,1334,1445,1449`; `tx_main.cpp:1247,1295`), with no
   parity option anywhere in the tree.

One more corroborating detail, not decisive but worth knowing: Betaflight
Configurator's serial flasher recognises device ID 0x413 as "F4
STM32F40xxx/41xxx" and the case is annotated `// not tested`
(`webstm32.js:496`), and unlike the F1/F3 cases it sets no
`available_flash_size`. The UART bootloader route on an F405 is not a well-trodden
path even over a wire.

### 1.4 The structural question, answered

*Is there any path where the thing carrying the bytes survives the FC entering
its bootloader?*

The bridge cannot be the FC. `serialPassthrough` (`io/serial.c:552`), MSP,
CRSF telemetry, the CLI — all of it is Rotorflight code, and §1.1 shows
Rotorflight is not running. So the carrier must be a device that is **not** the
FC *and* is wired to a pin the ROM serves. The only such candidate on this
aircraft is the ELRS receiver — and §1.2 says it is wired to PB6/PB7, which is
not one of those pins. The answer is therefore no, on this hardware, with the
AN2606 caveat carried forward.

### 1.5 ELRS AirPort, evaluated honestly

AirPort is ExpressLRS's transparent-UART mode: bytes in one end, bytes out the
other, no CRSF. It is the strongest candidate and it fails on four independent
grounds, three of them verified.

**How it works.** `OtaPackAirportData` / `OtaUnpackAirportData`
(`src/lib/OTA/OTA.cpp:603-635`) move raw FIFO bytes into and out of the OTA
packet; on the RX side `SerialAirPort` (`src/src/rx-serial/SerialAirPort.cpp`)
pushes received UART bytes into `apInputBuffer` and writes `apOutputBuffer`
straight to the port.

**Ground 1 — it is not the ROM's pin.** §1.2. AirPort would deliver bytes to
PB6/PB7 (this board's USART1), which the ROM is not believed to serve.
*Unverified in its AN2606 half.*

**Ground 2 — wrong framing.** AirPort is 8N1 like everything else in ELRS. The
ROM wants 8E1 (§1.3). *Verified on the ELRS side; the 8E1 requirement is from two
implementations, not from AN3155 directly.*

**Ground 3 — turning it on takes the receiver away.** `is_airport` is read from
the appended options block (`src/lib/OPTIONS/options.cpp:187-198`), so heliup's
existing `appendElrsOptions` could in principle set it without a custom build —
but the RX then instantiates `SerialAirPort` **instead of** `SerialCRSF`
(`src/src/rx_main.cpp:1357-1388`), and `SerialAirPort::sendRCFrame` returns
`DURATION_IMMEDIATELY` having written nothing
(`SerialAirPort.cpp:7-10`). No RC, no telemetry, no MSP. Both ends need it, so
the handset's internal module must be reflashed too, and the handset stops being
able to fly anything. *Verified.*

**Ground 4 — the chicken and the egg.** Getting into AirPort mode means flashing
the receiver and the TX module. If you can flash the receiver you are already at
the aircraft with a cable, which is the thing OTA was supposed to avoid.
*Structural.*

### 1.6 FC verdict

| | |
| --- | --- |
| **Possible?** | No. Not "expensive" — the pieces do not connect. |
| **Proven** | The firmware stops before `main()` (startup asm + linker script). The ROM's serial protocol is not DfuSe and wants even parity (two independent implementations). The receiver is on USART1 remapped to PB6/PB7 (official board config). Every ELRS serial mode is 8N1. AirPort replaces CRSF entirely. |
| **Inferred / unverified** | Which pins the F405 ROM actually serves (AN2606 unreachable). Whether PB10/PB11 reach a pad on the S2 Ultra. |
| **Cost if attempted** | A full AN3155 client (a second flashing protocol), an AirPort-mode receiver and TX module, a way to emit 8E1 over an 8N1 bridge (there isn't one), and a soldered wire from the receiver to a ROM pin. |
| **Hazard** | A failed FC flash is a dead aircraft that needs a USB cable to recover — and the only recovery route is the one OTA was avoiding. There is no partial-failure mode that leaves you better off than starting with the cable. |

---

## 2. The ESCs over a wireless MSP link

### 2.1 MSP over CRSF exists, and is enabled on this target

`USE_MSP_OVER_TELEMETRY` is defined at `target/common_pre.h:291`, nested inside
`#if (TARGET_FLASH_SIZE > 128)` and
`#if ((TARGET_FLASH_SIZE > 256) || (FEATURE_CUT_LEVEL < 12))`. The F405 has
1024 KB, so it is on — as is `USE_SERIAL_4WAY_BLHELI_BOOTLOADER`
(`common_pre.h:306`), which `target/common_post.h:297-301` turns into
`USE_SERIAL_4WAY_BLHELI_INTERFACE`, the flag guarding the code in §2.2.

Frame types (`rx/crsf_protocol.h:59-62`):

```c
CRSF_FRAMETYPE_MSP_REQ   = 0x7A,  // response request using msp sequence as command
CRSF_FRAMETYPE_MSP_RESP  = 0x7B,  // reply with 58 byte chunked binary
CRSF_FRAMETYPE_MSP_WRITE = 0x7C,  // write with 8 byte chunked binary (OpenTX outbound telemetry buffer limit)
```

and the sizes (`crsf_protocol.h:112-113`):

```c
CRSF_FRAME_TX_MSP_FRAME_SIZE = 58,
CRSF_FRAME_RX_MSP_FRAME_SIZE = 8,
```

The FC buffers inbound MSP frames (`rx/crsf.c:409-414` → `bufferCrsfMspFrame`,
`telemetry/crsf.c:279-289`, a 128-byte accumulator) and reassembles them in
`handleMspFrame` (`telemetry/msp_shared.c:176`). Byte 0 of every chunk is a
status byte carrying a 4-bit sequence number, a start flag, the MSP version and
an error bit (`msp_shared.c:81-87`). An MSPv2 request's first chunk spends six of
its bytes on header (`msp_shared.c:96-101`), so an 8-byte uplink chunk carries
**2 payload bytes on the first chunk and 7 thereafter**. Responses go out in
58-byte chunks (1 status + 57 payload). Requests are capped by
`MSP_TLM_INBUF_SIZE = MSP_PORT_INBUF_SIZE = 192` (`msp/msp_serial.h:70`).

The asymmetry is not theoretical — Rotorflight's own handset scripts encode it:

```lua
-- rotorflight-lua-scripts src/SCRIPTS/RF2/MSP/crsf.lua
local maxTxBufferSize = 8
local maxRxBufferSize = 58
```

### 2.2 The decisive finding: 4-way over CRSF takes the flight controller down

heliup's ESC work is not "MSP with a big payload". It is
`MSP_SET_PASSTHROUGH` mode `0xFF`, after which the FC's firmware **takes over the
serial port** and speaks a raw byte protocol on it:

```c
/* msp/msp.c:307-315 */
    case MSP_PASSTHROUGH_ESC_4WAY:
        sbufWriteU8(dst, esc4wayInit());
        if (mspPostProcessFn) {
            *mspPostProcessFn = esc4wayProcess;
        }
        break;
```

```c
/* io/serial_4way.c:633-648, 393-398 */
void esc4wayProcess(serialPort_t *mspPort)
{
    …
    port = mspPort;
    …
}
static uint8_t ReadByte(void)
{
    while (!serialRxBytesWaiting(port));
    return serialRead(port);
}
```

The MSP-over-telemetry path calls post-process functions with no port at all:

```c
/* telemetry/msp_shared.c:152-158 */
    mspPostProcessFnPtr mspPostProcessFn = NULL;
    if (mspFcProcessCommand(mspSharedDescriptor, &requestPacket, &responsePacket, &mspPostProcessFn) == MSP_RESULT_ERROR) { … }
    if (mspPostProcessFn) {
        mspPostProcessFn(NULL);
    }
```

`serialRxBytesWaiting` dereferences immediately —
`return instance->vTable->serialTotalRxWaiting(instance);`
(`drivers/serial.c:62`) — and `vTable` is the first member of `serialPort_t`
(`drivers/serial.h`). So the FC reads a word from address 0, and on an F405
booting from flash address 0 is *aliased* to 0x08000000, so this is not a clean
fault: it loads the image's initial stack-pointer word, treats it as a vtable
pointer, loads a function pointer from wherever that lands, and calls it. The
outcome is undefined. It is certainly not a working 4-way session.

And it happens **after** the ESCs have been prepared:

```c
/* io/serial_4way.c:137-156 */
uint8_t esc4wayInit(void)
{
    … setEscInput(escCount); setEscHi(escCount); …
    motorDisable();
    return escCount;
}
```

Its two neighbours in the same switch both cope with a `NULL` port and this arm
does not: `mspSerialPassthroughFn` checks `if (passthroughPort && serialPort)`
(`msp.c:275-280`), and `mspRebootFn` opens with `UNUSED(serialPort)`
(`msp.c:352-354`). The 4-way arm is the odd one out.

**So the answer to "if MSP arrives wirelessly, does ESC flashing work in
principle?" is: no, and the first command of heliup's existing ESC flow would
disable the motors and then send the flight controller into an undefined
indirect call it does not return from.** If this ever gets
tested on a bench, test it with the aircraft on a stand and nothing spinning.

This looks like a genuine upstream defect — a one-line guard
(`if (!serialPort) break;`, or the same `if (mspPostProcessFn && serialPort)`
shape the serial arm already uses) would turn an undefined crash into a clean
refusal. **Written up as `upstream-proposals.md` RF-3 on 2026-08-05**, with a diff —
including the ordering point that `esc4wayInit()` must not run when the command
is going to be refused, because it is what disables the motors. Nothing has
been sent to anyone yet.

### 2.3 The arithmetic, for a protocol that does not exist

Even with the crash fixed, there is no MSP command that performs *one* 4-way
transaction. 4-way is a session that owns a byte stream; carrying it over CRSF
would need a new command on both sides (something like
`MSP2_ESC_4WAY_TRANSACT`, request-in/response-out). The numbers below describe
that hypothetical.

**Uplink budget.** ELRS 2.4 GHz LoRa, from the SX1280 rate table
(`src/src/common.cpp:81-90`; entry 6 is 250 Hz at a 4000 µs interval, entry 4 is
500 Hz at 2000 µs):

- When uplink data is pending, the TX requests telemetry boost and the effective
  ratio becomes `TLM_RATIO_1_2` (`tx_main.cpp:349-352,594`) — half the RF slots
  become downlink.
- Of the remaining uplink slots, `NextPacketIsDataUl` strictly alternates between
  a data packet and an RC packet (`tx_main.cpp:567,588,599`), so half of them
  carry data.
- Each data packet carries `ELRS4_DATA_UL_BYTES_PER_CALL = 5`
  (`src/include/telemetry_protocol.h:11`).

So uplink payload ≈ `rate ÷ 4 × 5` = **1.25 × rate bytes/s**:

| packet rate | uplink | downlink (see below) |
| --- | --- | --- |
| 150 Hz | ~190 B/s | ~370 B/s |
| 250 Hz | ~310 B/s | ~615 B/s |
| 500 Hz | ~625 B/s | ~1230 B/s |

**Downlink budget.** Downlink slots are `rate ÷ 2`; the RX interleaves one
`LINK_STATISTICS` packet with a burst of data packets, and at 250 Hz / 1:2 the
burst is `512 × 250 ÷ 2 ÷ 1000 − 1 = 63` (`common.cpp:216-234`,
`rx_main.cpp:477-507`), so 63 of every 64 downlink slots carry the full 5 bytes.
Hence ≈ `2.46 × rate`.

**Without** boost the picture is much worse: the stubborn sender only advances a
chunk when a downlink packet confirms it
(`StubbornSender::ConfirmCurrentPayload`, `stubborn_sender.cpp:90`), and the
default ratio at 250 Hz is `TLM_RATIO_1_64` (`common.cpp:88`) — about 4
confirmations per second, i.e. ~20 B/s. The whole usability of MSP over ELRS
rests on the boost.

**One more cap.** A CRSF frame going up the link must fit in
`ELRS_DATA_UL_BUFFER = 65` bytes total or it is silently dropped:

```cpp
/* src/lib/tx-crsf/TXOTAConnector.cpp:60-67 */
    const uint8_t length = message->frame_size + 2;
    if (length > ELRS_DATA_UL_BUFFER) { return; }
```

**The ESC flash.** heliup writes 27,648 bytes as 108 blocks of 256
(`m5-hardware-validation.md` §5; `AM32_WRITE_BLOCK = 256`,
`packages/core/src/passthrough/am32.ts:34`). Each block is a 4-way frame of
~263 bytes, which is 5 CRSF frames of ≤65 bytes, each with ~7 bytes of CRSF +
status overhead — about 14% overhead.

- Write: 27,648 × 1.14 ÷ 310 ≈ **100 s** at 250 Hz (≈ 50 s at 500 Hz).
- heliup also reads the region twice — once for the backup, once for
  `verifyAm32` — at ~615 B/s: ≈ **45 s each**.
- Total ≈ **3 minutes** at 250 Hz, against ~44 s over USB (18 s write + ~13 s per
  read, `m5-hardware-validation.md` §5, §7).

So the RF link is roughly **4–5× slower**. That is the least interesting thing
about it. Note also that over USB the bottleneck is already the ESC's bit-banged
signal wire (~1.5 kB/s), not the cable.

### 2.4 The hazard, which is the real answer

CLAUDE.md: *"One dropped frame out of an image's 108 writes used to abort the
sweep and leave a half-written ESC, which is the worst thing this code can do."*
heliup's answer was `Am32FlashOptions.retries` — retry every 4-way command,
which is safe because `save_flash_nolib` is idempotent for identical data, and
which is *tested* against AM32's own routine in `tools/am32-model`.

A radio link fails differently from a cable, in three ways that matter here.

1. **A cable's failures are transient at byte scale; a radio's are transient at
   second scale.** ELRS's own disconnect timeout is measured in whole seconds:
   `DisconnectTimeoutMs` is **3000 ms** for 250 Hz 2.4 GHz LoRa
   (`src/src/common.cpp:100`, field order at `src/include/common.h:138-151`).
   heliup's retry loop is not designed for a three-second outage in the middle of
   a page.
2. **The retry is safe only because the write is idempotent — and it stays safe
   over RF.** This is the one piece of good news: re-issuing an identical
   `save_flash_nolib` write reprograms the same cells (NOR AND-only) or
   re-erases and rewrites a page-aligned one, and the model proves it. So a
   *retried* block is not the danger.
3. **The danger is the link that does not come back.** Over USB, a lost link
   means someone is standing at the bench holding a plug. Over RF, the failure
   mode is "the operator walked behind a shed", and the ESC is left half-written
   with no way to finish. AM32's bootloader is entered only from a powered ESC
   over the FC's signal wire, so recovery means re-establishing exactly the link
   that just failed — and if the FC is what dropped out, the FC's motor outputs
   are in an unknown state.

Nothing in the 4-way or AM32 protocol makes a dropped link *survivable*. There is
no resume, no transaction log, no journal. What makes a half-write recoverable
today is entirely that the operator is next to the aircraft. That property is
exactly what OTA removes.

### 2.5 ESC verdict

| | |
| --- | --- |
| **Possible?** | No. Not without a new MSP command on both sides, and with the wrong risk profile if it existed. |
| **Proven** | MSP over CRSF exists and is enabled here. 4-way is not MSP-shaped and cannot be carried as MSP. The existing 4-way arm passes `NULL` to a function that dereferences it, after disabling the motors. |
| **Inferred** | The throughput figures — derived from source constants, never measured on a link. The 14% framing overhead is an estimate. |
| **Cost if built** | A new firmware command (`MSP2_ESC_4WAY_TRANSACT`) on a fork, its heliup client, a resume/journal design for the write sweep that does not exist today, and a bench programme comparable to M5's. |
| **Hazard** | The worst outcome heliup can produce (a half-written ESC), reached by a failure mode the current design has no answer to, in the one situation where nobody is standing next to the aircraft. |

---

## 3. The receiver

### 3.1 Config over the link: yes. Flash over the link: no.

The distinction the question asks for is sharp in the source.

**Reachable over RF.** The uplink delivers MSP-ish commands to
`DataUlReceiveComplete()` (`src/src/rx_main.cpp:1232`):

```cpp
    switch (DataUlBuffer[0])
    {
    case MSP_ELRS_SET_RX_WIFI_MODE: //0x0E
        deferExecutionMillis(500, []() { setWifiUpdateMode(); });
        break;
    case MSP_ELRS_MAVLINK_TLM: …
    default:
        const auto receivedHeader = (crsf_header_t *) DataUlBuffer;
        crsfRouter.processMessage(&otaConnector, receivedHeader);
    }
```

So the link carries: the RX's own parameter reads/writes (the handset Lua menu),
bind, WiFi-mode entry, and anything CRSF-routable — including MSP frames destined
for the FC.

**Not reachable over RF.** ExpressLRS 4.1.0 has exactly two places that write the
application partition:

```
src/lib/SerialUpdate/stub_write_flash.cpp:73   Update.begin(total_size);
src/lib/WIFI/devWIFI.cpp:863                   Update.begin(filesize, U_FLASH);
```

The first is the receiver's own serial updater (reached over its UART — heliup's
Route B territory). The second is the WiFi `POST /update` handler. There is no
third. The TX module has no code that sends a firmware image, and the RX has no
code that receives one over the air. **The TX cannot push firmware to the RX.**

### 3.2 The one bridge that does exist

`MSP_ELRS_SET_RX_WIFI_MODE` is the sole RF→flash connection: the link cannot
*carry* an image, but it can put the receiver into the mode where the WiFi route
is open. `ui-rx-tx-design.md` §3 already names this as a cost heliup cannot pay
("heliup cannot put the receiver into WiFi mode"), and it is right *for heliup* —
the command comes from the TX module (`tx_main.cpp:950-951`), which is driven by
the handset's Lua script, not by anything on a USB cable.

That does not change the USB-only decision. It is worth recording precisely
because it is the only true statement of the form "the radio can start a receiver
firmware update", and it is a handset action, not a heliup one.

### 3.3 Receiver verdict

| | |
| --- | --- |
| **Possible?** | No over-the-link flash exists, in either direction, in ExpressLRS 4.1.0. |
| **Proven** | By exhaustion: two `Update.begin()` call sites, both unreachable from the air. The uplink's command dispatch is a short switch and it is quoted in full above. |
| **Inferred** | Nothing material. |
| **Cost if built** | It would be an upstream feature, not a heliup one: an image transport over a ~310 B/s uplink, plus somewhere to stage the image before committing it (the ESP8285's flash holds the sketch, LittleFS and the options block already). The image size was never measured — no ELRS binary could be downloaded here (`firmware-acquisition.md` §3a) — but at a few hundred kilobytes the transfer alone is tens of minutes. Not worth proposing. |
| **Hazard** | n/a — nothing to build. |

---

## 4. The question the owner did not ask

Flashing is a small part of what heliup does. Detection, telemetry, the device
tree, settings backup and settings restore are all bytes over a link. If those
can travel over CRSF, then a large fraction of the product works without a cable
even though no flashing ever will.

### 4.1 What MSP over CRSF can actually carry

Everything heliup's detect flow reads is a small MSP request with a small reply.
`readFcIdentity` (`packages/core/src/msp/client.ts:338-356`) issues six:
`API_VERSION` (1), `FC_VARIANT` (2), `FC_VERSION` (3), `UID` (160), and
optionally `BOARD_INFO` (4) and `BUILD_INFO` (5). Diagnostics adds
`BATTERY_STATE` (130) and the meter commands (`msp/client.ts:13-30`). Every
request is 0–2 payload bytes; the biggest reply is `BOARD_INFO` at a few dozen.
At ~310 B/s up and ~615 B/s down, a full detect is **about a second of link
time**, `MSP_PORT_INBUF_SIZE = 192` is never approached on the way in and
`MSP_TLM_OUTBUF_SIZE = 320` (`msp/msp_serial.h:71`) is never approached on the
way out.

This is not speculative. It is what Rotorflight's Lua suite does today, from the
handset, over exactly this transport (`rotorflight-lua-scripts`,
`src/SCRIPTS/RF2/MSP/crsf.lua`, `src/SCRIPTS/RF2/background_init.lua`). MSP over
CRSF to a Rotorflight FC is a shipping, field-proven path.

One behavioural note worth knowing before anyone builds on it: MSP responses are
**first** in the CRSF telemetry scheduler's short-circuit `||` chain
(`telemetry/crsf.c:1314,1330-1339`), ahead of displayport, device info and every
sensor. A long MSP conversation starves normal telemetry while it runs.

### 4.2 The CLI cannot travel this way, and that is structural

heliup's whole settings story is CLI text: `diff all` in, line-by-line replay
out, rejections collected per line, the arming gate, `commitSave`. None of it
can go over CRSF.

Entering the CLI takes a raw `#` byte arriving on a real serial port:

```c
/* msp/msp_serial.c:426-434 */
static void mspEvaluateNonMspData(mspPort_t * mspPort, uint8_t receivedChar)
{
   if (receivedChar == serialConfig()->reboot_character) {
        mspPort->pendingRequest = MSP_PENDING_BOOTLOADER_ROM;
#ifdef USE_CLI
   } else if (receivedChar == '#') {
        mspPort->pendingRequest = MSP_PENDING_CLI;
#endif
```

and it is then honoured by `cliEnter(mspPort->port)` (`msp_serial.c:461`).
`mspPort_t` is the serial-port structure; the telemetry path never constructs one
and never sees loose bytes — it is handed reassembled MSP packets by
`handleMspFrame`. **There is no CLI over CRSF and no way to add one without a
firmware change.**

Nor is there an MSP equivalent of `diff all`. Rotorflight's MSPv2 command space
(`msp/msp_protocol_v2_common.h`, `msp_protocol_v2_betaflight.h`) has no generic
get-setting-by-name (iNav's `MSP2_COMMON_SETTING` has no counterpart here);
settings are read and written through per-parameter-group commands hand-coded in
`msp.c`. A settings backup over MSP would mean reimplementing the Configurator's
entire settings model, would produce something that is not a `diff all` text
file, and would silently omit anything the Configurator does not model. That is
squarely against `handoff.md` §3.4's "heliup must never be the only copy of an
aircraft's configuration".

For scale, real numbers from `rotorflight-docs` for this exact board: a
`diff all` is **13,172 bytes / 514 lines**, a `dump all` is **43,765 bytes /
1,692 lines**. If the CLI *could* be carried, the diff would be ~21 s of downlink
at 250 Hz and the dump ~71 s — the bandwidth is not the problem, the absence of
the door is.

### 4.3 The genuinely surprising find: the receiver already is an MSP bridge

An ExpressLRS receiver in WiFi mode runs a TCP server that converts MSP to CRSF
and forwards it to the flight controller:

```cpp
/* src/lib/WIFI/TcpMspConnector.cpp:10-24 */
#define TCP_PORT_BETAFLIGHT 5761 //port 5761 as used by BF configurator

TcpMspConnector::TcpMspConnector() : CRSFConnector()
{
    addDevice(CRSF_ADDRESS_BLUETOOTH_WIFI);
}
void TcpMspConnector::begin()
{
    crsfRouter.addConnector(this);
    TCPserver = new AsyncServer(TCP_PORT_BETAFLIGHT);
    …
}
```

It is instantiated unconditionally on a receiver (`devWIFI.cpp:78`) and started
whenever the WiFi services come up (`devWIFI.cpp:1255-1257`, guarded by
`#if defined(TARGET_RX)`). It is not an ESP32-only feature — the header includes
`ESPAsyncTCP.h` explicitly for `PLATFORM_ESP8266`
(`TcpMspConnector.h:5-9`), which is the bench receiver's platform. Inbound bytes
are parsed as MSP and re-emitted as CRSF
addressed to the flight controller
(`msp2crsf->parse(this, data, len, CRSF_ADDRESS_BLUETOOTH_WIFI, CRSF_ADDRESS_FLIGHT_CONTROLLER)`),
routed by `crsfRouter` to `SerialCRSF`
(`src/src/rx-serial/SerialCRSF.h:7-20`, a `CRSFConnector`), and written out the
receiver's UART to the FC. Replies come back the same way.

Three things about this are important.

**It is not over the air.** The radio is stopped when WiFi starts — the comment
in `setWifiUpdateMode` says so in as many words: *"No need to ExitBindingMode(),
the radio will be stopped … when start the Wifi service"* (`devWIFI.cpp:99-105`).
The MSP path here is
WiFi → receiver → the receiver's existing wire to the FC. Which means it is not
subject to the 5-bytes-per-packet uplink at all: `msp2crsf` chunks at
`CRSF_MSP_MAX_BYTES_PER_CHUNK = 57` (`src/lib/CRSF2MSP/crsfmsp_common.h:10`) over
a 420 kbaud wire.

**It is a complete wireless MSP link to the flight controller that does not use
the FC's USB port.** Detection, telemetry, the device tree, the battery
sample — everything in §4.1 — over WiFi, with no cable and no replug.

**And heliup cannot use it, because heliup is a web page.** Port 5761 speaks raw
MSP over TCP. Browsers cannot open raw TCP sockets; they can open HTTP, WebSocket
and WebTransport, none of which 5761 serves. This is a harder wall than the
mixed-content question that sank Route A (`firmware-acquisition.md` §3c): that
one was a browser *policy* that might turn out to permit the request, this one is
a browser *capability* that does not exist. A Tauri build (already contemplated
in `handoff.md` §2 for SD-card work) would have no such limit.

It also does not remove the WiFi-mode cost: reaching this bridge still needs the
receiver in WiFi mode, which is still a handset action (§3.2).

### 4.4 So how would a browser inject MSP into the RF uplink at all?

The four candidate routes, honestly assessed:

| route | reachable from a browser? | notes |
| --- | --- | --- |
| Handset Lua (`crossfireTelemetryPush`) | **No** | EdgeTX Lua runs on the radio. `luaCrossfireTelemetryPush` (`radio/src/lua/api_general.cpp:1195`) queues into a 64-byte `outputTelemetryBuffer` (`radio/src/telemetry/telemetry.h:151`). Nothing on the PC side. |
| Receiver WiFi TCP 5761 | **No** | §4.3. Raw TCP. Not over the air either. |
| TX module WiFi | **No** | The only UDP/HTTP control endpoint on an ESP32 TX is `WifiJoystick` (`devWIFI.cpp:920-935,1219`), which sends **RC channels only**. There is no MSP injection endpoint. |
| A handset USB-VCP CRSF tunnel | **Unverified** | EdgeTX's serial-port modes were not surveyed exhaustively here. If one exists it would be the only PC-side door onto the uplink; assume it does not until someone reads `radio/src/serial.cpp` and the module drivers. |

So: MSP over CRSF works, and heliup has no way to speak it. That is a distinct
finding from "the transport is inadequate", and it is the one that would have to
be solved first.

### 4.5 What this changes about the replug problem

Nothing, honestly — but for a reason worth stating.

RF-1 (`upstream-proposals.md`) exists because `serialpassthrough` never returns,
so every receiver operation costs a replug. §4.3's WiFi bridge would sidestep it
entirely for **read** operations (detect, telemetry, snapshot-if-there-were-one),
because it never enters passthrough at all. But it costs a WiFi-mode entry
instead, and WiFi-mode entry is a handset action, and a browser cannot open the
socket anyway. It trades a cost heliup can incur for one it cannot.

RF-1 remains the right fix for the right reason: it is one identifier in a tree
the project is already forking.

---

## 5. Recommendation

**Don't build OTA. Not any of the three.** Specifically:

1. **Do not attempt an FC flash over any wireless link.** The bootloader jump
   destroys the carrier by construction (§1.1), the ROM's protocol is a second
   flashing implementation heliup does not have (§1.3), and no ELRS mode can
   produce the framing it needs (§1.5). There is no partial version of this that
   is useful.

2. **Do not attempt an ESC flash over MSP-over-CRSF, and add a guard before
   anyone experiments.** heliup's `scanEscs` and `updateEscFirmware` open with
   `MSP_SET_PASSTHROUGH`, which over a CRSF transport disables the motors and
   then takes the FC down (§2.2). If a wireless MSP transport is ever added to
   heliup for the read-only work in §4, **it must refuse `MSP_SET_PASSTHROUGH`
   at the client**, not rely on the firmware to refuse it — because the firmware
   does not.

3. **Do not chase receiver OTA.** It does not exist upstream and would not be
   worth proposing (§3.3).

4. **Do note the one thing that is worth something, and do not act on it yet.**
   The receiver's WiFi TCP MSP bridge (§4.3) is a complete cable-free read path
   to the flight controller that nobody in this project knew about. It is
   unreachable from a browser, it needs a handset action, and it is not over the
   air. File it against the day the Tauri question in `handoff.md` §8 is decided
   for other reasons — at that point it becomes a real feature (fleet detect and
   telemetry with no cable) for a small amount of work, because heliup's
   `MspClient` already speaks exactly the byte stream port 5761 wants. It is a
   consequence of a decision heliup has not made, not a reason to make it.

5. **Consider one upstream report.** The unguarded `esc4wayProcess(NULL)`
   (§2.2) is a defect anyone who sends `MSP_SET_PASSTHROUGH` over telemetry will
   hit, and the fix is a null check next to two other arms that already have one.
   It belongs in `upstream-proposals.md` if the owner wants it raised. It has not
   been written up there and nothing has been sent to anyone.

The honest summary for the owner: **the wireless path heliup would want does not
exist, the wireless path that does exist is not the one anyone expected, and the
cable is not the bottleneck it looks like.** What actually costs the operator
time is the replug, and the replug has a one-identifier fix in a fork the project
is already carrying.

---

## 6. What could not be verified

- **AN2606** and **AN3155** were never read. `st.com` and three PDF mirrors are
  refused by this sandbox's egress policy. The ROM bootloader's *protocol* is
  taken from two independent client implementations; its *pin assignments* are
  recalled and are flagged as such at §1.2 and §1.5.
- **Whether PB10/PB11 reach any pad on the S2 Ultra.** A schematic question. The
  board config assigns them to nothing, which is not the same as their being
  accessible.
- **Every throughput number in §2.3 and §4.1.** They are computed from source
  constants (packet interval, bytes-per-call, telemetry ratio, burst count) and
  have never been measured against a radio. Treat them as order-of-magnitude.
- **Whether EdgeTX exposes any PC→CRSF tunnel over USB VCP** (§4.4). Only the
  Lua API and the telemetry buffer were read; the handset's serial-port modes
  were not surveyed.
- **Whether the receiver's `SerialCRSF` output really keeps flowing while
  `connectionState == wifiUpdate`.** The routing is unconditional and
  `handleSerialIO()` runs before the `connectionState > MODE_STATES` early return
  in the RX main loop, which strongly implies yes — but this was reasoned from
  the loop's structure, not confirmed on hardware, and §4.3's whole value depends
  on it. It is one bench test: put a receiver in WiFi mode, connect to
  `10.0.0.1:5761` with `nc`, send an `MSP_API_VERSION` request, see if a reply
  comes back.
- **The undefined behaviour in §2.2** was reasoned from the F405's address-0
  aliasing, not observed. What is certain is the `NULL` and the dereference; the
  exact way the firmware dies is not.
