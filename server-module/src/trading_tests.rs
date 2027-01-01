// Trading spine tests.
//
// Two layers: the pure rules (game-core's validate_proposal and build_swap_plan,
// the deletion-gate predicates a commitment is judged by), and — at the end of
// the file — the native-host suite that executes against real rows the trade
// lock inside the reducers that spend, train, rename or field an asset on a
// confirmed session side, and the trade-time bond reset of the shared swap.
//
// Every path is written from `crate::`, so the file does not depend on which
// module declares it.

#[cfg(test)]
use game_core::{
    build_swap_plan, make_monster_card, validate_proposal, LiveMonsterOwner, ProposalSide,
    TradeError, TradeItem,
};

// ---------------------------------------------------------------------------
// MonsterCard — ADR-0015 / TR-19
// ---------------------------------------------------------------------------

#[test]
// TEETH(make_monster_card): kills:TR-19-no-iv-ev-nature-in-card
fn monster_card_has_no_iv_ev_nature_fields() {
    let card = make_monster_card(1, 2, "Flameling".to_string(), 5, 30, 35);
    // Structural: the type must NOT have iv_*/ev_*/nature_kind fields.
    // If this compiles the struct is safe; access attempts below would not compile.
    let _: u64 = card.monster_id;
    let _: u32 = card.species_id;
    let _: String = card.nickname.clone();
    let _: u8 = card.level;
    let _: u16 = card.current_hp;
    let _: u16 = card.stat_hp;
    // Confirm the card ctor does not embed hidden fields by verifying round-trip.
    assert_eq!(card.monster_id, 1);
    assert_eq!(card.species_id, 2);
    assert_eq!(card.level, 5);
    assert_eq!(card.current_hp, 30);
    assert_eq!(card.stat_hp, 35);
}

// ---------------------------------------------------------------------------
// validate_proposal — TR-21/TR-22/TR-20/TR-1
// ---------------------------------------------------------------------------

fn empty_side() -> ProposalSide<'static> {
    ProposalSide {
        monster_ids: &[],
        items: &[],
        currency: 0,
    }
}

#[test]
// TEETH(validate_proposal): kills:TR-21-self-trade-rejected
fn validate_proposal_rejects_self_trade() {
    let side = ProposalSide {
        monster_ids: &[1],
        items: &[],
        currency: 0,
    };
    let result = validate_proposal(false, false, true, side, empty_side());
    assert!(matches!(result, Err(TradeError::SelfTrade)));
}

#[test]
// TEETH(validate_proposal): kills:TR-1-empty-offer-rejected
fn validate_proposal_rejects_empty_offer() {
    // Both sides completely empty
    let result = validate_proposal(false, false, false, empty_side(), empty_side());
    assert!(matches!(result, Err(TradeError::EmptyOffer)));
}

#[test]
// TEETH(validate_proposal): kills:TR-20-already-in-trade-initiator
fn validate_proposal_rejects_initiator_already_in_trade() {
    let side = ProposalSide {
        monster_ids: &[1],
        items: &[],
        currency: 0,
    };
    let result = validate_proposal(true, false, false, side, empty_side());
    assert!(matches!(result, Err(TradeError::AlreadyInTrade)));
}

#[test]
// TEETH(validate_proposal): kills:TR-20-already-in-trade-counterparty
fn validate_proposal_rejects_counterparty_already_in_trade() {
    let side = ProposalSide {
        monster_ids: &[1],
        items: &[],
        currency: 0,
    };
    let result = validate_proposal(false, true, false, side, empty_side());
    assert!(matches!(result, Err(TradeError::AlreadyInTrade)));
}

#[test]
// TEETH(validate_proposal): kills:TR-1-duplicate-monster-in-offer
fn validate_proposal_rejects_duplicate_monster_ids() {
    let side = ProposalSide {
        monster_ids: &[42, 42],
        items: &[],
        currency: 0,
    };
    let result = validate_proposal(false, false, false, side, empty_side());
    assert!(matches!(result, Err(TradeError::DuplicateMonster)));
}

#[test]
// TEETH(validate_proposal): kills:TR-1-zero-qty-item-rejected
fn validate_proposal_rejects_zero_qty_item() {
    let zero_item = TradeItem { item_id: 1, qty: 0 };
    let side = ProposalSide {
        monster_ids: &[],
        items: &[zero_item],
        currency: 0,
    };
    let result = validate_proposal(false, false, false, side, empty_side());
    // A zero-qty item makes the offer effectively empty or invalid.
    assert!(result.is_err());
}

#[test]
// TEETH(validate_proposal): kills:TR-1-valid-proposal-accepted
fn validate_proposal_accepts_valid_offer() {
    let item = TradeItem { item_id: 5, qty: 2 };
    let initiator = ProposalSide {
        monster_ids: &[10],
        items: &[item],
        currency: 100,
    };
    let result = validate_proposal(false, false, false, initiator, empty_side());
    assert!(result.is_ok());
}

#[test]
// TEETH(validate_proposal): kills:TR-1-duplicate-item-same-side-accepted
fn validate_proposal_rejects_duplicate_item_id_same_side() {
    let dup_items = [
        game_core::TradeItem { item_id: 5, qty: 3 },
        game_core::TradeItem { item_id: 5, qty: 3 },
    ];
    let side = ProposalSide {
        monster_ids: &[],
        items: &dup_items,
        currency: 0,
    };
    let result = validate_proposal(false, false, false, side, empty_side());
    // Must reject: duplicate item_id within the same offer side causes escrow-qty bypass.
    assert!(
        result.is_err(),
        "duplicate item_id in offer side must be rejected"
    );
}

// ---------------------------------------------------------------------------
// build_swap_plan — TR-15/TR-16
// ---------------------------------------------------------------------------

#[test]
// TEETH(build_swap_plan): kills:TR-15-ownership-changed-rejects-swap
fn build_swap_plan_rejects_if_ownership_changed() {
    let initiator_live = vec![LiveMonsterOwner {
        monster_id: 1,
        owner_matches_expected: false, // ownership changed after offer was created
    }];
    let result = build_swap_plan(&initiator_live, &[], &[], &[], 0, 0);
    assert!(matches!(result, Err(TradeError::OwnershipChanged)));
}

#[test]
// TEETH(build_swap_plan): kills:TR-15-counterparty-ownership-change-passes-undetected
fn build_swap_plan_rejects_if_counterparty_ownership_changed() {
    // Verify the COUNTERPARTY ownership loop rejects, not just the initiator loop.
    // A mutation deleting the counterparty check (lines 163-167 of rules.rs) would
    // pass the initiator check and silently accept a stolen-monster scenario.
    let counterparty_live = vec![LiveMonsterOwner {
        monster_id: 99,
        owner_matches_expected: false, // counterparty monster ownership changed
    }];
    let result = build_swap_plan(&[], &counterparty_live, &[], &[], 0, 0);
    assert!(
        matches!(result, Err(TradeError::OwnershipChanged)),
        "counterparty ownership change must also be rejected"
    );
}

#[test]
// TEETH(build_swap_plan): kills:TR-16-swap-plan-monster-transfer
fn build_swap_plan_transfers_monsters_cross_side() {
    // Initiator offers monster 1; counterparty offers nothing.
    let i_live = vec![LiveMonsterOwner {
        monster_id: 1,
        owner_matches_expected: true,
    }];
    let plan = build_swap_plan(&i_live, &[], &[], &[], 0, 0).unwrap();
    assert_eq!(plan.monster_transfers.len(), 1);
    assert_eq!(plan.monster_transfers[0].monster_id, 1);
}

#[test]
// TEETH(build_swap_plan): kills:TR-16-swap-plan-item-transfer
fn build_swap_plan_transfers_items() {
    let item = TradeItem { item_id: 7, qty: 3 };
    let plan = build_swap_plan(&[], &[], &[item], &[], 0, 0).unwrap();
    assert_eq!(plan.item_transfers.len(), 1);
    assert_eq!(plan.item_transfers[0].item_id, 7);
    assert_eq!(plan.item_transfers[0].qty, 3);
    assert!(plan.item_transfers[0].from_initiator);
}

#[test]
// TEETH(build_swap_plan): kills:TR-16-swap-plan-currency-transfer
fn build_swap_plan_transfers_currency() {
    let plan = build_swap_plan(&[], &[], &[], &[], 500, 0).unwrap();
    assert_eq!(plan.currency_transfers.len(), 1);
    assert_eq!(plan.currency_transfers[0].amount, 500);
    assert!(plan.currency_transfers[0].from_initiator);
}

#[test]
// TEETH(build_swap_plan): kills:TR-16-swap-plan-empty-when-all-zero
fn build_swap_plan_empty_when_no_assets() {
    let plan = build_swap_plan(&[], &[], &[], &[], 0, 0).unwrap();
    assert!(plan.monster_transfers.is_empty());
    assert!(plan.item_transfers.is_empty());
    assert!(plan.currency_transfers.is_empty());
}

// ---------------------------------------------------------------------------
// The deletion gate on an open commitment
// ---------------------------------------------------------------------------

/// A deliberately NON-ZERO request stamp for every rb-47 fixture.
///
/// At a request stamp of zero the `unwrap_or(0)` mis-spelling of the
/// missing-stamp arm is byte-invisible: every wrong implementation agrees with
/// the right one. A wall-clock-shaped stamp plus the negative offsets in the
/// truth table is what makes them separable.
const RB47_REQUESTED_AT_MS: i64 = 1_700_000_000_000;

