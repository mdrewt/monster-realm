//! The encounter countdown: what one step costs, the budget a draw sets, and the
//! stop the client predicts over its pending inputs.

use crate::content::{load_encounters, load_zone_maps, WarpDef, ZoneMapDef};
use crate::monster::types::Level;
use crate::taming::rules::{draw_budget, encounter_cost, encounter_step_cost, predicted_stop};
use crate::taming::types::{
    CostState, EncounterContent, EncounterEntry, EncounterHint, EncounterTable, KindRate, Mover,
    PredictedStop,
};
use crate::types::{ActionState, CharacterState, Direction, Millis, MoveInput, TilePos};
use crate::world::{apply_move, EncounterKind, TileMap, ZoneTileMaps, MAX_INPUTS_IN_FLIGHT};

use proptest::prelude::*;
use proptest::test_runner::RngSeed;

/// The cost of one step at rate 200.
const C200: u32 = 14_624;
/// The cost of one step at rate 150.
const C150: u32 = 10_651;

fn tp(x: i32, y: i32) -> TilePos {
    TilePos { x, y }
}

fn entry(species_id: u32, min: u8, max: u8) -> EncounterEntry {
    EncounterEntry {
        species_id,
        weight: 10,
        min_level: Level::new(min).expect("valid level"),
        max_level: Level::new(max).expect("valid level"),
    }
}

fn grass_rate(rate: u16) -> Vec<KindRate> {
    vec![KindRate {
        kind: EncounterKind::Grass,
        rate,
    }]
}

const ALL_DIRECTIONS: [Direction; 4] = [
    Direction::North,
    Direction::South,
    Direction::East,
    Direction::West,
];

/// The first walkable tile of `map` beside a tall-grass tile that is not a warp
/// source: `(from, direction, grass)`.
fn step_onto_grass(map: &TileMap) -> (TilePos, Direction, TilePos) {
    for y in 0..map.height {
        for x in 0..map.width {
            let from = tp(x, y);
            if !map.is_walkable(from) {
                continue;
            }
            for d in ALL_DIRECTIONS {
                let to = from.step(d);
                if map.is_grass(to) && map.warp_at(to).is_none() {
                    return (from, d, to);
                }
            }
        }
    }
    panic!("the map has a tall-grass tile beside a walkable tile");
}

// ===========================================================================
// The cost of one step
// ===========================================================================

/// 5x4: floor (1,1) (1,2) (3,2); grass (2,1) (3,1) (2,2); walls around.
fn cost_map() -> TileMap {
    TileMap::from_rows(0, &["#####", "#.~~#", "#.~.#", "#####"]).expect("cost fixture art is valid")
}

/// Bands 3..=7 and 12..=15, with the gap 8..=11 between them.
fn cost_table(rates: Vec<KindRate>) -> EncounterTable {
    EncounterTable {
        zone_id: 0,
        rates,
        entries: vec![entry(1, 3, 7), entry(2, 12, 15)],
    }
}

const FLOOR: TilePos = TilePos { x: 1, y: 1 };
const GRASS: TilePos = TilePos { x: 2, y: 1 };
const GRASS_2: TilePos = TilePos { x: 3, y: 1 };

fn step_cost(
    table: Option<&EncounterTable>,
    from: TilePos,
    to: TilePos,
    warped: bool,
    mover: Mover,
    lead: u8,
) -> u32 {
    encounter_step_cost(
        &cost_map(),
        table,
        from,
        to,
        warped,
        mover,
        lead,
        CostState::default(),
    )
}

/// The step every zero case varies one condition of: a player's unwarped move
/// from floor onto grass at rate 200.
fn player_onto_grass(lead: u8) -> u32 {
    let t = cost_table(grass_rate(200));
    step_cost(Some(&t), FLOOR, GRASS, false, Mover::Player, lead)
}

/// A player's moved, unwarped step onto grass with the lead in band costs C(rate).
#[test]
fn a_players_step_onto_grass_costs_c_of_the_rate_wr261204i_1() {
    assert_eq!(player_onto_grass(5), 14_624);
    let t150 = cost_table(grass_rate(150));
    assert_eq!(
        step_cost(Some(&t150), FLOOR, GRASS, false, Mover::Player, 5),
        10_651
    );
}

/// An NPC's step costs nothing.
#[test]
fn an_npc_step_costs_nothing_wr261204i_1() {
    let t = cost_table(grass_rate(200));
    assert_eq!(step_cost(Some(&t), FLOOR, GRASS, false, Mover::Npc, 5), 0);
    assert_eq!(player_onto_grass(5), C200);
}

/// A step that did not move, on a grass tile, costs nothing; grass to new grass costs.
#[test]
fn a_step_that_did_not_move_costs_nothing_wr261204i_1() {
    let t = cost_table(grass_rate(200));
    assert_eq!(
        step_cost(Some(&t), GRASS, GRASS, false, Mover::Player, 5),
        0
    );
    assert_eq!(
        step_cost(Some(&t), GRASS_2, GRASS, false, Mover::Player, 5),
        C200
    );
}

/// A step resolved as a warp costs nothing.
#[test]
fn a_warped_step_costs_nothing_wr261204i_1() {
    let t = cost_table(grass_rate(200));
    assert_eq!(step_cost(Some(&t), FLOOR, GRASS, true, Mover::Player, 5), 0);
    assert_eq!(player_onto_grass(5), C200);
}

/// A kind listed at rate 0 costs nothing; at rate 1 it costs C(1).
#[test]
fn a_kind_listed_at_rate_0_costs_nothing_wr261204i_1() {
    let zero = cost_table(grass_rate(0));
    assert_eq!(
        step_cost(Some(&zero), FLOOR, GRASS, false, Mover::Player, 5),
        0
    );
    let one = cost_table(grass_rate(1));
    assert_eq!(
        step_cost(Some(&one), FLOOR, GRASS, false, Mover::Player, 5),
        66
    );
}

