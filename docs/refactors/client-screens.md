# Client screens and the tactical shell: where one state's answer to a button lives

A screen of the client and the battle's tactical shell each hold a state (a phase, a mode) and
answer a button by that state. This plan says where the answer of the next state is written, and
what the functions that hold today's answers look like afterwards. It answers section `st-60` of the
harness's structure spec (`specs/monster-realm-v2/structure.spec.md`), called "the section" below:
that section names the functions, lists five remedies to score, fixes what no remedy may change, and
asks seven questions for the plan to decide. "The header" is that spec's bullet for `st-58` to
`st-60`, which sets the four questions a judge scores and what no plan may offer. The decision and
what it rules out are in `docs/DECISIONS.md` ("A new state of a screen or of the tactical shell
answers a button in a function named for it; the arms already built are not reshaped"), which amends
one recorded decision (section 7). It is measured at commit `9d172b21`; every line number below is
that commit's. Work is named by its id in the harness's specs (`ts-6b-5`, `bt-15`), as the commits'
subjects name it.

## 1. What exists

### 1.1 The screens

A screen is a `ScreenAdapter` (`client/src/ui/screens/types.ts`): `init`, `viewModel`, `onButton`
and `paint`. `onButton(vm, state, btn)` is its one input method and answers a `ButtonStep`: the next
state and a `ScreenResult` (`consumed`, `unhandled`, or a command for the host). So whatever a
screen shows inside its frame (a list, a sheet over it, a page, a sub-list, a Yes / No) is a value
of that screen's own state, and the answer to a button in it is written inside `onButton`.

| Function | Lines | What it holds |
| --- | --- | --- |
| `monstersScreen.onButton` (`ui/screens/monstersScreen.ts`) | 342 to 542 | An opening: `settle`; `base`, the settled state with the last feedback line, a pending Move or feed and a handed-out commit ended; three closures (`finish`, which applies `withShown`; `done`; `to`); Start, which pops to the base; a guard that drops an A or an X aimed at a phase the settle just changed; the lookups `found` and `mon` for every phase but the list. Then a switch over the seven phases (`list`, `sheet`, `summary`, `nickname`, `feed`, `evolve`, `evolveConfirm`) with no default arm, and inside each arm a switch over the button (`nickname`: three `if`s). 46 return statements. |
| `settle` of `monstersScreen` | 235 to 300 | Six blocks in a row over one `let next`: the keys and the cursor re-seated; a phase whose monster is gone made the list; the food or path cursor of a `feed`, `evolve` or `evolveConfirm` phase re-seated, or the phase dropped a level; a pending feed and a pending Move each resolved into the feedback line; `withShown`. The table of 1.3 has what each reads and writes. |
| `socialScreen.onButton` (`ui/screens/socialScreen.ts`) | 175 to 300 | An opening: `settle`; two closures (`done`, `to`); a switch for Start and Select; a guard that drops an A aimed at a phase the settle just changed. Then `if (phase.kind === 'walkUp')` with a switch over the button, `if (phase.kind === 'list')` with a switch over the button, and what is left, which is the sheet: its row looked up (and the list restored if it is gone), `send`, `if (phase.confirm !== null)` with the Yes / No's switch, and the sheet's switch. |
| `settle` of `socialScreen` | 124 to 142 | Four blocks: the cursor reconciled; a sheet whose row is gone or whose actions changed, and a walk-up whose player is gone, made the list; the two list signatures; the same object returned when none of the four changed. The table of 1.3 has what each reads and writes. |
| `helpScreen.onButton` (`ui/screens/helpScreen.ts`) | 63 to 98 | A switch for Start, Select, X and Y; `if (state.detail !== null)`, where a fresh A or B closes the detail and every other button waits; then a switch: B pops, A opens an entry or reports a problem, any other button steps the cursor. Two states behind one `if`. |
| `controlsScreen.onButton` (`ui/screens/optionsScreen.ts`) | 196 to 252 | `base`, the state with a handed-out request dropped; Start; `if (base.capturing !== null)`; `if (base.confirm !== null)`, the Reset all confirm, stepped through `navStep`; then a switch for Select, B, X and Y, a `navStep` over the page, and a switch over the kind of the activated item. Three states behind two `if`s. |

The section leaves seven more `onButton`s alone. What each holds:

| Function | Lines | What it holds |
| --- | --- | --- |
| `shopScreen.onButton` (`ui/screens/shopScreen.ts`) | 196 to 306 | Monsters' shape in small: an opening (`settle`, Start, Select), then a switch over three phases (`browse`, `qty`, `confirm`), each a switch over the button. Total over the phase. |
| `bagScreen.onButton` (`ui/screens/bagScreen.ts`) | 165 to 252 | Monsters' opening (`settle`, `base`, `finish`, `done`, `to`, Start, a guard on a stale A) with Select answered there too, then a switch over four phases (`list`, `sheet`, `info`, `picker`), all but `info` stepped through `navStep`. Total over the phase. |
| `tradeSessionScreen.onButton` (`ui/screens/tradeSessionScreen.ts`) | 230 to 335 | A session that is gone pops on any press. Then `settle`, a switch for Start and Select, a guard that drops an A, Left or Right aimed at what the settle just changed, `if (prompt !== null)` with the Yes / No's switch, and the editor's switch over the button: the cursor, the amount with its held-arrow streak, A on a row, B. Two states behind one `if`. |
| `journalScreen.onButton` (`ui/screens/journalScreen.ts`) | 78 to 109 | `settle`, Start, Select; `if (base.detail !== null)`, where a fresh A or B closes the detail; then B, a guard that drops an A or Y aimed at a detail the settle just closed, Y, and the list's `navStep`. Two states behind one `if`. |
| `dialogueScreen.onButton` (`ui/screens/dialogueScreen.ts`) | 125 to 166 | A switch for Start, Select and B; two early returns (in a battle, with no dialogue); a switch for the arrows and A. Only A branches on the screen's state: a press that re-keys the node only paints, one during the reveal finishes it, and one inside the resend window does nothing. |
| `healScreen.onButton` (`ui/screens/healScreen.ts`) | 63 to 100 | One switch over the button: the Yes / No is the whole screen. |
| `battleScreen.onButton` (`ui/screens/battleScreen.ts`) | 62 to 101 | A total switch over the button that returns a `BattleOp` for the view to apply. It branches on no state. |

What a row of a sheet does is not in `onButton`: `act` and `moveOf` (Monsters), `commandOf` and
`questionOf` (Social) are functions of the same file that `onButton` calls. `act` and `moveOf`
return `readonly [MonstersScreenState, ScreenResult]`, and `onButton` passes the pair to `finish`.

The phase of both screens is a union discriminated by `kind`, exported, and read by the screen's
tests; Monsters' is also read by `ScreenHost.monstersQuickMove` (`ui/screens/index.ts`).

### 1.2 The tactical shell

`TacticsBattle` (`client/src/tactics/tacticsBattle.ts`, 1905 lines) holds its input state in
`#mode`: `idle`, `menu` (with a `MenuLevel`: `root`, `skills`, `bait`, `clear`, `forfeit`, and a row
index), `aimMove`, `aimSkill`, `aimRecruit`. An input arrives as a `BattleOp` through
`applyBattleOp`, as a pointer tile through `#pointTo`, as a click on a menu row, which sets the
index and calls `#chooseRow` inside `#atomic`, or through the public `cycleUnit` and
`toggleDanger`.

| Method | Lines | What it holds |
| --- | --- | --- |
| `applyBattleOp` | 573 to 608 | A total switch over the op, inside `#atomic`: each arm calls the method for that input (`#move`, `#activate`, `#back`, and the ones for Start, Y, X and the shoulder buttons). |
| `#atomic` | 615 to 639 | Runs an input and, on a throw, restores `#mode`, `#clearHoldable`, `#cursor`, `#selected`, `#memory`, `#dangerOn`, `#drafts` and `#lastActive`. It restores neither `#inflight` (on purpose: a plan that was sent stays sent) nor `#hint`. |
| `#move` | 647 to 676 | A total switch over the mode (`default: mode satisfies never`): the menu's index, the move band's cursor, the aim's step, the free cursor. |
| `#back` | 716 to 751 | A playback check, then a total switch over the mode: each arm is the mode B returns to; at rest B pops the last drafted action. |
| `#activate` | 753 to 779 | A total switch over the mode: at rest A selects the unit under the cursor and opens the root menu; in the menu it calls `#chooseRow`; in an aim it calls `#confirmMove` or `#confirmAim`. |
| `#chooseRow` | 782 to 826 | Guards (a view model, menu mode, a plan, a row that exists and is enabled), then a total switch over the menu level. `root` calls `#chooseRoot` with the row's key. The other four arms hold their body: `skills` and `bait` open an aim, `clear` and `forfeit` are the two confirms. |
| `#chooseRoot` | 828 to 860 | A switch over the row's key, a `string`: eight cases (`move`, `skills`, `recruit`, `flee`, `end`, `submit`, `clear`, `forfeit`) and `default: return;`. |
| `#confirmAim` | 907 to 924 | `if (mode.kind === 'aimSkill')` and `if (mode.kind === 'aimRecruit')`, each committing its action; any other mode falls off the end. |
| `#pointToInner` | 984 to 1042 | `if aimMove`; `if aimSkill or aimRecruit`, with an inner `if aimSkill` and an `else` that is the recruit; then what is left, which is a click at rest or in the menu. |
| `#menuRows` | 1261 to 1313 | A total switch over the menu level that builds that level's rows as `MenuRowVM`: `key` (a `string`), label, reason, `enabled`, `sub`. `#move`, `#chooseRow` and `#frame` call it. |
| `#reconcile` | 1317 to 1350 | Brings the selection, the cursor, the mode, the drafts and the in-flight keys up to a new view model. |
| `#compute` | 1354 to 1378 | Saves `#selected`, `#cursor`, `#mode`, `#lastActive`, `#drafts`, `#inflight` and `#vm`, sets `#vm`, runs `#reconcile` and `#frame`, and restores the seven on a throw. |
| `#frame` | 1381 to 1555 | Builds the whole frame. Lines 1385 to 1415 revalidate the mode against the live lists: an `if` chain over `menu`, `aimSkill` and `aimRecruit` that writes four of the method's `let` bindings (`mode`, `aim`, `recruitTarget`, `cursor`). In menu mode it calls `#menuRows` a second time at line 1504 for the dock. |
| `#commit` | 1687 to 1702 | Writes `#mode`, `#cursor`, `#hint` and `#clearHoldable` from the frame and paints. |

The root rows come from `menuRows` of `tactics/commandModel.ts`, whose rows carry `id: MenuRowId`
(`move`, `skills`, `item`, `recruit`, `flee`, `end`, `submit`, `clear`, `forfeit`). `#menuRows`
copies `id` into `key`, where it meets the keys of the other levels (`skill:7`, `bait:none`,
`clearYes`), so `#chooseRoot` receives a `string`.

### 1.3 The section's claims, checked at the base

| The section says | At the base |
| --- | --- |
| Each sub-list, confirm, page or shortcut is another arm or case inside `onButton`, with a block in `settle`, a paint field and a layout row. | So. A shortcut (X in the list) is a case of an existing arm and has no `settle` block. |
| `monstersScreen.onButton` is a switch over the phase. | So, and the compiler holds it total: the method declares its return type and the switch has no default arm, so a phase with no arm is error TS2366 (tried: 1.5). |
| `socialScreen.onButton` is the same shape written as an if-chain. | So. The chain's last block is whatever is left, and it reads the sheet's fields: a new phase that has those fields compiles and is answered as a sheet (tried: 1.5). |
| `#move`, `#back`, `#activate` are total over the mode and `#chooseRow` over the level. | So: each ends `default: … satisfies never`. |
| `#pointToInner`, `#confirmAim` and the revalidation in `#frame` are if-chains; the compiler asks nothing of a new mode there. | So (tried: 1.5). With a new aim mode A does nothing in `#confirmAim`, a click is answered as a click at rest, and the mode is never revalidated. `#frame` has two more such places the section does not name: its overlays and its forecast panel, each an `if` on the mode (3.4, site 11). |
| `#chooseRoot` switches on a string with a default arm that returns. | So. `item` has no case; `menuRows` always emits the Item row disabled, and `#chooseRow` returns on a disabled row before `#chooseRoot` is called, so no press reaches the default arm today. |
| A new menu level is an arm in `#chooseRow` and `#menuRows` and a case in `#chooseRoot`. | So. The compiler asks for the two arms and not for the case (tried: 1.5). |
| `MenuRowId` already has `item`. | So (`commandModel.ts:23`), with a label in `tactics/strings.ts`. |
| `mainMenuStep` calls `gateStep` in one line. | So: `if (state.gate !== undefined) return gateStep(state, state.gate, input);` is the first line of `mainMenuStep`, and `gateStep` is a function of the same file with the same result type. The gate is an optional field of the state, not a member of a phase union. |
| `SCREEN_ADAPTERS` holds adapters typed over `unknown`; `ACCEL_PATHS` holds data. | So: `Readonly<Record<FrameId, ScreenAdapter<unknown, unknown>>>` in `ui/screens/index.ts`, and `Readonly<Record<MenuAccel, AccelPath>>` in `input/router.ts`. |
| `sheetStep` in `ui/actionSheetModel.ts` is a pure model with its own state and step. | So. `confirmStep` and `confirmLayout` are beside it; `controlsScreen` reads `confirmLayout`. |
| The Yes / No is written out in five screens with one Up / Down rule; the copies differ in default and in what another button returns. | So (1.6). |
| `controlsScreen`'s confirm moves on a held arrow. | So (tried: section 9). |
| The `clear` and `forfeit` levels are menu rows, which a held arrow walks. | So: `#move` in menu mode steps the index with no check for a repeat. |
| ts-6b-5 put the hint in `ScreenHost.monstersQuickMove` and `ui/hintBarModel.ts`. | So. The call that joins them was in `main.ts` when ts-6b-5 landed and is in `shell/interact.ts` (line 144) at the base. |
| `settle` returns the object it was given when nothing changed and keeps the phase object. | So in both screens. |
| Both `onButton`s compare the phase by identity. | So: `settled.phase !== state.phase` (Monsters, A and X) and `state.phase !== kept.phase` (Social, A). |
| `#atomic` leaves the in-flight keys out on purpose; `#compute` saves what `#reconcile` writes and `#vm`. | So, as each method's comment says. |
| `#atomic` restores `#clearHoldable` and not `#hint`, though `#commit` writes both. | So (section 9). |
| The `onButton`s left alone had one or two slices each. | Not for `tradeSessionScreen.ts`: three commits touch it (ts-3, ts-4, ts-6b-12). `shopScreen.ts` and `bagScreen.ts` and `healScreen.ts` have two, `journalScreen.ts` and `dialogueScreen.ts` one. For comparison `monstersScreen.ts` and `socialScreen.ts` have six each and `tacticsBattle.ts` fourteen. |
| No test counts the calls of `#menuRows`. | So: the tests' fake rules port records its calls, and no assertion on them fails when the second call is removed (2.8). |

**The blocks of the two `settle`s.** "Reads" names what a block takes from one before it. "Order"
says whether running it ahead of that block changes a result for a state the screen can be in;
each was tried by swapping the blocks on a scratch copy.

Monsters' (`let next = state`, each block replacing `next`):

| Block | Reads from an earlier block | Writes | Order |
| --- | --- | --- | --- |
| 1 keys and cursor | nothing | `keys`, `nav` | |
| 2 the phase's monster is gone | nothing: block 1 does not write the phase | `phase` (the list) | |
| 3 the phase's own list (`feed`; `evolve` and `evolveConfirm`) | the phase, from block 2 | `phase` | Does not matter. Block 3 keeps the monster's id in whatever phase it writes, so block 2 run after it still makes the list of a gone monster's phase. |
| 4 the pending feed (and whether its monster is still listed) | nothing | `pendingFeed`, `feedback` | |
| 5 the pending Move | `feedback`, which block 4 may have written and block 5 overwrites | `pendingMove`, `feedback` | Matters only with both pending, which no press leaves: `onButton` ends both before a row sets one. |
| 6 `withShown` | the final phase, from blocks 2 and 3 | `shown` | Matters: it is last. |

Social's:

| Block | Reads from an earlier block | Writes | Order |
| --- | --- | --- | --- |
| 1 the cursor | nothing | `nav` | |
| 2 the phase (a sheet whose row is gone or whose actions changed; a walk-up whose player is gone) | for a sheet, the tab of the reconciled `nav` | `phase` | Does not matter. The four tabs are fixed, and the reconcile changes a tab only when the layout lacks it. |
| 3 the two list signatures | nothing | `people`, `sessions` | |
| 4 the same object when the four are unchanged | all four | | Matters: it is last. |

With Monsters' blocks 2 and 3 swapped, its blocks 4 and 5 swapped, and Social's block 2 reading
the cursor it was given, the 300 tests of the six suites pass. So no test asserts any of the
three orders, and two of them cannot be seen in a result.

### 1.4 What asserts each arm

For each arm of the functions above, and for the guards and writes that Appendix A lists, one
deliberate break was made on a scratch copy of the client (a body that answers `consumed` and
keeps the state, a guard removed, a statement removed), 264 breaks in all, and the unit suites
that reach the function were run: `monstersScreen.test.ts`, `index.test.ts` and `boxView.test.ts`;
`socialScreen.test.ts`, `socialScreen.boot.test.ts`, `index.test.ts` and `pvpView.test.ts`;
`helpScreen.test.ts`, `helpView.test.ts` and `index.test.ts`; `optionsScreen.test.ts` and
`controlsView.test.ts`; `tacticsBattle.test.ts` and `shell/battleFrame.test.ts`. A break that
failed no test there was then run against the whole client unit suite. Appendix A has every
break, the count of tests that fail and one of them by title. 210 breaks fail a test. 54 fail
none, in the near suites or in the whole suite:

| Function | Breaks | Fail none | Which |
| --- | --- | --- | --- |
| `monstersScreen.onButton` | 55 | 5 | another button on the sheet answering `unhandled`; the nickname's commit when the monster is gone; Select in the Evolve list and in its confirm; Yes on a path that stopped being a choice |
| `settle` of `monstersScreen` | 11 | 0 | |
| `socialScreen.onButton` | 36 | 2 | another button in the list answering `consumed`; the sheet's row gone |
| `settle` of `socialScreen` | 7 | 0 | |
| `helpScreen.onButton` | 15 | 1 | A on an item that is not an entry |
| `controlsScreen.onButton` | 25 | 6 | a held Start, a held Select, a held B, a held B in the confirm; the `noPad` item; an activation that finds no item |
| `applyBattleOp` | 10 | 0 | |
| `#move`, `#back` | 12 | 0 | |
| `#activate` | 6 | 2 | at rest, the guard that the unit is the player's active one, and the selection |
| `#chooseRow` | 11 | 2 | no plan (the menu closes); a disabled row |
| `#chooseRoot` | 10 | 2 | both statements of `submit` |
| `#confirmAim` | 5 | 3 | its three guards: no plan, no aim, no recruit target |
| `#pointToInner` | 15 | 6 | a click on a skill's aim tile; a click on a recruit target, and the target it writes; a click that hits no target (the repaint); the cursor after a click selects another unit; a click that closes the menu |
| `#menuRows` | 7 | 1 | a bait with none left kept off the list |
| `#reconcile` | 9 | 2 | the mode reset when the selection is replaced; the draft dropped of a unit that has stopped being the player's active one |
| `#frame`, the revalidation | 10 | 8 | every arm but the two that move the cursor to the aim |
| `#frame`, the dock's rows | 1 | 0 | |
| `#atomic` | 8 | 6 | every restore but `#mode` and `#clearHoldable` |
| `#compute` | 7 | 7 | every restore |
| `#commit` | 4 | 1 | the write of `#mode` |

**Ten of the 54 are no gap in tests**: no input reaches the code, or the statement changes nothing
it can show. Each was argued from the code and then run against the base over random sessions
with no difference found.

| Break | Why no test can fail |
| --- | --- |
| `M.nick.gone`, `M.confirm.A.notChoice` | `settle` changes the phase first, and the opening's guard drops the A. |
| `S.sheet.rowGone` | `settle` closes a sheet whose row is gone; the code's comment says the guard keeps the function total. |
| `H.A.notEntry` | Every row A can reach but Report a problem is an entry. |
| `C.noPad` | The cell is disabled, and `navStep` activates no disabled cell. |
| `C.undefined` | The layout is built from the same items the lookup reads. |
| `T.chooseRow.noPlan`, `T.frame.noPlan` | With no plan nothing is selected, and `#reconcile` has made the mode idle already. |
| `T.atomic.lastActive` | Of what an input runs, only `#reconcile` writes it, and `#compute` restores it. |
| `T.point.aim.miss` | It repaints a state that did not change. |

Six more are likely the same; each was read and not run. The three guards of `#confirmAim`: every
paint drops an aim that has no plan or no target. `T.reconcile.drafts`: a unit that has fainted or
been recruited does not become active again, and nothing reads the draft kept for it.
`T.frame.menu.empty`: only the `skills` level can have no rows, and a unit with no skill has the
row that opens it disabled. `T.menuRows.bait.spent`: the server deletes an inventory row that
reaches zero, so the view model lists no bait with none left. So between 38 and 44 breaks are
behaviour an input reaches that no unit test asserts.

No end-to-end spec was run against a break (`client/e2e`, which needs a running server); section 9
lists that under what was not measured. The repository runs no mutation tool over TypeScript, so
this table is the only measure of these functions' tests.

### 1.5 What the compiler asks of a new state today

Each was tried on a scratch copy by adding a member to the type and running `tsc`.

| Added | The compiler stops at | It says nothing at |
| --- | --- | --- |
| A phase of `MonstersPhase` that has a `monsterId` | `onButton` (TS2366: not every path of the switch returns) | `settle`, which is an if-chain |
| A phase of `MonstersPhase` without one | `onButton`, and `monsterOf`, `shownOf` and `paint`, which read the id of every phase but the list | `settle` |
| A phase of `SocialPhase` that has the sheet's fields (`row`, `actions`, `action`, `confirm`) | nothing | `onButton` and `settle`: the phase is answered as a sheet |
| A phase of `SocialPhase` without them | the sheet's block of `onButton`, at each field it reads | `settle` |
| A mode of `Mode` (`aimItem`) | `#move`, `#back`, `#activate` | `#confirmAim`, `#pointToInner`, and in `#frame` the revalidation, the overlays and the forecast panel |
| A level of `MenuLevel` | `#chooseRow`, `#menuRows` | `#chooseRoot` |
| An id of `MenuRowId` | `menuRowLabel` in `tactics/strings.ts` | `#chooseRoot` |

### 1.6 The Yes / No prompts

| Where | State | Default | A held Up or Down | B | Another button |
| --- | --- | --- | --- | --- | --- |
| `monstersScreen`, `evolveConfirm` | `yes: boolean` in the phase | No | stays | back to the list, held or not | `consumed` |
| `shopScreen`, `confirm` | `yes: boolean` in the phase | Yes to buy, No to sell | stays | fresh: back to browsing | X: `unhandled`; the rest `consumed` |
| `socialScreen`, the sheet's `confirm` | `{ yes }` or null in the phase | No | stays | fresh: the prompt closes | `consumed` |
| `tradeSessionScreen`, `prompt` | `{ action, yes }` or null | No | stays | fresh: the prompt closes | `consumed` |
| `healScreen` | a `NavState` cursor over `yes` and `no` | Yes, also where no heal is offered and Yes is disabled | stays | fresh: pops the frame | Left, Right: `consumed`; X, Y, LB, RB: `unhandled` |
| `controlsScreen`, Reset all | a `NavState` cursor over `confirmLayout` | No | moves (`navStep` clamps a held arrow, so a held Up reaches Yes) | fresh: the confirm closes | `consumed` |
| `TacticsBattle`, the `clear` and `forfeit` levels | the menu's row index | Yes (Clear), No (Forfeit) | walks | back to the root menu | the menu's |

In all six screens Start pops to the base ahead of the prompt. Select toggles help in five: from
the opening in the shop, Social and the trade, from heal's one switch, and from Monsters' confirm
arm. In `controlsScreen`'s confirm it does nothing.

The first five share one rule: a held arrow keeps the answer and a fresh one flips it. None
shares code for it. Four branch on `btn.repeat` over a boolean and flip on a fresh press, each in
its own words, and `healScreen` returns on a repeat ahead of `navStep`.

### 1.7 The Item command as specced

`M-battle-tactics-design.md` of the harness's specs gives Item 3 AP, an "Item ▸" row of the menu
that opens a sub-list, a range and a target filter that are item content, and the action
`Item{item_id, target}`. Nothing of it is built in the client beyond the row id, its label and the
always-disabled row. Built at the base it would need a menu level for the list of items and a mode
for the target, as Recruit has `bait` and `aimRecruit`.

## 2. The remedies

The section lists five, (a) to (e). Two more are scored because a reader would expect them: (t),
which asks of the if-chains what (b) asks without rewriting them, and (k), the interface change the
section leaves to this plan. Each sketch below that replaces built code was written out whole on a
scratch copy, compiled with the client's `tsc` and run against the suites of 1.4 with no test
edited. The three that add a model ((d) twice, (e)) compile and were put under no caller; (c) for
the shell was tried as one record and not written out.

### 2.1 (a) No slice: the next phase is a function of its own

Nothing built changes. The plan's row is the rule for the next arrival: a phase's answer is a
function of the screen's file, named for the phase, that returns the pair `act` and `moveOf`
return, and the arm that `onButton` gains is one line that calls it. In the shell, the next menu
level's arm of `#chooseRow` and the next mode's arms are one call each to a private method named
for it. The existing arms stay inline. A reader finds the two shapes side by side in one switch
until a later slice touches an old arm.

```ts
      case 'evolveConfirm':
        return finish(...evolveConfirmStep(base, phase, mon, btn));
```

The precedent the section names is `mainMenuStep`'s first line calling `gateStep`
(`ui/screens/mainMenuScreen.ts`); in the same files `act` and `moveOf` are already that for a
sheet row.

### 2.2 (b) A restructure for each function: the arms become calls

**Monsters.** `onButton` keeps its opening and its switch; each arm is one call.

```ts
    switch (phase.kind) {
      case 'list':
        return finish(...listStep(base, vm, btn));
      case 'sheet':
        return finish(...sheetStep(base, vm, phase, found, mon, btn));
      case 'summary':
        return finish(...summaryStep(base, vm, phase, btn));
      case 'nickname':
        return finish(...nicknameStep(base, phase, found, btn));
      case 'feed':
        return finish(...feedStep(base, vm, phase, found, btn));
      case 'evolve':
        return finish(...evolveStep(base, phase, mon, btn));
      case 'evolveConfirm':
        return finish(...evolveConfirmStep(base, phase, mon, btn));
    }
```

Each step is the arm's body with `done(x)` written `[state, x]` and `to(p)` written
`go(state, p)`, where `go` is a function of the file. The `done` and `to` closures leave
`onButton`. Measured: it compiles; the 228 tests of the three suites pass unedited; the file goes
from 649 lines to 714. What the arms share, which the section asks this plan to show:

| Arm | The settled state | `vm` | `found` or `mon` | `done` and `to` |
| --- | --- | --- | --- | --- |
| `list` | yes | yes | no | yes |
| `sheet` | yes | yes | both | yes |
| `summary` | yes | yes | no | yes |
| `nickname` | yes | no | `found` | yes |
| `feed` | yes | yes | `found` | yes |
| `evolve` | yes | no | `mon` | yes |
| `evolveConfirm` | yes | no | `mon` | yes |

No arm is free of the settled state or of the two closures, so by the section's own test every
one of these seven calls is an arm that shares them.

**Social.** The if-chain becomes `switch (phase.kind)` with three calls, `walkUpStep(state, vm,
btn)`, `listStep(state, vm, tab, btn)` and `sheetStep(state, vm, tab, phase, btn)`; the sheet's
step holds the row's guard, `send`, the Yes / No's switch and the sheet's switch. Measured: it
compiles; 107 tests pass unedited; 333 lines to 336. All three arms take the settled state and use
both closures. A new phase is then TS2366 at `onButton`.

**The shell.** `#confirmAim` becomes a total switch whose two live arms call `#confirmSkill(p,
mode)` and `#confirmRecruit(p, mode)`, with `case 'idle': case 'menu': case 'aimMove': return;`
and `default: mode satisfies never`. `#pointToInner` becomes a total switch: `aimMove` keeps its
three statements, and `#pointSkill(vm, mode, tile)`, `#pointRecruit(vm, mode, tile)` and
`#pointAtRest(vm, mode, tile)` take the rest. The revalidation in `#frame` becomes a total switch
whose arms stay statements, because they write four of `#frame`'s `let` bindings and a restructure
changes no owner of a mutable binding (`standards/spec-driven.md`, "Refactor slices"). Measured:
it compiles; the 256 tests of `tacticsBattle.test.ts`, `shell/battleFrame.test.ts` and
`main.dispatch.test.ts` pass unedited; 1905 lines to 1959. A new mode is then an error in six
places where it is three today.

Control flow is rewritten in `socialScreen.onButton`, `#confirmAim`, `#pointToInner` and the
revalidation. Of the breaks of 1.4 inside the rewritten parts, these fail no test: Social's
`S.list.default` and `S.sheet.rowGone`; `#confirmAim`'s three; `#pointToInner`'s six; the
revalidation's eight. Monsters' arms move whole, with five breaks inside them that fail no test.

### 2.3 (t) A tie: the if-chains stay, and a line makes the compiler ask

This is not one of the section's five. Where a chain ends in "whatever is left", one line states
what is left, so that a new member of the union fails to compile there. The line compiles to a
bare read of the property. Beside it the sketch adds a `return;` that closes `#confirmAim`'s
recruit block and, in `#frame`, an `else` that holds the tie alone; neither changes what runs.

```ts
  // #confirmAim, after the aimRecruit block (which gains a closing `return;`)
    mode.kind satisfies 'idle' | 'menu' | 'aimMove';

  // #pointToInner: first line of the recruit's `else`, and before the at-rest tail
          mode.kind satisfies 'aimRecruit';
    mode.kind satisfies 'idle' | 'menu';

  // #frame, the revalidation
      } else {
        mode.kind satisfies 'idle' | 'aimMove';
      }

  // socialScreen.onButton, before the sheet's row is looked up
    phase.kind satisfies 'sheet';
```

Social's `settle` takes one too, which splits its `else if (walkUp && gone)` into `else if (walkUp)
{ if (gone) … } else { phase.kind satisfies 'list'; }`: the one place a condition is rewritten, and
the break `SS.walkUp` fails a test. Measured: both files compile; the shell's 256 tests and Social's
36 pass unedited; a new mode is an error in the same six places as under (b); a new Social phase
with the sheet's fields is an error in `settle` and in `onButton`. The client has 47 `satisfies
never` lines outside tests, others against a named or built type (`satisfies StatusTag` in
`tactics/ticker.ts`, `satisfies Catalog` in the two catalogs) and none against a list of literals,
so the form is new to the repository; `docs/refactors/client-join.md` plans `credential satisfies
Extract<…>` in `net/connection.ts`, which is not built.

### 2.4 (c) A total record keyed by phase or by mode

```ts
const PHASE_STEPS: {
  readonly [K in MonstersPhase['kind']]: (input: StepInput, phase: PhaseOf<K>, btn: NavInput) => Step;
} = {
  list: ({ state, vm }, _phase, btn) => listStep(state, vm, btn),
  sheet: ({ state, vm, found, mon }, phase, btn) => sheetStep(state, vm, phase, found, mon, btn),
  /* … five more */
};

    return finish(...PHASE_STEPS[phase.kind]({ state: base, vm, found, mon }, phase, btn));
```

The call does not compile: `TS2345: Argument of type 'MonstersPhase' is not assignable to
parameter of type 'never'`. The compiler cannot tie `phase.kind` to `phase` through an indexed
record of a union. It compiles with a cast at the call, which the section's header rules out, or
with the exported `MonstersPhase` rewritten as a map of fields and a generic function between the
record and the call:

```ts
interface PhaseFields { list: {}; sheet: { monsterId: bigint; action: SheetAction }; /* … */ }
type PhaseOf<K extends keyof PhaseFields> = { [P in K]: { readonly kind: P } & PhaseFields[P] }[K];
function stepPhase<K extends keyof PhaseFields>(input: StepInput, phase: PhaseOf<K>, btn: NavInput) {
  return PHASE_STEPS[phase.kind](input, phase, btn);
}
```

That form compiled and passed the 228 tests. Each member is a lambda that hands (b)'s step the
fields it reads out of one `StepInput` of four: two for `list`, `nickname`, `evolve` and
`evolveConfirm`, all four for `sheet`. A record keyed by `Mode['kind']` fails the same way in the
shell, where it was tried as a class field and not written out whole. The record rests on (b): it
calls (b)'s steps.

### 2.5 (d) A sub-list or a prompt as a pure model under `client/src/ui/`

Two sizes were sketched.

The smallest is the shared rule alone, `ui/yesNoModel.ts`:

```ts
export const yesNoArrow = (yes: boolean, btn: NavInput): boolean => (btn.repeat ? yes : !yes);
```

Each of the four boolean copies would call it and still decide what to return: `monstersScreen`
writes `to({ ...phase, yes })` or `done('consumed')`, `shopScreen` compares and keeps the state
object, `socialScreen` and `tradeSessionScreen` write their own field. `healScreen` and
`controlsScreen` hold a `NavState` and would not call it.

The larger is the sub-list with its prompt, sketched for the Evolve list as
`ui/evolveListModel.ts` (94 lines): a state `EvolveList { path; confirm: { yes } | null }`,
`openEvolveList`, `evolveListStep(list, btn, mon)` and `settleEvolveList(list, mon)`.

```ts
export type EvolveListStep =
  | { readonly kind: 'stay'; readonly list: EvolveList }
  | { readonly kind: 'close' }
  | { readonly kind: 'evolve'; readonly toSpecies: number }
  | { readonly kind: 'pass' };
```

The screen's `evolve` arm becomes a switch over those four kinds, each mapped to the screen's own
phase and result, and `evolveConfirm` leaves `MonstersPhase`. Applied to the built phases it
changes the exported union, and the tests that build `{ kind: 'evolveConfirm', … }` would be
edited, so it is sketched for the next sub-list only. The model compiles; it was run against no
test.

### 2.6 (e) A pure model of the shell's mode and its transitions

`tactics/modeModel.ts` (109 lines as sketched) takes `Mode`, `MenuLevel` and `IDLE` out of the
shell and adds `back(mode, facts)`, `chooseRow(mode, row)` and a private `chooseRoot(id:
MenuRowId)`, each returning the next mode and what the shell does:

```ts
export type ModeEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'act'; readonly action: QueuedActionRule }
  | { readonly kind: 'submit' } | { readonly kind: 'clearPlan' } | { readonly kind: 'forfeit' }
  | { readonly kind: 'undo' } | { readonly kind: 'skip' };
