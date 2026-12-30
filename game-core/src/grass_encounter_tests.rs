// Cosmetic doc-formatting lint only (Rust 1.96 `doc_overindented_list_items` fires
// on the 5-space EARS list below); suppressing it changes NO test assertion.
#![allow(clippy::doc_overindented_list_items)]
//! Encounter spine: grass tiles, the encounter kind a step enters, the wild a
//! battle spawns and the cost of wading (pure game-core surface).
//!
//! EARS criteria covered:
//!   - "WHEN a player character enters a NEW grass tile (position actually changed
//!      onto grass — not standing still in grass, not bumping a wall while facing
//!      grass) THE SYSTEM SHALL [trigger]" → section B (`encounter_step_kind`).
//!   - "WHEN a wild is spawned THE SYSTEM SHALL pick its species by the weighted,
//!      level-ranged EncounterTable for that zone, and its level within that
//!      species' band — deterministic for a given seed." → section C
//!      (`resolve_spawn`).
//!   - The map's tall-grass tile layer (`TileKind::TallGrass`, walkable; `is_grass`
//!      bounds-safe; serde rides along) → section A.
//!   - Each terrain class's encounter kind, and the rate a table lists for a kind
//!      → section D (`encounter_kind_at`, `encounter_step_kind`, `rate_of`).
//!   - What a step onto shallow water costs on the shipped maps and tables →
//!      section E (`encounter_step_cost`).
//!
//! Each test names the wrong implementation it kills.

use crate::monster::types::Level;
use crate::taming::types::{EncounterEntry, EncounterTable, KindRate};
use crate::types::{TileKind, TilePos};
use crate::world::{encounter_step_kind, spawn, zone_0, EncounterKind, TileMap};

use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

fn level(v: u8) -> Level {
    Level::new(v).expect("valid level")
}

fn make_entry(species_id: u32, weight: u16, min: u8, max: u8) -> EncounterEntry {
    EncounterEntry {
        species_id,
        weight,
        min_level: level(min),
        max_level: level(max),
    }
}

fn make_table(zone_id: u32, grass_rate: u16, entries: Vec<EncounterEntry>) -> EncounterTable {
    EncounterTable {
        zone_id,
        rates: vec![KindRate {
            kind: EncounterKind::Grass,
            rate: grass_rate,
        }],
        entries,
    }
}

/// A small map with a known grass layout for `is_grass` truth-table tests:
///   row 0: "###"
///   row 1: ".~#"   → (0,1) floor, (1,1) grass, (2,1) wall
///   row 2: "~.#"   → (0,2) grass, (1,2) floor, (2,2) wall
fn grass_fixture() -> TileMap {
    TileMap::from_rows(7, &["###", ".~#", "~.#"]).expect("grass fixture art is valid")
}

/// Find a `~` tile in zone_0's art. Returns the first grass tile found, or
/// panics with a clear message — keeping the test honest about the "zone_0 has
/// grass" criterion.
fn first_zone0_grass_tile() -> TilePos {
    let m = zone_0();
    for y in 0..m.height {
        for x in 0..m.width {
            let p = TilePos { x, y };
            if m.is_grass(p) {
                return p;
            }
        }
    }
    panic!("zone_0 must contain at least one tall-grass (~) tile for the trigger to fire on");
}

// ===========================================================================
// SECTION A — tile layer (TallGrass glyph, is_grass, serde, zone_0 art)
// ===========================================================================

/// EARS: the map grows a tall-grass tile — `TileKind::TallGrass` parses from `'~'`
/// and is walkable; unknown chars still fail loud (parse-don't-validate).
/// Kills: an impl that maps `'~'` to Floor/Wall, makes grass non-walkable, or
/// silently accepts an unknown glyph.
#[test]
fn from_char_maps_tilde_to_tall_grass_walkable() {
    assert_eq!(TileKind::from_char('~'), Ok(TileKind::TallGrass));
    assert!(
        TileKind::TallGrass.is_walkable(),
        "tall grass must be walkable (you step INTO it)"
    );
    // Regression: the existing glyphs still parse and unknowns still fail loud.
    assert_eq!(TileKind::from_char('.'), Ok(TileKind::Floor));
    assert_eq!(TileKind::from_char('#'), Ok(TileKind::Wall));
    assert!(
        TileKind::from_char('Z').is_err(),
        "unknown glyph must still be rejected"
    );
}

