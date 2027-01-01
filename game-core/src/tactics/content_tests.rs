//! bt-6 gating tests — BT6.1–BT6.6 (`tactics::content`). Written by the tester from the EARS
//! criteria, the frozen API in `content.rs` and the plan's geometry assignment.
//!
//! Two kinds of test live here:
//! - LIVE: the embedded RON registries (`battle_maps/`, `tactics_tuning.ron`) joined with the
//!   carried registries, where a `species/` row and a `skills/` row each hold their own `tactics`
//!   block, an `items/` row its `battle_use` and an `encounters/` row its `pack_weights` and
//!   `battle_map_pool` — exact values, not shapes;
//! - FIXTURE: tiny hand-built registries that isolate ONE rejection (each `TacticsContentError`
//!   variant with its offending id) and the documented check ORDER.
//!
//! `dmg_ref` oracle (hand-derived from `combat/damage.rs`, attack = defense, neutral, no STAB,
//! variance 100, no weather): `base = (2L/5 + 2) * P * A / D / 50 + 2` and every later step is the
//! identity, so `dmg_ref = (2L/5 + 2) * P / 50 + 2` in integer arithmetic:
//!   L5   (k = 4):  P20 -> 80/50 + 2 = 3     P65 -> 260/50 + 2 = 7
//!   L50  (k = 22): P20 -> 440/50 + 2 = 10   P65 -> 1430/50 + 2 = 30
//!   L100 (k = 42): P20 -> 840/50 + 2 = 18   P65 -> 2730/50 + 2 = 56

use std::collections::{BTreeMap, BTreeSet};

use super::ai::Stance;
use super::content::*;
use super::economy::Tier;
use super::encounter::PackWeights;
use super::geometry::{Cell, FfFilter, Origin, Shape, SkillGeometry};
use super::map::{validate_battle_map, BattleMapDef, MapError, TileDef};
use super::movement::{MoveClass, Terrain};
use super::resolve::{SkillTactics, UnitKit};
use super::tuning::{TacticsTuning, TuningError};
use crate::combat::ability::StatusKind;
use crate::combat::weather::WeatherKind;
use crate::content::{
    load_encounters, load_items, load_skills, load_species, ItemDef, SkillDef, Species,
};
use crate::fixtures;
use crate::monster::types::{Affinity, Level, StatBlock};
use crate::taming::types::{EncounterEntry, EncounterTable, KindRate};
use crate::types::EncounterKind;

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

fn geom(min: u8, max: u8, shape: Shape, radius: u8) -> SkillGeometry {
    SkillGeometry {
        range_min: min,
        range_max: max,
        origin: Origin::TargetUnit,
        shape,
        radius,
        ff_filter: FfFilter::Enemies,
    }
}

/// A plain single-target band.
fn band(min: u8, max: u8) -> SkillGeometry {
    geom(min, max, Shape::Single, 0)
}

/// A skill's `tactics` block with a plain single-target band.
fn row(tier: Tier, min: u8, max: u8) -> TacticsSkillDef {
    row_geom(tier, band(min, max))
}

fn row_geom(tier: Tier, g: SkillGeometry) -> TacticsSkillDef {
    TacticsSkillDef {
        tier,
        range_min: g.range_min,
        range_max: g.range_max,
        origin: g.origin,
        shape: g.shape,
        radius: g.radius,
        ff_filter: g.ff_filter,
    }
}

/// A block the geometry check refuses: `Single` takes no radius.
fn bad_row() -> TacticsSkillDef {
    row_geom(Tier::Light, geom(1, 1, Shape::Single, 1))
}

fn skill_with(
    id: u32,
    power: u16,
    accuracy: u8,
    affinity: Affinity,
    tactics: TacticsSkillDef,
) -> SkillDef {
    SkillDef {
        tactics,
        ..fixtures::skill(id, affinity, power, accuracy)
    }
}

fn species_with(id: u32, speed: u16, tactics: TacticsSpeciesDef) -> Species {
    let base_stats = StatBlock {
        hp: 50,
        attack: 50,
        defense: 50,
        speed,
        sp_attack: 50,
        sp_defense: 50,
    };
    Species {
        tactics,
        ..fixtures::species(id, Affinity::Fire, base_stats)
    }
}

/// A species with valid levers and this kit.
fn species_kit(id: u32, speed: u16, kit: [u32; 2]) -> Species {
    species_with(id, speed, levers(kit))
}

/// A species with a valid kit whose one fault is a `signature`.
fn dormant_species(id: u32) -> Species {
    let tactics = TacticsSpeciesDef {
        signature: Some(2),
        ..levers([1, 2])
    };
    species_with(id, 40, tactics)
}

/// A species' `tactics` block with valid levers and this kit.
fn levers(kit: [u32; 2]) -> TacticsSpeciesDef {
    TacticsSpeciesDef {
        movement: MoveClass::Walk,
        role: Role::Striker,
        stance: Stance::Aggressive,
        kit,
        signature: None,
        footprint: 1,
    }
}

fn item(id: u32, cure: Option<StatusKind>) -> ItemDef {
    ItemDef {
        cure_status: cure,
        ..fixtures::item(id)
    }
}

fn reach() -> TacticsItemDef {
    TacticsItemDef {
        range: 1,
        target_filter: ItemTarget::Ally,
    }
}

/// A battle-usable item: a cure and a reach.
fn usable(id: u32, cure: StatusKind) -> ItemDef {
    ItemDef {
        battle_use: Some(reach()),
        ..item(id, Some(cure))
    }
}

fn weights(one: u16, two: u16, three: u16) -> PackWeights {
    PackWeights { one, two, three }
}

/// An encounter table with these pack weights and this map pool, and no rates or entries.
fn zrow(zone_id: u32, w: PackWeights, pool: Vec<u32>) -> EncounterTable {
    EncounterTable {
        pack_weights: w,
        battle_map_pool: pool,
        ..fixtures::encounter_table(zone_id, vec![], vec![])
    }
}

fn plain_tiles(n: usize) -> Vec<TileDef> {
    vec![
        TileDef {
            terrain: Terrain::Plain,
            elevation: 0,
            blocks_los: false,
        };
        n
    ]
}

/// A valid 7x7 all-Plain map (opposing spawns 4..=8 apart, one Walk component).
fn map7() -> BattleMapDef {
    BattleMapDef {
        width: 7,
        height: 7,
        tiles: plain_tiles(49),
        spawn_a: vec![
            Cell { x: 1, y: 1 },
            Cell { x: 1, y: 3 },
            Cell { x: 1, y: 5 },
        ],
        spawn_b: vec![
            Cell { x: 5, y: 1 },
            Cell { x: 5, y: 3 },
            Cell { x: 5, y: 5 },
        ],
    }
}

/// A map bt-1's validator rejects with `Width(5)` (width is the first rule).
fn bad_map_width5() -> BattleMapDef {
    BattleMapDef { width: 5, ..map7() }
}

fn mentry(id: u32, pvp: bool, map: BattleMapDef) -> BattleMapEntry {
    BattleMapEntry {
        id,
        name: format!("Map{id}"),
        pvp,
        map,
    }
}

/// `build_kits` with no species, so only the checks of each skill's `tactics` block run.
fn build_skills_only(skills: &[SkillDef]) -> Result<Vec<SpeciesTactics>, TacticsContentError> {
    build_kits(&[], skills)
}

/// [`build_skills_only`] on one skill with this `tactics` block.
fn build_one_skill(
    id: u32,
    tactics: TacticsSkillDef,
) -> Result<Vec<SpeciesTactics>, TacticsContentError> {
    build_skills_only(&[skill_with(id, 20, 100, Affinity::Fire, tactics)])
}

/// Skills 1 (Light, Fire, power 20, acc 100, Poison) and 2 (Heavy, Water, power 70, acc 95).
/// 70 is the smallest Heavy power with heavy > 2 x light at every level 5..=100 (65 fails at L8).
/// Light = r1..2 Single (lance), Heavy = r2..3 Single: distinct bands, a melee skill, and
/// `LongRangeMin`-clean (max 3 has min 2).
fn base_skills() -> Vec<SkillDef> {
    vec![
        SkillDef {
            applies_status: Some(StatusKind::Poison),
            ..skill_with(1, 20, 100, Affinity::Fire, row(Tier::Light, 1, 2))
        },
        skill_with(2, 70, 95, Affinity::Water, row(Tier::Heavy, 2, 3)),
    ]
}

/// [`base_skills`] and two weather setters: 3 (Light, Rain) and 4 (Heavy, Sun).
fn skills_with_setters() -> Vec<SkillDef> {
    let mut skills = base_skills();
    let mut rain_light = skill_with(3, 20, 100, Affinity::Water, row(Tier::Light, 1, 1));
    rain_light.sets_weather = Some(WeatherKind::Rain);
    let mut sun_heavy = skill_with(4, 65, 95, Affinity::Fire, row(Tier::Heavy, 2, 3));
    sun_heavy.sets_weather = Some(WeatherKind::Sun);
    skills.push(rain_light);
    skills.push(sun_heavy);
    skills
}

// ---------------------------------------------------------------------------
// Live-content bundle
// ---------------------------------------------------------------------------

struct Live {
    species: Vec<Species>,
    skills: Vec<SkillDef>,
    items: Vec<ItemDef>,
    encounters: Vec<EncounterTable>,
    maps: Vec<BattleMapEntry>,
    tuning: TacticsTuning,
}

fn live() -> Live {
    Live {
        species: load_species().expect("species RON"),
        skills: load_skills().expect("skills RON"),
        items: load_items().expect("items RON"),
        encounters: load_encounters().expect("encounters RON"),
        maps: load_battle_maps().expect("battle_maps RON"),
        tuning: load_tactics_tuning().expect("tactics_tuning RON"),
    }
}

fn live_kits(l: &Live) -> Vec<SpeciesTactics> {
    build_kits(&l.species, &l.skills).expect("live build_kits")
}

/// Species id -> (`signature`, `footprint`) as the live rows spell them; a repeated id panics.
fn live_levers(l: &Live) -> BTreeMap<u32, (Option<u32>, u8)> {
    let mut map = BTreeMap::new();
    for sp in &l.species {
        let id = sp.id;
        assert!(
            map.insert(id, (sp.tactics.signature, sp.tactics.footprint))
                .is_none(),
            "species {id} twice"
        );
    }
    map
}

/// The shipped battle-usable items as (item id, range, target filter), in id order.
fn live_battle_uses(l: &Live) -> Vec<(u32, u8, ItemTarget)> {
    let mut uses: Vec<_> = l
        .items
        .iter()
        .filter_map(|i| i.battle_use.map(|b| (i.id, b.range, b.target_filter)))
        .collect();
    uses.sort_unstable_by_key(|u| u.0);
    uses
}