/// A kind the table does not list costs nothing, also when another kind is listed.
#[test]
fn a_kind_not_listed_costs_nothing_wr261204i_1() {
    let none_listed = cost_table(vec![]);
    assert_eq!(
        step_cost(Some(&none_listed), FLOOR, GRASS, false, Mover::Player, 5),
        0
    );
    let other_kind = cost_table(vec![KindRate {
        kind: EncounterKind::None,
        rate: 500,
    }]);
    assert_eq!(
        step_cost(Some(&other_kind), FLOOR, GRASS, false, Mover::Player, 5),
        0
    );
    assert_eq!(player_onto_grass(5), C200);
}

/// A step onto a tile of kind `None` (floor, wall, off the map) costs nothing.
#[test]
fn a_step_onto_a_tile_of_kind_none_costs_nothing_wr261204i_1() {
    let t = cost_table(grass_rate(200));
    for to in [FLOOR, tp(1, 2), tp(3, 2), tp(0, 0), tp(-1, 1), tp(9, 9)] {
        assert_eq!(
            step_cost(Some(&t), GRASS, to, false, Mover::Player, 5),
            0,
            "onto {to:?}"
        );
    }
    assert_eq!(player_onto_grass(5), C200);
}

/// Grass and the `None` kind, both listed at 200.
fn grass_and_none_at_200() -> Vec<KindRate> {
    vec![
        KindRate {
            kind: EncounterKind::Grass,
            rate: 200,
        },
        KindRate {
            kind: EncounterKind::None,
            rate: 200,
        },
    ]
}

/// A rate listed for the `None` kind charges nothing: a moved step onto floor costs
/// 0, while the same table charges C(200) for a step onto grass.
#[test]
fn a_rate_listed_for_the_none_kind_charges_nothing_wr261204i_1() {
    let t = cost_table(grass_and_none_at_200());
    assert_eq!(
        step_cost(Some(&t), tp(1, 2), FLOOR, false, Mover::Player, 5),
        0
    );
    assert_eq!(
        step_cost(Some(&t), FLOOR, GRASS, false, Mover::Player, 5),
        14_624
    );
}

/// With no table for the zone a step costs nothing.
#[test]
fn no_table_costs_nothing_wr261204i_1() {
    assert_eq!(step_cost(None, FLOOR, GRASS, false, Mover::Player, 5), 0);
    assert_eq!(player_onto_grass(5), C200);
}

/// A lead level of 0 costs nothing.
#[test]
fn lead_level_0_costs_nothing_wr261204i_1() {
    assert_eq!(player_onto_grass(0), 0);
    assert_eq!(player_onto_grass(3), C200);
}

/// A lead below every band costs nothing.
#[test]
fn a_lead_below_every_band_costs_nothing_wr261204i_1() {
    assert_eq!(player_onto_grass(1), 0);
    assert_eq!(player_onto_grass(2), 0);
    assert_eq!(player_onto_grass(3), C200);
}

/// A lead above every band costs nothing.
#[test]
fn a_lead_above_every_band_costs_nothing_wr261204i_1() {
    for lead in [16u8, 17, 100, u8::MAX] {
        assert_eq!(player_onto_grass(lead), 0, "lead {lead}");
    }
    assert_eq!(player_onto_grass(15), C200);
}

/// A lead in the gap between two bands costs nothing.
#[test]
fn a_lead_in_a_gap_between_bands_costs_nothing_wr261204i_1() {
    for lead in 8u8..=11 {
        assert_eq!(player_onto_grass(lead), 0, "lead {lead}");
    }
    assert_eq!(player_onto_grass(7), C200);
    assert_eq!(player_onto_grass(12), C200);
}

/// Both edges of every band cost.
#[test]
fn band_edges_cost_wr261204i_1() {
    for lead in [3u8, 7, 12, 15] {
        assert_eq!(player_onto_grass(lead), C200, "lead {lead}");
    }
}

/// C(r) equals the reference value at every pinned rate.
#[test]
fn encounter_cost_matches_the_reference_values_wr261204i_1() {
    let reference: [(u16, u32); 18] = [
        (0, 0),
        (1, 66),
        (2, 131),
        (5, 329),
        (10, 659),
        (50, 3362),
        (100, 6905),
        (150, 10651),
        (200, 14624),
        (250, 18854),
        (300, 23375),
        (500, 45426),
        (632, 65515),
        (750, 90852),
        (900, 150_902),
        (990, 301_804),
        (998, 407_281),
        (999, 452_707),
    ];
    for (rate, cost) in reference {
        assert_eq!(encounter_cost(rate), cost, "C({rate})");
    }
}

/// C(r) summed over 1..=999 equals the reference sum.
#[test]
fn encounter_cost_sums_to_the_reference_over_1_to_999_wr261204i_1() {
    let sum: u64 = (1u16..=999).map(|r| u64::from(encounter_cost(r))).sum();
    assert_eq!(sum, 65_249_412);
}

/// C(r) is strictly increasing over 0..=999.
#[test]
fn encounter_cost_is_strictly_increasing_wr261204i_1() {
    for r in 0u16..999 {
        assert!(
            encounter_cost(r) < encounter_cost(r + 1),
            "C({r}) < C({})",
            r + 1
        );
    }
}

/// A rate of 1000 or more costs the whole budget.
#[test]
fn encounter_cost_saturates_at_1000_and_above_wr261204i_1() {
    for rate in [1000u16, 1001, 2000, u16::MAX] {
        assert_eq!(encounter_cost(rate), u32::MAX, "C({rate})");
    }
    assert_eq!(encounter_cost(999), 452_707);
}

/// Shipped zone 0: a step onto tall grass costs C(200) for lead levels 3..=8 and
/// nothing for 0..=2 and 9..=100.
#[test]
fn zone_0_goes_quiet_at_lead_9_and_above_wr261204i_1() {
    let maps = ZoneTileMaps::build(&load_zone_maps().expect("shipped zone maps parse"));
    let map = maps.get(0).expect("zone 0 has a map");
    let tables = load_encounters().expect("shipped encounters parse");
    let table = tables.iter().find(|t| t.zone_id == 0);
    assert!(table.is_some(), "zone 0 has an encounter table");
    let (from, _, grass) = step_onto_grass(map);
    let cost = |lead: u8| {
        encounter_step_cost(
            map,
            table,
            from,
            grass,
            false,
            Mover::Player,
            lead,
            CostState::default(),
        )
    };
    for lead in 3u8..=8 {
        assert_eq!(cost(lead), 14_624, "lead {lead}");
    }
    for lead in (0u8..=2).chain(9..=100) {
        assert_eq!(cost(lead), 0, "lead {lead}");
    }
}