export interface ModeStep { readonly mode: Mode; readonly effect: ModeEffect; readonly paint: boolean }
```

A step that needs a fact of the rules takes it as an argument, read by the shell beforehand:

```ts
export type RowFacts =
  | { readonly level: 'root'; readonly id: MenuRowId }
  | { readonly level: 'skills'; readonly skillId: number; readonly aimKey: string | null }
  | { readonly level: 'bait'; readonly bait: number | null; readonly targetId: number | null }
  | { readonly level: 'clear'; readonly yes: boolean }
  | { readonly level: 'forfeit'; readonly yes: boolean };
```

So the shell keeps a switch over the level to read the facts and gains a switch over the effect to
carry it out; `chooseRoot` is total over `MenuRowId`. `#move`, the pointer and the revalidation
read the rules' lists at every step and were left in the shell in the sketch. The model compiles;
the shell was not rewritten onto it, so no test was run. The precedent the section names is
`battleScreen.onButton` returning a `BattleOp` that the view applies.

### 2.7 (k) The root row's key typed as `MenuRowId`

An interface change to `MenuRowVM` and `#chooseRoot`, which the section asks this plan to decide.

```ts
interface MenuRowVM<K extends string = string> { readonly key: K; /* label, reason, enabled, sub */ }

  #rootRows(p: Planning): MenuRowVM<MenuRowId>[] { /* the 'root' arm of #menuRows, moved */ }

  // #chooseRow, ahead of the shared row lookup
    if (mode.level === 'root') {
      const root = this.#rootRows(p)[index];
      if (root !== undefined && root.enabled) this.#chooseRoot(p, root.key);
      return;
    }

  #chooseRoot(p: Planning, id: MenuRowId): void {
    switch (id) {
      // the eight cases as they are
      case 'item':
        return;
      default:
        id satisfies never;
        return;
    }
```

