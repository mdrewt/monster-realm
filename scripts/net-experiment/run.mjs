// The overnight runner (docs/net-experiment.md): `node run.mjs stage1|stage2|dry-run|status|stop`.
// It builds once, starts its own SpacetimeDB host, runs the stage's cells slot by slot in pinned
// lanes, and keeps the run directory, which is the only record.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { estimateDiskBytes, MIN_FREE_BYTES, planDiskBytes, refusal } from './disk.mjs';
import { exportSidecar as writeSidecarExport } from './export.mjs';
import { planWalks } from './patterns.mjs';
import {
  breaker,
  cellDeadlineMs,
  cellsOf,
  chooseLanes,
  fitNight,
  J,
  leaveEarly,
  leaveEarlyRate,
  pairedCounts,
  pendingCells,
  pinning,
  planHash,
  progressLine,
  slots,
  stage1Groups,
  stage2Groups,
  stage2Plan,
  summariseCalibration,
  VARIANTS,
} from './plan.mjs';
import { seedOf } from './rng.mjs';
import { countable, parseRows, ROW_SCHEMA } from './rows.mjs';
import { bootstrapPercentileDiff } from './stats.mjs';
import { loadZone, RIG } from './zone-map.mjs';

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
 * dry run's means (docs/net-experiment.md, "Dry run"), rounded up.
 */
const TIMINGS = { walkS: { mix: 3, press: 5.5, turn: 6.6, stall: 8.5 }, setupS: 25 };

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    'run-dir': { type: 'string' },
    lanes: { type: 'string' },
    'max-hours': { type: 'string', default: '8.5' },
    'retry-failed': { type: 'boolean', default: false },
    'no-sidecar': { type: 'boolean', default: false },
    // The dry run's own: the short plan, and the candidates stage 2 takes whatever the pilot says.
    dry: { type: 'boolean', default: false },
    'force-candidates': { type: 'string' },
  },
});
const command = positionals[0];
if (!(Number(flags['max-hours']) > 0)) throw new Error('--max-hours takes hours above 0');
if (
  flags.lanes !== undefined &&
  !(Number.isInteger(Number(flags.lanes)) && Number(flags.lanes) >= 1)
)
  throw new Error('--lanes takes a whole number of 1 or more');
if (flags['force-candidates'] !== undefined && !flags.dry)
  throw new Error("--force-candidates is the dry run's");