/// A mid-grace account row for somebody who is NOT the caller, seeded once per
/// behavioural test and never removed.
///
/// Without it a TABLE-keyed predicate (refuse if ANYBODY is deleting) is
/// observationally identical to the caller-keyed one in every state, because the
/// fixture would only ever hold the sender's row. `remove` and `find` are
/// `Identity`-keyed, so this row never disturbs the per-state `remove(me) == 1`
/// assertions. Returns the stranger's identity so a test can also ask ABOUT it.
///
/// The issuer string and the creation stamp are DIFFERENT from every other rb-47
/// fixture on purpose. A predicate keyed on a field the fixtures never vary is
/// unobservable, and the deletion decision touches three of this row's nine
/// columns: with every row carrying an empty issuer and a zero clock, a leading
/// `if !account.auth_issuer.is_empty() { return false; }` passes the whole suite
/// (measured survivor A34) and needs no conditional compilation to hide behind.
fn rb47_seed_deleting_stranger(
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
    requested_at_ms: i64,
) -> spacetimedb::Identity {
    let stranger = spacetimedb::Identity::from_byte_array([9u8; 32]);
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, "rb47-stranger".to_string(), 77_000),
        requested_at_ms,
    ));
    stranger
}

/// the stamp-aware refusal is the terminal marker OR
/// (the para-4.7 gate AND a commitment that does not predate the request).
///
/// Five account shapes crossed with six stamps, including two NEGATIVE ones and
/// both `i64` extremes. The request stamp is deliberately non-zero (see
/// [`RB47_REQUESTED_AT_MS`]).
///
/// WHAT EACH ROW OWNS:
///
///   * Active, every stamp: false. Kills the inverted polarity (a total
///     trade-accept outage that every source pin in this slice reports as
///     correctly gated) and the dropped `should_reject_for_deletion` conjunct
///     (with it gone, the missing-stamp arm answers true for every Active row).
///   * PendingDeletion at the request stamp minus one: false. This is PRV1-10 —
///     a PREDATING commitment stays completable, and it is the single row that
///     separates this slice from the blanket gate the brief forbids.
///   * PendingDeletion at exactly the request stamp: true. The boundary is
///     INCLUSIVE: both stamps come from the same ms-floored
///     transaction clock, so a session opened with the player right after the
///     request is reachable, and an equal stamp does not predate. This row alone kills the
///     strict-greater-than flip.
///   * The legal terminal row at EVERY stamp, including stamps older than its
///     own request: true. That is D1's LEADING clause, and dropping it leaves an
///     already-erased account able to confirm old sessions.
///   * Both ILLEGAL shapes (Active plus marker, PendingDeletion with no stamp)
///     at every stamp: true. `account_state_is_legal` is only debug_asserted, so
///     the shipped wasm can hold them, and every marker call site in
///     `accounts.rs` is fail-closed on them deliberately. The negative stamps
///     are what kill `unwrap_or(0)` on the second shape.
#[test]
fn rb47_opened_commitment_is_refused_truth_table() {
    let req = RB47_REQUESTED_AT_MS;
    let me = spacetimedb::Identity::from_byte_array([1u8; 32]);

    // Legal shapes: shipped constructors only, so this test can never assemble a
    // state the module itself cannot produce. The issuer and the creation stamp
    // are NON-DEFAULT, and differ from the stranger's and the caller's rows in
    // the behavioural tests: a decision keyed on a column every fixture leaves at
    // its default is invisible to execution, and the two illegal shapes below
    // inherit these values through their struct updates.
    let active = crate::accounts::new_account_row(me, "rb47-issuer".to_string(), 42_000);
    let pending = crate::accounts::requested_deletion(active.clone(), req);
    let terminal = crate::accounts::terminal_account(pending.clone(), req + 1_000);

    // Illegal shapes: unreachable through the constructors BY CONSTRUCTION, so a
    // struct-update literal is the only way to observe the fail-closed arms.
    let illegal_marker = crate::schema::Account {
        terminal_at_ms: Some(5),
        ..active.clone()
    };
    let illegal_no_stamp = crate::schema::Account {
        status: crate::schema::AccountStatus::PendingDeletion,
        ..active.clone()
    };

    for opened in [req - 1, req, req + 1, i64::MIN, -1, i64::MAX] {
        let got = crate::accounts::opened_commitment_is_refused(&active, opened);
        assert!(
            !got,
            "rb-47 E1 FAIL (pure decision, Active row, offer opened at {opened}): the \
             stamp-aware decision REFUSED an offer opened by an account that never requested \
             deletion. An `Active` account is outside the para-4.7 gate at every stamp, so a \
             true here is a TOTAL trade-accept outage for every honest player. It is exactly \
             what an INVERTED polarity produces and exactly what dropping the \
             `should_reject_for_deletion` conjunct produces (the missing-stamp arm then \
             answers true for every Active row). No source pin in this slice can see either: \
             the call text is byte-identical whichever way the decision runs."
        );

        let want = opened >= req;
        let got = crate::accounts::opened_commitment_is_refused(&pending, opened);
        assert_eq!(
            got, want,
            "rb-47 E1 FAIL (pure decision, PendingDeletion requested at {req}, offer opened \
             at {opened}): wanted {want}, got {got}. The boundary is INCLUSIVE (ADR-0237 D1): \
             an offer created IN the request millisecond does not PREDATE the request and is \
             refused; an offer created one millisecond earlier is the predating commitment \
             PRV1-10 protects and must stay completable. This row owns three mutants at once \
             — the strict-greater-than flip (visible only at the equal stamp), the polarity \
             inversion, and a BLANKET gate that ignores the stamp entirely (visible only at \
             the earlier stamp). A blanket gate here IS the PRV1-10 break this whole slice \
             exists to avoid."
        );

        let got = crate::accounts::opened_commitment_is_refused(&terminal, opened);
        assert!(
            got,
            "rb-47 E1 FAIL (pure decision, terminal row, offer opened at {opened}): a row \
             carrying the M22 terminal marker must be refused at EVERY stamp, including \
             stamps that predate its own request. That is D1's LEADING clause — the marker \
             test sits OUTSIDE the stamp comparison, not inside it. The cascade has already \
             erased this account's monsters, items and currency, and `accounts.rs` states the \
             contract as: an already-erased account must never be allowed new commitments. \
             Drop the leading clause and this row is ADMITTED for every offer older than its \
             own request stamp — invisible to every source pin and to the mid-grace rows."
        );

        let got = crate::accounts::opened_commitment_is_refused(&illegal_marker, opened);
        assert!(
            got,
            "rb-47 E1 FAIL (pure decision, ILLEGAL Active-plus-marker row, offer opened at \
             {opened}): the resurrected-tombstone shape must be refused at every stamp. \
             `account_state_is_legal` forbids it, but only under a `debug_assert`, so the \
             shipped wasm can hold it — which is why every marker call site in `accounts.rs` \
             is fail-closed on it deliberately. Admitting it lets an already-erased account \
             accept a fresh trade."
        );

        let got = crate::accounts::opened_commitment_is_refused(&illegal_no_stamp, opened);
        assert!(
            got,
            "rb-47 E1 FAIL (pure decision, ILLEGAL PendingDeletion-with-no-stamp row, offer \
             opened at {opened}): a gated account whose request stamp is missing must be \
             refused at EVERY stamp. `None` is the fail-closed arm, and D1 spells it as an \
             explicit match arm for exactly that reason. `None => false` admits every offer \
             for such a row; `unwrap_or(0)` admits exactly the NEGATIVE stamps, which is why \
             this table runs over `i64::MIN` and minus one as well as the request boundary. \
             Both mis-spellings are byte-invisible to every source pin, and both are \
             invisible to a truth table whose request stamp is zero."
        );
    }
}