Measured: it compiles; 256 tests pass unedited; 1905 lines to 1917. A new `MenuRowId` is then an
error at `#chooseRoot` as well as at `menuRowLabel`. `#menuRows` for the root level then asks the
rules for a fresh budget twice, once itself and once in `#rootRows`. `#chooseRow`'s head is
rewritten: the root level is answered before the lookup the other four levels share, and of the two
guards it copies, the break of the disabled row's (`T.chooseRow.disabled`) fails no test today.

### 2.8 `#menuRows` once a frame

Not a remedy: a question the section asks. In the sketch the revalidation keeps the rows it built
(`let seen: MenuRowVM[] | null`) and the dock reads `seen ?? this.#menuRows(p, mode.level)`.
Measured: it compiles and the 256 tests pass unedited, the fake rules port's recorded calls
included. `#menuRows` reads `p`, the level, `#vm` (for the bait level), the names and the rules
port. Between the two calls `#frame` writes none of them: `p` and the level are the same unless
the revalidation replaced the mode, and then the dock's call is for the new level and `seen` is
not used.

## 3. The three commits and the Item row, sketched twice

Each is given as it landed, counted in sites (a place a person must know to go to), and then as it
would land at the base under each remedy that would have changed it. A remedy not named under a
replay leaves it as it landed.

### 3.1 ts-6b-5 (`2170be97`): X in the Monsters list is quick Move

As it landed, six sites in four files:

1. `monstersScreen.onButton`, the opening's guard: an A aimed at a changed phase became an A or an
   X.
2. `monstersScreen.onButton`, the `list` arm: `case 'X'`, seven lines.
3. `moveOf`, a new function of the file: the body of `act`'s `move` case, which now calls it too.
4. `ScreenHost.monstersQuickMove` in `ui/screens/index.ts`: reads the kept state of the `boxView`
   frame through a cast and answers whether its phase is the list.
5. `ui/hintBarModel.ts`: `HintFrame`, its default, a parameter of `hintBar`, and the chip.
6. The call of `hintBar` (`main.ts` then, `shell/interact.ts` at the base), which passes
   `{ quickMove: screenHost.monstersQuickMove }`.

- **(a)** says where a phase goes; this is a button of a phase that exists. As it landed.
- **(b)** and **(c)**: site 2 is a case of `listStep`, a function of 31 lines, and site 1 stays in
  `onButton`'s opening. Six sites.
- **(d)**, **(t)**: as it landed.
- Sites 4 to 6 are the hint. They are the same under every remedy; where a screen's own hint
  should live is one of the questions of section 5.

### 3.2 The Evolve confirm of `b95fc62f`

As it landed, counting the confirm alone:

1. `MonstersPhase`: the member `evolveConfirm`.
2. `settle`: the Evolve block's condition gained the phase, and an inner branch drops a confirm
   whose path stopped being a choice to the list.
3. `onButton`, the `evolve` arm: A on a choice opens the confirm.
4. `onButton`: the new arm, 35 lines.
5. `MonstersPaint.confirm` and the lines of `paint` that fill it; `shownOf`, whose signature
   gained the name the confirm quotes; and `sheetOf`, which then kept the sheet's cursor on the
   Evolve row under the confirm (at the base the sheet is not painted under a list or a confirm,
   and a new confirm would not touch it).
6. `ui/boxView.ts`: the confirm's element, question and two rows.
7. `ui/monstersModel.ts`: `isChoice`.
8. The message `box.evolve.confirm`: its id and a line in each of two catalogs.

The compiler asked for site 4, and for the second half of two more once the first was written:
the paint field's value where `paint` and the view's empty paint build one, and the message's two
catalog lines once it had an id.

- **(a)**: site 4 is `evolveConfirmStep(base, phase, mon, btn)`, a function of the file, and the
  arm is the one line of 2.1. The other seven are as they landed. Eight sites.
- **(b)**: the same as (a) for site 4, and site 3 is a case of `evolveStep`. Eight sites.
- **(c)**: site 1 is an entry of `PhaseFields`, site 4 a member of `PHASE_STEPS`, which the mapped
  type asks for. Eight sites.
- **(d)**, the larger form: sites 1 to 4 are in `ui/evolveListModel.ts` (the `confirm` field,
  `settleEvolveList`, and both halves of `evolveListStep`), with the Up / Down rule either written
  there or one call of `yesNoArrow`. The screen keeps the `evolve` arm's four-way switch over the
  step and sites 5 to 8, `shownOf` among them. Eight sites, four of them in one file that holds
  nothing else.
- **(t)**: as it landed. Monsters has no if-chain over the phase but `settle`'s, which (t) does
  not tie.

### 3.3 bt-15 increment B (`632f25ed`): the Forfeit confirm

As it landed, in the shell and its model:

1. `tactics/commandModel.ts`: `MenuRowId` gained `forfeit`, and `menuRows` pushes the row in a
   player battle.
2. `tactics/strings.ts`: the row's label (the compiler asks) and the two answers' labels, with
   three message ids and a line for each in two catalogs (the compiler asks for the lines).
3. `MenuLevel`, which the commit made of two unions written out in `Mode` and `#menuRows`, with
   `forfeit` in it.
4. `#chooseRoot`: `case 'forfeit'`, which opens the level on its second row. Nothing asked for it.
5. `#chooseRow`: `case 'forfeit'` (the compiler asks).
6. `#menuRows`: `case 'forfeit'`, two rows (the compiler asks).
7. The way out, in three files: `TacticsBattleDeps.onForfeit`, its wiring in `main.ts`, and the
   `forfeit` arm of `Command` in `ui/screens/types.ts`.

`#move` and `#back` needed nothing: they treat every level alike.

- **(a)**: site 5 is one line calling a private method. Seven sites.
- **(b)**, **(t)**: as it landed; neither touches `#chooseRow`, `#chooseRoot` or `#menuRows`.
- **(c)**: as it landed, unless the levels too become a record, which was not sketched.
- **(e)**: sites 3, 4 and 5 are in `tactics/modeModel.ts` (`MenuLevel`, `chooseRoot`, `chooseRow`
  and a member of `RowFacts`), and the compiler asks for 4. The shell gains the level's arm of the
  switch that reads the facts, the `forfeit` effect's arm, and keeps site 6. Nine sites.
- **(k)**: the compiler asks for site 4. Seven sites.

### 3.4 The Item row, not built

Built at the base, with a level `items` and a mode `aimItem` (1.7):

1. `commandModel.ts`: the row is offered; a list of the usable items.
2. `MenuLevel` gains `items`.
3. `#chooseRoot`: `case 'item'`. Nothing asks; without it the enabled row does nothing on A.
4. `#chooseRow`: `case 'items'` (the compiler asks).
5. `#menuRows`: `case 'items'` (the compiler asks).
6. `Mode` gains `aimItem`.
7. `#move`, `#back`, `#activate`: an arm each (the compiler asks). `#move`'s needs the aim
   stepped, and `#stepAim` is typed for the two aims there are.
8. `#confirmAim`: a block. Nothing asks; without it A on a target does nothing.
9. `#pointToInner`: a block. Nothing asks; without it a click on a target is answered as a click
   at rest, which may select another unit and open its menu while the item is aimed.
10. `#frame`, the revalidation: a block. Nothing asks; without it a target that is gone is never
    dropped.
11. `#frame`'s overlays and its forecast panel for the new aim, each an `if` on the mode with no
    last arm. Nothing asks; without them the aim paints no range and no panel.
12. The strings, and the held items in the battle's view model, as it has `baits`.

Five of the twelve are unasked: 3, 8, 9, 10 and 11.

- **(a)**: sites 4, 7, 8, 9 are one line each calling a method named for the input and the mode
  or level. Still five unasked.
- **(b)**: 8, 9 and 10 are asked. Two unasked (3 and 11). Site 8 and site 9 are a call each; site
  10 is statements in `#frame`.
- **(t)**: 8, 9 and 10 are asked, and each lands as a block of the if-chain. Two unasked.
- **(c)**: as (b), with the record's cost of 2.4.
- **(e)**: sites 2, 3, 4, 6 and the B and A halves of 7 are in `modeModel.ts`, all asked there. The
  shell keeps 5, `#move`'s arm, 8 to 12, the facts' arm and the effect's arm; 8 to 11 stay
  unasked, and (b) or (t) made as well asks for 8 to 10.
- **(k)**: site 3 is asked. With (b) or (t), site 11 alone is unasked.

## 4. The judge's scores

A `judge` that wrote none of the remedies scored them from sections 1 to 3, Appendix A, the
sketches written out whole and the code. The text it read named no choice. The rubric was the
header's four questions, each scored 0 (no) to 3 (yes), with the tie-break set beforehand:
between equal totals, the remedy that changes less code. A remedy with a part for the screens and
a part for the shell was scored once for each.

1. Does the change then touch one obvious place? (Per replay; a remedy a replay would not have
   changed scores that replay as it landed.)
2. Does the remedy follow something the repository already does, named by file and symbol?
3. Is it no more general than the variation that exists today?
4. Is behaviour kept under the existing gate, with no assertion edited and no module mock added
   or widened, and does each part whose control flow it rewrites have a test that asserts its
   outcome?

| Remedy | 1 one place | 2 precedent | 3 no more general | 4 behaviour and tests | Total |
| --- | --- | --- | --- | --- | --- |
| (a) screens | 1 | 3 | 3 | 3 | 10 |
| (a) shell | 0 | 3 | 3 | 3 | 9 |
| (b) screens | 1 | 3 | 3 | 2 | 9 |
| (b) shell | 1 | 3 | 3 | 1 | 8 |
| (c) screens | 1 | 1 | 1 | 2 | 5 |
| (c) shell | 1 | 1 | 1 | 1 | 4 |
| (d) screens | 1 | 2 | 2 | 2 | 7 |
| (e) shell | 1 | 3 | 1 | 1 | 6 |
| (t) ties | 1 | 2 | 3 | 3 | 9 |
| (k) typed key | 1 | 2 | 2 | 2 | 7 |

Question 1 by replay. The judge read it as: 0, two or more of the functions that dispatch an input
take the new state silently and answer the press wrongly; 1, several places, with at most one of
them silent; 2, the state, its answer and its fallback in one named place, or the compiler leading
to every function that branches on the new state; 3, one place. The row's figure is the mean of
its two replays, rounded down.

