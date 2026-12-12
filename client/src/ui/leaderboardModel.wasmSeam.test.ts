// ui/leaderboardModel.wasmSeam.test.ts — the board ranks through the client-wasm exports: the
// order is whatever `ladder_sorted` returns and the window is whatever `leaderboard_top_k`
// returns. The pkg is replaced by spies here; leaderboardModel.test.ts runs the real pkg.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreProfile } from '../net/store';

const wasm = vi.hoisted(() => ({
  ladderSorted:
    vi.fn<(ratings: Int32Array, names: string[], identities: string[]) => Uint32Array>(),
  topK: vi.fn<() => number>(),
}));

vi.mock('../../../client-wasm/pkg/client_wasm.js', () => ({
  ladder_sorted: wasm.ladderSorted,
  leaderboard_top_k: wasm.topK,
}));

const loadModel = () => import('./leaderboardModel');

function makeProfile(identity: string, rating: number, name: string): StoreProfile {
  return { identity, name, rating, wins: 0, losses: 0 };
}

/** Six profiles p0..p5; ratings and names in no particular order. */
function six(): StoreProfile[] {
  return [
    makeProfile('p0', 1000, 'Cy'),
    makeProfile('p1', 1500, 'Al'),
    makeProfile('p2', 900, 'Bo'),
    makeProfile('p3', 1200, 'Dee'),
    makeProfile('p4', 1100, 'Ed'),
    makeProfile('p5', 800, 'Fay'),
  ];
}

/** A permutation of six() that no ladder comparator produces. */
const SIX_ORDER = [2, 5, 0, 4, 1, 3];

let versionSeq = 2_000_000;
function freshVersion(): number {
  versionSeq += 1;
  return versionSeq;
}

beforeEach(() => {
  wasm.ladderSorted.mockReset();
  wasm.topK.mockReset();
  wasm.topK.mockReturnValue(100);
});

describe('the board ranks through the client-wasm exports', () => {
  // kills: a model that imports or calls either export at module load.
  it('importing the model calls neither export; the first build calls ladder_sorted once [rb-156.2]', async () => {
    vi.resetModules();
    const { buildLeaderboardViewModel } = await loadModel();
    expect(wasm.ladderSorted).not.toHaveBeenCalled();
    expect(wasm.topK).not.toHaveBeenCalled();
    wasm.ladderSorted.mockReturnValue(Uint32Array.from([0]));
    buildLeaderboardViewModel([makeProfile('p0', 1, 'A')], '');
    expect(wasm.ladderSorted).toHaveBeenCalledTimes(1);
  });

  // kills: a model that sorts with its own comparator and ignores the export's permutation.
  it('the rows follow the permutation ladder_sorted returns, ranks 1..n [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    const profiles = [
      makeProfile('aaa', 1000, 'Alice'),
      makeProfile('bbb', 1200, 'Bob'),
      makeProfile('ccc', 900, 'Carol'),
      makeProfile('ddd', 1100, 'Dave'),
    ];
    // Ratings 1100, 1000, 900, 1200: neither descending nor ascending.
    wasm.ladderSorted.mockReturnValue(Uint32Array.from([3, 0, 2, 1]));
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows.map((r) => r.identityHex)).toEqual(['ddd', 'aaa', 'ccc', 'bbb']);
    expect(vm.rows.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
  });

  // kills: a model with its own K (100) instead of leaderboard_top_k's value.
  it('with leaderboard_top_k returning 3, six profiles and no caller give exactly 3 ranked rows [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.topK.mockReturnValue(3);
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    const vm = buildLeaderboardViewModel(six(), '');
    expect(vm.rows.map((r) => [r.identityHex, r.rank])).toEqual([
      ['p2', 1],
      ['p5', 2],
      ['p0', 3],
    ]);
  });

  // kills: a hard-coded "100+" marker; the own row taken from the wrong permutation position.
  it('with leaderboard_top_k returning 3, the caller at permutation position 5 is appended with rank "3+" [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.topK.mockReturnValue(3);
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    const vm = buildLeaderboardViewModel(six(), 'p3');
    expect(vm.rows).toHaveLength(4);
    expect(vm.rows.slice(0, 3).map((r) => r.identityHex)).toEqual(['p2', 'p5', 'p0']);
    expect(vm.rows[3]).toMatchObject({ identityHex: 'p3', rank: '3+', isOwn: true });
  });

  // kills: an extra row for a caller already inside the window the export sets.
  it('with leaderboard_top_k returning 3, a caller inside the first 3 gets no extra row [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.topK.mockReturnValue(3);
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    const vm = buildLeaderboardViewModel(six(), 'p5');
    expect(vm.rows).toHaveLength(3);
    expect(vm.rows[1]).toMatchObject({ identityHex: 'p5', rank: 2, isOwn: true });
    expect(vm.rows.filter((r) => r.isOwn)).toHaveLength(1);
  });

  // kills: arguments in sorted or other order; ratings passed as a plain array; names or
  // identities swapped.
  it('a build calls ladder_sorted once with an Int32Array of the ratings, the names and the identities in input order [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    buildLeaderboardViewModel(six(), '');
    expect(wasm.ladderSorted).toHaveBeenCalledTimes(1);
    const call = wasm.ladderSorted.mock.calls[0];
    expect(call).toBeDefined();
    const [ratings, names, identities] = call!;
    expect(ratings).toBeInstanceOf(Int32Array);
    expect(Array.from(ratings)).toEqual([1000, 1500, 900, 1200, 1100, 800]);
    expect(names).toEqual(['Cy', 'Al', 'Bo', 'Dee', 'Ed', 'Fay']);
    expect(identities).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  });

  // kills: a memo hit that ranks again.
  it('a memoised build (same profilesVersion and identity) does not call ladder_sorted again [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    const v = freshVersion();
    const first = buildLeaderboardViewModel(six(), 'p3', v);
    expect(wasm.ladderSorted).toHaveBeenCalledTimes(1);
    const again = buildLeaderboardViewModel(six(), 'p3', v);
    expect(again).toBe(first);
    expect(wasm.ladderSorted).toHaveBeenCalledTimes(1);
  });

  // kills: a model that reorders the caller's array in place by the permutation.
  it('a frozen input array is not mutated [rb-156.2]', async () => {
    const { buildLeaderboardViewModel } = await loadModel();
    wasm.ladderSorted.mockReturnValue(Uint32Array.from(SIX_ORDER));
    const profiles: readonly StoreProfile[] = Object.freeze(six().map((p) => Object.freeze(p)));
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(profiles.map((p) => p.identity)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    expect(vm.rows.map((r) => r.identityHex)).toEqual(['p2', 'p5', 'p0', 'p4', 'p1', 'p3']);
  });
});
