// One cell of the overnight experiment (docs/net-experiment.md, "How a night runs"): a walker
// browser and a watcher browser on a database of their own, a vite server, and a replay link.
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
import { createCellLink, routePage } from './links.mjs';
import { measureWalk, offTile, ownTileTimes, standsList, withdrawal } from './measures.mjs';
import * as inPage from './page.mjs';
import { fixedWalk, keyPlan, planWalks } from './patterns.mjs';
import { nextWalk } from './plan.mjs';
import { keyPhases, mulberry32, seedOf } from './rng.mjs';
import { countable, encodeRow, lateHistogram } from './rows.mjs';
import { median } from './stats.mjs';
import { measuredWalk } from './walks.mjs';
import {
  attributeStands,
  characterChanges,
  checkReplay,
  decodeServerFrame,
  replayDelta,
} from './wslog.mjs';
import { DIRS, loadZone, loadZoneMap, pathTiles, RIG, STEP, wasmMapProblems } from './zone-map.mjs';

const ZONE_ID = RIG.zoneId;
const WATCHER = RIG.watcher;
const STEP_MS = 200;
const TILE_PX = 32;
const WARMUPS = 3;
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

/** The first step of a shortest route over open tiles, or null when already there. */
function firstStep(zone, from, to) {
  if (from.x === to.x && from.y === to.y) return null;
  const ok = (x, y) => zone.open(x, y) || (x === to.x && y === to.y);
  const seen = new Set([`${from.x},${from.y}`]);
  let frontier = [{ at: from, first: null }];
  while (frontier.length > 0) {
    const next = [];
    for (const f of frontier) {
      for (const dir of DIRS) {
        const at = { x: f.at.x + STEP[dir].x, y: f.at.y + STEP[dir].y };
        const key = `${at.x},${at.y}`;
        if (seen.has(key) || !ok(at.x, at.y)) continue;
        seen.add(key);
        const first = f.first ?? dir;
        if (at.x === to.x && at.y === to.y) return first;
        next.push({ at, first });
      }
    }
    frontier = next;
  }
  throw new Error(`no open route from (${from.x}, ${from.y}) to (${to.x}, ${to.y})`);
}

const medianOr = (list, empty) => (list.length === 0 ? empty : median(list));

const atRest = (page) =>
  page.waitForFunction(inPage.ownAtRest, null, { timeout: 20_000, polling: 'raf' });

async function hookStep(page, dir) {
  await page.evaluate(inPage.hookStep, dir);
  await sleep(120);
  await atRest(page);
}

