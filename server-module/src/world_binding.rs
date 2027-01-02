//! `world_binding` — server-module domain submodule.
//!
//! The world's names, the host's list for the `Allowlist` rule, and the erasing of what the
//! world holds about an account.
//!
//! A world answers to the names its owner set ([`set_world_names`]): the name a ticket was
//! issued for must be one of them, byte for byte. A call that changes the set tells
//! `crate::account_checks`, whose check of the host's own account then asks again at its next
//! tick.
//!
//! The host's list holds handles: what the account service answers for an account in this
//! world, kept in `world_account` (`crate::account_checks`). Under `Allowlist`
//! `access::is_admitted` admits an identity that holds a `world_account` row exactly while its
//! handle is listed. The list is the owner's to edit ([`set_world_allowlist`]). It is also
//! added to when the rule changes to `Allowlist` (`access::set_world_access` lists the handles
//! of the identities the rule in force admitted, through [`add_to_allowlist`]), and while that
//! rule is in force each of those writes keeps the owner identity's own handle on it: the
//! owner's list cannot leave it out, and a check of the owner's identity adds it. A re-check
//! that is answered under a newer handle replaces the listed one ([`replace_on_allowlist`]).
//! A ticket check, under every rule, does the same for a listed handle of the answered account
//! under another of the service's keys, unless the world holds more than one row under the
//! account's handles; so to put an account out the host removes every handle of it. The list
//! never holds more than [`MAX_ALLOWLIST_ACCOUNTS`]; a write that would exceed that is refused
//! whole. The erase sweep (`accounts::erase_all`) takes the erased identity's handle off the
//! list ([`delist_account_of`]), and so does the owner's drop of an identity, other than the
//! owner's own, that owns a character.
//!
//! A player erases what the world holds about its account with [`unbind_world_account`], the
//! one client-callable reducer the access rule does not gate (it makes no ownership check
//! either), and the owner erases a named identity's with [`drop_world_binding`]: the
//! `world_account` row with its armed re-check. Erasing a `world_account` row withdraws that
//! identity's admission row too, so it never lets in an identity whose handle the owner
//! removed. A build whose profile names no account service to ask
//! (`BuildProfile::world_check_url`) keeps no account: both reducers answer
//! [`REJECT_BUILD_BINDS_NOTHING`] there before they read or write anything.
//!
//! A handle freed while its identity keeps a character would let the account check in from
//! another identity and start a second one, so the two calls part ways for an identity that
//! owns a character. Its own unbind erases the character with the link: it runs the erase sweep
//! of the deletion cascade (`accounts::erase_all`) and deletes its `player` row. The
//! owner's drop deletes no character: it keeps the `world_account` row ([`keeps_account_row`]),
//! so the account's next check from another identity moves that character
//! (`account_checks.rs`), withdraws the identity's admission row and takes its handle off the
//! host's list, the owner identity's own handle excepted. The unbind of any caller that holds
//! a `world_account` row is refused with no write while that caller is in a battle or a trade
//! ([`REJECT_UNBIND_NOT_NOW`]).
//!
//! WRITE-ISOLATION: this module alone writes `world_name` and `world_allowlist`. It reads the
//! owner and the rule in force through `crate::access` and withdraws an admission through it,
//! reads and erases a `world_account` row through `crate::account_checks` and tells it when the
//! world's names change, and reads the deletion state through `crate::guards` and whether an
//! identity owns a character or is in a battle or a trade through `crate::accounts`, whose
//! erase sweep it runs for a character owner's unbind; that identity's `player` row goes
//! through `crate::erase_player_row`.

use crate::accounts::{BuildProfile, BUILD_PROFILE};
use crate::guards::log_reject;
use crate::schema::{world_allowlist, world_name, WorldAccessRule, WorldAllowlist, WorldName};
use spacetimedb::{Identity, ReducerContext, Table};
use std::collections::BTreeSet;

/// The refusal of a build that checks no account, from the unbind and the owner's drop, before
/// anything is read or written.
pub(crate) const REJECT_BUILD_BINDS_NOTHING: &str = "this server takes no world binding";
pub(crate) const REJECT_WORLD_NAME: &str = "a world name is 1 to 512 visible ASCII characters";
pub(crate) const REJECT_TOO_MANY_WORLD_NAMES: &str = "a world has at most 16 names";
pub(crate) const REJECT_ALLOWLIST_ACCOUNT: &str =
    "an allowlist entry is a handle of 1 to 1024 visible ASCII characters";
