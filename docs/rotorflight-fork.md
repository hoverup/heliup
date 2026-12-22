# The Rotorflight firmware fork

> **Status: TWO PATCHES WRITTEN AND COMPILED, NEITHER FLASHED, NEITHER RUN.**
> Both changes build cleanly for STM32F405 and both were checked against the
> generated machine code (§7). Nothing here has touched a helicopter, and
> nothing here has been sent to Rotorflight. **Every mention of these patches
> elsewhere must carry the words "never flashed".**

## 1. Why the fork exists

heliup is USB-only. The WiFi route to an ExpressLRS receiver is cancelled, so
every receiver operation heliup performs — detection, bootloader entry,
flashing — goes through the flight controller's serial passthrough. Two
upstream defects make that route worse than it needs to be:

- **RF-1.** `serialpassthrough` prints "Forwarding, power cycle **or drop DTR**
  to exit" and the DTR half has never worked. The exit callback is registered
  on the wrong port, so the only way out of passthrough is a power cycle — in
  practice, a physical unplug and replug of the USB cable, once per receiver
  operation.
- **RF-2.** `MSP_SET_PASSTHROUGH` bridges a UART to the host without clearing
  the port's driver receive callback. On a CRSF receiver the UART ISR hands
  each byte to the CRSF driver instead of the ring buffer that
  `serialPassthrough()` reads, so the bridge is **write-only**: heliup can talk
  to the receiver and can never hear it, however healthy the link. That is why
  `scanElrsViaCli` exists and `scanElrs` does not work.

Both are analysed with their upstream evidence in `docs/upstream-proposals.md`.
The decision recorded here is to stop waiting: carry the patches in a fork,
get heliup to an MVP, and propose them upstream afterwards. **No pull request
has been opened against `rotorflight/rotorflight-firmware`.**

Note what the fork is *not* for. It has nothing to do with receiver bind
safety — that was solved on heliup's side by not writing a UID at all
(`ElrsIdentityChoice { kind: 'keep' }`, so `hasUID` is false and
`CheckUpdateFlashedUid()` returns before it reaches RX config storage). The
fork buys exactly two things: **fewer replugs**, and **a working MSP read
path**.

## 2. Where it is

| | |
| --- | --- |
| Fork | `https://github.com/hoverup/rotorflight-firmware` |
| Fork `master` | `b92aac00447be724078eb4c2c95619c8faa7e4bf` (tracks upstream `master`; untouched) |
| Patch branch | `heliup/4.5.1` |
| Base | tag `release/4.5.1` = `e69823a3c185cbf1b75fd2701e938e978591a36b` |
| Commits | `ba0f31f59` (RF-1), `68f68658a` (RF-2) |
| Betaflight reference | `betaflight/betaflight` `master` @ `c18421eb5b63fcdc153cad76650f6ecd0ffd66cc` |

The fork was already in place when this work started and was a pristine mirror:
one branch (`master`), no tags, no patches, at the same commit
`docs/upstream-proposals.md` pins as upstream `master`. Nothing was
overwritten.

> **The branch has not been pushed.** The sandbox this work ran in has git
> *read* access to `hoverup/rotorflight-firmware` but no push credential
> (`access denied by the git proxy: … is not in this session's authorized
> repository set`), and the tooling that would attach the repository needs an
> approval that was not available. The full diffs are in §5 and §6 below, so
> the branch can be reconstructed from this document alone — or rebuilt from
> the tag:
>
> ```sh
> git clone https://github.com/hoverup/rotorflight-firmware && cd rotorflight-firmware
> git remote add upstream https://github.com/rotorflight/rotorflight-firmware
> git fetch upstream 'refs/tags/release/4.5.1:refs/tags/release/4.5.1'
> git checkout -b heliup/4.5.1 release/4.5.1
> # apply the two patches, then:
> git push -u origin heliup/4.5.1
> ```
>
> The commits are authored as `jbspooner
> <147348607+jbspooner@users.noreply.github.com>` — the account that owns the
> fork and would sign any eventual upstream PR. Re-author them if that is
> wrong.

## 3. Why `release/4.5.1` and not `master`, and not 4.6.0

The bench aircraft — the owner's only helicopter, a Goosky S2 Ultra — runs
**exactly this commit**, and that is not an inference:

- `MSP_BUILD_INFO` read off the aircraft reports
  `Jul 25 2025 / 06:36:57 / e69823a / "4.5.1"` (`docs/m1-hardware-validation.md`
  §3).
