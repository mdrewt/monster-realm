// account-e2e.eval.mjs keeps one orphan marker per checkout (named from the repo root's realpath),
// starts its SpacetimeDB host on a data dir inside the run's temp dir, round-trips the marker, and
// decides the orphan sweep (none / kill the recorded host / refuse) from injected process probes.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  accountE2eMarkerPath,
  decideOrphanSweep,
  formatMarker,
  parseMarker,
  stdbDataDir,
  stdbStartArgs,
} from '../evals/account-e2e.eval.mjs';

const TMP_DIR = '/tmp';
const ROOT_MAIN = '/home/u/repo';
const ROOT_WT = '/home/u/repo/.claude/worktrees/x';

const RUN_TMP = '/tmp/mr-acct-e2e-abc';
const DATA_DIR = '/tmp/mr-acct-e2e-abc/stdb-data';
const RUNNER = 4242;
const HOST = 4343;
const RUNNER_CMD = '/usr/bin/node evals/run.mjs';
const RUNNER_CMD_DIRECT = '/usr/bin/node evals/account-e2e.eval.mjs';
const UNRELATED_CMD = '/usr/bin/bash -c sleep 100';
const hostCmd = (dataDir) =>
  '/home/u/.local/share/spacetime/bin/2.16.1/spacetimedb-standalone start --data-dir ' +
  '/home/u/.local/share/spacetime/data --jwt-key-dir /home/u/.config/spacetime/ --in-memory ' +
  `--data-dir ${dataDir} --listen-addr 127.0.0.1:39417`;

const marker = (over = {}) => ({
  pid: RUNNER,
  hostPid: HOST,
  dataDir: DATA_DIR,
  stdb: 39417,
  issuer: 39418,
  tmp: RUN_TMP,
  ...over,
});

// Probes over Maps: an unknown pid is dead (alive=false) with an unreadable cmdline (null).
const probes = (alive, cmdline) => ({
  alive: (pid) => (alive.has(pid) ? alive.get(pid) : false),
  cmdline: (pid) => (cmdline.has(pid) ? cmdline.get(pid) : null),
});

// Runs the decision with process.kill trapped, so a decision that signals anything fails.
function decide(m, p) {
  const realKill = process.kill;
  const kills = [];
  process.kill = (...args) => {
    kills.push(args);
    return true;
  };
  try {
    return decideOrphanSweep(m, p);
  } finally {
    process.kill = realKill;
    assert.deepEqual(kills, [], 'decideOrphanSweep must not signal any process');
  }
}

// --- C1.1 per-checkout marker path ---------------------------------------------------------

test('C1.1 marker path sits directly in tmpDir with the mr-acct-e2e- prefix and .pid suffix', () => {
  const p = accountE2eMarkerPath(ROOT_MAIN, TMP_DIR);
  assert.equal(path.dirname(p), TMP_DIR);
  const base = path.basename(p);
  assert.ok(base.startsWith('mr-acct-e2e-'), base);
  assert.ok(base.endsWith('.pid'), base);
});

test('C1.1 marker path is not the old machine-wide mr-acct-e2e.pid', () => {
  assert.notEqual(path.basename(accountE2eMarkerPath(ROOT_MAIN, TMP_DIR)), 'mr-acct-e2e.pid');
  assert.notEqual(path.basename(accountE2eMarkerPath(ROOT_WT, TMP_DIR)), 'mr-acct-e2e.pid');
});

test('C1.1 marker path is deterministic for the same repo root and tmpDir', () => {
  assert.equal(accountE2eMarkerPath(ROOT_WT, TMP_DIR), accountE2eMarkerPath(ROOT_WT, TMP_DIR));
});

test('C1.1 the main checkout and a worktree under it get different marker paths', () => {
  assert.notEqual(accountE2eMarkerPath(ROOT_MAIN, TMP_DIR), accountE2eMarkerPath(ROOT_WT, TMP_DIR));
});

test('C1.1 two repo roots differing in one character get different marker paths', () => {
  assert.notEqual(
    accountE2eMarkerPath('/home/u/repo-a', TMP_DIR),
    accountE2eMarkerPath('/home/u/repo-b', TMP_DIR),
  );
});

test('C1.1 the marker path follows the tmpDir it is given', () => {
  const other = '/var/tmp/x';
  assert.equal(path.dirname(accountE2eMarkerPath(ROOT_MAIN, other)), other);
});

// --- C1.2 host data dir inside the run's temp dir ------------------------------------------

test('C1.2 stdbStartArgs is the exact spacetime start argv with --data-dir', () => {
  assert.deepStrictEqual(stdbStartArgs(39417, DATA_DIR), [
    'start',
    '--in-memory',
    '--data-dir',
    DATA_DIR,
    '--listen-addr',
    '127.0.0.1:39417',
  ]);
});

test('C1.2 stdbDataDir is strictly inside the run temp dir', () => {
  const d = stdbDataDir(RUN_TMP);
  assert.notEqual(d, RUN_TMP);
  const rel = path.relative(RUN_TMP, d);
  assert.ok(rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel), d);
});

test('C1.2 the started host gets a --data-dir under the run temp dir, never the default one', () => {
  const argv = stdbStartArgs(40001, stdbDataDir(RUN_TMP));
  const i = argv.indexOf('--data-dir');
  assert.ok(i >= 0);
  assert.ok(argv[i + 1].startsWith(RUN_TMP + path.sep), argv[i + 1]);
  for (const a of argv) assert.ok(!a.includes('.local/share/spacetime'), a);
});

