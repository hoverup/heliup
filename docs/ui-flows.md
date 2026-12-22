# heliup, organised by what the operator is trying to DO

> A top-down redesign of the browser app around the six CUJs of
> `handoff.md` §4, rather than around the hardware tree.
>
> Companion to `ui-design.md`, which designed the SHELL (the four regions, the
> rail, the log drawer) and is not superseded: every safety property it argues
> for survives here, and §6 below says where each one lives afterwards. Where
> the two disagree, this document says so and why.
>
> The mockups are `packages/app/harness/flows.html`; the screenshots are
> `packages/app/harness/shots/`. §7 is my own review of them, including the
> things that still read badly.

## 0. The diagnosis: this app has nouns and almost no verbs

The current shell is a permanent **rail** (every device, what is on it now,
what it is intended to be, tickable for a partial run) beside a **workspace**
that shows "detail for whatever the rail selected". Both are organised by
HARDWARE. The rail is a list of things; the workspace is a card about a thing.

The six CUJs are not things. They are verbs:

| CUJ | The verb | Where it is in the app today |
| --- | --- | --- |
| 1 Fresh setup | *set this new machine up* | **nowhere** |
| 2 Routine upgrade | *bring it to its baseline* | `Plan update…`, a button in the sidebar |
| 3 Rollback | *put it back* | `Roll back…`, the button beside it |
| 4 Component swap | *that's a different ESC — deal with it* | **nowhere** |
| 5 Fleet | *what do I own and what has drifted* | a list of names in the rail |
| 6 Doctor | *why doesn't my telemetry work* | **nowhere** |

Four of six have no door. The two that do share a corner of a sidebar, phrased
as heliup's internal nouns ("plan", "roll back") rather than as the thing the
operator came to do. And the app's front page — what you see with a helicopter
connected and nothing chosen — is a grid of device cards: an inventory, at the
moment when what the operator wants is a recommendation.

Meanwhile the engine already knows the answer. `buildDeviceTree` judges every
device, `planUpgrade` produces the steps, `jobCosts` prices them, `subsetPlan`
computes the closure, `snapshots` hold the way back. **The knowledge is all
there and the screen makes the operator assemble it.**

So this redesign is not a rewrite and it does not delete the rail. It gives the
verbs a home, and it demotes the noun surface from "the front door" to "the
inspector".

## 1. One sentence

> **The workspace's default is a short list of what heliup has FOUND on the
> machine in front of you, each item saying what it read, what it would change,
> what that costs, and offering exactly one act — and the rail beside it stays
> exactly what it is: the machine, permanently, with the tick boxes that scope a
> run.**

## 2. The shell

Unchanged in structure, because the structure was forced by the bench and not by
taste: the page never scrolls, the cable is row one, the machine is always
visible, the log is a drawer.

```
┌───────────────────────────────────────────────────────────────────────────┐
│ LINK BAR  heliup                                    [Re-detect]  [More…]  │  never moves
├────────────────────────────┬──────────────────────────────────────────────┤
│ THE MACHINE (the rail)     │  WHAT NEEDS DOING                            │
│ ● Goosky S2 Ultra   conn.  │  [Put it back] [Something's not working] […] │  the doors
│   ☐ Flight ctrl 4.5.1→4.6.0│  ┌─────────────────────────────────────────┐ │
│     Flight pack  not read  │  │ Bring this helicopter to rf-2.3          │ │
│   ☐ ESC 0 (main) 2.20=2.20 │  │ Read on the cable just now: …            │ │  a finding
│   ☑ ESC 1 (tail) 2.19→2.20 │  │  Flight controller 4.5.1 → 4.6.0         │ │
│     Receiver     4.1.0=4.1 │  │  ESC 1 (tail)      2.19  → 2.20          │ │
│ ───────────────────────────│  │ NEEDS: REBOOT · FLIGHT BATTERY           │ │
│ ⚠ needs one more device    │  │ [Plan it — writes nothing]               │ │
│ 2 steps — 1 ticked, 1 they │  └─────────────────────────────────────────┘ │
│ need.    [   Upgrade   ]   │                                              │
│ ● Connected · RTFL 4.5.1   │                                              │  the status,
│ ▓▓▓▓▓▓▓░░ page 17/27 · 62% │                                              │  pinned here
├────────────────────────────┴──────────────────────────────────────────────┤
│ ▸ Activity log   esc scan: 2 ESCs read · main 2.20 · tail 2.19            │
└───────────────────────────────────────────────────────────────────────────┘
```

