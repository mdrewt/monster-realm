// The overnight runner (docs/net-experiment.md): `node run.mjs night|dry-run|status|stop`, and
// `node run.mjs --honest-check`.
// It builds each arm's commit once, starts its own SpacetimeDB host, runs the night's cells slot by slot in
// pinned lanes, and keeps the run directory, which is the only record.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { availableParallelism, cpus, homedir, loadavg, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  estimateDiskBytes,
  FLOOR_TEXT,
  HOST_METRICS_MINUTES,
  MIN_FREE_BYTES,
  planDiskBytes,
  refusal,
} from './disk.mjs';
import { burstEffectStep, kindCounts } from './effects.mjs';
import { exportSidecar as writeSidecarExport } from './export.mjs';
import {
  ARMS,
  breaker,
  cellDeadlineMs,
  chooseLanes,
  DOOR_KINDS,
  ENCOUNTER_KINDS,
  kindWalkIndex,
  laneDatabase,
  nightCells,
  nightGroups,
  pendingCells,
  pinning,
  planHash,
  progressLine,
  projectMinutes,
  REST_WAIT_MS,
  rowKeyOf,
  scheduledCells,
  slots,
  summariseCalibration,
  WARMUPS,
} from './plan.mjs';
import { keyPhases, mulberry32, seedOf } from './rng.mjs';
import { parseRows, ROW_SCHEMA } from './rows.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const CLIENT = join(ROOT, 'client');
const HOME = join(homedir(), 'mr-experiments');
const HOST_PORT = 3970;
const VITE_PORT = 5470;
const SIDECAR_PORT = 9470;
const MAX_LANES = 8;
const CALIBRATION_COUNTS = [1, 2, 4, 6, 8, 1];
const CALIBRATION_WALKS = 60;
const SLEEP_GAP_MS = 30_000;
/**
 * Wall seconds of a walk by protocol and of a cell's setup, for projections and deadlines: the
 * dry run's means (docs/net-experiment.md, "Dry run"), rounded up. An encounter walk's includes
 * the priming of its countdown, and a door or encounter burst's its scripted walker's join.
 */
const TIMINGS = {
  walkS: {
    mix: 3,
    press: 5.5,
    turn: 7,
    stall: 8.5,
    'turn-tap': 5.5,
    tap: 6,
    'door-walk': 10,
    door: 12,
    encounter: 25,
    crowd: 6,
  },
  setupS: 25,
};

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    'run-dir': { type: 'string' },
    lanes: { type: 'string' },
    'retry-failed': { type: 'boolean', default: false },
    'no-sidecar': { type: 'boolean', default: false },
    // The dry run's own: the short plan.
    dry: { type: 'boolean', default: false },
    // The honest walker's check against each arm's browser client.
    'honest-check': { type: 'boolean', default: false },
  },
});
const command = positionals[0];
if (
  flags.lanes !== undefined &&
  !(Number.isInteger(Number(flags.lanes)) && Number(flags.lanes) >= 1)
)
  throw new Error('--lanes takes a whole number of 1 or more');

const iso = () => new Date().toISOString();
/** Prometheus scrapes the host only with at least one target and every target up. */
const scraping = (services) => services.length > 0 && services.every((s) => s.health === 'up');

const readJson = (file, fallback = null) =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
/** Written whole or not at all: a reader never finds half a file. */
const writeJson = (file, value) => {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
};
const get = (url, ms = 5000) => fetch(url, { signal: AbortSignal.timeout(ms) });
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const cmdline = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
  } catch {
    return '';
  }
};
const killGroup = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
};
/** Kills every other process whose command line names `text`: a path only the runner's children are given. */
function killNaming(text) {
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid === process.pid || pid === process.ppid) continue;
    if (cmdline(pid).includes(text)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}
const portFree = (port) =>
  new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
  });

/** The run directory named, or the one whose progress log was written last. */
function newestRun() {
  if (flags['run-dir'] !== undefined) return resolve(flags['run-dir']);
  if (!existsSync(HOME)) return null;
  const written = (dir) => statSync(join(dir, 'progress.log')).mtimeMs;
  const runs = readdirSync(HOME)
    .map((name) => join(HOME, name))
    .filter((dir) => existsSync(join(dir, 'progress.log')))
    .sort((a, b) => written(b) - written(a));
  return runs[0] ?? null;
}

function status() {
  const dir = newestRun();
  if (dir === null) return console.log('no run directory');
  console.log(dir);
  const beat = readJson(join(dir, 'heartbeat.json'));
  if (beat !== null) console.log(JSON.stringify(beat, null, 2));
  const log = join(dir, 'progress.log');
  if (existsSync(log))
    console.log(readFileSync(log, 'utf8').trim().split('\n').slice(-5).join('\n'));
}

function stop() {
  const dir = newestRun();
  if (dir === null) return console.log('no run directory');
  writeFileSync(join(dir, 'STOP'), `${iso()}\n`);
  console.log(`${dir}: each lane ends its cell after the walk in progress`);
}

/** One night's runner over a run directory. */
class Night {
  constructor(dir, stage) {
    this.dir = dir;
    this.stage = stage;
    this.started = Date.now();
    this.builds = {};
    this.history = [];
    this.stoppedLanes = new Set();
    this.running = new Map();
    this.planned = new Set();
    this.host = null;
    this.remainingS = 0;
    this.lastCpu = null;
    // The last host-metrics sample, and whether the sidecar is scraping the host.
    this.hostMetricsAt = 0;
    this.sidecarScraping = false;
  }

  path(...parts) {
    return join(this.dir, ...parts);
  }

  log(text) {
    const line = `${iso()} | ${text}`;
    console.log(line);
    appendFileSync(this.path('progress.log'), `${line}\n`);
  }

  /** Refuses a second runner on the directory; a dead runner's lock is taken over. */
  lock() {
    const file = this.path('lock');
    const holder = Number(readJson(file, { pid: 0 }).pid);
    if (
      holder !== 0 &&
      holder !== process.pid &&
      alive(holder) &&
      cmdline(holder).includes('run.mjs')
    ) {
      throw new Error(`runner ${holder} holds ${this.dir}`);
    }
    writeJson(file, { pid: process.pid, at: iso() });
  }

  /** What a runner that died left running: its cells' process groups, its host, their browsers. */
  reap() {
    for (const name of existsSync(this.path('pids')) ? readdirSync(this.path('pids')) : []) {
      const pid = Number(readFileSync(this.path('pids', name), 'utf8'));
      if (alive(pid) && cmdline(pid).includes(this.dir)) killGroup(pid);
      rmSync(this.path('pids', name));
    }
    this.killChildren();
  }

  /** The cells, browsers, vite servers and host of this run directory, whoever started them. */
  killChildren() {
    for (const sub of ['specs/', 'tmp/', 'vite-cache/', 'stdb ']) killNaming(`${this.dir}/${sub}`);
  }

  tree() {
    const dirty = git('status', '--porcelain', '--untracked-files=no');
    if (dirty !== '')
      throw new Error(`the tree has uncommitted changes to tracked files:\n${dirty}`);
    return git('rev-parse', 'HEAD');
  }

