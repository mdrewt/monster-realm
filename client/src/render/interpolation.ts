// render/interpolation.ts — where a remote character is drawn when no timeline draws it.
// PURE.
//
// A remote is drawn by its watcher (`remoteTimeline.ts`) on a frame with a server-clock reading.
// Under the OS reduced-motion preference, and on a frame with no clock reading, `RenderResolver`
// draws it on its authoritative row tile instead: `interpolateReducedMotion`.

export interface RenderPos {
  readonly x: number; // fractional tile units (the renderer scales by TILE_PX)
  readonly y: number;
}

/** The minimal structural slice of a store row the
 *  reduced-motion arm reads. Deliberately NOT an import from `../net/store`: this module stays
 *  pure and imports nothing. `StoreCharacter` satisfies it structurally. */
interface AuthoritativeTile {
  readonly tileX: number;
  readonly tileY: number;
}

/**
 * The reduced-motion remote position — the authoritative row tile,
 * identically. Under the OS reduced-motion preference remotes are drawn AT their
 * current server tile: no delay buffer, no lerp, no dependence on any clock. A frame with no
 * server-clock reading draws its remotes the same way (`RenderResolver`).
 *
 * WHY a named one-liner: spec §2.5 pins the name, and it gives "the authoritative tile,
 * identically" a pure test target. No rounding and no clamping — row tiles are already
 * integers, so any arithmetic here would be invented scope (and a cheat the tests kill).
 */
export function interpolateReducedMotion(row: AuthoritativeTile): RenderPos {
  return { x: row.tileX, y: row.tileY };
}