/// Every shipped encounter table as (zone id, pack weights, battle-map pool), in registry order.
fn live_zone_packs(l: &Live) -> Vec<(u32, PackWeights, Vec<u32>)> {
    l.encounters
        .iter()
        .map(|z| (z.zone_id, z.pack_weights, z.battle_map_pool.clone()))
        .collect()
}

fn skill_by_id(l: &Live, id: u32) -> &SkillDef {
    l.skills
        .iter()
        .find(|s| s.id == id)
        .unwrap_or_else(|| panic!("live skill {id}"))
}

fn tskill_by_id(l: &Live, id: u32) -> &TacticsSkillDef {
    &skill_by_id(l, id).tactics
}

// ---------------------------------------------------------------------------
// Fixture registries for validate_tactics_content (everything valid)
// ---------------------------------------------------------------------------

struct Fx {
    species: Vec<Species>,
    skills: Vec<SkillDef>,
    items: Vec<ItemDef>,
    encounters: Vec<EncounterTable>,
    maps: Vec<BattleMapEntry>,
    tuning: TacticsTuning,
}

impl Fx {
    fn good() -> Fx {
        Fx {
            species: vec![species_kit(1, 40, [1, 2])],
            skills: base_skills(),
            items: vec![item(1, None), usable(3, StatusKind::Poison)],
            encounters: vec![zrow(0, PackWeights::DEFAULT, vec![1])],
            maps: vec![mentry(1, false, map7())],
            tuning: TacticsTuning::DESIGN,
        }
    }

    fn reg(&self) -> TacticsRegistries<'_> {
        TacticsRegistries {
            species: &self.species,
            skills: &self.skills,
            items: &self.items,
            encounters: &self.encounters,
            battle_maps: &self.maps,
            tuning: &self.tuning,
        }
    }

    fn validate(&self) -> Result<Vec<SpeciesTactics>, TacticsContentError> {
        validate_tactics_content(&self.reg())
    }
}

// ---------------------------------------------------------------------------
// Lint fixtures (already-joined kits)
// ---------------------------------------------------------------------------

fn st(id: u32, tier: Tier, power: u16, geometry: SkillGeometry) -> SkillTactics {
    SkillTactics {
        skill_id: id,
        tier,
        affinity: Affinity::Fire,
        power,
        accuracy: 100,
        applies_status: None,
        geometry,
    }
}

fn kit(
    species_id: u32,
    base_speed: u16,
    light: SkillTactics,
    heavy: SkillTactics,
) -> SpeciesTactics {
    SpeciesTactics {
        species_id,
        base_speed,
        movement: MoveClass::Walk,
        role: Role::Striker,
        stance: Stance::Aggressive,
        light,
        heavy,
    }
}

/// Light (id 1, power 20, geometry `lg`), Heavy (id 2, power 70, geometry `hg`).
fn std_kit(
    species_id: u32,
    base_speed: u16,
    lg: SkillGeometry,
    hg: SkillGeometry,
) -> SpeciesTactics {
    kit(
        species_id,
        base_speed,
        st(1, Tier::Light, 20, lg),
        st(2, Tier::Heavy, 70, hg),
    )
}

// ===========================================================================
// Each skill's `tactics` block + the skill retune
// ===========================================================================

/// The loaded skills are the 15 shipped ids, each once.
#[test]
fn loaded_skill_roster_is_the_15_shipped_ids_bt6_1() {
    let l = live();
    let mut loaded: Vec<u32> = l.skills.iter().map(|s| s.id).collect();
    loaded.sort_unstable();
    assert_eq!(
        loaded,
        vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 40, 41, 42, 43],
        "the loaded skill roster is the 15 shipped ids"
    );
}

/// The Lights (1 Ember, 3 Water Gun, 40 Spark, 42 Glimmer, 4 Aqua Jet, 5 Vine Whip) and 11 Toxic
/// Sting are power 20 and tier Light.
#[test]
fn lights_are_power_20_and_tier_light_bt6_1() {
    let l = live();
    for id in [1u32, 3, 40, 42, 4, 5, 11] {
        assert_eq!(skill_by_id(&l, id).power, 20, "skill {id} power");
        assert_eq!(tskill_by_id(&l, id).tier, Tier::Light, "skill {id} tier");
    }
}

/// The Heavies (2, 6, 41, 43) are tier Heavy, power in 65..=75, and exactly 70 each (70 is the
/// smallest power with heavy > 2 x light at every level; Razor Leaf (6) is retuned to 70).
#[test]
fn heavies_are_tier_heavy_with_power_exactly_70_bt6_1() {
    let l = live();
    for id in [2u32, 6, 41, 43] {
        let power = skill_by_id(&l, id).power;
        assert!(
            (65..=75).contains(&power),
            "heavy skill {id} power {power} must be in 65..=75"
        );
        assert_eq!(power, 70, "heavy skill {id} power");
        assert_eq!(tskill_by_id(&l, id).tier, Tier::Heavy, "skill {id} tier");
    }
    assert_eq!(skill_by_id(&l, 6).power, 70, "Razor Leaf is retuned to 70");
}

/// The weather setters (7..=10) appear in no species kit.
#[test]
fn weather_setters_are_in_no_kit_bt6_1() {
    let l = live();
    for id in [7u32, 8, 9, 10] {
        assert!(
            skill_by_id(&l, id).sets_weather.is_some(),
            "skill {id} is a weather setter"
        );
        for sp in &l.species {
            assert!(
                !sp.tactics.kit.contains(&id),
                "species {} kit {:?} must not carry weather setter {id}",
                sp.id,
                sp.tactics.kit
            );
        }
    }
}

/// The retune is values-only for accuracy: the full id -> accuracy table is the pre-retune one.
#[test]
fn skill_accuracy_is_unchanged_by_the_retune_bt6_1() {
    let l = live();
    let expected: [(u32, u8); 15] = [
        (1, 100),
        (2, 95),
        (3, 100),
        (4, 100),
        (5, 100),
        (6, 95),
        (7, 100),
        (8, 100),
        (9, 90),
        (10, 90),
        (11, 100),
        (40, 100),
        (41, 95),
        (42, 100),
        (43, 90),
    ];
    let got: Vec<(u32, u8)> = {
        let mut v: Vec<(u32, u8)> = l.skills.iter().map(|s| (s.id, s.accuracy)).collect();
        v.sort_unstable();
        v
    };
    assert_eq!(got, expected.to_vec());
}

/// `geometry()` copies every geometry field of the row (and only those).
#[test]
fn tactics_skill_geometry_copies_every_field_bt6_1() {
    let r = TacticsSkillDef {
        tier: Tier::Heavy,
        range_min: 2,
        range_max: 3,
        origin: Origin::Caster,
        shape: Shape::Diamond,
        radius: 1,
        ff_filter: FfFilter::AllButSelf,
    };
    assert_eq!(
        r.geometry(),
        SkillGeometry {
            range_min: 2,
            range_max: 3,
            origin: Origin::Caster,
            shape: Shape::Diamond,
            radius: 1,
            ff_filter: FfFilter::AllButSelf,
        }
    );
}

/// `of` puts the tier and every geometry field in its own place, and `geometry()` undoes it.
#[test]
fn tactics_skill_of_a_tier_and_geometry_round_trips() {
    let g = SkillGeometry {
        range_min: 2,
        range_max: 3,
        origin: Origin::Caster,
        shape: Shape::Diamond,
        radius: 1,
        ff_filter: FfFilter::AllButSelf,
    };
    let r = TacticsSkillDef::of(Tier::Heavy, g);
    assert_eq!(
        r,
        TacticsSkillDef {
            tier: Tier::Heavy,
            range_min: 2,
            range_max: 3,
            origin: Origin::Caster,
            shape: Shape::Diamond,
            radius: 1,
            ff_filter: FfFilter::AllButSelf,
        }
    );
    assert_eq!(r.geometry(), g);
}

/// The first bad skill of the slice is reported, whatever its id and whichever check it fails.
#[test]
fn build_kits_checks_skills_in_slice_order() {
    let long = skill_with(9, 20, 100, Affinity::Fire, row(Tier::Light, 1, 3));
    let bad = skill_with(4, 20, 100, Affinity::Fire, bad_row());
    assert_eq!(
        build_skills_only(&[long.clone(), bad.clone()]),
        Err(TacticsContentError::LongRangeMin(9))
    );
    assert_eq!(
        build_skills_only(&[bad, long]),
        Err(TacticsContentError::BadGeometry(4))
    );
}

/// A skill that no kit names is checked too, also behind a good one.
#[test]
fn build_kits_checks_a_skill_that_is_in_no_kit() {
    let good = skill_with(1, 20, 100, Affinity::Fire, row(Tier::Light, 1, 1));
    let bad = skill_with(2, 20, 100, Affinity::Fire, bad_row());
    assert_eq!(
        build_skills_only(&[good, bad]),
        Err(TacticsContentError::BadGeometry(2))
    );
}

/// A weather setter's `tactics` block is checked like any other skill's.
#[test]
fn build_kits_checks_the_row_of_a_weather_setter() {
    let setter = |tactics| SkillDef {
        sets_weather: Some(WeatherKind::Rain),
        ..skill_with(3, 20, 100, Affinity::Water, tactics)
    };
    assert_eq!(
        build_skills_only(&[setter(bad_row())]),
        Err(TacticsContentError::BadGeometry(3))
    );
    assert_eq!(
        build_skills_only(&[setter(row(Tier::Light, 1, 1))]),
        Ok(vec![])
    );
}

/// A geometry `target_set` cannot run is `BadGeometry(skill_id)`: inverted range, a radius the
/// shape forbids, and the reserved Line shape.
#[test]
fn build_kits_rejects_unrunnable_geometry_bt6_1() {
    let cases: [(&str, SkillGeometry); 5] = [
        ("range_min > range_max", band(3, 2)),
        ("Single with radius 1", geom(1, 1, Shape::Single, 1)),
        ("Line (reserved)", geom(1, 1, Shape::Line, 0)),
        ("Cone (reserved)", geom(1, 1, Shape::Cone, 0)),
        ("Burst with radius 0", geom(0, 0, Shape::Burst, 0)),
    ];
    for (label, g) in cases {
        assert_eq!(
            build_one_skill(7, row_geom(Tier::Light, g)),
            Err(TacticsContentError::BadGeometry(7)),
            "{label}"
        );
    }
}

/// `range_max >= 3` needs `range_min == 2`: r2..3 is accepted, r1..3 and r3..3 are not.
#[test]
fn build_kits_enforces_long_range_min_of_two_bt6_1() {
    assert_eq!(
        build_one_skill(7, row(Tier::Light, 2, 3)),
        Ok(vec![]),
        "r2..3 is the legal long band"
    );
    assert_eq!(
        build_one_skill(7, row(Tier::Light, 1, 3)),
        Err(TacticsContentError::LongRangeMin(7)),
        "r1..3"
    );
    assert_eq!(
        build_one_skill(7, row(Tier::Light, 3, 3)),
        Err(TacticsContentError::LongRangeMin(7)),
        "r3..3"
    );
    // max 2 has no min constraint beyond the geometry's own.
    assert_eq!(
        build_one_skill(7, row(Tier::Light, 1, 2)),
        Ok(vec![]),
        "r1..2 is a lance, not a long band"
    );
}

