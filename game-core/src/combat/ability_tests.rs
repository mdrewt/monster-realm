//! Passive abilities: ability validation, content loading, and the abilities the
//! shipped content assigns. One nested module per facet; each keeps its own fixtures.

pub mod passive_system {
    //! Passive ability validation and content loading.

    use crate::combat::ability::{AbilityEffect, StatusKind};
    use crate::content::{
        parse_abilities_parts, parse_species_parts, validate_abilities, AbilityDef, Species,
    };
    use crate::monster::types::{Affinity, StatBlock};

    // ---------------------------------------------------------------------------
    // Fixture helpers
    // ---------------------------------------------------------------------------

    fn make_stat_block() -> StatBlock {
        StatBlock {
            hp: 100,
            attack: 40,
            defense: 40,
            speed: 40,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    /// Build a minimal valid AbilityDef.
    fn make_ability_def(id: u32, effect: AbilityEffect) -> AbilityDef {
        AbilityDef {
            id,
            name: format!("Ability{id}"),
            effect,
        }
    }

    /// Build a minimal valid Species with ability=None.
    fn make_species(id: u32, ability: Option<u32>) -> Species {
        Species {
            id,
            name: format!("Species{id}"),
            base_stats: make_stat_block(),
            affinity: Affinity::Water,
            learnable_skill_ids: vec![1],
            ability,
            tier: 0,
        }
    }

    // ===========================================================================
    // EARS-13: validate_abilities rejects duplicate ability id
    //
    // Two AbilityDefs both with id=1 → Err(...).
    //
    // Kills: an impl that silently ignores duplicate ids (e.g. using a HashMap
    // that overwrites without checking).
    // ===========================================================================

    #[test]
    fn ears_13_validate_abilities_rejects_duplicate_id() {
        let abilities = vec![
            make_ability_def(
                1,
                AbilityEffect::StatusImmunity {
                    immune_to: StatusKind::Burn,
                },
            ),
            make_ability_def(
                1,
                AbilityEffect::StatusImmunity {
                    immune_to: StatusKind::Poison,
                },
            ),
        ];
        let species: Vec<Species> = vec![];

        let result = validate_abilities(&abilities, &species);

        assert!(
        result.is_err(),
        "TEETH (EARS-13): validate_abilities must reject two AbilityDefs with the same id=1; \
         an impl using HashMap::insert without duplicate checking silently drops one and returns Ok"
    );
    }

    // ===========================================================================
    // EARS-14: validate_abilities rejects EntryHeal denom < 2
    //
    // AbilityDef with EntryHeal(denom:1) → Err(...) (denom 0/1 = free full-heal).
    //
    // Kills: an impl that only validates denom==0 (not denom==1), or one that
    // doesn't validate denom at all.
    // ===========================================================================

    #[test]
    fn ears_14_validate_abilities_rejects_entry_heal_denom_below_2() {
        let abilities_denom_1 = vec![make_ability_def(1, AbilityEffect::EntryHeal { denom: 1 })];
        let species: Vec<Species> = vec![];

        let result = validate_abilities(&abilities_denom_1, &species);
        assert!(
        result.is_err(),
        "TEETH (EARS-14a): validate_abilities must reject EntryHeal{{denom:1}}; \
         denom=1 grants a free full-heal on entry — an impl that only rejects denom==0 passes 1 through"
    );

        let abilities_denom_0 = vec![make_ability_def(1, AbilityEffect::EntryHeal { denom: 0 })];
        let result_0 = validate_abilities(&abilities_denom_0, &species);
        assert!(
            result_0.is_err(),
            "TEETH (EARS-14b): validate_abilities must also reject EntryHeal{{denom:0}}; \
         denom=0 would cause division-by-zero or unconditional full-heal"
        );

        // denom=2 is exactly the threshold — must be accepted.
        let abilities_denom_2 = vec![make_ability_def(1, AbilityEffect::EntryHeal { denom: 2 })];
        let result_2 = validate_abilities(&abilities_denom_2, &species);
        assert!(
        result_2.is_ok(),
        "TEETH (EARS-14c): validate_abilities must accept EntryHeal{{denom:2}} (the minimum valid value); \
         an impl with a strict > 2 boundary incorrectly rejects denom=2"
    );
    }

    // ===========================================================================
    // EARS-15: validate_abilities rejects species with dangling ability id
    //
    // Species has ability: Some(99), no AbilityDef with id=99 → Err(...).
    //
    // Kills: an impl that validates the ability registry in isolation without
    // cross-checking species references.
    // ===========================================================================

    #[test]
    fn ears_15_validate_abilities_rejects_dangling_species_ref() {
        let abilities = vec![make_ability_def(
            1,
            AbilityEffect::StatusImmunity {
                immune_to: StatusKind::Freeze,
            },
        )];
        let species = vec![make_species(42, Some(99))]; // species 42 references ability 99 — doesn't exist

        let result = validate_abilities(&abilities, &species);

        assert!(
            result.is_err(),
            "TEETH (EARS-15): validate_abilities must reject a species referencing non-existent \
         ability id=99 when only id=1 is defined; \
         an impl that validates only the abilities list (not species cross-refs) returns Ok here"
        );
    }

    // ===========================================================================
    // EARS-16: validate_abilities accepts valid data
    //
    // Valid abilities + species with ability:None and ability:Some(1) → Ok(()).
    //
    // Kills: an impl that always returns Err, or that incorrectly flags valid
    // data as invalid.
    // ===========================================================================

    #[test]
    fn ears_16_validate_abilities_accepts_valid_data() {
        let abilities = vec![
            make_ability_def(
                1,
                AbilityEffect::StatusImmunity {
                    immune_to: StatusKind::Burn,
                },
            ),
            make_ability_def(2, AbilityEffect::EntryHeal { denom: 4 }),
        ];
        let species = vec![
            make_species(1, None),    // no ability
            make_species(2, Some(1)), // references ability id=1 (exists)
            make_species(3, Some(2)), // references ability id=2 (exists)
        ];

        let result = validate_abilities(&abilities, &species);

        assert!(
            result.is_ok(),
            "TEETH (EARS-16): validate_abilities must return Ok(()) for valid data; \
         got Err: {:?}",
            result.err()
        );
    }

    // ===========================================================================
    // EARS-17: parse_abilities_parts parses embedded RON correctly
    //
    // Parse the literal 000-core.ron content. Must yield 3 entries with exact
    // values: id=1 "Flame Body" StatusImmunity(Burn), id=3 "Regeneration" EntryHeal(4).
    //
    // Kills: an impl that parses a different struct shape, ignores fields, or
    // returns a different count.
    // ===========================================================================

    #[test]
    fn ears_17_parse_abilities_parses_core_ron() {
        // This is the verbatim content of content/abilities/000-core.ron.
        let ron_str = r#"[
    (
        id: 1,
        name: "Flame Body",
        effect: StatusImmunity(immune_to: Burn),
    ),
    (
        id: 2,
        name: "Vital Spirit",
        effect: StatusImmunity(immune_to: Sleep),
    ),
    (
        id: 3,
        name: "Regeneration",
        effect: EntryHeal(denom: 4),
    ),
]"#;

        let abilities = parse_abilities_parts(&[("inline", ron_str)]).expect(
            "TEETH (EARS-17): parse_abilities must parse the 3-entry abilities RON without error",
        );

        assert_eq!(
            abilities.len(),
            3,
            "TEETH (EARS-17): parsed abilities must contain exactly 3 entries; \
         an impl that truncates or skips entries would return a different count"
        );

        // First entry: id=1 "Flame Body" StatusImmunity(Burn)
        assert_eq!(
            abilities[0].id, 1,
            "TEETH (EARS-17): first ability must have id=1"
        );
        assert_eq!(
            abilities[0].name, "Flame Body",
            "TEETH (EARS-17): first ability must be named 'Flame Body'"
        );
        assert_eq!(
            abilities[0].effect,
            AbilityEffect::StatusImmunity {
                immune_to: StatusKind::Burn
            },
            "TEETH (EARS-17): first ability must have effect StatusImmunity(Burn); \
         an impl that parses the wrong StatusKind or wrong effect variant fails here"
        );

        // Third entry: id=3 "Regeneration" EntryHeal(denom:4)
        assert_eq!(
            abilities[2].id, 3,
            "TEETH (EARS-17): third ability must have id=3"
        );
        assert_eq!(
            abilities[2].name, "Regeneration",
            "TEETH (EARS-17): third ability must be named 'Regeneration'"
        );
        assert_eq!(
            abilities[2].effect,
            AbilityEffect::EntryHeal { denom: 4 },
            "TEETH (EARS-17): third ability must have effect EntryHeal{{denom:4}}; \
         an impl that parses a wrong denom (e.g. 0 or 1) or wrong variant fails here"
        );
    }

    // ===========================================================================
    // EARS-18: load_abilities loads content without error
    //
    // load_abilities() must return Ok with exactly 3 items (matching the one
    // file in content/abilities/ with 3 entries).
    //
    // Kills: an impl where build.rs does not embed the abilities dir, where the
    // embedded constant is empty, or where parse fails at load time.
    // ===========================================================================

    #[test]
    fn ears_18_load_abilities_returns_three_items() {
        let abilities = crate::content::load_abilities().expect(
            "TEETH (EARS-18): load_abilities() must succeed; \
                 failing here means the ABILITIES_RON_PARTS static is missing or parse fails",
        );

        assert_eq!(
        abilities.len(),
        3,
        "TEETH (EARS-18): load_abilities() must return exactly 3 abilities (the 000-core.ron content); \
         a wrong count means build.rs embedded the wrong files or the RON was truncated"
    );
    }

    // ===========================================================================
    // EARS-19: Species with no ability field defaults to None
    //
    // Parse species RON that omits the `ability` field. Must deserialize with
    // ability: None (via #[serde(default)]).
    //
    // Kills: an impl that adds the `ability` field WITHOUT #[serde(default)],
    // which would cause a deserialization error when the field is absent.
    // ===========================================================================

    #[test]
    fn ears_19_species_ability_field_defaults_to_none() {
        // This mirrors what the existing species RON files look like — they do NOT
        // have an `ability` field. The #[serde(default)] attr must make this parse.
        let ron_str = r#"[
    (
        id: 1,
        name: "Flameling",
        base_stats: (hp: 45, attack: 49, defense: 49, speed: 65, sp_attack: 65, sp_defense: 45),
        affinity: Fire,
        learnable_skill_ids: [1, 2],
    ),
]"#;

        let species_list = parse_species_parts(&[("inline", ron_str)]).expect(
            "TEETH (EARS-19): parse_species must succeed even when the `ability` field is absent; \
                 a missing #[serde(default)] causes a deserialization error here",
        );

        assert_eq!(
            species_list.len(),
            1,
            "TEETH (EARS-19): must parse exactly 1 species"
        );
        assert_eq!(
            species_list[0].ability, None,
            "TEETH (EARS-19): species parsed without an `ability` field must default to None; \
         any other value means the default is wrong or the field was incorrectly initialized"
        );
    }
}