- `refs/tags/release/4.5.1` is a **lightweight** tag pointing directly at commit
  `e69823a3c185cbf1b75fd2701e938e978591a36b` — short form `e69823a`. The
  firmware's self-reported git revision *is* the tag's commit hash.
- The commit is dated `2025-07-25 07:29:00 +0100` = `06:29:00Z`; the aircraft's
  build stamp is `06:36:57`, eight minutes later. That is a CI turnaround, and
  it corroborates the hash.
- `refs/heads/RF-4.5.x` also points at that same commit, so 4.5.1 is the tip of
  its maintenance line — a future 4.5.2 would rebase cleanly.

The alternative bases are both wrong for the first bench run:

- **`master`** (`b92aac0`) is 151 commits ahead of the 4.5.x line and is not a
  released version. `release/4.5.1` is not even an ancestor of it — Rotorflight
  develops on `master` and releases off `RF-4.x.x` branches.
- **`release/4.6.0`** is the other version the manifest pins, and it is a
  perfectly good target *later*. But basing on it means the first patched flash
  is simultaneously a two-patch change and a whole minor-version change on the
  only aircraft. If the aircraft then misbehaves there is no way to say which
  caused it. Do the version change and the patch change separately, in that
  order, with a flight in between.

So: **base on `release/4.5.1`, because it is byte-for-byte the firmware already
flying, and the patched build then differs from the running firmware only by
the two patches.**

## 4. What heliup gains, precisely

Be careful here, because RF-1 and RF-2 do not compose into "MSP passthrough
with a DTR exit". They fix two different routes.

| | today | with the fork |
| --- | --- | --- |
| **CLI route** (`scanElrsViaCli`, `probeElrsBootloader`, RX flash) | works; ends with the FC stuck in a byte pump. `ElrsScanResult.reconnectRequired` is hard-coded `true` and the operator must physically unplug and replug USB. | issue `serialpassthrough <id> 420000 rxtx reset`; drop DTR (`SerialPort.setSignals({ dataTerminalReady: false })`) and the FC hard-resets out of the pump. **No hands on the cable.** |
| **MSP route** (`scanElrs`) | cannot read a CRSF receiver at all. Writes land; nothing ever comes back. Looks exactly like absent hardware. | can read it. `scanElrs` becomes a real alternative to the CLI descent. |

Two consequences worth stating plainly:

1. **RF-1 removes the physical replug, not the reconnect.** `systemResetHard()`
   reboots the FC, so USB re-enumerates and the Web Serial port is lost either
   way. The difference is that heliup can drive it (`abandon()` → reconnect)
   instead of printing "unplug the aircraft" and waiting for a human.
2. **RF-2 does not give the MSP route an exit.** `mspSerialPassthroughFn` never
   registers a control-line callback at all — RF-1 only touches
   `cliSerialPassthrough`. So with the fork, the MSP route can *listen* but
   still ends in a power cycle. Making the MSP route exit on DTR too would be a
   third patch, and it is not written. Until it is, the CLI route stays the one
   heliup uses for anything that must end cleanly.

There is one pleasing interaction: the reboot RF-1 triggers is exactly what
re-runs `rxInit()` and reinstalls the CRSF receive callback RF-2 cleared. On
the CLI route the DTR drop both leaves passthrough and restores normal RX
operation in one action.

## 5. RF-1 — register the DTR exit on the port that can deliver it

### What was wrong

`cliSerialPassthrough()` registered its control-line callback on `ports[0]` —
the UART being bridged — when the host's DTR line can only be observed at the
other end, `ports[1]`, the USB VCP. Verified in the 4.5.1 tree:

- `drivers/serial.c:92` — `serialSetCtrlLineStateCb()` calls through
  `vTable->setCtrlLineStateCb` **only if it is non-NULL**. Silent no-op
  otherwise.
- `drivers/serial_uart.c:303` — `.setCtrlLineStateCb = NULL`.
- `drivers/serial_usb_vcp.c:84`, vtable entry at `:211` — the VCP driver is the
  only implementation in the tree.

So on the guarded path (port2 *is* the VCP, the operator *did* type `reset`)
the callback went to a driver that could never call it, and the firmware
printed an exit that was connected to nothing.

A second defect sat in the same code: `cbCtrlLine()` ran `systemResetHard()`
*outside* the PINIO `if`/`else`, so asking for a PINIO reset of an attached
device also rebooted the flight controller.

### The fix, and where it came from

