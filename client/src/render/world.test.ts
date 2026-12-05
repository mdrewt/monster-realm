// render/world.test.ts — the per-entity draw pass on real Pixi objects: a character over
// shallow water is drawn without the bottom rows of its frame, its top edge and position
// unmoved. The drawn rect is read from `sprite.visualBounds` (the quad Pixi draws), not from
// `getBounds()`, which reports the full orig rect. No GPU, no `WorldRenderer`, no Pixi mock.

import { Rectangle, Sprite, Texture, TextureSource } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import type { WasmAction, WasmDirection } from '../convert/convert';
import { type AssetProvider, CharacterView } from './characterView';
import type { TerrainKind } from './map';
import type { TerrainSource } from './terrainLayout';
import { createWadeClips, drawCharacters, type RenderEntity, sunkTexture } from './world';

// --- fixtures ---------------------------------------------------------------------------
const KIND_OF: Readonly<Record<string, TerrainKind>> = {
  F: 'Floor',
  S: 'ShallowWater',
  D: 'DeepWater',
};
/** y = 1: Floor at x 0..2, shallow water at x 3..5, deep water at x 6; rows 0 and 2 are Floor. */
const ROWS: readonly string[] = ['FFFFFFF', 'FFFSSSD', 'FFFFFFF'];
const MAP: TerrainSource = {
  zoneId: 1,
  width: 7,
  height: 3,
  terrainAt(x: number, y: number): TerrainKind | undefined {
    if (!Number.isInteger(x) || !Number.isInteger(y)) return undefined;
    const ch = ROWS[y]?.[x];
    return ch === undefined ? undefined : KIND_OF[ch];
  },
};

interface Atlas {
  readonly source: TextureSource;
  readonly assets: AssetProvider;
  /** The texture the provider handed out for this key; throws if it was never requested. */
  served(action: WasmAction, facing: WasmDirection, phase?: number): Texture;
}

/** A provider whose textures are distinct 32x32 frames of ONE 160x128 source, one per key. */
function atlas(): Atlas {
  const source = new TextureSource({ width: 160, height: 128 });
  const byKey = new Map<string, Texture>();
  const keyOf = (action: WasmAction, facing: WasmDirection, phase = 0) =>
    `${action}:${facing}:${phase}`;
  const assets: AssetProvider = {
    texture(action: WasmAction, facing: WasmDirection, phase?: number): Texture {
      const key = keyOf(action, facing, phase);
      const hit = byKey.get(key);
      if (hit !== undefined) return hit;
      const slot = byKey.size + 6;
      if (slot >= 20) throw new Error('atlas full');
      const frame = new Rectangle((slot % 5) * 32, Math.floor(slot / 5) * 32, 32, 32);
      const texture = new Texture({ source, frame });
      byKey.set(key, texture);
      return texture;
    },
  };
  const served = (action: WasmAction, facing: WasmDirection, phase?: number): Texture => {
    const hit = byKey.get(keyOf(action, facing, phase));
    if (hit === undefined) throw new Error(`never served ${keyOf(action, facing, phase)}`);
    return hit;
  };
  return { source, assets, served };
}

const ent = (
  entityId: bigint,
  x: number,
  y: number,
  action: WasmAction = 'Idle',
  facing: WasmDirection = 'South',
): RenderEntity => ({ entityId, x, y, action, facing });

