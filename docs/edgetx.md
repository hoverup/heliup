# EdgeTX — the handset, and why heliup can package-manage it

heliup's shipped manifest pins `edgetx` as `>=2.10` with no `recommended`, which
makes `planUpgrade` emit a `manual` action — "update EdgeTX with its vendor
tool". The owner's objection is right: *"punting on EdgeTX seems weak, surely we
can package manage a FAT filesystem."* heliup already package-manages a FAT
filesystem, for the Rotorflight Lua suite, with an install receipt and a
per-file ownership model (`packages/core/src/radio/`). This document establishes
what pointing that machinery at EdgeTX actually requires.

Everything below is transcribed from upstream source at a named path, or read
out of a release artifact that was downloaded and hashed here. **Anything not
verified says so** — §9 is the list. No EdgeTX radio was on the bench; every
claim about a running handset is a claim about the code that runs on it.

Sources, all checked 2026-08-05:

- `EdgeTX/edgetx` @ `nightly` (`2520c90`, `VERSION 3.0.0-dev`) and at tags
  `v2.9.0`, `v2.10.0`, `v2.11.0`, `v2.12.2`.
- `EdgeTX/edgetx-sdcard` @ `master`, tags `v2.4.0-rc1` … `v2.12.1`.
- `EdgeTX/edgetx-sdcard-sounds` @ `main`, tags via `git ls-remote`.
- `EdgeTX/buddy` @ `9cbe78d` — the reference implementation of "provision an
  EdgeTX SD card", and the only place the SD-content ↔ sound-pack pairing rule
  is written down.
- `rotorflight/rotorflight-lua-scripts` @ `release/2.3.0`,
  `rotorflight/rotorflight-firmware` @ `release/4.5.1` and `release/4.6.0`.
- Release artifacts, downloaded and hashed (§4).

## The short version

| | what heliup does today | what the evidence says |
| --- | --- | --- |
| SD content version | reads `/edgetx.sdcard.version` (`parseSdContentVersion`) | correct, but it is **one of three** markers, and the other two are the useful ones |
| Who enforces SD content ↔ firmware | — | **nobody.** No check exists in EdgeTX at any tag from 2.9.0 to 2.12.2. Missing content is silent, per file |
| Firmware artifact | none | one `edgetx-firmware-v<version>.zip` per release, 28 MB, containing every radio; **no per-radio asset** |
| Artifact key | — | the **FLAVOUR** (`tx15`), which is exactly what `radio.yml`'s `board:` already gives heliup |
| Filename key | — | a *different* string (`x9dp2019-` vs flavour `x9d+2019`) plus a **git SHA** — not derivable from the version |
| Firmware install route | — | **two, disjoint, decided per radio at compile time**: a `.bin` into `/FIRMWARE` on the SD card, or a `.uf2` onto a USB mass-storage volume |
| DFU | `WebDfuTransport` exists, mass-erase at `0x08000000` | **must not be pointed at a radio.** On the reference handset the firmware is at `0x90000000` in QSPI and a mass erase there wipes 8 MiB |
| Reading the radio over USB | `Radio.edgetxSerial` | **not obtainable, and worthless if it were** — on all non-QSPI radios the USB serial number is the literal constant `00000000001B` |
| Identity | `HELIUP/radio.json` on the card | **still the only durable one.** SD-card-only identification is the truth, not a fallback |

**Recommendation, up front: heliup should place files, not flash.** §2e.

## 1. What actually breaks for a real operator

### 1a. Nothing enforces anything. That is the whole problem.

A whole-tree, case-insensitive grep of `EdgeTX/edgetx` @ `nightly` for
`sdcard.version` / `sdcardversion` / `SD_CARD_VERSION` / `sdVersion` returns
**translation strings only**. `radio/src/sdcard.h` fetched at `v2.9.0`,
`v2.10.0`, `v2.11.0` and `v2.12.2` contains no version constant of any kind —
no `REQUIRED_SDCARD_VERSION`, no `checkSDVersion()` — and neither does the main
translation unit (`opentx.cpp` at 2.9.0, `edgetx.cpp` at 2.12.2).

The one survivor is a translation string, `TR_WRONG_SDCARDVERSION`
(`radio/src/translations/i18n/en.h:809`, "Expected version: "), defined in all
21 language files. It has **no consumer**: `grep -rn STR_WRONG_SDCARDVERSION`
over `radio/src` outside `translations/` returns nothing at `nightly`. Its
survival in the translation files is a good part of why people still believe
EdgeTX validates its SD card. It does not. (*When* it lost its consumer was not
established — the clone available here is shallow and the pickaxe search could
not run. It is unused now, at the four tags checked and at `nightly`, which is
what matters.)

So the failure mode is not a refusal. It is silence.

### 1b. The concrete mechanism: a bitset of available sounds

`referenceSystemAudioFiles()` (`radio/src/audio.cpp:237`) enumerates
`/SOUNDS/<lang>/SYSTEM/`, and for each `.wav` it finds, looks the basename up in
a compiled-in table `audioFilenames[]` (`radio/src/audio.cpp:150` — `hello`,
`bye`, `thralert`, `lowbatt`, `rxko`, `modelpwr`, …) and sets a bit in
`sdAvailableSystemAudioFiles`. Files the firmware knows about and the card does
not have simply have their bit clear, and the event plays nothing.

There is no error, no log, no screen. A firmware that adds a prompt on a card
with an older voice pack is **mute for that event**, and the only way an operator
finds out is by not hearing something they were not listening for.

The same shape applies to the rest of the tree. The firmware creates only what
it must — `sdCheckAndCreateDirectory` is called for `RADIO`, `MODELS`,
`TEMPLATES`, `PERS_TEMPL_PATH`, `BACKUP`, and the log/screenshot paths
(`storage/sdcard_common.cpp:56-57`, `sdcard_yaml.cpp:547`, `logs.cpp:109`,
`gui/screenshot.cpp:85`). It never creates `SOUNDS`, `THEMES`, `LAYOUTS`,
`WIDGETS`, `IMAGES`, `SCRIPTS` or `FIRMWARE`. Those come from the SD-content
package or they are absent, and absent is not an error to EdgeTX.

### 1c. Where the version marker lives — and there are three of them

`parseSdContentVersion` reads `/edgetx.sdcard.version` and that is right as far
as it goes. It is **not the whole story**, and the part heliup is missing is the
more useful part.

