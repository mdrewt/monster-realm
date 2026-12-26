//! `monster_mgmt_tests` the REKEY exists-predicate
//! `monster_mgmt::has_monsters`.
//!
//! Declared from `monster_mgmt.rs` as a cfg(test)
//! `#[path = "monster_mgmt_tests.rs"] mod monster_mgmt_tests;`
//! so `super` resolves to the `monster_mgmt` module (this file uses absolute
//! `crate::` paths throughout, so nothing here depends on that resolution).
//!
//! The test below runs the shipped predicate against the in-memory host
//! (`native_host_tests`) and pins its answer to the rows that actually exist,
//! which no source scan can do. Rows are seeded and removed through the fixture
//! handle, never through a database write path; every monster write in this file
//! is a SHIPPED function's own (via the host's opt-in write path), and seeded
//! projections are built by the shipped `marshal::pub_from_monster`.

use crate::native_host_tests::fixture;
use crate::schema::Monster;
use spacetimedb::Identity;

/// A complete private monster row owned by `owner`. Every column the EG1
/// schema declares is set explicitly so the seeded bytes decode exactly as the
/// generated reader expects; every non-identity scalar is ZERO on purpose, so a
/// predicate that additionally inspects a payload column (a level or a stat
/// above zero, ...) cannot pass on this row — `has_monsters` reads ownership and
/// nothing else.
fn rb41_owned_monster(owner: Identity, monster_id: u64) -> Monster {
    Monster {
        monster_id,
        owner_identity: owner,
        species_id: 0,
        nickname: String::new(),
        level: 0,
        xp: 0,
        iv_hp: 0,
        iv_attack: 0,
        iv_defense: 0,
        iv_speed: 0,
        iv_sp_attack: 0,
        iv_sp_defense: 0,
        nature_kind: game_core::NatureKind::Hardy,
        ev_hp: 0,
        ev_attack: 0,
        ev_defense: 0,
        ev_speed: 0,
        ev_sp_attack: 0,
        ev_sp_defense: 0,
        stat_hp: 0,
        stat_attack: 0,
        stat_defense: 0,
        stat_speed: 0,
        stat_sp_attack: 0,
        stat_sp_defense: 0,
        current_hp: 0,
        party_slot: 0,
        last_care_at_ms: 0,
        essence_fire: 0,
        essence_water: 0,
        essence_plant: 0,
        essence_electric: 0,
        essence_earth: 0,
        essence_wind: 0,
        essence_light: 0,
        essence_dark: 0,
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
        last_essence_train_at_ms: 0,
    }
}

/// `monster_mgmt::has_monsters` must answer from the CURRENT
/// rows of the private monster table, for the ASKED owner — false with no row,
/// false while only a stranger owns one, true once the owner owns one, false
/// again once the owner's row is gone (while the stranger's row survives). The
/// paired `accounts::account_has_game_data` assertions pin the monster disjunct
/// of the six-way `||` chain that decides whether a guest holds game data —
/// the first disjunct, and the one `join_game` makes true for every player who
/// has ever pressed play.
///
/// kills:
///   - `{ let _ = <the monster read>; false }`:
///     the owner-row assertion goes red while every source scan stays green.
///   - the inverted hollow, `{ let _ = <the monster read>; true }`: the
///     empty-table assertion goes red.
///   - a body that answers does-the-table-hold-ANY-row instead of
///     does-THIS-owner-hold-one: the stranger-only assertion goes red, and so
///     does the post-removal assertion (the stranger's row is still there).
///   - a latched or memoised answer that never returns to false once it has
///     seen a row: the post-removal assertion goes red.
///   - deleting the monster disjunct from `accounts::account_has_game_data`:
///     the paired account assertion goes red while the direct predicate
///     assertion stays green.
#[test]
fn rb41_has_monsters_tracks_real_monster_rows() {
    let fx = fixture();
    let t = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
    let _ = fx.table_composite::<Monster, Identity, u8>(
        "monster",
        ["owner_identity", "party_slot"],
        |r| (r.owner_identity, r.party_slot),
    );
    let ctx = fx.ctx();
    let owner = Identity::from_byte_array([19u8; 32]);
    let stranger = Identity::from_byte_array([20u8; 32]);

    assert!(
        !crate::monster_mgmt::has_monsters(&ctx, owner),
        "has_monsters must be false for an owner with no monster: the table is empty here, so \
         a true answer means the return value is not derived from the table read"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be false while the owner owns no row in ANY REKEY table: \
         no row of any kind has been seeded yet"
    );

    t.seed(&rb41_owned_monster(stranger, 5_002));
    assert!(
        !crate::monster_mgmt::has_monsters(&ctx, owner),
        "has_monsters must stay false when the ONLY monster belongs to a different owner: the \
         predicate answers per-owner, never table-is-non-empty"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must stay false when the only seeded row belongs to a stranger: \
         a guest claim keys on the CALLER identity, not on global table population"
    );

    t.seed(&rb41_owned_monster(owner, 5_001));
    assert!(
        crate::monster_mgmt::has_monsters(&ctx, owner),
        "has_monsters must report true while the owner owns a monster; a body that reads the \
         table and then returns a constant false (the ADR-0222 known-limit hollow) fails \
         exactly here. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
    assert!(
        crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be true through its monster disjunct while the owner owns \
         a monster and nothing else; a deleted disjunct fails exactly here. Indexes the \
         generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    assert_eq!(
        t.remove(owner),
        1,
        "the owner had exactly one monster row to remove: a different count means the seeded \
         state was not the state this test reasons about"
    );
    assert!(
        !crate::monster_mgmt::has_monsters(&ctx, owner),
        "has_monsters must return to false once the owner's last monster is gone: the answer \
         tracks live rows, so it can never latch on a row that no longer exists"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must return to false once the owner's last REKEY-table row is \
         gone: this is the state in which a guest claim is allowed to proceed"
    );
    assert!(
        crate::monster_mgmt::has_monsters(&ctx, stranger),
        "removing the owner's row must leave the stranger's monster untouched: without this \
         the negative above could be explained by an emptied table rather than by owner \
         scoping. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
}

/// **ST-native_host_tests demonstration** — the ownership guard, executed from
/// BOTH sides with a real sender.
///
/// Under the dummy context every caller is the all-zero identity, so an owner
/// check could only be probed with a monster owned by `[0; 32]` — which is
/// also `WILD_IDENTITY`. `run_as` sets the caller. The same monster, in the same
/// state, is renamed first by a STRANGER (must be refused with the exact
/// reject, and neither the private row nor its projection may change) and then
/// by its OWNER (the positive control: both rows carry the new nickname, which
/// also executes the private/projection dual-write through the host's update
/// path). kills: a deleted or inverted `require_owner`, an owner check against
/// the wrong identity, and a write that lands before the guard.
#[test]
fn nh_set_nickname_refuses_a_stranger_and_admits_the_owner() {
    use crate::schema::MonsterPub;
    let fx = fixture();
    let owner = Identity::from_byte_array([31u8; 32]);
    let stranger = Identity::from_byte_array([32u8; 32]);
    let monsters = fx
        .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
        .writable();
    let projections = fx
        .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
        .writable();
    let m = rb41_owned_monster(owner, 41);
    projections.seed(&crate::marshal::pub_from_monster(&m, 0));
    monsters.seed(&m);
    let nicknames = || {
        let private: Vec<String> = monsters.rows().into_iter().map(|r| r.nickname).collect();
        let public: Vec<String> = projections.rows().into_iter().map(|r| r.nickname).collect();
        (private, public)
    };

    let got = fx.run_as(stranger, |ctx| {
        crate::monster_mgmt::set_nickname(ctx, 41, "Thief".to_string())
    });
    assert_eq!(
        got,
        Err("not owner".to_string()),
        "a stranger must get the exact owner reject"
    );
    assert_eq!(
        nicknames(),
        (vec![String::new()], vec![String::new()]),
        "a refused rename must leave both the private row and its projection untouched"
    );

    let got = fx.run_as(owner, |ctx| {
        crate::monster_mgmt::set_nickname(ctx, 41, "Sparky".to_string())
    });
    assert_eq!(
        got,
        Ok(()),
        "the owner's rename must succeed: {:?}",
        fx.requested_indexes()
    );
    assert_eq!(
        nicknames(),
        (vec!["Sparky".to_string()], vec!["Sparky".to_string()]),
        "the owner's rename must land on the private row AND its projection, in place"
    );
}

// ===========================================================================
// the hand-enumerated site roster.
//
// Every production function that writes the private `monster` table also writes
// its `monster_pub` projection. The roster below was enumerated from production
// source (whitespace-insensitive scan of every `.monster()` / `.monster_pub()`
// insert/update/delete outside *_tests.rs): 20 sites in 19 functions.
// each site is DRIVEN here — or in the suite named beside it — and
// the store is checked with one oracle: the projection id set equals the private
// id set, and each projection is exactly `pub_from_monster(private, its tier)`.
// Each test also proves the site actually wrote (a no-op keeps any mirror green).
//
//   battle.rs  write_back_party_hp, write_back_battle_results (x2)  -> battle_tests bn_*
//   trading_session.rs apply_swap                                   -> trading_session_tests
//     ts0a_apply_swap_*, trading_tests nh_21re_apply_swap_*
//   monster_mgmt.rs set_nickname                                    -> nh_set_nickname_* above
//   monster_mgmt.rs set_party_slot, rekey_monsters, erase_monsters  -> dw_monster_mgmt_sites
//   raising.rs care, train, heal_party, essence_train,
//              consume_crystalized_essence, accrue_quality_time     -> dw_raising_sites
//   evolution.rs apply_evolution                                    -> dw_apply_evolution_site
//   movement.rs join_game (insert), taming.rs insert_recruited (ins) -> dw_insert_sites
//     (insert_recruited is the tactical recruit's insert; the 1v1 attempt_recruit is gone, bt-17)
//   pvp.rs write_back_party_hp_pvp_side_b (via forfeit_on_disconnect) -> dw_pvp_side_b_site
//   content.rs sync_content_inner (re-derive pass)                   -> dw_sync_content_site
//
// ===========================================================================

use crate::native_host_tests::{Fixture, Handle};
use crate::schema::{Battle, Inventory, MonsterPub, SpeciesRow};

const DW_T0: i64 = 1_750_000_000_000;

fn dw_a() -> Identity {
    Identity::from_byte_array([0xA1; 32])
}
fn dw_b() -> Identity {
    Identity::from_byte_array([0xB2; 32])
}
fn dw_c() -> Identity {
    Identity::from_byte_array([0xC3; 32])
}
fn dw_at(ms: i64) -> spacetimedb::Timestamp {
    spacetimedb::Timestamp::from_micros_since_unix_epoch(ms * 1000)
}
fn dw_bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
    spacetimedb::sats::bsatn::to_vec(row).expect("rows encode")
}

/// A legal level-7 species-1 monster with distinct genes and a damaged HP.
fn dw_monster(monster_id: u64, owner: Identity, party_slot: u8) -> Monster {
    let g = (monster_id % 20) as u8 + 1;
    let e = u16::from(g);
    Monster {
        monster_id,
        owner_identity: owner,
        species_id: 1,
        nickname: format!("m{monster_id}"),
        level: 7,
        xp: 0,
        iv_hp: g,
        iv_attack: g + 1,
        iv_defense: g + 2,
        iv_speed: g + 3,
        iv_sp_attack: g + 4,
        iv_sp_defense: g + 5,
        nature_kind: game_core::NatureKind::Hardy,
        ev_hp: e,
        ev_attack: e + 1,
        ev_defense: e + 2,
        ev_speed: e + 3,
        ev_sp_attack: e + 4,
        ev_sp_defense: e + 5,
        stat_hp: 40,
        stat_attack: 20,
        stat_defense: 20,
        stat_speed: 20,
        stat_sp_attack: 20,
        stat_sp_defense: 20,
        current_hp: 11,
        party_slot,
        last_care_at_ms: 0,
        essence_fire: 0,
        essence_water: 0,
        essence_plant: 0,
        essence_electric: 0,
        essence_earth: 0,
        essence_wind: 0,
        essence_light: 0,
        essence_dark: 0,
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
        last_essence_train_at_ms: 0,
    }
}

struct DwWorld<'a> {
    monsters: Handle<'a, Monster, u64>,
    pubs: Handle<'a, MonsterPub, u64>,
    stacks: Handle<'a, Inventory>,
}

/// The monster pair plus every table the rostered functions read or write.
fn dw_world(fx: &Fixture) -> DwWorld<'_> {
    use crate::schema::{ItemRow, Player, PlayerWallet, SkillRow};
    let monsters = fx
        .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
        .writable()
        .scannable()
        .unique()
        .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id);
    let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
    let _ = fx.table_composite::<Monster, Identity, u8>(
        "monster",
        ["owner_identity", "party_slot"],
        |r| (r.owner_identity, r.party_slot),
    );
    let pubs = fx
        .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
        .writable()
        .unique();
    let _ = fx.table::<MonsterPub>("monster_pub", "owner_identity", |r| r.owner_identity);
    let stacks = fx
        .table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity)
        .writable()
        .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id);
    let _ = fx
        .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
        .unique();
    let _ = fx
        .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
        .writable()
        .unique();
    let _ = fx
        .table::<Player>("player", "identity", |r| r.identity)
        .writable()
        .unique();
    let _ = fx
        .table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
        .writable()
        .unique()
        .auto_inc(|r| r.battle_id, |r, id| r.battle_id = id);
    let _ = fx.table::<Battle>("battle", "player_identity", |r| r.player_identity);
    let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
    let _ = fx
        .table_keyed::<crate::playtest::PlaytestEvent, u64>("playtest_event", "event_id", |r| {
            r.event_id
        })
        .writable()
        .unique()
        .auto_inc(|r| r.event_id, |r, id| r.event_id = id);
    let _ = fx
        .table_keyed::<crate::schema::TypeRelationRow, u64>("type_relation_row", "id", |r| r.id)
        .scannable();
    let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
    for (id, affinity, tier) in [
        (1, game_core::Affinity::Fire, 0),
        (2, game_core::Affinity::Water, 3),
    ] {
        species.seed(&SpeciesRow {
            id,
            name: format!("sp{id}"),
            base_hp: 50,
            base_attack: 50,
            base_defense: 50,
            base_speed: 50,
            base_sp_attack: 50,
            base_sp_defense: 50,
            affinity,
            learnable_skill_ids: vec![1],
            ability: None,
            tier,
        });
    }
    fx.table_keyed::<SkillRow, u32>("skill_row", "id", |r| r.id)
        .scannable()
        .seed(&SkillRow {
            id: 1,
            name: "Ember".to_string(),
            affinity: game_core::Affinity::Fire,
            power: 40,
            accuracy: 100,
            pp: 25,
        });
    let items = fx.table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id);
    for (id, recruit_bonus, train) in [(1, 150, false), (2, 0, true), (5, 0, false)] {
        items.seed(&ItemRow {
            id,
            name: format!("item{id}"),
            description: String::new(),
            recruit_bonus,
            train_stat: train.then_some(game_core::StatKind::Attack),
            train_amount: if train { 10 } else { 0 },
            sell_price: 10,
            cure_status: None,
        });
    }
    DwWorld {
        monsters,
        pubs,
        stacks,
    }
}

