// zone-map.mjs: reads the zone map and NPC data, decides open tiles and the region, and checks
// a planned path and the page's wasm map against that data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildZone,
  loadZone,
  parseNpcs,
  parseZoneMaps,
  pathProblems,
  pathTiles,
  wasmMapProblems,
} from './zone-map.mjs';

const ZONE_MAPS_RON = readFileSync(
  new URL('../../game-core/content/zone_maps/000-core.ron', import.meta.url),
  'utf8',
);
const NPCS_RON = readFileSync(
  new URL('../../game-core/content/npcs/000-core.ron', import.meta.url),
  'utf8',
);

const byYX = (a, b) => a.y - b.y || a.x - b.x;

const SAMPLE_ZONES = `// Registry header with a stray "rows: [" and (from: (x: 9, y: 9)) in a comment.
[
    (
        zone_id: 7,
        // rows: ["XXXX"] is a comment, not data
        rows: [
            "#..#",
            "#~=#", // a trailing comment
        ],
        warps: [
            // (from: (x: 0, y: 0), to_zone: 1, to_tile: (x: 0, y: 0)),
            (from: (x: 1, y: 1), to_zone: 3, to_tile: (x: 5, y: 6)),
        ],
    ),
    (
        zone_id: 8,
        rows: ["..", ".:"],
        warps: [],
    ),
]
`;

const SAMPLE_NPCS = `[
    (
        id: 1,
        npc_id: "walker_a",
        zone_id: 4,
        spawn_x: 3,
        spawn_y: 2,
        home_x: 5,
        home_y: 2,
        wander_radius: 2,
        dialogue_tree_id: "x",
        sprite_id: 10,
    ),
    // npc_id: "ghost", zone_id: 9, spawn_x: 0, spawn_y: 0 is a comment
    (
        id: 2,
        npc_id: "shop",
        zone_id: 4,
        spawn_x: 1,
        spawn_y: 1,
        home_x: 1,
        home_y: 1,
        wander_radius: 0,
        dialogue_tree_id: "y",
        sprite_id: 10,
        interaction: Shop(1),
    ),
]
`;

test('wr261204-y4.7: parseZoneMaps reads zone ids, rows and warp sources and ignores comments', () => {
  assert.deepEqual(parseZoneMaps(SAMPLE_ZONES), [
    { zoneId: 7, rows: ['#..#', '#~=#'], warps: [{ x: 1, y: 1 }] },
    { zoneId: 8, rows: ['..', '.:'], warps: [] },
  ]);
});

test('wr261204-y4.7: parseZoneMaps refuses a zone whose rows differ in length', () => {
  const ragged = '[ ( zone_id: 2, rows: [ "###", "##" ], warps: [] ), ]';
  assert.throws(() => parseZoneMaps(ragged));
  // Positive control: the same zone with even rows parses.
  assert.equal(parseZoneMaps('[ ( zone_id: 2, rows: [ "###", "#.#" ], warps: [] ), ]').length, 1);
});

test('wr261204-y4.7: parseZoneMaps reads the repo zone maps', () => {
  const zones = parseZoneMaps(ZONE_MAPS_RON);
  assert.deepEqual(
    zones.map((z) => z.zoneId),
    [0, 1],
  );
  const z1 = zones.find((z) => z.zoneId === 1);
  assert.equal(z1.rows.length, 20);
  for (const row of z1.rows) assert.equal(row.length, 32);
  assert.deepEqual(z1.warps, [{ x: 1, y: 5 }]);
  assert.equal(z1.rows[7][22], ':');
  assert.equal(z1.rows[7][21], '.');
  const z0 = zones.find((z) => z.zoneId === 0);
  assert.equal(z0.rows.length, 20);
  assert.equal(z0.rows[0].length, 28);
});

