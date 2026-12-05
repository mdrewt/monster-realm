// render/world.ts — the WorldRenderer. Imperative shell.
//
// Draws the authoritative world: the tile map ONCE from the wasm `zone_map()`
// value (never a hard-coded TS grid), then one POOLED CharacterView per entity,
// mutated in place each frame, torn down on despawn, painted in a STABLE z-order.
// It owns NO game state and reads NO store/predictor directly — the M4c loop feeds
// it already-resolved `RenderEntity` positions (own from the predictor's slide
// clock, remote from the interpolation buffer), keeping `server -> store -> render`
// one-way. The renderer's correctness is validated by the M5 e2e via
// `window.__game()` (no pixel tests); its decision logic is the tested pure core
// (map / interpolation / slideClock / zorder / viewRegistry / terrainLayout).
//
// wap-4: the terrain is the kit atlas laid out by `terrainLayout.ts` — static tiles
// baked into nearest-sampled chunk textures at resolution 1 (the integer device scale
// upsamples them, so a device-scale change re-bakes nothing), animated water as
// per-tile sprites whose texture swaps only when its frame index changes. Without
// the kit or a terrain layer it falls back to the flat wall/grass rects.
//
// wap-5: characters draw from the hero atlas (`atlasAssets.ts`), loaded beside the kit;
// without it they fall back to the procedural `PlaceholderAssets`.
//
// Wading: a character over shallow water is drawn without the bottom rows of its frame.
// `terrainLayout.ts` decides the depth and the rows and owns the clipped textures;
// `drawCharacters` applies them in the per-entity pass.
//
// wap-6: landmarks and warp markers are laid out from the map's content rows by
// `decorLayout.ts`. Landmarks join the actors' row z-order (two tiles tall, bottom-
// anchored, so the top half rises over the row above); warp markers are ground decals
// under every actor, their pulse swapping texture only when its frame index changes.
// Without the landmarks atlas no decor is drawn.
//
// wap-9: the post stack (`postStack.ts` plans it) filters the world layer only — one
// container holding the terrain, decor and actors, never the stage or the DOM UI. It
// starts with every pass off (`NO_POST_STACK`) at the `day` keyframe; `setPostStack`
// turns passes on. Its godray time is the injected clock (held under reduced motion);
// where filters are unsupported or a pass fails to build, the world draws unfiltered.
//
// wap-10: `describeArt()` is a read-only account of what the world layer last drew — the
// terrain kind and kit frame per tile, the landmark and warp-marker sprites with their
// screen rects, the attached post passes and keyframe, and the drawn terrain's class
// histogram. The DEV `window.__game()` snapshot reads it for the world-art e2e.
//
// Drawing: Pixi's own ticker is stopped (`appInitOptions`), so nothing is drawn unless
// this class draws it — `render()` once per frame-loop frame, `resize()` because a
// resize clears the canvas, and one probe frame whenever the post stack is rebuilt. A restored WebGL context re-applies the batch-texture cap
// and re-bakes the chunk and placeholder textures, which Pixi cannot restore itself.

import {
  Application,
  Assets,
  BufferImageSource,
  Container,
  type Filter,
  Graphics,
  Rectangle,
  RendererType,
  Sprite,
  type Spritesheet,
  Texture,
} from 'pixi.js';
import { AdvancedBloomFilter } from 'pixi-filters/advanced-bloom';
import { ColorMapFilter } from 'pixi-filters/color-map';
import { GodrayFilter } from 'pixi-filters/godray';
import { SimpleLightmapFilter } from 'pixi-filters/simple-lightmap';
import type { WasmAction, WasmDirection } from '../convert/convert';
import { t } from '../ui/a11yCopy';
import { HERO_SHEET_FILE } from './art/packs/characters';
import { GRADE_KEYFRAMES, type GradeKeyframe, LIVE_KEYFRAME, LUT_FILE } from './art/packs/grade';
import { LANDMARKS_FILE } from './art/packs/landmarks';
import { TERRAIN_KIT_FILE } from './art/packs/terrain';
import { createCharacterAssets, type HeroAtlas } from './atlasAssets';
import { FollowCamera } from './camera';
import type { AssetProvider } from './characterView';
import { CharacterView } from './characterView';
import { MAX_BATCH_TEXTURES, TILE_PX } from './config';
import { layoutDecor, warpFrameIndex } from './decorLayout';
import { type Landmark, type RawTileMap, type TerrainKind, TileMap } from './map';
import {
  godrayTime,
  LIGHTMAP_SIZE,
  lightmapPixels,
  NO_POST_STACK,
  type PostPass,
  type PostPassId,
  type PostStackToggles,
  type PostSupport,
  planPostStack,
  type VignetteFalloff,
} from './postStack';
import {
  type Chunk,
  ChunkCache,
  type ChunkTextureOptions,
  chunkTextureRequest,
  kitAtlasAsset,
  layoutTerrain,
  planChunks,
  type TerrainFrameInput,
  type TerrainSource,
  WadeClips,
  wadeDepth,
  waterFrameIndex,
} from './terrainLayout';
import { appInitOptions, type ViewportScale, viewportScale, worldToScreen } from './viewport';
import { ViewRegistry } from './viewRegistry';
import { zIndexForEntity } from './zorder';