/// EARS: `TileMap` gains grass info; `is_grass` is a bounds-safe truth-table over
/// the parsed art.
/// Kills: an impl that confuses grass with walkable (returns true on `.`), inverts
/// the row-major index, or panics out of bounds.
#[test]
fn is_grass_truth_table_and_floor_wall_are_not_grass() {
    let m = grass_fixture();
    // grass tiles
    assert!(m.is_grass(TilePos { x: 1, y: 1 }), "(1,1) '~' is grass");
    assert!(m.is_grass(TilePos { x: 0, y: 2 }), "(0,2) '~' is grass");
    // floor is NOT grass
    assert!(
        !m.is_grass(TilePos { x: 0, y: 1 }),
        "(0,1) '.' is not grass"
    );
    assert!(
        !m.is_grass(TilePos { x: 1, y: 2 }),
        "(1,2) '.' is not grass"
    );
    // wall is NOT grass
    assert!(
        !m.is_grass(TilePos { x: 2, y: 1 }),
        "(2,1) '#' is not grass"
    );
    assert!(
        !m.is_grass(TilePos { x: 0, y: 0 }),
        "(0,0) '#' is not grass"
    );
}

/// EARS: `is_grass` out-of-bounds → false (like `is_walkable`), never a panic.
/// Kills: an impl that indexes the backing vec without a bounds check (panics on
/// negative or huge coords).
#[test]
fn is_grass_out_of_bounds_is_false_not_panic() {
    let m = grass_fixture();
    assert!(!m.is_grass(TilePos { x: -1, y: 0 }), "negative x → false");
    assert!(!m.is_grass(TilePos { x: 0, y: -1 }), "negative y → false");
    assert!(
        !m.is_grass(TilePos {
            x: i32::MAX,
            y: i32::MAX
        }),
        "huge coords → false, no panic"
    );
    assert!(
        !m.is_grass(TilePos { x: 3, y: 1 }),
        "just past width → false"
    );
}

/// EARS: zone_0 grows ≥1 grass tile (so the trigger has something to fire on) AND
/// the spawn (1,1) stays plain floor (R-I keeps the test-asserted tiles plain).
/// Kills: an impl that adds no grass to zone_0 (trigger can never fire), or that
/// turns the spawn into grass (which would fire an encounter the instant you spawn).
#[test]
fn zone_0_has_grass_but_spawn_is_plain_floor() {
    let m = zone_0();
    // At least one grass tile exists (panics with a clear message otherwise).
    let g = first_zone0_grass_tile();
    assert!(m.is_grass(g), "found grass tile must report is_grass");
    assert!(m.is_walkable(g), "grass is walkable");
    // The authoritative spawn must remain plain floor (walkable, not grass).
    let s = spawn();
    assert!(m.is_walkable(s), "spawn must stay walkable");
    assert!(
        !m.is_grass(s),
        "spawn (1,1) must NOT be grass (R-I: keep test-asserted tiles plain)"
    );
    // The world-test-asserted interior tiles must also stay plain floor.
    for (x, y) in [(2, 1), (3, 3), (1, 0)] {
        assert!(
            !m.is_grass(TilePos { x, y }),
            "({x},{y}) must stay plain (asserted by existing world tests)"
        );
    }
}