Ported from `betaflight/betaflight` `master` @ `c18421eb`, `src/main/cli/cli.c`
(the split callbacks at `:1522-1535`, the registration at `:1759-1772`).
Betaflight's registration is `serialSetCtrlLineStateCb(ports[1].port, …)` inside
a `do { … } while (0)` that makes the reset and PINIO cases mutually exclusive.

**Where Rotorflight diverges, and what was deliberately not changed:**

| | Betaflight | Rotorflight 4.5.1 | this patch |
| --- | --- | --- | --- |
| PINIO index encoding | 0-based, `-1` sentinel, guard `port1PinioDtr >= 0` | 1-based (`pinioSet(contextValue - 1, …)`), `0` sentinel, bounds `> PINIO_COUNT` | **kept Rotorflight's**, so the number an operator types keeps its meaning |
| reset call | `systemReset()` | `systemResetHard()` | **kept `systemResetHard()`** |
| callback split | two functions | one fused function | **split**, matching Betaflight |
| `port1PinioDtr` declaration | inside `#ifdef USE_PINIO` | unconditional | **moved inside `#ifdef USE_PINIO`** — required, because after the split nothing references it in a `!USE_PINIO` build and `-Werror` would reject the unused variable |
| `"Port%d: Callback removed"` print | present | absent | **not added** — unrelated to RF-1 |

Betaflight has also restructured argument parsing, port naming and serial
options around this function; none of that was pulled in.

### The diff

```diff
--- a/src/main/cli/cli.c
+++ b/src/main/cli/cli.c
@@ -1438,14 +1438,13 @@ static void cliSerial(const char *cmdName, char *cmdline)
 }
 
 #if defined(USE_SERIAL_PASSTHROUGH)
-static void cbCtrlLine(void *context, uint16_t ctrl)
+// The single cbCtrlLine() this replaces drove the PINIO pin *and* reset the
+// flight controller on the same DTR edge: the reset was outside the
+// if/else, so asking for a PINIO reset of the attached device also rebooted
+// the FC.  Split into two callbacks, following betaflight/betaflight master
+// (src/main/cli/cli.c, cbCtrlLine_reset / cbCtrlLine_pinIO).
+static void cbCtrlLine_reset(void *context, uint16_t ctrl)
 {
-#ifdef USE_PINIO
-    int contextValue = (int)(long)context;
-    if (contextValue) {
-        pinioSet(contextValue - 1, !(ctrl & CTRL_LINE_STATE_DTR));
-    } else
-#endif /* USE_PINIO */
     UNUSED(context);
 
     if (!(ctrl & CTRL_LINE_STATE_DTR)) {
@@ -1453,6 +1452,17 @@ static void cbCtrlLine(void *context, uint16_t ctrl)
     }
 }
 
+#ifdef USE_PINIO
+static void cbCtrlLine_pinIO(void *context, uint16_t ctrl)
+{
+    // Rotorflight encodes the PINIO index as (index + 1) so that 0 can mean
+    // "no PINIO" -- see the port1PinioDtr parsing in cliSerialPassthrough().
+    // Betaflight uses a 0-based index with -1 as the sentinel; the numbering
+    // an operator types is deliberately left as Rotorflight had it.
+    pinioSet((int)(intptr_t)context - 1, !(ctrl & CTRL_LINE_STATE_DTR));
+}
+#endif /* USE_PINIO */
+
 static int cliParseSerialMode(const char *tok)
 {
     int mode = 0;
@@ -1476,7 +1486,9 @@ static void cliSerialPassthrough(const char *cmdName, char *cmdline)
 
     serialPassthroughPort_t ports[2] = { {SERIAL_PORT_NONE, 0, 0, NULL}, {cliPort->identifier, 0, 0, cliPort} };
     bool enableBaudCb = false;
-    int port1PinioDtr = 0;
+#ifdef USE_PINIO
+    int port1PinioDtr = 0;           // (index + 1); 0 means "no PINIO"
+#endif /* USE_PINIO */
     bool port1ResetOnDtr = false;
     bool escSensorPassthrough = false;
     char *saveptr;
@@ -1623,13 +1635,27 @@ static void cliSerialPassthrough(const char *cmdName, char *cmdline)
 
     cliPrintLinef("Forwarding, power cycle %sto exit.", resetMessage);
 
-    if ((ports[1].id == SERIAL_PORT_USB_VCP) && (port1ResetOnDtr
+    // Register the control line state callback on ports[1] -- the CLI port,
+    // which this branch has just established is the USB VCP.  That is the only
+    // end that can observe the host's DTR line, and usbVcpSetCtrlLineStateCb()
+    // is the only implementation of the vtable entry: serial_uart.c leaves
+    // .setCtrlLineStateCb = NULL, so serialSetCtrlLineStateCb() on ports[0]
+    // (the bridged UART) silently did nothing and the "or drop DTR to exit"
+    // the line above prints was never connected to anything.
+    // Form ported from betaflight/betaflight master (src/main/cli/cli.c).
+    if (ports[1].id == SERIAL_PORT_USB_VCP) {
+        do {
+            if (port1ResetOnDtr) {
+                serialSetCtrlLineStateCb(ports[1].port, cbCtrlLine_reset, NULL);
+                break;
+            }
 #ifdef USE_PINIO
-        || port1PinioDtr
+            if (port1PinioDtr) {
+                serialSetCtrlLineStateCb(ports[1].port, cbCtrlLine_pinIO, (void *)(intptr_t)(port1PinioDtr));
+                break;
+            }
 #endif /* USE_PINIO */
-        )) {
-        // Register control line state callback
-        serialSetCtrlLineStateCb(ports[0].port, cbCtrlLine, (void *)(intptr_t)(port1PinioDtr));
+        } while (0);
     }
 
 // XXX Review ESC pass through under refactored motor handling
```