// ---------------------------------------------------------------------------
// The cost of a step onto sand and shallow water
// ---------------------------------------------------------------------------

/// 9x3: floor (1,1), grass (2,1), floor (3,1), sand (4,1), floor (5,1),
/// shallow water (6,1), floor (7,1); walls around.
fn kinds_map() -> TileMap {
    TileMap::from_rows(0, &["#########", "#.~.:.w.#", "#########"])
        .expect("kinds fixture art is valid")
}

/// A moved step from a floor tile onto the tile of `kind` in `kinds_map`:
/// `(from, to)`.
fn kinds_step(kind: EncounterKind) -> (TilePos, TilePos) {
    match kind {
        EncounterKind::Grass => (tp(1, 1), tp(2, 1)),
        EncounterKind::Sand => (tp(3, 1), tp(4, 1)),
        EncounterKind::Water => (tp(5, 1), tp(6, 1)),
        EncounterKind::None => (tp(5, 1), tp(7, 1)),
    }
}

fn kind_rate(kind: EncounterKind, rate: u16) -> KindRate {
    KindRate { kind, rate }
}

/// Grass 200, Water 100, Sand 60: three different rates.
fn three_rates() -> Vec<KindRate> {
    vec![
        kind_rate(EncounterKind::Grass, 200),
        kind_rate(EncounterKind::Water, 100),
        kind_rate(EncounterKind::Sand, 60),
    ]
}

/// Each new kind beside its cost under `three_rates`: C(60) for Sand, C(100) for Water.
const NEW_KINDS: [(EncounterKind, u32); 2] =
    [(EncounterKind::Sand, 4_055), (EncounterKind::Water, 6_905)];

fn kinds_cost(
    table: Option<&EncounterTable>,
    from: TilePos,
    to: TilePos,
    warped: bool,
    mover: Mover,
    lead: u8,
) -> u32 {
    encounter_step_cost(
        &kinds_map(),
        table,
        from,
        to,
        warped,
        mover,
        lead,
        CostState::default(),
    )
}

/// A player's moved, unwarped step onto the tile of `kind`, over bands 3..=7 and
/// 12..=15 with the given rates.
fn player_onto(kind: EncounterKind, rates: Vec<KindRate>, lead: u8) -> u32 {
    let t = cost_table(rates);
    let (from, to) = kinds_step(kind);
    kinds_cost(Some(&t), from, to, false, Mover::Player, lead)
}

/// Each kind's step costs C of its own rate.
/// kills: a step charged the Grass rate (or any one slot) whatever the tile's kind;
/// Sand and Water reading each other's rate.
#[test]
fn a_step_onto_sand_water_or_grass_costs_c_of_its_own_rate_wr261204r_2() {
    assert_eq!(player_onto(EncounterKind::Sand, three_rates(), 5), 4_055);
    assert_eq!(player_onto(EncounterKind::Water, three_rates(), 5), 6_905);
    assert_eq!(player_onto(EncounterKind::Grass, three_rates(), 5), 14_624);
}

