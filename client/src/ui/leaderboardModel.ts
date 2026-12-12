// ui/leaderboardModel.ts — pure view model for the ranked leaderboard overlay.
//
// No DOM, no SDK; the only state is the one-entry memo below, and the models it hands out are
// frozen, so no caller can change one another caller holds. Never throws on any `StoreProfile`
// rows (string names and identities, number ratings) — a throw here would starve sibling store
// batch-listeners (store.ts one-way flow).
//
// The profile table is PUBLIC (world-readable leaderboard — RL-13) and this model
// is a pure subscription view with NO write path (RL-15).
// The order and the board's size K are game-core's, read through the client-wasm exports
// `ladder_sorted` and `leaderboard_top_k`: rating desc, then RAW name asc by UTF-16 code units,
// then identity hex asc (the PK makes the order total), the order the server's `leaderboard_top`
// membership is computed in. The '#<hex8>' fallback for empty names is display-only; the order
// always reads the raw name.
//
// The board holds the first K rows of that order, each with its 1-based rank, plus the caller's
// own row ranked `<K>+` when the caller ranks below them. A call that passes the store's
// `profilesVersion()` is memoised on (profilesVersion, identity) in ONE entry shared by every
// caller (the overlay and the Social Rankings tab read the same object), so a batch that writes
// no profile returns the previous model without ranking.
import { ladder_sorted, leaderboard_top_k } from '../../../client-wasm/pkg/client_wasm.js';
import type { StoreProfile } from '../net/store';

/** The rank shown on the caller's own row when the caller ranks below the top K: `<K>+`. */
type RankBelowTopK = `${number}+`;

/** One leaderboard row, ready to render (all numbers — no bigints in profile rows). */
export interface LeaderboardRowViewModel {
  readonly identityHex: string;
  readonly displayName: string;
  readonly rating: number;
  readonly wins: number;
  readonly losses: number;
  readonly isOwn: boolean;
  /** The 1-based position, or `<K>+` on the caller's own row below the top K. Every row
   *  `buildLeaderboardViewModel` builds carries one; a row without it renders no rank. */
  readonly rank?: number | RankBelowTopK;
}

export interface LeaderboardViewModel {
  readonly rows: readonly LeaderboardRowViewModel[];
  readonly isEmpty: boolean;
}

function toRow(
  p: StoreProfile,
  identity: string,
  rank: number | RankBelowTopK,
): LeaderboardRowViewModel {
  return Object.freeze({
    identityHex: p.identity,
    // Display fallback only — the ladder order reads the RAW name.
    displayName: p.name !== '' ? p.name : `#${p.identity.slice(0, 8)}`,
    rating: p.rating,
    wins: p.wins,
    losses: p.losses,
    isOwn: p.identity === identity,
    rank,
  });
}

function build(profiles: readonly StoreProfile[], identity: string): LeaderboardViewModel {
  const k = leaderboard_top_k();
  // One crossing ranks the whole list: the row indices in game-core's ladder order.
  const sorted = Array.from(
    ladder_sorted(
      Int32Array.from(profiles, (p) => p.rating),
      profiles.map((p) => p.name),
      profiles.map((p) => p.identity),
    ),
    (index) => profiles[index],
  ).filter((p) => p !== undefined);
  const rows = sorted.slice(0, k).map((p, i) => toRow(p, identity, i + 1));
  const own = sorted.slice(k).find((p) => p.identity === identity);
  if (own !== undefined) rows.push(toRow(own, identity, `${k}+`));
  return Object.freeze({ rows: Object.freeze(rows), isEmpty: rows.length === 0 });
}

/** The last model built with a profiles version, and the pair it was built for. */
let memo: {
  readonly profilesVersion: number;
  readonly identity: string;
  readonly vm: LeaderboardViewModel;
} | null = null;

/**
 * Build the leaderboard view model from profile rows. Ranks a COPY — the input
 * may be a frozen/store-owned array and is never mutated in place.
 * `identity === ''` (pre-onReady) matches no row: identities are non-empty hex.
 * With `profilesVersion` (the store's `profilesVersion()` for these rows), a call for the same
 * (profilesVersion, identity) pair as the last versioned call returns that call's object without
 * reading `profiles`; a call without it always builds and leaves the memo alone.
 */
export function buildLeaderboardViewModel(
  profiles: readonly StoreProfile[],
  identity: string,
  profilesVersion?: number,
): LeaderboardViewModel {
  if (profilesVersion === undefined) return build(profiles, identity);
  if (memo?.profilesVersion === profilesVersion && memo.identity === identity) return memo.vm;
  const vm = build(profiles, identity);
  memo = { profilesVersion, identity, vm };
  return vm;
}