/// `ff_filter = All` with `origin != TargetUnit` is `AllNeedsTargetOrigin(skill_id)`.
#[test]
fn build_kits_rejects_all_filter_without_target_origin_bt6_1() {
    let caster_all = SkillGeometry {
        range_min: 0,
        range_max: 0,
        origin: Origin::Caster,
        shape: Shape::Burst,
        radius: 1,
        ff_filter: FfFilter::All,
    };
    assert_eq!(
        build_one_skill(9, row_geom(Tier::Light, caster_all)),
        Err(TacticsContentError::AllNeedsTargetOrigin(9))
    );
    // Control: the same filter from a TargetUnit origin is legal.
    let target_all = SkillGeometry {
        origin: Origin::TargetUnit,
        range_min: 1,
        range_max: 1,
        ..caster_all
    };
    assert_eq!(
        build_one_skill(9, row_geom(Tier::Light, target_all)),
        Ok(vec![])
    );
}

/// Within one row: BadGeometry before LongRangeMin before AllNeedsTargetOrigin.
#[test]
fn per_row_skill_checks_run_geometry_then_long_range_then_all_bt6_1() {
    // r1..3 (LongRangeMin) AND Single radius 1 (BadGeometry): geometry first.
    let both = geom(1, 3, Shape::Single, 1);
    assert_eq!(
        build_one_skill(5, row_geom(Tier::Light, both)),
        Err(TacticsContentError::BadGeometry(5))
    );
    // r1..3 (LongRangeMin) AND All+Caster (AllNeedsTargetOrigin): long-range first.
    let long_all = SkillGeometry {
        range_min: 1,
        range_max: 3,
        origin: Origin::Caster,
        shape: Shape::Single,
        radius: 0,
        ff_filter: FfFilter::All,
    };
    assert_eq!(
        build_one_skill(5, row_geom(Tier::Light, long_all)),
        Err(TacticsContentError::LongRangeMin(5))
    );
}

// ===========================================================================
// Each species' `tactics` block + the kit join
// ===========================================================================

#[test]
fn live_species_levers_are_dormant_bt6_2() {
    let l = live();
    for sp in &l.species {
        assert_eq!(sp.tactics.signature, None, "species {} signature", sp.id);
        assert_eq!(sp.tactics.footprint, 1, "species {} footprint", sp.id);
    }
}

/// The live join: one `SpeciesTactics` per species (in species order), light is a Light and heavy
/// a Heavy, both carry the skill's own power / accuracy / affinity / status and `tactics` geometry.
#[test]
fn live_build_kits_joins_carried_and_sidecar_fields_bt6_2() {
    let l = live();
    let kits = live_kits(&l);
    assert_eq!(kits.len(), l.species.len(), "one kit per species row");
    for (k, sp) in kits.iter().zip(&l.species) {
        let r = &sp.tactics;
        assert_eq!(k.species_id, sp.id, "kit order follows the species order");
        assert_eq!(
            k.base_speed, sp.base_stats.speed,
            "species {} base_speed",
            k.species_id
        );
        assert_eq!(k.movement, r.movement, "species {} movement", k.species_id);
        assert_eq!(k.role, r.role, "species {} role", k.species_id);
        assert_eq!(k.stance, r.stance, "species {} stance", k.species_id);
        assert_eq!(
            k.light.skill_id, r.kit[0],
            "species {} light id",
            k.species_id
        );
        assert_eq!(
            k.heavy.skill_id, r.kit[1],
            "species {} heavy id",
            k.species_id
        );
        assert_eq!(
            k.light.tier,
            Tier::Light,
            "species {} light tier",
            k.species_id
        );
        assert_eq!(
            k.heavy.tier,
            Tier::Heavy,
            "species {} heavy tier",
            k.species_id
        );
        for s in [&k.light, &k.heavy] {
            let carried = skill_by_id(&l, s.skill_id);
            assert_eq!(s.power, carried.power, "skill {} power", s.skill_id);
            assert_eq!(
                s.accuracy, carried.accuracy,
                "skill {} accuracy",
                s.skill_id
            );
            assert_eq!(
                s.affinity, carried.affinity,
                "skill {} affinity",
                s.skill_id
            );
            assert_eq!(
                s.applies_status, carried.applies_status,
                "skill {} applies_status",
                s.skill_id
            );
            assert_eq!(
                s.geometry,
                tskill_by_id(&l, s.skill_id).geometry(),
                "skill {} geometry",
                s.skill_id
            );
        }
        let (lg, hg) = (&k.light.geometry, &k.heavy.geometry);
        assert!(
            (lg.range_min, lg.range_max, lg.shape) != (hg.range_min, hg.range_max, hg.shape),
            "species {} light and heavy must not share range band AND shape",
            k.species_id
        );
    }
    assert!(
        kits.iter()
            .any(|k| k.light.geometry.range_min == 1 || k.heavy.geometry.range_min == 1),
        "at least one live kit has a melee (range_min 1) skill"
    );
}

/// KNOWN GAP (plan "KNOWN GAP -> DEFER BT6.2"): ten species ship a provisional kit that is not a
/// subset of their `learnable_skill_ids` (no Water/Dark/Earth/Wind Heavy exists yet). This pins the
/// exact set so the follow-up that fixes the species RON flips it to the empty set; it must NOT
/// silently grow.
#[test]
fn kit_outside_learnable_set_is_pinned_bt6_2() {
    let l = live();
    let outside: BTreeSet<u32> = live_kits(&l)
        .iter()
        .filter(|k| {
            let sp = l
                .species
                .iter()
                .find(|s| s.id == k.species_id)
                .expect("species");
            !(sp.learnable_skill_ids.contains(&k.light.skill_id)
                && sp.learnable_skill_ids.contains(&k.heavy.skill_id))
        })
        .map(|k| k.species_id)
        .collect();
    let expected: BTreeSet<u32> = [2u32, 6, 7, 8, 9, 20, 21, 22, 23, 30].into_iter().collect();
    assert_eq!(outside, expected);
}

/// Fixture join: every output field comes from the right source.
#[test]
fn build_kits_fixture_join_is_exact_bt6_2() {
    let skills = base_skills();
    let mut sp = species_kit(1, 73, [1, 2]);
    sp.learnable_skill_ids = vec![1, 2];
    sp.tactics.movement = MoveClass::Swim;
    sp.tactics.role = Role::Support;
    sp.tactics.stance = Stance::Skittish;
    let got = build_kits(&[sp], &skills);
    assert_eq!(
        got,
        Ok(vec![SpeciesTactics {
            species_id: 1,
            base_speed: 73,
            movement: MoveClass::Swim,
            role: Role::Support,
            stance: Stance::Skittish,
            light: SkillTactics {
                skill_id: 1,
                tier: Tier::Light,
                affinity: Affinity::Fire,
                power: 20,
                accuracy: 100,
                applies_status: Some(StatusKind::Poison),
                geometry: band(1, 2),
            },
            heavy: SkillTactics {
                skill_id: 2,
                tier: Tier::Heavy,
                affinity: Affinity::Water,
                power: 70,
                accuracy: 95,
                applies_status: None,
                geometry: band(2, 3),
            },
        }])
    );
}

/// The kits come back in the order of the species slice, each with its own row's base speed.
#[test]
fn build_kits_keeps_the_species_order_and_each_rows_base_speed() {
    let species = [
        species_kit(9, 40, [1, 2]),
        species_kit(3, 73, [1, 2]),
        species_kit(5, 118, [1, 2]),
    ];
    let kits = build_kits(&species, &base_skills()).expect("three valid species");
    let ids: Vec<u32> = kits.iter().map(|k| k.species_id).collect();
    let speeds: Vec<u16> = kits.iter().map(|k| k.base_speed).collect();
    assert_eq!(ids, [9, 3, 5]);
    assert_eq!(speeds, [40, 73, 118]);
}

/// A dormant lever on a species behind a valid one is refused, naming that species.
#[test]
fn build_kits_names_the_second_species_for_its_dormant_lever() {
    let species = [species_kit(11, 40, [1, 2]), dormant_species(12)];
    assert_eq!(
        build_kits(&species, &base_skills()),
        Err(TacticsContentError::DormantLever(12))
    );
}

/// A wrong-tier kit on a species behind a valid one is refused, naming that species.
#[test]
fn build_kits_names_the_second_species_for_its_wrong_tier_kit() {
    let species = [species_kit(11, 40, [1, 2]), species_kit(12, 40, [2, 2])];
    assert_eq!(
        build_kits(&species, &base_skills()),
        Err(TacticsContentError::KitTier {
            species_id: 12,
            skill_id: 2
        })
    );
}

/// A wrong-tier Heavy slot or a weather setter in either slot, on a species behind a valid
/// one, is refused naming that species.
#[test]
fn build_kits_names_the_second_species_for_its_heavy_slot_and_weather_errors() {
    assert_eq!(
        build_kits(
            &[species_kit(11, 40, [1, 2]), species_kit(12, 40, [1, 1])],
            &base_skills()
        ),
        Err(TacticsContentError::KitTier {
            species_id: 12,
            skill_id: 1
        }),
        "a Light in the second species' Heavy slot"
    );
    assert_eq!(
        build_kits(
            &[species_kit(11, 40, [1, 2]), species_kit(12, 40, [3, 2])],
            &skills_with_setters()
        ),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 12,
            skill_id: 3
        }),
        "a weather setter in the second species' Light slot"
    );
    assert_eq!(
        build_kits(
            &[species_kit(11, 40, [1, 2]), species_kit(12, 40, [1, 4])],
            &skills_with_setters()
        ),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 12,
            skill_id: 4
        }),
        "a weather setter in the second species' Heavy slot"
    );
}

/// The first species' weather check runs before the second species' lever check.
#[test]
fn build_kits_reports_a_first_species_weather_setter_before_a_second_dormant_lever() {
    let species = [species_kit(11, 40, [3, 2]), dormant_species(12)];
    assert_eq!(
        build_kits(&species, &skills_with_setters()),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 11,
            skill_id: 3
        })
    );
}

/// The first species' tier check runs before the second species' lever check.
#[test]
fn build_kits_reports_a_first_species_wrong_tier_before_a_second_dormant_lever() {
    let species = [species_kit(11, 40, [2, 2]), dormant_species(12)];
    assert_eq!(
        build_kits(&species, &base_skills()),
        Err(TacticsContentError::KitTier {
            species_id: 11,
            skill_id: 2
        })
    );
}