  /**
   * Each arm's build, once: head from this checkout; another commit from a detached tree of its
   * own under trees/, with its own cargo target and node modules. Each gets its own server module.
   */
  build() {
    if (!existsSync(join(CLIENT, 'node_modules')))
      throw new Error('client/node_modules is missing: run npm ci in client/');
    const run = (cmd, args, { cwd = ROOT, env = process.env } = {}) => {
      const out = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28 });
      appendFileSync(
        this.path('logs', 'build.log'),
        `$ ${cmd} ${args.join(' ')} (in ${cwd})\n${out.stdout}${out.stderr}`,
      );
      if (out.status !== 0)
        throw new Error(`${cmd} ${args.join(' ')} failed: see ${this.path('logs', 'build.log')}`);
    };
    const module = (tree, targetDir, file) => {
      const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
      run('just', ['wasm'], { cwd: tree, env });
      run(
        'cargo',
        [
          'build',
          '-p',
          'monster-realm-module',
          '--release',
          '--target',
          'wasm32-unknown-unknown',
          '--features',
          'open_join',
        ],
        { cwd: tree, env },
      );
      copyFileSync(
        join(targetDir, 'wasm32-unknown-unknown/release/monster_realm_module.wasm'),
        file,
      );
    };
    const clean = (tree) =>
      execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
        cwd: tree,
        encoding: 'utf8',
      }).trim();
    for (const build of new Set(ARMS.map((a) => a.build))) {
      const file = this.path(`module.${build}.wasm`);
      if (build === 'head') {
        module(ROOT, resolve(ROOT, process.env.CARGO_TARGET_DIR ?? 'target'), file);
        this.builds.head = { tree: ROOT, clientDir: CLIENT, sha: this.sha, module: file };
        continue;
      }
      const tree = this.path('trees', build);
      if (!existsSync(tree)) run('git', ['worktree', 'add', '--detach', tree, build]);
      const sha = git('-C', tree, 'rev-parse', 'HEAD');
      if (!sha.startsWith(build)) throw new Error(`${tree} is at ${sha}, not ${build}`);
      if (clean(tree) !== '') throw new Error(`${tree} has changes to tracked files`);
      module(tree, this.path('trees', `${build}-target`), file);
      // A marker written once `npm ci` has finished, so an install cut short is run again.
      const installed = this.path('trees', `${build}.npm-ci-done`);
      if (!existsSync(installed)) {
        run('npm', ['ci', '--prefer-offline'], { cwd: join(tree, 'client') });
        writeFileSync(installed, '');
      }
      // A build may not leave its tree changed.
      if (clean(tree) !== '') throw new Error(`building ${build} changed tracked files in ${tree}`);
      this.builds[build] = { tree, clientDir: join(tree, 'client'), sha, module: file };
    }
    // A build may not leave the tree changed.
    this.tree();
    return ARMS.map((a) => ({
      ...a,
      sha: this.builds[a.build].sha,
      module_sha256: createHash('sha256')
        .update(readFileSync(this.builds[a.build].module))
        .digest('hex'),
    }));
  }

  async startHost(cpuList) {
    if (!(await portFree(HOST_PORT)))
      throw new Error(`port ${HOST_PORT} is taken: the runner starts its own host`);
    const cli = /Path: (\S+)/.exec(
      execFileSync('spacetime', ['--version'], { encoding: 'utf8' }),
    )?.[1];
    if (cli === undefined) throw new Error('spacetime --version names no install path');
    const out = openSync(this.path('logs', 'host.log'), 'a');
    this.host = spawn(
      'taskset',
      [
        '-c',
        cpuList.join(','),
        join(dirname(cli), 'spacetimedb-standalone'),
        'start',
        '--data-dir',
        this.path('stdb'),
        '--jwt-pub-key-path',
        this.path('stdb-keys', 'id_ecdsa.pub'),
        '--jwt-priv-key-path',
        this.path('stdb-keys', 'id_ecdsa'),
        '--listen-addr',
        `127.0.0.1:${HOST_PORT}`,
      ],
      { detached: true, stdio: ['ignore', out, out] },
    );
    writeFileSync(this.path('pids', 'host.pid'), String(this.host.pid));
    for (let i = 0; i < 150; i += 1) {
      if (this.host.exitCode !== null) break;
      let up = false;
      try {
        up = (await get(`http://127.0.0.1:${HOST_PORT}/v1/ping`)).ok;
      } catch {
        // not listening yet
      }
      if (up) return this.login();
      await sleep(200);
    }
    throw new Error(`the host did not answer: see ${this.path('logs', 'host.log')}`);
  }

  /**
   * The run's own CLI config, logged in as an identity the host issued: the host's keys live in
   * the run directory, so the identity owns the lane databases across restarts, and no publish
   * depends on the operator's login or the login service.
   */
  async login() {
    if (existsSync(this.cliConfig)) return;
    const res = await fetch(`http://127.0.0.1:${HOST_PORT}/v1/identity`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`the host refused an identity: ${res.status}`);
    const { token } = await res.json();
    if (typeof token !== 'string' || token === '') throw new Error('the host issued no token');
    // Written whole or not at all: a login the kill cuts short leaves no config to trust. The
    // token is the throwaway host's, on its argv for the CLI's lifetime and never in a message.
    const part = `${this.cliConfig}.part`;
    rmSync(part, { force: true });
    try {
      execFileSync('spacetime', ['--config-path', part, 'login', '--token', token], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 30_000,
      });
    } catch (e) {
      throw new Error(`spacetime login failed: ${String(e.stderr ?? '').trim() || 'no output'}`);
    }
    renameSync(part, this.cliConfig);
  }

  get cliConfig() {
    return this.path('cli.toml');
  }

  /**
   * The lane databases the host reports: the most lanes of this call's slots or of any cell this
   * run has started (a cut-short calibration included), as every lane's database stays in the
   * host's metrics.
   */
  databases(slotList = []) {
    const file = this.path('cells.jsonl');
    const started = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((l) => l.includes('"event":"start"'))
          .map((l) => {
            try {
              return JSON.parse(l).lane + 1;
            } catch {
              return 0;
            }
          })
          .filter(Number.isInteger)
      : [];
    return Math.max(1, ...slotList.map((slot) => slot.length), ...started);
  }

  /** The sidecar is a convenience: a run goes on without it. */
  startSidecar() {
    if (flags['no-sidecar']) return { sidecar_ok: false, reason: 'not started (--no-sidecar)' };
    const env = {
      ...process.env,
      MR_EXP_PROM_PORT: String(SIDECAR_PORT),
    };
    const up = spawnSync(
      'docker',
      ['compose', '-f', join(import.meta.dirname, 'sidecar/compose.yml'), 'up', '-d'],
      {
        env,
        encoding: 'utf8',
        timeout: 180_000,
      },
    );
    appendFileSync(
      this.path('logs', 'sidecar.log'),
      `${up.stdout ?? ''}${up.stderr ?? ''}${up.error ?? ''}\n`,
    );
    if (up.status !== 0)
      return { sidecar_ok: false, reason: 'docker compose up failed: see logs/sidecar.log' };
    this.sidecarUp = true;
    return { sidecar_ok: true, prometheus: `http://127.0.0.1:${SIDECAR_PORT}` };
  }

  async sidecarTargets() {
    try {
      const res = await get(`http://127.0.0.1:${SIDECAR_PORT}/api/v1/targets`);
      const body = await res.json();
      return body.data.activeTargets.map((t) => ({ job: t.labels.job, health: t.health }));
    } catch (e) {
      return [{ job: 'prometheus', health: `unreachable: ${e.message}` }];
    }
  }

  /** The night's Prometheus series of the host and of the machine's load, an hour a file. */
  async exportSidecar() {
    if (!this.sidecarUp) return;
    mkdirSync(this.path('prometheus'), { recursive: true });
    const file = (stamp, name) => this.path('prometheus', `${stamp}.${name}.json`);
    try {
      await writeSidecarExport({
        // The timeout covers the whole streamed body of an hour, over 512 MiB on a busy night.
        get: (url) => get(url, 600_000),
        base: `http://127.0.0.1:${SIDECAR_PORT}`,
        from: this.started,
        to: Date.now(),
        open: (stamp, name) => createWriteStream(file(stamp, name)),
        remove: (stamp, name) => rmSync(file(stamp, name), { force: true }),
      });
    } catch (e) {
      this.log(`sidecar export failed: ${e.message}`);
    }
  }

  stopSidecar() {
    if (!this.sidecarUp) return;
    this.sidecarUp = false;
    spawnSync(
      'docker',
      ['compose', '-f', join(import.meta.dirname, 'sidecar/compose.yml'), 'down'],
      {
        env: { ...process.env, MR_EXP_PROM_PORT: String(SIDECAR_PORT) },
        timeout: 120_000,
      },
    );
  }

  rows() {
    const file = this.path('rows.jsonl');
    if (!existsSync(file)) return [];
    return parseRows(readFileSync(file, 'utf8')).rows;
  }

  /** A write cut short leaves a last line with no newline: it is cut, every whole line is kept. */
  repair() {
    const files = [
      this.path('rows.jsonl'),
      this.path('cells.jsonl'),
      ...['frames', 'ws'].flatMap((d) =>
        existsSync(this.path(d)) ? readdirSync(this.path(d)).map((f) => this.path(d, f)) : [],
      ),
    ];
    for (const file of files) {
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      const cut = text.lastIndexOf('\n') + 1;
      if (cut !== text.length) {
        writeFileSync(file, text.slice(0, cut));
        this.log(`cut a last line with no newline from ${file}`);
      }
    }
  }

  cellLines() {
    const file = this.path('cells.jsonl');
    if (!existsSync(file)) return [];
    return parseRows(readFileSync(file, 'utf8')).rows;
  }

  cellLine(line) {
    appendFileSync(this.path('cells.jsonl'), `${JSON.stringify({ at: iso(), ...line })}\n`);
  }

  sample() {
    const stat = readFileSync('/proc/stat', 'utf8')
      .split('\n')[0]
      .trim()
      .split(/\s+/)
      .slice(1)
      .map(Number);
    const total = stat.reduce((a, b) => a + b, 0);
    const idle = stat[3] + stat[4];
    const busy =
      this.lastCpu === null
        ? null
        : 1 - (idle - this.lastCpu.idle) / Math.max(1, total - this.lastCpu.total);
    this.lastCpu = { total, idle };
    const available = /MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'));
    appendFileSync(
      this.path('machine.jsonl'),
      `${JSON.stringify({ at: iso(), load: loadavg(), cpu_busy: busy, mem_available_kb: Number(available?.[1] ?? 0) })}\n`,
    );
  }

  async hostMetrics() {
    this.hostMetricsAt = Date.now();
    // A sidecar that stops scraping mid-night puts the runner back on a sample a minute.
    if (this.sidecarScraping) this.sidecarScraping = scraping(await this.sidecarTargets());
    try {
      const res = await get(`http://127.0.0.1:${HOST_PORT}/v1/metrics`);
      appendFileSync(
        this.path('host-metrics.jsonl'),
        `${JSON.stringify({ at: iso(), metrics: await res.text() })}\n`,
      );
    } catch (e) {
      appendFileSync(
        this.path('host-metrics.jsonl'),
        `${JSON.stringify({ at: iso(), error: e.message })}\n`,
      );
    }
  }

  heartbeat(extra = {}) {
    // A cell's newest end line, for the cells this start has planned.
    const newest = new Map();
    for (const l of this.cellLines()) {
      if (l.event === 'end' && this.planned.has(l.cellId)) newest.set(l.cellId, l.state);
    }
    const states = [...newest.values()];
    const done = states.filter((st) => st === 'done').length;
    const failed = states.filter((st) => st === 'failed' || st === 'stalled').length;
    const total = this.planned.size;
    const walksDone = countedWalks(this.rows());
    const lanes = [...this.running.values()].map((r) => {
      const st = readJson(this.path('cells', `${r.cell.cellId}.status.json`), {});
      return {
        lane: r.cell.lane,
        cell: r.cell.cellId,
        state: st.state ?? 'starting',
        walk: st.walk ?? null,
      };
    });
    const projectedEndMs = Date.now() + this.remainingS * 1000;
    writeJson(this.path('heartbeat.json'), {
      at: iso(),
      stage: this.stage,
      cells_done: done,
      cells_failed: failed,
      cells_left: Math.max(0, total - newest.size),
      walks_done: walksDone,
      lanes,
      lane_stopped: [...this.stoppedLanes],
      projected_end: new Date(projectedEndMs).toISOString(),
      ...extra,
    });
    return progressLine({
      done,
      failed,
      total,
      walksDone,
      elapsedMs: Date.now() - this.started,
      projectedEndMs,
      now: Date.now(),
    });
  }

  /** Bytes free in the run directory's file system. */
  freeBytes() {
    const fs = statfsSync(this.dir);
    return fs.bavail * fs.bsize;
  }

  /** Throws when `bytes` would leave less than the floor free. */
  refuseUnlessFits(bytes) {
    const refused = refusal({ freeBytes: this.freeBytes(), estimateBytes: bytes });
    if (refused !== null) throw new Error(`${refused} at ${this.dir}`);
  }

  /** The counted walks a cell already has a row for. */
  doneKs(cellId, rows) {
    return rows.filter((r) => r.cell === cellId && !r.warmup).map((r) => r.walk_k);
  }

  /**
   * Runs slots one after another. `slotList` holds cells with their slot and lane; `cpuOf(lane)`
   * the lane's CPUs. Answers 'done' or 'stopped'.
   */
  async runSlots(slotList, { cpuOf, soloCpus, timings }) {
    const rows = this.rows();
    const ends = this.cellLines().filter((l) => l.event === 'end');
    const doneOf = (c) => new Set(this.doneKs(c.cellId, rows)).size;
    const skip = new Set();
    for (const slot of slotList) {
      for (const cell of slot) {
        const last = ends.filter((l) => l.cellId === cell.cellId).at(-1);
        const complete = doneOf(cell) >= cell.walks;
        const gaveUp = last !== undefined && (last.state === 'failed' || last.state === 'stalled');
        if (complete || (gaveUp && !flags['retry-failed'])) skip.add(cell.cellId);
      }
    }
    const pending = pendingCells(slotList, skip);
    const cellS = (c) => cellDeadlineMs(c, timings) / 2000;
    const secondsOf = (cells) => cells.reduce((s, c) => s + cellS(c), 0);
    // A solo cell runs alone in its slot: its time is not shared among the lanes.
    const remainingOf = (cells, lanes) =>
      secondsOf(cells.filter((c) => c.solo !== true)) / lanes +
      secondsOf(cells.filter((c) => c.solo === true));
    const { bytes } = planDiskBytes({
      slots: pending,
      remaining: (c) => Math.max(0, c.walks - doneOf(c)),
      seconds: cellS,
      sidecar: this.sidecarScraping === true,
      databases: this.databases(slotList),
    });
    if (bytes > 0) this.refuseUnlessFits(bytes);
    for (let i = 0; i < pending.length; i += 1) {
      const slot = pending[i];
      if (slot.length === 0) continue;
      const lanes = Math.max(1, ...slotList.map((s) => s.length));
      this.remainingS = remainingOf(pending.slice(i).flat(), lanes);
      if (existsSync(this.path('STOP'))) return 'stopped';
      const sha = this.tree();
      if (sha !== this.sha) throw new Error(`the checkout moved from ${this.sha} to ${sha}`);
      if (this.freeBytes() < MIN_FREE_BYTES) {
        throw new Error(`under ${FLOOR_TEXT} free at ${this.dir}`);
      }
      await this.runSlot(slot, { cpuOf, soloCpus, timings });
      if (
        [...new Set(slotList.flat().map((c) => c.lane))].every((lane) =>
          this.stoppedLanes.has(lane),
        )
      ) {
        throw new Error('every lane has stopped after three failures in a row');
      }
    }
    return existsSync(this.path('STOP')) ? 'stopped' : 'done';
  }

  async runSlot(slot, { cpuOf, soloCpus = null, timings }) {
    const allRows = this.rows();
    const starts = this.cellLines().filter((l) => l.event === 'start');
    const slotKey = `${slot[0].stage}-${slot[0].slot}-${Date.now()}`;
    for (const cell of slot) {
      const attempt = starts.filter((l) => l.cellId === cell.cellId).length + 1;
      const log = this.path('logs', `${cell.cellId}.log`);
      if (this.stoppedLanes.has(cell.lane)) {
        this.cellLine({
          event: 'end',
          cellId: cell.cellId,
          lane: cell.lane,
          slot: cell.slot,
          state: 'failed',
          error: 'the lane has stopped',
        });
        continue;
      }
      const vitePort = VITE_PORT + cell.lane;
      if (!(await portFree(vitePort))) {
        killNaming(`${this.dir}/vite-cache/lane-${cell.lane}-`);
        await sleep(500);
      }
      const build = this.builds[cell.build];
      rmSync(this.path('barrier', `${cell.cellId}.ready`), { force: true });
      rmSync(this.path('cells', `${cell.cellId}.status.json`), { force: true });
      const specFile = this.path('specs', `${cell.cellId}.json`);
      mkdirSync(this.path('tmp', `lane-${cell.lane}`), { recursive: true });
      writeJson(specFile, {
        runDir: this.dir,
        runId: this.runId,
        attempt,
        doneKs: this.doneKs(cell.cellId, allRows),
        vitePort,
        viteCacheDir: this.path('vite-cache', `lane-${cell.lane}-${cell.build}`),
        hostWs: `ws://127.0.0.1:${HOST_PORT}`,
        hostHttp: `http://127.0.0.1:${HOST_PORT}`,
        // The lane's database, cleared by each cell's publish.
        db: laneDatabase(this.runId, cell.lane),
        cliConfig: this.cliConfig,
        // The arm's client is served; Playwright is head's.
        clientDir: build.clientDir,
        toolClientDir: CLIENT,
        moduleWasm: build.module,
        slotKey,
        cell: { ...cell, buildSha: build.sha },
      });
      const out = openSync(log, 'a');
      const child = spawn(
        'taskset',
        [
          '-c',
          // A solo cell has every lane's CPUs.
          (cell.solo === true && soloCpus !== null ? soloCpus : cpuOf(cell.lane)).join(','),
          process.execPath,
          join(import.meta.dirname, 'cell.mjs'),
          specFile,
        ],
        {
          detached: true,
          stdio: ['ignore', out, out],
          env: { ...process.env, TMPDIR: this.path('tmp', `lane-${cell.lane}`) },
        },
      );
      const entry = {
        cell,
        child,
        log,
        startedAt: Date.now(),
        deadline: Date.now() + killAfterMs(cell, timings),
        exit: null,
      };
      child.on('exit', (code) => {
        entry.exit = code ?? -1;
      });
      child.on('error', () => {
        entry.exit = -1;
      });
      writeFileSync(this.path('pids', `${cell.cellId}.pid`), String(child.pid));
      this.running.set(cell.cellId, entry);
      this.cellLine({
        event: 'start',
        cellId: cell.cellId,
        lane: cell.lane,
        slot: cell.slot,
        attempt,
        log,
      });
    }

    let released = false;
    let last = Date.now();
    let tick = 0;
    while (this.running.size > 0) {
      await sleep(1000);
      const now = Date.now();
      if (now - last > SLEEP_GAP_MS) {
        const gap = now - last;
        for (const r of this.running.values()) r.deadline += gap;
        this.log(
          `${Math.round(gap / 1000)} s did not pass for the runner: every deadline moved by it`,
        );
      }
      last = now;
      tick += 1;
      const entries = [...this.running.values()];
      if (
        !released &&
        entries.every(
          (r) => r.exit !== null || existsSync(this.path('barrier', `${r.cell.cellId}.ready`)),
        )
      ) {
        writeFileSync(this.path('barrier', `slot-${slotKey}.go`), '');
        released = true;
      }
      for (const r of entries) {
        const stalled = r.exit === null && now > r.deadline;
        if (r.exit === null && !stalled) continue;
        killGroup(r.child.pid);
        killNaming(`${this.dir}/tmp/lane-${r.cell.lane}/`);
        const st = readJson(this.path('cells', `${r.cell.cellId}.status.json`), {});
        const state = stalled ? 'stalled' : r.exit === 0 ? (st.state ?? 'failed') : 'failed';
        const error = stalled
          ? `still running at ${Math.round(killAfterMs(r.cell, timings) / 1000)} s, twice its planned ${Math.round(cellDeadlineMs(r.cell, timings) / 2000)} s and B's waits for rest`
          : state === 'failed'
            ? (st.error ?? `exit ${r.exit}`)
            : null;
        this.cellLine({
          event: 'end',
          cellId: r.cell.cellId,
          lane: r.cell.lane,
          slot: r.cell.slot,
          state,
          error,
          log: r.log,
          durationMs: now - r.startedAt,
        });
        if (state !== 'done')
          this.log(`cell ${r.cell.cellId} ${state}: ${error ?? 'ended at STOP'} (${r.log})`);
        if (state !== 'stopped') this.history.push({ lane: r.cell.lane, arm: r.cell.arm, state });
        if (breaker(this.history, r.cell.lane) && !this.stoppedLanes.has(r.cell.lane)) {
          this.stoppedLanes.add(r.cell.lane);
          this.log(`lane ${r.cell.lane} stopped after three failures in a row`);
        }
        rmSync(this.path('pids', `${r.cell.cellId}.pid`), { force: true });
        this.running.delete(r.cell.cellId);
      }
      if (tick % 15 === 0) {
        appendFileSync(this.path('progress.log'), `${this.heartbeat()}\n`);
        this.sample();
      }
      // A scraping sidecar keeps the host's metrics every 15 s; the runner's own copy is its
      // fallback. The interval runs across slots.
      const every =
        this.sidecarScraping === true
          ? HOST_METRICS_MINUTES.withSidecar
          : HOST_METRICS_MINUTES.alone;
      if (now - this.hostMetricsAt >= every * 60_000) await this.hostMetrics();
    }
    this.heartbeat();
  }

  close() {
    for (const r of this.running.values()) killGroup(r.child.pid);
    if (this.host !== null) killGroup(this.host.pid);
    this.killChildren();
    rmSync(this.path('pids', 'host.pid'), { force: true });
    rmSync(this.path('lock'), { force: true });
  }
}