test('wr261204-y4.7: parseNpcs gives each NPC its zone and distinct spawn and home tiles', () => {
  const npcs = parseNpcs(SAMPLE_NPCS);
  assert.deepEqual(
    npcs.map((n) => ({ ...n, tiles: [...n.tiles].sort(byYX) })),
    [
      {
        npcId: 'walker_a',
        zoneId: 4,
        tiles: [
          { x: 3, y: 2 },
          { x: 5, y: 2 },
        ],
      },
      { npcId: 'shop', zoneId: 4, tiles: [{ x: 1, y: 1 }] },
    ],
  );
});

test('wr261204-y4.7: parseNpcs reads the repo NPCs', () => {
  const npcs = parseNpcs(NPCS_RON);
  assert.deepEqual(npcs, [
    { npcId: 'elder_oak', zoneId: 0, tiles: [{ x: 5, y: 5 }] },
    { npcId: 'tideglass_shopkeeper', zoneId: 1, tiles: [{ x: 8, y: 1 }] },
  ]);
});

// A small map: a warp at (6, 1), the watcher at (8, 1), an NPC at (4, 2).
const SMALL = {
  zoneId: 9,
  rows: ['##########', '#.=~:..#.#', '#........#', '#wW^T*...#', '##########'],
  warps: [{ x: 6, y: 1 }],
};
const SMALL_NPC = [{ x: 4, y: 2 }];
const SMALL_OPTS = (anchor) => ({ watcher: { x: 8, y: 1 }, anchor });

test('wr261204-y4.7: buildZone reports its id, size and anchor', () => {
  const zone = buildZone(SMALL, SMALL_NPC, SMALL_OPTS({ x: 1, y: 2 }));
  assert.equal(zone.zoneId, 9);
  assert.equal(zone.width, 10);
  assert.equal(zone.height, 5);
  assert.deepEqual(zone.anchor, { x: 1, y: 2 });
});

test('wr261204-y4.7: walkable is floor, tall grass, path, sand or shallow water, and false outside the grid', () => {
  const zone = buildZone(SMALL, SMALL_NPC, SMALL_OPTS({ x: 1, y: 2 }));
  for (const [x, y] of [
    [1, 1],
    [2, 1],
    [3, 1],
    [4, 1],
    [6, 1],
    [8, 1],
    [4, 2],
    [1, 3], // shallow water
  ]) {
    assert.equal(zone.walkable(x, y), true, `(${x}, ${y}) should be walkable`);
  }
  for (const [x, y] of [
    [7, 1],
    [2, 3],
    [3, 3],
    [4, 3],
    [5, 3],
    [0, 0],
    [-1, 1],
    [10, 1],
    [1, 5],
    [1, -1],
  ]) {
    assert.equal(zone.walkable(x, y), false, `(${x}, ${y}) should not be walkable`);
  }
});

test('wr261204-y4.7: open excludes grass, sand, warps, the watcher, NPC tiles and their 4-neighbours only', () => {
  const zone = buildZone(SMALL, SMALL_NPC, SMALL_OPTS({ x: 1, y: 2 }));
  const open = [
    [1, 1],
    [2, 1],
    [5, 1], // diagonal to the NPC: still open
    [1, 2],
    [2, 2],
    [6, 2],
    [7, 2],
    [8, 2],
    [6, 3],
    [7, 3],
    [8, 3],
  ];
  const closed = [
    [3, 1], // tall grass
    [4, 1], // sand
    [6, 1], // warp
    [7, 1], // wall
    [8, 1], // watcher
    [3, 2], // next to the NPC
    [4, 2], // the NPC
    [5, 2], // next to the NPC
    [-1, 2],
    [10, 2],
  ];
  for (const [x, y] of open) assert.equal(zone.open(x, y), true, `(${x}, ${y}) should be open`);
  for (const [x, y] of closed)
    assert.equal(zone.open(x, y), false, `(${x}, ${y}) should not be open`);
});

