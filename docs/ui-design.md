# The heliup shell: the rail is the plan, and why the tabs went

> Companion to `ui-rx-tx-design.md`, which designed the *information model*
> (§1) and sketched the screens (§2). This one is about the SHELL that model
> lives in — what is on screen at once, what switches, and what may never move.
> Where the two disagree, §6 below says so and why.

## 0. The complaint, in the owner's own words

One bench session, escalating:

- "counter intuitive (changing one section then scrolling to another)"
- "can we not improve the UX a bit to reflect the structure a bit more?"
- "i am trying the 4.6 upgrade path now; we should have progress indicators for
  flashing / writing etc to calm nerves … **no wait we do but i need to
  scroll**, cmon can we have a proper UI now? **i don't want to scroll
  anymore**"
- "can you get an agent on a proper UI? **no more scrolling we need a proper
  ground up design**"

The progress bar existed. It had existed since M2, and a copy of it had been
put in a sticky bar the week before. The complaint is not that heliup fails to
report progress; it is that finding anything meant moving the page, and a page
that has to be moved is a page that cannot be read while you are looking at a
helicopter instead of at the screen.

So this is not a polish request and it was not treated as one. The information
architecture was wrong.

Then, having seen the shell that first answer produced:

> "all the hardware should be in the rail, it should show current, intended and
> allow for incremental or full plan executions, rollbacks, etc."

and, on the shell as it stood:

> "i don't love the tabs."

§2 is the first answer and is still the foundation — the viewport-height grid,
the permanent link bar, the log as a drawer. §3 is the second answer, and it
replaces the navigation.

## 1. What was wrong to begin with

`index.html` was twelve `<section>` elements in a column, six of them numbered
like a walkthrough:

> 1. Connect · 2. Fleet · 3. This aircraft · 4. Back up the settings ·
> 5. Snapshots · 6. Job · Flash firmware (the older way) · Flash your own
> build · Radio · Console · Activity log · Raw MSP payloads

Three separate faults, and only the first one is about scrolling.

**A tutorial pretending to be an application.** Numbered steps describe a path
somebody walks once. An operator with a disassembled helicopter on the bench is
not walking a path: they are answering a question about the machine in front of
them, and the order is whatever that machine needs today. Numbering also lies
by omission — step 4 is not a prerequisite of step 5, and nothing said so.

**The subject was the page, not the aircraft.** `buildDeviceTree` already
produced the right model — an aircraft with a flight controller, its ESCs and
its receiver hanging off it — and it was rendered as *section 3*, between the
fleet and a backup button, with its own operations scattered into sections 4, 5
and 7. The mental model was right in the code and absent from the screen.

**Nothing knew what the operator was looking at.** With no notion of a current
surface, "show the plan" could only be spelt `hidden = false` followed by
`scrollIntoView`, and the arming gate — the screen that stands between a
restore with rejected settings and a helicopter that is allowed to arm — was a
`<div>` nested inside `#log-section`, at the bottom of the page.

## 2. The regions that fixed the scroll

Four regions. The page itself never scrolls; each region scrolls its own
contents.

### 2.1 The link bar is THE CABLE, and nothing else

This is a real distinction in the codebase, not a UI invention. `LinkSession`
(`state/session.ts`) owns the transport and the phase; `AircraftSession`
(`state/aircraftSession.ts`) owns what was detected on the other end. They
change independently, and during ONE flash the link is deliberately given away
and reclaimed several times:

    CLI reboot → DFU bootloader → re-enumerate as serial → reboot after `save`

Those hand-overs are normal. They used to surface only as a status string that
the next message overwrote, which is how a routine DFU manifestation reads as
something going wrong. A permanent place for the link makes the whole flash
legible, and it is the region that answers the question an operator actually
has while watching an ESC being written: *is it still connected, and how far
through is it?* Both answers are in row one, which nothing can scroll away.

The rules from `CLAUDE.md` are unchanged and are what this bar renders:
`release()` really closes the port so the Rotorflight or AM32 configurator can
have it, and latches `released` so heliup will not silently take it back;
`abandon()` walks away from a rebooting device without touching it. There is
still exactly ONE status string and the session still owns it.

### 2.2 The aircraft is a set of persistent hardware regions

Not an indented tree, and not a list that grows as scans come back:

| Region | The physical thing |
| --- | --- |
| Flight controller | the board — identity, firmware, target, build provenance |
| Flight pack | not a device, but hardware, and it gates every ESC write |
| ESC 0 / ESC 1 | separate motor controllers, main and motorised tail |
| Receiver | ELRS, reached through the FC |

Every operation lives on the region it acts on. "Capture snapshot" and
"Backups + rollback…" are on the flight controller. "Rescan", "Read firmware",
"Test write (1 blank page)", "Update firmware…" and "Restore backup…" are on the
ESC they would touch. "Scan receiver · REPLUG" is on the receiver.

**The slots are fixed, and an unread device is an invitation rather than an
absence.** `buildDeviceTree` deliberately omits a device nobody has looked at,
because "not scanned" and "did not answer" are different facts and only the
second is a fault. That is right for the tree and wrong for a screen: it means
the one place where *"reading this costs a replug"* belongs — on the device it
applies to — does not exist until the cost has already been paid, and it means
cards travel across the screen as results arrive, which on a bench mid-operation
is the worst possible time for a button to move. `core view/regions.ts` adds the
missing slots with status `unscanned`, whose meaning is already defined as
absence of evidence. It invents no hardware: a two-ESC helicopter nobody has
scanned shows ONE card saying "not scanned yet", never two.

