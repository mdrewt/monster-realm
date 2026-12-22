// The zone map as the overnight experiment's path generator reads it (docs/net-experiment.md,
// "Paths"): the content files' own rows, warps and NPC tiles, which tiles a rig path may use,
// and whether a path is fit to walk.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CONTENT_DIR = resolve(import.meta.dirname, '..', '..', 'game-core', 'content');

/** The tile one step on in each direction. */
export const STEP = Object.freeze({
  North: Object.freeze({ x: 0, y: -1 }),
  South: Object.freeze({ x: 0, y: 1 }),
  East: Object.freeze({ x: 1, y: 0 }),
  West: Object.freeze({ x: -1, y: 0 }),
});
export const DIRS = Object.freeze(Object.keys(STEP));

/** game-core's `TileKind::from_char`, by wire name. */
const TERRAIN_OF_GLYPH = {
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
/** Where the rig walks: zone 1, the watcher's tile and the tile the walk paths grow from. */
export const RIG = Object.freeze({
  zoneId: 1,
  watcher: Object.freeze({ x: 2, y: 5 }),
  anchor: Object.freeze({ x: 10, y: 7 }),
});
/** The map glyphs a character can stand on. */
export const WALKABLE_GLYPHS = '.~=:w';
const OPEN_GLYPHS = '.=';

const withoutComments = (ron) => ron.replace(/\/\/[^\n]*/g, '');

/** Every zone of `zone_maps/*.ron`: its id, tile rows and the warps' source tiles. */
export function parseZoneMaps(ronText) {
  const text = withoutComments(ronText);
  const starts = [...text.matchAll(/zone_id:\s*(\d+)/g)];
  return starts.map((m, i) => {
    const body = text.slice(m.index, starts[i + 1]?.index ?? text.length);
    const rowsBlock = /rows:\s*\[([^\]]*)\]/.exec(body);
    const rows =
      rowsBlock === null ? [] : [...rowsBlock[1].matchAll(/"([^"]*)"/g)].map((r) => r[1]);
    const zoneId = Number(m[1]);
    if (rows.some((r) => r.length !== rows[0].length)) {
      throw new Error(`zone ${zoneId}: its rows differ in length`);
    }
    const warps = [...body.matchAll(/from:\s*\(\s*x:\s*(\d+)\s*,\s*y:\s*(\d+)\s*\)/g)].map((w) => ({
      x: Number(w[1]),
      y: Number(w[2]),
    }));
    return { zoneId, rows, warps };
  });
}

/** Every NPC of `npcs/*.ron` with the distinct tiles it spawns on and is at home on. */
export function parseNpcs(ronText) {
  const text = withoutComments(ronText);
  const starts = [...text.matchAll(/npc_id:\s*"([^"]*)"/g)];
  return starts.map((m, i) => {
    const body = text.slice(m.index, starts[i + 1]?.index ?? text.length);
    const field = (name, re) => {
      const found = re.exec(body);
      if (found === null) throw new Error(`npc ${m[1]}: no ${name}`);
      return Number(found[1]);
    };
    const tiles = [
      { x: field('spawn_x', /\bspawn_x:\s*(\d+)/), y: field('spawn_y', /\bspawn_y:\s*(\d+)/) },
    ];
    const home = {
      x: field('home_x', /\bhome_x:\s*(\d+)/),
      y: field('home_y', /\bhome_y:\s*(\d+)/),
    };
    if (home.x !== tiles[0].x || home.y !== tiles[0].y) tiles.push(home);
    return { npcId: m[1], zoneId: field('zone_id', /\bzone_id:\s*(\d+)/), tiles };
  });
}

const keyOf = (x, y) => `${x},${y}`;

/**
 * A zone as a rig path sees it. `open`: floor or path, not a warp, not the watcher's tile, not
 * an NPC's tile and not next to one. `inRegion`: open and joined to the anchor by open tiles.
 */
export function buildZone(zoneMap, npcTiles, { watcher, anchor }) {
  const { zoneId, rows } = zoneMap;
  const height = rows.length;
  const width = rows[0]?.length ?? 0;
  const glyph = (x, y) => (Number.isInteger(x) && Number.isInteger(y) ? rows[y]?.[x] : undefined);
  const closed = new Set([keyOf(watcher.x, watcher.y)]);
  for (const w of zoneMap.warps) closed.add(keyOf(w.x, w.y));
  for (const t of npcTiles) {
    closed.add(keyOf(t.x, t.y));
    for (const d of DIRS) closed.add(keyOf(t.x + STEP[d].x, t.y + STEP[d].y));
  }
  const walkable = (x, y) => {
    const g = glyph(x, y);
    return g !== undefined && WALKABLE_GLYPHS.includes(g);
  };
  const open = (x, y) => {
    const g = glyph(x, y);
    return g !== undefined && OPEN_GLYPHS.includes(g) && !closed.has(keyOf(x, y));
  };
  if (!open(anchor.x, anchor.y)) {
    throw new Error(`zone ${zoneId}: the anchor (${anchor.x}, ${anchor.y}) is not an open tile`);
  }
  const region = new Set([keyOf(anchor.x, anchor.y)]);
  const frontier = [anchor];
  while (frontier.length > 0) {
    const at = frontier.pop();
    for (const d of DIRS) {
      const x = at.x + STEP[d].x;
      const y = at.y + STEP[d].y;
      if (open(x, y) && !region.has(keyOf(x, y))) {
        region.add(keyOf(x, y));
        frontier.push({ x, y });
      }
    }
  }
  return {
    zoneId,
    width,
    height,
    rows,
    anchor: { x: anchor.x, y: anchor.y },
    walkable,
    open,
    inRegion: (x, y) => region.has(keyOf(x, y)),
  };
}