const WALL_COLOR = 0x222838;
const FLOOR_COLOR = 0x10131a;
// Grass is walkable floor PLUS an additive overlay (M8c). Visual-SSOT: the overlay
// is driven by `map.isGrass`, never a hard-coded grid.
const GRASS_COLOR = 0x1f4d2b;
// Shallow water in the flat fallback: walkable, so the wall pass leaves it to this.
const FLAT_WATER_COLOR = 0x1d3f5e;
/** The kit atlas json beside its png in `client/public/assets/` (served at `assets/`). */
const KIT_ATLAS_URL = `assets/${TERRAIN_KIT_FILE.replace(/\.png$/, '.json')}`;
/** The hero atlas json beside its png (wap-5). */
const HERO_ATLAS_URL = `assets/${HERO_SHEET_FILE.replace(/\.png$/, '.json')}`;
/** The landmarks atlas json beside its png (wap-6). */
const LANDMARKS_ATLAS_URL = `assets/${LANDMARKS_FILE.replace(/\.png$/, '.json')}`;

/** An animated tile (water, warp marker): its sprite, its frame textures, and the frame it shows. */
interface AnimatedTile {
  readonly sprite: Sprite;
  readonly frames: readonly Texture[];
  shown: number;
}

/** A placed decor sprite and the tile + frame key it was laid out from. */
interface PlacedLandmark {
  readonly sprite: Sprite;
  readonly kind: Landmark['kind'];
  readonly x: number;
  readonly y: number;
  readonly frame: string;
}

/** A warp marker: its pulse (an animated tile), its source tile and its base frame key. */
interface PlacedWarpMarker extends AnimatedTile {
  readonly x: number;
  readonly y: number;
  readonly frame: string;
}

/** A built post pass and the id of the planned pass it was built from. */
interface BuiltPass {
  readonly id: PostPassId;
  readonly filter: Filter;
}

/** What the last terrain draw put on screen: the kit, or the flat-rect fallback. */
interface DrawnTerrain {
  readonly zoneId: number;
  readonly width: number;
  readonly height: number;
  readonly terrain: 'kit' | 'fallback';
  /** Row-major kit frame key per tile (animated water: its first frame); null under fallback. */
  readonly frames: readonly (string | null)[];
  /** Tiles drawn per terrain class; empty under fallback, which draws no class. */
  readonly histogram: Readonly<Partial<Record<TerrainKind, number>>>;
}

/** A rectangle in CSS px, in viewport coordinates (`screenFor`'s space). */
export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** `WorldRenderer.describeArt()`: what the world layer last drew. */
export interface ArtDescription extends DrawnTerrain {
  readonly landmarks: readonly {
    readonly kind: Landmark['kind'];
    readonly x: number;
    readonly y: number;
    readonly frame: string;
    readonly rect: ScreenRect;
  }[];
  readonly warpMarkers: readonly {
    readonly x: number;
    readonly y: number;
    readonly frame: string;
    readonly rect: ScreenRect;
  }[];
  readonly post: { readonly passes: readonly PostPassId[]; readonly keyframe: GradeKeyframe };
}

/** An atlas frame's texture; the layout planners have already checked every key they emit. */
function atlasTexture(sheet: Spritesheet, key: string): Texture {
  const texture = sheet.textures[key];
  if (texture === undefined) throw new Error(`render/world: atlas has no frame "${key}"`);
  return texture;
}

/** Constraint 7: swap a tile's texture only when its frame index changes. */
function showFrame(tile: AnimatedTile, k: number): void {
  const texture = tile.frames[k];
  if (k !== tile.shown && texture !== undefined) {
    tile.sprite.texture = texture;
    tile.shown = k;
  }
}

/** A decor sprite bottom-anchored on tile (x, y): a two-tile-tall frame's upper half
 *  covers the row above, exactly where a character on that row is drawn. */
function decorSprite(texture: Texture, x: number, y: number): Sprite {
  const sprite = new Sprite(texture);
  sprite.anchor.set(0, 1);
  sprite.position.set(x * TILE_PX, (y + 1) * TILE_PX);
  return sprite;
}

/** A draw-ready entity: a FRACTIONAL tile position already resolved by the loop. */
export interface RenderEntity {
  readonly entityId: bigint;
  readonly x: number;
  readonly y: number;
  readonly action: WasmAction;
  readonly facing: WasmDirection;
}

