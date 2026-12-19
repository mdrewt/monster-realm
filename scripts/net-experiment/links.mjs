// The links a cell routes its two pages through (docs/net-experiment.md, "Terms"): the replay
// links of scripts/net-profiles.mjs behind one wrapper that counts messages, records how late
// each delivery timer fired, can hold a page's uplink (the stall rows) and can stay undelayed
// until it is switched on (the switch-after-join cells).
import { routeThroughLink } from '../../client/e2e/netProfiles.ts';
import { createProfileLink, createUniformLink, loadProfile } from '../net-profiles.mjs';
import { seedOf } from './rng.mjs';

const CONSTANT = { c100: 100, c150: 150, c250: 250 };
// h20-400 is the crowd's hostile walker's uplink.
const UNIFORM = { 'u40-120': [40, 120], 'u20-140': [20, 140], 'h20-400': [20, 400] };
/** The trace offsets repeat every 120 walks; a warm-up walk reads the cycle's last stretches. */
const OFFSETS = 120;

/**
 * What a link name stands for: its kind, its trace hashes and the seed of its draws, which
 * `seedParts`, when given, set apart from every other link of the name (the crowd's walkers).
 */
function describeLink(name, split, seedParts = []) {
  if (name === 'local') return { kind: 'none', sha256: { up: null, down: null }, seed: null };
  const range = Object.hasOwn(CONSTANT, name) ? [CONSTANT[name], CONSTANT[name]] : UNIFORM[name];
  if (range !== undefined) {
    return {
      kind: 'uniform',
      range,
      sha256: { up: null, down: null },
      seed: seedOf(name, split, ...seedParts),
    };
  }
  const profile = loadProfile(name, split);
  return { kind: 'trace', profile, sha256: profile.sha256, seed: null };
}

function innerLink(described) {
  if (described.kind === 'uniform') {
    return createUniformLink({
      upMs: described.range,
      downMs: described.range,
      seed: described.seed,
    });
  }
  if (described.kind === 'trace') return createProfileLink({ profile: described.profile });
  return null;
}

/**
 * One cell's link. `lanes(page)` gives a page its pair; `startWalk(k)` restarts every lane and
 * clears the walk's counters; `holdUplink(page, ms)` keeps what that page sends for `ms` and
 * then sends it on in order; `switchOn()` starts the delay of a link created with `on: false`.
 * With `uplinkOnly` the down lane delivers at once; `seedParts` seed a drawn link's delays apart
 * from another of the same name (each crowd walker's own link).
 */
export function createCellLink(name, split, { on = true, uplinkOnly = false, seedParts } = {}) {
  const described = describeLink(name, split, seedParts);
  const inner = innerLink(described);
  const pages = new Map();
  let delayed = on;
  let lateness = [];
  const timers = new Set();
  const direct = (deliver) => {
    deliver();
    return performance.now();
  };
  const lane = (innerLane) => {
    const state = { sent: 0, held: null };
    const pass = (deliver) => {
      if (!delayed || innerLane === null) return direct(deliver);
      // A delivery is counted in the walk its message was sent in.
      const list = lateness;
      const due = innerLane.send(() => {
        list.push(performance.now() - due);
        deliver();
      });
      return due;
    };
    return {
      state,
      send(deliver) {
        state.sent += 1;
        if (state.held !== null) {
          state.held.push(deliver);
          return performance.now();
        }
        return pass(deliver);
      },
      hold(ms) {
        if (state.held !== null) return;
        state.held = [];
        const timer = setTimeout(() => {
          timers.delete(timer);
          const held = state.held;
          state.held = null;
          for (const deliver of held) pass(deliver);
        }, ms);
        timers.add(timer);
      },
    };
  };
  return {
    described,
    lanes(page) {
      const pair = inner === null ? { up: null, down: null } : inner.lanes();
      const wrapped = { up: lane(pair.up), down: lane(uplinkOnly ? null : pair.down) };
      pages.set(page, wrapped);
      return wrapped;
    },
    startWalk(k) {
      lateness = [];
      for (const pair of pages.values()) {
        pair.up.state.sent = 0;
        pair.down.state.sent = 0;
      }
      if (inner === null || !delayed) return { k, carriedMs: 0 };
      return inner.startWalk(k >= 0 ? k : k + OFFSETS);
    },
    holdUplink(page, ms) {
      pages.get(page).up.hold(ms);
    },
    switchOn() {
      delayed = true;
    },
    /** The walk's lateness list and each page's message counts since `startWalk`. */
    walkStats(order) {
      return {
        lateness,
        msgs: order.flatMap((page) => {
          const pair = pages.get(page);
          return [pair.up.state.sent, pair.down.state.sent];
        }),
      };
    },
    close() {
      for (const timer of timers) clearTimeout(timer);
      inner?.close();
    },
  };
}

/**
 * Routes every WebSocket of `page` to the SpacetimeDB host through the page's lane pair, and
 * answers the vite client's own socket with one that never speaks, so no hot reload reaches a
 * rig page. `onDownlink`, when given, sees each server message as the page is sent it,
 * `onUplink` each page message as the page sends it, and `onSocket` a function that drops each
 * socket (client/e2e/netProfiles.ts).
 */
export async function routePage(page, link, { hostWs, viteWs, onDownlink, onUplink, onSocket }) {
  await page.routeWebSocket(`${viteWs}/**`, () => {});
  await routeThroughLink(page, { lanes: () => link.lanes(page) }, `${hostWs}/**`, {
    onDownlink,
    onUplink,
    onSocket,
  });
}
