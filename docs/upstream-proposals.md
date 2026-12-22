# Upstream proposals

Things heliup currently works around that belong in somebody else's tree.
Written 2026-08-05 for the owner to decide on. **Nothing here has been sent to
anyone**; no issue, no PR, no message.

Sources are pinned:

| tree | ref | resolved |
| --- | --- | --- |
| `rotorflight/rotorflight-firmware` | `master` | `b92aac00447be724078eb4c2c95619c8faa7e4bf` |
| `betaflight/betaflight` | `master` | `c18421eb5b63fcdc153cad76650f6ecd0ffd66cc` |
| `ExpressLRS/ExpressLRS` | `4.1.0` | `a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6` |
| `ExpressLRS/targets` | — | `8c636b3c641178458009326dbcefef3627b8530c` |
| `ExpressLRS/web-flasher` | `master` | read 2026-08-05 |

Line numbers are from those refs. Every quoted line was read from the file, not
recalled.

Ranked by what they would buy an operator, best first.

---

## RF-1. `serialpassthrough`'s DTR exit is registered on a port that cannot deliver it

**Severity: this is the single largest cost in heliup's receiver UI, and the
fix is one identifier.**

### The problem

Every receiver operation heliup performs costs the operator a physical unplug
and replug of the USB cable, because `serialPassthrough()` never returns:

```c
/* src/main/io/serial.c:552 */
void serialPassthrough(serialPort_t *left, serialPort_t *right, serialConsumer *leftC, serialConsumer *rightC)
{
    ...
    while (1) {
        // TODO: maintain a timestamp of last data received. Use this to
        // implement a guard interval and check for `+++` as an escape sequence
        // to return to CLI command mode.
```

heliup's own docs treat that as immovable — `ElrsScanResult.reconnectRequired`
is hard-coded `true`, `probeElrsBootloader` says the same, and
`docs/ui-rx-tx-design.md` §4.1 spends a whole step budgeting the replug.

But `cliSerialPassthrough` already **advertises** an exit:

```c
/* src/main/cli/cli.c:1626 */
    char *resetMessage = "";
    if (port1ResetOnDtr && ports[1].id == SERIAL_PORT_USB_VCP) {
        resetMessage = "or drop DTR ";
    }

    cliPrintLinef("Forwarding, power cycle %sto exit.", resetMessage);
```

and it has the handler:

```c
/* src/main/cli/cli.c:1443 */
static void cbCtrlLine(void *context, uint16_t ctrl)
{
    ...
    if (!(ctrl & CTRL_LINE_STATE_DTR)) {
        systemResetHard();
    }
}
```

The registration is on the wrong port:

```c
/* src/main/cli/cli.c:1628-1635 */
    if ((ports[1].id == SERIAL_PORT_USB_VCP) && (port1ResetOnDtr
#ifdef USE_PINIO
        || port1PinioDtr
#endif
        )) {
        // Register control line state callback
        serialSetCtrlLineStateCb(ports[0].port, cbCtrlLine, (void *)(intptr_t)(port1PinioDtr));
    }
```

`ports[0]` is the UART being bridged. `ports[1]` is the CLI port — the USB VCP,
the only end that can observe the host's DTR line. And the setter is a silent
no-op for a port whose driver does not implement it:

```c
/* src/main/drivers/serial.c:92 */
void serialSetCtrlLineStateCb(serialPort_t *serialPort, void (*cb)(void *context, uint16_t ctrlLineState), void *context)
{
    // If a callback routine for changes to control line state is supported by the underlying
    // driver, then set the callback.
    if (serialPort->vTable->setCtrlLineStateCb) {
        serialPort->vTable->setCtrlLineStateCb(serialPort, cb, context);
    }
}
```

```c
/* src/main/drivers/serial_uart.c:303 */
        .setCtrlLineStateCb = NULL,
        .setBaudRateCb = NULL,
```

Only the VCP driver implements it (`src/main/drivers/serial_usb_vcp.c:84`,
vtable entry at `:211`). So on the guarded path — port2 IS the VCP, the operator
DID type `reset` — the callback is handed to a UART, dropped on the floor, and
the firmware prints "or drop DTR to exit" for a mechanism that is not connected
to anything.