test('wr261204-y4.7: the region is the open tiles 4-connected to the anchor', () => {
  const left = buildZone(SMALL, SMALL_NPC, SMALL_OPTS({ x: 1, y: 2 }));
  for (const [x, y] of [
    [1, 1],
    [2, 1],
    [1, 2],
    [2, 2],
  ]) {
    assert.equal(left.inRegion(x, y), true, `(${x}, ${y}) in the left region`);
  }
  for (const [x, y] of [
    [5, 1],
    [6, 2],
    [8, 3],
    [3, 1],
  ]) {
    assert.equal(left.inRegion(x, y), false, `(${x}, ${y}) not in the left region`);
  }
  const right = buildZone(SMALL, SMALL_NPC, SMALL_OPTS({ x: 7, y: 3 }));
  for (const [x, y] of [
    [6, 2],
    [7, 2],
    [8, 2],
    [6, 3],
    [8, 3],
  ]) {
    assert.equal(right.inRegion(x, y), true, `(${x}, ${y}) in the right region`);
  }
  for (const [x, y] of [
    [1, 2],
    [5, 1],
  ]) {
    assert.equal(right.inRegion(x, y), false, `(${x}, ${y}) not in the right region`);
  }
});

test('wr261204-y4.7: buildZone refuses an anchor that is not open', () => {
  for (const anchor of [
    { x: 3, y: 1 },
    { x: 4, y: 2 },
    { x: 6, y: 1 },
    { x: 8, y: 1 },
    { x: 0, y: 0 },
  ]) {
    assert.throws(
      () => buildZone(SMALL, SMALL_NPC, SMALL_OPTS(anchor)),
      undefined,
      JSON.stringify(anchor),
    );
  }
});

const ZONE1 = () => loadZone(1, { watcher: { x: 2, y: 5 }, anchor: { x: 10, y: 7 } });

test('wr261204-y4.7: loadZone(1) reads the real map: row 7, the warp, the watcher, the shopkeeper, grass', () => {
  const zone = ZONE1();
  assert.equal(zone.zoneId, 1);
  assert.equal(zone.width, 32);
  assert.equal(zone.height, 20);
  assert.deepEqual(zone.anchor, { x: 10, y: 7 });
  assert.equal(zone.inRegion(10, 7), true);
  for (let x = 1; x <= 21; x++) {
    assert.equal(zone.open(x, 7), true, `(${x}, 7) should be open`);
    assert.equal(zone.inRegion(x, 7), true, `(${x}, 7) should be in the region`);
  }
  assert.equal(zone.open(22, 7), false, '(22, 7) is sand');
  assert.equal(zone.walkable(22, 7), true, 'sand is walkable');
  assert.equal(zone.open(1, 5), false, '(1, 5) is the warp');
  assert.equal(zone.open(2, 5), false, '(2, 5) is the watcher');
  assert.equal(zone.open(8, 1), false, '(8, 1) is the shopkeeper');
  assert.equal(zone.open(7, 1), false, '(7, 1) is next to the shopkeeper');
  assert.equal(zone.open(2, 2), false, '(2, 2) is tall grass');
  assert.equal(zone.walkable(2, 2), true);
  assert.equal(zone.walkable(0, 7), false);
  // Reached round the shopkeeper's post through column 6.
  assert.equal(zone.inRegion(1, 1), true);
  // An open pocket walled off by grass, a bush and trees: open, not in the region.
  assert.equal(zone.open(29, 3), true);
  assert.equal(zone.inRegion(29, 3), false);
});

test('wr261204-y4.7: pathTiles lists the start and every tile of every leg', () => {
  assert.deepEqual(
    pathTiles({
      start: { x: 2, y: 2 },
      legs: [
        { dir: 'East', steps: 3 },
        { dir: 'North', steps: 1 },
        { dir: 'West', steps: 1 },
        { dir: 'South', steps: 2 },
      ],
      bump: false,
    }),
    [
      { x: 2, y: 2 },
      { x: 3, y: 2 },
      { x: 4, y: 2 },
      { x: 5, y: 2 },
      { x: 5, y: 1 },
      { x: 4, y: 1 },
      { x: 4, y: 2 },
      { x: 4, y: 3 },
    ],
  );
});

