//! `taming` domain-submodule tests.
//!
//! The tests of `grant_bait`: its deletion gate, the 1 to 99 quantity bound
//! (the pure predicate, compiled in every test build) and the native-host
//! behaviour of the reducer (`mod nh`, compiled only with `dev_reducers`).
//! Declared from `taming.rs` as `#[path = "taming_tests.rs"] mod taming_tests;`,
//! so `super` resolves to `taming`.

// =========================================================================
// the para-4.7 deletion gate on `grant_bait`.
//
// E1 names "the taming recruit grant_item path". MEASURED FINDING:
// that path is a MISATTRIBUTION — no recruit path calls `grant_item`. The ONE
// `grant_item(` call in `taming.rs` is inside `grant_bait`, a
// `cfg(feature = "dev_reducers")` DEV reducer that credits the CALLER's own
// `inventory` (an ERASE-policy table) with up to 99 items per call. It is gated
// here on the `battle::start_wild_battle` precedent (ADR-0236 D2/D3: a dev-only
// reducer that ships in the CI-built dev wasm gets the same gate as a
// client-callable one).
//
// The 1v1 `attempt_recruit` is deleted (bt-17). The live recruit is the tactical
// `Recruit` entry, whose insert is `taming::insert_recruited` (called from the
// tactical recruit hook in `tactics.rs`); its behavioural suite is the `_bt9_2`
// recruit tests in `tactics_settle_tests.rs`, and the deletion gate that keeps a
// deleting account from opening the battle it would recruit in is
// `tactics_tests::deletion_gate_on_the_live_starts_refuses_a_pending_or_terminal_subject_only_bt17_2`.
//
// HONEST LIMITS. The executed matrix
// (the test below, the crate's first `cfg(feature = "dev_reducers")`
// test) reads behaviour but stops at the first guard PAST the gate: `item_row`
// is `u32`-keyed, the fixture keys rows by the indexed column, an unregistered
// index yields no rows in this host, and every write syscall ABORTS the process
// (uncatchable, so `#[should_panic]` is unavailable). It proves a deletion-gated
// caller is REFUSED exactly where an admitted one is let through — not that an
// item stack changed.
// =========================================================================