impl DwWorld<'_> {
    fn monster(&self, id: u64, owner: Identity, party_slot: u8) {
        let m = dw_monster(id, owner, party_slot);
        self.pubs.seed(&crate::marshal::pub_from_monster(&m, 0));
        self.monsters.seed(&m);
    }
    fn stack(&self, owner: Identity, item_id: u32, count: u32) {
        self.stacks.seed(&Inventory {
            inv_id: 1000 + u64::from(item_id),
            owner_identity: owner,
            item_id,
            count,
        });
    }
    fn row(&self, id: u64) -> Option<Monster> {
        self.monsters
            .rows()
            .into_iter()
            .find(|m| m.monster_id == id)
    }
    fn private_bytes(&self) -> Vec<u8> {
        dw_bytes(&self.monsters.rows())
    }
    /// The dual-write oracle (see the banner).
    fn assert_mirrored(&self, label: &str) {
        let monsters = self.monsters.rows();
        let pubs = self.pubs.rows();
        let mut ids: Vec<u64> = monsters.iter().map(|m| m.monster_id).collect();
        let mut pub_ids: Vec<u64> = pubs.iter().map(|p| p.monster_id).collect();
        ids.sort_unstable();
        pub_ids.sort_unstable();
        assert_eq!(
            ids, pub_ids,
            "{label}: monster / monster_pub id sets differ"
        );
        for m in &monsters {
            let p = pubs
                .iter()
                .find(|p| p.monster_id == m.monster_id)
                .expect("paired projection");
            assert_eq!(
                dw_bytes(p),
                dw_bytes(&crate::marshal::pub_from_monster(m, p.tier)),
                "{label}: monster_pub {} diverged from its private row",
                m.monster_id
            );
        }
    }
}

type DwCall = fn(&spacetimedb::ReducerContext) -> Result<(), String>;

/// monster_mgmt.rs: set_party_slot, rekey_monsters, erase_monsters. rekey and erase
/// touch ONLY the named owner's monsters (a bystander pair stays byte-identical).
#[test]
fn dw_monster_mgmt_sites() {
    let sites: Vec<(&str, DwCall)> = vec![
        ("set_party_slot", |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, 11, 3)
        }),
        ("rekey_monsters", |ctx| {
            crate::monster_mgmt::rekey_monsters(ctx, dw_a(), dw_b())
        }),
        ("erase_monsters", |ctx| {
            crate::monster_mgmt::erase_monsters(ctx, dw_a());
            Ok(())
        }),
    ];
    for (label, call) in sites {
        let fx = fixture();
        let w = dw_world(&fx);
        w.monster(11, dw_a(), 0);
        w.monster(12, dw_a(), 1);
        w.monster(31, dw_c(), 0);
        let bystander = (dw_bytes(&w.row(31)), w.private_bytes());
        assert_eq!(fx.run_as_at(dw_a(), dw_at(DW_T0), call), Ok(()), "{label}");
        assert_ne!(w.private_bytes(), bystander.1, "{label}: wrote nothing");
        assert_eq!(
            dw_bytes(&w.row(31)),
            bystander.0,
            "{label}: bystander touched"
        );
        match label {
            "set_party_slot" => assert_eq!(w.row(11).unwrap().party_slot, 3),
            "rekey_monsters" => {
                assert_eq!(w.row(11).unwrap().owner_identity, dw_b());
                assert_eq!(w.row(12).unwrap().owner_identity, dw_b());
            }
            _ => assert!(w.row(11).is_none() && w.row(12).is_none()),
        }
        w.assert_mirrored(label);
    }
}

/// set_party_slot's occupancy set is "the caller's OTHER party monsters": a slot
/// held by a sibling is refused (nothing written), a monster may be re-seated
/// in the slot it already holds, and a boxed sibling blocks nothing.
///
/// kills: the occupancy filter reading only the moved monster or only boxed
/// monsters (the sibling's slot 1 is admitted); the filter counting the moved
/// monster itself (re-seating 11 in its own slot 0 is refused).
#[test]
fn nh_set_party_slot_occupancy_is_the_callers_other_party_monsters() {
    let fx = fixture();
    let w = dw_world(&fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    w.monster(13, dw_a(), crate::PARTY_SLOT_NONE);
    let call = |slot: u8| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, 11, slot)
        })
    };
    let before = w.private_bytes();
    assert_eq!(
        call(1),
        Err(game_core::SlotError::Occupied.to_string()),
        "a sibling's slot is occupied"
    );
    assert_eq!(w.private_bytes(), before, "a refused move writes nothing");
    assert_eq!(call(0), Ok(()), "re-seating a monster in its own slot");
    assert_eq!(w.row(11).unwrap().party_slot, 0);
    assert_eq!(call(2), Ok(()), "a free slot beside a boxed sibling");
    assert_eq!(w.row(11).unwrap().party_slot, 2);
    w.assert_mirrored("set_party_slot occupancy");
}

