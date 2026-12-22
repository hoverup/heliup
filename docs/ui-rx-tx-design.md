# The receiver and the radio: how heliup should present and operate them

This is a design, not a report of work done. Nothing in it is implemented.

heliup handles two device classes well — the flight controller (M2, hardware
validated) and the ESCs (M5, one complete flash on real silicon) — and two
badly. The ExpressLRS **receiver** is detection-only, expensive to talk to, and
surrounded by a wall of static warning text. The **radio** does not exist in the
app at all: the word "EdgeTX" appears exactly once in `packages/app`, in the
tagline. This document works out where the radio belongs in the model, what the
receiver's real cost structure is, and what the screens should therefore be.

Everything about the current state below was read out of the tree at `ed2f59f`.
Everything about the hardware is cited or marked unverified.

---

## 0. What the UI does today, read honestly

Seven findings. The first three are modelling errors, the next three are
telling-the-operator errors, and the last is the one that generates the others.

**F1 — There is no radio anywhere in the app.** `packages/core` has the model
already: `Radio`, `RadioAircraftLink`, `Registry.upsertRadio`,
`Registry.link`/`unlink`, `aircraftLinkedTo`, `radiosLinkedTo`, and
`pinnedBaselineIdsLinkedTo` (the "does this radio's shared component suit every
helicopter that flies on it" query, written and never called). `devices.ts`
even names the device kinds: `radio`, `radio-sd`, `elrs-tx`. The app calls none
of it. `core view/devices.ts` has `DeviceKind = 'aircraft' | 'fc' | 'esc' | 'rx'`.

**F2 — But the aircraft screen shows the radio's components as missing.**
`evaluateBaseline` walks all five `COMPONENT_IDS` and pushes a `not-detected` entry
for every component the baseline specs and nothing detected. `renderMatrix` renders
that list under the heading "Detected versions vs `rf-2.2-stable`", on a page
whose other sections are that aircraft's identity and that aircraft's ESCs. So a
Goosky S2 with a perfectly healthy setup currently displays:

```
edgetx      —    >=2.10   —     not detected yet
lua-suite   —    2.2.x    2.2.1 not detected yet
```

Two rows about a radio, filed under a helicopter, marked as absent. They are not
absent; they were never asked for, and there is no route through this USB cable
by which they ever could be.

**F3 — The tree and the matrix disagree about the same aircraft.** The matrix
always has five rows. The tree has at most four nodes and omits any device
nobody has scanned, deliberately (`buildDeviceTree`: "Devices heliup has not
looked at yet are ABSENT rather than shown as broken"). Both are on screen at
once. This is the same failure class as the battery bug of 2026-08-04 — several
surfaces, several stories, each defensible alone.

**F4 — The receiver's cost is described in prose and charged in reality.** The
`#rx-section` explains in two paragraphs that scanning ends the USB link. It is
right, and it is the only place the cost appears. The button says
"Scan receiver (ends the link)"; the ESC button next to it says "Scan ESCs" and
looks like its peer. They are not peers: one exits its interface cleanly and
re-detects, the other requires a human to walk to the aircraft and pull a plug.

**F5 — Every explanation the receiver needs is on screen before it is needed,
and gone when it is.** `index.html` carries a permanent warning about WiFi mode.
`rxScanLines` (`flows/src/esc.ts`) contains the *same information*, attached to
the outcome that calls for it:

> "Nothing on the link at all — the receiver is silent, not merely unresponsive.
> An ELRS receiver stops speaking CRSF once it drops into WiFi mode…"

The second version is right and the first is noise. A warning that is always
there is read once; the same words attached to the result are read every time.
The fix is deletion, not authorship.

**F6 — The status bar makes claims about the aircraft.** `renderStatus` prints
"no pack sensed" whenever `battery.cellCount === 0`. That is a statement about
the helicopter on a surface that owns the *cable*. It is exactly the surface
that contradicted the aircraft panel and the voltage meter an hour after
diagnostics landed (`1569c75`). `explainPackSensing` was fixed; the status bar
still says it.

**F7 — The app's subject is the serial port.** Everything above follows from
this. The app opens on "Not connected." and shows nothing else — heliup's own
memory of the fleet is invisible until a cable is plugged in. Every section is a
view of whatever is on the far end of one link. The radio is not on that link
and never will be, so it has no home. The receiver's state is only meaningful
*after* the link is gone, so it has no honest tense.

---

## 1. The information model

### 1.1 The subject is the fleet, not the cable

heliup is a fleet tool with a serial port attached, not a serial tool with a
registry attached. The registry already has the right shape; the UI must adopt
it. Concretely: the app has content with no device connected, the connected
device is *one capability the fleet view currently has*, and no screen is
organised around "what is plugged in".

This is the change everything else in this document depends on.

### 1.2 The entities, and what identity each actually has

| Entity | Identity | Strength | How heliup gets it |
| --- | --- | --- | --- |
| **Aircraft** | STM32 96-bit UID | strong; survives reflash | `MSP_UID`, hardware validated |
| **FC** | *is* the aircraft | — | the aircraft anchor is the FC's UID |
| **ESC** | none | positional only | "the device that answered at index N of this FC's 4-way interface" |
| **Receiver** | none | positional only | "the device on the UART carrying `FUNCTION_RX_SERIAL`" |
| **Radio** | heliup-written SD id file; EdgeTX serial where exposed | medium | SD mount (M3, unbuilt) |
| **TX module** | none | positional only | "the internal module of that radio" |

Two things follow that the UI does not currently express.

**The receiver has no serial number, and the field that looks like one is not
one.** `CrsfDeviceInfo.serialNumber` is `0x454C5253` — ASCII `ELRS` — for every
ExpressLRS device ever made; `isElrsDeviceInfo` tests exactly that. Together
with `displayName` and `hardwareVersion` it identifies a *model*
(`BFPV Nano 2G4RX`), never a unit. A receiver swapped for an identical one is
undetectable. heliup must never phrase a receiver reading as being about *this
receiver* in a way that would be a lie after a swap; it is about *the receiver
currently wired to this aircraft*.

**The FC is the aircraft, which means replacing an FC creates a new aircraft.**
`upsertAircraft` dedupes on the UID and nothing re-parents snapshots. That is
correct and safe today, but the fleet screen is where an operator would say
"this is the same helicopter, new board" and it should be designed with a place
for that. Out of scope here; named so it is not discovered later as a surprise.

### 1.3 Where the radio goes: a peer root, not a child

The radio is **a second root beside the fleet of aircraft, not a device inside
any of them.** Three independent reasons, any one of which is sufficient:

1. **It is many-to-many.** One radio flies every helicopter the operator owns;
   a helicopter can be flown by more than one radio. `RadioAircraftLink` is
   already a join table. A tree cannot express a join table without lying about
   ownership.
2. **It is on a different transport.** The aircraft is a WebSerial port; the
   radio is a File System Access directory handle (USB mass storage), and
   possibly a second serial device. They are never the same link and are rarely
   both live. A UI that nests the radio under an aircraft implies the aircraft's
   connection reaches it. It does not.
3. **Its components are shared.** The Lua suite and the TX module's ELRS build
   are single artifacts that every linked aircraft depends on. Filing them under
   one aircraft makes the other aircraft's dependency invisible — which is the
   precise failure `handoff.md` §3.2 names as the key resolver constraint.

So:

```
Fleet
├── Aircraft "Goosky S2 Ultra"        identity: STM32 uid 0x…
│   ├── Flight controller             component: rotorflight   (4.x line)
│   ├── ESC 0 (main)                  component: am32
│   ├── ESC 1 (tail)                  component: am32
│   └── Receiver                      component: elrs
├── Aircraft "Blade 360"
│   └── …
└── Radio "TX15S Max"                 identity: heliup SD id / EdgeTX serial
    ├── EdgeTX                        component: edgetx
    ├── Lua suite (SD card)           component: lua-suite     (2.x line)
    └── Internal TX module            component: elrs

bind ──── an edge between a Radio and an Aircraft's receiver
```

### 1.4 The bind is an edge, and it is nobody's property

A bind is a relationship between two devices. Modelling it as a field on the
receiver ("bindPhrase") or on the radio ("boundReceivers") makes one end
authoritative, and neither is.

What heliup can actually know about a bind, in descending order of strength:

| Evidence | How obtained | Cost |
| --- | --- | --- |
| The receiver's **live UID** matches the UID derived from the phrase | `GET /config` over the receiver's WiFi AP (`firmware-acquisition.md` §Route A: "current options **and the live UID**") | receiver in WiFi mode |
| A receiver **answered CRSF** on this aircraft while that radio was on | RX scan `heardTypes` / `frameCount` | one replug |
| heliup **holds a phrase** and derived a UID from it | operator typed it; `deriveElrsUid` | nothing |
| The operator **says** they are bound | — | nothing |

Only the first is proof. The second is strong circumstantial evidence and is
*not currently distinguishable* from "the receiver is powered and chattering to
nobody" — see the open question in §8. The third and fourth are claims, and must
be rendered as claims.

Storage: extend `RadioAircraftLink` rather than minting a `Bind` entity — it
*is* the edge, and it already exists.

```ts
interface RadioAircraftLink {
  readonly radioId: string;
  readonly aircraftId: string;
  /** Derived from the radio's phrase, or read off the receiver. */
  bindUid?: string;
  /** How strong the evidence is. Never upgraded without new evidence. */
  bindEvidence?: 'claimed' | 'derived' | 'answered' | 'read-back';
  bindCheckedAt?: string;
}
```

The **phrase itself lives on the Radio**, not on the edge. In practice a pilot
sets one bind phrase on their TX module and every receiver they own carries it;
that is why the phrase is a property of the transmitter and the *evidence* is
per-receiver. Allow a per-edge override for operators who use per-model phrases,
but do not make it the default shape.

One sentence on handling: the phrase is stored in IndexedDB in the clear, like
everything else heliup stores. It is closer to a link key than to a password —
someone holding it can control models bound with it. heliup is local-first with
no sync, so the threat model is "someone with your browser profile"; say so once
in the UI where it is entered and do not dramatise it. (`md5.ts` is used only to
reproduce `generateUID()` and is not a security primitive — CLAUDE.md.)

### 1.5 Shared components and the fan-in constraint

The radio holds **two** components that every linked aircraft depends on:

- `lua-suite` — one copy on one SD card, must satisfy every linked aircraft's
  pinned baseline. This is `handoff.md` §3.2's stated constraint.
- `elrs` on the TX module — the other end of every bind, and subject to the
  identical rule for the identical reason.

`Registry.pinnedBaselineIdsLinkedTo(radioId, { excludeAircraftId })` already computes
exactly the constraint set. Nothing calls it.

The product consequence is the one thing the current UI cannot say at all:
**upgrading one helicopter can require a radio-side change that affects every
other helicopter.** That must be visible before the operator commits, not
discovered when the second heli's Lua script stops loading. Wording:

> Moving Goosky S2 Ultra to `rf-2.3` wants Lua suite 2.3.x on TX15S Max.
> Blade 360 also flies on that radio and is pinned to `rf-2.2-stable`, which
> wants 2.2.x. One radio, one card — these cannot both be satisfied.
> Move both helicopters, or leave this one where it is.

### 1.6 One component id, two devices — and the cross-line trap

`elrs` maps to both `elrs-rx` and `elrs-tx` (`DEVICE_COMPONENT`). The registry
records the receiver's version on the **aircraft** and the module's on the
**radio**, which is right. Two rules follow:

- A TX/RX version comparison is a comparison between two devices read at
  different times by different means. Render it as such. ExpressLRS checks OTA
  protocol compatibility at connect and mismatched majors are the standard
  cause of "will not bind"; before heliup ships a red verdict on that pairing,
  confirm the exact rule against the ExpressLRS sources rather than folklore.
- `lua-suite` versions on the 2.x generation line sit next to `rotorflight`
  firmware on the 4.x line. This is the mistake CLAUDE.md records shipping
  twice. On the radio screen the two will be adjacent for the first time, which
  is a new opportunity to make it a third time. The Lua suite row must carry its
  own line's name and never a comparison arrow to the FC.

### 1.7 Detection source is stored and never shown

`DetectionSource = 'msp' | 'sd' | 'manual' | 'mock'` is recorded on every
detection and displayed nowhere. That is tolerable while every version comes
from MSP. It stops being tolerable the moment the radio arrives, because most
radio-side versions will be `manual` (operator typed it) or `sd` (read off a
file). Laundering an operator's claim into a reading is overclaiming.

Show it, tersely, wherever the source is not a live read:

- `EdgeTX 2.10.5 — you told heliup this on 4 Aug.`
- `Lua suite 2.2.1 — read from the card on 4 Aug.`
- `ExpressLRS 4.1.0 — read from the receiver before the last replug.`

---

## 2. Screens

Five regions. The current 14 `<section>` elements collapse into them.

```
┌─ heliup ─────────────────────────────────────────────────┐
│ [link bar: describes the cable, and nothing else]        │
├──────────────────────────┬───────────────────────────────┤
│ FLEET                    │ DETAIL                        │
│  ● Goosky S2 Ultra       │  (the selected aircraft's     │
│  ● Blade 360             │   device tree, or the         │
│  ─────                   │   selected radio's devices)   │
│  ● TX15S Max             │                               │
│  + Add radio             │                               │
├──────────────────────────┴───────────────────────────────┤
│ JOB — steps declared in advance, with their costs        │
├──────────────────────────────────────────────────────────┤
│ CONSOLE                                                  │
└──────────────────────────────────────────────────────────┘
```

### 2.1 Fleet (new)

The list of everything heliup knows: aircraft, then radios, each with the status
dot `worstStatus` already computes. Bind edges are drawn here — a receiver row
under an aircraft shows which radio it is bound to, and the radio shows how many
aircraft fly on it.

This is what the app shows with nothing plugged in. Today that state is a blank
page and the word "Not connected."

### 2.2 Aircraft detail — the device tree, kept

`buildDeviceTree` is the good part of the current UI and this design changes
almost nothing about it. Two additions:

**The receiver node should exist before it is scanned.** Today a receiver
appears only after a scan, so the one place where "reading this costs a replug"
belongs — on the device it applies to — does not exist until after the cost has
been paid. But the FC's own configuration says whether a serial receiver is
fitted: a `serial` line with the `FUNCTION_RX_SERIAL` bit set, which
`parseSerialRxPort` already parses and which any `diff all` snapshot contains.
So the node can be created from free evidence, with status `unscanned`:

> ● Receiver — not scanned. The flight controller has a serial receiver on
>   UART2. Reading it costs one replug.

No snapshot, no evidence, no node — and the aircraft-level "Scan receiver"
action still exists. Absence of evidence stays absence of evidence.

**A remembered receiver reading is a special tense.** `ReadingProvenance`
already renders "4 minutes ago — not re-read this session". For the receiver the
wording must be stronger, because the reading is *by construction* never
current at the moment anyone can act on it: taking it kills the link, and
getting the link back means the FC rebooted. If USB was the only power — the
usual bench case — the receiver rebooted too, which resets its WiFi timer and
can change what the next scan finds. So:

> Read before the last replug. The receiver has been power-cycled since.

heliup knows whether a flight battery was present from the last MSP sample it
holds (`FcDiagnostics.battery`), so it can say "…has been power-cycled since"
versus "…stayed powered on the flight pack" rather than guessing.

### 2.3 Radio detail (new)

Same tree shape, different children: EdgeTX, Lua suite, TX module. Plus:

- **Flies:** the linked aircraft, each a link into its detail.
- **Bind phrase:** held / not held, with the derived UID shown as hex, and
  the evidence level per receiver.
- **Card:** mounted / not mounted, with the mount action.

### 2.4 Job runner (replaces `flash-steps` and `resolve-section`)

Every multi-step operation runs here: FC flash, receiver update, Lua sync,
Doctor. It exists so the steps and their physical costs are visible **before**
the first one runs, which is the whole point of §3. The FC flash's current
three-`<li>` list is this pattern already, hard-coded once; generalise it.

The `resolve-section` (settings that need a decision, arming withheld) is a job
that has paused for input, not a separate part of the page — and it should not
be nested inside `#log-section`, which is where it lives now.

### 2.5 Console — unchanged

Every hardware finding in this repo came out of reading one. It stays, and it
stays append-only and copyable.

### 2.6 What is removed

| Removed | Why | Where its content goes |
| --- | --- | --- |
| `#matrix-section` | two of five rows belong to a radio; the other three duplicate the tree with less precision (the tree judges each ESC separately, the matrix cannot) | recommended versions are already the tree's `statusNote` ("target baseline wants 2.20") |
| `#identity-section` | 60% duplicated by the FC node already | remaining rows (MSP API, board id, manufacturer) become FC node details |
| `#esc-section` | four standing paragraphs and two buttons that also exist on the nodes | the two settled-facts paragraphs are deleted outright; the read-only assurance moves into the job's step list |
| `#rx-section` | see F4/F5 | cost declaration moves to the action; the WiFi-mode explanation moves to the outcome, where `rxScanLines` already has it |
| `#snapshot-section` | the FC node has "Capture snapshot" | — |
| `#raw-section` | a validation instrument, not a screen | behind a `<details>` in the FC node |
| `#connect-section` prose | a paragraph explaining port ownership | one line beside Disconnect |

Removing the matrix is the removal to argue about, so: the matrix is the only
place a component with **no device** can appear, which is why `edgetx` and
`lua-suite` show up there. Once they have a radio to live on, nothing is left
that the tree does not say better.

---

## 3. The cost vocabulary

The real cost of these two device classes is not time, it is that a human has to
get up and touch something. Those costs are currently invisible until they
happen. Give them six names, and put them on every action that incurs them and
on every job step before it runs.

| Token | Means | Who can do it |
| --- | --- | --- |
| **REPLUG** | unplug and replug the FC's USB | operator, at the aircraft |
| **POWER CYCLE** | disconnect and reconnect the flight pack | operator |
| **FLIGHT BATTERY** | a charged pack must be connected before starting | operator |
| **SD CARD** | radio into USB storage mode, folder granted in the browser | operator + a browser prompt |
| **WIFI SWITCH** | join the receiver's access point; internet drops | operator |
| **HANDSET** | something only the radio's own menus can do | operator |

Rules:

- A button that will incur a cost says so on its face, in the units above.
  "Scan receiver · REPLUG", not "Scan receiver (ends the link)".
- A job lists its costs in order before step 1, and the operator agrees once.
- heliup never *silently* incurs one. The `window.confirm` in `onScanRx` is the
  right instinct in the wrong container.
- A cost heliup **cannot pay on the operator's behalf** is stated as such.
  "heliup cannot put the receiver into WiFi mode" is not a limitation to hide;
  it is the single most important thing to say in that flow
  (`MSP_ELRS_SET_RX_WIFI_MODE` arrives over the RF uplink from the TX module —
  `firmware-acquisition.md` §Route A constraint 1).

Two calibrations worth making explicit, because the current UI implies the
opposite:

- The **ESC scan costs nothing physical.** 4-way exits, MSP returns, heliup
  re-detects. It does need FLIGHT BATTERY.
- The **receiver scan costs REPLUG and no battery.** The receiver runs off the
  FC's 5 V, which USB provides (`m5-hardware-validation.md` §3).

---

## 4. Flows

Each is a step list with its costs marked. Steps in **bold** are the operator's.

### 4.1 Scan receiver — read-only

**Costs: REPLUG.** No flight battery. Roughly 10 seconds of link time and one
walk to the aircraft.

The redesign here is not the protocol, which works and is hardware-confirmed
(`BFPV Nano 2G4RX 4.1.0` read over the CLI route). It is that the replug is
paid for one thing when it could pay for four.

0. Preconditions, shown before the button, only these two:
   - **Turn the handset on.** A receiver that has been without a link drops
     into WiFi mode and stops speaking CRSF; that looks identical to no
     receiver at all.
   - Nothing else. No battery, no props statement — neither is true here.
1. heliup declares the job: `serialpassthrough has no exit. When this
   finishes the flight controller will not answer until you unplug and replug
   USB. Nothing is written to the receiver.`
2. **One CLI descent, doing all the CLI work there will ever be a chance to
   do:**
   a. `diff all` → stored as a snapshot. The replug is happening anyway; a free
      backup is a free backup, and `snapshotAndEnterBootloader` already
      establishes this pattern for the flash.
   b. `serial` → `parseSerialRxPort` finds the UART with the RX_SERIAL bit.
   c. **Preflight, from the dump just taken**: `serialrx_provider` in
      {CRSF, ELRS}; `serialrx_inverted` OFF; `serialrx_halfduplex` in
      {OFF, AUTO}. These are the conditions ExpressLRS's own
      `BFinitPassthrough.py` refuses to run without, and heliup has no
      equivalent check (`m5-hardware-validation.md`, open question 4). They are
      readable for free, here, and nowhere else afterwards.
3. If the preflight fails: **abort with `exit`, not `dispose`.** `exit` reboots
   the FC and auto-reconnect picks it up; `dispose` leaves it sitting at a CLI
   prompt where MSP is silent, which costs a replug for a scan that never ran.
   `scanElrsViaCli`'s current error path calls `dispose`.
   Report: `Not scanning: serialrx_provider is SBUS, so there is no CRSF
   receiver on that UART to talk to. Nothing was handed over; the flight
   controller rebooted and is back.`
4. `serialpassthrough <id> 420000`. MSP is over.
5. Listen 600 ms, recording `heardTypes`. Ping. Decode.
6. **Persist before painting.** The link is dead; anything not written down here
   is the last heliup will ever know about this receiver. `onScanRx` already
   does this and the comment explaining why should survive any refactor.
7. Drop the link, *then* speak — `session.abandon(message, false)` before the
   outcome text, per the one-status-string invariant.
8. **Operator replugs.** heliup re-detects, and the receiver node re-renders in
   the remembered tense (§2.2).

Outcomes, which the code already distinguishes and the UI should keep distinct:

| Result | On screen |
| --- | --- |
| `info` present | `BFPV Nano 2G4RX 4.1.0 · hardware 0x2f00 · 12 CRSF frames seen` |
| frames heard, no answer | `The receiver is alive but did not answer the ping. Heard 0x14, 0x16 · FC bridged 1 UART. The wire and the UART are right, so this is a CRSF addressing question, not a wiring one.` |
| nothing at all | `Nothing on the link at all — the receiver is silent, not merely unresponsive.` + the WiFi-mode explanation, **here and only here** |
| answered but `isElrs` false | `serial number is not "ELRS" — this may be a CRSF receiver that is not ExpressLRS. Its version is not an ExpressLRS version and heliup will not judge it against the baseline.` |

### 4.2 Update receiver

> **SUPERSEDED 2026-08-05 — heliup is USB-only. Route A below is not being
> built.** Kept because its analysis is what produced the replacement, and
> because the bind-safety reasoning still governs the re-bind path.
>
> This section argued the WiFi route must be primary, on the grounds that it is
> the only route that can check the bind before writing. That was correct and it
> is now moot: heliup writes **no `uid` on an update**
> (`ElrsIdentityChoice.keep`), so `hasUID` is false,
> `CheckUpdateFlashedUid()` returns before touching RX config storage, and the
> receiver's binding survives untouched — with nothing to check.
>
> Route A's remaining costs did not go away: reaching `http://10.0.0.1` from an
> `https://` origin depends on a Local Network Access exemption nobody has
> confirmed in a browser, and putting the receiver into WiFi mode is a handset
> action heliup cannot trigger. It traded a real dependency on browser policy
> for an advantage heliup no longer needs.
>
> **Read §4.2b instead.** The one thing that survives from Route A's gate: a
> deliberate RE-BIND still writes a UID heliup cannot verify over USB, and that
> path keeps every safeguard step 6 below describes.

### 4.2a The routes as they were analysed

#### Route A — the receiver's own HTTP API

**Costs: WIFI SWITCH, HANDSET. No replug at all.**

1. **Bind phrase captured first, before anything is downloaded.** See §4.3.
2. heliup **downloads and verifies the artifact while the internet still
   exists**, and says why it is doing it first:
   `Downloading first — joining the receiver's WiFi will drop your internet.`
3. **Operator puts the receiver into WiFi mode.** heliup cannot:
   `Only you can do this. On the handset, open the ExpressLRS Lua script and
   choose "Enable WiFi" — or power the receiver with the handset off and wait
   for it to go to WiFi on its own.` If heliup flashed this receiver before, it
   knows the `wifi-on-interval` it wrote and can quote the actual number instead
   of a general statement.
4. **Operator joins `ExpressLRS RX` / `expresslrs`.** heliup keeps running; it
   is a static SPA.
5. `GET http://10.0.0.1/config`. **This is the gate.** It returns the current
   options and the live UID.
6. **Compare the live UID with `deriveElrsUid(phrase)`.** Three outcomes:
   - match → proceed;
   - mismatch → **stop, write nothing**:
     `The phrase you gave derives 4C 8E 21 0A 33 7F. This receiver is running
     A1 09 3B 55 12 20. Flashing with this phrase would break the bind.
     Nothing has been written.`
   - the receiver was bound with the **bind button** rather than a phrase, so
     no phrase can match it. Then the right move is to leave `uid` out of the
     options block and let RX config storage keep the binding. Whether
     `/config` distinguishes these two cases needs confirming against
     `GetConfigUidType()` / `config.GetBindStorage()` before this branch is
     built — see §8.
7. `POST /update` with an image that has been through `prepareElrsImage`:
   a well-formed options block carrying the UID, the carried-forward previous
   options from step 5, and a **freshly minted `flash-discriminator`** (never
   copied forward — CLAUDE.md).
8. The **receiver validates the target itself** (`WebUploadDataHandler` scans
   for `"\xBE\xEF\xCA\xFE" TARGET_NAME`). Show what it said; its check is the
   final word, not heliup's.
9. `GET /config` again, confirm the UID survived, record
   `bindEvidence: 'read-back'` on the edge with the timestamp.
10. **Operator rejoins their normal network.**

#### Route B — serial passthrough into the ESP ROM bootloader

**Costs: REPLUG (at least twice), and it cannot verify the bind.**

The ESP8285 ROM bootloader cannot read flash (`read_flash_slow` raises
`NotImplementedInROMError`; only the ESP32 target overrides it). So on this
route heliup cannot read the live UID, cannot carry forward the existing
options, and cannot check afterwards that it got the phrase right. A wrong bind
phrase is written silently and discovered at the field.

This route is also the only one that has never run on hardware at all. Its
bootloader sequence is no longer the known-wrong one and the erase-size bug is
fixed, but "specified correctly" and "works" are different claims.

### 4.2b Update receiver — USB, and the only flow being built

**Costs: REPLUG (at least twice).** No WiFi, no handset, no network switch.

The flow that replaces Route A. It is Route B with the bind hazard designed out
rather than warned about, which is what makes it acceptable as the only route
rather than as a fallback.

**The update does not touch the binding, and cannot.** heliup builds the image
with `ElrsIdentityChoice` `{ kind: 'keep' }`: no `uid` in the options block, so
`firmwareOptions.hasUID` is false, so `CheckUpdateFlashedUid()` returns before
it reaches RX config storage. The receiver keeps whatever it is bound to — a
phrase bind, a bind button, or a bind heliup has never seen. A `uid` carried in
the OUTGOING image's block is stripped rather than passed through, because that
value is what some earlier flash asserted and not what the receiver is actually
bound to.

So the flow **never asks for a bind phrase**, and the whole class of "heliup
cannot check this over USB" disappears from the common path. What it shows
instead is what it is about to write and what it is deliberately not writing:

> `Updating to 4.1.0. Your binding is not touched — heliup writes no UID, so
> the receiver keeps the bind it has.`

Steps: capture the image and verify its hash → check `findEspTargetNames` names
a target the receiver reports → enter passthrough → probe → flash → **replug**
→ re-scan to confirm the version moved and the receiver still answers.

`bindEvidence` is unchanged by an update, because the binding is unchanged. Do
not downgrade it to `derived` — nothing was derived.

#### 4.2c Re-bind — deliberate, rare, and still unverifiable

The one place a phrase is still written, and every safeguard from §4.2 step 6
applies to it unchanged. Reached only when the operator explicitly asks to
re-bind, never as part of an update.

- shows the phrase and its derived UID, and requires an explicit confirmation
  reading `heliup cannot check this against the receiver over USB`;
- records `bindEvidence: 'derived'`, never higher;
- ends with an offer to spend a further REPLUG on an RX scan, which at least
  proves the receiver still answers.

A wrong phrase here still replaces a working binding. The difference from the
superseded design is that an operator reaches this screen because they chose to,
not because they wanted a firmware update.

### 4.3 Capture the bind phrase

**Costs: nothing, and it must therefore happen early.**

Capture it on the **radio**, at the point the radio is created — not inside the
receiver update flow where it becomes a modal in the middle of a job with a
downloaded artifact already in memory.

```
Bind phrase for TX15S Max
[________________________]

heliup uses this to work out the UID your receivers answer to. It is the same
phrase you set on the handset's ExpressLRS page — if they differ, nothing
binds.

heliup cannot read the phrase back off a receiver, so it remembers what you
type here. Stored on this computer only, in the clear, like everything else
heliup stores.

  Phrase "kestrel-hangar-3"  →  UID  4C 8E 21 0A 33 7F
```

Show the derived UID live as they type. It is cheap (`deriveElrsUid` is pure),
and it is the only feedback available before a device is involved — a
transposed character produces a completely different UID, visibly.

Empty phrase: ELRS's `generateUID()` treats a numeric phrase and a text phrase
differently and left-pads the numeric form to six bytes; `deriveElrsUid`
reproduces that exactly, including the literal `-DMY_BINDING_PHRASE="…"`
wrapper it hashes. Do not add heliup-side normalisation on top.

### 4.4 Pair / bind

heliup cannot bind anything. Its job is to hold the phrase, derive the UID, say
precisely which handset pages to visit, and afterwards record what evidence it
actually obtained.

**Costs: HANDSET, and one REPLUG if the operator wants it confirmed.**

1. Phrase held on the radio (§4.3).
2. **Operator sets the same phrase on the handset** — ExpressLRS Lua script →
   Bind phrase. heliup shows the phrase and the UID so it can be checked by eye.
3. The receiver gets the phrase either by being flashed with it (§4.2) or by
   the traditional bind button.
4. Evidence:
   - after a Route A flash → `read-back`, automatically;
   - after an RX scan with the handset on → `answered`;
   - otherwise → `derived`, and the edge says so:
     `Bind phrase held. heliup has never checked it against this receiver.`

heliup must not offer a "Bind" button. There is nothing behind it.

### 4.5 Sync the radio's Lua suite (M3)

**Costs: SD CARD, and a radio power cycle at the end.**

1. **Radio → USB → USB Storage** on the handset. (EdgeTX prompts on its own
   screen; the operator has to choose.)
2. **Browser folder prompt**: `showDirectoryPicker` on the card root. One
   gesture, remembered by permission afterwards.
3. Identify the radio: heliup's own id file first — it is the only identity
   heliup controls and should be **written on first mount**, not treated as a
   fallback — then the EdgeTX serial if a route to it exists, then ask.
   (`handoff.md` §8 flags that EdgeTX serial exposure varies by version; the id
   file is why that does not have to be solved first.)
4. Read the installed Lua suite version. **Which file this comes from is not
   known** — see §8. Until it is, the version is `manual` and says so.
5. Compute the constraint: the suite must satisfy **every** aircraft linked to
   this radio (`pinnedBaselineIdsLinkedTo`). If two linked aircraft want different
   generations, refuse and name both (§1.5).
6. **Plan before writing**: files to add, replace, delete — listed, with counts,
   before anything is touched. Terraform semantics, same as everywhere else.
7. **Back up first.** Copy the existing suite directory off the card into the
   registry. There is no excuse not to: it is a file copy, and "never flash
   without a successful backup" is the project's first invariant.
8. Write. Re-read to verify.
9. **Eject, then power-cycle the radio** — EdgeTX picks scripts up at boot. Say
   this; a sync that appears to have done nothing because the radio was not
   restarted is a support question heliup can pre-empt for one sentence.

### 4.6 Doctor — "telemetry stopped working"

**Costs: declared per check, and the operator chooses how far to go.**

The Doctor is not a diagnosis engine. It is an ordered list of checks with their
evidence and their price, which stops as soon as it has a named cause — and
which is allowed to end with "I cannot tell, and here is the cheapest next
test". That last outcome is the feature, not the failure.

| # | Check | Evidence | Cost |
| --- | --- | --- | --- |
| 1 | Is this aircraft even linked to this radio in heliup? | registry | free |
| 2 | Lua suite generation vs the aircraft's pinned baseline | radio + baseline | free if both held |
| 3 | EdgeTX vs the baseline's floor (`>=2.10`) | radio | free if held |
| 4 | Receiver ELRS major vs TX module ELRS major | both entities | free if both held |
| 5 | Is telemetry enabled on the FC's receiver UART? | `serial` line / `diff all` | CLI descent, no replug |
| 6 | Does the receiver answer at all, and at what version? | RX scan | REPLUG |
| 7 | Is the Lua suite actually on the card and complete? | SD read | SD CARD |
| 8 | Packet rate | possibly the `LINK_STATISTICS` RF-mode index, free during check 6 — needs confirming (§8) | REPLUG (shared with 6) |
| 9 | Telemetry ratio | **no route.** It is a TX-module setting reached from the handset | HANDSET, operator reads it out |
| 10 | Sensors need rediscovering after a firmware change | **no route.** Delete and re-discover sensors on the handset | HANDSET |

Checks 1–4 run instantly off remembered facts and catch the commonest cause: a
firmware upgrade that left the Lua suite behind. Only if those pass does the
Doctor start proposing costs.

Output shape:

> **Named cause:** the Lua suite on TX15S Max is 2.2.1. Goosky S2 Ultra now runs
> Rotorflight 4.6.0, whose baseline wants suite 2.3.x. The scripts on the card do not
> speak to this firmware.
> **Fix:** sync the suite (SD CARD). Blade 360 also flies on this radio and is
> pinned to `rf-2.2-stable` — moving the suite will affect it. [Show me]

versus:

> **No cause found from what heliup knows.** Checks 1–5 passed. The next
> cheapest test is a receiver scan, which costs one replug and would tell us
> whether the receiver answers and what version it runs. Checks 9 and 10 heliup
> cannot make at all — they live on the handset.

---

## 5. What heliup must never claim

The recurring failure in this codebase is not wrong data; it is several surfaces
each holding part of the truth and none holding it whole. The battery bug of
2026-08-04 is the canonical case: a status bar saying "no pack sensed", an
aircraft panel explaining ESC telemetry, and a meter reading 12.34 V, all
correct in isolation and collectively a lie. The receiver and the radio are more
exposed to this than anything else in the app, because almost every fact about
them is remembered rather than live.

Six rules, each with the failure it prevents.

**R1 — One fact, one owner, one surface.** If two regions would say something
about the same fact, one of them is wrong by construction. Applied: the status
bar owns the **cable** and nothing else. Delete "no pack sensed" from
`renderStatus`; the aircraft node already says the whole thing, with the meter
reading and what to do about it.

**R2 — Say who asked, when, and what came back — never just the conclusion.**
The receiver's tense is remembered by construction (§2.2). "Receiver: ExpressLRS
4.1.0" is a claim about now; "read before the last replug" is a fact. The seven
`DeviceStatus` values exist precisely so silence is not reported as health or as
fault: `unscanned` ≠ `unreadable` ≠ `missing` ≠ `no-target` ≠ `unknown-version`.
Use them for the radio too; do not mint a parallel vocabulary.

**R3 — Never claim a bind.** heliup may say what phrase it holds, what UID that
derives, and what evidence it has. It may not say "bound". `bindEvidence` never
upgrades without new evidence, and it **downgrades** when the receiver is
reflashed by anything other than heliup — including when heliup notices a
version it did not write.

**R4 — Never compare across version lines.** `lua-suite` 2.2.1 and
`rotorflight` 4.5.1 will be adjacent on the radio screen. Each row names its own
project and its own line. `firmwareProvenanceNote` already does this job for the
FC; the radio needs the same treatment before the rows exist, not after the bug.

**R5 — A cost is never discovered by paying it.** Anything in §3's vocabulary is
on the button and in the job header. The corollary: heliup does not offer an
action whose cost it cannot state.

**R6 — An explanation belongs to an outcome, not to a button.** The WiFi-mode
paragraph appears when the scan heard nothing, and at no other time. This is
already how `rxScanLines` works; the static copy in `index.html` is the
duplicate and it goes.

A mechanical test for R1, worth writing as an actual test the way
`session.test.ts` pins the status-string ordering: for a fixed set of readings,
assert that no two rendered regions contain contradictory statements about the
pack, the link, or the receiver. The battery case is the fixture to start from —
it is a real screen and it is recorded verbatim in `1569c75`.

---

## 6. Staged plan

Ordered by what unblocks what, and biased — as everything else in this repo has
been — towards doing the read-only, no-hardware-risk part first.

**S1. The radio exists, and the aircraft stops pretending to own it.**
No protocol work at all. Fleet region; radio entity surfaced from the registry
that already stores it; `edgetx` and `lua-suite` moved off the aircraft; matrix
and duplicate sections deleted; status bar reduced to the cable; cost tokens on
every action. *Unblocks: everything. Costs: no bench time.* This is where the
false statements in F2/F3/F6 stop being made, and it can ship on its own.

**S2. The receiver scan pays for itself.**
One CLI descent taking the snapshot, the `serial` listing and the preflight
before passthrough; `exit` rather than `dispose` on the abort path; the
receiver node inferred from the FC's serial config; the remembered tense.
*Unblocks: every later receiver flow, all of which start with this descent.
Bench: two scans, handset on and handset off, to settle the question in §8.*

**S3. The bind phrase is held and derived.**
Phrase on the radio, UID shown live, edge evidence recorded at `derived`. Still
nothing written to any device. *Unblocks: S4.*

**S4. Receiver update over Route A (WiFi).**
Fetch-and-verify first, `/config` UID compare as the gate, `prepareElrsImage`
with a fresh discriminator, the receiver's own target check as the final word,
`/config` again to confirm. *This is the first receiver write, and it is the
one that can prove itself.*

**S5. SD card, read-only.**
Mount, write the id file, read EdgeTX and Lua suite versions, compute and
display the fan-in constraint. Read-only first, exactly as the ESC and receiver
work was. *Unblocks: S6 and half the Doctor.*

**S6. Lua suite sync (writes).**
Backup, plan, apply, verify, and the "this affects the other helicopters"
warning as a hard gate rather than a note.

**S7. Doctor.**
Mostly a report over evidence S1–S6 already collect. It is last because it is
worth nothing until there is evidence to reason over — a Doctor built first
would be a list of things heliup cannot check.

**S8. Route B (serial receiver flash), if ever.**
It costs two replugs, cannot verify the bind, and has never run. Keep the code,
keep it behind the same confirmation an ESC write gets, and do not lead with it.

---

## 7. What this design does not solve

- **Two ESCs, one `am32` slot.** `buildDeviceTree` works around it per-node;
  the registry still holds one version. Untouched here.
- **Replacing an FC.** A new board is a new aircraft and the snapshots do not
  follow. The fleet screen is where a "same helicopter, new board" action would
  live; it is not designed here.
- **Multiple receivers on one aircraft.** Possible (a backup RX), not modelled,
  and the positional identity in §1.2 would not survive it.
- **The TX module's version.** heliup has no route to it and this design does
  not invent one; it is `manual` until someone finds one.

---

## 8. Open questions, and what would settle each

1. **Can an RX scan tell "bound but the handset is off" from "not bound"?**
   The scan already records `heardTypes` and `frameCount`. If a bound-but-
   unlinked receiver emits nothing on the wire, then silence has two causes and
   §4.4's `answered` evidence is worth less than it looks.
   *Settle it:* run the scan twice on the bench — once with the handset on, once
   with it off — and record `heardTypes` both times. Two replugs, one afternoon.

2. **Does `/config` distinguish a phrase-derived UID from a bind-button one?**
   Route A's gate (§4.2 step 6) has three branches and the third depends on it.
   *Settle it:* read `GetConfigUidType()` and `config.GetBindStorage()` in the
   ExpressLRS sources, then confirm against a receiver bound each way.

3. **Which file carries the installed Lua suite version?**
   §4.5 step 4 is a hole. *Settle it:* download a `rotorflight-lua-scripts`
   release for 2.2.x and 2.3.x, list their paths, and diff them against a real
   TX15S card. This also answers whether the suite directory name changed
   between generations, which decides whether a sync is a replace or a migrate.

4. **How is EdgeTX's own version readable, if at all?**
   `handoff.md` §8 flags that USB serial exposure varies by version, and the SD
   card's version file describes the *card contents*, not the running firmware.
   *Settle it:* plug a TX15S Max in and see what it enumerates, in both USB
   modes, on the EdgeTX version the owner actually runs.

5. **Is the packet rate readable from `LINK_STATISTICS`?**
   Doctor check 8 would be free if so. The frame carries RSSI, LQ, SNR, RF mode
   and TX power; the RF-mode index is the packet rate. The telemetry ratio, as
   far as this design can tell, is not in that frame.
   *Settle it:* check the field list in `crsf_protocol.h` before relying on it,
   and decode one real frame from a scan.

6. **Does an ELRS TX/RX pair require matching majors, or matching OTA protocol
   versions?** §1.6 asserts a rule heliup would render as a red verdict.
   *Settle it:* read the OTA compatibility check in the ExpressLRS sources.
   Until then, state the pairing as a fact and not as a verdict.

7. **Does the File System Access API carry the Lua sync, or does M3 force
   Tauri?** `handoff.md` §8's original question, unchanged. S5 is deliberately
   read-only partly so this is answered before anything depends on writes.
