//! The movement world: a zone-tagged `TileMap` and the SOLE movement rule
//! `apply_move` — total, pure, deterministic, integer-tile. The server and
//! the client predictor both call THIS function, so prediction can never
//! numerically diverge from authority.

use crate::taming::{encounter_cost, EncounterHint, EncounterTable};
use crate::types::{
    action_code, action_from_code, dir_code, dir_from_code, ActionState, CharacterState, Direction,
    Millis, MoveInput, TileKind, TilePos,
};

/// Step duration / server tick cadence: one tile per `STEP_MS` ms. Defined ONCE
/// here; the M2 tick/queue consume it.
pub const STEP_MS: i64 = 200;

/// Bounded move-buffer cap (M2 anti-flood; the tick cadence is the real limit).
pub const MOVE_QUEUE_CAP: usize = 2;

/// How long, in ms, an accepted press or step keeps its direction held on the server with no
/// further press or step. A client sends a release when it lets go of its last direction; this bounds
/// a hold whose release never arrives (a closed tab, a lost link).
pub const HELD_TTL_MS: i64 = 2_000;

/// The most movement inputs a battle start admits from a battler
/// (`lock_allowance`), and so the most tiles a battler moves after the start: the
/// inputs a client had sent and not seen answered when the battle reached it.
pub const MAX_INPUTS_IN_FLIGHT: u8 = 2;

// The server's queue holds exactly that many. No fewer: the intake refuses a press
// above the cap with "queue full". No more: `lock_allowance` counts a queue kept
// at a battle start against this bound, so a longer queue would move a battler
// further than the bound.
const _: () = assert!(MOVE_QUEUE_CAP == MAX_INPUTS_IN_FLIGHT as usize);

/// Party size (slots 0..PARTY_SIZE) — single-sourced; the client + server consume it.
pub const PARTY_SIZE: u8 = 6;

/// The party-slot sentinel meaning "boxed" (not in the party).
pub const PARTY_SLOT_NONE: u8 = 255;

/// Why a party-slot assignment was rejected (pure; never stored or sent on wire).
///
/// Mirrors the `SwapError` pattern (`combat/types.rs`) — a typed error
/// with `Display` so the reducer can log and convert to `String` without losing
/// context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotError {
    /// `slot` is neither a valid party index (`0..PARTY_SIZE`) nor `PARTY_SLOT_NONE`.
    OutOfRange,
    /// `slot` is a valid party index but is already occupied by another monster.
    Occupied,
}

impl std::fmt::Display for SlotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SlotError::OutOfRange => write!(
                f,
                "slot out of range (0..{PARTY_SIZE} or {PARTY_SLOT_NONE} for box)"
            ),
            SlotError::Occupied => write!(f, "party slot already occupied"),
        }
    }
}

/// Legality check for a party-slot assignment (pure).
///
/// `PARTY_SLOT_NONE` (255, "box") is always legal. A party index must satisfy
/// `slot < PARTY_SIZE` and must not appear in `occupied_slots`. The caller must
/// provide only the PARTY slots (0..PARTY_SIZE) of OTHER monsters — boxed monsters
/// (`party_slot == PARTY_SLOT_NONE`) must be excluded from the slice.
///
/// # Errors
/// - `SlotError::OutOfRange` if `slot != PARTY_SLOT_NONE && slot >= PARTY_SIZE`.
/// - `SlotError::Occupied` if `slot` is a valid party index found in `occupied_slots`.
pub fn check_party_slot(slot: u8, occupied_slots: &[u8]) -> Result<(), SlotError> {
    if slot == PARTY_SLOT_NONE {
        return Ok(());
    }
    if slot >= PARTY_SIZE {
        return Err(SlotError::OutOfRange);
    }
    if occupied_slots.contains(&slot) {
        return Err(SlotError::Occupied);
    }
    Ok(())
}

/// The kind of wild encounter a tile can start (`TileMap::encounter_kind_at`,
/// `encounter_step_kind`). It is defined beside the terrain class table, which
/// maps each class to its kind.
pub use crate::types::EncounterKind;

/// The single M1 zone's hand-authored art (`zone_id = 0`). A `const`-style source
/// until M11 swaps in the Tiled→RON pipeline; the swap is localized to
/// `zone_0`.
// `~` = tall grass (walkable floor that can trigger a wild encounter, M8). Grass
// is placed only on interior `.` tiles NOT asserted plain by the world/zone_0
// tests: avoid spawn (1,1), (2,1), (3,3), (4,3), (1,0).
// Verdant Hollow (wap-8): 28x20, the original 10x7 block at x=0..9, y=0..6 plus the
// grown south and east. A twin of the authored RON's zone-0 rows — the two MUST stay
// equal (`zone_0_matches_authored_ron`, `wap8_4_*`); see the RON for the layout notes.
const ZONE_0_ROWS: &[&str] = &[
    "##########TTTTTTTTTTTTTTTTTT",
    "#........#TT^^TTTTT**TTTTTTT",
    "#.~~....~#T^wwwTTTT*TTT^^TTT",
    "#...##..=#TwwwwwTTTTTTTT^TTT",
    "#..~~...~#TTwwwTT*TTTTTTTTTT",
    "#......~~#TTTTTTTTT^^TTTTTTT",
    "###=######TTTTTT**TTTTTTTTTT",
    "T..=.*..~~~...TTT.....*..^TT",
    "T..=...~~~~~..TT....~~~...TT",
    "T*.=....~~~.......~~~~~~..*T",
    "T..==========.....~~~~.....T",
    "T.....^.....=====......^^..T",
    "TT..wwww.........=.....TT..T",
    "T..wwwwww..~~~...=....TTT..T",
    "T..wwwwww.~~~~~..=*........T",
    "T...wwww..~~~~...======....T",
    "T*.......^..~~.....^...=...T",
    "TT....TT.......**.....===..T",
    "TTT...TTT..^.........^....TT",
    "TTTTTTTTTTTTTTTTTTTTTTTTTTTT",
];

/// A zone-tagged, bounds-safe walkability grid (row-major).
///
/// `Serialize` is one-way only (no `Deserialize`): the map is never deserialized
/// back, so the `from_rows` parse-don't-validate constructor stays the sole way
/// to build an invariant-holding `TileMap`. The renderer receives the SAME map
/// the rule evaluates (visual-SSOT — a hard-coded TS map would visually desync)
/// through `client-wasm`'s `zone_map()`, which re-expresses it field by field
/// (plus `terrain` and `landmarks`) via the accessors below.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct TileMap {
    pub zone_id: u32,
    pub width: i32,
    pub height: i32,
    walkable: Vec<bool>,
    /// Parallel, row-major, SAME length as `walkable` — `true` where the tile's
    /// encounter kind is `Grass` (tall grass). Rides the one-way `Serialize` so
    /// the TS renderer's grass overlay marks the tiles the rule reads as `Grass`
    /// (visual-SSOT). The other encounter kinds have no layer of their own.
    grass: Vec<bool>,
    /// Parallel, row-major, SAME length as `walkable` — each tile's `TileKind`.
    /// `walkable` and `grass` are derived from the same glyph in the same loop;
    /// the renderer draws terrain from this layer (`terrain_at`), and the
    /// encounter rule reads a tile's kind from it (`encounter_kind_at`).
    terrain: Vec<TileKind>,
    /// M11c: warp overlay list — serializes through zone_map() wasm export
    /// (intentional ABI so the TS client always sees the warps field).
    /// `from_rows` produces `warps: vec![]`; `map_for` sets them from ZoneMapDef.
    pub warps: Vec<crate::content::WarpDef>,
}

impl TileMap {
    /// Build a map from string-art rows (one `TileKind` glyph per tile, see
    /// `TileKind::from_char`). Fails LOUD at
    /// the single offending site on ragged rows or an unknown tile char
    /// (parse-don't-validate, not a silent default).
    ///
    /// # Errors
    /// Returns `Err` if rows are ragged or contain an unknown tile glyph.
    pub fn from_rows(zone_id: u32, rows: &[&str]) -> Result<TileMap, String> {
        build_grid(zone_id, rows)
    }

    #[must_use]
    pub fn in_bounds(&self, p: TilePos) -> bool {
        p.x >= 0 && p.y >= 0 && p.x < self.width && p.y < self.height
    }

    /// An out-of-range tile is a WALL, never a panic (bounds-safe `get`).
    #[must_use]
    pub fn is_walkable(&self, p: TilePos) -> bool {
        if !self.in_bounds(p) {
            return false;
        }
        let idx = p.y as usize * self.width as usize + p.x as usize;
        self.walkable.get(idx).copied().unwrap_or(false)
    }

    /// `true` iff `p` is a tall-grass tile. Out-of-range → `false`, never a panic
    /// (mirrors `is_walkable`).
    #[must_use]
    pub fn is_grass(&self, p: TilePos) -> bool {
        if !self.in_bounds(p) {
            return false;
        }
        let idx = p.y as usize * self.width as usize + p.x as usize;
        self.grass.get(idx).copied().unwrap_or(false)
    }

    /// The tile's terrain class. Out-of-range → `None`, never a panic (mirrors
    /// `is_grass`); every in-bounds tile has a class.
    #[must_use]
    pub fn terrain_at(&self, p: TilePos) -> Option<TileKind> {
        if !self.in_bounds(p) {
            return None;
        }
        let idx = p.y as usize * self.width as usize + p.x as usize;
        self.terrain.get(idx).copied()
    }

    /// The tile's encounter kind: the kind of its terrain class
    /// (`TileKind::encounter_kind`), and `None` off the map (never a panic, like
    /// `terrain_at`, whose layer it reads).
    #[must_use]
    pub fn encounter_kind_at(&self, p: TilePos) -> EncounterKind {
        self.terrain_at(p)
            .map_or(EncounterKind::None, TileKind::encounter_kind)
    }

    /// Returns the warp whose `from` tile equals `p`, or `None`.
    /// Bounds-safe: out-of-range coordinates simply find no match.
    #[must_use]
    pub fn warp_at(&self, p: TilePos) -> Option<&crate::content::WarpDef> {
        self.warps.iter().find(|w| w.from == p)
    }
}

/// Pure trigger geometry: the encounter kind a move from `prev` to `next` enters.
/// It is the kind of the new tile when the position actually CHANGED (floor→grass,
/// grass→grass onto a NEW tile, a jump that MOVES), and `None` for a bump, a turn,
/// a standstill or a blocked move (all of which leave `prev == next`).
#[must_use]
pub fn encounter_step_kind(prev: TilePos, next: TilePos, map: &TileMap) -> EncounterKind {
    if prev == next {
        EncounterKind::None
    } else {
        map.encounter_kind_at(next)
    }
}

/// The warp a move from `prev` to `next` takes: the warp on the new tile when
/// the position actually changed, and `None` for a bump, a turn in place or a
/// standstill (all of which leave `prev == next`), so a character standing on a
/// warp tile is not sent through it again. The warp's own arrival tile is not
/// asked about.
#[must_use]
pub fn warp_step(prev: TilePos, next: TilePos, map: &TileMap) -> Option<&crate::content::WarpDef> {
    if prev == next {
        None
    } else {
        map.warp_at(next)
    }
}

/// How many more movement inputs a battle start admits from a player who has
/// `queued` moves accepted and not yet begun (the slots that start after the
/// battle does, `future_slots`; on the server's queue path, the queued inputs):
/// what is left of `MAX_INPUTS_IN_FLIGHT`, and 0 once there are that many.
/// Nothing past them is admitted.
#[must_use]
pub fn lock_allowance(queued: usize) -> u8 {
    u8::try_from(queued).map_or(0, |queued| MAX_INPUTS_IN_FLIGHT.saturating_sub(queued))
}

/// How long a turn in place lasts, in ms: a press of a direction the character does not face.
pub const TURN_MS: i64 = 150;

/// How long after the previous step's end a step in the same direction is still dated at that
/// end, in ms: a held walk whose next step arrives a little late keeps its cadence. It is also
/// the most a held step that arrives later is dated before its arrival (`next_held_slot`).
pub const ALLOW_MS: i64 = 50;

/// How late after the previous step's end a held step in the same direction may arrive and still
/// be dated `ALLOW_MS` before its arrival, in ms. Over the next `ALLOW_MS` that back-dating falls
/// to none, so a held step a whole step and `ALLOW_MS` late starts when it arrives.
pub const LATE_STEP_SPAN_MS: i64 = STEP_MS;

/// How far ahead of the server's present a move's slot may start, in ms: two steps sent and not
/// yet settled, then a turn. A slot that would start later is refused `"too early"`.
pub const TOO_EARLY_MS: i64 = 2 * STEP_MS + TURN_MS;

/// How long before its slot starts a step's effect (a warp) may act, in ms. An effect further
/// ahead waits, and a range check treats a character that far ahead as moving.
pub const EFFECT_LEAD_MS: i64 = 150;

/// The most inputs the server can accept past the newest own row a client has seen
/// (docs/remote-timeline.md, "The largest number of inputs accepted past the newest own row").
/// The encounter countdown holds a fire for one more input than this after any change a
/// client could not have seen, and shows its budget from one more step's cost than this away.
pub const ENCOUNTER_HORIZON: u8 = 3;

/// The grace the countdown sets when its inputs change other than by a step.
const COUNTDOWN_GRACE: u8 = ENCOUNTER_HORIZON + 1;

/// The countdown of a player's wild encounters: the `budget` left, in the units of
/// `taming::encounter_cost`; the `grace`, how many more accepted inputs start no battle; and
/// whether the player was `armed`, able to battle, when last asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Countdown {
    pub budget: u32,
    pub grace: u8,
    pub armed: bool,
}

impl Countdown {
    /// A countdown that starts on `budget`: not armed, with a full grace, so it starts no
    /// battle before a hint of it could have been published.
    #[must_use]
    pub const fn fresh(budget: u32) -> Self {
        Self {
            budget,
            grace: COUNTDOWN_GRACE,
            armed: false,
        }
    }
}

/// What one accepted input does to a `Countdown`: the countdown after it, and whether a wild
/// battle starts on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CountdownStep {
    pub next: Countdown,
    pub fires: bool,
}

/// One accepted input of a player whose countdown is `c`. `cost` is the input's
/// `taming::encounter_step_cost`, `relatched` whether the character, its zone or its lead level
/// is not the one the countdown last saw, and `reveal` the zone's `encounter_reveal`.
///
/// 1. `cost` comes off the budget, armed or not: an encounter a player cannot take is owed.
/// 2. The grace falls by 1, on a costed input and an uncosted one alike.
/// 3. A relatch sets the grace to `ENCOUNTER_HORIZON + 1`. With the budget at or under `reveal`,
///    `can_battle` is asked, once, and its answer is the new `armed`; an answer that arms a
///    countdown that was not armed sets the grace to `ENCOUNTER_HORIZON + 1` too. Above `reveal`
///    it is not asked and `armed` stays as it was.
/// 4. A battle starts when the input cost something and the budget and the grace are both 0
///    and the countdown is armed. The budget is left at 0: the caller draws the next one.
#[must_use]
pub fn countdown_step(
    c: Countdown,
    cost: u32,
    relatched: bool,
    reveal: u32,
    can_battle: impl FnOnce() -> bool,
) -> CountdownStep {
    let budget = c.budget.saturating_sub(cost);
    let mut grace = c.grace.saturating_sub(1);
    if relatched {
        grace = COUNTDOWN_GRACE;
    }
    let mut armed = c.armed;
    if budget <= reveal {
        let can = can_battle();
        if can && !armed {
            grace = COUNTDOWN_GRACE;
        }
        armed = can;
    }
    CountdownStep {
        next: Countdown {
            budget,
            grace,
            armed,
        },
        fires: cost > 0 && budget == 0 && grace == 0 && armed,
    }
}

/// How close to 0 a countdown's budget has to be before it is published in a zone whose
/// encounter table is `table`: `ENCOUNTER_HORIZON + 1` steps of the zone's dearest encounter
/// kind (`taming::encounter_cost` of its largest rate), at most `u32::MAX`. A zone with no
/// table, or with no rate above 0, reveals nothing above a budget of 0.
#[must_use]
pub fn encounter_reveal(table: Option<&EncounterTable>) -> u32 {
    let dearest = table
        .and_then(|t| t.rates.iter().map(|r| encounter_cost(r.rate)).max())
        .unwrap_or(0);
    dearest.saturating_mul(u32::from(COUNTDOWN_GRACE))
}

/// What a character's row publishes of countdown `c` in a zone whose `encounter_reveal` is
/// `reveal`: the budget and the grace of an armed countdown at or under `reveal`, and nothing
/// of any other.
#[must_use]
pub fn countdown_hint(c: Countdown, reveal: u32) -> Option<EncounterHint> {
    (c.armed && c.budget <= reveal).then_some(EncounterHint {
        left: c.budget,
        grace: c.grace,
    })
}

/// The latest a slot the server dated can end, measured from the server's present: a slot that
/// starts `TOO_EARLY_MS` ahead and lasts a step.
pub const MAX_SLOT_LEAD_MS: i64 = TOO_EARLY_MS + STEP_MS;

/// When the server applies an accepted movement input to a character.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MoveApply {
    /// The input waits in the character's queue and the zone tick applies one per tick.
    Tick,
    /// The reducer that accepts the input applies it, dated into a slot; the tick publishes.
    Accept,
}

/// The mode the server runs in: `Accept`. It pairs with the client's cadence sender, which sends
/// a held walk's steps at the end of its own slide (`VITE_MR_MOVE_SENDER`, default `cadence`);
/// with that client no walk is drawn past its corner. The tick samples moves that arrive on the
/// client's clock, so on a jittery link a watcher is shown more stand-stills than under `Tick`
/// (docs/remote-timeline.md, "The cadence sender: measured, in use").
pub const MOVE_APPLY: MoveApply = MoveApply::Accept;

/// What an accepted input does, as `apply_move` resolved it (`move_kind`).
///
/// Variants are TAIL-APPENDED only: the `SpacetimeType` derive encodes them positionally in
/// `move_intent.prev_kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub enum MoveKind {
    /// A move onto the next tile in a direction.
    Step(Direction),
    /// A turn in place to a direction.
    Turn(Direction),
    /// A step a wall stopped: the character faces the direction and keeps its tile.
    Bump(Direction),
    /// A hop along the facing, onto the next tile or in place.
    Jump,
}

impl MoveKind {
    /// How long a move of this kind occupies the character, in ms.
    #[must_use]
    pub const fn dur_ms(self) -> i64 {
        match self {
            MoveKind::Turn(_) => TURN_MS,
            MoveKind::Step(_) | MoveKind::Bump(_) | MoveKind::Jump => STEP_MS,
        }
    }
}

/// The time a move occupies a character: from `start_ms` for `dur_ms`, in server ms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Slot {
    pub start_ms: i64,
    pub dur_ms: i64,
    pub kind: MoveKind,
}

impl Slot {
    /// When the slot ends, in server ms.
    #[must_use]
    pub const fn end_ms(&self) -> i64 {
        self.start_ms.saturating_add(self.dur_ms)
    }
}

/// A move whose slot would start more than `TOO_EARLY_MS` after the server's present.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TooEarly;

impl std::fmt::Display for TooEarly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("too early")
    }
}

/// The start, in server ms, of the slot of move `this` accepted at `now_ms`, after the
/// character's previous slot `prev` (`None`: no move came before, and the slot starts now).
///
/// A step in the previous step's direction that arrives no later than `ALLOW_MS` after the
/// previous slot's end starts at that end, so a held walk keeps one step per `STEP_MS` though
/// its inputs arrive unevenly. Every other move starts when the previous slot ends, or now if
/// that has passed. Starts are therefore at least the previous move's duration apart. This dates
/// a press and every other input but a held step, which `next_held_slot` dates.
///
/// A previous slot that ends later than `now_ms + MAX_SLOT_LEAD_MS` was not dated by a clock
/// that reads `now_ms` (no slot this rule accepts ends later): it is ignored.
///
/// # Errors
/// `TooEarly` when the slot would start later than `now_ms + TOO_EARLY_MS`.
pub fn next_slot(prev: Option<Slot>, this: MoveKind, now_ms: i64) -> Result<i64, TooEarly> {
    slot_after(prev, now_ms, |prev| {
        let prev_end = prev.end_ms();
        if continues(prev.kind, this) && now_ms <= prev_end.saturating_add(ALLOW_MS) {
            prev_end
        } else {
            prev_end.max(now_ms)
        }
    })
}

/// The start, in server ms, of the slot of a held step (a `Step` input) whose move is `this`,
/// accepted at `now_ms` after the slot `prev`. A step in the previous step's direction that
/// arrives `late` ms after the previous slot's end is dated up to `ALLOW_MS` before its arrival,
/// never before that end: up to `ALLOW_MS` late it starts at the end, as `next_slot` dates it;
/// later it keeps all but `ALLOW_MS` of its gap; past `LATE_STEP_SPAN_MS` late the back-dating
/// falls by 1 ms for each ms later, to none at `LATE_STEP_SPAN_MS + ALLOW_MS`. The start never
/// jumps as the arrival moves. Every other move is dated as `next_slot` dates it, with the same filter and
/// the same refusal.
///
/// # Errors
/// `TooEarly` when the slot would start later than `now_ms + TOO_EARLY_MS`.
pub fn next_held_slot(prev: Option<Slot>, this: MoveKind, now_ms: i64) -> Result<i64, TooEarly> {
    slot_after(prev, now_ms, |prev| {
        let prev_end = prev.end_ms();
        let back = if continues(prev.kind, this) {
            let late = now_ms.saturating_sub(prev_end);
            let taper = LATE_STEP_SPAN_MS
                .saturating_add(ALLOW_MS)
                .saturating_sub(late);
            late.min(ALLOW_MS).min(taper).max(0)
        } else {
            0
        };
        prev_end.max(now_ms.saturating_sub(back))
    })
}

/// Whether a move of kind `this` continues the previous move `prev`: a step in its direction.
fn continues(prev: MoveKind, this: MoveKind) -> bool {
    matches!((prev, this), (MoveKind::Step(a), MoveKind::Step(b)) if a == b)
}

/// The dating rules' shared frame: no previous slot, or one the `MAX_SLOT_LEAD_MS` filter drops,
/// starts the slot now; otherwise `start_after` dates it after the previous slot, and a start
/// later than `now_ms + TOO_EARLY_MS` is refused.
fn slot_after(
    prev: Option<Slot>,
    now_ms: i64,
    start_after: impl FnOnce(Slot) -> i64,
) -> Result<i64, TooEarly> {
    let prev = prev.filter(|p| p.end_ms() <= now_ms.saturating_add(MAX_SLOT_LEAD_MS));
    let Some(prev) = prev else {
        return Ok(now_ms);
    };
    let start = start_after(prev);
    if start > now_ms.saturating_add(TOO_EARLY_MS) {
        return Err(TooEarly);
    }
    Ok(start)
}

/// What `input` did to a character, read off `apply_move`'s own result: `before` is the state
/// the input was applied to and `after` the state `apply_move` returned for it.
#[must_use]
pub fn move_kind(before: &CharacterState, input: MoveInput, after: &CharacterState) -> MoveKind {
    match input {
        MoveInput::Jump => MoveKind::Jump,
        MoveInput::Face(dir) if before.facing != dir => MoveKind::Turn(dir),
        MoveInput::Step(dir) | MoveInput::Face(dir) => {
            if after.pos == before.pos {
                MoveKind::Bump(dir)
            } else {
                MoveKind::Step(dir)
            }
        }
    }
}

/// A move applied and dated: the state after it, stamped with its slot's start, and the slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DatedMove {
    pub state: CharacterState,
    pub slot: Slot,
}

/// Apply `input` to `state` and date it after the character's previous slot `prev`, as the
/// server does when it accepts the input at `now_ms`: `apply_move` decides the move,
/// `move_kind` names what it did, and `next_held_slot` dates it for a `Step` input (the held
/// step) and `next_slot` for any other. The state returned carries the slot's start as
/// `move_started_at`. The server and the client's own prediction both date a move through this
/// one function.
///
/// # Errors
/// `TooEarly` when the slot would start later than `now_ms + TOO_EARLY_MS`.
pub fn apply_move_dated(
    state: &CharacterState,
    prev: Option<Slot>,
    input: MoveInput,
    map: &TileMap,
    now_ms: i64,
) -> Result<DatedMove, TooEarly> {
    let mut after = apply_move(state, input, map, Millis(now_ms));
    let kind = move_kind(state, input, &after);
    let start_ms = match input {
        MoveInput::Step(_) => next_held_slot(prev, kind, now_ms)?,
        MoveInput::Face(_) | MoveInput::Jump => next_slot(prev, kind, now_ms)?,
    };
    after.move_started_at = Millis(start_ms);
    Ok(DatedMove {
        state: after,
        slot: Slot {
            start_ms,
            dur_ms: kind.dur_ms(),
            kind,
        },
    })
}

/// Whether a slot that starts at `slot_start_ms` is still too far ahead of `now_ms` for its step
/// to count as taken: its warp waits, and a range check treats the character as moving.
#[must_use]
pub fn effect_is_early(slot_start_ms: i64, now_ms: i64) -> bool {
    slot_start_ms > now_ms.saturating_add(EFFECT_LEAD_MS)
}

/// When the effect of a step whose slot starts at `slot_start_ms` is due: `EFFECT_LEAD_MS`
/// before the slot starts. `effect_is_early` is true before that moment and false from it on.
#[must_use]
pub fn effect_due_ms(slot_start_ms: i64) -> i64 {
    slot_start_ms.saturating_sub(EFFECT_LEAD_MS)
}

/// How many of a character's latest two slots start after `now_ms`: `slot_start_ms` is the
/// latest slot's start and `prev_slot_start_ms` the start of the one before it. A battle start
/// passes the count to `lock_allowance`; a third slot ahead would leave the same allowance, 0.
#[must_use]
pub fn future_slots(slot_start_ms: i64, prev_slot_start_ms: i64, now_ms: i64) -> usize {
    usize::from(slot_start_ms > now_ms) + usize::from(prev_slot_start_ms > now_ms)
}

/// The single M1 zone (`zone_id = 0`). Its art is a compile-time invariant.
#[must_use]
pub fn zone_0() -> TileMap {
    TileMap::from_rows(0, ZONE_0_ROWS).expect("zone_0 art is valid")
}

/// The authoritative, guaranteed-walkable spawn for `zone_0` (one source of truth
/// for the server + tests; never hard-coded elsewhere).
#[must_use]
pub fn spawn() -> TilePos {
    TilePos { x: 1, y: 1 }
}

/// May a returning character be put back on `pos` of the zone whose current map
/// is `map`? Yes exactly when the tile is walkable in that map, which is also
/// the only thing `apply_move` asks of a destination tile. A warp tile
/// qualifies: a warp fires on the step onto it and its arrival tile is the tile
/// of the warp back, so a character that has just changed zone stands on one.
/// Another character on the tile is not asked about, because characters do not
/// block each other.
#[must_use]
pub fn can_resume_at(map: &TileMap, pos: TilePos) -> bool {
    map.is_walkable(pos)
}

// ===========================================================================
// M11a: build_grid (private), map_for, validate_zone_maps
// ===========================================================================