/// raising.rs: care, train, heal_party, essence_train, consume_crystalized_essence,
/// accrue_quality_time — each run to Ok on monster 11 and mirrored.
#[test]
fn dw_raising_sites() {
    use crate::schema::{Character, HealCooldown, HealLocationRow, Player};
    let sites: Vec<(&str, DwCall)> = vec![
        ("care", |ctx| crate::raising::care(ctx, 11)),
        ("train", |ctx| crate::raising::train(ctx, 11, 2)),
        ("heal_party", |ctx| crate::raising::heal_party(ctx, 999)),
        ("essence_train", |ctx| {
            crate::raising::essence_train(ctx, 11, game_core::Affinity::Fire)
        }),
        ("consume_crystalized_essence", |ctx| {
            crate::raising::consume_crystalized_essence(ctx, 11, 5)
        }),
        ("accrue_quality_time", |ctx| {
            if crate::raising::accrue_quality_time(ctx, 11) {
                Ok(())
            } else {
                Err("no credit".to_string())
            }
        }),
    ];
    for (label, call) in sites {
        let fx = fixture();
        let w = dw_world(&fx);
        let mut m = dw_monster(11, dw_a(), 0);
        // One minute into a QT window: a credit (inside the 2-minute idle gap).
        m.quality_time_window_start_ms = DW_T0 - 60_000;
        w.pubs.seed(&crate::marshal::pub_from_monster(&m, 0));
        w.monsters.seed(&m);
        w.monster(12, dw_a(), 1);
        w.stack(dw_a(), 2, 3);
        w.stack(dw_a(), 5, 3);
        fx.table::<Player>("player", "identity", |r| r.identity)
            .seed(&Player {
                identity: dw_a(),
                entity_id: 5,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
        fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .seed(&Character {
                entity_id: 5,
                zone_id: 0,
                tile_x: 0,
                tile_y: 0,
                facing: game_core::Direction::South,
                action: game_core::ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            });
        fx.table_keyed::<HealLocationRow, u32>("heal_location_row", "location_id", |r| {
            r.location_id
        })
        .seed(&HealLocationRow {
            location_id: 999,
            zone_id: 0,
            tile_x: 0,
            tile_y: 0,
            cost_item_id: None,
            cost_qty: 0,
            cooldown_ms: 0,
            cost_currency: 0,
        });
        let _ = fx
            .table::<HealCooldown>("heal_cooldown", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        let before = dw_bytes(&w.row(11));
        let got = fx.run_as_at(dw_a(), dw_at(DW_T0), call);
        assert_eq!(got, Ok(()), "{label}; asked {:?}", fx.requested_indexes());
        assert_ne!(
            dw_bytes(&w.row(11)),
            before,
            "{label}: monster 11 not written"
        );
        w.assert_mirrored(label);
    }
}

/// evolution.rs apply_evolution: the evolved row and its projection agree, and the
/// projection's tier is the TARGET species' fresh tier (3), not the copied-forward 0.
#[test]
fn dw_apply_evolution_site() {
    use crate::schema::{EvolutionPathRow, PendingEvolutionNotice};
    let fx = fixture();
    let w = dw_world(&fx);
    w.monster(11, dw_a(), 0);
    let _ = fx
        .table::<PendingEvolutionNotice>("pending_evolution_notice", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let path = EvolutionPathRow {
        path_id: 1,
        edge_id: 1,
        from_species: 1,
        to_species: 2,
        min_level: 1,
        essence: vec![],
        min_trust_tier: None,
        min_quality_time_tier: None,
        min_nutrition_pct: None,
    };
    let ctx = fx.ctx_at(dw_at(DW_T0));
    assert_eq!(crate::evolution::apply_evolution(&ctx, 11, &path), Ok(()));
    assert_eq!(w.row(11).unwrap().species_id, 2);
    let tier = w
        .pubs
        .rows()
        .into_iter()
        .find(|p| p.monster_id == 11)
        .unwrap()
        .tier;
    assert_eq!(tier, 3, "fresh target tier");
    w.assert_mirrored("apply_evolution");
}

/// movement.rs join_game and taming.rs insert_recruited (the tactical recruit's insert —
/// the 1v1 `attempt_recruit` that also reached it is deleted, bt-17): the two INSERT sites
/// create a private row and its projection together (the recruit's projection tier is the
/// species' fresh tier).
#[test]
fn dw_insert_sites() {
    use crate::schema::{Character, PlayerHandle};
    // join_game: a brand-new player gets a starter pair.
    {
        let fx = fixture();
        let w = dw_world(&fx);
        let characters = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .writable()
            .unique()
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        let intents = fx
            .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| {
                r.entity_id
            })
            .writable()
            .unique();
        let ticks = fx
            .table_keyed::<crate::movement::MovementTickSchedule, u64>(
                "movement_tick_schedule",
                "id",
                |r| r.id,
            )
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, id| r.id = id);
        // The joiner holds no starter marker, so the join also grants the starter kit:
        // `dw_world` opens `inventory` and `player_wallet`; the marker is written here.
        let _ = fx
            .table::<crate::schema::PlayerDialogueStateRow>(
                "player_dialogue_state",
                "owner_identity",
                |r| r.owner_identity,
            )
            .writable()
            .unique();
        // The join mints the joiner's handle: keyed by owner, its `discriminator` drawn from
        // the table's sequence (cast through `u64`) and unique.
        let _ = fx
            .table::<PlayerHandle>("player_handle", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique()
            .auto_inc(
                |r| u64::from(r.discriminator),
                |r, v| {
                    r.discriminator = u32::try_from(v).expect("a test sequence value fits a u32")
                },
            );
        let _ = fx
            .table_keyed::<PlayerHandle, u32>("player_handle", "discriminator", |r| r.discriminator)
            .unique();
        // An earlier character, so the new one's auto-inc id is not the default 0 or 1.
        characters.seed(&Character {
            entity_id: 40,
            zone_id: 0,
            tile_x: 0,
            tile_y: 0,
            facing: game_core::Direction::South,
            action: game_core::ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
        let got = fx.run_as_at(dw_c(), dw_at(DW_T0), |ctx| {
            crate::movement::join_game(ctx, "Cee".to_string())
        });
        assert_eq!(got, Ok(()), "join_game; asked {:?}", fx.requested_indexes());
        let joined: Vec<u64> = characters
            .rows()
            .into_iter()
            .map(|c| c.entity_id)
            .filter(|&id| id != 40)
            .collect();
        assert_eq!(joined.len(), 1, "one character for the joiner");
        let intent_rows: Vec<_> = intents
            .rows()
            .into_iter()
            .map(|i| (i.entity_id, i.last_input_seq))
            .collect();
        assert_eq!(
            intent_rows,
            vec![(joined[0], 0)],
            "join_game creates the joiner's move_intent row at seq 0, keyed by its character"
        );
        assert_eq!(
            ticks.rows().iter().map(|t| t.zone_id).collect::<Vec<_>>(),
            vec![crate::ZONE_0],
            "join_game arms the spawn zone's tick"
        );
        let rows = w.monsters.rows();
        assert_eq!(rows.len(), 1, "one starter");
        assert_eq!(rows[0].owner_identity, dw_c());
        w.assert_mirrored("join_game");
    }
    // insert_recruited: the tactical recruit's insert, called directly with a content species
    // whose tier is set to 3 (every seeded projection here carries tier 0, so a projection
    // written with a copied or default tier cannot pass).
    {
        let fx = fixture();
        let w = dw_world(&fx);
        w.monster(11, dw_a(), 0);
        let mut species = game_core::load_species()
            .expect("species content loads")
            .into_iter()
            .find(|s| s.id == 2)
            .expect("species 2 is in the content");
        species.tier = 3;
        let level = game_core::Level::new(5).expect("5 is a level");
        let inserted = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::taming::insert_recruited(ctx, dw_a(), 77, &species, level)
        });
        let rows = w.monsters.rows();
        assert_eq!(rows.len(), 2, "monster 11 plus exactly one recruit");
        let stored = w
            .row(inserted.monster_id)
            .expect("the returned row is the stored row");
        assert_eq!(
            dw_bytes(&stored),
            dw_bytes(&inserted),
            "insert_recruited returns exactly the row it stored"
        );
        assert_eq!(
            (stored.owner_identity, stored.party_slot, stored.species_id),
            (dw_a(), crate::PARTY_SLOT_NONE, 2),
            "the owner's box, the recruited species"
        );
        w.assert_mirrored("insert_recruited");
        let new = w
            .pubs
            .rows()
            .into_iter()
            .find(|p| p.monster_id == inserted.monster_id)
            .expect("the recruit's projection");
        assert_eq!(
            new.tier, 3,
            "the recruit projection carries the species' fresh tier"
        );
    }
}

/// pvp.rs write_back_party_hp_pvp_side_b (private; reached through the shipped
/// forfeit_on_disconnect -> settle_pvp_battle path): side B's HP lands on B's private
/// row AND its projection.
#[test]
fn dw_pvp_side_b_site() {
    use crate::schema::Profile;
    let fx = fixture();
    let w = dw_world(&fx);
    w.monster(11, dw_a(), 0);
    w.monster(21, dw_b(), 0);
    let _ = fx
        .table::<Profile>("profile", "identity", |r| r.identity)
        .writable()
        .unique();
    // The settle's rating ends by checking the leaderboard membership, and rescans it when it
    // can have changed.
    let _ = fx.ladder();
    let mon = |hp: u16| game_core::BattleMonster {
        species_id: 1,
        affinity: game_core::Affinity::Fire,
        level: 7,
        current_hp: hp,
        max_hp: 40,
        stats: game_core::StatBlock {
            hp: 40,
            attack: 20,
            defense: 20,
            speed: 20,
            sp_attack: 20,
            sp_defense: 20,
        },
        known_skill_ids: vec![1],
        status: None,
    };
    fx.table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
        .seed(&Battle {
            battle_id: 900,
            player_identity: dw_a(),
            opponent_identity: dw_b(),
            state: game_core::BattleState {
                side_a: game_core::BattleSide {
                    active: 0,
                    team: vec![mon(30)],
                },
                side_b: game_core::BattleSide {
                    active: 0,
                    team: vec![mon(7)],
                },
                outcome: game_core::BattleOutcome::Ongoing,
                turn_number: 1,
                weather: None,
            },
            party_monster_ids: vec![11],
            opponent_monster_ids: vec![21],
            created_at_ms: 0,
        });
    let ctx = fx.ctx_at(dw_at(DW_T0));
    crate::pvp::forfeit_on_disconnect(&ctx, dw_a());
    assert_eq!(w.row(21).unwrap().current_hp, 7, "side B HP written back");
    assert_eq!(w.row(11).unwrap().current_hp, 30, "side A HP written back");
    w.assert_mirrored("pvp side B");
}

/// content.rs sync_content_inner's re-derive pass: after a full content sync over an
/// empty content store, every existing monster is re-derived from the SHIPPED species
/// row and its projection carries that species' fresh tier.
#[test]
fn dw_sync_content_site() {
    use crate::schema::{
        Character, Config, EncounterRow, EvolutionPathRow, HealLocationRow, ItemRow, Npc,
        ShopItemRow, ShopRow, SkillRow, TypeRelationRow, ZoneDefRow,
    };
    let fx = fixture();
    let monsters = fx
        .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
        .writable()
        .scannable()
        .unique();
    let pubs = fx
        .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
        .writable()
        .unique();
    fx.table_keyed::<Config, u32>("config", "id", |r| r.id)
        .writable()
        .unique()
        .seed(&Config {
            id: 0,
            content_version: 0,
            owner_identity: dw_c(),
        });
    let _ = fx
        .table_keyed::<ZoneDefRow, u32>("zone_def", "zone_id", |r| r.zone_id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
        .writable()
        .unique()
        .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
    let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
    let _ = fx
        .table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<SkillRow, u32>("skill_row", "id", |r| r.id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<TypeRelationRow, u64>("type_relation_row", "id", |r| r.id)
        .writable()
        .scannable()
        .unique()
        .auto_inc(|r| r.id, |r, id| r.id = id);
    let _ = fx
        .table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<ShopItemRow, u64>("shop_item_row", "shop_item_id", |r| r.shop_item_id)
        .writable()
        .scannable()
        .unique()
        .auto_inc(|r| r.shop_item_id, |r, id| r.shop_item_id = id);
    let _ = fx.table_keyed::<ShopItemRow, u32>("shop_item_row", "shop_id", |r| r.shop_id);
    let _ = fx
        .table_keyed::<ShopRow, u32>("shop_row", "shop_id", |r| r.shop_id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<EncounterRow, u32>("encounter", "zone_id", |r| r.zone_id)
        .writable()
        .scannable()
        .unique();
    let _ = fx
        .table_keyed::<EvolutionPathRow, u64>("evolution_path", "path_id", |r| r.path_id)
        .writable()
        .scannable()
        .unique()
        .auto_inc(|r| r.path_id, |r, id| r.path_id = id);
    let _ = fx
        .table_keyed::<EvolutionPathRow, u32>("evolution_path", "from_species", |r| r.from_species);
    let _ = fx
        .table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id)
        .writable()
        .scannable()
        .unique();
    let _ = fx.table_keyed::<Npc, u32>("npc", "zone_id", |r| r.zone_id);
    let _ = fx
        .table_keyed::<HealLocationRow, u32>("heal_location_row", "location_id", |r| r.location_id)
        .writable()
        .scannable()
        .unique();
    let _ = fx.table_keyed::<HealLocationRow, u32>("heal_location_row", "zone_id", |r| r.zone_id);
    // A stale projection: tier 0 and a stat_hp the private row does not carry.
    let m = dw_monster(11, dw_a(), 0);
    let mut stale = crate::marshal::pub_from_monster(&m, 0);
    stale.stat_hp = 1;
    pubs.seed(&stale);
    monsters.seed(&m);
    let before = dw_bytes(&monsters.rows());
    let ctx = fx.ctx_at(dw_at(DW_T0));
    let got = crate::content::sync_content_inner(&ctx);
    assert_eq!(
        got,
        Ok(()),
        "sync_content_inner; asked {:?}",
        fx.requested_indexes()
    );
    assert_ne!(
        dw_bytes(&monsters.rows()),
        before,
        "the re-derive pass wrote nothing"
    );
    let w = DwWorld {
        monsters,
        pubs,
        stacks: fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity),
    };
    w.assert_mirrored("sync_content_inner");
}

// ===========================================================================
// Trade sessions at the monster write seam.
//
// Lock-at-confirm: a monster on a CONFIRMED session side cannot be renamed; one on
// an unconfirmed side can; `set_party_slot` never rejects because of a session.
// Auto-cancel: a write through `update_monster_synced` that leaves an offered
// monster boxed, at 0 HP or owned by someone other than the side that offered it
// deletes every session listing it — the session row, ALL its snapshot rows and
// its reaper schedule row — and nothing else. Every world below runs on
// `dw_world` plus the three session tables; every session row is seeded with one
// snapshot row per offered monster (both sides) and one schedule row.
// ===========================================================================

use crate::schema::{TradeSession, TradeSessionSnapshot};
use crate::trading_session::TradeSessionReaperSchedule;

const TS2_LOCKED: &str = "monster is in an active trade";

fn ts2_d() -> Identity {
    Identity::from_byte_array([0xD4; 32])
}
fn ts2_e() -> Identity {
    Identity::from_byte_array([0xE5; 32])
}
/// The guest-claim destination identity.
fn ts2_z() -> Identity {
    Identity::from_byte_array([0x2F; 32])
}

/// One session side: the participant, its offered monster ids, whether it is confirmed.
type Ts2Side = (Identity, Vec<u64>, bool);
/// One session's footprint in the store: its row is present, the `monster_id` of each of
/// its snapshot rows (sorted), and how many schedule rows point at it.
type Ts2Footprint = (bool, Vec<u64>, usize);

struct Ts2Sessions<'a> {
    sessions: Handle<'a, TradeSession, u64>,
    snapshots: Handle<'a, TradeSessionSnapshot, u64>,
    schedules: Handle<'a, TradeSessionReaperSchedule, u64>,
}

/// Registers `trade_session` (key, opener, partner), `trade_session_snapshot` (key,
/// session id, monster id) and `trade_session_reaper_schedule` (key, session id), each
/// writable on its primary key.
fn ts2_session_tables(fx: &Fixture) -> Ts2Sessions<'_> {
    let sessions = fx
        .table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| r.session_id)
        .writable()
        .unique();
    let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    let snapshots = fx
        .table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "snapshot_id", |r| {
            r.snapshot_id
        })
        .writable()
        .unique();
    let _ =
        fx.table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "session_id", |r| {
            r.session_id
        });
    let _ =
        fx.table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "monster_id", |r| {
            r.monster_id
        });
    let schedules = fx
        .table_keyed::<TradeSessionReaperSchedule, u64>(
            "trade_session_reaper_schedule",
            "scheduled_id",
            |r| r.scheduled_id,
        )
        .writable()
        .unique();
    let _ = fx.table_keyed::<TradeSessionReaperSchedule, u64>(
        "trade_session_reaper_schedule",
        "session_id",
        |r| r.session_id,
    );
    Ts2Sessions {
        sessions,
        snapshots,
        schedules,
    }
}