/// Of two failing species the first of the slice is reported, not the smaller id.
#[test]
fn build_kits_reports_the_first_failing_species_of_the_slice() {
    assert_eq!(
        build_kits(&[dormant_species(7), dormant_species(3)], &base_skills()),
        Err(TacticsContentError::DormantLever(7))
    );
}

/// With both kit skills unloaded, the Light slot is the one reported.
#[test]
fn build_kits_checks_the_light_slot_tier_before_the_heavy_slot() {
    assert_eq!(
        build_kits(&[species_kit(1, 40, [99, 98])], &base_skills()),
        Err(TacticsContentError::KitTier {
            species_id: 1,
            skill_id: 99
        })
    );
}

/// With a tier-correct weather setter in both slots, the Light is the one reported.
#[test]
fn build_kits_checks_the_light_slot_weather_before_the_heavy_slot() {
    assert_eq!(
        build_kits(&[species_kit(6, 40, [3, 4])], &skills_with_setters()),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 6,
            skill_id: 3
        })
    );
}

/// Every skill is checked before any species.
#[test]
fn skill_row_checks_come_before_species_checks_bt6_2() {
    let mut skills = base_skills();
    skills[1].tactics = bad_row();
    assert_eq!(
        build_kits(&[dormant_species(1)], &skills),
        Err(TacticsContentError::BadGeometry(2))
    );
}

#[test]
fn build_kits_rejects_a_dormant_signature_bt6_2() {
    assert_eq!(
        build_kits(&[dormant_species(1)], &base_skills()),
        Err(TacticsContentError::DormantLever(1))
    );
    let mut zero = dormant_species(1);
    zero.tactics.signature = Some(0);
    assert_eq!(
        build_kits(&[zero], &base_skills()),
        Err(TacticsContentError::DormantLever(1)),
        "Some(0) is a signature too"
    );
}

#[test]
fn build_kits_rejects_a_dormant_footprint_bt6_2() {
    let mut two = species_kit(1, 40, [1, 2]);
    two.tactics.footprint = 2;
    assert_eq!(
        build_kits(&[two], &base_skills()),
        Err(TacticsContentError::DormantLever(1))
    );
    let mut zero = species_kit(1, 40, [1, 2]);
    zero.tactics.footprint = 0;
    assert_eq!(
        build_kits(&[zero], &base_skills()),
        Err(TacticsContentError::DormantLever(1)),
        "footprint 0 is also not the dormant 1"
    );
}

/// `kit[0]` must be a Light: a Heavy there is `KitTier` naming that skill.
#[test]
fn build_kits_rejects_a_heavy_in_the_light_slot_bt6_2() {
    assert_eq!(
        build_kits(&[species_kit(4, 40, [2, 2])], &base_skills()),
        Err(TacticsContentError::KitTier {
            species_id: 4,
            skill_id: 2
        })
    );
}

/// `kit[1]` must be a Heavy: a Light there is `KitTier` naming that skill.
#[test]
fn build_kits_rejects_a_light_in_the_heavy_slot_bt6_2() {
    assert_eq!(
        build_kits(&[species_kit(4, 40, [1, 1])], &base_skills()),
        Err(TacticsContentError::KitTier {
            species_id: 4,
            skill_id: 1
        })
    );
}

/// A weather setter in either slot is `KitWeatherSetter` (tier-correct, so KitTier cannot fire).
#[test]
fn build_kits_rejects_a_weather_setter_in_a_kit_bt6_2() {
    let skills = skills_with_setters();
    assert_eq!(
        build_kits(&[species_kit(6, 40, [3, 2])], &skills),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 6,
            skill_id: 3
        }),
        "weather setter in the Light slot"
    );
    assert_eq!(
        build_kits(&[species_kit(6, 40, [1, 4])], &skills),
        Err(TacticsContentError::KitWeatherSetter {
            species_id: 6,
            skill_id: 4
        }),
        "weather setter in the Heavy slot"
    );
}

/// Per row: DormantLever, then KitTier, then KitWeatherSetter.
#[test]
fn per_row_species_checks_run_dormant_then_tier_then_weather_bt6_2() {
    let mut skills = base_skills();
    let mut rain_heavy = skill_with(3, 65, 95, Affinity::Water, row(Tier::Heavy, 2, 3));
    rain_heavy.sets_weather = Some(WeatherKind::Rain);
    skills.push(rain_heavy);

    // Dormant signature AND a Heavy in the Light slot: DormantLever first.
    let mut both = species_kit(1, 40, [2, 2]);
    both.tactics.signature = Some(1);
    assert_eq!(
        build_kits(&[both], &skills),
        Err(TacticsContentError::DormantLever(1))
    );
    // A weather-setting Heavy in the Light slot is a tier violation AND a weather violation:
    // KitTier first.
    assert_eq!(
        build_kits(&[species_kit(1, 40, [3, 2])], &skills),
        Err(TacticsContentError::KitTier {
            species_id: 1,
            skill_id: 3
        })
    );
}

// ===========================================================================
// Each item's `battle_use` + each encounter table's pack weights and map pool
// ===========================================================================

/// The shipped battle-usable items: item 3 (the Antidote) reaches range 1 and targets an ally; no
/// other item is usable in a battle.
#[test]
fn the_shipped_battle_usable_items_hold_their_reach_st78_1() {
    let l = live();
    assert_eq!(live_battle_uses(&l), vec![(3, 1, ItemTarget::Ally)]);
    let cures: Vec<(u32, StatusKind)> = l
        .items
        .iter()
        .filter_map(|i| i.cure_status.map(|cure| (i.id, cure)))
        .collect();
    assert_eq!(cures, vec![(3, StatusKind::Poison)]);
}

/// The shipped zones' wild battles: zone 0 and zone 1 each hold their pack-size weights (one, two
/// or three wilds, per mille) and their pool of battle maps, and no other shipped zone holds any.
#[test]
fn the_shipped_zones_hold_their_pack_weights_and_map_pools_st79_1() {
    let l = live();
    assert_eq!(
        live_zone_packs(&l),
        vec![
            (0, weights(600, 300, 100), vec![1, 3, 4, 6]),
            (1, weights(600, 300, 100), vec![1, 2, 4, 5]),
        ]
    );
}

#[test]
fn tactics_items_are_exactly_the_battle_usable_items_bt6_3() {
    let l = live();
    let usable: Vec<u32> = l
        .items
        .iter()
        .filter(|i| i.cure_status.is_some())
        .map(|i| i.id)
        .collect();
    let mut rows: Vec<u32> = l
        .items
        .iter()
        .filter(|i| i.battle_use.is_some())
        .map(|i| i.id)
        .collect();
    rows.sort_unstable();
    assert_eq!(usable, vec![3], "today only Antidote cures a status");
    assert_eq!(
        rows, usable,
        "one battle_use per battle-usable item, no extras"
    );
}

#[test]
fn every_shipped_encounter_table_has_valid_pack_weights_and_a_pool_of_loaded_pve_maps_bt6_3() {
    let l = live();
    assert!(!l.encounters.is_empty(), "encounter tables are loaded");
    for z in &l.encounters {
        let w = &z.pack_weights;
        let sum = u32::from(w.one) + u32::from(w.two) + u32::from(w.three);
        assert_eq!(sum, 1000, "zone {} pack weights sum", z.zone_id);
        assert!(!z.battle_map_pool.is_empty(), "zone {} pool", z.zone_id);
        for m in &z.battle_map_pool {
            let entry =
                l.maps.iter().find(|e| e.id == *m).unwrap_or_else(|| {
                    panic!("zone {} pool map {m} must be a loaded map", z.zone_id)
                });
            assert!(
                !entry.pvp,
                "zone {} pool map {m} must not be PvP",
                z.zone_id
            );
        }
    }
}

#[test]
fn validate_tactics_items_accepts_the_live_and_a_fixture_registry_bt6_3() {
    let l = live();
    assert_eq!(validate_tactics_items(&l.items), Ok(()));
    let items = [item(1, None), usable(3, StatusKind::Poison)];
    assert_eq!(validate_tactics_items(&items), Ok(()));
}

/// An item with a `battle_use` and no `cure_status` is `NotBattleUsable`.
#[test]
fn validate_tactics_items_rejects_a_non_battle_usable_row_bt6_3() {
    let items = [
        ItemDef {
            battle_use: Some(reach()),
            ..item(1, None)
        },
        usable(3, StatusKind::Poison),
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::NotBattleUsable(1)),
        "item 1 has a reach and no cure_status"
    );
}

#[test]
fn validate_tactics_items_rejects_an_uncovered_battle_usable_item_bt6_3() {
    let items = [
        usable(3, StatusKind::Poison),
        item(8, Some(StatusKind::Burn)),
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::MissingItemEntry(8))
    );
}

/// A reach without a cure anywhere in the list is reported before a cure without a reach.
#[test]
fn item_check_order_is_reach_without_cure_then_cure_without_reach_bt6_3() {
    let items = [
        item(3, Some(StatusKind::Poison)),
        ItemDef {
            battle_use: Some(reach()),
            ..item(999, None)
        },
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::NotBattleUsable(999)),
        "a reach without a cure is reported before the cure without a reach on item 3"
    );
}

/// Of two items with a reach and no cure, the first in the list is named, whatever the ids.
#[test]
fn a_reach_without_a_cure_names_the_first_such_item_st78_2() {
    let mut items = [
        item(1, None),
        ItemDef {
            battle_use: Some(reach()),
            ..item(9, None)
        },
        ItemDef {
            battle_use: Some(reach()),
            ..item(4, None)
        },
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::NotBattleUsable(9))
    );
    items.swap(1, 2);
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::NotBattleUsable(4))
    );
}

/// Of two items with a cure and no reach, the first in the list is named, whatever the ids.
#[test]
fn a_cure_without_a_reach_names_the_first_such_item_st78_2() {
    let mut items = [
        usable(3, StatusKind::Poison),
        item(9, Some(StatusKind::Burn)),
        item(4, Some(StatusKind::Poison)),
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::MissingItemEntry(9))
    );
    items.swap(1, 2);
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::MissingItemEntry(4))
    );
}

/// Range 0 reaches the user's own cell: a reach is present whatever its range.
#[test]
fn a_cure_with_a_reach_of_zero_is_accepted() {
    let items = [ItemDef {
        battle_use: Some(TacticsItemDef {
            range: 0,
            target_filter: ItemTarget::Ally,
        }),
        ..item(3, Some(StatusKind::Poison))
    }];
    assert_eq!(validate_tactics_items(&items), Ok(()));
}

/// A reach is present whatever its range: range 0 without a cure is refused.
#[test]
fn a_reach_of_zero_without_a_cure_is_refused_st78_2() {
    let items = [ItemDef {
        battle_use: Some(TacticsItemDef {
            range: 0,
            target_filter: ItemTarget::Ally,
        }),
        ..item(5, None)
    }];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::NotBattleUsable(5))
    );
}

