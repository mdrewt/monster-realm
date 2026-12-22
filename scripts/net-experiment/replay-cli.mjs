#!/usr/bin/env node
// replay-cli.mjs: `just net-replay <run-dir>[:<arm>] [--set name=value ...] [--try a=b,c=d ...]
// [--night name=value ...] [--cells <regex>] [--model-only] [--out <file>]`.
//
// Replays a night's recorded walks through the checkout's watcher (replay.mjs). It prints how
// nearly the replay at the night's values reproduces each cell's recorded measures, with each
// rebuilt event placed and at its model time; then each candidate's measures by pool of links and
// frame rate, ranked against the night's values by ruling M11. `--set` pairs together are one
// candidate, each `--try` is one more; `--night` states the values the night ran where they are
// not replay.mjs's NIGHT_VALUES.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { nightRows, rescoreRow } from './against.mjs';
import {
  fidelity,
  frameIntervalMs,
  notReplayed,
  parseSets,
  poolScores,
  rankCandidates,
  rebuildWalk,
  replayWalk,
  UNFAITHFUL_TILES,
  walkChanges,
  zoneGrid,
} from './replay.mjs';
import { loadClient } from './replay-client.mjs';
import { loadZoneMap } from './zone-map.mjs';

const FIGURES = [
  'recoils_3px',
  'overshoot_share',
  'excess_stand',
  'compressed_share',
  'first_px_ms',
];

function parseArgs(argv) {
  const args = { run: null, sets: [], tries: [], night: [], cells: null, place: true, out: null };
  const rest = [...argv];
  const valueFor = (flag) => {
    if (rest.length === 0) throw new Error(`${flag} needs a value`);
    return rest.shift();
  };
  while (rest.length > 0) {
    const a = rest.shift();
    if (a === '--set') args.sets.push(valueFor(a));
    else if (a === '--try') args.tries.push(valueFor(a));
    else if (a === '--night') args.night.push(valueFor(a));
    else if (a === '--cells') args.cells = new RegExp(valueFor(a));
    else if (a === '--out') args.out = valueFor(a);
    else if (a === '--model-only') args.place = false;
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else if (args.run === null) args.run = a;
    else throw new Error(`a second run directory: ${a}`);
  }
  if (args.run === null)
    throw new Error('usage: net-replay <run-dir>[:<arm>] [--set name=value ...]');
  return args;
}