| Remedy | ts-6b-5 | Evolve confirm | Forfeit confirm | Item row |
| --- | --- | --- | --- | --- |
| (a) screens | 1 | 1 | - | - |
| (a) shell | - | - | 1 | 0 |
| (b) screens | 1 | 1 | - | - |
| (b) shell | - | - | 1 | 1 |
| (c) screens | 1 | 1 | - | - |
| (c) shell | - | - | 1 | 1 |
| (d) screens | 1 | 2 | - | - |
| (e) shell | - | - | 2 | 0 |
| (t) ties | - | - | 1 | 1 |
| (k) typed key | - | - | 2 | 0 |

The judge's reasons, with the counts of breaks as the judge had them (232 breaks, 46 failing no
test):

- **(a) screens** changes no code, so nothing can break. The quick Move is a button of a phase
  that exists and lands as it landed. The confirm's body gets a name, but the arm was already its
  one home and the compiler already asked for it. The precedents are exact: `gateStep`, and `act`
  and `moveOf` in the same file.
- **(a) shell** has the shell's own precedent: `#activate` calls `#chooseRow`, `#confirmMove` and
  `#confirmAim`. It rewrites nothing. For the Item row it leaves `#chooseRoot`, `#confirmAim` and
  `#pointToInner` silent, each answering a press wrongly, which is the 0.
- **(b) screens** moves no site: six for the quick Move and eight for the confirm, as landed.
  Behaviour is kept as the diff reads. Social's chain is rewritten, and two of its breaks fail no
  test. It is also cosmetic splitting by the section's test, which the judge did not fold into the
  score.
- **(b) shell** takes the Item row from four unasked sites to one. Question 4 is a 1: it rewrites
  the revalidation, where eight of ten breaks fail no test, and `#pointToInner`, where four of
  twelve fail none; a click on a recruit target has no test of its outcome at all.
- **(c) screens** needs a cast at the call, or the exported phase rewritten as a map of fields, a
  generic function and seven lambdas, which is more to read than the switch it replaces. It buys
  nothing, because the switch is already total. `SCREEN_ADAPTERS` and `ACCEL_PATHS` are weak
  precedents for it.
- **(c) shell** has the same key problem, would hold private methods of a class in a record, and
  rewrites the same untested parts as (b).
- **(d) screens** is one score for both sizes. The sub-list model earns the 2 on the confirm: the
  state, the step and the fallback are in one file, and `sheetStep` with `confirmStep` is an
  exact precedent. `yesNoArrow` pulls question 2 down: each caller still branches to choose
  between keeping its state object and making one, which is row D17's reason for declining such
  a helper. The model's four-kind step is switched over again by its one user, and it ran against
  no test.
- **(e) shell** has strong precedents (`battleScreen.onButton`, `sheetStep`). The Forfeit confirm
  is asked for everywhere and grows from seven sites to nine; the Item row still leaves
  `#confirmAim` and `#pointToInner` silent. Seven effects, five facts and a paint flag describe
  one shell's branches a second time, with a switch at each end. It rewrites `#chooseRow`,
  `#chooseRoot` and `#back` whole, over four breaks that fail no test.
- **(t) ties** gives the Item row the same three new errors as (b) without moving a statement. A
  tie against a hand-written list of kinds is new to the repository, hence the 2 on question 2.
  It is exactly as wide as today's modes.
- **(k) typed key** makes the Forfeit confirm fully asked; the Item row keeps two silent
  dispatches unless (b) or (t) comes too. `menuRowLabel` is an exact precedent for a total switch
  over `MenuRowId`; a generic row type and a level answered ahead of its own switch have none. It
  copies the disabled row's guard, whose break fails no test.

No remedy changes a result, an error value or an order of side effects as sketched. For the
screens the order is (a), (b), (d), (c), with no totals equal. For the shell it is (a) and (t) at
9, then (b), (k), (e), (c); the tie-break was used once, between (a) and (t), and (a) changes no
code, so (a) is first. The judge added that the two do not compete: (a) says where a body goes
and (t) makes the compiler ask for it; of the remedies that change code (t) is the best, and the
rubric does not demand it before the Item row is built.

**Is (b) cosmetic splitting?** The judge answered apart from the scores. For Monsters' seven arms
and Social's three, yes by the section's test: every one takes the settled state and both
closures. By `standards/principles.md` alone the judge called only the `sheet` and `feed` arms
clear cases and said the other five name a real decision; the section's test is the stricter and
it decides. For the shell, no: the arms of `#confirmAim` and `#pointToInner` share little and
name different decisions, and (b) falls short there on tests.

**What would overturn the result.** In the shell the gap is the tie-break alone. If a tie against
a list of kinds counted as the `satisfies never` habit, (t) would reach 10; if question 1's mean
were rounded half up, (a) would reach 10 instead; with both they tie again and (a) is first. A
failing test for each break of `#pointToInner` and of the revalidation that an input can reach
(1.4) would raise (b) shell to 10, ahead of both as scored. For the screens, (b) is behind by a
point and barred besides; an arm that took neither the settled state nor the closures would be
the first that the section's test lets a plan offer it for. Two or more specced sub-lists of the
Evolve list's shape would raise (d). An input for which a sketch gives a different result or order
would lower (t) or (b).

**What the judge read and sections 1 to 3 do not say.** The judge corrected twelve statements
after scoring and said none moved a score; two bear on a remedy. The record's members are lambdas
over (b)'s steps and `sheet` reads all four fields of the input (2.4), slightly against (c). No
screen writes the Yes / No's rule as one expression (1.6), slightly against `yesNoArrow`.

A reviewer and a red-team then read the plan against the code, and these changed after the
scores:

- Thirty-two breaks were added for `applyBattleOp`, `#menuRows`, `#reconcile` and for guards and
  writes the first run left out, and ten of the breaks that fail no test were shown to be code no
  input reaches, with six more likely so (1.4). The judge counted three of those ten against (b):
  Social's unreachable guard, the revalidation's no-plan reset and the repaint after a click that
  hits nothing. With them taken out, (b) screens could gain a point on question 4 and tie (a) at 10,
  where the tie-break still puts (a) first; (b) shell rewrites six or seven of ten revalidation
  breaks and five of fifteen in `#pointToInner` that an input reaches and no test asserts, and its 1
  stands.
- The overlays and the forecast panel in `#frame` take a new mode silently too (3.4). They are
  not input dispatches, which is what the judge counted for question 1, and no remedy asks for
  them.
- Two of the three orders in the `settle`s that the judge was told matter do not (1.3). No
  remedy rests on them.
- The Yes / No table had three wrong cells (1.6): the prompts differ less than the judge was
  told, which is slightly in favour of a shared step and does not answer the judge's reason
  against one.
- As landed, the compiler also asked for the catalog lines and the paint field's value (3.2,
  3.3), the same under every remedy.

Nothing was scored again.

**A form of (k) the judge wrote.** Asked whether `#chooseRoot`'s key should be typed, the judge
wrote a smaller form than (k) and, having written it, gave it no score. `MenuRowVM` and
`#chooseRow`'s guards stay as they are, the `root` arm reads the id from `menuRows(p.ctx)[index]`,
and `#chooseRoot` takes a `MenuRowId` and ends `id satisfies never`. It is six lines, compiles,
and the 256 tests pass unedited; it runs `menuRows` once more on each A in the root menu, and over
random battles it painted and sent what the base does.

## 5. The chosen design: (a), for the screens and for the shell

No function named in section 1 is reshaped, and no slice follows. The choice is the rule for the
next arrival:

> A new state's answer to a button is a function named for the state and the input, in the file
> that holds the state, and the handler's arm for it is one line that calls it. The arms already
> built stay as they are.

For a screen that is a function beside `onButton` that returns the pair `act` and `moveOf` return
(`evolveConfirmStep(base, phase, mon, btn)` in 2.1): a screen has one input method, so the
function is named for the phase alone. For a screen whose states are optional fields and not a
union (`helpScreen`, `controlsScreen`, `journalScreen`, the main menu) it is `gateStep`'s form:
the field, a step function, and one line ahead of the rest. The shell has a method for each
input, so a new mode's answer to one input, where it is more than an assignment, is a private
method of `TacticsBattle` named for the input and the mode, as `#confirmMove` is A in `aimMove`.

`standards/principles.md` asks two things of a function that gains a body for each feature: that
the next body land in a function of its own, and that a function already holding several
features' bodies be restructured before more land. This plan takes the first and declines the
second for these handlers. A function for the next phase costs nothing when it is written and
stops the handler growing. Making functions of the built arms rewrites every return of handlers
that are right, for no site fewer in any replay, and in the two screens each such function takes
most of its caller's state, which the same standard calls cosmetic splitting and the section
rules out by its own test. In the shell the built arms are not cosmetic to split, and what
stands in the way is that about half of what a switch would rewrite has no test, most of the
revalidation among it.

Two things ride with later slices. They are not part of (a), and neither is a slice of its own:

- **(t)'s lines.** Six places in the shell need a new mode or a new root row written in and give no
  compiler error without it: `#chooseRoot`, `#confirmAim`, `#pointToInner`, and in `#frame` the
  revalidation, the overlays and the forecast panel. The judge ranked (t) level with (a) and the
  tie-break put (a) first, so nothing ties them now. The slice that adds the next mode writes a
  block in the three chains whatever is chosen here; this plan asks it to write each as a block of
  its own that ends in `return`, and to leave each chain stating what is left with (t)'s line, so
  that the mode after it is asked for.
- **A total `#chooseRoot`.** The slice that first offers a root row with no case writes that
  case. This plan asks it to make the switch total over `MenuRowId` then. (k) as sketched scored
  7 and is not asked for; the judge's smaller form has no score; the form is that slice's to
  choose, so long as `MenuRowVM` keeps its `string` key.

Until those slices, 5.5 is the list of the places the compiler does not give.

### 5.1 Module map

Unchanged. No file is added, moved or renamed: a screen stays one file under
`client/src/ui/screens/`, and the shell stays `client/src/tactics/tacticsBattle.ts` beside
`commandModel.ts`, which keeps the root rows.

### 5.2 Who owns what

Unchanged, and stated here because the rule rests on it.

| What | Owner |
| --- | --- |
| A screen's phase, and the answer of each phase to each button | The screen's file under `ui/screens/`: `onButton` dispatches on the phase; an arm, or the phase's step function, holds the answers. |
| What a row of a screen's sheet does | `act` and `moveOf` (Monsters), `commandOf` and `questionOf` (Social). |
| A phase's fallback when a batch takes what it shows away | That screen's `settle`. |
| The shell's mode, and what each input does in it | `TacticsBattle`: one method for each input, each branching on the mode. |
| Which root rows a unit has, and why one is disabled | `menuRows` in `tactics/commandModel.ts`. |
| The rows of a menu level as painted | `#menuRows`. |
| The hint chip for a button only one screen answers | `ScreenHost.monstersQuickMove`, `HintFrame` in `ui/hintBarModel.ts`, and the call in `shell/interact.ts`. |

### 5.3 Each function: the row that reshapes it, or why it is left alone

No row reshapes any of them. "The next" is what the rule asks of the slice that adds a state.

| Function | Ruling |
| --- | --- |
| `monstersScreen.onButton` | Left alone. Its switch over the phase is already total, and its seven arms all share the settled state and the `done` and `to` closures (2.2), so an arm made a call is cosmetic splitting by the section's test. The next phase is a step function and a one-line arm; the next button of a built phase is a case of that phase's arm. |
| `settle` of `monstersScreen` | Left alone. Every break of its blocks fails a test, and only `withShown` has to stay where it is (1.3). The next phase's fallback is a branch of block 3. The compiler does not ask for it. |
| `socialScreen.onButton` | Left alone. A switch in place of the chain rewrites control flow, and as calls its three arms share the state and both closures. No specced phase is waiting. The next slice that adds a Social phase writes `phase.kind satisfies 'sheet';` ahead of the sheet's row lookup, in its own diff, so that a phase with the sheet's fields is asked for too. |
| `settle` of `socialScreen` | Left alone. Every break of its blocks fails a test. The next phase's fallback is a branch of block 2. |
| `helpScreen.onButton`, `controlsScreen.onButton` | Left alone. Their states are optional fields behind an `if`, with no union to make total; four breaks of `controlsScreen`'s that an input can reach fail no test. The next state of either is a field, a step function and one line, as `gateStep` is. |
| `shopScreen.onButton`, `bagScreen.onButton` | Left alone. Each is Monsters' shape with three or four phases, total over the phase, and each arm shares the settled state and the closures as Monsters' do. The next phase of either is a step function and a one-line arm. |
| `tradeSessionScreen.onButton` | Left alone. Its two states are a prompt behind one `if` and the editor; the two commits since it was written changed no line of `onButton`. The next state is a field, a step function and one line. |
| `journalScreen.onButton`, `dialogueScreen.onButton`, `healScreen.onButton` | Left alone. Journal has a detail behind an `if`; in the dialogue only A branches on the screen's state (the reveal, the resend window); heal has no phase. There is no matrix of states and buttons to cut. |
| `battleScreen.onButton` | Left alone. A total switch over the button with no branch on state; the state's answer is the shell's. |
| `act`, `moveOf`, `commandOf`, `questionOf` | Left alone, as the section rules: each is already the one place for what a row does. They are the precedent for the step function's result. |
| `worldButton`, `DeployPanel.applyBattleOp`, each screen's `viewModel` and `paint` | Left alone, as the section rules: an ordered chain where the order is the behaviour, two modes behind one `if` with a total switch for each, and mappings at the screen's own boundary. |
| `applyBattleOp` | Left alone. A total switch over the op; every arm is one call but `clearPlan`'s, which is a guard and two. All ten of its breaks fail a test. |
| `#move`, `#back`, `#activate` | Left alone. Total over the mode. The next mode's arm in each is one call or one assignment, which the compiler asks for. |
| `#chooseRow` | Left alone. Total over the level. The next level's arm is one call to a method named for the level. Its guard on a disabled row has no test (section 9). |
| `#chooseRoot` | Left alone now. The next root command is a case here, which nothing asks for. The slice that first offers a root row with no case (the Item row) makes the switch total over `MenuRowId` (5.4, item 4). |
| `#confirmAim`, `#pointToInner` | Left alone now. The next mode's answer in each is a block of its own that calls a method named for the input and the mode and returns; nothing asks for it, and the slice that writes it adds (t)'s lines to the chain. A total switch (b) waits for tests of the breaks in `#pointToInner` that an input can reach and none fails. |
| `#frame`, the revalidation | Left alone now. Six or seven breaks there that an input can reach fail no test (1.4), so no control flow there is rewritten. The next mode's block is written by its slice, which nothing asks for, with (t)'s `else`. Its arms stay statements in any reshape: they write four of `#frame`'s `let` bindings. The overlays and the panel further down are the same slice's, and no line can make the compiler ask for them as they are written. |
| `#menuRows` | Left alone. Total over the level. Its second call a frame stays (5.4). |
| `#atomic`, `#compute`, `#reconcile`, `#commit` | Left alone, as the section fixes what they save and restore. A new field of the shell that an input writes is added to `#atomic`'s list, and to `#compute`'s if `#reconcile` writes it; nothing asks for either, and twelve of their fifteen restores have no test where an input could show one (section 9). |

### 5.4 What the plan decides

1. **Do the screens and the shell take the same answer?** Yes for where the next body goes: (a) for
   both. They differ in what a later slice is asked to add. The shell has six places that need a new
   member written in and take it silently, so its next mode's slice ties the chains it writes in.
   Monsters' `onButton` is total already. Social's one line waits for a slice that adds a Social
   phase. The judge said the same: the placement rule fits both, and the shell alone can justify
   ties.
