# The data model, cleared up

> Owner, 2026-08-07, looking at the running app: *"we really need to clear up
> the data model here. I'm worried that the model's just absolutely all over
> the shop, and that's really killing us at the moment."*
>
> That is the correct diagnosis. Three UI passes in two days each fixed real
> surface faults and each was fighting the same underlying shape. This
> document is the shape, fixed. It is written to be argued with BEFORE the
> refactor, not after.

## 1. Why the model is "all over the shop" — the specific faults

Every one of these is already documented as a wart or was found on the bench.
Together they are not warts; they are one wrong shape seen from seven angles.

1. **Three vocabularies for one device.** The tree says `rx`, the planner says
   `elrs-rx`, the registry has no device at all — only components.
   `devicePinKey` exists purely to translate between two of heliup's own
   names.
2. **The registry stores COMPONENTS, not devices.** One `am32` version per
   aircraft however many ESCs are fitted — the wart that made the tail ESC
   unplannable, then unpinnable, and forced `PlanEscInput` in as a bypass.
3. **Two pinning systems at once.** `pinnedBaselineId` per machine AND
   `DevicePin` per device, added two days apart, semantically overlapping.
   The owner looked at `KEPT ON rf-2.3` and asked *"what is that for?"* — the
   control is unexplainable because the model under it is two models.
4. **Snapshots hang off the MACHINE while every restore is per-device.** The
   FC's `diff all`, an ESC's firmware backup and its settings page are three
   different captures of three different devices, stored in two different
   stores with different keys. "Put it back" therefore had nowhere natural to
   live — the owner likes it and cannot say where it belongs, which is the
   model's fault, not his.
5. **The flight pack is modelled as a device.** It has no firmware, no
   version, no upgrade — it is a GAUGE, and modelling it as a sibling of the
   FC forced special cases into every surface (`not-versioned`,
   `selectable: false`, pack rows with nothing to say).
6. **Firmware artifacts have no home.** Manifest artifacts resolve through
   baselines; operator files live in a folder handle; ESC backups live in a
   third store. The "Firmware files" zone the owner calls *"an absolute
   nightmare"* is the UI faithfully rendering that homelessness.
7. **The fleet is grouped by KIND (helicopters / radios) when the operative
   fact is CONNECTIVITY.** A disconnected radio's versions render with the
   same weight as the live helicopter's, which is why it reads as noise.

## 2. The model

Six nouns. Everything on screen is a view of one of them; everything stored is
one of them.

**"Machine" is INTERNAL VOCABULARY and never appears on screen.** The operator
sees an **Aircraft** or a **Transmitter** — the words a pilot uses. This is
the `elrs-rx`-on-screen rule promoted to a principle: internal nouns are for
code, and every displayed noun is the operator's. (`Transmitter`, note, not
"Radio" — the handset transmits; the fleet heading follows.) The SOT table from `CLAUDE.md` — upstream-SOT things are
fetch/verify/install, device-SOT things are backup/restore, and the SOT is a
property of what is ON the device — is untouched. It is the one part of the
model that was always right, and every rule below is derived from it.

### Machine
A helicopter or a radio. Carries: identity (name, uid), **connectivity**
(live link · remembered, with age), **gauges** (the flight pack lives here —
a reading about the machine, displayed at machine level, consumed by the ESC
write gate exactly as now), and its **devices**.

### Device
THE unit of everything. **Aircraft:** `fc` (Flight Controller), `esc-0` / `esc-1`
(ESC), `rx` (ELRS Receiver). **Transmitter:** `fw` (Transmitter Firmware), `sd`
(SD Card), `rf` (Internal RF Module) — **one id vocabulary, shared by the
registry, the tree, the planner and every surface.** Legacy `radio-fw`,
`radio-sd`, and `radio-tx` keys are translated to `fw`, `sd`, and `rf` by a
transparent one-way load shim in `Registry`. The registry stores devices, not
components. "One `am32` per aircraft" dies here, and with it `PlanEscInput`,
`devicePinKey`, and the reading-vs-record ESC question card.

**A device's state is not one blob — it is FACETS, and the facet is where the
SOT lives.** The SOT table was always per-thing-on-the-device, not
per-device; facets make that the shape of the data:

| facet | examples | SOT | identification |
| --- | --- | --- | --- |
| **firmware** | Rotorflight on the Flight Controller, AM32 on an ESC, ELRS on the ELRS Receiver or Internal RF Module, EdgeTX as Transmitter Firmware | upstream — unless pinned/local, when it moves to the device | see below |
| **settings** | the FC's `diff all`, the ESC's page at `0x7c00`, ELRS options | the device, always | content fingerprint |
| **packages** | the Lua suite on the card, EdgeTX assets | upstream (the receipts are the install record) | per-file hashes + suite hash |
| **user data** | `MODELS/`, `RADIO/` on the card | the device — the worst possible data loss | content hashes (still a gap) |