**One card renderer.** `renderCard` in `ui/render.ts` draws every physical
thing — the aircraft, the FC, each ESC, the receiver, the pack, and the radio's
devices. This codebase's recurring bug is two surfaces describing one
helicopter differently (the version matrix vs the tree; the status bar's pack
voltage vs the aircraft panel's), and a second card renderer is how that starts.

### 2.3 The flight pack gets a region

> **2026-08-07 — superseded by the data-model refactor, stage 5.** The pack is
> a machine GAUGE now, not a region: one line on the connected aircraft's own
> fleet entry (`packGauge`, `RailGroup.gauge`), absent while there is nothing
> to say, with the standing facts below (held reading, attestation, sensing)
> folded onto the aircraft header as `Pack ·` diagnostics. Everything in this
> section about the GATE, the measured/attested split and the pack's own
> colour vocabulary still holds — only where it renders changed. And the fleet
> is grouped by CONNECTIVITY (`Rail.live` / `Rail.remembered`), not by kind;
> the display nouns are Aircraft / Transmitter. See `docs/data-model.md` §5.5.

It is not a device — no version, nothing writes to it — and it was invisible
except as a log line and a modal. That invisibility shipped a bug: the ESC scan
samples the pack at the last instant MSP answers and stores it for the write
gate, the re-detect immediately afterwards destroyed that reading, and every ESC
write was then refused with *"no battery reading was taken before passthrough"*
seconds after a scan that took one. It was unpassable, not strict, and it took a
bench session to find, because nothing on screen said whether heliup was holding
a usable reading.

So the region states two facts side by side, because they are two facts:

- **Now** — what the FC's sensing says at this moment. A property of the
  helicopter.
- **Last measured before passthrough** — what the last ESC scan read at the
  instant before MSP went away, with its age. A property of this session.

That second row originally read **"Held for an ESC write"** and, with no
reading, told the operator to *"scan the ESCs before a write"*. Making the gate
legible was right; describing it that way was not, and it outlived its own
design. The gate no longer consults anything a scan leaves behind — an ESC
write reads the pack itself as it enters passthrough (`CLAUDE.md`), so there is
nothing to hold and no prerequisite to announce. The row survives because
seeing it agree with **Now** is how an operator knows the pack heliup measures
is the pack on the bench; a test asserts it never phrases itself as a
precondition again.

And MEASURED is kept apart from ATTESTED. On the reference S2 Ultra the FC
reports `BATTERY_NOT_PRESENT` with a pack connected, because vbat is sensed
through ESC telemetry rather than a divider, so heliup asks the operator to
attest the pack instead of measuring it. That answer now appears on the region
afterwards, worded so it cannot be read as a measurement: *"you confirmed a
charged pack. heliup has NOT measured it and cannot check it."*

The pack has its own colour vocabulary (`core view/pack.ts`) rather than sharing
`DeviceStatus`. `DeviceStatus` answers "how does this version compare with the
target baseline"; sharing it would have meant a flat battery rendering as "update
available".

### 2.4 The log is a drawer

Every hardware finding in this project came out of reading the activity log, and
none came out of scrolling past it. Collapsed it is one line — the newest
message — so heliup is visibly still talking without giving up any of the
workspace. It opens to a band, or over the whole workspace for reading a session
back and copying it into a bug report. An error that arrives while it is shut
marks the toggle, because that is precisely the message this project debugs
from.

## 3. The rail is the plan — and the tabs are gone

The first answer put the fleet in a left rail and switched the workspace with
five tabs: **Aircraft · Job · Backups · Radio · Advanced**. All five device
regions lived inside the Aircraft tab.

That was wrong, and it was wrong in the same way the scroll was.

**Tabs are the opposite of regions.** The owner asked for "different regions of
the UI for the different pieces of hardware". A tab strip is mutually exclusive
by construction: one at a time, and the others are *hidden*. Switch to Advanced
and the aircraft's devices vanish; open the backups and the helicopter is off
screen. That is a milder restatement of the original complaint — acting on one
thing meant losing sight of another. Scrolling was the symptom; **not being able
to see the thing you are working on and the thing you are changing at the same
time is the disease**, and moving five sections into five tabs treats the
symptom.

**And the rail was doing almost nothing.** On a bench with one aircraft
connected it held one row, a port note and a build stamp, while the tabs carried
all the navigating. The load was in the wrong region.

So: **the hardware moved into the rail, and the tab strip was deleted.**

```
┌──────────────────────────────────────────────────────────────────────┐
│ LINK BAR   ● Connected · RTFL 4.5.1      [Re-detect][Disconnect][…]  │  never moves
│            ▓▓▓▓▓▓▓░░░░░ writing ESC · 62%                            │
├──────────────────────────┬───────────────────────────────────────────┤
│ HELICOPTERS              │  Goosky S2 Ultra   1 current · 2 to update│
│ ● Goosky S2 Ultra   conn.│  Managed against [rf-2.3 ▾]  [Whole machine]
│  ☑ Flight ctrl 4.5.1→4.6.0│ ┌───────────────────────────────────────┐ │
│    ALSO REQUIRED — you   │ │ ● ESC 1 (tail)  GOOSKY_3S_F421 2.19    │ │
│    did not select this…  │ │   MCU · settings layout · bootloader   │ │
│    Flight pack 24.6 V 6S │ │   [Rescan][Read firmware][Update…]     │ │
│  ☑ ESC 0 (main) 2.20=2.20│ └───────────────────────────────────────┘ │
│  ☑ ESC 1 (tail) 2.19→2.20│                                           │
│    Receiver  not scanned │           the workspace: DETAIL           │
│              wants 4.1.0 │        for whatever the rail selected     │
│ RADIOS                   │                                           │
│ ● RadioMaster TX16S      │                                           │
│   [Read another SD card…]│                                           │
│ ──────────────────────── │                                           │
│ ⚠ needs one more device  │                                           │
│ [Run 1 selected][Run all]│  ← pinned; never scrolls, never navigable │
├──────────────────────────┴───────────────────────────────────────────┤
│ ▸ Activity log   esc scan: entering passthrough…    [Copy][Clear]    │  one line
└──────────────────────────────────────────────────────────────────────┘
```

### 3.1 Every device is in the rail, always

`core view/rail.ts` builds it and `ui/rail.ts` paints it. Each helicopter and each
radio is a row; the one showing its insides carries a row per device beneath it
— flight controller, flight pack, ESC 0, ESC 1, receiver; handset firmware, Lua
suite, TX module. They are the SAME nodes the cards are drawn from
(`core view/devices.ts`), which is the point: the rail is a second surface for one
helicopter, and this codebase's most-repeated bug is two of those disagreeing.
`paintTree()` repaints both, by construction rather than by eleven call sites
remembering to.

**Hardware is shown only for the aircraft on the cable.** A remembered
helicopter that is not connected gets one sentence saying so, not five rows of
four-day-old versions. A row that looks like a reading and is not is exactly the
lie `AircraftSession` exists to prevent, and the rail must not reintroduce it
one column over.

### 3.2 Current and intended, per device, from different places

Each row is `now → intended`, and the two sides come from genuinely different
places:

- **Now** is a reading. `DeviceNode.version` is what the device actually
  answered, carried as its own field rather than parsed back out of heliup's own
  summary prose. Absent means heliup holds no reading.
- **Intended** has two sources, and the plan outranks the baseline.
  `ResolvedBaseline.installTarget(component)` is the baseline's opinion and exists whether
  or not anything has been planned; `PlanAction.target` is what a plan that has
  actually been made would write. They can differ — a rollback's target comes
  from a snapshot and has nothing to do with the baseline the aircraft is managed
  against — and showing the baseline's number beside a rollback step would name a
  version the run is not going to write.

**Where they differ, that IS the plan for that device.** `RailIntent` names five
states and three of them are refusals to claim anything: `unknown` (no reading),
`none` (no target), `not-versioned` (the flight pack). `unknown` prints
"wants 4.1.0" with **no arrow** — `→ 4.1.0` with nothing on its left is a
comparison heliup never made, and an unread device rendering as out of date is
what invites a flash off a reading nobody took.

`unknown` and `none` were one value in the first draft. They are separated
because they send the operator to different places: one is fixed by scanning the
device, the other by updating heliup's manifest, and only the first is about the
aircraft at all.

### 3.3 Incremental OR full execution, and never by accident

Each row that has a step in the plan carries a tick box. Below the rail, pinned
so it can never be scrolled or navigated away from, are the run controls:

    2 steps — 1 ticked, 1 they need.
    [                     Upgrade                     ]

> **Superseded 2026-08-06 — ONE CONTROL, ONE VERB.** The four above became
> `Upgrade`. The two Run buttons were one act at two scopes, and the scope is
> already decided by the tick boxes; `Discard` went when a plan stopped being an
> artefact somebody made; `Open plan` is a worklist door. Everything §3.3 argues
> for below is unchanged — see the note under "An empty selection is refused".

The engine for this is `subsetPlan` (`packages/core/src/plan/subset.ts`), and
using it is not optional. `applyPlan` satisfies a dependency only from a status
recorded in the same run, so handing it a raw filter would silently skip the
operator's own selection with "dependency did not complete" — true, and reading
to an operator as heliup refusing for no reason. `subsetPlan` returns the
dependency CLOSURE.

**`pulledIn` is shown before anything runs, three times over.** `subsetPlan`
reports the closure's additions separately from the selection precisely so a
caller can put them in front of a human, and an `fc` pulled in behind an `esc`
selection is a full-chip erase and a settings restore, not a footnote. So:

1. **On the row, as it happens.** Tick the ESC and the flight controller's row
   turns red immediately, with its reason, at the moment the tick that caused it
   lands — not in a dialog after the decision.
2. **Above the run buttons**, in a block that has no toggle and cannot be
   collapsed.
3. **As its own confirmation** (`confirmPulledIn`). With no way to ask, the run
   is REFUSED rather than silently widened.

That fourth dialog is deliberate. **The three confirmations stay three** — the
job's yes, the ESC flash plan's yes and the unmeasured-pack attestation are
different sets of facts, and folding any of them together is how one passes
unread. `pulledIn` is a fourth such question, which is a reason to add one, not a
reason to merge the others.

**An empty selection is refused, never widened.** `JobFlow.start([])` logs and
returns rather than running the plan: the difference between those two readings
of an untouched tick-box is a mass erase.

> **2026-08-06.** With one button, the SCOPE is `RailRun.scope` — read off the
> tick count — and the host has a different call for each, so an empty selection
> is never handed over as if it were a selection. The operator reads the scope
> in the line above the button ("The whole plan: 4 steps. Tick rows to run
> fewer.") and, at the moment it matters, in the confirmation, which names the
> closure device by device. The button carries no count at all, because a count
> on a write control is a thing that can be wrong — and was: `Run 1 selected`
> ran two steps.

A partial run is a different PLAN, not a filtered view of one: the `running` and
`finished` phases carry the subset, so the report describes the steps that
actually ran. The subset keeps the plan's id, so `renderApplyReport`'s
plan-identity check still lines the results up. A partial run also carries a
note saying which devices were left out and that they are untouched.

### 3.4 Rollbacks are reachable from the device

A rollback is a plan like any other — `planRollback` through the same executor
and the same confirmations — and the snapshots it plans from belong to the
flight controller, because they are its `diff all`. So "Roll back…" in the run
controls and "Backups + rollback…" on the FC card both land on the same list,
where each snapshot says what it would put back and `canRollBack` hides the
button for snapshots that could only ever be refused. There is deliberately no
second list of snapshots in the rail: two lists of one thing is how they come to
disagree.

An ESC's rollbacks are its own — "Restore firmware…" and "Restore settings…",
separate buttons because one changes what CODE runs and the other changes how
the MOTOR BEHAVES, at 27 pages and one page respectively.

### 3.5 The workspace is detail, not a place to go

With the hardware in the rail, the workspace is free to switch, because nothing
that must stay visible lives only there. It shows:

| Rail selection | Workspace |
| --- | --- |
| a device row | that device's card, with room for its details and actions |
| the aircraft row (or "Whole machine") | every region as a grid |
| a radio row | the radio surface |

and the surfaces reached FROM a device — the plan, the backups, the advanced
flash tools — each of which carries a "← Back to the aircraft".

`state/workspace.ts` survived the strip intact, because none of it was ever
about tabs. `focus` refusing to move an operator off an aircraft that cannot
arm, `disable` refusing to take that view off screen at all, and `release` being
the single spelling of "it has been settled" are rules about a helicopter.
`ui/shell.ts` lost `renderViews` and kept `showView`, which is the part that was
load-bearing: exactly one panel is visible and the workspace decides which.

### 3.6 The badge moved to the aircraft, which is better

A tab badge was the only thing on screen that outlived the status string —
there is one status line and a phase change replaces it, and a restore that
raises the arming gate has just rebooted the FC, so a phase change is coming.
With no tabs, that badge rides on the helicopter's own row in the rail, which is
always on screen. It is a better home than a tab was: "action needed" beside the
name of the aircraft that cannot arm says whose problem it is.

The arming gate itself is unchanged. It appears only when it exists, takes the
screen when it does, and **cannot be closed except by being settled**:
`Workspace.disable` refuses a blocking view, and `Workspace.release` is called
from exactly one place, after `completeRestore` returns. The operator can look
away — `select` is their own click and is never refused — and the badge is what
stops that losing it.

### 3.7 The radio is still a separate track

A different physical device on a different transport (a directory handle, not a
serial port), whose components are SHARED across every helicopter linked to it.
It is a peer group in the rail, never a child of an aircraft, and it keeps its
own surface.

The Radios group is drawn **even when there is no radio**, carrying the offer to
read an SD card. With no tab strip the rail is the only way in, a radio never
appears by itself — somebody has to hand heliup a card — and an offer that only
shows up once the thing exists is no offer at all. For the same reason the
aircraft's empty state carries a door to the advanced flash tools: choosing a
build folder is something an operator legitimately does before plugging anything
in, and those tools are otherwise reached from a flight controller that is not
there yet.

## 4. The rules that hold it together

1. **Nothing that reports what heliup is doing to your helicopter may require
   scrolling.** Status and progress are a grid row of their own; the run
   controls are pinned under the rail; `.views` and `#fleet` scroll their own
   contents. `main.test.ts` asserts the structure, not the pixels: `#live` is
   inside `.linkbar` and outside `.views`; `#rail-run` is inside `.rail` and
   outside both `#fleet` and `.views`.
2. **All the hardware is in the rail, and the rail never switches.** Whatever
   the workspace is showing, the machine is on screen.
3. **A region exists before it has been read**, so a cost can be declared before
   it is paid.
4. **A cost is never discovered by paying it** — unchanged from
   `ui-rx-tx-design.md` §3.
5. **Nothing ticked never means everything.**
6. **A device heliup had to add is shown before anything runs**, on the row that
   caused it and again above the button that would run it.
7. **One card renderer, one status string, one owner of the link, one status
   vocabulary.** `STATUS_TEXT` and `STATUS_SEVERITY` moved into
   `core view/devices.ts` when the rail became a second surface that colours a
   device, so the card and the row cannot come to paint one ESC two colours.
8. **A surface with nothing in it says so** rather than opening empty.
9. **The layout does not reflow under a working operator.** The device regions
   and the rail repaint on a link PHASE change (so an action cannot offer a link
   that has been handed to DFU) and deliberately not on every `note()`, which
   arrives many times during a flash. A rail row that cannot be ticked still
   holds the tick column, so names do not shuffle sideways when a plan appears.

## 5. Two real bugs found on the way

**`hidden` was not hiding.** The attribute is styled by the UA sheet, and an
author rule beats the UA sheet at equal specificity — so `.live-progress {
display: flex }` and `progress#flash-progress { display: block }` both cancelled
it. Both elements are toggled with `.hidden`, so an empty progress bar was on
screen from the first paint, underneath a status line reading "Not connected."
The fix is one rule (`[hidden] { display: none !important }`) and it matters
because the whole point of that bar is that its appearance means something.

**A rule that could never match.** Excluded rows were dimmed by
`.rail-run-planned .rail-role-excluded`, and `.rail-run-planned` is on the run
bar rather than an ancestor of the rows — so every row rendered at full
strength, and "in the plan but not in this run" looked identical to "in this
run". Found by rendering the rail to text and reading it, which is worth doing
to any surface whose whole job is to distinguish four states.

## 6. What was rejected, and why

**Tabs.** Kept for one iteration and then deleted; see §3. They are mutually
exclusive by construction, which is the property that makes them wrong for a
tool whose subject must never leave the screen.

**Keeping a reduced tab strip for "genuinely different contexts"** — the
aircraft on the cable vs the radio's SD card. Tempting, and rejected because the
rail already separates them better: two peer groups, both visible, with the
radio's shared-across-helicopters nature stated on it. A strip of two would have
been furniture that made one context invisible while the other was chosen.

**Making the tick box the row.** One control, "select this device", doing both
navigation and inclusion in a write. Rejected: looking at a device would become
a step towards flashing it, and on a bench with a pack connected that is not a
theoretical difference.

**Per-ESC selection.** `PlanAction.id` is the device kind, so a plan carries ONE
`esc` step however many ESCs the helicopter has. Both ESC rows therefore map to
the same step and the row says so; offering a per-ESC tick would be a promise
the planner cannot keep, broken at the last moment when the job asks which ESC.
Fixing it properly is a change to the planner, which this work does not touch.

**Showing the finished plan in the rail.** A `finished` phase carries a plan
that has already run, and "Run all 3 steps" beside a report is heliup proposing
to erase a flight controller it has just erased. The report keeps its own
surface; the rail goes back to the baseline's intent.

**A single scrolling column with better spacing.** The original starting point,
and it fails the actual requirement: on a 900 px-high laptop the fleet, the
aircraft, a plan and a console cannot coexist, so something is always below the
fold and the operator is always the one who has to find it.

**Collapsing Job and the one-device flash into one surface.** They are different
scales of operation and the older one is the path with the most hardware time on
it. Merging would have lost the distinction and the evidence.

**Merging the confirmation dialogs.** Explicitly refused; see §3.3.

**Putting the raw MSP table behind a `<details>` on the FC card** (as §2.6 of
the older doc proposes). It is an instrument, and a disclosure widget inside one
card makes the layout jump when it opens. It lives under Advanced, now reached
from the flight controller it reads.

**Adding a `DeviceStatus` for the pack.** It would have put a battery concept
into the vocabulary that judges firmware versions, where `worstStatus` and the
device summary would then have to account for a state no device can ever be in.

**A framework.** Out of scope by constraint, and unnecessary: the whole shell is
a CSS grid, a `hidden` toggle per panel and two small state machines.

## 7. Deliberately left for later

- **`main.ts` is still ~2,300 lines of wiring.** This change moved the
  navigation without decomposing the shell, on purpose: the owner is
  mid-hardware-session and every flow function is untouched except
  `JobFlow.start`, so a merge is a merge and not an archaeology exercise. The
  extraction to do next is still the ESC handlers, which are five near-identical
  passthrough wrappers.
- **The rail does not show a job's per-step progress on the row.** While a job
  runs the aircraft is badged `running` and the link bar carries the fraction,
  but the row of the device being written is not marked. `JobProgress` already
  carries `runningActionId`; wiring it into `RailDevice` is small and was left
  out rather than done hastily against a moving phase.
- **Per-ESC plan steps.** See §6. Until the planner can carry one action per
  ESC, the rail tells the truth about the limitation instead of hiding it.
- **The ESC region still reflows once**, when a scan turns one "not scanned"
  card into two. Anything better needs a motor count before the first scan, and
  the honest source for that is `MSP_MOTOR_CONFIG`.
- **The receiver region does not yet know whether a serial receiver is even
  fitted.** `ui-rx-tx-design.md` §2.2 has the answer (`parseSerialRxPort` over a
  `serial` line with the `FUNCTION_RX_SERIAL` bit), which would let the row say
  "on UART2" instead of the generic invitation.
- **Bind edges in the rail** — which radio an aircraft's receiver is bound to
  (`ui-rx-tx-design.md` §1.4). The rail has room for it, and now has the two
  groups it would draw an edge between.
- **No keyboard shortcuts and no drawer resize handle.** Both are wanted; the
  drawer's three fixed sizes cover the bench case.
- **`ui/job.ts` still cannot render a `JobNote`**, so `flows/job.ts` paints them
  into a sibling element. Worth folding in, and it is a change to the job view
  rather than to the shell.

## 7b. Rendering, dialogs and how much to say (2026-08-06)

Three decisions the bench forced, in the order they were made.

### Lit, into the light DOM, one panel at a time

`main.ts` was 3,640 lines with 24 hand-placed `paintTree()` / `paintRail()`
calls, and the rule "never repaint one alone" was enforced by every call site
remembering it. The rail is now rendered with lit-html; everything else is
still imperative, which is the point of doing this incrementally.

Two rules. **No shadow DOM** — the stylesheet is global and built on custom
properties resolved against `Canvas`/`CanvasText`, so a shadow boundary would
cut every rule in it; render with `render(template, root)` and no shadow root.
And **lit-html patches in place**, which is a bug fix rather than a nicety:
`replaceChildren` rebuilt every row on each repaint, throwing away focus and
scroll position on a surface whose whole purpose is ticking boxes.

That is what made **one repaint verb** affordable. Everything that changes
state calls `invalidate()`; every surface is redrawn; "which surfaces does this
touch?" has stopped being a question anybody can get wrong.

### Dialogs are the platform's `<dialog>`

Every question went through `window.confirm`, which cannot show a plan (the
flash plan arrived as `lines.join('\n')`), cannot express a CHOICE — two sites
asked "OK = ESC 0 (main), Cancel = ESC 1 (tail)", where Cancel means STOP
everywhere else and there silently meant flash the other motor — and can be
switched off by Chrome, after which it returns `false` with nothing shown.

`showModal()` gives the top layer, real inertness, a focus trap and Escape;
`<form method="dialog">` carries the answer out through `returnValue`. An
earlier draft hand-rolled all of it and was sixty lines of CSS longer and
worse. Three rules are safety rules: dismissal always resolves to the SAFE
answer, a `writes` action is NEVER focused, and `attest` gates the action
behind a tick for the unmeasured pack. **Never merge two questions to save a
click** — a job run asks up to four because they are four different sets of
facts.

### Say the state; put the cost on the thing that costs it

The recurring failure is text that outlives the reason it was written. The pack
card explained in two sentences that no reading had been taken AND that none
was needed — a paragraph about a non-event, correct when the absence gated a
write and left standing after it stopped. The receiver card carried three lines
on why serial passthrough has no exit command, which is a consequence of
SCANNING and belongs in the dialog that asks. The radio panel opened with four
sentences to somebody who had already found the screen.

Rules that came out of it, each with a test:

- **A card says what a device IS and whether it is well.** Everything else is
  `diagnostic` (it travels to the all-fields page) or belongs to the action
  that needs it. `statusNote` is pinned under 60 characters.
- **Absent, not disabled, when the precondition is the thing being asked for.**
  A dead control teaches what is coming; it does not earn a place when the
  operator has not yet done the one thing the screen is asking of them.
- **Two surfaces must not give the same instruction.** The rail and the
  workspace both said "connect a flight controller"; the workspace has room to
  do it properly and keeps it.
- **A control that names its own act needs no caption.** "Nothing planned yet.
  Plan an update, or roll back to a snapshot" sat above buttons reading "Plan
  update…" and "Roll back…".
- **A write button states what it will do before it is pressed.** The Lua sync
  had none — and adding it immediately exposed heliup resolving the wrong baseline
  and offering a silent DOWNGRADE.

## 8. Where the code is

| File | What it owns |
| --- | --- |
| `packages/app/index.html` | the four regions and every panel's markup |
| `packages/app/src/style.css` | the viewport-height grid; nothing else may scroll |
| `core view/rail.ts` | the rail model: every device, its now/intended, its role in the next run |
| `ui/rail.ts` | the rail and the run controls |
| `state/workspace.ts` | which surface is on screen, and what may take it |
| `ui/shell.ts` | `showView` and the log drawer |
| `core view/regions.ts` | the fixed hardware slots for the aircraft surface |
| `core view/pack.ts` | the flight pack: measured, held, attested, or not sensed |
| `core view/devices.ts` | the tree, and the one status vocabulary both surfaces read |
| `ui/render.ts` | `renderAircraft` — the selected device's detail, and nothing the rail draws |
| `core view/component.ts` | `buildDeviceDetail` — what that pane may say |
| `core view/fault.ts` | what a failure may say ON A DEVICE, and what belongs in the log |
| `plan/subset.ts` (core) | the dependency closure, and what it had to add |
| `flows/job.ts` | `start(selection?)` — a partial run is a different plan |
| `ui/dialog.ts` | every question, on the platform's `<dialog>` |
| `ui/gesture.ts` | borrowing a click back for `requestDevice()` |
| `main.ts` | wiring only, plus `invalidate()` — the one repaint verb |

## 9. The write queue, the band and the expert column (2026-08-07)

Four competing shells were built as runnable harness pages
(`packages/app/harness/zone-{a,b,c,d}`) and the best of each was merged into
`packages/app/src`. This section is what was taken, what was refused, and the
one core change all four of them independently asked for.

### 9.1 The core rename: heliup's own vocabulary was the checkbox

`railRun.reason` said *"Tick rows to run fewer"* and *"1 ticked"*;
`describeRailSubset` opened *"Selected:"*; `RailRole` had a `selected` member.
Those are the sentences an operator reads immediately before a full-chip erase,
and every one of them named a control that no longer exists.

The rename is in `core view/rail.ts` and NOT at the render site, deliberately.
Composing a replacement sentence in a painter from `run.steps` / `run.willRun`
would be a second implementation of the scope, computed away from where the run
is composed — which is exactly the shape that produced `Run 1 selected` running
two steps, the second a full-chip erase.

`RailRun.scope` went with it. There is one call now, `start([...staged])`, and
`start([])` survives as a backstop rather than as the guard.

### 9.2 The write queue IS the selector (from take B)

Staging puts an ITEM in an ordered list pinned under the tree; committing runs
exactly the list. `railQueue` builds it, `ui/queue.ts` paints it.

**"Nothing staged never means everything" stopped being a rule and became a
shape.** The commit control is absent until something is staged, and
"everything" is `Stage the whole plan — N steps`: a button that FILLS the list,
so every step ends up written down where it can be read. A count on THAT
control is safe, because pressing it writes nothing.

The dependency closure became an object rather than an alarm — an `fc` pulled in
behind an ESC is a line in the thing being agreed to, with its reason and the
name of the step holding it — and the queue survives the run: same items, same
order, gaining `WRITING…` / `WRITTEN · READ BACK`. That last property is why
`RailRunState` had to be invented to outrank `RailRole` in the first place: a
tick box has nowhere to go when a run starts and a queue does.

A stale queue is refused WHOLE, with one door, because the closure was computed
from the same readings. `staleActions` is the one comparison;
`planMatchesReadings` is defined in terms of it.

### 9.3 The band, and the state/connectivity split (from take C)

Four labelled fields with named owners — LINK · OPERATION · PORT · heliup — and
**a fact about the cable may appear only there**. No device row says
"connected", the header carries no link verb, and `renderStatus` is deleted from
`src/`. The bench contradiction (*"waiting for the FC to come back"* beside
`Connect flight controller`, on a connected and correctly flashed aircraft) was
two sources for one fact in two regions; it is now one `LinkState`, one
function, one region, and cannot be assembled.

**The band says HOW FAR. The left column says WHICH. Neither says both.** Taken
literally: `railOperation` carries the verb, the object and the step count, and
a row or a queue item carries a word with no number on it.

### 9.4 The expert column (from take A)

Right-hand column, folds to its own edge, three tabs about ONE device: Fields +
bytes, Identity, Console. `#view-fields` and `#view-console` are deleted and
`console`/`fields` are no longer `ViewId`s — a full-width workspace surface for
either took the helicopter away, which is the fault the tab strip was deleted
for.

Identity marks moved here off the rows. Two takes found independently that chips
on rows cost you devices; the deciding argument is that a hash answers "what
exactly is on it", which is this column's question, not "is this device where it
should be", which is the row's.

### 9.5 The platform work (from take D)

`light-dark()` collapses twelve accent declarations into four, and the two
`color-scheme` attribute rules stay because they are what it reads. Subgrid runs
down the whole tree — fleet → group → entry → list → row → row body — so the
intended column lines up across the helicopter AND the radio. `:has()` derives a
row's staged tint from the switch's own `aria-checked`, so one fact is written
once. Container queries on `.views` and `.expert-body` reflow the card grid and
the field provenance on the pane's own width, because opening the expert column
narrows a region without the window changing size at all.

### 9.6 What was refused

**Take C's segmented `Whole plan` / `Choose devices` scope selector.** It is a
mode, and a mode is a thing an operator can be in without noticing. The queue
answers the same question without one: the scope is the list, and the list is on
screen.

**Take D's view transitions.** Gated correctly in the mockup (not during a run,
not under `prefers-reduced-motion`), and still refused: `ui-flows.md` §9 rules
out animation on a bench, and a cross-fade that is right 95% of the time is a
rule enforced by a condition rather than by construction.

**Take A's `renderRunBar` survival.** It is gone entirely rather than kept
beside the queue. A second control that starts a write is the third door this
project has already paid for once.

## 10. The zone model, and the direction of a write (2026-08-07)

A second bench session with a real Goosky S2, screenshots, and eight complaints.
One of them was a defect and the rest were a change of subject.

### 10.1 heliup was offering to DOWNGRADE a flight controller, and it looked exactly like an upgrade

The bench aircraft reads Rotorflight **4.6.0** and is pinned to
**`rf-2.2-stable`**, whose `rotorflight` spec is
`{compatible: '4.5.x', recommended: '4.5.1'}`. 4.6.0 fails `4.5.x`, so `judge`
returned `update` and `actionForDevice` emitted a **flash targeting 4.5.1** — a
full-chip erase and a settings restore that move the aircraft BACKWARDS. The row
drew `4.6.0 → 4.5.1` behind an amber dot with a `Stage 4.5.1` control, which is
what every ordinary upgrade in this application looks like.

Both functions carried a comment saying heliup "does not propose a downgrade
because a baseline pins an older build", and both covered only the
ahead-but-still-COMPATIBLE case. Ahead AND outside `compatible` fell straight
through the sentence.

**It is not refused.** Pinning an older baseline and moving a helicopter onto it
is what a baseline IS, and the rollback path depends on being able to write an
older version. It is NAMED, and the direction is now a first-class fact with one
implementation (`plan/direction.ts`) that every surface asks:

| surface | what it says |
| --- | --- |
| the verdict | a `downgrade` `DeviceStatus` of its own — `STATUS_TEXT` reads *"newer than this baseline — it would go back"* |
| the row | `4.6.0 ↓ 4.5.1 OLDER`, the intended version in the `bad` accent, a red-tinted row |
| the row's note | *"4.5.1 is OLDER than the 4.6.0 fitted. Either this helicopter is pinned to the wrong baseline — the control above changes it — or you meant to go back."* |
| the staging switch | `Go back to 4.5.1`, not `Stage 4.5.1` |
| the queue item | `4.6.0 ↓ 4.5.1 DOWNGRADE`, with a red leading edge |
| the line above the button | *"One step goes BACKWARDS — an older version than what is fitted."* |
| the commit control | the word is **Downgrade** (`Write` for a mixed queue) |
| the confirmation | `GOES BACKWARDS: …` first, above the pull-ins, and `← GOES BACKWARDS` on the step's own line |

**The dot stays amber**, and that is the argument rather than an omission. Red
would claim something is WRONG with the aircraft and nothing is — a device ahead
of its baseline is a healthy device beside a pin that is behind it. Green would
say there is nothing to decide, and there is. So the dot keeps its monopoly on
SEVERITY and the direction is carried by channels that are not the dot: the
glyph, the word, the tint, and the words in `STATUS_TEXT`.

**`judge` is now the only implementation of the verdict.** The flight controller
was the last device still going through `statusOf` — a mapping of
`evaluateBaseline`'s `satisfies(compatible)` — so it could not tell a downgrade
from an update AND could not see the compatible-is-not-current rule at all. It
is also the device the defect was found on, which is not a coincidence: the
second implementation is always the one that is behind.

**The likely cause is one control under-reporting itself** — see §10.3.

### 10.2 The zones, as the owner stated them

> *"LHS should be all firmware (we need to be able to upload custom firmwares) in
> LHS, middle screen should be user friendly settings, RHS is expert / debug;
> bottom is console + status"*

That is a change of SUBJECT per zone, not a reshuffle, and it decides where
things live rather than how they look:

- **LEFT — ALL FIRMWARE.** Every version and what it is intended to be, the
  staging switches, the write queue, the baseline pin — and now the door to an
  image heliup did not resolve (`Firmware files`, a `<details>` at the foot of
  the column) and the stored ESC backups. `#view-advanced` is deleted: a surface
  named after how advanced the operator feels is not a place, and "flash a file
  I have" is a firmware act that goes through the same `applyBoardConfig` gate
  as the plan.
- **MIDDLE — settings and state.** It no longer repeats the version comparison
  or the identity marks. That was the *"a lot of duplication"* complaint
  precisely: the flight controller was drawn with the same two versions, the
  same arrow, the same chips and the same name as its row three inches to the
  left. The comparison is the left column's job because that column is where a
  write is composed from.
- **RIGHT — expert / debug.** Unchanged except that the raw MSP payload table
  arrived (by deletion: `Fields + bytes` already draws every payload with its
  hex beside the DECODED value, which is strictly more) and the console left.
- **BOTTOM — console + status.** The band, and ONE console: heliup's activity
  log and the flight controller's own command line, two halves of one
  transcript, in one drawer.

### 10.3 The picker showed one pin out of five

> *"and why can we only pick RF, shouldn't we pin ESC and ELRS versions too?"*

heliup already does. `rf-2.3` pins the Lua suite at 2.3.0, ELRS at 4.1.0, AM32 at
2.20 and EdgeTX at `>=2.10` — and the control rendered `rf-2.3 · rotorflight
4.6.0`. The most consequential setting in the application was under-reporting
itself by 80%, and it is the likeliest way an aircraft on 4.6.0 came to be
pinned to a baseline that installs 4.5.1: somebody picked from a control that
showed them one number.

The control is a `popover` picker now (`railBaselineOption` in core builds what
it offers, so both hosts say the same thing), the closed state lists every pin,
and each option in the picker lists its own. A range (`>=2.10`) is drawn
differently from an install: it is what the baseline TOLERATES, and drawing it
like `4.6.0` would claim heliup has an EdgeTX build to write.

It is still a VIEW of `FleetEntry.pinnedBaselineId` and never the source — the
choice travels in the handler call and nothing reads a value back off the
element.

### 10.4 If it writes, it stages

> *"but why do we have buttons for the esc, why don't they use the select /
> commit mantra?"*

The ESC card carried `Test write (1 blank page)`, `Update firmware…`, `Restore
firmware…` and `Restore settings…`. Each was a PARALLEL ORCHESTRATION: its own
image choice, its own confirmation, its own unmeasured-pack attestation, its own
passthrough hand-over and reconnect — and none of them reached `applyPlan`. So a
write composed there got no dependency closure, no queue, no staleness refusal
and no report, and every protection had to be remembered twice. That is the
third-door shape, in ESC form.

- `Test write` is deleted outright.
- `Update firmware…` needed no replacement: it IS the `esc-N` step the planner
  already emits, and the row's stage control composes it. The pinned-artifact
  question it used to ask moved into `chooseEscImage`, which is one of the four
  confirmations `createJobRunner` already asks AT COMMIT.
- The two restores became real plan steps. `restore-image` is a new
  `ActionKind`; `restore-settings` is device-relative and always was (a dump on
  a flight controller, the settings page on an ESC). They are staged from the
  firmware column, drawn in the queue, and executed by `EscDeviceAdapter`
  through the same battery gate and byte-exact backup as a flash.

**A restore carries a `backupId` and NO target version**, which is honest twice
over: `artifactFor` has no version dimension, and an AM32 ESC reports its version
out of the settings page that only the restored application rewrites — so
`verify(target)` would fail a good restore. With no target `applyPlan` reads
nothing back, and every surface spells that `written · not read back`.

### 10.5 The other four complaints

- *"why do we take up the space for the radio when it's not plugged"* — the
  `Radios` heading, its `None yet.` and a full-width button spent three rows on
  a device that is not there. With no radio in the fleet there is one quiet
  `+ Read a radio…` line; the way in stays, because a radio never appears by
  itself.
- *"why does the main screen scroll?"* — cut rather than shrunk. The middle lost
  the intended column, the arrow and the identity chips (§10.2); the component
  tree is four grid columns where it was eight.
- *"show whole machine pushes things down"* — that control was `hidden` until a
  device was picked, so picking one INSERTED a row and shoved every card below
  it down under the operator's own click. It is an unconditional breadcrumb now:
  same words, same height, dead when it would do nothing.
- *"disconnect / dark should not be hidden"* — both were in a `More…` popover
  and both fail the rule that decides what may be hidden (*is this rarely
  wanted?*, never *is it unavailable?*). A bench operator hands the port back to
  another configurator several times an hour, and the theme is how you survive a
  workshop with the lights off. `Disconnect` is in the BAND, beside the phase and
  the port it acts on; the theme is in the header, because it changes nothing
  about the helicopter and must not be a neighbour a hurried hand catches. With
  those two out one item was left in the menu, so the menu went.

### 10.6 What is NOT done, and is worth knowing

**Per-device pinning.** The owner's lifecycle is *"load, upgrade all to latest
stable; fly; and we'd pin when we had issues (e.g. pin tail if the new firmware
has issue)"*. Nothing here forecloses it and the shapes are ready for it:
`RailBaselinePin` is a list keyed on the component it names rather than one
summary string, so a line can later say *"…except this one, which you pinned"*.
Two things it will need that this pass did not build: it has to be per-DEVICE
rather than per-component (a helicopter has two ESCs and one `am32` component, so
a component-keyed pin would hold BOTH motors), and a pinned device should read
`ok` rather than `update` — it is where the operator put it. That is the same
question the downgrade verdict asks from the other side: *is this version the
operator's choice or heliup's?*