2. **For each arm, the test that asserts its outcome, or that none does.** Appendix A, summed in
   1.4: 210 of 264 breaks fail a test and 54 fail none, of which ten are code no input reaches and
   six more are likely so. Appendix A lists what was broken; a guard or a write it does not list was
   not tried.
3. **Which blocks of each `settle` depend on the ones before them.** The two tables of 1.3. Besides
   the last block of each, three blocks read what an earlier one wrote: in Monsters', the phase's
   own list reads the phase after the gone-monster block and the pending Move overwrites the pending
   feed's `feedback`; in Social's, a sheet's row is looked up under the reconciled cursor's tab. In
   none of the three does the order change a result for a state the screen can be in, and no test
   asserts one. Only the last block of each has to be where it is.
4. **Does `#chooseRoot`'s key become the row's id type?** `MenuRowVM`'s key does not: the other
   four levels need a `string`. `#chooseRoot`'s parameter does, when a root row with no case is
   first offered, and that slice chooses the form. (k) as sketched is not it: it scored 7,
   changes `MenuRowVM` and reshapes `#chooseRow`'s head in one slice. The judge's smaller form
   reads the id from `menuRows(p.ctx)[index]` in the `root` arm; it has no score, and it costs
   one more `menuRows` on each A in the root menu. `#chooseRoot` is private with one caller, so
   typing its parameter is no interface change.
5. **Does running `#menuRows` once a frame change anything a caller can observe?** No. The rules
   port gets fewer pure calls in menu mode, which the tests' fake records and no assertion
   counts; `#frame` writes nothing `#menuRows` reads between the two calls; a throw in either is
   rolled back by `#compute`; over random battles the sketch painted and sent what the base
   does. It is not made: no replay gets easier and nothing was measured slow.
6. **Where does the hint for a screen's own button live?** Where ts-6b-5 put it. There is one
   such button, and `HintFrame` with one boolean is exactly that variation. A second screen with
   a chip of its own is the point to ask again, in the slice that brings it: a second boolean
   and a second cast in `ScreenHost`, or the chips asked of the screen's adapter, which is an
   interface change. Nothing specced has one.
7. **Does the answer cover `helpScreen.onButton` and `controlsScreen.onButton`?** As the rule for
   their next state, yes, in `gateStep`'s form; no slice reshapes them (5.3). The judge agreed:
   their states are optional fields, so there is nothing to make total.

### 5.5 Where the next state lands

**A phase of a screen** (the Evolve confirm, were it new):

1. The member of the phase union.
2. A step function of the screen's file, named for the phase, returning the pair.
3. One line in `onButton`'s switch. Monsters', the shop's and the bag's compilers ask for it.
   Social's asks only if the phase lacks the sheet's fields, so a slice that adds a Social phase
   also writes `phase.kind satisfies 'sheet';` ahead of the sheet's row lookup.
4. The press that opens the phase: a case of a built arm, or what a sheet row does (for the
   Evolve confirm, A on a choice in the `evolve` arm). Nothing asks; without it no press reaches
   the phase.
5. A branch of `settle` for when a batch takes away what the phase shows. Nothing asks.
6. The paint field, the view's element, and the strings. The compiler asks for the field's
   value once it is declared and for a catalog line once the message has an id.
7. `shownOf`, if the phase paints from something its signature does not hold. Nothing asks;
   without it a batch that changes that thing does not repaint.

**A button of a built phase** (quick Move): a case of that phase's arm, and the opening's guard
if a stale press must be dropped. If the hint bar should name it: 5.4, item 6.

**A menu level or a root command of the shell** (the Forfeit confirm):

1. The row in `menuRows` (`commandModel.ts`) and its label (`strings.ts`; the compiler asks).
2. The case of `#chooseRoot`. Nothing asks until its switch is total (5.4, item 4).
3. The level in `MenuLevel`, and its arms in `#chooseRow` and `#menuRows` (the compiler asks):
   `#chooseRow`'s is one call to a method named for the level.
4. The labels of the level's rows. Where an answer leaves the shell, a member of
   `TacticsBattleDeps`, its wiring in `main.ts` (the compiler asks once the member is declared)
   and the host's arm of `Command`.