Each facet carries its own readings, its own journal (below), and its own
restore semantics. A device also owns its **intent** (below) — which is a
statement about the FIRMWARE facet — and its **acts**.

**Firmware is identified, never merely versioned.** A version string is the
one field that can lie — a fork of 4.6.0 announces itself as 4.6.0. A
firmware identification is the tuple the fingerprint work already produces:
version + git revision + build fingerprint + (where heliup read the bytes
back) the image hash + (for a planned write) the artifact hash — each mark
carrying `covers` and its evidence class (`read-back` / `reported` /
`derived`), because heliup cannot read FC flash and a derived mark must never
render like a read-back one. Two firmwares are "the same" when their
identifications match, not their versions.

### Intent — per device, one field, three sources
What should be on this device. Exactly one of:

- **pinned** — the operator locked it (version, or "whatever is on it now").
  Reads `ok`. Survives until released or superseded by a changed reading
  (the swap rule stands unchanged).
- **desired** — set by applying a template, or by attaching a library entry
  by hand. Names a concrete version (or, in its `library` form, a specific
  library `sha256` to flash — a target to install, **not** a `pinned` hold),
  MATERIALISED AT APPLICATION TIME — a desire is a copy, never a live reference
  to a template, so no later change of template mapping can silently retarget a
  device. (This is the `artifactFor`-has-no-version-dimension lesson and the
  pinned-to-an-old-baseline downgrade trap, closed at the model level.)
- **none** — nobody has said anything. heliup judges nothing, plans nothing.

The plan is derived per device from (reading, intent). Direction (upgrade /
downgrade / match) is computed from the two versions, as `plan/direction.ts`
already does. Artifact resolution happens at plan time against the manifest
with the existing mismatch guard.

### Template — what baselines become
A named bundle of per-device-CLASS intents: *"rf-2.3: FCs of this class →
Rotorflight 4.6.0, AM32 ESCs → 2.20, Lua suite → 2.3.0…"*. **Applying a
template writes intents onto devices and is finished** — the "higher level
thing that bundles" the owner asked for, and nothing more. The manifest still
ships templates, still carries the compatibility MATRIX (ranges stay as
KNOWLEDGE — warnings when an intent leaves a compatible range), still pins
hashes and board configs. `KEPT ON` as a per-machine standing state is gone;
the record of "what template was last applied" is history, not coupling.

### Library — firmware has a home
Entries keyed by **device class**: `(component, targetKey)` — `rotorflight/
STM32F405`, `am32/GOOSKY_3S_F421`, `elrs/<target>`. Three provenances, one
shape: manifest artifacts (hash-pinned), operator files (hash computed on
import, class detected from the image where possible, else asked), and
promoted backups. A device's intent may point at a library entry; the
"custom firmware" flow is: file → library (classed, hashed) → attach to
device → stage. The Firmware-files zone dissolves into (a) the library, one
place, and (b) per-device stage controls where they always belonged.