**The middle is not yet "user-friendly settings".** It has stopped being a
version dossier, which is what was asked for and is achievable by deletion. An
actual settings surface — servo trims, rates, the governor, in human terms — is
a feature nobody has built, and inventing one from the fields heliup already
decodes would be a worse answer than the honest gap.

## 11. One device in the middle, acts on the left, and a pin per device (2026-08-07)

A third bench session, the same 1440×900 screenshot, and six complaints:

> *"the rescan icons should be on the LHS along with everything else; the middle
> should only show the selected device; RF pin should only apply to FC; pin
> should be per device; it says 4.1.0 no less than 4 times and the RX isn't even
> selected, this is a mess"*
>
> *"and what are the errors doing in the LHS"* / *"and the middle"* /
> *"messy messy messy"*

Five of the six are one fault with one cause, and the sixth is a defect.

### 11.1 The count was exact, and a second full view is what produced it

`4.1.0` really did appear four times, on a screen where the receiver was not
selected: as its `now` on the rail row, as the intended version beside it, as
its `now` in the middle column, and inside `BFPV Nano 2G4RX 4.1.0` under that.

§10.2 had already cut the middle down — the intended column, the arrow and the
identity chips went — and it did not work, because the middle was still drawing
EVERY DEVICE. A second full view of the aircraft cannot be made to stop
duplicating the first; it can only be made smaller. Cards → dense rows → nothing
is the same move three times.

