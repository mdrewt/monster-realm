// Movement scenario G's trail rule: how many tiles the own row moved, and which moves came without
// the ack of every step they show.
import { describe, expect, it } from 'vitest';
import { countTrail, type OwnRowObs } from '../e2e/ownRowTrail';

const at = (zone: number, x: number, y: number, ack: number): OwnRowObs => ({ zone, x, y, ack });

describe('countTrail', () => {
  it('counts nothing in an empty log [rb-187 C2.5]', () => {
    expect(countTrail([])).toEqual({ moves: 0, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts nothing in a log of one state [rb-187 C2.5]', () => {
    expect(countTrail([at(0, 1, 1, 7)])).toEqual({ moves: 0, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts a walk of one-tile rows and its warp, a move each [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(0, 1, 2, 8), at(0, 1, 3, 9), at(0, 1, 4, 10), at(1, 1, 5, 11)];
    expect(countTrail(log)).toEqual({ moves: 4, warps: 1, unacked: [], ackOnly: 0 });
  });

  for (const rise of [2, 3]) {
    it(`counts both moves of a frame that spans two rows when the ack rose by ${rise} [rb-187 C2.5]`, () => {
      const log = [at(0, 1, 1, 7), at(0, 1, 3, 7 + rise)];
      expect(countTrail(log)).toEqual({ moves: 2, warps: 0, unacked: [], ackOnly: 0 });
    });
  }

  for (const rise of [0, 1]) {
    it(`reports a frame that spans two rows as unacked when the ack rose by ${rise} [rb-187 C2.5]`, () => {
      const prev = at(0, 1, 1, 7);
      const cur = at(0, 1, 3, 7 + rise);
      expect(countTrail([prev, cur])).toEqual({
        moves: 2,
        warps: 0,
        unacked: [{ prev, cur, tiles: 2 }],
        ackOnly: 0,
      });
    });
  }

  it('counts two tiles for a frame that spans one row on each axis [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(0, 2, 2, 9)];
    expect(countTrail(log)).toEqual({ moves: 2, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts two tiles for a frame that spans two rows west [rb-187 C2.5]', () => {
    const log = [at(0, 5, 1, 7), at(0, 3, 1, 9)];
    expect(countTrail(log)).toEqual({ moves: 2, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts both moves and the warp of a frame that spans the last step and the warp [rb-187 C2.5]', () => {
    const log = [at(0, 1, 3, 9), at(1, 1, 5, 11)];
    expect(countTrail(log)).toEqual({ moves: 2, warps: 1, unacked: [], ackOnly: 0 });
  });

  it('reports a two-row frame over the warp as unacked when the ack rose by one [rb-187 C2.5]', () => {
    const prev = at(0, 1, 3, 9);
    const cur = at(1, 1, 5, 10);
    expect(countTrail([prev, cur])).toEqual({
      moves: 2,
      warps: 1,
      unacked: [{ prev, cur, tiles: 2 }],
      ackOnly: 0,
    });
  });

  it('reports a one-tile move whose ack did not rise as unacked [rb-187 C2.5]', () => {
    const prev = at(0, 1, 2, 8);
    const cur = at(0, 1, 3, 8);
    expect(countTrail([at(0, 1, 1, 7), prev, cur, at(0, 1, 4, 9)])).toEqual({
      moves: 3,
      warps: 0,
      unacked: [{ prev, cur, tiles: 1 }],
      ackOnly: 0,
    });
  });

  it('counts a one-tile move whose ack rose by two as one move [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(0, 1, 2, 9)];
    expect(countTrail(log)).toEqual({ moves: 1, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts an ack that rose on a row of its own, and the move without it as unacked [rb-187 C2.5]', () => {
    const prev = at(0, 1, 1, 7);
    const cur = at(0, 1, 2, 7);
    expect(countTrail([prev, cur, at(0, 1, 2, 8)])).toEqual({
      moves: 1,
      warps: 0,
      unacked: [{ prev, cur, tiles: 1 }],
      ackOnly: 1,
    });
  });

  it('counts an ack ahead of its tile as an ack of its own [rb-187 C2.5]', () => {
    const prev = at(0, 1, 1, 8);
    const cur = at(0, 1, 2, 8);
    expect(countTrail([at(0, 1, 1, 7), prev, cur])).toEqual({
      moves: 1,
      warps: 0,
      unacked: [{ prev, cur, tiles: 1 }],
      ackOnly: 1,
    });
  });

  it('counts a whole walk seen as one four-tile jump as one move [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(1, 1, 5, 11)];
    expect(countTrail(log)).toEqual({ moves: 1, warps: 1, unacked: [], ackOnly: 0 });
  });

  it('counts a three-tile jump as one move [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(0, 1, 4, 10)];
    expect(countTrail(log)).toEqual({ moves: 1, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts a change of zone on the same x and y as one move and one warp [rb-187 C2.5]', () => {
    const log = [at(0, 1, 5, 10), at(1, 1, 5, 11)];
    expect(countTrail(log)).toEqual({ moves: 1, warps: 1, unacked: [], ackOnly: 0 });
  });

  it('does not count an ack that falls on the same tile [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 8), at(0, 1, 1, 7)];
    expect(countTrail(log)).toEqual({ moves: 0, warps: 0, unacked: [], ackOnly: 0 });
  });

  it('counts four moves in a walk seen as two frames of two rows each [rb-187 C2.5]', () => {
    const log = [at(0, 1, 1, 7), at(0, 1, 3, 9), at(1, 1, 5, 11)];
    expect(countTrail(log)).toEqual({ moves: 4, warps: 1, unacked: [], ackOnly: 0 });
  });
});