const path = (sx, sy, legs, bump = false) => ({
  start: { x: sx, y: sy },
  legs: legs.map(([dir, steps]) => ({ dir, steps })),
  bump,
});

test('wr261204-y4.7: pathProblems keeps two open tiles beyond the end, and sand is not open', () => {
  const zone = ZONE1();
  assert.deepEqual(pathProblems(zone, path(10, 7, [['East', 9]])), []);
  assert.deepEqual(
    pathProblems(
      zone,
      path(10, 7, [
        ['East', 7],
        ['North', 3],
      ]),
    ),
    [],
  );
  // End (20, 7): (21, 7) open, (22, 7) sand.
  assert.ok(pathProblems(zone, path(10, 7, [['East', 10]])).length > 0);
  // End (21, 7): (22, 7) sand.
  assert.ok(pathProblems(zone, path(10, 7, [['East', 11]])).length > 0);
});

test('wr261204-y4.7: pathProblems refuses a tile outside the region', () => {
  const zone = ZONE1();
  // (10, 6) is tall grass.
  assert.ok(pathProblems(zone, path(10, 7, [['North', 1]])).length > 0);
  // (1, 5) is the warp.
  assert.ok(pathProblems(zone, path(1, 7, [['North', 2]])).length > 0);
});

test('wr261204-y4.7: pathProblems keeps one open tile beyond every corner along the incoming leg', () => {
  const zone = ZONE1();
  // 90 degrees at (1, 7): (0, 7) is a wall; the rest of the path is fit.
  assert.ok(
    pathProblems(
      zone,
      path(4, 7, [
        ['West', 3],
        ['South', 1],
      ]),
    ).length > 0,
  );
  // 180 degrees at (20, 7): (21, 7) open beyond it.
  assert.deepEqual(
    pathProblems(
      zone,
      path(17, 7, [
        ['East', 3],
        ['West', 2],
      ]),
    ),
    [],
  );
  // 180 degrees at (21, 7): (22, 7) is sand.
  assert.ok(
    pathProblems(
      zone,
      path(18, 7, [
        ['East', 3],
        ['West', 2],
      ]),
    ).length > 0,
  );
});

test('wr261204-y4.7: pathProblems refuses empty legs, bad step counts and two legs in one direction', () => {
  const zone = ZONE1();
  assert.deepEqual(pathProblems(zone, path(10, 7, [['East', 4]])), []);
  assert.ok(pathProblems(zone, path(10, 7, [])).length > 0);
  assert.ok(pathProblems(zone, path(10, 7, [['East', 0]])).length > 0);
  assert.ok(pathProblems(zone, path(10, 7, [['East', 1.5]])).length > 0);
  assert.ok(
    pathProblems(
      zone,
      path(10, 7, [
        ['East', 2],
        ['East', 2],
      ]),
    ).length > 0,
  );
});

test('wr261204-y4.7: a bump ends before a tile that is not walkable', () => {
  const zone = ZONE1();
  // End (1, 7), wall beyond.
  assert.deepEqual(pathProblems(zone, path(4, 7, [['West', 3]], true)), []);
  // The same path as a held walk has no open tiles beyond its end.
  assert.ok(pathProblems(zone, path(4, 7, [['West', 3]], false)).length > 0);
  // Floor beyond: not a bump.
  assert.ok(pathProblems(zone, path(10, 7, [['East', 5]], true)).length > 0);
  // Sand beyond is walkable: not a bump either.
  assert.ok(pathProblems(zone, path(15, 7, [['East', 6]], true)).length > 0);
});