export class WorldRenderer {
  #app: Application | undefined;
  #map: TileMap | undefined;
  #assets: AssetProvider | undefined;
  readonly #bg = new Container();
  readonly #decor = new Container();
  readonly #actors = new Container();
  readonly #views = new Map<bigint, CharacterView>();
  // The clipped frames wading characters show. Released in destroy(), and with the
  // placeholder textures on a context restore.
  readonly #wade = createWadeClips();
  readonly #registry = new ViewRegistry();
  readonly #camera = new FollowCamera();
  // The resolved viewport scale, tracked by resize() so render() can compute the
  // camera offset in SOURCE px and the stage transform. NON-OPTIONAL and seeded
  // with a valid record: an undefined-gated field would leave any frame drawn
  // before the first resize() with NO camera transform at all.
  #vs: ViewportScale = viewportScale(1, 1, 1);
  // The camera offset render() ACTUALLY applied last frame,
  // stashed so screenFor() reuses the exact stage transform (never a parallel
  // camera recomputation, which desyncs by the sub-tile slide amount).
  #lastOffset = { x: 0, y: 0 };
  // wap-4 terrain: the loaded kit (undefined ⟹ flat fallback), the chunk textures it
  // bakes (owned by the cache, destroyed on setMap / context restore / destroy), and the
  // animated water tiles.
  #kit: Spritesheet | undefined;
  #chunks: ChunkCache<Texture> | undefined;
  #water: AnimatedTile[] = [];
  // wap-6 decor: the loaded landmarks atlas (undefined ⟹ no decor), the landmark
  // sprites it placed in #actors (tracked explicitly: #actors also holds the
  // character sprites), and the pulsing warp markers in #decor.
  #landmarksSheet: Spritesheet | undefined;
  #landmarks: PlacedLandmark[] = [];
  #warpMarkers: PlacedWarpMarker[] = [];
  // wap-9 post stack: the world layer the filters attach to (the three layers above,
  // never the stage), the LUTs by keyframe (a missing one fails the LUT pass), the
  // lightmap texture, the live filters, the godray among them (its time advances per
  // frame), and the toggles + keyframe the stack is planned from.
  readonly #world = new Container();
  #luts = new Map<GradeKeyframe, Texture>();
  #lightmap: Texture | undefined;
  #filters: BuiltPass[] = [];
  #godray: GodrayFilter | undefined;
  #postToggles: PostStackToggles = NO_POST_STACK;
  #keyframe: GradeKeyframe = LIVE_KEYFRAME;
  #postResolution = 0;
  // The terrain the last #drawMap put on screen (describeArt reports it).
  #drawnTerrain: DrawnTerrain | undefined;

