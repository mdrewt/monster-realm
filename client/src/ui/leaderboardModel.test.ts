// ui/leaderboardModel.test.ts — RED gating tests for m17b §RL-13 + §RL-15.
//
// WRONG-IMPL-KILLED list (one per criterion):
//   - "rating desc sort omitted"          → sort-order tests catch it
//   - "tie-break on displayName not name" → case-sensitivity + empty-name tests catch it
//   - "no identity tie-break"             → three-way tie test catches it
//   - "in-place sort of input array"      → frozen-array + determinism tests catch it
//   - "locale-compare instead of code-unit" → 'Bob' < 'alice' case-sensitivity test catches it
//   - "isOwn uses displayName not identity" → isOwn tests catch it
//   - "empty identity always marks own"   → identity-'' test catches it
//   - "isEmpty not computed"              → isEmpty tests catch it
//   - "comparator overflow for i32 extremes" → extremes test catches it
//   - "wins/losses dropped"               → passthrough tests catch it
//   - "module_bindings imported"          → RL-15 source-scan catches it

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { leaderboard_top_k } from '../../../client-wasm/pkg/client_wasm.js';
import type { StoreProfile } from '../net/store';
import { buildLeaderboardViewModel } from './leaderboardModel';

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

function makeProfile(
  identity: string,
  rating: number,
  name: string,
  wins = 0,
  losses = 0,
): StoreProfile {
  return { identity, name, rating, wins, losses };
}

// ---------------------------------------------------------------------------
// RL-13: sort + display
// ---------------------------------------------------------------------------