const cpuIds = () => Array.from({ length: availableParallelism() }, (_, i) => i);
const fits = (lanes) => lanes * 3 <= availableParallelism() - 2;

/**
 * The dry run's rows: press on an even link, turn and switch on an uneven one, one stall, each
 * door, encounter and tap row, a door or encounter cell walking each of its kinds once, and the
 * crowd with 3 jittery walkers.
 */
function dryGroups() {
  const all = nightGroups();
  const pick = (test, walks) => all.filter(test).map((g) => ({ ...g, walks }));
  const at = (part, link, rateHz) => (g) =>
    g.part === part && g.link === link && g.rateHz === rateHz;
  return [
    ...pick(at('press', 'c100', 60), 3),
    ...pick(at('turn', 'u40-120', 30), 4),
    ...pick((g) => g.part === 'stall' && g.stall === 'held1' && g.rateHz === 60, 2),
    ...pick(at('switch', 'u40-120', 60), 3),
    ...pick(at('x2.3', 'c100', 60), 3),
    ...pick(at('tap', 'local', 30), 3),
    ...pick(at('door-walk', 'u40-120', 60), 3),
    ...pick(at('door', 'c150', 30), DOOR_KINDS.length),
    ...pick(at('encounter', 'local', 60), ENCOUNTER_KINDS.length),
    ...pick((g) => g.part === 'crowd' && g.jittery === 3 && g.rateHz === 60, 3),
  ];
}