  /** Create the Pixi app, mount its canvas, and draw the tile map ONCE. */
  async init(mount: HTMLElement, rawMap: RawTileMap): Promise<void> {
    const map = TileMap.fromRaw(rawMap);
    const app = new Application();
    // Read the window ONCE and derive both the Pixi options and #vs from that one
    // triple, so the backing store and the stage transform can never disagree.
    const cssW = window.innerWidth;
    const cssH = window.innerHeight;
    const dpr = window.devicePixelRatio;
    // viewport-sized canvas; camera offset via stage.position. The
    // DPR-correct backing store (resolution/autoDensity) is decided in viewport.ts.
    await app.init(appInitOptions(cssW, cssH, dpr, FLOOR_COLOR));
    capBatchTextures(app);
    // Pixi's own listener (registered in app.init, so it runs first) has rebuilt its GL
    // state by the time this one runs.
    app.canvas.addEventListener('webglcontextrestored', this.#onContextRestored);
    mount.appendChild(app.canvas);
    // The canvas IS the world region, and it is the ONLY node that may
    // carry role="application". NOT `mount` (`#app`): main.ts passes that same element as the
    // parent of battleView/boxView/raisingView/evolutionView, so an application role there would
    // swallow four dialogs into an application region and destroy their dialog semantics.
    // `tabindex="0"` makes the region a single, real tab stop — the thing a screen-reader user
    // needs in order to reach the world at all — and the name comes from the copy catalog, never a
    // literal (§2.8, the M24 seam). This file is coverage-excluded, so the gate is a source scan
    // that is brace-scoped to THIS method body and fails loud if the append anchor above moves.
    app.canvas.setAttribute('role', 'application');
    app.canvas.setAttribute('tabindex', '0');
    app.canvas.setAttribute('aria-label', t('a11y.world.region'));
    // init() applies the stage scale ITSELF rather than relying on the caller to
    // land a resize() first. main.ts happens to call installResizeHandler (which
    // resizes synchronously) right after init(), but nothing enforces that
    // ordering — and world.ts is coverage-excluded, so a future `await` slipped
    // between the two would silently draw the first frame at scale 1.
    this.#vs = viewportScale(cssW, cssH, dpr);
    app.stage.scale.set(this.#vs.stageScale);
    this.#world.addChild(this.#bg);
    this.#world.addChild(this.#decor);
    this.#world.addChild(this.#actors);
    app.stage.addChild(this.#world);
    // e-4: Pixi sorts children by zIndex when sortableChildren is true.
    // This replaces the O(n²) setChildIndex loop with O(n log n) auto-sort.
    this.#actors.sortableChildren = true;
    this.#app = app;
    this.#map = map;
    const [kit, hero, landmarks, luts] = await Promise.all([
      loadKit(),
      loadHero(),
      loadLandmarks(),
      loadLuts(),
    ]);
    const releaseHero = (): void => {
      Assets.unload(HERO_ATLAS_URL).catch((err) =>
        console.warn('render/world: hero atlas failed to unload', err),
      );
    };
    if (this.#app !== app) {
      // destroy() ran while the atlases loaded: the hero and landmarks sheets have no owner yet.
      if (hero !== undefined) releaseHero();
      if (landmarks !== undefined) releaseLandmarks();
      releaseLuts(luts);
      return;
    }
    this.#assets = createCharacterAssets(app.renderer, hero, releaseHero);
    this.#kit = kit;
    // No kit ⟹ no chunk cache: #drawMap takes the flat fallback.
    this.#chunks =
      kit &&
      new ChunkCache<Texture>(
        (chunk, options) => bakeChunk(app, kit, chunk, options),
        (texture) => texture.destroy(true),
      );
    this.#landmarksSheet = landmarks;
    this.#luts = luts;
    // A setMap() that ran while the atlases loaded already replaced #map: draw that one.
    const current = this.#map ?? map;
    this.#drawMap(current);
    this.#drawDecor(current);
    this.#applyPostStack();
  }

  /** Choose the post stack's passes and keyframe; an omitted field keeps its current
   *  value. Rebuilds the filters and draws one probe frame with them. */
  setPostStack(options: { toggles?: PostStackToggles; keyframe?: GradeKeyframe }): void {
    this.#postToggles = options.toggles ?? this.#postToggles;
    this.#keyframe = options.keyframe ?? this.#keyframe;
    this.#applyPostStack();
  }

  /** Build the world layer's filters from `planPostStack`. A pass that throws while it is
   *  built (or while the probe frame draws it) re-plans the stack as failed, so the world
   *  draws unfiltered with one warning. A driver that fails a shader without throwing is
   *  not detected here. */
  #applyPostStack(): void {
    const app = this.#app;
    if (app === undefined || this.#assets === undefined) return;
    const plan = (support: PostSupport) =>
      planPostStack({
        toggles: this.#postToggles,
        // The godray time is set per frame by render(); the build starts it at 0.
        nowMs: 0,
        reduceMotion: false,
        keyframe: this.#keyframe,
        resolution: app.renderer.resolution,
        support,
      });
    this.#clearPostStack();
    let result = plan(
      (app.renderer.type & RendererType.BOTH) !== 0
        ? { kind: 'supported' }
        : { kind: 'unsupported', detail: `renderer type ${app.renderer.type}` },
    );
    const built: BuiltPass[] = [];
    let building: PostPass['id'] | undefined;
    try {
      for (const pass of result.passes) {
        building = pass.id;
        built.push({ id: pass.id, filter: this.#buildPass(pass) });
      }
      building = undefined;
      this.#world.filters = built.length > 0 ? built.map((b) => b.filter) : null;
      if (built.length > 0) app.render();
    } catch (err) {
      this.#world.filters = null;
      for (const { filter } of built) filter.destroy();
      built.length = 0;
      // A throw from the probe frame names no single pass: blame the last one planned
      // (the probe only runs with at least one pass built, so the final default is unused).
      const pass = building ?? result.passes[result.passes.length - 1]?.id ?? 'lut';
      result = plan({ kind: 'pass-failed', pass, detail: String(err) });
    }
    for (const warning of result.warnings) {
      console.warn(`render/world: post stack disabled (${warning.code}): ${warning.detail}`);
    }
    this.#filters = built;
    this.#godray = built
      .map((b) => b.filter)
      .find((f): f is GodrayFilter => f instanceof GodrayFilter);
    this.#postResolution = app.renderer.resolution;
  }

  /** One planned pass as its pixi-filters filter, at the plan's resolution. */
  #buildPass(pass: PostPass): Filter {
    let filter: Filter;
    switch (pass.id) {
      case 'lightmap':
        this.#lightmap ??= lightmapTexture(pass.vignette);
        filter = new SimpleLightmapFilter({ ...pass.options, lightMap: this.#lightmap });
        break;
      case 'bloom':
        filter = new AdvancedBloomFilter({ ...pass.options });
        break;
      case 'godray':
        filter = new GodrayFilter({ ...pass.options });
        break;
      case 'lut': {
        const lut = this.#luts.get(this.#keyframe);
        if (lut === undefined) throw new Error(`no LUT for "${this.#keyframe}"`);
        // ColorMapFilter.destroy() destroys its colour map: hand it a wrapper, never the
        // cached LUT texture itself.
        filter = new ColorMapFilter({
          ...pass.options,
          colorMap: new Texture({ source: lut.source }),
        });
        break;
      }
    }
    filter.resolution = pass.resolution;
    filter.antialias = 'off';
    return filter;
  }

  /** Detach and destroy the live filters (the LUT and lightmap textures stay owned here). */
  #clearPostStack(): void {
    this.#world.filters = null;
    for (const { filter } of this.#filters) filter.destroy();
    this.#filters = [];
    this.#godray = undefined;
  }

  /** A restored WebGL context comes back with Pixi's limits re-read from the device and
   *  with every render-target texture (the baked chunks, the generated placeholders)
   *  empty; atlas textures re-upload from their images on their own. */
  readonly #onContextRestored = (): void => {
    const app = this.#app;
    if (app === undefined) return;
    capBatchTextures(app);
    if (this.#assets?.contextRestored !== undefined) {
      // Views hold the dropped textures: recreate them on the next render(). The
      // wading clips are cut from those textures, so they go with them.
      this.clear();
      this.#wade.clear();
      this.#assets.contextRestored();
    }
    try {
      const map = this.#map;
      if (map !== undefined && (this.#chunks?.size ?? 0) > 0) this.#drawMap(map);
    } finally {
      // Draw even if the re-bake threw: the frame loop may be parked (session terminal).
      app.render();
    }
  };

  #drawMap(map: TileMap): void {
    const kit = this.#kit;
    const chunkCache = this.#chunks;
    const plan = layoutTerrain(
      map,
      kit === undefined ? undefined : new Set(Object.keys(kit.textures)),
    );
    if (plan.kind === 'flat' || kit === undefined || chunkCache === undefined) {
      this.#clearBg();
      chunkCache?.clear();
      if (plan.kind === 'flat') {
        const [warning] = plan.warnings;
        console.warn(`render/world: flat terrain fallback (${warning.code}): ${warning.detail}`);
      }
      this.#drawFlat(map);
      this.#drawnTerrain = {
        zoneId: map.zoneId,
        width: map.width,
        height: map.height,
        terrain: 'fallback',
        frames: Object.freeze(new Array<null>(map.width * map.height).fill(null)),
        histogram: Object.freeze({}),
      };
      return;
    }
    const { chunks, animated } = planChunks(map.width, map.height, plan.tiles);
    // Bake BEFORE tearing down: the build is atomic, so a Pixi/GPU throw here leaves
    // the previous terrain on screen (RT-SZ-01) instead of a blank world.
    const textures = chunkCache.build(chunks);
    const histogram: Partial<Record<TerrainKind, number>> = {};
    for (const tile of plan.tiles) {
      const kind = map.terrainAt(tile.x, tile.y);
      if (kind !== undefined) histogram[kind] = (histogram[kind] ?? 0) + 1;
    }
    this.#drawnTerrain = {
      zoneId: map.zoneId,
      width: map.width,
      height: map.height,
      terrain: 'kit',
      frames: Object.freeze(plan.tiles.map((tile) => tile.frame)),
      histogram: Object.freeze(histogram),
    };
    this.#clearBg();
    chunks.forEach((chunk, i) => {
      const sprite = new Sprite(textures[i]);
      sprite.position.set(chunk.x * TILE_PX, chunk.y * TILE_PX);
      this.#bg.addChild(sprite);
    });
    for (const tile of animated) {
      const frames = (tile.animation ?? [tile.frame]).map((key) => atlasTexture(kit, key));
      const sprite = new Sprite(frames[0]);
      sprite.position.set(tile.x * TILE_PX, tile.y * TILE_PX);
      this.#bg.addChild(sprite);
      this.#water.push({ sprite, frames, shown: 0 });
    }
  }

  /** Lay out the landmarks and warp markers from the map's content rows (decorLayout.ts).
   *  Every frame key is checked against the atlas and the new sprites are built BEFORE
   *  the old decor is torn down, so a bad sheet leaves no decor rather than a throw. */
  #drawDecor(map: TileMap): void {
    const sheet = this.#landmarksSheet;
    if (sheet === undefined) {
      this.#clearDecor();
      return;
    }
    const plan = layoutDecor(map);
    const keys = [...plan.landmarks.map((l) => l.frame), ...plan.warps.flatMap((w) => w.frames)];
    const missing = keys.find((key) => sheet.textures[key] === undefined);
    if (missing !== undefined) {
      console.warn(`render/world: landmarks atlas has no frame "${missing}"`);
      this.#clearDecor();
      return;
    }
    const landmarks = plan.landmarks.map((l, i): PlacedLandmark => {
      const sprite = decorSprite(atlasTexture(sheet, l.frame), l.x, l.y);
      sprite.zIndex = l.zIndex;
      // TileMap.fromRaw rejects an out-of-grid landmark and layoutDecor keeps input order,
      // so placement i is the map's landmark i.
      const { kind } = map.landmarks[i] as Landmark;
      return { sprite, kind, x: l.x, y: l.y, frame: l.frame };
    });
    const warpMarkers = plan.warps.map((w): PlacedWarpMarker => {
      const frames = w.frames.map((key) => atlasTexture(sheet, key));
      const sprite = decorSprite(frames[0] as Texture, w.x, w.y);
      return { sprite, frames, shown: 0, x: w.x, y: w.y, frame: w.frames[0] as string };
    });
    this.#clearDecor();
    for (const { sprite } of landmarks) this.#actors.addChild(sprite);
    for (const marker of warpMarkers) this.#decor.addChild(marker.sprite);
    this.#landmarks = landmarks;
    this.#warpMarkers = warpMarkers;
  }

  /** Remove and destroy exactly the decor sprites (never the character sprites that
   *  share #actors). Their textures belong to the landmarks atlas. */
  #clearDecor(): void {
    for (const { sprite } of this.#landmarks) {
      this.#actors.removeChild(sprite);
      sprite.destroy();
    }
    this.#landmarks = [];
    for (const child of this.#decor.removeChildren()) child.destroy();
    this.#warpMarkers = [];
  }

  /** Destroy the background's children to release GPU memory (M12.5d-5: removeChildren
   *  without destroy leaks Pixi Graphics resources on every zone switch). A chunk
   *  sprite's texture is NOT destroyed here — the chunk cache owns it. */
  #clearBg(): void {
    for (const child of this.#bg.removeChildren()) child.destroy();
    this.#water = [];
  }

  /** The pre-wap-4 flat look: wall rects, shallow-water rects and the tall-grass overlay
   *  over the floor clear. */
  #drawFlat(map: TileMap): void {
    const g = new Graphics();
    // Floor/wall pass. Shallow water is walkable, so it gets its own colour here: a
    // wading character is clipped over it.
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        if (!map.isWalkable(x, y)) {
          g.rect(x * TILE_PX, y * TILE_PX, TILE_PX, TILE_PX).fill(WALL_COLOR);
        } else if (map.terrainAt(x, y) === 'ShallowWater') {
          g.rect(x * TILE_PX, y * TILE_PX, TILE_PX, TILE_PX).fill(FLAT_WATER_COLOR);
        }
      }
    }
    // Grass overlay pass (M8c): additive, AFTER floor/wall. Grass is still
    // walkable floor; the overlay marks the tall grass.
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        if (map.isGrass(x, y)) {
          g.rect(x * TILE_PX, y * TILE_PX, TILE_PX, TILE_PX).fill(GRASS_COLOR);
        }
      }
    }
    this.#bg.addChild(g);
  }

  /** Zone switch (M11c/M12.5c): replace the tile background with the new zone's map.
   *  Called by switchZone() in main.ts BEFORE rawMap reassignment (RT-SZ-01: renderer
   *  draw is the first real side-effect so a Pixi/GPU throw leaves rawMap unchanged).
   *  TileMap.fromRaw validation has already succeeded in the caller. Touches no character
   *  row: the store keeps what its subscriptions hold. */
  setMap(rawMap: RawTileMap): void {
    const map = TileMap.fromRaw(rawMap);
    this.#map = map;
    // Drop all pooled character views — they belong to the old zone.
    this.clear();
    this.#drawMap(map);
    // Decor is placed here, after clear() and before any render() re-creates a
    // character, so a character on a landmark's own row (an equal zIndex) is added
    // later and draws in front of it by insertion order.
    this.#drawDecor(map);
  }

  /** Render one frame: pool create/destroy (teardown on despawn — no ghost),
   *  mutate each view in place, apply a stable z-order and the wading clip, and scroll the
   *  follow-camera to keep the own entity centred. `frame` (wap-4) carries the
   *  injected clock + reduced-motion bit for the water and warp-marker animations;
   *  omitted ⟹ both hold. */
  render(
    entities: readonly RenderEntity[],
    ownTileX = 0,
    ownTileY = 0,
    frame?: TerrainFrameInput,
  ): void {
    const assets = this.#assets;
    if (assets === undefined) return; // not initialised yet
    if (frame !== undefined) {
      const { nowMs, reduceMotion } = frame;
      for (const water of this.#water) {
        showFrame(water, waterFrameIndex(nowMs, reduceMotion, water.frames.length));
      }
      for (const marker of this.#warpMarkers) {
        showFrame(marker, warpFrameIndex(nowMs, reduceMotion, marker.frames.length));
      }
      if (this.#godray !== undefined) this.#godray.time = godrayTime(nowMs, reduceMotion);
    }
    const { created, removed } = this.#registry.reconcile(entities.map((e) => e.entityId));
    for (const id of created) {
      const view = new CharacterView(assets);
      this.#views.set(id, view);
      this.#actors.addChild(view.sprite);
    }
    for (const id of removed) {
      const view = this.#views.get(id);
      if (view !== undefined) {
        this.#actors.removeChild(view.sprite);
        view.destroy();
        this.#views.delete(id);
      }
    }
    // e-4: update position + set zIndex in the same pass so newly-spawned sprites
    // (just addChild'd above with default zIndex=0) get their depth assigned before
    // Pixi's sortableChildren sort fires at the next render tick.
    drawCharacters(this.#views, entities, this.#map, this.#wade);
    // M11c follow-camera: translate the stage so the own entity stays centred.
    const map = this.#map;
    const app = this.#app;
    if (app !== undefined && map !== undefined) {
      const vs = this.#vs;
      // offsetFor takes the EFFECTIVE viewport in SOURCE px, never CSS px.
      this.#lastOffset = this.#camera.offsetFor(
        ownTileX,
        ownTileY,
        vs.effectiveW,
        vs.effectiveH,
        map.width,
        map.height,
      );
      // The stage's screen position IS where the world origin lands under this
      // camera — routed through worldToScreen so the shipped transform is the
      // ONE tested formula, not a parallel copy of it.
      const origin = worldToScreen({ x: 0, y: 0 }, this.#lastOffset, vs.stageScale);
      app.stage.position.set(origin.x, origin.y);
    }
    // The one draw per frame: present the state resolved above in this same task.
    app?.render();
  }

  /** Resize to CSS viewport dimensions at the live dpr, and apply the
   *  device-integer stage scale. Pixi's 3-arg resize re-resolutions the
   *  backing store, so a monitor drag re-crisps without a reload. */
  resize(cssW: number, cssH: number, dpr: number): void {
    const vs = viewportScale(cssW, cssH, dpr);
    this.#vs = vs;
    const app = this.#app;
    if (app === undefined) return;
    app.renderer.resize(vs.cssW, vs.cssH, vs.dpr);
    app.stage.scale.set(vs.stageScale);
    // The filters render at the renderer's resolution: a dpr change rebuilds them.
    if (this.#filters.length > 0 && app.renderer.resolution !== this.#postResolution) {
      this.#applyPostStack();
    }
    // Resizing cleared the canvas, and the frame loop may be parked (session terminal).
    app.render();
  }

  /** World (SOURCE px) → screen (CSS px) under the camera
   *  offset + stageScale the last render() ACTUALLY applied — the DOM interact
   *  prompt reuses the stage's own transform, so it cannot swim against the
   *  canvas mid-slide. Built on the tested worldToScreen (render/viewport.ts). */
  screenFor(world: { x: number; y: number }): { x: number; y: number } {
    return worldToScreen(world, this.#lastOffset, this.#vs.stageScale);
  }

  /** What the world layer last drew: the terrain kind, kit frame per tile and class
   *  histogram as of the last successful terrain draw, the decor sprites on the stage with
   *  their screen rects (from each sprite's own bounds, under the transform `screenFor`
   *  uses), and the post passes attached to the world layer. Read-only; undefined until
   *  init() has drawn, and after destroy(). */
  describeArt(): ArtDescription | undefined {
    const drawn = this.#drawnTerrain;
    if (this.#assets === undefined || drawn === undefined) return undefined;
    return {
      ...drawn,
      landmarks: this.#landmarks.map(({ sprite, kind, x, y, frame }) => ({
        kind,
        x,
        y,
        frame,
        rect: this.#spriteRect(sprite),
      })),
      warpMarkers: this.#warpMarkers.map(({ sprite, x, y, frame }) => ({
        x,
        y,
        frame,
        rect: this.#spriteRect(sprite),
      })),
      post: { passes: this.#filters.map((b) => b.id), keyframe: this.#keyframe },
    };
  }

  /** A decor sprite's screen rect: bottom-left anchored (`decorSprite`), so its world box
   *  runs from (x, y − height) to (x + width, y). */
  #spriteRect(sprite: Sprite): ScreenRect {
    const topLeft = this.screenFor({ x: sprite.x, y: sprite.y - sprite.height });
    const bottomRight = this.screenFor({ x: sprite.x + sprite.width, y: sprite.y });
    return {
      x: topLeft.x,
      y: topLeft.y,
      w: bottomRight.x - topLeft.x,
      h: bottomRight.y - topLeft.y,
    };
  }

  get viewCount(): number {
    return this.#views.size;
  }

  /** Reconnect/teardown: drop every pooled view (no leaked sprites). */
  clear(): void {
    for (const view of this.#views.values()) view.destroy();
    this.#views.clear();
    this.#registry.reconcile([]);
  }

  destroy(): void {
    this.clear();
    // The wading clips share their base frames' sources: release them before the
    // provider's textures.
    this.#wade.clear();
    // #28c: provider textures (generated placeholders, or the hero sheet) are not in
    // the stage tree, so app.destroy(true) alone leaks them — release them explicitly first.
    this.#assets?.destroy?.();
    this.#assets = undefined;
    // The baked chunk textures are not in the atlas cache: release them explicitly.
    this.#chunks?.clear();
    this.#water = [];
    this.#drawnTerrain = undefined;
    // Decor sprites leave the stage before app.destroy(true), then the atlas is released.
    this.#clearDecor();
    if (this.#landmarksSheet !== undefined) {
      this.#landmarksSheet = undefined;
      releaseLandmarks();
    }
    // The filters, their lightmap and the LUTs are not in the stage tree either.
    this.#clearPostStack();
    this.#lightmap?.destroy(true);
    this.#lightmap = undefined;
    releaseLuts(this.#luts);
    this.#luts = new Map();
    this.#app?.canvas.removeEventListener('webglcontextrestored', this.#onContextRestored);
    this.#app?.destroy(true);
    this.#app = undefined;
  }
}

/** A texture over `base`'s source that hides the bottom `rows` rows of `base`'s orig
 *  rect and leaves the rest where it was: the frame and the trim both lose those rows
 *  from their bottom, the orig size stays. `base` is not changed. Frames are unrotated. */
export function sunkTexture(base: Texture, rows: number): Texture {
  const { frame, orig } = base;
  const trim = base.trim ?? new Rectangle(0, 0, orig.width, orig.height);
  const kept = Math.max(0, Math.min(trim.height, orig.height - rows - trim.y));
  return new Texture({
    source: base.source,
    frame: new Rectangle(frame.x, frame.y, frame.width, kept),
    orig: new Rectangle(0, 0, orig.width, orig.height),
    trim: new Rectangle(trim.x, trim.y, trim.width, kept),
  });
}

/** The clip cache the renderer draws wading characters from: a frame's height is its
 *  orig height, and destroying a clip leaves the source it shares with its base alive. */
export function createWadeClips(): WadeClips<Texture> {
  return new WadeClips<Texture>(
    (base) => base.orig.height,
    sunkTexture,
    (clipped) => clipped.destroy(false),
  );
}

/** The per-entity pass of a frame, in `entities` order: each entity that has a view is
 *  moved and posed, given its row z-order, and clipped to the depth it stands at in
 *  `map`'s shallow water. The water hides the bottom rows of its frame; its top edge and
 *  its position stay. An entity with no view is skipped. */
export function drawCharacters(
  views: ReadonlyMap<bigint, CharacterView>,
  entities: readonly RenderEntity[],
  map: TerrainSource | undefined,
  wade: WadeClips<Texture>,
): void {
  for (const e of entities) {
    const view = views.get(e.entityId);
    if (view === undefined) continue;
    view.update(e.x, e.y, e.action, e.facing);
    view.sprite.zIndex = zIndexForEntity(e.y);
    wade.apply(view.sprite, wadeDepth(map, e.x, e.y));
  }
}

/** Hold the sprite batcher to `MAX_BATCH_TEXTURES` (config.ts). Pixi re-reads the limit
 *  from the device on every context change, so this runs at init and after a restore. */
function capBatchTextures(app: Application): void {
  const { limits } = app.renderer;
  limits.maxBatchableTextures = Math.min(limits.maxBatchableTextures, MAX_BATCH_TEXTURES);
}

/** Load the terrain kit atlas, sampled `nearest` (Constraint 7a). A load failure is
 *  not fatal: the map draws the flat fallback. */
async function loadKit(): Promise<Spritesheet | undefined> {
  try {
    return await Assets.load<Spritesheet>(kitAtlasAsset(KIT_ATLAS_URL));
  } catch (err) {
    console.warn('render/world: terrain kit failed to load', err);
    return undefined;
  }
}

/** Load the hero atlas, sampled `nearest` like the kit. A load failure is not fatal:
 *  characters draw with the placeholder provider. */
async function loadHero(): Promise<HeroAtlas | undefined> {
  try {
    return await Assets.load<Spritesheet>(kitAtlasAsset(HERO_ATLAS_URL));
  } catch (err) {
    console.warn('render/world: hero atlas failed to load', err);
    return undefined;
  }
}

/** Load the landmarks atlas (wap-6), sampled `nearest` like the kit. A load failure is
 *  not fatal: no landmarks or warp markers are drawn. */
async function loadLandmarks(): Promise<Spritesheet | undefined> {
  try {
    return await Assets.load<Spritesheet>(kitAtlasAsset(LANDMARKS_ATLAS_URL));
  } catch (err) {
    console.warn('render/world: landmarks atlas failed to load', err);
    return undefined;
  }
}

function releaseLandmarks(): void {
  Assets.unload(LANDMARKS_ATLAS_URL).catch((err) =>
    console.warn('render/world: landmarks atlas failed to unload', err),
  );
}

/** Load every keyframe's LUT (`nearest`, constraint 7a). A missing one is not fatal: its
 *  absence fails the LUT pass, which plans the stack disabled. */
async function loadLuts(): Promise<Map<GradeKeyframe, Texture>> {
  const luts = new Map<GradeKeyframe, Texture>();
  await Promise.all(
    GRADE_KEYFRAMES.map(async (keyframe) => {
      try {
        const lut = await Assets.load<Texture>({
          src: lutUrl(keyframe),
          data: { scaleMode: 'nearest' },
        });
        luts.set(keyframe, lut);
      } catch (err) {
        console.warn(`render/world: ${keyframe} LUT failed to load`, err);
      }
    }),
  );
  return luts;
}

function releaseLuts(luts: ReadonlyMap<GradeKeyframe, Texture>): void {
  for (const keyframe of luts.keys()) {
    Assets.unload(lutUrl(keyframe)).catch((err) =>
      console.warn(`render/world: ${keyframe} LUT failed to unload`, err),
    );
  }
}

const lutUrl = (keyframe: GradeKeyframe): string => `assets/${LUT_FILE[keyframe]}`;

/** The ambient lightmap texture: a smooth gradient, so it samples linearly. */
function lightmapTexture(vignette: VignetteFalloff): Texture {
  const { w, h } = LIGHTMAP_SIZE;
  const pixels = lightmapPixels(w, h, vignette);
  return new Texture({
    source: new BufferImageSource({ resource: pixels, width: w, height: h, scaleMode: 'linear' }),
  });
}

/** Bake one chunk's static tiles into a texture with the cache's options. */
function bakeChunk(
  app: Application,
  kit: Spritesheet,
  chunk: Chunk,
  options: ChunkTextureOptions,
): Texture {
  const scratch = new Container();
  for (const tile of chunk.tiles) {
    const sprite = new Sprite(atlasTexture(kit, tile.frame));
    sprite.position.set((tile.x - chunk.x) * TILE_PX, (tile.y - chunk.y) * TILE_PX);
    scratch.addChild(sprite);
  }
  const texture = app.renderer.generateTexture({
    target: scratch,
    frame: new Rectangle(0, 0, chunk.w * TILE_PX, chunk.h * TILE_PX),
    ...chunkTextureRequest(options),
  });
  // The scratch sprites go; their textures belong to the atlas.
  scratch.destroy({ children: true });
  return texture;
}
