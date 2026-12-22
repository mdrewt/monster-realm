// The DEV hooks the end-to-end specs read through `window`: `snapshot` (`window.__game`), the
// trade-session hook (`__mrTrade`), the PvP hook (`__mrPvp`) and the tactical battle hook
// (`__mrTactics`). Each reads the shell modules' live bindings at call time. main.ts assigns them
// to `window` inside its `import.meta.env.DEV` branch. Its module scope registers nothing on the
// store, the window or the document; the tactical hook's two probes register only when called.

import { Identity } from 'spacetimedb';
import type { StoreTradeSessionOffer } from '../net/store';
import { describeScope, INITIAL_SCOPE } from '../net/worldScope';
import { REMOTE_WATCHER } from '../render/config';
import type { PostStackToggles } from '../render/postStack';
import { whyRemote } from '../render/renderResolver';
import { activeUnitOf } from '../tactics/storeMap';
import { ownSessions } from '../ui/tradeSessionModel';
import { deployPanel, resultsPanel, serverClock, tacticsBattle } from './battleFrame';
import { QUEUE_CAP, REMOTE_PLAYBACK, STEP_MS } from './config';
import { contextStack } from './frames';
import { menuState } from './menu';
import {
  frameMs,
  jump,
  lastRendered,
  moveRejectCount,
  moveSendCount,
  predictor,
  rawMap,
  renderer,
  sawFractionalOwnMotion,
  setRawMapZoneForTest,
  step,
} from './movement';
import { conn, identity, ready, store } from './session';
import { menuView } from './views';