/// `grant_bait` refuses a deletion-gated caller, ADMITS
/// everybody else, and answers from the CALLER's own row.
///
/// THE CRATE'S FIRST `cfg(feature = "dev_reducers")` TEST, because the
/// reducer it calls only exists under that feature: `cargo nextest run
/// --workspace` does not compile it, `just lint` (clippy `--all-features`) does,
/// and CI builds the dev wasm for the e2e suite. Its seed helpers are INLINED
/// rather than shared with the other tests here so the DEFAULT build carries no
/// `dead_code` under `-D warnings`. Run it with
/// `cargo nextest run -p monster-realm-module --features dev_reducers`.
///
/// Five account states with a mid-grace STRANGER row present throughout; the
/// three admitted states are the positive control and they are what make the two
/// refused states mean anything. WHY THE ADMITTED STATES ERR: `item_row` is
/// `u32`-keyed and the fixture keys rows by the indexed column, so that index is
/// never registered, an unregistered index yields no rows in this host, and the
/// reducer stops at the item lookup — ONE guard past the gate and before the
/// bait-classification check and the credit. Every write syscall ABORTS the
/// process (uncatchable), which is why this test asserts refusals and admissions
/// and nothing deeper. The ordinary error is pinned EXACTLY rather than as
/// any-error: otherwise a regression that turned the item lookup into a different
/// rejection would masquerade as a pass in all three admitted states.
///
/// kills: M4 (the dropped gate) · M5 (a discarded verdict) · M8 (an unreachable
/// placement) · M11 (a constant reject in `guards` — the three admitted states) ·
/// M12 (inverted polarity, invisible to every source pin in this slice — the
/// `Active` and no-row states would return the deletion reject, which breaks
/// `client/e2e/recruit.spec.ts`, whose caller holds an Active account) · a
/// row-EXISTS-keyed fake (the `Active` state) · a TABLE-WIDE or any-row-pending
/// fake (the three admitted states, while the stranger is mid-grace) · a latched
/// or memoised answer (the removed-row state).
#[cfg(feature = "dev_reducers")]
#[test]
fn rb80_grant_bait_is_refused_only_while_the_caller_is_deletion_gated() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let call = || crate::taming::grant_bait(&ctx, 1, 1);

    let ordinary: Result<(), String> = Err("item not found".to_string());
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());

    let active = crate::accounts::new_account_row(me, String::new(), 0);
    let pending = crate::accounts::requested_deletion(active.clone(), 1);
    let terminal = crate::accounts::terminal_account(pending.clone(), 2);

    // Inlined mid-grace STRANGER row: present in every one of the five states and
    // never removed, so the account table is never empty of deleting rows.
    // Without it a TABLE-keyed gate — refuse if ANYBODY is deleting — is
    // observationally identical to the caller-keyed one everywhere below.
    // `remove` and `find` are Identity-keyed, so this row never disturbs the
    // per-state `remove(me) == 1` assertions. Inlined rather than shared because
    // the default build compiles neither this test nor a helper it alone uses.
    let stranger = spacetimedb::Identity::from_byte_array([9u8; 32]);
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, String::new(), 0),
        1,
    ));

    // --- State 1: no account row for the caller (a guest) -------------------
    let got = call();
    assert_eq!(
        got,
        ordinary,
        "rb-80 E1 FAIL (admitted state, no account row): `grant_bait` returned {got:?} for a \
         caller with NO account row, while a STRANGER's row is mid-grace. A caller who never \
         authenticated is not inside the deletion gate and must be admitted into the ordinary \
         guard chain; the expected error is the item lookup's. A deletion reject here means the \
         gate answers from the TABLE rather than from the caller's own row. Indexes the generated \
         code asked the host for: {:?}",
        fx.requested_indexes()
    );

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, Active account): `grant_bait` returned {got:?} for a \
         caller whose account row is `Active` (a stranger's row is mid-grace). This is the \
         ordinary dev/e2e caller — `client/e2e/recruit.spec.ts` grants bait with an Active \
         account — and refusing them breaks the recruit e2e while every source pin in this slice \
         reports the gate as correctly wired: the call text is byte-identical whichever way the \
         decision runs. It is also exactly what a row-EXISTS-keyed fake produces, what an \
         any-row-pending TABLE scan produces, and what an inverted branch produces."
    );

    // --- State 3: mid-grace (PendingDeletion) --------------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one `Active` account row was seeded for the CALLER and must be \
         removed before the next state is pushed — `seed` appends rather than upserting, so a \
         miscount would leave two rows for one identity and the unique-index lookup would assert \
         instead of answering. `remove` is Identity-keyed, so the stranger's row is deliberately \
         untouched and must never be counted here."
    );
    acct.seed(&pending);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, mid-grace): `grant_bait` returned {got:?} for a caller \
         whose account is `PendingDeletion`; it must return the module's single static deletion \
         reject. THIS IS THE RED STATE AT HEAD — at HEAD `grant_bait` carries no deletion gate, so \
         a mid-grace account can still mint itself 99 items per call into an `inventory` the \
         cascade is about to erase. The expected value is compared against the CONSTANT, never a \
         re-typed literal, so a reworded reason cannot drift silently into text no client ever \
         receives."
    );

    // --- State 4: terminal (PendingDeletion + the marker) -------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one `PendingDeletion` account row was seeded for the CALLER and \
         must be removed before the terminal row is pushed (`seed` appends, it never upserts; the \
         stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&terminal);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, terminal): `grant_bait` returned {got:?} for a caller \
         whose account carries the M22 terminal marker. An already-erased account has no \
         inventory left — the cascade deleted it — so a grant here would recreate rows the \
         deletion just removed. The pure decision is an explicit disjunction \
         (`accounts::should_reject_for_deletion`) precisely so this state is fail-closed even on \
         the illegal `Active`-plus-marker shape."
    );

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one terminal account row was seeded for the CALLER and must be \
         removable; the stranger's mid-grace row stays."
    );
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, row removed): `grant_bait` returned {got:?} once the \
         caller's account row was gone again (the stranger's mid-grace row is still there). The \
         verdict must track LIVE rows FOR THE CALLER: an answer that latches on a row it has \
         already seen — a memoised predicate, a cached decision, a process-wide flag — would keep \
         refusing this identity forever, and an any-row-pending answer would refuse it because of \
         somebody else. No state above can distinguish either of those from a correct gate on its \
         own."
    );
}