describe('RL13-sort: buildLeaderboardViewModel sorts by rating descending', () => {
  it('RL13-sort-01 BITES: higher rating appears first — kills an impl with ascending sort or no sort', () => {
    // Kills: sort ascending (b.rating - a.rating reversed), no sort (insertion order).
    const profiles: StoreProfile[] = [
      makeProfile('aaa', 1000, 'Alice'),
      makeProfile('bbb', 1200, 'Bob'),
      makeProfile('ccc', 900, 'Carol'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows[0]!.rating).toBe(1200);
    expect(vm.rows[1]!.rating).toBe(1000);
    expect(vm.rows[2]!.rating).toBe(900);
  });

  it('RL13-sort-02 BITES: a single-element list keeps that one element at index 0', () => {
    // Kills: an impl that returns an empty array for length-1 inputs.
    const vm = buildLeaderboardViewModel([makeProfile('aaa', 1500, 'Alice')], '');
    expect(vm.rows).toHaveLength(1);
    expect(vm.rows[0]!.rating).toBe(1500);
  });
});

describe('RL13-tiebreak-name: equal rating → tie-break by raw name ascending, code-unit, case-sensitive', () => {
  it('RL13-name-01 BITES: "Bob" (B=66) < "alice" (a=97) at equal rating — kills localeCompare, toLower, or comparator-on-displayName', () => {
    // Spec: raw name asc, code-unit, case-sensitive; localeCompare('Bob','alice') gives
    // locale-dependent result that varies by platform and treats 'B' > 'a' in en-US.
    // Code-unit comparison: 'B'.charCodeAt(0)=66 < 'a'.charCodeAt(0)=97 → 'bbb' row first.
    // Assert identityHex (not displayName) so a comparator-on-displayName mutant is killed:
    // displayName equals raw name for non-empty names, so a displayName-comparator produces
    // the same displayName order but the identityHex assertion proves which profile won
    // the tiebreak regardless of how the comparator is expressed.
    // Kills: localeCompare / Intl / toLowerCase / comparator-on-displayName.
    const profiles: StoreProfile[] = [
      makeProfile('aaa', 1000, 'alice'),
      makeProfile('bbb', 1000, 'Bob'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    // 'Bob' (B=66) sorts before 'alice' (a=97) by code-unit → 'bbb' identity first
    expect(vm.rows[0]!.identityHex).toBe('bbb');
    expect(vm.rows[1]!.identityHex).toBe('aaa');
    // Confirm displayName matches raw name (non-empty names never use fallback)
    expect(vm.rows[0]!.displayName).toBe('Bob');
    expect(vm.rows[1]!.displayName).toBe('alice');
  });

  it('RL13-name-02 BITES: "Alice" < "alice" at equal rating (uppercase before lower, code-unit) — kills comparator-on-displayName', () => {
    // 'A'(65) < 'a'(97): profile 'bbb' (name='Alice') must sort before 'aaa' (name='alice').
    // Assert identityHex: a comparator-on-displayName mutant produces the same displayName
    // ordering here (displayName === name), so only identityHex independently kills it.
    // Kills: case-insensitive comparison, comparator-on-displayName.
    const profiles: StoreProfile[] = [
      makeProfile('aaa', 1000, 'alice'),
      makeProfile('bbb', 1000, 'Alice'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    // 'Alice' (A=65) < 'alice' (a=97) → 'bbb' identity first
    expect(vm.rows[0]!.identityHex).toBe('bbb');
    expect(vm.rows[1]!.identityHex).toBe('aaa');
    expect(vm.rows[0]!.displayName).toBe('Alice');
    expect(vm.rows[1]!.displayName).toBe('alice');
  });

  it('RL13-name-03 BITES: "Z" < "a" code-unit (Z=90 < a=97) — all uppercase before all lowercase; kills comparator-on-displayName', () => {
    // 'Z'(90) < 'z'(122): profile 'bbb' (name='Zulu') must sort before 'aaa' (name='zebra').
    // localeCompare puts 'Z' after 'a' in many locales. identityHex assertion kills it AND
    // the comparator-on-displayName mutant.
    // Kills: localeCompare, comparator-on-displayName.
    const profiles: StoreProfile[] = [
      makeProfile('aaa', 500, 'zebra'),
      makeProfile('bbb', 500, 'Zulu'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    // 'Zulu' (Z=90) < 'zebra' (z=122) by first code-unit → 'bbb' first
    expect(vm.rows[0]!.identityHex).toBe('bbb');
    expect(vm.rows[1]!.identityHex).toBe('aaa');
    expect(vm.rows[0]!.displayName).toBe('Zulu');
    expect(vm.rows[1]!.displayName).toBe('zebra');
  });
});

describe('RL13-tiebreak-identity: equal rating AND equal name → tie-break by identityHex ascending', () => {
  it('RL13-id-01 BITES: three-way tie uses identity as final tiebreak — kills no-identity-tiebreak impl', () => {
    // Kills: an impl that only has a two-level comparator (rating, name) and leaves
    // identity-tied entries in arbitrary/insertion order (non-deterministic).
    const profiles: StoreProfile[] = [
      makeProfile('ccc', 1000, 'Same'),
      makeProfile('aaa', 1000, 'Same'),
      makeProfile('bbb', 1000, 'Same'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows[0]!.identityHex).toBe('aaa');
    expect(vm.rows[1]!.identityHex).toBe('bbb');
    expect(vm.rows[2]!.identityHex).toBe('ccc');
  });
});

describe('RL13-determinism: any input order produces identical output', () => {
  it('RL13-det-01 BITES: reversed input order produces the same rows array — kills in-place-sort impl', () => {
    // Kills: an impl that sorts in-place and the result depends on input order
    // (e.g. an unstable sort that gives different results for equal-key elements
    // in different input orders — the three-level comparator makes this a total order).
    const forward: StoreProfile[] = [
      makeProfile('aaa', 1200, 'Alice'),
      makeProfile('bbb', 1000, 'Bob'),
      makeProfile('ccc', 800, 'Carol'),
    ];
    const reversed: StoreProfile[] = [
      makeProfile('ccc', 800, 'Carol'),
      makeProfile('bbb', 1000, 'Bob'),
      makeProfile('aaa', 1200, 'Alice'),
    ];
    const vmF = buildLeaderboardViewModel(forward, '');
    const vmR = buildLeaderboardViewModel(reversed, '');
    expect(vmF.rows).toEqual(vmR.rows);
  });

  it('RL13-det-02 BITES: fixed permuted input produces identical rows to original — total-order check', () => {
    // Fixed permutation (no RNG): indices [2,0,3,1] applied to a 4-element array.
    // Kills: a comparator that is not a total order (non-transitive), producing
    // different sort results depending on the algorithm's pivot choices.
    const base: StoreProfile[] = [
      makeProfile('aaa', 1100, 'Alice'),
      makeProfile('bbb', 1100, 'Bob'),
      makeProfile('ccc', 900, 'Carol'),
      makeProfile('ddd', 900, 'Dave'),
    ];
    // Fixed permutation [2, 0, 3, 1]:
    const permuted: StoreProfile[] = [base[2]!, base[0]!, base[3]!, base[1]!];
    const vmBase = buildLeaderboardViewModel(base, '');
    const vmPerm = buildLeaderboardViewModel(permuted, '');
    expect(vmPerm.rows).toEqual(vmBase.rows);
  });
});

describe('RL13-emptyname: empty name → displayName is "#" + identityHex.slice(0,8); tiebreak uses raw name', () => {
  it('RL13-empty-01 BITES: empty name shows "#<hex8>" as displayName — kills no-fallback impl', () => {
    // Kills: an impl that passes '' as displayName for empty-name profiles.
    const vm = buildLeaderboardViewModel([makeProfile('deadbeefcafe1234', 1000, '')], '');
    expect(vm.rows[0]!.displayName).toBe('#deadbeef'); // first 8 chars of identityHex
  });

  it('RL13-empty-02 BITES: empty name sorts BEFORE any non-empty name at equal rating (raw-name tiebreak)', () => {
    // The tiebreak uses the RAW empty string '' — not the '#deadbeef' fallback.
    // ''  (code-unit 0 at first char) < 'A' (65) in JS string comparison.
    // Kills: an impl that compares displayName ('#deadbeef') instead of raw name ('')
    // in the comparator — '#' is code-unit 35, which is less than letters, so the
    // sort would still put '#deadbeef' first. But the CORRECT kill is: if the
    // identity-matching player has a short hex prefix that sorts AFTER 'A', e.g.
    // 'aaa...' → '#aaaaaaaa', '#'(35) < 'A'(65) → still first, no difference.
    // Use identity 'zzz...' → '#zzzzzzzz', '#'(35) < 'A'(65) → STILL first.
    // The only way to distinguish is: raw '' < any non-empty name; but '#...' may
    // have '#'(35) which also sorts before letters. To make the test bite:
    // compare displayName-sort vs raw-sort on a name that starts with '!' (33):
    // If tiebreak is on displayName '#aaa...' (35), '!' (33) < '#' (35) → '!' wins.
    // If tiebreak is on raw name '' < '!' → '' wins. Pin this scenario.
    const profiles: StoreProfile[] = [
      makeProfile('aaa00000', 1000, '!'), // name='!' displayName='!'
      makeProfile('bbb00000', 1000, ''), // name='' displayName='#bbb00000'
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    // Raw empty '' < '!' → empty-name profile at index 0
    expect(vm.rows[0]!.identityHex).toBe('bbb00000'); // empty name sorts first (raw)
    expect(vm.rows[1]!.identityHex).toBe('aaa00000'); // '!' sorts after ''
    expect(vm.rows[0]!.displayName).toBe('#bbb00000'); // but displays the fallback
  });
});

describe('RL13-isown: isOwn flag', () => {
  it('RL13-own-01 BITES: exactly the row matching viewer identity has isOwn=true — kills all-false impl', () => {
    // Kills: an impl that never sets isOwn=true (e.g. identity comparison missing).
    const profiles: StoreProfile[] = [
      makeProfile('alice', 1200, 'Alice'),
      makeProfile('bob', 1000, 'Bob'),
      makeProfile('carol', 800, 'Carol'),
    ];
    const vm = buildLeaderboardViewModel(profiles, 'bob');
    const own = vm.rows.filter((r) => r.isOwn);
    expect(own).toHaveLength(1);
    expect(own[0]!.identityHex).toBe('bob');
  });

  it('RL13-own-02 BITES: all non-own rows have isOwn=false — kills all-true impl', () => {
    // Kills: an impl that sets isOwn=true for all rows.
    const profiles: StoreProfile[] = [
      makeProfile('alice', 1200, 'Alice'),
      makeProfile('bob', 1000, 'Bob'),
    ];
    const vm = buildLeaderboardViewModel(profiles, 'alice');
    const notOwn = vm.rows.filter((r) => !r.isOwn);
    expect(notOwn).toHaveLength(1);
    expect(notOwn[0]!.identityHex).toBe('bob');
    expect(notOwn[0]!.isOwn).toBe(false);
  });

  it('RL13-own-03 BITES: viewer identity "" → every row isOwn=false — kills identity-equality-absent impl', () => {
    // Kills: an impl that compares identity against '' and treats first-row as own,
    // or that never initializes isOwn and it defaults to undefined/truthy.
    const profiles: StoreProfile[] = [
      makeProfile('alice', 1200, 'Alice'),
      makeProfile('bob', 1000, 'Bob'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    for (const row of vm.rows) {
      expect(row.isOwn).toBe(false);
    }
  });
});

describe('RL13-empty: empty input → isEmpty=true; non-empty → isEmpty=false', () => {
  it('RL13-isEmpty-01 BITES: empty profiles array → { rows:[], isEmpty:true } — kills hardcoded-false impl', () => {
    // Kills: an impl that always returns isEmpty:false, or that returns rows.length > 0 for [].
    const vm = buildLeaderboardViewModel([], '');
    expect(vm.rows).toHaveLength(0);
    expect(vm.isEmpty).toBe(true);
  });

  it('RL13-isEmpty-02 BITES: non-empty profiles → isEmpty=false — kills hardcoded-true impl', () => {
    // Kills: an impl that always returns isEmpty:true.
    const vm = buildLeaderboardViewModel([makeProfile('aaa', 1000, 'Alice')], '');
    expect(vm.isEmpty).toBe(false);
  });
});

describe('RL13-immutable: input array is not mutated', () => {
  it('RL13-mut-01 BITES: frozen input does not throw; original order preserved — kills in-place-sort impl', () => {
    // Kills: an impl that calls profiles.sort() directly on the input (throws on frozen array).
    const profiles: readonly StoreProfile[] = Object.freeze([
      makeProfile('ccc', 800, 'Carol'),
      makeProfile('aaa', 1200, 'Alice'),
      makeProfile('bbb', 1000, 'Bob'),
    ]);
    // Must not throw (TOTAL model requirement — plan D2).
    expect(() => buildLeaderboardViewModel(profiles, '')).not.toThrow();
    // Original frozen array order must be undisturbed.
    expect(profiles[0]!.identity).toBe('ccc');
    expect(profiles[1]!.identity).toBe('aaa');
    expect(profiles[2]!.identity).toBe('bbb');
    // Result must still be sorted correctly.
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows[0]!.identityHex).toBe('aaa'); // rating 1200
    expect(vm.rows[1]!.identityHex).toBe('bbb'); // rating 1000
    expect(vm.rows[2]!.identityHex).toBe('ccc'); // rating 800
  });
});

describe('RL13-extremes: i32 min/max ratings sort correctly without overflow', () => {
  it('RL13-ext-01 BITES: i32 MAX (2147483647) before MIN (-2147483648) — kills subtraction-overflow impl', () => {
    // Comparator `b.rating - a.rating`: if ratings are treated as 32-bit integers
    // in C, 2147483647 - (-2147483648) overflows. In JS numbers are f64 so this
    // specific case fits (diff = 4294967295 < 2^53). The test pins the CORRECT
    // descending order so any comparator sign inversion is caught.
    // Kills: `a.rating - b.rating` (ascending) or `Math.sign(b-a) overflow` shim.
    const profiles: StoreProfile[] = [
      makeProfile('bbb', -2147483648, 'Min'),
      makeProfile('aaa', 2147483647, 'Max'),
    ];
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows[0]!.identityHex).toBe('aaa'); // MAX rating first (descending)
    expect(vm.rows[0]!.rating).toBe(2147483647);
    expect(vm.rows[1]!.identityHex).toBe('bbb'); // MIN rating second
    expect(vm.rows[1]!.rating).toBe(-2147483648);
  });
});

describe('RL13-passthrough: wins and losses carried unchanged', () => {
  it('RL13-wl-01 BITES: wins and losses from StoreProfile appear on the ViewModel row — kills drop impl', () => {
    // Kills: an impl that constructs LeaderboardRowViewModel without wins/losses.
    const vm = buildLeaderboardViewModel([makeProfile('aaa', 1000, 'Alice', 42, 7)], '');
    expect(vm.rows[0]!.wins).toBe(42);
    expect(vm.rows[0]!.losses).toBe(7);
  });

  it('RL13-wl-02 BITES: zero wins/losses are preserved (not treated as falsy/absent)', () => {
    // Kills: an impl that defaults wins/losses to undefined when the value is 0.
    const vm = buildLeaderboardViewModel([makeProfile('aaa', 1000, 'Alice', 0, 0)], '');
    expect(vm.rows[0]!.wins).toBe(0);
    expect(vm.rows[0]!.losses).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// RL-15 structural tooth: leaderboardModel.ts must NOT import from module_bindings
// or call any reducer/connection — pure subscription model.
// ---------------------------------------------------------------------------

describe('RL15-structural: leaderboardModel.ts source contains no server write paths', () => {
  it('RL15-model-scan BITES: source does not reference module_bindings, reducers, or conn — kills any write-path impl', () => {
    // A leaderboardModel.ts that imports from module_bindings
    // or calls reducers violates ADR-0014 (pure subscription view) and RL-15.
    // Uses .includes() — no dynamic RegExp (eslint ReDoS ban).
    // fileURLToPath: robust against percent-encoding in import.meta.url.
    const modelPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'leaderboardModel.ts',
    );
    let src: string;
    try {
      src = readFileSync(modelPath, 'utf8');
    } catch (err) {
      // File must exist post-impl. Throw so the test is RED (not vacuously-green)
      // until the implementer ships leaderboardModel.ts (m16.5a vacuous-revival-gate
      // precedent: catch { return; } is a vacuous-pass hole).
      throw new Error(
        'leaderboard source could not be read — post-impl the file must exist: ' + String(err),
      );
    }
    const forbidden = [
      'module_bindings',
      '.reducers',
      'reducers.',
      'conn.conn',
      'DbConnection',
      // set_profile_name is the only profile-write reducer the spec acknowledges.
      // Transitive-import indirection is out of scope for this scan,
      // but a direct reference here is a clear RL-15 violation.
      'set_profile_name',
    ];
    for (const needle of forbidden) {
      expect(
        src.includes(needle),
        `leaderboardModel.ts must not contain "${needle}" (RL-15: pure subscription view, no write path)`,
      ).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// sr-4a: top-100 window, the caller's `100+` row, and the one-entry memo.
//
// The memo is module-level and persists across every case in this file, so no case assumes a cold
// memo: each takes its own never-reused version numbers from `freshVersion()`.
// ---------------------------------------------------------------------------

let versionSeq = 1_000_000;
function freshVersion(): number {
  versionSeq += 1;
  return versionSeq;
}

/** An identity hex that sorts ascending with `i` and is longer than 8 chars (the `#<hex8>` slice). */
const idOf = (i: number): string => `i${String(i).padStart(7, '0')}abcd`;

/** `n` profiles with distinct ratings, descending in `i`: profile `i` sits at 1-based position
 *  `i + 1`. Handed back in REVERSED order so no case leans on the input order. */
function ladder(n: number): StoreProfile[] {
  const out: StoreProfile[] = [];
  for (let i = 0; i < n; i++) out.push(makeProfile(idOf(i), 5000 - i, `N${i}`, i, 1));
  return out.reverse();
}

describe('sr-4a constants', () => {
  // kills: K = 99 or 101 in game-core; a numeric own-row marker; a marker not built from K.
  it('game-core K through the real export is 100, and a profile ranked past it gets the string rank "100+" [rb-156.2]', () => {
    expect(leaderboard_top_k()).toBe(100);
    const vm = buildLeaderboardViewModel(ladder(101), idOf(100));
    expect(vm.rows).toHaveLength(101);
    expect(vm.rows[100]?.rank).toBe('100+');
    expect(typeof vm.rows[100]?.rank).toBe('string');
  });
});

describe('sr-4a.1: the model holds the top 100 in the total order, ranks 1-100', () => {
  it('SR4A.1-TOPK BITES: 150 profiles, no own row — exactly the 100 best in order, ranks 1..100, nothing marked, a frozen input untouched', () => {
    const profiles = Object.freeze(ladder(150));
    const vm = buildLeaderboardViewModel(profiles, '');
    expect(vm.rows).toHaveLength(100);
    expect(vm.isEmpty).toBe(false);
    expect(vm.rows.map((r) => r.identityHex)).toEqual(
      Array.from({ length: 100 }, (_, i) => idOf(i)),
    );
    // 1-based, in order, numbers (kills 0-based ranks and a string rank on a plain row).
    expect(vm.rows.map((r) => r.rank)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(vm.rows.some((r) => r.isOwn)).toBe(false);
    expect(vm.rows.some((r) => r.rank === '100+')).toBe(false);
    expect(profiles).toHaveLength(150);
  });

  it('SR4A.1-SMALL BITES: under 100 profiles every profile is listed with ranks 1..n — kills a window that pads or drops', () => {
    const vm = buildLeaderboardViewModel(ladder(3), idOf(1));
    expect(vm.rows.map((r) => [r.identityHex, r.rank, r.isOwn])).toEqual([
      [idOf(0), 1, false],
      [idOf(1), 2, true],
      [idOf(2), 3, false],
    ]);
  });

  it('SR4A.1-BOUNDARY BITES: ties across the 100/101 cut resolve by name, then identity — the cut is on the TOTAL order, and the caller just below gets the extra row', () => {
    // 99 clear leaders (positions 1-99), then three profiles on one rating: by raw name
    // 'Aaa' < 'Same', and the two 'Same' by identity. Order: m (pos 100), a (pos 101), z (pos 102).
    const leaders = ladder(99);
    const tied = [
      makeProfile('z1000000zz', 1000, 'Same'),
      makeProfile('a1000000aa', 1000, 'Same'),
      makeProfile('m1000000mm', 1000, 'Aaa'),
    ];
    const all = [...tied, ...leaders];
    const asA = buildLeaderboardViewModel(all, 'a1000000aa');
    expect(asA.rows).toHaveLength(101);
    expect(asA.rows[99]).toMatchObject({ identityHex: 'm1000000mm', rank: 100, isOwn: false });
    expect(asA.rows[100]).toMatchObject({ identityHex: 'a1000000aa', rank: '100+', isOwn: true });
    const asZ = buildLeaderboardViewModel(all, 'z1000000zz');
    expect(asZ.rows).toHaveLength(101);
    expect(asZ.rows[99]).toMatchObject({ identityHex: 'm1000000mm', rank: 100 });
    expect(asZ.rows[100]).toMatchObject({ identityHex: 'z1000000zz', rank: '100+', isOwn: true });
    // A caller who is the 100th is inside: no extra row.
    const asM = buildLeaderboardViewModel(all, 'm1000000mm');
    expect(asM.rows).toHaveLength(100);
    expect(asM.rows[99]).toMatchObject({ identityHex: 'm1000000mm', rank: 100, isOwn: true });
  });

  it('SR4A.1-NOEXTRA BITES: the extra `100+` row appears exactly when the caller has a profile ranked below 100 — exactly 100 profiles, a caller inside the top 100, no profile, and identity "" add none; 101 profiles with the caller last add one', () => {
    interface Scenario {
      readonly name: string;
      readonly profiles: StoreProfile[];
      readonly identity: string;
      readonly length: number;
      /** How many rows carry isOwn. */
      readonly own: number;
      /** Whether a `100+` row exists. */
      readonly below: boolean;
      /** Rows pinned by index. */
      readonly at: ReadonlyArray<readonly [number, Record<string, unknown>]>;
    }
    const scenarios: readonly Scenario[] = [
      {
        name: 'exactly 100 profiles, caller last',
        profiles: ladder(100),
        identity: idOf(99),
        length: 100,
        own: 1,
        below: false,
        at: [[99, { identityHex: idOf(99), rank: 100, isOwn: true }]],
      },
      {
        name: '101 profiles, caller last',
        profiles: ladder(101),
        identity: idOf(100),
        length: 101,
        own: 1,
        below: true,
        at: [
          [99, { identityHex: idOf(99), rank: 100, isOwn: false }],
          [100, { identityHex: idOf(100), rank: '100+', isOwn: true }],
        ],
      },
      {
        name: 'caller inside the top 100 of 150',
        profiles: ladder(150),
        identity: idOf(36),
        length: 100,
        own: 1,
        below: false,
        at: [[36, { identityHex: idOf(36), rank: 37, isOwn: true }]],
      },
      {
        name: 'caller with no profile',
        profiles: ladder(150),
        identity: idOf(9999),
        length: 100,
        own: 0,
        below: false,
        at: [],
      },
      {
        name: 'identity "" (pre-onReady)',
        profiles: ladder(150),
        identity: '',
        length: 100,
        own: 0,
        below: false,
        at: [],
      },
      {
        name: 'an identity that is no hex at all',
        profiles: ladder(150),
        identity: 'not-a-profile',
        length: 100,
        own: 0,
        below: false,
        at: [],
      },
    ];
    for (const s of scenarios) {
      const vm = buildLeaderboardViewModel(s.profiles, s.identity);
      expect(vm.rows, `${s.name}: row count`).toHaveLength(s.length);
      expect(
        vm.rows.filter((r) => r.isOwn),
        `${s.name}: own rows`,
      ).toHaveLength(s.own);
      expect(
        vm.rows.some((r) => r.rank === '100+'),
        `${s.name}: a 100+ row`,
      ).toBe(s.below);
      for (const [index, match] of s.at) {
        expect(vm.rows[index], `${s.name}: row ${index}`).toMatchObject(match);
      }
    }
  });

  it('SR4A.1-OWNROW BITES: the caller below 100 → one extra row after rank 100, with its own fields, isOwn, and the STRING rank "100+"', () => {
    const profiles = ladder(150).map((p) =>
      p.identity === idOf(119) ? { ...p, name: '', wins: 7, losses: 9 } : p,
    );
    const vm = buildLeaderboardViewModel(profiles, idOf(119));
    expect(vm.rows).toHaveLength(101);
    expect(vm.rows.slice(0, 100).map((r) => r.rank)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
    expect(vm.rows.slice(0, 100).some((r) => r.isOwn)).toBe(false);
    expect(vm.rows[100]).toEqual({
      identityHex: idOf(119),
      displayName: `#${idOf(119).slice(0, 8)}`,
      rating: 5000 - 119,
      wins: 7,
      losses: 9,
      isOwn: true,
      rank: '100+',
    });
    expect(vm.isEmpty).toBe(false);
  });

  it('SR4A.1-TIES BITES: tied ratings still get positional ranks 1,2,3,4 — never a shared rank', () => {
    const vm = buildLeaderboardViewModel(
      [
        makeProfile('t0000000aa', 10, 'Cy'),
        makeProfile('t0000000bb', 5, 'Dee'),
        makeProfile('t0000000cc', 10, 'Al'),
        makeProfile('t0000000dd', 10, 'Bo'),
      ],
      '',
    );
    expect(vm.rows.map((r) => [r.displayName, r.rank])).toEqual([
      ['Al', 1],
      ['Bo', 2],
      ['Cy', 3],
      ['Dee', 4],
    ]);
  });
});

describe('sr-4a.2: the one-entry memo keyed on (profilesVersion, identity)', () => {
  it('SR4A.2-MEMO-HIT BITES: the same (version, identity) returns the IDENTICAL object without reading profiles — a different or empty array changes nothing', () => {
    const v = freshVersion();
    const first = buildLeaderboardViewModel(ladder(120), idOf(110), v);
    const sameInputs = buildLeaderboardViewModel(ladder(120), idOf(110), v);
    expect(sameInputs).toBe(first);
    // Profiles that would sort and window differently are never looked at.
    const changed = buildLeaderboardViewModel(ladder(120).reverse().slice(5), idOf(110), v);
    expect(changed).toBe(first);
    expect(buildLeaderboardViewModel([], idOf(110), v)).toBe(first);
    expect(first.rows).toHaveLength(101);
  });

  it('SR4A.2-MEMO-ZERO BITES: version 0 is a real version — two back-to-back calls with (0, id) return the identical object, kills a falsy `!profilesVersion` check', () => {
    const first = buildLeaderboardViewModel(ladder(4), idOf(1), 0);
    const second = buildLeaderboardViewModel([], idOf(1), 0);
    expect(second).toBe(first);
    expect(first.rows).toHaveLength(4);
  });

  it('SR4A.2-MEMO-NOSORT BITES: a memo hit never sorts (Array.prototype.sort is not called)', () => {
    const v = freshVersion();
    const first = buildLeaderboardViewModel(ladder(120), idOf(3), v);
    const sort = vi.spyOn(Array.prototype, 'sort');
    try {
      const again = buildLeaderboardViewModel(ladder(120), idOf(3), v);
      expect(again).toBe(first);
      expect(sort).not.toHaveBeenCalled();
    } finally {
      sort.mockRestore();
    }
  });

  it('SR4A.2-MEMO-VERSION BITES: a new version rebuilds from the profiles passed — kills a memo that ignores the version', () => {
    const v1 = freshVersion();
    const v2 = freshVersion();
    const a = buildLeaderboardViewModel(ladder(5), idOf(0), v1);
    const more = [...ladder(5), makeProfile('top00000000', 9999, 'Top')];
    const b = buildLeaderboardViewModel(more, idOf(0), v2);
    expect(b).not.toBe(a);
    expect(b.rows).toHaveLength(6);
    expect(b.rows[0]).toMatchObject({ identityHex: 'top00000000', rank: 1 });
    // ONE entry: v2 replaced v1, so going back to v1 builds again (and the new object is correct).
    const c = buildLeaderboardViewModel(ladder(5), idOf(0), v1);
    expect(c).not.toBe(a);
    expect(c).toEqual(a);
  });

  it('SR4A.2-MEMO-IDENTITY BITES: the same version with a new identity rebuilds — kills a memo keyed only on the version, and one keyed only on the identity', () => {
    const v = freshVersion();
    const profiles = ladder(120);
    const asTop = buildLeaderboardViewModel(profiles, idOf(0), v);
    expect(asTop.rows[0]?.isOwn).toBe(true);
    expect(asTop.rows).toHaveLength(100);
    const asLow = buildLeaderboardViewModel(profiles, idOf(115), v);
    expect(asLow).not.toBe(asTop);
    expect(asLow.rows[0]?.isOwn).toBe(false);
    expect(asLow.rows).toHaveLength(101);
    expect(asLow.rows[100]).toMatchObject({ identityHex: idOf(115), rank: '100+', isOwn: true });
    // Same identity under a new version, with different profiles, also rebuilds.
    const v2 = freshVersion();
    const rebuilt = buildLeaderboardViewModel(ladder(3), idOf(115), v2);
    expect(rebuilt).not.toBe(asLow);
    expect(rebuilt.rows).toHaveLength(3);
  });

  it('SR4A.2-MEMO-VERSIONLESS BITES: a call without a version always builds fresh and neither reads nor replaces the memo', () => {
    const v = freshVersion();
    const kept = buildLeaderboardViewModel(ladder(4), idOf(1), v);
    const plainA = buildLeaderboardViewModel(ladder(4), idOf(1));
    const plainB = buildLeaderboardViewModel(ladder(4), idOf(1));
    expect(plainA).not.toBe(kept);
    expect(plainB).not.toBe(plainA);
    expect(plainA).toEqual(kept);
    // A versionless call over DIFFERENT profiles/identity does not clobber the entry...
    const other = buildLeaderboardViewModel([makeProfile('zzz00000000', 1, 'Zed')], 'zzz00000000');
    expect(other.rows).toHaveLength(1);
    // ...so the pair still hits, and still ignores the profiles it is handed.
    expect(buildLeaderboardViewModel([], idOf(1), v)).toBe(kept);
  });

  it('SR4A.2-MEMO-EQUIV BITES: a versioned build is deep-equal to the versionless build of the same inputs', () => {
    const profiles = ladder(130);
    const versioned = buildLeaderboardViewModel(profiles, idOf(125), freshVersion());
    expect(versioned).toEqual(buildLeaderboardViewModel(profiles, idOf(125)));
  });
});

// ---------------------------------------------------------------------------
// The board ranks by game-core's ladder order and K, through the real client-wasm pkg.
// ---------------------------------------------------------------------------

/** A string made of the code point `lead` followed by "x". */
const textLedBy = (lead: number): string => `${String.fromCodePoint(lead)}x`;

describe("the board follows game-core's ladder order and K", () => {
  // kills: names compared by code point or UTF-8 bytes (both put U+FF21 first); the identity
  // standing in for the name, ascending or descending; the input order leaking through.
  it('at one rating, "zz" ranks first, then a name led by U+1D400, then one led by U+FF21 [rb-156.2]', () => {
    const vm = buildLeaderboardViewModel(
      [
        makeProfile('aaa', 900, textLedBy(0xff21)),
        makeProfile('mmm', 900, 'zz'),
        makeProfile('zzz', 900, textLedBy(0x1d400)),
      ],
      '',
    );
    expect(vm.rows.map((r) => r.identityHex)).toEqual(['mmm', 'zzz', 'aaa']);
    expect(vm.rows.map((r) => r.rank)).toEqual([1, 2, 3]);
  });

  // kills: identities compared by code point or UTF-8 bytes; identity descending.
  it('at one rating and name, identities rank by UTF-16 code units: plain hex, then one led by U+1D400, then one led by U+FF21 [rb-156.2]', () => {
    const fullwidthId = textLedBy(0xff21);
    const supplementaryId = textLedBy(0x1d400);
    const vm = buildLeaderboardViewModel(
      [
        makeProfile(fullwidthId, 5, 'Same'),
        makeProfile('00ab', 5, 'Same'),
        makeProfile(supplementaryId, 5, 'Same'),
        makeProfile('00aa', 5, 'Same'),
      ],
      '',
    );
    expect(vm.rows.map((r) => r.identityHex)).toEqual([
      '00aa',
      '00ab',
      supplementaryId,
      fullwidthId,
    ]);
  });

  // kills: a rating compare by i32 subtraction in the ranking rule.
  it('the i32 extremes rank MAX, 1, -1, MIN [rb-156.2]', () => {
    const vm = buildLeaderboardViewModel(
      [
        makeProfile('p-min', -2147483648, 'a'),
        makeProfile('p-neg', -1, 'a'),
        makeProfile('p-max', 2147483647, 'a'),
        makeProfile('p-one', 1, 'a'),
      ],
      '',
    );
    expect(vm.rows.map((r) => r.identityHex)).toEqual(['p-max', 'p-one', 'p-neg', 'p-min']);
  });

  // kills: a window that is not game-core's K; ranks not 1..K.
  it('150 profiles and no caller give exactly game-core K ranked rows, ranks 1..K [rb-156.2]', () => {
    const k = leaderboard_top_k();
    const vm = buildLeaderboardViewModel(ladder(150), '');
    expect(vm.rows).toHaveLength(k);
    expect(vm.rows).toHaveLength(100);
    expect(vm.rows.map((r) => r.rank)).toEqual(Array.from({ length: k }, (_, i) => i + 1));
    expect(vm.rows.map((r) => r.identityHex)).toEqual(Array.from({ length: k }, (_, i) => idOf(i)));
  });

  // kills: the caller past K dropped, ranked numerically, or marked with something other than "100+".
  it('a caller past game-core K among 150 profiles is appended once, marked "100+" [rb-156.2]', () => {
    const k = leaderboard_top_k();
    const vm = buildLeaderboardViewModel(ladder(150), idOf(120));
    expect(vm.rows).toHaveLength(k + 1);
    expect(vm.rows.filter((r) => r.isOwn)).toHaveLength(1);
    expect(vm.rows[k]).toMatchObject({ identityHex: idOf(120), rank: '100+', isOwn: true });
  });

  // kills: an extra row added for a caller already inside the top K.
  it('a caller inside game-core K among 150 profiles adds no extra row [rb-156.2]', () => {
    const k = leaderboard_top_k();
    const vm = buildLeaderboardViewModel(ladder(150), idOf(k - 1));
    expect(vm.rows).toHaveLength(k);
    expect(vm.rows[k - 1]).toMatchObject({ identityHex: idOf(k - 1), rank: k, isOwn: true });
    expect(vm.rows.some((r) => r.rank === '100+')).toBe(false);
  });
});