/// The refusal of every write that would leave the list with more than
/// [`MAX_ALLOWLIST_ACCOUNTS`]: the owner's list, the handles a change to `Allowlist` adds, and
/// a check of the owner's identity under that rule.
pub(crate) const REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS: &str = "an allowlist has at most 256 accounts";
pub(crate) const REJECT_DUPLICATE_ENTRY: &str = "the list repeats an entry";
/// The owner's drop of an identity that holds no `world_account` row, when that identity holds
/// no admission row or is the owner's own.
pub(crate) const REJECT_NO_BINDING: &str = "that identity holds no world binding";

/// The unbind of a caller that is in an ongoing battle or a trade.
pub(crate) const REJECT_UNBIND_NOT_NOW: &str =
    "this identity is in a battle or a trade; unlink when it ends";

/// The account service's bound on the world a ticket names (`MAX_WORLD_LENGTH`).
pub(crate) const WORLD_NAME_MAX_BYTES: usize = 512;
pub(crate) const MAX_WORLD_NAMES: usize = 16;
pub(crate) const MAX_ALLOWLIST_ACCOUNTS: usize = 256;

// --- Pure core --------------------------------------------------------------------------

/// Whether `text` is 1 to `max_bytes` bytes, each a visible ASCII character (0x21 to 0x7E):
/// the account service's rule for a world's name and a handle.
pub(crate) fn is_visible_ascii(text: &str, max_bytes: usize) -> bool {
    !text.is_empty() && text.len() <= max_bytes && text.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

/// What a setter's list may hold, and the refusal for each bound.
struct ListRule {
    max_entries: usize,
    too_many: &'static str,
    max_bytes: usize,
    bad_entry: &'static str,
}

const WORLD_NAMES_RULE: ListRule = ListRule {
    max_entries: MAX_WORLD_NAMES,
    too_many: REJECT_TOO_MANY_WORLD_NAMES,
    max_bytes: WORLD_NAME_MAX_BYTES,
    bad_entry: REJECT_WORLD_NAME,
};
const ALLOWLIST_RULE: ListRule = ListRule {
    max_entries: MAX_ALLOWLIST_ACCOUNTS,
    too_many: REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS,
    max_bytes: crate::account_checks::HANDLE_MAX_BYTES,
    bad_entry: REJECT_ALLOWLIST_ACCOUNT,
};

/// Whether `entries` is a list a setter may store under `rule`: at most `max_entries`, each
/// `is_visible_ascii` within `max_bytes`, none repeated.
fn check_entries(entries: &[String], rule: &ListRule) -> Result<(), &'static str> {
    if entries.len() > rule.max_entries {
        return Err(rule.too_many);
    }
    if !entries.iter().all(|e| is_visible_ascii(e, rule.max_bytes)) {
        return Err(rule.bad_entry);
    }
    let mut sorted: Vec<&String> = entries.iter().collect();
    sorted.sort_unstable();
    if sorted.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(REJECT_DUPLICATE_ENTRY);
    }
    Ok(())
}

/// The handles of `wanted` that `listed` lacks, compared byte for byte, each once, in
/// ascending byte order. `listed` holds no repeats. Refused with
/// [`REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS`] when `listed` and those additions together number
/// more than [`MAX_ALLOWLIST_ACCOUNTS`].
pub(crate) fn allowlist_additions(
    listed: &[String],
    wanted: &[String],
) -> Result<Vec<String>, &'static str> {
    let held: BTreeSet<&String> = listed.iter().collect();
    let additions: BTreeSet<&String> = wanted
        .iter()
        .filter(|account| !held.contains(account))
        .collect();
    if listed.len() + additions.len() > MAX_ALLOWLIST_ACCOUNTS {
        return Err(REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS);
    }
    Ok(additions.into_iter().cloned().collect())
}

// --- Context-bound reads ----------------------------------------------------------------

/// The names this world answers to, in ascending byte order.
pub(crate) fn world_names(ctx: &ReducerContext) -> Vec<String> {
    let mut names: Vec<String> = ctx.db.world_name().iter().map(|row| row.name).collect();
    names.sort_unstable();
    names
}

/// Whether the host listed `handle`, byte for byte. The column that holds a handle is named
/// `account_subject`.
pub(crate) fn on_allowlist(ctx: &ReducerContext, handle: &str) -> bool {
    ctx.db
        .world_allowlist()
        .account_subject()
        .find(handle.to_string())
        .is_some()
}