/// Any cure pairs with a reach, not Poison alone.
#[test]
fn a_burn_cure_with_a_reach_is_accepted() {
    let items = [usable(7, StatusKind::Burn)];
    assert_eq!(validate_tactics_items(&items), Ok(()));
}

/// The first row is checked too.
#[test]
fn a_cure_without_a_reach_in_the_first_row_is_refused_st78_2() {
    let items = [
        item(6, Some(StatusKind::Poison)),
        usable(3, StatusKind::Poison),
    ];
    assert_eq!(
        validate_tactics_items(&items),
        Err(TacticsContentError::MissingItemEntry(6))
    );
}

fn zone_maps() -> Vec<BattleMapEntry> {
    vec![mentry(1, false, map7()), mentry(2, true, map7())]
}

#[test]
fn validate_tactics_zones_accepts_the_live_and_a_fixture_registry_bt6_3() {
    let l = live();
    assert_eq!(validate_tactics_zones(&l.encounters, &l.maps), Ok(()));
    assert_eq!(
        validate_tactics_zones(&[zrow(0, PackWeights::DEFAULT, vec![1])], &zone_maps()),
        Ok(())
    );
}

/// The shared fixture's pack weights and map pool are the ones its doc comment spells, and the
/// weights and empty-pool checks accept them.
#[test]
fn the_encounter_table_fixture_holds_valid_pack_weights_and_a_non_empty_pool() {
    let table = fixtures::encounter_table(0, vec![], vec![]);
    assert_eq!(table.pack_weights, PackWeights::DEFAULT);
    assert_eq!(table.pack_weights.validate(), Ok(()));
    assert!(!table.battle_map_pool.is_empty());
    assert_eq!(table.battle_map_pool, vec![1]);
}

/// 600/300/99 sums to 999, not 1000.
#[test]
fn validate_tactics_zones_rejects_weights_not_summing_to_1000_bt6_3() {
    let rows = vec![zrow(0, weights(600, 300, 99), vec![1])];
    assert_eq!(
        validate_tactics_zones(&rows, &zone_maps()),
        Err(TacticsContentError::PackWeights {
            zone_id: 0,
            sum: 999
        })
    );
    let over = vec![zrow(0, weights(600, 300, 101), vec![1])];
    assert_eq!(
        validate_tactics_zones(&over, &zone_maps()),
        Err(TacticsContentError::PackWeights {
            zone_id: 0,
            sum: 1001
        })
    );
}

/// 30000 + 30000 + 6536 wraps a u16 sum to 1000; the reported (and checked) sum is the true u32.
#[test]
fn zone_weight_sum_does_not_wrap_a_u16_bt6_3() {
    let rows = vec![zrow(0, weights(30_000, 30_000, 6_536), vec![1])];
    assert_eq!(
        validate_tactics_zones(&rows, &zone_maps()),
        Err(TacticsContentError::PackWeights {
            zone_id: 0,
            sum: 66_536
        })
    );
}

#[test]
fn validate_tactics_zones_rejects_an_empty_pool_bt6_3() {
    let rows = vec![zrow(0, PackWeights::DEFAULT, vec![])];
    assert_eq!(
        validate_tactics_zones(&rows, &zone_maps()),
        Err(TacticsContentError::EmptyMapPool(0))
    );
}

/// A pool id naming no loaded map, and one naming a PvP map, are both `PoolMap`.
#[test]
fn validate_tactics_zones_rejects_a_bad_pool_map_bt6_3() {
    let unknown = vec![zrow(0, PackWeights::DEFAULT, vec![1, 77])];
    assert_eq!(
        validate_tactics_zones(&unknown, &zone_maps()),
        Err(TacticsContentError::PoolMap {
            zone_id: 0,
            map_id: 77
        })
    );
    let pvp = vec![zrow(0, PackWeights::DEFAULT, vec![1, 2])];
    assert_eq!(
        validate_tactics_zones(&pvp, &zone_maps()),
        Err(TacticsContentError::PoolMap {
            zone_id: 0,
            map_id: 2
        })
    );
}

/// The refusal names the first id of the pool that is not a loaded map, not the lowest.
#[test]
fn a_pool_with_two_bad_maps_names_the_first_in_the_pool() {
    let rows = [zrow(0, PackWeights::DEFAULT, vec![1, 88, 77])];
    assert_eq!(
        validate_tactics_zones(&rows, &zone_maps()),
        Err(TacticsContentError::PoolMap {
            zone_id: 0,
            map_id: 88
        })
    );
}

/// Each refusal names the offending table's zone, here the second table's.
#[test]
fn a_fault_in_the_second_encounter_table_names_that_tables_zone() {
    let refusal_of = |bad: EncounterTable| {
        validate_tactics_zones(&[zrow(3, PackWeights::DEFAULT, vec![1]), bad], &zone_maps())
    };
    assert_eq!(
        refusal_of(zrow(8, weights(600, 300, 99), vec![1])),
        Err(TacticsContentError::PackWeights {
            zone_id: 8,
            sum: 999
        })
    );
    assert_eq!(
        refusal_of(zrow(8, PackWeights::DEFAULT, vec![])),
        Err(TacticsContentError::EmptyMapPool(8))
    );
    assert_eq!(
        refusal_of(zrow(8, PackWeights::DEFAULT, vec![77])),
        Err(TacticsContentError::PoolMap {
            zone_id: 8,
            map_id: 77
        })
    );
}

/// Per table, the weights are checked before the pool and its maps; the tables are checked in list
/// order.
#[test]
fn encounter_table_check_order_bt6_3() {
    let maps = zone_maps();
    // Bad weights AND a pool map that is not loaded: PackWeights first.
    let weights_and_map = vec![zrow(0, weights(1, 1, 1), vec![77])];
    assert_eq!(
        validate_tactics_zones(&weights_and_map, &maps),
        Err(TacticsContentError::PackWeights { zone_id: 0, sum: 3 })
    );
    // Bad weights AND an empty pool: PackWeights first.
    let weights_and_pool = vec![zrow(0, weights(1, 1, 1), vec![])];
    assert_eq!(
        validate_tactics_zones(&weights_and_pool, &maps),
        Err(TacticsContentError::PackWeights { zone_id: 0, sum: 3 })
    );
    // The first table's bad map wins over the second's bad weights and lower zone id.
    let two_bad_tables = vec![
        zrow(4, PackWeights::DEFAULT, vec![77]),
        zrow(2, weights(1, 1, 1), vec![1]),
    ];
    assert_eq!(
        validate_tactics_zones(&two_bad_tables, &maps),
        Err(TacticsContentError::PoolMap {
            zone_id: 4,
            map_id: 77
        })
    );
}

// ===========================================================================
// BT6.4 — battle maps + tactics_tuning.ron
// ===========================================================================

fn has_terrain(m: &BattleMapDef, t: Terrain) -> bool {
    m.tiles.iter().any(|tile| tile.terrain == t)
}

#[test]
fn live_battle_maps_have_the_pinned_shape_bt6_4() {
    let l = live();
    assert_eq!(l.maps.len(), 8, "exactly 8 maps");
    let ids: BTreeSet<u32> = l.maps.iter().map(|m| m.id).collect();
    assert_eq!(ids.len(), 8, "map ids are unique");
    let pve: Vec<&BattleMapEntry> = l.maps.iter().filter(|m| !m.pvp).collect();
    let pvp: Vec<&BattleMapEntry> = l.maps.iter().filter(|m| m.pvp).collect();
    assert_eq!(pve.len(), 6, "six PvE maps");
    assert_eq!(pvp.len(), 2, "two PvP maps");
    assert_eq!(
        pve.iter()
            .filter(|m| m.map.width == 7 && m.map.height == 7)
            .count(),
        3,
        "three 7x7 PvE maps"
    );
    assert_eq!(
        pve.iter()
            .filter(|m| m.map.width == 8 && m.map.height == 8)
            .count(),
        3,
        "three 8x8 PvE maps"
    );
    for m in &pvp {
        assert_eq!(
            (m.map.width, m.map.height),
            (8, 8),
            "PvP map {} is 8x8",
            m.id
        );
    }
}

#[test]
fn live_battle_maps_each_pass_the_map_validator_bt6_4() {
    let l = live();
    for m in &l.maps {
        assert_eq!(
            validate_battle_map(&m.map),
            Ok(()),
            "map {} ({})",
            m.id,
            m.name
        );
    }
    assert_eq!(validate_battle_maps(&l.maps), Ok(()));
}

/// Each PvP map is 180-degree point-symmetric: tile i mirrors tile n-1-i, and every B spawn is the
/// mirror of the matching A spawn.
#[test]
fn pvp_maps_are_point_symmetric_bt6_4() {
    let l = live();
    let pvp: Vec<&BattleMapEntry> = l.maps.iter().filter(|m| m.pvp).collect();
    assert_eq!(pvp.len(), 2, "two PvP maps to check");
    for e in pvp {
        let m = &e.map;
        let n = m.tiles.len();
        for i in 0..n {
            assert_eq!(
                m.tiles[i],
                m.tiles[n - 1 - i],
                "PvP map {}: tile {i} must equal tile {}",
                e.id,
                n - 1 - i
            );
        }
        assert_eq!(m.spawn_a.len(), 3, "PvP map {} spawn_a", e.id);
        assert_eq!(m.spawn_b.len(), 3, "PvP map {} spawn_b", e.id);
        for (k, a) in m.spawn_a.iter().enumerate() {
            assert_eq!(
                m.spawn_b[k],
                Cell {
                    x: m.width - 1 - a.x,
                    y: m.height - 1 - a.y
                },
                "PvP map {}: spawn_b[{k}] mirrors spawn_a[{k}]",
                e.id
            );
        }
    }
}

/// Per size the three PvE maps are the three themes: open field (no Water, no Rough), water channel
/// (some Water), rough choke (some Rough, no Water).
#[test]
fn pve_maps_cover_the_three_themes_per_size_bt6_4() {
    let l = live();
    for size in [7u8, 8u8] {
        let mut themes: Vec<&str> = l
            .maps
            .iter()
            .filter(|m| !m.pvp && m.map.width == size && m.map.height == size)
            .map(|m| {
                let water = has_terrain(&m.map, Terrain::Water);
                let rough = has_terrain(&m.map, Terrain::Rough);
                if water {
                    "water"
                } else if rough {
                    "rough"
                } else {
                    "open"
                }
            })
            .collect();
        themes.sort_unstable();
        assert_eq!(
            themes,
            vec!["open", "rough", "water"],
            "{size}x{size} PvE themes"
        );
    }
}

#[test]
fn tuning_ron_equals_design_bt6_4() {
    assert_eq!(load_tactics_tuning(), Ok(TacticsTuning::DESIGN));
}