**A mode of the shell** (the Item row's target):

1. The member of `Mode`, and the press that opens it: the arm of `#chooseRow` for the level
   that leads to it, or a case of `#chooseRoot` where a root row opens it, as Move does. Nothing
   asks that either opens the mode.
2. Its arms in `#move`, `#back` and `#activate` (the compiler asks), and `#stepAim`'s parameter
   if the aim is stepped.
3. In `#confirmAim`, a block of its own that calls a method named for the input and the mode;
   every block ends in `return`, and `mode.kind satisfies 'idle' | 'menu' | 'aimMove';` follows
   the last. Nothing asks; without the block A on a target does nothing.
4. In `#pointToInner`, a block of its own ahead of the tail that answers a click at rest, never
   a condition added to the skill and recruit block. (t)'s two lines of 2.3 go with it: the one
   that states the recruit's `else`, and `mode.kind satisfies 'idle' | 'menu';` before the tail.
   Nothing asks; without the block a click on one of the player's units selects it while the
   item is aimed, and joined to the built block a click is answered as a recruit's.
5. In the revalidation of `#frame`, a block of its own, with `else { mode.kind satisfies 'idle' |
   'aimMove'; }` closing the chain. Nothing asks; without it a target that is gone is never
   dropped.
6. In `#frame`, the overlays and the forecast panel: an `if` on the mode each, with no last arm
   a line could tie. Nothing asks; without them the aim paints no range and no panel.
7. The view model's list of what can be aimed with, and the strings.

## 6. Slices, in order

None.

The choice changes no code, so it has nothing to build. Each remedy that would be a slice was scored
below or level with it: (b) for the screens is cosmetic splitting; (b) for the shell rewrites
control flow in two functions where eleven or twelve breaks that an input can reach fail no test;
(c) needs a cast or a rewritten exported type; (d) and (e) add a second description of branches that
have one user; (k) mixes an interface change with a restructure; (t) tied with (a) and lost the
tie-break set beforehand. What (t) and a total `#chooseRoot` give is asked of the slice that first
needs each, in the functions that slice edits anyway (section 5).

The breaks that fail no test and that an input can reach are a gap in tests, not a shape to
change. They are reported in section 9 for a test-pin slice, which this plan does not list
because it carries out no part of the choice.

Since no slice follows, nothing built deletes this file; the harness's spec names the doc-only
change that does.

## 7. What this plan does not offer

- **A step function for each built arm of `monstersScreen.onButton` and `socialScreen.onButton`**
  ((b) for the screens). Every arm takes the settled state and both closures, which the section
  names as cosmetic splitting, and the switch a reader must follow is the same length afterwards
  with 65 more lines under it.
- **A record keyed by phase or by mode** ((c)). The plain record needs a cast at the call, and
  the form that avoids one is harder to read than the switch it replaces.
- **A move as the remedy**: no file for each phase, no `monstersSteps.ts` beside the screen. A
  phase's answers read the screen's state type, its lookups and its row functions.
- **A frame, an overlay or a sheet root for a phase**, which the section fixes.
- **`yesNoArrow`, or any shared Yes / No step** ((d), the smaller form). It returns a boolean each
  caller still branches on, as row D17 of `docs/refactors/client-platform.md` found of a Start,
  Select and B helper. Social's and the trade's agree in every column of 1.6 but the state's; the
  others differ in the default, in B or in what another button answers, and those would stay with
  each screen.
- **A pure model for a built sub-list** ((d), the larger form). Applied to the Evolve list it
  changes the exported phase and edits assertions. For a sub-list not yet built it is not ruled
  out: a slice whose list has a state, a step and a fallback of its own that a second screen
  could show may write it as a model under `ui/`, as `sheetStep` is. One list with one user is
  a step function.
- **A pure model of the shell's mode** ((e)). The shell would keep a switch to read the facts
  and gain one to carry the effect out, around a model with one caller. So `TacticsBattle` goes
  on holding its mode, cursor, selection and drafts itself. The decision "Client UI: virtual
  buttons, one context stack, one overlay frame" says each view keeps its state in a pure model;
  this plan's entry amends it, and its sentence now names the battle's views as exceptions.
- **A total switch in place of the shell's three chains now** ((b) for the shell). Tests would
  change its score: with one failing for each break of `#pointToInner` and the revalidation that
  an input can reach, it would score above (a). Its switches would also end `default: mode
  satisfies never`, as the shell's total switches do, in methods that return nothing and so get
  no error from a missing case otherwise; `standards/spec-driven.md` lets a restructure add no
  default arm, and the slice that made them would have to say why that arm is none.
- **`#menuRows` once a frame.** Nothing observable changes and no replay gets easier.
- **A fix for either finding the section names**, or for any other finding of section 9.

## 8. Earlier plans

- **`docs/refactors/client-join.md`** (decision "A connection's join decision is a pure function
  in `net/joinGate.ts`; the connection reads the facts and carries the answer out"). Followed:
  the rubric, its tie-break and the scoring before the choice; a table of what asserts each
  outcome; an outline of a function whose parts share its bindings called cosmetic splitting; the
  compiler's tie written `satisfies`. Different: that plan chose a pure model and one slice, and
  here the two pure models, (d) and (e), scored 7 and 6. There one decision was written in a
  handler that also carried it out, and a rule on who may join had to be read out of both. Here
  a state's answer already has one home, its arm, and the model would describe it a second time.
  That plan's ties ride in its slice; here they wait for the slice that adds a mode.
- **`docs/refactors/desktop-bridge.md`** (decision "`main` of the Electron shell is an outline of
  named parts; a page's verbs are built and registered in that page's part"). Followed: the
  rubric and the tie-break; remedies scored apart and together; questions asked of the judge
  apart from the scores. Different: there the outline, that plan's (b), scored first, because
  the parts of `main` take two of its fifteen locals between them. Here (b)'s parts take the
  settled state, the view model, the lookups and two closures, so the same reshape is refused
  for the screens. There the tie-break was not used; here it decided the shell's result. That
  plan has one slice and this one none.
- **`docs/refactors/client-platform.md`**, row D17: "not worth moving: four lines per screen
  inside that screen's exhaustive switch; a helper returns a result each caller still branches
  on". Followed, and extended to the Yes / No's arrow rule, which is one branch for each screen
  and returns a boolean each caller still branches on.
- **`docs/refactors/client-shell.md`** (decision "Code leaves `client/src/main.ts` into owner
  modules under `client/src/shell/`; `main.ts` stays the composition root"). Its move is why the
  hint's call is in `shell/interact.ts`. Nothing else in it bears on these functions.
- **`docs/refactors/test-pins.md`.** Followed: no check that reads source as text is proposed
  for the sites the compiler does not ask for; the tie is the compiler's.

## 9. Not measured, and findings

Not measured:

- No end-to-end spec was run against a break. Specs under `client/e2e` drive these screens and
  the battle, and one of them may assert an outcome that no unit test does.
- The models of (d) and (e) compile and ran against no test, because nothing was put onto them;
  `yesNoArrow` was not put under its four screens. (c) for the shell was tried as one record and
  not written out whole.
- The smaller typed id of section 4 was compiled, run against the three suites and compared with
  the base over random battles; it has no score.
- The breaks are one for each arm and for the guards and writes Appendix A lists, chosen by
  hand. A break that fails a test shows that the arm is reached and asserted, not that every
  value in it is. A guard or write Appendix A does not list was not tried.
- Whether the three guards of `#confirmAim` can be reached, and whether the battle's view model
  ever lists a bait with none left (1.4).

Findings, reported and not fixed. Findings 3 to 9 are behaviour an input reaches that no unit
test asserts; a break named in 1.4 as code no input reaches is not among them, and the two that
1.4 calls likely so are marked.

1. **`controlsScreen`'s Reset all confirm moves on a held arrow.** It opens on No; a held Up
   moves the cursor to Yes, and a fresh A then resets every binding (tried: the step's `request`
   is `{ kind: 'reset' }`). A held Down stays on No. The five other screens' prompts ignore a
   held arrow (1.6).
2. **`#atomic` restores `#clearHoldable` and not `#hint`**, though `#commit` writes both. An
   input that throws after `#commit` wrote them keeps that frame's hint beside the mode of the
   frame before it: with a Move drafted, B pressed and the paint failing once, the chip is still
   drafted and the hint bar stops offering Undo until the next paint.
3. **The pre-queue's Submit row has no unit test.** Removing either statement of `#chooseRoot`'s
   `submit` case fails nothing in the client's unit suite.
4. **Seven breaks of the revalidation in `#frame` fail no test**: a menu left with no rows (likely
   reached by no input); an index past the rows; an aimed skill that is gone, and the aim's key
   re-seated; a recruit target that is gone, and the target re-seated; a bait that is used up.
5. **Five of `#atomic`'s restores and all seven of `#compute`'s fail no test** when removed.
6. **A click has five breaks that fail no test** in `#pointToInner`: on a skill's aim tile; on a
   recruit target, and the target it writes, so no test clicks a recruit target at all; the
   cursor after a click selects another of the player's units; and a click that closes the menu.
7. **`#chooseRow`'s guard for a disabled row, `#activate`'s guard and selection at rest, and
   `#commit`'s write of `#mode` fail no test** when removed.
8. **Two breaks of `#reconcile` fail no test**: the mode made idle when the selection is
   replaced, and the draft dropped for a unit that has stopped being the player's active one (likely
   seen by nothing).
9. **Eight screen breaks fail no test** (1.4): in `monstersScreen.onButton`, another button on
   the sheet, and Select in the Evolve list and in its confirm; in `socialScreen.onButton`,
   another button in the list; in `controlsScreen.onButton`, a held Start, a held Select, a held
   B, and a held B in the confirm.
10. **`socialScreen.onButton` answers a new phase that has the sheet's fields as a sheet**, with
    no error (1.5). Both screens' `settle` are chains the compiler asks nothing of.
11. **`monstersScreen` checks no B for a repeat**, its Evolve confirm's included: a held B
    leaves the confirm, where the other five screens' prompts ignore a held B (1.6).
12. **`tradeSessionScreen.ts` has had three commits**, where the section says the screens it
    leaves alone had one or two each.
13. **No test asserts any of the three orders tried in the two `settle`s** (1.3).
14. **`ARCHITECTURE.md` says each view keeps its state in a pure model (`*Model.ts`)**, in its
    section on the client's UI. `TacticsBattle` and `DeployPanel` do not, and the sentence there is
    not edited: the file is outside this plan's.


## Appendix A. Every break and the test that fails

The line is the first line changed. "One of them" is the first failing test's title, cut short.

### A.1 `monstersScreen.onButton`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `M.open.Start` | 359 | `if (btn.button === 'Start') return done({ kind: 'popToBase'…` becomes `if (btn.button === 'Start') return done({ kind: 'pop' });` | 4 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-B-RETURNS-CURSOR: B in the sheet returns to the list" |
| `M.open.guard` | 362 | `if ((btn.button === 'A' \|\| btn.button === 'X') && settled.p…` becomes `if (0 > 1)` | 2 | `ui/screens/monstersScreen.test.ts`: "X on a Party monster sends the same setPartySlot as the sheet" |
| `M.open.base` | 346 | `settled.feedback === null && settled.pendingMove === null &…` becomes `true` | 4 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-MOVE-FEEDBACK: once a Move has taken effect (observe" |
| `M.list.B` | 372 | `return done({ kind: 'pop' });` answers `consumed` and keeps the state | 3 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |
| `M.list.Select` | 374 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-B-RETURNS-CURSOR: B in the sheet returns to the list" |
| `M.list.A.repeat` | 377 | `if (btn.repeat \|\| id === undefined) return done('consumed');` becomes `if (id === undefined) return done('consumed');` | 2 | `ui/screens/monstersScreen.test.ts`: "UIF6.8 A on an empty slot sends and opens nothing, A on a" |
| `M.list.A` | 378 | `return to(sheet(id, 'summary'));` answers `consumed` and keeps the state | 48 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |
| `M.list.X.repeat` | 384 | `if (btn.repeat \|\| id === undefined \|\| at === undefined) ret…` becomes `if (id === undefined \|\| at === undefined) return done('cons…` | 1 | `ui/screens/monstersScreen.test.ts`: "X on a Party monster sends the same setPartySlot as the sheet" |
| `M.list.X` | 385 | `return finish(...moveOf(base, vm, id, at.tab));` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "X on a Party monster sends the same setPartySlot as the sheet" |
| `M.list.nav` | 394 | `return done('consumed', nav === base.nav ? base : { ...base…` answers `consumed` and keeps the state | 42 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |
| `M.list.default` | 397 | `return done('unhandled');` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "a D-pad press that moves nothing is still swallowed with the" |
| `M.sheet.B` | 402 | `return to(LIST);` answers `consumed` and keeps the state | 5 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-B-RETURNS-CURSOR: B in the sheet returns to the list" |
| `M.sheet.Select` | 404 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-B-RETURNS-CURSOR: B in the sheet returns to the list" |
| `M.sheet.UpDown` | 414 | `return action === phase.action ? done('consumed') : to({ ..…` answers `consumed` and keeps the state | 44 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |
| `M.sheet.A.repeat` | 417 | `if (btn.repeat \|\| found === undefined) return done('consume…` becomes `if (found === undefined) return done('consumed');` | 4 | `ui/screens/index.test.ts`: "UIF7.2 CLOSE-HOST: over the shipped table the sheet" |
| `M.sheet.A` | 418 | `return finish(...act(base, vm, phase.monsterId, phase.actio…` answers `consumed` and keeps the state | 44 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |
| `M.sheet.default` | 420 | `return done('consumed');` answers `unhandled` | 0 | none |
| `M.summary.AB` | 426 | `return to(sheet(phase.monsterId, 'summary'));` answers `consumed` and keeps the state | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-SUMMARY: A on Summary opens the summary of that monster" |
| `M.summary.LBRB` | 430 | `return to(LIST, { nav: navStep(monstersLayout(vm), base.nav…` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.4 LB and RB on the summary page close it to the list with" |
| `M.summary.Select` | 432 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-B-RETURNS-CURSOR: B in the sheet returns to the list" |
| `M.summary.default` | 434 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.4 B and A on the summary page return to the sheet on" |
| `M.nick.B` | 440 | `if (btn.button === 'B') return to(back);` becomes `if (btn.button === 'B') return done('consumed');` | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8B-3-NICKNAME-PHASE: A on Nickname opens the typing row for" |
| `M.nick.A.repeat` | 441 | `if (btn.button !== 'A' \|\| btn.repeat) return done('consumed');` becomes `if (btn.button !== 'A') return done('consumed');` | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8b gap: a repeat A in the nickname row commits nothing and" |
| `M.nick.other` | 441 | `if (btn.button !== 'A' \|\| btn.repeat) return done('consumed');` becomes `if (btn.button !== 'A' \|\| btn.repeat) return done('unhandle…` | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8B-3-B-CANCELS: B in the nickname row returns to the sheet" |
| `M.nick.gone` | 442 | `if (found === undefined) return to(LIST);` becomes `if (found === undefined) return done('consumed');` | 0 | none |
| `M.nick.A` | 443 | `return to(back, { commit: { monsterId: phase.monsterId, cur…` becomes `return to(back);` | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8B-3-A-COMMITS: A in the nickname row hands the view a" |
| `M.feed.B` | 449 | `return to(back);` answers `consumed` and keeps the state | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-LIST: A on Feed opens the food list on the first" |
| `M.feed.Select` | 451 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8c gap: Start pops to the base from the food list, the" |
| `M.feed.UpDown` | 456 | `return item === phase.item ? done('consumed') : to({ ...pha…` answers `consumed` and keeps the state | 5 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-LIST: A on Feed opens the food list on the first" |
| `M.feed.A.back` | 459 | `if (isBackKey(phase.item)) return btn.repeat ? done('consum…` becomes `if (isBackKey(phase.item)) return done('consumed');` | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.2 BACK-FEED: A on the food list" |
| `M.feed.A.back.repeat` | 459 | `if (isBackKey(phase.item)) return btn.repeat ? done('consum…` becomes `if (isBackKey(phase.item)) return to(back);` | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.2 BACK-FEED: A on the food list" |
| `M.feed.A.repeat` | 462 | `if (btn.repeat \|\| food === undefined \|\| found === undefined…` becomes `if (food === undefined \|\| found === undefined) return done(…` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-REPEAT-NEVER-ACTS: a repeat A never acts (Care sends" |
| `M.feed.A.state` | 470 | `{ ...base, phase: back, pendingFeed },` becomes `{ ...base, phase: back },` | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-NO-CONFIRM: A on a food sends train for the sheet" |
| `M.feed.A.send` | 471 | `{ kind: 'train', monsterId: phase.monsterId, foodItemId: fo…` becomes `'consumed',` | 4 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-NO-CONFIRM: A on a food sends train for the sheet" |
| `M.feed.default` | 475 | `return done('consumed');` answers `unhandled` | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-LIST: A on Feed opens the food list on the first" |
| `M.evolve.B` | 481 | `return to(sheet(phase.monsterId, 'evolve'));` answers `consumed` and keeps the state | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-LIST: A on Evolve opens the list of EVERY" |
| `M.evolve.Select` | 483 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 0 | none |
| `M.evolve.UpDown` | 489 | `return path === phase.path ? done('consumed') : to({ ...pha…` answers `consumed` and keeps the state | 7 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-LIST: A on Evolve opens the list of EVERY" |
| `M.evolve.A.back` | 496 | `return btn.repeat ? done('consumed') : to(sheet(phase.monst…` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.2 BACK-EVOLVE: A on the Evolve list" |
| `M.evolve.A.back.repeat` | 496 | `return btn.repeat ? done('consumed') : to(sheet(phase.monst…` becomes `return to(sheet(phase.monsterId, 'evolve'));` | 1 | `ui/screens/monstersScreen.test.ts`: "UIF7.2 BACK-EVOLVE: A on the Evolve list" |
| `M.evolve.A.repeat` | 498 | `if (btn.repeat \|\| mon === undefined \|\| path === null \|\| !is…` becomes `if (mon === undefined \|\| path === null \|\| !isChoice(mon, pa…` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-REPEAT-NEVER-ACTS: a repeat A never acts (Care sends" |
| `M.evolve.A.notChoice` | 498 | `if (btn.repeat \|\| mon === undefined \|\| path === null \|\| !is…` becomes `if (btn.repeat \|\| mon === undefined \|\| path === null) {` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-LIST: A on Evolve opens the list of EVERY" |
| `M.evolve.A.open` | 501 | `return to({ kind: 'evolveConfirm', monsterId: phase.monster…` answers `consumed` and keeps the state | 7 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-LIST: A on Evolve opens the list of EVERY" |
| `M.evolve.default` | 504 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8c gap: Start pops to the base from the food list, the" |
| `M.confirm.B` | 514 | `return to(list);` answers `consumed` and keeps the state | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-CONFIRM-NO: A on a choice opens a confirm that" |
| `M.confirm.Select` | 516 | `return done({ kind: 'toggleHelp' });` answers `consumed` and keeps the state | 0 | none |
| `M.confirm.UpDown` | 520 | `return btn.repeat ? done('consumed') : to({ ...phase, yes: …` answers `consumed` and keeps the state | 4 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-CONFIRM-NO: A on a choice opens a confirm that" |
| `M.confirm.UpDown.repeat` | 520 | `return btn.repeat ? done('consumed') : to({ ...phase, yes: …` becomes `return to({ ...phase, yes: !phase.yes });` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-REPEAT-NEVER-ACTS: a repeat A never acts (Care sends" |
| `M.confirm.A.repeat` | 522 | `if (btn.repeat) return done('consumed');` removed | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-REPEAT-NEVER-ACTS: a repeat A never acts (Care sends" |
| `M.confirm.A.no` | 525 | `!phase.yes \|\|` removed | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-CONFIRM-NO: A on a choice opens a confirm that" |
| `M.confirm.A.notChoice` | 528 | `!isChoice(mon, phase.path)` becomes `false` | 0 | none |
| `M.confirm.A.back` | 530 | `return to(list);` answers `consumed` and keeps the state | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-CONFIRM-NO: A on a choice opens a confirm that" |
| `M.confirm.A.state` | 533 | `{ ...base, phase: sheet(phase.monsterId, 'evolve') },` becomes `{ ...base, phase: list },` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-COMMAND: with two choices and the cursor moved" |
| `M.confirm.A.send` | 534 | `{ kind: 'evolve', monsterId: phase.monsterId, toSpecies: pa…` becomes `'consumed',` | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-EVOLVE-COMMAND: with two choices and the cursor moved" |
| `M.confirm.default` | 538 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8c gap: Start pops to the base from the food list, the" |

### A.2 `settle` of `monstersScreen`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `MS.keys` | 238 | `if (!sameList(keys.party, state.keys.party) \|\| !sameList(ke…` becomes `if (0 > 1) {` | 3 | `ui/screens/monstersScreen.test.ts`: "UIF6.8 a batch that seats a monster in the slot under the" |
| `MS.gone` | 250 | `if (id !== null && findMonster(vm, id) === undefined) next …` removed | 3 | `ui/screens/monstersScreen.test.ts`: "X on a Party monster sends the same setPartySlot as the sheet" |
| `MS.feed.empty` | 255 | `if (first === undefined) next = { ...next, phase: sheet(pha…` becomes `if (first === undefined) next = next;` | 2 | `ui/screens/monstersScreen.test.ts`: "ctl-8c settle: a food list whose cursor food is gone moves to" |
| `MS.feed.reseat` | 260 | `next = { ...next, phase: { ...phase, item: foodKey(first.it…` becomes `next = next;` | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8c settle: a food list whose cursor food is gone moves to" |
| `MS.evolve.empty` | 266 | `next = { ...next, phase: sheet(phase.monsterId, 'evolve') };` becomes `next = next;` | 3 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-CONFIRM-FALLBACK: when a batch makes the confirm" |
| `MS.confirm.notChoice` | 271 | `next = { ...next, phase: { kind: 'evolve', monsterId: phase…` becomes `next = next;` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-CONFIRM-FALLBACK: when a batch makes the confirm" |
| `MS.evolve.reseat` | 277 | `next = { ...next, phase: { ...phase, path: first } };` becomes `next = next;` | 1 | `ui/screens/monstersScreen.test.ts`: "ctl-8c settle: a food list whose cursor food is gone moves to" |
| `MS.feed.pending` | 285 | `next = { ...next, pendingFeed: null, feedback: { kind: 'fed…` becomes `next = next;` | 2 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-FEED-FEEDBACK: once a batch shows the fed item" |
| `MS.move.pending` | 292 | `next = { ...next, pendingMove: null, feedback: { kind: pend…` becomes `next = next;` | 1 | `ui/screens/monstersScreen.test.ts`: "CTL8B-2-MOVE-FEEDBACK: once a Move has taken effect (observe" |
| `MS.shown` | 299 | `return withShown(vm, next);` becomes `return next;` | 4 | `ui/screens/monstersScreen.test.ts`: "CTL8C-1-OBSERVE-REPAINT: observe answers the SAME state while" |
| `MS.same` | 228 | `return shown === state.shown ? state : { ...state, shown };` becomes `return { ...state, shown };` | 10 | `ui/screens/index.test.ts`: "CTL8B-4-HOST-FLOW: over the shipped table the box frame opens" |

### A.3 `socialScreen.onButton`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `S.open.Start` | 185 | `return done(btn.repeat ? 'consumed' : { kind: 'popToBase' });` answers `consumed` and keeps the state | 9 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-1-BOOT-TABS: U opens Social on Trades with the four tabs" |
| `S.open.Start.repeat` | 185 | `return done(btn.repeat ? 'consumed' : { kind: 'popToBase' });` becomes `return done({ kind: 'popToBase' });` | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.open.Select` | 187 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` answers `consumed` and keeps the state | 3 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-COMMANDS: the commands carry their exact ids (the" |
| `S.open.Select.repeat` | 187 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` becomes `return done({ kind: 'toggleHelp' });` | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.open.guard` | 192 | `if (btn.button === 'A' && state.phase !== kept.phase) retur…` removed | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SETTLE: observe answers the SAME state when nothing" |
| `S.walkUp.move` | 204 | `return done('consumed', { ...state, nav, phase: LIST });` answers `consumed` and keeps the state | 3 | `ui/screens/socialScreen.boot.test.ts`: "CTL8G-1-BOOT-PLAYERS: U then LB opens Players over the" |
| `S.walkUp.B` | 207 | `return btn.repeat ? done('consumed') : to(LIST);` answers `consumed` and keeps the state | 2 | `ui/screens/socialScreen.test.ts`: "CTL8G-1-WALKUP: A on a Players row enters the walk-up phase on" |
| `S.walkUp.B.repeat` | 207 | `return btn.repeat ? done('consumed') : to(LIST);` becomes `return to(LIST);` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8G-1-WALKUP: A on a Players row enters the walk-up phase on" |
| `S.walkUp.default` | 209 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8G-1-WALKUP: A on a Players row enters the walk-up phase on" |
| `S.list.move` | 220 | `return done('consumed', nav === state.nav ? state : { ...st…` answers `consumed` and keeps the state | 26 | `ui/screens/index.test.ts`: "CTL8D-1-HOST-REMEMBERS: over the shipped table a plain open (no" |
| `S.list.LeftRight` | 224 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-1-TABS-LBRB: in the list RB walks Players, Trades" |
| `S.list.A.player.repeat` | 228 | `if (btn.repeat \|\| player === undefined) return done('consum…` becomes `if (player === undefined) return done('consumed');` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8G-1-WALKUP: A on a Players row enters the walk-up phase on" |
| `S.list.A.player` | 229 | `return to({ kind: 'walkUp', row: player.key });` answers `consumed` and keeps the state | 3 | `ui/screens/socialScreen.boot.test.ts`: "CTL8G-1-BOOT-PLAYERS: U then LB opens Players over the" |
| `S.list.A.session` | 234 | `if (!btn.repeat && row?.kind === 'session') {` becomes `if (0 > 1 && row?.kind === 'session') {` | 6 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-2-BOOT-RESPOND: with an incoming challenge, P then A" |
| `S.list.A.session.repeat` | 234 | `if (!btn.repeat && row?.kind === 'session') {` becomes `if (row?.kind === 'session') {` | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.list.A.sheet.repeat` | 238 | `if (btn.repeat \|\| row === undefined \|\| first === undefined)…` becomes `if (row === undefined \|\| first === undefined) return done('…` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.list.A.sheet` | 238 | `if (btn.repeat \|\| row === undefined \|\| first === undefined)…` answers `consumed` and keeps the state | 13 | `ui/screens/index.test.ts`: "CTL8D-1-HOST-REMEMBERS: over the shipped table a plain open (no" |
| `S.list.B` | 248 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` answers `consumed` and keeps the state | 6 | `ui/screens/socialScreen.boot.test.ts`: "UIF15B.1 Start, Down three times, A on the menu" |
| `S.list.B.repeat` | 248 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` becomes `return done({ kind: 'pop' });` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.list.default` | 250 | `return done('unhandled');` answers `consumed` and keeps the state | 0 | none |
| `S.sheet.rowGone` | 257 | `if (row === undefined) return to(LIST);` becomes `if (row === undefined) return done('consumed');` | 0 | none |
| `S.confirm.UpDown.repeat` | 266 | `if (btn.repeat) return done('consumed');` removed | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-CONFIRM-DEFAULT-NO: A on a challenge" |
| `S.confirm.UpDown` | 267 | `return to({ ...phase, confirm: { yes: !phase.confirm.yes } });` answers `consumed` and keeps the state | 8 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-2-BOOT-RESPOND: with an incoming challenge, P then A" |
| `S.confirm.A.repeat` | 269 | `if (btn.repeat) return done('consumed');` removed | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.confirm.A` | 270 | `return phase.confirm.yes ? send() : to({ ...phase, confirm:…` answers `consumed` and keeps the state | 7 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-2-BOOT-RESPOND: with an incoming challenge, P then A" |
| `S.confirm.A.no` | 270 | `return phase.confirm.yes ? send() : to({ ...phase, confirm:…` becomes `return send();` | 2 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-2-BOOT-RESPOND: with an incoming challenge, P then A" |
| `S.confirm.B` | 272 | `return btn.repeat ? done('consumed') : to({ ...phase, confi…` answers `consumed` and keeps the state | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-CONFIRM-DEFAULT-NO: A on a challenge" |
| `S.confirm.B.repeat` | 272 | `return btn.repeat ? done('consumed') : to({ ...phase, confi…` becomes `return to({ ...phase, confirm: null });` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.confirm.default` | 274 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SHEET-GUARDS: A with no row under the cursor, or on" |
| `S.sheet.UpDown` | 286 | `return to({ ...phase, action });` answers `consumed` and keeps the state | 13 | `ui/screens/socialScreen.boot.test.ts`: "CTL8D-2-BOOT-RESPOND: with an incoming challenge, P then A" |
| `S.sheet.A.repeat` | 289 | `if (btn.repeat) return done('consumed');` removed | 2 | `ui/screens/socialScreen.test.ts`: "the Social row sheet ends with a Back row whose A closes the" |
| `S.sheet.A.back` | 291 | `if (phase.action === BACK_KEY) return to(LIST);` becomes `if (phase.action === BACK_KEY) return done('consumed');` | 1 | `ui/screens/socialScreen.test.ts`: "the Social row sheet ends with a Back row whose A closes the" |
| `S.sheet.A.ask` | 292 | `return questionOf(phase.action) === null` becomes `return questionOf(phase.action) !== null` | 12 | `ui/screens/index.test.ts`: "CTL8D-1-HOST-REMEMBERS: over the shipped table a plain open (no" |
| `S.sheet.B` | 296 | `return btn.repeat ? done('consumed') : to(LIST);` answers `consumed` and keeps the state | 2 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SHEET-CHALLENGE: A on the incoming row opens a sheet of" |
| `S.sheet.B.repeat` | 296 | `return btn.repeat ? done('consumed') : to(LIST);` becomes `return to(LIST);` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-REPEAT-NEVER-ACTS: a repeat-flagged A opens no sheet" |
| `S.sheet.default` | 298 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SHEET-GUARDS: A with no row under the cursor, or on" |

### A.4 `settle` of `socialScreen`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `SS.nav` | 126 | `const nav = navReconcile(layout, layout, state.nav);` becomes `const nav = state.nav;` | 4 | `ui/screens/socialScreen.boot.test.ts`: "CTL8G-1-BOOT-PLAYERS: U then LB opens Players over the" |
| `SS.sheet` | 130 | `if (row === undefined \|\| !sameActions(row.actions, phase.ac…` removed | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SETTLE: observe answers the SAME state when nothing" |
| `SS.sheet.actions` | 130 | `if (row === undefined \|\| !sameActions(row.actions, phase.ac…` becomes `if (row === undefined) phase = LIST;` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8D-2-SETTLE: observe answers the SAME state when nothing" |
| `SS.walkUp` | 132 | `phase = LIST;` becomes `phase = phase;` | 1 | `ui/screens/socialScreen.test.ts`: "CTL8G-1-WALKUP: A on a Players row enters the walk-up phase on" |
| `SS.people` | 134 | `const people = socialPeopleKey(vm);` becomes `const people = state.people;` | 3 | `ui/screens/socialScreen.boot.test.ts`: "CTL8G-1-BOOT-PLAYERS: U then LB opens Players over the" |
| `SS.sessions` | 135 | `const sessions = socialSessionsKey(vm);` becomes `const sessions = state.sessions;` | 1 | `ui/screens/socialScreen.test.ts`: "ts-3.5 a plain open lands on the oldest waiting session" |
| `SS.same` | 140 | `? state` becomes `? { nav, phase, people, sessions }` | 5 | `ui/screens/socialScreen.test.ts`: "the Social row sheet ends with a Back row whose A closes the" |

### A.5 `helpScreen.onButton`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `H.Start` | 67 | `return done(btn.repeat ? 'consumed' : { kind: 'popToBase' });` answers `consumed` and keeps the state | 3 | `ui/screens/helpScreen.test.ts`: "UIF14.5 while a detail is open LB, RB, Up and Down are" |
| `H.Start.repeat` | 67 | `return done(btn.repeat ? 'consumed' : { kind: 'popToBase' });` becomes `return done({ kind: 'popToBase' });` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14.5 a held button never acts: repeat A does not open an" |
| `H.Select` | 69 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` answers `consumed` and keeps the state | 3 | `ui/screens/helpScreen.test.ts`: "UIF14.5 while a detail is open LB, RB, Up and Down are" |
| `H.Select.repeat` | 69 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` becomes `return done({ kind: 'toggleHelp' });` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14.5 a held button never acts: repeat A does not open an" |
| `H.XY` | 72 | `return done('unhandled');` answers `consumed` and keeps the state | 2 | `ui/screens/helpScreen.test.ts`: "UIF14.1 with no detail B pops, Start pops to the base and" |
| `H.detail.repeat` | 78 | `const closes = (btn.button === 'B' \|\| btn.button === 'A') &…` becomes `const closes = btn.button === 'B' \|\| btn.button === 'A';` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14.5 a held button never acts: repeat A does not open an" |
| `H.detail.other` | 78 | `const closes = (btn.button === 'B' \|\| btn.button === 'A') &…` becomes `const closes = !btn.repeat;` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14.5 while a detail is open LB, RB, Up and Down are" |
| `H.detail.close` | 79 | `return done('consumed', closes ? { nav: state.nav, detail: …` answers `consumed` and keeps the state | 3 | `ui/screens/helpScreen.test.ts`: "UIF14.5 A on an entry opens its detail, B closes it back to the" |
| `H.B` | 83 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` answers `consumed` and keeps the state | 3 | `ui/screens/helpScreen.test.ts`: "UIF14.1 with no detail B pops, Start pops to the base and" |
| `H.B.repeat` | 83 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` becomes `return done({ kind: 'pop' });` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14.5 a held button never acts: repeat A does not open an" |
| `H.A.repeat` | 86 | `if (btn.repeat) return done('consumed');` removed | 2 | `ui/screens/helpScreen.test.ts`: "UIF14.5 a held button never acts: repeat A does not open an" |
| `H.A.report` | 88 | `if (state.nav.tab === 'intro' && item === 'report') return …` becomes `if (state.nav.tab === 'intro' && item === 'report') return …` | 1 | `ui/screens/helpScreen.test.ts`: "UIF14B.2 A on the Report a problem row returns the" |
| `H.A.notEntry` | 89 | `if (state.nav.tab !== 'encyclopedia' \|\| !isEntry(item)) ret…` removed | 0 | none |
| `H.A.entry` | 90 | `return done('consumed', { nav: state.nav, detail: item });` answers `consumed` and keeps the state | 7 | `ui/screens/helpScreen.test.ts`: "UIF14.5 A on an entry opens its detail, B closes it back to the" |
| `H.nav` | 95 | `return done('consumed', nav === state.nav ? state : { nav, …` answers `consumed` and keeps the state | 11 | `ui/screens/helpScreen.test.ts`: "UIF14.1 Help opens on Introduction with no detail; RB reaches" |

### A.6 `controlsScreen.onButton`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `C.request` | 197 | `const base = state.request === null ? state : { ...state, r…` becomes `const base = state;` | 3 | `ui/screens/optionsScreen.test.ts`: "CTL12B-1-SCREEN-RESET: A on Reset all opens the Yes / No" |
| `C.Start` | 199 | `if (btn.button === 'Start') return done(btn.repeat ? 'consu…` becomes `if (btn.button === 'Start') return done('consumed');` | 5 | `ui/screens/optionsScreen.test.ts`: "browse: Start pops to the base, Select toggles help and B pops" |
| `C.Start.repeat` | 199 | `if (btn.button === 'Start') return done(btn.repeat ? 'consu…` becomes `if (btn.button === 'Start') return done({ kind: 'popToBase'…` | 0 | none |
| `C.capture.B.repeat` | 202 | `return btn.button === 'B' && !btn.repeat` becomes `return btn.button === 'B'` | 2 | `ui/screens/optionsScreen.test.ts`: "CTL12B-1-SCREEN-CAPTURE: A on a slot starts the capture of" |
| `C.capture.B` | 203 | `? done('consumed', { ...base, capturing: null })` becomes `? done('consumed')` | 2 | `ui/screens/optionsScreen.test.ts`: "CTL12B-1-SCREEN-CAPTURE: A on a slot starts the capture of" |
| `C.capture.other` | 204 | `: done('consumed');` becomes `: done('unhandled');` | 2 | `ui/screens/optionsScreen.test.ts`: "CTL12B-1-SCREEN-CAPTURE: A on a slot starts the capture of" |
| `C.confirm.B` | 209 | `return done('consumed', btn.repeat ? base : { ...base, conf…` answers `consumed` and keeps the state | 5 | `ui/controlsView.test.ts`: "UIF13.1 focus follows the sheet: with focus in the frame" |
| `C.confirm.B.repeat` | 209 | `return done('consumed', btn.repeat ? base : { ...base, conf…` becomes `return done('consumed', { ...base, confirm: null });` | 0 | none |
| `C.confirm.other` | 211 | `return done('consumed');` answers `unhandled` | 1 | `ui/screens/optionsScreen.test.ts`: "CTL12B-1-SCREEN-RESET: A on Reset all opens the Yes / No" |
| `C.confirm.move` | 215 | `return done('consumed', { ...base, confirm: step.state });` answers `consumed` and keeps the state | 4 | `ui/controlsView.test.ts`: "UIF13.1 Reset all asks in ONE confirm sheet: exactly one" |
| `C.confirm.yes` | 216 | `const request: ControlsRequest \| null = step.outcome.key ==…` becomes `const request: ControlsRequest \| null = null;` | 2 | `ui/controlsView.test.ts`: "UIF13.1 every way out of the confirm closes it for good: after" |
| `C.confirm.no` | 216 | `const request: ControlsRequest \| null = step.outcome.key ==…` becomes `const request: ControlsRequest \| null = { kind: 'reset' };` | 2 | `ui/controlsView.test.ts`: "UIF13.1 every way out of the confirm closes it for good: after" |
| `C.confirm.close` | 217 | `return done('consumed', { ...base, confirm: null, request });` becomes `return done('consumed', { ...base, request });` | 4 | `ui/controlsView.test.ts`: "UIF13.1 focus follows the sheet: with focus in the frame" |
| `C.Select` | 222 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` answers `consumed` and keeps the state | 2 | `ui/screens/optionsScreen.test.ts`: "browse: Start pops to the base, Select toggles help and B pops" |
| `C.Select.repeat` | 222 | `return done(btn.repeat ? 'consumed' : { kind: 'toggleHelp' });` becomes `return done({ kind: 'toggleHelp' });` | 0 | none |
| `C.B` | 224 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` answers `consumed` and keeps the state | 4 | `ui/screens/optionsScreen.test.ts`: "browse: Start pops to the base, Select toggles help and B pops" |
| `C.B.repeat` | 224 | `return done(btn.repeat ? 'consumed' : { kind: 'pop' });` becomes `return done({ kind: 'pop' });` | 0 | none |
| `C.XY` | 227 | `return done('unhandled');` answers `consumed` and keeps the state | 2 | `ui/screens/optionsScreen.test.ts`: "browse: Start pops to the base, Select toggles help and B pops" |
| `C.nav` | 232 | `if (step.outcome.kind !== 'activate') return done('consumed…` becomes `if (step.outcome.kind !== 'activate') return done('consumed');` | 22 | `ui/controlsView.test.ts`: "UIF13.1 Reset all asks in ONE confirm sheet: exactly one" |
| `C.slot` | 236 | `return done('consumed', { ...base, capturing: item.target });` answers `consumed` and keeps the state | 4 | `ui/screens/optionsScreen.test.ts`: "the Shortcuts tab lists the Controls accelerator Y as its own" |
| `C.noPad` | 238 | `return done('consumed');` answers `unhandled` | 0 | none |
| `C.clear` | 240 | `return done('consumed', { ...base, request: { kind: 'clear'…` answers `consumed` and keeps the state | 3 | `ui/screens/optionsScreen.test.ts`: "the Shortcuts tab lists the Controls accelerator Y as its own" |
| `C.textStep` | 242 | `return done('consumed', { ...base, request: { kind: 'textSt…` answers `consumed` and keeps the state | 2 | `ui/screens/optionsScreen.test.ts`: "UIF13.2 A on a step emits {kind:"textStep", step} for exactly" |
| `C.reset` | 247 | `confirm: navFocus(confirmLayout, navInit(confirmLayout), { …` becomes `confirm: navInit(confirmLayout),` | 5 | `ui/controlsView.test.ts`: "UIF13.1 Reset all asks in ONE confirm sheet: exactly one" |
| `C.undefined` | 250 | `return done('consumed');` answers `unhandled` | 0 | none |

### A.7 `TacticsBattle`

| Break | Line | The break | Tests that fail | One of them |
| --- | --- | --- | --- | --- |
| `T.op.move` | 577 | `this.#move(op.dir);` removed | 29 | `tactics/tacticsBattle.test.ts`: "BT10-6-CURSOR-MEMORY: the first own Active unit is selected on" |
| `T.op.back` | 580 | `this.#back();` removed | 12 | `tactics/tacticsBattle.test.ts`: "BT10-5-SHELL-PLAYING: the root wears tactics-battle--playing" |
| `T.op.activate` | 583 | `this.#activate();` removed | 28 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-MENU: A on the selected own unit opens a labelled" |
| `T.op.danger` | 586 | `this.toggleDanger();` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-6-SHELL-MAP: the danger op toggles the overlay and its" |
| `T.op.cycle` | 589 | `this.cycleUnit(op.dir);` removed | 4 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-PREQUEUE: RB to the second own unit during a foe" |
| `T.op.start` | 592 | `this.#start();` removed | 10 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.op.holdHint` | 595 | `this.#holdHint();` removed | 6 | `tactics/tacticsBattle.test.ts`: "while the shell offers Clear plan, a holdHint op appends ONE" |
| `T.op.clearPlan.guard` | 599 | `if (!this.clearPlanHoldable \|\| id === null) return;` becomes `if (id === null) return;` | 2 | `tactics/tacticsBattle.test.ts`: "while an aim or a sub-list is open — the Move aim, the skills" |
| `T.op.clearPlan.clear` | 600 | `this.#clearPlan(id);` removed | 2 | `tactics/tacticsBattle.test.ts`: "while the shell offers Clear plan, a clearPlan op sends" |
| `T.op.clearPlan.paint` | 601 | `this.#paint();` removed | 1 | `tactics/tacticsBattle.test.ts`: "while the shell offers Clear plan, a clearPlan op sends" |
| `T.atomic.mode` | 629 | `this.#mode = saved.mode;` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.atomic.clearHoldable` | 630 | `this.#clearHoldable = saved.clearHoldable;` removed | 1 | `tactics/tacticsBattle.test.ts`: "an op whose commit throws part-way restores clearPlanHoldable" |
| `T.atomic.cursor` | 631 | `this.#cursor = saved.cursor;` removed | 0 | none |
| `T.atomic.selected` | 632 | `this.#selected = saved.selected;` removed | 0 | none |
| `T.atomic.memory` | 633 | `this.#memory = saved.memory;` removed | 0 | none |
| `T.atomic.dangerOn` | 634 | `this.#dangerOn = saved.dangerOn;` removed | 0 | none |
| `T.atomic.drafts` | 635 | `this.#drafts = saved.drafts;` removed | 0 | none |
| `T.atomic.lastActive` | 636 | `this.#lastActive = saved.lastActive;` removed | 0 | none |
| `T.move.menu` | 656 | `if (rows > 0) this.#mode = { ...mode, index: (mode.index + …` removed | 19 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-MENU: A on the selected own unit opens a labelled" |
| `T.move.aimMove` | 662 | `this.#cursor = moved.get(-1) ?? from;` removed | 14 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.move.aim` | 667 | `this.#stepAim(mode, dir, step);` removed | 3 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.move.idle` | 670 | `this.#moveCursor(dir);` removed | 18 | `tactics/tacticsBattle.test.ts`: "BT10-6-CURSOR-MEMORY: the first own Active unit is selected on" |
| `T.back.playing.skip` | 719 | `this.#playback.skip();` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT10-5-SHELL-PLAYING: the root wears tactics-battle--playing" |
| `T.back.playing.return` | 721 | `return;` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-6-SHELL-MAP: the danger op toggles the overlay and its" |
| `T.back.menu.sub` | 726 | `this.#mode = mode.level === 'root' ? IDLE : { kind: 'menu',…` becomes `this.#mode = IDLE;` | 4 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-CLEAR: a pre-queue unit with a READY row and no" |
| `T.back.menu.root` | 726 | `this.#mode = mode.level === 'root' ? IDLE : { kind: 'menu',…` becomes `this.#mode = { kind: 'menu', level: 'root', index: 0 };` | 5 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-MENU: A on the selected own unit opens a labelled" |
| `T.back.aimMove` | 729 | `this.#mode = { kind: 'menu', level: 'root', index: 0 };` becomes `this.#mode = IDLE;` | 1 | `tactics/tacticsBattle.test.ts`: "while an aim or a sub-list is open — the Move aim, the skills" |
| `T.back.aimSkill` | 732 | `this.#mode = { kind: 'menu', level: 'skills', index: 0 };` becomes `this.#mode = IDLE;` | 3 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.back.aimRecruit` | 735 | `this.#mode = { kind: 'menu', level: 'bait', index: 0 };` becomes `this.#mode = IDLE;` | 1 | `tactics/tacticsBattle.test.ts`: "while an aim or a sub-list is open — the Move aim, the skills" |
| `T.back.idle` | 742 | `const popped = pop(held.draft);` becomes `const popped = held.draft;` | 2 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-GHOST: in PvE and PvP, Move on the live unit shows" |
| `T.activate.idle.guard` | 760 | `if (under === null \|\| !isOwnActive(under)) return;` becomes `if (under === null) return;` | 0 | none |
| `T.activate.idle.select` | 761 | `if (under.unitId !== this.#selected) this.#select(under, vm);` removed | 0 | none |
| `T.activate.idle.menu` | 762 | `this.#mode = { kind: 'menu', level: 'root', index: 0 };` removed | 28 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-MENU: A on the selected own unit opens a labelled" |
| `T.activate.menu` | 766 | `this.#chooseRow(mode.index);` removed | 21 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.activate.aimMove` | 769 | `this.#confirmMove();` removed | 14 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.activate.aim` | 773 | `this.#confirmAim();` removed | 4 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRow.noPlan` | 788 | `this.#mode = IDLE;` removed | 0 | none |
| `T.chooseRow.disabled` | 794 | `if (row === undefined \|\| !row.enabled) return;` becomes `if (row === undefined) return;` | 0 | none |
| `T.chooseRow.root` | 797 | `this.#chooseRoot(p, row.key);` removed | 24 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.chooseRow.skills` | 803 | `this.#mode = { kind: 'aimSkill', skillId, aimKey: aimKeyOf(…` removed | 7 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRow.bait.none` | 807 | `const bait = row.key === 'bait:none' ? null : Number(row.ke…` becomes `const bait = null;` | 2 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRow.bait` | 810 | `this.#mode = { kind: 'aimRecruit', bait, targetId: first };` removed | 6 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRow.clear.yes` | 814 | `if (row.key === 'clearYes') this.#clearPlan(p.unitId);` becomes `if (row.key === 'clearYes') this.#mode = IDLE;` | 2 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.chooseRow.clear.no` | 815 | `else this.#mode = IDLE;` becomes `else this.#clearPlan(p.unitId);` | 1 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-CLEAR: a pre-queue unit with a READY row and no" |
| `T.chooseRow.forfeit.yes` | 819 | `if (row.key === 'forfeitYes') this.#deps.onForfeit(vm.battl…` removed | 1 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.chooseRow.forfeit.no` | 819 | `if (row.key === 'forfeitYes') this.#deps.onForfeit(vm.battl…` becomes `this.#deps.onForfeit(vm.battleId);` | 1 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.chooseRow.forfeit.idle` | 820 | `this.#mode = IDLE;` removed | 1 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.chooseRoot.move` | 831 | `this.#mode = { kind: 'aimMove' };` removed | 16 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.chooseRoot.skills` | 834 | `this.#mode = { kind: 'menu', level: 'skills', index: 0 };` removed | 8 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.chooseRoot.recruit` | 837 | `this.#mode = { kind: 'menu', level: 'bait', index: 0 };` removed | 6 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRoot.flee` | 840 | `this.#commitOrAppend(p, 'Flee');` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRoot.end` | 843 | `this.#commitOrAppend(p, 'EndTurn');` removed | 4 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.chooseRoot.submit.send` | 846 | `if (p.draft.actions.length > 0) this.#send(p.unitId, p.draf…` removed | 0 | none |
| `T.chooseRoot.submit.idle` | 847 | `this.#mode = IDLE;` removed | 0 | none |
| `T.chooseRoot.clear` | 850 | `this.#mode = { kind: 'menu', level: 'clear', index: 0 };` removed | 4 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.chooseRoot.forfeit` | 854 | `this.#mode = { kind: 'menu', level: 'forfeit', index: 1 };` removed | 3 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.chooseRoot.forfeit.index` | 854 | `this.#mode = { kind: 'menu', level: 'forfeit', index: 1 };` becomes `this.#mode = { kind: 'menu', level: 'forfeit', index: 0 };` | 2 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.confirmAim.noPlan` | 912 | `if (p === null) return;` removed | 0 | none |
| `T.confirmAim.skill.noAim` | 915 | `if (aim === null) return;` removed | 0 | none |
| `T.confirmAim.skill` | 916 | `this.#commitOrAppend(p, { Skill: { skill_id: mode.skillId, …` removed | 5 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.confirmAim.recruit.noTarget` | 921 | `if (target === null) return;` removed | 0 | none |
| `T.confirmAim.recruit` | 922 | `this.#commitOrAppend(p, { Recruit: { target, bait: mode.bai…` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.point.aimMove.cursor` | 989 | `this.#cursor = tile;` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-6-POINTER-MIRROR: a click on a menu row is A on it, a" |
| `T.point.aimMove.confirm` | 990 | `this.#confirmMove();` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-6-POINTER-MIRROR: a click on a menu row is A on it, a" |
| `T.point.aimSkill.aimTile` | 1005 | `return sameTile(a.aim, tile) \|\| (live !== null && sameTile(…` becomes `return live !== null && sameTile(live, tile);` | 0 | none |
| `T.point.aimSkill.liveTile` | 1005 | `return sameTile(a.aim, tile) \|\| (live !== null && sameTile(…` becomes `return sameTile(a.aim, tile);` | 1 | `tactics/tacticsBattle.test.ts`: "BT11-5-SHELL-PROJECTED: a pre-queued unit aims and is forecast" |
| `T.point.aimSkill.mode` | 1008 | `this.#mode = { ...mode, aimKey: aimKeyOf(aim.target) };` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.point.aimSkill.confirm` | 1009 | `this.#confirmAim();` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.point.aimRecruit.mode` | 1018 | `this.#mode = { ...mode, targetId: target };` removed | 0 | none |
| `T.point.aimRecruit.confirm` | 1019 | `this.#confirmAim();` removed | 0 | none |
| `T.point.aim.miss` | 1024 | `this.#paint();` removed | 0 | none |
| `T.point.rest.cursor` | 1027 | `this.#cursor = tile;` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT10-1-SHELL-POINTER: clicking a tile, or the sprite of a unit" |
| `T.point.rest.memory` | 1030 | `next.set(this.#selected, tile);` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT10-6-POINTER-MEMORY: a pointer click writes the selected" |
| `T.point.rest.select` | 1035 | `if (under.unitId !== this.#selected) this.#select(under, vm);` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-6-POINTER-MIRROR: a click on a menu row is A on it, a" |
| `T.point.rest.own.cursor` | 1036 | `this.#cursor = tile;` removed | 0 | none |
| `T.point.rest.menu` | 1037 | `this.#mode = { kind: 'menu', level: 'root', index: 0 };` removed | 2 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.point.rest.close` | 1039 | `this.#mode = IDLE;` removed | 0 | none |
| `T.menuRows.root` | 1268 | `return menuRows(p.ctx).map((r: MenuRow) => ({ key: r.id, la…` becomes `return [];` | 30 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.menuRows.skills` | 1276 | `return skillRows(p.ctx).map((r) => ({ key: 'skill:${r.skill…` becomes `return [];` | 8 | `tactics/tacticsBattle.test.ts`: "BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text" |
| `T.menuRows.bait.none` | 1286 | `{ key: 'bait:none', label: s.menuNoBait(), reason: null, en…` removed | 5 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.menuRows.bait.spent` | 1289 | `if (b.count <= 0) continue;` removed | 0 | none |
| `T.menuRows.bait.rows` | 1290 | `rows.push({ key: 'bait:${b.itemId}', label: b.name, reason:…` removed | 3 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action" |
| `T.menuRows.clear` | 1301 | `return [ { key: 'clearYes', label: s.menuClearYes(), reason…` becomes `return [];` | 4 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.menuRows.forfeit` | 1306 | `return [ { key: 'forfeitYes', label: s.menuForfeitYes(), re…` becomes `return [];` | 3 | `tactics/tacticsBattle.test.ts`: "in a player battle the command menu ends with a Forfeit row" |
| `T.reconcile.lastActive` | 1320 | `this.#lastActive = vm.activeUnitId;` removed | 28 | `tactics/tacticsBattle.test.ts`: "BT10-6-CURSOR-MEMORY: the first own Active unit is selected on" |
| `T.reconcile.follow` | 1322 | `if (active !== undefined && isOwnActive(active)) this.#sele…` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-PREQUEUE: RB to the second own unit during a foe" |
| `T.reconcile.first` | 1328 | `this.#selected = first?.unitId ?? null;` removed | 8 | `tactics/tacticsBattle.test.ts`: "BT10-6-CYCLE-RULES: cycling visits OWN Active units in input" |
| `T.reconcile.cursor` | 1329 | `if (first !== undefined) this.#cursor = cursorFor(this.#mem…` removed | 5 | `tactics/tacticsBattle.test.ts`: "BT10-6-SHELL-RESELECT-KO: when the selected unit is KO'd the" |
| `T.reconcile.idle` | 1330 | `this.#mode = IDLE;` removed | 0 | none |
| `T.reconcile.drafts` | 1334 | `if (u === undefined \|\| !isOwnActive(u)) this.#drafts.delete…` removed | 0 | none |
| `T.reconcile.inflight` | 1348 | `if (vm.readyPlans.has(id) \|\| landed) this.#inflight.delete(…` removed | 3 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-PREQUEUE: RB to the second own unit during a foe" |
| `T.reconcile.inflight.ready` | 1348 | `if (vm.readyPlans.has(id) \|\| landed) this.#inflight.delete(…` becomes `if (landed) this.#inflight.delete(id);` | 2 | `tactics/tacticsBattle.test.ts`: "BT11-3-SHELL-PREQUEUE: RB to the second own unit during a foe" |
| `T.reconcile.inflight.landed` | 1348 | `if (vm.readyPlans.has(id) \|\| landed) this.#inflight.delete(…` becomes `if (vm.readyPlans.has(id)) this.#inflight.delete(id);` | 1 | `tactics/tacticsBattle.test.ts`: "on a live turn a commit that leaves the turn open re-arms the" |
| `T.compute.selected` | 1369 | `this.#selected = saved.selected;` removed | 0 | none |
| `T.compute.cursor` | 1370 | `this.#cursor = saved.cursor;` removed | 0 | none |
| `T.compute.mode` | 1371 | `this.#mode = saved.mode;` removed | 0 | none |
| `T.compute.lastActive` | 1372 | `this.#lastActive = saved.lastActive;` removed | 0 | none |
| `T.compute.drafts` | 1373 | `this.#drafts = saved.drafts;` removed | 0 | none |
| `T.compute.inflight` | 1374 | `this.#inflight = saved.inflight;` removed | 0 | none |
| `T.compute.vm` | 1375 | `this.#vm = saved.vm;` removed | 0 | none |
| `T.frame.noPlan` | 1386 | `if (p === null) mode = IDLE;` removed | 0 | none |
| `T.frame.menu.empty` | 1395 | `mode = mode.level === 'root' ? IDLE : { kind: 'menu', level…` becomes `mode = mode;` | 0 | none |
| `T.frame.menu.index` | 1396 | `else if (mode.index >= rows.length) mode = { ...mode, index…` removed | 0 | none |
| `T.frame.aimSkill.gone` | 1399 | `if (aim === null) mode = { kind: 'menu', level: 'skills', i…` becomes `if (aim === null) mode = IDLE;` | 0 | none |
| `T.frame.aimSkill.key` | 1401 | `mode = { ...mode, aimKey: aimKeyOf(aim.target) };` removed | 0 | none |
| `T.frame.aimSkill.cursor` | 1402 | `cursor = aim.aim;` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.frame.aimRecruit.bait` | 1406 | `const bait = this.#baits().includes(mode.bait) ? mode.bait …` becomes `const bait = mode.bait;` | 0 | none |
| `T.frame.aimRecruit.gone` | 1407 | `if (target === null) mode = { kind: 'menu', level: 'bait', …` becomes `if (target === null) mode = IDLE;` | 0 | none |
| `T.frame.aimRecruit.mode` | 1409 | `mode = { ...mode, targetId: target, bait };` removed | 0 | none |
| `T.frame.aimRecruit.cursor` | 1412 | `if (row !== undefined) cursor = row.pos;` removed | 1 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-RECRUIT: aiming a Recruit shows vs, the rules" |
| `T.frame.menu.rows` | 1504 | `? { rows: this.#menuRows(p, mode.level), index: mode.index }` becomes `? { rows: [], index: mode.index }` | 29 | `shell/battleFrame.test.ts`: "clearing a unit" |
| `T.commit.mode` | 1688 | `this.#mode = frame.mode;` removed | 0 | none |
| `T.commit.cursor` | 1689 | `this.#cursor = frame.cursor;` removed | 3 | `tactics/tacticsBattle.test.ts`: "BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE" |
| `T.commit.hint` | 1690 | `this.#hint = frame.hint;` removed | 2 | `tactics/tacticsBattle.test.ts`: "BT11-2-SHELL-UNDO-XOR-CANCEL: over PvE / PvP x the unit on its" |
| `T.commit.clearHoldable` | 1691 | `this.#clearHoldable = frame.clearHoldable;` removed | 10 | `tactics/tacticsBattle.test.ts`: "while the shell offers Clear plan, a holdHint op appends ONE" |
