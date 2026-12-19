// One cell of the overnight experiment (docs/net-experiment.md, "How a night runs"): a walker
// browser and a watcher browser on their lane's database, a vite server, and a replay link.
// Started by run.mjs as `node cell.mjs <spec.json>`; writes one frames line and one row per
// walk, and a status file the runner reads.
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  CROWD_HONEST,
  compareHeldSends,
  crowdRoster,
  crowdWalks,
  fired,
  HOSTILE_START,
  keyTrace,
} from './crowd.mjs';
import {
  burstColumns,
  DOOR_TILE,
  DOOR_WALK_WATCHER,
  doorRoute,
  effectActedAt,
  effectColumns,
  effectSource,
  effectStall,
  effectWalk,
  encounterCost,
  primeDone,
  ZONE0_RIG,
} from './effects.mjs';
import { createCellLink, routePage } from './links.mjs';
import {
  measureScriptedWalk,
  measureWalk,
  offTile,
  offTileAtExit,
  ownTileTimes,
  standsList,
  turnWaitMs,
  withdrawal,
} from './measures.mjs';
import * as inPage from './page.mjs';
import { fixedWalk, keyPlan, planWalks, protocolWalk } from './patterns.mjs';
import { kindWalkIndex, nextWalk, REST_WAIT_MS, rowKeyOf, WARMUPS } from './plan.mjs';
import { keyPhases, mulberry32, seedOf } from './rng.mjs';
import { countable, encodeRow, lateHistogram, ROW_SCHEMA } from './rows.mjs';
import { median, percentile } from './stats.mjs';
import { sendKind, startScriptedWalker } from './walker.mjs';
import { measuredWalk } from './walks.mjs';
import {
  alignReplay,
  attributeStands,
  characterChanges,
  checkReplay,
  decodeClientFrames,
  decodeServerFrame,
  moveCall,
  moveEvents,
  reducerResults,
  refusalCounts,
  replayDelta,
  stepsFromUpdates,
} from './wslog.mjs';
import {
  DIRS,
  firstStep,
  loadZone,
  loadZoneMap,
  pathProblems,
  pathTiles,
  RIG,
  STEP,
  wasmMapProblems,
} from './zone-map.mjs';

const ZONE_ID = RIG.zoneId;
const WATCHER = RIG.watcher;
// Zone 0 as the rig routes it: the door walk's watcher stands on (3, 3).
/** The most trips onto the grass a priming takes before the walk goes ahead unprimed. */
const PRIME_TRIPS = 60;
/**
 * Where an encounter walk primes its countdown: steps onto the grass tile and back to the quiet
 * one until the next grass step starts a battle (docs/net-experiment.md, "The door, encounter and tap rows").
 */
const PRIME = { grass: { x: 5, y: 10 }, quiet: { x: 6, y: 10 }, cost: encounterCost(150) };
const STEP_MS = 200;
const TILE_PX = 32;
const KEY = { North: 'ArrowUp', South: 'ArrowDown', East: 'ArrowRight', West: 'ArrowLeft' };
/** Four steps at rest before the first key, plus the walk's offset. */
const LEAD_MS = 4 * STEP_MS;
/** The recording runs on three steps after B has drawn the walker at rest. */
const TAIL_MS = 3 * STEP_MS;
/**
 * B's changes the replay of its clock is offered before each read. The clock keeps its offset
 * window (15 s) and its last 64 lateness samples, which a walk's several updates a second fill
 * well inside 60 s; its raw lateness falls toward each new sample by a sixth, so what is older
 * than that is spent. The replay check of each walk confirms it.
 */
const REPLAY_HISTORY_MS = 60_000;
const STALL_MS = { held1: 1000, rel1: 1000, turn1: 1000, held25: 2500, lostrel: 3000 };

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { cell, runDir } = spec;
const statusFile = join(runDir, 'cells', `${cell.cellId}.status.json`);
const consoleLog = join(runDir, 'logs', `${cell.cellId}.console.log`);
const epoch = () => performance.timeOrigin + performance.now();
// Written whole or not at all: the runner reads it while the cell runs.
const status = (fields) => {
  writeFileSync(
    `${statusFile}.tmp`,
    JSON.stringify({ cellId: cell.cellId, at: Date.now(), ...fields }),
  );
  renameSync(`${statusFile}.tmp`, statusFile);
};
const note = (text) => console.log(`${new Date().toISOString()} ${text}`);

const medianOr = (list, empty) => (list.length === 0 ? empty : median(list));

const atRest = (page) =>
  page.waitForFunction(inPage.ownAtRest, null, { timeout: 20_000, polling: 'raf' });

async function hookStep(page, dir) {
  await page.evaluate(inPage.hookStep, dir);
  await sleep(120);
  await atRest(page);
}

/** The page's rejoin after its connection dropped: its new character's id, once at rest. */
async function rejoined(page, before) {
  for (let i = 0; i < 300; i += 1) {
    const st = await page.evaluate(inPage.readState).catch(() => null);
    if (st !== null && st.ownId !== null && st.ownId !== before && !st.battle && st.stack === 1) {
      await atRest(page);
      return st.ownId;
    }
    await sleep(200);
  }
  throw new Error('the page did not rejoin after its connection dropped');
}

const onDoor = (tile) => tile !== null && tile.x === DOOR_TILE.x && tile.y === DOOR_TILE.y;

/** After a step onto the door of zone `from`: waits until the page has left that zone. */
async function warped(page, from) {
  const st = await page.evaluate(inPage.readState);
  if (st.zone !== from || !onDoor(st.auth)) return;
  for (let i = 0; i < 100; i += 1) {
    await sleep(30);
    if ((await page.evaluate(inPage.readState)).zone !== from) return atRest(page);
  }
  throw new Error(`the door of zone ${from} did not warp the character`);
}

/**
 * Walks the page's character to (x, y) of zone `zoneId` (the rig's zone unless given) by single
 * hook steps, through the door when it is in the other zone; answers how many it took.
 */
async function goTo(page, zones, target, zoneId = ZONE_ID) {
  let st;
  let dir;
  for (let steps = 0; steps < 200; steps += 1) {
    st = await page.evaluate(inPage.readState);
    if (st.stack !== 1) throw new Error('a context is open over the world');
    if (st.battle) throw new Error('the character is in a battle');
    dir =
      st.zone === zoneId
        ? firstStep(zones[zoneId], st.auth, target)
        : doorRoute({ at: st.auth, zoneId: st.zone, target, targetZoneId: zoneId });
    if (dir === null) return steps;
    await hookStep(page, dir);
    // A step onto the door warps when its slot starts, which can be after the step is at rest:
    // the zone is waited for, or the next step would take the door for an arrival and step off.
    if (st.zone !== zoneId && !onDoor(st.auth)) await warped(page, st.zone);
  }
  throw new Error(
    `no arrival at (${target.x}, ${target.y}) in zone ${zoneId}: stepping ${dir} from ` +
      `${JSON.stringify({ zone: st.zone, auth: st.auth, pred: st.pred, ownId: st.ownId })} ` +
      JSON.stringify(
        await page.evaluate(() => {
          const g = window.__game();
          return {
            battle: g.ongoingBattle,
            sends: g.moveSendCount,
            rejects: g.moveRejectCount,
            scope: g.worldScope,
          };
        }),
      ),
  );
}

/** Turns the character in place with a tap, when it faces another way; answers 1 when it did. */
async function face(page, dir) {
  const st = await page.evaluate(inPage.readState);
  if (st.facing === dir) return 0;
  await page.keyboard.down(KEY[dir]);
  await sleep(40);
  await page.keyboard.up(KEY[dir]);
  await page.waitForFunction(
    (want) => {
      const g = window.__game();
      const me = g.characters.find((c) => c.entityId === g.ownEntityId);
      const facing =
        me === undefined ? null : typeof me.facing === 'string' ? me.facing : me.facing?.tag;
      return facing === want;
    },
    dir,
    { timeout: 10_000, polling: 'raf' },
  );
  await atRest(page);
  return 1;
}

