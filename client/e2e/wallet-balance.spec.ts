import { execSync } from 'node:child_process';
import {
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { tf } from '../src/ui/i18n/resolver';
import { navItemId } from '../src/ui/navRender';
import {
  closeAll,
  type Dir,
  interactChip,
  interactWithNpc,
  pressAccel,
  pressButton,
  WANDER_NPC_MAX_ATTEMPTS,
  WANDER_OPEN_WAIT_MS,
  WANDER_TALK_BUDGET_MS,
} from './controls';

// owner-scoped wallet readout e2e.
//
// WHAT THIS PROVES (EARS 11r-e-6 / 11r-e-7 / 11r-e-8 / 11r-e-9 / eo-1.10)
// =============================================================
//   6. A player whose SERVER-SIDE balance is 350 (the starter kit's 200 + quest_001's 150)
//      opens the shop overlay and the client renders #shop-balance VISIBLE,
//      data-balance-state="known", text exactly `Gold: 350` — both at FIRST PAINT (the
//      render that accompanied the open) and settled.
//   7. While that overlay stays open and further store batches are applied, the readout
//      stays `Gold: 350` and never blanks to the `unknown` arm.
//   8. A SECOND identity holding only its own starter-kit 200, opening the shop overlay
//      WHILE the first identity's 350 row exists on the server, reads its OWN `Gold: 200`
//      and never A's `Gold: 350` — at any point in the session.
//   9. Both overlays are demonstrably POPULATED (shop title + >=1 priced buy row) — the
//      anti-vacuity precondition for 6 and 8.
//   eo-1.10. That second identity is fresh and nothing pays it: before it walks anywhere its
//      Bag lists `Lure Berry (x2)` (Bait) and `Antidote (x1)` (Medicine), and its shop readout
//      reads `Gold: 200` — the starter kit `join_game` grants every identity's first join.
//
// The whole point, in player terms: a cost has been listed in this shop since M13d and
// the player has never been able to see how much money they have (Drew's 2026-07-25
// playtest finding). This is the end-to-end proof of the fix, from the server-authoritative
// `#[view] my_wallet` over the PRIVATE `player_wallet` table all the way to the DOM.
//
// WHAT THIS DOES **NOT** PROVE — read before citing this file
// ========================================================================
// 11r-e-8 gates the CLIENT-SIDE OWNER FILTER AND RENDER PATH. It does NOT gate
// server-side view scoping. `store.upsertWallet` stores
// whatever arrives UNCONDITIONALLY, and `ownWallet(identity)` (:992-995) filters on READ.
// So if the view were ever widened, B's client would RECEIVE AND STORE A's row and STILL
// render its own `Gold: 200` — observably identical to correct behaviour, while another player's
// balance sits in B's browser memory (the ADR-0015 must-never-leak condition).
// NOBODY MAY LATER CITE THIS SPEC AS THE PRIVACY GATE.
//
// ---------------------------------------------------------------------------------------
// WORLD FACTS — every one re-derived from source this session, with its citation
// ---------------------------------------------------------------------------------------
// THE GOLD FAUCET IS DETERMINISTIC (no battle win, no RNG):
//   - game-core/content/quests/000-core.ron — `quest_001` "Find the Elder":
//     `start_conditions: []`, ONE step `trigger: Talk(npc_id: "elder_oak")`,
//     `reward: (xp: 0, items: [], currency: 150)`.
//   - game-core/content/dialogue_trees/000-core.ron — `elder_oak_talk` is a single
//     "greeting" node whose only choice, "I seek a quest.", has
//     `effects: [StartQuest("quest_001")]` and `next_node: None` (a successful advance
//     therefore ENDS the dialogue).
//   - server-module/src/npc.rs:269-277 — the `Talked` trigger fires in **`talk`** (Step 12),
//     NOT in `advance_dialogue` (which fires none).
//   - npc.rs:105-120 — `StartQuest` is idempotent against `done_quests`, so a stray extra
//     talk after completion cannot restart the quest or re-grant the reward.
//   - npc.rs:174-183 — the `QuestAdvance::QuestComplete` arm deletes the `player_quest`
//     row AND calls `grant_currency(ctx, owner, reward.currency)`; npc.rs:175 is the
//     module's ONLY `player_quest` delete.
//   ⇒ talk → choose "I seek a quest." → talk again ⇒ exactly 150 gold on top of the kit's
//   200 = 350, zero RNG.
//   The battle-win faucet (~31 gold, `loser_bst/10`) was rejected by ADR-0169 D6: it needs
//   recruit.spec's grass shuttle, encounter loop, HP-restore loop and flee heuristics —
//   hundreds of lines of stochastic machinery for a NON-deterministic amount.
//
// A FRESH IDENTITY HOLDS THE STARTER KIT: the first `join_game` of every identity grants a
//   starter monster, a `player_wallet` row reading 200, Lure Berry x2 (item 1) and Antidote x1
//   (item 3). So B's `Gold: 200` is a REAL server state (asserted by `spacetime sql` below),
//   and the `unknown` arm and `Gold: 0` (the "broke, not dark" arm) are unreachable in this
//   run and stay unit-tested only (shopModel.test.ts [ux2-M2]).
//
// NOBODY BUYS, so both balances are stable for the entire run: no step of this file presses a
//   Buy button (game-core/content/shops/000-core.ron — shop 1 "Pebble Town Shop", stock priced
//   200 / 300 / 150 / 500 / 500). The A/B differentiator is two different amounts: A's 350,
//   B's 200.
//
// NPCs (game-core/content/npcs/000-core.ron) + game-core's `npc::TALK_RANGE` = 2 (Manhattan;
//   the server's talk check reads it through `in_talk_range`):
//   - `elder_oak`: zone 0, home (5,5), **wander_radius 2** ⇒ it MOVES; every interaction
//     with it needs a bounded retry loop (the dialogue.spec.ts machinery, CI-proven for
//     months). Its `interaction` field is absent ⇒ plain Dialogue.
//   - `tideglass_shopkeeper`: zone 1, home (8,1), **wander_radius 0** ⇒ npc_decide's pinned
//     stationary special case; NO retry loop is needed in zone 1.
//     `interaction: Shop(1)`, tree `shopkeeper_greeting` ("Hello, customer!").
//
// MAP (game-core/content/zone_maps/000-core.ron) — zone 0 is the 28x20 Verdant Hollow (wap-8), whose
//   original 10x7 block (x=0..9, y=0..6) is shown; zone 1 is the
//   larger Tideglass Cove (wap-7), whose column x=1 (y=1..5) and row y=1 (x=1..8) stay
//   walkable and grass-free. In zone 0 (2,3), (2,4) and row y=5 (x=1..6) are floor (A's lane to the elder post), and
//   column x=1 is clean floor for y=1..5; warp at zone 0 (1,5) <-> zone 1 (1,5) (qf-15 moved
//   the pair off elder_oak's home tile (5,5)). Verified tile-by-tile, all grass-free (an
//   wild battle starts only on STEPPING ONTO a '~' tile, so a grass-free route cannot
//   start a battle):
//     A: zone 0 spawn (1,1) → the elder TALK POST (4,5) = S,S,E,S,S,E,E (facing East):
//        (1,2),(1,3),(2,3),(2,4),(2,5),(3,5),(4,5) — beside the warp (1,5), never on it
//     A: (4,5) → warp = W,W,W onto (1,5): west along row y=5 through (3,5),(2,5) (row y=5
//        is floor for x=1..6). Characters and NPCs do NOT block each other
//        (game-core/src/world.rs is_walkable is tile-kind only), so a wandering elder_oak
//        standing on (4,5) or (3,5) — both in his disc — cannot stall these steps.
//     B: zone 0 spawn (1,1) → warp = S,S,S,S (straight down column x=1; the final S IS the warp)
//     both: zone 1 (1,5) → the SHOP POST (7,1) = N,N,N,N,E,E,E,E,E,E (up column x=1 to
//        (1,1), then east along row y=1; the final E step from (6,1) leaves the character
//        on (7,1) FACING the shopkeeper's tile (8,1)).
//
// ctl-10a: T retired — A acts on what the character FACES (the tile in front, else the own
//   tile; game-core interact_candidates); range no longer offers a target. So:
//   - elder_oak: A is pressed from the post (4,5) facing East, only while he stands on the
//     faced tile (5,5), his home, or on the post itself, sharing A's tile (controls.ts
//     interactWithNpc). Both are in his wander disc (npc_decide: walkable AND Manhattan <= 2
//     of (5,5) — (5,5),(5,4),(6,4),(4,4),(4,5),(6,5),(3,5),(7,5)) and he holds one of them
//     43% of the time (controls.ts WANDER_NPC_WAIT_MS has the measurement). Only (6,4) and
//     (7,5) are out of TALK_RANGE 2 of (4,5), two of his steps from either reach tile, so the
//     server's talk range re-check holds for a press made while he is in reach; an open
//     conversation then pins him where he is, so the advance re-check holds too.
//   - tideglass_shopkeeper: pinned on (8,1); its walkable 4-neighbours are (7,1) only ((8,2)
//     and (9,1) rock, (8,0) wall), so the post is (7,1) facing East. One press suffices.
//
// CROSS-ZONE NOISE IN THE IN-FRONT POLL: the helpers' poll does not read a character's zone,
//   and a client holds the characters of the zone behind a warp while within four tiles of it,
//   and of the zone it left for a few seconds after a warp (the subscription's linger), so a
//   player standing in zone 1 can hold zone-0 character rows. Checked: the zone-1 faced tile
//   (8,1) and its post (7,1) are Manhattan 7 and 6 from elder_oak's home (5,5), far outside
//   his radius-2 disc; the zone-0 reach tiles (5,5) and (4,5) are never the zone-1
//   shopkeeper's pinned (8,1). So the poll predicate cannot be fooled at either post, and
//   the client's candidate rule re-filters by zone anyway.
//
// THE RENDER PATH: client/src/ui/shopView.ts:97-100 is the SOLE writer of the balance node —
//   `textContent = known ? vm.balance.label : ''`, `hidden = !known`,
//   `dataset.balanceState = vm.balance.kind`. It runs on EVERY render(), unconditionally,
//   BEFORE the `no-shop` early return, and no CSS anywhere touches #shop-balance. The node
//   is CREATED by the ShopView constructor (:58-69), not by index.html, and starts with NO
//   data-balance-state attribute — so `data-balance-state="unknown"` POSITIVELY PROVES
//   render() ran. The label format is `Gold: ${amount}`.
//
// SHOP-OPEN PATH (precedent shop-npc.spec.ts, the AC-1/2 and AC-2 tests): walk to (7,1)
//   facing East → A (ctl-10a: T retired) →
//   #dialogue-node-text = "Hello, customer!" → click [data-shop-id] → #shop-overlay visible,
//   #dialogue-overlay hidden. This is a DEFERRED open through a dismissDialogue round trip
//   (main.ts:1367-1389, the UXD2-SHOPOPEN region).
//
// ---------------------------------------------------------------------------------------
// WHY A MUTATION-RECORD RECORDER, AND NOT JUST A RETRYING toHaveText
// ---------------------------------------------------------------------------------------
// A's overlay stays open in zone 1 while B walks through that zone. A client is subscribed to
// the characters of the zone it stands in, every step of B's writes a `character` row there,
// and the M13d shop batch listener re-renders an OPEN overlay on every batch. So an open
// overlay is re-rendered WITH NO INPUT FROM ITS PLAYER, and a retrying
// `toHaveText('Gold: 350')` cannot distinguish a correct implementation from one that
// patched only the batch-listener call site (:1436) and blanks on open.
//
// Worse: `store.flushBatch` invokes batch listeners SYNCHRONOUSLY in
// registration order, and the deferred-open listener (:1345) is registered BEFORE the shop
// listener (:1427). In a `:1436`-only patch the open therefore goes
//   render(no wallet) → blank  →  show()  →  render(wallet) → `Gold: 350`
// all inside ONE synchronous turn, before any MutationObserver callback or paint. A latch
// that merely READS the DOM when the overlay becomes visible would see the settled
// `Gold: 350` and pass. The recorder below therefore keeps an ORDERED LOG of mutation
// RECORDS — each `childList` record CARRIES the text that was written in its `addedNodes`,
// so the transient blank that precedes `show()` is recoverable verbatim. That is the one
// assertion no source scan and no polled matcher can fake.
//
// The first-paint channel is the TEXT one ONLY (tightened during the 11r-e
// review — deliberate, and strictly stronger, not a weakening). shopView.ts:97-100 derives
// text, `hidden` and `dataset.balanceState` from ONE boolean in three adjacent statements,
// so per render the text and the state are equivalent; but recovering a written ATTRIBUTE
// value requires chaining the NEXT record's `oldValue` and falling back to the LIVE DOM
// when there is none — the settled-DOM read this whole apparatus exists to avoid, which
// could only ever have turned a red into a green. See readFirstPaint. The sticky latches
// still read `data-balance-state` records' `oldValue` DIRECTLY (no chaining, no fallback)
// and are unaffected.
//
//   patched sites | settled toHaveText | FIRST PAINT | "ever unknown" latch | verdict
//   --------------|--------------------|-------------|----------------------|---------
//   all 3         | pass               | pass        | pass                 | correct
//   :1378 only    | FAIL | pass        | FAIL                 | caught
//   :1436 only    | **pass**           | **FAIL**    | **FAIL**             | caught here only
//   :1443 only    | FAIL               | FAIL        | FAIL                 | caught
//
// (main.ts:1443, the unbound arm, is unreachable at runtime — the overlay only ever opens
// bound — so the behavioural witness covers 2 of the 3 sites and the count tooth in
// main.wiring.test.ts covers the third. Conversely 11r-e-3's `batcher.schedule()` and
// 11r-e-3b's no-`onDelete` are structurally unreachable by ANY e2e. Both surfaces are
// load-bearing; neither may be cut as "redundant" — ADR-0169 Consequences.)
//
// The same recorder also provides:
//   - a RENDER COUNTER (writes to #shop-balance) for 11r-e-7. The naive witness — "B's
//     character moved" — proves NOTHING about the shop listener: character rows are written
//     by the row callback directly, and main.ts:1429-1452 wraps the listener body in
//     try/catch, so a dead listener still shows movement next to a stale DOM.
//   - a STICKY "every text ever written" LOG for B (the distinct #shop-balance texts, uncapped).
//     A spot read cannot see a leak that arrives later, and `store.upsertWallet` is
//     unconditional, so a delayed foreign row would be stored silently. It must hold exactly
//     B's own `Gold: 200`, asserted at B's check AND again at the end of the run.
//   - the MIRROR "ever unknown" LATCH for A. 11r-e-7's "WHILE the overlay remains open ...
//     SHALL NOT blank" is a claim about a whole INTERVAL; a spot read or a retrying matcher
//     can only sample it, and a blank that lands between two samples is invisible to both.
// One recorder script is installed on BOTH contexts (it is a pure observer; the fields that
// do not apply to a side are simply unread) — dialogue.spec.ts:242-273 addInitScript idiom.
//
// ---------------------------------------------------------------------------------------
// ANTI-PATTERNS OBSERVED HERE (each is a real trap in this repo)
// ---------------------------------------------------------------------------------------
//  1. The balance is NEVER read from `window.__game()`. Slice 11r-b exists precisely
//     because a DEV-gated hook made an e2e green while the production path was broken.
//     Using addInitScript to OBSERVE THE DOM is fine; reading store state through a debug
//     hook is not. (`__game()` is used only for tiles/zone/presence, as every walk does.)
//  2. B's overlay is NEVER asserted to lack the substring `350` or `150` — `150` is itself a
//     catalogue price (200 / 300 / 150 / 500 / 500). The negative is: #shop-balance
//     textContent === 'Gold: 200', plus no `Gold: 350` anywhere in #shop-overlay.
//  3. The `Gold:`-absence check uses **textContent**, never innerText: #shop-balance is
//     `hidden`, and innerText would omit it, making the exclusion vacuous.
//  4. No fixed sleeps — every wait polls a DOM or `__game()` predicate with a bounded timeout.
//  5. Physical key codes only: page.keyboard.press('KeyJ'), never 'j'; virtual buttons (A)
//     go through controls.ts pressButton (ctl-10a: T retired) and accelerators (J, ctl-11a:
//     Q is LB now) through controls.ts pressAccel.
//  6. Exact-presence discipline: two contexts ⇒ presenceCount === 2 on BOTH pages in
//     beforeAll, and browser.close() in afterAll, or the NEXT spec file's presence wait
//     hangs (playwright.config.ts `workers: 1`).
//  7. dialogue.spec.ts / shop-npc.spec.ts are NOT imported from (frozen regression nets).
//     Their snap/ready/stepOne/walk helpers are re-implemented here verbatim-in-spirit —
//     the shop-npc.spec.ts precedent. The talk itself goes through the shared
//     controls.ts interactWithNpc (ctl-10a: the one helper every A-talk spec uses).
//
// ---------------------------------------------------------------------------------------
// FLAKE BUDGET
// ---------------------------------------------------------------------------------------
// Zero RNG by construction: no grass, no encounters, no recruit rolls, no heals, no
// battles. Two stochastic elements remain. elder_oak's wander is handled by the two bounded
// loops below. Runner starvation is the second: DialogueView.render() rebuilds every choice
// button on each store batch (up to ~5/s with no input), and on a starved CI runner a pointer
// click can time out without ever landing on one stable button — so precondition (a)
// dispatches its one choice activation instead (see its call site). That is not the whole
// answer: the two [data-shop-id] clicks below deliberately stay pointer clicks (they are the
// shop-open flow under test). Bounded by their test timeouts instead of 5 s, they absorb the
// starvation that reddened (a); measured under far heavier CPU throttle, they starve too.
// Expected wall clock: ~4-6 min (about 30 steps at well under 1 s each, four
// dialogue round trips, one Bag open, and five `spacetime sql` invocations — a sixth only on
// the retry escape valve). Worst case under the declared per-test timeouts (120 + 304 + 304 + 240 +
// 240 + 120 s): ~22 min.
// `just e2e` is a merge gate for every future slice. If a bound proves tight, RAISE IT WITH
// A WRITTEN JUSTIFICATION (the MAX_ENCOUNTERS precedent, recruit.spec.ts:97-123) — never
// weaken an assertion. The deflake lever of last resort is running A's and B's walks
// concurrently (Promise.all).
// HONEST NOVELTY NOTE: the quest-COMPLETION path is NEW to e2e. dialogue.spec.ts:385-451
// proves talk → advance → StartQuest and asserts the quest STILL ACTIVE at step 0;
// `quest_001` appears in no other spec, and no spec has ever driven
// `QuestComplete → grant_currency`. The bounded-loop machinery it reuses is CI-proven; the
// completion assertion itself is not yet.

// ---------------------------------------------------------------------------------------
// Snapshot shape — mirrors snapshot() in client/src/main.ts (structured-clone boundary;
// the type system cannot check across page.evaluate, so keep this in sync by hand).
// ---------------------------------------------------------------------------------------
interface Tile {
  x: number;
  y: number;
}

interface WalletSnap {
  identity: string;
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  presenceCount: number;
  characters: { entityId: string; tileX: number; tileY: number }[];
  map: { zone_id: number };
  ongoingBattle: { battleId: string; outcome: string } | null;
}

type GameWindow = { __game: () => WalletSnap };

/** One recorded DOM mutation on the shop overlay / balance node. `old` is the
 *  MutationRecord's attributeOldValue; `text` is the text a childList record ADDED. */
interface ShopLogEntry {
  k: string;
  old: string | null;
  text: string;
}

const snap = (p: Page): Promise<WalletSnap> =>
  p.evaluate(() => {
    const g = (window as unknown as GameWindow).__game();
    return {
      identity: g.identity,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      presenceCount: g.presenceCount,
      characters: g.characters,
      map: { zone_id: g.map.zone_id },
      ongoingBattle: g.ongoingBattle,
    };
  });

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => WalletSnap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** One step + a bounded wait for the AUTHORITATIVE tile to change. Every route in this
 *  file is grass-free by construction (see WORLD FACTS), so a battle here means the map
 *  or the route changed — fail loud with a pointer at the derivation instead of a
 *  mysterious timeout. */
async function stepOne(p: Page, dir: string, from: Tile): Promise<void> {
  await p.evaluate(
    (d) => (window as unknown as { __game: () => { step: (x: string) => void } }).__game().step(d),
    dir,
  );
  const result = await p.waitForFunction(
    (args: { fromX: number; fromY: number }) => {
      const g = (window as unknown as GameWindow).__game();
      if (g.ongoingBattle !== null) return 'battle';
      if (
        g.ownAuthTile !== null &&
        (g.ownAuthTile.x !== args.fromX || g.ownAuthTile.y !== args.fromY)
      ) {
        return 'moved';
      }
      return false;
    },
    { fromX: from.x, fromY: from.y },
    { timeout: 8_000 },
  );
  const outcome = (await result.jsonValue()) as 'moved' | 'battle';
  if (outcome === 'battle') {
    throw new Error(
      `wallet-balance.spec walk: unexpected wild battle stepping ${dir} from (${from.x},${from.y}) — ` +
        'every route here is grass-free by construction; re-derive it from the WORLD FACTS ' +
        'header against game-core/content/zone_maps/000-core.ron',
    );
  }
}

/** Walk a sequence of directions, re-reading the authoritative tile before each step. */
async function walk(p: Page, dirs: readonly string[]): Promise<void> {
  for (const dir of dirs) {
    const g = await snap(p);
    if (g.ownAuthTile === null) throw new Error('walk: lost the own authoritative tile');
    await stepOne(p, dir, g.ownAuthTile);
  }
}

/** A-press retries against the wandering elder_oak (ctl-10a: T retired). Each attempt first
 *  POLLS (bounded, no fixed sleep) until he stands on the faced tile (5,5) or on the post
 *  (4,5), then presses A once. He steps about once a second, so a press can lose
 *  the race and attempts are bounded (controls.ts WANDER_NPC_MAX_ATTEMPTS has the
 *  arithmetic). Each talking phase runs under TALK_PHASE_TIMEOUT_MS, which covers one
 *  worst-case talk. */
const MAX_TALK_ATTEMPTS = WANDER_NPC_MAX_ATTEMPTS;

/** A, with elder_oak in reach of the post (4,5), until the dialogue opens
 *  (controls.ts interactWithNpc asserts the post and the facing before every press). */
async function talkToElder(p: Page, playerEntityIds: readonly string[]): Promise<void> {
  await interactWithNpc(p, {
    stand: ELDER_POST,
    facing: ELDER_FACING,
    opened: p.locator('#dialogue-overlay'),
    ignoreEntityIds: playerEntityIds,
    chip: interactChip('Talk', 'elder_oak'),
    maxAttempts: MAX_TALK_ATTEMPTS,
    openWaitMs: WANDER_OPEN_WAIT_MS,
    label: 'wallet-balance talkToElder',
  });
}

/** ctl-10a: T retired — A, facing the pinned shopkeeper from (7,1). ONE press: wander_radius
 *  0 makes it deterministic (shop-npc.spec.ts's no-retry rule). 15 s: one talk round trip. */
async function talkToShopkeeper(p: Page, playerEntityIds: readonly string[]): Promise<void> {
  await interactWithNpc(p, {
    stand: SHOP_TILE,
    facing: SHOP_FACING,
    opened: p.locator('#dialogue-overlay'),
    ignoreEntityIds: playerEntityIds,
    chip: interactChip('Shop', SHOPKEEPER_NPC_ID),
    maxAttempts: 1,
    openWaitMs: 15_000,
    label: 'wallet-balance talkToShopkeeper',
  });
}

// ---------------------------------------------------------------------------------------
// The recorder (installed via addInitScript BEFORE any app script runs, on BOTH contexts).
// A PURE OBSERVER of the DOM — never a source of truth about store state (anti-pattern 1).
// All analysis lives in the assertions below, so this stays dumb and auditable.
// ---------------------------------------------------------------------------------------
const installShopBalanceRecorder = (): void => {
  const w = window as unknown as {
    __mrRecorderInstalled?: boolean;
    __mrShopLog?: ShopLogEntry[];
    __mrBalanceWrites?: number;
    __mrBalanceEverKnown?: boolean;
    __mrBalanceEverUnknown?: boolean;
    __mrBalanceTextsSeen?: string[];
  };
  w.__mrRecorderInstalled = false;
  w.__mrShopLog = [];
  w.__mrBalanceWrites = 0;
  w.__mrBalanceEverKnown = false;
  w.__mrBalanceEverUnknown = false;
  w.__mrBalanceTextsSeen = [];
  // Every DISTINCT #shop-balance text ever written or observed, '' included, uncapped (a
  // handful of values at most): the whole-session record of what the readout ever said.
  const seeText = (text: string): void => {
    const seen = w.__mrBalanceTextsSeen;
    if (seen !== undefined && !seen.includes(text)) seen.push(text);
  };

  // The log is capped: an open overlay is re-rendered ~5x/second forever (movement_tick),
  // and only the PREFIX up to the first "overlay became visible" record is analysed. No
  // shop render happens at all before the open (the batch listener early-returns while the
  // overlay is hidden, main.ts:1428), so the open sequence is always at the very front.
  // The write counter and the two sticky latches below are NOT capped.
  const LOG_CAP = 400;
  const push = (k: string, old: string | null, text: string): void => {
    const log = w.__mrShopLog;
    if (log !== undefined && log.length < LOG_CAP) log.push({ k, old, text });
  };
  const latchCheck = (): void => {
    const bal = document.getElementById('shop-balance');
    if (bal === null) return;
    const state = bal.getAttribute('data-balance-state');
    if (state === 'known' || (bal.textContent ?? '') !== '') w.__mrBalanceEverKnown = true;
    // Before the first render the node has no data-balance-state and no text: that is not
    // a reading, so only a rendered node's text is recorded.
    if (state !== null) seeText(bal.textContent ?? '');
    // The mirror latch, asserted on the BUYER: `unknown` is a legitimate state only
    // BEFORE any shop render (when the attribute is absent, not 'unknown'), so once a
    // wallet-owning player has opened the shop, a single 'unknown' write anywhere is a
    // blank the polling matchers may never happen to observe.
    if (state === 'unknown') w.__mrBalanceEverUnknown = true;
  };
  const arm = (): void => {
    const overlay = document.getElementById('shop-overlay');
    if (overlay === null) {
      // #shop-overlay is static markup in index.html, but at document-start the body is
      // not parsed yet. Retry until it exists — this arms during parsing, long before
      // main.ts (imported by the page's module script) constructs ShopView and creates #shop-balance.
      setTimeout(arm, 25);
      return;
    }
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        const el = r.target as Element;
        if (r.type === 'attributes' && el.id === 'shop-overlay' && r.attributeName === 'style') {
          push('overlay', r.oldValue, '');
        } else if (el.id === 'shop-balance') {
          if (r.type === 'attributes' && r.attributeName === 'data-balance-state') {
            // Deliberately NOT pushed into the log: the first-paint reconstruction reads
            // the TEXT channel only (see readFirstPaint). data-balance-state is still
            // OBSERVED — the two sticky latches and the write counter live here.
            w.__mrBalanceWrites = (w.__mrBalanceWrites ?? 0) + 1;
            // Sticky latches, transient-proof: this write REPLACED the recorded value,
            // so a state that existed only between two synchronous renders is still seen.
            if (r.oldValue === 'known') w.__mrBalanceEverKnown = true;
            if (r.oldValue === 'unknown') w.__mrBalanceEverUnknown = true;
          } else if (r.type === 'childList') {
            // `textContent = x` replaces the child text node wholesale, so addedNodes IS
            // the value written at that moment (and is empty for `textContent = ''`).
            let text = '';
            for (const n of Array.from(r.addedNodes)) text += n.textContent ?? '';
            push('text', null, text);
            seeText(text);
            w.__mrBalanceWrites = (w.__mrBalanceWrites ?? 0) + 1;
            if (text !== '') w.__mrBalanceEverKnown = true;
          }
        }
        // Every other record in the subtree (the for-sale / inventory list rebuilds) is
        // dropped without being pushed, so it cannot crowd out the open sequence.
      }
      latchCheck();
    });
    obs.observe(overlay, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style', 'data-balance-state'],
    });
    setInterval(latchCheck, 100); // belt, mirroring dialogue.spec.ts's latch
    latchCheck();
    w.__mrRecorderInstalled = true;
  };
  arm();
};