pub mod passive_hardening {
    //! Passive ability hardening: the server content sync validates abilities.

    // ===========================================================================
    // validate_abilities is NOT called from sync_content_inner.
    //
    // `sync_content_inner` calls validate_content, validate_encounters,
    // validate_evolution_fusion, validate_npc_content, and validate_shops — but
    // NOT validate_abilities. This means a content author can publish species rows
    // with dangling ability ids (e.g., `ability: Some(99)` where id=99 does not
    // exist in the abilities registry) and the server will accept it without error.
    //
    // This test gates that the word "validate_abilities" appears in the
    // sync_content_inner source body.
    // ===========================================================================

    /// RT-A14-01: pins that sync_content_inner calls validate_abilities.
    ///
    /// Kills: an impl of sync_content_inner that omits validate_abilities, allowing
    /// dangling species ability references or invalid denom values to slip through
    /// to the live server without rejection.
    #[test]
    fn rt_a14_01_sync_content_inner_calls_validate_abilities() {
        let src = include_str!("../../../server-module/src/content.rs");

        assert!(
            src.contains("validate_abilities"),
            "RT-A14-01 TEETH: server-module/src/content.rs must call validate_abilities \
         in sync_content_inner (the validate phase, before any DB write). \
         Without this call, invalid species ability references (dangling ids, \
         denom < 2 in a crafted ability def) can reach the live server without \
         rejection. Current source does NOT contain 'validate_abilities'. \
         Fix: add `validate_abilities(&abilities, &species)` to the validate \
         phase of sync_content_inner, following the validate_shops / \
         validate_evolution_fusion precedent."
        );
    }
}

