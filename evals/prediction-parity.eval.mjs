// Prediction-parity eval: the rule the client predicts with (the
// wasm-pack build of `client-wasm`) must produce output byte-identical to the
// native `game-core` path the server compiles. This is the anti-desync spine —
// it catches feature-flag/target divergence before any real rule (M1) depends
// on it. Builds the wasm fresh so it always tests the current source.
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
  const datedOk = nativeDated.length > 0 && vectorsMatch(nativeDated, wasmDated);
  return {
    name,
    pass: datedOk,
    detail: datedOk
      ? `${native.length} seed vectors and ${nativeDated.length} dated moves identical native<->wasm (teeth verified)`
      : `DATED DIVERGENCE: ${JSON.stringify(nativeDated.map((v) => v.out))} vs ${JSON.stringify(wasmDated)}`,
  };
}