Three changes, and they are the whole redesign.

### 2.1 The workspace's default becomes the WORKLIST

Not a device grid. A list of findings about the machine on the cable, in
priority order: **blocking → running → updates → questions**, then a row of
doors. Device detail still exists and is one click away in the rail; it is no
longer what you land on.

### 2.2 The rail is KEPT and DEMOTED — from navigation to subject

Keep it. Three reasons, and the first is not negotiable:

1. **Safety properties 1 and 2 live on it.** "Nothing ticked never means
   everything" and "the pull-in lights up on the row that caused it" are
   properties of a per-device tick box that is visible while a run is scoped and
   while it executes. A task list has no row to light up. There is nowhere else
   to put them.
2. **The machine must be visible while a task runs.** A task pane that owned the
   workspace would hide the helicopter — the exact disease the tab strip had, in
   a nicer coat.
3. **Density.** Seven devices, seven `now → intended` comparisons, one glance.
   The worklist says "2 changes" and you have to open it. For READING the
   machine the rail is strictly better; for DECIDING the worklist is. That is
   why both stay.

Demote it in two specific ways:

- **The rail loses its verbs.** `Plan update…` and `Roll back…` move to the
  worklist, where they are intents with evidence beside them. The run bar then
  has exactly one job — run what is ticked — and is **absent** when there is no
  plan, which also deletes the empty-state furniture `ui-design.md` §7b already
  complained about. In `railRun`, that is the `plan === undefined` branch
  returning `present: false`.
- **Clicking a row opens the inspector, not "the aircraft surface".** Same card
  renderer, same content; it is simply no longer the home page.

And it gains one thing it should have had already: **per-row job progress.**
`JobProgress.runningActionId` is already carried through the job flow and
`ui-design.md` §7 lists wiring it into `RailDevice` as "left for later". Under a
task-first shell it stops being a nicety: the workspace is now free to be
showing the doctor or the fleet while an ESC is mid-write, so the rail is the
only always-visible surface that knows which device is being written.

### 2.3 One verb per surface, and only one place a write can start