/// Take the handle of `identity`'s `world_account` row off the host's list. The erase sweep's
/// step for `world_allowlist` (`accounts::erase_all`), and the owner's drop's for an identity
/// whose row stays ([`keeps_account_row`]). In the sweep it runs before
/// `account_checks::erase_world_account`: the row is the only record of the handle, so an
/// identity with no row takes nothing off the list, one whose row an unbind or a drop erased
/// before its deletion included. An entry the host typed that equals the handle goes too,
/// because it names the same account.
pub(crate) fn delist_account_of(ctx: &ReducerContext, identity: Identity) {
    let Some(account) = crate::account_checks::account_of(ctx, identity) else {
        return;
    };
    if on_allowlist(ctx, &account.handle) {
        ctx.db
            .world_allowlist()
            .account_subject()
            .delete(account.handle);
    }
}

// --- Guards and writes ------------------------------------------------------------------

/// Log a refusal and return it. The reason is always one of this module's constants.
fn reject(reducer: &str, sender: Identity, reason: &str) -> Result<(), String> {
    log_reject(reducer, sender, reason);
    Err(reason.to_string())
}

/// Add `handles` to the host's list, keeping every row it holds and writing only the ones it
/// lacks. Refused, with nothing written, when the list would then hold more than
/// [`MAX_ALLOWLIST_ACCOUNTS`].
pub(crate) fn add_to_allowlist(
    ctx: &ReducerContext,
    handles: &[String],
) -> Result<(), &'static str> {
    let listed: Vec<String> = ctx
        .db
        .world_allowlist()
        .iter()
        .map(|row| row.account_subject)
        .collect();
    for account_subject in allowlist_additions(&listed, handles)? {
        ctx.db
            .world_allowlist()
            .insert(WorldAllowlist { account_subject });
    }
    Ok(())
}

/// When the host's list holds the handle `old`, put `new` in its place: `old` goes, and `new`
/// is added unless the list already holds it. A list that does not hold `old` is not written.
/// The list never grows by this.
pub(crate) fn replace_on_allowlist(ctx: &ReducerContext, old: &str, new: &str) {
    if !on_allowlist(ctx, old) {
        return;
    }
    ctx.db
        .world_allowlist()
        .account_subject()
        .delete(old.to_string());
    if !on_allowlist(ctx, new) {
        ctx.db.world_allowlist().insert(WorldAllowlist {
            account_subject: new.to_string(),
        });
    }
}

/// Whether a build of `profile` holds nothing an unbind or a drop could erase: it names no
/// account service to ask, so it checks no account.
fn keeps_no_account(profile: &BuildProfile) -> bool {
    profile.world_check_url.is_none()
}

/// Whether `who` holds a `world_account` row.
fn holds_an_account(ctx: &ReducerContext, who: Identity) -> bool {
    crate::account_checks::account_of(ctx, who).is_some()
}

/// Whether the `world_account` row `who` holds stays with it through the owner's drop: `who`
/// owns a character (`accounts::owns_character`). A handle freed while its identity keeps the
/// character would let the same account check in from another identity under a fresh row and
/// start a second character; a row that stays sends that check down the move path of
/// `account_checks.rs`. Asked only about an identity that holds a row ([`holds_an_account`]).
fn keeps_account_row(ctx: &ReducerContext, who: Identity) -> bool {
    crate::accounts::owns_character(ctx, who)
}

/// Erase what the world holds about `who`'s account: the `world_account` row with its armed
/// re-check. When a row went, `who`'s admission row goes with it, under every rule: while the
/// row existed `Allowlist` governed `who` by its handle alone and left the admission row unread,
/// so keeping it would let in an identity whose handle the owner removed. The host's list is not
/// written. What an unbind does for a caller that owns no character, and the owner's drop for an
/// identity whose row does not stay ([`keeps_account_row`]).
fn forget_account(ctx: &ReducerContext, who: Identity) {
    if crate::account_checks::erase_world_account(ctx, who) {
        crate::access::withdraw_admission(ctx, who);
    }
}

// --- Reducers ---------------------------------------------------------------------------