### The evidence that this is a bug and not a design choice

Betaflight, the parent tree, registers it on `ports[1]`:

```c
/* betaflight src/main/cli/cli.c:1759-1772 */
    if (ports[1].id == SERIAL_PORT_USB_VCP) {
        do {
            if (port1ResetOnDtr) {
                serialSetCtrlLineStateCb(ports[1].port, cbCtrlLine_reset, NULL);
                break;
            }
#ifdef USE_PINIO
            if (port1PinioDtr >= 0) {
                serialSetCtrlLineStateCb(ports[1].port, cbCtrlLine_pinIO, (void *)(intptr_t)(port1PinioDtr));
                break;
            }
#endif /* USE_PINIO */
        } while (0);
    }
```

Betaflight also split the one callback into two — `cbCtrlLine_reset` (resets the
FC) and `cbCtrlLine_pinIO` (drives a PINIO pin from DTR, for resetting an
attached device). Rotorflight still has them fused into one function that does
both, which is the second half of the same divergence: with the fused version,
asking for a PINIO reset of the attached device ALSO resets the flight
controller.

### Proposed change

Port Betaflight's form. Minimally:

```diff
-        serialSetCtrlLineStateCb(ports[0].port, cbCtrlLine, (void *)(intptr_t)(port1PinioDtr));
+        serialSetCtrlLineStateCb(ports[1].port, cbCtrlLine, (void *)(intptr_t)(port1PinioDtr));
```

Preferably the whole Betaflight hunk, so the PINIO and reset cases stop being
the same callback.

#### Written and verified against the fork, 2026-08-05 — NOT PUSHED

The one-line form above is written, and every claim in this section was checked
against `hoverup/rotorflight-firmware` at `b92aac0` (master) rather than from
memory:

| claim | where |
| --- | --- |
| the callback is registered on `ports[0]` | `src/main/cli/cli.c:1634` |
| the guard has just established `ports[1]` is the USB VCP | `src/main/cli/cli.c:1628` |
| the UART driver supplies no callback | `src/main/drivers/serial_uart.c:303` — `.setCtrlLineStateCb = NULL` |
| so the setter silently does nothing | `src/main/drivers/serial.c:96` |

The patch is `rf-1-dtr-exit.patch` (one identifier plus a comment stating why).

**It could not be pushed from the session that wrote it.** The git proxy serves
public reads for this fork but refuses to inject a push credential for a
repository outside the session's authorised set:

```
remote: access denied by the git proxy: hoverup/rotorflight-firmware is not in
this session's authorized repository set, so the proxy will not inject a
credential for it. To fix, add the repository to the session's sources.
```

Adding it requires `add_repo`, which returns `MCP error -32003: requires
approval` — the session's own permission gate, before any call reaches GitHub.
So this is a permissions task, not an engineering one: the patch is finished.

### Why it is safe

- **Strictly opt-in.** Nothing changes unless the operator passes the literal
  `reset` (or a prefix of it — `cli.c:1506` compares with `strlen(tok)`) as the
  fourth argument to `serialpassthrough`, AND port2 is the USB VCP. Neither the
  MSP passthrough path nor a plain `serialpassthrough <id> <baud>` is touched.
- **The action is a plain MCU reset**, not a bootloader entry:
  `systemResetHard()` is `__disable_irq(); NVIC_SystemReset();`
  (`src/main/drivers/system_stm32f4xx.c:36`). It is the same reset the FC
  performs on `save` or `exit`.
- **The current behaviour is unreachable-as-documented**, so there is no
  working configuration to regress — the code path exists, is entered, and does
  nothing.
- Dropping DTR on a CDC-ACM device is an explicit host action. It does not
  happen during normal use; on the browser side it takes
  `SerialPort.setSignals({ dataTerminalReady: false })`.

### Who benefits besides heliup

- **The ExpressLRS Configurator and `BFinitPassthrough.py`.** Their whole
  passthrough flash flow ends with the FC stuck in a byte pump; today the
  instruction to users is to power-cycle.