### Why it is safe

- **Strictly opt-in.** Nothing changes unless the operator passes `reset` (or a
  PINIO index) as the fourth argument to `serialpassthrough` **and** port2 is
  the USB VCP. A plain `serialpassthrough <id> <baud>` is untouched, and so is
  the MSP passthrough path.
- **`serialSetCtrlLineStateCb` has exactly two callers in the whole tree** —
  both of them these two lines. Nothing else registers a control-line callback,
  so nothing is clobbered.
- **`ports[1].port` cannot be NULL here.** It is initialised to `cliPort`; if
  the operator overrode port2, the loop above either found an open port or
  returned after `"Port2 could not be opened."`.
- **The action is a plain MCU reset**, not a bootloader entry —
  `systemResetHard()` is `__disable_irq(); NVIC_SystemReset();`
  (`drivers/system_stm32f4xx.c:36`), the same reset `save` and `exit` perform.
- **There is no working configuration to regress**: the path is entered today
  and does nothing.

### The new behaviour to be aware of

Dropping DTR on a CDC-ACM device is an explicit host action, but **closing the
serial port is one too**. Once a `serialpassthrough … reset` session is running,
any close of the port — deliberate, or a browser tab dying — reboots the FC.
That is the intended exit; it is also a way to lose a bridge mid-operation. It
is not a new hazard for a receiver flash (a host that dies mid-write leaves a
half-written receiver either way), but heliup's `LinkSession.release()` must be
understood to reboot the aircraft during such a session.

## 6. RF-2 — let MSP passthrough hear the device

### What was wrong

`cliSerialPassthrough()` clears the bridged port's driver receive callback and
says why (`cli.c`, unchanged by this fork):

```c
            // If this port has a rx callback associated we need to remove it now.
            // Otherwise no data will be pushed in the serial port buffer!
            if ((*port)->rxCallback) {
                (*port)->rxCallback = NULL;
            }
```

`mspSerialPassthroughFn()` did not. The two sinks are exclusive in the UART ISR
(`drivers/serial_uart_stm32f4xx.c:312-321`, identically in `serial_uart_hal.c`):

```c
        if (s->port.rxCallback) {
            s->port.rxCallback(s->USARTx->DR, s->port.rxCallbackData);
        } else {
            s->port.rxBuffer[s->port.rxBufferHead] = s->USARTx->DR;
            s->port.rxBufferHead = (s->port.rxBufferHead + 1) % s->port.rxBufferSize;
        }
```

and `serialPassthrough()` (`io/serial.c:552`) reads with
`serialRxBytesWaiting()`, which counts that buffer. The CRSF driver installs a
callback when it opens the port (`rx/crsf.c:631`, `crsfDataReceive`). So MSP
passthrough to a CRSF receiver was write-only, and the failure looked exactly
like absent hardware.

**This is not a port of a Betaflight fix.** Betaflight `master` @ `c18421eb`
has the identical defect — the string `rxCallback` does not appear in its
`src/main/msp/msp.c` at all. The precedent for the change is the CLI path in
the same tree, which has done exactly this for years on the same port objects.

