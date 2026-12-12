//! Ranked-ladder rules: the rating update and the ladder order.
//!
//! The rating update is a pure, deterministic
//! integer linear approximation of Elo. No floats (determinism),
//! no ambient entropy, no clock — identical inputs always yield identical
//! deltas (RL-12). `compute_rating_update` is the SSOT for applying a delta
//! to a winner/loser rating pair; the server shell never does rating
//! arithmetic (functional-core discipline).
//!
//! The ladder order (`ladder_order`) and the leaderboard's size
//! (`LEADERBOARD_TOP_K`) are the one rule the server's membership table and
//! the client's board both rank by.

use core::cmp::Ordering;

/// Starting rating for every new profile (RL-4). The SSOT: the server's
/// `get_or_init_profile` seeds from this constant, never the bare literal.
pub const INITIAL_RATING: i32 = 1000;

/// Elo K-factor. Private by design: tuning it is,
/// and exposing it would invite callers to couple to `K / 2`
/// instead of to the function contracts. Equal ratings swing `K / 2`; the
/// delta is always within `[1, K - 1]`.
const K: i32 = 32;

/// Rating-difference units per point of delta in the linear approximation.
/// Private for the same reason as `K`.
const ELO_DIVISOR: i32 = 25;

/// Rating delta awarded to the winner and taken from the loser (RL-3).
///
/// Linear integer approximation of the Elo expected-score curve:
/// `raw = K/2 - (winner - loser).div_euclid(ELO_DIVISOR)`, clamped to
/// `[1, K - 1]`. `div_euclid` (never truncating `/`) keeps the rounding
/// direction consistent across negative diffs — truncating division would
/// break the upset/mirror asymmetry by one unit around odd sub-divisor
/// diffs (e.g. diff = -13 must yield 17, not 16).
///
/// Computed internally in `i64`: the subtraction of two i32-ranged values
/// cannot overflow there, killing the `i32` subtraction-overflow class.
#[must_use]
pub fn apply_elo(winner_rating: i32, loser_rating: i32) -> i32 {
    let raw = i64::from(K) / 2
        - (i64::from(winner_rating) - i64::from(loser_rating)).div_euclid(i64::from(ELO_DIVISOR));
    // Delta is clamped to [1, K-1] = [1, 31], so the value provably fits in
    // i32 — the cast back is lossless by construction.
    #[allow(clippy::cast_possible_truncation)]
    {
        raw.clamp(1, i64::from(K) - 1) as i32
    }
}

/// Apply the Elo delta to both sides: `(winner + delta, loser - delta)`.
///
/// The SSOT for applying a delta: one `apply_elo` call, applied with
/// opposite signs, so the update is zero-sum on the practical domain
/// (|rating| well below the i32 extremes). Saturating arithmetic at the i32
/// extremes is the documented tolerated boundary: the pinned
/// side stops moving while the other still moves, intentionally violating
/// conservation there — reaching that boundary would take on the order of
/// 69 million consecutive decided games, so it is tolerated as unreachable
/// and pinned by boundary spot tests to keep the semantics deliberate.
#[must_use]
pub fn compute_rating_update(winner_rating: i32, loser_rating: i32) -> (i32, i32) {
    let d = apply_elo(winner_rating, loser_rating);
    (
        winner_rating.saturating_add(d),
        loser_rating.saturating_sub(d),
    )
}

/// How many profiles the leaderboard holds: the server's `leaderboard_top`
/// membership and the rows the client's board ranks.
pub const LEADERBOARD_TOP_K: usize = 100;

/// A row the ladder ranks: a server `profile` row, or the client's copy of one.
pub trait LadderEntry {
    /// Breaks a full tie on rating and name. Two rows of one ladder never
    /// share an identity (it is the profile's primary key), which makes the
    /// order total.
    type Identity: Ord;
    fn rating(&self) -> i32;
    fn name(&self) -> &str;
    fn identity(&self) -> &Self::Identity;
}

