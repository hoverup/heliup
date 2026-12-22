# Getting firmware for all three device classes

heliup flashes a flight controller, one or more ESCs, and a receiver. Those
three have almost nothing in common in how their firmware is obtained, and
pretending otherwise is how a "unified" flash flow ends up unable to do two of
the three. This document says how each one actually works, what heliup does
today, and what it must not do.

Everything below is transcribed from upstream sources or confirmed on the
Goosky S2 Ultra bench. Anything unverified says so.

## The short version

| | Rotorflight FC | AM32 ESC | ExpressLRS RX |
| --- | --- | --- | --- |
| Artifact | per-MCU unified `.hex` | per-TARGET `.hex` | per-family unified `.bin` + options block |
| Keyed by | `FcIdentity.targetName` (STM32F405) | the ESC's own name (`GOOSKY_3S_F421`) | the RX's own target name |
| Where the key comes from | MSP_BOARD_INFO | **the ESC itself** | **the receiver itself** — announced at bootloader entry, and re-checked by its own uploader |
| Where the FILE comes from | GitHub release asset — one URL, one file | GitHub release asset — one URL, one file | **not GitHub.** A whole-fleet `firmware.zip` on `artifactory.expresslrs.org`, keyed by COMMIT SHA (§3a) |
| Patching before flash | none | none | append a well-formed options block |
| Does the binding survive | n/a | n/a | **yes** — it lives in RX config / LittleFS, neither of which an app write touches |
| Who validates the image | heliup (sha256) | heliup (sha256) | **the receiver**, against its own target name |
| In the shipped manifest | pinned, hash-verified | pinned, hash-verified — `GOOSKY_3S_F421` only (§2) | **nothing, deliberately** — see §3a for why a static entry cannot be formed |
| Status in heliup | working, hardware-validated | artifact pinned and vendored; the ESC panel still asks for a file | detection hardware-confirmed; update route specified, not yet built |

All three devices name their own artifact. The receiver is not the exception
it was written up as — it names its target at bootloader entry AND refuses an
image that does not carry that name. What makes it different is only that the
artifact needs an options block appended, and that heliup cannot start the
update on its own: the operator has to put the receiver into WiFi mode.

## 1. Rotorflight — solved, and the model for the others

Artifacts are per-MCU unified images keyed by `FcIdentity.targetName`
(`STM32F405`), not by board name. The manifest pins a SHA-256 per artifact;
the file is vendored under `artifacts/<sha256>.hex` beside the app and
re-verified in the browser before use. Three checks — curation, deploy,
browser — and a hash mismatch refuses the flash.

Hardware-validated end to end (`docs/m2-hardware-validation.md`).

Nothing here needs changing. It is the shape the other two should follow
wherever they can.

## 2. AM32 — the easy one, because the ESC names its own artifact

A scan reads the ESC's firmware name out of the 32-byte block below the
settings page: **`GOOSKY_3S_F421`**, plus `MAIN_REVISION`.`SUB_REVISION` =
**2.20**. The official release asset is then fully determined:

```
https://github.com/am32-firmware/AM32/releases/download/v<version>/AM32_<name>_<version>.hex
```

For this aircraft: `AM32_GOOSKY_3S_F421_2.20.hex`. Confirmed by downloading
it and hashing its application region — **identical, byte for byte, to what
heliup read off both ESCs** (`docs/m5-hardware-validation.md` §1h).

That is a stronger position than the FC enjoys: the target key is not
inferred from a board table, it is read from the device that will be flashed.
No patching, no options, no per-airframe state.

**Design.** Resolve the artifact from the scan result rather than from a
static manifest table: `am32ArtifactFor({ name, version })`. The manifest
still pins the *version* to install and its SHA-256 — the pin says what the
fleet should run, the ESC says which build of it fits. Vendoring follows the
same rule as the FC: never a placeholder hash.

**Caveat.** A target name heliup has never seen is not a reason to guess. If
the name does not resolve, say so and stop; there is no safe fallback, and
an ESC flashed with another target's build needs a solder station.

**Pinned, 2026-08-05.** Both shipped baselines now carry
`artifacts["am32"].targets["GOOSKY_3S_F421"]` —
`AM32_GOOSKY_3S_F421_2.20.hex`, sha256
`eef4f2f464eecc8981ee73ae02dbc068507ab66d4b36d67dbbc36744231da89a`, 62296
bytes. **The target key IS the ESC's name**, so the manifest lookup and
`am32ArtifactFor` take the same string; a test in `packages/manifest`
reconstructs the URL with `am32ArtifactFor` and requires it to equal the
pinned one, which is what stops the two drifting apart. The downloaded file
was checked against §1h of the hardware log before the hash was written down
and reproduces every figure in it: 1388 records, 0 bad Intel HEX checksums,
22120 programmed bytes spanning `0x08001000..0x08007C00` in exactly **two**
segments, a name block reading `GOOSKY_3S_F421`, and an application-region
sha256 of `b4a7457b28df19fc309001cb6bb6c64d9b30c8a65cf0d244f2304c74e5e4e380`
— the same digest heliup read off both real S2 Ultra ESCs.

v2.20 publishes 240 target assets and only that one is pinned. Not for lack
of URLs — every one is `am32ArtifactFor`-derivable and downloadable — but
because a manifest entry is a curated claim (`packages/manifest/README.md`,
"Governance"), heliup refuses two of AM32's five MCU signatures outright, and
the deploy vendors every entry it finds. An unpinned ESC is not stranded:
`am32ArtifactFor` still names its exact release asset, which is what the ESC
panel shows today.

## 3. ExpressLRS — the hard one, and the reason it is detection-only

ELRS does not ship a per-receiver binary. It ships **unified** firmware per
radio family (e.g. `Unified_ESP8285_2400_RX`) which is inert until an options
block is appended to it. From `src/python/UnifiedConfiguration.py`, the
appended structure is fixed-width:

| field | size |
| --- | --- |
| product name | 128 |
| lua/device name | 16 |
| defines (JSON) | 512 |
| hardware layout (JSON) | 2048 |
| logo (RGB565) | variable, only when the target has a `logo_file` |
| `BE EF CA FE` + prior target name + NUL | variable, only when the target has a `prior_target_name` — see §3b |

(The `BE EF CA FE` bytes are **not** a fixed 4-byte field closing the block, as
an earlier draft of this table had them. They open a variable-length trailer
that most targets do not get at all.)

The `defines` JSON is what `binary_configurator.py: patch_unified` builds:
`uid` (derived from the **bind phrase**), `wifi-ssid`, `wifi-password`,
`wifi-on-interval`, `tlm-interval`, `domain`, `flash-discriminator`, and
more.

### Where the binding actually lives — the 2026-08-04 correction

An earlier version of this document said flashing was refused because "the
UID comes from the bind phrase", so heliup could never write a receiver
without knowing options it had no way to read. **That was wrong for current
ExpressLRS**, and it was wrong in the direction that cost the most: it ruled
out the feature that is the reason heliup exists. Read from the sources
(`src/lib/OPTIONS/options.cpp`, `src/lib/WIFI/devWIFI.cpp`, tree at
`5909f77`), the position is:

`options_LoadFromFlashOrFile()` reads options from TWO places and merges them:

```c
JsonDocument &doc = flashDoc;
if (hasFlash && hasSpiffs) {
    if (flashDoc["flash-discriminator"] == spiffsDoc["flash-discriminator"])
        doc = spiffsDoc;              // same flash -> the edited copy wins
} else if (hasSpiffs) {
    doc = spiffsDoc;                  // no appended block -> LittleFS wins
}
```

- the block appended after the sketch (what the configurator writes), and
- `/options.json` in the **LittleFS partition**.

`flash-discriminator` is a random per-flash id. It exists so that a stale
`options.json` cannot override a freshly flashed binary — the LittleFS copy
only wins when it belongs to the firmware actually running.

And for a RECEIVER the binding is not in the options at all unless a bind
phrase was compiled in. `GetConfigUidType()` reads
`config.GetBindStorage()` / `config.GetIsBound()` — the RX config store,
which a firmware write does not touch. Neither does it touch LittleFS: the
web updater calls `Update.begin(filesize, U_FLASH)`, the application
partition only.

So a correctly performed update preserves the binding. This is a feature the
firmware was designed for, not a loophole.

### The hazard that is real

`options_LoadFromFlashOrFile` bails out on a malformed appended block:

```c
if (options_HasStringInFlash(strmFlash)) {
    DeserializationError error = deserializeJson(flashDoc, strmFlash);
    if (error) return;               // <-- returns BEFORE reading LittleFS
    hasFlash = true;
}
```

A block that is present but unparseable — which is what a half-overwritten
one looks like, and `options_HasStringInFlash` only checks the first four
bytes are not `0xFFFFFFFF` — makes the receiver come up with NO options at
all, LittleFS copy ignored. So "flash a stock image and let the leftovers
sort themselves out" is not safe: whether the old block survives depends on
whether the new image is longer or shorter than the old one.

**heliup must append a well-formed options block, exactly as the configurator
does.** The layout is fixed and is read from `ESP.getSketchSize()`
(`baseAddr` is 0 on ESP8285):

| offset from sketch end | size | field |
| --- | --- | --- |
| +0 | 128 | product name |
| +128 | 16 | device / lua name |
| +144 | 512 | options JSON |
| +656 | 2048 | hardware layout JSON |
| +2704 | — | logo (RGB565) |

### The target is not the operator's to guess

Also wrong in the earlier version: "an operator must confirm the target."
The device names itself, twice over.

- **Over serial**, `reset_to_bootloader` (`src/python/BFinitPassthrough.py`)
  reads a line back after the reboot command — the receiver prints its own
  target, which the tooling compares against the firmware being flashed.
- **Over WiFi**, `WebUploadDataHandler` scans the uploaded stream for
  `target_name` — `"\xBE\xEF\xCA\xFE" TARGET_NAME` — and refuses to accept
  an image that does not contain it, unless `/forceupdate` confirms.

The receiver validates the firmware against itself. heliup should show what
it read and let the device's own check stand as the final word.

## 3a. Where the ELRS binary actually comes from — and how it is now pinned