/** The stall row's page signals, plan changes and freeze for one walk. */
function stallOf(kind, walk, plan) {
  if (kind === null) return { signals: [], plan, onSignal: null };
  const rnd = mulberry32(seedOf('stall', kind, cell.rateHz, walk.k));
  const startIn = rnd() * STEP_MS;
  const tiles = pathTiles(walk);
  const corner = walk.legs[0].steps;
  const at = (i) => ({ x: tiles[i].x, y: tiles[i].y, name: 'stall' });
  const ms = STALL_MS[kind];
  if (kind === 'lostrel') {
    const changed = plan.map((a, i) => (i === plan.length - 1 ? { ...a, signal: 'stall' } : a));
    return { signals: [], plan: changed, startIn: 0, ms };
  }
  if (kind === 'rel1') {
    const releaseIn = startIn + 300 + rnd() * 400;
    const mark = at(tiles.length - 3);
    const changed = plan.map((a, i) =>
      i === plan.length - 1
        ? { ...a, on: { type: 'tile', x: mark.x, y: mark.y, afterMs: releaseIn } }
        : a,
    );
    return { signals: [mark], plan: changed, startIn, ms };
  }
  // The sixth tile of a straight run: before the corner when the first leg is long enough.
  const held = corner >= 8 ? 6 : corner + 6;
  return { signals: [at(kind === 'turn1' ? corner - 2 : held)], plan, startIn, ms };
}

async function openPage(
  browser,
  link,
  { viteUrl, hostWs, everyN, name, onDownlink, onUplink, onSocket },
) {
  const context = await browser.newContext({ viewport: { width: 480, height: 270 } });
  const page = await context.newPage();
  const counts = { loads: 0, offOrigin: 0 };
  page.on('console', (m) => {
    if (m.type() === 'error')
      appendFileSync(consoleLog, `${new Date().toISOString()} ${name} ${m.text()}\n`);
  });
  page.on('pageerror', (e) =>
    appendFileSync(consoleLog, `${new Date().toISOString()} ${name} ${e.message}\n`),
  );
  page.on('load', () => {
    counts.loads += 1;
  });
  // A page that reconnects asks the game's host for a token: that request is the game's own.
  const token = `${hostWs.replace(/^ws/, 'http')}/v1/identity/websocket-token`;
  page.on('request', (r) => {
    const url = r.url();
    const own = [`${viteUrl}/`, 'data:', 'blob:'];
    if (url !== token && !own.some((origin) => url.startsWith(origin))) counts.offOrigin += 1;
  });
  await page.addInitScript(inPage.installRig, { everyN });
  await routePage(page, link, {
    hostWs,
    viteWs: viteUrl.replace('http', 'ws'),
    onDownlink,
    onUplink,
    onSocket,
  });
  await page.goto(viteUrl);
  await page.waitForFunction(inPage.isReady, null, { timeout: 90_000 });
  // The page is the arm's build: its stamp is the arm's commit.
  const build = await page.evaluate(() => window.__mrBuild ?? null);
  if (build === null || typeof build.sha !== 'string' || !cell.buildSha.startsWith(build.sha))
    throw new Error(`the page is build ${build?.sha ?? 'unknown'}, not the arm's ${cell.buildSha}`);
  return { page, counts, build };
}

