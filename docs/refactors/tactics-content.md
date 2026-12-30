# Tactical content: where each field lives, and one place where a test builds a row

The design record for lpw-27 (harness spec `M-local-play.spec.md`). It decides whether the
tactical battle data stays in registries of its own, keyed by the id of the row each entry
describes, or becomes part of that row; and how a test that needs a content row builds one. It
also decides what the encounter rules take, given that a wild encounter is a countdown (sections
1.6, 2.2 and 3.4).
Of it, the skill fixture of section 4.1 is built, and `evolve`, `build_monster` and
`roll_starter` take a species id and its base stats. The decision and what it rules out are in
`docs/DECISIONS.md` ("Tactical content is part of the row it describes"). The slices that build
the rest are in section 5.

Sections 1 to 3 describe the code at commit `26e1e085`, and every count in this file is measured
there, except where a passage names another commit: sections 1.6, 2.2 and 3.4 and lines 3, 4, 8 and
9 of section 5 are measured at `0c0df251`. "Production" is Rust outside
`*_tests.rs` files, outside `tests/` directories and outside `#[cfg(test)]` items, in
`game-core/src`, `server-module/src`, `client-wasm/src` and `sim-harness`. A "struct literal" is
an expression `Type { … }`; a return type, a pattern and the declaration are not counted.

## 1. What exists

### 1.1 The registries

`game-core/content/` holds, beside the rows the game had before tactical battles, four
registries whose every entry is keyed by the id of one of those rows:

| Registry | Entries | Keyed by | Describes | Rust type |
| --- | --- | --- | --- | --- |
| `tactics_skills/` | 15 | `skill_id` | a row of `skills/` (15 rows) | `TacticsSkillDef` |
| `tactics_species/` | 20 | `species_id` | a row of `species/` (20 rows) | `TacticsSpeciesDef` |
| `tactics_items/` | 1 | `item_id` | a row of `items/` (5 rows) that has a `cure_status` | `TacticsItemDef` |
| `tactics_zones/` | 2 | `zone_id` | a row of `zones/` (2 rows) | `TacticsZoneDef` |

`battle_maps/` (8 maps) and `tactics_tuning.ron` are not keyed by another row's id. A battle map
is its own thing with its own id, and the tuning is one record. Neither is part of this
question, and both stay as they are under every alternative.

`tactics::content::build_kits` joins the skill and species registries onto `skills/` and
`species/` and returns one `SpeciesTactics` per species; `validate_tactics_items` and
`validate_tactics_zones` check the other two. Twelve variants of `TacticsContentError` exist to
say that the two sides of a join disagree: an entry appears twice, names a row that is not
loaded, or is absent for a row that is (`DuplicateSkillEntry`, `UnknownSkill`,
`MissingSkillEntry`, and the same three for species, items and zones, where the item pair is
named `NotBattleUsable` and `MissingItemEntry`). `cover` is the function that produces them.

The server parses the four registries once per process (`content_cache.rs`: four statics and
four accessors) and passes them, with six more values, to `validate_tactics_content` in a
`TacticsRegistries` of ten fields, from `sync_content` and from `tactics.rs::load_content`.
`client-wasm` loads two of them (`load_tactics_skills`, `load_tactics_species`) to run the same
join. A load-test build generates 100 extra zones, which have no grass and no encounter table,
and a third loader hook (`load_test_zones::tactics_zones!`, `generated_tactics_zones`) generates
a `tactics_zones` entry for each so that the "absent for a row that is loaded" check passes.

### 1.2 Who reads each tactical field

"Reader" is the production code that reads the value after the join. Every field is also read
by the join or the lints in `tactics/content.rs`.

| Field | Registry | Reader |
| --- | --- | --- |
| `tier` | `tactics_skills/` | `kit_skill` (a kit holds one Light and one Heavy); `SkillTactics.tier` prices the action |
| `range_min` | `tactics_skills/` | `SkillGeometry`, read by `tactics::geometry::target_set` |
| `range_max` | `tactics_skills/` | `SkillGeometry`, read by `target_set` |
| `origin` | `tactics_skills/` | `SkillGeometry`, read by `target_set` |
| `shape` | `tactics_skills/` | `SkillGeometry`, read by `target_set` |
| `radius` | `tactics_skills/` | `SkillGeometry`, read by `target_set` |
| `ff_filter` | `tactics_skills/` | `SkillGeometry`, read by `target_set` |
| `movement` | `tactics_species/` | `UnitKit.class`, read by `tactics::movement` |
| `role` | `tactics_species/` | none: it is copied into `SpeciesTactics.role` and nothing reads it |
| `stance` | `tactics_species/` | `server-module/src/tactics.rs`, the stance a wild unit is given |
| `kit` | `tactics_species/` | `build_kits`: the ids of the species' Light and Heavy skill |
| `signature` | `tactics_species/` | none: the join refuses any value but `None`, and every entry holds `None` |
| `footprint` | `tactics_species/` | none: the join refuses any value but `1`, and every entry holds `1` |
| `range` | `tactics_items/` | none: the engine refuses every item action (`ShellHooks::validate_delegated`) |
| `target_filter` | `tactics_items/` | none, for the same reason |
| `pack_weights` | `tactics_zones/` | `start_wild_tactical`, the size of a wild pack |
| `battle_map_pool` | `tactics_zones/` | `start_wild_tactical`, the map a wild battle is fought on |

The key of each entry (`skill_id`, `species_id`, `item_id`, `zone_id`) is not a tactical field.

### 1.3 Struct literals of each carried content type

The five types a tactical field could join, and the struct literals of each in every tracked
`.rs` file:

| Type | Literals | Production | Test | Test literals inside a function that returns the type | Such functions |
| --- | --- | --- | --- | --- | --- |
| `SkillDef` | 50 | 2 | 48 | 29 | 29 |
| `Species` | 16 | 2 | 14 | 12 | 12 |
| `ItemDef` | 10 | 0 | 10 | 8 | 8 |
| `ZoneDef` | 9 | 1 | 8 | 5 | 5 |
| `EncounterTable` | 13 | 2 | 11 | 4 | 4 |

No type has a constructor, so every literal is outside one. The 98 literals sit in 31 files; 58
functions exist only to build one of these types for the tests around them, and each spells
every field. 88 literals are in `game-core` and 10 in `server-module` (6 of those in its tests);
`client-wasm` and `sim-harness` hold none.

At that commit, 37 of the 48 test literals of `SkillDef` were in files of
`game-core/src/combat/` and `game-core/src/monster/` that the extractions of
`docs/refactors/combat-carried-rules.md` have edited since, and 9 of those were in files they
deleted whole (`combat/ai.rs`, `combat/resolve.rs`, `combat/battle_0hp_tests.rs`).