export function snapshot() {
  const own = store.ownCharacter(identity);
  const pred = predictor.predicted;
  return {
    ready,
    identity,
    stepMs: STEP_MS,
    queueCap: QUEUE_CAP,
    map: rawMap,
    presenceCount: store.playerCount,
    ownEntityId: store.ownEntityId(identity)?.toString() ?? null,
    ownPredictedTile: pred ? { x: pred.pos.x, y: pred.pos.y } : null,
    ownAuthTile: own ? { x: own.row.tileX, y: own.row.tileY } : null,
    // The own row's sync columns as last applied: its zone, the published queue and the ack.
    ownSync: own
      ? {
          zoneId: own.row.zoneId,
          moveQueue: own.row.moveQueue,
          ackedSeq: own.row.ackedSeq.toString(),
        }
      : null,
    sawFractionalOwnMotion,
    moveSendCount,
    moveRejectCount,
    characters: [...store.characters()].map((c) => ({
      entityId: c.row.entityId.toString(),
      zoneId: c.row.zoneId,
      tileX: c.row.tileX,
      tileY: c.row.tileY,
      facing: c.row.facing,
      action: c.row.action,
      // The interpolation ring, oldest first: one entry per position the character has held.
      history: c.snapshots.map((s) => ({ x: s.tileX, y: s.tileY })),
    })),
    // Where the last frame drew each character, in tiles, and the facing it drew it with.
    rendered: lastRendered.map((e) => ({
      entityId: e.entityId.toString(),
      x: e.x,
      y: e.y,
      facing: e.facing,
    })),
    // Why the last frame drew a character where it did, from the resolver's own account of that
    // frame: the rows it held with their arrival stamps (the interpolation ring, oldest first,
    // and the newest row), the delay in use, the branch that set the position and the newest
    // branch change. The rows are the store entry that frame read, so a row that arrives after
    // the frame shows after the next one. `watcher` is null unless the remote was drawn by its
    // watcher (`render/remoteTimeline.ts`): then its known moves (finished ones first, then the
    // ones in progress or to come, the implied step among them), the implied tile, `held` and
    // what set it, the stamps of the newest row and event, and the frame's Delta, render-time
    // target and render time. Null for an id the last frame did not draw, and for a
    // character drawn from the slide clock (the own character once it has a predicted state).
    // The id is matched as the exact decimal string `characters[].entityId` hands out: any other
    // spelling or type is an id the frame did not draw.
    why: (entityId: string) => {
      const drawn = lastRendered.find((e) => e.entityId.toString() === entityId);
      const account = drawn === undefined ? undefined : whyRemote(drawn);
      if (account === undefined) return null;
      const { character, delayMs, branch, lastCause, watcher } = account;
      return {
        rows: character.snapshots.map((s) => ({
          tileX: s.tileX,
          tileY: s.tileY,
          receivedAt: s.receivedAt,
          writtenAtMs: s.writtenAtMs,
        })),
        row: {
          tileX: character.row.tileX,
          tileY: character.row.tileY,
          facing: character.row.facing,
          action: character.row.action,
          moveStartedAtMs: character.row.moveStartedAtMs.toString(),
          writtenAtMs: character.row.writtenAtMs.toString(),
          held: character.row.held,
          receivedAt: character.rowReceivedAt ?? null,
        },
        delayMs,
        branch,
        lastCause: {
          at: lastCause.at,
          from: lastCause.from ?? null,
          to: lastCause.to,
          cause: lastCause.cause,
        },
        watcher:
          watcher === undefined
            ? null
            : {
                knownMoves: watcher.knownMoves,
                impliedTile: watcher.impliedTile,
                held: watcher.held,
                heldSetBy: watcher.heldSetBy,
                stamps: watcher.stamps,
                deltaMs: watcher.deltaMs,
                targetMs: watcher.targetMs,
                renderTimeMs: watcher.renderTimeMs,
              },
      };
    },
    // The move events the store keeps for one character, oldest first: a change in its input,
    // as the server published it when it accepted the input. The `character` row is the zone
    // tick's sample of the walk, so two inputs accepted between two ticks show there as one
    // change, while each change the server published has its own event here. The server
    // publishes a change only while the character's event budget pays for it (a stop always),
    // and the store keeps the newest few of a character whose row it holds. Seqs and stamps are
    // decimal strings. The id is matched as `why` matches it; any other id answers an empty
    // list.
    moveEvents: (entityId: string) => {
      const character = [...store.characters()].find((c) => c.row.entityId.toString() === entityId);
      if (character === undefined) return [];
      return store.moveEvents(character.row.entityId).map((e) => ({
        zoneId: e.zoneId,
        seq: e.seq.toString(),
        kind: e.kind,
        dir: e.dir,
        fromX: e.fromX,
        fromY: e.fromY,
        fromSlotMs: e.fromSlotMs.toString(),
        prevDir: e.prevDir,
        acceptedAtMs: e.acceptedAtMs.toString(),
      }));
    },
    // The server clock: the offset (server time minus `performance.now()`), Delta read at the
    // world frame's length (null before the first write sample), the write samples taken, the
    // playback in use and whether remotes are drawn by their watchers.
    clock: () => ({
      offsetMs: serverClock.offsetMs(),
      deltaMs: serverClock.deltaMs(frameMs()) ?? null,
      samples: serverClock.sampleCount(),
      playback: REMOTE_PLAYBACK,
      watcher: REMOTE_WATCHER,
    }),
    monsterCount: store.monsterCount,
    battleCount: store.battleCount,
    ownMonsters: store.ownMonsters(identity).map((m) => ({
      monsterId: m.monsterId.toString(),
      speciesId: m.speciesId,
      nickname: m.nickname,
      level: m.level,
      partySlot: m.partySlot,
    })),
    inventoryRowCount: store.inventoryRowCount,
    ownInventory: store.ownInventory(identity).map((i) => ({
      invId: i.invId.toString(),
      itemId: i.itemId,
      count: i.count,
    })),
    // The context stack, base-first and base included (above the base = length > 1). Read
    // as last synced, never synced here, so a read cannot stand in for a missing sync point.
    stack: [...contextStack],
    // The main menu's active entry key while it is open (under a child too), else null.
    navActive: menuView?.visible ? menuState.nav.item : null,
    // The source-to-CSS scale the renderer holds, measured through its own transform.
    stageScale:
      renderer === undefined
        ? null
        : renderer.screenFor({ x: 1, y: 0 }).x - renderer.screenFor({ x: 0, y: 0 }).x,
    ongoingBattle: (() => {
      const b = store.ongoingBattle(identity);
      if (!b) return null;
      return { battleId: b.battleId.toString(), outcome: b.outcome, turnNumber: b.turnNumber };
    })(),
    // The character query sets the live connection holds (worldScope.ts).
    worldScope: conn?.worldScope() ?? describeScope(INITIAL_SCOPE),
    step,
    jump,
    // The renderer's account of what it drew (terrain, decor, post stack), and a test
    // switch for the post stack's passes; the live game keeps every pass off (DECISIONS.md).
    // Called optionally: the main.*.test.ts shells stand a fake renderer in that lacks it.
    art: renderer?.describeArt?.() ?? null,
    setPostStack: (toggles: PostStackToggles) => renderer?.setPostStack({ toggles }),
    // 12.5c-5 proof-of-teeth hook: forcibly set rawMap to zone_map(zoneId) WITHOUT
    // the zone-switch protocol. Used by zoneSync.spec.ts to simulate "the client draws
    // zone 1 while the server holds its character in zone 0".
    // The reconcile listener then sees own.row.zoneId(0) !== rawMap.zone_id(1) and
    // calls switchZone(0), proving the state-based fix. NOT exposed via onOwnWarp or
    // switchZone; test-only. Never used in production paths.
    setRawMapZoneForTest,
  };
}