> **Superseded 2026-12-19: the manifest DOES pin ExpressLRS 4.1.0**, and
> `heliup rx update` flashes from it. The bundle was downloaded from
> `https://artifactory.expresslrs.org/ExpressLRS/a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6/firmware.zip`
> (29 360 844 bytes, sha256 `bb6f55e86c9231aee70a740f1fc536445c6d5030641cad3f7db4f38326615663`).
> Each of the six reasons below is answered:
> 1. **Hash** — taken, from the file itself.
> 2. **Whole-fleet zip** — the pin IS the bundle, keyed `elrs-rx` (the device
>    kind that consumes it, as the Lua suite's single ZIP is keyed `radio-sd`);
>    `elrsReceiverImageFromRelease` takes `firmware/<FCC|LBT>/<firmware>/firmware.bin`
>    out of it, as `luaSuiteArtifactFromZip` takes the suite out of its ZIP.
> 3. **Commit, not version** — a manifest test pins the URL's commit to the
>    version's TAG (`ELRS_TAG_COMMITS`), the filename-names-the-version rule's
>    equivalent.
> 4. **FCC vs LBT** — both builds are in the one bundle; the operator states
>    `--domain` at flash time and there is no default.
> 5. **The hash does not describe the flashed bytes** — true, and the same
>    honest claim as an FC image with its board config spliced in: the hash
>    covers the stock bytes, the appended block is rebuilt deterministically
>    from the same bundle.
> 6. **Unversioned layouts** — the 4.1.0 bundle carries its OWN
>    `firmware/hardware/targets.json` and every `hardware/RX/*.json` at that
>    commit, so the layout is covered by the bundle's hash; `hardware.zip` is
>    not used.
>
> The built image was checked against the real bundle for `betafpv.rx_2400.nano`
> (the only receiver entry named `BFPV Nano 2G4RX`, LBT): firmware prefix equal
> to the stock build, product/lua names from the entry, layout byte-identical to
> Python's `json.JSONEncoder().encode(layout | overlay)`, the
> `\xBE\xEF\xCA\xFE BETAFPV_NANO_2400_RX\0` trailer, and the UID equal to the
> MD5 of the `-DMY_BINDING_PHRASE="…"` wrapper. The text below is the original
> investigation, kept as the record of why each step exists.


Investigated 2026-08-04, against ExpressLRS at tag **4.1.0** (commit
`a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6`) — the version the bench receiver
reports (`BFPV Nano 2G4RX 4.1.0`) and the version the manifest pins. Every
claim here is from a source named below. **No ELRS firmware binary was
downloaded or hashed** — the one host that serves them is unreachable from
here (below). The only hashes quoted in this section are of two files from
`ExpressLRS/targets`, which were fetched; where a hash would have settled a
question and could not be taken, it says so.

### ExpressLRS publishes NO firmware binaries on GitHub

Not per-target, not per-family, not a bundle. The release assets are the
handset Lua script and the two archives GitHub generates by itself:

| release | assets |
| --- | --- |
| [4.1.0](https://github.com/ExpressLRS/ExpressLRS/releases/expanded_assets/4.1.0) | `elrs.lua`, Source code (zip), Source code (tar.gz) |
| [3.6.4](https://github.com/ExpressLRS/ExpressLRS/releases/expanded_assets/3.6.4) | `elrsV3.lua`, Source code (zip), Source code (tar.gz) |

(Control, to prove the listing endpoint shows binaries when they exist:
[rotorflight 4.5.1](https://github.com/rotorflight/rotorflight-firmware/releases/expanded_assets/release%2F4.5.1)
lists all six `rotorflight_4.5.1_STM32*.hex` files.)

This is structural, not an oversight. `.github/workflows/build.yml` at 4.1.0
has **no release-upload step of any kind**. Its `firmware` job assembles
`dist/firmware`, zips it, and pushes the zip to an S3-compatible bucket:

```yaml
aws s3 cp --endpoint-url $AWS_ENDPOINT_URL firmware.zip \
    s3://expresslrs/ExpressLRS/$GITHUB_SHA/firmware.zip
```

— <https://github.com/ExpressLRS/ExpressLRS/blob/4.1.0/.github/workflows/build.yml>

So an ELRS firmware URL is keyed by **commit SHA**, never by version. The same
job writes `s3://expresslrs/ExpressLRS/index.json`, a
`{"branches": {...}, "tags": {"4.1.0": "<sha>", ...}}` map, which is how a
version becomes a URL.

### The two real consumers both read that bucket

- **Web flasher** (`web.expresslrs.org`), at BUILD time, not run time:
  `get_artifacts.sh` fetches
  `https://artifactory.expresslrs.org/ExpressLRS/index.json`, then for every
  hash `https://artifactory.expresslrs.org/ExpressLRS/$HASH/firmware.zip`, and
  unzips each into the static site under `public/assets/firmware/$HASH/`. It
  also fetches `https://artifactory.expresslrs.org/ExpressLRS/hardware.zip`.
  — <https://github.com/ExpressLRS/web-flasher/blob/master/get_artifacts.sh>

  Worth noticing: ExpressLRS's own browser flasher solves this problem exactly
  the way `scripts/vendor-artifacts.mjs` does — vendor upstream binaries into
  your own origin at deploy time. It just does it without hashes.

- **Desktop Configurator**: `CloudBinariesCache.download()` fetches
  `${baseURL}/${repositoryName}/${commitHash}/firmware.zip` with `baseURL =
  https://artifactory.expresslrs.org` (`src/main/main.ts`), and falls back to a
  local PlatformIO compile when the cloud copy is missing.
  — <https://github.com/ExpressLRS/ExpressLRS-Configurator/blob/master/src/api/src/services/BinaryFlashingStrategy/CloudBinariesCache/index.ts>

  Its `FirmwareSource` enum is GitTag / GitBranch / GitCommit / GitPullRequest
  / Local. There is no "release asset" source, because there are no release
  assets.

`4.1.0` is a lightweight tag, so its `index.json` entry is the commit itself
and the bundle URL for the pinned version is derivable without the index:
`https://artifactory.expresslrs.org/ExpressLRS/a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6/firmware.zip`.

**That URL was not fetched.** `artifactory.expresslrs.org`, `web.expresslrs.org`
and `www.expresslrs.org` are all refused by this sandbox's egress policy (the
proxy answers 403 to CONNECT). So no byte of ELRS firmware was downloaded, and
no ELRS hash in this repo would have been verified. That alone settles the
manifest question under the no-placeholder rule; the reasons below settle it
even where the network is open.

### What is inside the bundle, and which file this receiver flashes

`build.yml` builds every `[env:...]` in `src/targets/*.ini`, and for 2.4 GHz
targets builds each one **twice** — `-DRegulatory_Domain_EU_CE_2400` into
`firmware/LBT/`, `-DRegulatory_Domain_ISM_2400` into `firmware/FCC/` — under a
directory named for the env with `_via_*` stripped. For the bench receiver:

```
firmware/FCC/Unified_ESP8285_2400_RX/firmware.bin      # or LBT/
```

flashed at address `0x0`, single file, no bootloader/partition blobs (those
are ESP32-only). Both downstream tools agree on that path: the Configurator's
`getCachedBuildPath()` returns `${FCC|LBT}/${config.firmware}/firmware.bin`,
and the web flasher builds
`./assets/firmware/${version}/${region}/${config.firmware}/firmware.bin`
(`src/js/firmware.js`).

The bundle also carries `hardware/` (a copy of the ExpressLRS/targets repo),
`lua/elrs.lua`, bootloader blobs and `flasher.pyz`.

### The unified model — heliup's assumption is confirmed

`Unified_ESP8285_2400_RX` is shared by **60 of the 326 target entries** in
targets.json, across **9 different layout files**. There is no per-receiver
binary to pin even in principle: what distinguishes one 2.4 GHz ESP8285
receiver from another is entirely the appended block.

`findFirmwareEnd` and `appendElrsOptions` in `packages/core/src/flash/` match
`src/python/UnifiedConfiguration.py` at 4.1.0 line for line (the 0xE9 magic,
the `segments == 2` ⇒ ESP8285 branch re-reading the header at `0x1000`, the
`(pos + 16) & ~15` round-up, the +32 that only non-8285 images get, then
product 128 / lua 16 / defines 512 / layout 2048). The browser port in the web
flasher's `src/js/configure.js` (`#findFirmwareEnd`, `#configureESP`) does the
same thing in the same order. **Nothing in heliup's ELRS image handling needs
changing.**

### The name the receiver reports maps cleanly to a target — with a caveat

`ExpressLRS/targets` `targets.json`, entry `betafpv.rx_2400.nano`:

```json
{
  "product_name": "BETAFPV 2.4GHz Nano RX",
  "lua_name": "BFPV Nano 2G4RX",
  "layout_file": "Generic 2400 PA.json",
  "overlay": { "radio_dcdc": true },
  "platform": "esp8285",
  "firmware": "Unified_ESP8285_2400_RX",
  "prior_target_name": "BETAFPV_Nano_2400_RX"
}
```

`lua_name` is **exactly** the string heliup read over CRSF on the bench. The
chain inside the firmware: `lib/OPTIONS/options.cpp` reads `device_name` out of
the appended block (+128, 16 bytes), and `lib/CrsfProtocol/CRSFEndpoint.cpp:
sendDeviceInformationPacket()` puts that `device_name` first in DEVICE_INFO
with `softwareVer` from the compiled-in `version`. Two consequences:

- the reported name describes **the last flash, not the silicon**. A unified
  image that was never configured answers `"Unified RX"`
  (`options.cpp`, the `strcpy(device_name, "Unified RX")` fallback).
- `lua_name` → target must be **resolve-or-refuse**, exactly like AM32.
  Of 326 target entries, 301 carry a `lua_name` and 25 (the STM32 ones) carry
  none at all; the 301 use 283 distinct names, 15 of which are shared, and
  **14 of those 15 are ambiguous in a way that matters** — same name,
  different `layout_file`, `overlay` or even `firmware`.
  `GEPRC Nano RX` is both `Unified_ESP8285_900_RX` and
  `Unified_ESP8285_2400_RX`; `QuadKopters 2G4` covers an ESP32 **TX** and an
  ESP8285 **RX**. `BFPV Nano 2G4RX` happens to be unique, which is luck, not a
  property of the scheme. Never pick the first match.

The target name the receiver checks an upload against is the PlatformIO env
uppercased with `_VIA_*` removed — `UNIFIED_ESP8285_2400_RX`, not the
mixed-case `Unified_ESP8285_2400_RX` used for paths (`python/build_flags.py`:
`target_name = env.get('PIOENV', '').upper()`, then
`-DTARGET_NAME=` + `re.sub("_VIA_.*", "", target_name)`). `options.cpp` stores
it prefixed with the four magic bytes — `"\xBE\xEF\xCA\xFE" STR(TARGET_NAME)`
— and `devWIFI.cpp` scans an upload for that whole string, serving
`&target_name[4]` wherever it shows the operator a target.

### Verdict: nothing goes in `packages/manifest/data/manifest.json`

Six reasons, any one of which is sufficient:

1. **No hash could be verified.** The only host that serves ELRS binaries is
   blocked here. An entry would carry an invented hash, which is the one thing
   the manifest may never contain.
2. **There is no per-target file to point a URL at.** The unit of publication
   is a whole-fleet zip. `ArtifactRef` is `{url, sha256, redistributable,
   sizeBytes}` — it has no way to say "and then take
   `firmware/FCC/Unified_ESP8285_2400_RX/firmware.bin` out of it", and
   `vendor-artifacts.mjs` would vendor the entire archive under
   `artifacts/<sha256>.zip`.
3. **The key is a commit SHA, not a version.** Every other artifact URL in the
   manifest is derivable from the version already pinned in `components`. This
   one needs a tag→SHA lookup (`index.json`, or `git ls-remote`) that the
   manifest has no field for and the schema no place to record.
4. **A target is not one artifact but two.** FCC and LBT are separate binaries
   chosen by regulatory domain at flash time. The `targets` map is flat and its
   key charset is `^[A-Za-z0-9_-]+$`, so it cannot even spell a
   region-qualified key without a schema change — and picking one silently
   would ship a regulatory decision as a default.
5. **The hash would not describe what gets flashed.** Unlike the FC and the
   ESC, the bytes that reach the receiver are the artifact **plus** an appended
   block whose hardware layout comes from a *separately versioned* repo. The
   only honest sha256 here covers the stock binary before patching, which is a
   weaker claim than the one the manifest's other entries make.
6. **Upstream's own layout channel is unversioned.** `hardware.zip` is a single
   mutable object rewritten on every push to `ExpressLRS/targets` master
   (<https://github.com/ExpressLRS/targets/blob/master/.github/workflows/build.yml>),
   and the web flasher deliberately "Always use latest hardware files"
   (comment in `configure.js`). There is no upstream artifact to pin.

Reason 1 is the only one an open network dissolves — a maintainer who can reach
`artifactory.expresslrs.org` can download the bundle, settle the byte-stability
question below, and hash whatever comes out of it. Reasons 2 to 6 survive that,
and each is a design decision about the manifest rather than a missing number.
Do not read "we could not download it" as the whole of the argument.

### What heliup has to do instead

Resolve, don't tabulate — the same shape §2 recommends for AM32, one step
longer:

```
1.  CRSF device_name      ──targets.json──▶  { firmware, layout_file,
                                                overlay, platform }
2.  pinned elrs version   ──index.json───▶   commit SHA
3.  <sha>/firmware.zip    ──unpack──────▶    firmware/<FCC|LBT>/<firmware>/firmware.bin
4.  RX/<layout_file> ⊕ overlay
        + uid (bind phrase) + fresh flash-discriminator
                          ──appendElrsOptions──▶  the bytes to flash
```

Three things that need deciding, in the order they bite:

1. **Where the bytes come from.** Options, best first:
   - *Vendor at deploy time.* `vendor-artifacts.mjs` already downloads,
     verifies and re-hosts same-origin. Teaching it to unpack the one file it
     needs out of `firmware.zip` and record the hash **of the extracted
     binary** gives heliup a per-target artifact upstream never published, and
     keeps the browser's third check intact. Needs a schema field for the path
     inside the archive, and a first-run hash recorded by a human who watched
     the download.
   - *Operator-supplied file.* The operator drops in the `firmware.bin` they
     got from the Configurator or web flasher. heliup shows the sha256 and the
     `TARGET_NAME` it found inside the image, and refuses anything whose
     embedded target does not match the receiver. No new supply chain, and the
     check that matters (target identity) is stronger than a hash pin.
   - *Runtime fetch from artifactory.* Needs CORS on a host heliup does not
     control, and gives up the pinned-hash property entirely. Last resort.
2. **A `TARGET_NAME` reader.** heliup already parses the segment table; the
   embedded `\xBE\xEF\xCA\xFE`-prefixed name is a plain scan, and it is what
   lets heliup refuse a wrong image *before* the receiver has to. Do this
   whichever acquisition route wins.
3. **A pinned layout source.** This half IS solvable on GitHub, and better than
   upstream's own: `ExpressLRS/targets` is a normal repo, so a commit-pinned
   raw URL is stable and hashable. Verified today at commit
   `8c636b3c641178458009326dbcefef3627b8530c` —
   `RX/Generic 2400 PA.json` is 435 bytes,
   sha256 `a55f05fa5ac27ff1211c338e6a7b580c1387e8548e7349ba3aa05a38f6ea1ee2`;
   `targets.json` is 169702 bytes, sha256
   `0e351ad9f9929f0d989d322a256e1bc19a21af9ea9d31d7d482c36969d72d25e`. Both
   hashes are of bytes actually fetched from
   `https://raw.githubusercontent.com/ExpressLRS/targets/<sha>/…`. They are
   **not** firmware and do not belong in the artifact map; they are recorded
   here as evidence that the layout half needs no artifactory at all.

### What could not be determined

- **Whether a published `firmware.zip` is byte-stable.** The host is blocked,
  so it was never downloaded once, let alone twice. Two things point in
  opposite directions: no `__DATE__`/`__TIME__` anywhere in the firmware
  sources (so the binary is not timestamped, and `-DLATEST_COMMIT`/
  `-DTARGET_NAME` are the only build-identity flags), but the tag branch of
  the upload step re-uploads unconditionally (`if [ "$IS_TAG" = "true" ] || …`),
  and a zip container records mtimes regardless. Until someone hashes the same
  URL on two different days, treat a pinned zip hash as unproven.
- **The live contents of `index.json`.** Its shape is read from the workflow
  that writes it and the two tools that read it, not from the file.
- **Whether FCC or LBT is right for a given operator.** Both tools make it an
  explicit choice; heliup must too, and must not default it quietly.
- **Whether the ESP8285 RX bundle also ships a `.bin.gz`.** The workflow moves
  only `*.{elrs,bin}`, and both consumers ask for `firmware.bin`, so heliup
  should too — but the zip was never opened.

## 3b. The `prior_target_name` trailer — the one thing Route A needs that heliup does not write

Found while checking §3a, and it is not cosmetic.

`UnifiedConfiguration.py: appendToFirmware()` ends with:

```python
if config is not None and 'prior_target_name' in config:
    firmware_file.write(b'\xBE\xEF\xCA\xFE')
    firmware_file.write(config['prior_target_name'].upper().encode())
    firmware_file.write(b'\0')
```

**122 of the 326 target entries** carry `prior_target_name`, the bench
receiver among them (`BETAFPV_Nano_2400_RX`).

Why it exists follows from the check in §3a. `devWIFI.cpp` scans an uploaded
image for the string the **running** firmware has compiled in — that is, the
old firmware's `"\xBE\xEF\xCA\xFE" TARGET_NAME`, not the new one's. So:

- receiver already running a unified build (ours reports 4.1.0): its
  `TARGET_NAME` is `UNIFIED_ESP8285_2400_RX`, which the new unified image
  contains in its own `options.cpp` constant. Match, trailer irrelevant.
- receiver still running a pre-unified, vendor-target build: its `TARGET_NAME`
  is `BETAFPV_NANO_2400_RX`, a string a unified image does **not** otherwise
  contain. Without the trailer the receiver reports a target mismatch and the
  operator has to confirm through `/forceupdate`.

The trailer is therefore a backward-compatibility shim, needed exactly on the
route heliup wants to use first (WiFi `/update`) and exactly for the receivers
whose owners are most likely to be updating.

**CLOSED 2026-08-05.** `appendElrsOptions` takes a `priorTargetName` and writes
`BE EF CA FE` + the uppercased name + NUL immediately after the 2048-byte
hardware layout, which is where `appendToFirmware()` puts it for a target with
no `logo_file`. `prepareElrsImage` passes it through.

Three details that were easy to get wrong and are pinned by tests:

- **The NUL is part of the pattern, not padding.** `target_name_size` is
  `sizeof(target_name)` on a string-literal array, so it counts the terminator;
  a trailer written without it never matches. Removing the `+ 1` from the
  allocation fails seven tests.
- **The test drives the RECEIVER's matcher, not heliup's reader.**
  `elrsOptions.test.ts` carries a transcription of `WebUploadDataHandler`'s
  byte-by-byte loop — including its naive `target_pos = 0` restart — and asserts
  `target_seen` over heliup's output. A test that used heliup's own
  `findEspTargetNames` here would only prove heliup agrees with itself.
  (The naive matcher is exact for this pattern: it starts `0xBE` and ends `0x00`,
  so it has no proper border, which is the condition under which naive search
  can miss an occurrence.)
- **The name is validated as printable ASCII and nothing narrower.**
  `[A-Z0-9_]` is what a compiled-in `TARGET_NAME` looks like and it is NOT what
  a `prior_target_name` has to look like: of the 81 distinct values in
  `targets.json` @ `8c636b3c`, `Jumper_AION_2400_T-Pro_TX` and
  `Jumper_AION_2400_T-Lite_TX` carry a hyphen and `Vario 2400RX` carries a
  space. The tidier rule would have refused real upstream data for three
  receivers. All three are pinned as accepted.
- **The trailer lands at the `logo_image` address.** `options_init()` computes
  `logo_image` as sketch end + 128 + 16 + 512 + 2048 — exactly where the trailer
  goes. Only `SCREEN/OLED/oleddisplay.cpp` and `SCREEN/TFT/tftdisplay.cpp` ever
  read it, and an ESP8285 receiver has neither; and upstream writes the trailer
  at this same offset whenever a target has no logo. If heliup ever writes a
  logo it goes BEFORE the trailer.

heliup can also now read these names back: `findEspTargetNames(image)`
(`packages/upstream/src/flash/espImage.ts`) returns every `BE EF CA FE`-prefixed,
NUL-terminated printable name in an image — the compiled-in `TARGET_NAME` and
any trailer. That is the "TARGET_NAME reader" item below, and it is what lets
heliup refuse a wrong image before the receiver has to.

Note also that the two official tools **disagree** here: the web flasher's
`configure.js` never mentions `prior_target_name` and writes no trailer —
verified directly at `ExpressLRS/web-flasher@master`, where `#configureESP`
(`:191`) writes product/lua/options and `download()` (`:265`) appends the layout
and then the logo, and stops. The consistent reading is that it does not need
one — it flashes over UART / Betaflight passthrough / STLink, where the whole
flash is overwritten and nothing inspects the image, and its README lists the
WiFi route as struck through. That is an inference from the two sources, not a
statement found in either; it is written up for upstream as ELRS-2 in
`docs/upstream-proposals.md`.

## 3c. The route question, settled: **lead with Route A (WiFi/HTTP)**

`docs/ui-rx-tx-design.md` §4.2 argues the WiFi route should be primary because
it is "the only route that can check the bind before writing". That claim was
checked line by line against ExpressLRS 4.1.0
(`a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6`) on 2026-08-05.

**It holds, and it is stronger than the design doc states.**

### What the design doc got right

`GET /config` returns the live UID. `GetConfiguration()`
(`src/lib/WIFI/devWIFI.cpp:383-385`):

```cpp
  const auto cfg = json["config"].to<JsonObject>();
  const auto uid = cfg["uid"].to<JsonArray>();
  copyArray(UID, UID_LEN, uid);
```

`UID` is the RAM global (`src/lib/OTA/OTA.cpp:15`, `uint8_t UID[UID_LEN] {};
// "bind phrase" ID`), loaded at boot by `setupBindingFromConfig()`
(`src/src/rx_main.cpp:1554`) from `config.GetUID()` when `config.GetIsBound()`.
So it is what the receiver is *actually running*, not what was compiled in.

The same response also carries `settings.uidtype` — `GetConfigUidType()`
(`devWIFI.cpp:253`), which for an RX is `Volatile` / `Loaned` / `Bound` /
`Not Bound` — plus `settings.target` (`&target_name[4]`), `product_name`,
`lua_name`, `version` and `git-commit`. That is more than enough to gate a
flash, and it partly answers open question 2 in `ui-rx-tx-design.md` §8: the
UID comparison is the gate, and `uidtype` adds the "Not Bound" case where
anything is safe to write. `uidtype` does **not** by itself distinguish
phrase-bound from button-bound — `GetIsBound()` is just
`OtaUidIsBound(m_config.uid)`, i.e. "any of bytes 2..5 is non-zero"
(`OTA.cpp:47`) — so the derived-vs-live comparison is the branch that matters,
not the label.

And the receiver checks the image itself: `WebUploadDataHandler`
(`devWIFI.cpp:848`) streams the upload past a matcher for its own
`"\xBE\xEF\xCA\xFE" TARGET_NAME`, and `WebUploadResponseHandler` (`:811`)
refuses to call `Update.end()` without a match, answering
`{"status": "mismatch"}` and offering `/forceupdate`. Its check is the final
word; heliup's is advisory.

### What the design doc understates: the serial route's write is DESTRUCTIVE

The doc says a wrong phrase over Route B "is written silently and discovered at
the field". It is worse than that. `RxConfig::Load()`
(`src/lib/CONFIG/config.cpp:855`) calls `CheckUpdateFlashedUid()` (`:901`):

```cpp
void RxConfig::CheckUpdateFlashedUid(bool skipDescrimCheck)
{
    // No binding phrase flashed, nothing to do
    if (!firmwareOptions.hasUID)
        return;
    // If already copied binding info, do not replace
    if (!skipDescrimCheck && m_config.flash_discriminator == firmwareOptions.flash_discriminator)
        return;

    // Save the new UID along with this discriminator to prevent resetting every boot
    SetUID(firmwareOptions.uid);
    m_config.flash_discriminator = firmwareOptions.flash_discriminator;
    ...
    Commit();
}
```

heliup mints a **fresh** `flash-discriminator` on every flash — it must, or a
stale `/options.json` in LittleFS would override the flash (CLAUDE.md). So the
second early-return never fires, and a `uid` in the appended options block is
written into RX config storage on the next boot, replacing whatever binding was
there. A wrong bind phrase does not fail to help; it destroys a working bind.

This sharpens CLAUDE.md's "the ELRS binding SURVIVES a correct update". That is
true of a stock image with no `uid` (`hasUID` false ⇒ immediate return), and
true of a correct phrase (it rewrites the same bytes). It is **not** true of a
wrong one, and heliup's own `prepareElrsImage` requires a `uid` by default — so
heliup's happy path is exactly the path that overwrites.

Corollary for the button-bound receiver: the right image carries **no `uid` at
all**, which leaves `hasUID` false and the stored bind untouched.

### The corollary is not a corner case — it is the answer (2026-08-05)

The paragraph above treats a no-`uid` image as the special handling a
button-bound receiver needs. Read again with the question "what does an UPDATE
actually need to assert?", it is the general case:

> An update is not a bind. It has no reason to write a `uid`, and writing one
> is the only way it can break the aircraft.

`{ kind: 'keep' }` — the default arm of `ElrsIdentityChoice` — writes no `uid`.
`hasUID` is false, `CheckUpdateFlashedUid()` returns before it touches RX config
storage, and the binding survives whatever it is and however it was made: a
phrase bind, a bind button, or a bind heliup has never seen and cannot derive.
The bind phrase becomes an explicit re-bind action rather than a required input
for every flash.

**This removes Route A's decisive advantage, because it removes the need for
it.** `GET /config` mattered because heliup could not check a UID it was about
to write; not writing one needs no check. The table below is unchanged and its
first row is now answering a question heliup does not ask on an update.

### The verdict as it stood, before the project went USB-only

| | Route A (WiFi) | Route B (serial passthrough) |
| --- | --- | --- |
| Can read the live UID before writing | **yes** (`GET /config`) | **no** — ESP8285 ROM has no flash read |
| Can read it back after writing | **yes** | no |
| Target check | the receiver's own, refuses on mismatch | heliup's readback only, advisory |
| Consequence of a wrong bind phrase | refusal, nothing written | the binding is replaced |
| Replugs | **none** | at least two |
| Touches LittleFS (where `/options.json` lives) | no — `Update` writes the app partition | only if the erase size is wrong |
| Ever run on hardware | no | no |
| Needs the operator to do something heliup can't | WiFi mode + join the AP | replug |

On those rows alone Route A was primary, and this document said so.

### DECISION 2026-08-05: heliup is USB-only. Route A is not being built.

The project owner's call, and the reasoning above supports it rather than
fighting it.

**What made Route A primary is gone.** Its decisive advantage was reading the
live UID before writing one. With `{ kind: 'keep' }` heliup writes no UID on an
update, so there is nothing to check — the "consequence of a wrong bind phrase"
row does not arise, because an update no longer asks for a phrase.

**What Route A still costs is not gone.** Two things, either of which could sink
it, and neither is under heliup's control:

1. **Reaching `http://10.0.0.1` from an `https://` origin is a browser-policy
   question.** The receiver's side is fine — `Access-Control-Allow-Origin: *`
   and an explicit `HTTP_OPTIONS` preflight on `/update` and `/forceupdate`
   (`devWIFI.cpp:1204-1212`). The host side rests on Local Network Access's
   mixed-content exemption, read in the WICG explainer and **never in a
   browser**. heliup is served from GitHub Pages over HTTPS. If the exemption
   does not hold, Route A is unreachable from the deployed app entirely.
2. **The operator must put the receiver into WiFi mode and join its AP**,
   leaving whatever network they were on. heliup cannot trigger WiFi mode —
   `MSP_ELRS_SET_RX_WIFI_MODE` arrives over the RF uplink from the TX module,
   not over the wired CRSF endpoint — so it is a handset Lua action every time.

So Route A traded a real dependency on browser policy and a network switch for
an advantage heliup no longer needs. USB it is.

**What USB costs, and what is being done about it.** A replug per operation,
because `serialPassthrough` never returns — and `scanElrs` cannot read a CRSF
receiver at all, so everything goes the slower CLI way. Both are upstream bugs
with known fixes (`upstream-proposals.md` RF-1 and RF-2), and heliup is carrying
them on a fork rather than waiting: see `rotorflight-fork.md`.

**What is NOT solved by going USB-only.** A deliberate re-bind still writes a
UID heliup cannot verify, because the ESP8285 ROM cannot read flash. That path
must still show the derived UID, require an explicit acknowledgement, and record
`bindEvidence: 'derived'` and never higher. The difference is that it is now a
rare, deliberate act instead of every flash.

Neither route has run on hardware. That has not changed.

## Two routes, both open to a browser

### Route A — the receiver's own HTTP API (recommended first)

In WiFi mode the RX runs an AP (`ExpressLRS RX` / `expresslrs`) at
**10.0.0.1**, hostname `elrs_rx`, and serves:

| endpoint | method | use |
| --- | --- | --- |
| `/config` | GET | current options **and the live UID** (`copyArray(UID, UID_LEN, uid)`) |
| `/options.json` | GET / POST | read and write options; POST 409s on a `flash-discriminator` mismatch |
| `/update` | POST | firmware upload, target-checked by the receiver |
| `/forceupdate` | POST | confirm/cancel after a target mismatch |
| `/firmware.bin` | GET | download what is currently running |
| `/reboot` | GET | restart |

It sets `Access-Control-Allow-Origin: *` and registers an explicit
`HTTP_OPTIONS` preflight handler on `/update`.

**A browser can reach this.** Chrome exempts local-network requests from
mixed-content blocking when it can tell the destination is local before
resolving it — which it can for a private IP literal (`10.0.0.1`) or a
`.local` name (`elrs_rx.local`); `targetAddressSpace: "local"` states it
explicitly. Local Network Access gates it behind a permission prompt
(shipped Chrome 142 desktop); denial fails the request. So heliup on
`https://` can drive the whole update.

This is the least code and the least risk: no bootloader, no esptool, no
serial, and the receiver checks the image itself.

Two constraints, both real:

1. **heliup cannot put the receiver into WiFi mode.**
   `MSP_ELRS_SET_RX_WIFI_MODE` (0x0E) is handled in
   `DataUlReceiveComplete()` — the RF **uplink** — and sent by the TX module
   (`tx_main.cpp:950`). The receiver's wired CRSF endpoint handles only
   `MSP_SET_VTX_CONFIG`. So the operator enables WiFi from the handset's ELRS
   Lua script, or by powering the RX with no TX and letting
   `wifi-on-interval` elapse. heliup instructs; it cannot do it.
2. **Joining the receiver's AP drops internet**, so the artifact must be
   fetched and verified BEFORE the switch. heliup is a static SPA, so it
   keeps running across the network change — but the download has to be
   ordered first, deliberately.

### Route B — serial passthrough into the ESP ROM bootloader

Fully specified, and heliup already owns most of it. From
`BFinitPassthrough.py` and `bootloader.py`:

1. open at **115200**, write `#`, expect a line ending `#` (a `CCC` reply
   means the bootloader is already running). **This 115200 is the FC's CLI
   port, and nothing else in the flow uses it** — on a USB CDC link the
   hardware ignores it anyway. heliup shipped it as `ELRS_BOOTLOADER_BAUD`
   until 2026-08-05; see §6a of `m5-hardware-validation.md`.
2. verify over CLI: `serialrx_provider` in {CRSF, ELRS},
   `serialrx_inverted` OFF, `serialrx_halfduplex` in {OFF, AUTO}
3. `serial` → take the UART whose function value has **bit 64** set
   (the CLI prints a MASK here; MSP wants the bit INDEX 6 — see CLAUDE.md)
4. `serialpassthrough <index> 420000`, wait 0.2 s, close
5. reopen at **420000**, write `07 07 12 20` + 32 x `55` — the ESP ROM
   autobaud training sequence, sent FIRST so the ROM does not autobaud onto
   the CRSF frame that follows
6. write `bootloader.get_init_seq('ESP82')` =
   **`EC 09 32 62 6C 45 53 50 38 32 1A`** (`0xEC`, len, `0x32`, `'b'`, `'l'`,
   key `"ESP82"`, CRC8 poly 0xD5 over bytes from index 2)
7. read a line — the receiver announces its own target
8. speak the ESP8285 ROM bootloader protocol at **420000** (SLIP; SYNC,
   FLASH_BEGIN, FLASH_DATA, FLASH_END) — `UPLOAD_SPEED` is one number for the
   whole flow, and esptool is invoked with `-b $UPLOAD_SPEED`

This confirms the constant CLAUDE.md already flags: the shipped
`ELRS_BOOTLOADER_SEQUENCE` (32 x `'b'`) is wrong, and step 6 is the
replacement. Step 8 is built (`EspLoader`) and has never run.

What this route **cannot** do, and no amount of implementation will change:
read the existing options block back to carry it forward. The ESP8285 ROM has
no flash-read command at all. That is why §3c makes Route A primary, and why
Route B's options block can only ever be reconstructed from what heliup already
remembers plus what the operator types.

## What this means for the UI

- ESC firmware is a **derived, verifiable** artifact: heliup can show exactly
  which file an ESC wants and prove the one it has matches what is installed.
  Show the resolved artifact name and hash beside the ESC.
- Receiver firmware needs **the operator to put the RX into WiFi mode**, which
  heliup cannot do for them, and the artifact downloaded BEFORE that happens.
  The receiver panel should sequence those two steps explicitly rather than
  presenting one button that fails halfway.
- The receiver panel must not imply heliup HAS a receiver image. It has none
  and the manifest pins none (§3a); the panel's first step is acquiring one,
  and the version it shows beside the RX is a compatibility statement, not an
  offer to flash.
- The FC keeps its current three-step flow.

Treating all three as one "flash" button would either block the easy case on
the hard one's ceremony, or let the hard one inherit the easy one's silence.

## Open, in the order worth doing

1. Wire the pinned AM32 artifact into the ESC panel. The manifest half is
   done (§2): `baseline.artifactFor('am32', reading.info.name)` returns the
   hash-pinned 2.20 entry and `fetchVerifiedArtifact` already fetches and
   re-verifies a vendored copy in the browser. What remains is `onUpdateEsc`
   in `packages/app/src/main.ts`, which still opens a file picker — it should
   OFFER the pinned artifact and keep the picker as the fallback for an ESC
   the manifest does not pin. Note `artifactFor` has no version dimension, so
   whatever offers it must check `baseline.installTarget('am32')` against the
   version being installed, exactly as `planRollback` does for the FC.
2. Exercise the ESC **write** path on a spare ESC — erase/write is the only
   part of that chain never run.
3. **Decide how heliup obtains an ELRS image at all** (§3a). Everything else
   about the receiver is blocked on this, and none of it is a hash: ~~a
   `TARGET_NAME` reader~~ (**done** — `findEspTargetNames`, §3b), a
   resolve-or-refuse `lua_name` lookup against a commit-pinned `targets.json`,
   and one of the three acquisition routes.
   Until it lands the manifest stays empty of `elrs` artifacts — a test in
   `packages/manifest` pins that, so the decision cannot be made by accident.
4. ELRS updating over Route A — **the primary route, per §3c**: fetch + verify
   the artifact while online, then `/config` -> compare the live UID against
   `deriveElrsUid(phrase)` -> `/update` -> `/config` again against 10.0.0.1.
   The receiver validates the target; heliup carries the options across and
   writes the `prior_target_name` trailer (§3b) so a receiver on a pre-unified
   build does not need `/forceupdate`. Before building it, confirm in a real
   browser that an `https://` origin can reach `http://10.0.0.1` (§3c).
5. Route B (serial + esptool) after that, for operators who cannot or will
   not use WiFi. Steps 1-8 are specified above and all built; none of it has
   run. The read-only ladder that has to come first is
   `m5-hardware-validation.md` §6.