const TERRAIN = {
  '.': 'Floor',
  '#': 'Wall',
  '~': 'TallGrass',
  '=': 'Path',
  ':': 'Sand',
  w: 'ShallowWater',
  W: 'DeepWater',
  '^': 'Rock',
  T: 'Tree',
  '*': 'Bush',
};
// game-core's class table (types.rs `class_row`): glyph and walkable.
const WALKABLE_TABLE = [
  ['.', true],
  ['~', true],
  ['=', true],
  [':', true],
  ['w', true],
  ['#', false],
  ['W', false],
  ['^', false],
  ['T', false],
  ['*', false],
];
const WALKABLE = new Set(WALKABLE_TABLE.filter(([, walkable]) => walkable).map(([g]) => g));

function rawMapOf(zoneMap, withTerrain = true) {
  const glyphs = zoneMap.rows.join('').split('');
  const raw = {
    zone_id: zoneMap.zoneId,
    width: zoneMap.rows[0].length,
    height: zoneMap.rows.length,
    walkable: glyphs.map((g) => WALKABLE.has(g)),
    grass: glyphs.map((g) => g === '~'),
  };
  if (withTerrain) raw.terrain = glyphs.map((g) => TERRAIN[g]);
  return raw;
}

test('wr261204-y4.7: wasmMapProblems is empty when the page map agrees with the rows, terrain or not', () => {
  const z1 = parseZoneMaps(ZONE_MAPS_RON).find((z) => z.zoneId === 1);
  assert.deepEqual(wasmMapProblems(z1, rawMapOf(z1)), []);
  assert.deepEqual(wasmMapProblems(z1, rawMapOf(z1, false)), []);
  assert.deepEqual(wasmMapProblems(SMALL, rawMapOf(SMALL)), []);
});

// One row holding each of the ten glyphs once, in WALKABLE_TABLE order.
const TABLE_ROW = { zoneId: 5, rows: [WALKABLE_TABLE.map(([g]) => g).join('')], warps: [] };

test('wr261204-y4.7: buildZone walkable follows the ten-glyph table, shallow water walkable', () => {
  const zone = buildZone(TABLE_ROW, [], { watcher: { x: 2, y: 0 }, anchor: { x: 0, y: 0 } });
  for (const [x, [g, walkable]] of WALKABLE_TABLE.entries()) {
    assert.equal(zone.walkable(x, 0), walkable, `'${g}' at (${x}, 0)`);
  }
});

test('wr261204-y4.7: wasmMapProblems accepts the ten-glyph table and names a non-walkable shallow water tile', () => {
  assert.deepEqual(wasmMapProblems(TABLE_ROW, rawMapOf(TABLE_ROW)), []);
  const wx = WALKABLE_TABLE.findIndex(([g]) => g === 'w');
  const raw = rawMapOf(TABLE_ROW);
  raw.walkable[wx] = false;
  const problems = wasmMapProblems(TABLE_ROW, raw);
  assert.equal(problems.length, 1, problems.join('; '));
  assert.ok(problems[0].includes(`(${wx}, 0)`), problems[0]);
});

test('wr261204-y4.7: wasmMapProblems names a disagreement in id, size, walkability, grass or terrain', () => {
  const z1 = parseZoneMaps(ZONE_MAPS_RON).find((z) => z.zoneId === 1);
  const idx = 7 * 32 + 22; // (22, 7), sand
  const cases = {
    zone: (r) => {
      r.zone_id = 0;
    },
    width: (r) => {
      r.width = 31;
    },
    height: (r) => {
      r.height = 21;
    },
    walkable: (r) => {
      r.walkable[idx] = false;
    },
    grass: (r) => {
      r.grass[idx] = true;
    },
    terrain: (r) => {
      r.terrain[idx] = 'Floor';
    },
    blockedWalkable: (r) => {
      r.walkable[0] = true;
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const raw = rawMapOf(z1);
    mutate(raw);
    assert.ok(wasmMapProblems(z1, raw).length > 0, `${name}: the disagreement was not reported`);
  }
});