// Test hook exposing the trade-session reducers and reads for two-context e2e.
// Mirrors window.__game pattern. All BigInt values cross the page.evaluate boundary as
// strings; the hook converts them back to BigInt internally (BigInt cannot pass the
// structured-clone boundary used by Playwright evaluate).
//
// NOTE: this hook's shape is re-declared as MrTrade in client/e2e/trade-full.spec.ts.
// Both must be kept in sync manually — page.evaluate() crosses a structured-clone
// boundary that the type system cannot check across. See that file if you change any
// method signature or return shape here.
//
// NOTE: __game, __mrTrade, __mrPvp and __mrTactics are DEV-gated — the window assignments live
// inside `if (import.meta.env.DEV)` in main.ts, so production builds drop them. The guarantee is
// the minifier's dead-branch elimination after Vite's define-replacement of import.meta.env.DEV
// (NOT Rollup tree-shaking): a `vite build --minify false` bundle would retain the dead branch.
// With the branch gone this module's exports are unused, and the build drops the hook bodies too.
// Server-side identity authz still prevents privilege escalation (callers act only as themselves).
/** One side of a session as the hook hands it across the evaluate boundary. */
interface MrSessionOffer {
  monsterIds: string[];
  items: { itemId: number; qty: number }[];
  currency: string;
}
const mrSessionOffer = (offer: StoreTradeSessionOffer): MrSessionOffer => ({
  monsterIds: offer.monsterIds.map((id) => id.toString()),
  items: offer.items.map((line) => ({ itemId: line.itemId, qty: line.qty })),
  currency: offer.currency.toString(),
});
export const mrTradeHook = {
  allPlayers(): Array<{ identity: string; name: string }> {
    return store.allPlayers().map((p) => ({ identity: p.identity, name: p.name }));
  },
  // Ids, revisions and coin amounts cross as decimal strings.
  openTradeSession(partner: string): Promise<void> | undefined {
    return conn?.live()?.reducers.openTradeSession({ partner: new Identity(partner) });
  },
  setTradeOffer(
    sessionId: string,
    offer: { monsterIds: string[]; items: { itemId: number; qty: number }[]; currency: string },
  ): Promise<void> | undefined {
    return conn?.live()?.reducers.setTradeOffer({
      sessionId: BigInt(sessionId),
      monsterIds: offer.monsterIds.map(BigInt),
      items: offer.items,
      currency: BigInt(offer.currency),
    });
  },
  confirmTradeSession(sessionId: string, revision: string): Promise<void> | undefined {
    return conn?.live()?.reducers.confirmTradeSession({
      sessionId: BigInt(sessionId),
      revision: BigInt(revision),
    });
  },
  cancelTradeSession(sessionId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.cancelTradeSession({ sessionId: BigInt(sessionId) });
  },
  mySessions(): Array<{
    sessionId: string;
    opener: string;
    partner: string;
    revision: string;
    openerConfirmed: boolean;
    partnerConfirmed: boolean;
    openerOffer: MrSessionOffer;
    partnerOffer: MrSessionOffer;
  }> {
    return ownSessions(store.allTradeSessions(), identity).map((session) => ({
      sessionId: session.sessionId.toString(),
      opener: session.opener,
      partner: session.partner,
      revision: session.revision.toString(),
      openerConfirmed: session.openerConfirmed,
      partnerConfirmed: session.partnerConfirmed,
      openerOffer: mrSessionOffer(session.openerOffer),
      partnerOffer: mrSessionOffer(session.partnerOffer),
    }));
  },
};