interface Drawn {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The quad Pixi draws for the sprite, in world px. */
function drawn(sprite: Sprite): Drawn {
  const b = sprite.visualBounds;
  return {
    left: sprite.x + b.minX,
    top: sprite.y + b.minY,
    right: sprite.x + b.maxX,
    bottom: sprite.y + b.maxY,
  };
}

const rect = (r: Rectangle | undefined): number[] | undefined =>
  r === undefined ? undefined : [r.x, r.y, r.width, r.height];

describe('drawCharacters', () => {
  // kills: no clip on shallow water, a sprite moved down instead of clipped, and a clip that keeps the bottom rows.
  it('[wr261204-u.4] a character standing on shallow water is drawn without its bottom 10 rows, its top edge unmoved', () => {
    const { source, assets, served } = atlas();
    const view = new CharacterView(assets);
    const views = new Map<bigint, CharacterView>([[1n, view]]);
    drawCharacters(views, [ent(1n, 4, 1)], MAP, createWadeClips());
    const base = served('Idle', 'South', 0);
    const sprite = view.sprite;
    expect(sprite.x).toBe(144);
    expect(sprite.y).toBe(48);
    expect(drawn(sprite)).toEqual({ left: 128, top: 32, right: 160, bottom: 54 });
    expect(sprite.texture).not.toBe(base);
    expect(sprite.texture.source).toBe(source);
    expect(sprite.texture.source).toBe(base.source);
    expect(rect(sprite.texture.frame)).toEqual([base.frame.x, base.frame.y, 32, 22]);
  });

  // kills: a clip on land or deep water, and a missing map read as water.
  it("[wr261204-u.4] a character on land, on deep water or with no map is drawn whole, with the view's own texture", () => {
    const { assets, served } = atlas();
    const land = new CharacterView(assets);
    const deep = new CharacterView(assets);
    const wet = new CharacterView(assets);
    const views = new Map<bigint, CharacterView>([
      [1n, land],
      [2n, deep],
      [3n, wet],
    ]);
    drawCharacters(views, [ent(1n, 1, 1), ent(2n, 6, 1), ent(3n, 4, 1)], MAP, createWadeClips());
    const base = served('Idle', 'South', 0);
    expect(land.sprite.texture).toBe(base);
    expect(drawn(land.sprite)).toEqual({ left: 32, top: 32, right: 64, bottom: 64 });
    expect(deep.sprite.texture).toBe(base);
    expect(drawn(deep.sprite)).toEqual({ left: 192, top: 32, right: 224, bottom: 64 });
    expect(drawn(wet.sprite).bottom).toBe(54);

    const unmapped = new CharacterView(assets);
    const alone = new Map<bigint, CharacterView>([[4n, unmapped]]);
    drawCharacters(alone, [ent(4n, 4, 1)], undefined, createWadeClips());
    expect(unmapped.sprite.texture).toBe(base);
    expect(drawn(unmapped.sprite)).toEqual({ left: 128, top: 32, right: 160, bottom: 64 });
  });

  // kills: a depth that jumps at the tile edge, and a clip of a stale walk-phase frame.
  it('[wr261204-u.4] the clip follows the slide between land and shallow water', () => {
    const { source, assets, served } = atlas();
    const view = new CharacterView(assets);
    const views = new Map<bigint, CharacterView>([[1n, view]]);
    const wade = createWadeClips();
    const steps: ReadonlyArray<readonly [number, number, number, number]> = [
      // x, walk phase, hidden rows (Math.round of depth * 10), drawn left
      [2, 0, 0, 64],
      [2.25, 1, 3, 72],
      [2.5, 2, 5, 80],
      [2.75, 3, 8, 88],
      [3, 0, 10, 96],
    ];
    for (const [x, phase, rows, left] of steps) {
      drawCharacters(views, [ent(1n, x, 1, 'Walking', 'East')], MAP, wade);
      const base = served('Walking', 'East', phase);
      const shown = view.sprite.texture;
      expect(drawn(view.sprite), `x ${x}`).toEqual({
        left,
        top: 32,
        right: left + 32,
        bottom: 64 - rows,
      });
      expect(shown.source, `x ${x}`).toBe(source);
      expect(rect(shown.frame), `x ${x}`).toEqual([
        base.frame.x,
        base.frame.y,
        base.frame.width,
        32 - rows,
      ]);
      if (rows === 0) expect(shown, `x ${x}`).toBe(base);
    }
  });

  // kills: a clip left on the sprite after it walks onto land with an unchanged animation key.
  it('[wr261204-u.4] walking out of the water restores the whole frame', () => {
    const { assets, served } = atlas();
    const view = new CharacterView(assets);
    const views = new Map<bigint, CharacterView>([[1n, view]]);
    const wade = createWadeClips();
    drawCharacters(views, [ent(1n, 4, 1)], MAP, wade);
    const base = served('Idle', 'South', 0);
    expect(view.sprite.texture).not.toBe(base);
    expect(view.sprite.texture.frame.height).toBe(22);
    drawCharacters(views, [ent(1n, 1, 1)], MAP, wade);
    expect(view.sprite.texture).toBe(base);
    expect(drawn(view.sprite)).toEqual({ left: 32, top: 32, right: 64, bottom: 64 });
  });

  // kills: a z-order skipped or keyed off the wrong entity, a missing view that throws, an absent entity's view touched, and unshared clips.
  it('[wr261204-u.4] every entity with a view is drawn in its row order, and wading leaves a second character alone', () => {
    const { assets, served } = atlas();
    const wader = new CharacterView(assets);
    const walker = new CharacterView(assets);
    const absent = new CharacterView(assets);
    const partner = new CharacterView(assets);
    absent.update(0, 0, 'Idle', 'North');
    absent.sprite.zIndex = 7;
    const absentTexture = absent.sprite.texture;
    const views = new Map<bigint, CharacterView>([
      [1n, wader],
      [2n, walker],
      [4n, absent],
      [5n, partner],
    ]);
    const entities = [ent(1n, 4, 1), ent(2n, 1, 2), ent(3n, 2, 2), ent(5n, 5, 1)];
    expect(() => drawCharacters(views, entities, MAP, createWadeClips())).not.toThrow();
    expect(wader.sprite.zIndex).toBe(1);
    expect(walker.sprite.zIndex).toBe(2);
    expect(partner.sprite.zIndex).toBe(1);
    const base = served('Idle', 'South', 0);
    expect(walker.sprite.texture).toBe(base);
    expect([walker.sprite.x, walker.sprite.y]).toEqual([48, 80]);
    expect(drawn(walker.sprite)).toEqual({ left: 32, top: 64, right: 64, bottom: 96 });
    expect(wader.sprite.texture).not.toBe(base);
    expect(wader.sprite.texture.frame.height).toBe(22);
    expect(partner.sprite.texture).toBe(wader.sprite.texture);
    expect([absent.sprite.x, absent.sprite.y]).toEqual([16, 16]);
    expect(absent.sprite.zIndex).toBe(7);
    expect(absent.sprite.texture).toBe(absentTexture);
  });

  // kills: a clip that drops the frame offset or trim, a row count from the trimmed height, and a clear that destroys the atlas.
  it('[wr261204-u.4] the clipped texture keeps the top rows of the same frame and leaves the atlas alive', () => {
    const source = new TextureSource({ width: 160, height: 128 });
    const base = new Texture({ source, frame: new Rectangle(32, 64, 32, 32) });
    const sunk = sunkTexture(base, 10);
    expect(rect(sunk.frame)).toEqual([32, 64, 32, 22]);
    expect([sunk.orig.width, sunk.orig.height]).toEqual([32, 32]);
    expect(rect(sunk.trim)).toEqual([0, 0, 32, 22]);
    expect(sunk.source).toBe(source);
    expect(rect(base.frame)).toEqual([32, 64, 32, 32]);
    expect([base.orig.width, base.orig.height]).toEqual([32, 32]);

    const trimmed = new Texture({
      source,
      frame: new Rectangle(40, 70, 20, 24),
      orig: new Rectangle(0, 0, 32, 32),
      trim: new Rectangle(6, 8, 20, 24),
    });
    const cut = sunkTexture(trimmed, 10);
    expect(rect(cut.frame)).toEqual([40, 70, 20, 14]);
    expect(rect(cut.trim)).toEqual([6, 8, 20, 14]);
    expect(rect(cut.orig)).toEqual([0, 0, 32, 32]);
    const whole = sunkTexture(trimmed, 0);
    expect(rect(whole.frame)).toEqual([40, 70, 20, 24]);
    expect(rect(whole.trim)).toEqual([6, 8, 20, 24]);

    // kills: rows taken off the bottom of the trimmed content instead of the frame, and a negative kept height.
    const atWaterline = new Texture({
      source,
      frame: new Rectangle(40, 70, 20, 20),
      orig: new Rectangle(0, 0, 32, 32),
      trim: new Rectangle(6, 2, 20, 20),
    });
    const dry = sunkTexture(atWaterline, 10);
    expect(rect(dry.frame)).toEqual([40, 70, 20, 20]);
    expect(rect(dry.trim)).toEqual([6, 2, 20, 20]);
    expect(rect(dry.orig)).toEqual([0, 0, 32, 32]);
    const belowWaterline = new Texture({
      source,
      frame: new Rectangle(40, 70, 20, 24),
      orig: new Rectangle(0, 0, 32, 32),
      trim: new Rectangle(6, 4, 20, 24),
    });
    const wet = sunkTexture(belowWaterline, 10);
    expect(rect(wet.frame)).toEqual([40, 70, 20, 18]);
    expect(rect(wet.trim)).toEqual([6, 4, 20, 18]);
    expect(rect(wet.orig)).toEqual([0, 0, 32, 32]);
    const sliver = new Texture({
      source,
      frame: new Rectangle(40, 70, 20, 8),
      orig: new Rectangle(0, 0, 32, 32),
      trim: new Rectangle(6, 24, 20, 8),
    });
    const drowned = sunkTexture(sliver, 10);
    expect(rect(drowned.frame)).toEqual([40, 70, 20, 0]);
    expect(rect(drowned.trim)).toEqual([6, 24, 20, 0]);
    expect(rect(drowned.orig)).toEqual([0, 0, 32, 32]);
    // kills: a kept height not capped at the trimmed content's own height, which samples the next atlas frame.
    const untouched = sunkTexture(atWaterline, 0);
    expect(rect(untouched.frame)).toEqual([40, 70, 20, 20]);
    expect(rect(untouched.trim)).toEqual([6, 2, 20, 20]);
    const shallow = sunkTexture(belowWaterline, 2);
    expect(rect(shallow.frame)).toEqual([40, 70, 20, 24]);
    expect(rect(shallow.trim)).toEqual([6, 4, 20, 24]);

    const wade = createWadeClips();
    const plain = new Sprite(base);
    const packed = new Sprite(trimmed);
    wade.apply(plain, 1);
    wade.apply(packed, 1);
    const plainClip = plain.texture;
    const packedClip = packed.texture;
    expect(plainClip.frame.height).toBe(22);
    expect(rect(packedClip.frame)).toEqual([40, 70, 20, 14]);
    expect(rect(packedClip.trim)).toEqual([6, 8, 20, 14]);
    expect(wade.size).toBe(2);
    wade.clear();
    expect(wade.size).toBe(0);
    expect(plainClip.destroyed).toBe(true);
    expect(packedClip.destroyed).toBe(true);
    expect(base.destroyed).toBe(false);
    expect(trimmed.destroyed).toBe(false);
    expect(source.destroyed).toBe(false);
  });
});