pub mod content_wiring {
    //! The ability each shipped species names, and the effect each ability id resolves to.

    use crate::combat::ability::{AbilityEffect, StatusKind};
    use crate::content::{load_abilities, load_species};

    // ---------------------------------------------------------------------------
    // species content assigns ability IDs (schema → content level)
    // ---------------------------------------------------------------------------

    /// Flameling (id=1) must have ability_id=1 (Flame Body).
    ///
    /// Kills: a species RON that omits the `ability` field on Flameling (the field
    /// defaults to `None` via `#[serde(default)]`, leaving ability_id unset).
    /// A content author who forgets `ability: Some(1)` would leave Flameling unable
    /// to use its defining trait. This test makes the assignment mandatory.
    #[test]
    fn content_flameling_has_flame_body_ability() {
        let species = load_species().expect("species must load");
        let flameling = species
            .iter()
            .find(|s| s.id == 1)
            .expect("Flameling (id=1) must exist in species registry");
        assert_eq!(
            flameling.ability,
            Some(1),
            "TEETH (14.5c-1a): Flameling must have ability_id=1 (Flame Body); \
         the species RON must include `ability: Some(1)`. \
         A missing entry causes ability to default to None."
        );
    }

    /// Sproutlet (id=3) must have ability_id=3 (Regeneration).
    ///
    /// Kills: omitting `ability: Some(3)` in the Sproutlet RON entry; the field
    /// would default to `None` and EntryHeal would never fire for Sproutlet in game.
    #[test]
    fn content_sproutlet_has_regeneration_ability() {
        let species = load_species().expect("species must load");
        let sproutlet = species
            .iter()
            .find(|s| s.id == 3)
            .expect("Sproutlet (id=3) must exist in species registry");
        assert_eq!(
            sproutlet.ability,
            Some(3),
            "TEETH (14.5c-1b): Sproutlet must have ability_id=3 (Regeneration); \
         the species RON must include `ability: Some(3)`. \
         A missing entry causes EntryHeal to never fire for Sproutlet."
        );
    }