A test also builds these types from RON text: 39 calls of `parse_skills`, `parse_items`,
`parse_species_parts`, `parse_zones_parts`, `parse_encounters_parts`, `parse_skills_parts` and
`parse_items_parts` in test code, 31 of them in the test module of `game-core/src/content.rs`.
A field that RON must spell breaks those texts as it breaks a literal; a field with a serde
default does not.

### 1.4 Production code that builds a carried struct

| Site | Builds | From | Passes it to |
| --- | --- | --- | --- |
| `tactics/content.rs` `dmg_ref` | `SkillDef` | a `SkillTactics` | `calc_damage`, which reads `power` and `affinity` |
| `tactics/resolve.rs` `skill_def_of` | `SkillDef` | a `SkillTactics` | `calc_damage` |
| `server-module/src/marshal.rs` `species_from_row` | `Species` | a `species_row` row | `game_core::evolve`, which reads `id` and `base_stats` |
| `server-module/src/movement.rs` `join_with_kit` | `Species` | a `species_row` row, with `ability: None` whatever the row holds | `game_core::roll_starter`, which reads `id` and `base_stats` |
| `load_test_zones.rs` `generated_zones` | `ZoneDef` | constants | the zone loader, in a load-test build |
| `server-module/src/marshal.rs` `table_from_encounter_row` | `EncounterTable` | an `encounter` row | `resolve_encounter`, the grass trigger in `movement_tick` |
| `server-module/src/tactics.rs` `start_wild_tactical` | `EncounterTable` | another table, by `..table.clone()` with the rate replaced | `resolve_encounter`, the spawn roll |

Three of the seven build a content struct from a table row. A field a table has no column for
cannot be filled there from the row.

The server reads the same content from two places. A battle reads the embedded registry:
`tactics.rs::content_species` serves the settlement's level-up and reward maths
(`tactics_settle.rs`), and `start_wild_tactical` reads the zone's encounter table and builds
every wild from it. An evolution, the starter grant, training and the battle write-back's XP
maths read `species_row`, and the grass trigger reads the `encounter` table. The two agree
once `sync_content` has run for the build, with one exception: `sync_content` writes an
`encounter` row for every table in the registry and removes none, so a zone whose encounter
table leaves the content keeps its row, the trigger keeps firing there, and
`start_wild_tactical` then refuses each battle because the registry has no table.

### 1.5 The public tables, the wire and the wasm exports today

- `sync_content` builds each content row field by field from the content struct
  (`SpeciesRow { … }`, `SkillRow { … }`, `ItemRow { … }`, `ZoneDefRow { … }`,
  `encounter_rows_from_table`). A struct field with no column is not written: `skill_row` has no
  column for `SkillDef.sets_weather` or `applies_status`, and `item_row` none for
  `essence_affinity` or `essence_amount`.
- `species_row`, `skill_row`, `item_row` and `zone_def` are public. `encounter` is private: no
  client can subscribe to it, the generated bindings declare its two row types
  (`EncounterRow`, `EncounterEntryRow`), and its one reader is the grass trigger. About ten
  server tests seed a row of it to make a grass step roll or not roll an encounter
  (`movement_tests.rs` `bt16_world`, `tactics_tests.rs` `npd_always_firing`).
- No tactical field is in any table. A client gets tactical content from the same compiled
  registries through `client-wasm`. Its 37 `#[wasm_bindgen]` functions include 18 named
  `tactics_*`, which return the engine's own types (`TacticalUnit`, `UnitKit`, `SkillTactics`,
  `BattleMapDef`, `TacticsTuning` and the like), never a registry entry.
- `CONTENT_VERSION` is 29. The `content-version` eval pins it to a hash of every file under
  `game-core/content/`, so an edit to any content file raises it. `sync_content` then runs its
  write phase once: it writes the species, skill, item, shop, encounter, type-chart and
  evolution rows again, a `zone_def` row only where it differs, and re-derives every `monster`
  and `monster_pub` row from the species' base stats. A tactical battle in progress is closed
  at its next load after the publish (`tactics.rs::load` refuses a battle stamped with another
  content version): as fled, with each unit's HP written back, the faint penalty applied and
  no reward paid. Every content edit costs this, once per publish however many rises the
  publish carries.

### 1.6 A wild encounter at `0c0df251`

