// Prediction-parity eval: the rules the client predicts with (the wasm-pack
// build of `client-wasm`) must give the same answers as the native `game-core`
// path the server compiles: the seed rule, the dated move rule, and the exports
// that date a slot or say where a wild battle starts. It catches a divergence by
// feature flag, target or marshaling. Builds the wasm fresh so it always tests
// the current source.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

// Pure comparator (teeth-tested below).
export function vectorsMatch(native, wasmOuts) {
  if (native.length !== wasmOuts.length) return false;
  return native.every((v, idx) => String(v.out) === String(wasmOuts[idx]));
}

// A wasm move kind (`{ Step: 'East' }`, `'Jump'`) spelled as the native line spells it.
function kindName(kind) {
  if (typeof kind === 'string') return kind;
  const [[variant, dir]] = Object.entries(kind);
  return `${variant}(${dir})`;
}

// One dated move of the wasm export as the line `parity_vectors dated` prints for it.
export function datedLine({ state, slot }) {
  return [
    `${state.pos.x},${state.pos.y},${state.facing},${state.action},${state.move_started_at}`,
    `${slot.start_ms},${slot.dur_ms},${kindName(slot.kind)}`,
  ].join('|');
}

// The native dated walk replayed through `applyMoveDated` (the wasm export): each input is
// applied and dated after the one before; a refused input leaves the chain where it was.
export function replayDated(walk, applyMoveDated) {
  let state = {
    pos: { x: 1, y: 1 },
    facing: 'South',
    action: 'Idle',
    move_started_at: 0,
  };
  let prev = null;
  return walk.map(({ input, now }) => {
    let dated;
    try {
      dated = applyMoveDated(state, prev, input, now);
    } catch (e) {
      return String(e);
    }
    state = dated.state;
    prev = dated.slot;
    return datedLine(dated);
  });
}

// A slot start in the export cases, in ms after a present-day clock (it does not fit 32 bits).
const slotStart = (ms) => String(1_790_000_000_000 + ms);

// The right answer of every export case. Native and wasm agree on any inputs, so without
// these a changed rule or map could turn a case into one that no longer shows what it names.
const EXPORT_ANSWERS = {
  'next_slot: no move before': slotStart(1000),
  'next_slot: queued behind the last': slotStart(1200),
  'next_slot: a late press': slotStart(1320),
  'next_slot: a step within the allowance': slotStart(1200),
  'next_slot: another direction within the allowance': slotStart(1230),
  'next_slot: too early': 'too early',
  'next_held_slot: no move before': slotStart(1000),
  'next_held_slot: queued behind the last': slotStart(1200),
  'next_held_slot: a late held step': slotStart(1270),
  'next_held_slot: a late held step in another direction': slotStart(1320),
  'next_held_slot: behind a turn': slotStart(1150),
  'next_held_slot: too early': 'too early',
  'predicted_stop: on the first input': '0@0:2,2',
  'predicted_stop: on a later input': '1@0:3,2',
  'predicted_stop: none': 'none',
  'predicted_stop: no hint': 'none',
  'predicted_stop: a zone the content does not hold': 'none',
  'predicted_stop: a lead in no band': 'none',
  'predicted_stop: after a turn': '1@0:2,2',
  'stop_owed: owed': 'true',
  'stop_owed: budget left': 'false',
  'stop_owed: not on grass': 'false',
  'stop_owed: no hint': 'false',
  'stop_owed: a zone the content does not hold': 'false',
  'stop_owed: a lead in no band': 'false',
  "stop_bound: on the row's own tile": '2,2',
  'stop_bound: on the next tile': '3,2',
  'stop_bound: none': 'none',
  'stop_bound: no hint': 'none',
  'stop_bound: a zone the content does not hold': 'none',
  'stop_bound: a lead in no band': 'none',
  encounter_horizon: '3',
};

// The wasm export's answer to one case, spelled as `parity_vectors exports` spells the native one.
function exportAnswer(wasm, { fn, args }) {
  try {
    if (fn === 'next_slot' || fn === 'next_held_slot') {
      const [prev, kind, nowMs] = args;
      return String(wasm[fn](prev, kind, BigInt(nowMs)));
    }
    // The client's missing hint is `undefined`, which JSON cannot hold.
    const answer = wasm[fn](...args.map((arg) => (arg === null ? undefined : arg)));
    if (fn === 'predicted_stop') {
      if (answer === undefined) return 'none';
      const { input_index, zone_id, tile } = answer;
      return `${input_index}@${zone_id}:${tile.x},${tile.y}`;
    }
    if (fn === 'stop_bound') return answer === undefined ? 'none' : `${answer.x},${answer.y}`;
    return String(answer);
  } catch (e) {
    return String(e);
  }
}

// The cases whose written, native and wasm answers are not all the same, one line each. A case
// that only one of the two lists holds is one of them.
function differingCases(written, cases) {
  const names = new Set(cases.map((c) => c.name));
  const missing = Object.keys(written).filter((name) => !names.has(name));
  return [...cases, ...missing.map((name) => ({ name }))]
    .filter((c) => c.native !== written[c.name] || c.wasm !== c.native)
    .map((c) => `${c.name}: want ${written[c.name]}, native ${c.native}, wasm ${c.wasm}`);
}