/// Private grid builder — the body formerly in `from_rows`. Produces a `TileMap`
/// with `warps: vec![]`; `map_for` sets the warps afterward from the ZoneMapDef.
fn build_grid(zone_id: u32, rows: &[&str]) -> Result<TileMap, String> {
    let height = i32::try_from(rows.len()).map_err(|_| "map too tall".to_string())?;
    let width = i32::try_from(rows.first().map_or(0, |r| r.chars().count()))
        .map_err(|_| "map too wide".to_string())?;
    let mut walkable = Vec::with_capacity((width * height).max(0) as usize);
    let mut grass = Vec::with_capacity((width * height).max(0) as usize);
    let mut terrain = Vec::with_capacity((width * height).max(0) as usize);
    for (y, row) in rows.iter().enumerate() {
        let row_len = i32::try_from(row.chars().count()).unwrap_or(i32::MAX);
        if row_len != width {
            return Err(format!(
                "ragged map: row {y} has width {row_len}, expected {width}"
            ));
        }
        for (x, c) in row.chars().enumerate() {
            let kind = TileKind::from_char(c).map_err(|e| format!("{e} at ({x},{y})"))?;
            walkable.push(kind.is_walkable());
            grass.push(kind.encounter_kind() == EncounterKind::Grass);
            terrain.push(kind);
        }
    }
    Ok(TileMap {
        zone_id,
        width,
        height,
        walkable,
        grass,
        terrain,
        warps: vec![],
    })
}

/// Build a `TileMap` for `zone_id` from the given `zone_maps` slice.
/// Sets the warp overlay from the matching `ZoneMapDef`.
///
/// # Errors
/// Returns `Err` (naming `zone_id`) if no matching `ZoneMapDef` is found,
/// or if the rows are ragged / contain an unknown glyph.
pub fn map_for(zone_id: u32, zone_maps: &[crate::content::ZoneMapDef]) -> Result<TileMap, String> {
    let def = zone_maps
        .iter()
        .find(|m| m.zone_id == zone_id)
        .ok_or_else(|| no_zone_map(zone_id))?;
    map_from_def(def)
}

/// The one "unknown zone" error text, shared by `map_for` and `ZoneTileMaps::get`.
fn no_zone_map(zone_id: u32) -> String {
    format!("no zone map for zone_id {zone_id}")
}

/// One `ZoneMapDef` → its `TileMap` (grid + warp overlay).
fn map_from_def(def: &crate::content::ZoneMapDef) -> Result<TileMap, String> {
    let row_refs: Vec<&str> = def.rows.iter().map(String::as_str).collect();
    let mut map = build_grid(def.zone_id, &row_refs)?;
    map.warps = def.warps.clone();
    Ok(map)
}

/// Every zone's `TileMap`, built ONCE from a `zone_maps` registry, so a caller
/// that needs a map repeatedly (the server's per-zone movement tick) borrows it
/// instead of rebuilding the grid each time. A pure value: game-core holds no
/// cache; the owner decides how long it lives.
///
/// `get(z)` is `map_for(z, zone_maps)` by reference — same map, same error
/// text, per zone: one zone's malformed rows fail only that zone's lookups.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZoneTileMaps {
    /// Registry order; `get` takes the FIRST match, like `map_for`.
    built: Vec<(u32, Result<TileMap, String>)>,
}

impl ZoneTileMaps {
    #[must_use]
    pub fn build(zone_maps: &[crate::content::ZoneMapDef]) -> Self {
        Self {
            built: zone_maps
                .iter()
                .map(|def| (def.zone_id, map_from_def(def)))
                .collect(),
        }
    }

    /// The prebuilt map for `zone_id`.
    ///
    /// # Errors
    /// Exactly `map_for`'s: `Err` naming `zone_id` if the registry has no such
    /// zone, or that zone's build error (ragged rows / unknown glyph).
    pub fn get(&self, zone_id: u32) -> Result<&TileMap, String> {
        self.built
            .iter()
            .find(|(id, _)| *id == zone_id)
            .ok_or_else(|| no_zone_map(zone_id))?
            .1
            .as_ref()
            .map_err(Clone::clone)
    }
}

/// Validate a `zone_maps` slice against the `zones` registry.
///
/// Checks (in order):
///
/// 1. All rows build valid TileMaps (well-formedness), then (check 1b) deep water
///    borders only water: every in-bounds 8-neighbour of a `DeepWater` tile is
///    `ShallowWater` or `DeepWater` — the shore band is shallow water's alone.
/// 2. zone_ids within zone_maps are unique.
/// 3. Every zone_id in zone_maps exists in the zones registry.
/// 4. Map dims ≤ ZoneDef bounds.
/// 5. Warp source tile is in-bounds and walkable in its own map.
/// 6. Warp to_zone exists in the zones registry.
/// 7. (check 6.5) Warp to_zone has a ZoneMapDef entry.
/// 8. Warp to_tile is walkable in the target map.
///
/// # Errors
/// Returns the first violation found.
pub fn validate_zone_maps(
    zone_maps: &[crate::content::ZoneMapDef],
    zones: &[crate::content::ZoneDef],
) -> Result<(), String> {
    let zone_ids: std::collections::HashSet<u32> = zones.iter().map(|z| z.id).collect();
    let map_zone_ids: std::collections::HashSet<u32> =
        zone_maps.iter().map(|m| m.zone_id).collect();

    // Check 1: build (and validate) all grids once; reused by checks 4 and 5–7.
    let built: Vec<TileMap> = zone_maps
        .iter()
        .map(|m| {
            let row_refs: Vec<&str> = m.rows.iter().map(String::as_str).collect();
            build_grid(m.zone_id, &row_refs)
                .map_err(|e| format!("zone_map zone_id {}: {}", m.zone_id, e))
        })
        .collect::<Result<_, _>>()?;

    // Check 1b: deep water borders only water.
    for (m, tile_map) in zone_maps.iter().zip(built.iter()) {
        check_deep_water_shore(m.zone_id, tile_map)?;
    }

    // Check 2: unique zone_id
    {
        let mut seen = std::collections::HashSet::new();
        for m in zone_maps {
            if !seen.insert(m.zone_id) {
                return Err(format!("zone_maps: duplicate zone_id {}", m.zone_id));
            }
        }
    }

    // Check 3: every zone_id in zones registry
    for m in zone_maps {
        if !zone_ids.contains(&m.zone_id) {
            return Err(format!(
                "zone_map has zone_id {} not found in zones registry",
                m.zone_id
            ));
        }
    }

    // Check 4: map dims <= ZoneDef bounds
    for (m, tile_map) in zone_maps.iter().zip(built.iter()) {
        if let Some(zone_def) = zones.iter().find(|z| z.id == m.zone_id) {
            let max_w = i32::try_from(zone_def.width).map_err(|_| {
                format!(
                    "zone_def zone_id {}: width {} out of i32 range",
                    m.zone_id, zone_def.width
                )
            })?;
            let max_h = i32::try_from(zone_def.height).map_err(|_| {
                format!(
                    "zone_def zone_id {}: height {} out of i32 range",
                    m.zone_id, zone_def.height
                )
            })?;
            if tile_map.width > max_w || tile_map.height > max_h {
                return Err(format!(
                    "zone_map zone_id {}: map {}×{} exceeds ZoneDef bounds {}×{}",
                    m.zone_id, tile_map.width, tile_map.height, zone_def.width, zone_def.height
                ));
            }
        }
    }

    // Checks 5–7: warp validation
    for (m, src_map) in zone_maps.iter().zip(built.iter()) {
        let mut seen_sources = std::collections::HashSet::new();
        for warp in &m.warps {
            // Check 5a: duplicate warp source positions are unreachable via warp_at (find returns first)
            if !seen_sources.insert(warp.from) {
                return Err(format!(
                    "zone_map zone_id {}: duplicate warp source {:?}",
                    m.zone_id, warp.from
                ));
            }

            // Check 5b: warp source in-bounds + walkable
            if !src_map.is_walkable(warp.from) {
                return Err(format!(
                    "zone_map zone_id {}: warp source {:?} is not walkable",
                    m.zone_id, warp.from
                ));
            }

            // Check 6: warp to_zone in zones registry
            if !zone_ids.contains(&warp.to_zone) {
                return Err(format!(
                    "zone_map zone_id {}: warp to_zone {} not in zones registry",
                    m.zone_id, warp.to_zone
                ));
            }

            // Check 6.5: warp to_zone has a ZoneMapDef
            if !map_zone_ids.contains(&warp.to_zone) {
                return Err(format!(
                    "zone_map zone_id {}: warp to_zone {} exists in zones registry but has no ZoneMapDef",
                    m.zone_id, warp.to_zone
                ));
            }

            // Check 7: warp to_tile walkable in target map
            let target_idx = zone_maps
                .iter()
                .position(|x| x.zone_id == warp.to_zone)
                .unwrap(); // guaranteed by check 6.5
            if !built[target_idx].is_walkable(warp.to_tile) {
                return Err(format!(
                    "zone_map zone_id {}: warp to_tile {:?} in zone {} is not walkable",
                    m.zone_id, warp.to_tile, warp.to_zone
                ));
            }
        }
    }

    Ok(())
}