**So the middle is the DETAIL OF ONE DEVICE, the selected one.** With nothing
selected it shows the helicopter's own identity — a name, a uid, its own fields
— and never the tree again. `core view/component.ts` is `buildDeviceDetail` now,
and `DeviceDetailView` deliberately carries no `RailDevice`: an intermediate
draft kept one so the pane could draw a dot and a version "for orientation", and
that is exactly how the middle became a second rail the first time. Every field
a detail pane borrows from the row model is a field it will eventually render.
The pane is reached by clicking a row, under a breadcrumb naming the device,
with that row still on screen and marked; there is nothing left to orient.

Three smaller duplications went with it, all found by counting:

- **An expanded entry stopped repeating its own rows.** `FleetEntry.summary` is
  `rotorflight 4.5.1 · am32 2.20 · elrs 4.1.0`, and directly beneath it the rows
  say all three WITH their intended versions. `RailGroup.summary` is absent when
  the rows are drawn — decided in core, so both hosts drop it for one reason —
  and survives on a COLLAPSED entry, where it is the only thing said about that
  helicopter.
- **A device's own name became a FIELD.** `GOOSKY_3S_F421 2.20` was a
  descriptor, so a surface that wanted the NAME got the version with it. It is
  `Firmware name` / `Reported name` / `Firmware` in `DeviceNode.details` now.