/// An NPC's step onto sand or water costs nothing.
/// kills: the mover check applied to Grass only.
#[test]
fn an_npc_step_onto_sand_or_water_costs_nothing_wr261204r_2() {
    let t = cost_table(three_rates());
    for (kind, c) in NEW_KINDS {
        let (from, to) = kinds_step(kind);
        assert_eq!(
            kinds_cost(Some(&t), from, to, false, Mover::Npc, 5),
            0,
            "{kind:?}"
        );
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
}

/// A warped step onto sand or water costs nothing.
/// kills: the warp check applied to Grass only.
#[test]
fn a_warped_step_onto_sand_or_water_costs_nothing_wr261204r_2() {
    let t = cost_table(three_rates());
    for (kind, c) in NEW_KINDS {
        let (from, to) = kinds_step(kind);
        assert_eq!(
            kinds_cost(Some(&t), from, to, true, Mover::Player, 5),
            0,
            "{kind:?}"
        );
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
}

/// A step that did not move, on a sand or water tile, costs nothing.
/// kills: a cost keyed on the tile under the character rather than a move onto it.
#[test]
fn a_step_that_did_not_move_on_sand_or_water_costs_nothing_wr261204r_2() {
    let t = cost_table(three_rates());
    for (kind, c) in NEW_KINDS {
        let (_, on) = kinds_step(kind);
        assert_eq!(
            kinds_cost(Some(&t), on, on, false, Mover::Player, 5),
            0,
            "{kind:?}"
        );
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
}

/// A lead of level 0, in the gap between bands, or above every band costs nothing
/// on sand or water; both band edges cost.
/// kills: the band check applied to Grass only.
#[test]
fn a_lead_in_no_band_costs_nothing_on_sand_or_water_wr261204r_2() {
    for (kind, c) in NEW_KINDS {
        for lead in [0u8, 1, 9, 16] {
            assert_eq!(
                player_onto(kind, three_rates(), lead),
                0,
                "{kind:?} lead {lead}"
            );
        }
        for lead in [3u8, 7, 12, 15] {
            assert_eq!(
                player_onto(kind, three_rates(), lead),
                c,
                "{kind:?} lead {lead} control"
            );
        }
    }
}

/// Sand and Water listed at rate 0 cost nothing while Grass in the same table costs.
/// kills: a listed rate of 0 replaced by another kind's rate.
#[test]
fn sand_or_water_listed_at_rate_0_costs_nothing_wr261204r_2() {
    let zero_new = || {
        vec![
            kind_rate(EncounterKind::Grass, 200),
            kind_rate(EncounterKind::Water, 0),
            kind_rate(EncounterKind::Sand, 0),
        ]
    };
    for (kind, c) in NEW_KINDS {
        assert_eq!(player_onto(kind, zero_new(), 5), 0, "{kind:?}");
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
    assert_eq!(player_onto(EncounterKind::Grass, zero_new(), 5), 14_624);
}

/// A table that lists only Grass charges nothing for sand or water.
/// kills: an unlisted kind charged the Grass rate.
#[test]
fn sand_or_water_unlisted_beside_grass_costs_nothing_wr261204r_2() {
    for (kind, c) in NEW_KINDS {
        assert_eq!(player_onto(kind, grass_rate(200), 5), 0, "{kind:?}");
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
    assert_eq!(
        player_onto(EncounterKind::Grass, grass_rate(200), 5),
        14_624
    );
}

/// A table that lists only Water charges nothing for sand, and one that lists only
/// Sand charges nothing for water; the listed kind costs its rate.
/// kills: the two new kinds sharing one rate slot.
#[test]
fn sand_unlisted_beside_water_and_water_unlisted_beside_sand_cost_nothing_wr261204r_2() {
    let only_water = || vec![kind_rate(EncounterKind::Water, 100)];
    let only_sand = || vec![kind_rate(EncounterKind::Sand, 60)];
    assert_eq!(player_onto(EncounterKind::Sand, only_water(), 5), 0);
    assert_eq!(player_onto(EncounterKind::Water, only_water(), 5), 6_905);
    assert_eq!(player_onto(EncounterKind::Water, only_sand(), 5), 0);
    assert_eq!(player_onto(EncounterKind::Sand, only_sand(), 5), 4_055);
}

/// With no table a step onto sand or water costs nothing.
/// kills: a default rate used when the zone has no table.
#[test]
fn no_table_costs_nothing_on_sand_or_water_wr261204r_2() {
    for (kind, c) in NEW_KINDS {
        let (from, to) = kinds_step(kind);
        assert_eq!(
            kinds_cost(None, from, to, false, Mover::Player, 5),
            0,
            "{kind:?}"
        );
        assert_eq!(player_onto(kind, three_rates(), 5), c, "{kind:?} control");
    }
}

fn cost_tile() -> impl Strategy<Value = TilePos> {
    prop::sample::select(vec![
        tp(1, 1),
        tp(1, 2),
        tp(3, 2),
        tp(2, 1),
        tp(3, 1),
        tp(2, 2),
        tp(0, 0),
    ])
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 4096,
        rng_seed: RngSeed::Fixed(261_204),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// A step costs C(rate) exactly when it is a player's, moved, unwarped, onto
    /// a kind with a rate above 0, with the lead in a band; otherwise 0.
    #[test]
    fn step_cost_is_c_exactly_when_every_condition_holds_wr261204i_1(
        rate in 0u16..=1200,
        lead in prop_oneof![0u8..=100, 2u8..=16],
        npc in any::<bool>(),
        warped in any::<bool>(),
        from in cost_tile(),
        to in cost_tile(),
    ) {
        let map = cost_map();
        let table = cost_table(grass_rate(rate));
        let mover = if npc { Mover::Npc } else { Mover::Player };
        let in_band = (3..=7).contains(&lead) || (12..=15).contains(&lead);
        let all_hold = !npc && from != to && !warped && map.is_grass(to) && rate > 0 && in_band;
        let got = encounter_step_cost(
            &map,
            Some(&table),
            from,
            to,
            warped,
            mover,
            lead,
            CostState::default(),
        );
        if all_hold {
            prop_assert_eq!(got, encounter_cost(rate));
            prop_assert!(got > 0);
        } else {
            prop_assert_eq!(got, 0);
        }
    }
}

// ===========================================================================
// The drawn budget
// ===========================================================================

/// `draw_budget` equals the reference at the edges and at spread inputs.
#[test]
fn draw_budget_matches_the_reference_values_wr261204i_2() {
    let reference: [(u32, u32); 15] = [
        (0, 1_453_635),
        (1, 1_408_209),
        (2, 1_381_636),
        (3, 1_362_783),
        (255, 1_090_226),
        (65_535, 726_817),
        (65_536, 726_816),
        (2_147_483_647, 45_426),
        (2_147_483_648, 45_426),
        (4_294_967_294, 0),
        (4_294_967_295, 0),
        (123_456_789, 232_607),
        (3_000_000_000, 23_516),
        (3_735_928_559, 9_139),
        (2_654_435_769, 31_537),
    ];
    for (u, budget) in reference {
        assert_eq!(draw_budget(u), budget, "draw_budget({u})");
    }
}

/// `draw_budget` rounds inputs lying within 3e-9 of a rounding tie as the reference does.
#[test]
fn draw_budget_rounds_near_ties_like_the_reference_wr261204i_2() {
    let reference: [(u32, u32); 23] = [
        (156_082_936, 217_240),
        (164_126_045, 213_947),
        (259_632_748, 183_889),
        (685_179_834, 120_292),
        (1_014_981_507, 94_540),
        (1_202_601_458, 83_424),
        (1_224_058_563, 82_265),
        (1_336_062_640, 76_528),
        (1_755_069_281, 58_650),
        (2_461_523_402, 36_482),
        (2_493_010_456, 35_648),
        (2_617_440_818, 32_456),
        (2_673_712_097, 31_063),
        (2_677_508_968, 30_970),
        (3_097_681_984, 21_416),
        (3_321_705_326, 16_840),
        (3_475_915_655, 13_866),
        (3_497_355_929, 13_463),
        (3_662_849_385, 10_434),
        (3_905_871_239, 6_223),
        (3_959_457_281, 5_331),
        (3_981_267_077, 4_971),
        (4_228_992_983, 1_015),
    ];
    for (u, budget) in reference {
        assert_eq!(draw_budget(u), budget, "draw_budget({u})");
    }
}

/// A splitmix64 stream, the test's own source of uniform `u32`s.
struct SplitMix64(u64);

impl SplitMix64 {
    fn next_u32(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        u32::try_from(z >> 32).expect("the high half fits a u32")
    }
}

const DRAWS: u32 = 100_000;
const DRAW_SEED: u64 = 0x2612_04A1_C0DE_5EED;

/// The step on which a budget empties at `cost` per step, within `bound` steps.
fn steps_to_fire(budget: u32, cost: u32, bound: u32) -> Option<u32> {
    let mut left = budget;
    for step in 1..=bound {
        left = left.saturating_sub(cost);
        if left == 0 {
            return Some(step);
        }
    }
    None
}

/// Budgets drawn from seeded `u` and walked at one rate fire after a geometric
/// number of steps with `p = rate / 1000`: chi-square over bins 1..=30 below the
/// 0.999 quantile at 29 degrees of freedom, and the mean within 1 % of 1000/rate.
fn assert_fires_geometrically(rate: u16, bound: u32) {
    let cost = encounter_cost(rate);
    let p = f64::from(rate) / 1000.0;
    let mut rng = SplitMix64(DRAW_SEED);
    let mut bins = [0u32; 31];
    let mut total_steps: u32 = 0;
    for _ in 0..DRAWS {
        let budget = draw_budget(rng.next_u32());
        let steps = steps_to_fire(budget, cost, bound)
            .unwrap_or_else(|| panic!("a budget of {budget} fired within {bound} steps"));
        total_steps += steps;
        if steps <= 30 {
            bins[usize::try_from(steps).expect("a small count")] += 1;
        }
    }
    let n = f64::from(DRAWS);
    let mut chi_square = 0.0;
    for k in 1u8..=30 {
        let expected = n * p * (1.0 - p).powi(i32::from(k) - 1);
        let observed = f64::from(bins[usize::from(k)]);
        chi_square += (observed - expected).powi(2) / expected;
    }
    assert!(
        chi_square < 58.301,
        "rate {rate}: chi-square {chi_square} over 30 bins; bins {bins:?}"
    );
    let mean = f64::from(total_steps) / n;
    let expected_mean = 1000.0 / f64::from(rate);
    assert!(
        (mean - expected_mean).abs() <= expected_mean * 0.01,
        "rate {rate}: mean {mean} vs {expected_mean}"
    );
}

/// At rate 200 the step count is geometric with p = 0.2; every budget fires within 100 steps.
#[test]
fn budgets_fire_geometrically_at_rate_200_wr261204i_2() {
    assert_fires_geometrically(200, 100);
}

/// At rate 150 the step count is geometric with p = 0.15; every budget fires within 137 steps.
#[test]
fn budgets_fire_geometrically_at_rate_150_wr261204i_2() {
    assert_fires_geometrically(150, 137);
}

// ===========================================================================
// The predicted stop
// ===========================================================================

const ZONE_A: u32 = 10;
const ZONE_B: u32 = 11;
const NO_MAP_ZONE: u32 = 99;

/// Zone A, 7x5 (rate 200; bands 3..=8 and 14..=16):
///   y0 #######
///   y1 #.~~~.#   (5,1) warps to zone B (1,1)
///   y2 #~#.~.#
///   y3 #.~~..#   (3,3), a grass tile, warps within zone A to (1,3)
///   y4 #######
fn zone_a_def(east_warp_to: u32) -> ZoneMapDef {
    ZoneMapDef {
        zone_id: ZONE_A,
        rows: ["#######", "#.~~~.#", "#~#.~.#", "#.~~..#", "#######"]
            .into_iter()
            .map(String::from)
            .collect(),
        warps: vec![
            WarpDef {
                from: tp(5, 1),
                to_zone: east_warp_to,
                to_tile: tp(1, 1),
            },
            WarpDef {
                from: tp(3, 3),
                to_zone: ZONE_A,
                to_tile: tp(1, 3),
            },
        ],
    }
}

/// Zone B, 6x4 (rate 150; band 5..=12):
///   y0 ######
///   y1 #.~~.#   (1,1), the arrival from zone A, warps back to zone A (5,1)
///   y2 #~~..#
///   y3 ######
fn zone_b_def() -> ZoneMapDef {
    ZoneMapDef {
        zone_id: ZONE_B,
        rows: ["######", "#.~~.#", "#~~..#", "######"]
            .into_iter()
            .map(String::from)
            .collect(),
        warps: vec![WarpDef {
            from: tp(1, 1),
            to_zone: ZONE_A,
            to_tile: tp(5, 1),
        }],
    }
}

fn fixture_maps() -> ZoneTileMaps {
    ZoneTileMaps::build(&[zone_a_def(ZONE_B), zone_b_def()])
}

fn fixture_tables() -> Vec<EncounterTable> {
    vec![
        EncounterTable {
            zone_id: ZONE_A,
            rates: grass_rate(200),
            entries: vec![entry(1, 3, 8), entry(2, 14, 16)],
        },
        EncounterTable {
            zone_id: ZONE_B,
            rates: grass_rate(150),
            entries: vec![entry(3, 5, 12)],
        },
    ]
}

/// The fixture's own fact: what a grass step in `zone` costs for a lead level.
fn fixture_grass_cost(zone: u32, lead: u8) -> u32 {
    match zone {
        ZONE_A if (3..=8).contains(&lead) || (14..=16).contains(&lead) => C200,
        ZONE_B if (5..=12).contains(&lead) => C150,
        _ => 0,
    }
}

/// Drains the pending inputs one tick at a time and reports the first tick a
/// wild battle starts on.
fn reference_stop(
    maps: &ZoneTileMaps,
    start: CharacterState,
    start_zone: u32,
    hint: Option<EncounterHint>,
    pending: &[MoveInput],
    lead: u8,
    max_in_flight: u8,
) -> Option<PredictedStop> {
    let hint = hint?;
    let mut state = start;
    let mut zone = start_zone;
    let mut budget = hint.left;
    let mut grace = hint.grace;
    for (index, input) in pending.iter().enumerate() {
        let map = maps.get(zone).ok()?;
        let mut next = apply_move(&state, *input, map, Millis(0));
        let moved = next.pos != state.pos;
        let warp = if moved {
            map.warp_at(next.pos).cloned()
        } else {
            None
        };
        let cost = if warp.is_none() && moved && map.is_grass(next.pos) {
            fixture_grass_cost(zone, lead)
        } else {
            0
        };
        budget = budget.saturating_sub(cost);
        grace = grace.saturating_sub(1);
        if let Some(w) = warp {
            next.pos = w.to_tile;
            next.action = ActionState::Idle;
            zone = w.to_zone;
            grace = max_in_flight + 1;
        }
        state = next;
        if cost > 0 && budget == 0 && grace == 0 {
            return Some(PredictedStop {
                input_index: index,
                zone_id: zone,
                tile: state.pos,
            });
        }
    }
    None
}

fn predict_in(
    maps: &ZoneTileMaps,
    start: CharacterState,
    zone: u32,
    hint: Option<EncounterHint>,
    pending: &[MoveInput],
    lead: u8,
    max_in_flight: u8,
) -> Option<PredictedStop> {
    let tables = fixture_tables();
    let content = EncounterContent {
        maps,
        tables: &tables,
    };
    predicted_stop(
        &start,
        zone,
        hint,
        pending,
        &content,
        lead,
        CostState::default(),
        max_in_flight,
    )
}

/// The fold over the two-zone fixture.
fn predict(
    start: CharacterState,
    zone: u32,
    hint: Option<EncounterHint>,
    pending: &[MoveInput],
    lead: u8,
    max_in_flight: u8,
) -> Option<PredictedStop> {
    predict_in(
        &fixture_maps(),
        start,
        zone,
        hint,
        pending,
        lead,
        max_in_flight,
    )
}

fn at(x: i32, y: i32, facing: Direction) -> CharacterState {
    CharacterState {
        pos: tp(x, y),
        facing,
        action: ActionState::Idle,
        move_started_at: Millis(0),
    }
}

fn hint(left: u32, grace: u8) -> Option<EncounterHint> {
    Some(EncounterHint { left, grace })
}

fn stop(input_index: usize, zone_id: u32, tile: TilePos) -> Option<PredictedStop> {
    Some(PredictedStop {
        input_index,
        zone_id,
        tile,
    })
}

const N: MoveInput = MoveInput::Step(Direction::North);
const S: MoveInput = MoveInput::Step(Direction::South);
const E: MoveInput = MoveInput::Step(Direction::East);
const W: MoveInput = MoveInput::Step(Direction::West);

/// A straight grass walk fires on the exact input whose cost empties `left`.
#[test]
fn a_grass_walk_fires_on_the_input_that_empties_left_wr261204i_4() {
    let start = at(1, 1, Direction::East);
    let walk = [E, E, E];
    assert_eq!(
        predict(start, ZONE_A, hint(C200, 0), &walk, 5, 2),
        stop(0, ZONE_A, tp(2, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(2 * C200 - 1, 0), &walk, 5, 2),
        stop(1, ZONE_A, tp(3, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(2 * C200, 0), &walk, 5, 2),
        stop(1, ZONE_A, tp(3, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(2 * C200 + 1, 0), &walk, 5, 2),
        stop(2, ZONE_A, tp(4, 1))
    );
}

/// A bump into a wall, standing on grass, costs nothing.
#[test]
fn a_bump_on_grass_costs_nothing_wr261204i_4() {
    assert_eq!(
        predict(at(1, 2, Direction::West), ZONE_A, hint(1, 0), &[W], 5, 2),
        None
    );
    assert_eq!(
        predict(at(1, 1, Direction::East), ZONE_A, hint(1, 0), &[E], 5, 2),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A bump spends one grace: after it, the next grass step fires.
#[test]
fn a_bump_spends_one_grace_wr261204i_4() {
    assert_eq!(
        predict(
            at(1, 1, Direction::North),
            ZONE_A,
            hint(C200, 2),
            &[N, E],
            5,
            2
        ),
        stop(1, ZONE_A, tp(2, 1))
    );
}

/// A `Face` toward a direction not faced turns in place, costing nothing and
/// spending one grace; a `Face` toward the faced direction is a step.
#[test]
fn a_face_turns_in_place_or_steps_wr261204i_4() {
    let face_east = MoveInput::Face(Direction::East);
    assert_eq!(
        predict(
            at(1, 1, Direction::North),
            ZONE_A,
            hint(0, 0),
            &[face_east],
            5,
            2
        ),
        None
    );
    assert_eq!(
        predict(
            at(1, 1, Direction::East),
            ZONE_A,
            hint(0, 0),
            &[face_east],
            5,
            2
        ),
        stop(0, ZONE_A, tp(2, 1))
    );
    assert_eq!(
        predict(
            at(1, 1, Direction::North),
            ZONE_A,
            hint(C200, 2),
            &[face_east, face_east],
            5,
            2
        ),
        stop(1, ZONE_A, tp(2, 1))
    );
}

/// A `Jump` onto grass costs; a jump in place on grass does not.
#[test]
fn a_jump_onto_grass_costs_wr261204i_4() {
    assert_eq!(
        predict(
            at(1, 1, Direction::East),
            ZONE_A,
            hint(C200, 0),
            &[MoveInput::Jump],
            5,
            2
        ),
        stop(0, ZONE_A, tp(2, 1))
    );
    assert_eq!(
        predict(
            at(1, 2, Direction::West),
            ZONE_A,
            hint(1, 0),
            &[MoveInput::Jump],
            5,
            2
        ),
        None
    );
}

/// With `left` already 0, grace 2, 1 and 0 fire on input index 1, 0 and 0.
#[test]
fn left_0_fires_once_the_grace_is_spent_wr261204i_4() {
    let start = at(1, 1, Direction::East);
    let walk = [E, E, E];
    assert_eq!(
        predict(start, ZONE_A, hint(0, 2), &walk, 5, 2),
        stop(1, ZONE_A, tp(3, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(0, 1), &walk, 5, 2),
        stop(0, ZONE_A, tp(2, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(0, 0), &walk, 5, 2),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A warp step costs nothing and relatches the grace: the first fire after it is
/// `max_in_flight + 1` inputs later, in the destination zone.
#[test]
fn a_warp_relatches_the_grace_to_one_more_than_in_flight_wr261204i_4() {
    let start = at(4, 1, Direction::East);
    let walk = [E, E, E, W, S, W];
    assert_eq!(
        predict(start, ZONE_A, hint(0, 0), &walk, 5, 2),
        stop(3, ZONE_B, tp(2, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(0, 0), &walk, 5, 3),
        stop(4, ZONE_B, tp(2, 2))
    );
    assert_eq!(predict(start, ZONE_A, hint(0, 0), &[E], 5, 2), None);
}

/// A step onto a warp source that is a grass tile costs nothing.
#[test]
fn a_warp_onto_a_grass_source_costs_nothing_wr261204i_4() {
    assert_eq!(
        predict(
            at(2, 3, Direction::East),
            ZONE_A,
            hint(3 * C200, 0),
            &[E, N, S, N, S, N],
            5,
            2
        ),
        stop(5, ZONE_A, tp(1, 2))
    );
}

/// A warp within one zone relatches the grace too.
#[test]
fn a_same_zone_warp_relatches_wr261204i_4() {
    assert_eq!(
        predict(
            at(2, 3, Direction::East),
            ZONE_A,
            hint(0, 0),
            &[E, N, S, N],
            5,
            2
        ),
        stop(3, ZONE_A, tp(1, 2))
    );
}

/// An arrival tile that is itself a warp source does not warp again.
#[test]
fn an_arrival_on_a_warp_source_does_not_warp_again_wr261204i_4() {
    assert_eq!(
        predict(
            at(4, 1, Direction::East),
            ZONE_A,
            hint(0, 0),
            &[E, S, E, N],
            5,
            2
        ),
        stop(3, ZONE_B, tp(2, 1))
    );
}

/// The walk every `None` case varies one input of, and its stop.
fn firing_walk(
    zone: u32,
    hint: Option<EncounterHint>,
    pending: &[MoveInput],
    lead: u8,
) -> Option<PredictedStop> {
    predict(at(1, 1, Direction::East), zone, hint, pending, lead, 2)
}

/// No hint gives no stop.
#[test]
fn no_hint_gives_none_wr261204i_4() {
    assert_eq!(firing_walk(ZONE_A, None, &[E], 5), None);
    assert_eq!(
        firing_walk(ZONE_A, hint(C200, 0), &[E], 5),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A lead level of 0 gives no stop.
#[test]
fn lead_level_0_gives_none_wr261204i_4() {
    assert_eq!(firing_walk(ZONE_A, hint(C200, 0), &[E], 0), None);
    assert_eq!(
        firing_walk(ZONE_A, hint(C200, 0), &[E], 3),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A lead outside every band of the zone gives no stop.
#[test]
fn a_lead_outside_every_band_gives_none_wr261204i_4() {
    for lead in [2u8, 9, 13, 17] {
        assert_eq!(
            firing_walk(ZONE_A, hint(C200, 0), &[E], lead),
            None,
            "lead {lead}"
        );
    }
    assert_eq!(
        firing_walk(ZONE_A, hint(C200, 0), &[E], 15),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A row in a zone with no map gives no stop.
#[test]
fn an_unknown_row_zone_gives_none_wr261204i_4() {
    assert_eq!(firing_walk(77, hint(C200, 0), &[E], 5), None);
    assert_eq!(
        firing_walk(ZONE_A, hint(C200, 0), &[E], 5),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// No pending inputs give no stop, even with nothing left and no grace.
#[test]
fn an_empty_pending_list_gives_none_wr261204i_4() {
    assert_eq!(firing_walk(ZONE_A, hint(0, 0), &[], 5), None);
    assert_eq!(
        firing_walk(ZONE_A, hint(0, 0), &[E], 5),
        stop(0, ZONE_A, tp(2, 1))
    );
}

/// A warp into a zone with no map gives no stop.
#[test]
fn a_warp_into_a_zone_with_no_map_gives_none_wr261204i_4() {
    let walk = [E, E, E, W];
    let no_map = ZoneTileMaps::build(&[zone_a_def(NO_MAP_ZONE), zone_b_def()]);
    assert_eq!(
        predict_in(
            &no_map,
            at(4, 1, Direction::East),
            ZONE_A,
            hint(0, 0),
            &walk,
            5,
            2
        ),
        None
    );
    assert_eq!(
        predict(at(4, 1, Direction::East), ZONE_A, hint(0, 0), &walk, 5, 2),
        stop(3, ZONE_B, tp(2, 1))
    );
}

/// Shipped zone 0: one step onto tall grass with exactly C(200) left and no grace
/// fires on that tile at lead 5, and gives no stop at lead 9.
#[test]
fn shipped_zone_0_fires_on_the_grass_step_at_lead_5_only_wr261204i_4() {
    let maps = ZoneTileMaps::build(&load_zone_maps().expect("shipped zone maps parse"));
    let tables = load_encounters().expect("shipped encounters parse");
    let content = EncounterContent {
        maps: &maps,
        tables: &tables,
    };
    let (from, d, grass) = step_onto_grass(maps.get(0).expect("zone 0 has a map"));
    let start = CharacterState {
        pos: from,
        facing: d,
        action: ActionState::Idle,
        move_started_at: Millis(0),
    };
    let fold = |lead: u8| {
        predicted_stop(
            &start,
            0,
            hint(14_624, 0),
            &[MoveInput::Step(d)],
            &content,
            lead,
            CostState::default(),
            MAX_INPUTS_IN_FLIGHT,
        )
    };
    assert_eq!(fold(5), stop(0, 0, grass));
    assert_eq!(fold(9), None);
}

/// Replays `pending` on `map` from `start` and asserts that every input moves,
/// lands on grass exactly when `onto_grass`, and lands on no warp source.
fn assert_walk_moves(
    map: &TileMap,
    start: CharacterState,
    pending: &[MoveInput],
    onto_grass: bool,
) {
    let mut state = start;
    for (i, input) in pending.iter().enumerate() {
        let next = apply_move(&state, *input, map, Millis(0));
        assert_ne!(next.pos, state.pos, "input {i} moves");
        assert_eq!(map.is_grass(next.pos), onto_grass, "input {i} onto grass");
        assert!(
            map.warp_at(next.pos).is_none(),
            "input {i} lands on no warp"
        );
        state = next;
    }
}

/// The fixture's own fact: an east step from zone A (4,1) is the warp to zone B (1,1).
fn assert_east_warp_to_zone_b(maps: &ZoneTileMaps) {
    let warp = maps
        .get(ZONE_A)
        .expect("zone A has a map")
        .warp_at(tp(5, 1))
        .expect("(5,1) is a warp source");
    assert_eq!((warp.to_zone, warp.to_tile), (ZONE_B, tp(1, 1)));
}

/// The inputs after arriving on zone B (1,1): east onto (2,1), then east and west
/// between the grass tiles (3,1) and (2,1).
fn zone_b_grass_shuttle(len: usize) -> Vec<MoveInput> {
    (1..=len)
        .map(|k| if k == 1 || k % 2 == 0 { E } else { W })
        .collect()
}

/// With `max_in_flight` 255 a warp sets the grace to 255: the first fire is the
/// 255th input after the warp, and the walk one input shorter gives no stop.
#[test]
fn a_warp_relatch_saturates_at_255_wr261204i_4() {
    let maps = fixture_maps();
    assert_east_warp_to_zone_b(&maps);
    let shuttle = zone_b_grass_shuttle(255);
    assert_walk_moves(
        maps.get(ZONE_B).expect("zone B has a map"),
        at(1, 1, Direction::East),
        &shuttle,
        true,
    );
    let mut walk = vec![E];
    walk.extend(shuttle);
    assert_eq!(walk.len(), 256);
    let start = at(4, 1, Direction::East);
    assert_eq!(
        predict(start, ZONE_A, hint(C150, 0), &walk, 5, 255),
        stop(255, ZONE_B, tp(2, 1))
    );
    assert_eq!(
        predict(start, ZONE_A, hint(C150, 0), &walk[..255], 5, 255),
        None
    );
}

/// After a warp each step costs the destination zone's C(150), not the starting
/// zone's C(200): with 4 x C(150) left the fire is on the fourth step after the warp.
#[test]
fn after_a_warp_a_step_costs_the_destination_zones_rate_wr261204i_4() {
    let maps = fixture_maps();
    assert_east_warp_to_zone_b(&maps);
    let walk = [E, E, E, W, E, W];
    assert_walk_moves(
        maps.get(ZONE_B).expect("zone B has a map"),
        at(1, 1, Direction::East),
        &walk[1..],
        true,
    );
    assert_eq!(
        predict(
            at(4, 1, Direction::East),
            ZONE_A,
            hint(42_604, 0),
            &walk,
            5,
            2
        ),
        stop(4, ZONE_B, tp(3, 1))
    );
}

/// With a rate listed for the `None` kind, a walk over floor gives no stop, while a
/// first step onto grass fires on input 0.
#[test]
fn a_rate_listed_for_the_none_kind_never_fires_on_floor_wr261204i_4() {
    let maps = fixture_maps();
    let tables = vec![EncounterTable {
        zone_id: ZONE_A,
        rates: grass_and_none_at_200(),
        entries: vec![entry(1, 3, 8)],
    }];
    let content = EncounterContent {
        maps: &maps,
        tables: &tables,
    };
    let start = at(4, 3, Direction::East);
    let floor_walk = [E, N, S, W];
    assert_walk_moves(
        maps.get(ZONE_A).expect("zone A has a map"),
        start,
        &floor_walk,
        false,
    );
    let fold = |pending: &[MoveInput]| {
        predicted_stop(
            &start,
            ZONE_A,
            hint(0, 0),
            pending,
            &content,
            5,
            CostState::default(),
            2,
        )
    };
    assert_eq!(fold(&floor_walk[..]), None);
    assert_eq!(fold(&[N][..]), stop(0, ZONE_A, tp(4, 2)));
}

/// Every walkable tile of both fixture zones, with its zone.
fn walkable_starts() -> Vec<(u32, TilePos)> {
    let maps = fixture_maps();
    let mut starts = Vec::new();
    for zone in [ZONE_A, ZONE_B] {
        let map = maps.get(zone).expect("fixture zone has a map");
        for y in 0..map.height {
            for x in 0..map.width {
                if map.is_walkable(tp(x, y)) {
                    starts.push((zone, tp(x, y)));
                }
            }
        }
    }
    starts
}

fn direction() -> impl Strategy<Value = Direction> {
    prop::sample::select(ALL_DIRECTIONS.to_vec())
}

fn move_input() -> impl Strategy<Value = MoveInput> {
    prop_oneof![
        direction().prop_map(MoveInput::Step),
        direction().prop_map(MoveInput::Face),
        Just(MoveInput::Jump),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 4096,
        rng_seed: RngSeed::Fixed(2_612_044),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// Over random walks the fold predicts exactly the stop a tick-by-tick drain
    /// of the same inputs reaches.
    #[test]
    fn predicted_stop_equals_a_tick_by_tick_drain_wr261204i_4(
        start_tile in prop::sample::select(walkable_starts()),
        facing in direction(),
        pending in prop::collection::vec(move_input(), 0..=12),
        left_pick in 0u8..9,
        random_left in 0u32..=4 * C200,
        grace in 0u8..=4,
        lead in prop::sample::select(vec![0u8, 2, 5, 9, 15]),
        max_in_flight in prop::sample::select(vec![2u8, 3]),
    ) {
        let (zone, pos) = start_tile;
        let c = if zone == ZONE_A { C200 } else { C150 };
        let left = match left_pick {
            0 => Some(0),
            1 => Some(1),
            2 => Some(c - 1),
            3 => Some(c),
            4 => Some(c + 1),
            5 => Some(2 * c),
            6 => Some(3 * c),
            7 => Some(random_left),
            _ => None,
        };
        let hint = left.map(|left| EncounterHint { left, grace });
        let start = CharacterState {
            pos,
            facing,
            action: ActionState::Idle,
            move_started_at: Millis(0),
        };
        let maps = fixture_maps();
        prop_assert_eq!(
            predict_in(&maps, start, zone, hint, &pending, lead, max_in_flight),
            reference_stop(&maps, start, zone, hint, &pending, lead, max_in_flight)
        );
    }
}