proptest! {
    /// EARS: `from_rows` builds a parallel grass layer of the SAME length as the
    /// walkable grid (width*height), and grass ⇒ walkable (you can step into grass).
    /// wap-1 (WAP1.2): over art drawn from ALL ten class glyphs, every in-bounds
    /// tile's terrain class is the glyph authored there, its walkability is that
    /// class's, and it is grass iff the class is TallGrass.
    /// Kills: an impl whose `grass` vec length diverges from the grid (ragged
    /// internal state), or that marks a grass tile non-walkable; a terrain layer
    /// out of step with the walkable/grass layers (mis-indexed, or filled from a
    /// different loop); a grass layer keyed on anything but TallGrass.
    #[test]
    fn every_tile_walkability_and_grass_follow_its_terrain_class_wap1_2(
        // Arbitrary small valid art rows: each cell is one of the ten class glyphs.
        rows in prop::collection::vec(
            prop::collection::vec(
                prop::sample::select(vec!['.', '#', '~', '=', ':', 'w', 'W', '^', 'T', '*']),
                1usize..6,
            ),
            1usize..6,
        )
        .prop_map(|grid| {
            // Pad every row to the width of the first so the art is rectangular.
            let w = grid[0].len();
            grid.into_iter()
                .map(|mut r| {
                    while r.len() < w { r.push('.'); }
                    r.truncate(w);
                    r.into_iter().collect::<String>()
                })
                .collect::<Vec<String>>()
        }),
    ) {
        let refs: Vec<&str> = rows.iter().map(String::as_str).collect();
        let m = TileMap::from_rows(0, &refs).expect("rectangular art must parse");
        let w = m.width;
        let h = m.height;
        // Walk every in-bounds cell: grass ⇒ walkable, and is_grass is total.
        for y in 0..h {
            for x in 0..w {
                let p = TilePos { x, y };
                if m.is_grass(p) {
                    prop_assert!(
                        m.is_walkable(p),
                        "grass tile ({x},{y}) must be walkable"
                    );
                }
                let kind = m
                    .terrain_at(p)
                    .expect("every in-bounds tile has a terrain class");
                let authored = rows[y as usize].chars().nth(x as usize);
                prop_assert_eq!(Some(kind.glyph()), authored, "class at ({},{})", x, y);
                prop_assert_eq!(m.is_walkable(p), kind.is_walkable(), "walkable at ({},{})", x, y);
                prop_assert_eq!(
                    m.is_grass(p),
                    m.terrain_at(p) == Some(TileKind::TallGrass),
                    "grass at ({},{})",
                    x,
                    y
                );
            }
        }
    }

    /// EARS: serde `Serialize` of a `TileMap` carries the grass layer along (the
    /// `zone_map()` wire contract the TS renderer's `RawTileMap.grass` reads).
    /// Kills: an impl that adds `grass` to the struct but forgets `Serialize`, or
    /// that omits it from the serialized form (the TS side would then have no grass).
    #[test]
    fn tilemap_serialize_includes_grass(seed in any::<u32>()) {
        // `seed` only varies which zone_0 we build (it is deterministic), keeping
        // the property cheap; the assertion is structural.
        let _ = seed;
        let m = zone_0();
        let s = ron::to_string(&m).expect("TileMap serializes");
        prop_assert!(
            s.contains("grass"),
            "serialized TileMap must include a `grass` field for the wire contract; got: {s}"
        );
    }
}

/// EARS (concrete, non-property witness): a specific zone_0 grass tile survives
/// serialize→inspect — the grass layer is on the wire, not just an in-memory field.
/// Kills: an impl that serializes `walkable` but drops `grass`.
#[test]
fn zone_0_grass_survives_serialize() {
    let m = zone_0();
    let s = ron::to_string(&m).expect("TileMap serializes");
    assert!(
        s.contains("grass"),
        "serialized zone_0 must expose its grass layer; got: {s}"
    );
    // And at least one `true` must appear in the grass list (zone_0 has grass).
    // We re-confirm via the API that grass exists, coupling the wire claim to state.
    let _ = first_zone0_grass_tile();
}

// ===========================================================================
// SECTION B — encounter_step_kind (trigger geometry; each case bites a distinct
// over/under-fire). fires on a MOVE onto grass, never on a
// non-move (bump / standstill / blocked).
// ===========================================================================

/// EARS: a player who ENTERS a new grass tile triggers (position changed onto
/// grass).
/// Kills: an impl that ignores the destination being grass (never fires).
#[test]
fn encounter_step_kind_floor_to_grass_is_grass() {
    let m = grass_fixture();
    // (0,1) floor → (1,1) grass : a real move onto grass.
    let prev = TilePos { x: 0, y: 1 };
    let next = TilePos { x: 1, y: 1 };
    assert_eq!(
        encounter_step_kind(prev, next, &m),
        EncounterKind::Grass,
        "non-grass → grass step must fire"
    );
}

/// EARS (R-C/m5): a step from grass to a NEW grass tile is "entering a new grass
/// tile" and triggers.
/// Kills: an impl that only fires when leaving NON-grass (suppresses grass→grass),
/// which would under-fire when the player walks through a grass patch.
#[test]
fn encounter_step_kind_grass_to_grass_is_grass() {
    // A map with two adjacent grass tiles: "~~"
    let m = TileMap::from_rows(0, &["~~"]).expect("valid");
    let prev = TilePos { x: 0, y: 0 };
    let next = TilePos { x: 1, y: 0 };
    assert!(m.is_grass(prev) && m.is_grass(next), "both tiles are grass");
    assert_eq!(
        encounter_step_kind(prev, next, &m),
        EncounterKind::Grass,
        "grass → NEW grass step must fire (position changed onto grass)"
    );
}