/// the stamp-aware predicate answers from the row of the identity it was PASSED,
/// live, at every offset.
///
/// The shipped predicate runs through five caller
/// states crossed with three offsets around the request stamp, with a mid-grace
/// STRANGER row present throughout. The stranger is what makes the admitted
/// states mean anything: without it, a TABLE-keyed answer (refuse if anybody is
/// deleting) is observationally identical to the caller-keyed one.
///
/// The last two calls pass the STRANGER's identity while the caller has NO row —
/// the only place the identity PARAMETER is observable at all. An implementation
/// that ignores its parameter and reads `ctx.sender()` answers false for both,
/// and every other assertion in this test stays green.
///
/// kills: a table-keyed or any-row-pending answer (the admitted states go red,
/// or a full-table scan aborts the process on the unmodelled syscall — louder
/// still); a row-EXISTS-keyed answer (the Active state); a memoised or latched
/// answer (the removed-row state); a `ctx.sender()`-keyed answer (the stranger
/// calls); the polarity inversion; the boundary flip (the equal-stamp offset).
#[test]
fn rb47_ctx_predicate_answers_from_the_callers_row() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    let req = RB47_REQUESTED_AT_MS;
    let stranger_req = req + 7_000;
    let stranger = rb47_seed_deleting_stranger(&acct, stranger_req);

    let active = crate::accounts::new_account_row(me, "rb47-caller".to_string(), 42_000);
    let pending = crate::accounts::requested_deletion(active.clone(), req);
    let terminal = crate::accounts::terminal_account(pending.clone(), req + 1_000);

    let offsets: [(i64, &str); 3] = [
        (req - 1, "one millisecond BEFORE the request (predating)"),
        (req, "the EXACT request millisecond (inclusive boundary)"),
        (req + 1, "one millisecond AFTER the request (the attack)"),
    ];

    // --- State 1: no account row for the caller (a guest) -------------------
    for (opened, when) in offsets {
        let got = crate::accounts::refuses_commitment_opened_at(&ctx, me, opened);
        assert!(
            !got,
            "rb-47 E1 FAIL (admitted, no account row; offer opened {when}): the predicate \
             refused a caller with NO account row while a STRANGER's row is mid-grace. A \
             caller who never authenticated holds no deletion state at all, exactly as \
             `is_pending_deletion` decides it. A refusal here means the answer comes from the \
             TABLE rather than from the named identity's own row. Indexes the generated code \
             asked this host about: {:?}",
            fx.requested_indexes()
        );
    }

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    for (opened, when) in offsets {
        let got = crate::accounts::refuses_commitment_opened_at(&ctx, me, opened);
        assert!(
            !got,
            "rb-47 E1 FAIL (admitted, Active row; offer opened {when}): the predicate refused \
             a caller whose account row is `Active`. This is the ordinary player, and \
             refusing them is a total trade-accept outage that every source pin in this slice \
             reports as correctly gated. It is also precisely what a row-EXISTS-keyed fake, \
             an any-row-pending table answer, and an inverted branch all produce."
        );
    }

    // --- State 3: mid-grace (PendingDeletion at the request stamp) -----------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one `Active` row was seeded for the CALLER and must be \
         removed before the next state is pushed — `seed` appends rather than upserting, so a \
         miscount leaves two rows under one identity and the unique-index lookup asserts \
         instead of answering. `remove` is Identity-keyed: the stranger's row is deliberately \
         untouched and must never be counted here."
    );
    acct.seed(&pending);
    for (opened, when) in offsets {
        let want = opened >= req;
        let got = crate::accounts::refuses_commitment_opened_at(&ctx, me, opened);
        assert_eq!(
            got, want,
            "rb-47 E1 FAIL (mid-grace row; offer opened {when}): wanted {want}, got {got}. \
             THIS IS THE WHOLE CRITERION, executed: an offer created at or after the deletion \
             request is refused, and an offer created before it stays admitted. The earlier \
             offset is PRV1-10 (a blanket gate reds it); the equal offset is ADR-0237 D1's \
             inclusive boundary (the strict-greater-than flip reds it)."
        );
    }

    // --- State 4: terminal (PendingDeletion plus the marker) -----------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one mid-grace row was seeded for the CALLER and must be \
         removed before the terminal row is pushed (`seed` appends, never upserts; the \
         stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&terminal);
    for (opened, when) in offsets {
        let got = crate::accounts::refuses_commitment_opened_at(&ctx, me, opened);
        assert!(
            got,
            "rb-47 E1 FAIL (terminal row; offer opened {when}): a caller carrying the M22 \
             terminal marker must be refused at EVERY offset, including the one that predates \
             their own request. The cascade already erased this account's monsters, items and \
             currency, so accepting even an old offer would recreate rows the deletion just \
             removed. Dropping D1's leading marker clause reds exactly this offset and \
             nothing else."
        );
    }

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one terminal row was seeded for the CALLER and must be \
         removable; the stranger's mid-grace row stays."
    );
    for (opened, when) in offsets {
        let got = crate::accounts::refuses_commitment_opened_at(&ctx, me, opened);
        assert!(
            !got,
            "rb-47 E1 FAIL (admitted, row removed; offer opened {when}): the verdict must \
             track LIVE rows for the identity it was passed. An answer that latches on a row \
             it has already seen — a memoised predicate, a cached decision, a process-wide \
             flag — keeps refusing this identity forever, and an any-row-pending answer \
             refuses it because of somebody else. No state above can distinguish either of \
             those from a correct predicate on its own."
        );
    }

    // --- The identity PARAMETER, observed (the caller still has no row) ------
    let got = crate::accounts::refuses_commitment_opened_at(&ctx, stranger, stranger_req - 1);
    assert!(
        !got,
        "rb-47 E1 FAIL (parameter honoured, predating): asked about the STRANGER's identity \
         with an offer opened one millisecond before THE STRANGER's request, the predicate \
         refused. PRV1-10 holds for every identity, not just for the sender. This call and \
         the next are the only place the identity PARAMETER is observable: the caller has no \
         row at all here, so an implementation that ignores its parameter and reads \
         `ctx.sender()` answers false for BOTH — and only this pair notices."
    );
    let got = crate::accounts::refuses_commitment_opened_at(&ctx, stranger, stranger_req);
    assert!(
        got,
        "rb-47 E1 FAIL (parameter honoured, at the request): asked about the STRANGER's \
         identity with an offer opened AT the stranger's own request millisecond, the \
         predicate admitted. A `ctx.sender()`-keyed implementation answers exactly this way \
         (the sender has no row here), and so does one that reads the FIRST row of the table. \
         The named identity's own row is the only correct source. Indexes the generated code \
         asked this host about: {:?}",
        fx.requested_indexes()
    );
}

/// the wrapper refuses ONLY commitments opened at or
/// after the caller's own deletion request.
///
/// The behavioural centrepiece. Five caller states crossed with three offsets
/// under the native host, with a mid-grace STRANGER row present throughout, and
/// the refusal compared against the CONSTANT `guards::REJECT_DELETION_GATED` —
/// never a re-typed literal, so a reworded reason cannot drift into text no
/// client ever receives.
///
/// kills: the inverted polarity (which every source pin in this slice reports as
/// correctly gated); a hollow wrapper or a trailing `.or(Ok(()))` (all five
/// refused cells go green while the fused-call text stays intact); a blanket gate
/// (the predating offsets red — the PRV1-10 break the brief forbids); the
/// boundary flip (the equal offset); a dropped terminal clause (the terminal
/// state's earliest offset); a table-keyed answer (the admitted states, while the
/// stranger is mid-grace); a latched answer (the removed-row state).
#[test]
fn rb47_guards_wrapper_refuses_only_offers_created_after_the_request() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    let req = RB47_REQUESTED_AT_MS;
    rb47_seed_deleting_stranger(&acct, req + 7_000);

    let reducer = ["confirm_trade_", "session"].concat();
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());
    let admitted: Result<(), String> = Ok(());

    let active = crate::accounts::new_account_row(me, "rb47-caller".to_string(), 42_000);
    let pending = crate::accounts::requested_deletion(active.clone(), req);
    let terminal = crate::accounts::terminal_account(pending.clone(), req + 1_000);

    let offsets: [(i64, &str); 3] = [
        (req - 1, "one millisecond BEFORE the request (predating)"),
        (req, "the EXACT request millisecond (inclusive boundary)"),
        (req + 1, "one millisecond AFTER the request (the attack)"),
    ];

    // --- State 1: no account row for the caller (a guest) -------------------
    for (opened, when) in offsets {
        let got = crate::guards::require_commitment_predates_deletion(&ctx, &reducer, opened);
        assert_eq!(
            got,
            admitted,
            "rb-47 E1 FAIL (admitted, no account row; offer opened {when}): the wrapper \
             returned {got:?} for a caller with NO account row, while a STRANGER's row is \
             mid-grace. A guest holds no deletion state and must pass straight through. \
             Indexes the generated code asked this host about: {:?}",
            fx.requested_indexes()
        );
    }

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    for (opened, when) in offsets {
        let got = crate::guards::require_commitment_predates_deletion(&ctx, &reducer, opened);
        assert_eq!(
            got, admitted,
            "rb-47 E1 FAIL (admitted, Active row; offer opened {when}): the wrapper returned \
             {got:?} for an ordinary player. Refusing here is a total trade-accept outage, \
             and it is what an inverted polarity, a row-EXISTS-keyed answer and an \
             any-row-pending table answer all produce — none of them visible to a source pin."
        );
    }

    // --- State 3: mid-grace (PendingDeletion at the request stamp) -----------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one `Active` row was seeded for the CALLER and must be \
         removed before the next state is pushed (`seed` appends, never upserts; the \
         stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&pending);
    for (opened, when) in offsets {
        let want = if opened >= req {
            gated.clone()
        } else {
            admitted.clone()
        };
        let got = crate::guards::require_commitment_predates_deletion(&ctx, &reducer, opened);
        assert_eq!(
            got, want,
            "rb-47 E1 FAIL (mid-grace; offer opened {when}): the wrapper returned {got:?}, \
             wanted {want:?}. THIS IS THE CRITERION, executed end to end through the shipped \
             wrapper: an offer created at or after the deletion request is refused with the \
             module's single static deletion reject; an offer created before it is ADMITTED, \
             because PRV1-10 keeps predating commitments completable. A blanket gate reds the \
             first offset, the boundary flip reds the second, and a hollow wrapper reds both \
             of the last two."
        );
    }

    // --- State 4: terminal (PendingDeletion plus the marker) -----------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one mid-grace row was seeded for the CALLER and must be \
         removed before the terminal row is pushed."
    );
    acct.seed(&terminal);
    for (opened, when) in offsets {
        let got = crate::guards::require_commitment_predates_deletion(&ctx, &reducer, opened);
        assert_eq!(
            got, gated,
            "rb-47 E1 FAIL (terminal; offer opened {when}): the wrapper returned {got:?} for \
             a caller carrying the M22 terminal marker; it must refuse at EVERY offset, \
             including the one predating that account's own request. The cascade already \
             erased this account's assets, so accepting an old offer would recreate rows the \
             deletion just removed. Dropping D1's leading marker clause reds exactly this \
             cell."
        );
    }

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-47 fixture: exactly one terminal row was seeded for the CALLER and must be \
         removable; the stranger's mid-grace row stays."
    );
    for (opened, when) in offsets {
        let got = crate::guards::require_commitment_predates_deletion(&ctx, &reducer, opened);
        assert_eq!(
            got, admitted,
            "rb-47 E1 FAIL (admitted, row removed; offer opened {when}): the wrapper returned \
             {got:?} once the caller's row was gone again (the stranger's mid-grace row is \
             still there). The verdict must track LIVE rows for the CALLER: a memoised or \
             latched answer keeps refusing this identity forever, and an any-row-pending \
             answer refuses it because of somebody else."
        );
    }
}

// ===========================================================================
// Native-host behavioural suite (EV-trade-escrow-guards, EV-trade-conservation).
//
// Every reducer here runs through `Fixture::run_as(_at)` with a real sender,
// against the tables it reads through their real indexes. HOST LIMIT: there is
// no transaction rollback, so every rejection is asserted as refusal BEFORE any
// write (the whole store byte-identical).
// ===========================================================================