export default async function () {
  const name = 'prediction-parity (native game-core == wasm-pack build)';

  // Proof-of-teeth: the comparator MUST reject a divergence.
  if (vectorsMatch([{ out: '1' }], ['2'])) {
    return { name, pass: false, detail: 'proof-of-teeth: comparator failed to reject a mismatch' };
  }
  // And the dated replay must show a rule that dates a move one ms late, and must carry a
  // refusal through without advancing the chain.
  const lateBy = (ms) => (state, prev, input, now) => {
    if (input === 'Jump') throw 'too early';
    const start = Math.max(now, prev === null ? now : prev.start_ms + prev.dur_ms) + ms;
    return {
      state: { ...state, move_started_at: start },
      slot: { start_ms: start, dur_ms: 200, kind: { Step: 'East' } },
    };
  };
  const teethWalk = [
    { input: { Step: 'East' }, now: 10 },
    { input: 'Jump', now: 20 },
    { input: { Step: 'East' }, now: 30 },
  ];
  const onTime = replayDated(teethWalk, lateBy(0));
  const late = replayDated(teethWalk, lateBy(1));
  const teethOk =
    onTime.join(';') ===
      '1,1,South,Idle,10|10,200,Step(East);too early;1,1,South,Idle,210|210,200,Step(East)' &&
    !vectorsMatch(
      onTime.map((out) => ({ out })),
      late,
    );
  if (!teethOk) {
    return { name, pass: false, detail: 'proof-of-teeth: the dated replay missed a late slot' };
  }
  // And the export comparison must name a case the wasm answers differently, and only that.
  const same = { name: 'same', native: '1', wasm: '1' };
  const other = { name: 'other', native: '1', wasm: '2' };
  const differing = differingCases({ same: '1', other: '1' }, [same, other]);
  if (differing.join() !== 'other: want 1, native 1, wasm 2') {
    return { name, pass: false, detail: 'proof-of-teeth: the export comparison missed a mismatch' };
  }

  // Build the wasm (dev/nodejs) so the eval tests the CURRENT source.
  try {
    execSync('wasm-pack build client-wasm --dev --target nodejs --out-dir pkg', {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (e) {
    const err = String(e.stderr || e.message).slice(0, 400);
    return { name, pass: false, detail: `wasm-pack build failed: ${err}` };
  }

  const pkgPath = path.resolve('client-wasm/pkg/client_wasm.js');
  if (!existsSync(pkgPath)) {
    return { name, pass: false, detail: `wasm pkg not found at ${pkgPath}` };
  }

  // Native (the server path): vectors computed by game-core in a bin.
  let native;
  try {
    const out = execSync('cargo run -q -p sim-harness --bin parity_vectors', { encoding: 'utf8' });
    native = JSON.parse(out.trim());
  } catch (e) {
    return { name, pass: false, detail: `native vectors failed: ${e.message}` };
  }

  // Wasm: the SAME inputs through the wasm-pack build (u64 <-> BigInt).
  const wasm = require(pkgPath);
  const wasmOuts = native.map((v) =>
    String(wasm.predict_tick(BigInt(v.s), BigInt(v.i), BigInt(v.seed))),
  );

  if (!vectorsMatch(native, wasmOuts)) {
    return {
      name,
      pass: false,
      detail: `DIVERGENCE: ${JSON.stringify(native.map((v) => v.out))} vs ${JSON.stringify(wasmOuts)}`,
    };
  }

  // The dated move rule: the walk the server path dates natively, replayed through the wasm
  // export the client predicts with, over the same zone 0 map.
  let nativeDated;
  try {
    const out = execSync('cargo run -q -p sim-harness --bin parity_vectors dated', {
      encoding: 'utf8',
    });
    nativeDated = JSON.parse(out.trim());
  } catch (e) {
    return { name, pass: false, detail: `native dated vectors failed: ${e.message}` };
  }
  wasm.set_active_zone(0);
  const wasmDated = replayDated(nativeDated, wasm.apply_move_dated);
  if (nativeDated.length === 0 || !vectorsMatch(nativeDated, wasmDated)) {
    return {
      name,
      pass: false,
      detail: `DATED DIVERGENCE: ${JSON.stringify(nativeDated.map((v) => v.out))} vs ${JSON.stringify(wasmDated)}`,
    };
  }

  // The slot and encounter exports: each case the native list holds, asked of the wasm export.
  let nativeExports;
  try {
    const out = execSync('cargo run -q -p sim-harness --bin parity_vectors exports', {
      encoding: 'utf8',
    });
    nativeExports = JSON.parse(out.trim());
  } catch (e) {
    return { name, pass: false, detail: `native export answers failed: ${e.message}` };
  }
  const cases = nativeExports.map((v) => ({
    name: v.case === '' ? v.fn : `${v.fn}: ${v.case}`,
    native: v.out,
    wasm: exportAnswer(wasm, v),
  }));
  const differ = differingCases(EXPORT_ANSWERS, cases);
  if (differ.length > 0) {
    return { name, pass: false, detail: `EXPORT DIVERGENCE: ${differ.join('; ')}` };
  }
  return {
    name,
    pass: true,
    detail:
      `${native.length} seed vectors and ${nativeDated.length} dated moves identical, ` +
      `${cases.length} export answers identical native<->wasm (teeth verified)`,
  };
}