The server spends an encounter budget step by step (`docs/DECISIONS.md`, "A wild encounter is a
countdown the server spends, not a roll per step"). For the encounter table, this is what replaces
the statements of sections 1.2 to 1.5:

- `EncounterTable` holds `zone_id`, `rates: Vec<KindRate>` (a per-mille rate for each encounter
  kind it lists) and `entries: Vec<EncounterEntry>`. The `encounter` row holds `zone_id`,
  `kind_rates`, a list read by position against `EncounterKind::RATED`, and `entries`.
- Five rules of `game-core` take a whole table:

| Rule | Reads | Production callers |
| --- | --- | --- |
| `encounter_step_cost` | the rate of the kind entered; the level bands of the entries | `movement.rs` `step_cost` and `latest_step_cost`; in `game-core`, `predicted_stop` and `stop_owed` |
| `encounter_reveal` | the rates | `movement.rs` `count_down` and `published_hint` |
| `roll_encounter` | the entries | `resolve_spawn` |
| `resolve_spawn` | the entries | `tactics.rs` `start_wild_prepared`; `resolve_encounter` |
| `resolve_encounter` | the rate of a kind; the entries | none: 25 calls in `grass_encounter_tests.rs` and 2 in `benches/hot_paths.rs` |

- `encounter_step_cost` and `encounter_reveal` take an `Option`, and each returns 0 for `None` and
  for a table with no rates and no entries. `encounter_triggers`, the per-mille gate, is called by
  `resolve_encounter` and by five tests.
- The client prices a step by the same rule. `predicted_stop`, `stop_owed` and `stop_bound` replay
  it over an `EncounterContent`, which borrows every zone's tile map and the embedded encounter
  tables. `client-wasm` exports the three, and `sim-harness/src/bin/parity_vectors.rs` calls them
  to write the native side of the parity vectors.
- Production code builds an `EncounterTable` at one site, `marshal.rs` `table_from_encounter_row`,
  for `movement.rs` `zone_encounter_table`. A zone with no row gives `None`; so does a zone whose
  row is malformed (more rates than there are kinds, or a level that `Level::new` refuses), which
  is logged as `encounter_table_error`.
- The wild start is `start_wild_prepared`. It reads the zone's `TacticsZoneDef` and passes
  `resolve_spawn` the registry's table; it builds none. `start_wild_tactical` is a test's way in.

## 2. The alternatives

- **A — fixtures, then the fold.** First, each carried struct that is to gain a field gets one
  function that builds a row for a test, and every test literal of that struct becomes a call of
  it, so that a new field is an edit to that function. Then the tactical fields move onto the row
  they describe: a skill's tier and geometry onto `SkillDef`, a species' battler levers and kit
  onto `Species`, an item's reach onto `ItemDef`, and a zone's pack weights and map pool onto
  `ZoneDef` or the encounter table (section 2.1). The four registries, their types' id keys,
  their loaders and caches go, and so do the checks that the two sides of a join agree, except
  the item pair: an item's reach is present exactly when its `cure_status` is, and that stays a
  check. RON must spell the tactical fields of a skill, a species and a zone, so a row without
  them does not parse. The production sites that build a struct from a table row cannot fill a
  field the table has no column for. The rules they call read one or two values of the struct
  (section 1.4), so those rules take the values and the sites pass them from the row as they
  do today; no reducer changes which data it reads, and no placeholder is written.
- **B — a test-only `Default`, the registries kept.** Each carried struct gets an
  `impl Default` compiled for tests, and a test literal is written `Type { id: 7,
  ..Default::default() }`. The registries, the join and its checks stay as section 1 describes.
  A `#[cfg(test)]` item of `game-core` is not visible to the tests of `server-module`, so the 6
  literals there stay as they are, or the `Default` is compiled into every build, or it sits
  behind a cargo feature those test builds enable. `Affinity`, `StatBlock` and `Level` have no
  `Default`.
- **C — the registries as they are.** Nothing changes in the code. `docs/DECISIONS.md` would
  record a reason for the registries that is about the product, its platform, its players, its
  running cost or law. None is on record (section 3.1).

### 2.1 Under A, where a zone's two fields go

`pack_weights` and `battle_map_pool` have one reader, `start_wild_tactical`, which reads the
zone's encounter table from the same embedded registry in the same call.

- **Z0 — the encounter row, with new columns.** Both fields join `EncounterTable`, and the
  `encounter` table gains a column for each at the second schema consolidation (lpw-33) so that
  `table_from_encounter_row` can fill them. Until then `tactics_zones/` stays. The grass trigger,
  the one reader of the table, reads neither field.
- **Z1 — `ZoneDef`.** Both fields join `ZoneDef`. No table changes: `zone_def` gets no column,
  and nothing builds a `ZoneDef` from a row. Every zone carries the two fields, as every zone has
  a `tactics_zones` entry today, whether or not it has an encounter table, and `generated_zones`
  copies zone 0's for each load-test zone. `ZoneDef` is the struct the public `zone_def` table
  mirrors, while the rest of a zone's spawn data sits in the private `encounter` table.
- **Z2 — `EncounterTable`, read from the registry.** Both fields join `EncounterTable`. The grass
  trigger reads the encounter table from the embedded registry, as `start_wild_tactical` does, so
  one source decides whether an encounter fires and what it holds, and the stale row of section
  1.4 stops mattering; `table_from_encounter_row` goes; nothing reads the `encounter` table, and
  that consolidation removes it, which changes the generated bindings and both schema baselines.
  A zone with
  no wild encounters carries neither field, so the load-test hook goes too. The tests of
  section 1.5 cannot seed a row under Z2: the tick needs a parameter through which it is handed
  its table, or each test a timestamp whose roll fires on zone 0's shipped rate.
  `tactics.rs::content()` does not run `validate_encounters`, and it answers "this zone has no
  table" and "the content failed to load" with the same error type.
- **Z3 — `EncounterTable`, with the server's reader and its table as they are.** Both fields join
  `EncounterTable`, as in Z2, and the load-test hook goes. The server keeps reading the private
  `encounter` row for a step. No rule reads a whole encounter table, so each takes what it reads
  (section 2.2), and the server builds no `EncounterTable` from the row. The `encounter` table
  keeps its three columns and its one reader; no schema, binding or baseline changes, now or at
  the consolidation, and every test keeps the row it seeds. The countdown and the start keep
  reading two sources, and the stale row of section 1.4 stays until `sync_content` removes such
  rows.

### 2.2 Under Z3, what the encounter rules take

Three questions, each with the alternatives that were scored. The three shapes of the first were
written out and compiled for `game-core`, `server-module`, `client-wasm` and `sim-harness`.

**What `encounter_step_cost`, `encounter_reveal`, `resolve_spawn` and `roll_encounter` take.**

- **S — slices.** Each rule takes the slices it reads: `encounter_step_cost` the rates and the
  entries, `encounter_reveal` the rates, `resolve_spawn` and `roll_encounter` the entries. The
  `Option` goes: a zone with no table is two empty slices. The server holds the two lists it reads
  from a row in a private struct.
- **V — a borrowed view.** `game-core` gains a `Copy` struct that borrows a table's rates and
  entries. All four rules take it, `EncounterTable` lends one, and the server's private struct
  lends one too.
- **N — a struct inside the table.** `EncounterTable` holds its rates and entries in an owned
  struct, the rules take an `Option` of a reference to that struct, and the server builds one from
  the row. The RON of `encounters/` nests in the same way, because the RON parser refuses a
  flattened struct.

**What becomes of `resolve_encounter`, its bench and its budget line.**

- **K** keeps the three, with the parameters the first answer gives the rule.
- **R0** removes the rule and `encounter_triggers`, with the bench and its budget line.
- **R1** removes both rules, and the bench and the budget line measure `resolve_spawn`.
- **R2** removes both rules, and the bench and the budget line measure `encounter_step_cost`.

**What `fixtures::encounter_table` takes.**

- **F1** `(zone_id, rates, entries)`, the three fields the struct has at `0c0df251`.
- **F2** `(zone_id)`, with every other field filled and written over where a test needs it.
- **F3** `(zone_id, grass_rate, entries)`, with another list of rates written over.

## 3. The judge's scores

A `judge` scored the alternatives from sections 1 and 2 and the code, without sections 4 to 6
and without being told which the author preferred. The rubric was set before the first
scoring. Five
criteria, each scored 0 to 10 and weighted, total 100:

1. **Authoring a row** (weight 2.5). How many places an author edits to add or retune a skill, a
   species, an item or a zone, and what a mistake costs: where it is refused and how the refusal
   names it.
2. **What the rule layer carries** (weight 2). Code and types that exist to connect data to
   itself; states the types allow that the content forbids.
3. **Risk to a running world** (weight 2). Schema, wire format, generated bindings, what a
   database that holds players goes through at the publish, and whether the client and the
   server can come to compute different answers.
4. **The road there** (weight 1.5). How long the code sits in a half-state, whether each step
   leaves `master` coherent and can be reverted alone. The effort of editing tests is not scored
   (`standards/decisions.md`); whether a behaviour can still be checked at all is.
5. **The next tactical field** (weight 2). What the weather wave, a signature skill, a footprint
   above 1 and the item rule each cost under the alternative, in the product code and in every
   place that builds a row.

Ties within 3 points are broken by criterion 3, then by the fewer slices. Neither result of
sections 3.1 and 3.2 is within 3 points.

The judge scored twice. The first scoring had A, B and C, and Z0, Z1 and Z2. A `reviewer` and a
`red-team` then read a design built on its result (A with Z2, and reducers reading species from
the registry) and found the facts that sections 1.5 and 2.1 now state about Z2, that a
content-version rise closes battles in progress, and that reading species from the registry
would have opened a window in which an evolution and a training session disagree. Z3 and the
"rules take the values they read" form of A came out of those findings. The judge checked the
new facts against the code and scored again; the tables are the second scoring.

### 3.1 Sidecars or the fold

| Criterion | Weight | A | B | C |
| --- | --- | --- | --- | --- |
| 1. Authoring a row | 2.5 | 9 | 6 | 6 |
| 2. What the rule layer carries | 2 | 9 | 3 | 4 |
| 3. Risk to a running world | 2 | 8 | 10 | 10 |
| 4. The road there | 1.5 | 6 | 9 | 10 |
| 5. The next tactical field | 2 | 8 | 6 | 6 |
| Total | | 81.5 | 66.5 | 70 |

- **A (81.5, first).** A skill or a species is authored in one row. A missing field is a parse
  error that names the file. The four id keys, `TacticsZoneDef`, the join's "two sides
  disagree" variants, `cover`, four fields of the registry struct, four cache statics and a
  load-test hook go, and no reducer changes what it reads. Its cost to a running world is that
  of any content edit: a reseed with the same values and the close of battles in progress
  (section 1.5), once per publish. It loses
  points for the item check that stays, the two dormant species levers, and the several slices
  on the way. In the first scoring A had 79.5, with criterion 2 at 8.
- **B (66.5).** It has no effect on the product. A `Default` compiled into every build allows a
  content row that cannot exist (`id` 0, an empty name); behind a feature it adds cargo
  machinery; either way the next tactical field still goes to a registry of its own.
- **C (70).** It costs and risks nothing, and every tactical change keeps paying for the join:
  two files per row, the join and its copy, and a client that loads two more registries.

The judge looked for a reason for C that is about the product, its platform, its players, its
running cost or law, and found none. The one reason in the entry that was not about tests is
the `encounter` round trip, which is Z0's cost and no other alternative's. Keeping secret data
from public data does not apply: the tactical data already ships to the client inside the wasm
module. Running cost and wasm size differ negligibly. The close of battles in progress is the
cost of any content edit, not of the fold.

**What would overturn it.** A would lose to C if the fold put placeholder tactical values into
a `Species` or a `SkillDef` that production code builds (section 4.4 leaves none), or if its
content edits could not share one publish in a world whose players hold ranked battles. A would
also lose to a product reason for separate registries, such as tactical data that ships apart
from the rows it describes.

### 3.2 Where a zone's two fields go

| Criterion | Weight | Z0 | Z1 | Z2 | Z3 |
| --- | --- | --- | --- | --- | --- |
| 1. Authoring a row | 2.5 | 5 | 7 | 9 | 9 |
| 2. What the rule layer carries | 2 | 3 | 6 | 8 | 8 |
| 3. Risk to a running world | 2 | 5 | 9 | 7 | 9 |
| 4. The road there | 1.5 | 3 | 9 | 7 | 9 |
| 5. The next tactical field | 2 | 2 | 8 | 8 | 8 |
| Total | | 37 | 77 | 79 | 86 |

- **Z0 (37).** `tactics_zones/` stays until the consolidation, every later zone field needs a
  column that
  only a consolidation can add, and it adds marshaling in both directions.
- **Z1 (77).** No schema change, in one slice. Every zone, a town with no wild encounters
  included, authors a pack and a map pool that nothing reads there; the fields sit beside a
  public table's struct; the load-test hook survives in another form.
- **Z2 (79).** One source for the trigger and the start, and the stale row stops mattering. It
  needs a parameter on the tick so that the tick can be checked at all, an error type that tells
  "no table" from "the content failed to load", and `validate_encounters` in `content()`; it
  changes what the busiest reducer reads; and the table sits dead until the consolidation. In
  the first
  scoring, without those facts, Z2 had 83 and came first.
- **Z3 (86, first).** The same row to author as Z2: a zone with no encounters carries nothing,
  and the load-test hook goes. The rules take the values they read, so no `EncounterTable` is
  built from a row. Nothing changes in the schema, the bindings, what a reducer reads or what a
  test can check, and it waits on nothing. Against it: two copies of the truth remain, and the
  stale row stays until `sync_content` removes such rows.

**What would overturn it.** Z1 would come first if a battle that is not a wild encounter needed
a map pool for a zone with no encounter table; the game design names none. Z2 would need a
fault a player sees from the two copies that no change to `sync_content` can close.

### 3.3 The judge's checks of sections 1 and 2

The judge checked the counts of 1.1, all of 1.2, the per-type counts of 1.3 by its own search,
every row of 1.4 and every bullet of 1.5 against the sources, and then the new facts. The
sections above state what it corrected or added: 58 functions (not 55) build a carried type for
tests; a content-version rise also re-derives every monster row, and closes a battle at its
next load after the publish and not at the publish; the item check survives the fold;
`StatBlock` has no `Default`; the entry under review recorded no product reason; Z1 puts spawn
data on the struct a public table mirrors; under Z3 the conversion of a row's entries stays
fallible (`Level::new`), so the tick keeps its `encounter_table_error` path.

### 3.4 The encounter rules

A `judge` that wrote none of the shapes scored them from the sketches and the code, without being
told which the author preferred. The rubrics were set before the scoring, each criterion from 0 to
10 and each table out of 100. Between shapes within 3 points of each other, criterion 3 of the
first table decides, then the fewer types.

| Criterion | Weight | S | V | N |
| --- | --- | --- | --- | --- |
| 1. The client and the server price a step by one rule | 2.5 | 8 | 9 | 9 |
| 2. What the rule layer carries | 2.5 | 8 | 5 | 6 |
| 3. Risk to a running world | 2 | 10 | 10 | 6 |
| 4. The next field | 2 | 7 | 8 | 7 |
| 5. The road there | 1 | 9 | 9 | 6 |
| Total | | 83 | 80 | 69.5 |

- **S (83, first).** Each signature names what its rule reads. A caller could pair one zone's rates
  with another's entries, and `encounter_step_cost` goes from eight parameters to nine. It is 3
  points ahead of V, which is a tie. They are equal on criterion 3, and S adds one type where V
  adds two.
- **V (80).** It keeps the two lists together. Three of its four rules take a half they never read,
  and the view and the server's struct hold the same two fields.
- **N (69.5).** One owned type serves both sides, but the content files change, so `CONTENT_VERSION`
  rises and battles in progress close at the publish. "No encounters" has two spellings, `None`
  and an empty struct. Line 8's two fields would sit outside the struct for no reason but that the
  row cannot fill them.

| Criterion | Weight | K | R0 | R1 | R2 |
| --- | --- | --- | --- | --- | --- |
| a. What the rule layer carries that nothing ships | 4 | 2 | 9 | 9 | 9 |
| b. The budget guards a path the game runs | 3 | 3 | 1 | 5 | 9 |
| c. Every behaviour the game has stays checked | 3 | 10 | 9 | 9 | 9 |
| Total | | 47 | 66 | 78 | 90 |

- **R2 (90, first).** `encounter_step_cost` runs for each accepted input on the server that is not
  a warp, and for each pending input of each replay on the client. A trial bench over the code of
  `0c0df251`, run once with shape S applied, measured 218 ns for a step onto grass and 12 ns for
  `resolve_spawn`.
- **R1 (78)** guards a path that runs once for each wild, when a battle starts. **R0 (66)** leaves
  no encounter path in the budget. **K (47)** keeps, and budgets, the roll per step that the
  countdown's entry rules out.
- Of the 14 tests that call `resolve_encounter`, six assert the same values of `resolve_spawn`
  (tried: they pass). The other eight assert the gate. The tests of `encounter_step_cost` hold each
  fact of five of them that the game still has. Two more hold facts those tests do not: that grass
  is free where sand alone is rated, and what each kind costs where grass and water are rated and
  sand is not. They are written again as cases of `encounter_step_cost`. The last,
  `resolve_encounter_at_rate_1000_is_resolve_spawn`, also asserts something no test that stays
  does: that `resolve_spawn` gives a wild at every seed and every level a band holds. That half
  stays.

| Criterion | Weight | F1 | F2 | F3 |
| --- | --- | --- | --- | --- |
| a. A new field is one edit | 4 | 10 | 10 | 10 |
| b. A test's own values are visible at its call | 3 | 10 | 7 | 8 |
| c. No hidden value decides a test's result | 3 | 9 | 5 | 7 |
| Total | | 97 | 76 | 85 |

- **F1 (97, first).** Every call states its rates and its entries. **F3 (85)** is shorter for a
  table that rates Grass alone, and hides that the number is Grass's. **F2 (76)** lets a test that
  forgot its rates or its entries pass on the ones the fixture filled in.

The judge also ruled that the removal is a slice of its own, before the signatures change: it
deletes tests and changes the list of budgeted paths, which a change of interface may not, and
each can then be reverted alone.

**What would overturn it.** V would come first if `encounter_step_cost` had to read a third thing
that both the client and the server hold for each zone. `resolve_encounter` would come back only
with a feature that rolls once for an event, and R1 would beat R2 only if a profile showed
`resolve_spawn` on a path that runs each tick. F2 would need many tests that read neither a rate
nor an entry.

## 4. The chosen design

A, with Z3, S, R2 and F1. The tactical fields become part of the rows they describe, a wild
battle's pack weights and map pool become part of the zone's encounter table, and a rule that
reads one or two values of a content struct takes those values.

### 4.1 One place where a test builds a row

`game-core/src/fixtures.rs` holds one function for each carried struct that gains a field. It
is compiled for `game-core`'s own tests and for a crate that enables `game-core`'s `fixtures`
feature, which `server-module` does in its `[dev-dependencies]` and no crate does in
`[dependencies]`. No production code calls it, and a release build does not contain it: every
release recipe builds one package without its test targets, and under `resolver = "2"` a
dev-dependency's feature does not reach that build.

| Function | Returns | The caller chooses |
| --- | --- | --- |
| `fixtures::skill(id, affinity, power, accuracy)` | `SkillDef` | identity and the three values the damage and accuracy rules read |
| `fixtures::species(id, affinity, base_stats)` | `Species` | identity, type and base stats |
| `fixtures::item(id)` | `ItemDef` | identity |
| `fixtures::encounter_table(zone_id, rates, entries)` | `EncounterTable` | the three fields the struct has at `0c0df251`: `rates` is a `Vec<KindRate>` and `entries` a `Vec<EncounterEntry>` |

Each function fills every other field with a value that the checks of its own row accept, and
its doc comment spells them. A value that names a row of another registry (a kit's two skill
ids, a map pool) is the test's to set when it joins the two. A test that needs another value
writes it over the fixture with struct-update syntax:
`SkillDef { applies_status: Some(StatusKind::Burn), ..fixtures::skill(1, Affinity::Fire, 40, 100) }`.
A new field on a carried struct is then an edit to one function, and a test that asserts on the
field sets it. `ZoneDef` gains no field and gets no fixture.

One test keeps its literal: `zone_0_shipped_encounter_table_is_frozen_wr261204r_4` in
`game-core/src/world.rs` compares zone 0's shipped table with a frozen one, and a value the fixture
filled in would not be zone 0's. A field added to `EncounterTable` stops it compiling, and its new
value is written there by hand.

The 58 per-file functions of section 1.3 either call the fixture or go. The RON texts of
section 1.3 are not helped by a fixture: each fold line edits the texts of its own type once.

Not chosen: building a server test's row from a shipped row with struct-update syntax, which
needs no feature. The test would then hold whatever the shipped row holds in every field it
does not name, and a content retune could change its result.

### 4.2 The home of each tactical field

| Field | Home | RON |
| --- | --- | --- |
| `tier` | `SkillDef.tactics.tier` | required |
| `range_min` | `SkillDef.tactics.range_min` | required |
| `range_max` | `SkillDef.tactics.range_max` | required |
| `origin` | `SkillDef.tactics.origin` | required |
| `shape` | `SkillDef.tactics.shape` | required |
| `radius` | `SkillDef.tactics.radius` | required |
| `ff_filter` | `SkillDef.tactics.ff_filter` | required |
| `movement` | `Species.tactics.movement` | required |
| `role` | `Species.tactics.role` | required |
| `stance` | `Species.tactics.stance` | required |
| `kit` | `Species.tactics.kit` | required |
| `signature` | `Species.tactics.signature` | required |
| `footprint` | `Species.tactics.footprint` | required |
| `range` | `ItemDef.battle_use.range` | absent for an item with no `cure_status` |
| `target_filter` | `ItemDef.battle_use.target_filter` | absent for an item with no `cure_status` |
| `pack_weights` | `EncounterTable.pack_weights` | required |
| `battle_map_pool` | `EncounterTable.battle_map_pool` | required |

- `SkillDef.tactics` is a `TacticsSkillDef` and `Species.tactics` a `TacticsSpeciesDef`: the
  types the registries hold today, without the id key. Each keeps `deny_unknown_fields`, so a
  misspelt lever is a parse error that names the file. A skills row reads
  `(id: 2, name: "Fire Fang", affinity: Fire, power: 70, accuracy: 95, pp: 15, tactics: (tier: Heavy, range_min: 1, range_max: 1, origin: TargetUnit, shape: Single, radius: 0, ff_filter: Enemies))`.
- `ItemDef.battle_use` is an `Option<TacticsItemDef>` with a serde default of `None`; RON spells
  a present one `battle_use: Some((range: 1, target_filter: Ally))`. `validate_tactics_items`
  keeps one rule and its two variants: an item has a `battle_use` exactly when it has a
  `cure_status` (`NotBattleUsable`, `MissingItemEntry`).
- Every field moves with the value it holds. The fold is a move: it deletes no field and no
  check, so `signature` and `footprint` keep the one value the join admits and `DormantLever`
  stays. Whether a field nothing reads (`role`, `signature`, `footprint`, `range`,
  `target_filter`) should exist before its rule does is another question, and section 4.5
  leaves it open.
- `EncounterTable` gains the two fields directly. The `encounter` row keeps its three columns,
  and `encounter_rows_from_table` goes on writing the zone, a rate for each encounter kind and the
  entries.
- `SkillTactics`, `UnitKit` and `SpeciesTactics` keep their fields. They are the engine's view
  of a skill and a battler, and `client-wasm` serialises them. `build_kits(species, skills)`
  still returns one `SpeciesTactics` per species, in the order of `species/` where it follows
  `tactics_species/` today (every reader looks a kit up by species id). It still refuses a kit
  whose skill is not loaded or has the wrong tier (`KitTier`), which is a reference between two
  rows and not a join of two halves of one.

### 4.3 What the fold changes

| Surface | Change |
| --- | --- |
| `CONTENT_VERSION` | Rises by one in each of lines 5 to 8, the four that edit `game-core/content/`: from 32, its value at `0c0df251`, to 36 if nothing else raises it between. Each regenerates `evals/baselines/content-hash.json`. Lines 3, 4 and 9 do not touch it. |
| A database that holds players | At a publish that carries a rise, the owner's `sync_content` runs its write phase once and every tactical battle in progress is closed at its next load (section 1.5). Every value the sync writes equals the value it replaces: no fold line changes a field a table holds, a base stat, or a value the engine reads. A publish that carries all four rises costs this once; a world that holds players takes lines 5 to 8 in one publish. |
| `species_row` | No column added, removed or re-typed. |
| `skill_row` | No column added, removed or re-typed. |
| `item_row` | No column added, removed or re-typed. `cure_status` stays a field of `ItemDef` and a column. |
| `zone_def` | No column added, removed or re-typed. `ZoneDef` does not change. |
| `encounter` | No column added, removed or re-typed. It keeps its reader. The second schema consolidation takes no change to it from this design, so the spec's clause that it takes the fold's `encounter` change has nothing to take. |
| Generated bindings, `PROTOCOL_VERSION`, `MIN_CLIENT_PROTOCOL`, the schema baselines | Unchanged. No table, view, reducer or `SpacetimeType` changes. |
| `client-wasm` exports | None of the 50 at `0c0df251` changes its name, its arguments or the shape of its result. `load_tactics_content` calls `build_kits(&species, &skills)` and stops loading two registries. The module's bytes change with the content it embeds. |
| `game-core` rules | `encounter_step_cost` takes `rates: &[KindRate]` and `entries: &[EncounterEntry]` where it takes an `Option<&EncounterTable>`; `encounter_reveal` takes the rates; `resolve_spawn` and `roll_encounter` take the entries. Each returns what it returns today for the same values, and two empty slices return what `None` does. `predicted_stop`, `stop_owed` and `stop_bound` keep their signatures and `EncounterContent` its fields: it gains one method, `rates_and_entries(zone_id)`, which gives a zone's two lists, both empty for a zone with no table, and `predicted_stop` and `stop_owed` price a step through it. The rate of a kind is looked up in one function over a slice, `rate_of` in `taming/types.rs`, which `EncounterTable::rate_of` calls; it is public at that path and not re-exported, so that a server test reads the rate of a kind from a row's list by the same lookup. `resolve_encounter` and `encounter_triggers` go. |
| `game-core` performance budget | `encounter_step_cost` takes the place of `resolve_encounter` among the seven budgeted paths. |
| `game-core` content API | `build_kits` takes two slices. `TacticsRegistries` holds `species`, `skills`, `items`, `encounters`, `battle_maps` and `tuning`. `load_tactics_skills`, `load_tactics_species`, `load_tactics_items`, `load_tactics_zones`, `TacticsZoneDef`, `cover` and ten variants of `TacticsContentError` go: the nine "two sides disagree" variants for skills, species and zones, and `DuplicateItemEntry`. |
| `game-core/build.rs` | Its registry list goes from eighteen directories to fourteen, one in each of lines 5 to 8. |
| `server-module/src/content_cache.rs` | The four statics and four accessors of section 1.1 go, one pair in each of lines 5 to 8. |
| `load_test_zones` | `tactics_zones!` and `generated_tactics_zones` go; a load-test zone has no encounter table and needs nothing. |

### 4.4 Production code that builds a carried struct, after the fold

| Site | After |
| --- | --- |
| `dmg_ref`, `skill_def_of` | Each fills `tactics` from the `SkillTactics` it is given, which holds the tier and the geometry. No tactical value is invented; the name, the `pp` and the weather they leave empty today stay empty. |
| `generated_zones` | Unchanged: `ZoneDef` gains no field. |
| `table_from_encounter_row` | Replaced by `zone_encounters_from_row`, which returns a `ZoneEncounters`: a struct private to `server-module` that holds the row's `rates` and `entries`. It refuses what `table_from_encounter_row` refuses, and reads the row whole, so a malformed row still costs nothing and reveals nothing. `zone_encounter_table` becomes `zone_encounters` and returns a `ZoneEncounters`, the empty one for a zone with no row or a malformed one; `step_cost`, `latest_step_cost`, `published_hint` and `count_down` pass its lists to the rules. |
| `start_wild_prepared` | It builds no table at `0c0df251`. It passes `resolve_spawn` the registry table's entries. From line 8 it reads the pack weights and the map pool from that table where it reads a `TacticsZoneDef` today; `TacticsContent.zones` and `TacticsContent::zone` go. |

`rebuild_recruited` keeps taking a `&Species`: its callers hold a registry row, and it passes
`build_monster` the row's id and base stats.

`calc_damage` keeps taking a `&SkillDef`. Narrowing it to the two values it reads would remove
`skill_def_of` and the literal in `dmg_ref`, at the price of a new signature for a rule the
client and the server share and of 29 call sites, most of them in tests. The fold does not need
it, so this design does not ask for it.

### 4.5 What this design leaves as it is

- **Two sources for a wild encounter.** The countdown reads the `encounter` row and the start
  reads the registry, and `sync_content` removes no `encounter` row (section 1.4). Removing the
  rows of zones that have left the content, as `sync_content` does for `zone_def`, closes the
  fault under this design. It is a tracked follow-up and no part of the fold.
- **Fields nothing reads.** `role`, `signature`, `footprint`, `range` and `target_filter` move
  as they are. The game design gives each a rule or a place in the HUD that is not built.
- **The decision of where a reducer reads content.** Evolution, the starter grant, training and
  the write-back read `species_row`; battles read the registry. This design changes neither.

## 5. The slices that build it

Each line is one slice and merges alone. Line 9 is a removal and every other line a refactor:
nothing a player or a caller of a reducer can observe changes, and `standards/testing-tdd.md`
("Behavior-preserving changes") is its proof. Line 4 moves test scaffolding, which is a tester's
edit. Lines 5 to 8 are the fold. Each of them starts with a characterization test, written by a
tester before the first production edit, that holds as literals the values the engine reads from
the shipped content (the 20 kits, looked up by species id, for lines 5 and 6; the item entry for
line 7; the two zones' pack weights and pools for line 8); it stays green through the move. The
slice for a line deletes that line and brings `ARCHITECTURE.md` and the decision entry's last
sentence in line with what it leaves; line 8 deletes this file.

| Line | After | Kind |
| --- | --- | --- |
| 9 | nothing | removal |
| 3 | line 9 | refactor |
| 4 | line 3 | refactor |
| 5 | line 4 | refactor |
| 6 | line 5 | refactor |
| 7 | line 6 | refactor |
| 8 | line 7 | refactor |

A line keeps its number when another is deleted, and the table gives the order: line 9 comes first.
Each line edits files the next one edits (`game-core/src/taming/rules.rs`, `world.rs`,
`grass_encounter_tests.rs`, `server-module/src/marshal.rs` and its tests, `movement.rs`,
`tactics.rs` and its tests, `game-core/benches/hot_paths.rs`, `game-core/tests/pt_d3_tuning.rs`;
then `CONTENT_VERSION`, `build.rs`, `tactics/content.rs`, `load_test_zones_tests.rs` and the two
`TacticsRegistries` call sites), so the table orders them one after another.

9. **The roll per step goes.** `resolve_encounter` and `encounter_triggers` leave
   `game-core/src/taming/rules.rs` and the re-exports in `taming/mod.rs` and
   `game-core/src/lib.rs`. The comments of `resolve_spawn` and `encounter_sub_rolls` there, which
   name the trigger's roll as `resolve_encounter`'s, are brought in line. `encounter_sub_rolls`
   goes on drawing the trigger roll first, and `resolve_spawn` goes on discarding it: without that
   draw every seed would give another wild, which
   `the_spawn_roll_seed_mix_pins_the_wild_species_and_levels_of_known_encounters_mutw3` in
   `server-module/src/tactics_tests.rs` pins. In `grass_encounter_tests.rs`, of the 14 tests that
   call `resolve_encounter`, six call `resolve_spawn` with the same asserted values and are renamed
   for it; `resolve_encounter_reads_the_sand_rate_only_for_sand_wr261204r_2` and
   `resolve_encounter_unlisted_sand_is_none_beside_rated_kinds_wr261204r_2` become cases in
   `taming/rules_countdown_tests.rs` that price a step onto grass, sand and water under their
   rates; five go; and `resolve_encounter_at_rate_1000_is_resolve_spawn` keeps its half about
   `resolve_spawn` (section 3.4). The five tests of `encounter_triggers` in `taming/rules_tests.rs`
   go. In `game-core/benches/`, `hot_paths.rs`, `budgets.rs` and the `EXPECTED_IDS` of
   `budget_check_tests.rs` name `encounter_step_cost` in place of `resolve_encounter`; the bench
   prices a step onto grass, asserts once that it costs something, and its ceiling comes from a
   measurement the slice makes. The text there that counts six of the paths of the observability
   plan (`budgets.rs`, and a comment and a message in `budget_check_tests.rs`) is brought in line,
   as are the comments that name the removed rules in `grass_encounter_tests.rs`, `rules_tests.rs`,
   `movement_tests.rs` and `tactics_tests.rs`.
3. **The encounter rules take the rates and entries they read.** The signatures of section 4.3, in
   `taming/rules.rs`, `taming/types.rs` and `world.rs`, and the server's side of section 4.4. At
   `0c0df251` the four rules have 45 call sites in 9 files: `encounter_step_cost` 11,
   `encounter_reveal` 11, `resolve_spawn` 6 and `roll_encounter` 17. Five are the server's:
   `step_cost`, `latest_step_cost`, `published_hint` and `count_down` in `movement.rs`, and
   `start_wild_prepared` in `tactics.rs`. Line 9 removes the call in `resolve_encounter`, changes
   those of the tests it edits and adds the bench's in `hot_paths.rs`. A test that passes `None`
   passes empty lists; `reveal_of_no_table_is_zero_wr261204_l3` in `world.rs` then repeats the
   first assertion of `reveal_of_a_table_without_a_positive_rate_is_zero_wr261204_l3` and goes.
   `table_from_encounter_row` has 8 call sites, 7 of them in tests (6 in `marshal_tests.rs`, 1 in
   `movement_tests.rs`); the three assertions in `marshal_tests.rs` that read the zone id back from
   its result go, since a `ZoneEncounters` has none. After this line no production code holds an
   `EncounterTable` literal. The text that describes the replaced functions is brought in line:
   `ARCHITECTURE.md`, the comment above `table_from_encounter_row` in `marshal.rs`, and the
   comments in `movement.rs` that name it or a zone's encounter table.
4. **A test builds a species, an item and an encounter table in one place.** Adds
   `fixtures::species`, `fixtures::item` and `fixtures::encounter_table` to
   `game-core/src/fixtures.rs`. The test literals of `Species` and `ItemDef` become calls of them.
   At `0c0df251` there are 7 of `Species` in 5 files (`content.rs`, `combat/ability_tests.rs`,
   `tactics/content_tests.rs`, `tactics/recruit_tests.rs`, `taming/rules_tests.rs`) and 10 of
   `ItemDef` in 4 files (`content.rs`, `monster/rolls_tests.rs`, `tactics/content_tests.rs` and the
   server's `raising_tests.rs`). Of the 24 test literals of `EncounterTable` there, in 7 files,
   lines 9 and 3 leave 17 in 6 files (`content.rs`, `world.rs`, `grass_encounter_tests.rs`,
   `taming/rules_tests.rs`, `taming/rules_countdown_tests.rs` and the server's `marshal_tests.rs`),
   since a test of a rule then passes lists; 16 of them become calls, and the frozen table of
   section 4.1 stays a literal.
5. **A skill's tier and geometry join its row.** `SkillDef.tactics`; the 15 entries of
   `tactics_skills/` move into the two files of `skills/`; `TacticsSkillDef` loses `skill_id`;
   `build_kits` loses its `tactics_skills` argument and `TacticsRegistries` its field;
   `load_tactics_skills`, `DuplicateSkillEntry`, `UnknownSkill`, `MissingSkillEntry`,
   `cached_tactics_skills` and `client-wasm`'s load of the registry go; `dmg_ref` and
   `skill_def_of` fill `tactics`. Callers outside `game-core/src/tactics/`:
   `client-wasm/src/lib.rs` and its `tactics_tests.rs`, `game-core/benches/hot_paths.rs`,
   `game-core/tests/tactics_pacing.rs`, `server-module/src/content.rs`, `content_cache.rs` with
   its tests, `tactics.rs`, `tactics_tests.rs` and `tactics_settle_tests.rs`, the re-exports in
   `game-core/src/lib.rs` and `tactics/mod.rs`, and `game-core/src/load_test_zones_tests.rs`,
   whose `TacticsRegistries` literal compiles only with the `load_test_zones` feature, which
   `just ci` builds. The RON texts of skills in tests gain the block. The comments that cite
   `tactics_skills/000-core.ron` by line (`client/src/tactics/wasm.test.ts`,
   `queueStrip.test.ts`) and the header of `skills/000-core.ron` are brought in line.
   `CONTENT_VERSION` rises.
6. **A species' battler levers and kit join its row.** `Species.tactics`; the 20
   entries of `tactics_species/` move into the eight files of `species/`; `TacticsSpeciesDef`
   loses `species_id`; `build_kits` takes two slices and `TacticsRegistries` loses a field;
   `load_tactics_species`, `DuplicateSpeciesEntry`, `UnknownSpecies`, `MissingSpeciesEntry`,
   `cached_tactics_species` and `client-wasm`'s load go. The same callers as line 5, the
   `load_test_zones_tests.rs` literal included, and the comments in
   `client/src/tactics/provisionalBoard.test.ts`. `CONTENT_VERSION` rises.
7. **A battle item's reach joins its row.** `ItemDef.battle_use`; the one entry of
   `tactics_items/` moves into `items/`; `TacticsItemDef` loses `item_id`;
   `load_tactics_items`, `DuplicateItemEntry` and `cached_tactics_items` go, and
   `TacticsRegistries` loses a field, in `load_test_zones_tests.rs` too.
   `game-core/tests/pt_d3_tuning.rs` lists the battle-usable items from `items/`, and
   `docs/economy-tuning.md` names that directory. `CONTENT_VERSION` rises.
8. **A zone's pack weights and battle maps join its encounter table.**
   `EncounterTable.pack_weights` and `battle_map_pool`; the two entries of `tactics_zones/` move
   into `encounters/` (zone 0's rates, weights and entries, which the recruit e2e depends on, stay
   as they are); `validate_tactics_zones` checks the encounter tables against the maps, and
   `validate_encounters` alone refuses a second table for a zone and a table for a zone that is not
   loaded, in `sync_content` and in the tests of the shipped content but not in `tactics.rs`
   `content`; `start_wild_prepared` reads the two fields from the table (section 4.4);
   `TacticsZoneDef`, `load_tactics_zones`, `DuplicateZoneEntry`, `UnknownZone`, `MissingZoneEntry`,
   `cover`, `cached_tactics_zones`, `load_test_zones::tactics_zones!` and `generated_tactics_zones`
   go. In `.cargo/mutants.toml` the exclusion that names
   `generated_(zones|zone_maps|tactics_zones)` loses its third name and the one for
   `generated_tactics_zones` alone goes; the manifest comments and the header of
   `battle_maps/000-core.ron` that name the registry are brought in line. `taming/types.rs` then
   names `tactics::encounter::PackWeights`. `TacticsRegistries` takes the shape of section 4.3, at
   its call sites in `server-module/src/content.rs` and `tactics.rs` and in
   `load_test_zones_tests.rs`, most of whose tests of the generated tactics rows go with the rows,
   and in `tactics/content_tests.rs`. The RON texts of encounter tables in the test module of
   `content.rs` and in `taming/rules_tests.rs` gain the two keys. The frozen table of section 4.1
   and `ENCOUNTERS_GOLDEN` in `content.rs` are compared with the shipped rows, so they take the two
   values those rows ship. `tactics_content_zone_finds_the_zone_with_that_id_mutw3` in
   `tactics_tests.rs` is the one test of a lookup by zone id: it goes on to check
   `TacticsContent::encounter`, whose refusal reads `no encounter table for zone N` where
   `TacticsContent::zone` said `no tactics zone for zone N`. `tactics_tests.rs`,
   `tactics_settle_tests.rs` and `pt_d3_tuning.rs` read the pack weights and the pool from the
   encounter table, and the two tests of `cached_tactics_zones` in `content_cache_tests.rs` go with
   it. `CONTENT_VERSION` rises.

## 6. What this rules out

- A registry of tactical fields keyed by the id of the row they describe. A value that
  describes a skill, a species, an item or a zone's wild encounters is a field of that row.
  An encounter table is a row of its own, not a zone's other half: a zone has one or none, and
  it is the unit the countdown and the start read.
- A tactical field that RON may omit for a skill, a species or an encounter table. A row
  without it does not parse, so no check has to find the gap.
- A made-up tactical value in a content struct that production code builds. A rule takes the
  values it reads.
- An `EncounterTable` built from an `encounter` row, and a type in the rule layer whose only work
  is to hold a table's rates and entries together for a rule. A zone with no wild encounters is two
  empty lists, not an `Option`.
- A function in `game-core` that rolls an encounter for a step, and a performance budget on a path
  the game does not run.
- A fixture that gives an encounter table rates or entries its caller did not name.
- A fixture called from production code, or compiled into a release build.
- A column on a content table for a field only the engine reads.