| Surface | Verb | Writes? |
| --- | --- | --- |
| Worklist | **decide** — produces a plan, opens a task | never |
| Rail rows | **scope** — which steps are in this run | never |
| Run bar | **commit** — the only place a plan starts writing | yes |
| Dialogs | **confirm** — four questions, four dialogs | — |
| Inspector | **look**, plus this-device-now operations (read firmware, restore *this* ESC's backup) | yes, single-device |

The one subtlety is the last row. A device card legitimately carries writes that
are not plan steps — a byte-exact ESC firmware restore is not a baseline
operation. The rule is not "one write button in the app", it is: **a
multi-device operation with a dependency closure starts only in the run bar; a
single-device operation starts only on that device.** Never blend them; a plan
that could be launched from a card would be a closure nobody scoped.

## 3. The task model

### 3.1 Findings, offers, and the evidence rule

```ts
type Task =
  | { kind: 'finding'; because: string;  /* … */ }   // heliup read something
  | { kind: 'offer';   /* no evidence */ }           // a door the operator may want
```

**A finding may not exist without `because` — the reading that produced it, in
heliup's own words.** This is the task-list form of the rule that forbids an
arrow with nothing on its left: a card with no evidence is heliup inventing
work, and inventing work is how a tool talks somebody into a flash. The
mockup enforces it in the type.

An **offer** is a door: rollback, doctor, "read the receiver". heliup has
noticed nothing; the operator may simply want it. Offers carry no evidence
because there is none, and they are drawn as a quiet one-line row rather than as
cards — see §7, where they started as cards and pushed the doctor below the
fold.

There is a third state and it is the honest one. **`cannot`**: a change heliup
can SEE and cannot MAKE. The radio's Lua suite is 2.2.1 against a baseline that
installs 2.3.0 — a real finding — and there is no `radio-sd` adapter, so no plan
step can carry it. That is prose on the card, never a disabled button: a dead
control teaches what is coming, and nothing is coming until somebody writes the
adapter.

### 3.2 A card's anatomy

```
● Bring this helicopter to rf-2.3                        2 of 4 steps write
  Read on the cable just now: the flight controller answered 4.5.1 and the
  tail ESC answered 2.19. Both are below what this baseline installs.

  Flight controller   4.5.1  →  4.6.0
  ESC 1 (tail)        2.19   →  2.20
    Writing an ESC goes through the flight controller, so it comes too.

  NEEDS: REBOOT · FLIGHT BATTERY
  [ Plan it — writes nothing ]  [ What would change ]
```

- The **verb line** is what the operator would say they are doing.
- The **evidence line** cites readings, with their age when it is not "just now".
- The **changes** are aligned columns, not prose: at arm's length the eye reads
  down the `to` column, and a device with no arrow is a different SHAPE rather
  than a differently-worded sentence.
- **`from` absent ⇒ no arrow, ever.** The card prints `wants 2.20`, exactly as
  the rail does. One rule, two surfaces, one spelling.
- **Costs come from `jobCosts`**, so the card and the dialog charge the same
  price for the same plan.
- **One act**, and it says whether it writes.

### 3.3 Ordering

1. **Blocking** — the aircraft cannot arm. Above everything, including the
   report it arrived with.
2. **Running** — the job in progress.
3. **Updates** — findings with a plan behind them.
4. **Questions** — findings with no write, like the ESC-identity one.
5. **On the radio** — findings about a different device, banded separately,
   because "shared by every helicopter bound to it" is a different kind of act.
6. **Doors** — the offers row, which is pinned under the header and therefore
   above all of it in SPACE while below it in priority.

## 4. The six CUJs

### CUJ 1 — Fresh setup (screenshot 8)

**Intent:** box-fresh BNF, wants a configured helicopter, has never used heliup.

**Screens.** heliup detects an STM32 uid it has never seen. The worklist is
replaced by ONE task, a numbered sequence — a first setup genuinely is one — and
the rail stays beside it so the machine never leaves the screen:

1. **Name it.** Anchored to the uid, which survives reflashes.
2. **Choose what it is managed against.** What each baseline installs, side by
   side. Not a silent default.
3. **Save what is on it now.** *Not optional, and the screen says why:* the
   factory tune is the vendor's work, its source of truth is the device, and
   there is no other copy.
4. **Write the firmware** — naming BOTH artifacts, the unified image and the
   board config spliced into it.
5. **Put the settings back** — the dump from step 3; rejections listed.
6. **Sync the radio's Lua suite** — with `Read a radio…` as the step's own
   control, because the precondition is a thing the operator can do.
7. **Check the bind and the telemetry** — **heliup cannot do this**, and the
   step says so in prose with a dashed border and no control. Nothing here will
   ever tick itself.

**Never let them:** flash before step 3 succeeded; acquire a pinned baseline by
accident; read a tick as a verification heliup did not perform. And **before a
baseline is pinned there is no intended column at all** — heliup's default
opinion is not an intent, and a rail saying `4.5.1 → 4.6.0` next to a workspace
saying "it is not judging it against anything yet" is two surfaces describing
one helicopter differently.

**Honest status:** presets are modelled and resolved by `presetsFor` and called
by nothing; step 7 does not exist. The design shows both as unbuilt rather than
implying them.

### CUJ 2 — Routine upgrade (screenshots 2–6)

**Intent:** the common case. "Is this thing current, and if not, fix it."

**Screens.**

- **Worklist.** One card, `Bring this helicopter to rf-2.3`, with the two
  divergences and the counted costs. `Plan it — writes nothing`.
- **The plan.** One row per step: device, `from → to`, kind, `backed up first`,
  its costs as chips, its reason, its artifact — *and, for the flight
  controller, the board config that will be spliced in*. A step that names one
  artifact where two are written is a step nobody can check, and the
  unified-target defect is exactly what that invisibility cost.
- **Scoping.** Tick the tail ESC; the flight controller lights red on its row,
  in the block above the Run buttons, and on its step in the plan. Three places
  before anything runs; the dialog is the fourth.
- **Running.** Progress in row one. The plan marks steps `written · verified` /
  `writing…` / `not ticked`. The rail marks the row being written and stops
  shouting about the selection. The run bar becomes one sentence, not four dead
  buttons.
- **Report.** Per step: what was **written** and, separately, what was **read
  back**. These are two facts and heliup must not fold them — a flash that
  checks its own work has proved the transfer, not the contents; the AM32 proof
  in `m5-hardware-validation.md` §5 was a SEPARATE read three minutes later.

**Never let them:** run an empty selection; run a closure they have not seen;
see a merged confirmation; see a report next to a live "Run all" (see §7 — I
shipped that in my own first draft, and `ui-design.md` §6 had already rejected
it).

### CUJ 3 — Rollback (screenshot 7)

**Intent:** "put it back the way it was."

**Screen.** Backups newest first. Each says WHAT IT WOULD PUT BACK (the
component versions), how it was come by (`captured by heliup` / `imported ·
identity NOT verified`), and its age. Then either `Plan this rollback — writes
nothing`, or a **refusal with its reason on the row**:

> heliup will not plan this one. It records rotorflight 4.5.1 next to baseline
> rf-2.3, and rf-2.3 installs 4.6.0 — so the image it would resolve is not the
> firmware this snapshot names.

A refusal is information; a missing button is a bug the operator will report.
The lede states the thing people get wrong: a rollback is firmware AND settings
AND, when it applies, the suite — as a unit.

**Never let them:** roll back to a snapshot whose baseline and versions
disagree (`artifact-mismatch`); import a mismatched dump without the override
and the permanent mark; read "restored" from a save the FC never rebooted for.

### CUJ 4 — Component swap (screenshot 2, second card)

**Intent:** the operator did not come with this task. heliup noticed.

**Screen.** A card that ASKS: *"Is the tail ESC still the one heliup has on
record?"* — the record says 2.20, this ESC answered 2.19; that is either a
re-flash by another tool or a different ESC, and **heliup cannot tell which,
because an AM32 ESC has no serial number.** Two acts, both about heliup's
RECORD: accept the reading, or go and look at the ESC. The write, if one is
wanted, is in the upgrade card above — this card must not carry a second copy
of it (§7).

**Never let them:** see heliup assert a swap it cannot detect; have the record
silently updated, which erases the evidence that something changed; plan a flash
from a record heliup already knows is stale.

**Honest status:** per-ESC steps and the mismatch signal exist; rebind does not.

### CUJ 5 — Fleet (screenshot 10)

**Intent:** "what do I own, and what has drifted."

**This is a PLACE, not a task**, and pretending otherwise would be a lie: there
is no act available on a helicopter that is not on the cable. Two tables —
helicopters, then radios, because a radio is not a helicopter with different
columns — and every cell that is not a live reading is **italic, muted, and
dated**. Amber marks a component away from ITS OWN machine's baseline.

**Never let them:** see a four-day-old version rendered like a reading; find an
action here that would write to something not on the cable; see a dash where a
version belongs because a column does not apply (§7).

### CUJ 6 — Doctor (screenshot 9)

**Intent:** "the telemetry doesn't work." Not a version question at all.

**Screen.** Symptom-first. A list of CHECKS, each naming the fact it read:

```
✗ The flight controller carries a board configuration
    custom-defaults area at 0x08002808..0x08004000 is present and BLANK
✗ ESC telemetry is enabled
    feature ESC_SENSOR absent from diff all
✓ A serial port is assigned to ESC telemetry
    serial 2 1024 115200 57600 0 115200
– The ESCs report telemetry frames — needs an ESC scan, which needs a pack
```

Then a **NAMED CAUSE** with the mechanism in two sentences and a task to fix it.

Two rules. **Every check names its evidence** — the all-fields page is the data
layer and this is its verdict layer, so a check with no citation is an opinion.
And **heliup may never say "everything looks fine"**: it says how many checks
ran and how many could not, and why. Six out of eight is not a clean bill of
health.

The worked example is deliberately the real defect: an FC flashed without its
board config, which cost this project months and was diagnosed by a human
bisecting heliup against the Rotorflight Configurator. That was a Doctor case
with no Doctor.

**Honest status:** none of this exists. It is the cheapest big win in the
product because its data layer is already built.

## 5. Where a task-first layout is WORSE than the rail

Stated plainly, because for some of these it genuinely is.

1. **Mid-write, the operator has no task — they have a machine.** The question
   is "is it still connected and how far through is it", and the answers are the
   link bar and the rail. The worklist contributes nothing. This is why the task
   pane may never own the workspace.
2. **Reading the whole machine at a glance.** Seven devices with two versions
   each is a table; a task list is a paragraph per item. For CUJ 2's *reading*
   half the rail wins outright.
3. **Diagnosis by browsing.** "What does `MSP_BATTERY_STATE` say" cannot be
   task-organised. The all-fields page is deliberately hardware-shaped and
   deliberately un-designed; Doctor sits on top of it and must not replace it.
4. **Anything where the object is the point.** "Update the firmware" needs
   "which ESC". Per-ESC steps exist precisely because the object matters, and
   the hardware axis reasserts itself the moment a task touches one of two
   identical devices.
5. **The first run.** With nothing connected heliup has read nothing, so it has
   found nothing, so the worklist is EMPTY. A task-first shell's first
   temptation is to fill that emptiness from remembered versions — which is the
   lie the whole `AircraftSession` design exists to prevent. The worklist must
   be willing to be blank.
6. **It adds a navigation concept the rail did not have.** The doors row is a
   small strip of always-available verbs, and a strip of verbs is one bad
   decision away from a tab bar. What keeps it honest: it changes only the
   workspace, it never hides the subject (the machine is in the rail), and each
   door is a verb with a subtitle rather than a view name. It is worth watching.

## 6. Where each safety property lives afterwards

| # | Property | Where it lives in this design |
| --- | --- | --- |
| 1 | Nothing ticked never means everything | Rail tick boxes + run bar; `railRun` refuses an empty selection. The worklist cannot start a run at all, so it cannot widen one. |
| 2 | `pulledIn` shown before anything runs, on the row that caused it | Rail row (red, with reason) + block above the Run buttons + the step in the plan pane. Three, plus the dialog. |
| 3 | Four confirmations stay four | Unchanged. The worklist adds no confirmation: `Plan it` writes nothing, so it asks nothing. |
| 4 | One status string, owned by the link session | Unchanged — the link bar. The worklist never writes status; a blocking task is a CARD, which is what lets it outlive a phase change. |
| 5 | One repaint verb | Strengthened: the worklist is a third view of the same `buildDeviceTree` + plan result, so it must be inside `invalidate()`. A fourth surface repainted by hand is the same bug one dimension over. |
| 6 | Absent, not disabled, when the precondition is what is being asked for | Run bar absent with no plan; rollback door absent with no snapshots; `Re-detect`/`Disconnect` absent with no link. **Exception, deliberate:** future STEPS inside a task the operator has already started are shown inert, because there they teach the shape of the operation. |
| 7 | A write button states what it will do | `NEEDS:` line on every card, same vocabulary as the card and dialog. Costs from `jobCosts`. |
| 8 | Never a dash where a version belongs; never an arrow with nothing on its left | `changeRow` refuses to draw an arrow without a `from` and prints `wants X`; the fleet splits its tables rather than dashing a column that does not apply. |
| 9 | Four accents over Canvas/CanvasText; theme is three-state | `flows.css` contains no raw hex. Every screenshot is taken in both themes. |

## 7. What the screenshots showed — my own review

Render it and look at it. Eight defects, every one of them in a screenshot and
none of them the kind of thing a test asks about. Six were mine; two are in the
product.

**Mine, fixed in the mockups:**

1. **Two doors to planning on one screen.** The worklist card said `Plan it` and
   the rail's run bar still said `Plan update…`. Two surfaces giving the same
   instruction — my own §2.2 says the verbs move, and the first draft moved them
   without removing the old ones. Fixed: no plan ⇒ no run bar.
2. **A finished plan left live in the rail.** Screenshot 6 had `Run all 4 steps`
   armed beside a completed report — "heliup proposing to erase a flight
   controller it has just erased", which `ui-design.md` §6 had explicitly
   rejected and which I reproduced anyway. Fixed: after a run the rail shows the
   machine as re-detected, ticks gone, run bar gone.
3. **Two cards proposing one write.** The swap card listed `ESC 1 (tail) 2.19 →
   2.20`, word for word a row of the upgrade card above it. Cry-wolf in its
   purest form, invisible until both were on screen. Fixed: the swap card asks a
   question and carries no arrow.
4. **The doctor door below the fold.** Offers as cards, under three findings, on
   a laptop: the one thing somebody in trouble is hunting for needed a scroll.
   Fixed: offers are a one-line row under the header.
5. **A stale role, shouting.** During the run, the flight controller's rail row
   still read `ALSO REQUIRED — you did not select this` in red, minutes after it
   had been written and verified. `selected`/`pulled-in`/`excluded` describe a
   plan being ASSEMBLED; a run needs its own vocabulary and it must outrank the
   role.
6. **`elrs-rx` on screen.** The plan step for the receiver rendered as heliup's
   internal noun, because the tree calls it `rx` and the planner calls it
   `elrs-rx`. Fixed by falling back to `RAIL_DEVICE_LABEL`, the table the job
   view and the dialogs already share.

**In the product, found by the harness — BOTH FIXED 2026-08-06:**

7. **The run button counted the selection, not the run.** With the tail ESC
   ticked and the flight controller pulled in, the button read **`Run 1
   selected`** and then ran two steps, one of which is a full-chip erase. The
   count on the button is the last thing read before pressing it.
   `RailRun.willRun` is the closure's length, and the button read
   `Run 2 steps, 1 not ticked` whenever the two disagreed.

   **AND THEN THE BUTTON LOST ITS COUNT ALTOGETHER (2026-08-06).** Correcting
   the number fixed that instance and left the shape that produced it: a count
   on a write control, computed somewhere other than where the run is composed.
   There is ONE control now, `Upgrade`; `RailRun.scope` reads the scope off the
   tick count and the host has a different call for each; the numbers are in the
   sentence above the button and in the CONFIRMATION, which names the closure
   device by device. `start([])` still refuses, so an empty selection still
   cannot become everything. The status line moved into that same corner — the
   foot of the rail — so "how far through" and "on which device" are one glance
   apart rather than the width of the window.
8. **Two baselines could get into one row.** `buildDeviceTree` takes an
   `evaluation` computed from one baseline; `buildRail` takes a `baseline` for
   the intended column, and nothing joined them — a tree evaluated against
   rf-2.3 in a rail on rf-2.2-stable drew `4.5.1 = 4.5.1` in green with
   *"target baseline wants 4.6.0"* underneath it. `DeviceNode.targetBaselineId`
   now carries the baseline every verdict was computed against, and `buildRail`
   throws rather than picking a winner: both answers put a wrong number in front
   of somebody deciding whether to erase a flight controller.

   **And the guard immediately caught a live instance — in these mockups.**
   `railFor` passed the HELICOPTER's baseline as `radioBaseline`, so screen 8
   (aircraft pinned to rf-2.2-stable) drew a radio tree judged against rf-2.3.
   That is the coupling `pinnedBaselineIdsLinkedTo` was deleted for, reproduced
   in the harness written to demonstrate the fix — which is the strongest
   argument for the throw that could have been asked for. The note above saying
   "the app happens to pass the pinned baseline to both; nothing makes it" was
   right about the hazard and wrong about who had already stepped in it.

**One stale comment:** `harness/rail.ts` explains that reaching the dependency
closure "takes a genuinely incompatible ESC" and builds a 1.94 fixture for it.
That stopped being true when below-`recommended` became a real step and plans
gained per-ESC actions: the ACTUAL bench aircraft (tail on 2.19) now produces a
tail flash and pulls the flight controller in. These mockups use the real state.

**What still reads badly, and I am not pretending otherwise:**

- **The worklist is three cards deep on a laptop** and the radio band starts at
  the fold. Correct priority, but it means a second helicopter's worth of
  findings would need a "3 more" affordance I have not designed.
- **The plan pane repeats the rail.** Every step is also a rail row, and on
  screenshot 3 you read `4.5.1 → 4.6.0` twice, sixteen centimetres apart. It is
  defensible — the rail is the scope control, the pane is the evidence — but it
  is the weakest join in the design, and if anything here is wrong it is this.
- **The report is long.** Four steps of evidence, two of which are "nothing to
  do". A completed run probably wants noops collapsed to one line.
- **`Something is not working` is a vague door.** It is honest (heliup has found
  nothing, so it cannot be specific) but it is the wordiest thing on the screen
  and the least like the rest of the vocabulary.
- **The setup sequence is seven steps** and only three of them are things heliup
  can do today. That ratio is the truth about CUJ 1 and the screen shows it, but
  it does not flatter the product.

## 8. What I would build first

In order, and each is small because the engine already exists:

1. **The worklist as the workspace's default**, findings only, derived from the
   `buildDeviceTree` result + `planUpgrade` + snapshots. Pure function, testable
   without a DOM, four CUJs get a door. **Biggest change per line in the whole
   design.**
2. **Move the verbs**: `Plan update…` / `Roll back…` become worklist cards;
   `railRun` returns `present: false` with no plan. Deletes furniture, removes
   the duplicate door.
3. **Fix the run-button count** (§7.7). One line, and it is the label on the
   control that starts a full-chip erase.
4. **Per-row job progress in the rail** (`JobProgress.runningActionId` →
   `RailDevice`), with a run vocabulary that outranks the selection role.
5. **Written vs read back, split, in the report.** The distinction is already
   real in the ESC path; the report just does not say it.
6. **Doctor v0 with ONE symptom** — telemetry. Its data layer is the all-fields
   page, its worked example is a defect this project has already paid for, and
   it is the only item here that would make somebody tell a friend.

## 9. Not worth building

- **Routing, URLs, back/forward history.** The state that matters is the
  hardware's, and it is not in a URL.
- **Transitions and animation.** Anything that moves while a write runs is a
  cost with no benefit.
- **A wizard that hides the machine.** The rail exists so nothing does that.
- **A task history surface.** The activity log is the history, and it is where
  every hardware finding in this project came from.
- **Onboarding, tours, empty-state illustrations.** The empty state has one
  sentence and should keep it.
- **Reordering plan steps.** The order is a dependency order, not a preference.
- **A second visual identity.** "Nice" here means legible at arm's length in bad
  light. Restraint is the feature.

## 10. The mockups

```sh
pnpm --filter @heliup/app run harness         # serves :5199
# then open http://localhost:5199/harness/flows.html   (?theme=dark for dark)
```

`packages/app/harness/flows.ts` drives the REAL pipeline — `buildDeviceTree` →
`aircraftRegions` → `buildRail` → `renderRail`, `planUpgrade` against the
SHIPPED manifest, `subsetPlan`, `railRun`, `jobCosts`, `baseline.artifactFor`
and `boardConfigFor` — on the reference aircraft (Goosky S2 Ultra, two AM32
ESCs, main 2.20, tail 2.19). The fixture lives in `harness/reference.ts` so
other harness pages can share it. Only the task-card view model is new, and it
is derived from those results rather than typed out: the claim of this design is
that heliup already knows what needs doing, and a hand-written card would prove
nothing except that a designer can write a sentence.

Screenshots (both themes) are in `packages/app/harness/shots/`, with
`INDEX.txt`:

| File | Screen |
| --- | --- |
| `screen-1.png` | nothing connected — heliup has found nothing and says nothing |
| `screen-2.png` | connected — what needs doing (the front door) |
| `screen-3.png` | the plan, nothing ticked |
| `screen-4.png` | the tail ESC ticked — the flight controller comes with it |
| `screen-5.png` | running |
| `screen-6.png` | finished — and the helicopter cannot arm |
| `screen-7.png` | put it back, including the backup heliup refuses to plan |
| `screen-8.png` | a helicopter heliup has never seen — set it up |
| `screen-9.png` | doctor — a symptom, the checks that ran, a named cause |
| `screen-10.png` | the fleet — history, and it says so |