/// The ladder order: `Less` when `a` ranks above `b`. Rating descending, then
/// name ascending, then identity ascending.
///
/// Names compare by UTF-16 code units, the order of JavaScript's `<`. Rust's
/// string order (UTF-8 bytes) disagrees for a supplementary-plane letter
/// against one in U+E000..U+FFFF, and a player may choose either.
#[must_use]
pub fn ladder_order<E: LadderEntry>(a: &E, b: &E) -> Ordering {
    b.rating()
        .cmp(&a.rating())
        .then_with(|| a.name().encode_utf16().cmp(b.name().encode_utf16()))
        .then_with(|| a.identity().cmp(b.identity()))
}

/// The first `k` of `entries` in ladder order, rank 1 first. Average O(n): a
/// selection partitions out the first `k`, and only those are sorted.
#[must_use]
pub fn ladder_top<E: LadderEntry>(mut entries: Vec<E>, k: usize) -> Vec<E> {
    if entries.len() > k {
        entries.select_nth_unstable_by(k, ladder_order);
        entries.truncate(k);
    }
    entries.sort_unstable_by(ladder_order);
    entries
}

// ===========================================================================
// Unit + property tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::{apply_elo, compute_rating_update, INITIAL_RATING};
    use super::{ladder_order, ladder_top, LadderEntry, LEADERBOARD_TOP_K};
    use core::cmp::{Ordering, Reverse};
    use proptest::prelude::*;

    // -----------------------------------------------------------------------
    // INITIAL_RATING == 1000
    //
    // Kills: an impl that seeds with a different starting value (e.g. 1200 or 0).
    // SSOT pin: get_or_init_profile must read this constant, never the literal 1000.
    // -----------------------------------------------------------------------

    /// INITIAL_RATING const must equal exactly 1000.
    ///
    /// Kills: any impl that changes the constant value, or that defines it as
    /// a different type (the spec requires i32 to match the `rating: i32` column).
    #[test]
    fn initial_rating_is_1000() {
        assert_eq!(
            INITIAL_RATING, 1000_i32,
            "INITIAL_RATING must be 1000 (RL-4 SSOT)"
        );
    }

    // -----------------------------------------------------------------------
    // spot-value pins (kill arithmetic / boundary mutants)
    //
    // Equal ratings → K/2 = 16.
    // Upset (winner rated below loser by 100) → 20 (strictly more than mirror).
    // Mirror (winner rated above loser by 100) → 12.
    // div_euclid pin at diff = −13 / +13 (truncating `/` would give 16/16, not 17/16).
    // Exact boundary (raw == bound, clamp is no-op): diff = +375 → 1, diff = −375 → 31.
    // Clamped beyond boundary (raw changes value): diff = +400 → 1, diff = −400 → 31.
    // -----------------------------------------------------------------------

    /// equal ratings (1000 vs 1000) yield delta = K/2 = 16.
    ///
    /// Kills: an impl using integer division K/2 that rounds wrong, or that
    /// uses a different K value (e.g. K=30 would give 15).
    #[test]
    fn equal_ratings_yield_half_k() {
        assert_eq!(
            apply_elo(1000, 1000),
            16,
            "apply_elo(1000, 1000) must be 16 (K/2; equal ratings → exact midpoint)"
        );
    }

    /// upset — winner (1000) below loser (1100) → delta = 20.
    ///
    /// Kills: an impl that gives the same delta for upset and mirror (broken
    /// symmetry), or one that uses truncating `/` instead of `div_euclid`
    /// (which would give 16 here rather than 20 at diff = −100 = −4×25).
    #[test]
    fn upset_winner_below_loser_by_100() {
        assert_eq!(
            apply_elo(1000, 1100),
            20,
            "apply_elo(1000, 1100) must be 20 (upset: winner rated 100 below loser; \
             raw = 16 − (−100)/25 = 16 − (−4) = 20)"
        );
    }

    /// mirror of the upset — winner (1100) above loser (1000) → delta = 12.
    ///
    /// Kills: an impl where apply_elo(1100,1000) == apply_elo(1000,1100) = 20,
    /// meaning favoritism is absent (wrong symmetry-breaking).
    #[test]
    fn favored_winner_above_loser_by_100() {
        assert_eq!(
            apply_elo(1100, 1000),
            12,
            "apply_elo(1100, 1000) must be 12 (mirror of upset: winner 100 above loser; \
             raw = 16 − 100/25 = 16 − 4 = 12)"
        );
    }

    /// div_euclid floor pin at diff = −13 (winner rated 13 below loser).
    ///
    /// With div_euclid: (winner − loser) = −13; (−13).div_euclid(25) = −1
    /// (floors toward −∞), so raw = 16 − (−1) = 17.
    ///
    /// With truncating `/`: (−13) / 25 = 0 (rounds toward 0), so raw = 16 − 0 = 16.
    ///
    /// Kills: any impl using truncating `/` rather than `div_euclid` (gives 16, not 17).
    #[test]
    fn div_euclid_pin_winner_below_loser_by_13() {
        assert_eq!(
            apply_elo(1000, 1013),
            17,
            "apply_elo(1000, 1013) must be 17 (div_euclid pin: diff = −13, \
             div_euclid(25) = −1 not 0; truncating `/` gives 16 — KILLS truncating impl)"
        );
    }

    /// mirror of the div_euclid pin — diff = +13 → delta = 16.
    ///
    /// With div_euclid: 13.div_euclid(25) = 0, so raw = 16 − 0 = 16.
    /// Confirms asymmetry: apply_elo(1000,1013)=17 != apply_elo(1013,1000)=16.
    ///
    /// Kills: an impl that returns 17 for both directions (wrong; truncating gives
    /// 16/16, div_euclid gives 17/16 — the asymmetry is the spec).
    #[test]
    fn div_euclid_pin_winner_above_loser_by_13() {
        assert_eq!(
            apply_elo(1013, 1000),
            16,
            "apply_elo(1013, 1000) must be 16 (div_euclid pin mirror: diff = +13, \
             div_euclid(25) = 0; raw = 16 − 0 = 16)"
        );
    }

    /// exact boundary — diff = +375 → delta = 1 (raw equals lower bound, clamp is no-op).
    ///
    /// raw = K/2 − diff.div_euclid(ELO_DIVISOR)
    ///     = 16 − (375).div_euclid(25) = 16 − 15 = 1
    ///
    /// The clamp [1, 31] does NOT change the value here — raw is already 1.
    /// This is a boundary pin, not a clamp-activation test. The first diff where
    /// the clamp actually changes the value (raw 0 → clamped to 1) is diff = +400
    /// (tested by `clamp_lower_saturated_beyond_boundary`).
    ///
    /// Kills: an impl with a different divisor or K that produces a different value at
    /// diff = +375, or one that returns 0 (missing the raw==1 boundary).
    #[test]
    fn delta_boundary_exact_at_plus_375() {
        assert_eq!(
            apply_elo(1375, 1000),
            1,
            "apply_elo(1375, 1000) must be 1 (diff = +375, raw = 16 − 15 = 1; \
             clamp [1,31] is a no-op here — raw already equals the lower bound)"
        );
    }

    /// exact boundary — diff = −375 → delta = 31 (raw equals upper bound, clamp is no-op).
    ///
    /// raw = K/2 − (−375).div_euclid(25) = 16 − (−15) = 31
    ///
    /// The clamp [1, 31] does NOT change the value here — raw is already 31.
    /// The first diff where the clamp actually changes the value (raw 32 → clamped to 31)
    /// is diff = −400 (tested by `clamp_upper_saturated_beyond_boundary`).
    ///
    /// Kills: an impl where the upper bound fires at a different diff magnitude.
    #[test]
    fn delta_boundary_exact_at_minus_375() {
        assert_eq!(
            apply_elo(1000, 1375),
            31,
            "apply_elo(1000, 1375) must be 31 (diff = −375, raw = 16 − (−15) = 31; \
             clamp [1,31] is a no-op here — raw already equals the upper bound)"
        );
    }

    /// beyond clamp — diff = +400 → delta still 1 (saturated at lower bound).
    ///
    /// raw = 16 − 400/25 = 16 − 16 = 0, clamped up to 1.
    /// Confirms the clamp fires for values beyond the activation threshold.
    ///
    /// Kills: an impl that returns 0 (no lower-clamp), or that panics/wraps on large diffs.
    #[test]
    fn clamp_lower_saturated_beyond_boundary() {
        assert_eq!(
            apply_elo(1400, 1000),
            1,
            "apply_elo(1400, 1000) must be 1 (clamped; diff = +400, raw = 0 before clamp)"
        );
    }

    /// beyond clamp — diff = −400 → delta still 31 (saturated at upper bound).
    ///
    /// raw = 16 − (−400).div_euclid(25) = 16 − (−16) = 32, clamped down to 31.
    ///
    /// Kills: an impl that returns 32 (no upper-clamp), or 30 (wrong K−1 value).
    #[test]
    fn clamp_upper_saturated_beyond_boundary() {
        assert_eq!(
            apply_elo(1000, 1400),
            31,
            "apply_elo(1000, 1400) must be 31 (clamped; diff = −400, raw = 32 before clamp)"
        );
    }

    // -----------------------------------------------------------------------
    // compute_rating_update spot pins
    //
    // compute_rating_update(1000, 1000) == (1016, 984).
    // Boundary saturation pins:
    //   compute_rating_update(i32::MAX, 1000) == (i32::MAX, 999)
    //   compute_rating_update(1000, i32::MIN) == (1001, i32::MIN)
    //
    // Note: at the i32 extremes, conservation is intentionally violated
    // (winner's rating is pinned by saturating_add, loser still moves).
    // This is the documented tolerated boundary behavior.
    // -----------------------------------------------------------------------

    /// compute_rating_update(1000, 1000) == (1016, 984).
    ///
    /// apply_elo(1000, 1000) = 16; winner gains 16, loser loses 16.
    /// Sum = 1016 + 984 = 2000 = 1000 + 1000 (zero-sum in the practical domain).
    ///
    /// Kills: an impl where winner and loser both gain delta (wrong sign on loser),
    /// or where the tuple fields are swapped.
    #[test]
    fn compute_rating_update_equal_ratings() {
        assert_eq!(
            compute_rating_update(1000, 1000),
            (1016_i32, 984_i32),
            "compute_rating_update(1000, 1000) must be (1016, 984): \
             winner +16, loser −16 (RL-11)"
        );
    }

    /// compute_rating_update(i32::MAX, 1000) saturates winner.
    ///
    /// apply_elo(i32::MAX, 1000) ∈ [1,31]; winner.saturating_add(delta) = i32::MAX
    /// (already maxed). Loser goes to 1000 − delta ∈ [969, 999]; delta = 1 for
    /// extreme diff, so loser = 999.
    ///
    /// This is the DOCUMENTED TOLERATED BOUNDARY where conservation is violated:
    /// winner is pinned at i32::MAX while loser still moves.
    /// Asserted here to make the saturating semantics deliberate, not accidental.
    #[test]
    fn compute_rating_update_winner_at_i32_max_saturates() {
        let (new_w, new_l) = compute_rating_update(i32::MAX, 1000);
        // Winner: saturating_add — cannot exceed i32::MAX.
        assert_eq!(
            new_w,
            i32::MAX,
            "compute_rating_update(i32::MAX, 1000): winner must saturate at i32::MAX \
             (documented tolerated boundary — conservation intentionally violated)"
        );
        // Loser: i32::MAX vs 1000 → huge diff → apply_elo clamps to 1 → loser loses 1 → 999.
        assert_eq!(
            new_l, 999_i32,
            "compute_rating_update(i32::MAX, 1000): loser must be 999 \
             (apply_elo clamps to 1 at extreme diff; 1000 − 1 = 999)"
        );
    }

    /// compute_rating_update(1000, i32::MIN) saturates loser.
    ///
    /// apply_elo(1000, i32::MIN) → winner above loser by i32::MAX−999 (huge diff)
    /// → apply_elo clamps to 1 → winner = 1001, loser.saturating_sub(1) = i32::MIN
    /// (already at floor).
    ///
    /// Documented tolerated boundary: loser pinned at i32::MIN,
    /// conservation intentionally violated.
    #[test]
    fn compute_rating_update_loser_at_i32_min_saturates() {
        let (new_w, new_l) = compute_rating_update(1000, i32::MIN);
        // Winner: 1000 + 1 (clamped delta at extreme diff).
        assert_eq!(
            new_w, 1001_i32,
            "compute_rating_update(1000, i32::MIN): winner must be 1001 \
             (delta clamped to 1 at extreme diff; 1000 + 1 = 1001)"
        );
        // Loser: saturating_sub — cannot go below i32::MIN.
        assert_eq!(
            new_l,
            i32::MIN,
            "compute_rating_update(1000, i32::MIN): loser must saturate at i32::MIN \
             (documented tolerated boundary — conservation intentionally violated)"
        );
    }

    // -----------------------------------------------------------------------
    // RL-3/ property tests
    // -----------------------------------------------------------------------

    proptest! {
        /// RL-3 property: apply_elo is always in [1, 31] for any i32 × i32 input.
        ///
        /// No panic, no out-of-range result. Covers all i32 combinations (fast-check
        /// style via proptest arbitrary i32 × i32 range).
        ///
        /// Kills: an impl that can return 0, 32, or panic on extreme inputs (e.g.
        /// integer overflow when computing winner − loser as i32 without widening).
        #[test]
        fn prop_apply_elo_always_in_range(
            winner in i32::MIN..=i32::MAX,
            loser in i32::MIN..=i32::MAX,
        ) {
            let delta = apply_elo(winner, loser);
            prop_assert!(
                (1..=31).contains(&delta),
                "apply_elo({}, {}) = {} is outside [1, 31] — \
                 must always be clamped to [1, K-1]",
                winner, loser, delta
            );
        }

        /// determinism — apply_elo is referentially transparent.
        ///
        /// Identical inputs must yield identical outputs across repeated calls.
        /// Kills: any impl that draws from ambient entropy or wall-clock.
        #[test]
        fn prop_apply_elo_is_deterministic(
            winner in i32::MIN..=i32::MAX,
            loser in i32::MIN..=i32::MAX,
        ) {
            let a = apply_elo(winner, loser);
            let b = apply_elo(winner, loser);
            prop_assert_eq!(
                a,
                b,
                "apply_elo({}, {}) returned different values on repeated calls: \
                 {} vs {} — must be deterministic (no ambient entropy)",
                winner, loser, a, b
            );
        }

        /// RL-11 conservation on the practical domain: sum of ratings is invariant.
        ///
        /// For |rating| ≤ 1_000_000, compute_rating_update must be zero-sum:
        ///   (new_winner as i64) + (new_loser as i64) == (winner as i64) + (loser as i64).
        ///
        /// Computed in i64 to avoid overflow when summing two i32-range values.
        /// The practical domain bound (10^6) is far from i32::MAX (~2.1×10^9), so
        /// saturating_add/sub never activates and conservation holds exactly.
        ///
        /// Kills: an impl where winner and loser both gain delta (wrong sign),
        /// or where deltas differ (one side uses apply_elo(w,l), other uses apply_elo(l,w)).
        #[test]
        fn prop_conservation_on_practical_domain(
            winner in -1_000_000_i32..=1_000_000_i32,
            loser in -1_000_000_i32..=1_000_000_i32,
        ) {
            let (new_w, new_l) = compute_rating_update(winner, loser);
            let sum_before = (winner as i64) + (loser as i64);
            let sum_after = (new_w as i64) + (new_l as i64);
            prop_assert_eq!(
                sum_before,
                sum_after,
                "compute_rating_update({}, {}) is not zero-sum: \
                 before={}, after={} (new_w={}, new_l={}). \
                 Must be: winner gains exactly delta, loser loses exactly delta (RL-11)",
                winner, loser, sum_before, sum_after, new_w, new_l
            );
        }

        /// RL-3 monotonicity: as winner rating rises (loser fixed at 1000), delta is
        /// non-increasing; strictly decreasing across each 25-multiple boundary.
        ///
        /// Tests the unclamped region: winner in 626..=1374 (diff in −374..=+374, within
        /// clamp bounds), loser fixed at 1000. Incrementing winner by 1 never increases
        /// delta; incrementing by 25 (one full ELO_DIVISOR step) strictly decreases it.
        ///
        /// Kills: an impl using a wrong sign or addition instead of subtraction in the
        /// formula (would make delta increase as winner rises — backwards monotonicity).
        #[test]
        fn prop_monotone_delta_as_winner_rises(
            winner in 627_i32..=1373_i32,
        ) {
            let loser = 1000_i32;
            let delta_at = apply_elo(winner, loser);
            let delta_minus_one = apply_elo(winner - 1, loser);
            // Delta must be non-increasing as winner rises: delta_at <= delta at winner-1.
            prop_assert!(
                delta_at <= delta_minus_one,
                "apply_elo({}, {}) = {} > apply_elo({}, {}) = {} — \
                 delta must be non-increasing as winner rating rises (RL-3 monotonicity). \
                 Kills: sign-flip or addition-instead-of-subtraction in the formula.",
                winner, loser, delta_at, winner - 1, loser, delta_minus_one
            );
            // Across an ELO_DIVISOR boundary (25 steps), delta must strictly decrease.
            // Only check if winner-25 is also in the unclamped range.
            if winner >= 651 {
                let delta_minus_25 = apply_elo(winner - 25, loser);
                prop_assert!(
                    delta_at < delta_minus_25,
                    "apply_elo({}, {}) = {} is not strictly less than \
                     apply_elo({}, {}) = {} — across one ELO_DIVISOR step (25 units), \
                     delta must strictly decrease (RL-3 div_euclid floor monotonicity). \
                     Kills: off-by-one in the divisor or wrong rounding direction.",
                    winner, loser, delta_at, winner - 25, loser, delta_minus_25
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // The ladder order and the top-K window
    // -----------------------------------------------------------------------

    /// A ladder row; the identity type is a parameter so a test can pick one whose `Ord` is not
    /// its field's natural order.
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Row<I> {
        rating: i32,
        name: String,
        id: I,
    }

    impl<I: Ord> LadderEntry for Row<I> {
        type Identity = I;
        fn rating(&self) -> i32 {
            self.rating
        }
        fn name(&self) -> &str {
            &self.name
        }
        fn identity(&self) -> &I {
            &self.id
        }
    }

    fn row<I>(id: I, name: &str, rating: i32) -> Row<I> {
        Row {
            rating,
            name: name.to_owned(),
            id,
        }
    }

    fn ids<I: Clone>(rows: &[Row<I>]) -> Vec<I> {
        rows.iter().map(|r| r.id.clone()).collect()
    }

    /// The ladder key, written apart from `ladder_order`: rating descending, then the name's
    /// UTF-16 code units ascending, then the identity ascending.
    fn ladder_key<I: Clone>(r: &Row<I>) -> (Reverse<i32>, Vec<u16>, I) {
        (
            Reverse(r.rating),
            r.name.encode_utf16().collect(),
            r.id.clone(),
        )
    }

    /// A name made of the code point `lead` followed by "x".
    fn name_led_by(lead: u32) -> String {
        let c = char::from_u32(lead).expect("a scalar value");
        format!("{c}x")
    }

    /// Random ladder rows over a few ratings (with both i32 extremes), names drawn from ASCII,
    /// U+E000, U+FF21 and supplementary-plane letters, and four identities, so ties are common.
    fn ladder_row() -> impl Strategy<Value = Row<u8>> {
        let rating = prop_oneof![Just(i32::MIN), Just(i32::MAX), -2_i32..=2];
        let lead = prop::sample::select(vec![0x61_u32, 0x62, 0xE000, 0xFF21, 0x1D400, 0x10FFFF]);
        let name = prop::collection::vec(lead, 0..3).prop_map(|cs| {
            cs.into_iter()
                .map(|c| char::from_u32(c).expect("a scalar value"))
                .collect::<String>()
        });
        (rating, name, 0_u8..4).prop_map(|(rating, name, id)| Row { rating, name, id })
    }

    /// The board's window is 100 rows.
    ///
    /// kills: K = 99 or 101, or any other value.
    #[test]
    fn leaderboard_top_k_is_100_rb156_2() {
        assert_eq!(std::hint::black_box(LEADERBOARD_TOP_K), 100);
    }

    /// `ladder_order` ranks by rating descending, then name ascending, then identity ascending,
    /// returns `Equal` only for rows equal in all three, and swapping the arguments reverses it.
    ///
    /// kills: rating ascending; the name compared after the identity or descending; the
    /// identity ignored or descending; a case-folding or locale name compare; a comparator that
    /// is not antisymmetric.
    #[test]
    fn ladder_order_ranks_rating_then_name_then_identity_rb156_2() {
        let cases: [(Row<u8>, Row<u8>, Ordering, &str); 6] = [
            (
                row(1, "Zed", 1001),
                row(0, "Ann", 1000),
                Ordering::Less,
                "the higher rating first, whatever the name and identity",
            ),
            (
                row(9, "Ann", 1000),
                row(0, "Bob", 1000),
                Ordering::Less,
                "equal rating: the name decides before the identity",
            ),
            (
                row(0, "Ann", 1000),
                row(1, "Ann", 1000),
                Ordering::Less,
                "equal rating and name: the identity ascending",
            ),
            (
                row(5, "", 1000),
                row(0, "A", 1000),
                Ordering::Less,
                "the empty name before any other",
            ),
            (
                row(1, "Bob", 1000),
                row(0, "alice", 1000),
                Ordering::Less,
                "code units, case-sensitive: 'B' (0x42) before 'a' (0x61)",
            ),
            (
                row(3, "Ann", 1000),
                row(3, "Ann", 1000),
                Ordering::Equal,
                "equal in all three",
            ),
        ];
        for (a, b, want, label) in &cases {
            assert_eq!(ladder_order(a, b), *want, "{label}");
            assert_eq!(ladder_order(b, a), want.reverse(), "{label}, swapped");
        }
    }

    /// The i32 extremes order correctly against each other and against small ratings.
    ///
    /// kills: a comparison by subtracting ratings in i32 (it overflows: a panic in a debug build,
    /// a wrapped sign in a release build).
    #[test]
    fn ladder_order_orders_the_i32_extremes_rb156_2() {
        let max = row(0_u8, "a", i32::MAX);
        let min = row(1_u8, "a", i32::MIN);
        let neg_one = row(2_u8, "a", -1);
        let one = row(3_u8, "a", 1);
        assert_eq!(ladder_order(&max, &min), Ordering::Less, "MAX above MIN");
        assert_eq!(ladder_order(&min, &max), Ordering::Greater, "MIN below MAX");
        assert_eq!(ladder_order(&min, &one), Ordering::Greater, "MIN below 1");
        assert_eq!(
            ladder_order(&neg_one, &max),
            Ordering::Greater,
            "-1 below MAX"
        );
        assert_eq!(ladder_order(&max, &neg_one), Ordering::Less, "MAX above -1");
        assert_eq!(
            ids(&ladder_top(vec![min, neg_one, max, one], 4)),
            vec![0, 3, 2, 1],
            "MAX, 1, -1, MIN"
        );
    }

    /// `ladder_top` returns at most `k` rows in ladder order for input lengths 0, 1, k and k + 1,
    /// for k = 0 and for k above the length, whatever order the input arrives in. An empty name
    /// sorts before "Ann"; the two "Ann" rows at one rating are ordered by identity.
    ///
    /// kills: no truncation to `k`; a `len > k` guard written `>=` (len == k cut short); a panic
    /// at k = 0 or on an empty input; the rating sorted ascending; the name sorted descending or
    /// ignored; the identity tie-break missing (input order leaks through).
    #[test]
    fn ladder_top_lists_at_most_k_in_ladder_order_rb156_2() {
        let bob = || row(2_u8, "Bob", 1300);
        let empty = || row(5_u8, "", 1200);
        let ann1 = || row(1_u8, "Ann", 1200);
        let ann3 = || row(3_u8, "Ann", 1200);
        let zoe = || row(4_u8, "Zoe", -5);
        let all = || vec![zoe(), ann3(), bob(), empty(), ann1()];
        // Bob; at 1200 the empty name, then "Ann" (1 before 3); Zoe.
        let ladder = vec![2_u8, 5, 1, 3, 4];
        // A case: its label, the input rows, k, and the expected identities in order.
        type Case = (&'static str, Vec<Row<u8>>, usize, Vec<u8>);
        let cases: [Case; 9] = [
            ("no rows", vec![], 3, vec![]),
            ("one row", vec![zoe()], 3, vec![4]),
            (
                "len == k",
                vec![ann1(), empty(), bob()],
                3,
                ladder[..3].to_vec(),
            ),
            (
                "len == k + 1: the last one is cut",
                vec![ann3(), ann1(), empty(), bob()],
                3,
                ladder[..3].to_vec(),
            ),
            ("k = 0", all(), 0, vec![]),
            ("k = 0 over no rows", vec![], 0, vec![]),
            ("len == k, all five", all(), 5, ladder.clone()),
            ("len == k + 1, all five", all(), 4, ladder[..4].to_vec()),
            ("k above the length", all(), 10, ladder),
        ];
        for (label, input, k, want) in cases {
            assert_eq!(ids(&ladder_top(input, k)), want, "{label}");
        }
    }

    /// Names compare by UTF-16 code units: at one rating, a name led by U+1D400 (a surrogate
    /// pair from 0xD835) ranks before one led by U+FF21 (0xFF21), which UTF-8 byte order and
    /// code-point order both put first; "zz" (0x007A) ranks before both. The identities are
    /// chosen so neither identity order matches the expected one.
    ///
    /// kills: names compared as Rust strings (bytes) or by chars; the identity standing in for
    /// the name, ascending or descending.
    #[test]
    fn ladder_top_orders_names_by_utf16_code_units_rb156_2() {
        let supplementary = name_led_by(0x1D400);
        let fullwidth = name_led_by(0xFF21);
        assert!(
            fullwidth < supplementary,
            "fixture: byte order puts the U+FF21 name first"
        );
        assert!(
            fullwidth.chars().lt(supplementary.chars()),
            "fixture: code-point order puts the U+FF21 name first"
        );
        let input = vec![
            row(1_u8, &fullwidth, 900),
            row(5_u8, "zz", 900),
            row(9_u8, &supplementary, 900),
        ];
        assert_eq!(
            ladder_order(&input[2], &input[0]),
            Ordering::Less,
            "the U+1D400 name above the U+FF21 name"
        );
        assert_eq!(
            ids(&ladder_top(input, 3)),
            vec![5, 9, 1],
            "\"zz\", then the U+1D400 name, then the U+FF21 name"
        );
    }

    /// A full tie on rating and name is broken by the identity type's `Ord`: with
    /// `Reverse<u8>` identities the larger inner value ranks first, and k = 3 cuts the row
    /// that `Ord` puts last.
    ///
    /// kills: the tie left in input order; the identity compared descending; k cutting the
    /// first rather than the last.
    #[test]
    fn ladder_top_breaks_a_full_tie_by_the_identity_ord_rb156_2() {
        let input = || {
            vec![
                row(Reverse(1_u8), "Twin", 500),
                row(Reverse(9_u8), "Twin", 500),
                row(Reverse(5_u8), "Twin", 500),
                row(Reverse(7_u8), "Twin", 500),
            ]
        };
        assert_eq!(
            ids(&ladder_top(input(), 4)),
            vec![Reverse(9), Reverse(7), Reverse(5), Reverse(1)],
            "the four tied rows in the identity's Ord"
        );
        assert_eq!(
            ids(&ladder_top(input(), 3)),
            vec![Reverse(9), Reverse(7), Reverse(5)],
            "k = 3 cuts the row the Ord puts last"
        );
    }

    proptest! {
        /// For any rows and any k, `ladder_top` is the first k of the rows sorted by the
        /// independently written ladder key.
        ///
        /// kills: any order other than rating desc / UTF-16 name asc / identity asc; a wrong
        /// cut (k - 1, k + 1, none); rows dropped or duplicated.
        #[test]
        fn prop_ladder_top_is_the_first_k_by_the_ladder_key_rb156_2(
            rows in prop::collection::vec(ladder_row(), 0..24),
            k in 0_usize..30,
        ) {
            let mut want = rows.clone();
            want.sort_by_key(ladder_key);
            want.truncate(k);
            prop_assert_eq!(ladder_top(rows, k), want);
        }

        /// For any two rows, `ladder_order` agrees with the independently written ladder key.
        ///
        /// kills: any comparator that disagrees with the key on some pair, including one that
        /// is not antisymmetric or overflows at the i32 extremes.
        #[test]
        fn prop_ladder_order_matches_the_ladder_key_rb156_2(
            a in ladder_row(),
            b in ladder_row(),
        ) {
            prop_assert_eq!(ladder_order(&a, &b), ladder_key(&a).cmp(&ladder_key(&b)));
        }
    }
}