/// Each named constant, against a literal (the RON and `DESIGN` could drift together).
#[test]
fn tuning_constants_are_pinned_bt6_4() {
    let t = load_tactics_tuning().expect("tuning");
    assert_eq!(t.ap_turn, 6, "ap_turn");
    assert_eq!(t.move_stride_cost, 2, "move_stride_cost");
    assert_eq!(t.max_strides_per_turn, 2, "max_strides_per_turn");
    assert_eq!(t.disengage_tax, 1, "disengage_tax");
    assert_eq!(t.light_cost, 2, "light_cost");
    assert_eq!(t.heavy_cost, 4, "heavy_cost");
    assert_eq!(t.exert_surcharge, 2, "exert_surcharge");
    assert_eq!(t.item_cost, 3, "item_cost");
    assert_eq!(t.recruit_cost, 6, "recruit_cost");
    assert_eq!(t.flee_cost, 6, "flee_cost");
    assert_eq!(t.end_turn_cost, 0, "end_turn_cost");
    assert_eq!(t.guard_min_ap, 2, "guard_min_ap");
    assert_eq!(t.guard_num, 3, "guard_num");
    assert_eq!(t.guard_den, 4, "guard_den");
    assert_eq!(t.flank_num, 5, "flank_num");
    assert_eq!(t.flank_den, 4, "flank_den");
    assert_eq!(t.surge_start_round, 9, "surge_start_round");
    assert_eq!(t.surge_pct_per_round, 5, "surge_pct_per_round");
    assert_eq!(t.wild_round_cap, 30, "wild_round_cap");
    assert_eq!(t.pvp_window_ms, 30_000, "pvp_window_ms");
    assert_eq!(t.pve_window_ms, 300_000, "pve_window_ms");
    assert_eq!(t.pvp_deploy_ms, 45_000, "pvp_deploy_ms");
    assert_eq!(t.pve_deploy_ms, 300_000, "pve_deploy_ms");
    assert_eq!(t.max_windows_per_turn, 3, "max_windows_per_turn");
    assert_eq!(t.autopass_forfeit, 4, "autopass_forfeit");
    assert_eq!(t.pad_cap_ms, 5_000, "pad_cap_ms");
}

fn tuning_src(t: &TacticsTuning) -> String {
    ron::to_string(t).expect("serialize tuning")
}

#[test]
fn parse_tactics_tuning_accepts_the_design_source_bt6_4() {
    assert_eq!(
        parse_tactics_tuning(&tuning_src(&TacticsTuning::DESIGN)),
        Ok(TacticsTuning::DESIGN)
    );
}

#[test]
fn parse_tactics_tuning_rejects_an_unknown_field_bt6_4() {
    let src = tuning_src(&TacticsTuning::DESIGN);
    let body = src
        .strip_suffix(')')
        .expect("a RON struct ends with a paren");
    let with_extra = format!("{body},bogus_field:1)");
    assert!(
        matches!(
            parse_tactics_tuning(&with_extra),
            Err(TacticsContentError::TuningParse(_))
        ),
        "an unknown field must be TuningParse, got {:?}",
        parse_tactics_tuning(&with_extra)
    );
    assert!(
        matches!(
            parse_tactics_tuning("not ron at all"),
            Err(TacticsContentError::TuningParse(_))
        ),
        "garbage must be TuningParse"
    );
}

/// `TacticsTuning::validate` runs first: its three errors are wrapped as `Tuning(..)`.
#[test]
fn parse_tactics_tuning_wraps_the_validate_errors_bt6_4() {
    let src = |t: TacticsTuning| tuning_src(&t);
    assert_eq!(
        parse_tactics_tuning(&src(TacticsTuning {
            guard_den: 0,
            ..TacticsTuning::DESIGN
        })),
        Err(TacticsContentError::Tuning(TuningError::ZeroGuardDen))
    );
    assert_eq!(
        parse_tactics_tuning(&src(TacticsTuning {
            flank_den: 0,
            ..TacticsTuning::DESIGN
        })),
        Err(TacticsContentError::Tuning(TuningError::ZeroFlankDen))
    );
    // ap_turn 0 is also below the cheapest action, but validate runs before the floors.
    assert_eq!(
        parse_tactics_tuning(&src(TacticsTuning {
            ap_turn: 0,
            ..TacticsTuning::DESIGN
        })),
        Err(TacticsContentError::Tuning(TuningError::ZeroApTurn))
    );
}

/// Every floor names its field.
#[test]
fn parse_tactics_tuning_enforces_each_floor_bt6_4() {
    let d = TacticsTuning::DESIGN;
    let cases: [(&'static str, TacticsTuning); 7] = [
        (
            "max_windows_per_turn",
            TacticsTuning {
                max_windows_per_turn: 0,
                ..d.clone()
            },
        ),
        (
            "autopass_forfeit",
            TacticsTuning {
                autopass_forfeit: 0,
                ..d.clone()
            },
        ),
        (
            "pvp_window_ms",
            TacticsTuning {
                pvp_window_ms: 0,
                ..d.clone()
            },
        ),
        (
            "pve_window_ms",
            TacticsTuning {
                pve_window_ms: 0,
                ..d.clone()
            },
        ),
        (
            "pvp_deploy_ms",
            TacticsTuning {
                pvp_deploy_ms: 0,
                ..d.clone()
            },
        ),
        (
            "pve_deploy_ms",
            TacticsTuning {
                pve_deploy_ms: 0,
                ..d.clone()
            },
        ),
        (
            "ap_turn",
            TacticsTuning {
                ap_turn: 1,
                ..d.clone()
            },
        ),
    ];
    for (field, t) in cases {
        assert_eq!(
            parse_tactics_tuning(&tuning_src(&t)),
            Err(TacticsContentError::TuningFloor(field)),
            "{field} below its floor"
        );
    }
}

/// The floors are floors, not off-by-ones: the smallest legal values parse.
#[test]
fn parse_tactics_tuning_accepts_the_floor_values_bt6_4() {
    let t = TacticsTuning {
        max_windows_per_turn: 1,
        autopass_forfeit: 1,
        pvp_window_ms: 1,
        pve_window_ms: 1,
        pvp_deploy_ms: 1,
        pve_deploy_ms: 1,
        ap_turn: 2,
        ..TacticsTuning::DESIGN
    };
    assert_eq!(parse_tactics_tuning(&tuning_src(&t)), Ok(t));
}

#[test]
fn validate_battle_maps_rejects_a_duplicate_id_bt6_4() {
    let maps = vec![
        mentry(1, false, map7()),
        mentry(2, false, map7()),
        mentry(1, true, map7()),
    ];
    assert_eq!(
        validate_battle_maps(&maps),
        Err(TacticsContentError::DuplicateMap(1))
    );
}

#[test]
fn validate_battle_maps_wraps_the_map_error_bt6_4() {
    let maps = vec![mentry(1, false, map7()), mentry(2, false, bad_map_width5())];
    assert_eq!(
        validate_battle_maps(&maps),
        Err(TacticsContentError::BadMap {
            map_id: 2,
            error: MapError::Width(5)
        })
    );
}

/// The first bad map in registry order is the one reported.
#[test]
fn validate_battle_maps_reports_the_first_bad_map_bt6_4() {
    let tall = BattleMapDef {
        height: 9,
        ..map7()
    };
    let maps = vec![mentry(3, false, tall), mentry(4, false, bad_map_width5())];
    assert_eq!(
        validate_battle_maps(&maps),
        Err(TacticsContentError::BadMap {
            map_id: 3,
            error: MapError::Height(9)
        })
    );
}

// ===========================================================================
// BT6.5 — kit lints, dmg_ref, validate_tactics_content
// ===========================================================================

#[test]
fn dmg_ref_exact_values_bt6_5() {
    let light = st(1, Tier::Light, 20, band(1, 1));
    let heavy = st(2, Tier::Heavy, 65, band(1, 1));
    assert_eq!(dmg_ref(&light, 5), 3, "L5 P20");
    assert_eq!(dmg_ref(&heavy, 5), 7, "L5 P65");
    assert_eq!(dmg_ref(&light, 50), 10, "L50 P20");
    assert_eq!(dmg_ref(&heavy, 50), 30, "L50 P65");
    assert_eq!(dmg_ref(&light, 100), 18, "L100 P20");
    assert_eq!(dmg_ref(&heavy, 100), 56, "L100 P65");
    // L8: k = 2*8/5 + 2 = 5.
    let heavy70 = st(2, Tier::Heavy, 70, band(1, 1));
    assert_eq!(dmg_ref(&heavy70, 8), 9, "L8 P70 = 5*70/50 + 2");
    assert_eq!(dmg_ref(&heavy, 8), 8, "L8 P65 = 5*65/50 + 2");
    assert_eq!(dmg_ref(&light, 8), 4, "L8 P20 = 5*20/50 + 2");
}

/// Why the spec moved the Heavies to 70: a 20 vs 65 kit fails the lint at level 8
/// (8 is not > 2 x 4), while 20 vs 70 (9 > 8) passes.
#[test]
fn heavy_65_fails_the_lint_at_level_8_bt6_5() {
    let weak = kit(
        3,
        40,
        st(1, Tier::Light, 20, band(1, 2)),
        st(2, Tier::Heavy, 65, band(2, 3)),
    );
    assert_eq!(
        lint_kits(&[weak]),
        Err(TacticsContentError::HeavyNotStrong {
            species_id: 3,
            level: 8
        })
    );
    let strong = kit(
        3,
        40,
        st(1, Tier::Light, 20, band(1, 2)),
        st(2, Tier::Heavy, 70, band(2, 3)),
    );
    assert_eq!(lint_kits(&[strong]), Ok(()));
}

/// Neutral, no STAB: the skill's own affinity must not change the reference damage.
#[test]
fn dmg_ref_ignores_the_skill_affinity_and_accuracy_bt6_5() {
    for aff in Affinity::ALL {
        let mut s = st(1, Tier::Light, 20, band(1, 1));
        s.affinity = aff;
        s.accuracy = 50;
        assert_eq!(
            dmg_ref(&s, 5),
            3,
            "{aff:?} at L5 (a STAB or chart effect would change it)"
        );
        assert_eq!(dmg_ref(&s, 100), 18, "{aff:?} at L100");
    }
}

#[test]
fn live_lint_kits_is_ok_bt6_5() {
    let l = live();
    assert_eq!(lint_kits(&live_kits(&l)), Ok(()));
}

/// Heavy beats twice the Light's reference damage at every level 5..=100, for every live kit.
#[test]
fn live_kits_heavy_exceeds_double_light_at_every_level_bt6_5() {
    let l = live();
    let kits = live_kits(&l);
    assert!(!kits.is_empty());
    for k in &kits {
        for level in 5u8..=100 {
            let light = u32::from(dmg_ref(&k.light, level));
            let heavy = u32::from(dmg_ref(&k.heavy, level));
            assert!(
                heavy > 2 * light,
                "species {} level {level}: heavy {heavy} must exceed 2 x light {light}",
                k.species_id
            );
        }
    }
}

#[test]
fn lint_kits_accepts_a_good_kit_and_the_empty_list_bt6_5() {
    assert_eq!(lint_kits(&[]), Ok(()));
    assert_eq!(lint_kits(&[std_kit(1, 40, band(1, 2), band(2, 3))]), Ok(()));
}

#[test]
fn lint_kits_rejects_the_same_geometry_bt6_5() {
    let k = std_kit(3, 40, band(1, 2), band(1, 2));
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::KitSameGeometry(3))
    );
}