/// A masked review snapshot of `monster_id` for `session_id`.
fn ts2_snapshot(snapshot_id: u64, session_id: u64, monster_id: u64) -> TradeSessionSnapshot {
    TradeSessionSnapshot {
        snapshot_id,
        session_id,
        monster_id,
        species_id: 1,
        nickname: format!("m{monster_id}"),
        level: 7,
        xp: 0,
        iv_hp: 1,
        iv_attack: 2,
        iv_defense: 3,
        iv_speed: 4,
        iv_sp_attack: 5,
        iv_sp_defense: 6,
        nature_kind: game_core::NatureKind::Hardy,
        ev_hp: 1,
        ev_attack: 2,
        ev_defense: 3,
        ev_speed: 4,
        ev_sp_attack: 5,
        ev_sp_defense: 6,
        stat_hp: 40,
        stat_attack: 20,
        stat_defense: 20,
        stat_speed: 20,
        stat_sp_attack: 20,
        stat_sp_defense: 20,
        current_hp: 0,
        party_slot: 0,
        last_care_at_ms: 0,
        essence_fire: 0,
        essence_water: 0,
        essence_plant: 0,
        essence_electric: 0,
        essence_earth: 0,
        essence_wind: 0,
        essence_light: 0,
        essence_dark: 0,
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
        last_essence_train_at_ms: 0,
    }
}

impl Ts2Sessions<'_> {
    /// Seeds an open session (no items, no coins), one snapshot row per offered monster on
    /// either side (snapshot id `session_id * 100 + n`) and one reaper schedule row
    /// (scheduled id `session_id + 500`).
    fn open(&self, session_id: u64, opener_side: Ts2Side, partner_side: Ts2Side) {
        let (opener, opener_ids, opener_confirmed) = opener_side;
        let (partner, partner_ids, partner_confirmed) = partner_side;
        for (n, &monster_id) in (0u64..).zip(opener_ids.iter().chain(partner_ids.iter())) {
            self.snapshots
                .seed(&ts2_snapshot(session_id * 100 + n, session_id, monster_id));
        }
        let offer = |monster_ids: Vec<u64>| game_core::trading::TradeSessionOffer {
            monster_ids,
            items: vec![],
            currency: 0,
            cards: vec![],
        };
        self.sessions.seed(&TradeSession {
            session_id,
            opener,
            partner,
            opener_offer: offer(opener_ids),
            partner_offer: offer(partner_ids),
            opener_confirmed,
            partner_confirmed,
            revision: 1,
            created_at_ms: DW_T0,
        });
        self.schedules.seed(&TradeSessionReaperSchedule {
            scheduled_id: session_id + 500,
            scheduled_at: spacetimedb::ScheduleAt::Time(dw_at(DW_T0 + 3_600_000)),
            session_id,
        });
    }

    /// The store footprint of `session_id`.
    fn footprint(&self, session_id: u64) -> Ts2Footprint {
        let present = self
            .sessions
            .rows()
            .iter()
            .any(|s| s.session_id == session_id);
        let mut snapshot_monsters: Vec<u64> = self
            .snapshots
            .rows()
            .iter()
            .filter(|s| s.session_id == session_id)
            .map(|s| s.monster_id)
            .collect();
        snapshot_monsters.sort_unstable();
        let schedules = self
            .schedules
            .rows()
            .iter()
            .filter(|s| s.session_id == session_id)
            .count();
        (present, snapshot_monsters, schedules)
    }

    /// Asserts `session_id` is fully live with snapshot rows for exactly `monsters`.
    fn assert_live(&self, session_id: u64, monsters: &[u64], label: &str) {
        let mut want = monsters.to_vec();
        want.sort_unstable();
        let got = self.footprint(session_id);
        assert_eq!(
            got,
            (true, want, 1),
            "{label}: session {session_id} must survive whole — its row, one snapshot row per \
             offered monster and its schedule row; the store holds (row present, snapshot \
             monsters, schedule rows) = {got:?}."
        );
    }

    /// Asserts `session_id` is gone with every snapshot row and its schedule row.
    fn assert_gone(&self, session_id: u64, label: &str) {
        let got = self.footprint(session_id);
        assert_eq!(
            got,
            (false, Vec::new(), 0),
            "{label}: session {session_id} must be deleted together with ALL its snapshot rows \
             and its reaper schedule row; the store still holds (row present, snapshot monsters, \
             schedule rows) = {got:?}."
        );
    }
}

/// A battle with `player` on side A and `opponent` on side B; each entry is
/// `(monster_id, hp)` in team order.
fn ts2_battle(
    battle_id: u64,
    player: Identity,
    opponent: Identity,
    side_a: &[(u64, u16)],
    side_b: &[(u64, u16)],
) -> Battle {
    let mon = |hp: u16| game_core::BattleMonster {
        species_id: 1,
        affinity: game_core::Affinity::Fire,
        level: 7,
        current_hp: hp,
        max_hp: 40,
        stats: game_core::StatBlock {
            hp: 40,
            attack: 20,
            defense: 20,
            speed: 20,
            sp_attack: 20,
            sp_defense: 20,
        },
        known_skill_ids: vec![1],
        status: None,
    };
    Battle {
        battle_id,
        player_identity: player,
        opponent_identity: opponent,
        state: game_core::BattleState {
            side_a: game_core::BattleSide {
                active: 0,
                team: side_a.iter().map(|&(_, hp)| mon(hp)).collect(),
            },
            side_b: game_core::BattleSide {
                active: 0,
                team: side_b.iter().map(|&(_, hp)| mon(hp)).collect(),
            },
            outcome: game_core::BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        },
        party_monster_ids: side_a.iter().map(|&(id, _)| id).collect(),
        opponent_monster_ids: side_b.iter().map(|&(id, _)| id).collect(),
        created_at_ms: DW_T0,
    }
}