/// Every quantity from 1 through 99 is one that a `grant_bait` call accepts.
#[test]
fn bait_qty_from_1_to_99_is_in_range_wr261204a_x2() {
    assert!(
        !super::bait_qty_out_of_range(1),
        "a qty of 1 is the smallest grant one call accepts; refusing it leaves no grant of one"
    );
    assert!(
        !super::bait_qty_out_of_range(99),
        "a qty of 99 is the largest grant one call accepts; refusing it narrows the bound"
    );
    for qty in 1..=99u32 {
        assert!(
            !super::bait_qty_out_of_range(qty),
            "a qty of {qty} lies inside 1 to 99 and must be accepted"
        );
    }
}

/// A quantity of 0, and every quantity from 100 up, is outside what one call accepts.
#[test]
fn bait_qty_of_0_or_from_100_up_is_out_of_range_wr261204a_x2() {
    assert!(
        super::bait_qty_out_of_range(0),
        "a qty of 0 grants nothing and must be refused, not answered with Ok"
    );
    assert!(
        super::bait_qty_out_of_range(100),
        "a qty of 100 is the first value past 99 and must be refused, not cut to 99"
    );
    for qty in [101u32, 150, 1000, 9999, 10_000, u32::MAX] {
        assert!(
            super::bait_qty_out_of_range(qty),
            "a qty of {qty} lies above 99 and must be refused, not cut to 99"
        );
    }
}

// ===========================================================================
// Native-host behavioural suite for the DEV-only `grant_bait`.
//
// This module holds the `dev_reducers` tests of `grant_bait` and is compiled
// only under that feature (the default build would otherwise carry its fixture
// as dead code). The world below holds a battle row, A's party monster and A's
// bait stack of 2; the snapshots cover the battle, monster, monster_pub and
// event tables too, so a refusal or a grant that wrote to any of them fails.
// ===========================================================================
#[cfg(feature = "dev_reducers")]
mod nh {
    use crate::marshal::pub_from_monster;
    use crate::native_host_tests::{fixture, Fixture, Handle};
    use crate::playtest::PlaytestEvent;
    use crate::schema::{Battle, Inventory, ItemRow, Monster, MonsterPub, SpeciesRow, TradeOffer};
    use game_core::{Affinity, BattleOutcome};
    use spacetimedb::sats::bsatn::to_vec;
    use spacetimedb::Identity;

    const BATTLE: u64 = 7;
    const BAIT: u32 = 9;
    const NOT_BAIT: u32 = 8;
    const WILD_SPECIES: u32 = 5;

    fn a() -> Identity {
        Identity::from_byte_array([0xA1; 32])
    }
    fn b() -> Identity {
        Identity::from_byte_array([0xB2; 32])
    }

    fn item(id: u32, recruit_bonus: u16) -> ItemRow {
        ItemRow {
            id,
            name: format!("i{id}"),
            description: String::new(),
            recruit_bonus,
            train_stat: None,
            train_amount: 0,
            sell_price: 0,
            cure_status: None,
        }
    }