| file | written by | contents | read by |
| --- | --- | --- | --- |
| `/edgetx.sdcard.version` | the ZIP itself (`sdcard/global/…`, rsynced into every variant by `generate.sh`) **and** EdgeTX Buddy | ZIP: `2.12.1\n`. Buddy: the release **tag**, e.g. `v2.12.1` | nothing on the radio |
| `/edgetx.sdcard.target` | **Buddy only** (`sdcardJobs.ts:317-321`) | the radio id, e.g. `tx15` | nothing on the radio |
| `/SOUNDS/edgetx.sounds.version` | **Buddy only** (`sdcardJobs.ts:323-329`) | the sounds release tag | nothing on the radio |

Three consequences heliup has to handle:

1. **The same card can say `2.12.1` or `v2.12.1` depending on who wrote it.**
   The ZIP ships the bare number; Buddy writes `pack.version.toString()`, which
   is the GitHub tag it fetched (`graph/sdcard/index.ts:578-583` → `writeMeta`).
   heliup's `tryParseVersion` accepts a leading `v`, so this is survivable —
   but a string comparison against a manifest pin is not.
2. **`edgetx.sdcard.target` is corroboration heliup currently throws away.** It
   is the same identifier space as `radio.yml`'s `board:` — `sdcard.json`'s
   second column with the trailing character stripped (`sdcardAssets.ts:65-70`:
   `id: id.slice(0, id.length - 1)`), i.e. `"tx15-"` → `tx15`, and
   `set(FLAVOUR tx15)` in `radio/src/targets/tx15/CMakeLists.txt:66`. A card
   whose `edgetx.sdcard.target` disagrees with its `radio.yml` `board:` has been
   moved between handsets — the same signal `ensureRadioIdentity` already
   reports as `boardChanged`, available a second way.
3. **The sound pack is versioned separately from both.** Its own repo, its own
   tags, and it lags: at the time of writing EdgeTX firmware is at `v2.12.2`,
   `edgetx-sdcard` at `v2.12.1`, and `edgetx-sdcard-sounds` at `v2.12.0`.

### 1d. The pairing rule, as upstream's own tool states it

Buddy is the only place the compatibility relation is written down, and it does
**not** relate anything to the firmware. `findBestReleaseForPack`
(`graph/sdcard/index.ts:277-295`) picks the sounds release for a *pack*:

```ts
sortedReleases.find(
  (r) =>
    (semver.valid(r.tag_name) && semver.valid(packVersion) &&
     semver.major(r.tag_name) === semver.major(packVersion) &&
     semver.minor(r.tag_name) <= semver.minor(packVersion) &&
     r.prerelease === isPrerelease) ||
    r.tag_name === packVersion
);
```

Same major, **minor no greater than** the pack's, matching prerelease flag. That
is "the newest sounds that are not ahead of the card contents". Nothing anywhere
in Buddy compares either to the firmware version. The convention that they track
each other is a convention of the release process — all three repos tag `v2.12.x`
— not a checked invariant, which is exactly why they can and do drift by a patch
release.

## 2. How EdgeTX firmware actually gets installed

**There are two routes and a radio gets exactly one of them, decided at compile
time.** This is the single most important fact in this document, and the
reference handset is on the less obvious side of it.

`radio/src/bootloader/boot.cpp:142-146`:

```c
#if !defined(FIRMWARE_FORMAT_UF2)
  bootloaderMenu();
#else
  bootloaderUF2();
#endif
```

`FIRMWARE_FORMAT_UF2` is set by exactly eight targets
(`grep -l "FIRMWARE_FORMAT_UF2 YES" radio/src/targets/*/CMakeLists.txt`):
`c14`, `pa01`, `st16`, `stm32h7s78-dk` (a dev kit), `t15pro`, `t22`, `tx15`,
`tx16smk3`. **The RadioMaster TX15 is one of them.**

### 2a. Route A — `.bin` into `/FIRMWARE`, flashed from the bootloader menu

For everything else (`tx16s`, `boxer`, `zorro`, `t20`, `x9d+2019`, …):

- `bootloaderMenu()` calls `sdInit()`, then `openFirmwareDir()` →
  `f_chdir(getFirmwarePath())` where `FIRMWARES_PATH` is `/FIRMWARE`
  (`radio/src/sdcard.h:47`).
- `findNextBinFile` (`bin_fw_files.cpp:118`) accepts **only** names ending
  `.bin`, case-insensitively, skipping hidden/system/directory entries.
- `openFirmwareFile` seeks past `BOOTLOADER_SIZE`, reads 4096 bytes, and
  requires `isFirmwareStart()` — a vector-table sanity check only (stack pointer
  in RAM, first two ISR vectors in flash: `flash_driver.cpp:228`). No CRC, no
  signature.
- `getFileFirmwareVersion` then scans the first 1024 bytes of that block for the
  literal `edgetx-`/`opentx-` and splits out the flavour and version
  (`stamp.cpp:100`, `bin_fw_files.cpp:227`).
- The SD card readme shipped in every package says it plainly:
  *"You can put firmware for your modules or radio in this folder. Files in this
  folder are NOT automatically applied."* (`FIRMWARE/readme.txt`, c480x320 v2.12.1.)

**The flavour check is drawn, not enforced.** `bootloaderDrawScreen` prints
`TR_BL_INVALID_FIRMWARE` when `strcmp(tag.flavour, FLAVOUR)` differs
(`gui/colorlcd/boot_menu.cpp:374`; `gui/common/stdlcd/boot_menu.cpp:111`
via `checkFirmwareFlavor`). But the state machine that decides to flash is
`menuFlashFile` (`boot_menu.cpp:70-86`), and it returns `1` on
`EVT_KEY_LONG(KEY_ENTER)` as long as `valid != FC_ERROR` — where `valid` came
from `checkFirmwareFile`, which only ran `isFirmwareStart`. **A long press on
ENTER over another radio's firmware flashes it.** The screen says INVALID and
the radio writes it anyway.

That is the argument for heliup owning this step: if heliup puts a file in
`/FIRMWARE`, heliup is the last check that it belongs to this radio.

### 2b. Route B — `.uf2` onto a USB mass-storage volume (the TX15's route)

`bootloaderUF2()` (`boot_uf2.cpp:39`) registers SD storage and then waits for
USB. When plugged, the bootloader enumerates as mass storage with **two LUNs**
(`usbd_storage_msd.cpp:57-75`): LUN 0 is the SD card, LUN 1 is a synthetic
"GhostFAT" volume. The host copies a `.uf2` file onto LUN 1 and the bootloader
decodes the blocks as they are written (`uf2_fat_get_state()`).