### Journal — every iteration, appended, per device per facet
**Journalling all iteration is the backbone of the store.** An append-only
journal per device per facet; nothing in it is ever edited or dropped. An
entry is `(when, facet, fingerprint, content-or-ref, cause, provenance)` —
where `cause` names what appended it: a capture the operator took, a write
heliup performed, a restore, a template application, a pin change, an
observed difference on re-detect (somebody else's tool was here).

What this absorbs — these all become journal entries rather than four stores:
the FC's settings snapshots (dump + config fingerprint), an ESC's firmware
backup and its settings page, the card backups, the Lua install receipts, and
the record of every flash heliup has done. "Put it back" is: pick an entry
from this device's journal, restore it — a per-device act with a per-device
history, newest first, age named. Diffing two entries answers "what changed
between these two states", which no current surface can say.

Entries are CONTENT-ADDRESSED: bytes are stored once by hash (the Library and
the journal share that store), so journalling a device-SOT facet — the only
protection those have — is cheap, and an upstream-SOT entry is usually just a
reference to a hash heliup can re-fetch anyway. The fingerprint IS the
entry's identity; two entries with one fingerprint are one state observed
twice, and the journal says so rather than storing it twice.

**Shipped shape (stage 3):** the journal lives on the registry document
(`RegistryDoc.journal` — entries plus a content-addressed TEXT pool, so ten
captures of one configuration cost one copy), and binary payloads live in a
per-host `ByteStore` (`heliup-objects` in IndexedDB; `<home>/objects/<sha256>`
in a process — NOT the artifact cache, which is re-fetchable and safe to
delete, where an ESC's application region is the only copy anywhere). A
manifest artifact is journalled as a REF, never bytes: upstream SOT means the
manifest is the copy. `Registry.appendJournal` is the only way in; there is no
edit and no delete. `journalStates` is the "same state observed twice" API.
Three read-through shims keep every pre-journal surface working:
`Aircraft.snapshots` is REBUILT from the journal on open (the array stays
persisted so an older build still finds its snapshots — the journal is the
record, the array is the view); `JournalEscBackupStore` serves the
`EscBackupStore` interface off journal entries + the byte store, adopting each
host's old store on first use (and on node still MIRRORING every backup to
`esc-backups/` as `application.bin` + sidecar, because the recovery copy an
operator hands to the AM32 configurator must not need heliup to work); and the
Lua receipt ON THE CARD stays the ownership evidence — the journal's packages
entry is heliup's own copy of the install record, never what `mayDelete`
reads.

## 3. What each current complaint maps to

| Complaint (owner, verbatim where short) | Model element that fixes it |
| --- | --- |
| name ×3, uid ×2 | ownership: header names the APP; the machine is named by its fleet entry and the middle breadcrumb only |
| "why is it showing me the radio at all?" | fleet grouped by CONNECTIVITY: live machines expanded on top, remembered ones collapsed below |
| "firmware files is an absolute nightmare" | Library + per-device stage controls |
| per-ESC things in the firmware zone | captures nested under `esc-0` / `esc-1` |
| "should all be available without needing to click on the ESC" | acts render on every device row (the height cost is paid by the pack row and the firmware zone leaving) |
| "the search button, whatever that does" | bench evidence against icon-only acts: labels come back everywhere except pure refresh |
| flight pack "doesn't make any sense" as a device | pack is a machine GAUGE |
| "KEPT ON… what is that for?" | intent is per device; templates are an act, not a state |
| "put it back… wrong place" | per-device captures |
| "ports… too much detail" | band's PORT field drops to presence (`held` / `free`), ids to the expert pane |
| "configuration snapshots nested under the unit" | the Journal, by definition |
| "firmware needs proper identification (not just versions)" | the identification tuple on the firmware facet |
| "journalling all iteration should be key" | the Journal is the store's backbone, append-only, per device per facet |
| "don't expose the machine language" | display vocabulary: Aircraft / Transmitter; internal nouns never render |
| LHS selector + acts · middle detail · right expert | unchanged — the zone model survives; it was never the problem |

## 4. What does NOT change

- The SOT table and both corollaries. The gates: pack-at-passthrough, arming,
  `applyBoardConfig` as the one door, backup-before-write. Exit codes.
- Stage → queue → one commit → confirmations. The queue's items become
  per-device intents, which they visually already were.
- The planner/executor engine: `planUpgrade` takes (reading, intent) pairs —
  its input gets SIMPLER (no `PlanEscInput`, no baseline threading).
- The manifest: still the knowledge base — hashes, ranges, board configs,
  migrations. Baseline JSON parses as a template; wire-format shims as before.

## 5. Sequencing (each stage green and shippable)

1. **One device vocabulary** — registry stores devices; kill the `rx`/
   `elrs-rx` seam and `devicePinKey`. Mechanical, wide, zero behaviour change.
2. **Intent field** — merge `DevicePin` + materialised desires into one
   `intent` per device; `pinnedBaselineId` becomes the adopt-shim that seeds
   intents once, then is history.
3. **The journal** — one append-only store per device per facet,
   content-addressed; existing snapshots, ESC backups and Lua receipts migrate
   in as entries with a read-through shim. Every write path appends; observed
   drift on re-detect appends. **DONE 2026-08-07** — see the shipped-shape note
   in §2. Every write path appends (`fc` flash and settings restore, the ESC
   flash/restore pair, the local build, the Lua sync, pins and templates), and
   a re-detect whose reading differs from the facet's newest entry appends
   `cause: 'observed'` — with the newest entry already NAMING the version as
   the skip, so heliup's own flash is not reported as somebody else's tool.
   Migrated snapshot entries keep their stored `baselineId` VERBATIM, never
   re-derived: pre-fix snapshots carry the pairings the `artifact-mismatch`
   guard exists to catch. Deliberately parked for a later stage: the journal
   history surface in the rail/middle pane, reading old receipts off a mounted
   card into the packages facet, `user-data` facet appends (still the gap the
   facet table names), and storing a local build's image bytes.
4. **Library** — the artifact cache, operator files and promoted backups
   behind one classed index; Firmware-files zone deleted. **CORE SHIPPED
   2026-08-07:** `RegistryDoc.library` holds the index (same pattern as the
   journal — index on the document, bytes in the per-host `ByteStore` the
   journal already uses); manifest artifacts are a live VIEW
   (`manifestLibraryEntries`), NEVER stored, because a persisted copy of the
   knowledge base is a copy that goes stale; entries are content-addressed and
   an import whose hash is already indexed returns the existing entry with
   `existed: true`. Import classification lives in `flows/src/library/`
   (GPL — it reads AM32's name-block shape and Rotorflight's custom-defaults
   pointer pair through `@heliup/upstream`'s own readers, never a second
   decode): the bytes decide where they can, the caller's `askClass` callback
   answers where they cannot, no callback means refuse, and the operator's
   answer wins over a failed sniff but never over a positive contradiction.
   `heliup library list` / `heliup library import` are the terminal surface;
   the local-build flash is rewired file → library → flash underneath its
   unchanged gesture, so a build that dies at the bootloader is still on the
   machine, byte-exact, when the recovery door needs an image.
   **THE FIRMWARE-FILES ZONE IS DELIBERATELY NOT DELETED YET**: a live bench
   session is running the FC-flash ladder (`docs/bench-handoff-fc.md`) and
   every rung goes through `Firmware files → Recover a board in DFU…`, so the
   zone and that entry point stay exactly where they are until the ladder
   completes. What remains to move when it does: the zone's controls become
   (a) a library surface — the one place images live, with import and
   promote-backup acts — and (b) per-device stage controls on the rows; the
   recovery door keeps its own act (it is a door, not a file list); and a
   device's intent gains its attach-to-library-entry form, which is parked
   until an intent can carry an artifact hash the planner honours — an
   operator file's version is filename-derived, and feeding the planner a
   version nobody can vouch for is the exact trust boundary `flashLocalBuild`
   exists to hold.
5. **Fleet by connectivity** + pack-as-gauge + the dedup/ownership fixes.
   **DONE 2026-08-07.** The shipped shape:
   - **Connectivity is `FleetEntry.live`** — an aircraft while it is on the
     cable, a transmitter while its storage is mounted (`buildFleet` takes
     `mountedRadioId`; a handset is never on the serial cable, so `connected`
     could not carry this). `Rail.live` / `Rail.remembered` replaced
     `Rail.aircraft` / `Rail.radios`: live machines expanded on top with no
     heading, remembered ones collapsed under `Remembered` with their summary
     as the trace, expanding in place when selected. A remembered aircraft
     expanded by selection still shows a sentence, never stale version rows; a
     remembered transmitter shows its rows because they carry dated provenance,
     which is the honest form of a remembered reading.
   - **The pack is a gauge** (`packGauge`, `RailGroup.gauge`) on the connected
     aircraft's entry — absent, not disabled, for `no-link`/`unsampled`; `no
     pack sensed` for the FC that answers and cannot see one. The pack region,
     the pack row, `RailIntent 'not-versioned'` and the `packDetail` pane are
     deleted; the pack's standing facts (held reading, attestation, sensing)
     fold onto the aircraft header as `Pack ·` diagnostics with `describePack`'s
     note as the header's own. The battery gate is byte-identical — it never
     read a surface.
   - **Ownership**: the header names the APP (`paintSubject` and the subject
     spans deleted); the machine is named by its fleet entry and the middle
     breadcrumb only; the uid renders once, in the expert Identity tab
     (`buildDeviceTree` no longer takes `stm32Uid`); the band's PORT field is
     presence (`held`/`free`, a boolean in the model) with the vendor:product
     ids beside the uid in the Identity tab.
   - **Display vocabulary**: Aircraft / Transmitter on every surface;
     `transmitter storage` as the rendered cost noun; fleet summaries in
     `COMPONENT_LABEL` nouns; `app ui/vocabulary.test.ts` pins the rendered
     surfaces against `machine` and the internal ids. Internal types keep
     their names.
   - Deliberately parked: the transmitter workspace's CLI commands keep
     `radio` as a compatibility alias (`heliup transmitter read|sync`, with
     `heliup radio` still accepted — `docs/cli-surface.md`), and the zone
     mockup pages were adapted mechanically, not redesigned.

Stage 1 collides with everything, so it goes first and alone. Stages 2–3 are
where the owner's confusion dissolves. 4–5 are the visible payoff.