/// Check 1b of `validate_zone_maps`: a `DeepWater` tile may border only water, so
/// the shore band (where water meets land) is always shallow water's. Every
/// IN-BOUNDS tile of the 3×3 window around each deep tile must be
/// `ShallowWater` or `DeepWater`; a tile off the map is not a neighbour (a sea may
/// run off the edge — there is no land there to meet). Names the deep tile and
/// the first offending neighbour in row-major order.
fn check_deep_water_shore(zone_id: u32, map: &TileMap) -> Result<(), String> {
    for y in 0..map.height {
        for x in 0..map.width {
            let p = TilePos { x, y };
            if map.terrain_at(p) != Some(TileKind::DeepWater) {
                continue;
            }
            for ny in (y - 1)..=(y + 1) {
                for nx in (x - 1)..=(x + 1) {
                    let q = TilePos { x: nx, y: ny };
                    match map.terrain_at(q) {
                        None | Some(TileKind::ShallowWater | TileKind::DeepWater) => {}
                        Some(
                            kind @ (TileKind::Floor
                            | TileKind::Wall
                            | TileKind::TallGrass
                            | TileKind::Path
                            | TileKind::Sand
                            | TileKind::Rock
                            | TileKind::Tree
                            | TileKind::Bush),
                        ) => {
                            return Err(format!(
                                "zone_map zone_id {zone_id}: deep water at {p:?} borders non-water {kind:?} at {q:?}"
                            ));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// The SOLE movement rule — total, pure, deterministic. A bump (blocked step) or a
/// blocked jump is a legal no-op, never an `Err`. `move_started_at` is stamped on
/// EVERY call.
///
/// `Face(dir)` is a press: a character that does not face `dir` turns to it and
/// stays on its tile, `Idle`; one that already faces `dir` takes exactly the
/// `Step(dir)` path. The choice is made here, against the facing left by the
/// inputs applied ahead of it, so the server's drain and the client's replay
/// decide it alike.
#[must_use]
pub fn apply_move(
    state: &CharacterState,
    input: MoveInput,
    map: &TileMap,
    now: Millis,
) -> CharacterState {
    let mut next = *state;
    next.move_started_at = now;
    match input {
        MoveInput::Face(dir) if state.facing != dir => {
            next.facing = dir; // a turn in place: the tile is kept
            next.action = ActionState::Idle;
        }
        // One arm for a step and for a press of the faced direction, so the two
        // cannot drift apart.
        MoveInput::Step(dir) | MoveInput::Face(dir) => {
            next.facing = dir; // you always turn to face, even into a wall
            let target = state.pos.step(dir);
            if map.is_walkable(target) {
                next.pos = target;
                next.action = ActionState::Walking;
            } else {
                next.action = ActionState::Idle; // bump: a legal no-op
            }
        }
        MoveInput::Jump => {
            next.action = ActionState::Jumping;
            let target = state.pos.step(state.facing); // facing unchanged
            if map.is_walkable(target) {
                next.pos = target;
            }
            // blocked jump = hop in place
        }
    }
    // Invariant: an in-bounds character stays in-bounds (vacuous for an already
    // out-of-bounds state — apply_move must remain total over arbitrary input).
    debug_assert!(
        !map.in_bounds(state.pos) || map.in_bounds(next.pos),
        "apply_move must keep an in-bounds character in-bounds"
    );
    next
}

/// Flat-code parity helper over `zone_0()`: shared by the native bin and the wasm
/// export so the movement-parity eval compares the SAME `apply_move` compiled for
/// two targets, not two encodings. Returns `[x, y, facing_code, action_code]`.
///
/// # Errors
/// Returns `Err` if any of `facing`, `action`, or `step_dir` (when `input_kind == 0`)
/// is not a valid code — fail-loud parity with the serde path (`apply_move` wasm export).
#[allow(clippy::too_many_arguments)]
pub fn apply_move_coded(
    x: i32,
    y: i32,
    facing: u8,
    action: u8,
    started_ms: i64,
    input_kind: u8,
    step_dir: u8,
    now_ms: i64,
) -> Result<[i32; 4], String> {
    let state = CharacterState {
        pos: TilePos { x, y },
        facing: dir_from_code(facing).ok_or_else(|| format!("invalid facing code: {facing}"))?,
        action: action_from_code(action).ok_or_else(|| format!("invalid action code: {action}"))?,
        move_started_at: Millis(started_ms),
    };
    let input = if input_kind == 0 {
        MoveInput::Step(
            dir_from_code(step_dir).ok_or_else(|| format!("invalid step_dir code: {step_dir}"))?,
        )
    } else {
        MoveInput::Jump
    };
    let out = apply_move(&state, input, &zone_0(), Millis(now_ms));
    Ok([
        out.pos.x,
        out.pos.y,
        i32::from(dir_code(out.facing)),
        i32::from(action_code(out.action)),
    ])
}

#[cfg(test)]
mod tests {
    use super::{
        apply_move, map_for, spawn, validate_zone_maps, zone_0, TileMap, ZoneTileMaps,
        MOVE_QUEUE_CAP, STEP_MS, ZONE_0_ROWS,
    };
    use crate::content::{HealLocationDef, NpcDef, WarpDef, ZoneDef, ZoneMapDef};
    use crate::types::{ActionState, CharacterState, Direction, Millis, MoveInput, TilePos};
    use proptest::prelude::*;

    // -----------------------------------------------------------------------
    // map_for, warp_at, validate_zone_maps
    //
    // -----------------------------------------------------------------------

    // --- helper: minimal zone registry for fixture use ---------------------

    fn zone_def(id: u32, width: u32, height: u32) -> ZoneDef {
        ZoneDef {
            id,
            name: format!("Zone{id}"),
            width,
            height,
        }
    }

    fn zone_map_def(zone_id: u32, rows: Vec<&str>, warps: Vec<WarpDef>) -> ZoneMapDef {
        ZoneMapDef {
            zone_id,
            rows: rows.into_iter().map(String::from).collect(),
            warps,
        }
    }

    fn walkable_rows_3x3() -> Vec<String> {
        vec!["...".to_string(), "...".to_string(), "...".to_string()]
    }

    // -----------------------------------------------------------------------
    // Backward-compat guard — from_rows must keep warps empty.
    // -----------------------------------------------------------------------

    /// Criterion: `from_rows` stays unchanged and keeps `warps = []` (backward compat).
    /// Kills: any impl that sets warps on a from_rows-built TileMap.
    #[test]
    fn from_rows_still_produces_empty_warps() {
        let map = TileMap::from_rows(0, &["...", "...", "..."]).unwrap();
        assert!(
            map.warps.is_empty(),
            "from_rows must keep warps empty for backward compat"
        );
    }

    // -----------------------------------------------------------------------
    // map_for tests
    // -----------------------------------------------------------------------

    /// Criterion: map_for(0, …) produces the SAME walkable grid as zone_0().
    /// Kills: an impl that builds zone_0 differently from from_rows / ZONE_0_ROWS.
    /// A SetMove replayed from different art rows would land on a different tile.
    #[test]
    fn map_for_zone_0_matches_zone_0_art() {
        let rows_strs: Vec<String> = ZONE_0_ROWS.iter().map(|s| s.to_string()).collect();
        let zone_maps = vec![ZoneMapDef {
            zone_id: 0,
            rows: rows_strs,
            warps: vec![],
        }];
        let via_map_for = map_for(0, &zone_maps).expect("map_for(0) must succeed");
        let canonical = zone_0();
        // Grid parity: every (x, y) must agree on walkability and width/height.
        assert_eq!(
            via_map_for.width, canonical.width,
            "width must match zone_0()"
        );
        assert_eq!(
            via_map_for.height, canonical.height,
            "height must match zone_0()"
        );
        for y in 0..canonical.height {
            for x in 0..canonical.width {
                let p = TilePos { x, y };
                assert_eq!(
                    via_map_for.is_walkable(p),
                    canonical.is_walkable(p),
                    "is_walkable mismatch at ({x},{y})"
                );
                assert_eq!(
                    via_map_for.is_grass(p),
                    canonical.is_grass(p),
                    "is_grass mismatch at ({x},{y})"
                );
            }
        }
    }

    /// zone_0() SSOT (ZONE_0_ROWS in code) MUST match the
    /// authored RON in `content/zone_maps/000-core.ron` (loaded via load_zone_maps).
    ///
    /// Kill target: an edit to ZONE_0_ROWS WITHOUT updating the RON (or vice
    /// versa).
    #[test]
    fn zone_0_matches_authored_ron() {
        let zone_maps = crate::content::load_zone_maps()
            .expect("embedded zone_maps RON must parse (content/zone_maps/000-core.ron)");
        let via_ron = map_for(0, &zone_maps).expect(
            "zone 0 must have a ZoneMapDef in the embedded RON (content/zone_maps/000-core.ron)",
        );
        let canonical = zone_0();

        // Grid parity (width / height / every tile walkable + grass flag).
        assert_eq!(
            via_ron.width, canonical.width,
            "zone_0 code width != authored RON width — ZONE_0_ROWS and the RON have drifted"
        );
        assert_eq!(
            via_ron.height, canonical.height,
            "zone_0 code height != authored RON height — ZONE_0_ROWS and the RON have drifted"
        );
        for y in 0..canonical.height {
            for x in 0..canonical.width {
                let p = TilePos { x, y };
                assert_eq!(
                    via_ron.is_walkable(p),
                    canonical.is_walkable(p),
                    "walkability mismatch at ({x},{y}) between ZONE_0_ROWS (code) and the \
                     authored RON — one was changed without the other (12.5f-1 drift gate)"
                );
                assert_eq!(
                    via_ron.is_grass(p),
                    canonical.is_grass(p),
                    "grass mismatch at ({x},{y}) between ZONE_0_ROWS (code) and the \
                     authored RON — one was changed without the other (12.5f-1 drift gate)"
                );
            }
        }

        // Warp parity: zone_0() has warps:vec![] (code constant); the RON has the
        // (1,5)→zone1 warp (qf-15 moved it off elder_oak's home tile (5,5)). Assert
        // that the RON-loaded map carries that warp, and record the known delta
        // (zone_0() intentionally omits warps — it is a pre-M11 convenience
        // function; map_for is the authoritative path).
        assert!(
            via_ron.warp_at(TilePos { x: 1, y: 5 }).is_some(),
            "the authored RON zone 0 must have a warp at (1,5) — \
             kill target: RON that silently removed the zone-crossing warp"
        );
    }

    /// Criterion: map_for(99, …) errors and names "99" in the message.
    /// Kills: an impl that returns a generic error without naming the zone_id.
    #[test]
    fn map_for_unknown_zone_errors() {
        let rows_strs: Vec<String> = ZONE_0_ROWS.iter().map(|s| s.to_string()).collect();
        let zone_maps = vec![ZoneMapDef {
            zone_id: 0,
            rows: rows_strs,
            warps: vec![],
        }];
        let err = map_for(99, &zone_maps).unwrap_err();
        assert!(
            err.contains("99"),
            "error must name the missing zone_id (99), got: {err}"
        );
    }

    /// Criterion: map_for(0, &[]) errors and names "0" in the message.
    /// Kills: an impl that returns a generic "no maps" error without the id.
    #[test]
    fn map_for_error_names_missing_zone_id() {
        let err = map_for(0, &[]).unwrap_err();
        assert!(
            err.contains("0"),
            "error must name the missing zone_id (0), got: {err}"
        );
    }

    // -----------------------------------------------------------------------
    // ZoneTileMaps — the build-once table is `map_for` by reference
    // -----------------------------------------------------------------------

    /// For every shipped zone (and one absent id) `ZoneTileMaps::get` returns
    /// exactly what `map_for` builds fresh — grid, terrain and warps.
    #[test]
    fn zone_tile_maps_get_equals_map_for_on_shipped_content() {
        let zone_maps = crate::content::load_zone_maps().expect("zone-maps content must load");
        assert!(!zone_maps.is_empty(), "shipped content has zones");
        let table = ZoneTileMaps::build(&zone_maps);
        let absent = zone_maps.iter().map(|m| m.zone_id).max().unwrap_or(0) + 1;
        for zone_id in zone_maps.iter().map(|m| m.zone_id).chain([absent]) {
            assert_eq!(
                table.get(zone_id).cloned(),
                map_for(zone_id, &zone_maps),
                "zone {zone_id}"
            );
        }
    }

    /// Error behaviour is per zone and identical to `map_for`: a malformed zone
    /// fails only its own lookups, a duplicate id resolves to the FIRST def, and
    /// an unknown id names itself.
    #[test]
    fn zone_tile_maps_get_matches_map_for_errors_and_first_match() {
        let zone_maps = vec![
            zone_map_def(0, vec!["...", "..."], vec![]),
            zone_map_def(1, vec!["...", ".."], vec![]), // ragged
            zone_map_def(2, vec![".?."], vec![]),       // unknown glyph
            zone_map_def(0, vec!["#"], vec![]),         // duplicate id, shadowed
        ];
        let table = ZoneTileMaps::build(&zone_maps);
        for zone_id in [0, 1, 2, 99] {
            assert_eq!(
                table.get(zone_id).cloned(),
                map_for(zone_id, &zone_maps),
                "zone {zone_id}"
            );
        }
        assert_eq!(table.get(0).map(|m| m.width), Ok(3));
        assert!(table.get(1).is_err() && table.get(2).is_err());
        assert_eq!(table.get(99), Err("no zone map for zone_id 99".to_string()));
    }

    // -----------------------------------------------------------------------
    // warp_at tests
    // -----------------------------------------------------------------------

    /// Criterion: warp_at(warp.from) returns Some(&warp) with the correct to_zone.
    /// Kills: an impl that stores warps but never indexes them, or indexes by wrong key.
    #[test]
    fn warp_at_returns_warp_on_source_tile() {
        let warp = WarpDef {
            from: TilePos { x: 2, y: 1 },
            to_zone: 7,
            to_tile: TilePos { x: 1, y: 1 },
        };
        let zone_maps = vec![ZoneMapDef {
            zone_id: 0,
            rows: walkable_rows_3x3(),
            warps: vec![warp.clone()],
        }];
        let map = map_for(0, &zone_maps).expect("map_for must succeed");
        let found = map.warp_at(TilePos { x: 2, y: 1 });
        assert!(found.is_some(), "warp_at source tile must return Some");
        let found = found.unwrap();
        assert_eq!(found.to_zone, 7, "to_zone must match");
        assert_eq!(found.to_tile, TilePos { x: 1, y: 1 }, "to_tile must match");
        assert_eq!(found.from, TilePos { x: 2, y: 1 }, "from must match");
    }

    /// Criterion: warp_at on a tile with no warp returns None.
    /// Kills: an impl that always returns Some or a wrong default.
    #[test]
    fn warp_at_returns_none_for_non_warp_tile() {
        let zone_maps = vec![ZoneMapDef {
            zone_id: 0,
            rows: walkable_rows_3x3(),
            warps: vec![WarpDef {
                from: TilePos { x: 2, y: 2 },
                to_zone: 1,
                to_tile: TilePos { x: 1, y: 1 },
            }],
        }];
        let map = map_for(0, &zone_maps).expect("map_for must succeed");
        // Tile (0, 0) has no warp
        assert!(
            map.warp_at(TilePos { x: 0, y: 0 }).is_none(),
            "warp_at on a non-warp tile must return None"
        );
    }

    /// Criterion: warp_at with out-of-bounds coords returns None and never panics.
    /// Kills: any impl that does an unchecked array index on the coordinate.
    #[test]
    fn warp_at_returns_none_off_map() {
        let zone_maps = vec![ZoneMapDef {
            zone_id: 0,
            rows: walkable_rows_3x3(),
            warps: vec![],
        }];
        let map = map_for(0, &zone_maps).expect("map_for must succeed");
        assert!(
            map.warp_at(TilePos { x: -1, y: -1 }).is_none(),
            "out-of-bounds warp_at must return None"
        );
        assert!(
            map.warp_at(TilePos {
                x: i32::MAX,
                y: i32::MAX
            })
            .is_none(),
            "extreme out-of-bounds warp_at must return None"
        );
    }

    // -----------------------------------------------------------------------
    // TileMap ABI gate: the warps field must survive serialization
    // -----------------------------------------------------------------------

    /// Criterion: serializing a TileMap includes the "warps" key so M11c clients
    /// always see the field. Kills: an impl that skips warps in serde(skip) or
    /// forgets to add the field to the serializable struct.
    #[test]
    fn tilemap_serialize_shape_has_warps_field() {
        // zone_0() has warps = [] after TileMap gains the warps field.
        // Serialize with RON (the only serde format available in game-core).
        let serialized = ron::to_string(&zone_0()).expect("zone_0() must serialize to RON");
        assert!(
            serialized.contains("warps"),
            "TileMap serialization must include warps field for M11c ABI; got: {serialized}"
        );
    }

    // -----------------------------------------------------------------------
    // validate_zone_maps TEETH tests
    //
    // Proof-of-teeth message pattern mirrors the content.rs precedent:
    // "TEETH: <what was violated> must be rejected, but validation passed"
    // -----------------------------------------------------------------------

    /// TEETH: ragged rows (differing row widths) must be rejected.
    /// Kills: an impl that calls build_grid on rows without propagating its Err.
    #[test]
    fn validate_zone_maps_teeth_ragged_rows() {
        let zone_maps = vec![zone_map_def(
            0,
            vec!["...", ".."], // ragged: width 3 then 2
            vec![],
        )];
        let zones = vec![zone_def(0, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: ragged rows must be rejected, but validation passed"
        );
    }

    /// TEETH: two ZoneMapDef entries with the same zone_id must be rejected.
    /// Kills: an impl that skips duplicate-id checks.
    #[test]
    fn validate_zone_maps_teeth_duplicate_zone_id() {
        let zone_maps = vec![
            zone_map_def(0, vec!["..."], vec![]),
            zone_map_def(0, vec!["..."], vec![]), // same id
        ];
        let zones = vec![zone_def(0, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: duplicate zone_id in zone_maps must be rejected, but validation passed"
        );
    }

    /// TEETH: a zone_id not present in the zones registry must be rejected.
    /// Kills: an impl that skips cross-registry presence checks.
    #[test]
    fn validate_zone_maps_teeth_zone_id_not_in_registry() {
        let zone_maps = vec![zone_map_def(99, vec!["..."], vec![])];
        let zones = vec![zone_def(0, 10, 10), zone_def(1, 10, 10)]; // only 0 and 1
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: zone_id 99 not in zones registry must be rejected, but validation passed"
        );
    }

    /// TEETH: a warp whose to_zone doesn't exist in the zones registry must be rejected.
    /// Kills: an impl that validates zone_id membership but skips warp target checks.
    #[test]
    fn validate_zone_maps_teeth_dangling_warp_to_zone() {
        let zone_maps = vec![zone_map_def(
            0,
            vec!["...", "..."],
            vec![WarpDef {
                from: TilePos { x: 1, y: 1 },
                to_zone: 99, // not in zones registry
                to_tile: TilePos { x: 1, y: 1 },
            }],
        )];
        let zones = vec![zone_def(0, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: warp to_zone=99 not in zones registry must be rejected, but validation passed"
        );
    }

    /// TEETH: a warp to_zone that exists in zones but has no ZoneMapDef must be rejected.
    /// Kills: an impl that checks zone membership but misses the 6.5 map-presence check.
    #[test]
    fn validate_zone_maps_teeth_warp_to_zone_no_map() {
        // zone 1 exists in zones, but there is no ZoneMapDef for it
        let zone_maps = vec![zone_map_def(
            0,
            vec!["...", "..."],
            vec![WarpDef {
                from: TilePos { x: 1, y: 1 },
                to_zone: 1,
                to_tile: TilePos { x: 1, y: 1 },
            }],
        )];
        let zones = vec![zone_def(0, 10, 10), zone_def(1, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: warp to_zone=1 has no ZoneMapDef (check 6.5) must be rejected, but validation passed"
        );
    }

    /// TEETH: a warp whose to_tile is a wall (not walkable) in the target map must be rejected.
    /// Kills: an impl that validates warp presence but skips target-tile walkability.
    #[test]
    fn validate_zone_maps_teeth_warp_target_not_walkable() {
        // zone 1 has a wall border; (0,0) is a wall
        let zone_maps = vec![
            zone_map_def(
                0,
                vec!["...", "..."],
                vec![WarpDef {
                    from: TilePos { x: 1, y: 1 },
                    to_zone: 1,
                    to_tile: TilePos { x: 0, y: 0 }, // wall in zone 1
                }],
            ),
            zone_map_def(1, vec!["###", "#.#", "###"], vec![]), // (0,0) is '#'
        ];
        let zones = vec![zone_def(0, 10, 10), zone_def(1, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: warp to_tile (0,0) is a wall in target zone — must be rejected, but validation passed"
        );
    }

    /// TEETH: a warp whose source tile (from) is a wall in its own map must be rejected.
    /// Kills: an impl that only checks the target but skips the source-tile walkability.
    #[test]
    fn validate_zone_maps_teeth_warp_source_not_walkable() {
        // zone 0 has a wall at (0,0); warp source is that wall
        let zone_maps = vec![
            zone_map_def(
                0,
                vec!["###", "#.#", "###"], // (0,0) is '#'
                vec![WarpDef {
                    from: TilePos { x: 0, y: 0 }, // wall — invalid warp source
                    to_zone: 1,
                    to_tile: TilePos { x: 1, y: 1 },
                }],
            ),
            zone_map_def(1, vec!["...", "...", "..."], vec![]),
        ];
        let zones = vec![zone_def(0, 10, 10), zone_def(1, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: warp from tile (0,0) is a wall — must be rejected, but validation passed"
        );
    }

    /// TEETH: a map whose dimensions exceed the zone_def bounds must be rejected.
    /// Kills: an impl that builds the grid but skips the dims ≤ ZoneDef check.
    #[test]
    fn validate_zone_maps_teeth_oversize_map() {
        // zone_def says 3×3 but the map is 5 columns × 2 rows
        let zone_maps = vec![zone_map_def(
            0,
            vec![".....", "....."], // 5 wide × 2 tall
            vec![],
        )];
        // zone_def declares 3×3 — the map is WIDER than allowed
        let zones = vec![zone_def(0, 3, 3)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "TEETH: map 5×2 exceeds zone_def 3×3 — must be rejected, but validation passed"
        );
    }

    // -----------------------------------------------------------------------
    // Red-team gating tests
    // -----------------------------------------------------------------------

    /// Gate: validate_zone_maps must reject two warps with the same 'from' tile.
    ///
    /// warp_at uses iter().find() and returns the FIRST match. If two WarpDefs
    /// share the same `from` position, the second is silently unreachable — the
    /// player can never trigger it. An authoring error that creates a shadowed warp
    /// must be caught at validation time, not silently lost at runtime.
    ///
    /// Kills: any impl that allows duplicate warp source positions to pass
    /// validate_zone_maps.
    #[test]
    fn validate_zone_maps_rejects_duplicate_warp_source() {
        let zone_maps = vec![
            zone_map_def(
                0,
                vec!["...", "...", "..."],
                vec![
                    WarpDef {
                        from: TilePos { x: 1, y: 1 },
                        to_zone: 1,
                        to_tile: TilePos { x: 1, y: 1 },
                    },
                    WarpDef {
                        from: TilePos { x: 1, y: 1 }, // duplicate source — shadows first
                        to_zone: 1,
                        to_tile: TilePos { x: 2, y: 2 },
                    },
                ],
            ),
            zone_map_def(1, vec!["...", "...", "..."], vec![]),
        ];
        let zones = vec![zone_def(0, 10, 10), zone_def(1, 10, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_err(),
            "duplicate warp source (1,1) in same zone must be rejected (second warp is silently shadowed by warp_at)"
        );
    }

    // -----------------------------------------------------------------------
    // Proptest: warp_at is bounds-safe over arbitrary coordinates
    // -----------------------------------------------------------------------

    proptest! {
        /// Criterion: warp_at never panics for any i32 coordinate pair.
        /// Kills: any impl with an unchecked array index on the warp lookup.
        #[test]
        fn warp_at_never_panics(x in any::<i32>(), y in any::<i32>()) {
            let rows_strs: Vec<String> = ZONE_0_ROWS.iter().map(|s| s.to_string()).collect();
            let zone_maps = vec![ZoneMapDef {
                zone_id: 0,
                rows: rows_strs,
                warps: vec![WarpDef {
                    from: TilePos { x: 2, y: 1 },
                    to_zone: 1,
                    to_tile: TilePos { x: 1, y: 1 },
                }],
            }];
            let map = map_for(0, &zone_maps).unwrap();
            // Must not panic over any coordinate — correct assertion in block-body form
            let _result = map.warp_at(TilePos { x, y });
        }
    }

    fn at(x: i32, y: i32, facing: Direction) -> CharacterState {
        CharacterState {
            pos: TilePos { x, y },
            facing,
            action: ActionState::Idle,
            move_started_at: Millis(0),
        }
    }

    #[test]
    fn from_rows_rejects_ragged() {
        assert!(TileMap::from_rows(0, &["...", ".."]).is_err());
    }

    #[test]
    fn from_rows_rejects_unknown_char() {
        assert!(TileMap::from_rows(0, &["..X"]).is_err());
    }

    #[test]
    fn spawn_is_walkable_in_zone_0() {
        assert!(zone_0().is_walkable(spawn()));
    }

    /// A walkable tile resumes, warp tiles included; a blocking tile and a tile
    /// outside the map do not.
    ///
    /// kills: `can_resume_at` constant true or false, a warp tile refused.
    #[test]
    fn sr11_a_character_resumes_only_on_a_walkable_tile() {
        let map =
            map_for(0, &crate::content::load_zone_maps().expect("zone maps")).expect("zone 0");
        assert!(super::can_resume_at(&map, spawn()), "floor");
        let warp = map.warps.first().expect("zone 0 has a warp").from;
        assert!(
            super::can_resume_at(&map, warp),
            "a warp tile is where a warp arrives"
        );
        assert!(!super::can_resume_at(&map, tp(0, 0)), "a wall");
        assert!(!super::can_resume_at(&map, tp(-1, 1)), "west of the map");
        assert!(
            !super::can_resume_at(&map, tp(1, map.height)),
            "south of the map"
        );
    }

    #[test]
    fn out_of_bounds_is_a_wall_not_a_panic() {
        let m = zone_0();
        assert!(!m.is_walkable(TilePos { x: -1, y: 0 }));
        assert!(!m.is_walkable(TilePos {
            x: i32::MAX,
            y: i32::MAX
        }));
        assert!(!m.in_bounds(TilePos { x: 1000, y: 1000 }));
    }

    #[test]
    fn step_into_floor_moves_and_faces() {
        let m = zone_0();
        let s = at(1, 1, Direction::North);
        let r = apply_move(&s, MoveInput::Step(Direction::East), &m, Millis(STEP_MS));
        assert_eq!(r.pos, TilePos { x: 2, y: 1 });
        assert_eq!(r.facing, Direction::East);
        assert_eq!(r.action, ActionState::Walking);
        assert_eq!(r.move_started_at, Millis(STEP_MS));
    }

    #[test]
    fn step_into_wall_bumps_but_still_faces() {
        let m = zone_0();
        let s = at(1, 1, Direction::East);
        let r = apply_move(&s, MoveInput::Step(Direction::North), &m, Millis(7)); // (1,0) is border wall
        assert_eq!(r.pos, TilePos { x: 1, y: 1 }); // unchanged
        assert_eq!(r.facing, Direction::North); // still turned
        assert_eq!(r.action, ActionState::Idle);
        assert_eq!(r.move_started_at, Millis(7)); // stamped on a bump too
    }

    #[test]
    fn jump_into_floor_moves_keeps_facing() {
        let m = zone_0();
        let s = at(1, 1, Direction::East);
        let r = apply_move(&s, MoveInput::Jump, &m, Millis(5));
        assert_eq!(r.pos, TilePos { x: 2, y: 1 });
        assert_eq!(r.facing, Direction::East); // unchanged
        assert_eq!(r.action, ActionState::Jumping);
    }

    #[test]
    fn jump_into_wall_hops_in_place() {
        let m = zone_0();
        let s = at(3, 3, Direction::East); // (4,3) is the inner wall
        let r = apply_move(&s, MoveInput::Jump, &m, Millis(9));
        assert_eq!(r.pos, TilePos { x: 3, y: 3 }); // unchanged
        assert_eq!(r.action, ActionState::Jumping);
        assert_eq!(r.facing, Direction::East);
    }

    #[test]
    fn constants_are_the_single_source() {
        assert_eq!(STEP_MS, 200);
        assert_eq!(MOVE_QUEUE_CAP, 2);
    }

    /// The client keeps at most two inputs in flight.
    #[test]
    fn max_inputs_in_flight_is_2() {
        assert_eq!(super::MAX_INPUTS_IN_FLIGHT, 2);
    }

    // -----------------------------------------------------------------------
    // warp_step, lock_allowance
    // -----------------------------------------------------------------------

    /// A 3x3 open map with two warps: (2,1) to zone 7 tile (1,1), (0,1) to zone 8 tile (2,2).
    fn two_warp_map() -> TileMap {
        let zone_maps = vec![zone_map_def(
            0,
            vec!["...", "...", "..."],
            vec![
                WarpDef {
                    from: TilePos { x: 2, y: 1 },
                    to_zone: 7,
                    to_tile: TilePos { x: 1, y: 1 },
                },
                WarpDef {
                    from: TilePos { x: 0, y: 1 },
                    to_zone: 8,
                    to_tile: TilePos { x: 2, y: 2 },
                },
            ],
        )];
        map_for(0, &zone_maps).expect("map_for must succeed")
    }

    /// A move onto a warp tile takes that tile's warp, for each of two warps.
    /// Kills: a rule that never warps; one that returns the first warp of the map; one that
    /// asks about the tile moved from.
    #[test]
    fn warp_step_onto_a_warp_tile_returns_that_warp_wr261204j() {
        let map = two_warp_map();
        let east = super::warp_step(TilePos { x: 1, y: 1 }, TilePos { x: 2, y: 1 }, &map)
            .expect("a move onto (2,1) takes its warp");
        assert_eq!(
            (east.to_zone, east.to_tile),
            (7, TilePos { x: 1, y: 1 }),
            "the warp on (2,1)"
        );
        let west = super::warp_step(TilePos { x: 1, y: 1 }, TilePos { x: 0, y: 1 }, &map)
            .expect("a move onto (0,1) takes its warp");
        assert_eq!(
            (west.to_zone, west.to_tile),
            (8, TilePos { x: 2, y: 2 }),
            "the warp on (0,1)"
        );
    }

    /// A bump or turn while standing on a warp tile (`prev == next == warp.from`) takes no warp.
    /// Kills: a rule that asks `warp_at(next)` alone.
    #[test]
    fn warp_step_standing_on_a_warp_tile_returns_none_wr261204j() {
        let map = two_warp_map();
        let on = TilePos { x: 2, y: 1 };
        assert!(
            map.warp_at(on).is_some(),
            "PRECONDITION: (2,1) holds a warp"
        );
        assert!(super::warp_step(on, on, &map).is_none(), "no move, no warp");
    }

    /// A move onto a plain tile takes no warp, on a map with warps and on one without.
    /// Kills: a rule that returns some warp of the map whenever the position changed.
    #[test]
    fn warp_step_onto_a_plain_tile_returns_none_wr261204j() {
        let map = two_warp_map();
        assert!(
            super::warp_step(TilePos { x: 1, y: 1 }, TilePos { x: 1, y: 2 }, &map).is_none(),
            "(1,2) holds no warp"
        );
        let bare = TileMap::from_rows(0, &["...", "...", "..."]).expect("a 3x3 open map");
        assert!(
            super::warp_step(TilePos { x: 0, y: 0 }, TilePos { x: 1, y: 0 }, &bare).is_none(),
            "a map with no warps never warps"
        );
    }

    /// What is left of two in-flight inputs, saturating at 0.
    /// Kills: an allowance equal to the queue length; a wrapping subtraction; a truncating cast of
    /// a huge queue length.
    #[test]
    fn lock_allowance_is_what_is_left_of_two_saturating_at_zero_wr261204j() {
        for (queued, want) in [
            (0usize, 2u8),
            (1, 1),
            (2, 0),
            (3, 0),
            (256, 0),
            (usize::MAX, 0),
        ] {
            assert_eq!(super::lock_allowance(queued), want, "queued {queued}");
        }
        assert_eq!(
            super::lock_allowance(0),
            super::MAX_INPUTS_IN_FLIGHT,
            "an empty queue admits every in-flight input"
        );
    }

    proptest! {
        // Totality + determinism over arbitrary states (incl. extreme coords).
        #[test]
        fn apply_move_is_total_and_deterministic(
            x in any::<i32>(), y in any::<i32>(), f in 0u8..4, ik in 0u8..3, sd in 0u8..4, now in any::<i64>(),
        ) {
            let m = zone_0();
            let s = CharacterState {
                pos: TilePos { x, y },
                facing: crate::types::dir_from_code(f).expect("f in 0..4 is valid"),
                action: ActionState::Idle,
                move_started_at: Millis(0),
            };
            let input = match ik {
                0 => MoveInput::Step(crate::types::dir_from_code(sd).expect("sd in 0..4 is valid")),
                1 => MoveInput::Jump,
                _ => MoveInput::Face(crate::types::dir_from_code(sd).expect("sd in 0..4 is valid")),
            };
            let a = apply_move(&s, input, &m, Millis(now));
            let b = apply_move(&s, input, &m, Millis(now));
            prop_assert_eq!(a, b); // determinism
            prop_assert_eq!(a.move_started_at, Millis(now)); // stamped every call
            // pos changes by at most one tile (Manhattan), saturation included
            prop_assert!((i64::from(a.pos.x) - i64::from(x)).abs() + (i64::from(a.pos.y) - i64::from(y)).abs() <= 1);
        }

        // In-bounds is preserved for a valid (in-bounds) starting character, and a
        // successful Step ends adjacent + walkable; a bump keeps pos.
        #[test]
        fn step_invariants_from_in_bounds(
            x in 0i32..10, y in 0i32..7, sd in 0u8..4, now in any::<i64>(),
        ) {
            let m = zone_0();
            let start = TilePos { x, y };
            prop_assume!(m.in_bounds(start));
            let s = CharacterState {
                pos: start, facing: Direction::South, action: ActionState::Idle, move_started_at: Millis(0),
            };
            let dir = crate::types::dir_from_code(sd).expect("sd in 0..4 is valid");
            let r = apply_move(&s, MoveInput::Step(dir), &m, Millis(now));
            prop_assert_eq!(r.facing, dir); // always face the input dir
            if r.pos == start {
                prop_assert_eq!(r.action, ActionState::Idle); // bump
            } else {
                prop_assert_eq!(r.pos, start.step(dir)); // moved exactly one step
                prop_assert!(m.is_walkable(r.pos)); // onto a walkable tile
                prop_assert_eq!(r.action, ActionState::Walking);
            }
            prop_assert!(m.in_bounds(r.pos)); // in-bounds preserved
        }

        /// Over arbitrary states on zone 0: a `Face(d)` the character
        /// already faces returns exactly the `Step(d)` result; any other `Face(d)`
        /// returns the input state turned to `d`, `Idle`, stamped `now` (tile kept).
        /// `x`/`y` mix the full i32 range with zone 0's own span (28x20 plus a
        /// one-tile rim) so open, blocked and edge tiles are all drawn.
        #[test]
        fn face_equals_step_when_already_facing_else_turns_in_place_np_c1_2(
            x in prop_oneof![any::<i32>(), -1i32..29],
            y in prop_oneof![any::<i32>(), -1i32..21],
            f in 0u8..4,
            a in 0u8..3,
            dc in 0u8..4,
            started in any::<i64>(),
            now in any::<i64>(),
        ) {
            let m = zone_0();
            let s = CharacterState {
                pos: TilePos { x, y },
                facing: crate::types::dir_from_code(f).expect("f in 0..4 is valid"),
                action: crate::types::action_from_code(a).expect("a in 0..3 is valid"),
                move_started_at: Millis(started),
            };
            let d = crate::types::dir_from_code(dc).expect("dc in 0..4 is valid");
            let r = apply_move(&s, MoveInput::Face(d), &m, Millis(now));
            if s.facing == d {
                prop_assert_eq!(r, apply_move(&s, MoveInput::Step(d), &m, Millis(now)));
            } else {
                prop_assert_eq!(
                    r,
                    CharacterState {
                        pos: s.pos,
                        facing: d,
                        action: ActionState::Idle,
                        move_started_at: Millis(now),
                    }
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // `MoveInput::Face(d)` — turn in place when not facing `d`, else exactly
    // `Step(d)`.
    // -----------------------------------------------------------------------

    const ALL_DIRS: [Direction; 4] = [
        Direction::North,
        Direction::South,
        Direction::East,
        Direction::West,
    ];

    /// The three neighbour classes, each explicit via `from_rows`:
    /// - "walkable": (1,1) of an all-floor 3x3 — every neighbour is floor;
    /// - "blocked": (1,1) of a 3x3 ringed by walls — every neighbour is a wall;
    /// - "out of bounds": (0,0) of a 1x1 map — every neighbour is off the map.
    ///
    /// The zone ids are non-zero and distinct, so the rule cannot lean on zone 0.
    fn neighbour_class_maps() -> Vec<(&'static str, TileMap, TilePos)> {
        vec![
            (
                "walkable",
                TileMap::from_rows(7, &["...", "...", "..."]).expect("open 3x3"),
                TilePos { x: 1, y: 1 },
            ),
            (
                "blocked",
                TileMap::from_rows(8, &["###", "#.#", "###"]).expect("walled 3x3"),
                TilePos { x: 1, y: 1 },
            ),
            (
                "out of bounds",
                TileMap::from_rows(9, &["."]).expect("1x1"),
                TilePos { x: 0, y: 0 },
            ),
        ]
    }

    /// For all 12 ordered pairs of distinct directions, from `Walking`
    /// and from `Jumping` with a stamp other than `now`, toward a walkable, a
    /// blocked and an off-map neighbour, `Face(d)` keeps the tile, faces `d`,
    /// idles and stamps `now`. Kills: Face == Step (moves onto the walkable
    /// neighbour); action left unchanged; the stamp not set to `now`; turning
    /// only when blocked; a fixed direction.
    #[test]
    fn face_toward_a_direction_not_faced_turns_in_place_and_idles_np_c1_1() {
        let now = Millis(4_321);
        for (class, map, start) in neighbour_class_maps() {
            for facing in ALL_DIRS {
                for d in ALL_DIRS {
                    if facing == d {
                        continue;
                    }
                    // Fixture check: the neighbour really is of the named class.
                    let neighbour = start.step(d);
                    match class {
                        "walkable" => assert!(map.is_walkable(neighbour), "{class} {d:?}"),
                        "blocked" => assert!(
                            map.in_bounds(neighbour) && !map.is_walkable(neighbour),
                            "{class} {d:?}"
                        ),
                        _ => assert!(!map.in_bounds(neighbour), "{class} {d:?}"),
                    }
                    for action in [ActionState::Walking, ActionState::Jumping] {
                        let s = CharacterState {
                            pos: start,
                            facing,
                            action,
                            move_started_at: Millis(17),
                        };
                        let r = apply_move(&s, MoveInput::Face(d), &map, now);
                        assert_eq!(
                            r,
                            CharacterState {
                                pos: start,
                                facing: d,
                                action: ActionState::Idle,
                                move_started_at: now,
                            },
                            "Face({d:?}) from facing {facing:?}, {action:?}, neighbour {class}"
                        );
                    }
                }
            }
        }
    }

    /// For every direction, with the character already facing it, on an
    /// open tile, a blocked tile and an edge tile, `Face(d)` returns exactly what
    /// `Step(d)` returns — and that result is the step's by value (moved one tile
    /// and `Walking` on the open tile; tile kept and `Idle` when blocked / at the
    /// edge), so a pair of equally wrong arms cannot pass.
    #[test]
    fn face_toward_the_direction_already_faced_is_exactly_a_step_np_c1_2() {
        let now = Millis(900);
        for (class, map, start) in neighbour_class_maps() {
            for d in ALL_DIRS {
                for action in [
                    ActionState::Idle,
                    ActionState::Walking,
                    ActionState::Jumping,
                ] {
                    let s = CharacterState {
                        pos: start,
                        facing: d,
                        action,
                        move_started_at: Millis(17),
                    };
                    let face = apply_move(&s, MoveInput::Face(d), &map, now);
                    let step = apply_move(&s, MoveInput::Step(d), &map, now);
                    assert_eq!(face, step, "Face({d:?}) vs Step({d:?}) on the {class} tile");
                    let expected = if class == "walkable" {
                        CharacterState {
                            pos: start.step(d),
                            facing: d,
                            action: ActionState::Walking,
                            move_started_at: now,
                        }
                    } else {
                        CharacterState {
                            pos: start,
                            facing: d,
                            action: ActionState::Idle,
                            move_started_at: now,
                        }
                    };
                    assert_eq!(
                        face, expected,
                        "Face({d:?}) on the {class} tile, from {action:?}"
                    );
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Nightly mutation hardening.
    // -----------------------------------------------------------------------

    /// Kills: `p.x < self.width` -> `<=` (96:57) and the y-axis twin.
    /// Probes exactly-at-dimension coordinates on a 3x3 map.
    #[test]
    fn in_bounds_rejects_exact_width_and_height() {
        let map = TileMap::from_rows(9, &["...", "...", "..."]).expect("valid 3x3 map");
        assert!(map.in_bounds(TilePos { x: 2, y: 2 }));
        assert!(!map.in_bounds(TilePos { x: 3, y: 0 }), "x == width is out");
        assert!(!map.in_bounds(TilePos { x: 0, y: 3 }), "y == height is out");
        assert!(!map.in_bounds(TilePos { x: -1, y: 0 }));
        assert!(!map.in_bounds(TilePos { x: 0, y: -1 }));
    }

    /// Kills: the `apply_move_coded -> [0;4]/[1;4]/[-1;4]` constant
    /// replacements (199:5) and the `input_kind == 0` -> `!=` flip (205:31).
    /// Golden outputs from the current impl: a step East from spawn walks to
    /// (2,1) facing East; a jump stays at (1,1) facing North in Jumping.
    /// Step and jump outputs differ, so swapping the branch is observable.
    #[test]
    fn apply_move_coded_golden_step_and_jump() {
        let step =
            super::apply_move_coded(1, 1, 0, 0, 0, 0, 2, 1000).expect("valid codes must not fail");
        assert_eq!(
            step,
            [2, 1, 2, 1],
            "step East: pos (2,1), facing East, Walking"
        );
        let jump =
            super::apply_move_coded(1, 1, 0, 0, 0, 1, 2, 1000).expect("valid codes must not fail");
        assert_eq!(jump, [1, 1, 0, 2], "jump: pos (1,1), facing North, Jumping");
    }

    /// Proof-of-teeth: invalid codes surface as Err (fail-loud parity with serde path).
    /// Kills: any impl that drops the `?` propagation and silently coerces.
    #[test]
    fn apply_move_coded_rejects_invalid_codes() {
        // Invalid facing
        assert!(
            super::apply_move_coded(0, 0, 4, 0, 0, 0, 0, 0).is_err(),
            "facing=4 is out of range"
        );
        // Invalid action
        assert!(
            super::apply_move_coded(0, 0, 0, 3, 0, 0, 0, 0).is_err(),
            "action=3 is out of range"
        );
        // Invalid step_dir (only checked when input_kind == 0)
        assert!(
            super::apply_move_coded(0, 0, 0, 0, 0, 0, 4, 0).is_err(),
            "step_dir=4 is out of range"
        );
        // input_kind != 0 skips step_dir — invalid step_dir is not an error for a jump
        assert!(
            super::apply_move_coded(0, 0, 0, 0, 0, 1, 99, 0).is_ok(),
            "jump ignores step_dir — invalid step_dir code must not error for a jump"
        );
    }

    // -----------------------------------------------------------------------
    // check_party_slot proof-of-teeth.
    // -----------------------------------------------------------------------

    /// Kills: any impl that treats PARTY_SLOT_NONE (255) as out-of-range.
    #[test]
    fn check_party_slot_accepts_party_slot_none() {
        use super::{check_party_slot, PARTY_SLOT_NONE};
        assert_eq!(
            check_party_slot(PARTY_SLOT_NONE, &[0, 1, 2, 3, 4, 5]),
            Ok(()),
            "boxing (PARTY_SLOT_NONE) is always valid regardless of occupied slots"
        );
    }

    /// Kills: an off-by-one on the PARTY_SIZE boundary check.
    #[test]
    fn check_party_slot_boundary_at_party_size() {
        use super::{check_party_slot, SlotError, PARTY_SIZE};
        // slot == PARTY_SIZE is out of range (valid slots are 0..PARTY_SIZE)
        assert_eq!(
            check_party_slot(PARTY_SIZE, &[]),
            Err(SlotError::OutOfRange),
            "slot == PARTY_SIZE (6) is out of range"
        );
        // slot == PARTY_SIZE - 1 is the last valid party slot
        assert_eq!(
            check_party_slot(PARTY_SIZE - 1, &[]),
            Ok(()),
            "slot 5 is the last valid party slot"
        );
        // slot 254 is also out of range
        assert_eq!(check_party_slot(254, &[]), Err(SlotError::OutOfRange));
    }

    /// Kills: any impl that ignores the occupied_slots list.
    #[test]
    fn check_party_slot_rejects_occupied_slot() {
        use super::{check_party_slot, SlotError};
        assert_eq!(
            check_party_slot(2, &[0, 2, 5]),
            Err(SlotError::Occupied),
            "slot 2 is occupied"
        );
        // Slot 3 is NOT occupied — must be Ok
        assert_eq!(check_party_slot(3, &[0, 2, 5]), Ok(()));
    }

    /// Kills: swapped Display strings between OutOfRange and Occupied.
    #[test]
    fn slot_error_display_is_distinct() {
        use super::SlotError;
        let oor = SlotError::OutOfRange.to_string();
        let occ = SlotError::Occupied.to_string();
        assert_ne!(
            oor, occ,
            "OutOfRange and Occupied must have distinct display strings"
        );
        assert!(
            occ.contains("already occupied"),
            "Occupied display must mention 'already occupied'"
        );
    }

    // -----------------------------------------------------------------------
    // RT-PS-01: party-slot uniqueness is read-then-write, not atomic.
    //
    // The set_party_slot reducer (monster_mgmt.rs) reads occupied_slots from
    // the DB and then calls check_party_slot (pure). Two concurrent connections
    // with the same identity can each read occupied_slots before either write
    // completes — both pass check_party_slot and both write the same slot,
    // producing two monsters at the same party index.
    //
    // The pure layer (check_party_slot) is correct; the race is in the
    // reducer's read-check-write gap. Closing it requires either:
    //   (a) a DB-level unique constraint on (owner_identity, party_slot)
    //       filtered to slots != PARTY_SLOT_NONE, or
    //   (b) an optimistic-lock column (e.g. version) with a compare-and-swap
    //       write that fails if the occupied_slots snapshot is stale.
    //
    // This test documents the invariant that must hold post-fix: the pure
    // function correctly rejects a second assignment to an already-occupied
    // slot even when both monsters were unslotted at the snapshot time,
    // proving that the logic is sound — the race is in the reducer's
    // snapshot timing, not in check_party_slot itself.
    // -----------------------------------------------------------------------

    /// RT-PS-01: check_party_slot is sound — the race is above the pure layer.
    ///
    /// Scenario: two concurrent set_party_slot calls each read the same
    /// occupied_slots snapshot before either write lands. Both call
    /// check_party_slot with an empty (or mismatched) occupied list and
    /// both get Ok — the pure function has no access to the concurrent write.
    ///
    /// This test proves the pure layer IS correct (given a correct snapshot),
    /// and documents that the race must be closed at the reducer/DB level.
    ///
    /// Kills: any refactoring of check_party_slot that removes the
    /// occupied_slots parameter (making the pure function stateful) —
    /// that would be the wrong fix and break the pure layer's testability.
    #[test]
    fn rt_ps_01_concurrent_slot_assignment_requires_db_uniqueness_constraint() {
        use super::{check_party_slot, SlotError, PARTY_SLOT_NONE};

        // Simulate two concurrent reducer executions, each reading occupied_slots
        // BEFORE the other's write has completed. Both see the same snapshot:
        // monster_A and monster_B are both at PARTY_SLOT_NONE (boxed).
        // Neither snapshot includes the other monster's target slot as occupied.
        let snapshot_for_monster_a: &[u8] = &[PARTY_SLOT_NONE]; // monster_B not yet written
        let snapshot_for_monster_b: &[u8] = &[PARTY_SLOT_NONE]; // monster_A not yet written

        // Both reducers check slot=2 against their own snapshot — both pass.
        assert_eq!(
            check_party_slot(2, snapshot_for_monster_a),
            Ok(()),
            "RT-PS-01: first concurrent reducer sees slot 2 as free — passes pure check"
        );
        assert_eq!(
            check_party_slot(2, snapshot_for_monster_b),
            Ok(()),
            "RT-PS-01: second concurrent reducer also sees slot 2 as free — \
             both pass the pure check and both write slot=2, producing a duplicate. \
             This is the race: check_party_slot is correct given its snapshot, but \
             the snapshot is stale. Fix requires a DB uniqueness constraint on \
             (owner_identity, party_slot) for slots != PARTY_SLOT_NONE so the \
             second write fails at the DB level regardless of the read order."
        );

        // The pure function IS correct when given the correct (post-write) snapshot:
        // after monster_A writes slot=2, monster_B's snapshot includes it.
        let correct_snapshot_for_b: &[u8] = &[2]; // monster_A already at slot 2
        assert_eq!(
            check_party_slot(2, correct_snapshot_for_b),
            Err(SlotError::Occupied),
            "RT-PS-01: with a correct post-write snapshot, check_party_slot correctly \
             rejects the duplicate assignment — the pure logic is sound; \
             only the reducer's snapshot timing allows the race"
        );
    }

    // -----------------------------------------------------------------------
    // real content integration tests.
    //
    // These tests use the REAL embedded zone-map content via `load_zone_maps()`
    // to prove the RON content in `content/zone_maps/000-core.ron` correctly
    // declares mutual warps between zone 0 and zone 1 at tile (1,5) (qf-15 moved
    // the pair off elder_oak's home tile (5,5)). The server
    // warp runtime (movement_tick) delegates to map_for + warp_at over this
    // real content, so these tests are the integration anchor that proves the
    // data is present before the server logic can be verified.
    //
    // -----------------------------------------------------------------------

    /// Criterion: zone 0 real content has a warp at (1,5) targeting zone 1 at (1,5).
    /// Kills: any content edit that removes or changes the zone-0→zone-1 warp
    /// (the movement_tick server runtime reads this warp via map_for + warp_at;
    /// a missing warp means the server can never execute the warp teleport).
    #[test]
    fn zone_0_real_content_has_warp_at_1_5_to_zone_1() {
        use crate::content::load_zone_maps;
        let maps = load_zone_maps().expect("zone maps must load");
        let m = map_for(0, &maps).expect("map_for(0) must succeed");
        let warp = m
            .warp_at(TilePos { x: 1, y: 5 })
            .expect("warp at (1,5) must exist in zone 0");
        assert_eq!(warp.to_zone, 1, "zone 0 warp must target zone 1");
        assert_eq!(
            warp.to_tile,
            TilePos { x: 1, y: 5 },
            "warp to_tile must be (1,5)"
        );
    }

    /// Criterion: zone 1 real content has a return warp at (1,5) targeting zone 0 at (1,5).
    /// Kills: any content edit that removes the zone-1→zone-0 return warp
    /// (mutual warps are required for round-trip zone traversal; a one-way
    /// warp traps the player in zone 1 with no server path back), or that
    /// lands the returning player on a different tile than the pair's
    /// zone-0 endpoint.
    #[test]
    fn zone_1_real_content_has_return_warp_at_1_5_to_zone_0() {
        use crate::content::load_zone_maps;
        let maps = load_zone_maps().expect("zone maps must load");
        let m = map_for(1, &maps).expect("map_for(1) must succeed");
        let warp = m
            .warp_at(TilePos { x: 1, y: 5 })
            .expect("warp at (1,5) must exist in zone 1");
        assert_eq!(warp.to_zone, 0, "zone 1 warp must target zone 0");
        assert_eq!(
            warp.to_tile,
            TilePos { x: 1, y: 5 },
            "return warp to_tile must be (1,5)"
        );
    }

    // -----------------------------------------------------------------------
    // wap-7: Tideglass Cove (zone 1) — a coastal map, larger than Verdant Hollow.
    //
    // Every assertion reads the REAL shipped content (`load_zone_maps`,
    // `load_zones`, `load_npc_defs`); reachability walks the real `apply_move`
    // rule rather than a hand-rolled walkability flood.
    // -----------------------------------------------------------------------

    /// Zone 1 (Tideglass Cove) built from the shipped RON.
    fn tideglass_map() -> TileMap {
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        map_for(1, &maps).expect("map_for(1) must succeed")
    }

    /// Every tile of the grid, row-major.
    fn grid_tiles(map: &TileMap) -> Vec<TilePos> {
        let width = map.width;
        (0..map.height)
            .flat_map(|y| (0..width).map(move |x| tp(x, y)))
            .collect()
    }

    /// How many tiles of `map` carry the terrain class `kind`.
    fn count_terrain(map: &TileMap, kind: crate::types::TileKind) -> usize {
        grid_tiles(map)
            .into_iter()
            .filter(|p| map.terrain_at(*p) == Some(kind))
            .count()
    }

    /// An idle character standing on `p`.
    fn idle_state_at(p: TilePos) -> CharacterState {
        CharacterState {
            pos: p,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at: Millis(0),
        }
    }

    /// The four step directions.
    const WAP7_DIRS: [Direction; 4] = [
        Direction::North,
        Direction::South,
        Direction::East,
        Direction::West,
    ];

    /// Where a player arriving in zone 1 lands, DERIVED from content: the `to_tile`
    /// of zone 0's warp into zone 1 (asserted to be the (1,5) anchor).
    fn tideglass_landing() -> TilePos {
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        let zone0 = map_for(0, &maps).expect("map_for(0) must succeed");
        let warp = zone0
            .warps
            .iter()
            .find(|w| w.to_zone == 1)
            .expect("zone 0 must carry a warp into zone 1");
        assert_eq!(
            warp.to_tile,
            tp(1, 5),
            "WAP7.2: the zone-0 warp must land the player on the (1,5) anchor"
        );
        warp.to_tile
    }

    /// The zone-1 anchors and e2e route tiles: the landing/return warp (1,5), the
    /// shopkeeper (8,1) and shop post (7,1), column x=1 (y=1..5), row y=1 (x=1..8),
    /// row y=5 (x=1..6) and column x=6 (y=1..5).
    fn tideglass_anchor_and_route_tiles() -> Vec<TilePos> {
        let mut tiles = vec![tp(1, 5), tp(8, 1), tp(7, 1)];
        tiles.extend((1..=5).map(|y| tp(1, y)));
        tiles.extend((1..=8).map(|x| tp(x, 1)));
        tiles.extend((1..=6).map(|x| tp(x, 5)));
        tiles.extend((1..=5).map(|y| tp(6, y)));
        tiles
    }

    /// The tiles a player landing in zone 1 can reach, by BFS over the REAL movement
    /// rule: the neighbour of `p` in direction `d` is
    /// `apply_move(state_at(p), Step(d)).pos`. A warp tile other than the landing is
    /// visited but NOT expanded (stepping onto it teleports the player away).
    fn reachable_from_landing(map: &TileMap) -> std::collections::HashSet<TilePos> {
        let start = tideglass_landing();
        let mut seen = std::collections::HashSet::from([start]);
        let mut queue = std::collections::VecDeque::from([start]);
        while let Some(p) = queue.pop_front() {
            if p != start && map.warp_at(p).is_some() {
                continue;
            }
            let state = idle_state_at(p);
            for d in WAP7_DIRS {
                let next = apply_move(&state, MoveInput::Step(d), map, Millis(0)).pos;
                if seen.insert(next) {
                    queue.push_back(next);
                }
            }
        }
        seen
    }

    /// Criterion WAP7.1: Tideglass Cove's rows differ from Verdant Hollow's.
    /// Kills: leaving zone 1 as the pre-wap-7 copy of zone 0's 10x7 rows.
    #[test]
    fn wap7_1_tideglass_rows_differ_from_verdant_hollow() {
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        let rows_of = |id: u32| {
            maps.iter()
                .find(|m| m.zone_id == id)
                .unwrap_or_else(|| panic!("zone {id} must have a ZoneMapDef"))
                .rows
                .clone()
        };
        assert_ne!(
            rows_of(1),
            rows_of(0),
            "WAP7.1: Tideglass Cove (zone 1) must not reuse Verdant Hollow's (zone 0) rows"
        );
    }

    /// Criterion WAP7.1: at least 24x16 and at most the registry bound (40x28).
    /// Kills: a map still 10x7; a map that overflows the zone's registry bound;
    /// a registry edit that silently widens the bound past 40x28.
    #[test]
    fn wap7_1_tideglass_size_is_between_24x16_and_the_registry_bound() {
        let zones = crate::content::load_zones().expect("zones must load");
        let zone = zones
            .iter()
            .find(|z| z.id == 1)
            .expect("zone 1 must be in the zones registry");
        assert_eq!(
            (zone.width, zone.height),
            (40, 28),
            "WAP7.1: the zone-1 registry bound must stay 40x28"
        );
        let map = tideglass_map();
        let max_w = i32::try_from(zone.width).expect("bound fits i32");
        let max_h = i32::try_from(zone.height).expect("bound fits i32");
        assert!(
            map.width >= 24 && map.height >= 16,
            "WAP7.1: Tideglass Cove must be at least 24x16, got {}x{}",
            map.width,
            map.height
        );
        assert!(
            map.width <= max_w && map.height <= max_h,
            "WAP7.1: Tideglass Cove must fit the {max_w}x{max_h} registry bound, got {}x{}",
            map.width,
            map.height
        );
    }

    /// Criterion WAP7.1: the cove contains shallow water, deep water, sand and rock.
    /// Kills: a coast missing any one of the four terrain classes (e.g. no deep
    /// sea, or no sand shore).
    #[test]
    fn wap7_1_tideglass_has_shallow_water_deep_water_sand_and_rock() {
        use crate::types::TileKind;
        let map = tideglass_map();
        for (kind, name) in [
            (TileKind::ShallowWater, "shallow water"),
            (TileKind::DeepWater, "deep water"),
            (TileKind::Sand, "sand"),
            (TileKind::Rock, "rock"),
        ] {
            assert!(
                count_terrain(&map, kind) >= 1,
                "WAP7.1: Tideglass Cove must contain {name} ({kind:?}), found none"
            );
        }
    }

    /// Criterion WAP7.1: water (shallow + deep) covers at least 10% of the tiles.
    /// Kills: a token puddle of water on an otherwise dry map.
    #[test]
    fn wap7_1_tideglass_water_is_at_least_ten_percent() {
        use crate::types::TileKind;
        let map = tideglass_map();
        let water =
            count_terrain(&map, TileKind::ShallowWater) + count_terrain(&map, TileKind::DeepWater);
        let total = usize::try_from(map.width * map.height).expect("area is non-negative");
        assert!(total > 0, "WAP7.1: the map must have tiles");
        assert!(
            water * 10 >= total,
            "WAP7.1: water must cover >= 10% of {total} tiles, got {water}"
        );
    }

    /// Criterion WAP7.2: from the landing (1,5), EVERY walkable tile is reachable by
    /// the real movement rule.
    /// Kills: a lagoon or rock ring that seals off a walkable pocket; a coast that
    /// walls the shop or grass away from the landing.
    #[test]
    fn wap7_2_every_walkable_tideglass_tile_is_reachable_from_the_landing() {
        let map = tideglass_map();
        let reached = reachable_from_landing(&map);
        let walkable: Vec<TilePos> = grid_tiles(&map)
            .into_iter()
            .filter(|p| map.is_walkable(*p))
            .collect();
        assert!(
            walkable.len() > 60,
            "WAP7.2: a large cove has > 60 walkable tiles, got {} (trivially small map?)",
            walkable.len()
        );
        assert!(
            reached.contains(&tp(1, 5)),
            "WAP7.2: the landing (1,5) must be visited"
        );
        let unreachable: Vec<TilePos> = walkable
            .iter()
            .copied()
            .filter(|p| !reached.contains(p))
            .collect();
        assert!(
            unreachable.is_empty(),
            "WAP7.2: {} walkable tile(s) unreachable from (1,5); first few: {:?}",
            unreachable.len(),
            &unreachable[..unreachable.len().min(8)]
        );
    }

    /// Criterion WAP7.2: the shop post (7,1) is reachable, and the player can step
    /// OFF the landing and back ONTO the return warp (a reachable non-warp walkable
    /// neighbour of the warp's tile has a step that lands on it).
    /// Kills: content that strands the shopkeeper's post or the way home; a return
    /// warp walled in so it can be left but never re-entered; a hardcoded landing
    /// that drifts from zone 0's warp `to_tile`.
    #[test]
    fn wap7_2_shop_post_and_return_warp_are_reachable() {
        let map = tideglass_map();
        let reached = reachable_from_landing(&map);
        assert!(
            map.is_walkable(tp(7, 1)),
            "WAP7.2: the shop post (7,1) must be walkable"
        );
        assert!(
            reached.contains(&tp(7, 1)),
            "WAP7.2: the shop post (7,1) must be reachable from the landing"
        );
        let warp = map
            .warps
            .iter()
            .find(|w| w.to_zone == 0)
            .expect("zone 1 must carry the return warp to zone 0");
        assert_eq!(
            warp.from,
            tp(1, 5),
            "WAP7.2: the return warp must sit on the landing tile"
        );
        let can_step_back_on = [(0, -1), (0, 1), (1, 0), (-1, 0)]
            .into_iter()
            .map(|(dx, dy)| tp(warp.from.x + dx, warp.from.y + dy))
            .filter(|n| reached.contains(n) && map.is_walkable(*n) && map.warp_at(*n).is_none())
            .any(|n| {
                WAP7_DIRS.into_iter().any(|d| {
                    apply_move(&idle_state_at(n), MoveInput::Step(d), &map, Millis(0)).pos
                        == warp.from
                })
            });
        assert!(
            can_step_back_on,
            "WAP7.2: a reachable non-warp neighbour must be able to step onto the return warp"
        );
    }

    /// Criterion WAP7.2: at least eight tall-grass tiles are reachable.
    /// Kills: a coast with no grass, or with its grass cut off behind water/rock,
    /// so wild encounters could never trigger.
    #[test]
    fn wap7_2_at_least_eight_tall_grass_tiles_are_reachable() {
        let map = tideglass_map();
        let reached = reachable_from_landing(&map);
        let grass = reached.iter().filter(|p| map.is_grass(**p)).count();
        assert!(
            grass >= 8,
            "WAP7.2: at least 8 tall-grass tiles must be reachable, got {grass}"
        );
    }

    /// Criterion WAP7.3: the warp, shop and e2e route tiles stay walkable and
    /// grass-free: column x=1 (y=1..5), row y=1 (x=1..8, ending ON the shopkeeper
    /// (8,1)), row y=5 (x=1..6), column x=6 (y=1..5), plus the shop post (7,1).
    /// Kills: a redesign that drops a water/rock/tree/grass tile onto a route the
    /// e2e specs walk.
    #[test]
    fn wap7_3_tideglass_anchors_and_e2e_route_tiles_are_walkable_and_grass_free() {
        let map = tideglass_map();
        for p in tideglass_anchor_and_route_tiles() {
            assert!(
                map.is_walkable(p),
                "WAP7.3: anchor/route tile ({},{}) must be walkable",
                p.x,
                p.y
            );
            assert!(
                !map.is_grass(p),
                "WAP7.3: anchor/route tile ({},{}) must be grass-free",
                p.x,
                p.y
            );
            assert_eq!(
                map.encounter_kind_at(p),
                super::EncounterKind::None,
                "WAP7.3: anchor/route tile ({},{}) must start no encounter",
                p.x,
                p.y
            );
        }
    }

    /// Criterion WAP7.3: (0,5) (sim-harness bumps West from the landing) and (6,0)
    /// (the e2e negatives face it from (6,1)) stay non-walkable.
    /// Also (8,0), (8,2), (9,1): they keep (7,1) the shopkeeper's only post.
    /// Kills: opening the west edge beside the warp or the north edge above (6,1),
    /// which turns the bump/negative checks into real moves; opening a neighbour of
    /// the shopkeeper's tile, breaking the e2e "(7,1) is the only post" premise.
    #[test]
    fn wap7_3_tideglass_blocking_anchors_stay_blocked() {
        let map = tideglass_map();
        for p in [tp(0, 5), tp(6, 0), tp(8, 0), tp(8, 2), tp(9, 1)] {
            assert!(
                !map.is_walkable(p),
                "WAP7.3: ({},{}) must stay non-walkable",
                p.x,
                p.y
            );
        }
    }

    /// Criterion WAP7.3: the shopkeeper's home in the real NPC content is the (8,1)
    /// anchor, zone 1, radius 0 — so the anchors above cannot drift from content.
    /// Kills: moving or letting the shopkeeper wander without updating the map;
    /// moving only the shopkeeper's `spawn` off (8,1) while `home` stays.
    #[test]
    fn wap7_3_shopkeeper_home_is_the_8_1_anchor() {
        let npcs = crate::content::load_npc_defs().expect("npc defs must load");
        let keeper = npcs
            .iter()
            .find(|n| n.npc_id == "tideglass_shopkeeper")
            .expect("tideglass_shopkeeper must exist in the NPC content");
        assert_eq!(keeper.zone_id, 1, "WAP7.3: the shopkeeper lives in zone 1");
        assert_eq!(
            (keeper.home_x, keeper.home_y),
            (8, 1),
            "WAP7.3: the shopkeeper's home must be the (8,1) anchor"
        );
        assert_eq!(
            (keeper.spawn_x, keeper.spawn_y),
            (8, 1),
            "WAP7.3: the shopkeeper's spawn must be the (8,1) anchor"
        );
        assert_eq!(
            keeper.wander_radius, 0,
            "WAP7.3: the shopkeeper must not wander"
        );
    }

    /// Criterion WAP7.3: every zone-1 warp whose `from` is an anchor/route tile is
    /// the single return warp at (1,5); warps elsewhere on the map stay allowed.
    /// Kills: an extra warp on a route tile (e.g. (3,1) or (11,1)) that teleports a
    /// player walking the e2e route while the reachability BFS stays green.
    #[test]
    fn wap7_3_no_extra_warp_sits_on_an_anchor_or_route_tile() {
        let map = tideglass_map();
        let tiles = tideglass_anchor_and_route_tiles();
        let on_route: Vec<&WarpDef> = map
            .warps
            .iter()
            .filter(|w| tiles.contains(&w.from))
            .collect();
        assert_eq!(
            on_route.len(),
            1,
            "WAP7.3: exactly one warp may sit on an anchor/route tile, found {:?}",
            on_route.iter().map(|w| w.from).collect::<Vec<_>>()
        );
        assert_eq!(
            on_route[0].from,
            tp(1, 5),
            "WAP7.3: the only warp on an anchor/route tile must be the (1,5) return warp"
        );
        assert_eq!(
            on_route[0].to_zone, 0,
            "WAP7.3: the return warp targets zone 0"
        );
    }

    /// Criterion WAP7.3: no zone-1 NPC other than `tideglass_shopkeeper` has its home
    /// or spawn on an anchor/route tile.
    /// Kills: a second NPC parked on the shop post (7,1) or a route tile, which
    /// blocks or triggers on the e2e routes.
    #[test]
    fn wap7_3_no_other_npc_lives_on_an_anchor_or_route_tile() {
        let npcs = crate::content::load_npc_defs().expect("npc defs must load");
        let tiles = tideglass_anchor_and_route_tiles();
        let zone1: Vec<&NpcDef> = npcs.iter().filter(|n| n.zone_id == 1).collect();
        assert!(
            zone1.iter().any(|n| n.npc_id == "tideglass_shopkeeper"),
            "WAP7.3: the shopkeeper must be among the zone-1 NPCs examined"
        );
        for n in zone1.iter().filter(|n| n.npc_id != "tideglass_shopkeeper") {
            for (what, p) in [
                ("home", tp(n.home_x, n.home_y)),
                ("spawn", tp(n.spawn_x, n.spawn_y)),
            ] {
                assert!(
                    !tiles.contains(&p),
                    "WAP7.3: NPC {} {what} ({},{}) sits on an anchor/route tile",
                    n.npc_id,
                    p.x,
                    p.y
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // wap-8: Verdant Hollow (zone 0) grows to a larger map and its healer
    // tile stops being tall grass. Every assertion reads the REAL shipped
    // content through the product's loaders.
    // -----------------------------------------------------------------------

    /// Zone 0 (Verdant Hollow) built from the shipped RON.
    fn verdant_map() -> TileMap {
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        map_for(0, &maps).expect("map_for(0) must succeed")
    }

    /// Tiles reachable from `spawn()` by a 4-neighbour BFS over walkable tiles.
    fn reachable_from_spawn(map: &TileMap) -> std::collections::HashSet<TilePos> {
        let start = spawn();
        let mut seen = std::collections::HashSet::from([start]);
        let mut queue = std::collections::VecDeque::from([start]);
        while let Some(p) = queue.pop_front() {
            for d in WAP7_DIRS {
                let next = p.step(d);
                if map.is_walkable(next) && seen.insert(next) {
                    queue.push_back(next);
                }
            }
        }
        seen
    }

    /// Criterion WAP8.1: at least 24x16 and at most the registry bound (32x24).
    /// Kills: a map still 10x7; overflowing the bound; a silent registry widening.
    #[test]
    fn wap8_1_verdant_hollow_size_is_between_24x16_and_the_registry_bound() {
        let zones = crate::content::load_zones().expect("zones must load");
        let zone = zones
            .iter()
            .find(|z| z.id == 0)
            .expect("zone 0 must be in the zones registry");
        assert_eq!(
            (zone.width, zone.height),
            (32, 24),
            "WAP8.1: the zone-0 registry bound must stay 32x24"
        );
        let map = verdant_map();
        let max_w = i32::try_from(zone.width).expect("bound fits i32");
        let max_h = i32::try_from(zone.height).expect("bound fits i32");
        assert!(
            map.width >= 24 && map.height >= 16,
            "WAP8.1: Verdant Hollow must be at least 24x16, got {}x{}",
            map.width,
            map.height
        );
        assert!(
            map.width <= max_w && map.height <= max_h,
            "WAP8.1: Verdant Hollow must fit the {max_w}x{max_h} bound, got {}x{}",
            map.width,
            map.height
        );
    }

    /// Criterion WAP8.1: the original 10x7 block is untouched except the south
    /// opening (3,6) and the healer tile (8,3).
    /// Kills: redrawing the old block (moving anchors/grass); a missing opening;
    /// a heal tile still on grass.
    #[test]
    fn wap8_1_original_block_is_identical_except_the_opening_and_the_heal_tile() {
        use crate::types::TileKind;
        let original = [
            "##########",
            "#........#",
            "#.~~....~#",
            "#...##..~#",
            "#..~~...~#",
            "#......~~#",
            "##########",
        ];
        let map = verdant_map();
        for (y, row) in original.iter().enumerate() {
            for (x, c) in row.chars().enumerate() {
                let (x, y) = (x as i32, y as i32);
                if (x, y) == (3, 6) || (x, y) == (8, 3) {
                    continue;
                }
                let want = TileKind::from_char(c).expect("original glyph is valid");
                assert_eq!(
                    map.terrain_at(tp(x, y)),
                    Some(want),
                    "WAP8.1: original-block tile ({x},{y}) must keep class of '{c}'"
                );
            }
        }
        assert!(
            map.is_walkable(tp(3, 6)),
            "WAP8.1: the south opening (3,6) must be walkable"
        );
        assert_eq!(
            map.terrain_at(tp(8, 3)),
            Some(TileKind::Path),
            "WAP8.1: the heal tile (8,3) must be Path"
        );
    }

    /// Criterion WAP8.1: the map shows path, tree, bush, rock and shallow water.
    /// Kills: a larger map that is a flat field with no terrain variety.
    #[test]
    fn wap8_1_verdant_hollow_has_path_tree_bush_rock_and_shallow_water() {
        use crate::types::TileKind;
        let map = verdant_map();
        for (kind, name) in [
            (TileKind::Path, "path"),
            (TileKind::Tree, "tree"),
            (TileKind::Bush, "bush"),
            (TileKind::Rock, "rock"),
            (TileKind::ShallowWater, "shallow water"),
        ] {
            assert!(
                count_terrain(&map, kind) >= 1,
                "WAP8.1: Verdant Hollow must contain {name} ({kind:?}), found none"
            );
        }
    }

    /// Criterion WAP8.2: stepping East from (7,3) onto the healer (8,3) never
    /// starts an encounter.
    /// Kills: leaving the heal tile as tall grass.
    #[test]
    fn wap8_2_stepping_onto_the_zone_0_heal_tile_never_starts_an_encounter() {
        let map = verdant_map();
        let next = apply_move(
            &idle_state_at(tp(7, 3)),
            MoveInput::Step(Direction::East),
            &map,
            Millis(0),
        )
        .pos;
        assert_eq!(next, tp(8, 3), "WAP8.2: East from (7,3) must land on (8,3)");
        assert_ne!(
            super::encounter_step_kind(tp(7, 3), tp(8, 3), &map),
            super::EncounterKind::Grass,
            "WAP8.2: stepping onto the heal tile must not trigger an encounter"
        );
        assert!(!map.is_grass(tp(8, 3)), "WAP8.2: (8,3) must not be grass");
    }

    /// Criterion WAP8.3: every walkable zone-0 tile is reachable from spawn except
    /// the north-east pond's 11 shallow-water tiles, which tree and rock ring.
    /// Kills: a second sealed pocket; the pond opened to the meadow unnoticed; a
    /// pocket of another class.
    #[test]
    fn wap8_3_every_walkable_zone_0_tile_is_reachable_from_spawn() {
        use crate::types::TileKind;
        let map = verdant_map();
        assert_eq!(spawn(), tp(1, 1), "WAP8.3: spawn must stay (1,1)");
        let reached = reachable_from_spawn(&map);
        assert!(
            reached.len() >= 200,
            "WAP8.3: a large map reaches >= 200 tiles, got {}",
            reached.len()
        );
        let sealed_pond: std::collections::BTreeSet<(i32, i32)> = [
            (12, 2),
            (13, 2),
            (14, 2),
            (11, 3),
            (12, 3),
            (13, 3),
            (14, 3),
            (15, 3),
            (12, 4),
            (13, 4),
            (14, 4),
        ]
        .into_iter()
        .collect();
        assert_eq!(sealed_pond.len(), 11, "fixture: the pond holds 11 tiles");
        for &(x, y) in &sealed_pond {
            assert_eq!(
                map.terrain_at(tp(x, y)),
                Some(TileKind::ShallowWater),
                "WAP8.3: pond tile ({x},{y}) is shallow water"
            );
        }
        let unreachable: std::collections::BTreeSet<(i32, i32)> = grid_tiles(&map)
            .into_iter()
            .filter(|p| map.is_walkable(*p) && !reached.contains(p))
            .map(|p| (p.x, p.y))
            .collect();
        assert_eq!(
            unreachable, sealed_pond,
            "WAP8.3: the walkable tiles unreachable from spawn are exactly the north-east pond"
        );
    }

    /// Criterion WAP8.3: the healer, elder home and the warp tile are reachable.
    /// Kills: stranding the healer, the quest NPC or the way out to zone 1.
    #[test]
    fn wap8_3_heal_tile_elder_home_and_warp_are_reachable() {
        let map = verdant_map();
        let reached = reachable_from_spawn(&map);
        let heals = crate::content::load_heal_locations().expect("heal locations must load");
        let heal = heals
            .iter()
            .find(|h| h.zone_id == 0)
            .expect("zone 0 must have a heal location");
        let heal_tile = tp(heal.tile_x, heal.tile_y);
        assert_eq!(heal_tile, tp(8, 3), "WAP8.3: the zone-0 healer is at (8,3)");
        assert!(
            reached.contains(&heal_tile),
            "WAP8.3: the heal tile must be reachable"
        );
        let npcs = crate::content::load_npc_defs().expect("npc defs must load");
        let elder = npcs
            .iter()
            .find(|n| n.npc_id == "elder_oak")
            .expect("elder_oak must exist");
        let home = tp(elder.home_x, elder.home_y);
        assert_eq!(home, tp(5, 5), "WAP8.3: elder_oak's home is (5,5)");
        assert!(
            reached.contains(&home),
            "WAP8.3: elder_oak's home must be reachable"
        );
        assert_eq!(map.warps.len(), 1, "WAP8.3: zone 0 has exactly one warp");
        assert_eq!(map.warps[0].from, tp(1, 5), "WAP8.3: the warp is at (1,5)");
        for w in &map.warps {
            assert!(
                reached.contains(&w.from),
                "WAP8.3: warp tile ({},{}) must be reachable",
                w.from.x,
                w.from.y
            );
        }
    }

    /// Criterion WAP8.4: `ZONE_0_ROWS` equals the authored RON rows exactly.
    /// Kills: the code copy and the RON drifting in any glyph (not just
    /// walkability/grass).
    #[test]
    fn wap8_4_zone_0_rows_equal_the_authored_ron_rows_exactly() {
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        let def = maps
            .iter()
            .find(|m| m.zone_id == 0)
            .expect("zone 0 must have a ZoneMapDef");
        let code_rows: Vec<String> = ZONE_0_ROWS.iter().map(|s| (*s).to_string()).collect();
        assert_eq!(
            code_rows, def.rows,
            "WAP8.4: ZONE_0_ROWS must equal the RON rows string-for-string"
        );
    }

    /// Criterion WAP8.5: spawn, e2e route, elder posts, (2,2) grass and the healer
    /// tile keep their walkability and grass class.
    /// Kills: growing the map over an anchor the e2e/load-driver specs walk.
    #[test]
    fn wap8_5_zone_0_route_anchors_stay_walkable_and_grass_free() {
        let map = verdant_map();
        let mut tiles = vec![spawn(), tp(6, 2), tp(6, 3), tp(7, 3), tp(1, 2), tp(8, 3)];
        tiles.extend((1..=8).map(|x| tp(x, 1)));
        tiles.extend((1..=5).map(|y| tp(1, y)));
        tiles.extend((1..=6).map(|x| tp(x, 5)));
        for p in tiles {
            assert!(
                map.is_walkable(p),
                "WAP8.5: anchor ({},{}) must be walkable",
                p.x,
                p.y
            );
            assert!(
                !map.is_grass(p),
                "WAP8.5: anchor ({},{}) must be grass-free",
                p.x,
                p.y
            );
            assert_eq!(
                map.encounter_kind_at(p),
                super::EncounterKind::None,
                "WAP8.5: anchor ({},{}) must start no encounter",
                p.x,
                p.y
            );
        }
        assert!(
            map.is_grass(tp(2, 2)),
            "WAP8.5: (2,2) must stay grass (mr_load_driver anchor)"
        );
        for p in [tp(6, 4), tp(5, 4)] {
            assert!(
                map.is_walkable(p),
                "WAP8.5: in-front-of-elder tile ({},{}) must be walkable",
                p.x,
                p.y
            );
        }
    }

    /// Criterion WAP8.5: blocking anchors stay blocked; elder_oak's wander disc
    /// cannot leak through the new south opening.
    /// Kills: opening a bump-test wall; opening (4,6)/(5,6)/(6,6) under elder; an
    /// opening within elder's radius.
    #[test]
    fn wap8_5_zone_0_blocking_anchors_stay_blocked() {
        let map = verdant_map();
        for p in [
            tp(0, 1),
            tp(9, 1),
            tp(4, 3),
            tp(5, 3),
            tp(8, 6),
            tp(1, 0),
            tp(5, 6),
            tp(4, 6),
            tp(6, 6),
        ] {
            assert!(
                !map.is_walkable(p),
                "WAP8.5: ({},{}) must stay non-walkable",
                p.x,
                p.y
            );
        }
        let npcs = crate::content::load_npc_defs().expect("npc defs must load");
        let elder = npcs
            .iter()
            .find(|n| n.npc_id == "elder_oak")
            .expect("elder_oak must exist");
        assert_eq!(elder.wander_radius, 2, "WAP8.5: elder_oak wanders radius 2");
        let dist = (3 - elder.home_x).abs() + (6 - elder.home_y).abs();
        assert!(
            dist > i32::from(elder.wander_radius),
            "WAP8.5: the opening (3,6) must lie outside elder_oak's wander disc"
        );
    }

    // -----------------------------------------------------------------------
    // Shipped encounter content for the Water and Sand kinds.
    // -----------------------------------------------------------------------

    /// Zone 0's shipped encounter table equals its frozen value, and gives Water
    /// and Sand no rate.
    /// kills: a Water or Sand rate (or any other edit) added to zone 0's table.
    #[test]
    fn zone_0_shipped_encounter_table_is_frozen_wr261204r_4() {
        use crate::monster::types::Level;
        use crate::taming::{EncounterEntry, EncounterTable, KindRate};
        let lv = |v: u8| Level::new(v).expect("valid level");
        let frozen = EncounterTable {
            zone_id: 0,
            rates: vec![KindRate {
                kind: super::EncounterKind::Grass,
                rate: 200,
            }],
            entries: vec![
                EncounterEntry {
                    species_id: 1,
                    weight: 10,
                    min_level: lv(3),
                    max_level: lv(7),
                },
                EncounterEntry {
                    species_id: 2,
                    weight: 7,
                    min_level: lv(3),
                    max_level: lv(7),
                },
                EncounterEntry {
                    species_id: 3,
                    weight: 5,
                    min_level: lv(4),
                    max_level: lv(8),
                },
            ],
        };
        let tables = crate::content::load_encounters().expect("shipped encounters parse");
        let zone_0_table = tables
            .iter()
            .find(|t| t.zone_id == 0)
            .expect("zone 0 has an encounter table");
        assert_eq!(*zone_0_table, frozen);
        assert_eq!(zone_0_table.rate_of(super::EncounterKind::Water), 0);
        assert_eq!(zone_0_table.rate_of(super::EncounterKind::Sand), 0);
    }

    /// Some shipped table rates `kind` above 0 and below 1000, has an entry, and
    /// its zone's shipped map holds a tile of that kind.
    fn assert_kind_is_shipped(kind: super::EncounterKind) {
        let tables = crate::content::load_encounters().expect("shipped encounters parse");
        let maps = crate::content::load_zone_maps().expect("zone maps must load");
        let rated: Vec<_> = tables.iter().filter(|t| t.rate_of(kind) > 0).collect();
        assert!(
            !rated.is_empty(),
            "some shipped table rates {kind:?} above 0"
        );
        let shipped = rated.iter().any(|t| {
            let map = map_for(t.zone_id, &maps)
                .unwrap_or_else(|e| panic!("zone {} has a shipped map: {e}", t.zone_id));
            let has_tile = grid_tiles(&map)
                .into_iter()
                .any(|p| map.encounter_kind_at(p) == kind);
            t.rate_of(kind) < 1000 && !t.entries.is_empty() && has_tile
        });
        assert!(
            shipped,
            "a table rating {kind:?} has an entry, a rate below 1000, and a {kind:?} tile on its map"
        );
    }

    /// Shipped content rates Water in a zone whose map holds a Water tile.
    /// kills: content that leaves Water unrated, rated with no entries, or rated
    /// only in zones with no shallow water.
    #[test]
    fn shipped_content_rates_water_in_a_zone_with_water_tiles_wr261204r_4() {
        assert_kind_is_shipped(super::EncounterKind::Water);
    }

    /// Shipped content rates Sand in a zone whose map holds a Sand tile.
    /// kills: content that leaves Sand unrated, rated with no entries, or rated
    /// only in zones with no sand.
    #[test]
    fn shipped_content_rates_sand_in_a_zone_with_sand_tiles_wr261204r_4() {
        assert_kind_is_shipped(super::EncounterKind::Sand);
    }

    /// In zone 1 a Sand tile is reachable from the landing, and zone 1 rates Sand.
    /// kills: zone 1's sand walled off or turned to another class; zone 1 left
    /// without a Sand rate.
    #[test]
    fn a_zone_1_sand_tile_is_reachable_from_the_landing_wr261204r_4() {
        let map = tideglass_map();
        let reached = reachable_from_landing(&map);
        assert!(
            reached
                .iter()
                .any(|p| map.encounter_kind_at(*p) == super::EncounterKind::Sand),
            "a reachable zone-1 tile is Sand"
        );
        let tables = crate::content::load_encounters().expect("shipped encounters parse");
        let zone_1 = tables
            .iter()
            .find(|t| t.zone_id == 1)
            .expect("zone 1 has an encounter table");
        assert!(zone_1.rate_of(super::EncounterKind::Sand) > 0);
    }

    /// Zone 0's shipped map holds no Sand tile and does hold Water tiles, and its
    /// shipped table rates neither Water nor Sand, so its walkable pond is quiet.
    /// kills: sand drawn into zone 0, whose frozen table rates Grass only; a Water
    /// or Sand rate added to zone 0's table; zone 0's water removed (vacuous).
    #[test]
    fn zone_0_has_no_sand_and_its_table_rates_no_water_wr261204r_4() {
        let map = verdant_map();
        let tiles = grid_tiles(&map);
        assert!(
            !tiles
                .iter()
                .any(|p| map.encounter_kind_at(*p) == super::EncounterKind::Sand),
            "zone 0 holds no Sand tile"
        );
        assert!(
            tiles
                .iter()
                .any(|p| map.encounter_kind_at(*p) == super::EncounterKind::Water),
            "fixture: zone 0 holds Water tiles"
        );
        let tables = crate::content::load_encounters().expect("shipped encounters parse");
        let zone_0_table = tables
            .iter()
            .find(|t| t.zone_id == 0)
            .expect("zone 0 has an encounter table");
        assert_eq!(zone_0_table.rate_of(super::EncounterKind::Water), 0);
        assert_eq!(zone_0_table.rate_of(super::EncounterKind::Sand), 0);
        assert_eq!(
            zone_0_table.rate_of(super::EncounterKind::Grass),
            200,
            "control: zone 0's table rates Grass"
        );
    }

    // -----------------------------------------------------------------------
    // qf-15 (QF15.2): no warp endpoint may sit where an NPC lives or on the
    // heal location's tile. (5,5) was BOTH the zone-0<->zone-1 warp and
    // elder_oak's home, so chasing the quest NPC teleported the player.
    //
    // `warp_conflicts` is the pure scan; the real-content test asserts it finds
    // nothing, and the synthetic-fixture tests prove each arm of the scan bites
    // (a scan with a dead arm would pass the real-content test vacuously).
    // -----------------------------------------------------------------------

    fn tp(x: i32, y: i32) -> TilePos {
        TilePos { x, y }
    }

    fn warp_def(from: (i32, i32), to_zone: u32, to: (i32, i32)) -> WarpDef {
        WarpDef {
            from: tp(from.0, from.1),
            to_zone,
            to_tile: tp(to.0, to.1),
        }
    }

    /// A map whose art is irrelevant to the scan — only its warps matter.
    fn map_with(zone_id: u32, warps: Vec<WarpDef>) -> ZoneMapDef {
        zone_map_def(zone_id, vec!["..."], warps)
    }

    fn npc_at(zone_id: u32, home: (i32, i32), spawn: (i32, i32), radius: u8) -> NpcDef {
        NpcDef {
            id: 1,
            npc_id: "fixture_npc".to_string(),
            zone_id,
            spawn_x: spawn.0,
            spawn_y: spawn.1,
            home_x: home.0,
            home_y: home.1,
            wander_radius: radius,
            dialogue_tree_id: "fixture_tree".to_string(),
            sprite_id: 0,
            interaction: crate::types::NpcInteraction::default(),
        }
    }

    fn heal_at(zone_id: u32, tile: (i32, i32)) -> HealLocationDef {
        HealLocationDef {
            location_id: 1,
            zone_id,
            tile_x: tile.0,
            tile_y: tile.1,
            cost_item_id: None,
            cost_qty: 0,
            cooldown_ms: 0,
            cost_currency: 0,
        }
    }

    /// Every collision between a warp endpoint and NPC / heal content, one
    /// message per hit. BOTH endpoints of EVERY warp are checked —
    /// `(zone_id, from)` and `(to_zone, to_tile)` — against, in the endpoint's
    /// OWN zone only (the same coordinates in another zone are a different tile):
    /// - `npc-home`: an NPC's home tile;
    /// - `npc-spawn`: an NPC's spawn tile;
    /// - `npc-wander-disc`: any tile within the NPC's wander radius of its home
    ///   (Manhattan, inclusive — `npc_decide`'s own metric), because an NPC that
    ///   can wander onto a warp tile is the same teleport-by-chasing bug;
    /// - `heal-tile`: a heal location's tile.
    ///
    /// Each message starts `"<tag>: endpoint <from|to_tile> "`.
    fn warp_conflicts(
        maps: &[ZoneMapDef],
        npcs: &[NpcDef],
        heals: &[HealLocationDef],
    ) -> Vec<String> {
        let mut conflicts = Vec::new();
        for map in maps {
            for warp in &map.warps {
                let endpoints = [
                    ("from", map.zone_id, warp.from),
                    ("to_tile", warp.to_zone, warp.to_tile),
                ];
                for (end, zone, tile) in endpoints {
                    let (x, y) = (tile.x, tile.y);
                    let mut flag = |tag: &str, who: &str| {
                        conflicts.push(format!(
                            "{tag}: endpoint {end} ({x},{y}) in zone {zone} hits {who}"
                        ));
                    };
                    for npc in npcs.iter().filter(|n| n.zone_id == zone) {
                        let home = tp(npc.home_x, npc.home_y);
                        let spawn = tp(npc.spawn_x, npc.spawn_y);
                        let dist = tile.x.abs_diff(home.x) + tile.y.abs_diff(home.y);
                        if tile == home {
                            flag("npc-home", &npc.npc_id);
                        }
                        if tile == spawn {
                            flag("npc-spawn", &npc.npc_id);
                        }
                        if dist <= u32::from(npc.wander_radius) {
                            flag("npc-wander-disc", &npc.npc_id);
                        }
                    }
                    for heal in heals.iter().filter(|h| h.zone_id == zone) {
                        if tile == tp(heal.tile_x, heal.tile_y) {
                            flag("heal-tile", "the heal location");
                        }
                    }
                }
            }
        }
        conflicts
    }

    /// `true` iff some conflict carries `tag` for the warp endpoint `end`
    /// (`"from"` or `"to_tile"`).
    fn flagged(conflicts: &[String], tag: &str, end: &str) -> bool {
        let prefix = format!("{tag}: endpoint {end} ");
        conflicts.iter().any(|c| c.starts_with(&prefix))
    }

    fn assert_flagged(conflicts: &[String], tag: &str, end: &str) {
        assert!(
            flagged(conflicts, tag, end),
            "expected a `{tag}` conflict on endpoint `{end}`, got: {conflicts:?}"
        );
    }

    fn assert_not_flagged(conflicts: &[String], tag: &str, end: &str) {
        assert!(
            !flagged(conflicts, tag, end),
            "unexpected `{tag}` conflict on endpoint `{end}`: {conflicts:?}"
        );
    }

    /// Criterion QF15.2: every shipped warp endpoint (both ends of both warps)
    /// is off every NPC's home / spawn / wander disc and off the heal tile.
    /// Kills: the pre-qf-15 content, where zone 0's warp (5,5) was elder_oak's
    /// home tile AND inside her radius-2 wander disc — chasing her teleported
    /// the player. The anti-vacuity asserts keep a loader that returns nothing
    /// (or content in disjoint zones) from passing the scan trivially.
    #[test]
    fn warps_avoid_npc_homes_and_the_heal_tile() {
        use crate::content::{load_heal_locations, load_npc_defs, load_zone_maps};
        let maps = load_zone_maps().expect("zone maps must load");
        let npcs = load_npc_defs().expect("npc defs must load");
        let heals = load_heal_locations().expect("heal locations must load");

        let warp_count: usize = maps.iter().map(|m| m.warps.len()).sum();
        assert!(warp_count >= 1, "no warp examined — vacuous");
        assert!(!npcs.is_empty(), "no NPC examined — vacuous");
        assert!(!heals.is_empty(), "no heal location examined — vacuous");
        let warp_zones: Vec<u32> = maps
            .iter()
            .flat_map(|m| m.warps.iter().flat_map(move |w| [m.zone_id, w.to_zone]))
            .collect();
        assert!(
            npcs.iter().any(|n| warp_zones.contains(&n.zone_id)),
            "no NPC shares a zone with a warp endpoint — the NPC arms compare nothing"
        );
        assert!(
            heals.iter().any(|h| warp_zones.contains(&h.zone_id)),
            "no heal tile shares a zone with a warp endpoint — the heal arm compares nothing"
        );

        let conflicts = warp_conflicts(&maps, &npcs, &heals);
        assert!(
            conflicts.is_empty(),
            "warp endpoints collide with NPC / heal content: {conflicts:#?}"
        );
    }

    /// Kills: a scan that false-positives — it must be silent for endpoints that
    /// are close to, but not inside, an NPC's footprint. (4,2) is one tile past
    /// the radius-1 disc around home (4,4); (5,5) is Manhattan 2 (Chebyshev 1)
    /// from home, so a Chebyshev disc would wrongly flag it; zone 1 reuses the
    /// NPC's home coordinates but is a different zone.
    #[test]
    fn warp_conflicts_is_empty_for_endpoints_one_tile_past_the_wander_disc() {
        let first = warp_def((4, 2), 1, (4, 4));
        let second = warp_def((5, 5), 1, (6, 6));
        let maps = [map_with(0, vec![first, second])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let heals = [heal_at(0, (7, 2))];
        let conflicts = warp_conflicts(&maps, &npcs, &heals);
        assert!(conflicts.is_empty(), "false positive: {conflicts:?}");
    }

    /// Kills: a scan that matches coordinates without the zone — the NPC lives in
    /// zone 0 and the heal tile is in zone 0, but every endpoint here is in zone
    /// 1 or 2 at those same coordinates (home (4,4), spawn (4,3), heal (7,2)).
    #[test]
    fn warp_conflicts_ignores_identical_coordinates_in_a_different_zone() {
        let first = warp_def((4, 4), 2, (7, 2));
        let second = warp_def((4, 3), 2, (5, 4));
        let maps = [map_with(1, vec![first, second])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let heals = [heal_at(0, (7, 2))];
        let conflicts = warp_conflicts(&maps, &npcs, &heals);
        assert!(
            conflicts.is_empty(),
            "same coordinates in another zone are not a collision: {conflicts:?}"
        );
    }

    /// Kills: a scan that never checks the SOURCE endpoint against NPC homes
    /// (the exact pre-qf-15 shape: zone 0's warp leaves from the NPC's home).
    #[test]
    fn warp_conflicts_flags_a_warp_source_on_an_npc_home_tile() {
        let maps = [map_with(0, vec![warp_def((4, 4), 1, (1, 1))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_flagged(&conflicts, "npc-home", "from");
        assert_not_flagged(&conflicts, "npc-home", "to_tile");
        assert_not_flagged(&conflicts, "npc-spawn", "from");
    }

    /// Kills: a scan that never checks the DESTINATION endpoint against NPC
    /// homes, or that checks it in the source zone instead of `to_zone` (the
    /// warp lives in zone 1, the NPC in zone 0).
    #[test]
    fn warp_conflicts_flags_a_warp_destination_on_an_npc_home_tile() {
        let maps = [map_with(1, vec![warp_def((1, 1), 0, (4, 4))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_flagged(&conflicts, "npc-home", "to_tile");
        assert_not_flagged(&conflicts, "npc-home", "from");
    }

    /// Kills: a scan with no spawn arm. Radius 0 collapses the wander disc onto
    /// home and spawn (4,3) != home (4,4), so ONLY the spawn arm can flag it.
    #[test]
    fn warp_conflicts_flags_a_warp_source_on_an_npc_spawn_tile() {
        let maps = [map_with(0, vec![warp_def((4, 3), 1, (1, 1))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 0)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "npc-spawn", "from");
    }

    /// Kills: a spawn arm that only looks at the source endpoint.
    #[test]
    fn warp_conflicts_flags_a_warp_destination_on_an_npc_spawn_tile() {
        let maps = [map_with(1, vec![warp_def((1, 1), 0, (4, 3))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 0)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "npc-spawn", "to_tile");
    }

    /// Kills: a scan that checks only home/spawn points and not the wander disc.
    /// (5,4) is distance 1 from home (4,4) — exactly the radius-1 boundary
    /// (inclusive) — and is neither home nor spawn (4,3).
    #[test]
    fn warp_conflicts_flags_a_warp_source_inside_an_npc_wander_disc() {
        let maps = [map_with(0, vec![warp_def((5, 4), 1, (1, 1))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "npc-wander-disc", "from");
    }

    /// Kills: a wander-disc arm that only looks at the source endpoint.
    /// (4,5) is distance 1 from home (4,4), neither home nor spawn (4,3).
    #[test]
    fn warp_conflicts_flags_a_warp_destination_inside_an_npc_wander_disc() {
        let maps = [map_with(1, vec![warp_def((1, 1), 0, (4, 5))])];
        let npcs = [npc_at(0, (4, 4), (4, 3), 1)];
        let conflicts = warp_conflicts(&maps, &npcs, &[]);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "npc-wander-disc", "to_tile");
    }

    /// Kills: a scan with no heal arm for the source endpoint. The only NPC is
    /// far away (home (4,4), radius 1), so ONLY the heal arm can flag (7,2).
    #[test]
    fn warp_conflicts_flags_a_warp_source_on_the_heal_tile() {
        let maps = [map_with(0, vec![warp_def((7, 2), 1, (1, 1))])];
        let npcs = [npc_at(0, (4, 4), (4, 4), 1)];
        let heals = [heal_at(0, (7, 2))];
        let conflicts = warp_conflicts(&maps, &npcs, &heals);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "heal-tile", "from");
    }

    /// Kills: a heal arm that only looks at the source endpoint, or that checks
    /// the destination in the source zone (the warp lives in zone 1, the heal
    /// location in zone 0).
    #[test]
    fn warp_conflicts_flags_a_warp_destination_on_the_heal_tile() {
        let maps = [map_with(1, vec![warp_def((1, 1), 0, (7, 2))])];
        let npcs = [npc_at(0, (4, 4), (4, 4), 1)];
        let heals = [heal_at(0, (7, 2))];
        let conflicts = warp_conflicts(&maps, &npcs, &heals);
        assert_eq!(conflicts.len(), 1, "{conflicts:?}");
        assert_flagged(&conflicts, "heal-tile", "to_tile");
    }

    // -----------------------------------------------------------------------
    // Boundary tests for check 4 (map dims <= ZoneDef
    // bounds). The existing oversize-map test checks width > max_w (already
    // Errs with both `>` and `>=`) and therefore cannot kill the `>`→`>=`
    // width flip. These tests use EXACT-FIT inputs that pass the real guard
    // (`> max` is false) but FAIL under the flip (`>= max` is true → wrongly
    // Errs).
    // -----------------------------------------------------------------------

    /// kills: game-core/src/world.rs:250:31: replace > with >= in validate_zone_maps
    ///
    /// A map whose width equals the ZoneDef bound (exact fit) must PASS check 4.
    /// The real `tile_map.width > max_w` is false (3 > 3 is false) → Ok.
    /// `>`→`>=`: `3 >= 3` is true → wrongly Errs.
    #[test]
    fn validate_zone_maps_accepts_width_exactly_equal_to_zone_def_bound() {
        // zone_def 3×10, map 3 wide × 1 tall (exact width fit, well within height).
        let zone_maps = vec![zone_map_def(0, vec!["..."], vec![])];
        let zones = vec![zone_def(0, 3, 10)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_ok(),
            "a map whose width equals the ZoneDef bound must pass check 4; \
             a `>`→`>=` flip makes `3 >= 3` true and wrongly Errs. Error: {:?}",
            result.err()
        );
    }

    /// kills: game-core/src/world.rs:250:58: replace > with == in validate_zone_maps
    /// kills: game-core/src/world.rs:250:58: replace > with >= in validate_zone_maps
    ///
    /// A map whose height equals the ZoneDef bound (exact fit) must PASS check 4.
    /// The real `tile_map.height > max_h` is false (2 > 2 is false) → Ok.
    /// `>`→`==`: `2 == 2` is true → wrongly Errs.
    /// `>`→`>=`: `2 >= 2` is true → wrongly Errs.
    #[test]
    fn validate_zone_maps_accepts_height_exactly_equal_to_zone_def_bound() {
        // zone_def 10×2, map 1 wide × 2 tall (well within width, exact height fit).
        let zone_maps = vec![zone_map_def(0, vec![".", "."], vec![])];
        let zones = vec![zone_def(0, 10, 2)];
        let result = validate_zone_maps(&zone_maps, &zones);
        assert!(
            result.is_ok(),
            "a map whose height equals the ZoneDef bound must pass check 4; \
             `>`→`==` and `>`→`>=` both make 2==2 or 2>=2 true and wrongly Err. Error: {:?}",
            result.err()
        );
    }

    // -----------------------------------------------------------------------
    // Terrain grammar: ten tile classes, one grid, deep-water shore rule.
    //
    // Every expected value below is hand-typed from the spec's class table:
    //   Floor '.' walk · Wall '#' block · TallGrass '~' walk+encounter ·
    //   Path '=' walk · Sand ':' walk · ShallowWater 'w' walk ·
    //   DeepWater 'W' block · Rock '^' block · Tree 'T' block · Bush '*' block.
    // -----------------------------------------------------------------------

    /// Ten-glyph fixture, width 2 × height 10 (non-square): column 0 is Floor,
    /// column 1 of row y holds the class of table row y.
    const TEN_CLASS_ROWS: [&str; 10] = ["..", ".#", ".~", ".=", ".:", ".w", ".W", ".^", ".T", ".*"];

    /// `(row y, class name, a step onto it MOVES)` — hand-typed from the table.
    const TEN_CLASS_MOVES: [(i32, &str, bool); 10] = [
        (0, "Floor", true),
        (1, "Wall", false),
        (2, "TallGrass", true),
        (3, "Path", true),
        (4, "Sand", true),
        (5, "ShallowWater", true),
        (6, "DeepWater", false),
        (7, "Rock", false),
        (8, "Tree", false),
        (9, "Bush", false),
    ];

    fn ten_class_map() -> TileMap {
        TileMap::from_rows(0, &TEN_CLASS_ROWS).expect("all ten class glyphs must build a map")
    }

    /// WAP1.1: an unknown glyph stays a load error naming the glyph AND its tile,
    /// including when the rows also hold the new class glyphs.
    /// Kills: an unknown glyph defaulted to Floor/Wall (silent), an error that drops
    /// the coordinates or swaps x/y, and a `from_char` that still rejects the new
    /// glyphs (the second map would then fail on `'='` at (0,0), not on `'X'`).
    #[test]
    fn unknown_glyph_is_a_load_error_naming_glyph_and_tile_wap1_1() {
        assert_eq!(
            TileMap::from_rows(0, &["..", ".Z"]),
            Err("unknown tile char 'Z' at (1,1)".to_string())
        );
        assert_eq!(
            TileMap::from_rows(0, &["=:", "wW", "^X"]),
            Err("unknown tile char 'X' at (1,2)".to_string())
        );
    }

    /// WAP1.2: stepping East from Floor onto each class moves onto ground, tall
    /// grass, path, sand and shallow water, and bumps on wall, deep water, rock,
    /// tree and bush.
    /// Kills: deep water/rock/tree/bush made walkable (walk on the lake), path/sand/
    /// shallow water made blocking, or a map that cannot even hold the new glyphs.
    #[test]
    fn each_class_moves_or_bumps_by_the_class_table_wap1_2() {
        let m = ten_class_map();
        for (y, name, moves) in TEN_CLASS_MOVES {
            let s = at(0, y, Direction::North);
            let r = apply_move(&s, MoveInput::Step(Direction::East), &m, Millis(5));
            assert_eq!(r.facing, Direction::East, "{name}: always turns to face");
            if moves {
                assert_eq!(r.pos, TilePos { x: 1, y }, "{name} must be walked onto");
                assert_eq!(r.action, ActionState::Walking, "{name}: a move walks");
            } else {
                assert_eq!(r.pos, TilePos { x: 0, y }, "{name} must bump");
                assert_eq!(r.action, ActionState::Idle, "{name}: a bump is idle");
            }
        }
    }

    /// WAP1.2: only tall grass reports `is_grass`, and only a move onto it fires the
    /// encounter trigger; TallGrass→Path does not, Path→TallGrass does.
    /// Kills: water or bush flagged as grass (`encounter_kind` Grass on another class),
    /// a grass layer built from walkability, or a trigger keyed on the tile left.
    #[test]
    fn only_tall_grass_reports_is_grass_and_triggers_on_entry_wap1_2() {
        let m = ten_class_map();
        for (y, name, _) in TEN_CLASS_MOVES {
            assert_eq!(
                m.is_grass(TilePos { x: 1, y }),
                y == 2,
                "{name}: is_grass only on the TallGrass row"
            );
            assert!(
                !m.is_grass(TilePos { x: 0, y }),
                "row {y} column 0 is Floor"
            );
            let from = TilePos { x: 0, y };
            let r = apply_move(
                &at(0, y, Direction::East),
                MoveInput::Step(Direction::East),
                &m,
                Millis(1),
            );
            assert_eq!(
                super::encounter_step_kind(from, r.pos, &m) == super::EncounterKind::Grass,
                y == 2,
                "{name}: the trigger fires only on a move onto TallGrass"
            );
        }
        let strip = TileMap::from_rows(0, &["~="]).expect("grass + path row builds");
        let grass = TilePos { x: 0, y: 0 };
        let path = TilePos { x: 1, y: 0 };
        assert!(!strip.is_grass(path), "Path is not grass");
        assert_ne!(
            super::encounter_step_kind(grass, path, &strip),
            super::EncounterKind::Grass,
            "TallGrass -> Path must not trigger"
        );
        assert_eq!(
            super::encounter_step_kind(path, grass, &strip),
            super::EncounterKind::Grass,
            "Path -> TallGrass must trigger"
        );
    }

    /// The exact WAP1.3 rejection text (contract format; `{:?}` of TilePos/TileKind).
    fn deep_water_err(zone_id: u32, p: TilePos, q: TilePos) -> String {
        let kind = crate::types::TileKind::Floor;
        format!(
            "zone_map zone_id {zone_id}: deep water at {p:?} borders non-water {kind:?} at {q:?}"
        )
    }

    /// 5×5: `W` at (2,2), an 8-ring of `w`, an outer ring of `.` (Floor at
    /// distance 2 from the deep water).
    fn lagoon_5x5() -> Vec<Vec<char>> {
        [".....", ".www.", ".wWw.", ".www.", "....."]
            .iter()
            .map(|r| r.chars().collect())
            .collect()
    }

    fn rows_of(grid: &[Vec<char>]) -> Vec<String> {
        grid.iter().map(|r| r.iter().collect()).collect()
    }

    fn validate_rows(zone_id: u32, rows: &[String], w: u32, h: u32) -> Result<(), String> {
        let refs: Vec<&str> = rows.iter().map(String::as_str).collect();
        validate_zone_maps(
            &[zone_map_def(zone_id, refs, vec![])],
            &[zone_def(zone_id, w, h)],
        )
    }

    /// WAP1.3: a Floor at ANY of the eight neighbours of a deep-water tile rejects
    /// the map, naming the deep tile, the neighbour's class and the neighbour.
    /// Kills: a 4-neighbour-only check (misses the four diagonals), a window
    /// shifted by one on either axis, a check that names the wrong tile, and a
    /// validator with no deep-water rule at all.
    #[test]
    fn deep_water_with_floor_at_any_of_eight_neighbours_is_rejected_wap1_3() {
        let offsets: [(i32, i32, &str); 8] = [
            (0, -1, "N"),
            (0, 1, "S"),
            (1, 0, "E"),
            (-1, 0, "W"),
            (1, -1, "NE"),
            (-1, -1, "NW"),
            (1, 1, "SE"),
            (-1, 1, "SW"),
        ];
        for (dx, dy, label) in offsets {
            let mut grid = lagoon_5x5();
            let q = TilePos {
                x: 2 + dx,
                y: 2 + dy,
            };
            grid[q.y as usize][q.x as usize] = '.';
            assert_eq!(
                validate_rows(4, &rows_of(&grid), 5, 5),
                Err(deep_water_err(4, TilePos { x: 2, y: 2 }, q)),
                "Floor at the {label} neighbour of the deep water must be rejected"
            );
        }
    }

    /// WAP1.3: deep water ringed by water is accepted — an all-shallow ring, and a
    /// 3×3 core mixing deep and shallow — with Floor two tiles away.
    /// Kills: a rule that rejects every deep tile, one that rejects deep-beside-
    /// deep, and a window of radius 2 (would see the Floor at distance 2).
    #[test]
    fn deep_water_ringed_by_water_is_accepted_wap1_3() {
        let ring = validate_rows(0, &rows_of(&lagoon_5x5()), 5, 5);
        assert_eq!(ring, Ok(()), "W ringed by w, Floor at distance 2");
        let mixed: Vec<String> = [
            ".......", ".wwwww.", ".wWwWw.", ".wwWww.", ".wWwWw.", ".wwwww.", ".......",
        ]
        .iter()
        .map(|r| r.to_string())
        .collect();
        assert_eq!(
            validate_rows(0, &mixed, 7, 7),
            Ok(()),
            "a mixed w/W core ringed by w is a legal lake"
        );
    }

    /// WAP1.3 edge rule: out-of-bounds neighbours are IGNORED (no land off the
    /// map), at the top-left corner, the bottom-right corner of a non-square map,
    /// and mid-way down the right edge.
    /// Kills: treating off-map as non-water (rejects every sea that touches the
    /// edge), a `+1` that wraps onto the next row's first column (the right-edge
    /// case would then see the Floor at column 0), and a width/height swap.
    #[test]
    fn deep_water_at_the_map_edge_ignores_out_of_bounds_neighbours_wap1_3() {
        let cases: [(&str, &[&str], u32, u32); 3] = [
            ("top-left (0,0)", &["Ww.", "ww."], 3, 2),
            ("bottom-right (3,2)", &["....", "..ww", "..wW"], 4, 3),
            ("right edge (3,1)", &["..ww", "..wW", "..ww"], 4, 3),
        ];
        for (label, rows, w, h) in cases {
            let rows: Vec<String> = rows.iter().map(|r| r.to_string()).collect();
            assert_eq!(
                validate_rows(0, &rows, w, h),
                Ok(()),
                "deep water at the {label} with only in-bounds water neighbours"
            );
        }
    }

    /// WAP1.3: every non-water class beside deep water is rejected.
    /// Kills: a rule that only rejects Floor (or only walkable classes) — wall,
    /// rock, tree and bush are not water either.
    #[test]
    fn every_non_water_class_beside_deep_water_is_rejected_wap1_3() {
        for glyph in ['.', '#', '~', '=', ':', '^', 'T', '*'] {
            let mut grid = lagoon_5x5();
            grid[2][3] = glyph;
            let err = validate_rows(0, &rows_of(&grid), 5, 5)
                .expect_err("a non-water East neighbour of deep water must be rejected");
            assert!(
                err.contains("deep water at TilePos { x: 2, y: 2 } borders non-water "),
                "glyph {glyph:?}: names the deep tile; got {err}"
            );
            assert!(
                err.ends_with(" at TilePos { x: 3, y: 2 }"),
                "glyph {glyph:?}: names the offending neighbour; got {err}"
            );
        }
    }

    /// WAP1.3: with two deep tiles where only the SECOND (row-major) is bad, the
    /// map is rejected naming the second.
    /// Kills: a check that stops after the first deep tile, or that only looks at
    /// the first deep tile it finds.
    #[test]
    fn only_the_second_deep_water_tile_bad_is_rejected_naming_it_wap1_3() {
        let rows: Vec<String> = ["www.www", "wWw.wWw", "www.ww."]
            .iter()
            .map(|r| r.to_string())
            .collect();
        assert_eq!(
            validate_rows(2, &rows, 7, 3),
            Err(deep_water_err(
                2,
                TilePos { x: 5, y: 1 },
                TilePos { x: 6, y: 2 }
            ))
        );
    }

    /// WAP1.3: with two zone maps where only the SECOND zone is bad, validation
    /// rejects naming that zone.
    /// Kills: a deep-water check run only on the first map, or a message that
    /// names the wrong zone id.
    #[test]
    fn only_the_second_zone_bad_is_rejected_naming_that_zone_wap1_3() {
        let good = rows_of(&lagoon_5x5());
        let mut bad_grid = lagoon_5x5();
        bad_grid[2][3] = '.';
        let bad = rows_of(&bad_grid);
        let good_refs: Vec<&str> = good.iter().map(String::as_str).collect();
        let bad_refs: Vec<&str> = bad.iter().map(String::as_str).collect();
        let maps = vec![
            zone_map_def(0, good_refs, vec![]),
            zone_map_def(1, bad_refs, vec![]),
        ];
        let zones = vec![zone_def(0, 5, 5), zone_def(1, 5, 5)];
        assert_eq!(
            validate_zone_maps(&maps, &zones),
            Err(deep_water_err(
                1,
                TilePos { x: 2, y: 2 },
                TilePos { x: 3, y: 2 }
            ))
        );
    }

    /// WAP1.1: the map keeps each tile's class; `terrain_at` reads it back exactly
    /// and is `None` off-map (never a default, never a panic).
    /// Kills: a terrain layer indexed `x*height+y` / `y*height+x` (the 2×10 map is
    /// non-square), a missing bounds check (`(2,0)` would read row 1's Floor), an
    /// `unwrap_or(Floor)` off-map, and a terrain layer rebuilt from walkable/grass
    /// (cannot tell water from rock).
    #[test]
    fn terrain_at_reports_each_class_and_none_off_map_wap1_1() {
        use crate::types::TileKind;
        let expected: [TileKind; 10] = [
            TileKind::Floor,
            TileKind::Wall,
            TileKind::TallGrass,
            TileKind::Path,
            TileKind::Sand,
            TileKind::ShallowWater,
            TileKind::DeepWater,
            TileKind::Rock,
            TileKind::Tree,
            TileKind::Bush,
        ];
        let m = ten_class_map();
        for (y, kind) in (0i32..).zip(expected) {
            assert_eq!(
                m.terrain_at(TilePos { x: 1, y }),
                Some(kind),
                "row {y} column 1"
            );
            assert_eq!(
                m.terrain_at(TilePos { x: 0, y }),
                Some(TileKind::Floor),
                "row {y} column 0"
            );
        }
        for (x, y) in [
            (-1, 0),
            (2, 0),
            (0, 10),
            (0, -1),
            (2, 9),
            (i32::MAX, i32::MAX),
        ] {
            assert_eq!(m.terrain_at(TilePos { x, y }), None, "({x},{y}) is off-map");
        }
    }

    // -----------------------------------------------------------------------
    // Wading: shallow water is walkable, deep water blocks.
    // -----------------------------------------------------------------------

    /// Floor (1,1) has shallow water on all four sides; floor (5,1) has deep water
    /// on all four sides. `from_rows` does not run the shore rule, so deep water
    /// may border floor here.
    const WADE_ROWS: [&str; 3] = ["www.WWW", "w.w.W.W", "www.WWW"];

    /// `(direction, the shallow tile beside (1,1), the deep tile beside (5,1))`.
    type WadeTarget = (Direction, (i32, i32), (i32, i32));

    /// One [`WadeTarget`] per direction.
    const WADE_TARGETS: [WadeTarget; 4] = [
        (Direction::North, (1, 0), (5, 0)),
        (Direction::South, (1, 2), (5, 2)),
        (Direction::East, (2, 1), (6, 1)),
        (Direction::West, (0, 1), (4, 1)),
    ];

    fn wade_map() -> TileMap {
        TileMap::from_rows(0, &WADE_ROWS).expect("wading fixture builds")
    }

    /// A step onto shallow water moves and walks in every direction; a step onto
    /// deep water turns and stays idle; `Face` of the faced direction steps alike.
    /// kills: shallow water left blocking; deep water made walkable with it; a rule
    /// keyed on direction.
    #[test]
    fn a_step_onto_shallow_water_moves_and_onto_deep_water_bumps_wr261204u_1() {
        use crate::types::TileKind;
        let m = wade_map();
        for (dir, (sx, sy), (dx, dy)) in WADE_TARGETS {
            assert_eq!(
                m.terrain_at(tp(sx, sy)),
                Some(TileKind::ShallowWater),
                "fixture: ({sx},{sy}) is shallow water"
            );
            assert_eq!(
                m.terrain_at(tp(dx, dy)),
                Some(TileKind::DeepWater),
                "fixture: ({dx},{dy}) is deep water"
            );
            let other = if dir == Direction::North {
                Direction::South
            } else {
                Direction::North
            };
            let r = apply_move(&at(1, 1, other), MoveInput::Step(dir), &m, Millis(5));
            assert_eq!(
                r.pos,
                tp(sx, sy),
                "{dir:?}: a step onto shallow water moves"
            );
            assert_eq!(r.action, ActionState::Walking, "{dir:?}: a wade walks");
            assert_eq!(r.facing, dir, "{dir:?}: faces the step");
            let r = apply_move(&at(5, 1, other), MoveInput::Step(dir), &m, Millis(5));
            assert_eq!(r.pos, tp(5, 1), "{dir:?}: a step onto deep water bumps");
            assert_eq!(r.action, ActionState::Idle, "{dir:?}: a bump is idle");
            assert_eq!(r.facing, dir, "{dir:?}: a bump still turns");
            let r = apply_move(&at(1, 1, dir), MoveInput::Face(dir), &m, Millis(5));
            assert_eq!(
                r.pos,
                tp(sx, sy),
                "{dir:?}: Face of the faced shallow tile steps"
            );
            assert_eq!(r.action, ActionState::Walking);
            let r = apply_move(&at(5, 1, dir), MoveInput::Face(dir), &m, Millis(5));
            assert_eq!(
                r.pos,
                tp(5, 1),
                "{dir:?}: Face of the faced deep tile bumps"
            );
            assert_eq!(r.action, ActionState::Idle);
        }
        // Shallow (1,0) -> shallow (2,0) -> floor (3,0).
        let r = apply_move(
            &at(1, 0, Direction::North),
            MoveInput::Step(Direction::East),
            &m,
            Millis(5),
        );
        assert_eq!(r.pos, tp(2, 0), "shallow onto shallow moves");
        assert_eq!(r.action, ActionState::Walking);
        let r = apply_move(&r, MoveInput::Step(Direction::East), &m, Millis(10));
        assert_eq!(r.pos, tp(3, 0), "shallow back onto land moves");
        assert_eq!(r.action, ActionState::Walking);
    }

    /// A jump onto shallow water moves; a jump onto deep water hops in place; both
    /// keep the facing and jump.
    /// kills: the jump path left asking a table where shallow water blocks; deep
    /// water jumpable.
    #[test]
    fn a_jump_onto_shallow_water_moves_and_onto_deep_water_hops_in_place_wr261204u_1() {
        let m = wade_map();
        for (dir, (sx, sy), _) in WADE_TARGETS {
            let r = apply_move(&at(1, 1, dir), MoveInput::Jump, &m, Millis(9));
            assert_eq!(
                r.pos,
                tp(sx, sy),
                "{dir:?}: a jump onto shallow water moves"
            );
            assert_eq!(r.action, ActionState::Jumping);
            assert_eq!(r.facing, dir);
            let r = apply_move(&at(5, 1, dir), MoveInput::Jump, &m, Millis(9));
            assert_eq!(
                r.pos,
                tp(5, 1),
                "{dir:?}: a jump onto deep water hops in place"
            );
            assert_eq!(r.action, ActionState::Jumping);
            assert_eq!(r.facing, dir);
        }
    }

    /// On zone 1's shipped map a step from the sand (30,6) South lands on the
    /// shallow (30,7); a step from the shallow (20,10) East toward the deep (21,10)
    /// bumps; walking from the landing reaches every shallow tile and no deep one.
    /// kills: shallow water still blocking on a real map; deep water opened with
    /// shallow; a shallow pocket the walk cannot reach.
    #[test]
    fn a_character_wades_zone_1_shallows_and_deep_water_stops_it_wr261204u_1() {
        use crate::types::TileKind;
        let map = tideglass_map();
        assert_eq!(map.terrain_at(tp(30, 6)), Some(TileKind::Sand), "fixture");
        assert_eq!(
            map.terrain_at(tp(30, 7)),
            Some(TileKind::ShallowWater),
            "fixture"
        );
        assert_eq!(
            map.terrain_at(tp(20, 10)),
            Some(TileKind::ShallowWater),
            "fixture"
        );
        assert_eq!(
            map.terrain_at(tp(21, 10)),
            Some(TileKind::DeepWater),
            "fixture"
        );
        let r = apply_move(
            &idle_state_at(tp(30, 6)),
            MoveInput::Step(Direction::South),
            &map,
            Millis(0),
        );
        assert_eq!(r.pos, tp(30, 7), "sand (30,6) South wades onto (30,7)");
        assert_eq!(r.action, ActionState::Walking);
        let r = apply_move(
            &idle_state_at(tp(20, 10)),
            MoveInput::Step(Direction::East),
            &map,
            Millis(0),
        );
        assert_eq!(r.pos, tp(20, 10), "deep water (21,10) stops the wader");
        assert_eq!(r.facing, Direction::East);
        assert_eq!(r.action, ActionState::Idle);
        assert!(
            count_terrain(&map, TileKind::ShallowWater) >= 1,
            "fixture: shallow"
        );
        assert!(
            count_terrain(&map, TileKind::DeepWater) >= 1,
            "fixture: deep"
        );
        let reached = reachable_from_landing(&map);
        for p in grid_tiles(&map) {
            match map.terrain_at(p) {
                Some(TileKind::ShallowWater) => assert!(
                    reached.contains(&p),
                    "shallow ({},{}) is reached from the landing",
                    p.x,
                    p.y
                ),
                Some(TileKind::DeepWater) => assert!(
                    !reached.contains(&p),
                    "deep ({},{}) is never reached",
                    p.x,
                    p.y
                ),
                _ => {}
            }
        }
    }

    /// A character saved on zone 1's shallow (30,7) resumes there; on the deep
    /// (21,10) or off the map it does not.
    /// kills: a resume check that is not the walk rule; deep water resumable.
    #[test]
    fn a_character_saved_on_shallow_water_resumes_there_and_not_on_deep_water_wr261204u_1() {
        let map = tideglass_map();
        assert!(
            super::can_resume_at(&map, tp(30, 7)),
            "shallow water resumes"
        );
        assert!(
            !super::can_resume_at(&map, tp(21, 10)),
            "deep water does not"
        );
        assert!(!super::can_resume_at(&map, tp(32, 7)), "east of the map");
        assert!(!super::can_resume_at(&map, tp(30, -1)), "north of the map");
        assert!(
            super::can_resume_at(&map, tp(30, 6)),
            "control: sand resumes"
        );
    }

    // -----------------------------------------------------------------------
    // Slot dating: next_slot, MoveKind, Slot, move_kind, future_slots
    // -----------------------------------------------------------------------

    mod slot_dating {
        use super::super::{
            apply_move, apply_move_dated, effect_due_ms, effect_is_early, future_slots, move_kind,
            next_held_slot, next_slot, zone_0, DatedMove, MoveApply, MoveKind, Slot, TooEarly,
            ALLOW_MS, EFFECT_LEAD_MS, LATE_STEP_SPAN_MS, MAX_SLOT_LEAD_MS, MOVE_APPLY, STEP_MS,
            TOO_EARLY_MS, TURN_MS,
        };
        use crate::types::{ActionState, CharacterState, Direction, Millis, MoveInput, TilePos};
        use proptest::prelude::*;
        use std::hint::black_box;

        const E: Direction = Direction::East;
        const N: Direction = Direction::North;

        /// The previous slot of the dating tests: a step East from 10 000 ms, ending at 10 200 ms.
        const PREV_START: i64 = 10_000;
        const PREV_END: i64 = 10_200;

        fn step_e() -> Slot {
            Slot {
                start_ms: PREV_START,
                dur_ms: 200,
                kind: MoveKind::Step(E),
            }
        }

        fn at(x: i32, y: i32, facing: Direction) -> CharacterState {
            CharacterState {
                pos: TilePos { x, y },
                facing,
                action: ActionState::Idle,
                move_started_at: Millis(0),
            }
        }

        fn dir(code: u8) -> Direction {
            crate::types::dir_from_code(code).expect("a code in 0..4")
        }

        fn kind_of(k: u8, d: u8) -> MoveKind {
            match k {
                0 => MoveKind::Step(dir(d)),
                1 => MoveKind::Turn(dir(d)),
                2 => MoveKind::Bump(dir(d)),
                _ => MoveKind::Jump,
            }
        }

        /// The duration the spec gives each kind: a turn 150 ms, everything else 200 ms.
        fn spec_dur(kind: MoveKind) -> i64 {
            match kind {
                MoveKind::Turn(_) => 150,
                MoveKind::Step(_) | MoveKind::Bump(_) | MoveKind::Jump => 200,
            }
        }

        // --- constants -----------------------------------------------------

        /// The four dating constants and the slot-lead bound carry their spec'd values.
        #[test]
        fn slot_constants_are_150_50_550_150_and_750_wr261204_x1() {
            assert_eq!(black_box(TURN_MS), 150, "TURN_MS");
            assert_eq!(black_box(ALLOW_MS), 50, "ALLOW_MS");
            assert_eq!(black_box(TOO_EARLY_MS), 550, "TOO_EARLY_MS");
            assert_eq!(black_box(EFFECT_LEAD_MS), 150, "EFFECT_LEAD_MS");
            assert_eq!(black_box(MAX_SLOT_LEAD_MS), 750, "MAX_SLOT_LEAD_MS");
        }

        /// The span over which a late held step's back-dating shrinks to zero is 200 ms.
        #[test]
        fn late_step_span_is_200_ms_wr261204_y6_1() {
            assert_eq!(black_box(LATE_STEP_SPAN_MS), 200);
        }

        /// The build applies each accepted input at accept.
        #[test]
        fn the_shipped_move_apply_mode_is_accept_wr261204_x3_1() {
            assert_eq!(black_box(MOVE_APPLY), MoveApply::Accept);
        }

        // --- durations -----------------------------------------------------

        /// A turn lasts TURN_MS; a step, a bump and a jump last STEP_MS, in every direction.
        #[test]
        fn a_turn_lasts_150_ms_and_every_other_kind_200_ms_wr261204_x1() {
            for d in 0u8..4 {
                assert_eq!(MoveKind::Turn(dir(d)).dur_ms(), 150, "turn {d}");
                assert_eq!(MoveKind::Turn(dir(d)).dur_ms(), TURN_MS, "turn {d}");
                assert_eq!(MoveKind::Step(dir(d)).dur_ms(), 200, "step {d}");
                assert_eq!(MoveKind::Bump(dir(d)).dur_ms(), 200, "bump {d}");
                assert_eq!(MoveKind::Bump(dir(d)).dur_ms(), STEP_MS, "bump {d}");
            }
            assert_eq!(MoveKind::Jump.dur_ms(), 200, "jump");
        }

        /// A slot ends its duration after its start.
        #[test]
        fn a_slot_ends_its_duration_after_its_start_wr261204_x1() {
            let turn = Slot {
                start_ms: 1_000,
                dur_ms: 150,
                kind: MoveKind::Turn(N),
            };
            assert_eq!(turn.end_ms(), 1_150);
            assert_eq!(step_e().end_ms(), PREV_END);
        }

        /// A slot end past i64::MAX saturates instead of panicking or wrapping.
        #[test]
        fn a_slot_end_saturates_at_i64_max_wr261204_x2() {
            let late = Slot {
                start_ms: i64::MAX - 10,
                dur_ms: 200,
                kind: MoveKind::Step(E),
            };
            assert_eq!(late.end_ms(), i64::MAX);
        }

        // --- next_slot: continuation -----------------------------------------

        /// With no previous move, a move is dated at its accept time.
        #[test]
        fn a_first_move_is_dated_now_wr261204_x1() {
            for this in [
                MoveKind::Step(E),
                MoveKind::Turn(N),
                MoveKind::Bump(N),
                MoveKind::Jump,
            ] {
                assert_eq!(next_slot(None, this, 4_321), Ok(4_321), "{this:?}");
            }
        }

        /// A same-direction step arriving before the previous end is dated at that end.
        #[test]
        fn a_same_direction_step_arriving_before_the_previous_end_is_dated_at_it_wr261204_x1() {
            assert_eq!(
                next_slot(Some(step_e()), MoveKind::Step(E), PREV_END - 100),
                Ok(PREV_END)
            );
        }

        /// A same-direction step arriving exactly at the previous end is dated at it.
        #[test]
        fn a_same_direction_step_arriving_at_the_previous_end_is_dated_at_it_wr261204_x1() {
            assert_eq!(
                next_slot(Some(step_e()), MoveKind::Step(E), PREV_END),
                Ok(PREV_END)
            );
        }

        /// A same-direction step arriving ALLOW_MS after the previous end is back-dated to it.
        #[test]
        fn a_same_direction_step_arriving_allow_ms_late_is_back_dated_to_the_end_wr261204_x1() {
            assert_eq!(
                next_slot(Some(step_e()), MoveKind::Step(E), PREV_END + 50),
                Ok(PREV_END)
            );
        }

        /// One ms past the allowance, a same-direction step is dated at its accept time.
        #[test]
        fn a_same_direction_step_one_ms_past_the_allowance_is_dated_now_wr261204_x1() {
            assert_eq!(
                next_slot(Some(step_e()), MoveKind::Step(E), PREV_END + 51),
                Ok(PREV_END + 51)
            );
        }

        // --- next_slot: every other pair ------------------------------------

        /// Every pair that is not a same-direction step after a step.
        fn non_continuations() -> Vec<(&'static str, Slot, MoveKind)> {
            let prev_of = |kind: MoveKind, dur_ms: i64| Slot {
                start_ms: PREV_END - dur_ms,
                dur_ms,
                kind,
            };
            vec![
                (
                    "step, then a step in another direction",
                    step_e(),
                    MoveKind::Step(N),
                ),
                ("step, then a turn", step_e(), MoveKind::Turn(N)),
                ("step, then a bump", step_e(), MoveKind::Bump(E)),
                ("step, then a jump", step_e(), MoveKind::Jump),
                (
                    "turn, then a step that way",
                    prev_of(MoveKind::Turn(E), 150),
                    MoveKind::Step(E),
                ),
                (
                    "bump, then a step that way",
                    prev_of(MoveKind::Bump(E), 200),
                    MoveKind::Step(E),
                ),
                (
                    "jump, then a step",
                    prev_of(MoveKind::Jump, 200),
                    MoveKind::Step(E),
                ),
            ]
        }

        /// Before the previous end, any other pair is dated at that end.
        #[test]
        fn any_other_pair_arriving_before_the_previous_end_is_dated_at_it_wr261204_x1() {
            for (case, prev, this) in non_continuations() {
                assert_eq!(prev.end_ms(), PREV_END, "PRECONDITION {case}");
                assert_eq!(
                    next_slot(Some(prev), this, PREV_END - 100),
                    Ok(PREV_END),
                    "{case}"
                );
            }
        }

        /// Inside the allowance window, any other pair is dated now, never back-dated.
        #[test]
        fn any_other_pair_inside_the_allowance_window_is_dated_now_not_back_dated_wr261204_x1() {
            for (case, prev, this) in non_continuations() {
                for late in [1, 30, 50] {
                    assert_eq!(
                        next_slot(Some(prev), this, PREV_END + late),
                        Ok(PREV_END + late),
                        "{case}, {late} ms after the end"
                    );
                }
            }
        }

        /// Past the allowance window, any other pair is dated now.
        #[test]
        fn any_other_pair_past_the_allowance_window_is_dated_now_wr261204_x1() {
            for (case, prev, this) in non_continuations() {
                assert_eq!(
                    next_slot(Some(prev), this, PREV_END + 51),
                    Ok(PREV_END + 51),
                    "{case}"
                );
            }
        }

        // --- next_slot: clock stepped back ----------------------------------

        /// A previous slot ending more than MAX_SLOT_LEAD_MS ahead is ignored: the move is dated now.
        #[test]
        fn a_previous_end_past_the_max_slot_lead_is_ignored_wr261204_x1() {
            let now = 50_000;
            for (this, case) in [
                (MoveKind::Step(E), "continuation"),
                (MoveKind::Turn(N), "turn"),
            ] {
                let prev = Slot {
                    start_ms: now + 551,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                };
                assert_eq!(next_slot(Some(prev), this, now), Ok(now), "{case}");
            }
        }

        /// A previous slot ending exactly MAX_SLOT_LEAD_MS ahead is kept, so the move is too early.
        #[test]
        fn a_previous_end_at_the_max_slot_lead_is_kept_and_refused_too_early_wr261204_x1() {
            let now = 50_000;
            for (this, case) in [
                (MoveKind::Step(E), "continuation"),
                (MoveKind::Turn(N), "turn"),
            ] {
                let prev = Slot {
                    start_ms: now + 550,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                };
                assert_eq!(next_slot(Some(prev), this, now), Err(TooEarly), "{case}");
            }
        }

        // --- next_slot: too early -------------------------------------------

        fn prev_ending_at(end: i64) -> Slot {
            Slot {
                start_ms: end - 200,
                dur_ms: 200,
                kind: MoveKind::Step(E),
            }
        }

        /// A continuation starting exactly TOO_EARLY_MS ahead is accepted.
        #[test]
        fn a_continuation_starting_550_ms_ahead_is_accepted_wr261204_x2() {
            let now = 20_000;
            assert_eq!(
                next_slot(Some(prev_ending_at(now + 550)), MoveKind::Step(E), now),
                Ok(now + 550)
            );
        }

        /// A continuation starting one ms past TOO_EARLY_MS ahead is refused.
        #[test]
        fn a_continuation_starting_551_ms_ahead_is_refused_too_early_wr261204_x2() {
            let now = 20_000;
            assert_eq!(
                next_slot(Some(prev_ending_at(now + 551)), MoveKind::Step(E), now),
                Err(TooEarly)
            );
        }

        /// Any other move starting exactly TOO_EARLY_MS ahead is accepted.
        #[test]
        fn a_non_continuation_starting_550_ms_ahead_is_accepted_wr261204_x2() {
            let now = 20_000;
            for this in [MoveKind::Turn(N), MoveKind::Step(N), MoveKind::Jump] {
                assert_eq!(
                    next_slot(Some(prev_ending_at(now + 550)), this, now),
                    Ok(now + 550),
                    "{this:?}"
                );
            }
        }

        /// Any other move starting one ms past TOO_EARLY_MS ahead is refused.
        #[test]
        fn a_non_continuation_starting_551_ms_ahead_is_refused_too_early_wr261204_x2() {
            let now = 20_000;
            for this in [MoveKind::Turn(N), MoveKind::Step(N), MoveKind::Jump] {
                assert_eq!(
                    next_slot(Some(prev_ending_at(now + 551)), this, now),
                    Err(TooEarly),
                    "{this:?}"
                );
            }
        }

        /// The refusal reads "too early".
        #[test]
        fn too_early_displays_too_early_wr261204_x2() {
            assert_eq!(TooEarly.to_string(), "too early");
        }

        /// At the i64 extremes a first move is dated now and no input panics.
        #[test]
        fn next_slot_at_the_i64_extremes_does_not_panic_wr261204_x2() {
            let edges = [i64::MIN, i64::MIN + 1, -1, 0, 1, i64::MAX - 1, i64::MAX];
            let durs = [i64::MIN, -1, 0, 150, 200, i64::MAX];
            let kinds = [MoveKind::Step(E), MoveKind::Turn(E), MoveKind::Jump];
            for now in edges {
                for this in kinds {
                    assert_eq!(next_slot(None, this, now), Ok(now), "{this:?} at {now}");
                    for start_ms in edges {
                        for dur_ms in durs {
                            for kind in kinds {
                                let prev = Slot {
                                    start_ms,
                                    dur_ms,
                                    kind,
                                };
                                let _end = prev.end_ms();
                                let _start = next_slot(Some(prev), this, now);
                            }
                        }
                    }
                }
            }
        }

        proptest! {
            /// Across any accepted sequence, each start is at least the previous move's duration
            /// after the previous start, and never more than TOO_EARLY_MS ahead of its accept time.
            #[test]
            fn accepted_slots_never_overlap_and_never_start_too_early_wr261204_x2(
                t0 in -1_000_000_000i64..1_000_000_000,
                moves in proptest::collection::vec((0u8..4, 0u8..4, 0i64..=300), 0..40),
            ) {
                let mut now = t0;
                let mut prev: Option<Slot> = None;
                for (k, d, dt) in moves {
                    now += dt;
                    let this = kind_of(k, d);
                    if let Ok(start) = next_slot(prev, this, now) {
                        prop_assert!(start <= now + 550, "{this:?} at {now} dated {start}");
                        if let Some(p) = prev {
                            prop_assert!(
                                start >= p.start_ms + spec_dur(p.kind),
                                "{this:?} at {now} dated {start} after {p:?}"
                            );
                        }
                        prev = Some(Slot { start_ms: start, dur_ms: this.dur_ms(), kind: this });
                    }
                }
            }

            /// No i64 input panics, and an accepted start lies within the window the rule allows.
            #[test]
            fn next_slot_is_total_over_arbitrary_i64_inputs_wr261204_x2(
                has_prev in any::<bool>(),
                start_ms in any::<i64>(),
                dur_ms in any::<i64>(),
                pk in 0u8..4, pd in 0u8..4, tk in 0u8..4, td in 0u8..4,
                now in any::<i64>(),
            ) {
                let prev = has_prev.then_some(Slot { start_ms, dur_ms, kind: kind_of(pk, pd) });
                let this = kind_of(tk, td);
                let _dur = this.dur_ms();
                let _end = prev.map(|p| p.end_ms());
                if let Ok(start) = next_slot(prev, this, now) {
                    prop_assert!(start <= now.saturating_add(TOO_EARLY_MS), "dated {start} at {now}");
                    prop_assert!(start >= now.saturating_sub(ALLOW_MS), "dated {start} at {now}");
                }
            }
        }

        // --- next_held_slot ---------------------------------------------------

        /// A held step in the previous step's direction is dated by the late-step table.
        #[test]
        fn next_held_slot_follows_the_late_step_table_wr261204_y6_1() {
            for (late, held, _press) in LATE_TABLE {
                assert_eq!(
                    next_held_slot(Some(step_e()), MoveKind::Step(E), PREV_END + late),
                    Ok(held),
                    "{late} ms late"
                );
            }
        }

        /// With no previous move, a held move is dated at its accept time.
        #[test]
        fn a_first_held_move_is_dated_now_wr261204_y6_1() {
            for this in [
                MoveKind::Step(E),
                MoveKind::Turn(N),
                MoveKind::Bump(N),
                MoveKind::Jump,
            ] {
                assert_eq!(next_held_slot(None, this, 4_321), Ok(4_321), "{this:?}");
            }
        }

        /// Every pair that is not a same-direction step after a step is dated at the later of
        /// the previous end and now.
        #[test]
        fn next_held_slot_dates_every_other_pair_at_the_later_of_end_and_now_wr261204_y6_1() {
            for (case, prev, this) in non_continuations() {
                assert_eq!(prev.end_ms(), PREV_END, "PRECONDITION {case}");
                for (late, want) in [
                    (-100, 10_200),
                    (0, 10_200),
                    (50, 10_250),
                    (51, 10_251),
                    (120, 10_320),
                    (225, 10_425),
                    (251, 10_451),
                ] {
                    assert_eq!(
                        next_held_slot(Some(prev), this, PREV_END + late),
                        Ok(want),
                        "{case}, {late} ms late"
                    );
                }
            }
        }

        /// A previous slot ending more than 750 ms ahead is ignored: a held step is dated now.
        #[test]
        fn a_held_step_after_a_previous_end_past_the_max_slot_lead_is_dated_now_wr261204_y6_1() {
            let now = 50_000;
            for (this, case) in [
                (MoveKind::Step(E), "continuation"),
                (MoveKind::Turn(N), "turn"),
            ] {
                let prev = Slot {
                    start_ms: now + 551,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                };
                assert_eq!(next_held_slot(Some(prev), this, now), Ok(now), "{case}");
            }
        }

        /// A previous slot ending exactly 750 ms ahead is kept, so a held step is too early.
        #[test]
        fn a_held_step_after_a_previous_end_at_the_max_slot_lead_is_refused_too_early_wr261204_y6_1(
        ) {
            let now = 50_000;
            for (this, case) in [
                (MoveKind::Step(E), "continuation"),
                (MoveKind::Turn(N), "turn"),
            ] {
                let prev = Slot {
                    start_ms: now + 550,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                };
                assert_eq!(
                    next_held_slot(Some(prev), this, now),
                    Err(TooEarly),
                    "{case}"
                );
            }
        }

        /// A held move starting 550 ms ahead is accepted and one starting 551 ms ahead refused.
        #[test]
        fn a_held_move_550_ms_ahead_is_accepted_and_551_ms_ahead_refused_wr261204_y6_1() {
            let now = 20_000;
            for this in [MoveKind::Step(E), MoveKind::Step(N), MoveKind::Turn(N)] {
                assert_eq!(
                    next_held_slot(Some(prev_ending_at(now + 550)), this, now),
                    Ok(now + 550),
                    "{this:?} at 550"
                );
                assert_eq!(
                    next_held_slot(Some(prev_ending_at(now + 551)), this, now),
                    Err(TooEarly),
                    "{this:?} at 551"
                );
            }
        }

        /// At the i64 extremes a first held move is dated now and no input panics.
        #[test]
        fn next_held_slot_at_the_i64_extremes_does_not_panic_wr261204_y6_2() {
            let edges = [i64::MIN, i64::MIN + 1, -1, 0, 1, i64::MAX - 1, i64::MAX];
            let durs = [i64::MIN, -1, 0, 150, 200, i64::MAX];
            let kinds = [MoveKind::Step(E), MoveKind::Turn(E), MoveKind::Jump];
            for now in edges {
                for this in kinds {
                    assert_eq!(
                        next_held_slot(None, this, now),
                        Ok(now),
                        "{this:?} at {now}"
                    );
                    for start_ms in edges {
                        for dur_ms in durs {
                            for kind in kinds {
                                let prev = Slot {
                                    start_ms,
                                    dur_ms,
                                    kind,
                                };
                                let _start = next_held_slot(Some(prev), this, now);
                            }
                        }
                    }
                }
            }
        }

        /// How late a move arrives after the previous end, weighted toward the 0-250 ms window.
        fn lateness() -> impl Strategy<Value = i64> {
            prop_oneof![-1_000i64..1_000, -10i64..300]
        }

        /// A previous slot ending at `end_ms`: a step in `d` when `same`, else of `kind`.
        fn prev_before(same: bool, kind: MoveKind, d: Direction, dur_ms: i64, end_ms: i64) -> Slot {
            Slot {
                start_ms: end_ms - dur_ms,
                dur_ms,
                kind: if same { MoveKind::Step(d) } else { kind },
            }
        }

        /// Whether `prev` ends no later than 750 ms after `now`.
        fn kept_at(prev: Option<Slot>, now: i64) -> bool {
            prev.is_some_and(|p| p.end_ms() <= now.saturating_add(750))
        }

        proptest! {
            /// A held step is dated at most 50 ms before now, and never before a kept previous end.
            #[test]
            fn a_held_step_is_dated_at_most_50_ms_back_and_never_before_a_kept_end_wr261204_y6_2(
                has_prev in any::<bool>(),
                same in any::<bool>(),
                (pk, pd) in (0u8..4, 0u8..4),
                d in 0u8..4,
                dur in prop_oneof![Just(150i64), Just(200i64)],
                late in lateness(),
                now in -1_000_000_000i64..1_000_000_000,
            ) {
                let prev = has_prev
                    .then_some(prev_before(same, kind_of(pk, pd), dir(d), dur, now - late));
                if let Ok(s) = next_held_slot(prev, MoveKind::Step(dir(d)), now) {
                    prop_assert!(now - s <= 50, "dated {s} at {now} after {prev:?}");
                    if let (true, Some(p)) = (kept_at(prev, now), prev) {
                        prop_assert!(s >= p.end_ms(), "dated {s} at {now} after {p:?}");
                    }
                }
            }

            /// A held step is refused exactly when a kept previous slot ends more than 550 ms ahead.
            #[test]
            fn a_held_step_is_refused_exactly_when_a_kept_end_is_past_550_ms_ahead_wr261204_y6_2(
                has_prev in any::<bool>(),
                same in any::<bool>(),
                (pk, pd) in (0u8..4, 0u8..4),
                d in 0u8..4,
                dur in prop_oneof![Just(150i64), Just(200i64)],
                late in lateness(),
                now in -1_000_000_000i64..1_000_000_000,
            ) {
                let prev = has_prev
                    .then_some(prev_before(same, kind_of(pk, pd), dir(d), dur, now - late));
                let refused = kept_at(prev, now) && prev.is_some_and(|p| p.end_ms() > now + 550);
                prop_assert_eq!(
                    next_held_slot(prev, MoveKind::Step(dir(d)), now).is_err(),
                    refused,
                    "at {} after {:?}", now, prev
                );
            }

            /// Arriving 1 ms later with the same filter verdict moves an accepted start 0 to 2 ms on.
            #[test]
            fn a_held_step_one_ms_later_starts_0_to_2_ms_later_wr261204_y6_2(
                has_prev in any::<bool>(),
                same in any::<bool>(),
                (pk, pd) in (0u8..4, 0u8..4),
                d in 0u8..4,
                dur in prop_oneof![Just(150i64), Just(200i64)],
                late in lateness(),
                now in -1_000_000_000i64..1_000_000_000,
            ) {
                let prev = has_prev
                    .then_some(prev_before(same, kind_of(pk, pd), dir(d), dur, now - late));
                let this = MoveKind::Step(dir(d));
                if let (Ok(a), Ok(b)) = (
                    next_held_slot(prev, this, now),
                    next_held_slot(prev, this, now + 1),
                ) {
                    if kept_at(prev, now) == kept_at(prev, now + 1) {
                        let gap = b - a;
                        prop_assert!((0..=2).contains(&gap), "{a} at {now}, {b} at {} after {prev:?}", now + 1);
                    }
                }
            }

            /// Every pair other than a same-direction step after a kept step is dated as next_slot dates it.
            #[test]
            fn a_non_continuation_is_dated_as_next_slot_dates_it_wr261204_y6_2(
                has_prev in any::<bool>(),
                (pk, pd) in (0u8..4, 0u8..4),
                (tk, td) in (0u8..4, 0u8..4),
                dur in prop_oneof![Just(150i64), Just(200i64)],
                late in lateness(),
                now in -1_000_000_000i64..1_000_000_000,
            ) {
                let prev = has_prev.then_some(Slot {
                    start_ms: now - late - dur,
                    dur_ms: dur,
                    kind: kind_of(pk, pd),
                });
                let this = kind_of(tk, td);
                let continues = kept_at(prev, now)
                    && prev.is_some_and(|p| {
                        matches!((p.kind, this), (MoveKind::Step(a), MoveKind::Step(b)) if a == b)
                    });
                if !continues {
                    prop_assert_eq!(
                        next_held_slot(prev, this, now),
                        next_slot(prev, this, now),
                        "{:?} at {} after {:?}", this, now, prev
                    );
                }
            }

            /// Across any accepted sequence of held and pressed moves, each start is at least the
            /// previous move's duration after the previous start and at most 550 ms ahead of now.
            #[test]
            fn accepted_held_and_pressed_slots_never_overlap_and_never_start_too_early_wr261204_y6_2(
                t0 in -1_000_000_000i64..1_000_000_000,
                moves in proptest::collection::vec((0u8..4, 0u8..4, any::<bool>(), 0i64..=300), 0..40),
            ) {
                let mut now = t0;
                let mut prev: Option<Slot> = None;
                for (k, d, held, dt) in moves {
                    now += dt;
                    let this = kind_of(k, d);
                    let dated = if held {
                        next_held_slot(prev, this, now)
                    } else {
                        next_slot(prev, this, now)
                    };
                    if let Ok(start) = dated {
                        prop_assert!(start <= now + 550, "{this:?} at {now} dated {start}");
                        if let Some(p) = prev {
                            prop_assert!(
                                start >= p.start_ms + spec_dur(p.kind),
                                "{this:?} at {now} dated {start} after {p:?}"
                            );
                        }
                        prev = Some(Slot { start_ms: start, dur_ms: this.dur_ms(), kind: this });
                    }
                }
            }

            /// No i64 input panics, and an accepted held start lies between 50 ms back and 550 ms ahead.
            #[test]
            fn next_held_slot_is_total_over_arbitrary_i64_inputs_wr261204_y6_2(
                has_prev in any::<bool>(),
                start_ms in any::<i64>(),
                dur_ms in any::<i64>(),
                pk in 0u8..4, pd in 0u8..4, tk in 0u8..4, td in 0u8..4,
                now in any::<i64>(),
            ) {
                let prev = has_prev.then_some(Slot { start_ms, dur_ms, kind: kind_of(pk, pd) });
                let this = kind_of(tk, td);
                if let Ok(start) = next_held_slot(prev, this, now) {
                    prop_assert!(start <= now.saturating_add(550), "dated {start} at {now}");
                    prop_assert!(start >= now.saturating_sub(50), "dated {start} at {now}");
                }
            }
        }

        // --- move_kind --------------------------------------------------------

        fn kind_after(before: CharacterState, input: MoveInput) -> MoveKind {
            let after = apply_move(&before, input, &zone_0(), Millis(0));
            move_kind(&before, input, &after)
        }

        /// A step onto floor is a Step in its direction.
        #[test]
        fn move_kind_of_a_step_onto_floor_is_a_step_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, N), MoveInput::Step(E)),
                MoveKind::Step(E)
            );
        }

        /// A step into a wall is a Bump in its direction.
        #[test]
        fn move_kind_of_a_step_into_a_wall_is_a_bump_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, E), MoveInput::Step(N)),
                MoveKind::Bump(N)
            );
        }

        /// A press of the faced direction onto floor is a Step.
        #[test]
        fn move_kind_of_a_press_of_the_faced_direction_onto_floor_is_a_step_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, E), MoveInput::Face(E)),
                MoveKind::Step(E)
            );
        }

        /// A press of the faced direction into a wall is a Bump.
        #[test]
        fn move_kind_of_a_press_of_the_faced_direction_into_a_wall_is_a_bump_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, N), MoveInput::Face(N)),
                MoveKind::Bump(N)
            );
        }

        /// A press of another direction is a Turn to it, toward floor and toward a wall.
        #[test]
        fn move_kind_of_a_press_of_another_direction_is_a_turn_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, N), MoveInput::Face(E)),
                MoveKind::Turn(E),
                "toward floor"
            );
            assert_eq!(
                kind_after(at(1, 1, E), MoveInput::Face(N)),
                MoveKind::Turn(N),
                "toward a wall"
            );
        }

        /// A jump is a Jump onto floor and into a wall.
        #[test]
        fn move_kind_of_a_jump_is_a_jump_wr261204_x1() {
            assert_eq!(
                kind_after(at(1, 1, E), MoveInput::Jump),
                MoveKind::Jump,
                "onto floor"
            );
            assert_eq!(
                kind_after(at(3, 3, E), MoveInput::Jump),
                MoveKind::Jump,
                "into a wall"
            );
        }

        // --- future_slots -----------------------------------------------------

        /// Counts the latest two slot starts strictly after now.
        #[test]
        fn future_slots_counts_starts_strictly_after_now_wr261204_x1() {
            let now = 1_000;
            for (slot, prev_slot, want, case) in [
                (900, 800, 0usize, "both past"),
                (1_200, 900, 1, "latest future only"),
                (1_200, 1_100, 2, "both future"),
                (1_000, 900, 0, "latest starts now"),
                (1_200, 1_000, 1, "previous starts now"),
            ] {
                assert_eq!(future_slots(slot, prev_slot, now), want, "{case}");
            }
        }

        // --- effect timing ----------------------------------------------------

        /// An effect is early only when its slot starts more than 150 ms after now.
        #[test]
        fn effect_is_early_is_true_only_past_150_ms_ahead_wr261204_x6() {
            for now in [1_000i64, 1_700_000_000_000] {
                for (start, want, case) in [
                    (now + 151, true, "151 ms ahead"),
                    (now + 150, false, "150 ms ahead"),
                    (now + 149, false, "149 ms ahead"),
                    (now, false, "starts now"),
                    (now - 1, false, "started 1 ms ago"),
                ] {
                    assert_eq!(effect_is_early(start, now), want, "{case} at {now}");
                }
            }
        }

        /// At the clock limits the lead saturates instead of panicking or wrapping.
        #[test]
        fn effect_is_early_saturates_at_the_clock_limits_wr261204_x6() {
            assert!(!effect_is_early(i64::MAX, i64::MAX - 10), "MAX vs MAX - 10");
            assert!(
                effect_is_early(i64::MAX, i64::MAX - 151),
                "MAX vs MAX - 151"
            );
            assert!(!effect_is_early(i64::MIN, i64::MIN), "MIN vs MIN");
        }

        /// An effect falls due 150 ms before its slot starts, saturating at i64::MIN.
        #[test]
        fn effect_due_ms_is_150_ms_before_the_slot_start_wr261204_x13() {
            assert_eq!(effect_due_ms(1_000), 850);
            assert_eq!(effect_due_ms(0), -150);
            assert_eq!(effect_due_ms(i64::MIN), i64::MIN);
            assert_eq!(effect_due_ms(i64::MIN + 100), i64::MIN);
        }

        proptest! {
            /// An effect is early exactly while now is before its due time.
            #[test]
            fn an_effect_is_early_exactly_until_it_is_due_wr261204_x13(
                start in -1_000_000i64..1_000_000,
                now in -1_000_000i64..1_000_000,
            ) {
                prop_assert_eq!(effect_is_early(start, now), now < effect_due_ms(start));
            }
        }

        // --- apply_move_dated -------------------------------------------------

        fn dated(
            state: CharacterState,
            prev: Option<Slot>,
            input: MoveInput,
            now_ms: i64,
        ) -> Result<DatedMove, TooEarly> {
            apply_move_dated(&state, prev, input, &zone_0(), now_ms)
        }

        fn walking_at(x: i32, y: i32, facing: Direction, since: i64) -> CharacterState {
            CharacterState {
                pos: TilePos { x, y },
                facing,
                action: ActionState::Walking,
                move_started_at: Millis(since),
            }
        }

        /// A step from rest is a 200 ms Step dated now; the tile moves, stamped at the slot start.
        #[test]
        fn a_dated_step_from_rest_is_a_200_ms_step_dated_now_wr261204_x2_1() {
            let got = dated(at(1, 1, E), None, MoveInput::Step(E), 7_000)
                .expect("a step from rest is accepted");
            assert_eq!(
                got.slot,
                Slot {
                    start_ms: 7_000,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                }
            );
            assert_eq!(got.state, walking_at(2, 1, E, 7_000));
        }

        /// A press of an unfaced direction is a 150 ms Turn dated now that keeps the tile.
        #[test]
        fn a_dated_press_of_an_unfaced_direction_is_a_150_ms_turn_wr261204_x2_1() {
            let got = dated(at(1, 1, N), None, MoveInput::Face(E), 7_000)
                .expect("a turn from rest is accepted");
            assert_eq!(
                got.slot,
                Slot {
                    start_ms: 7_000,
                    dur_ms: 150,
                    kind: MoveKind::Turn(E),
                }
            );
            assert_eq!(
                got.state,
                CharacterState {
                    pos: TilePos { x: 1, y: 1 },
                    facing: E,
                    action: ActionState::Idle,
                    move_started_at: Millis(7_000),
                }
            );
        }

        /// A step into a wall is a 200 ms Bump that keeps the tile and faces the wall.
        #[test]
        fn a_dated_step_into_a_wall_is_a_200_ms_bump_wr261204_x2_1() {
            let got = dated(at(1, 1, E), None, MoveInput::Step(N), 7_000)
                .expect("a bump from rest is accepted");
            assert_eq!(
                got.slot,
                Slot {
                    start_ms: 7_000,
                    dur_ms: 200,
                    kind: MoveKind::Bump(N),
                }
            );
            assert_eq!(
                got.state,
                CharacterState {
                    pos: TilePos { x: 1, y: 1 },
                    facing: N,
                    action: ActionState::Idle,
                    move_started_at: Millis(7_000),
                }
            );
        }

        /// A continuation up to 50 ms after the previous end is dated and stamped at that end.
        #[test]
        fn a_dated_continuation_within_50_ms_is_stamped_at_the_previous_end_wr261204_x2_1() {
            for now in [PREV_END - 100, PREV_END, PREV_END + 50] {
                let got = dated(
                    walking_at(2, 1, E, PREV_START),
                    Some(step_e()),
                    MoveInput::Step(E),
                    now,
                )
                .expect("a continuation is accepted");
                assert_eq!(
                    got.slot,
                    Slot {
                        start_ms: 10_200,
                        dur_ms: 200,
                        kind: MoveKind::Step(E),
                    },
                    "at {now}"
                );
                assert_eq!(got.state, walking_at(3, 1, E, 10_200), "at {now}");
            }
        }

        /// One ms past the allowance a pressed continuation is dated and stamped at its accept time.
        #[test]
        fn a_dated_pressed_continuation_51_ms_late_is_dated_and_stamped_now_wr261204_x2_1() {
            let now = PREV_END + 51;
            let got = dated(
                walking_at(2, 1, E, PREV_START),
                Some(step_e()),
                MoveInput::Face(E),
                now,
            )
            .expect("a late continuation is accepted");
            assert_eq!(got.slot.start_ms, 10_251);
            assert_eq!(got.state, walking_at(3, 1, E, 10_251));
        }

        /// A held continuation 51 ms late is dated and stamped 50 ms before its accept time.
        #[test]
        fn a_dated_held_continuation_51_ms_late_is_dated_and_stamped_one_ms_after_the_end_wr261204_y6_1(
        ) {
            let got = dated(
                walking_at(2, 1, E, PREV_START),
                Some(step_e()),
                MoveInput::Step(E),
                PREV_END + 51,
            )
            .expect("a late held continuation is accepted");
            assert_eq!(
                got.slot,
                Slot {
                    start_ms: 10_201,
                    dur_ms: 200,
                    kind: MoveKind::Step(E),
                }
            );
            assert_eq!(got.state, walking_at(3, 1, E, 10_201));
        }

        /// Arrival lateness after the previous end, the held step's start, and the press's start.
        const LATE_TABLE: [(i64, i64, i64); 12] = [
            (-100, 10_200, 10_200),
            (0, 10_200, 10_200),
            (50, 10_200, 10_200),
            (51, 10_201, 10_251),
            (120, 10_270, 10_320),
            (199, 10_349, 10_399),
            (200, 10_350, 10_400),
            (201, 10_352, 10_401),
            (225, 10_400, 10_425),
            (249, 10_448, 10_449),
            (250, 10_450, 10_450),
            (251, 10_451, 10_451),
        ];

        /// A held step in the previous step's direction is dated by the late-step table.
        #[test]
        fn a_dated_held_continuation_follows_the_late_step_table_wr261204_y6_1() {
            for (late, held, _press) in LATE_TABLE {
                let got = dated(
                    walking_at(2, 1, E, PREV_START),
                    Some(step_e()),
                    MoveInput::Step(E),
                    PREV_END + late,
                )
                .expect("a held continuation is accepted");
                assert_eq!(
                    got.slot,
                    Slot {
                        start_ms: held,
                        dur_ms: 200,
                        kind: MoveKind::Step(E),
                    },
                    "{late} ms late"
                );
                assert_eq!(got.state, walking_at(3, 1, E, held), "{late} ms late");
            }
        }

        /// A press of the faced direction is dated by the allowance rule at every lateness.
        #[test]
        fn a_dated_pressed_continuation_follows_the_allowance_rule_wr261204_y6_1() {
            for (late, _held, press) in LATE_TABLE {
                let got = dated(
                    walking_at(2, 1, E, PREV_START),
                    Some(step_e()),
                    MoveInput::Face(E),
                    PREV_END + late,
                )
                .expect("a pressed continuation is accepted");
                assert_eq!(
                    got.slot,
                    Slot {
                        start_ms: press,
                        dur_ms: 200,
                        kind: MoveKind::Step(E),
                    },
                    "{late} ms late"
                );
                assert_eq!(got.state, walking_at(3, 1, E, press), "{late} ms late");
            }
        }

        /// A held step into a wall after a step that way is a bump, dated now 120 ms late.
        #[test]
        fn a_dated_held_bump_120_ms_late_is_dated_now_wr261204_y6_1() {
            let prev = Slot {
                start_ms: PREV_START,
                dur_ms: 200,
                kind: MoveKind::Step(N),
            };
            let got = dated(
                walking_at(1, 1, N, PREV_START),
                Some(prev),
                MoveInput::Step(N),
                PREV_END + 120,
            )
            .expect("a held bump is accepted");
            assert_eq!(
                got.slot,
                Slot {
                    start_ms: 10_320,
                    dur_ms: 200,
                    kind: MoveKind::Bump(N),
                }
            );
            assert_eq!(got.state.pos, TilePos { x: 1, y: 1 });
            assert_eq!(got.state.move_started_at, Millis(10_320));
        }

        /// A held step after a step another way, or after a turn, is dated now 120 ms late.
        #[test]
        fn a_dated_held_step_after_another_direction_or_a_turn_120_ms_late_is_dated_now_wr261204_y6_1(
        ) {
            let after_north = Slot {
                start_ms: PREV_START,
                dur_ms: 200,
                kind: MoveKind::Step(N),
            };
            let after_turn = Slot {
                start_ms: PREV_END - 150,
                dur_ms: 150,
                kind: MoveKind::Turn(E),
            };
            for (prev, case) in [
                (after_north, "after a step North"),
                (after_turn, "after a turn East"),
            ] {
                let got = dated(
                    walking_at(2, 1, E, PREV_START),
                    Some(prev),
                    MoveInput::Step(E),
                    PREV_END + 120,
                )
                .expect("a held step is accepted");
                assert_eq!(got.slot.kind, MoveKind::Step(E), "{case}");
                assert_eq!(got.slot.start_ms, 10_320, "{case}");
                assert_eq!(got.state, walking_at(3, 1, E, 10_320), "{case}");
            }
        }

        /// A held continuation whose previous slot ends 551 ms ahead, inside the slot lead, is refused.
        #[test]
        fn a_dated_held_continuation_more_than_550_ms_ahead_is_too_early_wr261204_y6_1() {
            let now = 20_000;
            assert_eq!(
                dated(
                    walking_at(2, 1, E, now),
                    Some(prev_ending_at(now + 551)),
                    MoveInput::Step(E),
                    now,
                ),
                Err(TooEarly)
            );
            let got = dated(
                walking_at(2, 1, E, now),
                Some(prev_ending_at(now + 550)),
                MoveInput::Step(E),
                now,
            )
            .expect("a held continuation 550 ms ahead is accepted");
            assert_eq!(got.slot.start_ms, 20_550);
        }

        /// A move whose slot would start more than 550 ms ahead is refused too early.
        #[test]
        fn a_dated_move_more_than_550_ms_ahead_is_too_early_wr261204_x2_1() {
            let now = 20_000;
            for (input, case) in [
                (MoveInput::Step(E), "continuation"),
                (MoveInput::Face(N), "turn"),
            ] {
                assert_eq!(
                    dated(
                        walking_at(2, 1, E, now),
                        Some(prev_ending_at(now + 551)),
                        input,
                        now,
                    ),
                    Err(TooEarly),
                    "{case}"
                );
            }
        }

        /// A move whose slot starts exactly 550 ms ahead is accepted and stamped at that start.
        #[test]
        fn a_dated_move_exactly_550_ms_ahead_is_accepted_wr261204_x2_1() {
            let now = 20_000;
            let got = dated(
                walking_at(2, 1, E, now),
                Some(prev_ending_at(now + 550)),
                MoveInput::Step(E),
                now,
            )
            .expect("a move 550 ms ahead is accepted");
            assert_eq!(got.slot.start_ms, 20_550);
            assert_eq!(got.state.move_started_at, Millis(20_550));
        }

        fn input_of(k: u8, d: u8) -> MoveInput {
            match k {
                0 => MoveInput::Step(dir(d)),
                1 => MoveInput::Face(dir(d)),
                _ => MoveInput::Jump,
            }
        }

        proptest! {
            /// The dated rule equals apply_move, move_kind and the slot rule composed by hand: a
            /// held step dated by next_held_slot, a press or a jump by next_slot.
            #[test]
            fn apply_move_dated_equals_the_three_rules_composed_wr261204_x2_1(
                (x, y) in (-2i32..32, -2i32..20),
                (facing, action) in (0u8..4, 0u8..3),
                started in any::<i64>(),
                has_prev in any::<bool>(),
                prev_offset in -1_000i64..1_000,
                prev_dur in prop_oneof![Just(150i64), Just(200i64)],
                (pk, pd) in (0u8..4, 0u8..4),
                (ik, id) in (0u8..3, 0u8..4),
                now in -1_000_000_000i64..1_000_000_000,
            ) {
                let map = zone_0();
                let state = CharacterState {
                    pos: TilePos { x, y },
                    facing: dir(facing),
                    action: crate::types::action_from_code(action).expect("a code in 0..3"),
                    move_started_at: Millis(started),
                };
                let prev = has_prev.then_some(Slot {
                    start_ms: now + prev_offset,
                    dur_ms: prev_dur,
                    kind: kind_of(pk, pd),
                });
                let input = input_of(ik, id);

                let applied = apply_move(&state, input, &map, Millis(now));
                let kind = move_kind(&state, input, &applied);
                let slot_start = match input {
                    MoveInput::Step(_) => next_held_slot(prev, kind, now),
                    MoveInput::Face(_) | MoveInput::Jump => next_slot(prev, kind, now),
                };
                let want = slot_start.map(|start_ms| DatedMove {
                    state: CharacterState {
                        move_started_at: Millis(start_ms),
                        ..applied
                    },
                    slot: Slot {
                        start_ms,
                        dur_ms: kind.dur_ms(),
                        kind,
                    },
                });

                prop_assert_eq!(apply_move_dated(&state, prev, input, &map, now), want);
            }
        }
    }
}

#[cfg(test)]
mod countdown_tests {
    use super::*;
    use crate::taming::{draw_budget, encounter_cost, EncounterHint, EncounterTable, KindRate};
    use std::cell::Cell;
    use std::hint::black_box;

    fn cd(budget: u32, grace: u8, armed: bool) -> Countdown {
        Countdown {
            budget,
            grace,
            armed,
        }
    }

    fn step(next: Countdown, fires: bool) -> CountdownStep {
        CountdownStep { next, fires }
    }

    /// Walks `inputs` of `(cost, relatched, can_battle)` from `start`, one `countdown_step`
    /// per input, and returns every step.
    fn walk(start: Countdown, reveal: u32, inputs: &[(u32, bool, bool)]) -> Vec<CountdownStep> {
        let mut c = start;
        let mut out = Vec::new();
        for &(cost, relatched, can) in inputs {
            let s = countdown_step(c, cost, relatched, reveal, move || can);
            c = s.next;
            out.push(s);
        }
        out
    }

    fn table(rates: &[(EncounterKind, u16)]) -> EncounterTable {
        EncounterTable {
            zone_id: 7,
            rates: rates
                .iter()
                .map(|&(kind, rate)| KindRate { kind, rate })
                .collect(),
            entries: Vec::new(),
        }
    }

    fn splitmix(state: &mut u64) -> u64 {
        *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    // -----------------------------------------------------------------------
    // Decrement and the owed battle.
    // -----------------------------------------------------------------------

    /// An unarmed row pays the cost of a step outside the band and keeps its other fields.
    #[test]
    fn unarmed_budget_is_decremented_by_the_cost_wr261204_l2() {
        let got = countdown_step(cd(1_000, 0, false), 300, false, 0, || false);
        assert_eq!(got, step(cd(700, 0, false), false));
    }

    /// An armed row pays the cost the same way and does not fire while budget is left.
    #[test]
    fn armed_budget_is_decremented_by_the_cost_wr261204_l2() {
        let got = countdown_step(cd(1_000, 0, true), 300, false, 0, || true);
        assert_eq!(got, step(cd(700, 0, true), false));
    }

    /// A cost larger than the budget leaves it at 0, not wrapped.
    #[test]
    fn budget_saturates_at_zero_wr261204_l2() {
        let got = countdown_step(cd(100, 0, false), 300, false, 0, || false);
        assert_eq!(got, step(cd(0, 0, false), false));
    }

    /// An unarmed row at budget 0 pays a costed step and does not fire.
    #[test]
    fn unarmed_row_at_budget_zero_does_not_fire_wr261204_l2() {
        let got = countdown_step(cd(0, 0, false), 50, false, 1_000, || false);
        assert_eq!(got, step(cd(0, 0, false), false));
    }

    /// An armed row at budget 0 with grace 0 fires on a costed step and keeps budget 0.
    #[test]
    fn armed_row_at_budget_zero_fires_on_a_costed_step_wr261204_l2() {
        let got = countdown_step(cd(0, 0, true), 50, false, 1_000, || true);
        assert_eq!(got, step(cd(0, 0, true), true));
    }

    /// The step that empties the budget fires when armed with grace 0.
    #[test]
    fn the_step_that_empties_the_budget_fires_wr261204_l2() {
        let got = countdown_step(cd(100, 0, true), 100, false, 1_000, || true);
        assert_eq!(got, step(cd(0, 0, true), true));
    }

    /// A step that leaves 1 of the budget does not fire.
    #[test]
    fn a_step_that_leaves_budget_does_not_fire_wr261204_l2() {
        let got = countdown_step(cd(101, 0, true), 100, false, 1_000, || true);
        assert_eq!(got, step(cd(1, 0, true), false));
    }

    /// An uncosted input at budget 0, armed, grace 0, does not fire.
    #[test]
    fn an_uncosted_input_never_fires_wr261204_l2() {
        let got = countdown_step(cd(0, 0, true), 0, false, 1_000, || true);
        assert_eq!(got, step(cd(0, 0, true), false));
    }

    /// Grace drops by 1 on an uncosted input too.
    #[test]
    fn grace_drops_on_an_uncosted_input_wr261204_l2() {
        let got = countdown_step(cd(5_000, 3, false), 0, false, 0, || false);
        assert_eq!(got, step(cd(5_000, 2, false), false));
    }

    /// Grace 1 runs out on this input, so a costed step at budget 0 fires on it.
    #[test]
    fn grace_one_runs_out_and_fires_on_the_same_input_wr261204_l2() {
        let got = countdown_step(cd(0, 1, true), 10, false, 1_000, || true);
        assert_eq!(got, step(cd(0, 0, true), true));
    }

    /// Grace 2 leaves 1 after the input, so no fire.
    #[test]
    fn grace_two_holds_the_fire_wr261204_l2() {
        let got = countdown_step(cd(0, 2, true), 10, false, 1_000, || true);
        assert_eq!(got, step(cd(0, 1, true), false));
    }

    /// Owed battle: while unable to battle the budget runs to 0 with no fire; the arming
    /// input sets grace 4; the fire lands on the first costed input once grace is 0,
    /// after two uncosted inputs at grace 0.
    #[test]
    fn owed_battle_fires_on_first_costed_input_after_grace_wr261204_l2() {
        let got = walk(
            cd(300, 0, false),
            1_000,
            &[
                (100, false, false),
                (100, false, false),
                (100, false, false),
                (100, false, false),
                (100, false, true), // arming input
                (100, false, true),
                (0, false, true),
                (100, false, true),
                (0, false, true), // 4th after arming: grace 0, uncosted
                (0, false, true),
                (100, false, true),
            ],
        );
        assert_eq!(
            got,
            vec![
                step(cd(200, 0, false), false),
                step(cd(100, 0, false), false),
                step(cd(0, 0, false), false),
                step(cd(0, 0, false), false),
                step(cd(0, 4, true), false),
                step(cd(0, 3, true), false),
                step(cd(0, 2, true), false),
                step(cd(0, 1, true), false),
                step(cd(0, 0, true), false),
                step(cd(0, 0, true), false),
                step(cd(0, 0, true), true),
            ]
        );
    }

    /// Owed battle: when the 4th input after the arming one is costed, it fires there.
    #[test]
    fn owed_battle_fires_on_the_fourth_input_when_it_is_costed_wr261204_l2() {
        let got = walk(
            cd(0, 0, false),
            1_000,
            &[
                (100, false, false),
                (100, false, true), // arming input
                (0, false, true),
                (100, false, true),
                (0, false, true),
                (100, false, true),
            ],
        );
        assert_eq!(
            got,
            vec![
                step(cd(0, 0, false), false),
                step(cd(0, 4, true), false),
                step(cd(0, 3, true), false),
                step(cd(0, 2, true), false),
                step(cd(0, 1, true), false),
                step(cd(0, 0, true), true),
            ]
        );
    }

    // -----------------------------------------------------------------------
    // Relatch and the arming flip.
    // -----------------------------------------------------------------------

    /// The horizon is 3 inputs.
    #[test]
    fn encounter_horizon_is_three_wr261204_l4() {
        assert_eq!(black_box(ENCOUNTER_HORIZON), 3);
    }

    /// A fresh countdown keeps the budget, has grace 4 and is unarmed, in const context too.
    #[test]
    fn fresh_countdown_has_grace_four_and_is_unarmed_wr261204_l4() {
        const FRESH: Countdown = Countdown::fresh(1_234);
        assert_eq!(FRESH, cd(1_234, 4, false));
        assert_eq!(Countdown::fresh(0), cd(0, 4, false));
        assert_eq!(Countdown::fresh(u32::MAX), cd(u32::MAX, 4, false));
    }

    /// A relatch sets grace to exactly 4 after the input's decrement.
    #[test]
    fn relatch_sets_grace_four_after_the_decrement_wr261204_l4() {
        let got = countdown_step(cd(5_000, 0, true), 10, true, 0, || true);
        assert_eq!(got, step(cd(4_990, 4, true), false));
        let got = countdown_step(cd(5_000, 2, false), 10, true, 0, || false);
        assert_eq!(got, step(cd(4_990, 4, false), false));
    }

    /// Without a relatch grace only drops by 1.
    #[test]
    fn no_relatch_leaves_grace_decremented_wr261204_l4() {
        let got = countdown_step(cd(5_000, 2, true), 10, false, 0, || true);
        assert_eq!(got, step(cd(4_990, 1, true), false));
    }

    /// A relatch blocks the fire a row ready to fire would have on that input.
    #[test]
    fn relatch_blocks_the_fire_on_the_observing_input_wr261204_l4() {
        let got = countdown_step(cd(0, 0, true), 10, true, 1_000, || true);
        assert_eq!(got, step(cd(0, 4, true), false));
    }

    /// The disarmed to armed flip sets grace to exactly 4.
    #[test]
    fn arming_flip_sets_grace_four_wr261204_l4() {
        let got = countdown_step(cd(500, 0, false), 100, false, 1_000, || true);
        assert_eq!(got, step(cd(400, 4, true), false));
    }

    /// Armed staying armed only drops grace by 1.
    #[test]
    fn armed_to_armed_keeps_grace_decremented_wr261204_l4() {
        let got = countdown_step(cd(500, 2, true), 100, false, 1_000, || true);
        assert_eq!(got, step(cd(400, 1, true), false));
    }

    /// Unarmed staying unarmed only drops grace by 1.
    #[test]
    fn unarmed_to_unarmed_keeps_grace_decremented_wr261204_l4() {
        let got = countdown_step(cd(500, 2, false), 100, false, 1_000, || false);
        assert_eq!(got, step(cd(400, 1, false), false));
    }

    /// Armed turning unarmed in the band disarms and only drops grace by 1.
    #[test]
    fn armed_to_unarmed_disarms_wr261204_l4() {
        let got = countdown_step(cd(500, 2, true), 100, false, 1_000, || false);
        assert_eq!(got, step(cd(400, 1, false), false));
    }

    /// After a relatch, no fire on the observing input nor the next 3; the 4th costed one fires.
    #[test]
    fn relatch_holds_the_fire_for_the_horizon_wr261204_l4() {
        let got = walk(
            cd(0, 0, true),
            1_000,
            &[
                (100, true, true),
                (100, false, true),
                (100, false, true),
                (100, false, true),
                (100, false, true),
            ],
        );
        assert_eq!(
            got,
            vec![
                step(cd(0, 4, true), false),
                step(cd(0, 3, true), false),
                step(cd(0, 2, true), false),
                step(cd(0, 1, true), false),
                step(cd(0, 0, true), true),
            ]
        );
    }

    /// After arming, no fire on the observing input nor the next 3; the 4th costed one fires.
    #[test]
    fn arming_holds_the_fire_for_the_horizon_wr261204_l4() {
        let got = walk(
            cd(0, 0, false),
            1_000,
            &[
                (100, false, true),
                (100, false, true),
                (100, false, true),
                (100, false, true),
                (100, false, true),
            ],
        );
        assert_eq!(
            got,
            vec![
                step(cd(0, 4, true), false),
                step(cd(0, 3, true), false),
                step(cd(0, 2, true), false),
                step(cd(0, 1, true), false),
                step(cd(0, 0, true), true),
            ]
        );
    }

    // -----------------------------------------------------------------------
    // The reveal band and the hint.
    // -----------------------------------------------------------------------

    /// An armed row with budget equal to the reveal has a hint of its budget and grace.
    #[test]
    fn hint_is_some_for_armed_budget_at_the_reveal_wr261204_l3() {
        assert_eq!(
            countdown_hint(cd(500, 2, true), 500),
            Some(EncounterHint {
                left: 500,
                grace: 2
            })
        );
        assert_eq!(
            countdown_hint(cd(0, 4, true), 0),
            Some(EncounterHint { left: 0, grace: 4 })
        );
    }

    /// An armed row with budget below the reveal has a hint.
    #[test]
    fn hint_is_some_for_armed_budget_below_the_reveal_wr261204_l3() {
        assert_eq!(
            countdown_hint(cd(499, 1, true), 500),
            Some(EncounterHint {
                left: 499,
                grace: 1
            })
        );
    }

    /// An armed row with budget one above the reveal has no hint.
    #[test]
    fn hint_is_none_for_budget_one_above_the_reveal_wr261204_l3() {
        assert_eq!(countdown_hint(cd(501, 2, true), 500), None);
    }

    /// An unarmed row inside the band has no hint.
    #[test]
    fn hint_is_none_for_an_unarmed_row_wr261204_l3() {
        assert_eq!(countdown_hint(cd(500, 2, false), 500), None);
        assert_eq!(countdown_hint(cd(0, 0, false), 500), None);
    }

    /// No table: the reveal is 0.
    #[test]
    fn reveal_of_no_table_is_zero_wr261204_l3() {
        assert_eq!(encounter_reveal(None), 0);
    }

    /// A table with no rate, or only rate 0, has reveal 0.
    #[test]
    fn reveal_of_a_table_without_a_positive_rate_is_zero_wr261204_l3() {
        assert_eq!(encounter_reveal(Some(&table(&[]))), 0);
        assert_eq!(
            encounter_reveal(Some(&table(&[(EncounterKind::Grass, 0)]))),
            0
        );
    }

    /// One rate: the reveal is 4 times its cost.
    #[test]
    fn reveal_of_one_rate_is_four_costs_wr261204_l3() {
        let t = table(&[(EncounterKind::Grass, 200)]);
        assert_eq!(encounter_reveal(Some(&t)), 4 * encounter_cost(200));
    }

    /// Two kinds: the larger rate's cost sets the reveal, whichever is listed first.
    #[test]
    fn reveal_takes_the_largest_rate_wr261204_l3() {
        let larger_first = table(&[(EncounterKind::Grass, 200), (EncounterKind::Water, 50)]);
        let larger_last = table(&[(EncounterKind::Water, 50), (EncounterKind::Sand, 200)]);
        assert_eq!(
            encounter_reveal(Some(&larger_first)),
            4 * encounter_cost(200)
        );
        assert_eq!(
            encounter_reveal(Some(&larger_last)),
            4 * encounter_cost(200)
        );
    }

    /// A rate-0 kind beside a positive rate does not change the reveal.
    #[test]
    fn reveal_ignores_a_rate_zero_kind_wr261204_l3() {
        let t = table(&[(EncounterKind::Sand, 0), (EncounterKind::Grass, 50)]);
        assert_eq!(encounter_reveal(Some(&t)), 4 * encounter_cost(50));
    }

    /// A rate of 1000 costs u32::MAX, and 4 of those saturate to u32::MAX.
    #[test]
    fn reveal_saturates_at_u32_max_wr261204_l3() {
        let t = table(&[(EncounterKind::Grass, 1000)]);
        assert_eq!(encounter_reveal(Some(&t)), u32::MAX);
    }

    /// Budget above the reveal after the subtraction: `can_battle` is not called.
    #[test]
    fn can_battle_is_not_called_above_the_reveal_wr261204_l3() {
        let calls = Cell::new(0u32);
        let got = countdown_step(cd(1_100, 2, false), 100, false, 999, || {
            calls.set(calls.get() + 1);
            true
        });
        assert_eq!(calls.get(), 0);
        assert_eq!(got, step(cd(1_000, 1, false), false));
    }

    /// Budget equal to the reveal after the subtraction: `can_battle` is called once.
    #[test]
    fn can_battle_is_called_once_at_the_reveal_wr261204_l3() {
        let calls = Cell::new(0u32);
        let got = countdown_step(cd(1_100, 2, false), 100, false, 1_000, || {
            calls.set(calls.get() + 1);
            true
        });
        assert_eq!(calls.get(), 1);
        assert_eq!(got, step(cd(1_000, 4, true), false));
    }

    /// Budget below the reveal: `can_battle` is called once.
    #[test]
    fn can_battle_is_called_once_below_the_reveal_wr261204_l3() {
        let calls = Cell::new(0u32);
        let got = countdown_step(cd(1_100, 2, true), 100, false, 5_000, || {
            calls.set(calls.get() + 1);
            false
        });
        assert_eq!(calls.get(), 1);
        assert_eq!(got, step(cd(1_000, 1, false), false));
    }

    /// Outside the band a stored armed true is kept.
    #[test]
    fn outside_the_band_armed_is_kept_wr261204_l3() {
        let got = countdown_step(cd(5_000, 2, true), 100, false, 10, || false);
        assert_eq!(got, step(cd(4_900, 1, true), false));
    }

    /// Outside the band a stored armed false is kept.
    #[test]
    fn outside_the_band_unarmed_is_kept_wr261204_l3() {
        let got = countdown_step(cd(5_000, 2, false), 100, false, 10, || true);
        assert_eq!(got, step(cd(4_900, 1, false), false));
    }

    // -----------------------------------------------------------------------
    // The geometric rate.
    // -----------------------------------------------------------------------

    /// 100,000 seeded budgets walked at rate 200 fire after a mean of 5 steps within 1 %,
    /// each exactly on the step that empties the budget, never while budget is left.
    #[test]
    fn countdown_fires_at_the_geometric_rate_wr261204_l1() {
        const TRIALS: u64 = 100_000;
        let cost = encounter_cost(200);
        let mut seed: u64 = 0x5EED_0000_0000_0001;
        let mut total_steps: u64 = 0;
        for _ in 0..TRIALS {
            let u = u32::try_from(splitmix(&mut seed) >> 32).expect("upper 32 bits fit in u32");
            let budget = draw_budget(u);
            let mut c = cd(budget, 0, true);
            let mut steps: u32 = 0;
            loop {
                steps += 1;
                assert!(steps <= 1_000, "budget {budget} never fired");
                let s = countdown_step(c, cost, false, u32::MAX, || true);
                if s.fires {
                    assert_eq!(s.next, cd(0, 0, true));
                    break;
                }
                assert!(s.next.budget > 0, "budget {budget}: empty without a fire");
                c = s.next;
            }
            assert_eq!(steps, budget.div_ceil(cost).max(1), "budget {budget}");
            total_steps += u64::from(steps);
        }
        // Mean 1000 / 200 = 5.0 steps; 1 % of it is 0.05 steps.
        assert!(
            (495_000..=505_000).contains(&total_steps),
            "total steps {total_steps} over {TRIALS} trials"
        );
    }
}