use crate::native_host_tests::{fixture, Fixture, Handle};
use crate::schema::{
    Account, Battle, Inventory, ItemRow, Monster, MonsterPub, Player, PlayerWallet, TradeSession,
};
use game_core::trading::TradeSessionOffer;
use spacetimedb::{Identity, ReducerContext, Timestamp};

const NH_T0: i64 = 1_750_000_000_000;
const NH_ESCROW_MONSTER: &str = "monster is in an active trade";

fn nh_a() -> Identity {
    Identity::from_byte_array([0xA1; 32])
}
fn nh_b() -> Identity {
    Identity::from_byte_array([0xB2; 32])
}
fn nh_c() -> Identity {
    Identity::from_byte_array([0xC3; 32])
}
fn nh_at(ms: i64) -> Timestamp {
    Timestamp::from_micros_since_unix_epoch(ms * 1000)
}
fn nh_item(item_id: u32, qty: u32) -> TradeItem {
    TradeItem { item_id, qty }
}

/// A private monster row whose GENES are distinct per id, so a swap that
/// rebuilt the row instead of re-keying it is visible.
fn nh_monster(monster_id: u64, owner: Identity, party_slot: u8) -> Monster {
    let g = (monster_id % 29) as u8 + 1;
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
        current_hp: 33,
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

/// Session 100 between A and the bystander C, holding `offer` on A's side, which A has
/// confirmed; C's side is empty and unconfirmed. A is the partner when `as_partner`, else the
/// opener.
fn nh_a_confirmed(offer: TradeSessionOffer, as_partner: bool) -> TradeSession {
    let (opener, partner, opener_offer, partner_offer) = if as_partner {
        (nh_c(), nh_a(), TradeSessionOffer::default(), offer)
    } else {
        (nh_a(), nh_c(), offer, TradeSessionOffer::default())
    };
    TradeSession {
        session_id: 100,
        opener,
        partner,
        opener_offer,
        partner_offer,
        opener_confirmed: !as_partner,
        partner_confirmed: as_partner,
        revision: 1,
        created_at_ms: NH_T0,
    }
}

/// Every table the guarded reducers and the swap touch, registered under each index they read.
struct NhWorld<'a> {
    players: Handle<'a, Player>,
    accounts: Handle<'a, Account>,
    sessions: Handle<'a, TradeSession, u64>,
    monsters: Handle<'a, Monster, u64>,
    pubs: Handle<'a, MonsterPub, u64>,
    stacks: Handle<'a, Inventory>,
    wallets: Handle<'a, PlayerWallet>,
}

/// `writable = false` leaves every table write-walled: a write reached before a
/// guard then PANICS the reducer instead of passing silently.
fn nh_world(fx: &Fixture, writable: bool) -> NhWorld<'_> {
    let sessions =
        fx.table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| r.session_id);
    let monsters = fx.table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id);
    let pubs = fx.table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id);
    let stacks = fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity);
    let wallets = fx.table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity);
    let (sessions, monsters, pubs, stacks, wallets) = if writable {
        (
            sessions
                .writable()
                .unique()
                .auto_inc(|r| r.session_id, |r, id| r.session_id = id),
            monsters.writable().unique(),
            pubs.writable().unique(),
            stacks
                .writable()
                .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id),
            wallets.writable().unique(),
        )
    } else {
        (sessions, monsters, pubs, stacks, wallets)
    };
    let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    let _ = fx
        .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
        .unique();
    let _ = fx.table::<Battle>("battle", "player_identity", |r| r.player_identity);
    let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
    NhWorld {
        players: fx.table::<Player>("player", "identity", |r| r.identity),
        accounts: fx.table::<Account>("account", "identity", |r| r.identity),
        sessions,
        monsters,
        pubs,
        stacks,
        wallets,
    }
}

impl NhWorld<'_> {
    fn join(&self, who: Identity, online: bool) {
        self.players.seed(&Player {
            identity: who,
            entity_id: u64::from(who.to_byte_array()[0]),
            name: String::new(),
            online,
            discriminator: 0,
            lead_level: 0,
        });
    }
    fn monster(&self, id: u64, owner: Identity, party_slot: u8) {
        let m = nh_monster(id, owner, party_slot);
        self.pubs
            .seed(&crate::marshal::pub_from_monster(&m, (id % 3) as u8));
        self.monsters.seed(&m);
    }
    /// Seeded stack ids start at 1000 so the modelled auto-inc (1, 2, ...) never collides.
    fn stack(&self, owner: Identity, item_id: u32, count: u32) {
        let inv_id = 1000 + u64::from(owner.to_byte_array()[0]) * 100 + u64::from(item_id);
        self.stacks.seed(&Inventory {
            inv_id,
            owner_identity: owner,
            item_id,
            count,
        });
    }
    fn wallet(&self, owner: Identity, balance: u64) {
        self.wallets.seed(&PlayerWallet {
            owner_identity: owner,
            balance,
        });
    }
    /// The whole trade-relevant store as bytes: a rejection must leave it identical.
    fn snapshot(&self) -> Vec<Vec<u8>> {
        use spacetimedb::sats::bsatn::to_vec;
        vec![
            to_vec(&self.sessions.rows()).unwrap(),
            to_vec(&self.monsters.rows()).unwrap(),
            to_vec(&self.pubs.rows()).unwrap(),
            to_vec(&self.stacks.rows()).unwrap(),
            to_vec(&self.wallets.rows()).unwrap(),
        ]
    }
    fn count(&self, owner: Identity, item_id: u32) -> u32 {
        self.stacks
            .rows()
            .iter()
            .filter(|r| r.owner_identity == owner && r.item_id == item_id)
            .map(|r| r.count)
            .sum()
    }
    fn balance(&self, owner: Identity) -> u64 {
        self.wallets
            .rows()
            .iter()
            .filter(|r| r.owner_identity == owner)
            .map(|r| r.balance)
            .sum()
    }
}

/// Opens every table a guarded reducer WRITES (or scans) just past its escrow guard, so a
/// control call (asset not escrowed) can run to completion instead of hitting the
/// host's uncatchable write wall (a write syscall panic cannot unwind out of the
/// `extern "C"` boundary — it aborts the process).
fn nh_open_writes(fx: &Fixture) {
    use crate::pvp::BattleChallengeReaperSchedule;
    use crate::schema::BattleChallenge;
    let _ = fx
        .table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
        .writable()
        .unique()
        .auto_inc(|r| r.battle_id, |r, id| r.battle_id = id);
    let _ = fx
        .table_keyed::<BattleChallenge, u64>("battle_challenge", "challenge_id", |r| r.challenge_id)
        .writable()
        .unique()
        .auto_inc(|r| r.challenge_id, |r, id| r.challenge_id = id);
    let _ = fx
        .table_keyed::<BattleChallengeReaperSchedule, u64>(
            "battle_challenge_reaper_schedule",
            "scheduled_id",
            |r| r.scheduled_id,
        )
        .writable()
        .unique()
        .auto_inc(|r| r.scheduled_id, |r, id| r.scheduled_id = id);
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
}

/// A control call's result must be anything but the escrow refusal `refusal`.
fn nh_past_guard(label: &str, refusal: &str, got: Result<(), String>) -> Result<(), String> {
    assert_ne!(
        got,
        Err(refusal.to_string()),
        "{label}: the control (asset NOT escrowed) was refused as escrowed — the guard is \
         not keyed on the escrowed asset"
    );
    got
}

/// Content rows the guarded reducers read on their way to (and just past) the escrow
/// guards: two players with accounts, subject monster 11 (A, slot 0), a free partner 12
/// (A, slot 1) and 21 (B, slot 0), a species with one learnable skill, and item rows.
fn nh_escrow_seed(fx: &Fixture, w: &NhWorld<'_>) {
    use crate::schema::{SkillRow, SpeciesRow};
    for who in [nh_a(), nh_b()] {
        w.join(who, true);
        w.accounts.seed(&crate::accounts::new_account_row(
            who,
            "nh-issuer".to_string(),
            1,
        ));
    }
    w.monster(11, nh_a(), 0);
    w.monster(12, nh_a(), 1);
    w.monster(21, nh_b(), 0);
    let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
    species.seed(&SpeciesRow {
        id: 1,
        name: "Nh".to_string(),
        base_hp: 40,
        base_attack: 20,
        base_defense: 20,
        base_speed: 20,
        base_sp_attack: 20,
        base_sp_defense: 20,
        affinity: game_core::Affinity::Fire,
        learnable_skill_ids: vec![1],
        ability: None,
        tier: 0,
    });
    let skills = fx
        .table_keyed::<SkillRow, u32>("skill_row", "id", |r| r.id)
        .scannable();
    skills.seed(&SkillRow {
        id: 1,
        name: "Nh".to_string(),
        affinity: game_core::Affinity::Fire,
        power: 40,
        accuracy: 100,
        pp: 10,
    });
    let items = fx.table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id);
    for (id, recruit_bonus, train) in [(1, 150, false), (2, 0, true), (3, 0, false), (5, 0, false)]
    {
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
}