/// The world most auto-cancel tests share. A owns 11 (slot 0), 12 (slot 1) and 15
/// (slot 2, listed by no session). Session 1: A opens with 11, B offers 21. Session 2: C
/// opens with 31, A offers 12 as partner. Session 9: D (41) and E (51), strangers.
/// Every side is unconfirmed.
fn ts2_shared_world<'a>(fx: &'a Fixture) -> (DwWorld<'a>, Ts2Sessions<'a>) {
    let w = dw_world(fx);
    let s = ts2_session_tables(fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    w.monster(15, dw_a(), 2);
    w.monster(21, dw_b(), 0);
    w.monster(31, dw_c(), 0);
    s.open(1, (dw_a(), vec![11], false), (dw_b(), vec![21], false));
    s.open(2, (dw_c(), vec![31], false), (dw_a(), vec![12], false));
    s.open(9, (ts2_d(), vec![41], false), (ts2_e(), vec![51], false));
    (w, s)
}

/// `set_nickname` refuses, with the legacy message, a monster on its owner's CONFIRMED
/// session side (as opener and as partner) and writes nothing; it renames a monster on an
/// UNCONFIRMED side (as opener and as partner, each beside a confirmed other side), and
/// the rename deletes no session.
///
/// kills: sessions absent from the rename guard (11 or 12 renamed) · one role only · the
/// confirmed flag ignored or read from the other side (13 or 14 refused).
#[test]
fn ts2_lock_at_confirm_set_nickname_refuses_a_confirmed_side_and_admits_an_unconfirmed_one() {
    let fx = fixture();
    let w = dw_world(&fx);
    let s = ts2_session_tables(&fx);
    for (id, slot) in [(11u64, 0u8), (12, 1), (13, 2), (14, 3)] {
        w.monster(id, dw_a(), slot);
    }
    s.open(1, (dw_a(), vec![11], true), (dw_b(), vec![21], false));
    s.open(2, (dw_c(), vec![31], false), (dw_a(), vec![12], true));
    s.open(3, (dw_a(), vec![13], false), (ts2_d(), vec![41], true));
    s.open(4, (ts2_e(), vec![51], true), (dw_a(), vec![14], false));
    let rename = |id: u64| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_nickname(ctx, id, "Sparky".to_string())
        })
    };

    for (id, role) in [(11u64, "opener"), (12, "partner")] {
        let got = rename(id);
        assert_eq!(
            got,
            Err(TS2_LOCKED.to_string()),
            "monster {id} is on its owner's CONFIRMED {role} side, so a rename must be refused \
             with exactly the legacy trade-lock message; it returned {got:?}."
        );
        assert_eq!(
            w.row(id).map(|m| m.nickname),
            Some(format!("m{id}")),
            "a refused rename of monster {id} must leave its nickname unchanged."
        );
    }

    for (id, role) in [(13u64, "opener"), (14, "partner")] {
        let got = rename(id);
        assert_eq!(
            got,
            Ok(()),
            "monster {id} is on its owner's UNCONFIRMED {role} side (the other side is \
             confirmed), which locks nothing, so the rename must succeed; it returned {got:?}."
        );
        assert_eq!(
            w.row(id).map(|m| m.nickname),
            Some("Sparky".to_string()),
            "the admitted rename of monster {id} must land on its row."
        );
    }

    s.assert_live(1, &[11, 21], "after the renames");
    s.assert_live(2, &[31, 12], "after the renames");
    s.assert_live(3, &[13, 41], "after the renames");
    s.assert_live(4, &[51, 14], "after the renames");
    w.assert_mirrored("set_nickname beside sessions");
}

/// `set_party_slot` never rejects because of a session: a monster on a CONFIRMED side (as
/// opener and as partner) moves party-to-party with its session intact, and moves to
/// Storage, which deletes its session.
///
/// kills: `set_party_slot` routed through the session-aware lock (both moves refused) ·
/// the box write not reaching the auto-cancel hook (the sessions survive).
#[test]
fn ts2_lock_at_confirm_set_party_slot_never_rejects_for_a_session() {
    let fx = fixture();
    let w = dw_world(&fx);
    let s = ts2_session_tables(&fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    s.open(1, (dw_a(), vec![11], true), (dw_b(), vec![21], true));
    s.open(2, (dw_c(), vec![31], true), (dw_a(), vec![12], true));
    let move_to = |id: u64, slot: u8| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, id, slot)
        })
    };

    assert_eq!(
        move_to(11, 3),
        Ok(()),
        "a confirmed opener-side monster must move between party slots"
    );
    assert_eq!(
        move_to(12, 4),
        Ok(()),
        "a confirmed partner-side monster must move between party slots"
    );
    assert_eq!(w.row(11).map(|m| m.party_slot), Some(3));
    assert_eq!(w.row(12).map(|m| m.party_slot), Some(4));
    s.assert_live(1, &[11, 21], "after a party-to-party move");
    s.assert_live(2, &[31, 12], "after a party-to-party move");

    assert_eq!(
        move_to(11, crate::PARTY_SLOT_NONE),
        Ok(()),
        "boxing a confirmed opener-side monster must be accepted, not rejected"
    );
    assert_eq!(
        w.row(11).map(|m| m.party_slot),
        Some(crate::PARTY_SLOT_NONE)
    );
    s.assert_gone(1, "after boxing the opener's offered monster");
    s.assert_live(
        2,
        &[31, 12],
        "after boxing a monster session 2 does not list",
    );

    assert_eq!(
        move_to(12, crate::PARTY_SLOT_NONE),
        Ok(()),
        "boxing a confirmed partner-side monster must be accepted, not rejected"
    );
    s.assert_gone(2, "after boxing the partner's offered monster");
    w.assert_mirrored("set_party_slot beside sessions");
}

/// Boxing an offered monster through `set_party_slot` deletes the session listing it —
/// opener side, then partner side — with every snapshot row (both sides' monsters) and its
/// schedule row; the stranger session is untouched each time.
#[test]
fn ts2_auto_cancel_on_box() {
    let fx = fixture();
    let w = dw_world(&fx);
    let s = ts2_session_tables(&fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    w.monster(13, dw_a(), 2);
    s.open(1, (dw_a(), vec![11, 12], false), (dw_b(), vec![21], false));
    s.open(2, (dw_c(), vec![31], false), (dw_a(), vec![13], false));
    s.open(9, (ts2_d(), vec![41], false), (ts2_e(), vec![51], false));
    let to_box = |id: u64| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, id, crate::PARTY_SLOT_NONE)
        })
    };

    assert_eq!(to_box(11), Ok(()), "boxing an offered monster is accepted");
    s.assert_gone(1, "boxing 11, offered on the opener side");
    s.assert_live(2, &[31, 13], "boxing 11, which session 2 does not list");
    s.assert_live(9, &[41, 51], "boxing 11, a stranger session");

    assert_eq!(to_box(13), Ok(()), "boxing an offered monster is accepted");
    s.assert_gone(2, "boxing 13, offered on the partner side");
    s.assert_live(9, &[41, 51], "boxing 13, a stranger session");
    w.assert_mirrored("auto-cancel on box");
}

/// A battle HP write-back of 0 into an offered monster deletes the session listing it;
/// a write-back of a positive HP in the same call keeps the session listing that one.
#[test]
fn ts2_auto_cancel_on_faint_writeback() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);
    let write_back = |battle: Battle| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::battle::write_back_party_hp(ctx, &battle)
        })
    };

    let got = write_back(ts2_battle(
        800,
        dw_a(),
        crate::WILD_IDENTITY,
        &[(11, 0), (12, 25)],
        &[],
    ));
    assert_eq!(got, Ok(()), "the write-back runs to completion");
    assert_eq!(
        (
            w.row(11).map(|m| m.current_hp),
            w.row(12).map(|m| m.current_hp)
        ),
        (Some(0), Some(25)),
        "fixture: the write-back must land 0 HP on 11 and 25 HP on 12"
    );
    s.assert_gone(1, "0 HP written into 11, offered on the opener side");
    s.assert_live(
        2,
        &[31, 12],
        "25 HP written into 12, offered on the partner side",
    );
    s.assert_live(9, &[41, 51], "a stranger session");

    let got = write_back(ts2_battle(
        801,
        dw_a(),
        crate::WILD_IDENTITY,
        &[(12, 0)],
        &[],
    ));
    assert_eq!(got, Ok(()), "the write-back runs to completion");
    s.assert_gone(2, "0 HP written into 12, offered on the partner side");
    s.assert_live(9, &[41, 51], "a stranger session");
    w.assert_mirrored("auto-cancel on faint write-back");
}

/// The PvP side-B write-back of the player who did NOT disconnect, reached through the
/// disconnect forfeit and the settle funnel, writes 0 HP into two of that player's offered
/// monsters — one on an opener side, one on a partner side — and both sessions are deleted;
/// the stranger session is untouched.
///
/// Opens, beyond `dw_world` and the session tables, exactly what the settle path writes:
/// `profile` (the rating) and the leaderboard membership.
#[test]
fn ts2_auto_cancel_on_pvp_settle_writeback() {
    use crate::schema::Profile;
    let fx = fixture();
    let w = dw_world(&fx);
    let s = ts2_session_tables(&fx);
    let _ = fx
        .table::<Profile>("profile", "identity", |r| r.identity)
        .writable()
        .unique();
    // The settle's rating ends by checking the leaderboard membership, and rescans it when it
    // can have changed.
    let _ = fx.ladder();
    w.monster(11, dw_a(), 0);
    w.monster(21, dw_b(), 0);
    w.monster(22, dw_b(), 1);
    s.open(1, (dw_b(), vec![21], false), (dw_c(), vec![31], false));
    s.open(2, (ts2_d(), vec![41], false), (dw_b(), vec![22], false));
    s.open(9, (ts2_e(), vec![51], false), (ts2_z(), vec![61], false));
    fx.table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
        .seed(&ts2_battle(
            900,
            dw_a(),
            dw_b(),
            &[(11, 30)],
            &[(21, 0), (22, 0)],
        ));

    let ctx = fx.ctx_at(dw_at(DW_T0));
    crate::pvp::forfeit_on_disconnect(&ctx, dw_a());

    assert_eq!(
        (
            w.row(21).map(|m| m.current_hp),
            w.row(22).map(|m| m.current_hp)
        ),
        (Some(0), Some(0)),
        "fixture: the side-B write-back must land 0 HP on B's monsters 21 and 22"
    );
    s.assert_gone(1, "0 HP written into 21, offered on B's opener side");
    s.assert_gone(2, "0 HP written into 22, offered on B's partner side");
    s.assert_live(9, &[51, 61], "a stranger session");
    w.assert_mirrored("auto-cancel on PvP side-B write-back");
}