const readContent = (dir) => readFileSync(resolve(CONTENT_DIR, dir, '000-core.ron'), 'utf8');

/** The zone map entry of `zoneId` in the repository's content. */
export function loadZoneMap(zoneId) {
  const zoneMap = parseZoneMaps(readContent('zone_maps')).find((z) => z.zoneId === zoneId);
  if (zoneMap === undefined) throw new Error(`no zone ${zoneId} in the zone maps`);
  return zoneMap;
}

/** `buildZone` on the repository's content. */
export function loadZone(zoneId, { watcher, anchor }) {
  const npcTiles = parseNpcs(readContent('npcs'))
    .filter((n) => n.zoneId === zoneId)
    .flatMap((n) => n.tiles);
  return buildZone(loadZoneMap(zoneId), npcTiles, { watcher, anchor });
}

/** A path's tiles, its start included. */
export function pathTiles(path) {
  const tiles = [{ x: path.start.x, y: path.start.y }];
  for (const leg of path.legs) {
    for (let i = 0; i < leg.steps; i += 1) {
      const last = tiles[tiles.length - 1];
      tiles.push({ x: last.x + STEP[leg.dir].x, y: last.y + STEP[leg.dir].y });
    }
  }
  return tiles;
}

/**
 * The first step of a shortest route over a zone's open tiles from `from` to `to` (which may
 * itself be closed: a door), or null when already there.
 */
export function firstStep(zone, from, to) {
  if (from.x === to.x && from.y === to.y) return null;
  const ok = (x, y) => zone.open(x, y) || (x === to.x && y === to.y);
  const seen = new Set([`${from.x},${from.y}`]);
  let frontier = [{ at: from, first: null }];
  while (frontier.length > 0) {
    const next = [];
    for (const f of frontier) {
      for (const dir of DIRS) {
        const at = { x: f.at.x + STEP[dir].x, y: f.at.y + STEP[dir].y };
        const key = `${at.x},${at.y}`;
        if (seen.has(key) || !ok(at.x, at.y)) continue;
        seen.add(key);
        const first = f.first ?? dir;
        if (at.x === to.x && at.y === to.y) return first;
        next.push({ at, first });
      }
    }
    frontier = next;
  }
  throw new Error(`no open route from (${from.x}, ${from.y}) to (${to.x}, ${to.y})`);
}

/** Why a path is not fit to walk; empty when it is. */
export function pathProblems(zone, path) {
  const problems = [];
  const legs = path.legs ?? [];
  if (legs.length === 0) return ['a path has at least one leg'];
  for (const [i, leg] of legs.entries()) {
    if (!(leg.dir in STEP)) problems.push(`leg ${i}: unknown direction ${String(leg.dir)}`);
    if (!(Number.isInteger(leg.steps) && leg.steps >= 1)) {
      problems.push(`leg ${i}: steps must be an integer of 1 or more`);
    }
    if (i > 0 && legs[i - 1].dir === leg.dir) {
      problems.push(`leg ${i}: the same direction as the leg before it`);
    }
  }
  if (problems.length > 0) return problems;
  for (const t of pathTiles(path)) {
    if (!zone.inRegion(t.x, t.y)) problems.push(`(${t.x}, ${t.y}) is not in the open region`);
  }
  let at = { x: path.start.x, y: path.start.y };
  for (const [i, leg] of legs.entries()) {
    const d = STEP[leg.dir];
    at = { x: at.x + d.x * leg.steps, y: at.y + d.y * leg.steps };
    const beyond = (n) => ({ x: at.x + d.x * n, y: at.y + d.y * n });
    const last = i === legs.length - 1;
    if (!last) {
      const b = beyond(1);
      if (!zone.open(b.x, b.y)) {
        problems.push(`corner (${at.x}, ${at.y}): (${b.x}, ${b.y}) beyond it is not open`);
      }
    } else if (path.bump) {
      const b = beyond(1);
      if (zone.walkable(b.x, b.y)) {
        problems.push(`a bump ends against a blocking tile, and (${b.x}, ${b.y}) can be walked on`);
      }
    } else {
      for (const n of [1, 2]) {
        const b = beyond(n);
        if (!zone.open(b.x, b.y)) {
          problems.push(`end (${at.x}, ${at.y}): (${b.x}, ${b.y}) beyond it is not open`);
        }
      }
    }
  }
  return problems;
}

/** How the page's wasm map (`__game().map`) differs from the content rows; empty when it does not. */
export function wasmMapProblems(zoneMap, rawMap) {
  const { rows } = zoneMap;
  const height = rows.length;
  const width = rows[0]?.length ?? 0;
  const problems = [];
  if (rawMap.zone_id !== zoneMap.zoneId) {
    problems.push(`zone id ${rawMap.zone_id}, the content has ${zoneMap.zoneId}`);
  }
  if (rawMap.width !== width || rawMap.height !== height) {
    problems.push(`size ${rawMap.width}x${rawMap.height}, the content has ${width}x${height}`);
    return problems;
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const g = rows[y][x];
      const i = y * width + x;
      if (rawMap.walkable[i] !== WALKABLE_GLYPHS.includes(g)) {
        problems.push(`(${x}, ${y}): walkable is ${rawMap.walkable[i]}, the content has '${g}'`);
      }
      if (rawMap.grass[i] !== (g === '~')) {
        problems.push(`(${x}, ${y}): grass is ${rawMap.grass[i]}, the content has '${g}'`);
      }
      if (rawMap.terrain !== undefined && rawMap.terrain[i] !== TERRAIN_OF_GLYPH[g]) {
        problems.push(`(${x}, ${y}): terrain is ${rawMap.terrain[i]}, the content has '${g}'`);
      }
    }
  }
  return problems;
}