interface FirstPaint {
  installed: boolean;
  logLength: number;
  openIndex: number;
  /** #shop-balance textContent as written by the render that immediately PRECEDED show().
   *  `null` = no text was written to the balance node at ALL before the overlay went
   *  visible, which is itself the `:1436`-only signature (see readFirstPaint). */
  text: string | null;
  liveText: string;
}

/** Reconstruct the balance TEXT as it stood at the instant #shop-overlay became visible.
 *
 *  TEXT ONLY, deliberately. shopView.ts:97-100
 *  derives `textContent`, `hidden` and `dataset.balanceState` from ONE boolean in three
 *  adjacent statements, so within any SINGLE render `textContent === 'Gold: 350'` ⟺
 *  `balanceState === 'known'` — the state channel carried no information the text channel
 *  lacks. It was also strictly weaker: a childList record CARRIES the written text in
 *  `addedNodes` (no chaining), whereas recovering a written ATTRIBUTE value needs the next
 *  record's `oldValue` and falls back to the LIVE DOM when there is no next record — which
 *  is exactly the read-the-settled-DOM anti-pattern this recorder exists to avoid, and
 *  would have silently converted a `:1436`-only FAIL into a PASS if it ever fired.
 *  The text channel alone catches that patch: its pre-`show()` render writes '' (or, on a
 *  never-yet-rendered node, produces no childList record at all), so `text` comes back ''
 *  or `null` and the assertion is red either way. The two sticky latches read `r.oldValue`
 *  DIRECTLY and are unaffected. */