### The diff

```diff
--- a/src/main/msp/msp.c
+++ b/src/main/msp/msp.c
@@ -270,6 +270,25 @@ static void mspSerialPassthroughFn(serialPort_t *serialPort)
 {
     serialPort_t *passthroughPort = mspFindPassthroughSerialPort();
     if (passthroughPort && serialPort) {
+        // If this port has a rx callback associated we need to remove it now.
+        // Otherwise no data will be pushed in the serial port buffer!
+        //
+        // Same reason cliSerialPassthrough() does this (see cli.c).  The UART
+        // ISR hands a received byte to port->rxCallback *instead of* the rx
+        // ring buffer, and serialPassthrough() reads that ring buffer through
+        // serialRxBytesWaiting().  So a port whose driver installed a callback
+        // -- CRSF passes crsfDataReceive to openSerialPort(), for one --
+        // bridged write-only over MSP: the host could talk to the attached
+        // device and could never hear it, which looks exactly like absent
+        // hardware.
+        //
+        // Nothing restores the callback and nothing needs to.  This is an
+        // mspPostProcessFn and serialPassthrough() never returns, so the only
+        // way out of this state is a reboot, which re-runs rxInit() and
+        // reinstalls the driver's callback from scratch.
+        if (passthroughPort->rxCallback) {
+            passthroughPort->rxCallback = NULL;
+        }
         serialPassthrough(passthroughPort, serialPort, NULL, NULL);
     }
 }
```

### What is given up, and what happens on exit

**What is lost while passthrough runs:** the FC's own CRSF driver stops
receiving. `crsfDataReceive` is not called, so no RC frames are parsed, no
link statistics are updated, and the FC has no control input from that
receiver. **This is correct and it is not a change in kind.** `serialPassthrough()`
is a `while (1)` byte pump: the scheduler is not running, no task executes, the
FC is a wire. Today the driver keeps consuming bytes into a parser nobody will
ever read; after the patch the same bytes go to the host instead. Nothing that
was working stops working.