- **The row prints heliup's CONCLUSION and the middle prints the REASONING.**
  `RailDevice` has carried `finding` and `note` since the dense tree existed and
  its own doc always said a dense surface prints the first and puts the second
  one interaction away — but the rail printed `note`, because it was then the
  only surface between an operator and the reason a tick box is missing. So the
  tail ESC's five lines about swapped ESCs sat permanently in a 17rem column AND
  were repeated word for word in the middle. The split finally lands where it
  was designed to.

Counted again afterwards on the reference helicopter: each version appears once
as a reading and once more only where a row is making a comparison. The other
copies belong to other owners — another helicopter's collapsed summary, the
band's fact about the cable, the activity log — and each of those is the only
thing that owner says.

### 11.2 A transport error was being rendered as a device reading, four times

The defect. Both ESC rows, in both columns, carried this where a version
belongs, ellipsised mid-word:

    4-way command 0x37 failed: D_GENERAL_ERROR. If this keeps happening part-way
    through a long read or write, POWER THE HANDSET OFF and try a…

The path: `escScan` stored `error.message` on the reading, `buildDeviceTree`
used it as the node's `summary`, and `nowText` falls back to `summary` when
there is no version. A sentence written for the activity log had become the
device's IDENTITY, re-printed by every repaint.

Three rules, and `core view/fault.ts` is the second and third:

1. **A row never carries prose.** An unreadable device's `now` is
   `did not answer` — `STATUS_TEXT.unreadable`, which already existed — with the
   red dot carrying the severity.
2. **Remediation is not identity.** "POWER THE HANDSET OFF and try again" is
   advice about the OPERATION that failed, not a fact about the ESC.
   `FourWayError` splits `summary` from `remedy`; `message` is unchanged, so the
   log loses nothing, and `faultSummary` is what a caller STORING a fault takes.
   A caller cannot persist what it never received. `CrsfTimeoutError` got the
   same treatment for the same reason.
3. **A fault that is still too long is DROPPED, never truncated.** An ellipsis
   mid-word is the thing being fixed. The full text is in the log and on the
   selected device's detail; the row says the word.

`DEVICE_SUMMARY_MAX` is 60 — the cap `statusNote` has always carried — and a
test walks every node `buildDeviceTree` produces from a paragraph-length fault.
The length guard is the FAULT's alone: an early draft applied it to verdict
notes too and silently deleted *"serial number is not \"ELRS\" — may not be an
ExpressLRS device"*, which is sixty-one characters and the most important thing
heliup can say about a receiver.

The flight pack had the same fault one device over: `not measurable here — the
FC reads 0.00 V and reports no pack` was its row word. It is `no pack sensed`,
with the reading as a field and the explanation as the note the detail pane
draws.