const readFirstPaint = (p: Page): Promise<FirstPaint> =>
  p.evaluate(() => {
    const w = window as unknown as {
      __mrRecorderInstalled?: boolean;
      __mrShopLog?: ShopLogEntry[];
    };
    const log = w.__mrShopLog ?? [];
    const bal = document.getElementById('shop-balance');
    const liveText = bal === null ? '' : (bal.textContent ?? '');

    // The transition to VISIBLE is the style write whose OLD value hid the overlay.
    // (index.html ships `style="display:none"`; a programmatic hide serialises as
    // `display: none;` — both collapse to `display:none` once spaces are removed.)
    const openIndex = log.findIndex(
      (e) => e.k === 'overlay' && (e.old ?? '').split(' ').join('').includes('display:none'),
    );

    // The LAST text written before that transition (overwrite-as-you-go, so no indexing).
    let text: string | null = null;
    if (openIndex >= 0) {
      for (const e of log.slice(0, openIndex)) {
        if (e.k === 'text') text = e.text;
      }
    }
    return {
      installed: w.__mrRecorderInstalled === true,
      logLength: log.length,
      openIndex,
      text,
      liveText,
    };
  });

const readBalanceWrites = (p: Page): Promise<number> =>
  p.evaluate(() => (window as unknown as { __mrBalanceWrites?: number }).__mrBalanceWrites ?? -1);