/// "Same range band AND shape": the same band with a different shape is distinct geometry.
#[test]
fn same_band_with_a_different_shape_is_distinct_geometry_bt6_5() {
    let diamond = geom(1, 1, Shape::Diamond, 1);
    let k = std_kit(3, 40, band(1, 1), diamond);
    assert_eq!(lint_kits(&[k]), Ok(()));
}

#[test]
fn lint_kits_rejects_a_kit_with_no_melee_skill_bt6_5() {
    let k = std_kit(4, 40, band(2, 2), band(2, 3));
    assert_eq!(lint_kits(&[k]), Err(TacticsContentError::KitNoMelee(4)));
}

/// Stride 4 (base speed >= 90) + heavy range_max 3 = 7 > 6.
#[test]
fn lint_kits_rejects_a_heavy_reach_over_six_bt6_5() {
    let k = std_kit(5, 100, band(1, 1), band(1, 3));
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::HeavyReach {
            species_id: 5,
            skill_id: 2
        })
    );
    // Boundary: 4 + 2 = 6 is allowed.
    assert_eq!(
        lint_kits(&[std_kit(5, 100, band(1, 1), band(1, 2))]),
        Ok(())
    );
}

/// The stride comes from the BASE speed band: 89 -> stride 3 (3 + 3 = 6 ok), 90 -> stride 4 (7 > 6).
#[test]
fn lint_kits_derives_the_stride_from_base_speed_bands_bt6_5() {
    assert_eq!(lint_kits(&[std_kit(5, 89, band(1, 1), band(1, 3))]), Ok(()));
    assert_eq!(
        lint_kits(&[std_kit(5, 90, band(1, 1), band(1, 3))]),
        Err(TacticsContentError::HeavyReach {
            species_id: 5,
            skill_id: 2
        })
    );
}

/// Stride 4 + a Light of range_max 4 = 8 > 7 (range_min 2, so the long-range rule is not the cause).
#[test]
fn lint_kits_rejects_a_skill_reach_over_seven_bt6_5() {
    let k = std_kit(6, 100, band(2, 4), band(1, 1));
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::Reach {
            species_id: 6,
            skill_id: 1
        })
    );
    // Boundary: 4 + 3 = 7 is allowed.
    assert_eq!(
        lint_kits(&[std_kit(6, 100, band(2, 3), band(1, 1))]),
        Ok(())
    );
}

/// A Heavy whose reach breaks both rules reports HeavyReach (checked before Reach).
#[test]
fn heavy_reach_is_checked_before_reach_bt6_5() {
    let k = std_kit(6, 100, band(1, 1), band(2, 4));
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::HeavyReach {
            species_id: 6,
            skill_id: 2
        })
    );
}

/// Light 20 vs Heavy 63: dmg 7 > 6 at L5..L7, then at L8 (k = 5) it is 8 vs 2 x 4 = 8 -> not
/// strictly greater. The error names the FIRST failing level (ascending), and the equality case
/// fails (`<=`).
#[test]
fn lint_kits_reports_the_first_failing_level_bt6_5() {
    let k = kit(
        7,
        40,
        st(1, Tier::Light, 20, band(1, 2)),
        st(2, Tier::Heavy, 63, band(2, 3)),
    );
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::HeavyNotStrong {
            species_id: 7,
            level: 8
        })
    );
}

/// A Heavy of power 40 already fails at the first level (5 vs 2 x 3 = 6 -> 5 is not > 6).
#[test]
fn lint_kits_rejects_a_weak_heavy_at_level_five_bt6_5() {
    let k = kit(
        8,
        40,
        st(1, Tier::Light, 20, band(1, 2)),
        st(2, Tier::Heavy, 40, band(2, 3)),
    );
    assert_eq!(
        lint_kits(&[k]),
        Err(TacticsContentError::HeavyNotStrong {
            species_id: 8,
            level: 5
        })
    );
}

/// The checks run per kit, in kit order: an early kit's damage failure is reported before a later
/// kit's geometry failure; within a kit SameGeometry precedes NoMelee precedes HeavyReach.
#[test]
fn lint_kits_order_is_per_kit_then_per_check_bt6_5() {
    let weak = kit(
        2,
        40,
        st(1, Tier::Light, 20, band(1, 2)),
        st(2, Tier::Heavy, 40, band(2, 3)),
    );
    let no_melee = std_kit(3, 40, band(2, 2), band(2, 3));
    assert_eq!(
        lint_kits(&[std_kit(1, 40, band(1, 2), band(2, 3)), weak, no_melee]),
        Err(TacticsContentError::HeavyNotStrong {
            species_id: 2,
            level: 5
        })
    );
    // Same geometry AND no melee: SameGeometry first.
    assert_eq!(
        lint_kits(&[std_kit(9, 40, band(2, 2), band(2, 2))]),
        Err(TacticsContentError::KitSameGeometry(9))
    );
    // No melee AND a heavy reach over six: NoMelee first.
    assert_eq!(
        lint_kits(&[std_kit(9, 100, band(2, 2), band(2, 4))]),
        Err(TacticsContentError::KitNoMelee(9))
    );
}

#[test]
fn validate_tactics_content_on_live_registries_is_the_build_kits_join_bt6_5() {
    let l = live();
    let reg = TacticsRegistries {
        species: &l.species,
        skills: &l.skills,
        items: &l.items,
        encounters: &l.encounters,
        battle_maps: &l.maps,
        tuning: &l.tuning,
    };
    let got = validate_tactics_content(&reg);
    assert_eq!(got, Ok(live_kits(&l)));
    assert!(!got.expect("ok").is_empty());
}

#[test]
fn validate_tactics_content_on_a_good_fixture_returns_the_join_bt6_5() {
    let fx = Fx::good();
    let expected = build_kits(&fx.species, &fx.skills).expect("fixture join");
    assert_eq!(expected.len(), 1);
    assert_eq!(fx.validate(), Ok(expected));
}

/// Order pin 1: tuning is checked before maps (both are bad here).
#[test]
fn validate_tactics_content_checks_tuning_before_maps_bt6_5() {
    let mut fx = Fx::good();
    fx.tuning = TacticsTuning {
        guard_den: 0,
        ..TacticsTuning::DESIGN
    };
    fx.maps.push(mentry(2, false, bad_map_width5()));
    assert_eq!(
        fx.validate(),
        Err(TacticsContentError::Tuning(TuningError::ZeroGuardDen))
    );
}

/// Order pin 2: maps are checked before the kit join.
#[test]
fn validate_tactics_content_checks_maps_before_kits_bt6_5() {
    let mut fx = Fx::good();
    fx.maps.push(mentry(2, false, bad_map_width5()));
    fx.skills[0].tactics = bad_row();
    assert_eq!(
        fx.validate(),
        Err(TacticsContentError::BadMap {
            map_id: 2,
            error: MapError::Width(5)
        })
    );
}

/// Order pin 3: the kit join is checked before items.
#[test]
fn validate_tactics_content_checks_the_join_before_items_bt6_5() {
    let mut fx = Fx::good();
    fx.skills[0].tactics = bad_row();
    fx.items[0].battle_use = Some(reach()); // item 1: a reach and no cure
    assert_eq!(fx.validate(), Err(TacticsContentError::BadGeometry(1)));
}

/// Order pin 4: the kit lints run before items (stride 4 + heavy r2..3 = 7 > 6).
#[test]
fn validate_tactics_content_checks_lints_before_items_bt6_5() {
    let mut fx = Fx::good();
    fx.species[0].base_stats.speed = 100;
    fx.items[0].battle_use = Some(reach()); // item 1: a reach and no cure
    assert_eq!(
        fx.validate(),
        Err(TacticsContentError::HeavyReach {
            species_id: 1,
            skill_id: 2
        })
    );
}

/// Order pin 5: items are checked before zones.
#[test]
fn validate_tactics_content_checks_items_before_zones_bt6_5() {
    let mut fx = Fx::good();
    fx.items[1].battle_use = None; // item 3: a cure and no reach
    fx.encounters[0].battle_map_pool = vec![]; // zone 0: an empty pool
    assert_eq!(fx.validate(), Err(TacticsContentError::MissingItemEntry(3)));
}

/// Zones are the last gate: with everything else valid, a bad encounter table is what surfaces.
#[test]
fn validate_tactics_content_reaches_the_zone_gate_bt6_5() {
    let mut fx = Fx::good();
    fx.encounters[0].battle_map_pool = vec![9];
    assert_eq!(
        fx.validate(),
        Err(TacticsContentError::PoolMap {
            zone_id: 0,
            map_id: 9
        })
    );
}

/// The whole gate checks every encounter table, one with rates and entries included.
#[test]
fn validate_tactics_content_checks_a_second_encounter_table_with_rates_and_entries() {
    let mut fx = Fx::good();
    let grass = KindRate {
        kind: EncounterKind::Grass,
        rate: 200,
    };
    let entry = EncounterEntry {
        species_id: 1,
        weight: 10,
        min_level: Level::new(3).expect("valid level"),
        max_level: Level::new(7).expect("valid level"),
    };
    fx.encounters.push(EncounterTable {
        battle_map_pool: vec![9],
        ..fixtures::encounter_table(7, vec![grass], vec![entry])
    });
    assert_eq!(
        fx.validate(),
        Err(TacticsContentError::PoolMap {
            zone_id: 7,
            map_id: 9
        })
    );
}

// ===========================================================================
// BT6.6 — registries wired through the glob loader
// ===========================================================================

/// `BATTLE_MAPS_RON_PARTS` is non-empty and filename-sorted, and the registry loads a non-empty row
/// set.
#[test]
fn tactics_ron_parts_are_non_empty_sorted_and_load_rows_bt6_6() {
    let parts = crate::content::BATTLE_MAPS_RON_PARTS;
    assert!(
        !parts.is_empty(),
        "battle_maps: RON parts must be non-empty"
    );
    let names: Vec<&str> = parts.iter().map(|(n, _)| *n).collect();
    let mut sorted = names.clone();
    sorted.sort_unstable();
    assert_eq!(
        names, sorted,
        "battle_maps: filenames must be sorted, got {names:?}"
    );
    assert!(
        !load_battle_maps().expect("maps").is_empty(),
        "battle_maps rows"
    );
}