async function calibrate(night, manifest, timings) {
  // An interrupted calibration is run again whole: its cells take the attempt's number.
  manifest.calibrations = (manifest.calibrations ?? 0) + 1;
  writeJson(night.path('manifest.json'), manifest);
  const tag = `a${manifest.calibrations}r`;
  const counts = (flags.dry ? [1, 2, 1] : CALIBRATION_COUNTS).filter(fits);
  const walks = flags.dry ? 3 : CALIBRATION_WALKS;
  const cellOf = (run, lanes, lane) => ({
    id: `cal.calib.c100.60.${tag}${run}n${lanes}`,
    cellId: `cal.calib.c100.60.${tag}${run}n${lanes}.l${lane}.W2`,
    // The calibration measures the machine on the watcher's head build.
    arm: 'W2',
    build: 'head',
    watcher: 'on',
    row_key: 'calib',
    stage: 'cal',
    part: 'calib',
    protocol: 'mix',
    link: 'c100',
    rateHz: 60,
    pass: 1,
    split: 'tuning',
    stall: null,
    switchAfterJoin: false,
    walks,
    variant: 'P95',
    percentile: 95,
    slot: run,
    lane,
  });
  const runs = counts.map((lanes, run) =>
    Array.from({ length: lanes }, (_, lane) => cellOf(run, lanes, lane)),
  );
  for (const c of runs.flat()) night.planned.add(c.cellId);
  const began = Date.now();
  const cpu = pinning(Math.max(...counts), cpuIds()).lanes;
  const outcome = await night.runSlots(runs, { cpuOf: (lane) => cpu[lane], timings });
  if (outcome !== 'done') return null;
  const rows = night.rows();
  const of = (cells) => rows.filter((r) => cells.some((c) => c.cellId === r.cell));
  const whole = (cells) => cells.every((c) => new Set(night.doneKs(c.cellId, rows)).size >= walks);
  const report = runs.map((cells, run) => ({
    lanes: counts[run],
    complete: whole(cells),
    pooled: summariseCalibration(of(cells)),
    perLane: cells.map((c) => summariseCalibration(of([c]))),
  }));
  const ones = report.filter((r) => r.lanes === 1);
  let decision;
  if (ones.length < 2 || ones.some((r) => !r.complete)) {
    decision = { lanes: 1, reason: 'calibration-incomplete', passes: [] };
  } else {
    const firstBroken = report.findIndex((r) => r.lanes > 1 && !r.complete);
    const usable = report.filter((r, i) => r.lanes > 1 && (firstBroken === -1 || i < firstBroken));
    decision = chooseLanes({
      baseline: summariseCalibration(of([...runs[0], ...runs[runs.length - 1]])),
      baselineRuns: [ones[0].pooled, ones[1].pooled],
      counts: usable.map((r) => ({ lanes: r.lanes, summary: r.pooled })),
    });
  }
  const result = {
    at: iso(),
    minutes: (Date.now() - began) / 60000,
    walksPerLane: walks,
    runs: report,
    decision,
  };
  writeJson(night.path('calibration.json'), result);
  night.log(`calibration: ${decision.lanes} lanes (${decision.reason})`);
  return result;
}

