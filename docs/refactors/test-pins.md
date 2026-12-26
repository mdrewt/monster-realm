# Test pins: one owner per shared fact

A fact that one product registry holds (the menu's root rows, the help entries, the subscription
batch) is written out as a literal by many client tests, so a slice that adds one menu row, help
entry or subscription edits test files outside the module it changes. This file is the plan for
giving each such fact one owner. It names each fact, the product value it comes from, the test
that owns its literal, what every other assertion of it becomes, and the slices still to make. The
decision and what it rules out are in `docs/DECISIONS.md` ("Each client registry has one test that
states its members").

Paths are under `client/src/`. A test is named by its file and the opening words of its title,
enough to match one test in that file. Counts are those of commit `485e8bca`.

## Rules

1. **One owner.** Each registry below has one test that states its members: a roster compared
   with the registry for equality, in order where order is behaviour, in the test file beside the
   registry. A roster fixes the count, so no test asserts a bare count of a registry and no test
   title carries one.
2. **Every other assertion of the fact takes one of three forms.**
   - **Derive.** The expected value is computed from the registry (`ENTRY_KEYS.length`). This is
     only for a quantity the product's output can lower or raise: a distinctness check
     (`new Set(names).size`), a count of what the code under test returned, the size of another
     product table's key set, a generator bound.
   - **Own entity.** The test asserts what it is about ("my query is in the batch once and the
     private table is not") and drops the restated total.
   - **Delete.** An assertion the owner already makes goes: a second roster, a bare count, and a
     tally the test's own loop fixes (it adds one per pass, a failed expectation throws before the
     increment, and any member it skips is one the test names itself). The deletion names the
     surviving test, and for a protected behaviour someone other than the deleter re-creates the
     defect and shows the survivor red (`standards/testing-tdd.md`, "Deleting a check is
     legitimate"). Each fact below names the defect to re-create.
3. **A per-member expectation is behaviour, not a restatement.** A hand-written table that says
   what each member should be (its tier, whether a battle keeps it, whether a reconnect closes it,
   which adapter it holds, what kind of frame it opens as, what it is called) stays hand-written.
   It is never rebuilt by reading the product table it checks. Where the registry has a key type,
   the table is typed `Record<K, _>` over it, so the compiler asks for the new row.
4. **The subscription batch is read from what `connect()` sends.** The array stays unexported: a
   test that imported it would compare the batch with itself.
5. **A test's own fixture is not a registry.** A count of rows the test built is read from the
   fixture (`SAMPLE_VM.entries.length`) or dropped.

## What the pins cost

| Fact | Literal sites |
|---|---|
| Subscription batch (29) | 3 sites in `net/connection.runtime.test.ts`, beside the exact roster in `net/connection.test.ts` |
| Help entries (16) | 5 sites in `main.help.test.ts`, 4 in `ui/helpView.test.ts`, 4 in `ui/helpModel.test.ts` |
| Menu root rows (8) | the same eight-key array written out in five test files, and the numbers 8 and 7 at 15 sites in five |

A build run may add a pin file to its own file list when a measurement proves the need and no
unmerged slice holds the file. That spares the spec author the list and leaves the rest:

- **The edits.** A menu row, a help entry or a subscription moves every site of its row above. An
  overlay whose shell is in `client/index.html` moves the count of static shells in
  `ui/overlayA11yWiring.test.ts`.
- **The serialization.** Two slices that name the same test file never run together, and a run
  that needs a file an unmerged slice holds stops. Every slice that adds a command names
  `ui/contextStack.test.ts`.
- **The drift.** A count in a title or a comment is bumped by hand or goes stale.

This plan does not remove a second cost of the same kind: a test that builds another module's
type by hand (`PointerDeps`, a `Command`, a view's callbacks) stops compiling when that type
changes. A fixture row is not a restated registry, and rule 3 keeps it.

## Shared facts

### Catalog keys

**Product value.** `Object.keys(CATALOG_EN)` in `ui/i18n/catalog.en.ts`, typed by the `MessageId`
and `A11yKey` unions in `ui/i18n/messageIds.ts`. Both catalogs are `satisfies Catalog`, so a key
missing from either is a compile error.

**Owner.** `ui/i18n/catalog.test.ts` › "m24s3/21r-b/21r-b2 CAT-01": the keys equal the sorted hand
roster `EXPECTED_KEYS`, every English value equals its row, and the parameterised keys are exactly
those with sample parameters.

The roster keeps its English values. A slice that adds a string already edits
`ui/i18n/catalog.en.ts`, `ui/i18n/catalog.fr.ts` and `ui/i18n/messageIds.ts`, so the roster row
costs it no new file; the row is where the tester states the string before the catalog holds it.

**Protected:** treated as protected (i18n parity). **Defect to re-create.** Add one key with text
to the union and both catalogs; the owner goes red. Remove one and the owner goes red again. Drop
one key from the French catalog only; `ui/i18n/catalogParity.test.ts` ›
"m24s7 PARITY-01: I18N-26" goes red.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `ui/i18n/catalogParity.test.ts` › "m24s7 PARITY-01: I18N-26" | the parsed unions total `Object.keys(CATALOG_EN).length` | already derived |
| `tactics/strings.test.ts` › "BT11-1-STRINGS-ROSTER" and › "BT10-6-STRINGS-ROSTER" | its hand lists of `tactics.*` keys are in both catalogs, and the first holds that they are the whole namespace | own entity: the tactics module's own keys, edited by the slice that changes that module. Stays |

### The locale registry

**Product value.** The keys of `CATALOGS` in `ui/i18n/resolver.ts`.

**Owner.** `ui/i18n/resolver.test.ts` › "m24s1 RESOLVER-LOCALE": the registry's keys are exactly
`en` and `fr`.

**Protected:** treated as protected (i18n parity). **Defect to re-create.** Register a third
locale; the owner goes red.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `ui/i18n/catalogParity.test.ts` › "m24s7 PLURAL-01" | its plural table's keys equal the registry's | already derived |

### Help entries

**Product value.** `ENTRY_KEYS` in `ui/helpModel.ts`, in list order.

**Owner.** `ui/helpModel.test.ts` › "UIF14.4 ENTRY_KEYS is the sixteen mechanics in the pinned
order": ordered equality with a hand-written list. Its title loses the count.

**Protected:** no. **Defect to re-create.** Remove one key from `ENTRY_KEYS`; the owner goes red.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `ui/helpModel.test.ts` › "UIF14.4 ENTRY_KEYS is the sixteen mechanics in the pinned order" | a `Set` of the keys has 16 | derive: `ENTRY_KEYS.length` |
| `ui/helpModel.test.ts` › "UIF14.4 every entry reads its term and definition" | 16 distinct terms in en and in fr | derive: `ENTRY_KEYS.length` |
| `ui/helpModel.test.ts` › "PURE: a fresh object per call" | a later model still has 16 entries | derive: `ENTRY_KEYS.length` |
| `ui/helpView.test.ts` › "UIF14.4 #help-encyclopedia is the static ul.mr-nav-list" | 16 rows after a repaint | own entity (rule 5): `SAMPLE_VM.entries.length`. The title loses its count |
| `ui/helpView.test.ts` › "UIF14.4 a second render with new terms" | 16 rows | own entity: `SAMPLE_VM.entries.length`. The title loses its count |
| `ui/helpView.test.ts` › "UIF14.5 a detail paint shows ONE [data-context-sheet]" | the list still holds 16 rows | own entity: `SAMPLE_VM.entries.length` |
| `ui/helpView.test.ts` › "UIF14.5 closing the detail hides the sheet" | 16 rows | own entity: `SAMPLE_VM.entries.length` |
| `main.help.test.ts` › "UIF14.1 Select opens How to Play on Introduction" | 16 Encyclopedia rows | derive: `ENTRY_KEYS.length` |
| `main.help.test.ts` › "UIF14.4 on the Encyclopedia ArrowDown walks the sixteen terms" | 16 terms, 16 of them distinct | derive both: `ENTRY_KEYS.length`. The title loses its count |
| `main.help.test.ts` › "UIF14.5 A opens the entry under the cursor" | 16 rows behind the sheet | derive: `ENTRY_KEYS.length` |
| `main.help.test.ts` › "clicking the Select chip opens the same two-tab Help" | 16 rows | derive: `ENTRY_KEYS.length` |
| `ui/screens/helpScreen.test.ts` › "UIF14.1 HELP_LAYOUT is a tabs layout" | the Encyclopedia's items equal `ENTRY_KEYS` | already derived. The title loses its count |

### Subscription batch

**Product value.** The queries `connect()` in `net/connection.ts` passes to the first `subscribe`
call of a build. The array is not exported (rule 4).

**Owner.** `net/connection.test.ts` › "ts-4.4 the subscription batch is exactly the 29 queries
below": the queries a mocked build received in that call, sorted, equal a hand-written list,
sorted. A query added, dropped, doubled or swapped for another changes the sorted list. Its title
loses the count, and so does its assertion that the hand list has 29 members.

**Protected:** privacy. What a client subscribes to is what it is sent. **Defect to re-create.**
Add `SELECT * FROM trade_offer` to the batch; double `zone_def`; drop `my_wallet`; swap `npc` for
`monster_pub`. The owner goes red each time, and on the swap it is the only test that does.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `net/connection.runtime.test.ts` › "the one subscription batch includes the public zone_def table exactly once" | the batch has 29 queries | own entity: `zone_def` once and no `character` query. The count: delete; survivor: the owner. The title loses its count |
| `net/connection.runtime.test.ts` › "the one subscription batch names each of the seven owner-scoped tactical views exactly once" | the batch has 29 queries | own entity: the seven views once each and no private battle table. The count: delete; survivor: the owner. The title loses its count |
| `net/connection.runtime.test.ts` › "the one subscription batch names my_trade_session exactly once" | the batch has 29 queries | own entity: the view once and never the private table. The count: delete; survivor: the owner. The title loses its count |

### Menu root rows

**Product value.** `MENU_ENTRIES` in `ui/menuModel.ts`, in display order.

**Owner.** `ui/menuModel.test.ts` › "UIF15C.1 CTL5-1-ENTRIES": the root keys equal `ROOT_KEYS`, a
hand-written list, in order.

**Protected:** keyboard reachability (the press counts follow the order). **Defect to
re-create.** Swap two entries of `MENU_ENTRIES`; the owner goes red.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `ui/menuModel.test.ts` › "UIF15C.1 CTL5-1-ENTRIES" | the root has 8 rows, twice | delete both; survivor: the same test's equality with `ROOT_KEYS` |
| `ui/menuModel.test.ts` › "UIF16B.1 the root Profile row is an open leaf" | the seven root leaves, written out | derive: `ROOT_KEYS` without `close` |
| `ui/menuModel.test.ts` › "CTL10B-2-MENU-NO-INITIATE" | the table has 7 leaves | derive: `ROOT_KEYS.length - 1` |
| `ui/screens/mainMenuScreen.test.ts`, module scope | its own `ROOT_KEYS`, the eight keys | derive: the keys of `MENU_ENTRIES`. The tests that compare a layout or a label table with it then prove the screen follows the model |
| `ui/screens/mainMenuScreen.test.ts` › "CTL5-2-A-OPENS-CHILD" | 7 distinct targets; a tally of 7 presses, one per pass | the distinctness check: derive (`OTHER_KEYS.length`). The tally: delete; survivor: the owner |
| `ui/screens/mainMenuScreen.test.ts` › "UIF15C.3 every OTHER remembered cursor" | its list of the keys but Close has 7 members | delete (rule 5); survivor: the owner |
| `ui/menuView.test.ts`, module scope | its own `ROOT_KEYS` | derive: the keys of `MENU_ENTRIES` |
| `ui/menuView.test.ts` › "constructing a second view over the same shared markup", › "UIF15C.1 the real root paints exactly eight", › "MV-VIS-03", › "MV-RENDER-REPLACES" and › "MV-A11Y-OPTION-01" | the view painted 8 rows (seven sites) | derive: `ROOT_KEYS.length`. The second title loses its count |
| `main.menu.test.ts`, module scope | its own `ROOT_KEYS` | derive: the keys of `MENU_ENTRIES` |
| `main.menu.test.ts` › "UIF15B.5 every root leaf" | a tally of 7 leaves driven, one per pass | delete; survivor: the owner |
| `ui/reachability.test.ts` › "UIF15C.3 the bound of 7 presses holds" | its own list of the eight keys; the search reaches 7 leaves; a tally of `8 * 17` cells, one per pass | the list derives (the keys of `MENU_ENTRIES`). The 7: derive (the entries of `MENU_ENTRIES` that open a frame). The tally: delete; survivor: the owner. The title keeps its 7, the press bound, and loses its row count |

### Menu accelerators

**Product value.** The keys of `ACCEL_PATHS` in `input/router.ts`.

**Owner.** `input/router.test.ts` › "CTL11A-1-PATHS": `ACCEL_PATHS` equals a hand-written table of
every path. Its title loses the count.

**Protected:** keyboard reachability. **Defect to re-create.** Add an eleventh accelerator path;
the owner goes red.

| Test | Asserts of this fact | Disposition |
|---|---|---|
| `input/router.test.ts` › "CTL11A-1-PATHS" | `ACCEL_PATHS` has 10 keys | delete; survivor: the same test's equality with its path table |
| `input/router.test.ts` › "UIF15C.2 Y is the one-key path" | its list of menu accelerators has 10 members | delete (rule 5); survivor: the owner |
| `ui/reachability.test.ts` › "the hand-written MENU_ACCELS manifest is exactly the menu accelerators" | `MENU_ACCELS` equals the keys of `ACCEL_PATHS`, lists none twice and has 10 | `MENU_ACCELS` derives (the keys of `ACCEL_PATHS`); the equality, the duplicate check and the count: delete; survivor: the owner. Its Controls-path assertions stay. The title loses its count |

## Pins that read source text

Each row is a test of a shared fact that reads source, and why it stays. A source read that no
row names restates no shared fact and is outside this plan: the scans of
`ui/i18n/catalogParity.test.ts` for dynamic, undefined and dead keys, its parse of the unions, the
purity read of `ui/overlayRegistry.test.ts`, and the scan of `client/e2e` in
`ui/reachability.test.ts`.

| Test | Reads | Disposition |
|---|---|---|
| `ui/overlayRegistry.test.ts` › "OR-MANIFEST-COMPLETE BITES" | the names of the `ui/*View.ts` files | stays, re-pointed if the views move. It is the only protection of an accessibility behaviour: a view file outside the registry opens with no accessible name, focus anchor or exclusion, and only a directory listing finds a file that nothing imports |
| `ui/overlayA11yWiring.test.ts`, every test | `client/index.html` and `client/src/styles.css`, loaded as the document the real views run on | not a pin: the files are the fixture, and the assertions are on the DOM and on computed style |

## What this plan leaves alone

- **Per-member tables** (rule 3): the tier lists, the battle-safe and reconnect tables, the frame
  kind of each player frame, the `CONVERTED` adapter map, the root element ids and anchor classes
  of `ui/overlayA11yWiring.test.ts`, the sweep rows of `ui/reachability.test.ts`.
- **A screen's own row.** `ui/screens/helpScreen.test.ts` and `ui/screens/profileScreen.test.ts`
  each assert that the shipped adapter table holds their own screen.
- **Fixture tallies** that restate no registry: a count of runs of a test's own property, or of
  rows that name no product list.
- **Copy asserted where it is rendered or translated:** the French values of
  `ui/i18n/catalogParity.test.ts`, the per-string tests of `ui/i18n/catalog.test.ts`.
- **Floors on what `client/index.html` ships** in `ui/overlayA11yWiring.test.ts`: they follow the
  document, not a registry.
- **The end-to-end specs.** Those under `client/e2e` that write the menu root keys out
  (`client/e2e/ui-chrome.spec.ts` is one) compare them with the live document.
- **Hand-built fixtures of another module's types** ("What the pins cost").

## Slices, in order

Each slice edits tests only, and the tester makes the edit. It takes the dispositions of the
sections its line names, re-creates each section's defect on a scratch copy for the deleted
assertions of a protected behaviour, and shows the named survivor red; someone other than the
tester adjudicates. It makes the title changes the owner paragraphs and rows name, drops the
registry's count from any other title in the files it edits, and rewrites the comments its edits
make false (a note that a list is hand-written, a count in a comment). The slice for a line
deletes that line, and the slice that deletes the last line deletes this file.

6. Subscription batch: `client/src/net/connection.runtime.test.ts`, `client/src/net/connection.test.ts`.
7. Menu root rows and accelerators: `client/src/ui/menuModel.test.ts`, `client/src/ui/screens/mainMenuScreen.test.ts`, `client/src/ui/menuView.test.ts`, `client/src/main.menu.test.ts`, `client/src/ui/reachability.test.ts`, `client/src/input/router.test.ts`.
8. Help entries: `client/src/ui/helpModel.test.ts`, `client/src/ui/helpView.test.ts`, `client/src/main.help.test.ts`, `client/src/ui/screens/helpScreen.test.ts`.

Lines 7 and 8 each edit a `client/src/main.*.test.ts` file; neither runs beside a slice that claims
those files.

A title that loses a count is checked against the open acceptance ledgers before it changes: a
ledger that selects a test by its title would select nothing afterwards.