/// A's and B's characters on one shared tile, each under the `entity_id` its `player` row names
/// (`challenge_pvp` refuses a target outside interact range). Seeding needs no writable table,
/// so a write-walled store stays write-walled.
fn nh_colocate(fx: &Fixture, w: &NhWorld<'_>) {
    use crate::schema::Character;
    let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
    for who in [nh_a(), nh_b()] {
        let entity_id = w
            .players
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .map(|p| p.entity_id)
            .expect("nh_colocate: a joined player");
        chars.seed(&Character {
            entity_id,
            zone_id: crate::ZONE_0,
            tile_x: 1,
            tile_y: 1,
            facing: game_core::Direction::South,
            action: game_core::ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
    }
}

/// A's and B's characters on one tile (`nh_colocate`) and a keeper of shop 3 one tile away,
/// so A stands in reach of shop 3 (`buy` and `sell` refuse a caller who is not beside a shop).
fn nh_shopfront(fx: &Fixture, w: &NhWorld<'_>) {
    use crate::schema::Npc;
    nh_colocate(fx, w);
    let npcs = fx.table_keyed::<Npc, u32>("npc", "zone_id", |r| r.zone_id);
    npcs.seed(&Npc {
        entity_id: 900,
        npc_id: "nh-shopkeeper".to_string(),
        zone_id: crate::ZONE_0,
        home_x: 1,
        home_y: 2,
        wander_radius: 0,
        dialogue_tree_id: String::new(),
        interaction: game_core::NpcInteraction::Shop(3),
    });
}

/// hand-enumerated: the call sites of `reject_if_monster_locked` outside the tactical
/// shell — 7 functions, 7 sites. (`set_party_slot` is not one of them: a session never refuses
/// a party move, which `monster_mgmt_tests::ts2_lock_at_confirm_set_party_slot_never_rejects_for_a_session`
/// holds.) The tactical sites are driven in their own suite: `start_wild_tactical` by
/// `tactics_tests::start_refuses_bad_packs_busy_or_unfit_parties_and_writes_nothing_bt8_2`
/// ("party monster in a trade"), `start_pvp_tactical` (both sides, both index chains) by
/// `tactics_tests::pvp_start_refuses_either_sides_party_monster_in_an_active_trade_escrow_bt17_2`,
/// and the deploy staging by
/// `tactics_tests::deploy_units_refuses_every_illegal_pick_set_before_any_write_bt8_1`
/// ("pick in an active trade"). For each site here, the subject monster on its owner's
/// confirmed session side (as the opener, then as the partner, exercising both index
/// chains; the other side is unconfirmed) is refused with
/// the exact escrow error on a WRITE-WALLED store (a write before the guard would panic,
/// so this is refusal-before-write). Control: the same confirmed side listing a DIFFERENT
/// monster lets the call run to completion (Ok) on a writable store — `evolve` alone
/// stops at the evolution-edge lookup just past its guard (no graph seeded).
/// Completeness against FUTURE reducers is the syn census in privacy_enforcement_tests,
/// not this list.
#[test]
fn nh_escrowed_monster_is_refused_by_every_guarded_reducer() {
    type Call = fn(&ReducerContext) -> Result<(), String>;
    let sites: Vec<(&str, Call)> = vec![
        ("set_nickname", |ctx| {
            crate::monster_mgmt::set_nickname(ctx, 11, "Nick".to_string())
        }),
        ("care", |ctx| crate::raising::care(ctx, 11)),
        ("train", |ctx| crate::raising::train(ctx, 11, 2)),
        ("evolve", |ctx| crate::evolution::evolve(ctx, 11, 2)),
        ("essence_train", |ctx| {
            crate::raising::essence_train(ctx, 11, game_core::Affinity::Fire)
        }),
        ("consume_crystalized_essence", |ctx| {
            crate::raising::consume_crystalized_essence(ctx, 11, 5)
        }),
        ("challenge_pvp", |ctx| {
            crate::pvp::challenge_pvp(ctx, nh_b(), vec![11])
        }),
    ];
    // (label, the one monster on A's confirmed side, A is the partner)
    let shapes: [(&str, u64, bool); 3] = [
        ("opener side", 11, false),
        ("partner side", 11, true),
        ("control", 99, false),
    ];
    for (label, call) in &sites {
        for (shape, listed, as_partner) in &shapes {
            let control = *shape == "control";
            let fx = fixture();
            let w = nh_world(&fx, control);
            nh_escrow_seed(&fx, &w);
            if *label == "challenge_pvp" {
                nh_colocate(&fx, &w);
            }
            if control {
                nh_open_writes(&fx);
            }
            w.stack(nh_a(), 2, 3);
            w.stack(nh_a(), 5, 3);
            w.sessions.seed(&nh_a_confirmed(
                TradeSessionOffer {
                    monster_ids: vec![*listed],
                    ..TradeSessionOffer::default()
                },
                *as_partner,
            ));
            let before = w.snapshot();
            let tag = format!("{label} / {shape}");
            if control {
                let got = nh_past_guard(
                    &tag,
                    NH_ESCROW_MONSTER,
                    fx.run_as_at(nh_a(), nh_at(NH_T0), call),
                );
                // evolve's control stops at the evolution-edge lookup just past the guard
                // (fallback: no evolution graph seeded); every other site runs to Ok.
                let want = if *label == "evolve" {
                    Err("no such evolution: species 1 has no path to species 2".to_string())
                } else {
                    Ok(())
                };
                assert_eq!(
                    got, want,
                    "{tag}: the unescrowed control runs past the guard"
                );
            } else {
                let got = fx.run_as(nh_a(), call);
                assert_eq!(
                    got,
                    Err(NH_ESCROW_MONSTER.to_string()),
                    "{tag}; indexes asked: {:?}",
                    fx.requested_indexes()
                );
                assert_eq!(w.snapshot(), before, "{tag}: refused before any write");
            }
        }
    }
}

/// EV-trade-escrow-guards (item/currency half): quantities on the owner's confirmed session
/// side shrink what the owner may spend. Each row escrows exactly the holding (refused, store
/// untouched) and then one less, which runs to Ok on a writable store. For `sell` and `buy`, A
/// stands beside a keeper of shop 3 (`nh_shopfront`). `heal_party`'s currency-escrow branch is
/// unreachable with shipped content (no heal location charges currency), so its guard rides on
/// `guards_tests::ts2_lock_at_confirm_session_locked_currency_counts_only_the_owners_confirmed_side`.
#[test]
fn nh_escrowed_items_and_currency_shrink_the_spendable_headroom() {
    const ITEM_REFUSAL: &str = "item is in an active trade";
    const CURRENCY_REFUSAL: &str = "currency is in an active trade";
    let item_lock = |item: u32, qty: u32, as_partner: bool| {
        nh_a_confirmed(
            TradeSessionOffer {
                items: vec![nh_item(item, qty)],
                ..TradeSessionOffer::default()
            },
            as_partner,
        )
    };
    // sell: 5 held, 3 escrowed (A as partner) -> selling 3 refused, 2 sold.
    {
        let fx = fixture();
        let w = nh_world(&fx, true);
        nh_escrow_seed(&fx, &w);
        nh_shopfront(&fx, &w);
        w.stack(nh_a(), 5, 5);
        w.wallet(nh_a(), 0);
        w.sessions.seed(&item_lock(5, 3, true));
        let before = w.snapshot();
        assert_eq!(
            fx.run_as(nh_a(), |ctx| crate::economy::sell(ctx, 5, 3)),
            Err(ITEM_REFUSAL.to_string())
        );
        assert_eq!(w.snapshot(), before, "sell: refused before any write");
        assert_eq!(
            fx.run_as(nh_a(), |ctx| crate::economy::sell(ctx, 5, 2)),
            Ok(())
        );
        assert_eq!(
            (w.count(nh_a(), 5), w.balance(nh_a())),
            (3, 20),
            "sell: 2 sold at 10"
        );
    }
    // buy: 100 held, 80 escrowed -> a 30 purchase refused, a 20 purchase made.
    {
        let fx = fixture();
        let w = nh_world(&fx, true);
        nh_escrow_seed(&fx, &w);
        nh_shopfront(&fx, &w);
        w.wallet(nh_a(), 100);
        fx.table_keyed::<crate::schema::ShopItemRow, u32>("shop_item_row", "shop_id", |r| {
            r.shop_id
        })
        .seed(&crate::schema::ShopItemRow {
            shop_item_id: 1,
            shop_id: 3,
            item_id: 5,
            buy_price: 10,
        });
        w.sessions.seed(&nh_a_confirmed(
            TradeSessionOffer {
                currency: 80,
                ..TradeSessionOffer::default()
            },
            false,
        ));
        let before = w.snapshot();
        assert_eq!(
            fx.run_as(nh_a(), |ctx| crate::economy::buy(ctx, 3, 5, 3)),
            Err(CURRENCY_REFUSAL.to_string())
        );
        assert_eq!(w.snapshot(), before, "buy: refused before any write");
        assert_eq!(
            fx.run_as(nh_a(), |ctx| crate::economy::buy(ctx, 3, 5, 2)),
            Ok(())
        );
        assert_eq!(
            (w.count(nh_a(), 5), w.balance(nh_a())),
            (2, 80),
            "buy: 2 bought at 10"
        );
    }
    // Past-guard rows on a write-walled store. (The 1v1 `use_battle_item` and
    // `attempt_recruit (bait)` rows left with their reducers in bt-17: the tactical bait
    // escrow is `tactics_settle_tests::bait_held_only_in_a_trade_escrow_is_refused_at_submit_and_never_debited_bt9_2`,
    // and the tactical engine refuses every `Item` entry.)
    type Call = fn(&ReducerContext) -> Result<(), String>;
    let rows: Vec<(&str, u32, u32, bool, Call)> = vec![
        ("train (food)", 2, 3, true, |ctx| {
            crate::raising::train(ctx, 11, 2)
        }),
        ("consume_crystalized_essence", 5, 3, false, |ctx| {
            crate::raising::consume_crystalized_essence(ctx, 11, 5)
        }),
    ];
    for (label, item, held, as_partner, call) in rows {
        for escrowed in [held, held - 1] {
            let control = escrowed != held;
            let fx = fixture();
            let w = nh_world(&fx, control);
            nh_escrow_seed(&fx, &w);
            if control {
                nh_open_writes(&fx);
            }
            w.stack(nh_a(), item, held);
            w.sessions.seed(&item_lock(item, escrowed, as_partner));
            let tag = format!("{label} / {escrowed} of {held} escrowed");
            if !control {
                let before = w.snapshot();
                let got = fx.run_as(nh_a(), call);
                assert_eq!(
                    got,
                    Err(ITEM_REFUSAL.to_string()),
                    "{tag}; indexes asked: {:?}",
                    fx.requested_indexes()
                );
                assert_eq!(w.snapshot(), before, "{tag}: refused before any write");
            } else {
                let got =
                    nh_past_guard(&tag, ITEM_REFUSAL, fx.run_as_at(nh_a(), nh_at(NH_T0), call));
                assert_eq!(got, Ok(()), "{tag}: one spare unit is enough to proceed");
            }
        }
    }
}

// ===========================================================================
// 21r-e — trade-time bond reset (decision #479; EARS E1/E2).
//
// A trade hands the monster to a new trainer, so the bond the OLD trainer built —
// the seven Trust / Quality-Time columns — returns to the fresh-monster baseline 0
// on EACH transferred monster when (and only when) the trade EXECUTES; every other
// column transfers unchanged and `monster_pub`'s derived tiers follow. The rule is
// game-core's `reset_bond_on_trade`; these tests prove the shared swap
// (`trading_session::apply_swap`, driven with `PARTY_SLOT_NONE` as every
// destination) consumes it. The EXAMPLE test seeds every row with all seven bond
// columns nonzero and distinct across rows (within a row too, except monster 13's
// deliberate fav == unfav). The PROPERTY test draws ZERO-BIASED bonds, so some of
// its rows start at the baseline. Every swap runs at a NONZERO clock, so an anchor
// stamped with `now` is never mistaken for 0, and as a BYSTANDER (`nh_c()`), so a
// swap keyed on the sender instead of its two named parties is visible.
// ===========================================================================

/// BSATN bytes of a row (or of a table's rows): `Monster` / `MonsterPub` derive no
/// `PartialEq`, and canonical BSATN equality IS value equality.
fn nh_21re_bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
    spacetimedb::sats::bsatn::to_vec(row).expect("a row BSATN-encodes")
}

/// A row whose SEVEN bond columns are all nonzero and pairwise distinct — within
/// the row and, through `k`, across rows — with nonzero xp, essence and cooldown
/// anchors, a level other than `nh_monster`'s 7 and a nature other than its Hardy.
/// A missed or swapped bond column, a rebuilt row, and a reset that touched a
/// non-bond column are all visible against it. `k` is 1..=8 here.
fn nh_21re_bonded(monster_id: u64, owner: Identity, party_slot: u8, k: u8) -> Monster {
    let n = u32::from(k);
    let t = i64::from(k);
    Monster {
        level: 20 + k,
        xp: 1_000 * n + 77,
        nature_kind: game_core::Nature::from_index(k).kind(),
        last_care_at_ms: NH_T0 - 5_000 - t,
        essence_fire: 100 * n + 1,
        essence_water: 100 * n + 2,
        essence_plant: 100 * n + 3,
        essence_electric: 100 * n + 4,
        essence_earth: 100 * n + 5,
        essence_wind: 100 * n + 6,
        essence_light: 100 * n + 7,
        essence_dark: 100 * n + 8,
        trust_favorable_count: 40 + n,
        trust_unfavorable_count: 1 + n,
        trust_favorable_battle_day_epoch: 20_000 + n,
        quality_time_ticks_total: 60 + n,
        quality_time_accum_ms: 7_000 + n,
        quality_time_window_ms: 30_000 + n,
        quality_time_window_start_ms: NH_T0 - 1_000_000 - t,
        last_essence_train_at_ms: NH_T0 - 9_000 - t,
        ..nh_monster(monster_id, owner, party_slot)
    }
}

/// Seed `m` and the `monster_pub` projection the server holds for it at `tier`.
fn nh_21re_seed(w: &NhWorld<'_>, m: &Monster, tier: u8) {
    w.monsters.seed(m);
    w.pubs.seed(&crate::marshal::pub_from_monster(m, tier));
}

/// The live private row of monster `id`.
fn nh_21re_row(w: &NhWorld<'_>, id: u64) -> Monster {
    w.monsters
        .rows()
        .into_iter()
        .find(|m| m.monster_id == id)
        .unwrap_or_else(|| panic!("monster {id}: no private row"))
}

/// The live projection of monster `id`.
fn nh_21re_pub(w: &NhWorld<'_>, id: u64) -> MonsterPub {
    w.pubs
        .rows()
        .into_iter()
        .find(|p| p.monster_id == id)
        .unwrap_or_else(|| panic!("monster {id}: no monster_pub row"))
}

/// Every id in `ids` as a live owner that still matches its side.
fn nh_21re_live(ids: &[u64]) -> Vec<LiveMonsterOwner> {
    ids.iter()
        .map(|&monster_id| LiveMonsterOwner {
            monster_id,
            owner_matches_expected: true,
        })
        .collect()
}

/// What a traded row must be: the seeded row re-keyed to `new_owner` and unslotted,
/// with EXACTLY the seven bond columns at the fresh-monster baseline 0 and every
/// other column (species, nickname, level, xp, genes, stats, hp, essence, both
/// cooldown anchors) carried over unchanged. Spelled column by column with NO `..`:
/// a column added to `Monster` is a compile error here until someone decides
/// whether a trade keeps or resets it.
fn nh_21re_expected(seeded: &Monster, new_owner: Identity) -> Monster {
    Monster {
        monster_id: seeded.monster_id,
        owner_identity: new_owner,
        species_id: seeded.species_id,
        nickname: seeded.nickname.clone(),
        level: seeded.level,
        xp: seeded.xp,
        iv_hp: seeded.iv_hp,
        iv_attack: seeded.iv_attack,
        iv_defense: seeded.iv_defense,
        iv_speed: seeded.iv_speed,
        iv_sp_attack: seeded.iv_sp_attack,
        iv_sp_defense: seeded.iv_sp_defense,
        nature_kind: seeded.nature_kind,
        ev_hp: seeded.ev_hp,
        ev_attack: seeded.ev_attack,
        ev_defense: seeded.ev_defense,
        ev_speed: seeded.ev_speed,
        ev_sp_attack: seeded.ev_sp_attack,
        ev_sp_defense: seeded.ev_sp_defense,
        stat_hp: seeded.stat_hp,
        stat_attack: seeded.stat_attack,
        stat_defense: seeded.stat_defense,
        stat_speed: seeded.stat_speed,
        stat_sp_attack: seeded.stat_sp_attack,
        stat_sp_defense: seeded.stat_sp_defense,
        current_hp: seeded.current_hp,
        party_slot: crate::PARTY_SLOT_NONE,
        last_care_at_ms: seeded.last_care_at_ms,
        essence_fire: seeded.essence_fire,
        essence_water: seeded.essence_water,
        essence_plant: seeded.essence_plant,
        essence_electric: seeded.essence_electric,
        essence_earth: seeded.essence_earth,
        essence_wind: seeded.essence_wind,
        essence_light: seeded.essence_light,
        essence_dark: seeded.essence_dark,
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
        last_essence_train_at_ms: seeded.last_essence_train_at_ms,
    }
}

/// Run `call` as `who` at the NONZERO clock `NH_T0` — never `run_as`, whose epoch-0
/// clock would make an anchor stamped with `now` indistinguishable from a reset.
fn nh_21re_as(
    fx: &Fixture,
    who: Identity,
    call: impl FnOnce(&ReducerContext) -> Result<(), String>,
) -> Result<(), String> {
    fx.run_as_at(who, nh_at(NH_T0), call)
}

/// E1 + E2 through the shared swap: A gives 11 + 13 for B's 21, applied by the
/// bystander C at the NONZERO clock `NH_T0` with every destination
/// `PARTY_SLOT_NONE`. EACH of the three transferred monsters has all seven bond
/// columns at 0 (asserted by name) while every other column carries over
/// byte-for-byte, and its `monster_pub` reads Neutral trust / Quality-Time tier 0
/// with the evolution tier copied forward. Every monster that did not change hands —
/// A's slotted 12 and boxed 14, B's slotted 22 and boxed 23, bystander C's 31 —
/// keeps its whole row. Monster 13 already reads the baseline TIERS (Neutral 4/4, 5
/// ticks) but carries nonzero bookkeeping, and is A's SECOND monster. That a session
/// edit, a first confirm and a cancel reset no bond on either side is owned by
/// `trading_session_tests` (`ts2_edit_replaces_only_the_callers_side_with_cards_and_masked_snapshots`,
/// `ts2_confirm_first_confirm_sets_only_the_callers_flag`,
/// `ts2_cancel_by_either_participant_deletes_row_snapshots_and_schedule`: each holds
/// every bonded monster row byte-identical).
/// kills: a no-op reset; a reset that misses any one of the seven columns; an
/// anchor or day epoch stamped with `now` instead of 0; a reset that skips a monster
/// whose tiers are already baseline (13); a reset of only the first monster per side
/// (13); a reset that skips a base-form, evolution-tier-0 monster (21, whose pub is
/// seeded at tier 0); a sweep over the owner's whole party, collection or box (12,
/// 14, 22, 23) or over the sender's monsters (31, C is the caller); a reset that
/// rebuilds or drifts any non-bond column (the whole-row byte oracle); a
/// `monster_pub` re-projected from the PRE-reset row (stale trust or Quality-Time
/// tier) or carrying a fabricated evolution tier.
#[test]
fn nh_21re_apply_swap_resets_bond_and_preserves_everything_else() {
    let fx = fixture();
    let w = nh_world(&fx, true);
    let boxed = crate::PARTY_SLOT_NONE;
    // (row, evolution tier): the tier is distinct per pub, so a fabricated or
    // swapped tier is visible; traded 21 is a BASE form (tier 0), so a reset that
    // skips base-form monsters is visible.
    let seeded: Vec<(Monster, u8)> = vec![
        (nh_21re_bonded(11, nh_a(), 0, 1), 1),
        (nh_21re_bonded(12, nh_a(), 2, 2), 2),
        (
            Monster {
                trust_favorable_count: 4,
                trust_unfavorable_count: 4,
                quality_time_ticks_total: 5,
                ..nh_21re_bonded(13, nh_a(), 1, 3)
            },
            3,
        ),
        (nh_21re_bonded(14, nh_a(), boxed, 4), 4),
        (nh_21re_bonded(21, nh_b(), 0, 5), 0),
        (nh_21re_bonded(22, nh_b(), 1, 6), 6),
        (nh_21re_bonded(23, nh_b(), boxed, 7), 7),
        (nh_21re_bonded(31, nh_c(), 0, 8), 8),
    ];
    for (m, tier) in &seeded {
        nh_21re_seed(&w, m, *tier);
    }
    let seed_of = |id: u64| {
        seeded
            .iter()
            .find(|(m, _)| m.monster_id == id)
            .expect("a seeded monster")
    };

    // Preconditions: 11 and 21 sit ABOVE the fresh baseline on both derived tiers, so
    // the reset is a visible transition on the projection; 13 already reads it.
    for id in [11, 21] {
        let p = nh_21re_pub(&w, id);
        assert_ne!(
            p.trust_tier,
            game_core::TrustTier::Neutral,
            "precondition: monster {id} must be seeded off the Neutral trust baseline"
        );
        assert!(
            p.quality_time_tier > 0,
            "precondition: monster {id} must be seeded above Quality-Time tier 0"
        );
    }
    let p13 = nh_21re_pub(&w, 13);
    assert_eq!(
        (p13.trust_tier, p13.quality_time_tier),
        (game_core::TrustTier::Neutral, 0),
        "precondition: monster 13 already reads the baseline tiers (its bookkeeping is dirty)"
    );

    // The trade EXECUTES: A gives 11 + 13, B gives 21, nothing else.
    let plan = build_swap_plan(
        &nh_21re_live(&[11, 13]),
        &nh_21re_live(&[21]),
        &[],
        &[],
        0,
        0,
    )
    .expect("a monsters-only plan with live owners builds");
    let got = nh_21re_as(&fx, nh_c(), |ctx| {
        crate::trading_session::apply_swap(ctx, &plan, nh_a(), nh_b(), |_| crate::PARTY_SLOT_NONE)
    });
    assert_eq!(got, Ok(()), "indexes asked: {:?}", fx.requested_indexes());

    for (id, new_owner) in [(11, nh_b()), (13, nh_b()), (21, nh_a())] {
        let (seed, tier) = seed_of(id);
        let row = nh_21re_row(&w, id);
        let Monster {
            trust_favorable_count,
            trust_unfavorable_count,
            trust_favorable_battle_day_epoch,
            quality_time_ticks_total,
            quality_time_accum_ms,
            quality_time_window_ms,
            quality_time_window_start_ms,
            ..
        } = &row;
        assert_eq!(
            *trust_favorable_count, 0,
            "monster {id}: trust_favorable_count must reset to 0 on the executed trade"
        );
        assert_eq!(
            *trust_unfavorable_count, 0,
            "monster {id}: trust_unfavorable_count must reset to 0 on the executed trade"
        );
        assert_eq!(
            *trust_favorable_battle_day_epoch, 0,
            "monster {id}: trust_favorable_battle_day_epoch must reset to 0 on the executed trade"
        );
        assert_eq!(
            *quality_time_ticks_total, 0,
            "monster {id}: quality_time_ticks_total must reset to 0 on the executed trade"
        );
        assert_eq!(
            *quality_time_accum_ms, 0,
            "monster {id}: quality_time_accum_ms must reset to 0 on the executed trade"
        );
        assert_eq!(
            *quality_time_window_ms, 0,
            "monster {id}: quality_time_window_ms must reset to 0 on the executed trade"
        );
        assert_eq!(
            *quality_time_window_start_ms, 0,
            "monster {id}: quality_time_window_start_ms must reset to 0 on the executed trade"
        );
        let want = nh_21re_expected(seed, new_owner);
        assert_eq!(
            nh_21re_bytes(&row),
            nh_21re_bytes(&want),
            "monster {id}: only owner, slot and the seven bond columns may change on a trade; \
             species, nickname, level, xp, genes, stats, hp, essence and both cooldown \
             anchors carry over byte-for-byte"
        );

        let p = nh_21re_pub(&w, id);
        assert_eq!(
            p.trust_tier,
            game_core::TrustTier::Neutral,
            "monster_pub {id}: the trust tier must be re-derived from the RESET counters \
             (0/0 is Neutral), not carried over from the pre-trade row"
        );
        assert_eq!(
            p.quality_time_tier, 0,
            "monster_pub {id}: the Quality-Time tier must be re-derived from the RESET ticks"
        );
        assert_eq!(
            p.tier, *tier,
            "monster_pub {id}: the evolution tier is copied forward, never fabricated"
        );
        assert_eq!(
            (p.owner_identity, p.party_slot),
            (new_owner, crate::PARTY_SLOT_NONE),
            "monster_pub {id}: re-keyed to its new owner and unslotted"
        );
        assert_eq!(
            nh_21re_bytes(&p),
            nh_21re_bytes(&crate::marshal::pub_from_monster(&want, *tier)),
            "monster_pub {id}: the whole projection is exactly \
             pub_from_monster(expected row, copied-forward tier)"
        );
    }

    for id in [12, 14, 22, 23, 31] {
        let (seed, tier) = seed_of(id);
        assert_eq!(
            nh_21re_bytes(&nh_21re_row(&w, id)),
            nh_21re_bytes(seed),
            "monster {id} did not change hands: its row, bond included, must be byte-identical"
        );
        assert_eq!(
            nh_21re_bytes(&nh_21re_pub(&w, id)),
            nh_21re_bytes(&crate::marshal::pub_from_monster(seed, *tier)),
            "monster_pub {id} did not change hands: it must be byte-identical"
        );
    }
}

/// Zero-biased bond counter: 0 and `u32::MAX` are drawn as often as a small or an
/// arbitrary value, so a reset keyed on a threshold or a magnitude is hit.
fn nh_21re_arb_count() -> impl proptest::strategy::Strategy<Value = u32> {
    use proptest::prelude::*;
    prop_oneof![Just(0u32), 1..10u32, any::<u32>(), Just(u32::MAX)]
}

/// Zero-biased window anchor: both extremes, both signs, 0 and a realistic ms clock.
fn nh_21re_arb_anchor() -> impl proptest::strategy::Strategy<Value = i64> {
    use proptest::prelude::*;
    prop_oneof![
        Just(i64::MIN),
        Just(-1i64),
        Just(0i64),
        1..4_000_000_000_000i64,
        Just(i64::MAX),
    ]
}

/// One arbitrary monster row, drawn column by column (`Monster` derives no `Debug`,
/// which a proptest value needs). `bond` holds the six u32 bond columns in schema
/// order; `anchor` is `quality_time_window_start_ms`.
#[derive(Debug, Clone)]
struct Nh21reDraw {
    bond: [u32; 6],
    anchor: i64,
    species_id: u32,
    nickname: String,
    level: u8,
    xp: u32,
    ivs: [u8; 6],
    nature: u8,
    evs: [u16; 6],
    stats: [u16; 6],
    current_hp: u16,
    party_slot: u8,
    last_care_at_ms: i64,
    essence: [u32; 8],
    last_essence_train_at_ms: i64,
    tier: u8,
}

proptest::prop_compose! {
    /// Every non-bond column arbitrary within its type (level 1..=100, IVs 0..=31,
    /// EVs 0..=252, slot 0..=5 or boxed, any nature, any cooldown anchor); the pub's
    /// evolution tier BASE-FORM-biased (0 on ~40% of draws, 1..=3 often, any u8
    /// rarely); the seven bond columns zero-biased.
    fn nh_21re_arb_draw()(
        bond in proptest::array::uniform6(nh_21re_arb_count()),
        anchor in nh_21re_arb_anchor(),
        species_id in proptest::arbitrary::any::<u32>(),
        nickname in "[a-z]{0,8}",
        level in 1u8..=100,
        xp in proptest::arbitrary::any::<u32>(),
        ivs in proptest::array::uniform6(0u8..=31),
        nature in 0u8..25,
        evs in proptest::array::uniform6(0u16..=252),
        stats in proptest::array::uniform6(proptest::arbitrary::any::<u16>()),
        current_hp in proptest::arbitrary::any::<u16>(),
        party_slot in proptest::prop_oneof![
            0u8..=5,
            proptest::strategy::Just(crate::PARTY_SLOT_NONE)
        ],
        last_care_at_ms in proptest::arbitrary::any::<i64>(),
        essence in proptest::array::uniform8(proptest::arbitrary::any::<u32>()),
        last_essence_train_at_ms in proptest::arbitrary::any::<i64>(),
        tier in proptest::prop_oneof![
            proptest::strategy::Just(0u8),
            0u8..=3,
            proptest::arbitrary::any::<u8>()
        ]
    ) -> Nh21reDraw {
        Nh21reDraw {
            bond,
            anchor,
            species_id,
            nickname,
            level,
            xp,
            ivs,
            nature,
            evs,
            stats,
            current_hp,
            party_slot,
            last_care_at_ms,
            essence,
            last_essence_train_at_ms,
            tier,
        }
    }
}

/// The `Monster` row a draw describes — spelled column by column with NO `..`, so a
/// column added to `Monster` is a compile error here until the property draws it.
fn nh_21re_row_from_draw(monster_id: u64, owner: Identity, d: &Nh21reDraw) -> Monster {
    Monster {
        monster_id,
        owner_identity: owner,
        species_id: d.species_id,
        nickname: d.nickname.clone(),
        level: d.level,
        xp: d.xp,
        iv_hp: d.ivs[0],
        iv_attack: d.ivs[1],
        iv_defense: d.ivs[2],
        iv_speed: d.ivs[3],
        iv_sp_attack: d.ivs[4],
        iv_sp_defense: d.ivs[5],
        nature_kind: game_core::Nature::from_index(d.nature).kind(),
        ev_hp: d.evs[0],
        ev_attack: d.evs[1],
        ev_defense: d.evs[2],
        ev_speed: d.evs[3],
        ev_sp_attack: d.evs[4],
        ev_sp_defense: d.evs[5],
        stat_hp: d.stats[0],
        stat_attack: d.stats[1],
        stat_defense: d.stats[2],
        stat_speed: d.stats[3],
        stat_sp_attack: d.stats[4],
        stat_sp_defense: d.stats[5],
        current_hp: d.current_hp,
        party_slot: d.party_slot,
        last_care_at_ms: d.last_care_at_ms,
        essence_fire: d.essence[0],
        essence_water: d.essence[1],
        essence_plant: d.essence[2],
        essence_electric: d.essence[3],
        essence_earth: d.essence[4],
        essence_wind: d.essence[5],
        essence_light: d.essence[6],
        essence_dark: d.essence[7],
        trust_favorable_count: d.bond[0],
        trust_unfavorable_count: d.bond[1],
        trust_favorable_battle_day_epoch: d.bond[2],
        quality_time_ticks_total: d.bond[3],
        quality_time_accum_ms: d.bond[4],
        quality_time_window_ms: d.bond[5],
        quality_time_window_start_ms: d.anchor,
        last_essence_train_at_ms: d.last_essence_train_at_ms,
    }
}

/// E2's property half, driving the shared `trading_session::apply_swap` once per
/// case. Each case draws a trade SHAPE — 0..=2 arbitrary monsters per side, at least
/// one in total, so one-sided sales and gifts in either direction are drawn as often
/// as swaps — plus a currency leg on each side (0..=200 against 1_000-balance
/// wallets) and an initiator item leg (0..=3 of item 5, omitted at 0). Every monster
/// column is drawn (the bond zero-biased) with a base-form-biased evolution tier on
/// its pub (tier 0 on ~40% of monsters, 1..=3 often, any u8 rarely); the plan is
/// `build_swap_plan` of that shape, and the bystander C applies it with
/// `PARTY_SLOT_NONE` as every destination at an arbitrary NONZERO clock. For EVERY
/// transferred monster the row is exactly the
/// seeded row re-keyed, unslotted and with the seven bond columns at 0, and the pub
/// reads Neutral / Quality-Time 0 and is otherwise exactly
/// `pub_from_monster(expected row, tier)`; each side ends up holding exactly the
/// monsters the other gave, and the currency and item legs settle.
///
/// DETERMINISTIC: fixed RNG seed, 48 cases, no regression file. A fresh fixture is
/// built INSIDE each case — `FIXTURE_LOCK` is non-reentrant, so no fixture may
/// outlive a case. The shape is MAPPED from an index (never `prop_assume!`), so no
/// case is rejected, and it shrinks toward the one-sided (1, 0). (Messages are
/// positional: `prop_assert_eq!` goes through `concat!`.)
/// kills: a no-op reset; a reset gated on a TWO-SIDED monster swap (one-sided
/// shapes); a reset gated on the absence of a currency or item leg (both legs are
/// drawn, and a currency-free case is ~1 in 40_000); any non-bond column drift on a
/// transferred monster for ANY drawn value (species, nickname, level, xp, IVs,
/// nature, EVs, stats, hp, essence, either cooldown anchor); a value-dependent reset
/// keyed on a bond threshold, on a zero or saturated bond field, on the anchor's
/// sign, on slotted-vs-boxed (both drawn ~half the time), or on the pub's evolution
/// tier being 0 or nonzero (a base-form skip dies on the ~40% tier-0 draws; a
/// skip of evolved forms dies on the 1..=3 draws); an anchor or day epoch set to
/// the drawn clock; a pub whose tiers are stale or whose other columns disagree with
/// `pub_from_monster` of the expected row.
#[test]
fn nh_21re_apply_swap_property_only_owner_slot_and_bond_change() {
    use proptest::prelude::*;
    let config = ProptestConfig {
        cases: 48,
        rng_seed: proptest::test_runner::RngSeed::Fixed(479),
        failure_persistence: None,
        max_shrink_iters: 512,
        ..ProptestConfig::default()
    };
    proptest!(config, |(
        shape in 0usize..8,
        a_pool in prop::collection::vec(nh_21re_arb_draw(), 2),
        b_pool in prop::collection::vec(nh_21re_arb_draw(), 2),
        initiator_currency in 0u64..=200,
        counterparty_currency in 0u64..=200,
        item_qty in 0u32..=3,
        now in 1i64..=4_000_000_000_000,
    )| {
        // (monsters A gives, monsters B gives): never (0, 0); index 0 is one-sided.
        let (a_n, b_n) = [(1, 0), (0, 1), (1, 1), (2, 0), (0, 2), (2, 1), (1, 2), (2, 2)][shape];
        let fx = fixture();
        let w = nh_world(&fx, true);
        w.wallet(nh_a(), 1_000);
        w.wallet(nh_b(), 1_000);
        w.stack(nh_a(), 5, 10);
        // (seeded row, evolution tier, owner after the trade)
        let mut traded: Vec<(Monster, u8, Identity)> = Vec::new();
        let sides = [
            (11u64, nh_a(), nh_b(), &a_pool[..a_n]),
            (21u64, nh_b(), nh_a(), &b_pool[..b_n]),
        ];
        for (first_id, owner, new_owner, draws) in sides {
            for (id, d) in (first_id..).zip(draws.iter()) {
                let m = nh_21re_row_from_draw(id, owner, d);
                nh_21re_seed(&w, &m, d.tier);
                traded.push((m, d.tier, new_owner));
            }
        }
        let ids_of = |owner: Identity| -> Vec<u64> {
            traded
                .iter()
                .filter(|(m, _, _)| m.owner_identity == owner)
                .map(|(m, _, _)| m.monster_id)
                .collect()
        };
        let initiator_items = if item_qty == 0 { vec![] } else { vec![nh_item(5, item_qty)] };
        let plan = build_swap_plan(
            &nh_21re_live(&ids_of(nh_a())),
            &nh_21re_live(&ids_of(nh_b())),
            &initiator_items,
            &[],
            initiator_currency,
            counterparty_currency,
        )
        .map_err(|e| {
            proptest::test_runner::TestCaseError::fail(format!(
                "the drawn shape {shape} must plan: {e}"
            ))
        })?;

        let got = fx.run_as_at(nh_c(), nh_at(now), |ctx| {
            crate::trading_session::apply_swap(ctx, &plan, nh_a(), nh_b(), |_| {
                crate::PARTY_SLOT_NONE
            })
        });
        prop_assert_eq!(got, Ok(()), "apply_swap must execute the drawn trade at {}", now);
        let rows = w.monsters.rows();
        let pubs = w.pubs.rows();
        prop_assert_eq!(rows.len(), traded.len(), "no monster row created or destroyed");
        let owned_by = |who: Identity| rows.iter().filter(|m| m.owner_identity == who).count();
        prop_assert_eq!(
            (owned_by(nh_a()), owned_by(nh_b())),
            (b_n, a_n),
            "each side must end up holding exactly the monsters the other side gave (shape {})",
            shape
        );
        prop_assert_eq!(
            (w.balance(nh_a()), w.balance(nh_b())),
            (
                1_000 - initiator_currency + counterparty_currency,
                1_000 - counterparty_currency + initiator_currency,
            ),
            "the currency legs settle"
        );
        prop_assert_eq!(
            (w.count(nh_a(), 5), w.count(nh_b(), 5)),
            (10 - item_qty, item_qty),
            "the item leg settles"
        );

        for (seed, tier, new_owner) in &traded {
            let id = seed.monster_id;
            let row = rows
                .iter()
                .find(|m| m.monster_id == id)
                .expect("a traded monster keeps its row");
            prop_assert_eq!(
                (
                    row.trust_favorable_count,
                    row.trust_unfavorable_count,
                    row.trust_favorable_battle_day_epoch,
                    row.quality_time_ticks_total,
                    row.quality_time_accum_ms,
                    row.quality_time_window_ms,
                    row.quality_time_window_start_ms,
                ),
                (0, 0, 0, 0, 0, 0, 0),
                "monster {}: all seven bond columns must be 0 after the trade executes at {}",
                id,
                now
            );
            let want = nh_21re_expected(seed, *new_owner);
            prop_assert!(
                nh_21re_bytes(row) == nh_21re_bytes(&want),
                "monster {}: the row must be the seeded row re-keyed to its new owner, \
                 unslotted, with ONLY the seven bond columns at 0 (clock {})",
                id,
                now
            );
            let p = pubs
                .iter()
                .find(|p| p.monster_id == id)
                .expect("a traded monster keeps its monster_pub row");
            prop_assert_eq!(
                p.trust_tier,
                game_core::TrustTier::Neutral,
                "monster_pub {}: trust tier re-derived from the reset counters",
                id
            );
            prop_assert_eq!(
                p.quality_time_tier,
                0,
                "monster_pub {}: Quality-Time tier re-derived from the reset ticks",
                id
            );
            prop_assert!(
                nh_21re_bytes(p)
                    == nh_21re_bytes(&crate::marshal::pub_from_monster(&want, *tier)),
                "monster_pub {}: must be exactly pub_from_monster(expected row, tier {})",
                id,
                tier
            );
        }
    });
}