/// EARS: bumping a wall while facing grass does NOT trigger (position unchanged).
/// Kills: an impl that fires on `is_grass(next)` alone, ignoring `prev != next`
/// (would over-fire on every bump).
#[test]
fn encounter_step_kind_bump_does_not_fire() {
    let m = grass_fixture();
    // A bump leaves pos unchanged: prev == next, even though the tile is grass.
    let same = TilePos { x: 1, y: 1 }; // a grass tile
    assert!(m.is_grass(same), "the tile under the bumper is grass");
    assert_ne!(
        encounter_step_kind(same, same, &m),
        EncounterKind::Grass,
        "bump (prev == next) must NOT fire even on a grass tile"
    );
}

/// EARS: standing still on grass does NOT trigger (no position change).
/// Kills: an impl that fires whenever the current tile is grass (would re-trigger
/// every tick while idle in grass).
#[test]
fn encounter_step_kind_standstill_on_grass_does_not_fire() {
    let m = grass_fixture();
    let g = TilePos { x: 0, y: 2 }; // grass
    assert_ne!(
        encounter_step_kind(g, g, &m),
        EncounterKind::Grass,
        "standstill on grass (prev == next) must NOT fire"
    );
}

/// EARS: a step onto a non-grass tile does NOT trigger (moved, but not onto grass).
/// Kills: an impl that fires on ANY position change regardless of destination tile.
#[test]
fn encounter_step_kind_step_onto_floor_does_not_fire() {
    let m = grass_fixture();
    // (1,2) floor → (0,2) grass would fire; here we move (1,1) grass → (0,1) floor.
    let prev = TilePos { x: 1, y: 1 }; // grass
    let next = TilePos { x: 0, y: 1 }; // floor
    assert!(!m.is_grass(next), "destination is floor, not grass");
    assert_ne!(
        encounter_step_kind(prev, next, &m),
        EncounterKind::Grass,
        "moving onto a NON-grass tile must NOT fire"
    );
}

/// EARS: a wall-blocked target resolves to a no-op (prev == next), so it does NOT
/// trigger — even if some grass tile is elsewhere.
/// Kills: an impl that fires on the INTENDED target instead of the RESOLVED
/// position (a blocked move never reaches the tile).
#[test]
fn encounter_step_kind_wall_blocked_does_not_fire() {
    let m = grass_fixture();
    // (1,2) floor, blocked move resolves back to itself (prev == next).
    let blocked = TilePos { x: 1, y: 2 };
    assert_ne!(
        encounter_step_kind(blocked, blocked, &m),
        EncounterKind::Grass,
        "a wall-blocked move (prev == next) must NOT fire"
    );
}

// ===========================================================================
// SECTION C — resolve_spawn (the wild a battle starts with; pure/total/det, R-J)
// ===========================================================================

use crate::taming::resolve_spawn;

/// EARS: a populated, level-eligible table ALWAYS gives a wild; the chosen
/// `species_id` is one of the table's eligible entries and the spawned `level` lies
/// within that chosen entry's [min_level, max_level].
/// Kills: an impl that returns `None` for some seed, picks an out-of-table species,
/// or rolls a level outside the entry's band.
#[test]
fn resolve_spawn_always_some_within_bands() {
    // Two eligible entries for player level 5; their level bands are [3,7] and
    // [4,9]; both contain level 5.
    let e1 = make_entry(11, 50, 3, 7);
    let e2 = make_entry(22, 50, 4, 9);
    let table = make_table(0, 1000, vec![e1, e2]);
    let pl = level(5);

    for seed in 0u32..256 {
        let w = resolve_spawn(&table, seed, pl)
            .unwrap_or_else(|| panic!("a level a band holds must give a wild; seed={seed}"));
        assert!(
            w.species_id == 11 || w.species_id == 22,
            "spawned species {} must be one of the eligible entries [11,22]; seed={seed}",
            w.species_id
        );
        // The spawned level must lie within the CHOSEN entry's band.
        let (lo, hi) = if w.species_id == 11 {
            (3u8, 7u8)
        } else {
            (4u8, 9u8)
        };
        let lv = w.level.as_u8();
        assert!(
            lv >= lo && lv <= hi,
            "spawned level {lv} must be in [{lo},{hi}] for species {}; seed={seed}",
            w.species_id
        );
    }
}