const readEverKnown = (p: Page): Promise<unknown> =>
  p.evaluate(() => (window as unknown as { __mrBalanceEverKnown?: unknown }).__mrBalanceEverKnown);

const readEverUnknown = (p: Page): Promise<unknown> =>
  p.evaluate(
    () => (window as unknown as { __mrBalanceEverUnknown?: unknown }).__mrBalanceEverUnknown,
  );

const readTextsSeen = (p: Page): Promise<unknown> =>
  p.evaluate(() => (window as unknown as { __mrBalanceTextsSeen?: unknown }).__mrBalanceTextsSeen);

interface BalanceReading {
  state: string | null;
  text: string;
  hidden: boolean;
  overlayText: string;
}

/** THE SAME reading for both identities (vacuity argument (i)): one helper, one run, one
 *  module — it must return known/`Gold: 350` for A and known/`Gold: 200` for B, which is
 *  what makes B's negative a demonstration that the machinery DISTINGUISHES the owners
 *  rather than rendering one shared value. `overlayText` is textContent (never innerText,
 *  which would silently drop a `hidden` balance node and make a `Gold:` exclusion vacuous). */
const readBalance = (p: Page): Promise<BalanceReading> =>
  p.evaluate(() => {
    const bal = document.getElementById('shop-balance');
    const ov = document.getElementById('shop-overlay');
    return {
      state: bal === null ? null : bal.getAttribute('data-balance-state'),
      text: bal === null ? '' : (bal.textContent ?? ''),
      // TS 6 lib.dom types `hidden` as boolean | 'until-found'; the app only ever
      // assigns booleans, and 'until-found' still means not-shown, so coerce.
      hidden: bal === null ? true : bal.hidden !== false,
      overlayText: ov === null ? '' : (ov.textContent ?? ''),
    };
  });

// ---------------------------------------------------------------------------------------
// Server truth via `spacetime sql` (precedent: recruit.spec.ts:934-979, pvp-full.spec.ts:612-646,
// rename.spec.ts:88-110). `player_wallet` is PRIVATE, but the CLI runs as the module OWNER,
// which can still read the table directly (ADR-0087:100 — the closed channel is client
// SUBSCRIPTIONS, not owner queries). Failures are HARD failures, never warn-and-continue.
//
// ⚠ EVERY WALLET ASSERTION MUST BE IDENTITY-SCOPED. `global-setup.ts` republishes with
// --delete-data ONCE PER RUN, `workers: 1`, and every spec file of the same Playwright
// process (one shard) shares that one database, in alphabetical order. An earlier file of
// the shard can have paid other identities: `recruit.spec.ts` wins wild battles
// (battle.rs:1074 pays `bst/10` per KO, accumulating) and `dialogue.spec.ts`'s
// advance-retry path can itself complete quest_001 (200 + 150 = 350), and every identity
// that ever joined owns a row of at least the kit's 200. So `player_wallet` is NOT a
// one-row table here, and a substring test like `output.includes('350')` passes on ANY
// foreign balance containing "350" (350 / 1350 / 3502 / …) while A's own row reads 200.
// The parse below therefore looks up A's row BY IDENTITY and asserts THAT row's balance.
//
// Only `server`/`db`/`query` are interpolated into the shell string and all three are
// charset-validated first (literal regexes only — never new RegExp(dynamic)).
// ---------------------------------------------------------------------------------------
function sqlQuery(query: string, label: string): string {
  const server = process.env.STDB_SERVER ?? 'local';
  const db = process.env.VITE_STDB_DB ?? 'monster-realm';
  if (!/^[A-Za-z0-9:/._-]+$/.test(server) || !/^[A-Za-z0-9_-]+$/.test(db)) {
    throw new Error(
      `${label}: STDB_SERVER/VITE_STDB_DB failed charset validation: ${server} ${db}`,
    );
  }
  // Defense in depth: every call site passes a literal, and this keeps it that way —
  // no quote, backtick, $ or ; can reach the shell through the query slot.
  if (!/^[A-Za-z0-9_ *]+$/.test(query)) {
    throw new Error(`${label}: refusing to run a non-literal-shaped sql query: ${query}`);
  }
  try {
    return execSync(`spacetime sql -s ${server} ${db} "${query}"`, {
      encoding: 'utf8',
      timeout: 15_000,
    });
  } catch (err) {
    throw new Error(
      `${label}: spacetime sql could not run (CLI/infra failure, not a row mismatch): ` +
        `${(err as Error).message}`,
    );
  }
}

/** lowercase + strip a leading '0x'. `spacetime sql` renders Identity as '0x' + 64
 *  lowercase hex (resolved empirically); `__game().identity` is the SDK's
 *  `Identity.toHexString()`. Normalising both ends makes the comparison prefix-agnostic.
 *  (ranked-forfeit.spec.ts / rename.spec.ts:77-84 precedent.) */
function normalizeIdentity(id: string): string {
  let s = id.toLowerCase();
  if (s.startsWith('0x')) s = s.slice(2);
  return s;
}

/** Parse `spacetime sql` stdout (the pinned 2.6.0 CLI has no --json mode) into row
 *  objects keyed by column name. Fixed-width pipe table: header, a `-+-` separator, then
 *  one line per row; header + separator + zero rows is a valid EMPTY result.
 *  Re-implemented verbatim-in-spirit from scripts/playtest-report.mjs:113-138 (that file is
 *  a repo-root .mjs outside client/tsconfig's include, and its own eval pins its behaviour).
 *  An unrecognised shape THROWS rather than returning [] — a silent [] would turn every
 *  identity lookup below into a vacuous "no such row". */
function parseSqlTable(stdout: string, label: string): Record<string, string>[] {
  // shift() (rather than [0]/[1]) so the undefined-ness is in the type under every
  // tsconfig, with or without noUncheckedIndexedAccess; what remains in `lines` after the
  // two shifts is exactly the data rows.
  const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
  const header = lines.shift();
  const separator = lines.shift();
  if (header === undefined || separator === undefined || !/^[-+]+$/.test(separator.trim())) {
    throw new Error(
      `${label}: unrecognised \`spacetime sql\` table shape (expected a header line then a ` +
        `-+- separator). Got: ${stdout.slice(0, 400)}`,
    );
  }
  const columns = header.split('|').map((c) => c.trim());
  return lines.map((line) => {
    const cells = line.split('|').map((c) => c.trim());
    const row: Record<string, string> = {};
    columns.forEach((col, i) => {
      row[col] = cells[i] ?? '';
    });
    return row;
  });
}

/** The `player_wallet` balance cell for ONE identity, or undefined when that identity owns
 *  no row. This is the ONLY wallet reader in this file: every assertion is scoped to a row
 *  the test itself created, never to the shared table's contents (see the ⚠ note above). */
function walletBalanceFor(identityHex: string, label: string): string | undefined {
  const rows = parseSqlTable(sqlQuery('SELECT * FROM player_wallet', label), label);
  const wanted = normalizeIdentity(identityHex);
  const row = rows.find((r) => normalizeIdentity(r.owner_identity ?? '') === wanted);
  return row === undefined ? undefined : row.balance;
}

/** Open the quest log, poll for `wanted`-ness of `questId`, close it again.
 *  ANTI-VACUITY: a quest log that never OPENED must not read as "the quest is gone", so
 *  the visibility of #quest-log-overlay is asserted before the list is read. ctl-11a: J (Q is
 *  LB now) opens the Journal through the main menu and is denied while a dialogue frame is the
 *  top of the stack, so callers must dismiss the dialogue overlay first. */