const iso = () => new Date().toISOString();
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
    this.maxHours = Number(flags['max-hours']);
    this.history = [];
    this.stoppedLanes = new Set();
    this.running = new Map();
    this.planned = new Set();
    this.host = null;
    this.remainingS = 0;
    this.lastCpu = null;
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

  build() {
    if (!existsSync(join(CLIENT, 'node_modules')))
      throw new Error('client/node_modules is missing: run npm ci in client/');
    const run = (cmd, args) => {
      const out = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
      appendFileSync(this.path('logs', 'build.log'), `${out.stdout}${out.stderr}`);
      if (out.status !== 0)
        throw new Error(`${cmd} ${args.join(' ')} failed: see ${this.path('logs', 'build.log')}`);
    };
    run('just', ['wasm']);
    run('cargo', [
      'build',
      '-p',
      'monster-realm-module',
      '--release',
      '--target',
      'wasm32-unknown-unknown',
      '--features',
      'open_join',
    ]);
    copyFileSync(
      join(
        resolve(ROOT, process.env.CARGO_TARGET_DIR ?? 'target'),
        'wasm32-unknown-unknown/release/monster_realm_module.wasm',
      ),
      this.path('module.wasm'),
    );
    // A build may not leave the tree changed.
    this.tree();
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
      try {
        if ((await get(`http://127.0.0.1:${HOST_PORT}/v1/ping`)).ok) return;
      } catch {
        // not listening yet
      }
      await sleep(200);
    }
    throw new Error(`the host did not answer: see ${this.path('logs', 'host.log')}`);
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
    let current = null;
    try {
      await writeSidecarExport({
        // The timeout covers the whole streamed body of an hour, over 512 MiB on a busy night.
        get: (url) => get(url, 600_000),
        base: `http://127.0.0.1:${SIDECAR_PORT}`,
        from: this.started,
        to: Date.now(),
        open: (stamp, name) => {
          const file = this.path('prometheus', `${stamp}.${name}.json`);
          current = file;
          const stream = createWriteStream(file);
          stream.on('finish', () => {
            if (current === file) current = null;
          });
          return stream;
        },
      });
    } catch (e) {
      // An hour whose export fails is removed rather than left part-written.
      if (current !== null) rmSync(current, { force: true });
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
      ...readdirSync(this.path('frames')).map((f) => this.path('frames', f)),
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
    const walksDone = this.rows().filter((r) => !r.warmup).length;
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
   * the lane's CPUs. Answers 'done', 'stopped' or 'out-of-time'.
   */
  async runSlots(slotList, { cpuOf, timings, before = () => {} }) {
    const rows = this.rows();
    const ends = this.cellLines().filter((l) => l.event === 'end');
    const skip = new Set();
    for (const slot of slotList) {
      for (const cell of slot) {
        const last = ends.filter((l) => l.cellId === cell.cellId).at(-1);
        const complete = new Set(this.doneKs(cell.cellId, rows)).size >= cell.walks;
        const gaveUp = last !== undefined && (last.state === 'failed' || last.state === 'stalled');
        if (complete || last?.state === 'left-early' || (gaveUp && !flags['retry-failed']))
          skip.add(cell.cellId);
      }
    }
    const pending = pendingCells(slotList, skip);
    const secondsOf = (cells) => cells.reduce((s, c) => s + cellDeadlineMs(c, timings) / 2000, 0);
    const { bytes } = planDiskBytes({
      slots: pending,
      remaining: (c) => Math.max(0, c.walks - new Set(this.doneKs(c.cellId, rows)).size),
      seconds: (c) => cellDeadlineMs(c, timings) / 2000,
      sidecar: this.sidecarUp === true,
    });
    if (bytes > 0) this.refuseUnlessFits(bytes);
    for (let i = 0; i < pending.length; i += 1) {
      const slot = pending[i].filter((cell) => !before(cell));
      if (slot.length === 0) continue;
      const lanes = Math.max(1, ...slotList.map((s) => s.length));
      this.remainingS = secondsOf(pending.slice(i).flat()) / lanes;
      if (existsSync(this.path('STOP'))) return 'stopped';
      const sha = this.tree();
      if (sha !== this.sha) throw new Error(`the checkout moved from ${this.sha} to ${sha}`);
      if (this.freeBytes() < MIN_FREE_BYTES) {
        throw new Error(`under 5 GiB free at ${this.dir}`);
      }
      const slotS = Math.max(...slot.map((c) => cellDeadlineMs(c, timings) / 2000));
      if (
        this.stage === 's2' &&
        Date.now() - this.started + slotS * 1000 > this.maxHours * 3_600_000
      ) {
        return 'out-of-time';
      }
      await this.runSlot(slot, { cpuOf, timings });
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

  async runSlot(slot, { cpuOf, timings }) {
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
        killNaming(`${this.dir}/vite-cache/lane-${cell.lane} `);
        await sleep(500);
      }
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
        viteCacheDir: this.path('vite-cache', `lane-${cell.lane}`),
        hostWs: `ws://127.0.0.1:${HOST_PORT}`,
        hostHttp: `http://127.0.0.1:${HOST_PORT}`,
        db: `mrexp-${planHash([this.runId, cell.cellId]).slice(0, 12)}-a${attempt}`,
        clientDir: CLIENT,
        moduleWasm: this.path('module.wasm'),
        slotKey,
        cell,
      });
      const out = openSync(log, 'a');
      const child = spawn(
        'taskset',
        [
          '-c',
          cpuOf(cell.lane).join(','),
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
        deadline: Date.now() + cellDeadlineMs(cell, timings),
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
          ? `still running at twice its planned ${Math.round(cellDeadlineMs(r.cell, timings) / 2000)} s`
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
        if (state !== 'stopped') this.history.push({ lane: r.cell.lane, state });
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
      if (tick % 60 === 0) await this.hostMetrics();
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

/** The dry run's stage 1: every kind of cell once or twice, a few walks each. */
function dryStage1Groups() {
  const all = stage1Groups();
  const pick = (test, walks) => all.filter(test).map((g) => ({ ...g, walks }));
  return [
    ...pick((g) => g.part === 'press' && g.link === 'c100' && g.rateHz === 60, 3),
    ...pick((g) => g.part === 'turn' && g.link === 'local' && g.rateHz === 30, 4),
    ...pick((g) => g.part === 'stall' && g.rateHz === 60, 2),
    ...pick((g) => g.part === 'switch' && g.link === 'c100' && g.rateHz === 60, 3),
    ...pick((g) => g.part === 'pilot', 4),
    ...pick((g) => g.part === 'agree' && g.link === 'step', 3),
  ];
}

/** The dry run's stage 2: two links of J, one of them at both rates, and four rig cells. */
function dryStage2Groups(candidates) {
  const all = stage2Groups({ candidates, walksPerCell: 4 });
  const mix = (g) =>
    g.part === 'mix' && (g.link === 'u40-120' || (g.link === 'heavy-tail' && g.rateHz === 60));
  const rig = (g) =>
    (g.part === 'press' && g.link === 'c100' && g.rateHz === 60) ||
    (g.part === 'turn' && g.link === 'local' && g.rateHz === 60) ||
    (g.part === 'stall' && g.stall === 'held1' && g.rateHz === 30) ||
    (g.part === 'switch' && g.link === 'u40-120' && g.rateHz === 60);
  return all
    .filter((g) => mix(g) || rig(g))
    .map((g) => ({ ...g, walks: g.part === 'mix' ? 4 : 2 }));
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
    cellId: `cal.calib.c100.60.${tag}${run}n${lanes}.l${lane}.P95`,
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

async function stage1(night, manifest, timings) {
  let lanes;
  let lanesSource;
  let calibrationMin = 0;
  if (manifest.stages.s1 === undefined && !flags.dry) {
    // Before any cell, calibration included: the plan uncut, and samples and export hours to
    // --max-hours, the length the cuts fit the stage to, since the lanes and cuts are not known
    // until calibration ends. The dry run, a few minutes long, is left to the check of its slots.
    const uncut = cellsOf(stage1Groups({ cuts: [] }));
    const calibrating = flags.lanes === undefined && !existsSync(night.path('calibration.json'));
    const calibrationCells = calibrating ? CALIBRATION_COUNTS.reduce((s, n) => s + n, 0) : 0;
    night.refuseUnlessFits(
      estimateDiskBytes({
        walks: uncut.reduce((s, c) => s + c.walks, 0) + calibrationCells * CALIBRATION_WALKS,
        cells: uncut.length + calibrationCells,
        minutes: night.maxHours * 60,
        sidecar: night.sidecarUp === true,
      }),
    );
  }
  if (flags.lanes !== undefined) {
    lanes = Number(flags.lanes);
    lanesSource = 'operator (--lanes)';
  } else {
    const calibration =
      readJson(night.path('calibration.json')) ?? (await calibrate(night, manifest, timings));
    if (calibration === null) return 'stopped';
    lanes = calibration.decision.lanes;
    lanesSource = `calibration (${calibration.decision.reason})`;
    calibrationMin = calibration.minutes;
  }
  if (flags.dry) {
    lanes = 2;
    lanesSource = 'the dry run takes 2 lanes whatever its three-walk calibration says';
  }
  const stored = manifest.stages.s1;
  const fitted = flags.dry
    ? { cuts: [], minutes: 0 }
    : fitNight({
        lanes: stored?.lanes ?? lanes,
        timings,
        calibrationMin,
        maxHours: night.maxHours,
      });
  const cuts = stored?.cuts ?? fitted.cuts;
  const plan = {
    lanes: stored?.lanes ?? lanes,
    cuts,
    groups: flags.dry ? dryStage1Groups() : stage1Groups({ cuts }),
  };
  const hash = planHash(plan);
  if (stored !== undefined && stored.hash !== hash) {
    throw new Error(
      'the plan of this run directory is not the plan this checkout makes: start a new run',
    );
  }
  if (stored === undefined) {
    manifest.stages.s1 = {
      ...plan,
      hash,
      lanesSource,
      pinning: pinning(plan.lanes, cpuIds()),
      projectedMinutes: fitted.minutes,
    };
    writeJson(night.path('manifest.json'), manifest);
    for (const cut of plan.cuts) night.log(`cut applied to fit the night: ${cut}`);
    if (fitted.minutes > 9 * 60)
      night.log(
        `stage 1 is projected at ${(fitted.minutes / 60).toFixed(1)} h, over the 9 h a night allows`,
      );
  }
  const cells = cellsOf(plan.groups);
  for (const c of cells) night.planned.add(c.cellId);
  const cpu = pinning(plan.lanes, cpuIds()).lanes;
  const outcome = await night.runSlots(slots(cells, plan.lanes), {
    cpuOf: (lane) => cpu[lane],
    timings,
  });
  if (outcome !== 'done') return outcome;

  const pilot = cells.filter((c) => c.part === 'pilot');
  const decided = stage2Plan({
    pilotRows: night.rows().filter((r) => r.stage === 's1' && r.part === 'pilot'),
    expectedCells: pilot.map((c) => c.cellId),
    lanes: plan.lanes,
    timings,
    ...(flags.dry ? { minPilotWalks: 1 } : {}),
  });
  // Reported beside the rule, which does not read it: each variant's p95 first pixel less P95's,
  // with a bootstrap interval over the walks that count in both.
  const firstPx = new Map();
  for (const r of night.rows()) {
    if (
      r.stage === 's1' &&
      r.part === 'pilot' &&
      !r.warmup &&
      r.c_first_px &&
      r.first_px_ms !== null
    )
      firstPx.set(`${r.link}.${r.variant}.${r.walk_k}`, r.first_px_ms);
  }
  const bootstrap = J.flatMap((link) =>
    VARIANTS.filter((v) => v.name !== 'P95').map((v) => {
      const pairs = [];
      for (let k = 0; k < 120; k += 1) {
        const mine = firstPx.get(`${link}.${v.name}.${k}`);
        const base = firstPx.get(`${link}.P95.${k}`);
        if (mine !== undefined && base !== undefined) pairs.push([mine, base]);
      }
      const seed = seedOf('bootstrap', link, v.name);
      return {
        link,
        variant: v.name,
        pairs: pairs.length,
        ...(pairs.length === 0 ? {} : bootstrapPercentileDiff(pairs, { seed })),
      };
    }),
  );
  writeJson(night.path('stage2-plan.json'), {
    at: iso(),
    lanes: plan.lanes,
    ...decided,
    bootstrap,
  });
  night.log(decided.line);
  return 'done';
}

async function stage2(night, manifest, timings) {
  const decided = readJson(night.path('stage2-plan.json'));
  if (decided === null)
    throw new Error('no stage2-plan.json: stage 1 has not ended in this run directory');
  const forced = flags['force-candidates']?.split(',');
  if (forced === undefined && decided.decision !== 'needed') {
    night.log(decided.line);
    return 'done';
  }
  const candidates = forced ?? decided.candidates;
  const groups = flags.dry ? dryStage2Groups(candidates) : decided.groups;
  const lanes =
    flags.lanes !== undefined ? Number(flags.lanes) : (manifest.stages.s2?.lanes ?? decided.lanes);
  const hash = planHash({ lanes, groups });
  if (manifest.stages.s2 !== undefined && manifest.stages.s2.hash !== hash) {
    throw new Error('the stage 2 plan of this run directory is not the plan this start makes');
  }
  manifest.stages.s2 = { lanes, candidates, groups, hash, pinning: pinning(lanes, cpuIds()) };
  writeJson(night.path('manifest.json'), manifest);
  const cells = cellsOf(groups);
  for (const c of cells) night.planned.add(c.cellId);

  // What a link and split still has to walk, countable for the stop, from the seeded plan.
  const zone = loadZone(RIG.zoneId, RIG);
  const planned = new Map();
  const plannedCountable = (link, split) => {
    const key = `${link}.${split}`;
    if (!planned.has(key)) {
      const mine = groups.filter((g) => g.part === 'mix' && g.link === link && g.split === split);
      planned.set(
        key,
        mine.reduce((sum, g) => {
          const walks = planWalks({
            zone,
            seedParts: [g.link, g.rateHz, g.pass, g.split],
            count: g.walks,
            warmups: 0,
          });
          return sum + walks.filter((w) => countable(w, { offPlan: false }).c_stop).length;
        }, 0),
      );
    }
    return planned.get(key);
  };
  const left = new Set();
  const judge = () => {
    const rows = night.rows();
    for (const variant of candidates) {
      // The dry run's cells are too short for any bound: it applies the rule on one link only.
      for (const link of flags.dry ? ['heavy-tail'] : J) {
        if (left.has(`${variant}.${link}`)) continue;
        for (const split of ['tuning', 'heldOut']) {
          const counts = pairedCounts(rows, { link, split, variant });
          if (counts.n === 0) continue;
          const remaining = Math.max(0, plannedCountable(link, split) - counts.n);
          const tilesAWalk =
            counts.standstill.walks === 0 ? 0 : counts.standstill.tiles / counts.standstill.walks;
          const futile =
            leaveEarly({ ...counts.overshoot, n: counts.n, remaining }) ||
            leaveEarly({ ...counts.recoil, n: counts.n, remaining }) ||
            (counts.standstill.tiles > 0 &&
              leaveEarlyRate({
                x: counts.standstill.x,
                y: counts.standstill.y,
                tiles: counts.standstill.tiles,
                remainingTiles: remaining * tilesAWalk,
              }));
          if (!futile) continue;
          left.add(`${variant}.${link}`);
          night.log(`${variant} leaves ${link} early on ${split}: ${JSON.stringify(counts)}`);
          night.leftCounts.set(`${variant}.${link}`, { split, counts });
        }
      }
    }
  };
  night.leftCounts = new Map();
  const before = (cell) => {
    if (cell.part !== 'mix') return false;
    judge();
    // P95's cells on a link every candidate has left pair with nothing.
    const mine = candidates.map((c) => `${c}.${cell.link}`);
    const key = cell.variant === 'P95' ? mine[0] : `${cell.variant}.${cell.link}`;
    const gone = cell.variant === 'P95' ? mine.every((k) => left.has(k)) : left.has(key);
    if (!gone) return false;
    night.cellLine({
      event: 'end',
      cellId: cell.cellId,
      lane: cell.lane,
      slot: cell.slot,
      state: 'left-early',
      ...night.leftCounts.get(key),
    });
    return true;
  };
  const cpu = pinning(lanes, cpuIds()).lanes;
  const outcome = await night.runSlots(slots(cells, lanes), {
    cpuOf: (lane) => cpu[lane],
    timings,
    before,
  });
  if (outcome === 'out-of-time') {
    const ends = night.cellLines().filter((l) => l.event === 'end');
    const rows = night.rows();
    const open = cells.filter(
      (c) =>
        new Set(night.doneKs(c.cellId, rows)).size < c.walks &&
        !ends.some((l) => l.cellId === c.cellId && l.state !== 'stopped'),
    );
    night.log(`STAGE2 not finished: ${open.length} cells left; run the same command again`);
  }
  return outcome;
}

async function runNight(stage) {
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
    night.build();
    const hostLanes = Math.min(MAX_LANES, Math.floor((availableParallelism() - 2) / 3));
    const rest = pinning(hostLanes, cpuIds()).rest;
    // The runner keeps off the lanes' CPUs too.
    spawnSync('taskset', ['-cp', rest.join(','), String(process.pid)]);
    await night.startHost(rest);
    const sidecar = night.startSidecar();
    if (sidecar.sidecar_ok) {
      await sleep(20_000);
      sidecar.services = await night.sidecarTargets();
      sidecar.sidecar_ok = sidecar.services.every((s) => s.health === 'up');
    }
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
    manifest.variants = VARIANTS.map((v) => ({
      ...v,
      build: `the page is served client/src/net/serverClock.ts with DELTA_PERCENTILE = ${v.percentile}`,
    }));
    manifest.viteEnv = {
      VITE_MR_REMOTE_WATCHER: 'on',
      VITE_STDB_URI: `ws://127.0.0.1:${HOST_PORT}`,
    };
    manifest.telemetry = {
      enabled: false,
      why: "a rig page is served with no VITE_* variable but the host, the database, the watcher switch and the OIDC placeholders, so the client resolves its telemetry as disabled; each cell counts its pages' requests off the vite origin in cells/<cell>.facts.json",
    };
    manifest.timings = TIMINGS;
    writeJson(night.path('manifest.json'), manifest);
    writeJson(night.path('schema.json'), ROW_SCHEMA);
    night.sample();
    await night.hostMetrics();

    outcome = await (stage === 's1' ? stage1 : stage2)(night, manifest, TIMINGS);
    const facts = readdirSync(night.path('cells'))
      .filter((f) => f.endsWith('.facts.json'))
      .map((f) => readJson(night.path('cells', f)));
    const offOrigin = facts.reduce((n, f) => n + f.telemetry.requestsOffOrigin, 0);
    if (offOrigin > 0)
      night.log(`${offOrigin} page requests left the vite origin: telemetry may not be off`);
    manifest.nights.at(-1).endedAt = iso();
    manifest.nights.at(-1).outcome = outcome;
    manifest.nights.at(-1).requestsOffOrigin = offOrigin;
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

/**
 * The dry run: both stages on the short plan in 2 lanes, with one cell made to hang (it is
 * recorded as stalled and skipped) and the runner of stage 1 killed part-way and started again.
 */
async function dryRun() {
  const sha = git('rev-parse', 'HEAD');
  const dir =
    flags['run-dir'] !== undefined
      ? resolve(flags['run-dir'])
      : join(HOME, `dry-${iso().replace(/[-:]/g, '').slice(0, 15)}-${sha.slice(0, 8)}`);
  const hang = cellsOf(dryStage1Groups()).find((c) => c.part === 'agree').cellId;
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
  const first = self(['stage1'], { MR_EXP_TEST_HANG: hang });
  let killedAt = null;
  const exited = ended(first);
  while (first.exitCode === null && killedAt === null) {
    await sleep(1000);
    const pilotRows = rowsNow().filter((r) => r.part === 'pilot' && !r.warmup).length;
    if (pilotRows >= 5) {
      killedAt = pilotRows;
      first.kill('SIGKILL');
    }
  }
  await exited;
  if (killedAt === null) throw new Error('the first runner ended before the dry run could kill it');
  console.log(
    `DRY RUN killed the stage-1 runner with ${killedAt} pilot rows written; starting it again`,
  );
  const rowsAtKill = rowsNow().length;
  await ended(self(['stage1'], { MR_EXP_TEST_HANG: hang }));
  await ended(self(['stage2', '--force-candidates', 'P75']));

  const rows = rowsNow();
  const cellLines = parseRows(readFileSync(join(dir, 'cells.jsonl'), 'utf8')).rows;
  const ends = cellLines.filter((l) => l.event === 'end');
  const counted = rows.filter((r) => !r.warmup);
  const keys = counted.map((r) => `${r.cell}#${r.walk_k}`);
  const manifest = readJson(join(dir, 'manifest.json'));
  const expected = [...cellsOf(manifest.stages.s1.groups), ...cellsOf(manifest.stages.s2.groups)];
  const whole = expected.filter(
    (c) => counted.filter((r) => r.cell === c.cellId).length === c.walks,
  );
  const med = (list) =>
    list.length === 0 ? null : [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const walkS = (test) => {
    const walls = counted.filter(test).map((r) => r.wall_ms / 1000);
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
          rows.filter((r) => r.cell === l.cellId).reduce((s, r) => s + r.wall_ms, 0)) /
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
    leftEarly: ends.filter((l) => l.state === 'left-early').map((l) => l.cellId),
    rowsAtKill,
    rowsAfterRestartWithAttemptAbove1: rows.filter((r) => r.attempt > 1).length,
    offPlanRows: counted.filter((r) => r.off_plan).length,
    stage2Line: readJson(join(dir, 'stage2-plan.json'))?.line,
    calibration: readJson(join(dir, 'calibration.json'))?.decision,
    sidecar: manifest.nights.map((n) => n.sidecar.sidecar_ok),
    timings: {
      walkS: {
        mix: walkS((r) => r.protocol === 'mix'),
        press: walkS((r) => r.protocol === 'press'),
        turn: walkS((r) => r.protocol === 'turn' && r.stall === null),
        stall: walkS((r) => r.stall !== null),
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
    report.cellsNotWhole.length === 1 + report.leftEarly.length &&
    report.leftEarly.length > 0 &&
    report.rowsAfterRestartWithAttemptAbove1 > 0;
  console.log(ok ? 'DRY RUN ok' : 'DRY RUN NOT ok');
  process.exitCode = ok ? 0 : 1;
}

if (command === 'status') status();
else if (command === 'stop') stop();
else if (command === 'stage1') await runNight('s1');
else if (command === 'stage2') await runNight('s2');
else if (command === 'dry-run') await dryRun();
else {
  console.error(
    'usage: run.mjs stage1|stage2|dry-run|status|stop [--run-dir D] [--lanes N] [--max-hours H] [--retry-failed] [--no-sidecar]',
  );
  process.exitCode = 2;
}