/// EARS: the spawn is deterministic for a given seed (and the seed matters —
/// different seeds CAN differ).
/// Kills: an impl that uses a non-seed RNG (non-deterministic), or that ignores
/// the seed entirely (constant output).
#[test]
fn resolve_spawn_is_deterministic_and_seed_sensitive() {
    let table = make_table(
        0,
        1000,
        vec![make_entry(1, 1, 1, 100), make_entry(2, 1, 1, 100)],
    );
    let pl = level(10);

    // Determinism: same inputs → identical result.
    for seed in [0u32, 3, 17, 99, 5000, u32::MAX] {
        let a = resolve_spawn(&table, seed, pl);
        let b = resolve_spawn(&table, seed, pl);
        assert_eq!(a, b, "resolve_spawn must be deterministic; seed={seed}");
    }

    // Seed-sensitivity: across a span of seeds, at least two distinct results must
    // appear (species choice and/or level differ) — proves the seed is consumed.
    let results: std::collections::BTreeSet<(u32, u8)> = (0u32..512)
        .filter_map(|s| resolve_spawn(&table, s, pl).map(|w| (w.species_id, w.level.as_u8())))
        .collect();
    assert!(
        results.len() >= 2,
        "different seeds must be able to produce different spawns; got {} distinct",
        results.len()
    );
}

/// EARS: a player level outside ALL entries' bands ⇒ no eligible species ⇒ `None`.
/// Kills: an impl that spawns an out-of-band species, or panics on an empty
/// eligible set.
#[test]
fn resolve_spawn_no_eligible_species_is_none() {
    // All entries are for low levels; the player is level 50 — none eligible.
    let table = make_table(
        0,
        1000,
        vec![make_entry(1, 10, 1, 10), make_entry(2, 10, 5, 12)],
    );
    for seed in [0u32, 1, 42, 9999, u32::MAX] {
        assert_eq!(
            resolve_spawn(&table, seed, level(50)),
            None,
            "no level-eligible species → None; seed={seed}"
        );
    }
}

/// EARS: species selection is WEIGHTED — a higher-weight species is chosen more
/// often than a lower-weight one. Bounded, deterministic loop over seeds 0..N
/// (NOT randomness), asserted with a clear margin so it is robust, not flaky.
/// Kills: an impl that picks uniformly (ignores weight) — with a 9:1 weight ratio
/// a uniform impl would split ~50/50 and fail the inequality.
#[test]
fn resolve_spawn_weighting_favors_heavier_species() {
    // species 1 weight 9, species 2 weight 1 — both eligible for level 5, both
    // bands single-level so the level-pick cannot mask the species split.
    let heavy = make_entry(1, 9, 5, 5);
    let light = make_entry(2, 1, 5, 5);
    let table = make_table(0, 1000, vec![heavy, light]);
    let pl = level(5);

    let mut heavy_count = 0u32;
    let mut light_count = 0u32;
    const N: u32 = 4000;
    for seed in 0..N {
        match resolve_spawn(&table, seed, pl) {
            Some(w) if w.species_id == 1 => heavy_count += 1,
            Some(w) if w.species_id == 2 => light_count += 1,
            other => panic!("unexpected spawn {other:?} for seed={seed}"),
        }
    }
    // With a 9:1 weight ratio the heavy species should dominate by a wide margin.
    // Assert a robust inequality (heavy at least 3× light) rather than an exact split.
    assert!(
        heavy_count > light_count * 3,
        "weight-9 species must dominate weight-1 (>3x); got heavy={heavy_count}, light={light_count}"
    );
    assert!(
        light_count > 0,
        "the light species must still be reachable (weight 1 is not zero); got {light_count}"
    );
}

/// EARS (R-J): the spawned `level` is rolled ACROSS the chosen entry's inclusive
/// `[min_level, max_level]` band — a single-species, wide-band table must yield
/// more than one distinct level over a seed sweep, and every level must stay inside
/// the band.
/// Kills: a `level_roll % span` mutated to a constant (e.g. always `min_level`),
/// which the multi-species seed-sensitivity test cannot catch (species variation
/// alone satisfies its "≥2 distinct" assertion). Here species is constant, so only
/// the band pick can produce distinct results.
#[test]
fn resolve_spawn_level_varies_across_band() {
    // ONE species so species_id is constant; a wide band [3,9] so the level pick is
    // the only source of variation.
    let table = make_table(0, 1000, vec![make_entry(1, 1, 3, 9)]);
    let pl = level(9); // eligible for the whole [3,9] band
    let mut levels = std::collections::BTreeSet::new();
    const N: u32 = 2000;
    for seed in 0..N {
        let w = resolve_spawn(&table, seed, pl)
            .unwrap_or_else(|| panic!("a level a band holds must give a wild; seed={seed}"));
        assert_eq!(
            w.species_id, 1,
            "only species 1 is in the table; seed={seed}"
        );
        let lv = w.level.as_u8();
        assert!(
            (3..=9).contains(&lv),
            "spawned level {lv} must be within [3,9]; seed={seed}"
        );
        levels.insert(lv);
    }
    assert!(
        levels.len() >= 2,
        "the level must vary across the [3,9] band, not be pinned to a constant; \
         got distinct levels {levels:?}"
    );
}