The GhostFAT volume is self-describing (`drivers/uf2_ghostfat.cpp:84,145-166`):

- volume label `EDGETX_UF2`
- `INFO_UF2.TXT`:
  ```
  UF2 Bootloader <VERSION>
  Board-ID: <FLAVOUR>
  Date: <DATE>
  ```
- `INDEX.HTM` (redirects to edgetx.org), `CURRENT.UF2`

**This is a directory pick and a file write.** It is the File System Access API,
which heliup already speaks (`packages/app/src/radio/fsVolume.ts`), and the
destination *names itself* before heliup writes a byte.

There is no `/FIRMWARE` route on a UF2 radio. `bootloaderMenu()` is not compiled
in. And the running firmware's own SD manager has the UF2 update **disabled by
upstream**, with the reason in the source (`gui/colorlcd/radio/radio_sdmanager.cpp:365-372`):

```c
if (!strcasecmp(ext, FIRMWARE_EXT)) {
//TODO: Find out why UF2FirmwareUpdate is bricking
#if !defined(FIRMWARE_FORMAT_UF2)
      if (isBootloader(fullpath)) { ... }
#endif
```

heliup must not reinvent that path.

### 2c. What a `.uf2` contains — verified against the real artifact

`tx15-3673c51.uf2` (from `edgetx-firmware-v2.12.2.zip`), 2,903,552 bytes,
5671 blocks of 512. Standard UF2 magics (`0x0A324655`, `0x9E5D5157`,
`0x0AB16F30`), 256-byte payloads, `flags` carry `extensionTagsPresent`
(`0x8000`) and no family id.

Three address regions:

| region | size | what |
| --- | --- | --- |
| `0x08000000`–`0x08010000` | 65,536 | STM32H750 **internal** flash: the bootloader (`BOOTLOADER_SIZE 0x10000`, `boards/rm-h750/board.h:34`) |
| `0x2001FFFC`–`0x20020000` | 4 | the reboot block — see below |
| `0x90000000`–`0x90152600` | 1,385,984 | **QSPI external** flash: the firmware |

Every block carries two UF2 extension tags, and the first block is enough to
identify the file (`radio/util/elf2uf2.py:18-20`, and confirmed byte-for-byte in
the artifact):

```
tag 0x650D9D (device)  = "tx15"
tag 0x9FC7BC (version) = "edgetx-v2.12.2 (3673c518)"
```

Those come straight from CMake (`radio/src/CMakeLists.txt:772-786`):

```cmake
--device "${FLAVOUR}" --version "edgetx-${VERSION_TAG} (${GIT_STR})"
```

The reboot block is EdgeTX's own extension, tag `0xE60835`. In the real file:
`flags=0x8001` (notMainFlash + extensions), `addr=0x2001FFFC`, payload the four
bytes `42 44 46 55` = `"BDFU"`, extension payload LE `0x08000000`. `elf2uf2.py:248-257`
builds it with `b"BDFU"` and the `.bootloader` section start; `"BDFU"` read as a
little-endian word is `0x55464442`, which is **`REBOOT_CMD_DFU`**
(`boot.cpp:36`). Nothing in EdgeTX's own code ever writes that value — it
arrives from the host, in the file. That is how the DFU path in the bootloader
is reached.

### 2d. DFU exists, and heliup's DFU transport must not be pointed at a radio

On QSPI radios the bootloader's DFU mode registers exactly one media
(`boards/rm-h750/extflash_driver.cpp:86,142-150`):

```c
#define MEDIA_DESC_STR "@External Flash   /0x90000000/128*064Kg"
```

VID/PID `0483:DF11`, product string `"<USB_NAME> DFU"`
(`usbd_desc.c:102-106,320-322`) — the same ids as the ST system bootloader, a
different device. Internal flash is not exposed, so that interface cannot brick
the bootloader; the 8 MiB it *can* erase is the firmware.

heliup's `WebDfuTransport` (`packages/app/src/transport/webdfu.ts`) hardcodes
`ST_DFU_INTERFACE = 0`, `STM32_FLASH_BASE = 0x08000000`, and a **mass erase**
(`DFUSE_CMD_ERASE` with no address) before writing. Every one of those is wrong
for a radio:

- on a QSPI radio the address is `0x90000000` and the mass erase covers 8 MiB of
  external flash;
- on a classic radio (`tx16s`, STM32F429) `0x08000000` is right, but the mass
  erase takes the **EdgeTX bootloader** with it, and the recovery for that is
  not a re-run — it is the ST system bootloader and a hardware procedure;
- neither case has any memory-map awareness or post-write verification.

EdgeTX Buddy does drive UF2 over DFU, and correctly: it walks the UF2's address
ranges, flashes each at its own start address, and treats the reboot range as a
"now reboot into DFU" instruction between ranges
(`buddy/src/shared/backend/services/flashJobs.ts:262-286`). That is a real
implementation of a hard thing, and heliup has none of it.

### 2e. Recommendation: **place files. Do not flash the handset.**

heliup should implement the SD/mass-storage route and should not implement DFU
for radios. The reasoning, in the order it matters:

1. **A bricked handset has no recovery path heliup can offer.** Every other
   device in the fleet does. An ESC recovers over 4-way passthrough; a receiver
   recovers over WiFi or passthrough; an FC recovers over DFU because the ST
   system bootloader is in mask ROM. A radio whose EdgeTX bootloader has been
   mass-erased needs a hardware procedure, and it is also the device that every
   other recovery is performed *with*. `docs/handoff.md` §2 says backup before
   every change because rollback is the trust feature; there is no backup of a
   handset's internal flash that heliup can take.
2. **File placement is heliup's demonstrated competence.** `planLuaSync` /
   `applyLuaSync` already do plan-then-apply on a FAT card with per-file
   ownership, a receipt, a backup sink, and a refusal to touch anything outside
   a declared footprint. Placing one `.bin` in `/FIRMWARE` — a directory whose
   own readme says its contents are not automatically applied — is strictly less
   dangerous than what heliup already does to `SCRIPTS/RF2`.
3. **The operator's confirmation is the safety feature, not the friction.** The
   bootloader's flash needs a deliberate long press on a screen showing the
   flavour and version it parsed out of the file. That is a second, independent
   human check on the thing heliup got right in software — the same
   two-independent-failures posture as `planAm32Flash` plus
   `checkAddressWritable()`.