// ===========================================================================
// The battle_unit join: `unit_kit`
// ===========================================================================

/// `unit_kit` takes the id and affinity from the species row, the base speed, movement
/// class and `[light, heavy]` from the kit row, and the level and stats from its arguments.
///
/// FIXTURE: every source differs from every other — kit base speed 117, species base speed 63,
/// argument speed 29; light (id 501, Wind, power 25, range 1..=1 Single from the caster) differs
/// from heavy (id 502, Earth, power 75, Burn, range 2..=3 Diamond 1 AllButSelf) in every field;
/// the species affinity Dark is neither skill's; level 23 is held by no other field; the class is
/// Swim, not the `Walk` a default would produce.
/// LIVE: species 2 (Tidalin, Water, base speed 43, Swim, kit (3, 6)) joined by `build_kits`, at
/// a level and stats that are not its own: species/000-core.ron id=2, skills/000-core.ron id=3
/// and id=6.
///
/// Kills: base speed read from the species row or from `stats.speed`; light/heavy swapped or a
/// skill duplicated; level or stats taken from the species; affinity taken from a skill; the
/// movement class defaulted.
#[test]
fn unit_kit_joins_species_affinity_and_kit_moves_with_the_row_level_and_stats() {
    let sp = fixtures::species(
        41,
        Affinity::Dark,
        StatBlock {
            hp: 90,
            attack: 81,
            defense: 72,
            speed: 63,
            sp_attack: 54,
            sp_defense: 45,
        },
    );
    let light = SkillTactics {
        skill_id: 501,
        tier: Tier::Light,
        affinity: Affinity::Wind,
        power: 25,
        accuracy: 95,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 1,
            origin: Origin::Caster,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    };
    let heavy = SkillTactics {
        skill_id: 502,
        tier: Tier::Heavy,
        affinity: Affinity::Earth,
        power: 75,
        accuracy: 85,
        applies_status: Some(StatusKind::Burn),
        geometry: SkillGeometry {
            range_min: 2,
            range_max: 3,
            origin: Origin::TargetUnit,
            shape: Shape::Diamond,
            radius: 1,
            ff_filter: FfFilter::AllButSelf,
        },
    };
    let k = SpeciesTactics {
        species_id: 41,
        base_speed: 117,
        movement: MoveClass::Swim,
        role: Role::Support,
        stance: Stance::Skittish,
        light: light.clone(),
        heavy: heavy.clone(),
    };
    let stats = StatBlock {
        hp: 140,
        attack: 31,
        defense: 37,
        speed: 29,
        sp_attack: 43,
        sp_defense: 47,
    };
    assert_eq!(
        unit_kit(&sp, &k, 23, stats),
        UnitKit {
            species_id: 41,
            affinity: Affinity::Dark,
            level: 23,
            stats: StatBlock {
                hp: 140,
                attack: 31,
                defense: 37,
                speed: 29,
                sp_attack: 43,
                sp_defense: 47,
            },
            base_speed: 117,
            class: MoveClass::Swim,
            skills: vec![light, heavy],
        },
        "fixture: species id/affinity, kit speed/class/skills, argument level/stats"
    );

    let l = live();
    let kits = live_kits(&l);
    let tidalin = l
        .species
        .iter()
        .find(|s| s.id == 2)
        .expect("the live species 2 row");
    let tidalin_kit = kits
        .iter()
        .find(|t| t.species_id == 2)
        .expect("the live kit of species 2");
    let live_stats = StatBlock {
        hp: 177,
        attack: 58,
        defense: 81,
        speed: 52,
        sp_attack: 79,
        sp_defense: 80,
    };
    assert_eq!(
        unit_kit(tidalin, tidalin_kit, 31, live_stats),
        UnitKit {
            species_id: 2,
            affinity: Affinity::Water,
            level: 31,
            stats: live_stats,
            base_speed: 43,
            class: MoveClass::Swim,
            skills: vec![
                SkillTactics {
                    skill_id: 3,
                    tier: Tier::Light,
                    affinity: Affinity::Water,
                    power: 20,
                    accuracy: 100,
                    applies_status: None,
                    geometry: geom(1, 2, Shape::Single, 0),
                },
                SkillTactics {
                    skill_id: 6,
                    tier: Tier::Heavy,
                    affinity: Affinity::Plant,
                    power: 70,
                    accuracy: 95,
                    applies_status: None,
                    geometry: geom(2, 3, Shape::Diamond, 1),
                },
            ],
        },
        "live species 2 (Tidalin): the content join at level 31 with non-species stats"
    );
}

// ===========================================================================
// The shipped kits, and a kit slot with an unloaded skill
// ===========================================================================

/// Every skill a shipped kit uses, as literals.
const SHIPPED_KIT_SKILLS: [SkillTactics; 11] = [
    SkillTactics {
        skill_id: 1,
        tier: Tier::Light,
        affinity: Affinity::Fire,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 2,
            range_max: 3,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 2,
        tier: Tier::Heavy,
        affinity: Affinity::Fire,
        power: 70,
        accuracy: 95,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 1,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 3,
        tier: Tier::Light,
        affinity: Affinity::Water,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 2,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 4,
        tier: Tier::Light,
        affinity: Affinity::Water,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 1,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 5,
        tier: Tier::Light,
        affinity: Affinity::Plant,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 2,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 6,
        tier: Tier::Heavy,
        affinity: Affinity::Plant,
        power: 70,
        accuracy: 95,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 2,
            range_max: 3,
            origin: Origin::TargetUnit,
            shape: Shape::Diamond,
            radius: 1,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 11,
        tier: Tier::Light,
        affinity: Affinity::Dark,
        power: 20,
        accuracy: 100,
        applies_status: Some(StatusKind::Poison),
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 2,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 40,
        tier: Tier::Light,
        affinity: Affinity::Electric,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 2,
            range_max: 3,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 41,
        tier: Tier::Heavy,
        affinity: Affinity::Electric,
        power: 70,
        accuracy: 95,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 1,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 42,
        tier: Tier::Light,
        affinity: Affinity::Light,
        power: 20,
        accuracy: 100,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 0,
            range_max: 0,
            origin: Origin::Caster,
            shape: Shape::Burst,
            radius: 1,
            ff_filter: FfFilter::Enemies,
        },
    },
    SkillTactics {
        skill_id: 43,
        tier: Tier::Heavy,
        affinity: Affinity::Light,
        power: 70,
        accuracy: 90,
        applies_status: None,
        geometry: SkillGeometry {
            range_min: 1,
            range_max: 2,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    },
];

/// The shipped content gives exactly these 20 kits, every field as a literal.
#[test]
fn the_twenty_shipped_kits_hold_their_values_st76_1() {
    use MoveClass::{Fly, Nimble, Swim, Walk};
    use Role::{Artillery, Guardian, Skirmisher, Striker, Support};
    use Stance::{Aggressive, Skittish, Territorial};

    // Species id, base speed, movement, role, stance, Light skill id, Heavy skill id.
    let expected = [
        (1, 65, Walk, Striker, Aggressive, 1, 2),
        (2, 43, Swim, Guardian, Territorial, 3, 6),
        (3, 45, Walk, Artillery, Skittish, 5, 6),
        (4, 90, Nimble, Striker, Aggressive, 1, 2),
        (5, 80, Walk, Striker, Aggressive, 1, 2),
        (6, 70, Swim, Support, Territorial, 1, 2),
        (7, 30, Walk, Guardian, Territorial, 1, 2),
        (8, 74, Nimble, Skirmisher, Skittish, 11, 2),
        (9, 38, Walk, Guardian, Territorial, 5, 6),
        (10, 118, Nimble, Skirmisher, Aggressive, 11, 2),
        (20, 68, Fly, Skirmisher, Skittish, 11, 2),
        (21, 50, Fly, Artillery, Skittish, 4, 6),
        (22, 100, Nimble, Striker, Aggressive, 11, 2),
        (23, 66, Fly, Artillery, Skittish, 3, 6),
        (30, 46, Swim, Guardian, Territorial, 3, 6),
        (31, 92, Nimble, Striker, Aggressive, 11, 2),
        (40, 82, Nimble, Skirmisher, Skittish, 40, 41),
        (41, 98, Nimble, Striker, Aggressive, 40, 41),
        (42, 46, Fly, Support, Skittish, 42, 43),
        (43, 58, Fly, Support, Territorial, 42, 43),
    ];
    let skill = |id: u32| {
        SHIPPED_KIT_SKILLS
            .iter()
            .find(|s| s.skill_id == id)
            .cloned()
            .unwrap_or_else(|| panic!("skill {id} is not in SHIPPED_KIT_SKILLS"))
    };

    let kits = live_kits(&live());
    assert_eq!(kits.len(), 20, "one kit per shipped species");
    let ids: BTreeSet<u32> = kits.iter().map(|k| k.species_id).collect();
    assert_eq!(ids.len(), 20, "no species id twice: {ids:?}");

    for (species_id, base_speed, movement, role, stance, light_id, heavy_id) in expected {
        let want = SpeciesTactics {
            species_id,
            base_speed,
            movement,
            role,
            stance,
            light: skill(light_id),
            heavy: skill(heavy_id),
        };
        assert_eq!(
            kits.iter().find(|k| k.species_id == species_id),
            Some(&want),
            "the kit of species {species_id}"
        );
    }
}

/// A skill id that is not loaded is `KitTier` naming that id, in either slot.
#[test]
fn build_kits_rejects_an_unloaded_skill_in_either_kit_slot() {
    for kit_ids in [[99, 2], [1, 99]] {
        assert_eq!(
            build_kits(&[species_kit(1, 40, kit_ids)], &base_skills()),
            Err(TacticsContentError::KitTier {
                species_id: 1,
                skill_id: 99
            }),
            "kit {kit_ids:?}"
        );
    }
}

/// The shipped content gives exactly these 20 species their `signature` and `footprint`, every
/// value as a literal.
#[test]
fn the_twenty_shipped_species_hold_their_dormant_levers_st77_1() {
    // Species id, signature, footprint.
    let expected = [
        (1, None, 1),
        (2, None, 1),
        (3, None, 1),
        (4, None, 1),
        (5, None, 1),
        (6, None, 1),
        (7, None, 1),
        (8, None, 1),
        (9, None, 1),
        (10, None, 1),
        (20, None, 1),
        (21, None, 1),
        (22, None, 1),
        (23, None, 1),
        (30, None, 1),
        (31, None, 1),
        (40, None, 1),
        (41, None, 1),
        (42, None, 1),
        (43, None, 1),
    ];

    let levers = live_levers(&live());
    assert_eq!(levers.len(), 20, "one entry per shipped species");

    for (id, signature, footprint) in expected {
        assert_eq!(
            levers.get(&id),
            Some(&(signature, footprint)),
            "the dormant levers of species {id}"
        );
    }
}
