//! Trade types shared between game-core (pure rules) and server-module (persistence).
//!
//! `MonsterCard` is the display-only snapshot stored in a trade session's offer: it mirrors
//! the public-projection field set of `MonsterPub` (no IVs/EVs/nature — hidden stats never leak).
//! `TradeItem` is one item line of an offer; `TradeError` is what the proposal, swap-plan and
//! headroom rules refuse with.
//!
//! `SpacetimeType` derives are cfg-gated: only `server-module` (which enables the
//! `spacetimedb` feature) serializes these for BSATN storage (same pattern as
//! `BattleState` in `combat/types.rs`).

/// Display-only monster snapshot stored inside a trade session's offer.
///
/// MUST NOT contain `iv_*`, `ev_*`, or `nature_kind` fields (the stakes:
/// opponent must be able to see the offered monster without receiving its hidden
/// genes). The authoritative swap re-reads the live `monster` row.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct MonsterCard {
    pub monster_id: u64,
    pub species_id: u32,
    pub nickname: String,
    pub level: u8,
    pub current_hp: u16,
    pub stat_hp: u16,
}

/// One (item_id, qty) line of a trade session's offer.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct TradeItem {
    pub item_id: u32,
    pub qty: u32,
}

/// Reason a trade rule rejected a proposal, a swap plan or a credit.
#[derive(Clone, Debug, PartialEq)]
pub enum TradeError {
    SelfTrade,
    EmptyOffer,
    AlreadyInTrade,
    DuplicateMonster,
    /// Two TradeItem entries in the same offer side have the same item_id.
    DuplicateItem {
        item_id: u32,
    },
    OwnershipChanged,
    InsufficientInventory {
        item_id: u32,
    },
    /// Crediting items to the receiver would push their stack above MAX_ITEM_STACK.
    /// The calling reducer returns Err and rolls back — reject-not-clamp.
    ItemStackCapExceeded {
        item_id: u32,
    },
    /// Crediting currency to the receiver would push their balance above MAX_BALANCE.
    /// The calling reducer returns Err and rolls back — reject-not-clamp.
    CurrencyCapExceeded,
}

impl std::fmt::Display for TradeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TradeError::SelfTrade => write!(f, "cannot trade with yourself"),
            TradeError::EmptyOffer => write!(f, "trade offer must include at least one asset"),
            TradeError::AlreadyInTrade => write!(f, "already has an active trade"),
            TradeError::DuplicateMonster => write!(f, "duplicate monster_id in trade offer"),
            TradeError::DuplicateItem { item_id } => {
                write!(f, "duplicate item_id {item_id} in trade offer")
            }
            TradeError::OwnershipChanged => {
                write!(f, "asset ownership changed since offer was created")
            }
            TradeError::InsufficientInventory { item_id } => {
                write!(f, "insufficient inventory for item {item_id}")
            }
            TradeError::ItemStackCapExceeded { item_id } => {
                write!(
                    f,
                    "receiver item stack for item {item_id} would exceed the maximum stack size"
                )
            }
            TradeError::CurrencyCapExceeded => {
                write!(
                    f,
                    "receiver currency balance would exceed the maximum balance"
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TradeError variants must display meaningful, non-empty error messages.
    /// kills: replace fmt -> std::fmt::Result with Ok(Default::default()) —
    ///        the mutation makes ALL Display calls return Ok(()) with no output,
    ///        so format!("{}", err) returns "" for every variant; the non-empty
    ///        assertion kills the mutant on the very first variant checked.
    #[test]
    fn trade_error_display_is_meaningful() {
        let cases: Vec<(TradeError, &str)> = vec![
            (TradeError::SelfTrade, "yourself"),
            (TradeError::EmptyOffer, "asset"),
            (TradeError::AlreadyInTrade, "trade"),
            (TradeError::DuplicateMonster, "duplicate"),
            (TradeError::DuplicateItem { item_id: 7 }, "duplicate"),
            (TradeError::OwnershipChanged, "ownership"),
            (
                TradeError::InsufficientInventory { item_id: 3 },
                "inventory",
            ),
            (TradeError::ItemStackCapExceeded { item_id: 5 }, "5"),
            (TradeError::CurrencyCapExceeded, "maximum balance"),
        ];
        for (err, expected_substr) in cases {
            let s = format!("{err}");
            assert!(
                !s.is_empty(),
                "TradeError::{err:?} Display must produce a non-empty string"
            );
            assert!(
                s.contains(expected_substr),
                "TradeError::{err:?} Display ({s:?}) must contain {expected_substr:?}"
            );
        }
    }
}