/** The night: the calibration unless lanes are given, then every row in every arm. */
async function runPlan(night, manifest, timings) {
  const groups = flags.dry ? dryGroups() : nightGroups();
  if (manifest.stages.night === undefined && !flags.dry) {
    // Before any cell, calibration included, at one lane (or the operator's): the longest the
    // night can run, so a night the calibration slows does not stop on disk after it. The check
    // of the slots before they run repeats it at the lanes chosen.
    const cells = nightCells(groups);
    const calibrating = flags.lanes === undefined && !existsSync(night.path('calibration.json'));
    const calibrationCells = calibrating ? CALIBRATION_COUNTS.reduce((s, n) => s + n, 0) : 0;
    const fitLanes = Number(flags.lanes ?? 1);
    night.refuseUnlessFits(
      estimateDiskBytes({
        walks: cells.reduce((s, c) => s + c.walks, 0) + calibrationCells * CALIBRATION_WALKS,
        cells: cells.length + calibrationCells,
        minutes: projectMinutes(groups, fitLanes, timings),
        sidecar: night.sidecarScraping === true,
        databases: Math.max(
          night.databases(),
          fitLanes,
          calibrating ? Math.max(0, ...CALIBRATION_COUNTS.filter(fits)) : 0,
        ),
      }),
    );
  }
  let lanes;
  let lanesSource;
  if (flags.lanes !== undefined) {
    lanes = Number(flags.lanes);
    lanesSource = 'operator (--lanes)';
  } else {
    const calibration =
      readJson(night.path('calibration.json')) ?? (await calibrate(night, manifest, timings));
    if (calibration === null) return 'stopped';
    lanes = calibration.decision.lanes;
    lanesSource = `calibration (${calibration.decision.reason})`;
  }
  if (flags.dry) {
    lanes = 2;
    lanesSource = 'the dry run takes 2 lanes whatever its three-walk calibration says';
  }
  const stored = manifest.stages.night;
  const plan = { lanes: stored?.lanes ?? lanes, groups };
  const hash = planHash(plan);
  if (stored !== undefined && stored.hash !== hash) {
    throw new Error(
      'the plan of this run directory is not the plan this checkout makes: start a new run',
    );
  }
  if (stored === undefined) {
    const minutes = projectMinutes(groups, plan.lanes, timings);
    manifest.stages.night = {
      ...plan,
      hash,
      lanesSource,
      pinning: pinning(plan.lanes, cpuIds()),
      projectedMinutes: minutes,
      // The verdict's cells.
      scheduled: scheduledCells(groups),
    };
    writeJson(night.path('manifest.json'), manifest);
    night.log(`the night is projected at ${(minutes / 60).toFixed(1)} h on ${plan.lanes} lanes`);
  }
  const cells = nightCells(plan.groups);
  for (const c of cells) night.planned.add(c.cellId);
  const cpu = pinning(plan.lanes, cpuIds()).lanes;
  return night.runSlots(slots(cells, plan.lanes), {
    cpuOf: (lane) => cpu[lane],
    soloCpus: cpu.flat().sort((a, b) => a - b),
    timings,
  });
}