### 11.3 Acts moved to the left column, on the selected row

> *"the rescan icons should be on the LHS along with everything else"*

The left column is the firmware/device column and it is where acts on a device
belong; the middle is for reading and setting configuration, not for operating
hardware. `RailHandlers.actionsForDevice` / `actionsForEntry` hand them in by
row id, and `actStrip` (`ui/rail.ts`) is the one renderer — `renderActions` is
deleted from `ui/render.ts` rather than kept as a spare, because a second
renderer of a block of buttons living in the module where those buttons used to
be is how they come back.

Both rules it carried came with it: everything that WRITES is separated and kept
last with the shared cost stated once above the group, and an act may be a
picture alone only when it neither writes nor declares an `ActionCost`.

**On the SELECTED row and no other**, which is a height decision made by
looking. Drawn on every device row the strip costs five extra lines on the
reference helicopter — on the surface whose standing complaint is losing rows
off the bottom. On the selected row it costs one, and it appears under the
operator's own click on the row they are already pointing at, which is the
`<details>` reflow hazard this stylesheet already accepts and confines. Acts on
the whole machine (`Read ESC firmware (all)`) sit on the expanded entry, under
the baseline control.

Nothing here writes: every ESC write became a staged plan step in §10.4, and the
pin writes only to heliup's own record.