const jsonl = (file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((l, i) => {
      if (l === '') return [];
      try {
        return [JSON.parse(l)];
      } catch (e) {
        throw new Error(`${file} line ${i + 1}: ${e.message}`);
      }
    });

const isWalk = (row) => (l) =>
  l.walk_k === row.walk_k && l.attempt === row.attempt && l.warmup === row.warmup;

const fmt = (v, digits = 3) => (v === null || v === undefined ? '-' : v.toFixed(digits));

function quantile(sorted, q) {
  return sorted.length === 0
    ? 0
    : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const nightValues = parseSets(args.night);
  const candidates = [
    ...(args.sets.length > 0 ? [args.sets] : []),
    ...args.tries.map((t) => t.split(',')),
  ].map((pairs) => ({ name: pairs.join(','), values: parseSets(pairs, nightValues) }));

  const named = /^(.*):([A-Za-z0-9]+)$/.exec(args.run);
  const dir = resolve(named !== null && !existsSync(args.run) ? named[1] : args.run);
  let arm = named !== null && !existsSync(args.run) ? named[2] : null;
  if (!existsSync(join(dir, 'rows.jsonl')))
    throw new Error(`${dir}: no rows.jsonl (not a run directory)`);
  const all = jsonl(join(dir, 'rows.jsonl')).filter((r) => r.stage === 'night');
  const arms = [...new Set(all.map((r) => r.arm ?? null))];
  if (arm === null && arms.length > 1) {
    throw new Error(`${dir} holds the arms ${arms.join(', ')}: name one, as <run-dir>:<arm>`);
  }
  if (arm === null) arm = arms[0] ?? null;
  else if (!arms.includes(arm)) {
    throw new Error(
      `${dir} holds no arm ${arm} (its arms: ${arms.map((a) => a ?? 'none').join(', ')})`,
    );
  }
  const rows = nightRows(all, arm).filter((r) => args.cells === null || args.cells.test(r.cell));

  const client = await loadClient();
  const zones = new Map();
  const zoneOf = (id) => {
    if (!zones.has(id)) zones.set(id, zoneGrid(loadZoneMap(id)));
    return zones.get(id);
  };
  const byCell = Map.groupBy(rows, (r) => r.cell);
  const skipped = new Map();
  const skip = (reason) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  const walks = { replayed: 0, problems: 0, unfaithful: 0 };
  const recorded = [];
  const placedRows = [];
  const modelRows = [];
  const shifts = new Map();
  const tried = candidates.map((c) => ({ ...c, rows: [] }));

  for (const [cell, cellRows] of [...byCell].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const file = (kind) => join(dir, kind, `${cell}.jsonl`);
    const replayable = cellRows.some((r) => notReplayed(r, { framesB: [0] }) === null);
    const frames = replayable && existsSync(file('frames')) ? jsonl(file('frames')) : [];
    const ws = replayable && existsSync(file('ws')) ? jsonl(file('ws')) : [];
    for (const row of cellRows) {
      const line = frames.findLast(isWalk(row));
      const reason = notReplayed(row, line);
      const at = reason === null ? ws.findLastIndex(isWalk(row)) : -1;
      if (reason !== null || at < 0) {
        skip(reason ?? 'no message log line');
        continue;
      }
      const changes = walkChanges(ws[at - 1] ?? null, ws[at]);
      const zone = zoneOf(changes.find((c) => c.kind !== 'delete')?.zone ?? 1);
      const frameMs = frameIntervalMs(row.rate_hz);
      const input = { line, changes, link: row.link, frameMs, client, zone, nightValues };
      const model = rebuildWalk({ ...input, place: false });
      if (model.problems.length > 0) {
        walks.problems += 1;
        continue;
      }
      const built = args.place ? rebuildWalk(input) : model;
      const replayAt = (feed, values) => replayWalk({ row, line, feed, values, client, zone }).row;
      walks.replayed += 1;
      if (built.errTiles >= UNFAITHFUL_TILES) walks.unfaithful += 1;
      recorded.push(rescoreRow(row, line));
      placedRows.push(replayAt(built.feed, nightValues));
      modelRows.push(replayAt(model.feed, nightValues));
      for (const c of tried) c.rows.push(replayAt(built.feed, c.values));
      const held = shifts.get(row.link) ?? { ms: [], moved: 0 };
      for (const p of built.placed) {
        const shift = Math.abs(p.placedMs - p.modelMs);
        held.ms.push(shift);
        if (shift > frameMs) held.moved += 1;
      }
      shifts.set(row.link, held);
    }
  }

  if (walks.replayed === 0) {
    throw new Error(`${dir}: no walk replayed (${rows.length} rows of the night matched)`);
  }
  const night = poolScores(placedRows);
  const truth = poolScores(recorded);
  const recordedAt = (s) => truth.find((t) => t.pool === s.pool && t.rate_hz === s.rate_hz);
  // What a figure must differ by to count: how far the replay at the night's values is from the
  // recorded figure of the same pool and rate.
  const noise = night.map((s) => {
    const t = recordedAt(s);
    const gap = (f) => (s[f] === null || t[f] === null ? null : Math.abs(s[f] - t[f]));
    return {
      pool: s.pool,
      rate_hz: s.rate_hz,
      n: s.n,
      ...Object.fromEntries(FIGURES.map((f) => [f, gap(f)])),
    };
  });
  const scored = tried.map((c) => ({ name: c.name, values: c.values, scores: poolScores(c.rows) }));
  const result = {
    run_id: basename(dir),
    arm,
    night_values: nightValues,
    not_replayed: [...skipped]
      .map(([reason, n]) => ({ reason, walks: n }))
      .sort((a, b) => (a.reason < b.reason ? -1 : 1)),
    walks,
    fidelity: fidelity(recorded, placedRows),
    fidelity_model: fidelity(recorded, modelRows),
    placement: [...shifts]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([link, { ms, moved }]) => {
        const sorted = [...ms].sort((a, b) => a - b);
        return {
          link,
          events: ms.length,
          moved,
          median_ms: quantile(sorted, 0.5),
          p95_ms: quantile(sorted, 0.95),
          max_ms: sorted[sorted.length - 1] ?? 0,
        };
      }),
    recorded: truth,
    night,
    noise,
    candidates: scored,
    ranking: rankCandidates(night, scored, noise),
  };
  if (args.out !== null) writeFileSync(args.out, `${JSON.stringify(result, null, 1)}\n`);
  print(result, args.place);
}