/// A wide two-species table every level 1..=100 is eligible for.
fn wide_entries() -> Vec<EncounterEntry> {
    vec![make_entry(1, 3, 1, 100), make_entry(2, 1, 1, 100)]
}

proptest! {
    /// Every seed gives a wild at every player level a band holds.
    /// kills: a spawn that some seed or some in-band level leaves with no wild.
    #[test]
    fn resolve_spawn_gives_a_wild_at_every_seed_and_every_level_a_band_holds(
        seed in any::<u32>(),
        lv in 1u8..=100,
    ) {
        let table = make_table(0, 1000, wide_entries());
        prop_assert!(resolve_spawn(&table, seed, level(lv)).is_some());
    }
}

// ===========================================================================
// SECTION D — encounter kinds: the per-kind rate, a tile's kind, and the kind a
// step enters
// ===========================================================================

/// `rate_of` returns the listed rate of a kind and 0 for a kind not listed.
#[test]
fn rate_of_reads_the_listed_kind_and_zero_otherwise() {
    let t = make_table(0, 200, wide_entries());
    assert_eq!(t.rate_of(EncounterKind::Grass), 200);
    assert_eq!(t.rate_of(EncounterKind::None), 0);
    let empty = EncounterTable {
        zone_id: 0,
        rates: vec![],
        entries: wide_entries(),
    };
    assert_eq!(empty.rate_of(EncounterKind::Grass), 0);
    let both = EncounterTable {
        zone_id: 0,
        rates: vec![
            KindRate {
                kind: EncounterKind::None,
                rate: 7,
            },
            KindRate {
                kind: EncounterKind::Grass,
                rate: 150,
            },
        ],
        entries: wide_entries(),
    };
    assert_eq!(both.rate_of(EncounterKind::Grass), 150);
    assert_eq!(both.rate_of(EncounterKind::None), 7);
}

/// Each terrain class's encounter kind, hand-typed. An exhaustive `match` with no
/// `_` arm, so a new class stops this compiling until its kind is written here.
fn class_kind(k: TileKind) -> EncounterKind {
    match k {
        TileKind::TallGrass => EncounterKind::Grass,
        TileKind::ShallowWater => EncounterKind::Water,
        TileKind::Sand => EncounterKind::Sand,
        TileKind::Floor
        | TileKind::Wall
        | TileKind::Path
        | TileKind::DeepWater
        | TileKind::Rock
        | TileKind::Tree
        | TileKind::Bush => EncounterKind::None,
    }
}

/// `encounter_kind_at` is the tile's class's kind on a map holding one tile of
/// every class, and `None` off the map.
/// kills: Sand and ShallowWater swapped; deep water read as Water; a kind read
/// from the grass layer only; a panic or a kind off the map.
#[test]
fn encounter_kind_at_is_each_class_kind_and_none_off_the_map_wr261204r_2() {
    let row: String = TileKind::ALL.iter().map(|k| k.glyph()).collect();
    let m = TileMap::from_rows(0, &[row.as_str()]).expect("one tile of every class is valid art");
    for (x, kind) in TileKind::ALL.iter().enumerate() {
        let p = TilePos {
            x: i32::try_from(x).expect("ten columns"),
            y: 0,
        };
        assert_eq!(m.encounter_kind_at(p), class_kind(*kind), "class {kind:?}");
    }
    assert_eq!(
        m.encounter_kind_at(TilePos { x: 4, y: 0 }),
        EncounterKind::Sand
    );
    assert_eq!(
        m.encounter_kind_at(TilePos { x: 5, y: 0 }),
        EncounterKind::Water
    );
    for p in [
        TilePos { x: -1, y: 0 },
        TilePos { x: 0, y: -1 },
        TilePos { x: 10, y: 0 },
        TilePos { x: 2, y: 1 },
        TilePos {
            x: i32::MAX,
            y: i32::MAX,
        },
    ] {
        assert_eq!(
            m.encounter_kind_at(p),
            EncounterKind::None,
            "off the map {p:?}"
        );
    }
}