### 11.4 The pin is per DEVICE, and it is a source-of-truth move

> *"pin should be per device"* — and the lifecycle from §10.6: *"load, upgrade
> all to latest stable; fly; and we'd pin when we had issues (e.g. pin tail if
> the new firmware has issue)"*.

A baseline is the fleet-wide intention; a pin is the exception discovered in the
air. `DevicePin` (core `registry/types.ts`) records a version and when it was
taken, and `Aircraft.devicePins` / `Radio.devicePins` key it by **the id the
device tree gives the device** — `fc`, `esc-0`, `esc-1`, `rx`. Per DEVICE and
never per component, because a helicopter has two ESCs and one `am32`: anything
keyed on the component would hold both motors, and *"pin tail"* could not be
said at all. `devicePinKey` is the one translation between the two vocabularies
a device has (`elrs-rx` the plan step, `rx` the node) and a test pins it against
the ids the tree builders actually emit — a table that drifted would silently
store pins nothing ever reads.

**It is the same move `Aircraft.localBuild` makes, made deliberately.** A local
build moves firmware from upstream source of truth to DEVICE source of truth by
accident of what was flashed; a pin does it on purpose. `CLAUDE.md`'s corollary
then decides the verdict: something whose source of truth is the device can
never be out of date, because there is nothing upstream for it to be behind. So
`judge` answers **`ok`** and asks the pin FIRST — ahead of `downgrade`, which is
the same question from the other side (*is this version the operator's choice or
heliup's?*) and now has an answer. A permanent amber dot nagging about a
decision already made is how amber stops meaning anything.

What each surface does with it:

| surface | what it says |
| --- | --- |
| the verdict | `ok`, with `pinned to 2.19 by you` |
| the intended column | the PIN, not the baseline — pinned, the baseline's number is a version heliup has been told not to write |
| the trailing control | `Pinned`, dashed, and pressing it RELEASES; the version is in the accessible name because the intended column an inch left already reads `= 2.19` |
| the act strip | `Pin 2.19` when there is none, `Release pin` when there is |
| the plan | a `noop` with `reason: pinned to 2.19 by you`, which no row can stage and no run writes |

**A pin applies only while the device still READS the pinned version.** An AM32
ESC has no serial number, so a changed reading is the component-swap signal and
heliup cannot tell a swap from a flash by another tool. Honouring the decision
over hardware that may be new would be inventing consent; discarding it would be
throwing away the operator's. So the pin STOPS APPLYING, the row names both
numbers, the plan warns `pin-superseded`, and the act strip offers BOTH doors —
`Release pin` and `Pin 2.20`. heliup picks neither.

### 11.5 The baseline control lists what the machine can carry

> *"RF pin should only apply to FC"*

§10.3 made the control list all five pins, which fixed a control that named only
Rotorflight and created two faults doing it. `lua-suite` and `edgetx` are the
RADIO's components — `evaluateBaseline` already excludes them from an aircraft's
verdict, because no route through that USB cable reaches a handset's SD card —
so a helicopter was being offered pins heliup cannot act on. And every version
the list named was named again on the row directly below it.

`railBaselineOption(baseline, scope)` takes the components the machine can
carry, `Rail.baselines` and `Rail.radioBaselines` are two lists, and the CLOSED
control drops the list entirely: **each device row already shows its own
intended version, and that IS the per-component view.** The pins survive inside
the picker, on each option, which is where somebody choosing between baselines
has to see what differs.

### 11.6 What is NOT done

- **The middle is still not "user-friendly settings".** It is now the detail of
  one device — its own fields and heliup's reasoning — which is what was asked
  for and is achievable by deletion. Servo trims, rates and the governor in
  human terms is a feature nobody has built, and inventing one from the fields
  heliup already decodes would be worse than the honest gap. On a device with
  few fields the pane is thin, and that is the gap showing rather than a
  rendering fault.
- **No CLI verb pins a device.** `Registry.pinAircraftDevice` exists and
  `planUpgrade` honours it, so `heliup run` already respects a pin taken in the
  browser — but there is no `heliup pin`, and `docs/cli-surface.md` §1 has no
  row for it yet.
- **A pin is not shown in the job confirmation.** A pinned device produces a
  `noop`, so it never reaches the queue or the dialog, which is correct — but an
  operator who expected the tail in the run has to look at its row to find out
  why. The worklist would be the place to say it once.
- **Nothing prunes a pin for a device that stops existing.** Rescan a
  two-ESC helicopter as one-ESC and `esc-1`'s pin sits in the record,
  inert. Harmless, and it would be wrong to delete it — the ESC may be back
  next week.