async function runNight() {
  const stage = 'night';
  const sha = git('rev-parse', 'HEAD');
  const stamp = iso().replace(/[-:]/g, '').slice(0, 15);
  const dir =
    flags['run-dir'] !== undefined
      ? resolve(flags['run-dir'])
      : join(HOME, `${stamp}-${sha.slice(0, 8)}`);
  if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, 'progress.log')))
    throw new Error(`${dir} holds files and is not a run directory`);
  for (const sub of ['', 'logs', 'frames', 'cells', 'barrier', 'pids', 'specs', 'tmp'])
    mkdirSync(join(dir, sub), { recursive: true });
  const night = new Night(dir, stage);
  night.lock();
  let outcome = 'failed';
  const onSignal = () => {
    night.close();
    process.exit(130);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);
  try {
    night.reap();
    // What was killed may still be ending a write.
    await sleep(1000);
    rmSync(night.path('STOP'), { force: true });
    night.sha = night.tree();
    const manifest = readJson(night.path('manifest.json')) ?? {
      runId: dir.split('/').at(-1),
      sha: night.sha,
      stages: {},
      nights: [],
    };
    if (manifest.sha !== night.sha)
      throw new Error(
        `this run directory is of commit ${manifest.sha}; the checkout is at ${night.sha}`,
      );
    night.runId = manifest.runId;
    night.repair();
    night.log(`${stage} starts on ${night.sha} in ${dir}`);
    manifest.arms = night.build();
    // Each start's builds, so a resume that built a different module is on record.
    manifest.armsByStart = [...(manifest.armsByStart ?? []), manifest.arms];
    const hostLanes = Math.min(MAX_LANES, Math.floor((availableParallelism() - 2) / 3));
    const rest = pinning(hostLanes, cpuIds()).rest;
    // The runner keeps off the lanes' CPUs too.
    spawnSync('taskset', ['-cp', rest.join(','), String(process.pid)]);
    await night.startHost(rest);
    const sidecar = night.startSidecar();
    if (sidecar.sidecar_ok) {
      await sleep(20_000);
      sidecar.services = await night.sidecarTargets();
      sidecar.sidecar_ok = scraping(sidecar.services);
    }
    night.sidecarScraping = sidecar.sidecar_ok;
    night.log(
      `sidecar_ok ${sidecar.sidecar_ok}${sidecar.reason === undefined ? '' : `: ${sidecar.reason}`}`,
    );
    manifest.nights.push({
      stage,
      startedAt: iso(),
      argv: process.argv.slice(2),
      sidecar,
      machine: {
        cpus: availableParallelism(),
        model: cpus()[0]?.model,
        memBytes: totalmem(),
        kernel: release(),
        node: process.version,
        spacetime: execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .at(-1),
        playwright: readJson(join(CLIENT, 'node_modules/@playwright/test/package.json'))?.version,
      },
    });
    manifest.viteEnv = {
      VITE_MR_REMOTE_WATCHER: "the arm's watcher: off in O, on in W1 and W2",
      VITE_STDB_URI: `ws://127.0.0.1:${HOST_PORT}`,
    };
    manifest.telemetry = {
      enabled: false,
      why: "a rig page is served with no VITE_* variable but the host, the database, the watcher switch and the OIDC placeholders, so the client resolves its telemetry as disabled; each cell counts its pages' requests to neither the vite origin nor the game's host in cells/<cell>.facts.json",
    };
    manifest.timings = TIMINGS;
    writeJson(night.path('manifest.json'), manifest);
    writeJson(night.path('schema.json'), ROW_SCHEMA);
    night.sample();
    await night.hostMetrics();

    outcome = await runPlan(night, manifest, TIMINGS);
    const facts = readdirSync(night.path('cells'))
      .filter((f) => f.endsWith('.facts.json'))
      .map((f) => readJson(night.path('cells', f)));
    const offOrigin = facts.reduce((n, f) => n + f.telemetry.requestsOffOrigin, 0);
    if (offOrigin > 0)
      night.log(
        `${offOrigin} page requests went to neither the vite origin nor the game's host: telemetry may not be off`,
      );
    manifest.nights.at(-1).endedAt = iso();
    manifest.nights.at(-1).outcome = outcome;
    manifest.nights.at(-1).requestsOffOrigin = offOrigin;
    // Each encounter row key's battles by the kind they were labelled, as found.
    manifest.nights.at(-1).encounterKinds = Object.fromEntries(
      ARMS.map(({ arm }) => [arm, kindCounts(night.rows().filter((r) => r.arm === arm))]),
    );
    writeJson(night.path('manifest.json'), manifest);
    night.heartbeat({ ended: outcome });
    await night.hostMetrics();
    night.log(`${stage} ${outcome}`);
  } catch (error) {
    night.log(`${stage} stopped: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await night.exportSidecar();
    night.stopSidecar();
    night.close();
  }
  return { dir, outcome };
}

/** A crowd walk writes a row per walker it records: a walk is a cell and a `walk_k`. */
const walkKey = (r) => `${r.cell}#${r.walk_k}`;

/** The counted walks of a list of rows, a crowd walk once. */
function countedWalks(rows) {
  return new Set(rows.filter((r) => !r.warmup).map(walkKey)).size;
}

/** The walks whose key phases or release point differ between the arms that walked them. */
function unpairedPhases(rows) {
  const byWalk = new Map();
  for (const r of rows) {
    const key = `${r.row_key} ${r.link} ${r.rate_hz} ${r.walk_k}`;
    const drawn = JSON.stringify([r.key_phases, r.release_phase]);
    byWalk.set(key, [...(byWalk.get(key) ?? []), drawn]);
  }
  return [...byWalk].filter(([, drawn]) => new Set(drawn).size > 1).map(([key]) => key);
}

/**
 * When a running cell is killed: twice its planned duration, and B's two waits for the walker at
 * rest on every walk, warm-ups included, on top, so a renderer that never settles is a finding.
 */
function killAfterMs(cell, timings) {
  return cellDeadlineMs(cell, timings) + 2 * REST_WAIT_MS * (cell.walks + WARMUPS);
}

/** The dry run's bound on a key change's distance from its planned point (a 60 Hz frame is 16.7). */
const KEY_FIRE_ERR_OK_MS = 10;

/** The walks whose key phases or release point are not the ones their seeds give. */
function unseeded(rows) {
  return rows
    .filter((r) => {
      const at = { row_key: r.row_key, link: r.link, rate_hz: r.rate_hz, k: r.walk_k };
      const phases = keyPhases(at, r.key_phases?.length ?? 0);
      const releaseAt = mulberry32(seedOf('release', r.row_key, r.link, r.rate_hz, r.walk_k))();
      return (
        JSON.stringify(r.key_phases) !== JSON.stringify(phases) ||
        (r.release_phase !== null && r.release_phase !== releaseAt)
      );
    })
    .map((r) => `${r.cell}#${r.walk_k}`);
}

/** The frames of B's log, in every attempt of every cell, that did not decode. */
function logDecodeErrors(dir) {
  const wsDir = join(dir, 'ws');
  if (!existsSync(wsDir)) return 0;
  let errors = 0;
  for (const name of readdirSync(wsDir))
    for (const line of readFileSync(join(wsDir, name), 'utf8').split('\n'))
      if (line.trim() !== '') errors += JSON.parse(line).decode_errors ?? 0;
  return errors;
}

/**
 * The dry run: the short plan in all three arms in 2 lanes, with one cell made to hang (it is
 * recorded as stalled and skipped) and the runner killed part-way and started again.
 */
async function dryRun() {
  const sha = git('rev-parse', 'HEAD');
  const dir =
    flags['run-dir'] !== undefined
      ? resolve(flags['run-dir'])
      : join(HOME, `dry-${iso().replace(/[-:]/g, '').slice(0, 15)}-${sha.slice(0, 8)}`);
  const hang = nightCells(dryGroups()).find((c) => c.part === 'switch' && c.arm === 'W1').cellId;
  const self = (args, env = {}) =>
    spawn(
      process.execPath,
      [
        import.meta.filename,
        ...args,
        '--dry',
        '--run-dir',
        dir,
        ...(flags['no-sidecar'] ? ['--no-sidecar'] : []),
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, ...env },
      },
    );
  const ended = (child) => new Promise((done) => child.on('exit', done));
  const rowsNow = () =>
    existsSync(join(dir, 'rows.jsonl'))
      ? parseRows(readFileSync(join(dir, 'rows.jsonl'), 'utf8')).rows
      : [];

  console.log(`DRY RUN in ${dir}`);
  const first = self(['night'], { MR_EXP_TEST_HANG: hang });
  let killedAt = null;
  const exited = ended(first);
  // Read often: a slot's cells can write their last counted rows within a second of each other,
  // and a kill after every cell of the slot is whole resumes none.
  while (first.exitCode === null && killedAt === null) {
    await sleep(100);
    const nightRows = rowsNow().filter((r) => r.stage === 'night' && !r.warmup).length;
    if (nightRows >= 5) {
      killedAt = nightRows;
      first.kill('SIGKILL');
    }
  }
  await exited;
  if (killedAt === null) throw new Error('the first runner ended before the dry run could kill it');
  console.log(`DRY RUN killed the runner with ${killedAt} night rows written; starting it again`);
  const rowsAtKill = rowsNow().length;
  await ended(self(['night'], { MR_EXP_TEST_HANG: hang }));

  const rows = rowsNow();
  const cellLines = parseRows(readFileSync(join(dir, 'cells.jsonl'), 'utf8')).rows;
  const ends = cellLines.filter((l) => l.event === 'end');
  const counted = rows.filter((r) => !r.warmup);
  // A crowd walk's rows are one a walker.
  const keys = counted.map((r) => `${walkKey(r)}${r.walker === null ? '' : `.${r.walker}`}`);
  const manifest = readJson(join(dir, 'manifest.json'));
  const expected = nightCells(manifest.stages.night.groups);
  const night = counted.filter((r) => r.stage === 'night');
  // The scripted walkers' bursts and crowd walks have no A screen, key plan or watcher log to
  // check.
  const isBurst = (r) => r.row_key.endsWith(':burst');
  const isCrowd = (r) => r.row_key.startsWith('crowd:');
  const walked = night.filter((r) => !isBurst(r) && !isCrowd(r));
  const bursts = night.filter(isBurst);
  const crowdRows = night.filter(isCrowd);
  const cellOf = new Map(expected.map((c) => [c.cellId, c]));
  // Every walk's frames line; a last line the kill cut short is left out.
  const frameLines = readdirSync(join(dir, 'frames')).flatMap(
    (name) => parseRows(readFileSync(join(dir, 'frames', name), 'utf8')).rows,
  );
  const burstLines = frameLines.filter((l) => Array.isArray(l.sends) && !l.warmup);
  const crowdLines = frameLines.filter((l) => Array.isArray(l.walkers) && !l.warmup);
  const crowdCells = expected.filter((c) => c.part === 'crowd');
  const factsOf = (c) => readJson(join(dir, 'cells', `${c.cellId}.facts.json`));
  const effectRows = (test) => night.filter((r) => test(r.row_key));
  const whole = expected.filter(
    (c) => new Set(counted.filter((r) => r.cell === c.cellId).map(walkKey)).size === c.walks,
  );
  const med = (list) =>
    list.length === 0 ? null : [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  // A walk's wall time, once a walk: a crowd walk's rows each carry its walk's.
  const wallOf = (list) => {
    const byWalk = new Map();
    for (const r of list) byWalk.set(walkKey(r), Math.max(byWalk.get(walkKey(r)) ?? 0, r.wall_ms));
    return [...byWalk.values()];
  };
  const walkS = (test) => {
    const walls = wallOf(counted.filter(test)).map((ms) => ms / 1000);
    return walls.length === 0 ? null : walls.reduce((a, b) => a + b, 0) / walls.length;
  };
  const setups = ends
    .filter(
      (l) =>
        l.state === 'done' &&
        cellLines.filter((s) => s.event === 'start' && s.cellId === l.cellId).length === 1,
    )
    .map(
      (l) =>
        (l.durationMs -
          wallOf(rows.filter((r) => r.cell === l.cellId)).reduce((s, ms) => s + ms, 0)) /
        1000,
    );
  const report = {
    dir,
    sha,
    rows: rows.length,
    countedRows: counted.length,
    duplicatedCountedWalks: keys.length - new Set(keys).size,
    cellsPlanned: expected.length,
    cellsWhole: whole.length,
    cellsNotWhole: expected.filter((c) => !whole.includes(c)).map((c) => c.cellId),
    stalled: ends.filter((l) => l.state === 'stalled').map((l) => l.cellId),
    failed: ends.filter((l) => l.state === 'failed').map((l) => `${l.cellId}: ${l.error}`),
    rowsAtKill,
    rowsAfterRestartWithAttemptAbove1: rows.filter((r) => r.attempt > 1).length,
    offPlanRows: counted.filter((r) => r.off_plan).length,
    armRows: Object.fromEntries(
      ARMS.map(({ arm }) => [arm, night.filter((r) => r.arm === arm).length]),
    ),
    arms: manifest.arms,
    rowsWithoutKeyPhases: walked.filter((r) => r.key_phases === null).length,
    keyFireErrMaxMs: Math.max(0, ...walked.map((r) => r.key_fire_err_ms ?? 0)),
    replayOk: walked.filter((r) => r.delta_replay_ok === true).length,
    replayNotOk: walked
      .filter((r) => r.delta_replay_ok !== true)
      .map((r) => `${r.cell}#${r.walk_k}: ${r.delta_replay_err_max_ms}`),
    stands50: {
      dating: night.reduce((s, r) => s + (r.stands50_dating ?? 0), 0),
      late: night.reduce((s, r) => s + (r.stands50_late ?? 0), 0),
      unattributed: night.reduce((s, r) => s + (r.stands50_unattributed ?? 0), 0),
    },
    wsUpdatesMin: walked.length === 0 ? 0 : Math.min(...walked.map((r) => r.ws_updates ?? 0)),
    // B's frames, A's and the scripted walker's that did not decode.
    wsDecodeErrors:
      logDecodeErrors(dir) +
      frameLines.reduce((sum, l) => sum + (l.a_decode_errors ?? 0) + (l.decode_errors ?? 0), 0),
    // A row whose stands by cause do not add up to the stands it counts.
    standsUnreconciled: walked
      .filter(
        (r) =>
          r.standstills_50 !== null &&
          r.stands50_dating + r.stands50_late + r.stands50_unattributed !== r.standstills_50,
      )
      .map((r) => `${r.cell}#${r.walk_k}`),
    // A walk of one row, link, rate and k is the same walk in every arm.
    keyPhasesUnpaired: unpairedPhases(walked),
    keyPhasesUnseeded: unseeded(walked),
    // Every door, encounter and tap row in every arm.
    rowKeysMissing: ARMS.flatMap(({ arm }) =>
      [
        'x2.3',
        'tap',
        'door-walk',
        ...DOOR_KINDS.map((k) => `door:${k}`),
        ...ENCOUNTER_KINDS.map((k) => `encounter:${k}`),
      ]
        .filter((key) => !night.some((r) => r.arm === arm && r.row_key === key))
        .map((key) => `${arm} ${key}`),
    ),
    effectLeadMissing: effectRows(
      (key) => key === 'door-walk' || key.startsWith('door:') || key.endsWith(':burst'),
    )
      .filter((r) => r.effect_lead_ms === null)
      .map((r) => `${r.cell}#${r.walk_k}`),
    // A door or encounter row of A's whose effect acted, without whether it waited past its step.
    effectDeferredMissing: effectRows(
      (key) => (key.startsWith('door:') || key.startsWith('encounter:')) && !key.endsWith(':burst'),
    )
      .filter((r) => r.effect_kind !== null && r.effect_deferred === null)
      .map((r) => `${r.cell}#${r.walk_k}`),
    // An encounter row whose battle is not on the step its kind names, or did not fire.
    encounterOffKind: effectRows((key) => key.startsWith('encounter:'))
      .filter((r) => r.encounter_kind !== r.row_key.slice('encounter:'.length))
      .map((r) => `${r.cell}#${r.walk_k}: ${r.encounter_kind}`),
    encounterLabels: Object.fromEntries(
      ARMS.map(({ arm }) => [
        arm,
        Object.fromEntries(
          effectRows((key) => key.startsWith('encounter:'))
            .filter((r) => r.arm === arm)
            .map((r) => [r.row_key, r.encounter_kind]),
        ),
      ]),
    ),
    primedNot: night.filter((r) => r.primed === false).map((r) => `${r.cell}#${r.walk_k}`),
    burstOffSchedule: bursts
      .filter((r) => {
        const c = cellOf.get(r.cell);
        return (
          c === undefined ||
          rowKeyOf(c, r.walk_k) !== r.row_key ||
          r.burst_step !== burstEffectStep(kindWalkIndex(c, r.walk_k))
        );
      })
      .map((r) => `${r.cell}#${r.walk_k}: step ${r.burst_step}`),
    burstSendsNot8: bursts.filter((r) => r.sends_n !== 8).map((r) => `${r.cell}#${r.walk_k}`),
    // The burst's step sends 20 ms apart, give or take 5.
    burstGapsOff: burstLines
      .filter((l) => {
        const steps = l.sends.filter((x) => x.kind === 'step').map((x) => x.at_ms);
        return steps.slice(1).some((t, i) => Math.abs(t - steps[i] - 20) > 5);
      })
      .map((l) => `${l.cell}#${l.walk_k}`),
    refusalsNotObject: night
      .filter((r) => r.refusals === null || typeof r.refusals !== 'object')
      .map((r) => `${r.cell}#${r.walk_k}`),
    // The crowd: every walker joined and seen, each counted walk a row for each walker on the
    // local link, every walker drawn on every frame of B's, and the walkers' event loop.
    crowdJoinsOff: crowdCells
      .filter((c) => {
        const f = factsOf(c)?.crowd;
        return f === undefined || f.joins !== 16 || f.players !== 17;
      })
      .map((c) => `${c.cellId}: ${JSON.stringify(factsOf(c)?.crowd ?? null)}`),
    crowdRowsOff: crowdCells.flatMap((c) => {
      const want = c.jittery === 1 ? 14 : 12;
      return [...new Set(crowdRows.filter((r) => r.cell === c.cellId).map((r) => r.walk_k))]
        .map((k) => [k, crowdRows.filter((r) => r.cell === c.cellId && r.walk_k === k)])
        .filter(
          ([, list]) =>
            list.length !== want ||
            new Set(list.map((r) => r.walker)).size !== want ||
            list.some((r) => r.link !== 'local'),
        )
        .map(([k, list]) => `${c.cellId}#${k}: ${list.length} rows`);
    }),
    crowdOffPlan: crowdRows.filter((r) => r.off_plan).map((r) => `${walkKey(r)}.${r.walker}`),
    crowdExcessMissing: crowdRows
      .filter((r) => !r.off_plan && (r.excess_50 === null || r.stop_recoil_runs_3px === null))
      .map((r) => `${walkKey(r)}.${r.walker}`),
    crowdWalkersMissing: crowdLines.flatMap((l) =>
      [...l.walkers, l.hostile]
        .filter((w) => {
          const frames = Array.isArray(w.frames_b) ? w.frames_b.length : w.frames_b;
          return frames === 0 || w.missing_b > 0;
        })
        .map((w) => `${l.cell}#${l.walk_k} ${w.walker}: missing ${w.missing_b}`),
    ),
    crowdWalkersRecorded: crowdLines.map((l) => l.walkers.length + 1),
    crowdLoopLateP99Ms: crowdCells.map((c) => factsOf(c)?.crowd?.loopLateP99Ms ?? null),
    crowdExcessWalks: crowdRows.filter((r) => (r.excess_50 ?? 0) > 0).length,
    crowdRecoilWalks: crowdRows.filter((r) => (r.stop_recoil_runs_3px ?? 0) > 0).length,
    calibration: readJson(join(dir, 'calibration.json'))?.decision,
    sidecar: manifest.nights.map((n) => n.sidecar.sidecar_ok),
    timings: {
      walkS: {
        mix: walkS((r) => r.protocol === 'mix'),
        press: walkS((r) => r.protocol === 'press'),
        turn: walkS((r) => r.protocol === 'turn' && r.stall === null),
        stall: walkS((r) => r.stall !== null),
        'turn-tap': walkS((r) => r.protocol === 'turn-tap'),
        tap: walkS((r) => r.protocol === 'tap'),
        'door-walk': walkS((r) => r.protocol === 'door-walk'),
        door: walkS((r) => r.protocol === 'door'),
        encounter: walkS((r) => r.protocol === 'encounter'),
        crowd: walkS((r) => r.protocol === 'crowd'),
      },
      setupS: med(setups),
    },
  };
  writeJson(join(dir, 'dry-run.json'), report);
  console.log(`DRY RUN report\n${JSON.stringify(report, null, 2)}`);
  const ok =
    report.duplicatedCountedWalks === 0 &&
    report.stalled.length === 1 &&
    report.stalled[0] === hang &&
    report.failed.length === 0 &&
    report.cellsNotWhole.length === 1 &&
    report.cellsNotWhole[0] === hang &&
    report.rowsAfterRestartWithAttemptAbove1 > 0 &&
    ARMS.every(({ arm }) => report.armRows[arm] > 0) &&
    report.rowsWithoutKeyPhases === 0 &&
    report.replayNotOk.length === 0 &&
    report.keyPhasesUnpaired.length === 0 &&
    report.keyPhasesUnseeded.length === 0 &&
    // A key fired at once, its phase ignored, is up to a frame interval off its planned point.
    report.keyFireErrMaxMs < KEY_FIRE_ERR_OK_MS &&
    report.wsDecodeErrors === 0 &&
    report.standsUnreconciled.length === 0 &&
    report.wsUpdatesMin > 0 &&
    report.rowKeysMissing.length === 0 &&
    report.effectLeadMissing.length === 0 &&
    report.encounterOffKind.length === 0 &&
    report.effectDeferredMissing.length === 0 &&
    report.primedNot.length === 0 &&
    report.burstOffSchedule.length === 0 &&
    report.burstSendsNot8.length === 0 &&
    report.burstGapsOff.length === 0 &&
    report.refusalsNotObject.length === 0 &&
    report.crowdJoinsOff.length === 0 &&
    report.crowdRowsOff.length === 0 &&
    report.crowdOffPlan.length === 0 &&
    report.crowdExcessMissing.length === 0 &&
    report.crowdWalkersMissing.length === 0;
  console.log(ok ? 'DRY RUN ok' : 'DRY RUN NOT ok');
  process.exitCode = ok ? 0 : 1;
}

/** Where the honest walker's check keeps its record, committed with the code it checks. */
const HONEST_RECORD = join(import.meta.dirname, 'honest-check.record.json');

/**
 * The honest walker's check (docs/net-experiment.md, "The honest walker's check"): in each arm at
 * 60 and 30 Hz on the local link, one lane, A's browser walks a key trace and a scripted honest
 * walker walks the key changes A fired. Writes `honest-check.record.json` to the run directory
 * and next to this script, and fails unless every entry passes `compareHeldSends`.
 */
async function honestCheck() {
  const sha = git('rev-parse', 'HEAD');
  const dir =
    flags['run-dir'] !== undefined
      ? resolve(flags['run-dir'])
      : join(HOME, `honest-${iso().replace(/[-:]/g, '').slice(0, 15)}-${sha.slice(0, 8)}`);
  for (const sub of ['', 'logs', 'frames', 'cells', 'barrier', 'pids', 'specs', 'tmp'])
    mkdirSync(join(dir, sub), { recursive: true });
  const night = new Night(dir, 'honest');
  night.lock();
  const onSignal = () => {
    night.close();
    process.exit(130);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);
  try {
    night.reap();
    night.sha = night.tree();
    night.runId = dir.split('/').at(-1);
    night.log(`the honest walker's check starts on ${night.sha} in ${dir}`);
    const arms = night.build();
    const { lanes, rest } = pinning(1, cpuIds());
    spawnSync('taskset', ['-cp', rest.join(','), String(process.pid)]);
    await night.startHost(rest);
    const cells = ARMS.flatMap(({ arm, build, watcher }) =>
      [60, 30].map((rateHz) => ({
        id: `honest.${arm}.${rateHz}`,
        cellId: `honest.${arm}.${rateHz}`,
        stage: 'honest',
        part: 'honest-check',
        protocol: 'honest-check',
        row_key: 'honest-check',
        arm,
        build,
        watcher,
        link: 'local',
        rateHz,
        pass: 1,
        split: 'tuning',
        stall: null,
        switchAfterJoin: false,
        walks: 1,
        variant: 'P95',
        percentile: 95,
        lane: 0,
      })),
    ).map((c, slot) => ({ ...c, slot }));
    for (const c of cells) night.planned.add(c.cellId);
    const timings = { walkS: { 'honest-check': 60 }, setupS: 60 };
    await night.runSlots(
      cells.map((c) => [c]),
      { cpuOf: () => lanes[0], timings },
    );
    const entries = cells.map((c) => {
      const file = night.path('honest', `${c.cellId}.json`);
      if (!existsSync(file)) throw new Error(`${c.cellId} wrote no entry: see its log`);
      return readJson(file);
    });
    const record = {
      at: iso(),
      commit: night.sha,
      arms,
      machine: { cpus: availableParallelism(), model: cpus()[0]?.model, kernel: release() },
      entries: entries.map(({ result: _result, ...entry }) => entry),
    };
    writeJson(night.path('honest-check.record.json'), record);
    writeJson(HONEST_RECORD, record);
    const lines = entries.map(
      (e) =>
        `${e.arm}@${e.rate_hz}: ${e.result.ok ? 'ok' : 'NOT ok'} (held steps ${e.result.n_browser} browser, ${e.result.n_walker} walker; worst ${e.result.worst_ms.toFixed(1)} ms, p99 frame ${e.result.p99_ms.toFixed(1)} ms)`,
    );
    for (const line of lines) night.log(line);
    const ok = entries.every((e) => e.result.ok && e.result.n_browser >= 2);
    night.log(ok ? 'HONEST CHECK ok' : 'HONEST CHECK NOT ok');
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    night.log(`the honest walker's check stopped: ${error.message}`);
    process.exitCode = 1;
  } finally {
    night.close();
  }
}

if (flags['honest-check']) await honestCheck();
else if (command === 'status') status();
else if (command === 'stop') stop();
else if (command === 'night') await runNight();
else if (command === 'dry-run') await dryRun();
else {
  console.error(
    'usage: run.mjs night|dry-run|status|stop [--run-dir D] [--lanes N] [--retry-failed] [--no-sidecar], or run.mjs --honest-check [--run-dir D]',
  );
  process.exitCode = 2;
}