    fn party_monster(owner: Identity) -> Monster {
        Monster {
            monster_id: 11,
            owner_identity: owner,
            species_id: 1,
            nickname: "m11".to_string(),
            level: 7,
            xp: 120,
            iv_hp: 10,
            iv_attack: 11,
            iv_defense: 12,
            iv_speed: 13,
            iv_sp_attack: 14,
            iv_sp_defense: 15,
            nature_kind: game_core::NatureKind::Hardy,
            ev_hp: 4,
            ev_attack: 5,
            ev_defense: 6,
            ev_speed: 7,
            ev_sp_attack: 8,
            ev_sp_defense: 9,
            stat_hp: 40,
            stat_attack: 20,
            stat_defense: 20,
            stat_speed: 20,
            stat_sp_attack: 20,
            stat_sp_defense: 20,
            current_hp: 33,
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

    fn bm(species_id: u32, current_hp: u16) -> game_core::BattleMonster {
        game_core::BattleMonster {
            species_id,
            affinity: Affinity::Fire,
            level: 7,
            current_hp,
            max_hp: 30,
            stats: game_core::StatBlock {
                hp: 30,
                attack: 20,
                defense: 20,
                speed: 20,
                sp_attack: 20,
                sp_defense: 20,
            },
            known_skill_ids: vec![1],
            status: None,
        }
    }

    /// A's wild battle: A's monster 11 on side A at 12 HP vs a full-HP wild.
    fn wild_battle(outcome: BattleOutcome) -> Battle {
        Battle {
            battle_id: BATTLE,
            player_identity: a(),
            opponent_identity: crate::WILD_IDENTITY,
            state: game_core::BattleState {
                side_a: game_core::BattleSide {
                    active: 0,
                    team: vec![bm(1, 12)],
                },
                side_b: game_core::BattleSide {
                    active: 0,
                    team: vec![bm(WILD_SPECIES, 30)],
                },
                outcome,
                turn_number: 1,
                weather: None,
            },
            party_monster_ids: vec![11],
            opponent_monster_ids: vec![],
            created_at_ms: 0,
        }
    }

    struct World<'a> {
        battles: Handle<'a, Battle, u64>,
        monsters: Handle<'a, Monster, u64>,
        pubs: Handle<'a, MonsterPub, u64>,
        stacks: Handle<'a, Inventory>,
        events: Handle<'a, PlaytestEvent, u64>,
    }

    /// A ready-to-succeed recruit: battle + bait stack of 2.
    fn world(fx: &Fixture) -> World<'_> {
        let items = fx.table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id);
        items.seed(&item(BAIT, 1000));
        items.seed(&item(NOT_BAIT, 0));
        let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
        species.seed(&SpeciesRow {
            id: WILD_SPECIES,
            name: "wild".to_string(),
            base_hp: 40,
            base_attack: 41,
            base_defense: 42,
            base_speed: 43,
            base_sp_attack: 44,
            base_sp_defense: 45,
            affinity: Affinity::Water,
            learnable_skill_ids: vec![1],
            ability: None,
            tier: 2,
        });
        let _ = fx
            .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .writable()
            .unique()
            .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id);
        let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
        let _ = fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator);
        let w = World {
            battles: fx
                .table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
                .writable()
                .unique(),
            monsters: fx
                .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
                .writable()
                .unique()
                .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id),
            pubs: fx
                .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
                .writable()
                .unique(),
            stacks: fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity),
            events: fx
                .table_keyed::<PlaytestEvent, u64>("playtest_event", "event_id", |r| r.event_id)
                .writable()
                .unique()
                .auto_inc(|r| r.event_id, |r, id| r.event_id = id),
        };
        w.battles.seed(&wild_battle(BattleOutcome::Ongoing));
        let m = party_monster(a());
        w.pubs.seed(&pub_from_monster(&m, 0));
        w.monsters.seed(&m);
        w.stack(a(), BAIT, 2);
        w
    }

    impl World<'_> {
        fn stack(&self, owner: Identity, item_id: u32, count: u32) {
            self.stacks.seed(&Inventory {
                inv_id: 1000 + u64::from(owner.to_byte_array()[0]) * 100 + u64::from(item_id),
                owner_identity: owner,
                item_id,
                count,
            });
        }
        fn count(&self, owner: Identity, item_id: u32) -> u32 {
            self.stacks
                .rows()
                .iter()
                .filter(|r| r.owner_identity == owner && r.item_id == item_id)
                .map(|r| r.count)
                .sum()
        }
        fn snapshot(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.battles.rows()).unwrap(),
                to_vec(&self.monsters.rows()).unwrap(),
                to_vec(&self.pubs.rows()).unwrap(),
                to_vec(&self.stacks.rows()).unwrap(),
                to_vec(&self.events.rows()).unwrap(),
            ]
        }
        /// The bytes of every table but `inventory`: battles, monsters, pubs and events.
        fn non_inventory_tables(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.battles.rows()).unwrap(),
                to_vec(&self.monsters.rows()).unwrap(),
                to_vec(&self.pubs.rows()).unwrap(),
                to_vec(&self.events.rows()).unwrap(),
            ]
        }
        /// Every `inventory` row except `owner`'s rows of `item_id`, sorted by `inv_id` so a
        /// write that reorders the host's rows still compares equal.
        fn stacks_except(&self, owner: Identity, item_id: u32) -> Vec<StackRow> {
            let mut rows: Vec<StackRow> = self
                .stacks
                .rows()
                .iter()
                .filter(|r| r.owner_identity != owner || r.item_id != item_id)
                .map(|r| (r.inv_id, r.owner_identity, r.item_id, r.count))
                .collect();
            rows.sort_by_key(|r| r.0);
            rows
        }
        /// The count of each of `owner`'s rows of `item_id`, one entry per row.
        fn stack_counts(&self, owner: Identity, item_id: u32) -> Vec<u32> {
            self.stacks
                .rows()
                .iter()
                .filter(|r| r.owner_identity == owner && r.item_id == item_id)
                .map(|r| r.count)
                .collect()
        }
    }

    /// One `inventory` row as `(inv_id, owner_identity, item_id, count)`.
    type StackRow = (u64, Identity, u32, u32);

    // -----------------------------------------------------------------------
    // The reject-log sink
    //
    // The sink is process-wide (one `log::set_logger` per process), so it relies on
    // nextest running each test in its own process: this suite is nextest-only.
    // -----------------------------------------------------------------------

    /// Every `log` record of this test process as `(target, line)`.
    struct RejectSink(std::sync::Mutex<Vec<(String, String)>>);

    impl log::Log for RejectSink {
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

    static REJECTS: RejectSink = RejectSink(std::sync::Mutex::new(Vec::new()));
    static INSTALL: std::sync::Once = std::sync::Once::new();

    fn install_reject_sink() {
        INSTALL.call_once(|| {
            log::set_logger(&REJECTS).expect("no other logger in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    /// Drain the sink; return the structured reject lines it held.
    fn take_rejects() -> Vec<(String, String)> {
        let mut logs = REJECTS.0.lock().unwrap_or_else(|e| e.into_inner());
        logs.drain(..)
            .filter(|(_, line)| line.contains("\"evt\":\"reject\""))
            .collect()
    }

    /// The one reject record `guards::log_reject` writes for `grant_bait`, sender `who`.
    fn reject_line(who: Identity, reason: &str) -> (String, String) {
        (
            "monster_realm_module::guards".to_string(),
            format!(
                "{{\"evt\":\"reject\",\"reducer\":\"grant_bait\",\"sender\":\"{who}\",\"reason\":\"{reason}\"}}"
            ),
        )
    }

    /// One `grant_bait` call: the caller, the item and the quantity.
    #[derive(Clone, Copy)]
    struct Grant {
        who: Identity,
        item_id: u32,
        qty: u32,
    }

    fn grant(fx: &Fixture, g: Grant) -> Result<(), String> {
        fx.run_as(g.who, |ctx| {
            crate::taming::grant_bait(ctx, g.item_id, g.qty)
        })
    }

    /// `g` is refused with exactly `reason`, writes no row (the whole-world snapshot is
    /// unchanged) and logs exactly one reject line naming `grant_bait`, the caller and `reason`.
    fn assert_refused(fx: &Fixture, w: &World<'_>, g: Grant, reason: &str, label: &str) {
        install_reject_sink();
        take_rejects();
        let before = w.snapshot();
        let got = grant(fx, g);
        assert_eq!(
            got,
            Err(reason.to_string()),
            "{label}: the call must be refused with exactly this reason; any other answer lets \
             the grant through or tells the caller the wrong thing"
        );
        assert_eq!(
            w.snapshot(),
            before,
            "{label}: a refused grant must write no row; a changed world means items were \
             credited despite the refusal"
        );
        assert_eq!(
            take_rejects(),
            vec![reject_line(g.who, reason)],
            "{label}: exactly one structured reject line naming grant_bait, the caller and the \
             reason; without it the refusal is invisible to the operator"
        );
    }

    /// `g` answers `Ok(())`, logs no reject line and writes the caller's stack of the granted
    /// item alone: afterwards the caller holds exactly one row of it, reading `held`, and every
    /// other `inventory` row and every other table is unchanged.
    fn assert_granted(fx: &Fixture, w: &World<'_>, g: Grant, held: u32, label: &str) {
        install_reject_sink();
        take_rejects();
        let tables_before = w.non_inventory_tables();
        let stacks_before = w.stacks_except(g.who, g.item_id);
        assert_eq!(
            grant(fx, g),
            Ok(()),
            "{label}: an in-range grant the stack can hold must be accepted"
        );
        assert_eq!(
            take_rejects(),
            Vec::<(String, String)>::new(),
            "{label}: an accepted grant logs no reject line"
        );
        assert_eq!(
            w.stacks_except(g.who, g.item_id),
            stacks_before,
            "{label}: every inventory row other than the caller's stack of the granted item must \
             be unchanged; an added, removed or altered row means the grant credited something \
             it was not asked for"
        );
        assert_eq!(
            w.stack_counts(g.who, g.item_id),
            vec![held],
            "{label}: the caller must hold exactly one stack of the granted item, reading {held}; \
             a second row splits the stack and another count is a wrong grant"
        );
        assert_eq!(
            w.non_inventory_tables(),
            tables_before,
            "{label}: an accepted grant writes inventory only; a changed battle, monster, \
             monster_pub or event table means it wrote where it must not"
        );
    }

    /// The reason `grant_bait` gives for a quantity outside 1 to 99.
    const QTY_REASON: &str = "qty must be 1 to 99";

    /// The reason `grant_bait` gives for a grant the caller's stack cannot hold whole.
    fn cap_reason(item_id: u32) -> String {
        game_core::TradeError::ItemStackCapExceeded { item_id }.to_string()
    }

    // -----------------------------------------------------------------------
    // The 1 to 99 bound, and the self-scoped grant
    // -----------------------------------------------------------------------

    /// A zero qty is refused with the qty reason, writes nothing and logs one reject line.
    #[test]
    fn grant_bait_refuses_a_zero_qty_and_writes_nothing_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        let g = Grant {
            who: a(),
            item_id: BAIT,
            qty: 0,
        };
        assert_refused(&fx, &w, g, QTY_REASON, "qty 0");
        assert_eq!(
            w.count(a(), BAIT),
            2,
            "a refused zero grant leaves the caller's stack of 2 as it is"
        );
    }

    /// A qty above 99 is refused whole (never cut to 99), at 100, 150 and `u32::MAX`.
    #[test]
    fn grant_bait_refuses_a_qty_above_99_and_writes_nothing_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        for qty in [100u32, 150, u32::MAX] {
            let g = Grant {
                who: a(),
                item_id: BAIT,
                qty,
            };
            assert_refused(&fx, &w, g, QTY_REASON, &format!("qty {qty}"));
            assert_eq!(
                w.count(a(), BAIT),
                2,
                "qty {qty}: a refused grant leaves the caller's stack of 2 as it is, not 2 + 99"
            );
        }
    }

    /// A qty of 1 grows the caller's existing stack by exactly 1; another player's stack of
    /// the same item is untouched.
    #[test]
    fn grant_bait_grants_exactly_1_onto_the_callers_stack_alone_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 1);
        let g = Grant {
            who: a(),
            item_id: BAIT,
            qty: 1,
        };
        assert_granted(&fx, &w, g, 2 + 1, "qty 1");
        assert_eq!(
            (w.count(a(), BAIT), w.count(b(), BAIT)),
            (2 + 1, 1),
            "the caller's stack of 2 grows by exactly 1 and B's stack of 1 is untouched: the \
             grant is self-scoped"
        );
    }

    /// A qty of 99 grows the caller's existing stack by exactly 99; another player's stack of
    /// the same item is untouched.
    #[test]
    fn grant_bait_grants_exactly_99_onto_the_callers_stack_alone_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 1);
        let g = Grant {
            who: a(),
            item_id: BAIT,
            qty: 99,
        };
        assert_granted(&fx, &w, g, 2 + 99, "qty 99");
        assert_eq!(
            (w.count(a(), BAIT), w.count(b(), BAIT)),
            (2 + 99, 1),
            "the caller's stack of 2 grows by exactly 99 and B's stack of 1 is untouched: the \
             grant is self-scoped"
        );
    }

    /// A caller holding no stack of the item gets one new stack of exactly the qty, at 1 and at
    /// 99; A's stack of 2 is untouched.
    #[test]
    fn grant_bait_gives_a_caller_without_a_stack_one_stack_of_exactly_the_qty_wr261204a_x1() {
        for qty in [1u32, 99] {
            let fx = fixture();
            let w = world(&fx);
            let g = Grant {
                who: b(),
                item_id: BAIT,
                qty,
            };
            assert_granted(&fx, &w, g, qty, &format!("qty {qty}, no stack"));
            let counts: Vec<u32> = w
                .stacks
                .rows()
                .iter()
                .filter(|r| r.owner_identity == b() && r.item_id == BAIT)
                .map(|r| r.count)
                .collect();
            assert_eq!(
                counts,
                vec![qty],
                "qty {qty}: B held no bait, so B must hold exactly one new stack of {qty}"
            );
            assert_eq!(
                w.count(a(), BAIT),
                2,
                "qty {qty}: A's stack of 2 is untouched by B's grant: the grant is self-scoped"
            );
        }
    }

    /// A non-bait item is refused with its reason, writes nothing and logs one reject line.
    #[test]
    fn grant_bait_refuses_a_non_bait_item_and_writes_nothing_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        let g = Grant {
            who: a(),
            item_id: NOT_BAIT,
            qty: 1,
        };
        assert_refused(&fx, &w, g, "not a bait item", "non-bait item, qty 1");
    }

    /// The bait check answers before the qty bound: a non-bait item at qty 0 is refused as
    /// not a bait item.
    #[test]
    fn grant_bait_answers_not_a_bait_item_before_a_zero_qty_wr261204a_x1() {
        let fx = fixture();
        let w = world(&fx);
        let g = Grant {
            who: a(),
            item_id: NOT_BAIT,
            qty: 0,
        };
        assert_refused(&fx, &w, g, "not a bait item", "non-bait item, qty 0");
    }

    // -----------------------------------------------------------------------
    // The stack cap (9999), on B's stack while A holds a stack of 2
    // -----------------------------------------------------------------------

    /// A grant B's stack cannot hold whole (9901 + 99) is refused with the cap reason, writes
    /// nothing and logs one reject line naming B.
    #[test]
    fn grant_bait_refuses_a_grant_past_the_stack_cap_and_writes_nothing_wr261204a_x3() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 9901);
        let g = Grant {
            who: b(),
            item_id: BAIT,
            qty: 99,
        };
        assert_refused(&fx, &w, g, &cap_reason(BAIT), "9901 + 99 past 9999");
        assert_eq!(
            w.count(b(), BAIT),
            9901,
            "B's stack of 9901 is left as it is, not cut to 9999"
        );
    }

    /// A grant that lands exactly on 9999 (9900 + 99) is accepted and B's stack reads 9999.
    #[test]
    fn grant_bait_accepts_a_grant_that_fills_the_stack_exactly_to_9999_wr261204a_x3() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 9900);
        let g = Grant {
            who: b(),
            item_id: BAIT,
            qty: 99,
        };
        assert_granted(&fx, &w, g, 9999, "9900 + 99 onto 9999");
        assert_eq!(
            (w.count(b(), BAIT), w.count(a(), BAIT)),
            (9999, 2),
            "an exact fill to 9999 is within the cap, counted on B's stack alone; A's 2 is \
             untouched"
        );
    }

    /// A small grant on a large stack (9950 + 1) is accepted: the headroom asked about is the
    /// requested qty.
    #[test]
    fn grant_bait_accepts_a_small_grant_on_a_large_stack_wr261204a_x3() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 9950);
        let g = Grant {
            who: b(),
            item_id: BAIT,
            qty: 1,
        };
        assert_granted(&fx, &w, g, 9951, "9950 + 1");
        assert_eq!(
            (w.count(b(), BAIT), w.count(a(), BAIT)),
            (9951, 2),
            "9950 + 1 fits under 9999, so B's stack reads 9951; A's 2 is untouched"
        );
    }

    /// The qty bound answers before the stack cap: B at 9999 asking for 150 gets the qty reason.
    #[test]
    fn grant_bait_answers_the_qty_reason_before_the_stack_cap_wr261204a_x3() {
        let fx = fixture();
        let w = world(&fx);
        w.stack(b(), BAIT, 9999);
        let g = Grant {
            who: b(),
            item_id: BAIT,
            qty: 150,
        };
        assert_refused(&fx, &w, g, QTY_REASON, "9999 + 150");
    }
}