async function questLogShows(
  p: Page,
  questId: string,
  wanted: boolean,
  timeout: number,
): Promise<boolean> {
  await pressAccel(p, 'J');
  // ANTI-VACUITY GUARD — assert the overlay's OPEN STATE, never `toBeVisible()`.
  //
  // `toBeVisible()` here is a trap that makes this helper unconditionally red in exactly
  // the case it exists for. `client/index.html:16-18` gives #quest-log-overlay one child,
  // #quest-log-list, so with ZERO <li> the div's box is 1280x0 — and Playwright treats a
  // zero bounding box as hidden no matter what `display` says. Measured: quest active =>
  // {display:"block", h:18} passes; quest completed => {display:"block", h:0} FAILS after
  // the full timeout. Since this helper is called with wanted=false precisely when
  // quest_001 has left the log, and A is a fresh identity owning no other quest, the list
  // is ALWAYS empty at that call and the guard could never pass. (dialogue.spec.ts:388
  // never hit this because it only ever reads a log that still CONTAINS a quest.)
  //
  // The intent is preserved, not weakened: a log that never opened must not be allowed to
  // read as "the quest is gone". We assert the same thing QuestLogView itself defines as
  // open (`questLogView.ts:16-35` sets the INLINE style.display to 'block' on render and
  // 'none' on hide; its own `visible` getter reads that inline property), which is
  // independent of how tall the rendered content happens to be.
  const opened = await p
    .waitForFunction(
      () => document.getElementById('quest-log-overlay')?.style.display === 'block',
      undefined,
      { timeout: 15_000 },
    )
    .then(() => true)
    .catch(() => false);
  expect(
    opened,
    'J must open #quest-log-overlay (inline style.display === "block", per ' +
      'questLogView.ts:21) — a log that never opened would make the "quest_001 has left ' +
      'the log" reading VACUOUS, and J is denied while a dialogue frame is the top of the ' +
      'stack, so an undismissed dialogue overlay lands here',
  ).toBe(true);
  const held = await p
    .waitForFunction(
      (args: { q: string; want: boolean }) => {
        const list = document.getElementById('quest-log-list');
        if (list === null) return false;
        return (list.textContent ?? '').includes(args.q) === args.want;
      },
      { q: questId, want: wanted },
      { timeout },
    )
    .then(() => true)
    .catch(() => false);
  await p.keyboard.press('Escape');
  // Same reasoning inverted: `toBeHidden()` would pass VACUOUSLY on an empty log even if
  // Escape did nothing, because a zero-height box already reads as hidden. Assert the
  // inline closed state instead, so this really does prove the overlay was dismissed
  // before the caller walks on with the world in an unknown overlay state.
  const closed = await p
    .waitForFunction(
      () => document.getElementById('quest-log-overlay')?.style.display === 'none',
      undefined,
      { timeout: 15_000 },
    )
    .then(() => true)
    .catch(() => false);
  expect(
    closed,
    'Escape (Start) must close #quest-log-overlay (inline style.display === "none", per ' +
      'questLogView.ts:35) — leaving it open would suppress the next A talk / J, which ' +
      'act only at a bare world base',
  ).toBe(true);
  return held;
}

/** Grass-free, warp-free: A's zone 0 spawn (1,1) → the elder talk post (4,5). It ends on an
 *  East step, which faces the elder's home (5,5) (see WORLD FACTS). */
const A_TO_ELDER: readonly string[] = [
  'South', // (1,2)
  'South', // (1,3)
  'East', // (2,3)
  'South', // (2,4)
  'South', // (2,5) — beside the warp (1,5), never on it
  'East', // (3,5)
  'East', // (4,5) — facing East, toward (5,5)
];
const ELDER_POST: Tile = { x: 4, y: 5 };
const ELDER_FACING: Dir = 'East';
/** A: (4,5) → west along row y=5 to (1,5). The final West step IS the warp to zone 1 (1,5).
 *  Row y=5 is floor for x=1..6 (grass starts at x=7), so every step is grass-free; a
 *  wandering elder_oak in his disc never blocks (characters do not collide). */
const A_TO_WARP: readonly string[] = [
  'West', // (3,5)
  'West', // (2,5)
  'West', // (1,5) — WARP → zone 1 (1,5)
];
/** B: zone 0 spawn (1,1) → the warp tile (1,5), straight down column x=1. B never presses A
 *  in zone 0 (its only keys there open, page and close the Bag) — it must never talk to
 *  elder_oak (a quest_001 completion would lift B to 350 and destroy the whole 11r-e-8 and
 *  eo-1.10 premise). */
const B_TO_WARP: readonly string[] = [
  'South', // (1,2)
  'South', // (1,3)
  'South', // (1,4)
  'South', // (1,5) — WARP → zone 1 (1,5)
];
/** Zone 1: the warp landing (1,5) → the shop post (7,1): up column x=1 to (1,1), then east
 *  along row y=1 (both floor, grass-free). ctl-10a: T retired — the old stop (6,1)
 *  (Manhattan 2) is no longer interactive; the final East step lands on (7,1) FACING the
 *  shopkeeper at (8,1). */
const ZONE1_TO_SHOPKEEPER: readonly string[] = [
  'North', // (1,4) — off the return-warp tile
  'North', // (1,3)
  'North', // (1,2)
  'North', // (1,1)
  'East', // (2,1)
  'East', // (3,1)
  'East', // (4,1)
  'East', // (5,1)
  'East', // (6,1)
  'East', // (7,1) — facing East, toward the shopkeeper at (8,1)
];
const SHOP_TILE: Tile = { x: 7, y: 1 };
const SHOP_FACING: Dir = 'East';
/** The seeded npc_id, which the interact chip names (npcs/000-core.ron). */
const SHOPKEEPER_NPC_ID = 'tideglass_shopkeeper';

const QUEST_ID = 'quest_001';
const QUEST_CHOICE = 'I seek a quest.';
const SHOPKEEPER_GREETING = 'Hello, customer!';
const SHOP_NAME = 'Pebble Town Shop';
/** A's readout: the starter kit's 200 + quest_001's reward.currency 150. */
const EXPECTED_BALANCE_TEXT = 'Gold: 350';
/** B's readout, and A's server balance before the quest pays: the starter kit's 200 alone. */
const KIT_BALANCE = '200';
const KIT_BALANCE_TEXT = `Gold: ${KIT_BALANCE}`;
/** A's server balance after quest_001 completes: 200 + 150. */
const QUEST_PAID_BALANCE = '350';
/** The kit's Bag rows (game-core/content/items/000-core.ron: item 1 Lure Berry is Bait — a
 *  recruit bonus; item 3 Antidote is Medicine — a cured status), in the catalog's row format. */
const KIT_BERRY_ROW_TEXT = tf('raising.inventory.item', { name: 'Lure Berry', count: 2 });
const KIT_ANTIDOTE_ROW_TEXT = tf('raising.inventory.item', { name: 'Antidote', count: 1 });
/** Bounded retries per quest phase. Elder_oak wanders, so a talk ("too far away") or an
 *  advance (walked_away) can be refused, and the phase must be able to retry. The ADVANCE
 *  refusal the wander causes here is the range one ("walked too far away", logged
 *  walked_away): it writes nothing, the client then sends dismiss_dialogue, whose
 *  server-side row delete hides the overlay, so that attempt ends without spending its
 *  full 20 s hidden-wait and the next one talks to the elder again.
 *  ARITHMETIC, stated honestly: an attempt normally costs a few seconds (the wait for the
 *  elder in reach of the post — 1.7 s on average — one talk round trip, one dismiss, one
 *  quest-log read), so the expected phase sits well inside TALK_PHASE_TIMEOUT_MS. Its
 *  THEORETICAL worst case — every internal bound below running to its limit — is ~257 s for
 *  ONE attempt of phase (a) (184 s talkToElder + 10 npc-name + 5 dispatch + 20 hidden + 38
 *  quest log) and ~244 s for one of phase (b) (184 + 20 hidden + 40 quest log), so a phase
 *  in which two attempts fully degrade trips the TEST timeout rather than this loop bound.
 *  Both are red and neither can false-pass; this bound exists to give the FAST failure a
 *  named diagnosis, not to cap the phase. */
const MAX_QUEST_ATTEMPTS = 5;
/** Per talking phase: one worst-case talk (WANDER_TALK_BUDGET_MS) plus the phase's own work. */
const TALK_PHASE_TIMEOUT_MS = WANDER_TALK_BUDGET_MS + 120_000;