function print(r, placed) {
  const out = (line = '') => process.stdout.write(`${line}\n`);
  out(
    `run ${r.run_id}${r.arm === null ? '' : ` arm ${r.arm}`}, the night's values ${JSON.stringify(r.night_values)}`,
  );
  out(
    `walks: ${r.walks.replayed} replayed (${r.walks.unfaithful} drawn ${UNFAITHFUL_TILES} tile or more from B's frames), ${r.walks.problems} not rebuilt`,
  );
  out('not replayed:');
  for (const n of r.not_replayed) out(`  ${String(n.walks).padStart(6)}  ${n.reason}`);
  const cellRow = (e) =>
    `  ${e.ok ? 'in ' : 'OUT'} ${`${e.cell.row_key} ${e.cell.link} ${e.cell.rate_hz}`.padEnd(22)} n ${String(e.n).padStart(4)}  ` +
    Object.entries(e.measures)
      .map(([name, m]) => `${name} ${fmt(m.recorded, 2)}>${fmt(m.replayed, 2)}${m.ok ? '' : '!'}`)
      .join('  ');
  for (const [title, cells] of [
    [
      `fidelity, events ${placed ? 'placed' : 'at their model time'} (recorded>replayed, ! outside tolerance)`,
      r.fidelity,
    ],
    ...(placed ? [['fidelity, events at their model time', r.fidelity_model]] : []),
  ]) {
    out(`${title}: ${cells.filter((e) => e.ok).length} of ${cells.length} cells inside`);
    for (const e of cells) out(cellRow(e));
  }
  out('placing, |placed - model| by link:');
  for (const p of r.placement) {
    out(
      `  ${p.link.padEnd(8)} events ${p.events}, moved over a frame ${p.moved}, median ${fmt(p.median_ms, 1)} ms, p95 ${fmt(p.p95_ms, 1)} ms, max ${fmt(p.max_ms, 1)} ms`,
    );
  }
  const scoreRow = (name, s) =>
    `  ${name.padEnd(26)} ${s.pool.padEnd(6)} ${s.rate_hz} Hz n ${String(s.n).padStart(4)}  ` +
    FIGURES.map((f) => `${f} ${fmt(s[f], f === 'first_px_ms' ? 1 : 3)}`).join('  ');
  out('scores by pool and rate (recorded, the replay at the night values, each candidate):');
  for (const s of r.night) {
    out(
      scoreRow(
        'recorded',
        r.recorded.find((t) => t.pool === s.pool && t.rate_hz === s.rate_hz),
      ),
    );
    out(scoreRow('night', s));
    for (const c of r.candidates) {
      const own = c.scores.find((o) => o.pool === s.pool && o.rate_hz === s.rate_hz);
      if (own !== undefined) out(scoreRow(c.name, own));
    }
  }
  out('ranking (ruling M11: better/worse counts by tier beyond the replay`s own error):');
  for (const e of r.ranking) {
    const refused =
      e.refused === null
        ? ''
        : `  REFUSED: ${e.refused.map((x) => `${x.measure} ${x.pool} ${x.rate_hz} Hz ${fmt(x.night)}>${fmt(x.candidate)}`).join(', ')}`;
    out(
      `  ${e.rank === null ? ' -' : String(e.rank).padStart(2)} ${e.name.padEnd(26)} better ${e.better.join('/')} worse ${e.worse.join('/')}${refused}`,
    );
  }
}

main().catch((e) => {
  process.stderr.write(`net-replay: ${e.message}\n`);
  process.exit(1);
});
