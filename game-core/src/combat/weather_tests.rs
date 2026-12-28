//! Weather / field state: attack modifiers, known damage answers under weather,
//! and content validation of weather-setting skills. One nested module per facet.

pub mod field_state {
    //! Weather / field state: the attack modifier per weather and affinity.

    use crate::combat::weather::{weather_attack_modifier, WeatherEffect};
    use crate::monster::types::Affinity;

    // ---------------------------------------------------------------------------
    // TEST 1 (EARS-1): Rain boosts Water attacks (3/2 multiplier)
    //
    // weather_attack_modifier(Some(Rain), Water) → (3, 2).
    // With the same base damage, Rain must produce higher damage than no-weather.
    //
    // Kills: an impl that returns (1,1) for Rain+Water instead of (3,2),
    // or swaps Rain boosts (applies to Fire instead of Water).
    // ---------------------------------------------------------------------------

    /// Kills: an impl returning (1,1) for Rain+Water — produces the same damage as
    /// no-weather, failing the > assertion; or an impl swapping Rain to boost Fire.
    #[test]
    fn weather_modifier_rain_boosts_water() {
        let rain = WeatherEffect::Rain { turns_remaining: 3 };
        let (numer, denom) = weather_attack_modifier(Some(&rain), Affinity::Water);
        assert_eq!(
            (numer, denom),
            (3, 2),
            "TEETH: Rain + Water must return (3,2) — a (1,1) impl produces the same damage \
         as no-weather and fails the known-answer check; a swapped impl gives (1,2)"
        );
    }

    // ---------------------------------------------------------------------------
    // TEST 2 (EARS-2): Rain nerfs Fire attacks (1/2 multiplier)
    //
    // weather_attack_modifier(Some(Rain), Fire) → (1, 2).
    // Rain halves Fire damage.
    //
    // Kills: an impl that doesn't nerf Fire under Rain (returns (1,1) or (3,2)).
    // ---------------------------------------------------------------------------

    /// Kills: an impl returning (1,1) for Rain+Fire (no nerf) or (3,2) (wrong boost).
    #[test]
    fn weather_modifier_rain_nerfs_fire() {
        let rain = WeatherEffect::Rain { turns_remaining: 3 };
        let (numer, denom) = weather_attack_modifier(Some(&rain), Affinity::Fire);
        assert_eq!(
            (numer, denom),
            (1, 2),
            "TEETH: Rain + Fire must return (1,2) — an impl returning (1,1) doesn't nerf \
         Fire under Rain; a wrong impl returning (3,2) would boost Fire under Rain"
        );
    }

    // ---------------------------------------------------------------------------
    // TEST 3 (EARS-3): Sun boosts Fire attacks (3/2 multiplier)
    //
    // weather_attack_modifier(Some(Sun), Fire) → (3, 2).
    //
    // Kills: an impl that applies Rain's modifier to Sun, or returns (1,1) for Sun+Fire.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that applies Rain's logic to Sun (giving (1,2) for Fire under Sun)
    /// or an impl returning (1,1) for Sun+Fire.
    #[test]
    fn weather_modifier_sun_boosts_fire() {
        let sun = WeatherEffect::Sun { turns_remaining: 3 };
        let (numer, denom) = weather_attack_modifier(Some(&sun), Affinity::Fire);
        assert_eq!(
            (numer, denom),
            (3, 2),
            "TEETH: Sun + Fire must return (3,2) — an impl that swaps Sun/Rain modifiers \
         returns (1,2) for Fire under Sun; a (1,1) impl fails the known-answer check"
        );
    }

    // ---------------------------------------------------------------------------
    // TEST 4 (EARS-4): Sun nerfs Water attacks (1/2 multiplier)
    //
    // weather_attack_modifier(Some(Sun), Water) → (1, 2).
    //
    // Kills: an impl that applies Rain's Water boost to Sun+Water, or returns (1,1).
    // ---------------------------------------------------------------------------