// Test hook exposing PvP challenge/battle reducers + subscription reads for
// two-context e2e. Mirrors window.__mrTrade. All BigInt values cross the page.evaluate
// boundary as strings; the hook converts them back to BigInt internally (BigInt cannot
// pass the structured-clone boundary used by Playwright evaluate).
//
// NOTE: this hook's shape is re-declared as MrPvp in client/e2e/pvp-full.spec.ts.
// Both must be kept in sync manually — page.evaluate() crosses a structured-clone
// boundary that the type system cannot check across. See that file if you change any
// method signature or return shape here.
//
// NOTE: like __game and __mrTrade, this hook is DEV-gated
// — main.ts's window assignment only exists when import.meta.env.DEV is true, and
// the dead branch is dropped by the minifier in a default `vite build` (a
// `--minify false` build would retain it; server-side ctx.sender authz still holds).
export const mrPvpHook = {
  challengePvp(targetHex: string, partyIds: string[]): Promise<void> | undefined {
    return conn?.live()?.reducers.challengePvp({
      target: new Identity(targetHex),
      partyIds: partyIds.map(BigInt),
    });
  },
  acceptChallenge(challengeId: string, partyIds: string[]): Promise<void> | undefined {
    return conn?.live()?.reducers.acceptChallenge({
      challengeId: BigInt(challengeId),
      partyIds: partyIds.map(BigInt),
    });
  },
  declineChallenge(challengeId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.declineChallenge({ challengeId: BigInt(challengeId) });
  },
  cancelChallenge(challengeId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.cancelChallenge({ challengeId: BigInt(challengeId) });
  },
  // No battle-action method: every live battle is tactical, and the e2e drives turns by virtual
  // buttons.
  allChallenges(): Array<{
    challengeId: string;
    challenger: string;
    target: string;
    status: string;
  }> {
    return store.allChallenges().map((c) => ({
      challengeId: c.challengeId.toString(),
      challenger: c.challenger,
      target: c.target,
      status: c.status,
    }));
  },
  allPlayers(): Array<{ identity: string; name: string }> {
    return store.allPlayers().map((p) => ({ identity: p.identity, name: p.name }));
  },
  // Every `battle_challenge` row as the SDK cache holds it, with the format the
  // server derived from the committed party's length — the e2e's oracle for the party-size pick.
  challengeFormats(): Array<{
    challengeId: string;
    challenger: string;
    target: string;
    format: number;
  }> {
    const live = conn?.live();
    if (live === undefined) return [];
    return [...live.db.battleChallenge.iter()].map((c) => ({
      challengeId: c.challengeId.toString(),
      challenger: c.challenger.toHexString(),
      target: c.target.toHexString(),
      format: c.format,
    }));
  },
  // BOTH-SIDES battle read: store.battle(id) hits the by-id map directly and exposes BOTH
  // sides' internals to a test driver — which the production path deliberately never does
  // (it reads only the local player's own row, via the either-role accessors, and sees the
  // opponent only through the view model). Returns null when the battle is absent (not yet
  // arrived or GC'd). activeSkillIds are the ACTIVE monster's known skill ids for each
  // side, so either page can pick a legal skill for its role.
  // An EMPTY activeSkillIds array means the side has no monster at its active index: the
  // opponent's side of a PvP battle while it is Deploying (schema.rs `my_battle` delivers it
  // empty), else an abnormal server state; callers must not submit an action built from it.
  // `hp` is the active monster's HP as the ANCHOR mirrors it (tactics.rs `mirror_hp`),
  // -1 without an active monster — the e2e's oracle that a mid-battle anchor update (a
  // delete + insert pair on the view) reached this client and kept the row. `teamSize` is the
  // side's team length as the store holds it (0 for that hidden Deploying side).
  battleById(battleId: string): {
    battleId: string;
    outcome: string;
    turnNumber: number;
    sideA: { active: number; activeSkillIds: number[]; hp: number; teamSize: number };
    sideB: { active: number; activeSkillIds: number[]; hp: number; teamSize: number };
  } | null {
    const b = store.battle(BigInt(battleId));
    if (!b) return null;
    return {
      battleId: b.battleId.toString(),
      outcome: b.outcome,
      turnNumber: b.turnNumber,
      sideA: {
        active: b.sideA.active,
        activeSkillIds: [...(b.sideA.team[b.sideA.active]?.knownSkillIds ?? [])],
        hp: b.sideA.team[b.sideA.active]?.currentHp ?? -1,
        teamSize: b.sideA.team.length,
      },
      sideB: {
        active: b.sideB.active,
        activeSkillIds: [...(b.sideB.team[b.sideB.active]?.knownSkillIds ?? [])],
        hp: b.sideB.team[b.sideB.active]?.currentHp ?? -1,
        teamSize: b.sideB.team.length,
      },
    };
  },
};