/// Erase what the world holds about the caller's own account, and the caller's character with
/// it. In this order: a build that checks no account refuses; a caller with no `world_account`
/// row gets `Ok` with no write; a caller whose account is pending deletion is refused by the
/// deletion gate; a caller in an ongoing battle or a trade (`accounts::in_battle_or_trade`) is
/// refused with no write ([`REJECT_UNBIND_NOT_NOW`]).
///
/// A caller that owns no character then loses its `world_account` row with its armed re-check
/// ([`forget_account`]).
///
/// A caller that owns a character (`accounts::owns_character`) is erased from the world: the
/// erase sweep of the deletion cascade (`accounts::erase_all`) runs for it in this transaction,
/// and its `player` row is deleted (`crate::erase_player_row`). So its monsters, items, currency,
/// quest and dialogue state, saved position and discriminator go, with its admission rows, its
/// handle on the host's list, its `world_account` row and move record, and its `player_session`
/// rows, live ones included. Its ladder entry goes too: after the sweep its `profile` row is
/// deleted and the leaderboard's membership rescanned (`ranking::erase_profile`), so it holds
/// no seat and no standing, and it owns no character afterwards. Each finished battle it fought
/// stays, its side the tombstone identity as the cascade leaves it, and no opponent's `profile`
/// row is written. The `account` row is not written and the cascade's log line is not emitted.
/// The account's next check, from any identity, stores a fresh row, and the join that follows
/// grants a starter and the kit; the identity's next rated game starts its standing from the
/// default rating with no wins and no losses.
///
/// The one client-callable reducer the access rule does not gate, so an identity the rule
/// refuses (one whose handle the owner took off the list included) can still erase its link
/// and its character, over a connection the connect reducer let in. It makes no ownership check
/// either: a caller who is not entitled is answered like any other.
///
/// Once its `world_account` row is gone, the identity gets back into a world that is not
/// `Open` only by the owner: the door, the admission list of `access::set_world_access`, a
/// relayed check, or a change of rule from `Open` while it is connected and has reconnected
/// since the unbind (the unbind of a character owner erases its live `player_session` rows,
/// which that change reads).
#[spacetimedb::reducer]
pub fn unbind_world_account(ctx: &ReducerContext) -> Result<(), String> {
    if keeps_no_account(&BUILD_PROFILE) {
        return reject(
            "unbind_world_account",
            ctx.sender(),
            REJECT_BUILD_BINDS_NOTHING,
        );
    }
    let who = ctx.sender();
    if !holds_an_account(ctx, who) {
        return Ok(());
    }
    crate::guards::require_not_deleting(ctx, "unbind_world_account")?;
    if crate::accounts::in_battle_or_trade(ctx, who) {
        return reject("unbind_world_account", who, REJECT_UNBIND_NOT_NOW);
    }
    if crate::accounts::owns_character(ctx, who) {
        crate::accounts::erase_all(ctx, who);
        crate::ranking::erase_profile(ctx, who);
        crate::erase_player_row(ctx, who);
    } else {
        forget_account(ctx, who);
    }
    Ok(())
}

/// Erase what the world holds about `identity`'s account, by the world's owner: what
/// [`unbind_world_account`] erases for a caller that owns no character, and for an `identity`
/// that holds only an admission row, that row (below). It deletes no character. Refused with no
/// write, in this order: a build that checks no account; a caller that is not the owner; an
/// `identity` whose account is pending deletion (the cascade erases its rows, and reads the
/// handle to take off the list from them); an `identity` with no `world_account` row that is the
/// owner's own or holds no admission row ([`REJECT_NO_BINDING`]). An `identity` other than the
/// owner's that holds an admission row and no `world_account` row loses that admission row, so
/// the owner can put out an identity that `Password` let in (under `Open` it plays on). When the
/// `world_account` row goes, the host's list is not written: the handle stays listed until the
/// owner's [`set_world_allowlist`] leaves it out. Under `Open` the dropped identity can check in
/// again at once. Under the other rules an identity whose `world_account` row went is refused,
/// its admission row gone, until the owner admits it or relays a check.
///
/// An `identity` that owns a character keeps its `world_account` row ([`keeps_account_row`])
/// with its armed re-check. The drop withdraws what admits it: its admission row, and its
/// handle on the host's list ([`delist_account_of`]), which is what `Allowlist` reads for an
/// identity that holds a row. The owner identity's own handle stays listed, under every rule.
/// So under `Password` an identity other than the owner is refused until it is admitted again,
/// and under `Allowlist` whichever identity holds the account's row is refused until the owner
/// lists the handle again, since an admission row does not let in an identity that holds a
/// row; a handle of the account under another of the service's keys that the list still holds
/// is put in force by the account's next ticket check, which replaces it by the answered one.
/// Under `Open` it plays on, and a change from `Open` to `Allowlist` lists its handle like
/// any other row's. A second drop of it answers `Ok` and writes nothing.
#[spacetimedb::reducer]
pub fn drop_world_binding(ctx: &ReducerContext, identity: Identity) -> Result<(), String> {
    if keeps_no_account(&BUILD_PROFILE) {
        return reject(
            "drop_world_binding",
            ctx.sender(),
            REJECT_BUILD_BINDS_NOTHING,
        );
    }
    crate::access::require_world_owner(ctx, "drop_world_binding")?;
    crate::guards::require_subject_not_deleting(ctx, identity)?;
    if !holds_an_account(ctx, identity) {
        if crate::access::is_world_owner(ctx, identity)
            || !crate::access::holds_admission(ctx, identity)
        {
            return reject("drop_world_binding", ctx.sender(), REJECT_NO_BINDING);
        }
        crate::access::withdraw_admission(ctx, identity);
        return Ok(());
    }
    if keeps_account_row(ctx, identity) {
        crate::access::withdraw_admission(ctx, identity);
        if !crate::access::is_world_owner(ctx, identity) {
            delist_account_of(ctx, identity);
        }
    } else {
        forget_account(ctx, identity);
    }
    Ok(())
}