    /// Kills: an impl that swaps Sun/Rain modifiers (gives (3,2) for Water under Sun),
    /// or returns (1,1) for Sun+Water.
    #[test]
    fn weather_modifier_sun_nerfs_water() {
        let sun = WeatherEffect::Sun { turns_remaining: 3 };
        let (numer, denom) = weather_attack_modifier(Some(&sun), Affinity::Water);
        assert_eq!(
            (numer, denom),
            (1, 2),
            "TEETH: Sun + Water must return (1,2) — a swapped impl gives (3,2) for Water \
         under Sun; a (1,1) impl fails the known-answer check"
        );
    }

    // ---------------------------------------------------------------------------
    // TEST 5 (EARS-5): Sandstorm and Hail have no attack modifier for any affinity
    //
    // weather_attack_modifier(Some(Sandstorm), Plant) → (1, 1).
    // weather_attack_modifier(Some(Hail), Plant) → (1, 1).
    // weather_attack_modifier(None, Plant) → (1, 1).
    //
    // Kills: an impl that accidentally applies Rain/Sun's logic to Sandstorm/Hail.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that applies Rain's Water boost to Sandstorm/Hail (e.g., if
    /// the match fallthrough accidentally picks up Rain's arm for a non-Rain weather).
    #[test]
    fn weather_modifier_neutral_is_unchanged() {
        // Sandstorm + Plant (not Water or Fire) → no modifier
        let sandstorm = WeatherEffect::Sandstorm { turns_remaining: 3 };
        let (n, d) = weather_attack_modifier(Some(&sandstorm), Affinity::Plant);
        assert_eq!(
            (n, d),
            (1, 1),
            "TEETH: Sandstorm + Plant must return (1,1); \
         an impl that accidentally applies Rain's arm returns (3,2) or (1,2)"
        );

        // Hail + Plant → no modifier
        let hail = WeatherEffect::Hail { turns_remaining: 3 };
        let (n2, d2) = weather_attack_modifier(Some(&hail), Affinity::Plant);
        assert_eq!(
            (n2, d2),
            (1, 1),
            "TEETH: Hail + Plant must return (1,1); \
         an impl incorrectly applying Sun's arm would return (1,2)"
        );

        // No weather → no modifier
        let (n3, d3) = weather_attack_modifier(None, Affinity::Water);
        assert_eq!(
            (n3, d3),
            (1, 1),
            "TEETH: None weather + Water must return (1,1); \
         an impl accidentally applying Rain's Water boost to None fails here"
        );
    }
}

pub mod chip_and_damage {
    //! Weather in `calc_damage`: known damage answers.

    use crate::combat::type_chart::tests::make_type_chart;
    use crate::combat::types::BattleMonster;
    use crate::combat::weather::WeatherEffect;
    use crate::content::SkillDef;
    use crate::monster::types::{Affinity, StatBlock};

    // ===========================================================================
    // Rain attack modifier is applied after variance step
    //
    // Known-answer: Fire attacker (L5, atk=40) using Water skill (power=40, variance=100)
    // vs Plant defender (def=40) under Rain.
    //
    // Formula:
    //   base = (2*5/5 + 2) * 40 * 40 / 40 / 50 + 2
    //        = (2+2) * 40 * 40 / 40 / 50 + 2
    //        = 4 * 40 * 40 / 40 / 50 + 2 = 160*40/40/50+2 = 160/50+2 = 3+2 = 5
    //   STAB: Water skill on Fire attacker — no STAB. stab = 5.
    //   type_mod: Water vs Plant = 5 (not very effective in type_chart.ron).
    //             5 * 5 / 10 = 2 (integer division)
    //   variance_mod: 2 * 100 / 100 = 2
    //   weather_mod (Rain + Water): 2 * 3 / 2 = 3 (integer: 6/2 = 3)
    //   final = max(1, 3) = 3
    //
    // vs no weather:
    //   weather_mod (None): 2 * 1 / 1 = 2
    //   final = max(1, 2) = 2
    //
    // Rain must boost Water damage: 3 > 2.
    //
    // Kills: an impl where weather_attack_modifier is consulted but returns (1,1)
    // for Rain+Water, or where the modifier is applied before instead of after variance.
    // ===========================================================================

