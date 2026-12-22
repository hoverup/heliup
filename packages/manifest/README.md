# @heliup/manifest

The heliup **compatibility manifest**: known-good firmware version sets across
the five components of a Rotorflight helicopter system (Rotorflight firmware,
Rotorflight Lua suite, EdgeTX, ExpressLRS, AM32), plus airframe presets.

The manifest is data, deliberately separated from the app so it can evolve on
its own cadence and eventually move to its own community-maintained repo. It is
CI-validated twice on every change:

1. **Schema check** — `schema/manifest.schema.json` (strict: unknown fields and
   malformed values are rejected).
2. **Semantic check** — parsed and resolved by `@heliup/core`, which verifies
   things a JSON Schema cannot: version ranges parse, `recommended` versions
   satisfy their `compatible` ranges, presets point at real baselines, and every baseline
   pins an installable Rotorflight version.

Run both with `pnpm test`.

## Version specs

A component spec is either a bare string or `{ "compatible", "recommended" }`:

- `"2.2.1"` — exactly 2.2.1; heliup installs 2.2.1 when the device differs.
- `{ "compatible": "2.2.x", "recommended": "2.2.1" }` — anything 2.2-era is
  known-good; heliup installs 2.2.1 when the device is outside the range.
- `">=2.10"` — a pure compatibility statement. heliup never picks a version to
  install; the plan emits a *manual* step (e.g. "update EdgeTX via EdgeTX
  Buddy").

Partial versions in ranges use **era semantics**: `2.2.x` includes `2.2.0-RC3`
but excludes `2.3.0-RC1` (an RC belongs to the era it previews). Fully
specified bounds use exact semver precedence. See
`packages/core/src/version/range.ts` for the precise rules.

## Artifacts

Per-component, per-target artifact entries pin a SHA-256 and carry a
`redistributable` flag:

```json
"artifacts": {
  "rotorflight": {
    "targets": {
      "STM32F405": { "url": "…", "sha256": "…", "redistributable": true }
    }
  }
}
```

**A target key is whatever identifies the thing being written, and that is a
different kind of name for each component.** It is not an MCU by definition;
it is an MCU only where the artifact varies by MCU. The four schemes in use:

| component | target key | example | why |
| --- | --- | --- | --- |
| `rotorflight` | MCU target name from `MSP_BOARD_INFO` | `STM32F405` | one unified image per MCU covers every board |
| `am32` | the ESC's OWN firmware name | `GOOSKY_3S_F421` | AM32 builds and names an asset per ESC target |
| `lua-suite` | the `DeviceKind` carrying the suite | `radio-sd` | one release ZIP serves every EdgeTX radio |
| `elrs` | the `DeviceKind` carrying the receiver | `elrs-rx` | one whole-fleet `firmware.zip` covers every ELRS RX target |

Rotorflight ships **per-MCU unified images** (`rotorflight_<ver>_STM32F405.hex`
covers every F405 board), so rotorflight targets key on the MCU target name —
the `targetName` heliup reads from `MSP_BOARD_INFO` — not the board name.
Board identity (`board_name GOOSKY_F4MINI` etc.) is configuration, restored
from the settings snapshot after flashing. Vendor-specific images, if they
ever appear, can key on the board name in the same map.

**AM32** is the one component whose key is read off the device that will be
flashed, out of the 32-byte block below its settings page. That is the same
string `am32ArtifactFor({name, version})` builds `AM32_<name>_<version>.hex`
from, so the manifest key and the resolver take the same input by
construction — and a test reconstructs each pinned URL with `am32ArtifactFor`
so the two cannot drift. Only `GOOSKY_3S_F421` is pinned: the release
publishes 240 targets, every one URL-derivable, but a manifest entry is a
curated claim (see Governance) and the deploy vendors every entry it finds.
An unpinned ESC still gets its exact asset named by `am32ArtifactFor`.

**The Lua suite is not flashed to an MCU** — it is a set of files copied onto
the radio's SD card, and upstream publishes one ZIP for every radio. So its
key is the device, `radio-sd`: the `DeviceKind` whose `DEVICE_COMPONENT` entry
is `lua-suite`, and the one the planner already emits for a `sync-files`
action. A test pins it to that table rather than to a literal, so an invented
string ("any", "sdcard") cannot creep in.

The ZIP is not what `planLuaSync` consumes — it takes a `LuaSuiteArtifact`,
a version label plus a flat list of `{path, data}`. `luaSuiteArtifactFromZip`
(`@heliup/core`, `radio/zip.ts`) is the step between the two. Both pinned
releases were driven through it end to end: 142 files for 2.2.1 and 187 for
2.3.0, every path already inside the suite's footprint and relative to the
card root, applied to a mock card with zero warnings and zero failures, and
the version heliup reads back off the card afterwards equals the pin.

Artifacts with unclear licensing (e.g. vendor-specific bootloader blobs) must
use `"redistributable": false` plus `fetchFromVendorUrl`, so heliup guides the
user to the vendor download instead of mirroring the file.

**`elrs` IS pinned in every baseline** under target key `elrs-rx`: a single
verified `firmware.zip` whole-fleet bundle whose contents heliup extracts and
matches per receiver target at flash time. `docs/firmware-acquisition.md` §3a
documents the sources and format.

Artifacts may also bundle **required `escSettings`** alongside an `am32`
entry (for example, `rf-2.3.1` pins AM32 2.22 with a `brake_on_zero_throttle`
setting override for the main ESC).

Hashes are only added once verified against the actual upstream release
asset (the `hash-artifacts` workflow does this in CI, where egress is open)
— no placeholder hashes, ever. The deploy pipeline re-verifies every hash
when vendoring (`scripts/vendor-artifacts.mjs`), and the app verifies a
third time in the browser before flashing.

## Governance

Maintainer-curated for now: a baseline is added or updated only after the
combination has been verified on reference hardware (Goosky S2 / S2 Ultra +
RadioMaster TX16S / TX15). Community attestation flows may come later; see the
handoff brief in `docs/handoff.md`.

Baselines move through three channels:

- `stable` — known-good production baseline (e.g. `rf-2.2-stable`).
- `latest` — current generation baseline (e.g. `rf-2.3`).
- `candidate` — next release under bench qualification (e.g. `rf-2.3.1`,
  carrying AM32 2.22 with bundled `escSettings` and Lua 2.3.0.1).

## Upstream release watch

Upstream repos publish *releases*, not a *compatibility map* — the map is
what this package curates. The watch automates the mechanical half:

```sh
node scripts/check-upstream.mjs   # markdown report on stdout
```

It compares every pinned component against the newest **final** release tag
on its upstream repo (via `git ls-remote` — no API token needed) and flags
`⚠` upgrade candidates within the same version line. Cross-line differences
(e.g. the official AM32 repo's 2.x vs a vendor spec-sheet 4.5.1) are marked
for human review, never claimed as an ordering. The scheduled
`manifest-freshness` workflow publishes the report to a pinned
`upstream-watch` issue every Monday. Humans confirm; the manifest records.