// --- C1.3 marker format and sweep branches -------------------------------------------------

test('C1.3 marker round-trips with a numeric hostPid', () => {
  const m = marker();
  assert.deepStrictEqual(parseMarker(formatMarker(m)), m);
});

test('C1.3 marker round-trips with hostPid null', () => {
  const m = marker({ hostPid: null });
  assert.deepStrictEqual(parseMarker(formatMarker(m)), m);
});

test('C1.3 parseMarker returns null for non-JSON', () => {
  assert.equal(parseMarker('not json {'), null);
});

test('C1.3 parseMarker returns null for a non-number pid', () => {
  assert.equal(parseMarker(JSON.stringify(marker({ pid: '4242' }))), null);
});

test('C1.3 parseMarker returns null for a hostPid that is a string', () => {
  assert.equal(parseMarker(JSON.stringify(marker({ hostPid: '123' }))), null);
});

test('C1.3 parseMarker returns null for a hostPid that is not an integer', () => {
  assert.equal(parseMarker(JSON.stringify(marker({ hostPid: 1.5 }))), null);
});

test('C1.3 a live runner named by account-e2e.eval.mjs is refused with its pid in the note', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, true],
        [HOST, true],
      ]),
      new Map([
        [RUNNER, RUNNER_CMD_DIRECT],
        [HOST, hostCmd(DATA_DIR)],
      ]),
    ),
  );
  assert.equal(r.action, 'refuse');
  assert.equal(r.pid, RUNNER);
  assert.ok(r.note.includes(String(RUNNER)), r.note);
});

test('C1.3 a live runner whose cmdline cannot be read is not killed and its host is left alone', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, true],
        [HOST, true],
      ]),
      new Map([
        [RUNNER, null],
        [HOST, hostCmd(DATA_DIR)],
      ]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a runner whose liveness cannot be read leads to no kill', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, null],
        [HOST, true],
      ]),
      new Map([
        [RUNNER, RUNNER_CMD],
        [HOST, hostCmd(DATA_DIR)],
      ]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a runner pid recycled to an unrelated process counts as dead: the matching host is killed', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, true],
        [HOST, true],
      ]),
      new Map([
        [RUNNER, UNRELATED_CMD],
        [HOST, hostCmd(DATA_DIR)],
      ]),
    ),
  );
  assert.equal(r.action, 'kill');
  assert.equal(r.pid, HOST);
});

test('C1.3 a dead runner with a dead host leads to no kill', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, false],
      ]),
      new Map([[HOST, hostCmd(DATA_DIR)]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a host whose liveness cannot be read is not killed', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, null],
      ]),
      new Map([[HOST, hostCmd(DATA_DIR)]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a live host whose cmdline cannot be read is not killed', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, null]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a marker with hostPid null leads to no kill', () => {
  const r = decide(marker({ hostPid: null }), probes(new Map([[RUNNER, false]]), new Map()));
  assert.equal(r.action, 'none');
});

test('C1.3 a host naming only the default data dir and another run dir is not killed', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, hostCmd('/tmp/mr-acct-e2e-other/stdb-data')]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.3 a host whose cmdline names the recorded data dir is killed (positive control)', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, hostCmd(DATA_DIR)]]),
    ),
  );
  assert.equal(r.action, 'kill');
  assert.equal(r.pid, HOST);
});

// --- C1.4 enumerated sweep cases -----------------------------------------------------------

test('C1.4 no marker: nothing to do', () => {
  const r = decide(null, probes(new Map(), new Map()));
  assert.equal(r.action, 'none');
  assert.equal(r.pid, null);
});

test('C1.4 a live runner is refused, not killed, even when its host matches', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, true],
        [HOST, true],
      ]),
      new Map([
        [RUNNER, RUNNER_CMD],
        [HOST, hostCmd(DATA_DIR)],
      ]),
    ),
  );
  assert.equal(r.action, 'refuse');
  assert.equal(r.pid, RUNNER);
  assert.ok(r.note.includes(String(RUNNER)), r.note);
});

test('C1.4 a dead runner with a matching host: kill the host pid, not the runner', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, hostCmd(DATA_DIR)]]),
    ),
  );
  assert.equal(r.action, 'kill');
  assert.equal(r.pid, HOST);
  assert.notEqual(r.pid, RUNNER);
});

test('C1.4 a dead runner whose host pid was recycled: no kill', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, UNRELATED_CMD]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.4 a probe that cannot be read: no kill', () => {
  const r = decide(
    marker(),
    probes(
      new Map([
        [RUNNER, false],
        [HOST, true],
      ]),
      new Map([[HOST, null]]),
    ),
  );
  assert.equal(r.action, 'none');
});

test('C1.4 two repo roots get distinct marker paths in the same tmpDir', () => {
  const a = accountE2eMarkerPath(ROOT_MAIN, TMP_DIR);
  const b = accountE2eMarkerPath(ROOT_WT, TMP_DIR);
  assert.notEqual(a, b);
  assert.equal(path.dirname(a), TMP_DIR);
  assert.equal(path.dirname(b), TMP_DIR);
});