- **Anyone flashing a VTX, a GPS or an ESC over `serialpassthrough`.**
- **The message itself.** Right now the firmware tells operators a thing that
  is not true, which is its own bug.

### What heliup would do with it

`scanElrsViaCli`, `probeElrsBootloader` and the receiver flash would issue
`serialpassthrough <id> 420000 rxtx reset`, and end with a DTR drop instead of
"unplug the aircraft". `reconnectRequired` would become a fallback rather than
a guarantee. **heliup has not tested this** — it cannot, until the firmware
change exists — so the flows keep the replug until a bench run says otherwise.

### The `+++` TODO, evaluated and rejected

`serial.c:569` proposes an in-band escape instead. It is the worse answer for
this problem: a receiver flash pushes arbitrary binary through the pump
(SLIP-framed ESP blocks contain every byte value), so an in-band sequence needs
a guard interval to be safe, and a guard interval means a flash that stalls for
the guard duration can be torn down mid-write. The out-of-band DTR line has
neither failure mode. Recommend the TODO be closed by RF-1 rather than
implemented.

---

## RF-2. MSP serial passthrough cannot read a receiver whose driver owns the UART callback

**Severity: this is why heliup's receiver detection needs a CLI descent, and
why it costs a replug that the MSP route would not.**

### The problem

Two passthrough entry points exist and they are not equivalent.

The CLI one clears the driver's receive callback first, with a comment saying
exactly why:

```c
/* src/main/cli/cli.c:1605-1609 */
            // If this port has a rx callback associated we need to remove it now.
            // Otherwise no data will be pushed in the serial port buffer!
            if ((*port)->rxCallback) {
                (*port)->rxCallback = NULL;
            }
```

The MSP one does not:

```c
/* src/main/msp/msp.c:275-280 */
static void mspSerialPassthroughFn(serialPort_t *serialPort)
{
    serialPort_t *passthroughPort = mspFindPassthroughSerialPort();
    if (passthroughPort && serialPort) {
        serialPassthrough(passthroughPort, serialPort, NULL, NULL);
    }
}
```

The UART ISR delivers a byte to the callback **instead of** the ring buffer —
the two are exclusive:

```c
/* src/main/drivers/serial_uart_stm32f4xx.c:313-318 */
        if (s->port.rxCallback) {
            s->port.rxCallback(s->USARTx->DR, s->port.rxCallbackData);
        } else {
            s->port.rxBuffer[s->port.rxBufferHead] = rbyte;
            s->port.rxBufferHead = (s->port.rxBufferHead + 1) % s->port.rxBufferSize;
        }
```

(identically in `serial_uart_hal.c:333`), and `serialPassthrough` reads with
`serialRxBytesWaiting()`, which counts that buffer. The CRSF driver installs a
callback when it opens the port:

```c
/* src/main/rx/crsf.c:644-653 */
    serialPort = openSerialPort(portConfig->identifier,
        FUNCTION_RX_SERIAL,
        crsfDataReceive,
        rxRuntimeState,
        crsfBaudrate,
        CRSF_PORT_MODE,
        ...
```

So over `MSP_SET_PASSTHROUGH` a host can **write** to a CRSF receiver and can
**never hear it**, however healthy the link. The failure looks exactly like
absent hardware.

heliup's workaround is `scanElrsViaCli`: enter CLI mode, `serial`, parse the
listing, `serialpassthrough`. That is more code, more parsing of
human-formatted output, and it burns the FC's CLI — which on a Betaflight
lineage FC is also the thing that can `save` and `dfu`, so an operator who
wanted a config snapshot in the same session has to be handed it in the same
descent (`docs/ui-rx-tx-design.md` §4.1 step 2 exists purely because of this).

### Proposed change

Do in `mspSerialPassthroughFn` what `cliSerialPassthrough` already does:

```diff
 static void mspSerialPassthroughFn(serialPort_t *serialPort)
 {
     serialPort_t *passthroughPort = mspFindPassthroughSerialPort();
     if (passthroughPort && serialPort) {
+        // Otherwise no data will be pushed in the serial port buffer and the
+        // bridge is write-only (see cliSerialPassthrough).
+        if (passthroughPort->rxCallback) {
+            passthroughPort->rxCallback = NULL;
+        }
         serialPassthrough(passthroughPort, serialPort, NULL, NULL);
     }
 }
```

### Why it is safe

- `mspSerialPassthroughFn` is an `mspPostProcessFn`: it runs after the MSP
  reply has gone out, and it **never returns**. There is nothing downstream to
  restore the callback for. The FC leaves this state by rebooting, which re-runs
  `crsfRxInit` and reinstalls the callback from scratch.
- Nulling the callback is exactly what the CLI path has done for years on the
  same port objects, so the concurrency question (an ISR reading the pointer
  while the main loop clears it) is not new. A single aligned pointer store is
  atomic on Cortex-M; the worst interleaving loses one byte at the moment of
  hand-over, and the client is about to send a training sequence anyway.
- The receiver protocol is dead during passthrough either way — the FC is a wire.
  Today the driver keeps consuming bytes into a parser nobody will read.

### Who benefits besides heliup

Anything that wants a two-way conversation with a serial device over MSP
without taking the CLI: the Betaflight/Rotorflight configurators' own
passthrough features, ESC telemetry tooling, VTX config tools. The asymmetry is
a trap — the two entry points look interchangeable and one of them silently
cannot listen.

### Two smaller asymmetries in the same function, noted but not proposed

Both are real; neither is worth a patch on its own, and both would need
protocol changes rather than one-line ones:

1. **No baud control.** `cliSerialPassthrough` calls
   `serialSetBaudRate(*port, ports[i].baud)` on an already-open port
   (`cli.c:1594`). `MSP_SET_PASSTHROUGH` has no baud field at all — its payload
   is `(mode, argument)` (`msp.c:288-291`) — so the MSP route always inherits
   whatever the driver opened. For CRSF that happens to be right (420000, from
   `CRSF_BAUDRATE` in `src/main/rx/crsf_protocol.h:30`). For anything else it is
   luck.
2. **It cannot open a closed port.** `mspFindPassthroughSerialPort()` resolves
   through `findSerialPortUsageByIdentifier()` and returns
   `portUsage->serialPort`, which is NULL when the function is configured but
   not currently open; the CLI path opens it (`cli.c:1574`, defaulting to 57600
   at `:1566`). So MSP passthrough to a UART that is configured-but-idle reports
   "no matching UART" and looks like a wiring fault.

If a maintainer wanted one change rather than three, extending
`MSP_SET_PASSTHROUGH` with an optional u32 baud and routing both entry points
through a shared helper would settle all three at once. That is a bigger ask
and heliup does not need it.

---

## RF-3. `MSP_PASSTHROUGH_ESC_4WAY` over telemetry calls a NULL port and does not return

**Severity: highest of the three.** RF-1 and RF-2 are things that do not work.
This one is an undefined indirect call, on an aircraft, after the motors have
been prepared.

### The problem

`mspFcProcessCommand` returns a post-process function that the caller invokes
once the response is sent. The 4-way arm sets one:

```c
/* src/main/msp/msp.c:307-315 */
    case MSP_PASSTHROUGH_ESC_4WAY:
        sbufWriteU8(dst, esc4wayInit());
        if (mspPostProcessFn) {
            *mspPostProcessFn = esc4wayProcess;
        }
        break;
```

Over a serial link the caller passes the port. **Over telemetry it passes
nothing:**

```c
/* src/main/telemetry/msp_shared.c:152-158 */
    mspPostProcessFnPtr mspPostProcessFn = NULL;
    if (mspFcProcessCommand(mspSharedDescriptor, &requestPacket, &responsePacket,
                            &mspPostProcessFn) == MSP_RESULT_ERROR) { … }
    if (mspPostProcessFn) {
        mspPostProcessFn(NULL);
    }
```

`esc4wayProcess` stores that NULL and reads from it immediately:

```c
/* src/main/io/serial_4way.c:633-648, 393-398 */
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

`serialRxBytesWaiting` dereferences with no check —
`return instance->vTable->serialTotalRxWaiting(instance);`
(`src/main/drivers/serial.c:62`) — and `vTable` is the first member of
`serialPort_t`. So the FC loads a word from address 0. **On an F405 booting from
flash, address 0 is aliased to 0x08000000**, so this is not a clean fault: it
reads the image's initial stack-pointer word, treats it as a vtable pointer,
loads a function pointer from wherever that lands, and calls it. The outcome is
undefined and it is certainly not a working 4-way session.

**And the ESCs have already been prepared when it happens:**

```c
/* src/main/io/serial_4way.c:137-156 */
uint8_t esc4wayInit(void)
{
    … setEscInput(escCount); setEscHi(escCount); …
    motorDisable();
    return escCount;
}
```

So the sequence on any aircraft whose MSP arrives over telemetry is: disable the
motors, then jump somewhere undefined.

### The evidence that this is an oversight and not a design choice

**Its two neighbours in the same switch both handle a NULL port.** They are the
only other arms that set a post-process function:

```c
/* msp.c:275-280 */   mspSerialPassthroughFn — if (passthroughPort && serialPort)
/* msp.c:352-354 */   mspRebootFn           — UNUSED(serialPort)
```

One tests it, one explicitly declares it unused. The 4-way arm is the odd one
out, and it is the only one of the three that dereferences.

### Proposed change

Refuse rather than proceed, in the shape the serial arm already uses:

```diff
     case MSP_PASSTHROUGH_ESC_4WAY:
+        // 4-way owns a byte stream and cannot run without a port. Callers that
+        // have none (telemetry) must get a refusal, not a NULL dereference.
+        if (!mspPostProcessFn) {
+            sbufWriteU8(dst, 0);
+            break;
+        }
         sbufWriteU8(dst, esc4wayInit());
-        if (mspPostProcessFn) {
-            *mspPostProcessFn = esc4wayProcess;
-        }
+        *mspPostProcessFn = esc4wayProcess;
         break;
```

Note the ordering: `esc4wayInit()` must NOT run when the command is going to be
refused, because it is what disables the motors. The existing code calls it
first and decides afterwards.

That is the minimum. Better still, and independent of it, is a guard inside
`esc4wayProcess` itself — `if (!mspPort) return;` before `port = mspPort` —
because the caller contract is the thing that has already been broken once.

**A caveat this proposal must carry:** `mspPostProcessFn` being non-NULL means
*the caller can accept a post-process function*, which is not identical to *a
port exists*. It is the right discriminator for the telemetry path as written
(it passes NULL for the whole pointer), and it is what the serial arm keys on
too. A maintainer may prefer an explicit capability flag; the important part is
that the telemetry path stops reaching `ReadByte`.

### Why it is safe

- **No working configuration is regressed.** The path being guarded currently
  ends in an undefined indirect call. There is nothing to preserve.
- **Serial MSP is untouched.** It passes a real `mspPostProcessFn` and a real
  port, so it takes the same branch it does today.
- **The refusal is already expressible.** `esc4wayInit()` returns the ESC count,
  and `0` is the existing "no ESCs" answer, which every 4-way client already
  handles.

### Who benefits besides heliup

Anyone who sends MSP over CRSF, ELRS, or any telemetry transport — which is
every Lua script on a handset, and crsf-schema's whole premise. The command is
reachable from those paths today and answers with a crash.

### What heliup would do with it

Nothing directly: heliup drives 4-way over USB, where a real port is always
passed, so heliup does not hit this. It is raised because heliup's OTA
feasibility work found it while establishing that ESC flashing over the air is
not possible, and a defect of this severity should not sit in a research
document.

**Until it is fixed, any wireless MSP transport must refuse
`MSP_SET_PASSTHROUGH` at the CLIENT** — the firmware will not refuse it. That
is recorded in `ota-feasibility.md` §5 as a build constraint for heliup.

### Not verified

No patched firmware has been built or run. The analysis is from reading
`release/4.5.1`; the address-0 aliasing argument is F405-specific and the
outcome on another MCU may differ in kind (a clean HardFault rather than an
undefined call) without differing in consequence.

## ELRS-1. A version cannot be turned into a firmware artifact without private knowledge

**Severity: this is why `packages/manifest/data/manifest.json` contains no
`elrs` artifact and why heliup cannot pin a receiver image the way it pins an
FC or an ESC one.**

### The problem

ExpressLRS publishes no firmware binaries on GitHub — not per-target, not
per-family, not a bundle. Release assets for
[4.1.0](https://github.com/ExpressLRS/ExpressLRS/releases/tag/4.1.0) are
`elrs.lua` plus GitHub's two auto-generated source archives, and
`.github/workflows/build.yml` at that tag has no release-upload step of any
kind — no `softprops/action-gh-release`, no `gh release`, nothing that touches
`/releases/`. Its only publication step (`:256`, "Upload firmware bundle to
ExpressLRS artifactory") pushes to an S3 bucket keyed by commit SHA:

```yaml
# build.yml:274
aws s3 cp --endpoint-url $AWS_ENDPOINT_URL firmware.zip \
    s3://expresslrs/ExpressLRS/$GITHUB_SHA/firmware.zip