test.describe
  .serial('11r-e (ADR-0169) — the shop overlay shows YOUR gold, and only yours', () => {
    let browser: Browser;
    let ctxA: BrowserContext;
    let ctxB: BrowserContext;
    let a: Page;
    let b: Page;
    /** Both players' own entity ids — everything else in `characters` is an NPC. */
    let playerEntityIds: string[] = [];
    let identityA = '';
    let identityB = '';
    /** Set when a retry's re-talk completed quest_001 before the log could be re-read —
     *  the one race the two-phase loop structure cannot otherwise absorb. Server truth
     *  (`spacetime sql`), never the client UI under test, decides it. */
    let questGrantedDuringRetry = false;
    /** Baseline captured in the 11r-e-6 test; the 11r-e-7 test diffs against it. */
    let balanceWritesAtOpen = -1;

    test.beforeAll(async () => {
      // A hook's default timeout is the config `timeout` (45 s); this one can legitimately
      // spend two 30 s ready-waits plus two 30 s presence-waits under CI load.
      test.setTimeout(150_000);
      browser = await chromium.launch();
      ctxA = await browser.newContext();
      ctxB = await browser.newContext();
      await ctxA.addInitScript(installShopBalanceRecorder);
      await ctxB.addInitScript(installShopBalanceRecorder);
      a = await ctxA.newPage();
      b = await ctxB.newPage();
      await a.goto('/');
      await b.goto('/');
      await ready(a);
      await ready(b);
      // Exact-presence discipline: converge to exactly 2 players on BOTH pages.
      await a.waitForFunction(
        () => (window as unknown as GameWindow).__game().presenceCount === 2,
        null,
        { timeout: 30_000 },
      );
      await b.waitForFunction(
        () => (window as unknown as GameWindow).__game().presenceCount === 2,
        null,
        { timeout: 30_000 },
      );
      const ga = await snap(a);
      const gb = await snap(b);
      if (ga.ownEntityId === null || gb.ownEntityId === null) {
        throw new Error('beforeAll: own entity ids must be resolved after ready()');
      }
      playerEntityIds = [ga.ownEntityId, gb.ownEntityId];
      identityA = ga.identity;
      identityB = gb.identity;
      if (identityA === identityB) {
        throw new Error('beforeAll: the two contexts share an identity — B is not a second player');
      }
    });

    test.afterAll(async () => {
      // Clean disconnects, or the next spec file's exact-presence wait hangs (workers: 1).
      await browser.close();
    });

    // -------------------------------------------------------------------------
    // Setup: A walks the grass-free path to the elder talk post (ctl-10a: T retired).
    // -------------------------------------------------------------------------
    test('setup: A walks (1,1) → (4,5), grass-free and battle-free', async () => {
      test.setTimeout(120_000);
      const start = await snap(a);
      expect(start.ownAuthTile, 'A spawns with an authoritative tile').not.toBeNull();
      expect(start.ownAuthTile).toEqual({ x: 1, y: 1 });
      expect(start.map.zone_id, 'A spawns in zone 0').toBe(0);
      // The recorders must be armed before anything can be missed (anti-vacuity for every
      // first-paint / sticky-latch assertion below). They arm during HTML parsing, so this
      // is already true by the time __game() is ready — the wait is a bounded belt.
      for (const p of [a, b]) {
        await p.waitForFunction(
          () =>
            (window as unknown as { __mrRecorderInstalled?: unknown }).__mrRecorderInstalled ===
            true,
          null,
          { timeout: 15_000 },
        );
      }
      expect(
        await readEverKnown(b),
        "B's sticky latch starts false — a latch that began true would make its negative vacuous",
      ).toBe(false);
      expect(
        await readTextsSeen(b),
        "B's whole-session text record starts empty — B has not rendered a shop yet",
      ).toEqual([]);

      // SERVER TRUTH before anything pays: both fresh identities hold exactly the starter
      // kit's 200, so A's 350 below is 200 + quest_001's 150 and B's 200 is the kit alone.
      expect(
        walletBalanceFor(identityA, 'setup'),
        `A's player_wallet row must read the starter kit's 200 before the quest (A=${identityA})`,
      ).toBe(KIT_BALANCE);
      expect(
        walletBalanceFor(identityB, 'setup'),
        `B's player_wallet row must read the starter kit's 200 (B=${identityB})`,
      ).toBe(KIT_BALANCE);

      await walk(a, A_TO_ELDER);
      const done = await snap(a);
      expect(done.ownAuthTile).toEqual(ELDER_POST);
      expect(done.ongoingBattle, 'the post path is grass-free').toBeNull();
    });

    // -------------------------------------------------------------------------
    // Precondition (a): A STARTS quest_001.
    //   talk → activate "I seek a quest." → advance_dialogue applies
    //   StartQuest("quest_001") → the quest log shows it at step 0.
    // A SUCCESSFUL advance hides the overlay (next_node None ends the dialogue). Three kinds
    // of refused advance end the conversation, each its own refusal: out of range ("walked
    // too far away", logged walked_away), another zone (logged wrong_zone) and the NPC gone
    // ("npc not found" / "npc character not found"). With A on the post in zone 0 and
    // elder_oak never removed, this phase can meet only the range one. It writes nothing;
    // the client then sends dismiss_dialogue, whose server-side row delete hides the
    // overlay, so the quest log lacks quest_001 and the next attempt talks to the elder
    // again. An attempt
    // whose overlay does not hide in time is treated as a failed attempt rather than
    // failing the test.
    // ESCAPE VALVE (the one race two sequential loops cannot absorb): if an attempt's
    // advance SUCCEEDED but its hidden-wait or log-read timed out, the NEXT attempt's
    // re-talk COMPLETES the quest — the log would then never be observed containing
    // quest_001 and this phase would fail although the 150 gold was granted. Server truth
    // decides: if A's player_wallet row reads 350 (the kit's 200 + 150), the grant has
    // happened and phase (b) is skipped. The row's existence proves nothing: the kit wrote
    // it at join. (Deviation from plan R9's pure two-loop form, deliberately narrow.)
    // -------------------------------------------------------------------------
    test('precondition (a): A starts quest_001 via the elder_oak dialogue choice', async () => {
      test.setTimeout(TALK_PHASE_TIMEOUT_MS);
      const overlay = a.locator('#dialogue-overlay');
      let started = false;
      const hiddenWaitMs = 20_000;
      // A per-attempt trail, printed to stdout as it happens (a throw or the test timeout
      // would otherwise lose it; a clean first attempt prints nothing) and repeated in the
      // final failure message. Via sendGuarded, a rejected reducer call and a frozen-link call
      // each log one `[status] <where>: <reason>` line, printed on arrival and sliced per
      // attempt; a call never made logs nothing. #status is never read for this: it is sticky,
      // so it would pin an older refusal on a later attempt and make two identical refusals
      // in a row look like none. In the trail, `dispatched` only means a click event was fired
      // at a matching node, so `dispatched` + `overlay still open` + `[status] lines: none`
      // means either that no reducer call resulted, or that the advance was accepted and its
      // row delete had not reached this client; in that case the following attempts quote
      // `advance: no active conversation`, because the server row is already gone.
      const logLine = (line: string): void => {
        console.log(`wallet-balance precondition (a): ${line}`);
      };
      const statusLines: string[] = [];
      const onConsole = (msg: ConsoleMessage): void => {
        const text = msg.text();
        if (!text.startsWith('[status]')) return;
        statusLines.push(text);
        logLine(text);
      };
      const trail: string[] = [];
      a.on('console', onConsole);

      try {
        for (let attempt = 0; attempt < MAX_QUEST_ATTEMPTS && !started; attempt++) {
          const statusFrom = statusLines.length;
          if (!(await overlay.isVisible())) {
            await talkToElder(a, playerEntityIds);
          }
          await expect(a.locator('#dialogue-npc-name')).toHaveText('elder_oak', {
            timeout: 10_000,
          });
          // No wait for the elder here: the talk is admitted within TALK_RANGE of him, and an
          // open conversation pins him there for as long as it is open and A stays on the
          // post, so the server's walked_away re-check holds.
          // DISPATCHED, deliberately not a pointer click — do not "restore" one here.
          // DialogueView.render() rebuilds every choice button on each store batch, and a
          // pointer click needs one node to stay attached and stable across animation frames,
          // which a starved CI runner may not see within 5 s. dispatchEvent resolves the node
          // and fires a bubbling click in ONE page task; the pointer source on #game-screen
          // routes it as a real click (a seek plus A through the dialogue screen), which relies on
          // that source listening for `click`. A click during the text reveal only finishes the
          // reveal; the next attempt's click then advances. Pointer reachability is
          // covered by dialogue.spec.ts's 13.5c-5 test, which presses this same choice with a
          // real pointer and must STAY a pointer press: copying this dispatch there would
          // leave no pointer press on a dialogue choice anywhere.
          // The overlay can vanish between isVisible() and this dispatch (an earlier attempt's
          // slow row-delete landing); a hidden overlay's stale button routes nothing, and the
          // hidden-wait below recovers.
          const dispatchResult = await a
            .locator('#dialogue-choices')
            .getByText(QUEST_CHOICE, { exact: true })
            .dispatchEvent('click', undefined, { timeout: 5_000 })
            .then(() => 'dispatched')
            .catch((err: unknown) => `NOT dispatched (${String(err).split('\n')[0]})`);
          const hidden = await overlay
            .waitFor({ state: 'hidden', timeout: hiddenWaitMs })
            .then(() => true)
            .catch(() => false);
          let outcome = `overlay still open after ${hiddenWaitMs / 1000} s`;
          if (hidden) {
            started = await questLogShows(a, QUEST_ID, true, 8_000);
            outcome = `overlay hid, quest log ${started ? 'shows' : 'lacked'} ${QUEST_ID}`;
          }
          if (hidden && !started) {
            // Identity-scoped: A is a fresh identity created in this file's beforeAll whose
            // row holds the kit's 200 (asserted in setup), so 350 under A's OWN identity can
            // only have come from quest_001's grant.
            questGrantedDuringRetry =
              walletBalanceFor(identityA, 'precondition (a)') === QUEST_PAID_BALANCE;
          }
          const attemptStatus = statusLines.slice(statusFrom).map((line) => JSON.stringify(line));
          const entry =
            `attempt ${attempt + 1}: choice ${dispatchResult}; ${outcome}; ` +
            `[status] lines: ${attemptStatus.length > 0 ? attemptStatus.join(', ') : 'none'}`;
          trail.push(entry);
          if (!started) logLine(entry);
          if (questGrantedDuringRetry) break;
        }
      } finally {
        a.off('console', onConsole);
      }

      expect(
        started || questGrantedDuringRetry,
        `quest_001 was neither started nor already completed after ${MAX_QUEST_ATTEMPTS} attempts. ` +
          "Contract: game-core/content/dialogue_trees/000-core.ron elder_oak_talk's choice " +
          `"${QUEST_CHOICE}" carries effects: [StartQuest("${QUEST_ID}")], and ` +
          'server-module/src/npc.rs apply_effects_to_db inserts the player_quest row at step 0.' +
          `\nPer attempt:\n  ${trail.join('\n  ')}`,
      ).toBe(true);
      if (started) {
        // Exact li text — kills a stepIndex mismapping and a displayName drift.
        await pressAccel(a, 'J');
        await expect(a.locator('#quest-log-overlay')).toBeVisible({ timeout: 15_000 });
        await expect(a.locator('#quest-log-list li').filter({ hasText: QUEST_ID })).toHaveText(
          `${QUEST_ID} (step 0)`,
        );
        await a.keyboard.press('Escape');
        await expect(a.locator('#quest-log-overlay')).toBeHidden({ timeout: 15_000 });
      }
    });

    // -------------------------------------------------------------------------
    // Precondition (b): a SECOND talk completes quest_001 ⇒ exactly 150 gold (200 → 350).
    //   npc.rs:269-277 fires the Talked trigger inside `talk` itself, and
    //   npc.rs:174-183's QuestComplete arm deletes the player_quest row AND calls
    //   grant_currency in the SAME arm. npc.rs:175 is the module's only player_quest
    //   delete, so "quest_001 left the log" is an EXACT server-side witness of the grant.
    // The final assertion is server truth (`spacetime sql`), deliberately independent of
    // the client render path this whole spec is testing.
    // -------------------------------------------------------------------------
    test('precondition (b): a second talk completes quest_001 ⇒ server-side balance 350', async () => {
      test.setTimeout(TALK_PHASE_TIMEOUT_MS);
      const overlay = a.locator('#dialogue-overlay');
      let completed = questGrantedDuringRetry;

      for (let attempt = 0; attempt < MAX_QUEST_ATTEMPTS && !completed; attempt++) {
        if (!(await overlay.isVisible())) {
          await talkToElder(a, playerEntityIds);
        }
        // Do NOT click the choice here: the completion happens in `talk` itself. (Clicking
        // would be harmless anyway — StartQuest is idempotent against done_quests — but
        // the dismiss is what the quest-log read needs.)
        await a.keyboard.press('Escape');
        const hidden = await overlay
          .waitFor({ state: 'hidden', timeout: 20_000 })
          .then(() => true)
          .catch(() => false);
        if (!hidden) continue;
        completed = await questLogShows(a, QUEST_ID, false, 10_000);
      }

      expect(
        completed,
        `quest_001 did not leave A's quest log after ${MAX_QUEST_ATTEMPTS} talk attempts. ` +
          'Contract: game-core/content/quests/000-core.ron gives quest_001 the single step ' +
          'trigger Talk(npc_id: "elder_oak"), and server-module/src/npc.rs:174-183 deletes the ' +
          'player_quest row and calls grant_currency(reward.currency = 150) in the same arm.',
      ).toBe(true);

      // SERVER TRUTH — the precondition for 11r-e-6 stated as an assertion, not as prose.
      // ONE identity-scoped read: A's OWN row's balance cell. A substring test over the
      // whole table would pass on any foreign balance containing "350" left behind by an
      // earlier spec file in this shared --delete-data database (see the ⚠ note above
      // sqlQuery) while A's own row read 200.
      expect(
        walletBalanceFor(identityA, 'precondition (b)'),
        `A's OWN server-side player_wallet row must read exactly 350 before the shop ` +
          'assertions mean anything (the starter kit 200 + quest_001 reward.currency 150; ' +
          `A=${identityA}). 200 here = the QuestComplete arm never ran; any other number = ` +
          'the faucet or the kit is not the one this spec derives its expectation from.',
      ).toBe(QUEST_PAID_BALANCE);
    });

    // -------------------------------------------------------------------------
    // 11r-e-6 + 11r-e-9 (A): the player sees their OWN real balance — at FIRST PAINT
    // and settled — in a demonstrably populated catalogue.
    //
    // KILLS: the slice being inert; a subscription wired but the store never fed; a store
    // fed but no call site passing it; and — uniquely, via the first-paint reconstruction
    // — the `:1436`-only 2-of-3 patch that a retrying matcher cannot see (see the header
    // truth table).
    // The overlay is LEFT OPEN for the 11r-e-7 test.
    // -------------------------------------------------------------------------
    test('11r-e-6/9: A opens the shop and #shop-balance reads exactly "Gold: 350" (first paint AND settled)', async () => {
      test.setTimeout(240_000);
      await walk(a, A_TO_WARP);
      // The warp is server-authoritative and asynchronous w.r.t. the step ack: poll the
      // client's ACTIVE zone map rather than assuming it flipped with the tile.
      await a.waitForFunction(
        () => (window as unknown as GameWindow).__game().map.zone_id === 1,
        null,
        { timeout: 20_000 },
      );
      const warped = await snap(a);
      expect(warped.ownAuthTile, 'the warp lands on zone 1 (1,5)').toEqual({ x: 1, y: 5 });
      await walk(a, ZONE1_TO_SHOPKEEPER);
      const atShop = await snap(a);
      expect(atShop.ownAuthTile, 'A stands on the shop post beside the shopkeeper').toEqual(
        SHOP_TILE,
      );
      expect(atShop.map.zone_id, 'the return warp at zone 1 (1,5) must not have re-fired').toBe(1);
      expect(atShop.ongoingBattle, 'the zone-1 leg is grass-free').toBeNull();

      // Greet-then-shop: A (facing the shopkeeper; ctl-10a: T retired) sends `talk`; the
      // [data-shop-id] action opens the shop through a dismissDialogue round trip (never two
      // overlays at once).
      await talkToShopkeeper(a, playerEntityIds);
      await expect(a.locator('#dialogue-node-text')).toHaveText(SHOPKEEPER_GREETING);
      const shopButton = a.locator('[data-shop-id]');
      await expect(shopButton).toBeVisible({ timeout: 10_000 });
      // A double click: a click during the greeting's text reveal only finishes the reveal, and a
      // second one inside the resend guard sends nothing more, so this opens the shop exactly once
      // whether or not the reveal is still running (ts-6b-5.1).
      await shopButton.dblclick();
      await expect(a.locator('#shop-overlay')).toBeVisible({ timeout: 20_000 });
      await expect(a.locator('#dialogue-overlay')).toBeHidden({ timeout: 20_000 });

      // --- 11r-e-9: the catalogue is POPULATED (the anti-vacuity control) --------------
      await expect(a.locator('#shop-title')).toHaveText(SHOP_NAME, { timeout: 15_000 });
      expect(
        await a.locator('#shop-for-sale li').count(),
        '11r-e-9: the bound shop must render at least one stock row',
      ).toBeGreaterThanOrEqual(1);
      expect(
        await a.locator('#shop-for-sale button[data-item-id]').count(),
        '11r-e-9: at least one stock row must carry a Buy button',
      ).toBeGreaterThanOrEqual(1);
      const forSaleText = (await a.locator('#shop-for-sale').textContent()) ?? '';
      expect(forSaleText.includes('gold'), '11r-e-9: stock rows are PRICED').toBe(true);
      expect(forSaleText.includes('Nothing for sale.')).toBe(false);

      // --- 11r-e-6, settled ------------------------------------------------------------
      const balance = a.locator('#shop-balance');
      await expect(
        balance,
        '11r-e-6: #shop-balance must be VISIBLE for a player with a known balance',
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        balance,
        '11r-e-6: the readout is exactly `Gold: ${amount}` (shopModel.ts:78) for the ' +
          'server-authoritative 350 (the starter kit 200 + quest_001 150)',
      ).toHaveText(EXPECTED_BALANCE_TEXT, { timeout: 15_000 });
      await expect(balance).toHaveAttribute('data-balance-state', 'known');
      const reading = await readBalance(a);
      expect(reading.hidden, '11r-e-6: the known arm un-hides the node').toBe(false);
      expect(reading.state).toBe('known');
      expect(reading.text).toBe(EXPECTED_BALANCE_TEXT);

      // --- 11r-e-6, FIRST PAINT ------------------------------------------
      const fp = await readFirstPaint(a);
      expect(fp.installed, 'the recorder must be installed (anti-vacuity)').toBe(true);
      expect(
        fp.openIndex,
        'no "#shop-overlay became visible" mutation was recorded — the recorder missed the ' +
          `open, so the first-paint tooth would be vacuous. log=${JSON.stringify(fp).slice(0, 400)}`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        fp.text,
        '11r-e-6 FIRST PAINT: the render that ran immediately BEFORE shopView.show() must ' +
          "already carry the balance. '' here — or null, meaning that render wrote no text " +
          'to the node at all — is the `:1436`-only 2-of-3 patch: the ' +
          'dialogue listener at main.ts:1378 rendered without store.ownWallet(identity) and the ' +
          'shop batch listener papered over it in the same synchronous flushBatch turn. ' +
          `Recorded: ${JSON.stringify(fp).slice(0, 400)}`,
      ).toBe(EXPECTED_BALANCE_TEXT);

      // Baseline the 11r-e-7 test diffs against.
      balanceWritesAtOpen = await readBalanceWrites(a);
      expect(
        balanceWritesAtOpen,
        'the recorder must have counted the open renders (anti-vacuity for 11r-e-7)',
      ).toBeGreaterThan(0);
      // A's overlay is deliberately LEFT OPEN from here on.
    });

    // -------------------------------------------------------------------------
    // 11r-e-8 + 11r-e-9 + eo-1.10 (B): a fresh second identity holds the starter kit and
    // reads its own 200, never A's 350.
    //
    // KILLS: any RENDER path that puts another player's balance on screen — a store keyed
    // as a Map over identities that surfaces the first row it holds, an `ownWallet` call
    // replaced by a raw slot read, a fabricated default anywhere between the view and the
    // DOM. And (eo-1.10) a join that grants no kit, a partial kit, or the wrong counts: the
    // Bag rows and the readout are read exactly.
    //
    // DOES NOT KILL a dropped owner FILTER inside store.ownWallet, and must never be
    // described as if it did (the header says the same, and ADR-0169 D8 is the SSOT):
    // with the server view correctly scoped, B's slot holds only B's row, so `ownWallet`
    // returns it with or without its `slot.ownerIdentity === identity` test. That mutant
    // is killed by store.test.ts S1/S4.
    // Hence 11r-e-9 in the same test, the shared readBalance() helper, and the server-truth
    // queries below.
    // -------------------------------------------------------------------------
    test('11r-e-8/9 + eo-1.10: fresh B lists the starter kit in its Bag, opens the same shop and reads its own "Gold: 200", never A\'s', async () => {
      test.setTimeout(240_000);
      const startB = await snap(b);
      expect(startB.ownAuthTile, 'B spawns at (1,1) in zone 0').toEqual({ x: 1, y: 1 });
      expect(startB.map.zone_id).toBe(0);

      // --- eo-1.10: before B walks anywhere, its Bag lists the starter kit -------------
      // Inventory opens by its accelerator I, on its first pocket (Bait); RB pages the
      // pockets, which are ordered by the lowest item id they define: Bait (1), Food (2),
      // Medicine (3). Each pocket's list holds one row per owned item.
      await closeAll(b);
      await pressAccel(b, 'I');
      await expect(b.locator('[data-testid="raising-title"]'), 'I opens the Inventory').toBeVisible(
        { timeout: 15_000 },
      );
      await expect(b.locator('#bag-tab-bait'), 'it opens on Bait').toHaveAttribute(
        'aria-selected',
        'true',
      );
      const bagRows = b.locator('#bag-list [role="option"]');
      await expect(
        b.locator(`#${navItemId('bag', 'bait', '1')}`),
        'eo-1.10: the Bait pocket lists the kit Lure Berries (item 1, count 2)',
      ).toHaveText(KIT_BERRY_ROW_TEXT, { timeout: 15_000 });
      await expect(bagRows, 'eo-1.10: Bait holds the one kit stack and nothing else').toHaveCount(
        1,
      );
      await pressButton(b, 'RB');
      await expect(b.locator('#bag-tab-food')).toHaveAttribute('aria-selected', 'true');
      await expect(bagRows, 'eo-1.10: the kit holds no Food').toHaveCount(0);
      await pressButton(b, 'RB');
      await expect(b.locator('#bag-tab-medicine')).toHaveAttribute('aria-selected', 'true');
      await expect(
        b.locator(`#${navItemId('bag', 'medicine', '3')}`),
        'eo-1.10: the Medicine pocket lists the kit Antidote (item 3, count 1)',
      ).toHaveText(KIT_ANTIDOTE_ROW_TEXT, { timeout: 15_000 });
      await expect(
        bagRows,
        'eo-1.10: Medicine holds the one kit stack and nothing else',
      ).toHaveCount(1);
      await closeAll(b);

      await walk(b, B_TO_WARP);
      await b.waitForFunction(
        () => (window as unknown as GameWindow).__game().map.zone_id === 1,
        null,
        { timeout: 20_000 },
      );
      await walk(b, ZONE1_TO_SHOPKEEPER);
      const atShopB = await snap(b);
      expect(atShopB.ownAuthTile).toEqual(SHOP_TILE);
      expect(atShopB.ongoingBattle, "B's route is grass-free").toBeNull();

      await talkToShopkeeper(b, playerEntityIds); // ctl-10a: T retired — A, facing (8,1)
      await expect(b.locator('#dialogue-node-text')).toHaveText(SHOPKEEPER_GREETING);
      const shopButtonB = b.locator('[data-shop-id]');
      await expect(shopButtonB).toBeVisible({ timeout: 10_000 });
      // A double click: a click during the greeting's text reveal only finishes the reveal, and a
      // second one inside the resend guard sends nothing more, so this opens the shop exactly once
      // whether or not the reveal is still running (ts-6b-5.1).
      await shopButtonB.dblclick();
      await expect(b.locator('#shop-overlay')).toBeVisible({ timeout: 20_000 });
      await expect(b.locator('#dialogue-overlay')).toBeHidden({ timeout: 20_000 });

      // --- 11r-e-9 for B: the overlay really rendered a live catalogue ------------------
      await expect(b.locator('#shop-title')).toHaveText(SHOP_NAME, { timeout: 15_000 });
      expect(
        await b.locator('#shop-for-sale li').count(),
        "11r-e-9: B's overlay must be populated — otherwise every negative below is vacuous",
      ).toBeGreaterThanOrEqual(1);
      const forSaleTextB = (await b.locator('#shop-for-sale').textContent()) ?? '';
      expect(forSaleTextB.includes('gold')).toBe(true);

      // --- 11r-e-8 + eo-1.10: B reads its OWN kit balance, never A's ------------------
      const balanceB = b.locator('#shop-balance');
      await expect(
        balanceB,
        'eo-1.10: #shop-balance must be VISIBLE for a fresh player — the starter kit wrote its ' +
          'wallet row at join',
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        balanceB,
        "eo-1.10: a fresh identity's readout is exactly the starter kit's `Gold: 200`",
      ).toHaveText(KIT_BALANCE_TEXT, { timeout: 15_000 });
      await expect(balanceB).toHaveAttribute('data-balance-state', 'known');
      const readingB = await readBalance(b);
      expect(
        readingB.state,
        '11r-e-8: data-balance-state must be "known" for the 200 B owns. It is written on EVERY ' +
          'render (shopView.ts:100), before the no-shop early return, and is ABSENT from ' +
          'index.html and from the freshly created node — so this also positively proves ' +
          'render() ran.',
      ).toBe('known');
      expect(
        readingB.text,
        "11r-e-8: B's readout is its own 200, never A's 350 and never a fabricated value",
      ).toBe(KIT_BALANCE_TEXT);
      expect(readingB.hidden, '11r-e-8: the known arm un-hides the node').toBe(false);
      expect(
        readingB.overlayText.includes(EXPECTED_BALANCE_TEXT),
        `11r-e-8: A's \`${EXPECTED_BALANCE_TEXT}\` may appear NOWHERE in B's #shop-overlay ` +
          'subtree (textContent, not innerText). The bare substrings `350` and `150` are NOT ' +
          'excluded: `150` is itself a catalogue price (200 / 300 / 150 / 500 / 500). Got: ' +
          `${JSON.stringify(readingB.overlayText).slice(0, 300)}`,
      ).toBe(false);

      // Sticky record: not a spot check but a whole-session claim (store.upsertWallet is
      // unconditional, so a foreign row arriving LATE would be stored silently). Every text
      // B's readout ever carried — transient ones between two synchronous renders included —
      // is its own `Gold: 200`: never A's 350, never a blank.
      const seenB = await readTextsSeen(b);
      expect(Array.isArray(seenB), "B's text record must be installed (anti-vacuity)").toBe(true);
      expect(
        seenB,
        "B's #shop-balance carried ONLY its own `Gold: 200` at every point in the session, " +
          "including transiently between assertions — A's balance is not B's.",
      ).toEqual([KIT_BALANCE_TEXT]);

      // Server truth AT THE MOMENT B LOOKS: A's row reads 350, B's reads 200. This turns the
      // vacuity argument ("B's 200 is not just A's row mislabelled") into an assertion.
      // Identity rendering: '0x' + 64 lowercase hex; both sides normalized.
      // If the CLI ever abbreviates identities this check is the ADR-0169 D8 SHOULD and may
      // be dropped — the 11r-e-8 gate itself does not depend on it.
      expect(
        walletBalanceFor(identityA, '11r-e-8'),
        `A's player_wallet row must still read 350 server-side at the moment B looks ` +
          `(A=${identityA}) — otherwise B's 200 is not a contrast with anything.`,
      ).toBe(QUEST_PAID_BALANCE);
      expect(
        walletBalanceFor(identityB, '11r-e-8'),
        "B's player_wallet row must read exactly the starter kit's 200 — nothing in this run " +
          `pays B (B=${identityB}). Any other number means B earned or spent currency ` +
          'somewhere in this run and the 11r-e-8 / eo-1.10 premise is gone.',
      ).toBe(KIT_BALANCE);
    });

    // -------------------------------------------------------------------------
    // 11r-e-7 (A): the readout SURVIVES the shop batch listener.
    //
    // KILLS: the `:1378`-only 2-of-3 patch — ADR-0154 D7's named half-catastrophe (renders
    // once on open, then blanks on the very next batch, which is WORSE than not shipping).
    // The witness is a RENDER COUNTER on #shop-balance's own writes, not "the other player
    // moved": character rows are written by the row callback directly and main.ts:1429-1452
    // swallows listener throws, so a dead listener still shows movement beside a stale DOM.
    // Batches are guaranteed: B's whole walk through zone 1 happened since the baseline, and
    // each of its steps is a `character` row in the zone whose characters A is subscribed to.
    // -------------------------------------------------------------------------
    test('11r-e-7: after further batches re-render the OPEN overlay, A still reads "Gold: 350"', async () => {
      test.setTimeout(120_000);
      await expect(
        a.locator('#shop-overlay'),
        "precondition: A's overlay stayed open across B's whole session",
      ).toBeVisible();
      expect(
        balanceWritesAtOpen,
        'precondition: the 11r-e-6 test captured a baseline',
      ).toBeGreaterThan(0);

      await a.waitForFunction(
        (baseline: number) =>
          ((window as unknown as { __mrBalanceWrites?: number }).__mrBalanceWrites ?? 0) > baseline,
        balanceWritesAtOpen,
        { timeout: 60_000 },
      );
      const writesNow = await readBalanceWrites(a);
      expect(
        writesNow,
        '#shop-balance must have been re-written since the overlay opened — otherwise this ' +
          'test proves nothing about the shop batch listener (main.ts:1427-1453)',
      ).toBeGreaterThan(balanceWritesAtOpen);

      const balance = a.locator('#shop-balance');
      await expect(
        balance,
        '11r-e-7: a re-render must NOT blank the readout. A blank here is the `:1378`-only ' +
          "2-of-3 patch: the batch listener's buildShopViewModelForShop( call at main.ts:1436 " +
          'omitted store.ownWallet(identity), so the first batch after the open collapses the ' +
          'balance to the `unknown` arm (ADR-0154 D7 / ADR-0169 D4 — ALL THREE call sites).',
      ).toHaveText(EXPECTED_BALANCE_TEXT, { timeout: 15_000 });
      await expect(balance).toBeVisible();
      await expect(balance).toHaveAttribute('data-balance-state', 'known');
      const reading = await readBalance(a);
      expect(reading.state).toBe('known');
      expect(reading.text).toBe(EXPECTED_BALANCE_TEXT);
      expect(reading.hidden).toBe(false);

      // The EARS "WHILE the overlay remains open ... SHALL NOT blank" clause is a claim
      // about the whole interval, which no spot read or retrying matcher can express: a
      // blank that lands between two observations is invisible to both. The mirror sticky
      // latch closes that — it fires on ANY 'unknown' write to A's balance node, including
      // one that lived only between two synchronous renders inside a single flushBatch.
      const everUnknown = await readEverUnknown(a);
      expect(typeof everUnknown, "A's mirror latch must be installed (anti-vacuity)").toBe(
        'boolean',
      );
      expect(
        everUnknown,
        "A's #shop-balance must NEVER have been written as `unknown` — not on open, not on " +
          'any of the re-renders the shop batch listener performs while the overlay is up, one per ' +
          "batch of B's steps through A's zone. " +
          'Any hit here is a call site that omitted store.ownWallet(identity) ' +
          '(ADR-0169 D4). A wallet-owning player never legitimately renders the unknown arm: ' +
          'the my_wallet row arrives with the initial subscription, minutes before this open.',
      ).toBe(false);

      // End-of-run re-assertion of B's whole-session claim (R5): a leak that arrived after
      // B's own check — while A's overlay was live and re-rendering — is caught here.
      const seenB = await readTextsSeen(b);
      expect(Array.isArray(seenB), "B's text record must still be installed").toBe(true);
      expect(
        seenB,
        "B's #shop-balance carried only its own `Gold: 200` at ANY point in the run, " +
          "including after B's own assertions had already passed",
      ).toEqual([KIT_BALANCE_TEXT]);
      const readingB = await readBalance(b);
      expect(readingB.state).toBe('known');
      expect(readingB.text).toBe(KIT_BALANCE_TEXT);
      expect(readingB.overlayText.includes(EXPECTED_BALANCE_TEXT)).toBe(false);
    });
  });