/// Replace the names this world answers to. Owner-only. Refused with no write: more than
/// [`MAX_WORLD_NAMES`], an entry that is not 1 to [`WORLD_NAME_MAX_BYTES`] visible ASCII
/// characters, a repeated entry. An empty list leaves the world with no name, and a world with
/// no name checks no account. A call that stores another set of names than the world held has
/// the host's own account check ask at its next tick (`account_checks::names_changed`); the
/// same names in another order are no change.
#[spacetimedb::reducer]
pub fn set_world_names(ctx: &ReducerContext, names: Vec<String>) -> Result<(), String> {
    crate::access::require_world_owner(ctx, "set_world_names")?;
    if let Err(reason) = check_entries(&names, &WORLD_NAMES_RULE) {
        return reject("set_world_names", ctx.sender(), reason);
    }
    let stored: BTreeSet<String> = ctx.db.world_name().iter().map(|row| row.name).collect();
    let changed = stored != names.iter().cloned().collect::<BTreeSet<String>>();
    for name in stored {
        ctx.db.world_name().name().delete(name);
    }
    for name in names {
        ctx.db.world_name().insert(WorldName { name });
    }
    if changed {
        crate::account_checks::names_changed(ctx);
    }
    Ok(())
}

/// Replace the handles the `Allowlist` rule lets in. Owner-only. Refused with no write: more
/// than [`MAX_ALLOWLIST_ACCOUNTS`], an entry that is not 1 to
/// `account_checks::HANDLE_MAX_BYTES` visible ASCII characters, a repeated entry. While the
/// rule in force is `Allowlist` and the owner's identity holds a `world_account` row, its
/// handle is stored whether or not the call names it, and a call that names
/// [`MAX_ALLOWLIST_ACCOUNTS`] other handles is refused; otherwise the set is stored as named.
/// An identity whose handle leaves the list is refused at its next check.
#[spacetimedb::reducer]
pub fn set_world_allowlist(ctx: &ReducerContext, accounts: Vec<String>) -> Result<(), String> {
    crate::access::require_world_owner(ctx, "set_world_allowlist")?;
    if let Err(reason) = check_entries(&accounts, &ALLOWLIST_RULE) {
        return reject("set_world_allowlist", ctx.sender(), reason);
    }
    let mut accounts = accounts;
    if crate::access::rule_in_force(ctx) == WorldAccessRule::Allowlist {
        if let Some(own) = crate::account_checks::account_of(ctx, ctx.sender()) {
            match allowlist_additions(&accounts, &[own.handle]) {
                Ok(kept) => accounts.extend(kept),
                Err(reason) => return reject("set_world_allowlist", ctx.sender(), reason),
            }
        }
    }
    let stored: Vec<String> = ctx
        .db
        .world_allowlist()
        .iter()
        .map(|row| row.account_subject)
        .collect();
    for account_subject in stored {
        ctx.db
            .world_allowlist()
            .account_subject()
            .delete(account_subject);
    }
    for account_subject in accounts {
        ctx.db
            .world_allowlist()
            .insert(WorldAllowlist { account_subject });
    }
    Ok(())
}

#[cfg(test)]
#[path = "world_binding_tests.rs"]
mod world_binding_tests;
