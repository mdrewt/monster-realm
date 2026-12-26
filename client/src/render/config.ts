// render/config.ts — render-only constants.
//
// SSOT for the renderer's pixels-per-tile and the remote watcher's buffer. The logical
// grid stays `game-core`'s integer tiles (resolution-agnostic); ONLY the renderer
// knows a pixel size, and it lives here ONCE — never hard-coded at a call site
// (the spec rejects a tile/sprite pixel size literal anywhere else). `STEP_MS`
// is NOT duplicated here: it is single-sourced from game-core via the wasm `step_ms()`
// export and injected.

/** Pixels per logical tile (the one configurable mapping; default ~32). */
export const TILE_PX = 32;

// ---------------------------------------------------------------------------
// Responsive viewport scaling — the framing window.
// These three are Drew-tunable FEEL numbers; the EARS criteria use them
// symbolically, so retuning them stays testable. They are consumed ONLY by
// `viewport.ts` (a pure core) — no Pixi type ever enters this module.
// (every constant is commented with WHAT it controls and WHY that value)
// ---------------------------------------------------------------------------

/** Shorter-axis tile count the chosen scale AIMS for.
 *  WHAT: deviceScale ≈ round(shorterAxisDevicePx / (TARGET × TILE_PX)).
 *  WHY 11: the shipped zones (Verdant Hollow 28×20, Tideglass Cove 32×20) are
 *  larger than the viewport and the follow camera (`camera.ts`) scrolls them, so
 *  ~11 tiles on the shorter axis frames the player's surroundings on a 16:9
 *  desktop while still leaving a monster sprite legible on a phone. */
export const TARGET_VISIBLE_TILES = 11;

/** Best-effort FLOOR on the shorter-axis visible-tile count.
 *  WHAT: lower bound of the admissible window — the scale is not allowed to
 *  zoom in past this while a larger integer scale is still admissible.
 *  WHY 7: fewer than 7 tiles on the shorter axis shows too little around the
 *  player to read the surroundings. BEST-EFFORT, not
 *  strict: `deviceScale >= 1` is a HARD floor (a sub-1 scale IS the blur bug
 *  this slice fixes), so below MIN × TILE_PX = 224 device px this yields. */
export const MIN_VISIBLE_TILES = 7;

/** STRICT CEILING on the shorter-axis visible-tile count.
 *  WHAT: upper bound of the admissible window — never show more than this.
 *  WHY 16: past ~16 tiles the 32-px placeholder sprites are too small to read
 *  on a laptop. Unlike MIN this is never violated: the ceiling is enforced by
 *  raising deviceScale, which the `>= 1` floor never opposes. */
export const MAX_VISIBLE_TILES = 16;

// ---------------------------------------------------------------------------
// Continuous UI scale — the chrome's half of the hybrid scale authority.
// Consumed ONLY by `viewport.ts`, which reduces them to `uiScale`. Tunable feel numbers.
// ---------------------------------------------------------------------------

/** Shorter CSS axis at which the chrome renders at its authored size (uiScale 1).
 *  WHAT: uiScale = shorterCssPx / UI_REFERENCE_CSS_PX, before the clamp.
 *  WHY 720: wf-1's token table and geometry are written at 1280x720. */
export const UI_REFERENCE_CSS_PX = 720;

/** Lower clamp on uiScale.
 *  WHAT: below a 630 CSS px shorter axis the chrome stops shrinking.
 *  WHY 0.875: body text (0.875rem) stays at 12.25 px, the smallest size the wf-1 table reads at. */
export const UI_SCALE_MIN = 0.875;

/** Upper clamp on uiScale.
 *  WHAT: above a 2160 CSS px shorter axis the chrome stops growing.
 *  WHY 3: a 4K window's body text is already 42 px; past it the frames only lose content. */
export const UI_SCALE_MAX = 3;

// ---------------------------------------------------------------------------
// The watcher — `remoteTimeline.ts` draws every remote from its dated moves, on the server clock.
// ---------------------------------------------------------------------------

/** How far behind the server clock's reading less Delta a watcher draws its remotes, in ms.
 *  WHAT: the watcher's render time (`renderTarget`, render/remoteTimeline.ts) is the server-time
 *  estimate less Delta less this buffer (`WATCHER_VALUES.bufferMs`).
 *  WHY 80: the operator's ruling on the replay's candidate buffers (decision issue
 *  https://github.com/mdrewt/monster-realm/issues/1068; docs/remote-timeline.md, "The replay and
 *  the candidate values"). Replayed on two recorded nights, the watcher at 80 ms draws fewer
 *  walk-backs on the slow and uneven links than at 20 ms (the 250 ms link's recoils 7.4 against
 *  19.4 per 100 events at 60 Hz) and starts a remote about 58 ms later on every link. The decision
 *  is recorded in docs/DECISIONS.md, "The watcher" (Its values) and "The server clock: write
 *  stamps, `Delta` and the offset". */
export const INTERP_FLAT_BUFFER_MS = 80;

/** Distance (Manhattan tiles) from where a remote is drawn at which its watcher places it
 *  instead of walking it there.
 *  WHAT: a remote this many tiles behind the tile its slots say it has reached, and a remote that
 *  has left whose move event starts this far or farther from the drawn position, are drawn at
 *  the tile.
 *  WHY 2: a remote one tile from its target is one step behind, and is walked. Two tiles or
 *  more is a stall delivered as one burst; walking that off at one tile per step would leave
 *  the remote behind a walker who never slows. */
export const REMOTE_SNAP_TILES = 2;

// ---------------------------------------------------------------------------
// Terrain renderer (wap-4) — consumed by `terrainLayout.ts` (pure) and `world.ts`.
// ---------------------------------------------------------------------------

/** Milliseconds each water animation frame is held.
 *  WHAT: frame index = floor(nowMs / WATER_FRAME_MS) mod frameCount (frame 0 under reduced motion).
 *  WHY 400: the kit's four water frames cycle in 1.6 s — a slow swell that reads as motion
 *  without flicker, and only one texture swap per 400 ms on the animated tiles. */
export const WATER_FRAME_MS = 400;

/** Edge length, in tiles, of one cached terrain chunk.
 *  WHAT: the static terrain is baked into one texture per CHUNK×CHUNK tile block (edge chunks clipped).
 *  WHY 16: a 16-tile chunk is 512 source px, so even at device scale 4 a chunk texture is
 *  2048 px — inside every WebGL2 max-texture size — while a 40×28 zone needs only 6 chunks. */
export const TERRAIN_CHUNK_TILES = 16;

/** Most textures the sprite batcher may sample in one draw call.
 *  WHAT: caps Pixi's `renderer.limits.maxBatchableTextures`; a batch that needs more textures
 *  is split into another draw call.
 *  WHY 4: Pixi's batch fragment shader picks its texture with an if/else chain as long as this
 *  limit, evaluated for every covered pixel. A hardware GPU does not notice, but a software
 *  rasteriser (SwiftShader: headless CI, or a player whose browser has no usable GPU) pays for
 *  the whole chain per pixel, and reports a limit of 32. Measured on a full-canvas zone under
 *  SwiftShader on 2 cores: limit 32 holds 30 to 39 fps, limit 4 holds 60 fps, with identical pixels.
 *  The world draws from about seven textures, so 4 costs at most two extra draw calls. */
export const MAX_BATCH_TEXTURES = 4;