```

and then builds and uploads `s3://expresslrs/ExpressLRS/index.json` (`:278-289`)
by shelling out to `git tag --list --format '"%(refname:short)":
"%(objectname)",'` — a `{"branches": {...}, "tags": {"4.1.0": "<sha>"}}` map
that is the only link from a version to a URL, and it is documented nowhere.
Both official consumers hardcode the host: the web flasher's
`get_artifacts.sh` and the Configurator's `CloudBinariesCache.download()`
(`baseURL = https://artifactory.expresslrs.org`).

Consequences for a third-party tool:

1. It cannot resolve a version to bytes without reading two CI files to
   reverse-engineer the contract, and both could change without notice.
2. It cannot pin a hash to a version, because the object it would hash is a zip
   whose byte-stability is undocumented. The upload is guarded by
   `if [ "$IS_TAG" = "true" ] || [ "$ARTIFACT_EXISTS" = "false" ]`
   (`build.yml:271`) — so a re-run of a **tag** build overwrites the object
   unconditionally, and zip containers record mtimes.
3. The layout half of the problem is worse: `hardware.zip` is a single mutable
   object rewritten on every push to `ExpressLRS/targets` master, and the web
   flasher deliberately "Always use latest hardware files".

`docs/firmware-acquisition.md` §3a records all six reasons this keeps ELRS out
of heliup's manifest. Five of them survive any amount of network access; this
proposal addresses the two that upstream can fix.

### Proposed change

In rough order of effort, any one of which helps:

1. **Attach `firmware.zip` to the GitHub release** for tagged builds, or a
   `sha256sums.txt` for it. One extra step in the existing `firmware` job. This
   alone makes a version pinnable by every downstream tool, forever, with
   GitHub's own availability guarantees rather than one S3 endpoint's.
2. **Document the artifactory contract** — `index.json`'s shape, the
   `<sha>/firmware.zip` path, and whether an object is immutable once written —
   as a short page under `docs/`. Right now the shape is inferred from the
   workflow that writes it and the two tools that read it; nobody outside the
   project has ever been told it is stable.
3. **Tag `ExpressLRS/targets`** on each ExpressLRS release, so `targets.json`
   and the layout files can be pinned to the same version as the firmware. The
   repo is ordinary git; a commit-pinned raw URL is already stable and hashable
   (heliup pins `8c636b3c…`), but a tag would let a downstream tool track
   releases rather than commits.

### Why it is safe

None of these change what is built, what is flashed, or how the official tools
work. (1) and (3) are additive CI/tagging; (2) is documentation. The
Configurator and web flasher keep reading artifactory exactly as they do now.

### Who benefits besides heliup

Every third-party ExpressLRS tool, and the project's own supply-chain story: a
release with published hashes is one a user can verify. Rotorflight already
does this — `rotorflight_4.5.1_STM32F405.hex` and friends are release assets —
which is why heliup can pin FC firmware by hash and cannot pin receiver
firmware at all.

### What could not be checked