/** Walks the page's character to (x, y) by single hook steps; answers how many it took. */
async function goTo(page, zone, target) {
  for (let steps = 0; steps < 200; steps += 1) {
    const st = await page.evaluate(inPage.readState);
    if (st.stack !== 1) throw new Error('a context is open over the world');
    if (st.zone !== ZONE_ID) throw new Error(`the character left zone ${ZONE_ID}`);
    const dir = firstStep(zone, st.auth, target);
    if (dir === null) return steps;
    await hookStep(page, dir);
  }
  throw new Error(`no arrival at (${target.x}, ${target.y})`);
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

async function openPage(browser, link, { viteUrl, hostWs, everyN, name, onDownlink }) {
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
  page.on('request', (r) => {
    const url = r.url();
    if (!url.startsWith(viteUrl) && !url.startsWith('data:') && !url.startsWith('blob:'))
      counts.offOrigin += 1;
  });
  await page.addInitScript(inPage.installRig, { everyN });
  await routePage(page, link, { hostWs, viteWs: viteUrl.replace('http', 'ws'), onDownlink });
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

const spacetime = (...args) =>
  execFileSync('spacetime', args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

function plannedWalks(zone) {
  if (cell.protocol !== 'mix') {
    return Array.from({ length: WARMUPS + cell.walks }, (_, i) =>
      fixedWalk(cell.protocol, {
        k: i - WARMUPS,
        seedParts: [cell.row_key, cell.link, cell.rateHz],
      }),
    );
  }
  const seedParts =
    cell.part === 'calib' ? ['calib'] : [cell.link, cell.rateHz, cell.pass, cell.split];
  return planWalks({ zone, seedParts, count: cell.walks, warmups: WARMUPS });
}

async function main() {
  mkdirSync(join(runDir, 'cells'), { recursive: true });
  status({ state: 'setup' });
  const zone = loadZone(ZONE_ID, RIG);
  const walks = plannedWalks(zone);
  const done = new Set(spec.doneKs);
  const firstK = nextWalk(cell.walks, done);
  if (firstK === null) return 'done';
  const todo = walks
    .filter((w) => (w.k >= firstK - WARMUPS && w.k < firstK) || (w.k >= firstK && !done.has(w.k)))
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
  const link = createCellLink(cell.link, cell.split, { on: !cell.switchAfterJoin });
  const browsers = [await launch(), await launch()];
  let result = 'done';
  try {
    const everyN = cell.rateHz === 30 ? 2 : 1;
    const opts = { viteUrl: vite.url, hostWs: spec.hostWs, everyN };
    // B's message log: each server frame's character changes as the down lane delivers it.
    // Kept as it is delivered, on the wall clock the pages' frames are put on, and decoded after
    // the walk, so the delivery waits for nothing.
    const changes = [];
    let frames = [];
    let decodeErrors = 0;
    let lineDecodeErrors = 0;
    const onDownlink = (message, atMs) => {
      if (typeof message !== 'string') frames.push([message, atMs + (Date.now() - epoch())]);
    };
    const decodeFrames = () => {
      for (const [message, wallMs] of frames) {
        try {
          changes.push(...characterChanges(decodeServerFrame(message), wallMs));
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
    const b = await openPage(browsers[1], link, { ...opts, name: 'B', onDownlink });
    const a = await openPage(browsers[0], link, { ...opts, name: 'A' });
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
    await goTo(B, zone, WATCHER);
    await goTo(A, zone, todo[0].start);
    const aId = (await A.evaluate(inPage.readState)).ownId;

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
    for (const walk of todo) {
      if (existsSync(join(runDir, 'STOP'))) {
        result = 'stopped';
        break;
      }
      const wallStart = performance.now();
      let reposition = await goTo(A, zone, walk.start);
      reposition += await face(A, walk.startFacing);
      await B.waitForFunction(
        inPage.remoteAtRest,
        { id: aId, ...walk.start },
        { timeout: 20_000, polling: 'raf' },
      );
      if (cell.switchAfterJoin && !walk.warmup && switchedAt === null) {
        link.switchOn();
        switchedAt = epoch();
      }

      const phases = keyPhases(
        { row_key: cell.row_key, link: cell.link, rate_hz: cell.rateHz, k: walk.k },
        keyPlan(walk).length,
      );
      const stall = stallOf(cell.stall, walk, keyPlan(walk, { phases }));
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
      const sinceSeq = await B.evaluate(inPage.startWatcher, { id: aId });
      await A.evaluate(inPage.armWalker, {
        plan: stall.plan,
        leadMs: LEAD_MS + walk.restOffsetMs,
        allowed: [...allowed],
        signals: stall.signals,
        timeoutMs: 12_000 + (stall.ms ?? 0),
      });
      await A.evaluate(inPage.walkerDone);
      // A stall row is recorded until its held messages have gone on, and B has settled after.
      if (cell.stall !== null) {
        await sleep(50);
        if (stallEnd !== null) await sleep(Math.max(0, stallEnd - performance.now()));
      }
      await atRest(A);
      const end = (await A.evaluate(inPage.readState)).auth;
      // A walk B draws ending elsewhere is recorded (`off_tile`), not a failure of the cell.
      await B.waitForFunction(
        inPage.remoteAtRest,
        { id: aId, ...end },
        // Short beside a cell's deadline: the frames show where B rests.
        { timeout: 6_000, polling: 'raf' },
      ).catch(() => note(`walk ${walk.k}: B did not draw the walker at rest on its end tile`));
      await sleep(TAIL_MS);
      const recA = await A.evaluate(inPage.stopWalker);
      const recB = await B.evaluate(inPage.stopWatcher, { sinceSeq });
      const skewEnd = {
        a: await A.evaluate(inPage.clockSkew),
        b: await B.evaluate(inPage.clockSkew),
      };
      const stats = link.walkStats([A, B]);
      stallSignal = null;

      // Both pages' times on one wall clock.
      const framesA = recA.frames.map(([t, x, y]) => [t + skew.a, x, y]);
      const framesB = recB.frames.map(([t, ...rest]) => [t + skew.b, ...rest]);
      const keys = recA.fired.map((k) => ({ ...k, t: k.t + skew.a }));
      const measured = measuredWalk(walk, recA.tiles, recA.aborted);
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
      decodeFrames();
      const history = changes.filter(
        (c) => c.recv_ms >= walkFrom - REPLAY_HISTORY_MS && c.recv_ms <= walkTo,
      );
      const walkChanges = history.filter((c) => c.recv_ms >= walkFrom);
      const reads = framesB.map(([t]) => ({ t, frameMs }));
      const replayed = replayDelta({
        ServerClock,
        changes: history,
        drawnZoneId: ZONE_ID,
        reads: [{ t: keydown, frameMs }, ...reads],
      });
      const atKeydown = replayed[0];
      const overFrames = replayed.slice(1);
      const gaps = framesB.slice(1).map((f, i) => f[0] - framesB[i][0]);
      // The runner sees a message just before the page is sent it, and the page handles it
      // after the frame it is drawing: a frame is held to the replay at it or at the frame before.
      const recorded = framesB.map((f) => f[5]);
      const near = (r, i) =>
        typeof r?.delta === 'number' && typeof recorded[i] === 'number'
          ? Math.abs(r.delta - recorded[i])
          : Number.POSITIVE_INFINITY;
      const aligned = overFrames.map((r, i) =>
        i > 0 && near(overFrames[i - 1], i) < near(r, i) ? overFrames[i - 1] : r,
      );
      const replay = checkReplay(aligned, recorded, medianOr(gaps, frameMs));
      const ownSteps = walkChanges.filter(
        (c) => c.kind === 'update' && c.row.entity_id === String(aId),
      );
      // A row can carry more than one step (the server publishes the newest tile of a tick):
      // each path tile it moves the walker over is a step, back to back, the last starting at
      // the row's slot.
      const path = pathTiles(measured.walk);
      const steps = [];
      let reached = 0;
      for (const c of ownSteps) {
        const i = path.findIndex((t) => t.x === c.row.tile_x && t.y === c.row.tile_y);
        if (i <= reached) continue;
        const offset =
          replayDelta({
            ServerClock,
            changes: history,
            drawnZoneId: ZONE_ID,
            reads: [{ t: c.recv_ms, frameMs }],
          })[0].offset ?? null;
        for (let j = reached + 1; j <= i; j += 1) {
          steps.push({
            recv_ms: c.recv_ms,
            tile: [path[j].x, path[j].y],
            move_started_at_ms: c.row.move_started_at_ms - (i - j) * STEP_MS,
            offset_ms: offset,
          });
        }
        reached = i;
      }
      // The stands `standstills_50` counts, by its rule (50 ms, less a rounding error).
      const attributed =
        m.standstills_50 === null
          ? null
          : attributeStands({
              stands: standsList({ walk: measured.walk, keys, framesB, tilePx: TILE_PX }).filter(
                (x) => x.ms >= 50 - 1e-9,
              ),
              steps: steps.filter((st) => st.offset_ms !== null),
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
        run_id: spec.runId,
        stage: cell.stage,
        part: cell.part,
        slot: cell.slot,
        lane: cell.lane,
        cell: cell.cellId,
        arm: cell.arm,
        build_sha: cell.buildSha,
        row_key: cell.row_key,
        encounter_kind: null,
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
        steps: measured.walk.steps,
        planned_steps: walk.steps,
        key_phases: phases,
        key_fire_err_ms: fireErrs.length === 0 ? null : Math.max(...fireErrs),
        turn_kinds: measured.walk.turnKinds,
        start_facing: walk.startFacing,
        pause_regime: walk.pause?.regime ?? null,
        release_phase: walk.releasePhase,
        stall: cell.stall,
        off_plan: measured.offPlan,
        aborted: recA.aborted !== null,
        reposition_steps: reposition,
        ...countable(measured.walk, { offPlan: measured.offPlan }),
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
        off_tile: offTile({ keys, framesB, end, stepMs: STEP_MS, tilePx: TILE_PX }),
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
          missing_b: recB.missing,
          framesA: recA.frames.map(([t, ...rest]) => [t + skew.a, ...rest]),
          framesB,
        })}\n`,
      );
      appendFileSync(join(runDir, 'rows.jsonl'), line);
      status({ state: 'walking', walk: walk.k, of: cell.walks });
      if (row.page_reloads !== 0) throw new Error('a rig page reloaded');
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
    try {
      writeFileSync(
        join(runDir, 'logs', `${cell.cellId}.module.log`),
        spacetime('logs', '-s', spec.hostHttp, spec.db, '-n', '1000000'),
      );
      spacetime('delete', '-s', spec.hostHttp, '-y', spec.db);
    } catch (e) {
      note(`module log or delete failed: ${e.message}`);
    }
  }
  return result;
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