    /// Kills: an impl where weather_attack_modifier returns (1,1) for Rain+Water
    /// (produces 2 instead of 3, failing the > check);
    /// or an impl that applies the weather modifier before variance
    /// (would produce different but still incorrect amounts).
    #[test]
    fn rain_boosts_water_damage_known_answer() {
        use crate::combat::damage::calc_damage;

        let chart = make_type_chart();

        // Fire attacker, Water skill, vs Plant defender.
        let attacker = BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 5,
            current_hp: 100,
            max_hp: 100,
            stats: StatBlock {
                hp: 100,
                attack: 40,
                defense: 40,
                speed: 50,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![2],
            status: None,
        };
        let defender = BattleMonster {
            species_id: 2,
            affinity: Affinity::Plant,
            level: 5,
            current_hp: 100,
            max_hp: 100,
            stats: StatBlock {
                hp: 100,
                attack: 40,
                defense: 40,
                speed: 40,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![],
            status: None,
        };
        let water_skill = SkillDef {
            id: 2,
            name: "Water Gun".to_string(),
            affinity: Affinity::Water,
            power: 40,
            accuracy: 100,
            pp: 25,
            sets_weather: None,
            applies_status: None,
        };

        let rain = WeatherEffect::Rain { turns_remaining: 3 };

        let (dmg_no_weather, _) =
            calc_damage(&attacker, &defender, &water_skill, &chart, 100, None);
        let (dmg_rain, _) =
            calc_damage(&attacker, &defender, &water_skill, &chart, 100, Some(&rain));

        // Known answers from the formula above:
        assert_eq!(
            dmg_no_weather, 2,
            "TEETH: Water skill with no weather on Fire attacker vs Plant must deal 2 \
         (Water vs Plant = NVE, type_mod=5*5/10=2); \
         a wrong formula produces a different value and masks the weather comparison"
        );
        assert_eq!(
            dmg_rain, 3,
            "TEETH: Water skill under Rain on Fire attacker vs Plant must deal 3 \
         (2 * 3/2 = 3 via integer arithmetic); \
         an impl returning (1,1) for Rain+Water produces 2 instead of 3"
        );
        assert!(
        dmg_rain > dmg_no_weather,
        "TEETH: Rain must boost Water damage ({dmg_rain}) above no-weather ({dmg_no_weather}); \
         an impl where weather_attack_modifier returns (1,1) for Rain+Water fails here"
    );
    }

    // ===========================================================================
    // Sun nerfs Water damage known-answer
    //
    // variance_mod = 2 (Water vs Plant = NVE); Sun + Water → (1,2): 2*1/2=1; max(1,1)=1.
    // No weather: 2. Sun halves Water: 1 < 2.
    //
    // Kills: an impl where weather_attack_modifier returns (1,1) for Sun+Water
    // (produces 2 instead of 1, failing the < check).
    // ===========================================================================

    /// Kills: an impl that returns (1,1) for Sun+Water (no nerf, dmg stays 2 instead of 1),
    /// or one that applies Rain's logic to Sun (would boost Water under Sun).
    #[test]
    fn sun_nerfs_water_damage_known_answer() {
        use crate::combat::damage::calc_damage;

        let chart = make_type_chart();

        let attacker = BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 5,
            current_hp: 100,
            max_hp: 100,
            stats: StatBlock {
                hp: 100,
                attack: 40,
                defense: 40,
                speed: 50,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![2],
            status: None,
        };
        let defender = BattleMonster {
            species_id: 2,
            affinity: Affinity::Plant,
            level: 5,
            current_hp: 100,
            max_hp: 100,
            stats: StatBlock {
                hp: 100,
                attack: 40,
                defense: 40,
                speed: 40,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![],
            status: None,
        };
        let water_skill = SkillDef {
            id: 2,
            name: "Water Gun".to_string(),
            affinity: Affinity::Water,
            power: 40,
            accuracy: 100,
            pp: 25,
            sets_weather: None,
            applies_status: None,
        };

        let sun = WeatherEffect::Sun { turns_remaining: 3 };

        let (dmg_no_weather, _) =
            calc_damage(&attacker, &defender, &water_skill, &chart, 100, None);
        let (dmg_sun, _) = calc_damage(&attacker, &defender, &water_skill, &chart, 100, Some(&sun));

        assert_eq!(
            dmg_no_weather, 2,
            "baseline Water damage with no weather must be 2 \
         (Water vs Plant = NVE, type_mod=5*5/10=2; formula anchor)"
        );
        assert_eq!(
            dmg_sun, 1,
            "TEETH: Water skill under Sun must deal 1 (2*1/2=1 via integer arithmetic); \
         an impl returning (1,1) for Sun+Water produces 2 (no nerf); \
         an impl applying Rain's Water boost to Sun produces 3 (wrong boost)"
        );
        assert!(
            dmg_sun < dmg_no_weather,
            "TEETH: Sun must NERF Water damage ({dmg_sun}) below no-weather ({dmg_no_weather}); \
         an impl without the Sun+Water nerf fails here"
        );
    }
}

pub mod recruit_and_ordering {
    //! Weather in validate_content.
    //!
    //! RT-W14-VALID-01: validate_content's weather cross-check is an exhaustive `match`
    //!     on WeatherKind with no wildcard arm (the compile-time OCP gate). This test pins
    //!     that a skill setting any WeatherKind is accepted at runtime.

    use crate::combat::weather::WeatherKind;

    // ===========================================================================
    // RT-W14-VALID-01: validate_content accepts EVERY WeatherKind (runtime pin).
    //
    // `validate_content`'s weather cross-check is an exhaustive `match` on `WeatherKind`
    // with no wildcard arm, every variant accepted. This test pins the runtime half of that:
    // "content validation accepts every weather-setting skill" is a live invariant
    // (sync_content_inner runs validate_content) that no other test pins — other
    // validate_content tests pin rejections or accept only the shipped content, never
    // every WeatherKind.
    // ===========================================================================

    /// pin that `validate_content` ACCEPTS a skill setting
    /// each of the four `WeatherKind` variants at RUNTIME, one skill per case so a failure
    /// names the offending variant.
    ///
    /// HONEST SCOPE — read this before trusting the test for more than it proves:
    /// * What it pins: RUNTIME acceptance of `sets_weather: Some(k)` for every `k`.
    /// * What it does NOT pin: the OCP property. The open/closed gate for `WeatherKind` is
    ///   the COMPILER — `validate_content`'s weather cross-check is an exhaustive `match`
    ///   with no wildcard arm, so a new variant is a compile error there. No runtime test
    ///   can red the replacement of that `match` with `_ => {}`.
    ///
    /// NEGATIVE CONTROL (mandatory, see the last case in the table): a positive `is_ok()`
    /// pin over inputs that structurally cannot be rejected is barely stronger than no
    /// test — the whole-function mutant `validate_content(..) { Ok(()) }`
    /// survives it untouched. The final case is a weather-setting skill that is ALSO
    /// independently invalid (`power: 0`, rejected by `validate_content`'s power guard,
    /// which sits inside the same per-skill loop), asserted `is_err()`. That proves the RON
    /// fixture really reaches the skill-validation loop and kills the always-`Ok` mutant.
    #[test]
    fn rt_w14_valid_01_validate_content_accepts_every_weather_kind() {
        use crate::content::{
            parse_skills, parse_species_parts, parse_type_chart, validate_content,
        };

        // One species that learns exactly the one skill each case defines, so
        // `validate_content`'s species cross-check (every species has a non-empty
        // `learnable_skill_ids`, and each id names an existing skill) never fires and
        // cannot be confused with the weather guard.
        let species_ron = r#"[
        (id: 1, name: "A", base_stats: (hp:45,attack:49,defense:49,speed:65,sp_attack:65,sp_defense:45),
         affinity: Fire, learnable_skill_ids: [1])
    ]"#;
        let species = parse_species_parts(&[("inline", species_ron)]).expect("species parse");
        let type_chart = parse_type_chart("[]").expect("type chart parse");
        let items = vec![];

        // ONE SKILL PER ITERATION, on purpose: a single 4-skill fixture returns one
        // Result and cannot name which variant was rejected.
        let cases = [
            (WeatherKind::Rain, "Rain"),
            (WeatherKind::Sun, "Sun"),
            (WeatherKind::Sandstorm, "Sandstorm"),
            (WeatherKind::Hail, "Hail"),
        ];

        let mut checked = 0usize;
        for (kind, name) in cases {
            // The table's own consistency, pinned cheaply: the RON below is built from the
            // STRING, so a mistyped pair would silently test the wrong variant four times.
            assert_eq!(
                format!("{kind:?}"),
                name,
                "RT-W14-VALID-01 table is inconsistent: WeatherKind::{kind:?} is paired with the \
             RON name {name:?}, so the fixture would not exercise the variant it claims to"
            );

            // power: 40 / accuracy: 100 keep `validate_content`'s unrelated per-skill guards
            // (power must be > 0; accuracy must be in [1, 100]) silent, so an `is_err()` here
            // could only come from the weather cross-check.
            let skills_ron = format!(
                r#"[(id: 1, name: "WeatherMove", affinity: Water, power: 40, accuracy: 100, pp: 10, sets_weather: Some({name}))]"#
            );
            let skills = parse_skills(&skills_ron).expect("skills parse");

            let result = validate_content(&species, &skills, &type_chart, &items);
            assert!(
                result.is_ok(),
                "RT-W14-VALID-01: validate_content must ACCEPT a skill with \
             sets_weather: Some({name}) — every WeatherKind variant is legal content \
             (validate_content's weather cross-check is an exhaustive match on WeatherKind \
             that accepts every variant). \
             Rejected variant: {name}. Got: {result:?}"
            );
            checked += 1;
        }

        // ANTI-VACUITY: the loop must actually have run four times. A future edit that
        // empties the table would otherwise leave this test passing on nothing.
        assert_eq!(
            checked, 4,
            "RT-W14-VALID-01: all four WeatherKind variants must have been exercised; only \
         {checked} were. An empty/short table makes every assertion above unreachable."
        );

        // --- NEGATIVE CONTROL ---------------------------------------------------------
        // A weather-setting skill that is INDEPENDENTLY invalid: power == 0 is rejected by
        // `validate_content`'s power guard, inside the same per-skill loop the weather match
        // lives in.
        // Kills the whole-function mutant `validate_content(..) -> Result<(),String> {
        // Ok(()) }`, which every `is_ok()` assertion above survives, and proves the fixture
        // really reaches skill validation rather than short-circuiting somewhere earlier.
        let invalid_skills_ron = r#"[
        (id: 1, name: "Powerless Hail", affinity: Water, power: 0, accuracy: 100, pp: 10, sets_weather: Some(Hail))
    ]"#;
        let invalid_skills = parse_skills(invalid_skills_ron).expect("skills parse");
        let negative = validate_content(&species, &invalid_skills, &type_chart, &items);
        assert!(
            negative.is_err(),
            "RT-W14-VALID-01 NEGATIVE CONTROL: validate_content must REJECT a weather-setting \
         skill with power=0 (validate_content's power guard: power must be > 0). \
         If this is Ok, validate_content is not validating skills at all — and every \
         is_ok() assertion above is vacuous. Got: \
         {negative:?}"
        );
        let message = negative.unwrap_err();
        assert!(
            message.contains("power=0"),
            "RT-W14-VALID-01 NEGATIVE CONTROL: the rejection must come from validate_content's \
         power guard (power must be > 0) inside the per-skill loop (its message names \
         power=0), not from some earlier \
         cross-check that would not prove the loop was reached. Got: {message}"
        );
    }
}
