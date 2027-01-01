//! `trading` — pure trade rule module.
//!
//! No I/O, no SpacetimeDB types. Defines the shared `MonsterCard` / `TradeItem` types
//! (cfg-gated `SpacetimeType` for the server), the receiver-headroom checks and the pure
//! `build_swap_plan` that the server applies atomically. `session` holds the trade-session rules: offer eligibility,
//! edits and confirms by revision, the per-side check, the execute verdict,
//! snapshot drift, arrival slots, the session-open limits and TTL, and the spend rule for a
//! holding a trade can lock. The server module is the thin imperative
//! shell; this module is the SSOT rule layer.

pub mod rules;
pub mod session;
#[cfg(test)]
mod session_tests;
pub mod types;

pub use rules::{
    build_swap_plan, check_currency_headroom, check_headroom, check_item_headroom,
    make_monster_card, validate_proposal, ApplyStep, CurrencyTransfer, ItemStack, ItemTransfer,
    LiveMonsterOwner, MonsterTransfer, ProposalSide, SwapPlan, TradeSide, MAX_ITEM_STACK,
    MAX_TRADE_ITEMS_PER_SIDE, MAX_TRADE_MONSTERS_PER_SIDE,
};
pub use session::{
    apply_edit, arrival_slots, can_confirm, check_offer_eligibility, check_offer_size,
    check_session_open, check_spend, free_amount, is_session_stale, judge_execute,
    open_session_count, pair_has_open_session, reset_confirms, side_check, snapshot_drifted,
    ExecuteVerdict, MonsterSnapshot, OwnedMonster, ReceiptFacts, SessionSide, SideFacts,
    SpendRefusal, TradeSessionError, TradeSessionOffer, TradeSessionState, MAX_OPEN_TRADE_SESSIONS,
    TRADE_SESSION_TTL_MS,
};
pub use types::{MonsterCard, TradeError, TradeItem};