/// The guest-claim re-key moves an offered monster to a new owner, so the side that offered
/// it is not its owner afterwards: the sessions listing A's monsters (A as opener, A as partner) are
/// deleted and the stranger session is untouched.
#[test]
fn ts2_auto_cancel_on_rekey() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::rekey_monsters(ctx, dw_a(), ts2_z())
    });
    assert_eq!(got, Ok(()), "the re-key runs to completion");
    assert_eq!(
        (
            w.row(11).map(|m| m.owner_identity),
            w.row(12).map(|m| m.owner_identity)
        ),
        (Some(ts2_z()), Some(ts2_z())),
        "fixture: the re-key must move 11 and 12 to the claim destination"
    );
    s.assert_gone(
        1,
        "11, offered by A on the opener side, re-keyed away from A",
    );
    s.assert_gone(
        2,
        "12, offered by A on the partner side, re-keyed away from A",
    );
    s.assert_live(9, &[41, 51], "a stranger session");
    w.assert_mirrored("auto-cancel on re-key");
}

/// A rename of an offered monster on an unconfirmed side (opener and partner) keeps every
/// session; boxing one afterwards still cancels its session (the hook is live).
#[test]
fn ts2_auto_cancel_not_on_rename() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);
    for id in [11u64, 12] {
        let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_nickname(ctx, id, "Ember".to_string())
        });
        assert_eq!(
            got,
            Ok(()),
            "renaming unconfirmed-side monster {id} is accepted"
        );
    }
    s.assert_live(
        1,
        &[11, 21],
        "a rename of 11 (same owner, in party, HP above 0)",
    );
    s.assert_live(
        2,
        &[31, 12],
        "a rename of 12 (same owner, in party, HP above 0)",
    );
    s.assert_live(9, &[41, 51], "a stranger session");

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, 11, crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "positive control: boxing 11 is accepted");
    s.assert_gone(1, "positive control: boxing 11 after the renames");
    w.assert_mirrored("rename beside sessions");
}

/// A party-to-party slot move of an offered monster (opener and partner side) keeps every
/// session; boxing one afterwards still cancels its session.
#[test]
fn ts2_auto_cancel_not_on_party_move() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);
    for (id, slot) in [(11u64, 3u8), (12, 4)] {
        let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, id, slot)
        });
        assert_eq!(got, Ok(()), "moving {id} to party slot {slot} is accepted");
        assert_eq!(w.row(id).map(|m| m.party_slot), Some(slot));
    }
    s.assert_live(1, &[11, 21], "a party-to-party move of 11");
    s.assert_live(2, &[31, 12], "a party-to-party move of 12");
    s.assert_live(9, &[41, 51], "a stranger session");

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, 12, crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "positive control: boxing 12 is accepted");
    s.assert_gone(2, "positive control: boxing 12 after the moves");
    s.assert_live(1, &[11, 21], "boxing 12, which session 1 does not list");
    w.assert_mirrored("party move beside sessions");
}

/// An HP write-back of a positive value (1, the boundary, and the full 40) into offered
/// monsters keeps every session; a later 0 HP write-back still cancels.
#[test]
fn ts2_auto_cancel_not_on_positive_hp_writeback() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);
    let write_back = |battle: Battle| {
        fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::battle::write_back_party_hp(ctx, &battle)
        })
    };

    let got = write_back(ts2_battle(
        800,
        dw_a(),
        crate::WILD_IDENTITY,
        &[(11, 1), (12, 40)],
        &[],
    ));
    assert_eq!(got, Ok(()), "the write-back runs to completion");
    assert_eq!(
        (
            w.row(11).map(|m| m.current_hp),
            w.row(12).map(|m| m.current_hp)
        ),
        (Some(1), Some(40)),
        "fixture: the write-back must land 1 HP on 11 and 40 HP on 12"
    );
    s.assert_live(1, &[11, 21], "1 HP written into 11");
    s.assert_live(2, &[31, 12], "40 HP written into 12");

    let got = write_back(ts2_battle(
        801,
        dw_a(),
        crate::WILD_IDENTITY,
        &[(11, 0)],
        &[],
    ));
    assert_eq!(got, Ok(()), "the write-back runs to completion");
    s.assert_gone(1, "positive control: 0 HP written into 11");
    s.assert_live(
        2,
        &[31, 12],
        "0 HP written into 11, which session 2 does not list",
    );
    w.assert_mirrored("positive HP beside sessions");
}

/// Boxing one monster and writing 0 HP into another, neither listed by any session, deletes
/// nothing; boxing an offered one afterwards still cancels its session.
#[test]
fn ts2_auto_cancel_not_on_unlisted_monster() {
    let fx = fixture();
    let (w, s) = ts2_shared_world(&fx);
    // Monster 32 belongs to C and is offered nowhere; C's offered monster is 31.
    w.monster(32, dw_c(), 1);

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, 15, crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "boxing unlisted monster 15 is accepted");
    let got = fx.run_as_at(dw_c(), dw_at(DW_T0), |ctx| {
        crate::battle::write_back_party_hp(
            ctx,
            &ts2_battle(800, dw_c(), crate::WILD_IDENTITY, &[(32, 0)], &[]),
        )
    });
    assert_eq!(
        got,
        Ok(()),
        "a 0 HP write-back into unlisted monster 32 runs"
    );
    s.assert_live(1, &[11, 21], "writes to unlisted monsters 15 and 32");
    s.assert_live(2, &[31, 12], "writes to unlisted monsters 15 and 32");
    s.assert_live(9, &[41, 51], "writes to unlisted monsters 15 and 32");

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, 11, crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "positive control: boxing 11 is accepted");
    s.assert_gone(1, "positive control: boxing offered monster 11");
    s.assert_live(2, &[31, 12], "boxing 11, which session 2 does not list");
    w.assert_mirrored("unlisted monster writes beside sessions");
}

/// Boxing a monster listed by one of A's sessions deletes that session only: A's other
/// session in the SAME role (opener) and a session where A is partner both survive whole.
#[test]
fn ts2_auto_cancel_not_on_a_sibling_session() {
    let fx = fixture();
    let w = dw_world(&fx);
    let s = ts2_session_tables(&fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    w.monster(13, dw_a(), 2);
    s.open(1, (dw_a(), vec![11], false), (dw_b(), vec![21], false));
    s.open(3, (dw_a(), vec![12], false), (dw_c(), vec![31], true));
    s.open(4, (ts2_d(), vec![41], true), (dw_a(), vec![13], false));

    let got = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, 11, crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "boxing 11 is accepted");
    s.assert_gone(1, "boxing 11, listed by session 1");
    s.assert_live(
        3,
        &[12, 31],
        "boxing 11, listed by A's sibling opener session 1 only",
    );
    s.assert_live(
        4,
        &[41, 13],
        "boxing 11, listed by A's session 1, not A's partner session",
    );
    w.assert_mirrored("sibling sessions");
}

// ===========================================================================
// A party change keeps `player.lead_level` on the lead's level
//
// Every case runs the shipped `set_party_slot` on `dw_world` (which registers `player`
// writable). Each owner's monsters carry distinct levels, and the lead's slot order
// disagrees with `monster_id` order, so a lead picked by id, from Storage, or from the
// monster just written reads a different level than the lowest-slot party monster.
// ===========================================================================

/// The `player` table `dw_world` registered, as a handle (registration is per name).
fn ih2_players(fx: &Fixture) -> Handle<'_, crate::schema::Player> {
    fx.table::<crate::schema::Player>("player", "identity", |r| r.identity)
        .writable()
        .unique()
}

fn ih2_player(who: Identity, entity_id: u64, lead_level: u8) -> crate::schema::Player {
    crate::schema::Player {
        identity: who,
        entity_id,
        name: format!("p{entity_id}"),
        online: true,
        discriminator: 7,
        lead_level,
    }
}

impl DwWorld<'_> {
    /// A `dw_monster` at `level` (private row and projection).
    fn leveled(&self, id: u64, owner: Identity, party_slot: u8, level: u8) {
        let m = Monster {
            level,
            ..dw_monster(id, owner, party_slot)
        };
        self.pubs.seed(&crate::marshal::pub_from_monster(&m, 0));
        self.monsters.seed(&m);
    }
    fn level_of(&self, id: u64) -> u8 {
        let level = self.row(id).expect("seeded monster").level;
        assert_ne!(level, 0, "fixture: monster {id} has a non-zero level");
        level
    }
}

/// `who`'s `player.lead_level` values, one per row.
fn ih2_lead_levels(players: &Handle<'_, crate::schema::Player>, who: Identity) -> Vec<u8> {
    players
        .rows()
        .into_iter()
        .filter(|p| p.identity == who)
        .map(|p| p.lead_level)
        .collect()
}

fn ih2_move(fx: &Fixture, who: Identity, id: u64, slot: u8) -> Result<(), String> {
    fx.run_as_at(who, dw_at(DW_T0), |ctx| {
        crate::monster_mgmt::set_party_slot(ctx, id, slot)
    })
}

/// `set_party_slot` moves monster 12 (level 14) into slot 0, below the lead 11's slot 2:
/// `lead_level` becomes 12's level. After the move the lead (12) has a higher id than the
/// other party monster (11).
///
/// kills: no refresh on a slot change (stays 9); a lead picked by `monster_id` (11 -> 9);
/// a lead picked from Storage (13 -> 30).
#[test]
fn moving_a_monster_below_the_leads_slot_makes_it_the_mirrored_lead_ih2_3() {
    let fx = fixture();
    let w = dw_world(&fx);
    let players = ih2_players(&fx);
    w.leveled(11, dw_a(), 2, 9);
    w.leveled(12, dw_a(), 3, 14);
    w.leveled(13, dw_a(), crate::PARTY_SLOT_NONE, 30);
    players.seed(&ih2_player(dw_a(), 1, w.level_of(11)));
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![9],
        "pre-state: the row holds the lead 11's level"
    );

    assert_eq!(ih2_move(&fx, dw_a(), 12, 0), Ok(()), "the move is accepted");
    assert_eq!(
        w.row(12).map(|m| m.party_slot),
        Some(0),
        "fixture: 12 moved"
    );
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![w.level_of(12)],
        "lead_level is the new lowest-slot monster 12's level"
    );
    w.assert_mirrored("move below the lead");
}

/// `set_party_slot(lead, 255)` with two party monsters left: `lead_level` becomes the
/// next-lowest-slot monster's level. The next lead (14, slot 1) has a higher id than the
/// other remaining party monster (12, slot 3), and 11 (level 40) is boxed.
///
/// kills: no refresh when the lead is boxed (stays 9); a lead picked by `monster_id`
/// among the party (12 -> 21) or over every monster (11 -> 40); a refresh that copies
/// the written monster's level (9).
#[test]
fn boxing_the_lead_mirrors_the_next_lowest_slot_monsters_level_ih2_3() {
    let fx = fixture();
    let w = dw_world(&fx);
    let players = ih2_players(&fx);
    w.leveled(11, dw_a(), crate::PARTY_SLOT_NONE, 40);
    w.leveled(12, dw_a(), 3, 21);
    w.leveled(13, dw_a(), 0, 9);
    w.leveled(14, dw_a(), 1, 16);
    players.seed(&ih2_player(dw_a(), 1, w.level_of(13)));
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![9],
        "pre-state: the row holds the lead 13's level"
    );

    assert_eq!(
        ih2_move(&fx, dw_a(), 13, crate::PARTY_SLOT_NONE),
        Ok(()),
        "boxing the lead is accepted"
    );
    assert_eq!(
        w.row(13).map(|m| m.party_slot),
        Some(crate::PARTY_SLOT_NONE),
        "fixture: 13 is boxed"
    );
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![w.level_of(14)],
        "lead_level is the next-lowest-slot monster 14's level"
    );
    w.assert_mirrored("box the lead");
}