4. **heliup adds the check the radio does not do.** §2a: the bootloader draws
   INVALID FIRMWARE and flashes anyway. heliup can refuse to *place* a file
   whose embedded flavour is not this radio's, which removes the wrong file from
   the menu the operator is choosing from. That is real value, available today,
   with no write to anything that can brick.
5. **Doing DFU properly means reimplementing Buddy's UF2 range walker plus a
   per-radio memory map, and validating it on hardware heliup does not have.**
   The AM32 layer is the precedent: a spec-derived implementation got six
   separate details wrong and only real hardware found them
   (`docs/m5-hardware-validation.md`). The blast radius there was an ESC.

The honest framing is the one the question offers: **heliup becomes a file
placer for the handset, not a flasher.** That is not a smaller product. It
covers the SD content, the sound pack, the Lua suite and the firmware *file* —
four of the five things that go on that card — and it leaves exactly one step to
the operator, the one where their hardware is at stake.

If the DFU route is ever built, the order should be: classic `.bin` radios only,
never a mass erase, a per-target erase map, and a hardware validation document
before it ships. Not first.

## 3. What heliup can read about a connected radio

**SD-card-only identification is the truth.** This is not a fallback; it is the
answer, and the registry's `Radio.edgetxSerial` field is the part that should
carry a warning.

### 3a. There is no useful USB serial number

`usbd_desc.c:71-73`:

```c
#if defined(FIRMWARE_QSPI)
#define USB_SIZ_STRING_SERIAL               0x1A
#else
#define USBD_SERIALNUMBER_FS_STRING         "00000000001B"
#endif
```

On every non-QSPI radio — which is most of them — the USB serial number string
is the constant `00000000001B`. It is identical on every unit of every model. On
QSPI radios `Get_SerialNum()` derives it from the STM32 96-bit unique id
(`usbd_desc.c:512-528`), which *is* an identity, and is also the one case where
the radio has a DFU interface at all.

`Radio.edgetxSerial` in `packages/core/src/registry/types.ts` therefore cannot be
populated for the general case, and must never be treated as a uniqueness key.

### 3b. The USB modes, and what a browser can see of each

`enum usbMode` (`radio/src/hal/usb_driver.h:31-42`) is Unselected / Joystick /
Mass storage / Serial / DFU. Per-mode ids and product strings from
`usbd_desc.c:76-106`, with `USB_NAME` per target
(`targets/tx15/usb_descriptor.h:25` = `"RadioMaster TX15"`):

| mode | ids | product string | reachable from a browser |
| --- | --- | --- | --- |
| Mass storage | `0483:5720` | `… Mass Storage` / `… Bootloader` in BOOT | as a **filesystem** (File System Access API). Not as a USB device: mass storage is a protected interface class in the WebUSB specification |
| Joystick (HID) | `1209:4F54` | `… Joystick` | no — HID is also protected |
| Serial (CDC) | `0483:5740` | `… Serial Port` | yes, as a Web Serial port — but see below |
| DFU (QSPI only) | `0483:DF11` | `… DFU` | WebUSB, in principle |

Manufacturer string is `"OpenTX"` on all of them.

### 3c. The CLI is not a version source

EdgeTX has a CLI and it is compiled into release builds for the colour targets
(`set(CLI ON CACHE BOOL "Enable CLI")` in `targets/tx15/CMakeLists.txt:135`,
`horus`, `tx16smk3`, `st16`, `t15pro`, `pa01`, `t22`, `pl18`, `c14`). It is not
the Rotorflight CLI:

- **There is no `version` command.** `cliCommands[]` (`radio/src/cli.cpp:1848`)
  is `beep`, `ls`, `read`, `readsd`, `testsd`, `play`, `reboot`, `set`,
  `serialpassthrough`, `help`, plus `gps`/`bt`/`spacemouse`/`jitter` behind
  their own defines and a block of `#if defined(DEBUG)` commands.
- **There is no banner.** `cliTask()` calls `cliPrompt()`, which writes exactly
  `"> "` (`cli.cpp:214-218`). Nothing announces the firmware.
- Reaching it needs two operator settings — USB mode set to Serial, and the VCP
  port's function set to `UART_MODE_CLI` (`dataconstants.h:256`) — and even then
  the only version-bearing thing it could do is `read /RADIO/radio.yml`, which
  is the file heliup already reads off the card.

### 3d. So: the card, and what it can and cannot prove

`inspectRadioSdCard` already gets this right and its module comment is worth
re-reading. The ranking, restated with the evidence above:

1. **`/RADIO/radio.yml` `semver:` and `board:`** — written by the firmware
   (`YAML_CUSTOM("semver", nullptr, w_semver)`, reader `nullptr`). Strongest
   available signal, and it lags a reflash until the pilot next saves a setting.
2. **`/edgetx.sdcard.target`** (Buddy-written) — corroborates `board:` and is
   present on any card Buddy provisioned.
3. **`/edgetx.sdcard.version`, `/SOUNDS/edgetx.sounds.version`** — the content
   generations, not the firmware.
4. **`/HELIUP/radio.json`** — heliup's own id. Identifies the *card*.

One new option this document opens up: when a UF2 radio is sitting in its
bootloader, LUN 1 carries `INFO_UF2.TXT` with `Board-ID: <flavour>` and the
bootloader's own version. That is a live reading from the hardware, obtained the
same way heliup reads the SD card, and it is the one moment a radio tells heliup
what it is rather than what its card remembers.

## 4. Artifact availability and licensing

### 4a. What EdgeTX publishes

**Firmware — one bundle per release, no per-radio asset.**

```
https://github.com/EdgeTX/edgetx/releases/download/v2.12.2/edgetx-firmware-v2.12.2.zip
sha256 a97a9d869d1dd163839689c79f20f2c117149d8099c8f7f886acf21d9c716860   (28,251,376 bytes)
```

Pattern confirmed at `v2.10.0` (18,587,214 B) and `v2.11.0` (26,174,720 B).
`GET .../v2.12.2/tx15-3673c51.uf2` is **404** — the per-target files exist only
inside the zip. The zip holds 42 images plus `fw.json` and `LICENSE`, named
`<prefix>-<git short sha>.{bin,uf2}`:

```
tx15-3673c51.uf2      2,903,552   sha256 fb5a2d769554ae30532e1b63a546f3e894e18133f336e5721ab811c719ac9136
tx16s-3673c51.bin     1,595,376   sha256 a8e3c588c968d58d0544e65c69907b960cd6bfb6a04376e630ba049543a00a3b
boxer-3673c51.bin       533,676   sha256 cb4bf574e140b7dcafe2ac333367597d243b3950e3554943eb3b280e309c10cd
x9dp2019-3673c51.bin    510,128   sha256 5c7b7face1c639001a05aef5aa4a90d933fe3c2c8508481f49586152a6df0c53
```

The name comes from `tools/build-gh.sh`:
`fw_name="${target_name}-${GIT_SHA_SHORT}"`. **So the filename is keyed by a
commit, not a version** — the same structural problem `docs/firmware-acquisition.md`
§3a documents for ExpressLRS, except that here the version→sha map is resolvable
(the zip's own file list), because the zip is the addressable thing.

**SD content — one ZIP per screen geometry.**

```
https://github.com/EdgeTX/edgetx-sdcard/releases/download/v2.12.1/c480x320.zip
sha256 7543714675ea37f20dd48448c1dd09a80b599b5b5ba56f159bdfb7319230b773   (2,403,376 bytes, 272 files)

https://github.com/EdgeTX/edgetx-sdcard/releases/download/v2.12.1/bw128x64.zip
sha256 9cbd143da3523b256c1cd08842fe6184101210074e998016b6f99c0871539bb5   (37,438 bytes)
```

The radio→variant map is `sdcard.json` in that repo, fetched at a tag — which is
exactly what Buddy does (`sdcardAssets.ts:52`). `["RadioMaster TX15", "tx15-",
"c480x320"]`. `c480x320.zip` contains `edgetx.sdcard.version` = `2.12.1\n` and
`SOUNDS/` containing only a `README.txt`.

**Sound packs — one ZIP per voice, in a third repo.**

```
https://github.com/EdgeTX/edgetx-sdcard-sounds/releases/download/v2.12.0/edgetx-sdcard-sounds-en-2.12.0.zip
sha256 a4b93ff46eb7188b23f7883eba607ef2ac2d5d5b29bcd55c9baafac117a31883   (24,668,691 bytes, 747 files)
```

Name from `release.py:154`:
`edgetx-sdcard-sounds-{variant}-{version}.zip` where `version` is the tag minus
its `v` (`build_release.yml:43`). `sounds.json` is published alongside as an
asset. Tags via `git ls-remote`: `v2.4.0` … `v2.12.0`, plus a rolling `latest`
prerelease.

The archive unpacks straight onto the card root: every path is
`SOUNDS/en/…`, with 212 files under `SOUNDS/en/SYSTEM/`. That is exactly the
directory `referenceSystemAudioFiles()` enumerates (`SOUNDS_PATH` is
`/SOUNDS/en`, `SYSTEM_SUBDIR` is `SYSTEM` — `radio/src/sdcard.h:43,45`), and
`SYSTEM/hello.wav`, `lowbatt.wav`, `thralert.wav`, `rxko.wav` and `modelpwr.wav`
are all present and all named in `audioFilenames[]`. §1b's failure mode is
therefore a complete chain: a pack that lacks a name the firmware knows is a bit
that stays clear.

**A single language directory is also the cleanest managed footprint on the
card** — cleaner than the Lua suite's, which has to share `SCRIPTS/TOOLS` and
`WIDGETS` with everyone else.

**Verdict: yes, addressable by URL with a stable hash.** All three follow the
shape `scripts/vendor-artifacts.mjs` already handles. The awkwardness is the
28 MB firmware bundle for one 1.6 MB file, which is a bandwidth problem and not
a correctness one.

### 4b. Licensing

- **Firmware**: GPL**v2**-only. Every source file carries
  `License GPLv2: http://www.gnu.org/licenses/gpl-2.0.html`, and the release zip
  ships GPLv2 as `LICENSE`. `docs/handoff.md` §5 is right that this is
  source-incompatible with heliup's GPL-3.0 and irrelevant because heliup only
  moves binaries. Redistribution obligations are real but easy here: the
  corresponding source is exactly the commit named in the filename
  (`tx15-3673c51.uf2` → `EdgeTX/edgetx@3673c51`), so a source offer is one URL.
- **Sound packs**: GPLv2 (`LICENSE` in `edgetx-sdcard-sounds`).
- **SD content**: **no licence file at all.** `EdgeTX/edgetx-sdcard` at `master`
  has no `LICENSE`, no `COPYING`, and no licence statement in its README. This
  is the case the manifest's `redistributable: false` + `fetchFromVendorUrl`
  flag exists for — heliup should link to the upstream asset rather than vendor
  it, until someone gets that clarified upstream. It is also worth an issue.

## 5. The compatibility question — EdgeTX ↔ Lua suite ↔ Rotorflight

This is the part that makes EdgeTX worth managing at all, and the current
`>=2.10` pin is wrong in **both** directions.

### 5a. What the Lua suite actually requires

From `rotorflight-lua-scripts` @ `release/2.3.0`:

- **README.md:17** — *"EdgeTX 2.5.0 or OpenTX 2.3.12 or later transmitter
  firmware"*. That is upstream's own floor for the scripts, and it is five minor
  versions below heliup's pin.
- **The 2.3.0 suite ships widgets that need 2.11.** `WIDGETS/RfTool` and
  `WIDGETS/RfStats` are in the release ZIP (205 files) and are part of
  `LUA_SUITE_OWNED_DIRS`. `RfTool/main.lua` opens with:
  ```lua
  if lvgl == nil then
      return { name = name, options = { },
               create = function() end,
               refresh = function() lcd.drawText(10, 10, "LVGL support required", COLOR_THEME_WARNING) end }
  end
  ```
  and `F/canUseLvgl.lua` states the version explicitly:
  ```lua
  return lcd.setColor and (select(3, getVersion()) >= 3 or (select(3, getVersion()) == 2 and select(4, getVersion()) >= 11))
  ```
  README.md:71 says the same in prose: *"If you have a color radio running
  EdgeTX 2.11 or higher, then you can use the RF Tool widget"*.
- **The suite adapts rather than refuses.** `getVersion()` returns
  `(VERSION, RADIO_VERSION, major, minor, revision, "EdgeTX")`
  (`radio/src/lua/api_general.cpp:176-185`, `VERSION_OSNAME` at line 65), and
  the suite branches on it: `rf2.lua:45` `isEdgeTx = select(6, getVersion()) == "EdgeTX"`,
  `ui_lcd.lua:27` `useKillEnterBreak` differs at 2.11. Nothing in the suite
  refuses to load on an old EdgeTX. It just quietly does less.

So `>=2.10` is simultaneously **too high** (the scripts work from 2.5.0, and a
pilot on 2.10 gets told nothing is wrong when their RfTool widget is a grey box
saying "LVGL support required") and **too low** (the widgets in the very suite
the baseline installs need 2.11).

> ### CORRECTION 2026-08-05 — do NOT tighten the pin to `>=2.11`
>
> The paragraph above draws the wrong conclusion from its own evidence, and the
> recommendation in §5c that follows from it was not applied.
>
> Checked against the real `rotorflight-lua-scripts-2.3.0.zip` — the artifact
> the `rf-2.3` baseline now pins, hash `55e108a1…`. `SCRIPTS/RF2/tool.lua` is the
> entry point, and it does this:
>
> ```lua
> local canUseLvgl = rf2.executeScript("F/canUseLvgl")()
> if canUseLvgl then
>     local settings = rf2.loadSettings()
>     if settings["useLvgl"] == nil or settings["useLvgl"] == 1 then useLvgl = true end
> end
>
> if useLvgl then
>     run = rf2.executeScript("ui_lvgl_runner")
> else
>     run = rf2.executeScript("ui_lcd")      -- <- the fallback
> end
> ```
>
> **The suite runs `ui_lcd` on anything below 2.11.** `canUseLvgl` is a feature
> guard with a working alternative behind it, not a requirement — its own
> comment says "*Use* LVGL graphics on colour radios with EdgeTX 2.11 or
> higher", and `ui_lcd.lua:27` adapts the same way for `useKillEnterBreak`.
> This section says as much two paragraphs earlier ("the suite adapts rather
> than refuses… it just quietly does less") and then recommends a floor that
> contradicts it.
>
> `compatible` in heliup's manifest means KNOWN-GOOD, and a configuration where
> the flight-critical tooling works and one optional widget draws a labelled
> placeholder is not incompatible. Pinning `>=2.11` would make heliup tell every
> operator on 2.10 to update their handset for a cosmetic loss the widget
> already reports on screen. That is the "invites a flash off a reading heliup
> never understood" failure in a different costume.
>
> **What would justify a change**, and neither is established here:
>
> - a version below which the suite genuinely fails to LOAD. The only hard
>   refusal found anywhere in the suite is against MSP API < 12.06
>   (`ui_init.lua:22`) — which is a statement about the FLIGHT CONTROLLER, not
>   the handset;
> - a verified origin for the `2.5.0` figure. It is attributed to upstream prose
>   here but was not traced to a released artifact, and §9 already lists "which
>   EdgeTX release first shipped `lvgl`" as undetermined — that uncertainty
>   applies to this number too.
>
> The right shape once the floor IS known is `compatible` at the truthful floor
> with `recommended` naming the version that gets the widgets — that split is
> exactly what `compatible`/`recommended` is for. **Do not add `recommended`
> before the placement flow exists**: a recommended version heliup cannot
> install turns a clean manual step into a plan action with `artifact-missing`
> and a blocker, which is worse than what is there now.
>
> The pin is unchanged at `>=2.10` pending evidence.

### 5b. The suite↔FC relation is not expressed in firmware versions at all

`ui_init.lua:22`:

```lua
if apiVersion < 12.06 then
    returnTable.t = "This version of the Lua\nscripts can't be used\nwith the selected model\nwhich has version "..apiVersionAsString.."."
```

The suite's one hard refusal is against the **MSP API version**, not the
Rotorflight firmware version, and it branches on `>= 12.07`, `>= 12.08` and
`>= 12.09` across `mspEscSensorConfig.lua`, `mspGovernorProfile.lua`,
`mspTelemetryConfig.lua`, `mspSmartFuel.lua`. The mapping:

| Rotorflight firmware | `API_VERSION_MAJOR.MINOR` (`src/main/msp/msp_protocol.h:57-58`) |
| --- | --- |
| `release/4.5.1` | 12.8 |
| `release/4.6.0` | 12.9 |

Both clear the 12.06 floor. heliup already reads `MSP_API_VERSION` off the FC,
so this relation is *available* and currently unused.

### 5c. Can the manifest express it? Partly — and the gap is specific

What works today, unchanged:

```jsonc
"edgetx": { "compatible": ">=2.11", "recommended": "2.12.2" }
```

`planUpgrade` → `actionForDevice` compares the detected version against
`compatible` with era semantics and, when it fails, emits an action with
`target = recommended`. For `device === 'radio'` the action kind is `flash`
(only `radio-sd` becomes `sync-files`). With `recommended` present the operator
gets a real target instead of "go use EdgeTX Buddy", which is the whole
complaint.

~~Correcting the pin is a one-line manifest change and it is the highest-value
thing in this document.~~ **Superseded — see the correction in §5b.** The 2.3.0
suite falls back to `ui_lcd` below 2.11 rather than refusing, so `>=2.11` is a
feature threshold and not a compatibility floor. The pin stays `>=2.10` until
a version the suite genuinely fails to load on is established.

Three things the manifest genuinely cannot express, in order of how much they
cost:

1. **`ResolvedBaseline.artifactFor` is only consulted for `device === 'fc'`**
   (`planner.ts:115-132`). An `artifacts.edgetx.targets` block keyed by flavour
   would parse and validate — the schema already allows `edgetx` under
   `artifacts` and the target key pattern `^[A-Za-z0-9_-]+$` accepts `tx15` —
   and `planUpgrade` would never look at it. Fixing this means letting `radio`
   resolve an artifact from a *radio-side* target key, which `PlanRadioInput`
   does not carry (it has `detected` and nothing else; the aircraft equivalent is
   `hardwareTarget`). That is the single change that turns the EdgeTX action
   from "here is a version" into "here is a file".
   - Note the flavour is **not** URL-safe in general: `x9d+2019` contains `+`,
     and the schema's target-key pattern would reject it. §6.
2. **A component's requirement on another component cannot be stated.** A baseline is
   a flat list of pins; there is no way to write "lua-suite 2.3.x needs edgetx
   >= 2.11" or "lua-suite 2.3.0 needs MSP API >= 12.06". Today the relation is
   encoded by a human choosing consistent pins, and the `>=2.10` pin is the
   evidence that this fails silently. The minimal honest fix is a `requires`
   block on a component spec, evaluated by the planner into a blocking warning
   *before* anything is flashed:
   ```jsonc
   "lua-suite": { "compatible": "2.3.x", "recommended": "2.3.0",
                  "requires": { "edgetx": ">=2.11" } }
   ```
   That is a schema change and a planner change, and it is what "catch 'your
   handset is too old for this Lua suite' BEFORE an operator flashes anything"
   actually costs. It is also the only mechanism that would let the shared-radio
   rule (`shared-lua-conflict`, `planner.ts:192-205`) reason about the handset.
3. **MSP API version is not a component.** `COMPONENT_IDS` is the five firmware
   projects; the API version is a property of one of them. Expressing the suite's
   real refusal condition means either a derived-fact table (RF version → API
   version) in the manifest, or reading `MSP_API_VERSION` at detect time and
   checking it against a `requires` entry. The second is better: heliup already
   has the reading, and a table would be another thing to keep in sync.

### 5d. What the operator would see, once the pin is right

Today: a radio on EdgeTX 2.10.5 with Lua suite 2.3.0 plans clean. The RfTool
widget is inert, the operator does not know why, and the Doctor CUJ has nothing
to say.

With `edgetx: { compatible: ">=2.11", recommended: "2.12.2" }`, the same radio
plans a `manual`-or-`flash` action on the `radio` device naming a version, and
`buildDeviceTree` shows the handset as out of date next to the suite that needs
it. With §5c(2) as well, the Lua sync itself carries a blocker that names the
handset, before the card is touched.

## 6. Traps, each of which has bitten a project like this

- **The flavour is not `[a-z0-9]`.** `set(FLAVOUR x9d+2019)`
  (`targets/taranis/CMakeLists.txt:62`) and `x9d+` at line 75. Confirmed in the
  artifact: `x9dp2019-3673c51.bin` carries the stamp
  `edgetx-x9d+2019-2.12.2 (3673c518)`. This is the same class of mistake as
  ELRS's `prior_target_name` (`CLAUDE.md`): assume a character class and heliup
  refuses real hardware. It also means the manifest's artifact-target key
  pattern cannot hold a raw flavour.
- **The release filename prefix is NOT the flavour.** `fw.json` and
  `sdcard.json` say `x9dp2019-`; the flavour is `x9d+2019`. They agree for most
  targets and disagree for exactly the ones with punctuation. This is
  `boardName` vs `targetName` all over again — the bug that made every plan from
  a real detection resolve no artifact. Worse, the two can differ in *shape*:
  `x9e-hall-3673c51.bin` carries the stamp `edgetx-x9e-2.12.2 (3673c518)`, so
  the filename prefix contains a hyphen the flavour does not — and a hyphen is
  the character the bootloader's own parser splits the flavour on. Parsing a
  flavour out of a filename is wrong twice over.
- **`t15` and `tx15` are one character apart and on opposite routes.** The
  Jumper T15 is a colour radio built from `targets/horus` and ships
  `t15-3673c51.bin`; the RadioMaster TX15 sets `FIRMWARE_FORMAT_UF2` and ships
  `tx15-3673c51.uf2`. Colour does not imply UF2, and a substring match between
  those two names hands an operator the wrong file for the wrong route.
- **Colour and b&w builds stamp the version differently.** Colour uses
  `VERSION_TAG`, b&w uses `VERSION_PREFIX VERSION` (`stamp.cpp:82-94`), so the
  same release produces `edgetx-tx16s-v2.12.2 (3673c518)` **with** a `v` and
  `edgetx-boxer-2.12.2 (3673c518)` **without** one. Both verified in the
  artifact. A parser that requires `v` rejects half the fleet.
- **The git string in the stamp is 8 characters; the one in the filename is 7.**
  `GIT_STR` is `3673c518`; `git rev-parse --short HEAD` gave `3673c51`. Never
  compare them for equality.
- **`edgetx.sdcard.version` can carry a `v`.** The ZIP writes `2.12.1`; Buddy
  writes the tag `v2.12.1`. Same card, same meaning, two spellings.
- **heliup's `EDGETX_BOARD_NAMES` has the wrong key for the X9D+ 2019.**
  `layout.ts:219` maps `x9dp2019`, but a real radio writes `board: x9d+2019`.
  Harmless — `inspectRadioSdCard` falls back to reporting the flavour verbatim —
  but the name never appears. (Not fixed here: `layout.ts` is owned by another
  change in flight.)
- **`SOUNDS` is not in the SD-content package.** `c480x320.zip` ships
  `SOUNDS/README.txt` and nothing else. A card provisioned only from the SD
  package is a mute radio, and this is the most common real-world "I unzipped
  the card contents and it still doesn't talk".
- **FAT32 only.** The upstream README is explicit: *"FAT32-formatted (NOT
  exFAT!) SD Card (preferably smaller than 32GB)"*.

## 7. What was implemented

`packages/upstream/src/radio/edgetx.ts` (new; nothing existing was modified), with
colocated tests. All of it is read-only or plan-only except one function that
writes exactly one new file and refuses to overwrite anything.

- **`findEdgeTxStamps` / `parseEdgeTxStamp`** — the `edgetx-<flavour>-<version> (<git>)`
  stamp, parsed the way the radio's own bootloader parses it
  (`stamp.cpp:100`, `bin_fw_files.cpp:227`). Accepts `opentx-`, accepts a
  flavour containing `+`, accepts a version with or without `v`.
- **`isUf2` / `parseUf2`** — UF2 blocks, extension tags, contiguous address
  regions, the EdgeTX reboot block. Field layout from `radio/util/elf2uf2.py`
  and cross-checked against `buddy/src/shared/uf2/uf2.ts`; values verified
  against `tx15-3673c51.uf2`.
- **`inspectEdgeTxFirmwareImage`** — format, flavour, version, git revision, and
  the regions, as `Observed<>` so an unreadable image is never mistaken for a
  wrong one.
- **`edgeTxInstallRoute`** — the eight UF2 flavours from
  `radio/src/targets/*/CMakeLists.txt`, so heliup can say which route a radio
  has. An unknown flavour returns `undefined` and the caller refuses.
- **`inspectEdgeTxProvisioning`** — reads `/edgetx.sdcard.target` and
  `/SOUNDS/edgetx.sounds.version`, the two Buddy markers `inspectRadioSdCard`
  does not.
- **`planEdgeTxFirmwarePlacement` / `applyEdgeTxFirmwarePlacement`** — pure plan,
  then a single write into `/FIRMWARE`. Refuses: a flavour mismatch against the
  card, a `.uf2` bound for `/FIRMWARE` (the bootloader lists only `.bin`, and
  the in-firmware UF2 update is disabled upstream for bricking), an image with
  no readable stamp, a radio whose route heliup does not know, and any
  destination that already exists.

### Verified against the real release, not only against fixtures

The 35 colocated tests build fixtures from captured field values (the block-0
extension area and the reboot block are asserted byte-for-byte against the hex
read out of `tx15-3673c51.uf2`). Separately, the built module was run against
**nine real images from `edgetx-firmware-v2.12.2.zip`**, and got every field
right:

| file | format | flavour | version | git | route | stamps |
| --- | --- | --- | --- | --- | --- | --- |
| `tx15-3673c51.uf2` | uf2 | `tx15` | `v2.12.2` | `3673c518` | uf2-mass-storage | `0x800029e`, `0x900002a8` |
| `tx16smk3-3673c51.uf2` | uf2 | `tx16smk3` | `v2.12.2` | `3673c518` | uf2-mass-storage | same offsets |
| `st16-3673c51.uf2` | uf2 | `st16` | `v2.12.2` | `3673c518` | uf2-mass-storage | same offsets |
| `tx16s-3673c51.bin` | bin | `tx16s` | `v2.12.2` | `3673c518` | sd-bootloader | 434, 131520 |
| `t15-3673c51.bin` | bin | `t15` | `v2.12.2` | `3673c518` | sd-bootloader | 434, 131520 |
| `boxer-3673c51.bin` | bin | `boxer` | `2.12.2` | `3673c518` | sd-bootloader | 398, 33168 |
| `t20-3673c51.bin` | bin | `t20` | `2.12.2` | `3673c518` | sd-bootloader | 398, 33168 |
| `x9dp2019-3673c51.bin` | bin | **`x9d+2019`** | `2.12.2` | `3673c518` | sd-bootloader | 398, 33168 |
| `x9e-hall-3673c51.bin` | bin | **`x9e`** | `2.12.2` | `3673c518` | sd-bootloader | 398, 33168 |

The three UF2s each decoded to two main-flash regions plus the reboot block
(`0x2001fffc` → jump `0x08000000`, payload `"BDFU"`), and the QSPI region sizes
came out 1,385,984 / 1,477,120 / 1,357,312 bytes. The last two rows are the
whole reason the flavour is taken from the image and never from the filename.

## 8. What this does NOT do

- No DFU. No WebUSB. §2e.
- No write to the GhostFAT volume. The `INFO_UF2.TXT` reader is not implemented
  because nothing here could test it against a real bootloader — it is written
  up in §2b as the next step, not shipped as code.
- No manifest change. `packages/manifest/data/manifest.json` and its schema are
  owned by another change in flight; §5c is the specification for the edit, not
  the edit.
- No artifact entries. Per `CLAUDE.md`, artifacts are added only with verified
  hashes *and* a resolution path, and §5c(1) says the resolution path does not
  exist yet for radio-side devices.

## 9. What could not be determined

- **Nothing was run on a radio.** No EdgeTX handset was available. Every claim
  about runtime behaviour is a claim about source read here, and the two that
  most want hardware are: that the bootloader really does flash a
  wrong-flavour `.bin` after showing INVALID FIRMWARE (§2a — read from the state
  machine, not observed), and that the GhostFAT volume appears as a pickable
  directory in Chrome alongside the SD card (§2b — read from the LUN table, not
  observed).
- **`/edgetx.sdcard.target`'s exact value for every radio is unverified.** It is
  Buddy's `pack.target`, which comes from `sdcard.json`'s second column minus
  its last character. That yields `tx15`, and for the punctuation-bearing
  targets it would yield `x9dp2019` — i.e. **the filename prefix, not the
  flavour**. So `edgetx.sdcard.target` and `radio.yml`'s `board:` may disagree
  by design on those radios. No card written by Buddy for such a radio was
  available to check, so `inspectEdgeTxProvisioning` reports the value verbatim
  and nothing compares them.
- **Which EdgeTX release first shipped `lvgl` to Lua** was not established from
  EdgeTX's own sources. The 2.11 figure comes from the Lua suite's own guard
  (`canUseLvgl.lua`) and its README, which are the consumers and therefore
  authoritative for *heliup's* purpose, but the claim "EdgeTX 2.11 introduced
  LVGL" is not verified upstream here.
- **Whether `bootloaderDFU()` is reachable on a shipping radio** was traced only
  as far as the UF2 reboot block (§2c). Nothing was observed doing it.
- **The WebUSB protected-interface-class list** (mass storage, HID) is from the
  WebUSB specification, not from Chromium source read here.
- **No EdgeTX Companion behaviour was examined**, only Buddy. Companion may
  write other markers.
- **`edgetx-sdcard` licensing** is "no licence file present", which is a fact
  about the repository, not a legal conclusion.

## 10. Open, in the order worth doing

1. **Fix the pin.** `edgetx: { compatible: ">=2.11", recommended: "2.12.2" }` on
   the 2.3 baseline, `>=2.5` on the 2.2 baseline. One line each, no code, and it is the
   difference between "your handset is fine" and the truth.
2. **Let a radio-side action resolve an artifact** (§5c(1)) — `PlanRadioInput`
   needs the flavour, and `artifactFor` needs to be reachable for
   `device === 'radio'`. Decide the target key first: the flavour is not
   URL-safe, and the filename prefix is not the flavour.
3. **`requires` on a component spec** (§5c(2)) — the schema change that lets a
   baseline say the Lua suite needs a handset version, checked before the card is
   touched.
4. **Read `INFO_UF2.TXT`** when a UF2 radio is in its bootloader, and use
   `Board-ID` as the destination check for a `.uf2` write.
5. **Sound packs as a managed component.** They are the thing that most visibly
   breaks, they have their own release stream, and `planLuaSync`'s ownership
   model transfers directly — `/SOUNDS/<lang>/` is a directory the pack owns
   outright, which is a much easier footprint than `SCRIPTS/TOOLS`.
6. **Ask upstream to put a licence on `edgetx-sdcard`.** One issue, and it
   unblocks vendoring.