async function startVite() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('VITE_')) delete env[k];
  // The build stamp comes from the served tree's own commit.
  delete env.MR_BUILD_SHA;
  Object.assign(env, {
    MR_E2E_PORT: String(spec.vitePort),
    VITE_STDB_URI: spec.hostWs,
    VITE_STDB_DB: spec.db,
    VITE_MR_REMOTE_WATCHER: cell.watcher,
    VITE_MR_OIDC_ISSUER: 'https://auth.monster-realm.invalid/',
    VITE_MR_OIDC_PROVIDER_NAME: 'Placeholder ID',
  });
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, 'vite-server.mjs'),
      spec.clientDir,
      String(spec.vitePort),
      spec.viteCacheDir,
    ],
    { env, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const url = `http://localhost:${spec.vitePort}`;
  for (let i = 0; i < 300; i += 1) {
    if (child.exitCode !== null) throw new Error(`vite exited with ${child.exitCode}`);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return { child, url };
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  throw new Error('vite did not answer in 60 s');
}

// The run's own CLI config: the host's identity owns the lane's database.
const spacetime = (...args) =>
  execFileSync('spacetime', ['--config-path', spec.cliConfig, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });

function plannedWalks(zone) {
  if (cell.kinds) {
    // A door or encounter cell walks its kinds in turn; a burst walk's place among the bursts
    // picks its effect step.
    return Array.from({ length: WARMUPS + cell.walks }, (_, i) => {
      const k = i - WARMUPS;
      const rowKey = rowKeyOf(cell, k);
      const kind = rowKey.slice(cell.part.length + 1);
      return effectWalk({
        family: cell.protocol,
        kind,
        k,
        seedParts: [rowKey, cell.link, cell.rateHz],
        i: kind === 'burst' ? (k < 0 ? 0 : kindWalkIndex(cell, k)) : undefined,
      });
    });
  }
  if (cell.protocol !== 'mix') {
    return Array.from({ length: WARMUPS + cell.walks }, (_, i) =>
      fixedWalk(cell.protocol, {
        k: i - WARMUPS,
        seedParts: [cell.row_key, cell.link, cell.rateHz],
      }),
    );
  }
  // The mix is walked by the calibration only.
  return planWalks({ zone, seedParts: ['calib'], count: cell.walks, warmups: WARMUPS });
}

/** How long before the walk's start, at the earliest, a crowd walker's first keydown goes. */
const CROWD_LEAD_MS = 400;

/** Polls B until it draws each of `list` ({ id, x, y }) at rest on its tile; answers the rest. */
async function notAtRest(B, list) {
  const deadline = performance.now() + REST_WAIT_MS;
  for (;;) {
    const left = await B.evaluate(inPage.remotesNotAtRest, list);
    if (left.length === 0 || performance.now() > deadline) return left;
    await sleep(50);
  }
}

const p99 = (list) => (list.length === 0 ? null : percentile(list, 99));

/**
 * A crowd cell (docs/net-experiment.md, "The crowd"): B, a browser, on the local link watches
 * fifteen scripted honest walkers, 1 or 3 of them on their own 40–120 ms uplinks, and the hostile
 * walker flooding on its 20–400 ms uplink. A walk starts every honest walker at rest on its route's
 * start, facing its way, and runs each one's key trace from its own offset while the hostile
 * walker floods; it writes a row for each honest walker on the local link.
 */
async function crowdCell({ todo, launch, viteUrl, zones }) {
  const roster = crowdRoster({ jittery: cell.jittery });
  const bLink = createCellLink('local', cell.split);
  const linkOf = new Map(
    roster.map((r) => [
      r.walker,
      r.link === 'local'
        ? bLink
        : createCellLink(r.link, cell.split, {
            uplinkOnly: true,
            seedParts: [cell.row_key, cell.rateHz, r.walker],
          }),
    ]),
  );
  const everyN = cell.rateHz === 30 ? 2 : 1;
  const frameMs = (1000 / 60) * everyN;
  const browser = await launch();
  const walkers = new Map();
  let decodeErrors = 0;
  const loopLate = [];
  let result = 'done';
  try {
    const b = await openPage(browser, bLink, { viteUrl, hostWs: spec.hostWs, everyN, name: 'B' });
    const B = b.page;
    await atRest(B);
    for (let i = 0; i < 8 && (await B.evaluate(inPage.readState)).zone !== ZONE_ID; i += 1) {
      await hookStep(B, 'South');
    }
    const st = await B.evaluate(inPage.readState);
    if (st.zone !== ZONE_ID) throw new Error(`B did not reach zone ${ZONE_ID}`);
    if (st.watcher !== cell.watcher)
      throw new Error(`the page's watcher is ${st.watcher}, the arm's ${cell.watcher}`);
    const mapProblems = wasmMapProblems(loadZoneMap(ZONE_ID), await B.evaluate(inPage.readMap));
    if (mapProblems.length > 0)
      throw new Error(`the wasm map differs from the content: ${mapProblems[0]}`);
    await goTo(B, zones, WATCHER);
    // The lane's database is cleared by the cell's publish: another player is a process an
    // earlier cell left connected to it.
    const alone = (await B.evaluate(inPage.readState)).players;
    if (alone !== 1)
      throw new Error(`the lane's database holds ${alone} players before the crowd joins`);

    // The crowd joins, each walker a player of its own with its arm's own bindings.
    const first = crowdWalks({ row_key: cell.row_key, rate_hz: cell.rateHz, k: todo[0].k });
    const span = Math.max(...first.map((w) => w.offsetMs + w.keys.at(-1).at_ms)) + STEP_MS;
    await Promise.all(
      roster.map(async (r, i) => {
        const w = await startScriptedWalker({
          arm: { name: cell.arm, clientDir: spec.clientDir },
          uri: spec.hostWs,
          db: spec.db,
          link: linkOf.get(r.walker),
          rate_hz: cell.rateHz,
          mode: r.mode,
          keys: r.mode === 'honest' ? first[i].keys : undefined,
          durationMs: r.mode === 'hostile' ? span : undefined,
          walker: r.walker,
        });
        walkers.set(r.walker, { ...r, w });
        if (r.mode === 'hostile') await w.goTo(ZONE_ID, HOSTILE_START);
        else await w.goTo(ZONE_ID, first[i].walk.start);
      }),
    );
    const players = await (async () => {
      for (let i = 0; i < 100; i += 1) {
        const n = (await B.evaluate(inPage.readState)).players;
        if (n === 1 + roster.length) return n;
        await sleep(100);
      }
      return (await B.evaluate(inPage.readState)).players;
    })();
    if (players !== 1 + roster.length)
      throw new Error(`B sees ${players} players, not itself and the ${roster.length} walkers`);

    writeFileSync(join(runDir, 'barrier', `${cell.cellId}.ready`), '');
    status({ state: 'ready' });
    const go = join(runDir, 'barrier', `slot-${spec.slotKey}.go`);
    for (let i = 0; i < 900 && !existsSync(go); i += 1) await sleep(200);
    if (!existsSync(go)) note('the slot did not start together in 180 s: walking alone');
    if (process.env.MR_EXP_TEST_HANG === cell.cellId) await sleep(86_400_000);

    const nulls = Object.fromEntries(
      ROW_SCHEMA.filter((c) => c.nullable).map((c) => [c.name, null]),
    );
    const honest = roster.filter((r) => r.mode === 'honest');
    const hostile = roster.find((r) => r.mode === 'hostile');
    const links = [...new Set(linkOf.values())];
    for (const { k, warmup } of todo) {
      if (existsSync(join(runDir, 'STOP'))) {
        result = 'stopped';
        break;
      }
      const wallStart = performance.now();
      const plan = crowdWalks({ row_key: cell.row_key, rate_hz: cell.rateHz, k });
      // Every honest walker at rest on its start, facing its way, and drawn so on B.
      const reposition = await Promise.all(
        honest.map(async (r, i) => {
          const { w } = walkers.get(r.walker);
          const walk = plan[i].walk;
          return (await w.goTo(ZONE_ID, walk.start)) + (await w.face(walk.startFacing));
        }),
      );
      const notRested = new Set(
        await notAtRest(
          B,
          honest.map((r, i) => ({ id: walkers.get(r.walker).w.entityId, ...plan[i].walk.start })),
        ),
      );
      if (notRested.size > 0)
        note(`walk ${k}: B did not draw ${notRested.size} walkers at rest on their start tiles`);
      const skew = await B.evaluate(inPage.clockSkew);
      const nodeSkew = Date.now() - epoch();
      const wall = (t) => performance.timeOrigin + t + nodeSkew;
      const started = links.map((l) => l.startWalk(k));
      const startedAt = epoch() + nodeSkew;
      await B.evaluate(inPage.startWatcher, {
        ids: roster.map((r) => walkers.get(r.walker).w.entityId),
      });
      const t0 = performance.now() + CROWD_LEAD_MS;
      const walkSpan = Math.max(...plan.map((w) => w.offsetMs + w.keys.at(-1).at_ms)) + STEP_MS;
      const [flood, ...recs] = await Promise.all([
        walkers.get(hostile.walker).w.flood({ startAt: t0, durationMs: walkSpan }),
        ...honest.map((r, i) =>
          walkers.get(r.walker).w.walk({ startAt: t0 + plan[i].offsetMs, keys: plan[i].keys }),
        ),
      ]);
      const notRestedEnd = new Set(
        await notAtRest(
          B,
          honest.map((r, i) => ({ id: walkers.get(r.walker).w.entityId, ...recs[i].end })),
        ),
      );
      if (notRestedEnd.size > 0)
        note(`walk ${k}: B did not draw ${notRestedEnd.size} walkers at rest on their end tiles`);
      await sleep(TAIL_MS);
      const recB = await B.evaluate(inPage.stopCrowdWatcher);
      const skewEnd = await B.evaluate(inPage.clockSkew);
      const stats = bLink.walkStats([]);
      const carried = Math.max(0, ...started.map((s) => s.carriedMs));
      const walkLate = recs.flatMap((r) => r.frame_late_ms);
      loopLate.push(...walkLate);
      decodeErrors += flood.decode_errors + recs.reduce((n, r) => n + r.decode_errors, 0);

      const lines = [];
      for (const [i, r] of honest.entries()) {
        const { w } = walkers.get(r.walker);
        const rec = recs[i];
        const { walk } = plan[i];
        const id = w.entityId;
        const framesB = recB.frames[id].map(([t, ...rest]) => [t + skew, ...rest]);
        const keydown = wall(rec.keydown_at);
        const keys = fired(
          rec.keys_at.map((x) => ({ ...x, at_ms: x.at - rec.keydown_at })),
          keydown,
        );
        const sends = rec.sends.map((x) => ({
          ...x,
          at_ms: wall(x.at_ms),
          slide_end_ms: x.slide_end_ms === null ? null : wall(x.slide_end_ms),
        }));
        const endIdx = pathTiles(walk).findIndex((t) => t.x === rec.end.x && t.y === rec.end.y);
        const offPlan =
          notRested.has(id) ||
          rec.end.zoneId !== ZONE_ID ||
          endIdx !== walk.steps ||
          framesB.length === 0;
        lines.push({
          walker: r.walker,
          link: r.link,
          entity_id: id,
          walk,
          offset_ms: plan[i].offsetMs,
          keys,
          sends,
          refusals: rec.refusals,
          events: rec.events,
          decode_errors: rec.decode_errors,
          end: rec.end,
          frame_late_p99_ms: p99(rec.frame_late_ms),
          frames_b: framesB,
          missing_b: recB.missing[id],
        });
        if (r.link !== 'local') continue;
        const m =
          framesB.length === 0
            ? {}
            : measureScriptedWalk({
                walk,
                keys,
                framesB,
                sends,
                stepMs: STEP_MS,
                tilePx: TILE_PX,
                frameMs,
              });
        const row = {
          ...nulls,
          run_id: spec.runId,
          stage: cell.stage,
          part: cell.part,
          slot: cell.slot,
          lane: cell.lane,
          cell: cell.cellId,
          arm: cell.arm,
          build_sha: cell.buildSha,
          row_key: cell.row_key,
          variant: cell.variant,
          percentile: cell.percentile,
          link: cell.link,
          split: cell.split,
          trace_sha256_up: null,
          trace_sha256_down: null,
          pass: cell.pass,
          rate_hz: cell.rateHz,
          walk_k: k,
          seed: walk.seed,
          attempt: spec.attempt,
          warmup,
          protocol: cell.protocol,
          cls: walk.cls,
          planned_steps: walk.steps,
          turn_kinds: walk.turnKinds,
          start_facing: walk.startFacing,
          release_phase: walk.releasePhase,
          stall: null,
          steps: Math.max(0, endIdx),
          off_plan: offPlan,
          aborted: false,
          reposition_steps: reposition[i],
          ...countable(walk, { offPlan }),
          keydown_epoch_ms: keydown,
          first_key_trace_ms: keydown - startedAt,
          stop_trace_ms: keys.at(-1).t - startedAt,
          carried_ms: carried,
          ...m,
          frames_a: 0,
          frames_b: framesB.length,
          off_tile:
            framesB.length === 0
              ? null
              : offTile({ keys, framesB, end: rec.end, stepMs: STEP_MS, tilePx: TILE_PX }),
          late_n: stats.lateness.length,
          late_max_ms: stats.lateness.length === 0 ? null : Math.max(...stats.lateness),
          late_hist: lateHistogram(stats.lateness),
          msgs: [],
          clock_skew_a_ms: 0,
          clock_skew_b_ms: skew,
          clock_skew_drift_ms: Math.abs(skewEnd - skew),
          page_reloads: b.counts.loads - 1,
          load1: loadavg()[0],
          wall_ms: performance.now() - wallStart,
          sends_n: rec.sends.length,
          refusals: rec.refusals,
          walker: r.walker,
        };
        appendFileSync(join(runDir, 'rows.jsonl'), encodeRow(row));
      }
      appendFileSync(
        join(runDir, 'frames', `${cell.cellId}.jsonl`),
        `${JSON.stringify({
          cell: cell.cellId,
          walk_k: k,
          attempt: spec.attempt,
          warmup,
          walkers: lines,
          hostile: {
            walker: hostile.walker,
            link: hostile.link,
            entity_id: walkers.get(hostile.walker).w.entityId,
            sends_n: flood.sends.length,
            refusals: flood.refusals,
            decode_errors: flood.decode_errors,
            frames_b: recB.frames[walkers.get(hostile.walker).w.entityId].length,
            missing_b: recB.missing[walkers.get(hostile.walker).w.entityId],
          },
          // The walkers' frames that did not decode, the hostile walker's included.
          decode_errors: flood.decode_errors + recs.reduce((n, r) => n + r.decode_errors, 0),
          loop_late_p99_ms: p99(walkLate),
          loop_late_max_ms: walkLate.length === 0 ? null : Math.max(...walkLate),
        })}\n`,
      );
      status({ state: 'walking', walk: k, of: cell.walks });
      if (b.counts.loads !== 1) throw new Error('a rig page reloaded');
    }
    writeFileSync(
      join(runDir, 'cells', `${cell.cellId}.facts.json`),
      JSON.stringify({
        build: b.build,
        linkSeed: null,
        wsDecodeErrors: decodeErrors,
        telemetry: { otlpEndpointEnv: null, requestsOffOrigin: b.counts.offOrigin },
        crowd: {
          joins: walkers.size,
          honest: CROWD_HONEST,
          players,
          loopLateP99Ms: p99(loopLate),
          loopLateMaxMs: loopLate.length === 0 ? null : Math.max(...loopLate),
          loopFrames: loopLate.length,
        },
      }),
    );
  } finally {
    await Promise.all([...walkers.values()].map(({ w }) => w.stop().catch(() => {})));
    await browser.close().catch(() => {});
    for (const l of new Set(linkOf.values())) l.close();
  }
  return result;
}

/** The honest walker's check walks this route: a press that steps, held steps, a turn, more. */
const HONEST_CHECK_WALK = protocolWalk(
  {
    start: { x: 3, y: 7 },
    legs: [
      { dir: 'East', steps: 4 },
      { dir: 'North', steps: 2 },
    ],
  },
  { k: 0 },
);

/**
 * The honest walker's check (docs/net-experiment.md, "The honest walker's check"): A, a browser
 * of the arm's build on the local link, walks `HONEST_CHECK_WALK`'s key trace, fired at its
 * frames; then a scripted honest walker of the same arm walks the key changes A fired, each at
 * its time from A's first keydown, on frames from its own. Both sides' movement calls are timed
 * as they enter the uplink lane (A's past Playwright's socket hop). Writes the entry, with
 * `compareHeldSends`' answer, to `honest/<cell>.json`.
 */
async function honestCheckCell({ launch, viteUrl, zones }) {
  const walk = HONEST_CHECK_WALK;
  const problems = pathProblems(zones[ZONE_ID], walk);
  if (problems.length > 0) throw new Error(`the check's route: ${problems[0]}`);
  const link = createCellLink('local', cell.split);
  const everyN = cell.rateHz === 30 ? 2 : 1;
  const browser = await launch();
  let w = null;
  try {
    const aSent = [];
    const a = await openPage(browser, link, {
      viteUrl,
      hostWs: spec.hostWs,
      everyN,
      name: 'A',
      onUplink: (message, atMs) => {
        if (typeof message !== 'string') aSent.push([message, atMs]);
      },
    });
    const A = a.page;
    await atRest(A);
    for (let i = 0; i < 8 && (await A.evaluate(inPage.readState)).zone !== ZONE_ID; i += 1) {
      await hookStep(A, 'South');
    }
    await goTo(A, zones, walk.start);
    await face(A, walk.startFacing);
    // The trace as the page's key plan: each change fired at the frame its time from the one
    // before has passed (a down and an up at one time are one change, the down first).
    const trace = keyTrace(walk);
    const plan = [];
    for (const k of trace) {
      const last = plan.at(-1);
      if (last !== undefined && last.at === k.at_ms) {
        (k.down ? last.down : last.up).push(k.key);
        continue;
      }
      plan.push({
        at: k.at_ms,
        on:
          plan.length === 0
            ? { type: 'start' }
            : { type: 'after', afterMs: k.at_ms - (plan.at(-1)?.at ?? 0) },
        down: k.down ? [k.key] : [],
        up: k.down ? [] : [k.key],
      });
    }
    const allowed = new Set();
    for (const t of pathTiles(walk)) {
      for (const dir of DIRS) {
        for (const n of [0, 1, 2]) allowed.add(`${t.x + STEP[dir].x * n},${t.y + STEP[dir].y * n}`);
      }
    }
    const skew = await A.evaluate(inPage.clockSkew);
    const nodeSkew = Date.now() - epoch();
    aSent.length = 0;
    await A.evaluate(inPage.armWalker, {
      plan: plan.map(({ on, down, up }) => ({ on, down, up })),
      leadMs: LEAD_MS,
      allowed: [...allowed],
      signals: [],
      timeoutMs: 12_000,
    });
    await A.evaluate(inPage.walkerDone);
    await atRest(A);
    const recA = await A.evaluate(inPage.stopWalker);
    if (recA.aborted !== null) throw new Error(`A's walk aborted: ${recA.aborted}`);
    // A's times on node's clock, on which its sends were timed.
    const toNode = (t) => t + skew - nodeSkew;
    const keydownA = toNode(recA.fired[0].t);
    const sendsA = aSent
      .flatMap(([bytes, atMs]) => decodeClientFrames(bytes).map((m) => ({ ...m, atMs })))
      .filter((m) => m.kind === 'CallReducer')
      .map((c) => {
        const move = moveCall(c);
        return {
          at_ms: c.atMs,
          kind: sendKind({ reducer: c.reducer, ...move }),
          dir: move?.input?.dir ?? null,
        };
      })
      .filter((x) => x.kind !== null);
    const framesA = recA.frames.map((f) => f[0]).filter((t) => t >= recA.fired[0].t);
    const gaps = framesA.slice(1).map((t, i) => t - framesA[i]);
    // The key changes A fired, each at its time from A's first keydown.
    const firedKeys = recA.fired.flatMap((f) => [
      ...f.down.map((key) => ({ at_ms: f.t - recA.fired[0].t, key, down: true })),
      ...f.up.map((key) => ({ at_ms: f.t - recA.fired[0].t, key, down: false })),
    ]);
    const firedEnd = (await A.evaluate(inPage.readState)).auth;

    w = await startScriptedWalker({
      arm: { name: cell.arm, clientDir: spec.clientDir },
      uri: spec.hostWs,
      db: spec.db,
      link,
      rate_hz: cell.rateHz,
      mode: 'honest',
      keys: firedKeys,
      walker: 'honest-check',
    });
    await w.goTo(ZONE_ID, walk.start);
    await w.face(walk.startFacing);
    await sleep(STEP_MS);
    const rec = await w.walk();
    const entry = {
      arm: cell.arm,
      rate_hz: cell.rateHz,
      link: 'local',
      build_sha: cell.buildSha,
      walk: { start: walk.start, startFacing: walk.startFacing, legs: walk.legs },
      keys: firedKeys,
      browser: {
        sends: sendsA,
        keydown_at: keydownA,
        frame_gaps_ms: gaps,
        end: firedEnd,
      },
      walker: {
        sends: rec.sends,
        keydown_at: rec.keydown_at,
        frame_late_p99_ms: p99(rec.frame_late_ms),
        end: rec.end,
      },
    };
    const result = compareHeldSends({ browser: entry.browser, walker: entry.walker });
    mkdirSync(join(runDir, 'honest'), { recursive: true });
    writeFileSync(
      join(runDir, 'honest', `${cell.cellId}.json`),
      `${JSON.stringify({ ...entry, result }, null, 2)}\n`,
    );
    note(`honest check ${cell.arm} ${cell.rateHz} Hz: ${JSON.stringify(result)}`);
  } finally {
    await w?.stop().catch(() => {});
    await browser.close().catch(() => {});
    link.close();
  }
  return 'done';
}

async function main() {
  mkdirSync(join(runDir, 'cells'), { recursive: true });
  status({ state: 'setup' });
  const zone = loadZone(ZONE_ID, RIG);
  const zones = { 0: loadZone(0, ZONE0_RIG), [ZONE_ID]: zone };
  const crowd = cell.protocol === 'crowd';
  const honestCheck = cell.protocol === 'honest-check';
  // A crowd walk is all fifteen walkers' walks; its k picks them (`crowdWalks`). The honest
  // walker's check is one walk, with no warm-up.
  const walks = honestCheck
    ? [{ k: 0, warmup: false }]
    : crowd
      ? Array.from({ length: WARMUPS + cell.walks }, (_, i) => ({
          k: i - WARMUPS,
          warmup: i < WARMUPS,
        }))
      : plannedWalks(zone);
  const done = new Set(spec.doneKs);
  const firstK = nextWalk(cell.walks, done);
  if (firstK === null) return 'done';
  const todo = walks
    .filter(
      (w) =>
        (!honestCheck && w.k >= firstK - WARMUPS && w.k < firstK) ||
        (w.k >= firstK && !done.has(w.k)),
    )
    .map((w) => (w.k < firstK ? { ...w, warmup: true } : w));

  spacetime(
    'publish',
    '-s',
    spec.hostHttp,
    '--bin-path',
    spec.moduleWasm,
    '--delete-data',
    '-y',
    spec.db,
  );
  const vite = await startVite();
  const { chromium } = createRequire(join(spec.toolClientDir, 'package.json'))('@playwright/test');
  const { ServerClock } = await import(
    pathToFileURL(join(spec.clientDir, 'src/net/serverClock.ts')).href
  );
  const launch = () =>
    chromium.launch({
      args: [
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
      ],
    });
  if (crowd || honestCheck) {
    try {
      return crowd
        ? await crowdCell({ todo, launch, viteUrl: vite.url, zones })
        : await honestCheckCell({ launch, viteUrl: vite.url, zones });
    } finally {
      vite.child.kill('SIGTERM');
      saveModuleLog();
    }
  }
  const link = createCellLink(cell.link, cell.split, { on: !cell.switchAfterJoin });
  const browsers = [await launch(), await launch()];
  let result = 'done';
  try {
    const everyN = cell.rateHz === 30 ? 2 : 1;
    const opts = { viteUrl: vite.url, hostWs: spec.hostWs, everyN };
    // B's message log: each server frame's character changes as the down lane delivers it.
    // Kept as it is delivered and decoded after the walk, so the delivery waits for nothing; put
    // on the wall clock with the walk's own skew, as the frames of its pages are.
    const changes = [];
    let frames = [];
    let decodeErrors = 0;
    let lineDecodeErrors = 0;
    const onDownlink = (message, atMs) => {
      if (typeof message !== 'string') frames.push([message, atMs]);
    };
    const decodeFrames = (skew) => {
      for (const [message, atMs] of frames) {
        try {
          changes.push(...characterChanges(decodeServerFrame(message), atMs + skew));
        } catch (e) {
          decodeErrors += 1;
          lineDecodeErrors += 1;
          note(`a server frame to B did not decode: ${e.message}`);
        }
      }
      frames = [];
    };
    let logged = 0;
    mkdirSync(join(runDir, 'ws'), { recursive: true });
    // A's message log: the frames A sends and is sent, kept as they pass and decoded after the
    // walk, but for the countdown hint of A's own row, which priming reads as it arrives.
    const aSent = [];
    const aHeard = [];
    let aHint = null;
    let aId = null;
    let dropA = null;
    const onUplinkA = (message, atMs) => {
      if (typeof message !== 'string') aSent.push([message, atMs]);
    };
    // A's frames are kept as they pass, and decoded later: the delivery waits for nothing.
    const onDownlinkA = (message, atMs) => {
      if (typeof message !== 'string') aHeard.push([message, atMs]);
    };
    // A's encounter hint, from the frames A was sent since it was last read.
    let aHintFrom = 0;
    const readHint = () => {
      for (; aHintFrom < aHeard.length; aHintFrom += 1) {
        const [message, atMs] = aHeard[aHintFrom];
        try {
          for (const c of characterChanges(decodeServerFrame(message), atMs)) {
            if (c.kind !== 'delete' && c.row.entity_id === aId) aHint = c.row.encounter_hint;
          }
        } catch {
          // Counted when the walk's frames are decoded.
        }
      }
      return aHint;
    };
    const b = await openPage(browsers[1], link, { ...opts, name: 'B', onDownlink });
    const a = await openPage(browsers[0], link, {
      ...opts,
      name: 'A',
      onDownlink: onDownlinkA,
      onUplink: onUplinkA,
      onSocket: (drop) => {
        dropA = drop;
      },
    });
    const A = a.page;
    const B = b.page;
    for (const page of [B, A]) {
      await atRest(page);
      for (let i = 0; i < 8 && (await page.evaluate(inPage.readState)).zone !== ZONE_ID; i += 1) {
        await hookStep(page, 'South');
      }
      const st = await page.evaluate(inPage.readState);
      if (st.zone !== ZONE_ID) throw new Error(`a page did not reach zone ${ZONE_ID}`);
      if (st.watcher !== cell.watcher)
        throw new Error(`the page's watcher is ${st.watcher}, the arm's ${cell.watcher}`);
    }
    const mapProblems = wasmMapProblems(loadZoneMap(ZONE_ID), await A.evaluate(inPage.readMap));
    if (mapProblems.length > 0)
      throw new Error(`the wasm map differs from the content: ${mapProblems[0]}`);
    // The door walk's watcher stands in the zone the walk ends in.
    const doorWalk = cell.protocol === 'door-walk';
    // The zone B stands in, the one its clock reads rows of.
    const bZoneId = doorWalk ? DOOR_WALK_WATCHER.zoneId : ZONE_ID;
    if (doorWalk) await goTo(B, zones, DOOR_WALK_WATCHER.tile, DOOR_WALK_WATCHER.zoneId);
    else await goTo(B, zones, WATCHER);
    await goTo(A, zones, todo[0].start);
    aId = (await A.evaluate(inPage.readState)).ownId;
    // The lane's database is cleared by the cell's publish: a third player is a process an
    // earlier cell left connected to it.
    for (const page of [A, B]) {
      const { players } = await page.evaluate(inPage.readState);
      if (!Number.isInteger(players)) throw new Error('the page reports no player count');
      if (players > 2) throw new Error(`the lane's database holds ${players} players`);
    }

    let stallSignal = null;
    await A.exposeFunction('__rigSignal', (name) => stallSignal?.(name));

    // The barrier: the cells of a slot start walking together.
    writeFileSync(join(runDir, 'barrier', `${cell.cellId}.ready`), '');
    status({ state: 'ready' });
    const go = join(runDir, 'barrier', `slot-${spec.slotKey}.go`);
    for (let i = 0; i < 900 && !existsSync(go); i += 1) await sleep(200);
    if (!existsSync(go)) note('the slot did not start together in 180 s: walking alone');
    if (process.env.MR_EXP_TEST_HANG === cell.cellId) await sleep(86_400_000);

    let switchedAt = null;
    const frameMs = (1000 / 60) * everyN;
    // The columns a row has before its walk fills them: null where a column may be null.
    const nulls = Object.fromEntries(
      ROW_SCHEMA.filter((c) => c.nullable).map((c) => [c.name, null]),
    );
    const cellColumns = (walk, rowKey) => ({
      run_id: spec.runId,
      stage: cell.stage,
      part: cell.part,
      slot: cell.slot,
      lane: cell.lane,
      cell: cell.cellId,
      arm: cell.arm,
      build_sha: cell.buildSha,
      row_key: rowKey,
      variant: cell.variant,
      percentile: cell.percentile,
      link: cell.link,
      split: cell.split,
      trace_sha256_up: link.described.sha256.up,
      trace_sha256_down: link.described.sha256.down,
      pass: cell.pass,
      rate_hz: cell.rateHz,
      walk_k: walk.k,
      seed: walk.seed,
      attempt: spec.attempt,
      warmup: walk.warmup,
      protocol: cell.protocol,
      cls: walk.cls,
      planned_steps: walk.steps,
      turn_kinds: walk.turnKinds,
      start_facing: walk.startFacing,
      release_phase: walk.releasePhase,
      stall: cell.stall,
    });
    // A burst is the scripted walker's: a player of its own, joined for the walk, with no A
    // screen, so its row carries the effect and the sends alone.
    const burstRow = async (walk, rowKey) => {
      const wallStart = performance.now();
      const w = await startScriptedWalker({
        arm: { name: cell.arm, clientDir: spec.clientDir },
        uri: spec.hostWs,
        db: spec.db,
        link,
        rate_hz: cell.rateHz,
        mode: 'burst',
        path: walk,
        walker: `burst${walk.k}`,
      });
      let sent;
      let started;
      let reposition;
      let endAt = null;
      try {
        if (cell.protocol === 'encounter') {
          await w.prime({ ...PRIME, inputsBeforeEffect: walk.effectIndex - 1 });
        }
        reposition = await w.goTo(ZONE_ID, walk.start);
        started = link.startWalk(walk.k);
        await w.burst();
        endAt = w.at();
      } finally {
        sent = await w.stop();
      }
      // The walker's frames that did not decode count as the cell's.
      decodeErrors += sent.decode_errors;
      // The effect's path index is the row's burst step.
      const { fire_idx: _fireIdx, ...burstCells } = burstColumns({
        family: cell.protocol,
        walk,
        entityId: w.entityId,
        events: sent.events,
        sends: sent.sends,
        refusals: sent.refusals,
      });
      // The walker's send times are node's; on the wall clock with the walk's skew.
      const nodeSkew = Date.now() - epoch();
      const firstSend = sent.sends[0]?.at_ms ?? null;
      const stats = link.walkStats([A, B]);
      appendFileSync(
        join(runDir, 'frames', `${cell.cellId}.jsonl`),
        `${JSON.stringify({
          cell: cell.cellId,
          walk_k: walk.k,
          attempt: spec.attempt,
          warmup: walk.warmup,
          walk,
          sends: sent.sends,
          events: sent.events,
          decode_errors: sent.decode_errors,
        })}\n`,
      );
      return {
        ...nulls,
        ...cellColumns(walk, rowKey),
        // The tiles the walker moved: to its effect's tile, or along its path.
        steps:
          burstCells.burst_step ??
          Math.max(
            0,
            endAt?.zoneId === ZONE_ID
              ? pathTiles(walk).findIndex((t) => t.x === endAt.x && t.y === endAt.y)
              : 0,
          ),
        off_plan: false,
        aborted: false,
        reposition_steps: reposition,
        // The walker primes until its countdown is ready, or the walk fails.
        primed: cell.protocol === 'encounter' ? true : null,
        ...countable(walk, { offPlan: true }),
        keydown_epoch_ms:
          (firstSend === null ? epoch() : performance.timeOrigin + firstSend) + nodeSkew,
        first_key_trace_ms: 0,
        carried_ms: Math.max(0, started.carriedMs),
        frames_a: 0,
        frames_b: 0,
        ...burstCells,
        late_n: stats.lateness.length,
        late_max_ms: stats.lateness.length === 0 ? null : Math.max(...stats.lateness),
        late_hist: lateHistogram(stats.lateness),
        msgs: stats.msgs,
        clock_skew_a_ms: 0,
        clock_skew_b_ms: 0,
        clock_skew_drift_ms: 0,
        page_reloads: a.counts.loads + b.counts.loads - 2,
        load1: loadavg()[0],
        wall_ms: performance.now() - wallStart,
      };
    };
    for (const walk of todo) {
      if (existsSync(join(runDir, 'STOP'))) {
        result = 'stopped';
        break;
      }
      const rowKey = rowKeyOf(cell, walk.k);
      if (walk.burst) {
        const row = await burstRow(walk, rowKey);
        appendFileSync(join(runDir, 'rows.jsonl'), encodeRow(row));
        status({ state: 'walking', walk: walk.k, of: cell.walks });
        if (row.page_reloads !== 0) throw new Error('a rig page reloaded');
        continue;
      }
      const wallStart = performance.now();
      const encounter = cell.protocol === 'encounter';
      let primed = null;
      if (encounter) {
        // The countdown is primed so the walk's grass step starts the battle.
        primed = false;
        for (let n = 0; n < PRIME_TRIPS && !primed; n += 1) {
          await goTo(A, zones, PRIME.quiet);
          primed = primeDone({
            hint: readHint(),
            cost: PRIME.cost,
            inputsBeforeEffect: walk.effectIndex - 1,
          });
          if (!primed) await goTo(A, zones, PRIME.grass);
        }
      }
      let reposition = await goTo(A, zones, walk.start);
      reposition += await face(A, walk.startFacing);
      // A walk B does not draw starting at rest on its start tile is walked and marked off plan.
      // The door walk's watcher is in the zone the walk ends in, and does not see its start.
      const restedAtStart = doorWalk
        ? true
        : await B.waitForFunction(
            inPage.remoteAtRest,
            { id: aId, ...walk.start },
            { timeout: REST_WAIT_MS, polling: 'raf' },
          ).then(
            () => true,
            () => {
              note(`walk ${walk.k}: B did not draw the walker at rest on its start tile`);
              return false;
            },
          );
      if (cell.switchAfterJoin && !walk.warmup && switchedAt === null) {
        link.switchOn();
        switchedAt = epoch();
      }

      const phases = keyPhases(
        { row_key: rowKey, link: cell.link, rate_hz: cell.rateHz, k: walk.k },
        keyPlan(walk).length,
      );
      const plan = keyPlan(walk, { phases });
      // A door or encounter kind's own stall, or the stall row's.
      const stall = walk.stall
        ? { ...effectStall(walk, { row_key: rowKey, rateHz: cell.rateHz }), plan }
        : stallOf(cell.stall, walk, plan);
      let stallStart = null;
      let stallEnd = null;
      // A stall from the release starts inside this call, and the page changes no key until
      // it has: nothing sent at or after the release passes.
      stallSignal = () => {
        stallEnd = performance.now() + stall.startIn + stall.ms;
        const begin = () => {
          stallStart = epoch();
          link.holdUplink(A, stall.ms);
        };
        if (stall.startIn === 0) begin();
        else setTimeout(begin, stall.startIn);
      };
      const allowed = new Set();
      for (const t of pathTiles(walk)) {
        for (const dir of DIRS) {
          for (const n of [0, 1, 2])
            allowed.add(`${t.x + STEP[dir].x * n},${t.y + STEP[dir].y * n}`);
        }
      }
      const skew = { a: await A.evaluate(inPage.clockSkew), b: await B.evaluate(inPage.clockSkew) };
      const nodeSkew = Date.now() - epoch();
      const started = link.startWalk(walk.k);
      const startedAt = epoch() + nodeSkew;
      // A's log holds this walk's frames only.
      aSent.length = 0;
      aHeard.length = 0;
      aHintFrom = 0;
      const sinceSeq = await B.evaluate(inPage.startWatcher, { id: aId });
      await A.evaluate(inPage.armWalker, {
        plan: stall.plan,
        leadMs: LEAD_MS + walk.restOffsetMs,
        allowed: [...allowed],
        signals: stall.signals,
        timeoutMs: 12_000 + (stall.ms ?? 0),
        endOnBattle: encounter,
      });
      await A.evaluate(inPage.walkerDone);
      // A stall is recorded until its held messages have gone on, and B has settled after.
      if (stall.ms != null) {
        await sleep(50);
        if (stallEnd !== null) await sleep(Math.max(0, stallEnd - performance.now()));
      }
      // A walk that ended at its battle stands where the battle started. The battle can start
      // as its step is accepted, before the step's slot; A's row takes that tile when the slot
      // starts, so A's server tile is waited for before it is read.
      if (!(await A.evaluate(inPage.readState)).battle) await atRest(A);
      else
        await A.waitForFunction(inPage.ownTileConfirmed, null, {
          timeout: REST_WAIT_MS,
          polling: 'raf',
        }).catch(() => note(`walk ${walk.k}: A's server tile never reached its battle's tile`));
      const end = (await A.evaluate(inPage.readState)).auth;
      // A walk B draws ending elsewhere is recorded (`off_tile`), not a failure of the cell. A
      // door row's walker leaves B's zone at the door, and B draws it to there.
      if (cell.protocol !== 'door') {
        await B.waitForFunction(
          inPage.remoteAtRest,
          { id: aId, ...end },
          // The frames show where B rests.
          { timeout: REST_WAIT_MS, polling: 'raf' },
        ).catch(() => note(`walk ${walk.k}: B did not draw the walker at rest on its end tile`));
      }
      await sleep(TAIL_MS);
      const recA = await A.evaluate(inPage.stopWalker);
      const recB = await B.evaluate(inPage.stopWatcher, { sinceSeq });
      const skewEnd = {
        a: await A.evaluate(inPage.clockSkew),
        b: await B.evaluate(inPage.clockSkew),
      };
      const stats = link.walkStats([A, B]);
      stallSignal = null;
      // A's message log of the walk: its move events, the calls it sent and their results.
      let aDecodeErrors = 0;
      const decoded = (list, decode) =>
        list.flatMap(([bytes, atMs]) => {
          try {
            return [{ atMs, messages: decode(bytes) }];
          } catch (e) {
            aDecodeErrors += 1;
            note(`a frame of A did not decode: ${e.message}`);
            return [];
          }
        });
      const aDown = decoded(aHeard, decodeServerFrame);
      const aCalls = decoded(aSent, decodeClientFrames)
        .flatMap((f) => f.messages)
        .filter((m) => m.kind === 'CallReducer');
      const aResults = aDown.flatMap((f) => reducerResults(f.messages));
      const aEvents = aDown.flatMap((f) => moveEvents(f.messages, f.atMs));
      decodeErrors += aDecodeErrors;
      const effectFamily =
        cell.protocol === 'encounter'
          ? 'encounter'
          : cell.protocol === 'door' || doorWalk
            ? 'door'
            : null;

      // Both pages' times on one wall clock.
      // A's frames: [t, x, y, predicted x, predicted y, zone].
      const framesA = recA.frames.map(([t, ...rest]) => [t + skew.a, ...rest]);
      const framesB = recB.frames.map(([t, ...rest]) => [t + skew.b, ...rest]);
      const keys = recA.fired.map((k) => ({ ...k, t: k.t + skew.a }));
      const measured = measuredWalk(walk, recA.tiles, recA.aborted);
      const actedAtMs =
        effectFamily === null
          ? null
          : effectActedAt({
              family: effectFamily,
              frames: aDown,
              entityId: aId,
              zoneId: framesA.length > 0 ? framesA[0][5] : ZONE_ID,
            });
      const effect =
        effectFamily === null
          ? null
          : effectColumns({
              family: effectFamily,
              walk,
              entityId: aId,
              events: aEvents,
              calls: aCalls
                .filter((c) => c.reducer === 'enqueue_move')
                .map((c) => {
                  const { input, seq } = moveCall(c);
                  return { request_id: c.request_id, seq, input: input.tag, dir: input.dir };
                }),
              results: aResults,
              framesA,
              stallAtMs: stallStart === null ? null : stallStart + nodeSkew,
              actedAtMs,
            });
      // A's rows show an effect that no stop names: the walk is off plan, never imputed.
      const unnamedEffect = effect !== null && effect.event === null && actedAtMs !== null;
      if (unnamedEffect)
        note(`walk ${walk.k}: A's ${effectFamily} effect acted with no stop event; off plan`);
      const offPlan = measured.offPlan || !restedAtStart || unnamedEffect;
      const m =
        keys.some((k) => k.down.length > 0) && framesA.length > 0 && framesB.length > 0
          ? measureWalk({
              walk: measured.walk,
              keys,
              framesA,
              framesB,
              stepMs: STEP_MS,
              tilePx: TILE_PX,
              frameMs,
            })
          : null;
      if (m === null)
        throw new Error(`walk ${walk.k}: no keydown or no frames (${recA.aborted ?? 'no reason'})`);
      const keydown = keys.find((k) => k.down.length > 0).t;
      const releases = keys.filter((k) => k.up.length > 0);
      const stallAt = stallStart === null ? null : stallStart + nodeSkew;
      const withdrawn =
        stallAt === null
          ? { maxPx: null, startMs: null }
          : withdrawal({ walk: measured.walk, keys, framesB, fromT: stallAt, tilePx: TILE_PX });
      // B's message log of the walk, B's clock replayed over it, and B's stands by cause.
      const walkFrom = startedAt;
      const walkTo = framesB.length === 0 ? walkFrom : framesB[framesB.length - 1][0];
      decodeFrames(nodeSkew);
      const history = changes.filter(
        (c) => c.recv_ms >= walkFrom - REPLAY_HISTORY_MS && c.recv_ms <= walkTo,
      );
      const walkChanges = history.filter((c) => c.recv_ms >= walkFrom);
      const reads = framesB.map(([t]) => ({ t, frameMs }));
      const replayed = replayDelta({
        ServerClock,
        changes: history,
        drawnZoneId: bZoneId,
        reads: [{ t: keydown, frameMs }, ...reads],
      });
      const atKeydown = replayed[0];
      const overFrames = replayed.slice(1);
      const gaps = framesB.slice(1).map((f, i) => f[0] - framesB[i][0]);
      const recorded = framesB.map((f) => f[5]);
      const replay = checkReplay(
        alignReplay(overFrames, recorded),
        recorded,
        medianOr(gaps, frameMs),
      );
      const ownSteps = walkChanges.filter(
        (c) => c.kind === 'update' && c.row.entity_id === String(aId),
      );
      // A row can carry more than one step: the server publishes the newest tile of a tick.
      const steps = stepsFromUpdates({
        updates: ownSteps,
        path: pathTiles(measured.walk),
        stepMs: STEP_MS,
        offsetAt: (t) =>
          replayDelta({
            ServerClock,
            changes: history,
            drawnZoneId: bZoneId,
            reads: [{ t, frameMs }],
          })[0].offset,
      });
      // The stands `standstills_50` counts, by its rule (50 ms, less a rounding error).
      const attributed =
        m.standstills_50 === null
          ? null
          : attributeStands({
              stands: standsList({ walk: measured.walk, keys, framesB, tilePx: TILE_PX }).filter(
                (x) => x.ms >= 50 - 1e-9,
              ),
              steps,
            });
      // Every change since the walk before's line: the lines together are B's log of the cell up
      // to its last walk written.
      appendFileSync(
        join(runDir, 'ws', `${cell.cellId}.jsonl`),
        `${JSON.stringify({
          cell: cell.cellId,
          walk_k: walk.k,
          attempt: spec.attempt,
          warmup: walk.warmup,
          walk_from_ms: walkFrom,
          decode_errors: lineDecodeErrors,
          changes: changes
            .slice(logged)
            .map((c) => [
              c.recv_ms,
              c.kind,
              c.from_zone,
              c.row.entity_id,
              c.row.zone_id,
              c.row.tile_x,
              c.row.tile_y,
              c.row.action,
              c.row.move_started_at_ms,
              c.row.written_at_ms,
              c.row.held,
            ]),
        })}\n`,
      );
      logged = changes.length;
      lineDecodeErrors = 0;
      const tileTimes = ownTileTimes({
        walk: measured.walk,
        framesA,
        stepMs: STEP_MS,
        tilePx: TILE_PX,
      });
      const fireErrs = keys.map((k) => k.errMs).filter((e) => typeof e === 'number');
      const raws = overFrames.map((r) => r.raw).filter((v) => typeof v === 'number');
      const row = {
        ...nulls,
        ...cellColumns(walk, rowKey),
        steps: measured.walk.steps,
        key_phases: phases,
        key_fire_err_ms: fireErrs.length === 0 ? null : Math.max(...fireErrs),
        turn_kinds: measured.walk.turnKinds,
        pause_regime: walk.pause?.regime ?? null,
        off_plan: offPlan,
        aborted: recA.aborted !== null,
        reposition_steps: reposition,
        ...countable(measured.walk, { offPlan }),
        keydown_epoch_ms: keydown,
        first_key_trace_ms: keydown - startedAt,
        stop_trace_ms: releases.length === 0 ? null : releases[releases.length - 1].t - startedAt,
        carried_ms: Math.max(0, started.carriedMs),
        interior_stop_sent:
          walk.pause === null
            ? null
            : recB.events.filter((e) => e.kind === 'StopReleased').length >= 2,
        ...m,
        frames_a: framesA.length,
        frames_b: framesB.length,
        stall_start_ms: stallAt === null ? null : stallAt - keydown,
        stall_ms: stallAt === null ? null : stall.ms,
        withdraw_px: withdrawn.maxPx,
        withdraw_start_ms: withdrawn.startMs,
        // A door row's walker leaves B's zone: B's last frame of it is read against the door.
        off_tile:
          cell.protocol === 'door'
            ? offTileAtExit({ framesB, exitTile: walk.effectTile, tilePx: TILE_PX })
            : offTile({ keys, framesB, end, stepMs: STEP_MS, tilePx: TILE_PX }),
        delta_raw_keydown_ms: atKeydown.raw,
        delta_raw_median_ms: medianOr(raws, null),
        delta_replay_err_max_ms: replay.maxErrMs,
        delta_replay_ok: replay.ok,
        stands50_dating: attributed?.dating ?? null,
        stands50_late: attributed?.late ?? null,
        stands50_unattributed: attributed?.unattributed ?? null,
        ws_updates: ownSteps.length,
        a_tile_ms: tileTimes.tileMs,
        a_fast_tiles: tileTimes.fastTiles,
        a_tile_min_ms: tileTimes.minMs,
        since_switch_ms: switchedAt === null ? null : keydown - (switchedAt + nodeSkew),
        late_n: stats.lateness.length,
        late_max_ms: stats.lateness.length === 0 ? null : Math.max(...stats.lateness),
        late_hist: lateHistogram(stats.lateness),
        msgs: stats.msgs,
        clock_skew_a_ms: skew.a,
        clock_skew_b_ms: skew.b,
        clock_skew_drift_ms: Math.max(Math.abs(skewEnd.a - skew.a), Math.abs(skewEnd.b - skew.b)),
        page_reloads: a.counts.loads + b.counts.loads - 2,
        load1: loadavg()[0],
        wall_ms: performance.now() - wallStart,
        effect_kind: effect?.effect_kind ?? null,
        effect_lead_ms: effect?.effect_lead_ms ?? null,
        effect_after_stall: effect?.effect_after_stall ?? null,
        effect_deferred: effect?.effect_deferred ?? null,
        own_pause_ms: effect?.own_pause_ms ?? null,
        slide_before_swap: effect?.slide_before_swap ?? null,
        encounter_kind: effect?.encounter_kind ?? null,
        turn_wait_ms:
          cell.protocol === 'turn-tap'
            ? turnWaitMs({ framesA, keys, start: walk.start, tilePx: TILE_PX })
            : null,
        primed,
        refusals: refusalCounts({ calls: aCalls, results: aResults }),
      };
      const line = encodeRow(row);
      appendFileSync(
        join(runDir, 'frames', `${cell.cellId}.jsonl`),
        `${JSON.stringify({
          cell: cell.cellId,
          walk_k: walk.k,
          attempt: spec.attempt,
          warmup: walk.warmup,
          walk,
          plan: stall.plan,
          fired: keys,
          tiles: recA.tiles,
          aborted: recA.aborted,
          events: recB.events,
          effect_source: effectSource({ effect, actedAtMs }),
          missing_b: recB.missing,
          a_decode_errors: aDecodeErrors,
          framesA,
          framesB,
        })}\n`,
      );
      appendFileSync(join(runDir, 'rows.jsonl'), line);
      status({ state: 'walking', walk: walk.k, of: cell.walks });
      if (row.page_reloads !== 0) throw new Error('a rig page reloaded');
      if ((await A.evaluate(inPage.readState)).battle) {
        // A wild battle that is still deploying ends when its player's connection drops: A's
        // page reconnects, and its rejoin is a character with a new id.
        const before = aId;
        dropA?.();
        aId = await rejoined(A, before);
        aHint = null;
      }
    }
    writeFileSync(
      join(runDir, 'cells', `${cell.cellId}.facts.json`),
      JSON.stringify({
        build: a.build,
        linkSeed: link.described.seed,
        wsDecodeErrors: decodeErrors,
        telemetry: {
          otlpEndpointEnv: null,
          requestsOffOrigin: a.counts.offOrigin + b.counts.offOrigin,
        },
      }),
    );
  } finally {
    for (const browser of browsers) await browser.close().catch(() => {});
    link.close();
    vite.child.kill('SIGTERM');
    saveModuleLog();
  }
  return result;
}

function saveModuleLog() {
  try {
    writeFileSync(
      join(runDir, 'logs', `${cell.cellId}.module.log`),
      spacetime('logs', '-s', spec.hostHttp, spec.db, '-n', '1000000'),
    );
  } catch (e) {
    note(`module log failed: ${e.message}`);
  }
}

main().then(
  (state) => {
    status({ state });
    process.exit(0);
  },
  (error) => {
    note(`FAILED ${error.stack ?? error}`);
    status({ state: 'failed', error: String(error.message ?? error) });
    process.exit(1);
  },
);