    /// Tidalin (id=2) must have no ability (baseline species).
    ///
    /// Keeps the registry honest: not every species needs an ability, and Tidalin
    /// is the control case for `ability: None` in the default content set.
    #[test]
    fn content_tidalin_has_no_ability() {
        let species = load_species().expect("species must load");
        let tidalin = species
            .iter()
            .find(|s| s.id == 2)
            .expect("Tidalin (id=2) must exist in species registry");
        assert_eq!(
            tidalin.ability, None,
            "TEETH (14.5c-1c): Tidalin must have no ability (ability: None); \
         the content baseline must include at least one species without an ability."
        );
    }

    // ---------------------------------------------------------------------------
    // ability store resolves correctly from content
    // ---------------------------------------------------------------------------

    /// ability_id=1 resolves to `StatusImmunity { immune_to: Burn }`.
    ///
    /// Kills: a content author who sets the wrong effect on ability id=1 (e.g.
    /// `EntryHeal` instead of `StatusImmunity`), or mixes up ability IDs. The
    /// wiring path uses `build_ability_store` to resolve id→effect; this test
    /// pins that the id→effect mapping is correct in the embedded content.
    #[test]
    fn content_driven_ability_store_resolves_flame_body() {
        let abilities = load_abilities().expect("abilities must load");
        let flame_body = abilities
            .iter()
            .find(|a| a.id == 1)
            .expect("ability id=1 (Flame Body) must exist in abilities registry");
        assert!(
            matches!(
                &flame_body.effect,
                AbilityEffect::StatusImmunity {
                    immune_to: StatusKind::Burn
                }
            ),
            "TEETH (14.5c-2a): ability id=1 must be StatusImmunity {{ immune_to: Burn }} \
         (Flame Body); got {:?}",
            flame_body.effect
        );
    }

    /// ability_id=3 resolves to `EntryHeal { denom: 4 }`.
    ///
    /// Kills: wrong denom (e.g. denom=8 would halve the heal) or wrong effect kind.
    #[test]
    fn content_driven_ability_store_resolves_regeneration() {
        let abilities = load_abilities().expect("abilities must load");
        let regen = abilities
            .iter()
            .find(|a| a.id == 3)
            .expect("ability id=3 (Regeneration) must exist in abilities registry");
        assert!(
            matches!(&regen.effect, AbilityEffect::EntryHeal { denom: 4 }),
            "TEETH (14.5c-2b): ability id=3 must be EntryHeal {{ denom: 4 }} (Regeneration); \
         got {:?}",
            regen.effect
        );
    }
}