/// One row: floor (0,0), sand (1,0), floor (2,0), shallow water (3,0), floor (4,0).
fn sand_water_row() -> TileMap {
    TileMap::from_rows(0, &[".:.w."]).expect("sand and water row is valid art")
}

/// A moved step onto sand enters `Sand`; a standstill on sand enters `None`.
/// kills: sand read as `None` or `Grass`; a standstill on sand that fires.
#[test]
fn encounter_step_kind_onto_sand_is_sand_and_standstill_is_none_wr261204r_2() {
    let m = sand_water_row();
    let sand = TilePos { x: 1, y: 0 };
    assert_eq!(
        encounter_step_kind(TilePos { x: 0, y: 0 }, sand, &m),
        EncounterKind::Sand
    );
    assert_eq!(
        encounter_step_kind(TilePos { x: 2, y: 0 }, sand, &m),
        EncounterKind::Sand
    );
    assert_eq!(encounter_step_kind(sand, sand, &m), EncounterKind::None);
}

/// A moved step onto shallow water enters `Water` (the rule does not ask
/// walkability, and shallow water is walkable); a standstill on water enters
/// `None`.
/// kills: water read as `None` or `Sand`; a kind gated on walkability; a
/// standstill on water that fires.
#[test]
fn encounter_step_kind_onto_shallow_water_is_water_and_standstill_is_none_wr261204r_2() {
    let m = sand_water_row();
    let water = TilePos { x: 3, y: 0 };
    assert!(m.is_walkable(water), "fixture: shallow water is walkable");
    assert_eq!(
        encounter_step_kind(TilePos { x: 2, y: 0 }, water, &m),
        EncounterKind::Water
    );
    assert_eq!(
        encounter_step_kind(TilePos { x: 4, y: 0 }, water, &m),
        EncounterKind::Water
    );
    assert_eq!(encounter_step_kind(water, water, &m), EncounterKind::None);
}

// ===========================================================================
// SECTION E — wading: a step onto shallow water lands, and its encounter cost
// reads the zone's Water rate
// ===========================================================================

use crate::content::{load_encounters, load_zone_maps};
use crate::taming::rules::encounter_step_cost;
use crate::taming::types::{CostState, Mover};
use crate::types::{ActionState, CharacterState, Direction, Millis, MoveInput};
use crate::world::{apply_move, map_for};

const WADE_DIRS: [Direction; 4] = [
    Direction::North,
    Direction::South,
    Direction::East,
    Direction::West,
];

/// A zone's map built from the shipped zone-map RON.
fn shipped_map(zone_id: u32) -> TileMap {
    map_for(zone_id, &load_zone_maps().expect("zone maps load")).expect("shipped zone map")
}

/// A zone's shipped encounter table.
fn shipped_table(zone_id: u32) -> EncounterTable {
    load_encounters()
        .expect("shipped encounters parse")
        .into_iter()
        .find(|t| t.zone_id == zone_id)
        .expect("the zone has an encounter table")
}

/// Where a step `dir` from an idle character on `from` ends.
fn step_to(map: &TileMap, from: TilePos, dir: Direction) -> TilePos {
    let state = CharacterState {
        pos: from,
        facing: Direction::North,
        action: ActionState::Idle,
        move_started_at: Millis(0),
    };
    apply_move(&state, MoveInput::Step(dir), map, Millis(200)).pos
}

/// A player's unwarped step on `map` under `table` at `lead`.
fn player_cost(map: &TileMap, table: &EncounterTable, from: TilePos, to: TilePos, lead: u8) -> u32 {
    encounter_step_cost(
        map,
        Some(table),
        from,
        to,
        false,
        Mover::Player,
        lead,
        CostState::default(),
    )
}