/// Boxing the last party monster (12, level 9) while a higher-level monster (11, level 35)
/// sits in Storage: `lead_level` becomes 0 from its non-zero pre-state.
///
/// kills: a lead picked from Storage (35); a stale value kept when the party empties (9);
/// no refresh on a slot change (9).
#[test]
fn boxing_the_last_party_monster_mirrors_zero_whatever_sits_in_storage_ih2_3() {
    let fx = fixture();
    let w = dw_world(&fx);
    let players = ih2_players(&fx);
    w.leveled(11, dw_a(), crate::PARTY_SLOT_NONE, 35);
    w.leveled(12, dw_a(), 0, 9);
    players.seed(&ih2_player(dw_a(), 1, w.level_of(12)));
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![9],
        "pre-state: the row holds the lead 12's level"
    );

    assert_eq!(
        ih2_move(&fx, dw_a(), 12, crate::PARTY_SLOT_NONE),
        Ok(()),
        "boxing the last party monster is accepted"
    );
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![0],
        "an empty party mirrors 0"
    );
    w.assert_mirrored("box the last party monster");
}

/// Moving a non-lead monster (12, level 16) from slot 2 to slot 3, both above the lead
/// 13's slot 0: `lead_level` keeps the lead's level and `player` takes 0 writes. The row
/// reaches the lead's level through an earlier qualifying move in the same test (it is
/// seeded stale at 0, and re-seating the lead 13 from slot 1 to slot 0 refreshes it), so
/// the "unchanged" assertion starts from a value the refresh itself wrote.
///
/// kills: a seam that copies the written monster's level (16); an unconditional `player`
/// write on every monster write; a lead picked by `monster_id` (11 -> 21); no refresh at
/// all (the qualifying move leaves 0).
#[test]
fn moving_a_non_lead_between_slots_above_the_lead_writes_no_player_row_ih2_3() {
    let fx = fixture();
    let w = dw_world(&fx);
    let players = ih2_players(&fx);
    w.leveled(11, dw_a(), 4, 21);
    w.leveled(12, dw_a(), 2, 16);
    w.leveled(13, dw_a(), 1, 9);
    players.seed(&ih2_player(dw_a(), 1, 0));

    assert_eq!(
        ih2_move(&fx, dw_a(), 13, 0),
        Ok(()),
        "re-seating the lead is accepted"
    );
    let lead = w.level_of(13);
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![lead],
        "pre-state: the qualifying move mirrors the lead 13's level"
    );

    fx.reset_writes();
    assert_eq!(
        ih2_move(&fx, dw_a(), 12, 3),
        Ok(()),
        "the non-lead move is accepted"
    );
    assert_eq!(
        w.row(12).map(|m| m.party_slot),
        Some(3),
        "fixture: 12 moved"
    );
    assert_eq!(
        ih2_lead_levels(&players, dw_a()),
        vec![lead],
        "the lead is unchanged, so is lead_level"
    );
    assert_eq!(
        fx.writes_to("player"),
        0,
        "a non-lead move writes no player row"
    );
    w.assert_mirrored("non-lead move");
}

/// An owner with a party and NO `player` row (A; `player` is registered writable, so an
/// insert would land rather than abort) moves its lead out of slot 0: `set_party_slot`
/// returns `Ok`, the monster row moved, A still has no `player` row and `player` took no
/// write. Owner B, who does hold a row, moves its lead first in the same fixture and its
/// row is refreshed, so the refresh is live here and A's empty result is not vacuous.
///
/// kills: a helper that inserts a row for an owner with none, or errors on one; no
/// refresh at all (B's positive control reads its seeded stale 0).
#[test]
fn a_party_change_for_an_owner_with_no_player_row_succeeds_and_writes_no_player_ih2_5() {
    let fx = fixture();
    let w = dw_world(&fx);
    let players = ih2_players(&fx);
    w.leveled(21, dw_b(), 1, 11);
    players.seed(&ih2_player(dw_b(), 2, 0));
    w.leveled(12, dw_a(), 0, 9);
    w.leveled(11, dw_a(), 1, 16);

    assert_eq!(
        ih2_move(&fx, dw_b(), 21, 0),
        Ok(()),
        "control: B re-seats its lead"
    );
    assert_eq!(
        ih2_lead_levels(&players, dw_b()),
        vec![w.level_of(21)],
        "positive control: B's row mirrors its lead's level"
    );

    fx.reset_writes();
    assert_eq!(
        ih2_move(&fx, dw_a(), 12, 3),
        Ok(()),
        "a party change for an owner with no player row succeeds"
    );
    assert_eq!(
        w.row(12).map(|m| m.party_slot),
        Some(3),
        "the monster row moved"
    );
    assert!(
        ih2_lead_levels(&players, dw_a()).is_empty(),
        "no player row appears for A"
    );
    assert_eq!(players.rows().len(), 1, "only B's row exists");
    assert_eq!(fx.writes_to("player"), 0, "player took no write");
    w.assert_mirrored("owner with no player row");
}

// ===========================================================================
// sr-2.2 — `set_party_slot` reads the caller's occupied slots through the
// `(owner_identity, party_slot)` index.
//
// The caller A holds a party in non-contiguous slots and a pile of Storage monsters,
// the first of which is the mover 15. B holds 21 in slot 3, a slot that is free for A,
// and one Storage monster.
// ===========================================================================

/// `dw_world`'s monster pair (`monster_id` writable, unique and auto-inc; `monster_pub`
/// writable and unique), the `player` table the refresh after a slot change reads, and
/// `monster`'s `(owner_identity, party_slot)` index. The single-column `owner_identity`
/// index is registered only when `owner_index` is set.
fn sr2_2_world(fx: &Fixture, owner_index: bool) -> DwWorld<'_> {
    let monsters = fx
        .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
        .writable()
        .unique()
        .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id);
    let _ = fx.table_composite::<Monster, Identity, u8>(
        "monster",
        ["owner_identity", "party_slot"],
        |r| (r.owner_identity, r.party_slot),
    );
    if owner_index {
        let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
    }
    let pubs = fx
        .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
        .writable()
        .unique();
    let _ = ih2_players(fx);
    DwWorld {
        monsters,
        pubs,
        stacks: fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity),
    }
}

/// Seeds A's mover 15 in Storage, A's `party` as `(monster_id, slot)`, then `storage - 1`
/// more Storage monsters for A (ids 1001 up), so A holds `storage` Storage monsters in
/// all; then B's 21 (slot 3) and 22 (Storage).
fn sr2_2_seed(w: &DwWorld<'_>, party: &[(u64, u8)], storage: u64) {
    w.monster(15, dw_a(), crate::PARTY_SLOT_NONE);
    for &(id, slot) in party {
        w.monster(id, dw_a(), slot);
    }
    for n in 1..storage {
        w.monster(1_000 + n, dw_a(), crate::PARTY_SLOT_NONE);
    }
    w.monster(21, dw_b(), 3);
    w.monster(22, dw_b(), crate::PARTY_SLOT_NONE);
}

/// sr-2.2: while A holds 14 (slot 0), 13 (2), 12 (5), 11 in the out-of-range slot 7 and
/// 1,000 Storage monsters, `set_party_slot` accepts a slot free for A (3, which B's 21
/// holds), a party monster's own current slot, Storage, and a free slot for 11. It
/// rejects as occupied a slot another of A's party monsters holds (the lead's 0, the
/// non-contiguous 2 and 5, also for a party monster), and as out of range 6 and the
/// held-but-out-of-range 7. A rejected call changes no `monster` or `monster_pub` row; an
/// accepted one changes only the mover's `party_slot`. The world registers the composite
/// index and NOT `owner_identity`. Each case runs on a fresh world.
///
/// kills: occupancy read through any index but the composite one (no slot is seen as
/// occupied, so 0, 2, 5 and 14 -> 5 are accepted); occupancy that counts the mover itself
/// (13 -> 2 refused); occupancy across owners (15 -> 3 refused); a write that lands
/// before the slot check (a rejected case changes a row).
#[test]
fn sr2_2_set_party_slot_accepts_free_and_rejects_occupied_or_out_of_range_past_1000_storage() {
    let occupied = || Err(game_core::SlotError::Occupied.to_string());
    let out_of_range = || Err(game_core::SlotError::OutOfRange.to_string());
    let cases: [(&str, u64, u8, Result<(), String>); 10] = [
        ("Storage 15 -> 3, free for A, held by B", 15, 3, Ok(())),
        ("Storage 15 -> the lead's slot 0", 15, 0, occupied()),
        ("Storage 15 -> 2, held by 13", 15, 2, occupied()),
        ("Storage 15 -> 5, held by 12", 15, 5, occupied()),
        ("lead 14 -> 5, held by 12", 14, 5, occupied()),
        ("Storage 15 -> 7, held by 11", 15, 7, out_of_range()),
        ("Storage 15 -> 6", 15, 6, out_of_range()),
        ("13 -> its own slot 2", 13, 2, Ok(())),
        ("12 -> Storage", 12, crate::PARTY_SLOT_NONE, Ok(())),
        ("11 in slot 7 -> 1", 11, 1, Ok(())),
    ];
    let mut got = Vec::new();
    let mut want = Vec::new();
    for (label, id, slot, expected) in cases {
        let fx = fixture();
        let w = sr2_2_world(&fx, false);
        sr2_2_seed(&w, &[(14, 0), (13, 2), (12, 5), (11, 7)], 1_000);
        let before = w.monsters.rows();
        let before_pubs = dw_bytes(&w.pubs.rows());
        let held = w.row(id).expect("the mover is seeded").party_slot;
        let result = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
            crate::monster_mgmt::set_party_slot(ctx, id, slot)
        });
        let accepted = expected.is_ok();
        let slot_after = if accepted { slot } else { held };
        let want_rows: Vec<Monster> = before
            .into_iter()
            .map(|mut m| {
                if m.monster_id == id {
                    m.party_slot = slot_after;
                }
                m
            })
            .collect();
        let rows_as_expected = dw_bytes(&w.monsters.rows()) == dw_bytes(&want_rows)
            && (accepted || dw_bytes(&w.pubs.rows()) == before_pubs);
        got.push((
            label,
            result,
            w.row(id).map(|m| m.party_slot),
            rows_as_expected,
        ));
        want.push((label, expected, Some(slot_after), true));
        w.assert_mirrored(label);
    }
    assert_eq!(
        got, want,
        "(case, result, the mover's party_slot after, every row as expected: only an \
         accepted mover's party_slot changed)"
    );
}

