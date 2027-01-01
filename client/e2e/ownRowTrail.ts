// movement-input.spec.ts scenario G: what a recording of the own character row says about a walk.
// Pure, so a unit test reaches it (client/src/e2eOwnRowTrail.test.ts); a vitest cannot import a
// Playwright spec.

/** One distinct state of the own character row, as a recorder that reads it once per animation
 *  frame saw it. */
export interface OwnRowObs {
  zone: number;
  x: number;
  y: number;
  /** The row's `ackedSeq` (a u64 on the wire; these runs stay far below 2^53). */
  ack: number;
}

/** A change of tile whose ack rose by fewer than the `tiles` it counts as. */
export interface UnackedMove {
  prev: OwnRowObs;
  cur: OwnRowObs;
  tiles: number;
}

export interface TrailCount {
  /** One per change of tile, two for a change of two tiles. */
  moves: number;
  /** Changes of zone. */
  warps: number;
  unacked: UnackedMove[];
  /** Rows whose ack rose while the character stayed on its tile. */
  ackOnly: number;
}

/**
 * Counts the moves of `log`, the distinct states in frame order. The server publishes a tile and
 * the ack of the step onto it in one row, and a frame can show two steps at once: two rows reach
 * the page inside it, or two steps accepted before one tick are published as one row. Either way
 * the recorder sees the character two tiles on with the ack up by two. A warp lands on the x and y
 * stepped onto, so a step and the warp in one frame count the same way. A change of three tiles or
 * more counts as one move, so a walk that must show all its tiles refuses it.
 */
export function countTrail(log: readonly OwnRowObs[]): TrailCount {
  const count: TrailCount = { moves: 0, warps: 0, unacked: [], ackOnly: 0 };
  for (let i = 1; i < log.length; i += 1) {
    const prev = log[i - 1] as OwnRowObs;
    const cur = log[i] as OwnRowObs;
    if (cur.zone === prev.zone && cur.x === prev.x && cur.y === prev.y) {
      if (cur.ack > prev.ack) count.ackOnly += 1;
      continue;
    }
    const tiles = Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y) === 2 ? 2 : 1;
    count.moves += tiles;
    if (cur.zone !== prev.zone) count.warps += 1;
    if (cur.ack - prev.ack < tiles) count.unacked.push({ prev, cur, tiles });
  }
  return count;
}