// The tactical e2e's READ-ONLY hook — the local player's tactical battle as the store
// holds it (the rows the player's own views carry: never a seed, never the opponent's plan) and the
// own monsters' HP. No reducer reaches through it; every battle action in the e2e is a virtual
// button. It also carries the secrecy oracles: the raw SDK-cache rows of the two owner-only
// views, a row-callback probe over them, the transcript's tags and an ad-hoc subscription probe
// (the server's refusal of a private table) — reads and observers only. Fingerprinted by
// scripts/verify-build-hooks.mjs beside the other three.
/** The e2e's row probe — every myBattleDeploy / myBattleQueue callback since arming. */
let rowProbeState: {
  readonly counts: { deploy: number; queue: number };
  readonly off: () => void;
} | null = null;
export const mrTacticsHook = {
  battle(): null | {
    battleId: string;
    phase: string;
    kind: string;
    format: number;
    strikes: { A: number; B: number };
    round: number;
    turnIdx: number;
    initiative: number[];
    activeUnitId: number | null;
    turnState: 'NotActive' | 'Waiting' | 'Advancing';
    owner: 'deploy' | 'tactical' | 'results' | null;
    events: number;
    deadlineMs: string | null;
    units: {
      unitId: number;
      side: 'A' | 'B';
      mine: boolean;
      x: number;
      y: number;
      curHp: number;
      maxHp: number;
      state: string;
    }[];
  } {
    const raw = store.latestPlayerBattle(identity);
    const row = raw === undefined ? undefined : store.tacticalBattle(raw.battleId);
    if (row === undefined) return null;
    const clocks = store.battleClocks(row.battleId);
    const clock = clocks.find((c) => c.player === identity);
    const strikesOf = (side: 'A' | 'B'): number =>
      clocks.find((c) => c.side === side)?.autopassCount ?? 0;
    return {
      battleId: String(row.battleId),
      phase: row.phase,
      kind: row.kind,
      format: row.format,
      strikes: { A: strikesOf('A'), B: strikesOf('B') },
      round: row.round,
      turnIdx: row.turnIdx,
      initiative: [...row.initiative],
      activeUnitId: activeUnitOf(row.turnState, row.initiative, row.turnIdx),
      turnState: row.turnState.kind,
      owner:
        tacticsBattle?.visible === true
          ? 'tactical'
          : deployPanel?.visible === true
            ? 'deploy'
            : resultsPanel?.visible === true
              ? 'results'
              : null,
      events: store.battleEvents(row.battleId).length,
      deadlineMs: clock?.deadlineMs == null ? null : String(clock.deadlineMs),
      units: store.battleUnits(row.battleId).map((u) => ({
        unitId: u.unitId,
        side: u.row.side,
        mine: u.owner === identity,
        x: u.row.pos.x,
        y: u.row.pos.y,
        curHp: u.row.cur_hp,
        maxHp: u.row.stats.hp,
        state: u.row.state,
      })),
    };
  },
  /** The raw SDK-cache rows of the two owner-only views (what the subscription delivered). */
  secrecy(): {
    me: string;
    deploys: { owner: string; locked: boolean; picks: number }[];
    queues: { owner: string; unitId: number }[];
  } {
    const live = conn?.live();
    if (live === undefined) throw new Error('secrecy: no live connection');
    return {
      me: identity,
      deploys: [...live.db.myBattleDeploy.iter()].map((d) => ({
        owner: d.owner.toHexString(),
        locked: d.locked,
        picks: d.picks.length,
      })),
      queues: [...live.db.myBattleQueue.iter()].map((q) => ({
        owner: q.owner.toHexString(),
        unitId: q.unitId,
      })),
    };
  },
  /** Starts (or restarts) counting every insert / delete callback on the two owner-only views. */
  armRowProbe(): void {
    const live = conn?.live();
    if (live === undefined) throw new Error('armRowProbe: no live connection');
    rowProbeState?.off();
    const counts = { deploy: 0, queue: 0 };
    const deploy = (): void => {
      counts.deploy += 1;
    };
    const queue = (): void => {
      counts.queue += 1;
    };
    live.db.myBattleDeploy.onInsert(deploy);
    live.db.myBattleDeploy.onDelete(deploy);
    live.db.myBattleQueue.onInsert(queue);
    live.db.myBattleQueue.onDelete(queue);
    rowProbeState = {
      counts,
      off: () => {
        live.db.myBattleDeploy.removeOnInsert(deploy);
        live.db.myBattleDeploy.removeOnDelete(deploy);
        live.db.myBattleQueue.removeOnInsert(queue);
        live.db.myBattleQueue.removeOnDelete(queue);
      },
    };
  },
  rowProbe(): { deploy: number; queue: number } {
    if (rowProbeState === null) throw new Error('rowProbe: not armed');
    return { ...rowProbeState.counts };
  },
  /** The transcript's tags in order: each event's unit (when it names one) and, for BattleEnd, how. */
  eventTags(): { tag: string; unit: number | null; how: string | null }[] {
    const raw = store.latestPlayerBattle(identity);
    if (raw === undefined) return [];
    return store.battleEvents(raw.battleId).map((e) => {
      const p = e.payload as { tag: string; value?: unknown };
      const v = (typeof p.value === 'object' && p.value !== null ? p.value : {}) as {
        unit?: unknown;
        how?: { tag?: unknown };
      };
      return {
        tag: p.tag,
        unit: typeof v.unit === 'number' ? v.unit : null,
        how: p.tag === 'BattleEnd' && typeof v.how?.tag === 'string' ? v.how.tag : null,
      };
    });
  },
  /** An ad-hoc subscription: 'applied' when the server accepts `sql`, 'error' when it refuses it
   *  (a private table). Settles on whichever fires first; nothing answers in 10 s → rejects. */
  probeSubscribe(sql: string): Promise<'applied' | 'error'> {
    const live = conn?.live();
    if (live === undefined) return Promise.reject(new Error('probeSubscribe: no live connection'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('probeSubscribe: no answer in 10 s')),
        10_000,
      );
      try {
        const handle = live
          .subscriptionBuilder()
          .onApplied(() => {
            clearTimeout(timer);
            // An applied probe (the positive control) is dropped again: the probe page keeps no
            // standing subscription of its own.
            handle.unsubscribe();
            resolve('applied');
          })
          .onError(() => {
            clearTimeout(timer);
            resolve('error');
          })
          .subscribe([sql]);
      } catch {
        clearTimeout(timer);
        resolve('error');
      }
    });
  },
  ownMonsters(): { monsterId: string; currentHp: number; maxHp: number; partySlot: number }[] {
    return store.ownMonsters(identity).map((m) => ({
      monsterId: String(m.monsterId),
      currentHp: m.currentHp,
      maxHp: m.statHp,
      partySlot: m.partySlot,
    }));
  },
};