/// One sr-2.2 read-cost observation: (owner_identity index registered, A's Storage
/// count, result, 15's `party_slot` after, `monster` rows read).
type Sr22Reads = (bool, u64, Result<(), String>, Option<u8>, u32);

/// sr-2.2 read cost: moving the Storage monster 15 into the free slot 3 reads EXACTLY 9
/// `monster` rows whether A holds 1 or 1,000 Storage monsters: the `monster_id` find of
/// 15 (1), A's occupied party through the composite range (14, 13, 12: 3), then the
/// `player.lead_level` refresh the slot change triggers, which re-reads the party
/// through `lead_party_ids` (14, 13, 15, 12: 4) and finds the lead 14 (1). Each count is
/// taken once with only the composite index and once with `owner_identity` registered
/// too, where a full-owner read hands out every owned row.
///
/// kills: occupancy or the refresh's party read through the full-owner scan (10 / 2,008
/// rows with both indexes; 1 row with the composite only, where neither read sees a
/// row); an owner-prefix-only composite read filtered afterwards (the full-scan counts).
#[test]
fn sr2_2_an_accepted_move_reads_the_same_rows_with_1_and_1000_storage_monsters() {
    let mut got: Vec<Sr22Reads> = Vec::new();
    let mut want: Vec<Sr22Reads> = Vec::new();
    for owner_index in [false, true] {
        for storage in [1, 1_000] {
            let fx = fixture();
            let w = sr2_2_world(&fx, owner_index);
            sr2_2_seed(&w, &[(14, 0), (13, 2), (12, 5)], storage);
            ih2_players(&fx).seed(&ih2_player(dw_a(), 1, w.level_of(14)));
            fx.reset_reads();
            let result = fx.run_as_at(dw_a(), dw_at(DW_T0), |ctx| {
                crate::monster_mgmt::set_party_slot(ctx, 15, 3)
            });
            got.push((
                owner_index,
                storage,
                result,
                w.row(15).map(|m| m.party_slot),
                fx.rows_read("monster"),
            ));
            want.push((owner_index, storage, Ok(()), Some(3), 9));
        }
    }
    assert_eq!(
        got, want,
        "(owner_identity index registered, A's Storage count, result, 15's party_slot \
         after, monster rows read)"
    );
}

// ===========================================================================
// `set_party_slot` is refused while the caller is in an ongoing battle.
//
// The caller A holds 11 (slot 0, in the battle), 12 (slot 1, not in it) and 13
// (Storage). C holds 31 (slot 0).
// ===========================================================================

const WR225_REFUSAL: &str = "cannot change the party during an ongoing battle";

/// Box the fighter, Storage to a free slot, party to another free slot. All three are legal
/// outside a battle, also when made one after the other.
const WR225_MOVES: [(u64, u8); 3] = [(11, crate::PARTY_SLOT_NONE), (13, 2), (12, 3)];

/// Every `log` record of this test process as `(target, line)`. `log::set_logger` works once
/// per process, so these tests need nextest's process per test.
struct Wr225Sink(std::sync::Mutex<Vec<(String, String)>>);

impl log::Log for Wr225Sink {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }
    fn log(&self, record: &log::Record<'_>) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((record.target().to_string(), record.args().to_string()));
    }
    fn flush(&self) {}
}

static WR225_LOG: Wr225Sink = Wr225Sink(std::sync::Mutex::new(Vec::new()));
static WR225_INSTALL: std::sync::Once = std::sync::Once::new();

/// Drain the sink; return the structured reject lines it held.
fn wr225_take_rejects() -> Vec<(String, String)> {
    let mut logs = WR225_LOG.0.lock().unwrap_or_else(|e| e.into_inner());
    logs.drain(..)
        .filter(|(_, line)| line.contains("\"evt\":\"reject\""))
        .collect()
}

/// The section's monsters, the log sink and the `battle` table. A's `player` row holds a
/// stale `lead_level`, so a slot write that reaches the refresh writes `player` too.
fn wr225_world(fx: &Fixture) -> (DwWorld<'_>, Handle<'_, Battle, u64>) {
    WR225_INSTALL.call_once(|| {
        log::set_logger(&WR225_LOG).expect("no other logger in this test process (nextest)");
        log::set_max_level(log::LevelFilter::Info);
    });
    let w = dw_world(fx);
    w.monster(11, dw_a(), 0);
    w.monster(12, dw_a(), 1);
    w.monster(13, dw_a(), crate::PARTY_SLOT_NONE);
    w.monster(31, dw_c(), 0);
    ih2_players(fx).seed(&ih2_player(dw_a(), 1, 0));
    let battles = fx.table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id);
    (w, battles)
}

/// A's ongoing battle 700 in each role a player can hold.
fn wr225_battles() -> [(&'static str, Battle); 3] {
    let (a, c, wild) = (dw_a(), dw_c(), crate::WILD_IDENTITY);
    let (own, foe) = ([(11, 11)], [(31, 11)]);
    [
        ("wild, side A", ts2_battle(700, a, wild, &own, &[])),
        ("PvP, side A", ts2_battle(700, a, c, &own, &foe)),
        ("PvP, side B", ts2_battle(700, c, a, &foe, &own)),
    ]
}

/// The section's world with A in `ongoing`. A's ended battle 699 in the same role comes first
/// in the table, as when a player's latest finished battle stays beside a new one.
fn wr225_in_battle<'a>(fx: &'a Fixture, ongoing: &Battle) -> DwWorld<'a> {
    let (w, battles) = wr225_world(fx);
    let mut ended = ongoing.clone();
    ended.battle_id = 699;
    ended.state.outcome = game_core::BattleOutcome::SideAWins;
    battles.seed(&ended);
    battles.seed(ongoing);
    w
}

/// A's move is refused with exactly `reason`, makes no write call to any table `dw_world`
/// makes writable, changes no stored monster or projection, and logs exactly one structured
/// reject line.
fn wr225_refused(fx: &Fixture, w: &DwWorld<'_>, label: &str, mv: (u64, u8), reason: &str) {
    let ((id, slot), me) = (mv, dw_a());
    let label = format!("{label}: {id} -> slot {slot}");
    let stored = || (w.private_bytes(), dw_bytes(&w.pubs.rows()));
    let before = stored();
    wr225_take_rejects();
    fx.reset_writes();
    let got = ih2_move(fx, me, id, slot);
    assert_eq!(got, Err(reason.to_string()), "{label}");
    for table in [
        "monster",
        "monster_pub",
        "player",
        "battle",
        "inventory",
        "player_wallet",
        "playtest_event",
    ] {
        assert_eq!(fx.writes_to(table), 0, "{label}: {table} took a write");
    }
    assert!(stored() == before, "{label}: a stored row changed");
    let line = format!(
        r#"{{"evt":"reject","reducer":"set_party_slot","sender":"{me}","reason":"{reason}"}}"#
    );
    assert_eq!(
        wr225_take_rejects(),
        [("monster_realm_module::guards".to_string(), line)],
        "{label}: exactly one reject line"
    );
}

/// A's move is `Ok`, lands on the row and its projection, and logs no reject line.
fn wr225_accepted(fx: &Fixture, w: &DwWorld<'_>, label: &str, (id, slot): (u64, u8)) {
    let label = format!("{label}: {id} -> slot {slot}");
    wr225_take_rejects();
    assert_eq!(ih2_move(fx, dw_a(), id, slot), Ok(()), "{label}");
    assert_eq!(w.row(id).map(|m| m.party_slot), Some(slot), "{label}");
    w.assert_mirrored(&label);
    let rejects = wr225_take_rejects();
    assert!(rejects.is_empty(), "{label}: logged {rejects:?}");
}

/// Every move, and the fighter's move to the slot it already holds, is refused in every role,
/// and the refusal writes nothing.
///
/// kills: no check; the player arm only (PvP side B moves); the opponent arm only (both side A
/// roles move); a check of each role's first battle row only (the ended 699); a check of the
/// moved monster only (12 and 13 move); a check that lets a move to the current slot through;
/// a write before the check; a refusal that skips `log_reject`.
#[test]
fn set_party_slot_is_refused_in_an_ongoing_battle_in_every_role_wr261225_b_1() {
    for (role, battle) in wr225_battles() {
        let fx = fixture();
        let w = wr225_in_battle(&fx, &battle);
        for mv in WR225_MOVES.into_iter().chain([(11, 0)]) {
            wr225_refused(&fx, &w, role, mv, WR225_REFUSAL);
        }
    }
}

/// With A's only battle ended, by any result and in every role, each move is accepted.
///
/// kills: an ended battle that still blocks; a check that takes only some results as ended.
#[test]
fn set_party_slot_is_accepted_once_the_battle_has_ended_wr261225_b_1() {
    use game_core::BattleOutcome::{Fled, SideAWins, SideBWins};
    for outcome in [SideAWins, SideBWins, Fled] {
        for (role, mut battle) in wr225_battles() {
            let fx = fixture();
            let (w, battles) = wr225_world(&fx);
            battle.state.outcome = outcome;
            battles.seed(&battle);
            for mv in WR225_MOVES {
                wr225_accepted(&fx, &w, &format!("{role}, {outcome:?}"), mv);
            }
        }
    }
}

/// Ongoing battles of B, one against C and one wild, leave A's moves accepted.
///
/// kills: a check for any ongoing battle in the table.
#[test]
fn set_party_slot_ignores_other_players_battles_wr261225_b_1() {
    let fx = fixture();
    let (w, battles) = wr225_world(&fx);
    battles.seed(&ts2_battle(701, dw_b(), dw_c(), &[(21, 11)], &[(31, 11)]));
    battles.seed(&ts2_battle(
        702,
        dw_b(),
        crate::WILD_IDENTITY,
        &[(21, 11)],
        &[],
    ));
    for mv in WR225_MOVES {
        wr225_accepted(&fx, &w, "others' battles", mv);
    }
}

/// A caller in a battle who names C's monster hears that it is not the owner.
///
/// kills: a battle check ahead of the ownership check.
#[test]
fn set_party_slot_judges_ownership_before_the_battle_wr261225_b_1() {
    for (role, battle) in wr225_battles() {
        let fx = fixture();
        let w = wr225_in_battle(&fx, &battle);
        wr225_refused(&fx, &w, role, (31, 2), "not owner");
    }
}

/// A caller in a battle who names 12's occupied slot hears about the battle, not the slot.
///
/// kills: no check; a battle check behind the slot-legality check.
#[test]
fn set_party_slot_judges_the_battle_before_the_slot_wr261225_b_1() {
    for (role, battle) in wr225_battles() {
        let fx = fixture();
        let w = wr225_in_battle(&fx, &battle);
        wr225_refused(&fx, &w, role, (13, 1), WR225_REFUSAL);
    }
}