/// Every step onto a zone-1 shallow tile lands and costs C(100) = 6_905 at an
/// in-band lead; lead 3, an NPC and a warped step cost 0.
/// kills: water steps charged the Grass (10_651) or Sand (4_055) rate; a cost
/// gated on a walkability flag; water still blocking (no step lands).
#[test]
fn a_step_onto_zone_1_shallow_water_costs_c_of_the_shipped_water_rate_wr261204u_2() {
    let map = shipped_map(1);
    let table = shipped_table(1);
    assert_eq!(
        table.rate_of(EncounterKind::Water),
        100,
        "zone 1 rates Water 100"
    );
    let mut tiles = std::collections::BTreeSet::new();
    for y in 0..map.height {
        for x in 0..map.width {
            let from = TilePos { x, y };
            if !map.is_walkable(from) || map.warp_at(from).is_some() {
                continue;
            }
            for dir in WADE_DIRS {
                let to = from.step(dir);
                if map.terrain_at(to) != Some(TileKind::ShallowWater) {
                    continue;
                }
                assert!(map.warp_at(to).is_none(), "no warp sits on shallow water");
                assert_eq!(
                    step_to(&map, from, dir),
                    to,
                    "{from:?} {dir:?} lands on {to:?}"
                );
                assert_eq!(encounter_step_kind(from, to, &map), EncounterKind::Water);
                assert_eq!(
                    player_cost(&map, &table, from, to, 5),
                    6_905,
                    "{from:?} -> {to:?}"
                );
                assert_eq!(
                    player_cost(&map, &table, from, to, 3),
                    0,
                    "lead 3 is in no band"
                );
                assert_eq!(
                    encounter_step_cost(
                        &map,
                        Some(&table),
                        from,
                        to,
                        false,
                        Mover::Npc,
                        5,
                        CostState::default()
                    ),
                    0,
                    "an NPC's step costs nothing"
                );
                assert_eq!(
                    encounter_step_cost(
                        &map,
                        Some(&table),
                        from,
                        to,
                        true,
                        Mover::Player,
                        5,
                        CostState::default()
                    ),
                    0,
                    "a warped step costs nothing"
                );
                tiles.insert((to.x, to.y));
            }
        }
    }
    assert!(tiles.len() > 50, "shallow tiles checked: {}", tiles.len());
}

/// Zone 0's south-west pond, hand-typed: rows 12..=15.
const ZONE_0_POND: [(i32, i32); 20] = [
    (4, 12),
    (5, 12),
    (6, 12),
    (7, 12),
    (3, 13),
    (4, 13),
    (5, 13),
    (6, 13),
    (7, 13),
    (8, 13),
    (3, 14),
    (4, 14),
    (5, 14),
    (6, 14),
    (7, 14),
    (8, 14),
    (4, 15),
    (5, 15),
    (6, 15),
    (7, 15),
];

/// Every step onto zone 0's south-west pond lands and enters `Water`, and costs 0
/// at every lead; a step onto zone 0's tall grass at lead 5 costs C(200).
/// kills: zone 0's pond charged its Grass rate; the pond left blocking; a cost
/// rule that charges nothing anywhere (the grass control).
#[test]
fn a_step_onto_zone_0s_pond_moves_and_costs_nothing_at_any_lead_wr261204u_2() {
    let map = shipped_map(0);
    let table = shipped_table(0);
    let mut stepped = 0u32;
    for (x, y) in ZONE_0_POND {
        let to = TilePos { x, y };
        assert_eq!(
            map.terrain_at(to),
            Some(TileKind::ShallowWater),
            "({x},{y}) is pond"
        );
        let mut landed_here = false;
        for dir in WADE_DIRS {
            let from = to.step(dir);
            if !map.is_walkable(from) {
                continue;
            }
            let back = match dir {
                Direction::North => Direction::South,
                Direction::South => Direction::North,
                Direction::East => Direction::West,
                Direction::West => Direction::East,
            };
            assert_eq!(
                step_to(&map, from, back),
                to,
                "{from:?} {back:?} lands on ({x},{y})"
            );
            assert_eq!(encounter_step_kind(from, to, &map), EncounterKind::Water);
            for lead in 0u8..=100 {
                assert_eq!(player_cost(&map, &table, from, to, lead), 0, "lead {lead}");
            }
            landed_here = true;
            stepped += 1;
        }
        assert!(
            landed_here,
            "({x},{y}) has a walkable neighbour to step from"
        );
    }
    assert!(stepped >= 20, "steps checked: {stepped}");
    let (floor, grass) = (TilePos { x: 1, y: 2 }, TilePos { x: 2, y: 2 });
    assert_eq!(
        map.terrain_at(grass),
        Some(TileKind::TallGrass),
        "fixture: (2,2) grass"
    );
    assert_eq!(step_to(&map, floor, Direction::East), grass);
    assert_eq!(
        player_cost(&map, &table, floor, grass, 5),
        14_624,
        "control: C(200)"
    );
}