**Does it leak into normal operation? No, and the reason is structural.**
`mspSerialPassthroughFn` is an `mspPostProcessFn` — it runs after the MSP reply
has been sent and it **never returns**. There is no code path after it, so
there is nothing for a cleared callback to leak into. The only exit from that
state is a reboot (power cycle today; on the CLI route, RF-1's DTR drop), and a
reboot re-runs `rxInit()`/`crsfRxInit()`, which reinstalls the callback from
scratch by calling `openSerialPort()` again. **There is no state to restore and
no restoration path to get wrong.**

**Concurrency:** the ISR reads the pointer while the main loop clears it. This
is not a new question — the CLI path has cleared the same field on the same
port objects for years. A single aligned pointer store is atomic on Cortex-M;
the worst interleaving loses one byte at the moment of hand-over, and the host
is about to send a training or ping sequence anyway.

**Not fixed here:** the two other asymmetries between the MSP and CLI
passthrough entry points — MSP has no baud field, and MSP cannot open a
configured-but-closed port. Both are noted in `docs/upstream-proposals.md`
RF-2; both need protocol changes rather than one-liners; neither blocks heliup.

## 7. Building it, and what the build proved

### The command the owner should run

```sh
git clone https://github.com/hoverup/rotorflight-firmware
cd rotorflight-firmware
git checkout heliup/4.5.1
make arm_sdk_install          # downloads GCC 9.3.1 into tools/ — the version
                              # the Makefile requires; do not skip it
make STM32F405
# -> obj/rotorflight_4.5.1_STM32F405.hex
```

`STM32F405` is a unified target (`make/targets_list.mk:17-18`). The resulting
`.hex` is the same shape as the release artifact heliup already flashes, so
heliup's existing DFU path can write it unchanged.

### What was actually compiled here, and how it differs

**The official toolchain was NOT used.** `developer.arm.com` is unreachable from
the sandbox (the egress proxy answers 403 to CONNECT), so `make arm_sdk_install`
could not run. Both builds below used Ubuntu's `gcc-arm-none-eabi`
**13.2.1**, not the required **9.3.1**, invoked as:

```sh
make GCC_REQUIRED_VERSION=13.2.1 EXTRA_FLAGS="-Wno-error=enum-int-mismatch" STM32F405 -j4
```

The `-Wno-error=` is needed by the **unpatched** 4.5.1 tree as well —
`drivers/flash.c:414` trips a GCC-13-only warning
(`-Werror=enum-int-mismatch`) that GCC 9 does not emit. It has nothing to do
with either patch.

**Neither hex produced here may be flashed.** They are compile evidence, not
artifacts.

### Results

| build | result | `.text` | RAM | sha256 of `.hex` |
| --- | --- | --- | --- | --- |
| unpatched `release/4.5.1` (control) | **succeeded** | 497292 | 106884 | `481125dd…b21b609` |
| `heliup/4.5.1` (both patches), clean | **succeeded** | 497292 | 106892 | `a7a5e6ed…47f6bcdf` |

Zero errors and zero new warnings from `cli.c` or `msp.c`. Both link; both
produce a `.hex`; FLASH1 usage is 509320 B / 992 KB in both, consistent with
the ~505 KiB image `docs/m2-hardware-validation.md` records writing to the real
aircraft.

### Machine-code verification

Compiling is not the same as compiling *to the right thing*, so the generated
code was read.

**RF-2 — the field cleared is the right field.** The patched
`mspSerialPassthroughFn` compiles to:

```
 802c0c8:	6ac3      	ldr	r3, [r0, #44]	@ 0x2c     ; passthroughPort->rxCallback
 802c0ca:	b10b      	cbz	r3, 802c0d0                  ; if (…)
 802c0cc:	2300      	movs	r3, #0
 802c0ce:	62c3      	str	r3, [r0, #44]	@ 0x2c     ;   … = NULL
```

Offset `0x2c` is confirmed independently: in the **control** build, the
untouched, long-standing `(*port)->rxCallback = NULL;` inside
`cliSerialPassthrough` compiles to `ldr r3, [r7, #44]` / `str r3, [r7, #44]` —
the same offset. RF-2 clears exactly the field the CLI path has always cleared.

**RF-1 — the callback goes to the VCP.** `serialPassthrough(ports[0].port,
ports[1].port, …)` is the last statement of `cliSerialPassthrough`, which
identifies the two registers:

| | control build | patched build |
| --- | --- | --- |
| `bl serialPassthrough` args | `r0 = r6`, `r1 = r7` ⟹ `r6 = ports[0].port` | `r0 = r7`, `r1 = r6` ⟹ **`r6 = ports[1].port`** |
| callback registered on | `mov r0, r6` — `ports[0].port` (the UART) | `mov r0, r6` — **`ports[1].port` (the VCP)** |

The guard compiles to `cmp.w r9, #20` — and `SERIAL_PORT_USB_VCP = 20`
(`io/serial.h:96`). The `do { … } while (0)` is visible as the reset branch
falling through to `blx` and the PINIO branch (`cmp r5, #0` →
`ldr r1, …cbCtrlLine_pinIO`) joining the same call site, so the two are mutually
exclusive as intended. Callback addresses in the literal pool resolve to
`cbCtrlLine_reset` (`0x0801fcc4|1`) and `cbCtrlLine_pinIO` (`0x080180d0|1`).

### How to tell a patched FC from a stock one

`GIT_SHORT_REVISION_LENGTH` is 7 (`build/version.h:42`) and the build embeds
`git log -1 --format=%h`. Stock 4.5.1 reports `e69823a` over `MSP_BUILD_INFO`;
a build of `heliup/4.5.1` at `68f68658a` reports **`68f6865`**. heliup can read
this over MSP and does not have to trust a label on the workbench. The version
string stays `4.5.1` — the manifest will still evaluate the aircraft as
current, which is correct: it is 4.5.1, plus two patches.

## 8. Verified vs asserted

**Verified by reading the actual files at `release/4.5.1`** — every claim in §5
and §6 about the current code: the NULL vtable entry, the VCP being the only
implementation, the two `serialSetCtrlLineStateCb` callers, the ISR's
callback/buffer exclusivity, `crsfDataReceive` being installed by
`crsfRxInit()`, `serialPassthrough`'s `while (1)`, `systemResetHard()`'s body,
`SERIAL_PORT_USB_VCP = 20`, `GIT_SHORT_REVISION_LENGTH = 7`,
`USE_SERIAL_PASSTHROUGH` and `USE_PINIO` both being defined in
`target/common_pre.h`, and no target undefining them.

**Verified against Betaflight `master` @ `c18421eb`** — that its fix registers
on `ports[1].port`, that it splits the callback in two, that its PINIO
encoding differs from Rotorflight's, and that **its `msp.c` has the RF-2 defect
too**.

**Verified by building** — that the unpatched tree builds, that the patched
tree builds clean from scratch, and (by disassembly) that both patches generate
the intended machine code.

**Asserted, not verified:**

- **That it runs.** No patched image has been flashed to anything. Nothing
  below has been observed on silicon.
- **That dropping DTR from Chrome's Web Serial actually triggers the reset.**
  The chain (`setSignals({dataTerminalReady:false})` → CDC
  `SET_CONTROL_LINE_STATE` → `CDC_SetCtrlLineStateCb` → `cbCtrlLine_reset` →
  `systemResetHard()`) is complete in the source, and no link in it has been
  exercised.
- **That the MSP route can now read a receiver.** RF-2's argument is airtight in
  the source and has never been run against a CRSF receiver.
- **That a GCC 9.3.1 build behaves as this GCC 13.2.1 build does.** Nothing in
  the patch is version-sensitive, but the image the owner flashes will be a
  different compiler's output from the one inspected here.
- **Reproducibility.** The build is *not* reproducible: `version.c:27-28` embed
  `__DATE__`/`__TIME__`. A local build of the unpatched tag will not hash-match
  the release artifact, so "does my toolchain reproduce official builds?" is not
  a check that can be run. Do not read a hash mismatch as a problem.

## 9. Risk

**This is custom firmware for the owner's only aircraft. It has never been
flashed and never been run.** Treat everything below as a plan, not a
reassurance.

### What is actually being risked

The FC is a Goosky S2 Ultra, STM32F405. Flashing it means a mass erase and a
config restore from a fresh `diff all` snapshot (`docs/m2-hardware-validation.md`
— that path is hardware-validated: DFU entry, 505 KiB in ~32 s, 310 commands /
0 rejected on a same-version restore). So the flash mechanism is not the new
risk. The new risk is the two patches.

**Bounding the blast radius:**

- Both patches live in code paths reached **only** by an explicit passthrough
  command over USB. Neither is on the flight path, the arming path, the
  scheduler, or any driver init. Neither adds state, allocates, or runs in an
  ISR.
- RF-1 changes behaviour only when the operator types `reset` as the fourth
  argument *and* port2 is the USB VCP. Every other invocation compiles to the
  same code it did.
- RF-2 changes behaviour only inside `mspSerialPassthroughFn`, which is only
  reached after `MSP_SET_PASSTHROUGH` selects a UART — after which the FC is
  already a `while (1)` byte pump and is not flying.
- The worst credible outcome of RF-1 is an FC that resets when the host drops
  DTR at a moment the operator did not intend. The worst credible outcome of
  RF-2 is that the FC's CRSF driver stops parsing during a passthrough session
  in which it was already doing nothing useful.

**What is not bounded:** a patched image is not the image Rotorflight tested.
It was built by a different compiler than the one that built the release, and
the whole 500 KB differs from the official artifact in ways nobody has
enumerated. That is an argument for treating the first flash as a bench event
with a full pre-flight, not for treating the two hunks as the only variables.

### Before flashing

1. Take a `diff all` snapshot and keep it off the aircraft. heliup does this
   automatically (`snapshotAndEnterBootloader`) but keep a copy by hand too.
2. Build with the **official** toolchain (`make arm_sdk_install`), not the one
   used here.
3. Have the official `rotorflight_4.5.1_STM32F405.hex` **already downloaded and
   hash-checked** before starting, not as something to fetch in a panic.
4. Bench only: props off, and for the first pass motor leads disconnected.
5. After flashing, confirm over MSP that `MSP_BUILD_INFO` reports version
   `4.5.1` and the patched revision, and that the config restore reports zero
   rejected lines.
6. Confirm the aircraft arms, holds a hover on the bench with the head off, and
   that the receiver link statistics are normal — RF-2 touches the RX path's
   callback, so "RC still works in normal operation" is the check that matters
   most.

### The fallback

**Reflashing the official firmware is a complete, already-validated recovery,
and it requires nothing that does not already exist.** The manifest pins both
artifacts by URL and verified SHA-256:

| baseline | version | artifact | sha256 |
| --- | --- | --- | --- |
| `rf-2.2-stable` | 4.5.1 | `rotorflight_4.5.1_STM32F405.hex` | `c1495535a6ed22ec249457ee786d2c409ab032dcf0dff88601c65617381bcb3e` |
| `rf-2.3` | 4.6.0 | `rotorflight_4.6.0_STM32F405.hex` | `6418209baf1b67f60233024e492a423ec9abe9124f0509ea2a44bd86bf010142` |

heliup can already flash both, over the DFU path validated on this exact
aircraft. Recovery from a bad patched flash is: enter DFU (CLI `dfu`, or the
boot pin if the CLI is unreachable), mass erase, write the official 4.5.1 hex,
replay the snapshot. There is no scenario in these two patches that can prevent
DFU entry — neither touches the bootloader, the reset vector, the linker
script, or any init path.

**The one thing that must not be lost is the config snapshot.** A brick is
recoverable; a helicopter's servo trims and swashplate geometry are not, if the
only copy was on the FC.

### What would make the fork unnecessary

Upstream merging the two changes. `docs/upstream-proposals.md` holds the
write-ups; the owner deferred the PR until heliup has an MVP. If RF-1 lands in
a 4.5.x point release or in 4.6.x, the fork's `cli.c` patch is dropped and the
aircraft goes back to stock firmware with no loss. RF-2 has no upstream
precedent in either tree, so it is the one more likely to need arguing for.

Until then: **the fork is a convenience, not a dependency.** heliup works
without it — `scanElrsViaCli` is hardware-confirmed (it read
`BFPV Nano 2G4RX 4.1.0` off a real receiver) and `reconnectRequired: true` is a
correct, if tedious, answer. Nothing in heliup should be written to *require*
the patched firmware; RF-1's DTR exit belongs behind a capability check with
the replug as the fallback, exactly as it is today.

---

## 10. Other branches on this fork — crsf-schema (noted 2026-08-05)

heliup is not the only project carrying patches on
`hoverup/rotorflight-firmware`. A sibling session maintains:

    branch crsf-schema/4.5.1   commit d38c3ae
    branched from release/4.5.1 (e69823a3c185cbf1b75fd2701e938e978591a36b)

It makes the flight controller describe its own settings over MSP so a radio can
render a UI it was never programmed for — seven commands in the unallocated
`0x3E00` block, a generated `crsf_schema_blob.c` carrying one build's settings
table, and a build guard that turns a stale blob into a compile error rather
than a schema describing settings the firmware does not have.

**Theirs, not to be edited in the firmware tree** (regenerated by their
`apply.sh`, so an edit here is silently overwritten):

    src/main/msp/crsf_schema.c
    src/main/msp/crsf_schema.h
    src/main/msp/crsf_schema_blob.c

**Reserved MSP command ids `0x3E00`–`0x3E1A`.** Corrected by them on
2026-08-05 — heliup's first note undercounted. `0x3E14`/`0x3E15` are the action
protocol and `0x3E16`/`0x3E17` are tables (specified, unbuilt); `0x3E18`–`0x3E1A`
are `MSP2_SCHEMA_PERIPHERAL_ENUMERATE` / `PAGE_READ` / `PAGE_WRITE`, allocated
for the FC-relayed ESC settings path. Do not take anything else from the block.

**`apply.sh` does not interact with RF-2 or RF-3.** Confirmed by them: its only
`msp.c` edits are one `#include` next to `msp/msp_box.h` and the
`case MSP2_SCHEMA_*:` block inside `mspFcProcessOutCommandWithArg`; heliup's two
are in `mspSerialPassthroughFn` and `mspFcSetPassthroughCommand`. Apply in
either order. The one thing that would break it is reordering the includes
around `msp/msp_box.h`.

### A third patch heliup could carry: RF-3

`upstream-proposals.md` RF-3 guards `MSP_PASSTHROUGH_ESC_4WAY` against being
invoked with no port — which over telemetry it currently is, disabling the
motors and then making an undefined indirect call. heliup does not hit it (USB
always passes a real port) and so does not need it to ship, but it is a
one-hunk change in the same file as RF-2 and it is the most severe of the
three. Carry it if the fork is being built anyway.

### THREE parties now want to edit `msp.c`

Worth saying before it bites. `crsf-schema` adds an include and seven dispatch
cases; heliup's **RF-2** clears the port's `rxCallback` in
`mspSerialPassthroughFn`; and the `esc4wayProcess(NULL)` defect in §2.2 of
`ota-feasibility.md` wants a guard in the arm right next to it. All three are
small and none overlap textually, but they land in one file on one fork, and
their `apply.sh` refuses to patch when the handler's switch and the
dispatcher's switch disagree. Coordinate before merging, and keep the seven
`case MSP2_SCHEMA_*` labels together.