`artifactory.expresslrs.org` is unreachable from this environment (the egress
proxy answers 403 to CONNECT), so **no ELRS firmware binary was ever
downloaded**, and the byte-stability question in reason 2 above is open rather
than answered. Say so if this is ever raised upstream.

---

## ELRS-2. The web flasher does not write the `prior_target_name` trailer that the build system does

**Severity: low, and it may be deliberate. Reported for consistency, not as a
defect claim.**

### The problem

`UnifiedConfiguration.py: appendToFirmware()` ends with:

```python
    if config is not None and 'prior_target_name' in config:
        firmware_file.write(b'\xBE\xEF\xCA\xFE')
        firmware_file.write(config['prior_target_name'].upper().encode())
        firmware_file.write(b'\0')
```

122 of the 326 entries in `targets.json` (@ `8c636b3c`) carry a
`prior_target_name`. It exists because `WebUploadDataHandler`
(`src/lib/WIFI/devWIFI.cpp:848`) scans an uploaded image for the **running**
firmware's `"\xBE\xEF\xCA\xFE" TARGET_NAME` and `WebUploadResponseHandler`
(`:811`) refuses to call `Update.end()` without it, answering
`{"status": "mismatch"}`.

The browser flasher's `src/js/configure.js` (`ExpressLRS/web-flasher@master`)
reimplements `appendToFirmware` — `#findFirmwareEnd` at `:147`, `#configureESP`
at `:191` writing product 128 / lua 16 / options 512, and `download()` at `:265`
appending the 2048-byte layout and then the logo — and stops there. The string
`prior_target_name` does not appear in the file. So an image configured by the
web flasher and uploaded over WiFi to a receiver still running a pre-unified
vendor build gets a mismatch, where the same image from the Python path would
not.

(Do not be misled by `Configure.#MAGIC` at `configure.js:5`. It is
`BE EF BA BE CA FE F0 0D`, eight bytes, used by `#find_patch_location` for the
STM32 patching path — a different marker for a different job, not the four-byte
target-name magic.)

### Proposed change

Either add the trailer to `configure.js`, or add a comment there saying why it
is intentionally absent.

### Why it might be intentional

The web flasher's README lists the WiFi route as struck through; its live
routes (UART, Betaflight passthrough, STLink) overwrite the whole flash and
nothing inspects the image on the way in, so the trailer would be inert. **That
is an inference from the two sources, not a statement found in either** — hence
"reported for consistency".

### Status in heliup

Closed on heliup's side as of 2026-08-05: `appendElrsOptions` takes
`priorTargetName` and writes the trailer, and a test drives the receiver's own
matcher over the output rather than heliup's reader. See
`packages/upstream/src/flash/elrsOptions.ts`.

---

## Not proposed, and why

- **"Let the ESP8285 ROM read flash."** It is mask ROM. Nothing upstream can
  change it; `read_flash_slow` raises `NotImplementedInROMError` outside ESP32
  because the command does not exist, not because esptool declined to implement
  it. The fix available to heliup is to upload esptool's stub loader, which is
  heliup's work, not anyone else's.
- **"Have ExpressLRS report its running UID over CRSF."** It would let the
  serial route check a bind phrase the way `GET /config` does, which is the one
  thing Route B cannot do. Rejected as a proposal for now because it is a
  protocol addition with a security argument attached (the UID is the binding
  secret for a phrase-bound link, and CRSF has no authentication), and because
  Route A already solves the problem for the operator who can use WiFi. Worth
  reconsidering only if Route A turns out to be unusable in practice.
- **"Make `CheckUpdateFlashedUid` refuse to overwrite a stored bind."**
  `RxConfig::Load()` → `CheckUpdateFlashedUid()` (`config.cpp:901`) replaces the
  stored UID whenever a flashed options block carries one and the
  flash-discriminator has changed. That is what makes a wrong bind phrase
  destructive rather than merely useless. But it is also exactly how an operator
  rebinds by re-flashing, which is the documented workflow. Changing it would
  break more than it fixed. The right place to catch a wrong phrase is before
  the write, which is Route A's job.
